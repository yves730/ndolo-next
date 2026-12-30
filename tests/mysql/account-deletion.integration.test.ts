import { createHash, randomBytes, randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import { resolve } from "node:path";
import { createConnection, type Connection, type RowDataPacket } from "mysql2/promise";
import Mail from "nodemailer/lib/mailer/index.js";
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
import { sessionEmail, sessionHash, sessionPassword } from "../support/session-fixture";

vi.mock("server-only", () => ({}));
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  return { ...actual, rm: vi.fn(actual.rm) };
});

import * as storage from "@/server/database";
import * as images from "@/server/registration-photos";
import { deleteOwnAccount } from "@/server/auth/account-deletion";
import { UnauthenticatedError } from "@/server/auth/errors";
import { requestPasswordReset, resetAccountPassword } from "@/server/auth/password-recovery";
import { deliverPasswordResetMail, openPasswordResetToken } from "@/server/auth/password-mail";
import { authSubjectBucket } from "@/server/auth/login-rate-limit";
import { createMobileSession, refreshMobileSession } from "@/server/auth/mobile-sessions";
import { verifyDatabaseSanctumPersonalToken } from "@/server/auth/sanctum-database";
import { loginAccount, InvalidCredentialsError } from "@/server/auth/sessions";
import { mutateOwnPhotos } from "@/server/profile-photos";
import { flushPhotoCleanup } from "@/server/photo-cleanup";
import { sqlAuthTime } from "@/server/auth/time";
import { DELETE } from "@/app/api/v1/auth/delete-account/route";

const databaseName = `ndolo_next_test_${process.pid}_${randomBytes(6).toString("hex")}`;
const credential = "101|synthetic-old-A";
const input = { password: sessionPassword };
const root = resolve(process.cwd(), "var", "uploads");
const preparations: Awaited<ReturnType<typeof images.prepareRegistrationPhotos>>[] = [];
const tables = ["users", "profiles", "profile_photos", "interest_profile", "personality_trait_profile", "personal_access_tokens",
  "auth_refresh_sessions", "auth_session_access_tokens", "auth_password_resets", "auth_password_mail",
  "auth_registration_operations", "profile_photo_operations", "profile_photo_cleanup", "auth_account_deletions", "auth_social_identities",
  "user_matches", "matching_events", "messages", "message_events"];
const sharedTables = ["profile_locations", "interests", "personality_traits", "professions", "denominations", "churches",
  "church_practices", "denomination_practices", "settings", "auth_phone_challenges", "auth_social_challenges"];
let admin: Connection | undefined;
let created = false;
let now: Date;
let png: string;

async function rows(sql: string, parameters: (string | number)[] = []) { return (await admin!.execute<RowDataPacket[]>(sql, parameters))[0]; }
async function state(names = tables) {
  const result: Record<string, RowDataPacket[]> = {};
  for (const table of names) result[table] = await rows(`SELECT * FROM ${table} ORDER BY 1`);
  return result;
}
function request(password = sessionPassword, token: string | null = credential) {
  return new Request("http://localhost/api/v1/auth/delete-account", { method: "DELETE",
    headers: { "Content-Type": "application/json", ...(token === null ? {} : { Authorization: `Bearer ${token}` }) }, body: JSON.stringify({ password }) });
}
async function files(paths: string[], present: boolean) {
  expect(paths.length).toBeGreaterThan(0);
  for (const name of paths) {
    if (present) expect((await fs.stat(resolve(root, name))).isFile()).toBe(true);
    else await expect(fs.stat(resolve(root, name))).rejects.toMatchObject({ code: "ENOENT" });
  }
}
async function media() {
  const prepared = await images.prepareRegistrationPhotos([{ data: png }, { data: png }]);
  await prepared.publish();
  for (const [index, photo] of prepared.rows.entries()) await admin!.execute(`INSERT INTO profile_photos
    (profile_id,path,thumbnail_path,is_main,\`order\`) VALUES (?,?,?,1,0)`, [index === 0 ? 801 : 803, photo.path, photo.thumbnailPath]);
  return prepared.rows.flatMap((photo) => [photo.path, photo.thumbnailPath]);
}
async function graph() {
  const own = await storage.withWriteDatabase((db) => createMobileSession(db, "501", sessionHash, now));
  const other = await storage.withWriteDatabase((db) => createMobileSession(db, "702", sessionHash, now));
  await requestPasswordReset({ email: sessionEmail }, now);
  const [mail] = await rows("SELECT reset_id,encrypted_token FROM auth_password_mail");
  for (const table of ["auth_registration_operations", "profile_photo_operations"]) for (const owner of [501, 702]) {
    await admin!.execute(`INSERT INTO ${table} (id,user_id,created_at) VALUES (?,?,?)`, [randomUUID(), owner, sqlAuthTime(now)]);
  }
  return { own, other, proof: openPasswordResetToken(mail.encrypted_token, mail.reset_id), paths: await media() };
}

beforeAll(async () => {
  const config = mysqlConfig();
  if (!["127.0.0.1", "localhost", "::1"].includes(config.host) || config.database !== "ndolo_next_recipe") {
    throw new Error("Account deletion tests require the dedicated loopback recipe configuration");
  }
  admin = await createConnection({ ...config, database: undefined, connectTimeout: 5000 });
  await admin.query(`CREATE DATABASE \`${databaseName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`);
  created = true;
  await admin.query(`USE \`${databaseName}\``);
  await admin.query("SET SESSION time_zone = '+00:00'");
  for (const sql of [...migration001, ...migration002, ...migration003, ...migration004, ...migration005,
    ...migration006, ...migration007, ...migration008, ...migration009, ...migration010, ...migration011, ...migration012]) await admin.query(sql);
  png = (await sharp({ create: { width: 32, height: 32, channels: 3, background: "#2468ac" } }).png().toBuffer()).toString("base64");
});
afterAll(async () => {
  if (!admin) return;
  try { if (created) await admin.query(`DROP DATABASE \`${databaseName}\``); }
  finally { await admin.end(); }
});
beforeEach(async () => {
  for (const table of ["message_events", "messages", "matching_events", "user_matches"]) await admin!.query(`DELETE FROM ${table}`);
  now = new Date();
  for (const [key, value] of Object.entries({ DB_CONNECTION: "mysql", DB_DATABASE: databaseName, ACCOUNT_DELETION_ENABLED: "true",
    APP_URL: "http://localhost:3000", HASH_DRIVER: "bcrypt", BCRYPT_ROUNDS: "4", PASSWORD_RESET_ENCRYPTION_KEY: "a".repeat(64),
    MAIL_MAILER: "smtp", MAIL_HOST: "127.0.0.1", MAIL_PORT: "2525", MAIL_ENCRYPTION: "none", MAIL_FROM_ADDRESS: "fixture@example.invalid",
    PASSWORD_RESET_URL: "http://127.0.0.1/reset" })) vi.stubEnv(key, value);
  for (const key of ["DB_URL", "PUBLIC_STORAGE_URL", "SANCTUM_TOKEN_PREFIX", "AUTH_ACCESS_TTL_SECONDS", "AUTH_REFRESH_TTL_SECONDS", "MAIL_USERNAME", "MAIL_PASSWORD"]) vi.stubEnv(key, undefined);
  for (const table of ["auth_social_identities", "auth_social_challenges", "auth_account_deletions", "auth_password_mail", "auth_password_resets", "auth_registration_operations", "auth_phone_challenges",
    "profile_photo_cleanup", "profile_photo_operations", "auth_session_access_tokens", "auth_refresh_sessions", "auth_login_attempts", "profile_photos",
    "interest_profile", "personality_trait_profile", "settings", "denomination_practices", "churches", "profiles", "profile_locations",
    "church_practices", "denominations", "interests", "personality_traits", "professions", "personal_access_tokens", "users"]) await admin!.query(`DELETE FROM \`${table}\``);
  await admin!.query("INSERT INTO professions (id,name) VALUES (42,'Architecte')");
  for (const sql of [...references.data, ...me.data]) await admin!.query(sql);
  await admin!.execute("UPDATE users SET password=?", [sessionHash]);
  await admin!.query("DELETE FROM profile_photos WHERE profile_id=801");
  await admin!.query("INSERT INTO profiles (id,user_id,denomination_id,deleted_at) VALUES (803,501,30,'2026-01-01 00:00:00')");
  await admin!.query("INSERT INTO interest_profile (profile_id,interest_id) VALUES (803,8),(802,8)");
  await admin!.query("INSERT INTO personality_trait_profile (profile_id,personality_trait_id) VALUES (801,7),(803,41),(802,7)");
  for (const [id, owner, model, secret] of [[101,501,"Modules\\Core\\Models\\User","synthetic-old-A"],
    [102,501,"Modules\\Core\\Models\\User","synthetic-old-B"], [103,702,"Modules\\Core\\Models\\User","synthetic-other-owner"],
    [104,501,"Unrelated\\Model","synthetic-other-model"]] as const) await admin!.execute(`INSERT INTO personal_access_tokens
      (id,tokenable_type,tokenable_id,name,token,abilities,created_at) VALUES (?,?,?,'auth_token',?,'["*"]','2026-01-01 00:00:00')`,
  [id, model, owner, createHash("sha256").update(secret).digest("hex")]);
  const prepare = images.prepareRegistrationPhotos;
  vi.spyOn(images, "prepareRegistrationPhotos").mockImplementation(async (photos) => {
    const prepared = await prepare(photos);
    preparations.push(prepared);
    return prepared;
  });
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => {
  vi.restoreAllMocks();
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  vi.mocked(fs.rm).mockImplementation(actual.rm);
  // Only UUID files prepared by this test may be discarded.
  for (const prepared of preparations.splice(0)) await prepared.discard();
  vi.unstubAllEnvs();
});

describe("own account deletion on isolated migrated MariaDB/MySQL", () => {
  it.each([
    [801,802,null,null], [802,801,null,null], [803,802,null,"2026-01-01 00:00:00"],
    [802,803,null,"2026-01-01 00:00:00"], [802,804,1,null], [802,804,2,"2026-01-01 00:00:00"],
    [802,804,3,"2026-01-01 00:00:00"],
  ] as const)("messaging 012 refuses sender=%s receiver=%s match=%s deleted=%s before cleanup", async (sender, receiver, match, deleted) => {
    const paths = await media();
    await admin!.query("INSERT INTO profiles (id,user_id) VALUES (804,702)");
    await admin!.query(`INSERT INTO user_matches (id,profile_id,matched_profile_id,status,deleted_at) VALUES
      (1,801,802,'pending',NULL),(2,802,803,'blocked','2026-01-01 00:00:00'),(3,803,804,'declined','2026-01-01 00:00:00')`);
    await admin!.execute(`INSERT INTO messages (id,sender_profile_id,receiver_profile_id,match_id,content,deleted_at)
      VALUES (1,?,?,?,'Synthetic shared content',?)`, [sender, receiver, match, deleted]);
    await admin!.execute(`INSERT INTO message_events (id,event_type,message_id,recipient_user_id,available_at,created_at)
      VALUES (?,'broadcast',1,NULL,?,?)`, [randomUUID(), sqlAuthTime(now), sqlAuthTime(now)]);
    const before = await state();
    const writes: string[] = [];
    const reads: string[] = [];
    const realWrite = storage.withWriteDatabase;
    vi.spyOn(storage, "withWriteDatabase").mockImplementation((work, isolation) => realWrite((db) => work({ ...db,
      async all<T extends Record<string, unknown>>(sql: string, params?: storage.QueryValue[]) {
        reads.push(sql);
        if (sql.includes("FROM messages m") || sql.includes("FROM message_events WHERE")) {
          expect(isolation).toBe("READ COMMITTED");
          expect(sql).not.toMatch(/FOR UPDATE$/);
        }
        return db.all<T>(sql, params);
      },
      async run(sql, params) { writes.push(sql); return db.run(sql, params); },
    }), isolation));
    const response = await DELETE(request());
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ success: false, message: "Service temporarily unavailable" });
    expect(writes.some((sql) => /^(DELETE|INSERT INTO profile_photo_cleanup|INSERT INTO auth_account_deletions)/.test(sql))).toBe(false);
    expect(reads.findIndex((sql) => sql.includes("FROM messages m")))
      .toBeGreaterThan(reads.indexOf("SELECT password,email FROM users WHERE id=? LIMIT 1 FOR UPDATE"));
    expect(await state()).toEqual(before);
    await files(paths, true);
  });

  it.each(["broadcast", "notification", "reminder"])("messaging 012 refuses legacy inconsistent %s recipients on unrelated messages", async (type) => {
    const paths = await media();
    await admin!.query("INSERT INTO profiles (id,user_id) VALUES (804,NULL)");
    await admin!.query("INSERT INTO messages (id,sender_profile_id,receiver_profile_id,content) VALUES (1,802,804,'Synthetic orphan pair')");
    await admin!.execute(`INSERT INTO message_events (id,event_type,message_id,recipient_user_id,available_at,created_at,processed_at)
      VALUES (?,?,1,501,?,?,?)`, [randomUUID(), type, sqlAuthTime(now), sqlAuthTime(now), sqlAuthTime(now)]);
    const before = await state();
    const response = await DELETE(request());
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ success: false, message: "Service temporarily unavailable" });
    expect(await state()).toEqual(before);
    await files(paths, true);
  });

  it("messaging 012 permits no-link deletion and rollback without touching peer events or orphan recipients", async () => {
    const paths = await media();
    await admin!.query("INSERT INTO profiles (id,user_id) VALUES (804,NULL)");
    await admin!.query("INSERT INTO user_matches (id,profile_id,matched_profile_id) VALUES (1,801,802),(2,802,804)");
    await admin!.query("INSERT INTO messages (id,sender_profile_id,receiver_profile_id,match_id,content) VALUES (1,802,804,2,'Synthetic peer content')");
    for (const [type, recipient] of [["broadcast",null],["notification",702],["reminder",702]] as const) {
      await admin!.execute(`INSERT INTO message_events (id,event_type,message_id,recipient_user_id,available_at,created_at)
        VALUES (?,?,1,?,?,?)`, [randomUUID(), type, recipient, sqlAuthTime(now), sqlAuthTime(now)]);
    }
    const before = await state();
    const realWrite = storage.withWriteDatabase;
    let injected = false;
    const spy = vi.spyOn(storage, "withWriteDatabase").mockImplementation((work, isolation) => realWrite((db) => work({ ...db,
      async run(sql, params) {
        const result = await db.run(sql, params);
        if (sql.startsWith("DELETE FROM users")) { injected = true; throw new Error("synthetic messaging rollback"); }
        return result;
      },
    }), isolation));
    await expect(deleteOwnAccount(credential, input, now)).rejects.toThrow("synthetic messaging rollback");
    expect(injected).toBe(true);
    expect(await state()).toEqual(before);
    await files(paths, true);
    spy.mockRestore();
    await deleteOwnAccount(credential, input, now);
    expect(await rows("SELECT * FROM messages ORDER BY 1")).toEqual(before.messages);
    expect(await rows("SELECT * FROM message_events ORDER BY 1")).toEqual(before.message_events);
    expect(await rows("SELECT id FROM user_matches ORDER BY 1")).toEqual([{ id: "2" }]);
    await files(paths, false);
  });

  it.each(["sender", "receiver"])("messaging 012 sees a committed send after waiting on both participant users as %s", async (role) => {
    const paths = await media();
    await admin!.query("INSERT INTO user_matches (id,profile_id,matched_profile_id) VALUES (1,801,802)");
    let requested!: () => void;
    const lockRequested = new Promise<void>((resolve) => { requested = resolve; });
    const realWrite = storage.withWriteDatabase;
    const writes: string[] = [];
    vi.spyOn(storage, "withWriteDatabase").mockImplementation((work, isolation) => realWrite((db) => work({ ...db,
      async all<T extends Record<string, unknown>>(sql: string, params?: storage.QueryValue[]) {
        const result = db.all<T>(sql, params);
        if (sql === "SELECT password,email FROM users WHERE id=? LIMIT 1 FOR UPDATE") requested();
        if (sql.includes("FROM messages m")) {
          expect(isolation).toBe("READ COMMITTED");
          expect(sql).not.toMatch(/FOR UPDATE$/);
        }
        return result;
      },
      async run(sql, params) { writes.push(sql); return db.run(sql, params); },
    }), isolation));
    // Model the send contract, not its business implementation: lock both participant users first.
    await admin!.beginTransaction();
    await rows("SELECT id FROM users WHERE id IN (501,702) ORDER BY id FOR UPDATE");
    const pending = Promise.allSettled([deleteOwnAccount(credential, input, now)]);
    try {
      await Promise.race([lockRequested, pending.then(() => { throw new Error("Deletion did not request the actor lock"); })]);
      await admin!.execute(`INSERT INTO messages (id,sender_profile_id,receiver_profile_id,match_id,content)
        VALUES (1,?,?,1,'Synthetic concurrent send')`, role === "sender" ? [801,802] : [802,801]);
      await admin!.execute(`INSERT INTO message_events (id,event_type,message_id,recipient_user_id,available_at,created_at)
        VALUES (?,'broadcast',1,NULL,?,?)`, [randomUUID(), sqlAuthTime(now), sqlAuthTime(now)]);
      await admin!.commit();
    } finally { await admin!.rollback(); }
    const [result] = await pending;
    expect(result.status).toBe("rejected");
    if (result.status === "rejected") expect(result.reason).toEqual(new Error("Account deletion is unavailable"));
    expect(writes.some((sql) => /^(DELETE|INSERT INTO profile_photo_cleanup|INSERT INTO auth_account_deletions)/.test(sql))).toBe(false);
    expect(await rows("SELECT id FROM messages")).toEqual([{ id: "1" }]);
    expect(await rows("SELECT id FROM users WHERE id=501")).toEqual([{ id: "501" }]);
    expect(await rows("SELECT * FROM profile_photo_cleanup")).toEqual([]);
    await files(paths, true);
  });

  it("messaging 012 prevents a send queued behind deletion from restoring shared content", async () => {
    let locked!: () => void;
    let release!: () => void;
    const hasLock = new Promise<void>((resolve) => { locked = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const realWrite = storage.withWriteDatabase;
    vi.spyOn(storage, "withWriteDatabase").mockImplementation((work, isolation) => realWrite((db) => work({ ...db,
      async all<T extends Record<string, unknown>>(sql: string, params?: storage.QueryValue[]) {
        const result = await db.all<T>(sql, params);
        if (sql === "SELECT password,email FROM users WHERE id=? LIMIT 1 FOR UPDATE") {
          locked();
          await gate;
        }
        return result;
      },
    }), isolation));
    const deletion = Promise.allSettled([deleteOwnAccount(credential, input, now)]);
    await Promise.race([hasLock, deletion.then(() => { throw new Error("Deletion did not acquire the actor lock"); })]);
    let participants: RowDataPacket[];
    try {
      await admin!.beginTransaction();
      const sending = rows("SELECT id FROM users WHERE id IN (501,702) ORDER BY id FOR UPDATE");
      release();
      participants = await sending;
      // A sender must revalidate both locked users before resolving profiles or inserting anything.
      expect(participants).toEqual([{ id: "702" }]);
      await admin!.rollback();
    } finally {
      release();
      await admin!.rollback();
    }
    expect((await deletion)[0].status).toBe("fulfilled");
    expect(await rows("SELECT * FROM messages")).toEqual([]);
    expect(await rows("SELECT * FROM message_events")).toEqual([]);
    expect(await rows("SELECT id FROM users WHERE id=501")).toEqual([]);
  });

  it("enforces HTTP credentials then erases all owned profiles/auth while preserving unrelated data and retrying durable cleanup", async () => {
    const { own, other, proof, paths } = await graph();
    const before = await state();
    const shared = await state(sharedTables);
    expect((await DELETE(request("wrong-password"))).status).toBe(422);
    expect((await DELETE(request(sessionPassword, null))).status).toBe(401);
    vi.stubEnv("ACCOUNT_DELETION_ENABLED", "false");
    expect((await DELETE(request())).status).toBe(503);
    vi.stubEnv("ACCOUNT_DELETION_ENABLED", "true");
    await admin!.query("UPDATE users SET password='' WHERE id=501");
    expect((await DELETE(request())).status).toBe(422);
    await admin!.execute("UPDATE users SET password=? WHERE id=501", [sessionHash]);
    expect(await state()).toEqual(before);
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.mocked(fs.rm).mockImplementation(async (target, options) => {
      if (paths.some((name) => resolve(root, name) === String(target))) throw new Error("synthetic disk failure");
      return actual.rm(target, options);
    });
    const response = await DELETE(request(sessionPassword, own.token));
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await response.json()).toEqual({ success: true, message: expect.any(String) });
    const after = await state();
    expect(after.users).toEqual(before.users.filter((row) => row.id === "702"));
    expect(after.profiles).toEqual(before.profiles.filter((row) => row.user_id !== "501"));
    for (const table of ["profile_photos", "interest_profile", "personality_trait_profile"]) expect(after[table]).toEqual(before[table].filter((row) => row.profile_id === "802"));
    expect(after.personal_access_tokens).toEqual(before.personal_access_tokens.filter((row) => row.tokenable_id !== "501" || row.tokenable_type !== "Modules\\Core\\Models\\User"));
    for (const table of ["auth_refresh_sessions", "auth_registration_operations", "profile_photo_operations"]) expect(after[table]).toEqual(before[table].filter((row) => row.user_id === "702"));
    expect(after.auth_session_access_tokens).toEqual(before.auth_session_access_tokens.filter((row) => after.auth_refresh_sessions.some((family) => family.id === row.session_id)));
    expect(after.auth_password_resets).toEqual([]);
    expect(after.auth_password_mail).toEqual([]);
    expect(after.auth_account_deletions).toEqual([{ id: expect.stringMatching(/^[0-9a-f-]{36}$/), created_at: expect.any(String) }]);
    expect(await state(sharedTables)).toEqual(shared);
    expect(after.profile_photo_cleanup).toHaveLength(4);
    await files(paths, true);
    vi.mocked(fs.rm).mockImplementation(actual.rm);
    expect(await flushPhotoCleanup()).toEqual({ processed: 4, deferred: 0 });
    await files(paths, false);
    expect(await verifyDatabaseSanctumPersonalToken(own.token)).toBeNull();
    expect(await verifyDatabaseSanctumPersonalToken(other.token)).not.toBeNull();
    await expect(refreshMobileSession(own.refreshToken)).rejects.toBeInstanceOf(UnauthenticatedError);
    await expect(resetAccountPassword({ token: proof, password: "new-password-42" })).rejects.toMatchObject({ status: 400 });
    expect((await DELETE(request())).status).toBe(401);
  });

  it.each(["password", "social", "unknown"])("refuses cross-owner identity cascades even for a %s family", async (mode) => {
    const paths = await media();
    const identityId = randomUUID();
    await admin!.execute("INSERT INTO auth_social_identities (id,provider,subject,user_id,created_at) VALUES (?,'google','own-subject',501,?)",
      [identityId, sqlAuthTime(now)]);
    const peer = await storage.withWriteDatabase((db) => createMobileSession(db, "702", sessionHash, now));
    await admin!.execute("UPDATE auth_refresh_sessions SET auth_method=?,social_identity_id=? WHERE id=?",
      [mode, identityId, peer.refreshToken.split(".")[1]]);
    const before = await state();
    const shared = await state(sharedTables);
    const realWrite = storage.withWriteDatabase;
    const writes: string[] = [];
    vi.spyOn(storage, "withWriteDatabase").mockImplementation((work, isolation) => realWrite((db) => work({ ...db,
      async run(sql, params) { writes.push(sql); return db.run(sql, params); },
    }), isolation));
    const response = await DELETE(request());
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ success: false, message: "Service temporarily unavailable" });
    expect(writes.some((sql) => /^(DELETE|INSERT INTO profile_photo_cleanup|INSERT INTO auth_account_deletions)/.test(sql))).toBe(false);
    expect(await state()).toEqual(before);
    expect(await state(sharedTables)).toEqual(shared);
    await files(paths, true);
  });

  it("refuses unknown domains, extra erased columns, triggers and legacy media without partial erasure", async () => {
    const paths = await media();
    for (const [setup, cleanup] of [
      ["CREATE TABLE payments (id BIGINT PRIMARY KEY) ENGINE=InnoDB", "DROP TABLE payments"],
      ["ALTER TABLE users ADD COLUMN billing_id VARCHAR(255)", "ALTER TABLE users DROP COLUMN billing_id"],
      ["ALTER TABLE settings ADD COLUMN account_email VARCHAR(255)", "ALTER TABLE settings DROP COLUMN account_email"],
      ["CREATE TRIGGER unsupported AFTER DELETE ON users FOR EACH ROW DELETE FROM settings", "DROP TRIGGER unsupported"],
      ["INSERT INTO profile_photos (id,profile_id,path) VALUES (99999,803,'profile-photos/main.jpg')", "DELETE FROM profile_photos WHERE id=99999"],
    ]) {
      await admin!.query(setup);
      const before = await state();
      try {
        expect((await DELETE(request())).status).toBe(503);
        expect(await state()).toEqual(before);
        await files(paths, true);
      } finally { await admin!.query(cleanup); }
    }
  });

  it("refuses an incoming cross-schema cascading FK without erasing the account or its external child", async () => {
    const childDatabaseName = `${databaseName}_incoming`;
    let childCreated = false;
    const paths = await media();
    try {
      await admin!.query(`CREATE DATABASE \`${childDatabaseName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`);
      childCreated = true;
      await admin!.query(`CREATE TABLE \`${childDatabaseName}\`.account_children (
        id BIGINT UNSIGNED NOT NULL PRIMARY KEY, user_id BIGINT UNSIGNED NOT NULL,
        CONSTRAINT incoming_user_fk FOREIGN KEY (user_id) REFERENCES \`${databaseName}\`.users (id) ON DELETE CASCADE
      ) ENGINE=InnoDB`);
      await admin!.query(`INSERT INTO \`${childDatabaseName}\`.account_children (id,user_id) VALUES (1,501)`);
      const before = await state();
      const children = await rows(`SELECT * FROM \`${childDatabaseName}\`.account_children ORDER BY id`);
      expect(children).toEqual([{ id: "1", user_id: "501" }]);
      const response = await DELETE(request());
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ success: false, message: "Service temporarily unavailable" });
      expect(await state()).toEqual(before);
      expect(await rows(`SELECT * FROM \`${childDatabaseName}\`.account_children ORDER BY id`)).toEqual(children);
      await files(paths, true);
    } finally {
      // Remove our incoming FK before the primary fixture is cleaned or dropped.
      if (childCreated) await admin!.query(`DROP DATABASE \`${childDatabaseName}\``);
    }
  });

  it("rolls back each write stage through db.run fault injection, never unsupported SQL triggers", async () => {
    const { paths } = await graph();
    const realWrite = storage.withWriteDatabase;
    for (const target of ["INSERT INTO profile_photo_cleanup", ...["interest_profile", "personality_trait_profile", "profile_photos", "profiles",
      "personal_access_tokens", "auth_refresh_sessions", "auth_social_identities", "auth_password_resets", "auth_registration_operations", "profile_photo_operations", "auth_login_attempts"].map((table) => `DELETE FROM ${table} WHERE`),
      "INSERT INTO auth_account_deletions", "DELETE FROM users WHERE"]) {
      await admin!.query("DELETE FROM auth_login_attempts");
      const before = await state();
      let injected = false;
      const spy = vi.spyOn(storage, "withWriteDatabase").mockImplementation((work, isolation) => realWrite((db) => work({ ...db,
        async run(sql, parameters) {
          const result = await db.run(sql, parameters);
          if (sql.startsWith(target)) { injected = true; throw new Error("synthetic deletion stage failure"); }
          return result;
        },
      }), isolation));
      try {
        await expect(deleteOwnAccount(credential, input, now)).rejects.toThrow("synthetic deletion stage failure");
        expect(injected, target).toBe(true);
        expect(await state(), target).toEqual(before);
        await files(paths, true);
      } finally { spy.mockRestore(); }
    }
  });

  it.each(["committed", "rolled back", "unknown"] as const)("uses a current locking marker probe after lost commit acknowledgement: %s", async (outcome) => {
    const paths = await media();
    const before = await state();
    const realWrite = storage.withWriteDatabase;
    let attempted = false;
    let probes = 0;
    vi.spyOn(storage, "withWriteDatabase").mockImplementation(async (work, isolation) => {
      if (!attempted && isolation === "READ COMMITTED") {
        attempted = true;
        await realWrite(async (db) => {
          const result = await work(db);
          await files(paths, true);
          if (outcome === "rolled back") throw new Error("synthetic commit failure");
          return result;
        }, isolation);
        throw new Error("synthetic lost acknowledgement");
      }
      return realWrite((db) => work({ ...db, async all<T extends Record<string, unknown>>(sql: string, parameters?: storage.QueryValue[]) {
        if (sql.startsWith("SELECT id FROM auth_account_deletions")) {
          expect(sql).toMatch(/FOR UPDATE$/);
          probes++;
          await files(paths, true);
          if (outcome === "unknown") throw new Error("synthetic probe outage");
        }
        return db.all<T>(sql, parameters);
      } }), isolation);
    });
    const response = await DELETE(request());
    expect(attempted).toBe(true);
    expect(probes).toBe(1);
    expect(response.status).toBe(outcome === "committed" ? 200 : 503);
    if (outcome === "rolled back") expect(await state()).toEqual(before);
    else expect(await rows("SELECT id FROM users WHERE id=501")).toEqual([]);
    await files(paths, outcome !== "committed");
    if (outcome === "unknown") expect(await rows("SELECT path FROM profile_photo_cleanup")).toHaveLength(4);
  });

  it("serializes verified login, refresh, reset and upload behind deletion without restoring data or valid credentials", async () => {
    const { own, proof, paths } = await graph();
    const realWrite = storage.withWriteDatabase;
    let locked!: () => void;
    let release!: () => void;
    let queued!: () => void;
    const hasLock = new Promise<void>((resolve) => { locked = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const allQueued = new Promise<void>((resolve) => { queued = resolve; });
    let holding = false;
    let competitors = 0;
    vi.spyOn(storage, "withWriteDatabase").mockImplementation((work, isolation) => realWrite((db) => work({ ...db,
      async all<T extends Record<string, unknown>>(sql: string, parameters?: storage.QueryValue[]) {
        const query = db.all<T>(sql, parameters);
        if (!holding && sql === "SELECT password,email FROM users WHERE id=? LIMIT 1 FOR UPDATE") {
          holding = true;
          const result = await query;
          locked();
          await gate;
          return result;
        }
        if (holding && /FROM users WHERE.*FOR UPDATE$/.test(sql)) {
          competitors++;
          if (competitors === 4) queued();
        }
        return query;
      },
    }), isolation));
    const deletion = Promise.allSettled([deleteOwnAccount(credential, input, now)]);
    await Promise.race([hasLock, deletion.then(() => { throw new Error("Deletion did not acquire the account lock"); })]);
    const login = Promise.allSettled([loginAccount({ email: sessionEmail, password: sessionPassword }, now)]);
    const refresh = Promise.allSettled([refreshMobileSession(own.refreshToken, now)]);
    const reset = Promise.allSettled([resetAccountPassword({ token: proof, password: "new-password-42" }, now)]);
    const upload = Promise.allSettled([mutateOwnPhotos(credential, { kind: "upload", photos: [{ data: png }] }, now)]);
    try {
      await Promise.race([allQueued, Promise.all([login, refresh, reset, upload]).then(() => { throw new Error("Competitors did not wait for the account lock"); })]);
    } finally { release(); }
    expect((await deletion)[0].status).toBe("fulfilled");
    const [loggedIn] = await login;
    expect(loggedIn.status).toBe("rejected");
    if (loggedIn.status === "rejected") expect(loggedIn.reason).toBeInstanceOf(InvalidCredentialsError);
    const [refreshed] = await refresh;
    expect(refreshed.status).toBe("rejected");
    if (refreshed.status === "rejected") expect(refreshed.reason).toBeInstanceOf(UnauthenticatedError);
    const [resetResult] = await reset;
    expect(resetResult.status).toBe("rejected");
    if (resetResult.status === "rejected") expect(resetResult.reason).toMatchObject({ status: 400 });
    const [uploaded] = await upload;
    expect(uploaded.status).toBe("rejected");
    if (uploaded.status === "rejected") expect(uploaded.reason).toBeInstanceOf(UnauthenticatedError);
    expect(await rows("SELECT id FROM users WHERE id=501")).toEqual([]);
    expect(await rows("SELECT id FROM profiles WHERE user_id=501 OR id IN (801,803)")).toEqual([]);
    for (const table of ["auth_refresh_sessions", "auth_password_resets", "profile_photo_operations"]) expect(await rows(`SELECT * FROM ${table} WHERE user_id=501`)).toEqual([]);
    expect(await rows("SELECT id FROM personal_access_tokens WHERE tokenable_id=501 AND tokenable_type=?", ["Modules\\Core\\Models\\User"])).toEqual([]);
    expect(await verifyDatabaseSanctumPersonalToken(own.token)).toBeNull();
    await files(paths, false);
  });

  it("rechecks the real default Date after waiting for the user lock and rejects access/family expiry", async () => {
    const own = await storage.withWriteDatabase((db) => createMobileSession(db, "501", sessionHash, now));
    const expiry = new Date(Date.now() + 1200);
    await admin!.execute("UPDATE personal_access_tokens SET expires_at=? WHERE id=?", [sqlAuthTime(expiry), own.token.split("|")[0]]);
    await admin!.execute("UPDATE auth_refresh_sessions SET expires_at=? WHERE id=?", [sqlAuthTime(expiry), own.refreshToken.split(".")[1]]);
    const before = await state();
    let requested!: () => void;
    const lockRequested = new Promise<void>((resolve) => { requested = resolve; });
    const realWrite = storage.withWriteDatabase;
    vi.spyOn(storage, "withWriteDatabase").mockImplementation((work, isolation) => realWrite((db) => work({ ...db,
      async all<T extends Record<string, unknown>>(sql: string, parameters?: storage.QueryValue[]) {
        const result = db.all<T>(sql, parameters);
        if (sql === "SELECT password,email FROM users WHERE id=? LIMIT 1 FOR UPDATE") requested();
        return result;
      },
    }), isolation));
    await admin!.beginTransaction();
    await rows("SELECT id FROM users WHERE id=501 FOR UPDATE");
    const pending = Promise.allSettled([deleteOwnAccount(own.token, input)]);
    try {
      await Promise.race([lockRequested, pending.then(() => { throw new Error("Deletion finished without waiting for the user lock"); })]);
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, expiry.getTime() - Date.now() + 30)));
    } finally { await admin!.rollback(); }
    const [result] = await pending;
    expect(result.status).toBe("rejected");
    if (result.status === "rejected") expect(result.reason).toBeInstanceOf(UnauthenticatedError);
    expect(await state()).toEqual(before);
    expect((await DELETE(request(sessionPassword, own.token))).status).toBe(401);
  });

  it("makes a reset proof already claimed by a mail worker unusable even if the in-flight message arrives", async () => {
    await requestPasswordReset({ email: sessionEmail }, now);
    const [mail] = await rows("SELECT reset_id,encrypted_token FROM auth_password_mail");
    const token = openPasswordResetToken(mail.encrypted_token, mail.reset_id);
    let sending!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => { sending = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const send = vi.spyOn(Mail.prototype, "sendMail").mockImplementation(async () => {
      sending();
      await gate;
      return { accepted: [sessionEmail] };
    });
    const worker = Promise.allSettled([deliverPasswordResetMail({ now, limit: 1 })]);
    await Promise.race([started, worker.then(() => { throw new Error("Worker failed before claiming mail"); })]);
    try {
      expect((await rows("SELECT lease_id FROM auth_password_mail"))[0].lease_id).toEqual(expect.any(String));
      await deleteOwnAccount(credential, input, now);
      expect(await rows("SELECT * FROM auth_password_mail")).toEqual([]);
      expect(await rows("SELECT * FROM auth_password_resets")).toEqual([]);
    } finally { release(); }
    expect((await worker)[0]).toEqual({ status: "fulfilled", value: { accepted: 1, failed: 0, skipped: 0 } });
    expect(send).toHaveBeenCalledOnce();
    await expect(resetAccountPassword({ token, password: "new-password-42" }, now)).rejects.toMatchObject({ status: 400 });
    expect(await rows("SELECT * FROM users WHERE id=501")).toEqual([]);
    expect(await rows("SELECT * FROM auth_password_mail")).toEqual([]);
  });

  it.each([false, true])("keeps shared photos, anonymous proofs/OTP and all email counters with case peer=%s", async (casePeer) => {
    const paths = await media();
    await admin!.execute("INSERT INTO profile_photos (profile_id,path,thumbnail_path) VALUES (802,?,?)", paths.slice(0, 2));
    await requestPasswordReset({ email: sessionEmail }, now);
    const [proof] = await rows("SELECT id FROM auth_password_resets WHERE user_id=501");
    await requestPasswordReset({ email: "unknown@example.invalid" }, now);
    const privateKeys = [...["password-change", "account-delete"].map((scope) => authSubjectBucket(scope, "501")), authSubjectBucket("password-reset", proof.id)];
    const emailKeys = [sessionEmail, "bob@example.invalid", "unknown@example.invalid", "pending-registration@example.invalid"]
      .flatMap((email) => ["login", "register", "password-forgot"].map((scope) => authSubjectBucket(scope, email)));
    const keep = [...emailKeys, authSubjectBucket("password-change", "702"),
      ...["login", "register", "password-forgot", "password-reset"].map((scope) => createHash("sha256").update(`${scope}:global:v1`).digest("hex"))];
    if (casePeer) await admin!.execute("INSERT INTO users (id,name,email,password) VALUES (703,'Case Peer','Alice@example.invalid',?)", [sessionHash]);
    for (const scope of ["login", "register", "password-forgot"]) expect(authSubjectBucket(scope, "Alice@example.invalid")).toBe(authSubjectBucket(scope, sessionEmail));
    const peer = await rows("SELECT * FROM users WHERE id=703");
    for (const bucket of [...privateKeys, ...keep]) await admin!.execute("INSERT IGNORE INTO auth_login_attempts (bucket,attempts,window_started_at,updated_at) VALUES (?,2,?,?)", [bucket, sqlAuthTime(now), sqlAuthTime(now)]);
    await admin!.execute("INSERT INTO auth_phone_challenges (phone,window_started_at,created_at,updated_at) VALUES ('+237600000001',?,?,?)", [sqlAuthTime(now), sqlAuthTime(now), sqlAuthTime(now)]);
    const shared = await state(sharedTables);
    const anonymous = await rows("SELECT * FROM auth_password_resets WHERE user_id IS NULL");
    const mail = await rows("SELECT * FROM auth_password_mail WHERE reset_id IN (SELECT id FROM auth_password_resets WHERE user_id IS NULL)");
    const counters = (await rows("SELECT * FROM auth_login_attempts ORDER BY bucket")).filter((row) => keep.includes(row.bucket));
    await deleteOwnAccount(credential, input, now);
    const remaining = await rows("SELECT * FROM auth_login_attempts ORDER BY bucket");
    expect(remaining.filter((row) => privateKeys.includes(row.bucket))).toEqual([]);
    expect(remaining.filter((row) => keep.includes(row.bucket))).toEqual(counters);
    expect(remaining.filter((row) => emailKeys.includes(row.bucket))).toHaveLength(emailKeys.length);
    expect(await rows("SELECT * FROM users WHERE id=703")).toEqual(peer);
    expect(await rows("SELECT * FROM auth_password_resets")).toEqual(anonymous);
    expect(await rows("SELECT * FROM auth_password_mail")).toEqual(mail);
    expect(await state(sharedTables)).toEqual(shared);
    await files(paths.slice(0, 2), true);
    await files(paths.slice(2), false);
    expect(await rows("SELECT * FROM profile_photo_cleanup")).toHaveLength(2);
    await admin!.query("DELETE FROM profile_photos WHERE profile_id=802");
    expect(await flushPhotoCleanup()).toEqual({ processed: 2, deferred: 0 });
    await files(paths, false);
  });
});
