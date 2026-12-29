import { lstat, readdir, rm, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import nextEnv from "@next/env";
import { createConnection } from "mysql2/promise";
import { mysqlConfig } from "./mysql-config.mjs";

const help = `Offline photo maintenance; default: dry-run.
Usage: node scripts/reconcile-photos.mjs [--dry-run | --apply --offline-confirmed]
--offline-confirmed asserts that ALL application writers have been stopped by
the operator. It is NOT automatic proof of quiescence. Stop writers first.
Requires migration 007 and a loopback ndolo_next_recipe database.
Uploads are fixed to cwd/var/uploads. Only unreferenced generated files at
least 24 hours old are eligible. No startup or scheduled deletion is installed.
Tests only: PHOTO_RECONCILIATION_TEST_DATABASE must equal the explicit
DB_DATABASE ndolo_next_test_<parent-pid>_<hex> in an isolated working directory.`;
const filename = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?:-thumb)?\.jpg$/;
const generated = (name) => typeof name === "string" && filename.exec(name)?.[0] === name;
const generatedPath = (path) => typeof path === "string" && path.startsWith("profile-photos/") && generated(path.slice(15));

async function main() {
  const args = process.argv.slice(2);
  if (args.some((arg) => !["--help", "--dry-run", "--apply", "--offline-confirmed"].includes(arg)) ||
    new Set(args).size !== args.length ||
    (args.includes("--apply") && (args.includes("--dry-run") || !args.includes("--offline-confirmed"))) ||
    (args.includes("--help") && args.length !== 1)) throw new Error();
  if (args.includes("--help")) { console.log(help); return; }
  const apply = args.includes("--apply");
  // Preserve the caller's explicit configuration across Next's cached env load.
  const explicit = { ...process.env };
  try { nextEnv.loadEnvConfig(process.cwd(), false, { info() {}, error() {} }); }
  finally { Object.assign(process.env, explicit); }
  const config = mysqlConfig();
  const testName = new RegExp(`^ndolo_next_test_${process.ppid}_[0-9a-f]{10,32}$`);
  if (!["127.0.0.1", "localhost", "::1"].includes(config.host) ||
    (config.database !== "ndolo_next_recipe" && !(testName.test(config.database) &&
      explicit.DB_DATABASE === config.database && explicit.PHOTO_RECONCILIATION_TEST_DATABASE === config.database))) throw new Error();

  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  const counts = { eligibleFiles: 0, removedFiles: 0, eligibleStaging: 0, removedStaging: 0,
    eligibleJobs: 0, deletedJobs: 0, preserved: 0 };
  const stat = async (path) => {
    try { return await lstat(path); }
    catch (error) { if (error.code === "ENOENT") return null; throw error; }
  };
  const old = (entry) => entry.mtimeMs <= cutoff;
  const root = resolve(process.cwd(), "var", "uploads");
  let db;
  try {
    db = await createConnection({ ...config, connectTimeout: 5000 });
    await db.query("SET SESSION innodb_lock_wait_timeout = 5");
    const [tables] = await db.execute(`SELECT TABLE_NAME, ENGINE FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = ? AND TABLE_NAME IN ('profile_photos','profile_photo_cleanup','profile_photo_operations')`, [config.database]);
    if (tables.length !== 3 || tables.some((table) => table.ENGINE !== "InnoDB")) throw new Error();
    await db.beginTransaction();
    // Locking current reads, never a consistent snapshot or an active-profile join.
    // These locks are not a replacement for the operator stopping ALL writers.
    const [photos] = await db.query("SELECT path, thumbnail_path FROM profile_photos FOR UPDATE");
    const [jobs] = await db.query("SELECT path FROM profile_photo_cleanup FOR UPDATE");
    const references = new Set(photos.flatMap((photo) => [photo.path, photo.thumbnail_path]));
    // Check every ancestor before enumerating anything; never traverse a symlink.
    let accessible = true;
    for (const directory of [join(process.cwd(), "var"), root]) {
      const entry = await stat(directory);
      if (!entry) { accessible = false; break; }
      if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error();
    }
    const finalRoot = join(root, "profile-photos");
    const finalStat = accessible ? await stat(finalRoot) : null;
    if (finalStat && (!finalStat.isDirectory() || finalStat.isSymbolicLink())) throw new Error();
    const completed = new Set();
    if (finalStat) for (const name of await readdir(finalRoot)) {
      const path = `profile-photos/${name}`;
      const entry = await stat(join(finalRoot, name));
      if (!generated(name) || references.has(path) || !entry?.isFile() || entry.isSymbolicLink() || !old(entry)) {
        counts.preserved++; continue;
      }
      counts.eligibleFiles++;
      if (apply) { await unlink(join(finalRoot, name)); counts.removedFiles++; }
      completed.add(path);
    }
    for (const job of jobs) {
      if (!generatedPath(job.path)) { counts.preserved++; continue; }
      const entry = finalStat ? await stat(join(root, job.path)) : null;
      // Missing files are successful retries; fresh/unknown/symlink files retain jobs.
      if (!references.has(job.path) && !completed.has(job.path) && entry) { counts.preserved++; continue; }
      counts.eligibleJobs++;
      if (apply) {
        await db.execute("DELETE FROM profile_photo_cleanup WHERE path = ?", [job.path]);
        counts.deletedJobs++;
      }
    }
    const stagingRoot = join(root, ".staging");
    const stagingStat = accessible ? await stat(stagingRoot) : null;
    if (stagingStat && (!stagingStat.isDirectory() || stagingStat.isSymbolicLink())) throw new Error();
    if (stagingStat) for (const name of await readdir(stagingRoot)) {
      const directory = join(stagingRoot, name);
      const entry = await stat(directory);
      if (/^registration-[A-Za-z0-9]{6}$/.exec(name)?.[0] !== name || !entry?.isDirectory() || entry.isSymbolicLink() || !old(entry)) {
        counts.preserved++; continue;
      }
      let safe = true;
      for (const child of await readdir(directory)) {
        const childStat = await stat(join(directory, child));
        if (!generated(child) || references.has(`profile-photos/${child}`) || !childStat?.isFile() ||
          childStat.isSymbolicLink() || !old(childStat)) { safe = false; break; }
      }
      if (!safe) { counts.preserved++; continue; }
      counts.eligibleStaging++;
      if (apply) { await rm(directory, { recursive: true }); counts.removedStaging++; }
    }
    if (apply) await db.commit();
    else await db.rollback();
    console.log(JSON.stringify({ mode: apply ? "apply" : "dry-run", ...counts }));
  } catch {
    try { if (db) await db.rollback(); } catch { /* Preserve only a generic error. */ }
    throw new Error();
  } finally { if (db) await db.end(); }
}

main().catch(() => {
  console.error("Photo reconciliation failed; check flags, local configuration, migration 007 and offline prerequisites.");
  process.exitCode = 1;
});
