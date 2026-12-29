import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import sharp from "sharp";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import references from "./fixtures/public-references.json";
import me from "./fixtures/auth-me.json";
import attempts from "./fixtures/login-attempts-schema.json";
import { authSchema } from "./support/sanctum-schema";
import { sessionEmail, sessionHash, sessionPassword } from "./support/session-fixture";

vi.mock("server-only", () => ({}));
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  return { ...actual, rm: vi.fn(actual.rm) };
});

import * as storage from "@/server/database";
import { deleteOwnAccount } from "@/server/auth/account-deletion";
import { UnauthenticatedError } from "@/server/auth/errors";
import { handlePasswordRequest } from "@/server/auth/password-handler";
import { parseAccountDeletionInput } from "@/server/auth/password-input";
import { authSubjectBucket } from "@/server/auth/login-rate-limit";
import { requestPasswordReset, resetAccountPassword } from "@/server/auth/password-recovery";
import { openPasswordResetToken } from "@/server/auth/password-mail";
import { createMobileSession, refreshMobileSession } from "@/server/auth/mobile-sessions";
import { verifyDatabaseSanctumPersonalToken } from "@/server/auth/sanctum-database";
import { registerAccount } from "@/server/auth/register";
import { parseRegistrationInput } from "@/server/auth/register-input";
import { prepareRegistrationPhotos } from "@/server/registration-photos";
import { flushPhotoCleanup } from "@/server/photo-cleanup";
import { sqlAuthTime } from "@/server/auth/time";
import { DELETE } from "@/app/api/v1/auth/delete-account/route";

const credential = "101|synthetic-old-A";
const input = { password: sessionPassword };
const root = resolve(process.cwd(), "var", "uploads");
const preparations: Awaited<ReturnType<typeof prepareRegistrationPhotos>>[] = [];
const tables = ["users", "profiles", "profile_photos", "interest_profile", "personality_trait_profile", "personal_access_tokens",
  "auth_refresh_sessions", "auth_session_access_tokens", "auth_password_resets", "auth_password_mail",
  "auth_registration_operations", "profile_photo_operations", "profile_photo_cleanup", "auth_account_deletions", "auth_social_identities"];
const sharedTables = ["profile_locations", "professions", "interests", "personality_traits", "denominations", "churches",
  "church_practices", "denomination_practices", "settings", "auth_phone_challenges", "auth_social_challenges"];
let directory: string;
let path: string;
let now: Date;
let png: string;

function database<T>(work: (db: Database.Database) => T): T {
  const db = new Database(path, { fileMustExist: true });
  db.pragma("foreign_keys = ON");
  try { return work(db); } finally { db.close(); }
}
function rows(sql: string) { return database((db) => db.prepare(sql).all()) as Record<string, unknown>[]; }
function state(names = tables) { return Object.fromEntries(names.map((table) => [table, rows(`SELECT * FROM ${table} ORDER BY 1`)])); }
function request(body: unknown = input, token: string | null = credential) {
  return new Request("http://localhost/api/v1/auth/delete-account", { method: "DELETE",
    headers: { "Content-Type": "application/json", ...(token === null ? {} : { Authorization: `Bearer ${token}` }) }, body: JSON.stringify(body) });
}
async function media() {
  const prepared = await prepareRegistrationPhotos([{ data: png }, { data: png }]);
  preparations.push(prepared);
  await prepared.publish();
  database((db) => {
    for (const [index, photo] of prepared.rows.entries()) db.prepare(`INSERT INTO profile_photos
      (profile_id,path,thumbnail_path,is_main,\`order\`) VALUES (?,?,?,1,0)`)
      .run(index === 0 ? 801 : 803, photo.path, photo.thumbnailPath);
  });
  return prepared.rows.flatMap((photo) => [photo.path, photo.thumbnailPath]);
}
async function files(paths: string[], present: boolean) {
  expect(paths.length).toBeGreaterThan(0);
  for (const name of paths) {
    if (present) expect((await fs.stat(resolve(root, name))).isFile()).toBe(true);
    else await expect(fs.stat(resolve(root, name))).rejects.toMatchObject({ code: "ENOENT" });
  }
}
async function graph() {
  const own = await storage.withWriteDatabase((db) => createMobileSession(db, "501", sessionHash, now));
  const other = await storage.withWriteDatabase((db) => createMobileSession(db, "702", sessionHash, now));
  await requestPasswordReset({ email: sessionEmail }, now);
  const [mail] = rows("SELECT reset_id,encrypted_token FROM auth_password_mail");
  database((db) => {
    for (const table of ["auth_registration_operations", "profile_photo_operations"]) {
      for (const owner of [501, 702]) db.prepare(`INSERT INTO ${table} (id,user_id,created_at) VALUES (?,?,?)`).run(randomUUID(), owner, sqlAuthTime(now));
    }
  });
  return { own, other, proof: openPasswordResetToken(String(mail.encrypted_token), String(mail.reset_id)), paths: await media() };
}

beforeAll(async () => { png = (await sharp({ create: { width: 32, height: 32, channels: 3, background: "#2468ac" } }).png().toBuffer()).toString("base64"); });
beforeEach(() => {
  now = new Date();
  directory = mkdtempSync(join(tmpdir(), "ndolo-account-deletion-"));
  path = join(directory, "account.sqlite");
  const db = new Database(path);
  try {
    db.pragma("foreign_keys = ON");
    db.exec("BEGIN");
    db.exec("CREATE TABLE professions (id INTEGER PRIMARY KEY,name TEXT NOT NULL UNIQUE)");
    db.exec("INSERT INTO professions (id,name) VALUES (42,'Architecte')");
    for (const sql of [...references.schema, ...authSchema.schema, ...me.sqliteSchema, ...attempts.schema, ...references.data, ...me.data]) db.exec(sql);
    db.prepare("UPDATE users SET password=?").run(sessionHash);
    db.exec("DELETE FROM profile_photos WHERE profile_id=801");
    db.exec("INSERT INTO profiles (id,user_id,denomination_id,deleted_at) VALUES (803,501,30,'2026-01-01 00:00:00')");
    db.exec("INSERT INTO interest_profile (profile_id,interest_id) VALUES (803,8),(802,8)");
    db.exec("INSERT INTO personality_trait_profile (profile_id,personality_trait_id) VALUES (801,7),(803,41),(802,7)");
    for (const [id, owner, model, secret] of [[101,501,"Modules\\Core\\Models\\User","synthetic-old-A"],
      [102,501,"Modules\\Core\\Models\\User","synthetic-old-B"], [103,702,"Modules\\Core\\Models\\User","synthetic-other-owner"],
      [104,501,"Unrelated\\Model","synthetic-other-model"]] as const) {
      db.prepare(`INSERT INTO personal_access_tokens (id,tokenable_type,tokenable_id,name,token,abilities,created_at)
        VALUES (?,?,?,'auth_token',?,'["*"]','2026-01-01 00:00:00')`).run(id, model, owner, createHash("sha256").update(secret).digest("hex"));
    }
    db.exec("COMMIT");
  } finally { db.close(); }
  for (const [key, value] of Object.entries({ DB_CONNECTION: "sqlite", DB_DATABASE: path, DB_FOREIGN_KEYS: "true",
    ACCOUNT_DELETION_ENABLED: "true", APP_URL: "http://localhost:3000", HASH_DRIVER: "bcrypt", BCRYPT_ROUNDS: "4",
    PASSWORD_RESET_ENCRYPTION_KEY: "a".repeat(64), MAIL_MAILER: "smtp", MAIL_HOST: "127.0.0.1", MAIL_PORT: "2525",
    MAIL_ENCRYPTION: "none", MAIL_FROM_ADDRESS: "fixture@example.invalid", PASSWORD_RESET_URL: "http://127.0.0.1/reset" })) vi.stubEnv(key, value);
  for (const key of ["DB_URL", "PUBLIC_STORAGE_URL", "SANCTUM_TOKEN_PREFIX", "AUTH_ACCESS_TTL_SECONDS", "AUTH_REFRESH_TTL_SECONDS", "MAIL_USERNAME", "MAIL_PASSWORD"]) vi.stubEnv(key, undefined);
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => {
  vi.restoreAllMocks();
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  vi.mocked(fs.rm).mockImplementation(actual.rm);
  // Preparations own these UUID files; never sweep the shared upload directory.
  for (const prepared of preparations.splice(0)) await prepared.discard();
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

describe("own account deletion on the complete SQLite pilot schema", () => {
  it("accepts only the actual bounded password payload, never a caller-selected identity", async () => {
    expect(await parseAccountDeletionInput(request())).toEqual(input);
    expect(await parseAccountDeletionInput(request({ password: " " }))).toEqual({ password: " " });
    expect(await parseAccountDeletionInput(request({ password: "a".repeat(1024) }))).toEqual({ password: "a".repeat(1024) });
    for (const body of [{}, null, [], { password: "" }, { password: 123 }, { password: "a".repeat(1025) },
      { ...input, user_id: 702 }, { ...input, email: "bob@example.invalid" }, { ...input, confirmation: true }]) {
      await expect(parseAccountDeletionInput(request(body))).rejects.toMatchObject({ status: 422 });
    }
    expect(state().users).toHaveLength(2);
  });

  it("returns private transport errors without changing account data", async () => {
    const before = state();
    for (const [body, type, status] of [["{", "application/json", 400], ["{}", "text/plain", 415], [" ".repeat(16385), "application/json", 413]] as const) {
      const response = await DELETE(new Request("http://localhost/api/v1/auth/delete-account", { method: "DELETE",
        headers: { Authorization: `Bearer ${credential}`, "Content-Type": type }, body }));
      expect(response.status).toBe(status);
      expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    }
    expect(state()).toEqual(before);
  });

  it("returns 401 for absent, forged and revoked credentials with no mutation", async () => {
    const before = state();
    for (const token of [null, "101|wrong", "999|unknown"]) {
      const response = await DELETE(request(input, token));
      expect(response.status).toBe(401);
      expect(response.headers.get("WWW-Authenticate")).toBe("Bearer");
      expect(response.headers.get("Cache-Control")).toBe("private, no-store");
      expect(await response.json()).toEqual({ message: "Unauthenticated." });
    }
    expect(state()).toEqual(before);
  });

  it("returns 422 for a wrong password and a social-only account without erasure", async () => {
    const before = state();
    expect((await DELETE(request({ password: "wrong-password" }))).status).toBe(422);
    expect(state()).toEqual(before);
    database((db) => db.exec("UPDATE users SET password='' WHERE id=501"));
    const social = state();
    expect((await DELETE(request())).status).toBe(422);
    expect(state()).toEqual(social);
  });

  it("fails closed with 503 when activation is absent or false", async () => {
    const before = state();
    for (const value of [undefined, "false"]) {
      vi.stubEnv("ACCOUNT_DELETION_ENABLED", value);
      const response = await handlePasswordRequest(request(), "delete");
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ success: false, message: "Service temporarily unavailable" });
    }
    expect(state()).toEqual(before);
  });

  it.each(["unknown table", "extra erased column", "extra shared column", "trigger", "legacy photo"])("refuses %s before erasing rows or files", async (kind) => {
    const paths = await media();
    database((db) => {
      if (kind === "unknown table") db.exec("CREATE TABLE payments (id INTEGER PRIMARY KEY)");
      if (kind === "extra erased column") db.exec("ALTER TABLE users ADD COLUMN billing_id TEXT");
      if (kind === "extra shared column") db.exec("ALTER TABLE settings ADD COLUMN account_email TEXT");
      if (kind === "trigger") db.exec("CREATE TRIGGER unsupported AFTER DELETE ON users BEGIN DELETE FROM settings; END");
      if (kind === "legacy photo") db.exec("INSERT INTO profile_photos (profile_id,path) VALUES (803,'profile-photos/main.jpg')");
    });
    const before = state();
    const response = await DELETE(request());
    expect(response.status).toBe(503);
    expect(state()).toEqual(before);
    await files(paths, true);
  });

  it("hard-deletes every owned profile, pivots and auth artifact, preserving other users/models and shared catalogues", async () => {
    const { own, other, proof, paths } = await graph();
    const shared = state(sharedTables);
    const before = state();
    const response = await DELETE(request(input, own.token));
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await response.json()).toEqual({ success: true, message: expect.any(String) });
    const after = state();
    expect(after.users).toEqual(before.users.filter((row) => row.id === 702));
    expect(after.profiles).toEqual(before.profiles.filter((row) => row.user_id !== 501));
    for (const table of ["profile_photos", "interest_profile", "personality_trait_profile"]) expect(after[table]).toEqual(before[table].filter((row) => row.profile_id === 802));
    expect(after.personal_access_tokens).toEqual(before.personal_access_tokens.filter((row) => row.tokenable_id !== 501 || row.tokenable_type !== "Modules\\Core\\Models\\User"));
    for (const table of ["auth_refresh_sessions", "auth_registration_operations", "profile_photo_operations"]) expect(after[table]).toEqual(before[table].filter((row) => row.user_id === 702));
    expect(after.auth_session_access_tokens).toEqual(before.auth_session_access_tokens.filter((row) => after.auth_refresh_sessions.some((family) => family.id === row.session_id)));
    expect(after.auth_password_resets).toEqual([]);
    expect(after.auth_password_mail).toEqual([]);
    expect(after.profile_photo_cleanup).toEqual([]);
    expect(after.auth_account_deletions).toEqual([{ id: expect.stringMatching(/^[0-9a-f-]{36}$/), created_at: expect.any(String) }]);
    expect(state(sharedTables)).toEqual(shared);
    await files(paths, false);
    expect(await verifyDatabaseSanctumPersonalToken(own.token)).toBeNull();
    expect(await verifyDatabaseSanctumPersonalToken(other.token)).not.toBeNull();
    await expect(refreshMobileSession(own.refreshToken)).rejects.toBeInstanceOf(UnauthenticatedError);
    await expect(resetAccountPassword({ token: proof, password: "new-password-42" })).rejects.toMatchObject({ status: 400 });
    expect((await DELETE(request(input, credential))).status).toBe(401);
  });

  it.each([false, true])("preserves all email counters with case peer=%s, removing only user/proof subjects", async (casePeer) => {
    await requestPasswordReset({ email: sessionEmail }, now);
    const [proof] = rows("SELECT id FROM auth_password_resets WHERE user_id=501");
    await requestPasswordReset({ email: "unknown@example.invalid" }, now);
    const privateKeys = [...["password-change", "account-delete", "social-link"].map((scope) => authSubjectBucket(scope, "501")), authSubjectBucket("password-reset", String(proof.id))];
    const emailKeys = [sessionEmail, "bob@example.invalid", "unknown@example.invalid", "pending-registration@example.invalid"]
      .flatMap((email) => ["login", "register", "password-forgot"].map((scope) => authSubjectBucket(scope, email)));
    const keep = [...emailKeys, authSubjectBucket("password-change", "702"), authSubjectBucket("social-link", "702"),
      ...["login", "register", "password-forgot", "password-reset"].map((scope) => createHash("sha256").update(`${scope}:global:v1`).digest("hex"))];
    database((db) => {
      if (casePeer) db.prepare("INSERT INTO users (id,name,email,password) VALUES (703,'Case Peer','Alice@example.invalid',?)").run(sessionHash);
      for (const bucket of [...privateKeys, ...keep]) db.prepare("INSERT OR IGNORE INTO auth_login_attempts (bucket,attempts,window_started_at,updated_at) VALUES (?,2,?,?)").run(bucket, sqlAuthTime(now), sqlAuthTime(now));
      db.prepare("INSERT INTO auth_phone_challenges (phone,window_started_at,created_at,updated_at) VALUES ('+237600000001',?,?,?)").run(sqlAuthTime(now), sqlAuthTime(now), sqlAuthTime(now));
    });
    for (const scope of ["login", "register", "password-forgot"]) expect(authSubjectBucket(scope, "Alice@example.invalid")).toBe(authSubjectBucket(scope, sessionEmail));
    const peer = rows("SELECT * FROM users WHERE id=703");
    const anonymous = rows("SELECT * FROM auth_password_resets WHERE user_id IS NULL");
    const mail = rows("SELECT * FROM auth_password_mail WHERE reset_id IN (SELECT id FROM auth_password_resets WHERE user_id IS NULL)");
    const shared = state(sharedTables);
    const counters = rows("SELECT * FROM auth_login_attempts").filter((row) => keep.includes(String(row.bucket)));
    await deleteOwnAccount(credential, input, now);
    const remaining = rows("SELECT * FROM auth_login_attempts");
    expect(remaining.filter((row) => privateKeys.includes(String(row.bucket)))).toEqual([]);
    expect(remaining.filter((row) => keep.includes(String(row.bucket)))).toEqual(counters);
    expect(remaining.filter((row) => emailKeys.includes(String(row.bucket)))).toHaveLength(emailKeys.length);
    expect(rows("SELECT * FROM users WHERE id=703")).toEqual(peer);
    expect(rows("SELECT * FROM auth_password_resets")).toEqual(anonymous);
    expect(rows("SELECT * FROM auth_password_mail")).toEqual(mail);
    expect(state(sharedTables)).toEqual(shared);
  });

  it("erases owned social families before identities, retaining peer identities and anonymous challenges", async () => {
    const ownId = randomUUID();
    const peerId = randomUUID();
    database((db) => {
      const insert = db.prepare("INSERT INTO auth_social_identities (id,provider,subject,user_id,created_at) VALUES (?,'google',?,?,?)");
      insert.run(ownId, "own-subject", 501, sqlAuthTime(now));
      insert.run(peerId, "peer-subject", 702, sqlAuthTime(now));
      db.prepare("INSERT INTO auth_social_challenges (id,provider,nonce_hash,expires_at,created_at) VALUES (?,'google',?,?,?)")
        .run(randomUUID(), createHash("sha256").update("anonymous-nonce").digest("hex"), sqlAuthTime(now), sqlAuthTime(now));
    });
    const own = await storage.withWriteDatabase((db) => createMobileSession(db, "501", sessionHash, now, ownId));
    const peer = await storage.withWriteDatabase((db) => createMobileSession(db, "702", sessionHash, now, peerId));
    const shared = state(sharedTables);
    const realWrite = storage.withWriteDatabase;
    const stages: string[] = [];
    vi.spyOn(storage, "withWriteDatabase").mockImplementation((work, isolation) => realWrite((db) => work({ ...db,
      async run(sql, params) {
        if (sql === "DELETE FROM auth_social_identities WHERE user_id=?") {
          expect(await db.all("SELECT id FROM auth_refresh_sessions WHERE user_id=?", [501])).toEqual([]);
        }
        stages.push(sql);
        return db.run(sql, params);
      },
    }), isolation));
    await deleteOwnAccount(own.token, input, now);
    expect(rows("SELECT id FROM auth_social_identities")).toEqual([{ id: peerId }]);
    expect(stages.indexOf("DELETE FROM auth_refresh_sessions WHERE user_id=?")).toBeLessThan(stages.indexOf("DELETE FROM auth_social_identities WHERE user_id=?"));
    expect(state(sharedTables)).toEqual(shared);
    expect(await verifyDatabaseSanctumPersonalToken(peer.token, { now })).not.toBeNull();
    await expect(refreshMobileSession(own.refreshToken, now)).rejects.toBeInstanceOf(UnauthenticatedError);
    expect((await refreshMobileSession(peer.refreshToken, now)).refreshToken).toBe(peer.refreshToken);
  });

  it.each(["password", "social", "unknown"])("refuses cross-owner identity cascades even for a %s family", async (mode) => {
    const paths = await media();
    const identityId = randomUUID();
    database((db) => db.prepare("INSERT INTO auth_social_identities (id,provider,subject,user_id,created_at) VALUES (?,'google','own-subject',501,?)")
      .run(identityId, sqlAuthTime(now)));
    const peer = await storage.withWriteDatabase((db) => createMobileSession(db, "702", sessionHash, now));
    database((db) => db.prepare("UPDATE auth_refresh_sessions SET auth_method=?,social_identity_id=? WHERE id=?")
      .run(mode, identityId, peer.refreshToken.split(".")[1]));
    const before = state();
    const shared = state(sharedTables);
    const realWrite = storage.withWriteDatabase;
    const writes: string[] = [];
    vi.spyOn(storage, "withWriteDatabase").mockImplementation((work, isolation) => realWrite((db) => work({ ...db,
      async run(sql, params) { writes.push(sql); return db.run(sql, params); },
    }), isolation));
    const response = await DELETE(request());
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ success: false, message: "Service temporarily unavailable" });
    expect(writes.some((sql) => /^(DELETE|INSERT INTO profile_photo_cleanup|INSERT INTO auth_account_deletions)/.test(sql))).toBe(false);
    expect(state()).toEqual(before);
    expect(state(sharedTables)).toEqual(shared);
    await files(paths, true);
  });

  it("commits durable cleanup despite disk failure, defers shared references and retries after their removal", async () => {
    const paths = await media();
    database((db) => db.prepare("INSERT INTO profile_photos (profile_id,path,thumbnail_path) VALUES (802,?,?)").run(paths[0], paths[1]));
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.mocked(fs.rm).mockImplementation(async (target, options) => {
      if (paths.some((name) => resolve(root, name) === String(target))) throw new Error("synthetic disk failure");
      return actual.rm(target, options);
    });
    await deleteOwnAccount(credential, input, now);
    expect(rows("SELECT id FROM users WHERE id=501")).toEqual([]);
    expect(rows("SELECT path FROM profile_photo_cleanup ORDER BY path").map((row) => row.path)).toEqual([...paths].sort());
    await files(paths, true);
    vi.mocked(fs.rm).mockImplementation(actual.rm);
    expect(await flushPhotoCleanup()).toEqual({ processed: 2, deferred: 2 });
    await files(paths.slice(0, 2), true);
    await files(paths.slice(2), false);
    database((db) => db.exec("DELETE FROM profile_photos WHERE profile_id=802"));
    expect(await flushPhotoCleanup()).toEqual({ processed: 2, deferred: 0 });
    expect(rows("SELECT * FROM profile_photo_cleanup")).toEqual([]);
    await files(paths, false);
  });

  it("rolls back every destructive write stage, including the marker and final user delete, without unlinking", async () => {
    const { paths } = await graph();
    const realWrite = storage.withWriteDatabase;
    for (const target of ["INSERT INTO profile_photo_cleanup", ...["interest_profile", "personality_trait_profile", "profile_photos", "profiles",
      "personal_access_tokens", "auth_refresh_sessions", "auth_social_identities", "auth_password_resets", "auth_registration_operations", "profile_photo_operations", "auth_login_attempts"].map((table) => `DELETE FROM ${table} WHERE`),
      "INSERT INTO auth_account_deletions", "DELETE FROM users WHERE"]) {
      database((db) => db.exec("DELETE FROM auth_login_attempts"));
      const before = state();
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
        expect(state(), target).toEqual(before);
        await files(paths, true);
      } finally { spy.mockRestore(); }
    }
  });

  it.each(["committed", "rolled back", "unknown"] as const)("probes lost commit acknowledgement safely when %s", async (outcome) => {
    const paths = await media();
    const before = state();
    const realWrite = storage.withWriteDatabase;
    let attempted = false;
    let probes = 0;
    const spy = vi.spyOn(storage, "withWriteDatabase").mockImplementation(async (work, isolation) => {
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
    if (outcome === "rolled back") expect(state()).toEqual(before);
    else expect(rows("SELECT * FROM users WHERE id=501")).toEqual([]);
    await files(paths, outcome !== "committed");
    if (outcome === "unknown") {
      expect(rows("SELECT * FROM profile_photo_cleanup")).toHaveLength(4);
      spy.mockRestore();
      expect(await flushPhotoCleanup()).toEqual({ processed: 4, deferred: 0 });
      await files(paths, false);
    }
  });

  it("allows email reuse only as a fresh identity without resurrecting old credentials or profiles", async () => {
    const { own, proof } = await graph();
    await deleteOwnAccount(credential, input, now);
    expect(rows("SELECT * FROM profiles WHERE id IN (801,803)")).toEqual([]);
    const payload = { first_name: "New", last_name: "Identity", gender: "female", date_of_birth: "1994-06-15",
      email: sessionEmail, password: "new-password-42", password_confirmation: "new-password-42", interests: [8], denomination_id: 30 };
    const parsed = await parseRegistrationInput(new Request("http://localhost/api/v1/auth/register", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) }), now);
    const fresh = await registerAccount(parsed, now);
    expect(String(fresh.user.id)).not.toBe("501");
    expect(rows("SELECT * FROM profiles WHERE user_id=501")).toEqual([]);
    expect(fresh.profile).toMatchObject({ firstName: "New", lastName: "Identity", photos: [] });
    expect(await verifyDatabaseSanctumPersonalToken(own.token)).toBeNull();
    expect(await verifyDatabaseSanctumPersonalToken(fresh.token)).not.toBeNull();
    await expect(resetAccountPassword({ token: proof, password: "resurrect-password" }, now)).rejects.toMatchObject({ status: 400 });
  });
});
