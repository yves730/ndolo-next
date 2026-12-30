import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import references from "./fixtures/public-references.json";
import me from "./fixtures/auth-me.json";
import attempts from "./fixtures/login-attempts-schema.json";
import { authSchema } from "./support/sanctum-schema";
import { sessionHash, sessionPassword } from "./support/session-fixture";

vi.mock("server-only", () => ({}));
import * as storage from "@/server/database";
import { deleteOwnAccount } from "@/server/auth/account-deletion";

const credential = "101|synthetic-matching-deletion";
const now = new Date("2026-12-30T12:00:00.123Z");
const time = "2026-12-30 12:00:00.123000";
let directory: string;
let path: string;

function database<T>(work: (db: Database.Database) => T): T {
  const db = new Database(path);
  db.pragma("foreign_keys = ON");
  try { return work(db); } finally { db.close(); }
}
function rows(table: string) { return database((db) => db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all()) as Record<string, unknown>[]; }
function state() {
  return Object.fromEntries(["users", "profiles", "personal_access_tokens", "user_matches", "matching_events",
    "auth_account_deletions", "profile_photo_cleanup"].map((table) => [table, rows(table)]));
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "ndolo-matching-deletion-"));
  path = join(directory, "matching.sqlite");
  database((db) => {
    db.exec("CREATE TABLE professions (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE)");
    for (const sql of [...references.schema, ...authSchema.schema, ...me.sqliteSchema, ...attempts.schema]) db.exec(sql);
    // No registration, mail worker or provider: direct synthetic accounts with a real fixture password hash.
    for (const id of [501, 702, 703]) db.prepare("INSERT INTO users (id,name,email,password) VALUES (?,'Synthetic',?,?)")
      .run(id, `matching-${id}@example.invalid`, sessionHash);
    db.exec(`INSERT INTO profiles (id,user_id,deleted_at) VALUES
      (801,501,NULL),(803,501,'2026-01-01 00:00:00'),(802,702,NULL),(804,703,NULL)`);
    db.prepare(`INSERT INTO personal_access_tokens (id,tokenable_type,tokenable_id,name,token,abilities,created_at)
      VALUES (101,?,501,'auth_token',?,'["*"]',?)`).run("Modules\\Core\\Models\\User",
      createHash("sha256").update(credential.split("|")[1]).digest("hex"), time);
    for (const [id, source, target, status, deleted] of [
      [1,801,802,"pending",null], [2,802,801,"accepted",time],
      [3,803,804,"declined",time], [4,804,803,"blocked",null],
      [5,802,804,"accepted",null], [6,804,802,"pending",time],
    ] as const) db.prepare(`INSERT INTO user_matches
      (id,profile_id,matched_profile_id,status,deleted_at) VALUES (?,?,?,?,?)`).run(id, source, target, status, deleted);
    // Relation ownership alone must erase these events, even with an unrelated sender and recipient.
    for (const match of [1,2,3,4]) db.prepare(`INSERT INTO matching_events
      (id,event_type,match_id,sender_profile_id,recipient_user_id,created_at) VALUES (?,'like',?,802,703,?)`)
      .run(randomUUID(), match, time);
    for (const [type, sender, recipient, match, processed] of [
      ["recipient",802,501,5,null], ["sender",803,703,5,time],
      ["keep",802,703,5,null], ["keep",804,702,6,time],
    ] as const) db.prepare(`INSERT INTO matching_events
      (id,event_type,match_id,sender_profile_id,recipient_user_id,created_at,processed_at) VALUES (?,?,?,?,?,?,?)`)
      .run(randomUUID(), type, match, sender, recipient, time, processed);
  });
  for (const [key, value] of Object.entries({ DB_CONNECTION: "sqlite", DB_DATABASE: path, DB_FOREIGN_KEYS: "true",
    NODE_ENV: "test", ACCOUNT_DELETION_ENABLED: "true", HASH_DRIVER: "bcrypt", BCRYPT_ROUNDS: "4" })) vi.stubEnv(key, value);
  for (const key of ["DB_URL", "SANCTUM_TOKEN_PREFIX", "AUTH_ACCESS_TTL_SECONDS"]) vi.stubEnv(key, undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

it("erases both directions and archived matching data before profiles, preserving all unrelated pairs and peers", async () => {
  const before = state();
  const writes: string[] = [];
  const realWrite = storage.withWriteDatabase;
  vi.spyOn(storage, "withWriteDatabase").mockImplementation((work, isolation) => realWrite((db) => work({ ...db,
    async run(sql, params) {
      if (sql.startsWith("DELETE FROM user_matches")) {
        expect(await db.all("SELECT id FROM matching_events WHERE event_type<>'keep'")).toEqual([]);
      }
      if (sql === "DELETE FROM profiles WHERE user_id=?") {
        expect(await db.all("SELECT id FROM user_matches WHERE id<=4")).toEqual([]);
      }
      writes.push(sql);
      return db.run(sql, params);
    },
  }), isolation));
  await deleteOwnAccount(credential, { password: sessionPassword }, now);
  const after = state();
  expect(after.users).toEqual(before.users.filter((row) => row.id !== 501));
  expect(after.profiles).toEqual(before.profiles.filter((row) => row.user_id !== 501));
  expect(after.user_matches).toEqual(before.user_matches.filter((row) => Number(row.id) >= 5));
  expect(after.matching_events).toEqual(before.matching_events.filter((row) => row.event_type === "keep"));
  expect(after.personal_access_tokens).toEqual([]);
  expect(after.auth_account_deletions).toEqual([{ id: expect.any(String), created_at: time }]);
  expect(writes.findIndex((sql) => sql.startsWith("DELETE FROM matching_events")))
    .toBeLessThan(writes.findIndex((sql) => sql.startsWith("DELETE FROM user_matches")));
  expect(writes.findIndex((sql) => sql.startsWith("DELETE FROM user_matches")))
    .toBeLessThan(writes.indexOf("DELETE FROM profiles WHERE user_id=?"));
});

it.each(["DELETE FROM matching_events", "DELETE FROM user_matches", "INSERT INTO auth_account_deletions", "DELETE FROM users"])
  ("rolls matching data, credentials and the deletion marker back after %s", async (target) => {
    const before = state();
    const realWrite = storage.withWriteDatabase;
    let injected = false;
    vi.spyOn(storage, "withWriteDatabase").mockImplementation((work, isolation) => realWrite((db) => work({ ...db,
      async run(sql, params) {
        const result = await db.run(sql, params);
        if (sql.startsWith(target)) { injected = true; throw new Error("synthetic matching rollback"); }
        return result;
      },
    }), isolation));
    await expect(deleteOwnAccount(credential, { password: sessionPassword }, now)).rejects.toThrow("synthetic matching rollback");
    expect(injected).toBe(true);
    expect(state()).toEqual(before);
  });

it.each(["payments", "legacy_messages", "trigger"])("still refuses unsupported %s without erasing matching data", async (kind) => {
  database((db) => db.exec(kind === "trigger"
    ? "CREATE TRIGGER unknown_cleanup AFTER DELETE ON users BEGIN DELETE FROM user_matches; END"
    : `CREATE TABLE ${kind} (id INTEGER PRIMARY KEY, match_id INTEGER REFERENCES user_matches(id) ON DELETE CASCADE)`));
  const before = state();
  await expect(deleteOwnAccount(credential, { password: sessionPassword }, now)).rejects.toThrow("Account deletion is unavailable");
  expect(state()).toEqual(before);
});

it("retains directed uniqueness across soft deletion and enforces event identity and foreign keys", () => {
  database((db) => {
    expect(() => db.exec("INSERT INTO user_matches (profile_id,matched_profile_id) VALUES (802,801)")).toThrow(/UNIQUE/);
    expect(() => db.exec("INSERT INTO user_matches (profile_id,matched_profile_id,status) VALUES (801,804,'unknown')")).toThrow(/CHECK/);
    expect(() => db.exec("INSERT INTO user_matches (profile_id,matched_profile_id) VALUES (801,999)")).toThrow(/FOREIGN KEY/);
    expect(() => db.prepare(`INSERT INTO matching_events (id,event_type,match_id,sender_profile_id,recipient_user_id,created_at)
      VALUES (?,'keep',5,802,703,?)`).run(randomUUID(), time)).toThrow(/UNIQUE/);
    expect(() => db.prepare(`INSERT INTO matching_events (id,event_type,match_id,sender_profile_id,recipient_user_id,created_at)
      VALUES (?,'new',999,802,703,?)`).run(randomUUID(), time)).toThrow(/FOREIGN KEY/);
  });
});
