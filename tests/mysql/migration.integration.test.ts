import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { createConnection, type Connection, type RowDataPacket } from "mysql2/promise";
import Ajv2020 from "ajv/dist/2020.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mysqlConfig } from "../../scripts/mysql-config.mjs";
import migration from "../../migrations/mysql/001-reference-pilot.json";
import authMeMigration from "../../migrations/mysql/002-auth-me.json";
import loginMigration from "../../migrations/mysql/003-login-attempts.json";
import fixture from "../fixtures/public-references.json";
import lookups from "../../contracts/lookup-responses.schema.json";
import professionsSchema from "../../contracts/professions-response.schema.json";
import authMeFixture from "../fixtures/auth-me.json";
import authMeExpected from "../fixtures/auth-me.expected.json";
import authMeSchema from "../../contracts/auth-me-response.schema.json";
import addFormats from "ajv-formats";

vi.mock("server-only", () => ({}));

import { GET as professions } from "@/app/api/v1/professions/route";
import { GET as interests } from "@/app/api/v1/interests/route";
import { GET as traits } from "@/app/api/v1/personality-traits/route";
import { GET as denominations } from "@/app/api/v1/denominations/route";
import { verifyDatabaseSanctumPersonalToken } from "@/server/auth/sanctum-database";
import { withReadDatabase } from "@/server/database";
import { getAuthMe, UnauthenticatedError } from "@/server/auth/me";
import { GET as authMe } from "@/app/api/v1/auth/me/route";
import { loginAccount, logoutCurrentToken } from "@/server/auth/sessions";
import { reserveLoginAttempt, LoginRateLimitError } from "@/server/auth/login-rate-limit";
import { POST as login } from "@/app/api/v1/auth/login/route";
import { POST as logout } from "@/app/api/v1/auth/logout/route";
import { sessionEmail, sessionPassword, sessionHash } from "../support/session-fixture";
import passwordFixtures from "../fixtures/php-passwords.json";
import openapi from "../../contracts/openapi.json";

const ajv = new Ajv2020({ strict: true, allErrors: true }).addSchema(lookups);
const validateMe = addFormats(new Ajv2020({ strict: true, allErrors: true })).compile(authMeSchema);
const validateLogin = addFormats(new Ajv2020({ strict: true, allErrors: true })).addSchema(authMeSchema, "auth-me-response.schema.json")
  .compile(openapi.paths["/api/v1/auth/login"].post.responses["200"].content["application/json"].schema);
const routes = [
  { path: "professions", get: professions, validate: ajv.compile(professionsSchema) },
  { path: "interests", get: interests, validate: ajv.getSchema(`${lookups.$id}#/$defs/interestsResponse`)! },
  { path: "personality-traits", get: traits, validate: ajv.getSchema(`${lookups.$id}#/$defs/personalityTraitsResponse`)! },
  { path: "denominations", get: denominations, validate: ajv.getSchema(`${lookups.$id}#/$defs/denominationsResponse`)! },
] as const;
const databaseName = `ndolo_next_test_${process.pid}_${randomBytes(5).toString("hex")}`;
const now = new Date("2026-01-02T03:04:05.000Z");
const secret = "synthetic-mysql-token";
let admin: Connection | undefined;
let created = false;
let directory: string;
let sqlitePath: string;

function selectMysql() {
  vi.stubEnv("DB_CONNECTION", "mysql");
  vi.stubEnv("DB_DATABASE", databaseName);
}

function selectSqlite() {
  vi.stubEnv("DB_CONNECTION", "sqlite");
  vi.stubEnv("DB_DATABASE", sqlitePath);
  vi.stubEnv("DB_FOREIGN_KEYS", "true");
}

function normalized(body: { data: Record<string, unknown>[] }) {
  return { ...body, data: body.data.map((row) => Array.isArray(row.practices)
    ? { ...row, practices: [...row.practices].sort((a, b) => a.id - b.id) }
    : row) };
}

beforeAll(async () => {
  const config = mysqlConfig();
  if (!['127.0.0.1', 'localhost', '::1'].includes(config.host) || config.database !== "ndolo_next_recipe") {
    throw new Error("MySQL integration tests require the dedicated local recipe configuration");
  }
  admin = await createConnection({ ...config, database: undefined, connectTimeout: 5000 });
  await admin.query(`CREATE DATABASE \`${databaseName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`);
  created = true;
  await admin.query(`USE \`${databaseName}\``);
  await admin.query("SET SESSION time_zone = '+00:00'");
  for (const statement of [...migration, ...authMeMigration, ...loginMigration]) await admin.query(statement);
});

afterAll(async () => {
  if (admin) {
    try {
      if (created) await admin.query(`DROP DATABASE \`${databaseName}\``);
    } finally {
      await admin.end();
    }
  }
});

beforeEach(async () => {
  selectMysql();
  vi.stubEnv("DB_URL", undefined);
  vi.stubEnv("APP_URL", "http://localhost:3000");
  vi.stubEnv("PUBLIC_STORAGE_URL", undefined);
  vi.stubEnv("SANCTUM_TOKEN_PREFIX", undefined);
  for (const table of ["auth_login_attempts", "profile_photos", "interest_profile", "settings", "denomination_practices", "churches", "profiles", "profile_locations", "church_practices", "denominations", "interests", "personality_traits", "professions", "personal_access_tokens", "users"]) {
    await admin!.query(`DELETE FROM \`${table}\``);
  }
  // A previous test intentionally reaches unsigned BIGINT max; reset only our empty test tables.
  await admin!.query("ALTER TABLE personal_access_tokens AUTO_INCREMENT = 1");
  await admin!.query("ALTER TABLE users AUTO_INCREMENT = 1");
  await admin!.query("INSERT INTO professions (id,name) VALUES (103,'Medecin'),(42,'Architecte'),(7,'Ingenieur')");
  for (const statement of fixture.data) await admin!.query(statement);
  directory = mkdtempSync(join(tmpdir(), "ndolo-mysql-parity-"));
  sqlitePath = join(directory, "references.sqlite");
  const sqlite = new Database(sqlitePath);
  try {
    sqlite.exec("CREATE TABLE professions (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, created_at TEXT, updated_at TEXT)");
    sqlite.exec("INSERT INTO professions (id,name) VALUES (103,'Medecin'),(42,'Architecte'),(7,'Ingenieur')");
    for (const statement of [...fixture.schema, ...fixture.data]) sqlite.exec(statement);
  } finally {
    sqlite.close();
  }
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  if (directory) rmSync(directory, { recursive: true, force: true });
});

describe.each(routes)("MySQL /api/v1/$path", (route) => {
  it("preserves the complete SQLite JSON contract and headers", async () => {
    const response = await route.get();
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toContain("application/json");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(route.validate(body), JSON.stringify(route.validate.errors)).toBe(true);
    selectSqlite();
    const old = await route.get();
    expect(old.status).toBe(200);
    expect(normalized(body)).toEqual(normalized(await old.json()));
  });

  it("returns the existing 503 contract on a database failure", async () => {
    vi.stubEnv("DB_DATABASE", `${databaseName}_absent`);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const response = await route.get();
    expect(response.status).toBe(503);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual(route.path === "professions"
      ? { message: "Service temporarily unavailable" }
      : { success: false, message: "Service temporarily unavailable" });
    const [rows] = await admin!.execute<RowDataPacket[]>(
      "SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?", [`${databaseName}_absent`],
    );
    expect(rows).toHaveLength(0);
  });
});

it("preserves case, accents and whitespace instead of adopting server-insensitive ordering", async () => {
  const names = ["alpha", "Alpha", "\u00c9ducation", "Zoologie", "avec espace "];
  const sqlite = new Database(sqlitePath);
  try {
    for (const [index, name] of names.entries()) {
      await admin!.execute("INSERT INTO professions (id,name) VALUES (?,?)", [800 + index, name]);
      sqlite.prepare("INSERT INTO professions (id,name) VALUES (?,?)").run(800 + index, name);
    }
  } finally {
    sqlite.close();
  }
  const mysql = await (await professions()).json();
  selectSqlite();
  expect(mysql).toEqual(await (await professions()).json());
});

it("keeps numeric public IDs instead of leaking driver strings", async () => {
  const body = await (await professions()).json();
  expect(body.data.map((row: { id: number }) => row.id)).toEqual([42, 7, 103]);
});

it("refuses unsafe public IDs instead of rounding them", async () => {
  await admin!.execute("INSERT INTO professions (id,name) VALUES (?,?)", ["9007199254740993", "Unsafe public ID"]);
  vi.spyOn(console, "error").mockImplementation(() => {});
  expect((await professions()).status).toBe(503);
});

it("keeps dates with six fractional digits, nulls, emoji and denomination counts", async () => {
  expect((await (await interests()).json()).data[1].createdAt).toBe("2026-01-02T03:04:05.123456Z");
  expect((await (await traits()).json()).data[0]).toEqual({ id: 7, label: "Calme", emoji: "\ud83c\udf3f" });
  const body = await (await denominations()).json();
  expect(body.data.map((row: { id: number }) => row.id)).toEqual([12, 14, 30]);
  expect(body.data[2]).toMatchObject({ churches_count: 3, profiles_count: 2, total_members: 5, active_churches_count: 2, verified_churches_count: 2, founded_year: "1900" });
});

it("returns an empty successful array only for genuinely empty reference data", async () => {
  await admin!.query("DELETE FROM professions");
  expect(await (await professions()).json()).toEqual({ data: [] });
});

it("holds a stable snapshot across asynchronous reads", async () => {
  await withReadDatabase(async (database) => {
    const first = await database.all("SELECT name FROM professions WHERE id = ?", [7]);
    await admin!.execute("UPDATE professions SET name = ? WHERE id = ?", ["Modified outside reader", 7]);
    expect(await database.all("SELECT name FROM professions WHERE id = ?", [7])).toEqual(first);
  });
});

it("enforces read-only transactions in MySQL, not just application convention", async () => {
  await expect(withReadDatabase(async (database) => database.all("DELETE FROM professions"))).rejects.toThrow();
  expect((await (await professions()).json()).data).toHaveLength(3);
});

async function seedAuth(id = "101", owner = "501") {
  await admin!.execute("INSERT INTO users (id,name,email,password) VALUES (?, 'Synthetic auth user', 'synthetic@example.invalid', 'not-a-real-password')", [owner]);
  await admin!.execute(`INSERT INTO personal_access_tokens
    (id,tokenable_type,tokenable_id,name,token,abilities,created_at)
    VALUES (?, ?, ?, 'auth_token', ?, '["*"]', '2026-01-01 00:00:00')`,
    [id, "Modules\\Core\\Models\\User", owner, createHash("sha256").update(secret).digest("hex")]);
}

it("verifies a persisted Sanctum token by ID and bare hash without leaking columns", async () => {
  await seedAuth();
  const expected = { tokenId: "101", userId: "501", abilities: ["*"] };
  expect(await verifyDatabaseSanctumPersonalToken(`101|${secret}`, { now })).toEqual(expected);
  expect(await verifyDatabaseSanctumPersonalToken(secret, { now })).toEqual(expected);
  const [rows] = await admin!.query<RowDataPacket[]>("SELECT last_used_at FROM personal_access_tokens WHERE id = 101");
  expect(rows[0].last_used_at).toBeNull();
});

it("preserves the full unsigned MySQL BIGINT range for token and owner identity", async () => {
  const id = "18446744073709551615";
  await seedAuth(id, id);
  expect(await verifyDatabaseSanctumPersonalToken(`${id}|${secret}`, { now })).toEqual({ tokenId: id, userId: id, abilities: ["*"] });
  expect(await verifyDatabaseSanctumPersonalToken(`18446744073709551616|${secret}`, { now })).toBeNull();
});

it("rejects wrong, expired and revoked tokens and missing owners", async () => {
  await seedAuth();
  expect(await verifyDatabaseSanctumPersonalToken("101|wrong", { now })).toBeNull();
  await admin!.query("UPDATE personal_access_tokens SET expires_at = '2026-01-02 03:04:04.999999' WHERE id = 101");
  expect(await verifyDatabaseSanctumPersonalToken(`101|${secret}`, { now })).toBeNull();
  await admin!.query("UPDATE personal_access_tokens SET expires_at = NULL WHERE id = 101");
  await admin!.query("DELETE FROM users WHERE id = 501");
  expect(await verifyDatabaseSanctumPersonalToken(`101|${secret}`, { now })).toBeNull();
  await admin!.query("DELETE FROM personal_access_tokens WHERE id = 101");
  expect(await verifyDatabaseSanctumPersonalToken(`101|${secret}`, { now })).toBeNull();
});

it("keeps token abilities and explicit expiry boundary semantics", async () => {
  await seedAuth();
  await admin!.query("UPDATE personal_access_tokens SET expires_at = '2026-01-02 03:04:05.000000', abilities = '[\"messages:read\"]' WHERE id = 101");
  expect(await verifyDatabaseSanctumPersonalToken(`101|${secret}`, { now })).toEqual({ tokenId: "101", userId: "501", abilities: ["messages:read"] });
  await admin!.query("UPDATE personal_access_tokens SET tokenable_type = 'Unrelated' WHERE id = 101");
  expect(await verifyDatabaseSanctumPersonalToken(`101|${secret}`, { now })).toBeNull();
});

it("propagates auth storage failures rather than reporting invalid credentials", async () => {
  vi.stubEnv("DB_DATABASE", `${databaseName}_absent`);
  await expect(verifyDatabaseSanctumPersonalToken(`101|${secret}`, { now })).rejects.toThrow();
});

async function seedMe() {
  for (const statement of authMeFixture.data) await admin!.query(statement);
  await admin!.execute(`INSERT INTO personal_access_tokens
    (id,tokenable_type,tokenable_id,name,token,abilities,created_at)
    VALUES (101, ?, 501, 'auth_token', ?, '["*"]', '2026-01-01 00:00:00')`,
    ["Modules\\Core\\Models\\User", createHash("sha256").update(secret).digest("hex")]);
}

function meRequest(authorization = `Bearer 101|${secret}`) {
  return new Request("http://localhost:3000/api/v1/auth/me", { headers: { Authorization: authorization } });
}

async function meActivity() {
  const [token] = await admin!.query<RowDataPacket[]>("SELECT last_used_at,updated_at FROM personal_access_tokens WHERE id=101");
  const [user] = await admin!.query<RowDataPacket[]>("SELECT last_seen_at,updated_at FROM users WHERE id=501");
  return { token: token[0], user: user[0] };
}

function orderedMe(data: Awaited<ReturnType<typeof getAuthMe>>) {
  return { ...data, profile: data.profile ? { ...data.profile,
    interests: [...data.profile.interests].sort((a, b) => a.id - b.id),
  } : null };
}

describe("Complete auth/me on MariaDB/MySQL", () => {
  it("returns every expected profile/setting field and matches SQLite", async () => {
    await seedMe();
    const clock = new Date("2026-01-02T03:04:05.987Z");
    const data = await getAuthMe(`101|${secret}`, clock);
    expect(orderedMe(data)).toEqual(authMeExpected);
    expect(validateMe({ success: true, data }), JSON.stringify(validateMe.errors)).toBe(true);
    expect(await meActivity()).toEqual({
      token: { last_used_at: "2026-01-02 03:04:05.987000", updated_at: "2026-01-02 03:04:05.987000" },
      user: { last_seen_at: "2026-01-02 03:04:05.987000", updated_at: "2026-01-02 03:04:05.123456" },
    });
    expect(await getAuthMe(`101|${secret}`, clock)).toEqual(data);

    const sqlite = new Database(sqlitePath);
    try {
      // The differential reference gets its own minimal users/token schema.
      sqlite.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY,name TEXT,email TEXT,email_verified_at TEXT,
        password TEXT,remember_token TEXT,created_at TEXT,updated_at TEXT,last_seen_at TEXT,
        phone_verification_code TEXT,push_token TEXT);
        CREATE TABLE personal_access_tokens (id INTEGER PRIMARY KEY,tokenable_type TEXT,tokenable_id INTEGER,
        name TEXT,token TEXT,abilities TEXT,last_used_at TEXT,expires_at TEXT,created_at TEXT,updated_at TEXT)`);
      for (const statement of [...authMeFixture.sqliteSchema, ...authMeFixture.data]) sqlite.exec(statement);
      sqlite.prepare(`INSERT INTO personal_access_tokens
        (id,tokenable_type,tokenable_id,name,token,abilities,created_at)
        VALUES (101,?,501,'auth_token',?,'["*"]','2026-01-01 00:00:00')`)
        .run("Modules\\Core\\Models\\User", createHash("sha256").update(secret).digest("hex"));
    } finally { sqlite.close(); }
    selectSqlite();
    expect(orderedMe(await getAuthMe(`101|${secret}`, clock))).toEqual(orderedMe(data));
  });

  it("serves a private, non-cacheable response with no sensitive fields", async () => {
    await seedMe();
    const response = await authMe(meRequest());
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(validateMe(body), JSON.stringify(validateMe.errors)).toBe(true);
    const json = JSON.stringify(body);
    for (const value of [secret, "SYNTHETIC_PASSWORD", "SYNTHETIC_REMEMBER", "SYNTHETIC_OTP", "SYNTHETIC_PUSH", "syntheticsecret", "Bob Private"]) expect(json).not.toContain(value);
  });

  it.each(["Basic abc", "Bearer 101|wrong", "Bearer 999|unknown", "Bearer 101|bad, Bearer duplicate"])("does not update activity for %s", async (authorization) => {
    await seedMe();
    const before = await meActivity();
    const response = await authMe(meRequest(authorization));
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ message: "Unauthenticated." });
    expect(await meActivity()).toEqual(before);
  });

  it("does not need a database to reject absent Authorization", async () => {
    vi.stubEnv("DB_DATABASE", `${databaseName}_absent`);
    const response = await authMe(new Request("http://localhost/api/v1/auth/me"));
    expect(response.status).toBe(401);
  });

  it("keeps storage failure distinct from an invalid token", async () => {
    vi.stubEnv("DB_DATABASE", `${databaseName}_absent`);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const response = await authMe(meRequest());
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ success: false, message: "Service temporarily unavailable" });
  });

  it("returns profile:null and defaults instead of fabricating a profile", async () => {
    await seedMe();
    await admin!.query("UPDATE profiles SET deleted_at='2026-01-01 00:00:00' WHERE id=801");
    await admin!.query("DELETE FROM settings");
    const data = await getAuthMe(`101|${secret}`, now);
    expect(data.profile).toBeNull();
    expect(data.subscription_enabled).toBe(false);
    expect(data.available_payment_methods).toEqual(["stripe"]);
    expect(validateMe({ success: true, data })).toBe(true);
  });

  it.each(["username", "enum", "duplicate profile", "message type"])("returns 503 without activity for invalid %s", async (failure) => {
    await seedMe();
    if (failure === "username") await admin!.query("UPDATE users SET username=NULL WHERE id=501");
    if (failure === "enum") await admin!.query("UPDATE profiles SET faith_level='unknown' WHERE id=801");
    if (failure === "duplicate profile") await admin!.query("UPDATE profiles SET user_id=501 WHERE id=802");
    if (failure === "message type") await admin!.query("UPDATE settings SET value='42' WHERE `key`='subscription.alternative_message'");
    const before = await meActivity();
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await authMe(meRequest())).status).toBe(503);
    expect(await meActivity()).toEqual(before);
  });

  it("rolls back token activity when the later account write fails", async () => {
    await seedMe();
    const before = await meActivity();
    await admin!.query("CREATE TRIGGER fail_me_activity BEFORE UPDATE ON users FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='synthetic activity failure'");
    try {
      await expect(getAuthMe(`101|${secret}`, now)).rejects.toThrow();
      expect(await meActivity()).toEqual(before);
    } finally {
      await admin!.query("DROP TRIGGER fail_me_activity");
    }
  });

  it("rejects persisted expiry and revocation without activity", async () => {
    await seedMe();
    await admin!.query("UPDATE personal_access_tokens SET expires_at='2025-01-01 00:00:00' WHERE id=101");
    const before = await meActivity();
    expect((await authMe(meRequest())).status).toBe(401);
    expect(await meActivity()).toEqual(before);
    await admin!.query("DELETE FROM personal_access_tokens WHERE id=101");
    expect((await authMe(meRequest())).status).toBe(401);
  });
});

describe("Login and logout on MariaDB/MySQL", () => {
  beforeEach(async () => {
    await seedMe();
    await admin!.execute("UPDATE users SET password=? WHERE id=501", [sessionHash]);
    for (const [id, owner, plaintext, type] of [
      [102, 501, "synthetic-mysql-old-device", "Modules\\Core\\Models\\User"],
      [103, 702, "synthetic-mysql-other-owner", "Modules\\Core\\Models\\User"],
      [104, 501, "synthetic-mysql-other-model", "Unrelated\\Model"],
    ] as const) await admin!.execute(`INSERT INTO personal_access_tokens
      (id,tokenable_type,tokenable_id,name,token,abilities,created_at)
      VALUES (?,?,?,'auth_token',?,'["*"]','2026-01-01 00:00:00')`,
      [id, type, owner, createHash("sha256").update(plaintext).digest("hex")]);
  });

  const input = () => ({ email: sessionEmail, password: sessionPassword });
  const postLogin = (email = sessionEmail, password = sessionPassword) => login(new Request("http://localhost/api/v1/auth/login", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password }),
  }));
  const storedTokens = async () => (await admin!.query<RowDataPacket[]>("SELECT CAST(id AS CHAR) AS id,token,tokenable_type,tokenable_id FROM personal_access_tokens ORDER BY id"))[0];

  it("completes login -> me -> logout -> rejection with PHP bcrypt and unchanged response schemas", async () => {
    const response = await postLogin();
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(validateLogin(body), JSON.stringify(validateLogin.errors)).toBe(true);
    const token = body.data.token;
    const [id, plaintext] = token.split("|");
    const rows = await storedTokens();
    expect(rows).toHaveLength(3);
    expect(rows.find((row) => row.id === id)?.token).toBe(createHash("sha256").update(plaintext).digest("hex"));
    expect(await verifyDatabaseSanctumPersonalToken(`101|${secret}`, { now })).toBeNull();
    expect((await authMe(new Request("http://localhost/api/v1/auth/me", { headers: { Authorization: `Bearer ${token}` } }))).status).toBe(200);
    const outgoing = await logout(new Request("http://localhost/api/v1/auth/logout", { method: "POST", headers: { Authorization: `Bearer ${token}` } }));
    expect(outgoing.status).toBe(200);
    expect(await outgoing.json()).toEqual({ success: true, message: "D\u00e9connexion r\u00e9ussie" });
    expect(await verifyDatabaseSanctumPersonalToken(token, { now })).toBeNull();
    expect(await storedTokens()).toHaveLength(2);
    expect(await verifyDatabaseSanctumPersonalToken("103|synthetic-mysql-other-owner", { now })).not.toBeNull();
  });

  it.each([sessionEmail, "unknown@example.invalid"])("has a generic 401 and no token changes for %s", async (email) => {
    const before = await storedTokens();
    const response = await postLogin(email, "wrong-password");
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ success: false, message: "Identifiants incorrects" });
    expect(await storedTokens()).toEqual(before);
  });

  it("supports PHP Argon2id and preserves the prefix as part of the secret", async () => {
    await admin!.execute("UPDATE users SET password=? WHERE id=501", [passwordFixtures.fixtures[4].hash]);
    vi.stubEnv("SANCTUM_TOKEN_PREFIX", "mysql_test_");
    const data = await loginAccount(input(), now);
    expect(data.token.split("|")[1]).toMatch(/^mysql_test_[0-9a-f]{64}$/);
    expect((await getAuthMe(data.token, now)).user.id).toBe(501);
  });

  it("serializes simultaneous rotations and leaves one usable token as Laravel's single-session policy requires", async () => {
    const results = await Promise.all([loginAccount(input(), now), loginAccount(input(), now)]);
    const identities = await Promise.all(results.map((result) => verifyDatabaseSanctumPersonalToken(result.token, { now })));
    expect(identities.filter(Boolean)).toHaveLength(1);
    const [rows] = await admin!.query<RowDataPacket[]>("SELECT COUNT(*) AS count FROM personal_access_tokens WHERE tokenable_type=? AND tokenable_id=501", ["Modules\\Core\\Models\\User"]);
    expect(Number(rows[0].count)).toBe(1);
  });

  it("uses a consistent account/token lock order across login and me", async () => {
    const results = await Promise.allSettled([loginAccount(input(), now), getAuthMe(`101|${secret}`, now)]);
    expect(results[0].status).toBe("fulfilled");
    if (results[1].status === "rejected") expect(results[1].reason).toBeInstanceOf(UnauthenticatedError);
  });

  it("enforces the same shared account window under concurrent reservation", async () => {
    const results = await Promise.allSettled(Array.from({ length: 6 }, () => reserveLoginAttempt(sessionEmail, now)));
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(5);
    expect(results.filter((result) => result.status === "rejected" && result.reason instanceof LoginRateLimitError)).toHaveLength(1);
    const [counts] = await admin!.query<RowDataPacket[]>("SELECT attempts FROM auth_login_attempts ORDER BY attempts");
    expect(counts.map((row) => Number(row.attempts))).toEqual([5, 6]);
    await reserveLoginAttempt(sessionEmail, new Date(now.getTime() + 60_001));
    const [rows] = await admin!.query<RowDataPacket[]>("SELECT bucket FROM auth_login_attempts");
    expect(rows).toHaveLength(2);
    expect(JSON.stringify(rows)).not.toContain(sessionEmail);
  });

  it("returns Retry-After without further verification when the account budget is exhausted", async () => {
    for (let i = 0; i < 5; i++) await reserveLoginAttempt(sessionEmail, new Date());
    const before = await storedTokens();
    const response = await postLogin();
    expect(response.status).toBe(429);
    expect(Number(response.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(await storedTokens()).toEqual(before);
  });

  it("does not revoke old tokens if projection fails", async () => {
    await admin!.query("UPDATE users SET username=NULL WHERE id=501");
    const before = await storedTokens();
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await postLogin()).status).toBe(503);
    expect(await storedTokens()).toEqual(before);
  });

  it("rolls back revocations if token insertion fails", async () => {
    const before = await storedTokens();
    await admin!.query("CREATE TRIGGER fail_login_issue BEFORE INSERT ON personal_access_tokens FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='synthetic issuance failure'");
    try {
      await expect(loginAccount(input(), now)).rejects.toThrow();
      expect(await storedTokens()).toEqual(before);
    } finally { await admin!.query("DROP TRIGGER fail_login_issue"); }
  });

  it("rolls back a failed logout and leaves every other owner untouched", async () => {
    const before = await storedTokens();
    await admin!.query("CREATE TRIGGER fail_session_delete BEFORE DELETE ON personal_access_tokens FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='synthetic deletion failure'");
    try {
      await expect(logoutCurrentToken(`101|${secret}`, now)).rejects.toThrow();
      expect(await storedTokens()).toEqual(before);
    } finally { await admin!.query("DROP TRIGGER fail_session_delete"); }
  });

  it("keeps operational failure separate from an incorrect password", async () => {
    vi.stubEnv("DB_DATABASE", `${databaseName}_absent`);
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await postLogin()).status).toBe(503);
  });
});
