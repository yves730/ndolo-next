import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import sharp from "sharp";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import references from "./fixtures/public-references.json";
import me from "./fixtures/auth-me.json";
import attempts from "./fixtures/login-attempts-schema.json";
import { authSchema } from "./support/sanctum-schema";
import { sessionHash, sessionPassword } from "./support/session-fixture";

vi.mock("server-only", () => ({}));
import * as storage from "@/server/database";
import * as cleanup from "@/server/photo-cleanup";
import { prepareRegistrationPhotos } from "@/server/registration-photos";
import { deleteOwnAccount } from "@/server/auth/account-deletion";

const credential = "101|synthetic-messaging-deletion";
const now = new Date("2026-12-30T12:00:00.123Z");
const time = "2026-12-30 12:00:00.123000";
const unavailable = new Error("Account deletion is unavailable");
let directory: string;
let path: string;
let media: Awaited<ReturnType<typeof prepareRegistrationPhotos>>;

function database<T>(work: (db: Database.Database) => T): T {
  const db = new Database(path);
  db.pragma("foreign_keys = ON");
  try { return work(db); } finally { db.close(); }
}
function rows(table: string) { return database((db) => db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all()) as Record<string, unknown>[]; }
function state() {
  return database((db) => Object.fromEntries((db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT IN ('sqlite_sequence','auth_login_attempts') ORDER BY name")
    .all() as { name: string }[]).map(({ name }) => [name, db.prepare(`SELECT * FROM ${name} ORDER BY 1`).all()])));
}
function message(sender: number, receiver: number, match: number | null, deleted: string | null = null) {
  return database((db) => Number(db.prepare(`INSERT INTO messages
    (sender_profile_id,receiver_profile_id,match_id,content,deleted_at) VALUES (?,?,?,'Synthetic shared content',?)`)
    .run(sender, receiver, match, deleted).lastInsertRowid));
}
function event(id: number, recipient: number | null, type = "broadcast", processed: string | null = null) {
  database((db) => db.prepare(`INSERT INTO message_events
    (id,event_type,message_id,recipient_user_id,available_at,created_at,processed_at) VALUES (?,?,?,?,?,?,?)`)
    .run(randomUUID(), type, id, recipient, time, time, processed));
}

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), "ndolo-messaging-deletion-"));
  path = join(directory, "messaging.sqlite");
  for (const [key, value] of Object.entries({ DB_CONNECTION: "sqlite", DB_DATABASE: path, DB_FOREIGN_KEYS: "true",
    NODE_ENV: "test", ACCOUNT_DELETION_ENABLED: "true", HASH_DRIVER: "bcrypt", BCRYPT_ROUNDS: "4" })) vi.stubEnv(key, value);
  for (const key of ["DB_URL", "SANCTUM_TOKEN_PREFIX", "AUTH_ACCESS_TTL_SECONDS"]) vi.stubEnv(key, undefined);
  database((db) => {
    db.exec("CREATE TABLE professions (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE)");
    for (const sql of [...references.schema, ...authSchema.schema, ...me.sqliteSchema, ...attempts.schema]) db.exec(sql);
    for (const id of [501, 702, 703]) db.prepare("INSERT INTO users (id,name,email,password) VALUES (?,'Synthetic',?,?)")
      .run(id, `messaging-${id}@example.invalid`, sessionHash);
    db.exec(`INSERT INTO profiles (id,user_id,deleted_at) VALUES
      (801,501,NULL),(803,501,'2026-01-01 00:00:00'),(802,702,NULL),(804,703,NULL),(805,NULL,NULL);
      INSERT INTO user_matches (id,profile_id,matched_profile_id,status,deleted_at) VALUES
      (1,801,802,'pending',NULL),(2,802,803,'blocked','2026-01-01 00:00:00'),
      (3,802,804,'accepted',NULL),(4,803,804,'declined','2026-01-01 00:00:00')`);
    db.prepare(`INSERT INTO personal_access_tokens (id,tokenable_type,tokenable_id,name,token,abilities,created_at)
      VALUES (101,?,501,'auth_token',?,'["*"]',?)`).run("Modules\\Core\\Models\\User",
      createHash("sha256").update(credential.split("|")[1]).digest("hex"), time);
  });
  const png = await sharp({ create: { width: 32, height: 32, channels: 3, background: "#2468ac" } }).png().toBuffer();
  media = await prepareRegistrationPhotos([{ data: png.toString("base64") }]);
  await media.publish();
  database((db) => db.prepare("INSERT INTO profile_photos (profile_id,path,thumbnail_path) VALUES (801,?,?)")
    .run(media.rows[0].path, media.rows[0].thumbnailPath));
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (media) await media.discard();
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

it.each([
  [801,802,null,null], [802,801,null,null], [803,805,null,time], [805,803,null,time],
  // Match membership alone must block SET NULL even when both message profiles belong to peers.
  [802,804,1,null], [802,804,2,time], [802,804,4,time],
] as const)("refuses linked message %s -> %s / match %s / deleted %s before any destructive write or file cleanup", async (sender, receiver, match, deleted) => {
  const id = message(sender, receiver, match, deleted);
  event(id, null);
  event(id, 702, "notification", time);
  await refusal();
});

it.each(["broadcast", "notification", "reminder"])("refuses a legacy inconsistent %s recipient even on an unrelated pair", async (type) => {
  const id = message(802,804,3,time);
  event(id, 501, type, time);
  await refusal();
});

async function refusal() {
  const before = state();
  const files = media.rows.flatMap((photo) => [photo.path, photo.thumbnailPath]);
  const bytes = files.map((name) => readFileSync(resolve("var/uploads", name)));
  const queue = vi.spyOn(cleanup, "queuePhotoCleanup");
  const flush = vi.spyOn(cleanup, "flushPhotoCleanup");
  const realWrite = storage.withWriteDatabase;
  const writes: string[] = [];
  const reads: string[] = [];
  vi.spyOn(storage, "withWriteDatabase").mockImplementation((work, isolation) => realWrite((db) => work({ ...db,
    async all<T extends Record<string, unknown>>(sql: string, params?: storage.QueryValue[]) { reads.push(sql); return db.all<T>(sql, params); },
    async run(sql, params) { writes.push(sql); return db.run(sql, params); },
  }), isolation));
  await expect(deleteOwnAccount(credential, { password: sessionPassword }, now)).rejects.toEqual(unavailable);
  expect(writes.some((sql) => /^(DELETE|INSERT INTO profile_photo_cleanup|INSERT INTO auth_account_deletions)/.test(sql))).toBe(false);
  expect(queue).not.toHaveBeenCalled();
  expect(flush).not.toHaveBeenCalled();
  expect(reads.findIndex((sql) => sql.includes("FROM messages m")))
    .toBeGreaterThan(reads.indexOf("SELECT password,email FROM users WHERE id=? LIMIT 1"));
  expect(state()).toEqual(before);
  expect(files.map((name) => readFileSync(resolve("var/uploads", name)))).toEqual(bytes);
}

it("permits no-link deletion and preserves peer/orphan messages and every future event byte-for-byte", async () => {
  const id = message(802,804,3,time);
  event(id, null);
  event(id, 703, "notification");
  event(id, 703, "reminder", time);
  event(message(802,805,null), null);
  const before = { messages: rows("messages"), events: rows("message_events") };
  await deleteOwnAccount(credential, { password: sessionPassword }, now);
  expect(rows("users").map((row) => row.id)).toEqual([702,703]);
  expect(rows("profiles").map((row) => row.id)).toEqual([802,804,805]);
  expect(rows("user_matches").map((row) => row.id)).toEqual([3]);
  expect(rows("messages")).toEqual(before.messages);
  expect(rows("message_events")).toEqual(before.events);
});

it("rolls back deletion writes without changing unrelated shared content or files", async () => {
  event(message(802,804,3), null);
  const before = state();
  const files = media.rows.flatMap((photo) => [photo.path, photo.thumbnailPath]);
  const bytes = files.map((name) => readFileSync(resolve("var/uploads", name)));
  const realWrite = storage.withWriteDatabase;
  let injected = false;
  vi.spyOn(storage, "withWriteDatabase").mockImplementation((work, isolation) => realWrite((db) => work({ ...db,
    async run(sql, params) {
      const result = await db.run(sql, params);
      if (sql.startsWith("DELETE FROM users")) { injected = true; throw new Error("synthetic messaging rollback"); }
      return result;
    },
  }), isolation));
  await expect(deleteOwnAccount(credential, { password: sessionPassword }, now)).rejects.toThrow("synthetic messaging rollback");
  expect(injected).toBe(true);
  expect(state()).toEqual(before);
  expect(files.map((name) => readFileSync(resolve("var/uploads", name)))).toEqual(bytes);
});

it("enforces SQLite 012 defaults, enums, event identity and nullable-recipient foreign keys", () => {
  const id = message(802,804,3);
  expect(rows("messages")[0]).toMatchObject({ message_type: "text", delivery_status: "pending", is_read: 0,
    is_blocked: 0, attachments: null, read_at: null, delivered_at: null, created_at: null, updated_at: null, deleted_at: null });
  event(id, null);
  expect(() => event(id, 703)).toThrow(/UNIQUE/);
  expect(() => event(999, null)).toThrow(/FOREIGN KEY/);
  expect(() => event(id, 999, "notification")).toThrow(/FOREIGN KEY/);
  database((db) => {
    for (const column of ["sender_profile_id", "receiver_profile_id", "match_id"]) {
      expect(() => db.exec(`UPDATE messages SET ${column}=999`)).toThrow(/FOREIGN KEY/);
    }
    for (const column of ["message_type", "delivery_status"]) expect(() => db.exec(`UPDATE messages SET ${column}='invalid'`)).toThrow(/CHECK/);
    expect(() => db.exec("UPDATE messages SET content=NULL")).toThrow(/NOT NULL/);
    expect(() => db.exec("UPDATE messages SET attachments='invalid'")).toThrow(/CHECK/);
    db.exec("DELETE FROM user_matches WHERE id=3");
    expect(db.prepare("SELECT match_id FROM messages").get()).toEqual({ match_id: null });
    db.exec("DELETE FROM profiles WHERE id=804");
    expect(db.prepare("SELECT * FROM messages").all()).toEqual([]);
    expect(db.prepare("SELECT * FROM message_events").all()).toEqual([]);
  });
});
