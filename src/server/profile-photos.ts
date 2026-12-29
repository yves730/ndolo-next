import "server-only";
import { randomUUID } from "node:crypto";
import { withAuthenticatedAccount } from "./auth/authenticated";
import { projectOwnProfile } from "./auth/me-profile";
import { sqlAuthTime } from "./auth/time";
import { withWriteDatabase } from "./database";
import { queuePhotoCleanup, flushPhotoCleanup } from "./photo-cleanup";
import { PhotoMutationError, invalidPhotoField } from "./photo-input";
import { ProfileNotConfiguredError } from "./profile";
import { prepareRegistrationPhotos, type RegistrationPhotoInput } from "./registration-photos";

export type PhotoChange = { kind: "upload"; photos: RegistrationPhotoInput[] } |
  { kind: "delete" | "main"; id: number } | { kind: "reorder"; photoIds: number[] };
type PhotoResult = {
  photos: (NonNullable<Awaited<ReturnType<typeof projectOwnProfile>>>["photos"][number] & { thumbnail_url: string | null; is_main: boolean })[];
  photo_count: number;
};

export async function mutateOwnPhotos(credential: string, change: PhotoChange, now = new Date()): Promise<PhotoResult> {
  const operationId = randomUUID();
  let prepared: Awaited<ReturnType<typeof prepareRegistrationPhotos>> | undefined;
  let completed = false;
  let payload: PhotoResult | undefined;
  try {
    payload = await withAuthenticatedAccount(credential, async (database, identity, clock) => {
      const owner = database.dialect === "sqlite" ? BigInt(identity.userId) : identity.userId;
      const lock = database.dialect === "mysql" ? " FOR UPDATE" : "";
      const profiles = await database.all<{ id: string }>(`SELECT CAST(id AS CHAR) AS id FROM profiles
        WHERE user_id=? AND deleted_at IS NULL LIMIT 2${lock}`, [owner]);
      if (!profiles.length) throw new ProfileNotConfiguredError();
      if (profiles.length !== 1 || typeof profiles[0].id !== "string" || !/^[1-9][0-9]*$/.test(profiles[0].id)) throw new Error("Invalid photo owner storage");
      const profileId = database.dialect === "sqlite" ? BigInt(profiles[0].id) : profiles[0].id;
      const bind = (id: string) => database.dialect === "sqlite" ? BigInt(id) : id;
      let rows = await database.all<{ id: string; path: string; thumbnail_path: string | null; is_main: number | string }>(
        `SELECT CAST(id AS CHAR) AS id,path,thumbnail_path,is_main FROM profile_photos
          WHERE profile_id=? ORDER BY \`order\`,id${lock}`, [profileId]);
      if (rows.some((row) => typeof row.id !== "string" || !/^[1-9][0-9]*$/.test(row.id))) throw new Error("Invalid photo storage");
      let mainId = rows.find((row) => Number(row.is_main) === 1)?.id;
      const newIds: string[] = [];
      const time = sqlAuthTime(clock);
      if (change.kind === "upload") {
        if (!change.photos.length || rows.length + change.photos.length > 6) invalidPhotoField("photos", "A profile may contain at most six photos.");
        prepared = await prepareRegistrationPhotos(change.photos);
        for (const photo of prepared.rows) {
          await database.run(`INSERT INTO profile_photos (profile_id,path,thumbnail_path,is_main,\`order\`,created_at,updated_at)
            VALUES (?,?,?,0,?,?,?)`, [profileId, photo.path, photo.thumbnailPath, rows.length, time, time]);
          const [inserted] = await database.all<{ id: string }>(database.dialect === "mysql"
            ? "SELECT CAST(LAST_INSERT_ID() AS CHAR) AS id" : "SELECT CAST(last_insert_rowid() AS CHAR) AS id");
          if (typeof inserted?.id !== "string" || !/^[1-9][0-9]*$/.test(inserted.id)) throw new Error("Invalid inserted photo");
          newIds.push(inserted.id);
          rows.push({ id: inserted.id, path: photo.path, thumbnail_path: photo.thumbnailPath, is_main: 0 });
        }
      } else if (change.kind === "reorder") {
        const ids = change.photoIds.map(String);
        if (ids.length !== rows.length || new Set(ids).size !== ids.length || ids.some((id) => !rows.some((row) => row.id === id))) {
          invalidPhotoField("photo_ids", "A complete permutation of your own photo IDs is required.");
        }
        rows = ids.map((id) => rows.find((row) => row.id === id)!);
      } else {
        const selected = rows.find((row) => row.id === String(change.id));
        if (!selected) throw new PhotoMutationError(404, { success: false, message: "Photo introuvable" });
        if (change.kind === "main") mainId = selected.id;
        else {
          if (await database.run("DELETE FROM profile_photos WHERE id=? AND profile_id=?", [bind(selected.id), profileId]) !== 1) throw new Error("Photo deletion unavailable");
          await queuePhotoCleanup(database, [selected.path, selected.thumbnail_path], clock);
          rows = rows.filter((row) => row.id !== selected.id);
        }
      }
      // Repair legacy missing/multiple main flags while preserving a surviving selected main.
      if (!rows.some((row) => row.id === mainId)) mainId = rows[0]?.id;
      for (const [order, row] of rows.entries()) {
        if (await database.run("UPDATE profile_photos SET is_main=?,`order`=?,updated_at=? WHERE id=? AND profile_id=?",
          [row.id === mainId ? 1 : 0, order, time, bind(row.id), profileId]) !== 1) throw new Error("Photo ordering unavailable");
      }
      if (await database.run("UPDATE profiles SET updated_at=? WHERE id=? AND user_id=? AND deleted_at IS NULL", [time, profileId, owner]) !== 1) throw new Error("Photo profile unavailable");
      const profile = await projectOwnProfile(database, identity, clock, true);
      if (!profile) throw new ProfileNotConfiguredError();
      let photos = profile.photos.map((photo) => ({ ...photo, thumbnail_url: photo.thumbnailUrl, is_main: photo.isMain }));
      if (photos.length !== rows.length || rows.some((row) => !photos.some((photo) => String(photo.id) === row.id))) throw new Error("Photo projection unavailable");
      if (newIds.length) photos = [
        ...newIds.map((id) => photos.find((photo) => String(photo.id) === id)!),
        ...photos.filter((photo) => !newIds.includes(String(photo.id))),
      ];
      payload = { photos, photo_count: photos.length };
      await database.run("INSERT INTO profile_photo_operations (id,user_id,created_at) VALUES (?,?,?)", [operationId, owner, time]);
      await prepared?.publish();
      completed = true;
      return payload;
    }, now, "READ COMMITTED");
  } catch (error) {
    if (completed) {
      let committed: boolean;
      try {
        committed = await withWriteDatabase(async (database) => {
          const rows = await database.all(`SELECT id FROM profile_photo_operations WHERE id=? LIMIT 1${database.dialect === "mysql" ? " FOR UPDATE" : ""}`, [operationId]);
          return rows.length === 1;
        });
      } catch { throw new Error("Photo commit status unavailable"); }
      if (committed && payload) {
        await flushPhotoCleanup();
        return payload;
      }
    }
    await prepared?.discard();
    throw error;
  }
  await flushPhotoCleanup();
  return payload;
}
