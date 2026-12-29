import "server-only";
import { realpath, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { withWriteDatabase, type WriteDatabase } from "./database";
import { sqlAuthTime } from "./auth/time";

const generatedPath = /^profile-photos\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?:-thumb)?\.jpg$/;

// Use the caller's metadata transaction. Unsupported legacy paths are deliberately skipped;
// storage errors must propagate so metadata deletion cannot commit without its cleanup job.
export async function queuePhotoCleanup(database: WriteDatabase, paths: (string | null)[], now: Date) {
  for (const path of new Set(paths)) {
    if (typeof path !== "string" || generatedPath.exec(path)?.[0] !== path) continue;
    await database.run(database.dialect === "mysql"
      ? "INSERT INTO profile_photo_cleanup (path, created_at) VALUES (?, ?) ON DUPLICATE KEY UPDATE path = VALUES(path)"
      : "INSERT INTO profile_photo_cleanup (path, created_at) VALUES (?, ?) ON CONFLICT(path) DO NOTHING",
    [path, sqlAuthTime(now)]);
  }
}

// Counts cover only the selected batch, not the total backlog. Invalid jobs are retired
// without touching disk; deferred jobs rotate behind older unattempted jobs for retry.
export async function flushPhotoCleanup(): Promise<{ processed: number; deferred: number }> {
  let selected = 0;
  try {
    return await withWriteDatabase(async (database) => {
      const lock = database.dialect === "mysql" ? " FOR UPDATE" : "";
      const jobs = await database.all<{ path: string }>(
        `SELECT path FROM profile_photo_cleanup ORDER BY COALESCE(last_attempted_at, created_at), path LIMIT 24${lock}`,
      );
      selected = jobs.length;
      let processed = 0;
      let deferred = 0;
      const attemptedAt = sqlAuthTime(new Date());
      const directory = resolve(process.cwd(), "var", "uploads", "profile-photos");
      for (const { path } of jobs) {
        if (typeof path === "string" && generatedPath.exec(path)?.[0] === path) {
          const references = await database.all(
            `SELECT id FROM profile_photos WHERE path = ? OR thumbnail_path = ?${lock}`, [path, path],
          );
          if (references.length) {
            await database.run("UPDATE profile_photo_cleanup SET last_attempted_at = ? WHERE path = ?", [attemptedAt, path]);
            deferred++;
            continue;
          }
          try {
            // Refuse symlinked parent directories, not just traversal in job names.
            let parent: string | undefined;
            try { parent = await realpath(directory); } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            }
            if (parent !== undefined) {
              if (parent !== directory) throw new Error("Unsafe photo directory");
              await rm(join(directory, path.slice("profile-photos/".length)), { force: true });
            }
          } catch {
            await database.run("UPDATE profile_photo_cleanup SET last_attempted_at = ? WHERE path = ?", [attemptedAt, path]);
            deferred++;
            continue;
          }
        }
        await database.run("DELETE FROM profile_photo_cleanup WHERE path = ?", [path]);
        processed++;
      }
      return { processed, deferred };
    }, "READ COMMITTED");
  } catch {
    // Includes uncertain commits: do not claim success or leak driver/filesystem details.
    return { processed: 0, deferred: selected };
  }
}
