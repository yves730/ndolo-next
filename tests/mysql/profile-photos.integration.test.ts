import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import { resolve } from "node:path";
import { createConnection, type Connection, type RowDataPacket } from "mysql2/promise";
import sharp from "sharp";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mysqlConfig } from "../../scripts/mysql-config.mjs";
import migration001 from "../../migrations/mysql/001-reference-pilot.json";
import migration002 from "../../migrations/mysql/002-auth-me.json";
import migration003 from "../../migrations/mysql/003-login-attempts.json";
import migration004 from "../../migrations/mysql/004-mobile-refresh-sessions.json";
import migration005 from "../../migrations/mysql/005-registration-otp.json";
import migration006 from "../../migrations/mysql/006-profile-personality-traits.json";
import migration007 from "../../migrations/mysql/007-profile-photos.json";
import migration008 from "../../migrations/mysql/008-password-recovery.json";
import migration009 from "../../migrations/mysql/009-account-deletion.json";
import migration010 from "../../migrations/mysql/010-social-auth.json";
import migration011 from "../../migrations/mysql/011-matching.json";
import migration012 from "../../migrations/mysql/012-messaging.json";
import references from "../fixtures/public-references.json";
import me from "../fixtures/auth-me.json";

vi.mock("server-only", () => ({}));

import * as storage from "@/server/database";
import * as images from "@/server/registration-photos";
import { mutateOwnPhotos } from "@/server/profile-photos";
import { PhotoMutationError } from "@/server/photo-input";
import { getOwnProfile } from "@/server/profile";

const databaseName = `ndolo_next_test_${process.pid}_${randomBytes(6).toString("hex")}`;
const now = new Date("2026-01-02T03:04:05.987Z");
const time = "2026-01-02 03:04:05.987000";
const secret = "synthetic-mysql-photo";
const credential = `101|${secret}`;
const otherCredential = `102|${secret}-second`;
const root = resolve(process.cwd(), "var", "uploads");
const preparations: Awaited<ReturnType<typeof images.prepareRegistrationPhotos>>[] = [];
const tables = ["auth_social_identities", "auth_social_challenges", "auth_account_deletions", "auth_password_mail", "auth_password_resets", "profile_photo_cleanup", "profile_photo_operations", "auth_session_access_tokens", "auth_refresh_sessions",
  "auth_registration_operations", "auth_phone_challenges", "auth_login_attempts", "personality_trait_profile", "profile_photos",
  "interest_profile", "settings", "denomination_practices", "churches", "profiles", "profile_locations", "church_practices",
  "denominations", "interests", "personality_traits", "professions", "personal_access_tokens", "users"];
let admin: Connection | undefined;
let created = false;
let png: Buffer;

async function rows(sql: string, parameters: (string | number)[] = []) {
  return (await admin!.execute<RowDataPacket[]>(sql, parameters))[0];
}

async function state() {
  const result: Record<string, RowDataPacket[]> = {};
  for (const table of ["profiles", "profile_photos", "profile_photo_operations", "profile_photo_cleanup", "users", "personal_access_tokens"]) {
    result[table] = await rows(`SELECT * FROM \`${table}\` ORDER BY 1`);
  }
  return result;
}

async function photos() {
  return rows("SELECT id,path,thumbnail_path,is_main,`order` FROM profile_photos WHERE profile_id=801 ORDER BY `order`,id");
}

function upload(count = 1, token = credential) {
  return mutateOwnPhotos(token, { kind: "upload", photos: Array.from({ length: count }, () => ({ data: png.toString("base64") })) }, now);
}

function expectCanonical(collection: RowDataPacket[]) {
  expect(collection.map((photo) => Number(photo.order))).toEqual(collection.map((_photo, order) => order));
  expect(collection.filter((photo) => Number(photo.is_main) === 1)).toHaveLength(collection.length ? 1 : 0);
  expect(new Set(collection.map((photo) => Number(photo.id))).size).toBe(collection.length);
}

beforeAll(async () => {
  const config = mysqlConfig();
  if (!["127.0.0.1", "localhost", "::1"].includes(config.host) || config.database !== "ndolo_next_recipe") {
    throw new Error("MySQL photo tests require the dedicated local recipe configuration");
  }
  admin = await createConnection({ ...config, database: undefined, connectTimeout: 5000 });
  await admin.query(`CREATE DATABASE \`${databaseName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`);
  created = true;
  await admin.query(`USE \`${databaseName}\``);
  await admin.query("SET SESSION time_zone = '+00:00'");
  for (const sql of [...migration001, ...migration002, ...migration003, ...migration004, ...migration005, ...migration006, ...migration007, ...migration008, ...migration009, ...migration010, ...migration011, ...migration012]) await admin.query(sql);
  png = await sharp({ create: { width: 600, height: 500, channels: 3, background: "#2468ac" } }).png().toBuffer();
});

afterAll(async () => {
  if (!admin) return;
  try { if (created) await admin.query(`DROP DATABASE \`${databaseName}\``); }
  finally { await admin.end(); }
});

beforeEach(async () => {
  if (!created) return;
  for (const table of ["message_events", "messages", "matching_events", "user_matches"]) await admin!.query(`DELETE FROM ${table}`);
  for (const [key, value] of Object.entries({ DB_CONNECTION: "mysql", DB_DATABASE: databaseName,
    APP_URL: "http://localhost:3000" })) vi.stubEnv(key, value);
  for (const key of ["DB_URL", "PUBLIC_STORAGE_URL", "SANCTUM_TOKEN_PREFIX"]) vi.stubEnv(key, undefined);
  // The connection selects only this file's guarded, randomly named database.
  for (const table of tables) await admin!.query(`DELETE FROM \`${table}\``);
  await admin!.query("INSERT INTO professions (id,name) VALUES (42,'Architecte')");
  for (const sql of [...references.data, ...me.data]) await admin!.query(sql);
  for (const id of [101, 102]) await admin!.execute(`INSERT INTO personal_access_tokens
    (id,tokenable_type,tokenable_id,name,token,abilities,created_at)
    VALUES (?, ?,501,'auth_token',?,'["*"]','2026-01-01 00:00:00')`,
  [id, "Modules\\Core\\Models\\User", createHash("sha256").update(id === 101 ? secret : `${secret}-second`).digest("hex")]);
  const prepare = images.prepareRegistrationPhotos;
  vi.spyOn(images, "prepareRegistrationPhotos").mockImplementation(async (input) => {
    const prepared = await prepare(input);
    preparations.push(prepared);
    return prepared;
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  // Never enumerate or remove foreign workspace files, including another worker's UUIDs.
  for (const prepared of preparations.splice(0)) await prepared.discard();
  vi.unstubAllEnvs();
});

describe("own profile photo mutations on isolated MariaDB/MySQL", () => {
  it("uploads fresh photos then appends a full new-first collection while preserving canonical storage and activity", async () => {
    await admin!.query("DELETE FROM profile_photos WHERE profile_id=801");
    const first = await upload(2);
    const appended = await upload(2);
    expect(first.photos.map((photo) => [photo.order, photo.isMain])).toEqual([[0, true], [1, false]]);
    expect(appended.photo_count).toBe(4);
    expect(appended.photos.map((photo) => photo.order)).toEqual([2, 3, 0, 1]);
    expect(appended.photos.slice(2).map((photo) => photo.id)).toEqual(first.photos.map((photo) => photo.id));
    for (const photo of appended.photos) {
      expect(photo.thumbnail_url).toBe(photo.thumbnailUrl);
      expect(photo.is_main).toBe(photo.isMain);
      expect(photo).not.toHaveProperty("path");
    }
    const persisted = await photos();
    expectCanonical(persisted);
    expect(persisted.map((photo) => Number(photo.id))).toEqual([first.photos[0].id, first.photos[1].id, appended.photos[0].id, appended.photos[1].id]);
    const profile = await getOwnProfile(credential, now);
    expect(profile.photos.map((photo) => photo.order)).toEqual([0, 1, 2, 3]);
    expect(profile.photos[0]).not.toHaveProperty("thumbnail_url");
    for (const row of persisted) {
      expect(await sharp(await fs.readFile(resolve(root, row.path))).metadata()).toMatchObject({ format: "jpeg", width: 600, height: 500 });
      expect(await sharp(await fs.readFile(resolve(root, row.thumbnail_path))).metadata()).toMatchObject({ format: "jpeg", width: 400, height: 400 });
    }
    expect((await rows("SELECT updated_at FROM profiles WHERE id=801"))[0].updated_at).toBe(time);
    expect((await rows("SELECT last_seen_at FROM users WHERE id=501"))[0].last_seen_at).toBe(time);
    expect((await rows("SELECT last_used_at FROM personal_access_tokens WHERE id=101"))[0].last_used_at).toBe(time);
    expect(await rows("SELECT user_id FROM profile_photo_operations")).toHaveLength(2);
  });

  it("serializes concurrent uploads into the last slot: exactly one commit and one atomic 422", async () => {
    await upload(3);
    const result = await Promise.allSettled([upload(), upload(1, otherCredential)]);
    expect(result.filter((entry) => entry.status === "fulfilled")).toHaveLength(1);
    const failures = result.filter((entry) => entry.status === "rejected");
    expect(failures).toHaveLength(1);
    expect(failures[0].reason).toBeInstanceOf(PhotoMutationError);
    expect(failures[0].reason).toMatchObject({ status: 422, body: { errors: { photos: expect.any(Array) } } });
    const persisted = await photos();
    expect(persisted).toHaveLength(6);
    expectCanonical(persisted);
    expect(preparations).toHaveLength(2);
    expect(await rows("SELECT id FROM profile_photo_operations")).toHaveLength(2);
  });

  it("serializes simultaneous main selections to exactly one main without reordering", async () => {
    await upload();
    const before = await photos();
    const ids = before.map((photo) => Number(photo.id));
    const results = await Promise.all([
      mutateOwnPhotos(credential, { kind: "main", id: ids[1] }, now),
      mutateOwnPhotos(otherCredential, { kind: "main", id: ids[2] }, now),
    ]);
    for (const result of results) {
      expect(result.photos.filter((photo) => photo.isMain)).toHaveLength(1);
      expect(result.photos.map((photo) => photo.id)).toEqual(ids);
    }
    const persisted = await photos();
    expectCanonical(persisted);
    expect(persisted.map((photo) => Number(photo.id))).toEqual(ids);
    expect([ids[1], ids[2]]).toContain(Number(persisted.find((photo) => Number(photo.is_main) === 1)!.id));
  });

  it("serializes reorder versus delete, rejecting a stale permutation or committing it before contiguous deletion", async () => {
    const added = await upload();
    const ids = (await photos()).map((photo) => Number(photo.id));
    const results = await Promise.allSettled([
      mutateOwnPhotos(credential, { kind: "reorder", photoIds: [...ids].reverse() }, now),
      mutateOwnPhotos(otherCredential, { kind: "delete", id: added.photos[0].id }, now),
    ]);
    expect(results[1].status).toBe("fulfilled");
    if (results[0].status === "rejected") expect(results[0].reason).toMatchObject({ status: 422 });
    else expect(results[0].value.photos.map((photo) => photo.id)).toEqual([...ids].reverse());
    const persisted = await photos();
    expect(persisted).toHaveLength(2);
    expectCanonical(persisted);
    expect(persisted.map((photo) => Number(photo.id)).sort()).toEqual(ids.filter((id) => id !== added.photos[0].id).sort());
    for (const row of preparations[0].rows) for (const name of [row.path, row.thumbnailPath]) {
      await expect(fs.stat(resolve(root, name))).rejects.toMatchObject({ code: "ENOENT" });
    }
    expect(await rows("SELECT * FROM profile_photo_cleanup")).toEqual([]);
  });

  it("projects newly committed photos after waiting on the account lock using READ COMMITTED", async () => {
    let signal!: () => void;
    const atLock = new Promise<void>((done) => { signal = done; });
    const write = storage.withWriteDatabase;
    const spy = vi.spyOn(storage, "withWriteDatabase").mockImplementation((work, isolation) => write((db) => work({
      ...db,
      async all<Row extends Record<string, unknown>>(sql: string, parameters: storage.QueryValue[] = []) {
        if (sql === "SELECT 1 AS present FROM users WHERE id = ? LIMIT 1 FOR UPDATE") signal();
        return db.all<Row>(sql, parameters);
      },
    }), isolation));
    let settled: Promise<unknown> | undefined;
    try {
      await admin!.beginTransaction();
      await rows("SELECT id FROM users WHERE id=501 FOR UPDATE");
      const pending = mutateOwnPhotos(credential, { kind: "main", id: 9001 }, now).then(
        (result) => ({ kind: "response" as const, result }),
        (error: unknown) => ({ kind: "failure" as const, error }),
      );
      settled = pending;
      const first = await Promise.race([atLock.then(() => ({ kind: "lock" as const })), pending]);
      if (first.kind === "failure") throw first.error;
      expect(first.kind).toBe("lock");
      expect(spy).toHaveBeenCalledWith(expect.any(Function), "READ COMMITTED");
      await admin!.query(`INSERT INTO profile_photos (id,profile_id,path,is_main,\`order\`,created_at,updated_at)
        VALUES (9200,801,'profile-photos/committed-while-waiting.jpg',0,2,'2026-01-01','2026-01-01')`);
      await admin!.commit();
      const response = await pending;
      if (response.kind === "failure") throw response.error;
      expect(response.result.photo_count).toBe(3);
      expect(response.result.photos.map((photo) => [photo.id, photo.order, photo.isMain]))
        .toEqual([[9002, 0, false], [9001, 1, true], [9200, 2, false]]);
      expectCanonical(await photos());
    } finally {
      try { await admin!.rollback(); } finally { await settled; }
    }
  });

  it.each([
    ["operation proof", "INSERT ON profile_photo_operations"],
    ["user activity after publication", "UPDATE ON users"],
  ])("rolls back all rows and compensates owned JPEGs when %s fails", async (_name, target) => {
    await admin!.query(`CREATE TRIGGER fail_photo BEFORE ${target}
      FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='synthetic photo failure'`);
    try {
      const before = await state();
      await expect(upload()).rejects.toThrow();
      expect(await state()).toEqual(before);
      expect(preparations).toHaveLength(1);
      for (const row of preparations[0].rows) for (const name of [row.path, row.thumbnailPath]) {
        await expect(fs.stat(resolve(root, name))).rejects.toMatchObject({ code: "ENOENT" });
      }
    } finally { await admin!.query("DROP TRIGGER fail_photo"); }
  });

  it("recovers a lost commit acknowledgement using a current locking proof read without compensating committed files", async () => {
    const write = storage.withWriteDatabase;
    const reads: string[] = [];
    const spy = vi.spyOn(storage, "withWriteDatabase").mockImplementation((work, isolation) => write((db) => work({
      ...db,
      async all<Row extends Record<string, unknown>>(sql: string, parameters: storage.QueryValue[] = []) {
        if (sql.includes("SELECT id FROM profile_photo_operations")) reads.push(sql);
        return db.all<Row>(sql, parameters);
      },
    }), isolation));
    spy.mockImplementationOnce(async (work, isolation) => {
      await write(work, isolation);
      throw new Error("synthetic lost commit acknowledgement");
    });
    const result = await upload();
    expect(spy).toHaveBeenNthCalledWith(1, expect.any(Function), "READ COMMITTED");
    expect(reads).toHaveLength(1);
    expect(reads[0]).toMatch(/FOR UPDATE$/);
    expect(result.photo_count).toBe(3);
    expect((await rows("SELECT user_id FROM profile_photo_operations")).map((row) => String(row.user_id))).toEqual(["501"]);
    expect(await rows("SELECT * FROM profile_photo_cleanup")).toEqual([]);
    for (const row of preparations[0].rows) for (const name of [row.path, row.thumbnailPath]) {
      expect((await fs.stat(resolve(root, name))).isFile()).toBe(true);
    }
    expectCanonical(await photos());
  });
});
