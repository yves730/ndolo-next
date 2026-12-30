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
import mobileMigration from "../../migrations/mysql/004-mobile-refresh-sessions.json";
import registrationMigration from "../../migrations/mysql/005-registration-otp.json";
import profileUpdateMigration from "../../migrations/mysql/006-profile-personality-traits.json";
import profilePhotosMigration from "../../migrations/mysql/007-profile-photos.json";
import passwordRecoveryMigration from "../../migrations/mysql/008-password-recovery.json";
import accountDeletionMigration from "../../migrations/mysql/009-account-deletion.json";
import socialMigration from "../../migrations/mysql/010-social-auth.json";
import matchingMigration from "../../migrations/mysql/011-matching.json";
import messagingMigration from "../../migrations/mysql/012-messaging.json";
import socialFixture from "../fixtures/social-auth-schema.json";
import mobileFixture from "../fixtures/mobile-sessions-schema.json";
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
import { apiValidator } from "../support/api-validator.mjs";
import profileSchema from "../../contracts/profile-response.schema.json";
import { getOwnProfile, ProfileNotConfiguredError } from "@/server/profile";
import { refreshCurrentToken } from "@/server/auth/refresh";
import { GET as ownProfile } from "@/app/api/v1/profile/route";
import { POST as refresh } from "@/app/api/v1/auth/refresh/route";

const ajv = new Ajv2020({ strict: true, allErrors: true }).addSchema(lookups);
const validateMe = addFormats(new Ajv2020({ strict: true, allErrors: true })).compile(authMeSchema);
const validateLogin = apiValidator(openapi.paths["/api/v1/auth/login"].post.responses["200"].content["application/json"].schema);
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
  for (const statement of [...migration, ...authMeMigration, ...loginMigration, ...mobileMigration, ...registrationMigration, ...profileUpdateMigration, ...profilePhotosMigration, ...passwordRecoveryMigration, ...accountDeletionMigration, ...socialMigration, ...matchingMigration, ...messagingMigration]) await admin.query(statement);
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
  for (const table of ["message_events", "messages", "matching_events", "user_matches"]) await admin!.query(`DELETE FROM ${table}`);
  selectMysql();
  vi.stubEnv("DB_URL", undefined);
  vi.stubEnv("APP_URL", "http://localhost:3000");
  vi.stubEnv("PUBLIC_STORAGE_URL", undefined);
  vi.stubEnv("SANCTUM_TOKEN_PREFIX", undefined);
  for (const table of ["auth_social_identities", "auth_social_challenges", "auth_account_deletions", "auth_password_mail", "auth_password_resets", "profile_photo_cleanup", "profile_photo_operations", "auth_session_access_tokens", "auth_refresh_sessions", "auth_login_attempts", "profile_photos", "interest_profile", "settings", "denomination_practices", "churches", "profiles", "profile_locations", "church_practices", "denominations", "interests", "personality_traits", "professions", "personal_access_tokens", "users"]) {
    await admin!.query(`DELETE FROM \`${table}\``);
  }
  // A previous test intentionally reaches unsigned BIGINT max; reset only our empty test tables.
  await admin!.query("ALTER TABLE personal_access_tokens AUTO_INCREMENT = 1");
  await admin!.query("ALTER TABLE users AUTO_INCREMENT = 1");
  await admin!.query("ALTER TABLE messages AUTO_INCREMENT = 1");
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

it("matching migration 011 enforces directed archival uniqueness, queued event identity and cascade edges", async () => {
  await seedMe();
  await admin!.query(`INSERT INTO user_matches (id,profile_id,matched_profile_id,deleted_at)
    VALUES (1,801,802,'2026-01-01 00:00:00.123456'),(2,802,801,NULL)`);
  const [pairs] = await admin!.query<RowDataPacket[]>("SELECT status,match_score,message,matched_at,created_at,updated_at FROM user_matches ORDER BY id");
  expect(pairs).toEqual(Array(2).fill({ status: "pending", match_score: null, message: null, matched_at: null, created_at: null, updated_at: null }));
  await expect(admin!.query("INSERT INTO user_matches (profile_id,matched_profile_id) VALUES (801,802)")).rejects.toMatchObject({ code: "ER_DUP_ENTRY" });
  await expect(admin!.query("INSERT INTO user_matches (profile_id,matched_profile_id) VALUES (801,999)")).rejects.toMatchObject({ code: "ER_NO_REFERENCED_ROW_2" });
  const [indexes] = await admin!.query<RowDataPacket[]>("SHOW INDEX FROM user_matches");
  for (const [name, columns] of Object.entries({ user_matches_pair_unique: ["profile_id", "matched_profile_id"],
    user_matches_profile_status_index: ["profile_id", "status"], user_matches_target_status_index: ["matched_profile_id", "status"],
    user_matches_score_index: ["match_score"] })) {
    expect(indexes.filter((row) => row.Key_name === name).sort((a, b) => a.Seq_in_index - b.Seq_in_index).map((row) => row.Column_name)).toEqual(columns);
  }
  await admin!.query(`INSERT INTO matching_events (id,event_type,match_id,sender_profile_id,recipient_user_id,created_at)
    VALUES ('00000000-0000-4000-8000-000000000001','like',1,801,702,'2026-01-02 03:04:05.123456')`);
  await expect(admin!.query(`INSERT INTO matching_events (id,event_type,match_id,sender_profile_id,recipient_user_id,created_at)
    VALUES ('00000000-0000-4000-8000-000000000002','like',1,801,702,'2026-01-02 03:04:05.123456')`)).rejects.toMatchObject({ code: "ER_DUP_ENTRY" });
  const [events] = await admin!.query<RowDataPacket[]>("SELECT created_at,processed_at FROM matching_events");
  expect(events).toEqual([{ created_at: "2026-01-02 03:04:05.123456", processed_at: null }]);
  await admin!.query("DELETE FROM profiles WHERE id=801");
  expect((await admin!.query<RowDataPacket[]>("SELECT * FROM user_matches"))[0]).toEqual([]);
  expect((await admin!.query<RowDataPacket[]>("SELECT * FROM matching_events"))[0]).toEqual([]);
  expect((await admin!.query<RowDataPacket[]>("SELECT id FROM profiles WHERE id=802"))[0]).toHaveLength(1);
});

it("messaging 012 preserves source columns, unsigned identities, enums, precision and indexes", async () => {
  await seedMe();
  const [columns] = await admin!.execute<RowDataPacket[]>(`SELECT TABLE_NAME,COLUMN_NAME,COLUMN_TYPE,IS_NULLABLE,
    DATETIME_PRECISION,CHARACTER_SET_NAME,COLLATION_NAME FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA=? AND TABLE_NAME IN ('messages','message_events')`, [databaseName]);
  for (const [table, names] of [["messages", ["id","sender_profile_id","receiver_profile_id","match_id"]],
    ["message_events", ["message_id","recipient_user_id"]]] as const) {
    for (const name of names) expect(columns.find((row) => row.TABLE_NAME === table && row.COLUMN_NAME === name)?.COLUMN_TYPE).toMatch(/^bigint(?:\(20\))? unsigned$/);
  }
  expect(columns.find((row) => row.TABLE_NAME === "messages" && row.COLUMN_NAME === "message_type")?.COLUMN_TYPE)
    .toBe("enum('text','image','audio','prayer','verse','system')");
  expect(columns.find((row) => row.COLUMN_NAME === "delivery_status")?.COLUMN_TYPE)
    .toBe("enum('pending','sent','delivered','read')");
  for (const [table, names] of [["messages", ["read_at","delivered_at","created_at","updated_at","deleted_at"]],
    ["message_events", ["available_at","created_at","processed_at"]]] as const) {
    for (const name of names) {
      const column = columns.find((row) => row.TABLE_NAME === table && row.COLUMN_NAME === name);
      expect(column).toMatchObject({ COLUMN_TYPE: "datetime(6)",
        IS_NULLABLE: table === "message_events" && name !== "processed_at" ? "NO" : "YES" });
      expect(Number(column?.DATETIME_PRECISION)).toBe(6);
    }
  }
  for (const name of ["id","event_type"]) expect(columns.find((row) => row.TABLE_NAME === "message_events" && row.COLUMN_NAME === name))
    .toMatchObject({ COLUMN_TYPE: name === "id" ? "char(36)" : "varchar(16)", CHARACTER_SET_NAME: "ascii", COLLATION_NAME: "ascii_bin" });
  const [indexes] = await admin!.query<RowDataPacket[]>("SHOW INDEX FROM messages");
  for (const [name, fields] of Object.entries({
    messages_sender_profile_id_receiver_profile_id_index: ["sender_profile_id","receiver_profile_id"],
    messages_receiver_profile_id_is_read_index: ["receiver_profile_id","is_read"],
    messages_match_id_created_at_index: ["match_id","created_at"],
  })) expect(indexes.filter((row) => row.Key_name === name).sort((a,b) => a.Seq_in_index - b.Seq_in_index).map((row) => row.Column_name)).toEqual(fields);
  await admin!.query("INSERT INTO messages (id,sender_profile_id,receiver_profile_id,content) VALUES (1,801,802,'Synthetic source content')");
  expect((await admin!.query<RowDataPacket[]>(`SELECT message_type,attachments,is_read,is_blocked,delivery_status,
    read_at,delivered_at,created_at,updated_at,deleted_at,match_id FROM messages`))[0]).toEqual([{
    message_type: "text", attachments: null, is_read: 0, is_blocked: 0, delivery_status: "pending", read_at: null,
    delivered_at: null, created_at: null, updated_at: null, deleted_at: null, match_id: null,
  }]);
  for (const column of ["sender_profile_id","receiver_profile_id","match_id"]) {
    await expect(admin!.query(`UPDATE messages SET ${column}=999`)).rejects.toMatchObject({ code: "ER_NO_REFERENCED_ROW_2" });
  }
  const [[mode]] = await admin!.query<RowDataPacket[]>("SELECT @@SESSION.sql_mode AS value");
  await admin!.query("SET SESSION sql_mode = 'STRICT_ALL_TABLES,NO_ZERO_DATE,NO_ZERO_IN_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION'");
  try {
    await expect(admin!.query("UPDATE messages SET content=NULL")).rejects.toMatchObject({ code: "ER_BAD_NULL_ERROR" });
    for (const column of ["message_type", "delivery_status"]) await expect(admin!.query(`UPDATE messages SET ${column}='invalid'`)).rejects.toThrow();
    await expect(admin!.query("UPDATE messages SET attachments='invalid-json'")).rejects.toThrow();
  } finally { await admin!.execute("SET SESSION sql_mode = ?", [mode.value]); }
  await admin!.query(`UPDATE messages SET attachments='{"synthetic":true}',read_at='2026-01-02 03:04:05.123456',
    delivered_at='2026-01-02 03:04:05.654321' WHERE id=1`);
  expect((await admin!.query<RowDataPacket[]>("SELECT read_at,delivered_at FROM messages"))[0])
    .toEqual([{ read_at: "2026-01-02 03:04:05.123456", delivered_at: "2026-01-02 03:04:05.654321" }]);
  const big = "18446744073709551615";
  await admin!.execute("INSERT INTO messages (id,sender_profile_id,receiver_profile_id,content) VALUES (?,801,802,'Unsigned max')", [big]);
  expect((await admin!.query<RowDataPacket[]>("SELECT id FROM messages ORDER BY id DESC LIMIT 1"))[0]).toEqual([{ id: big }]);
});

it("messaging 012 enforces future event uniqueness, nullable recipients and all five FK delete rules", async () => {
  await seedMe();
  await admin!.query("INSERT INTO user_matches (id,profile_id,matched_profile_id) VALUES (1,801,802)");
  await admin!.query("INSERT INTO messages (id,sender_profile_id,receiver_profile_id,match_id,content) VALUES (1,801,802,1,'Synthetic shared content')");
  const insert = (id: string, type: string, message: number, recipient: number | null) => admin!.execute(`INSERT INTO message_events
    (id,event_type,message_id,recipient_user_id,available_at,created_at) VALUES (?,?,?,?,?,?)`,
  [id, type, message, recipient, "2026-01-02 03:19:05.123456", "2026-01-02 03:04:05.123456"]);
  await insert("00000000-0000-4000-8000-000000000001", "broadcast", 1, null);
  await expect(insert("00000000-0000-4000-8000-000000000002", "broadcast", 1, 702)).rejects.toMatchObject({ code: "ER_DUP_ENTRY" });
  await expect(insert("00000000-0000-4000-8000-000000000003", "notification", 999, 702)).rejects.toMatchObject({ code: "ER_NO_REFERENCED_ROW_2" });
  await expect(insert("00000000-0000-4000-8000-000000000004", "notification", 1, 999)).rejects.toMatchObject({ code: "ER_NO_REFERENCED_ROW_2" });
  await insert("00000000-0000-4000-8000-000000000005", "notification", 1, 702);
  expect((await admin!.query<RowDataPacket[]>("SELECT available_at,created_at,processed_at FROM message_events ORDER BY id"))[0])
    .toEqual(Array(2).fill({ available_at: "2026-01-02 03:19:05.123456", created_at: "2026-01-02 03:04:05.123456", processed_at: null }));
  await admin!.query("DELETE FROM users WHERE id=702");
  expect((await admin!.query<RowDataPacket[]>("SELECT event_type,recipient_user_id FROM message_events"))[0])
    .toEqual([{ event_type: "broadcast", recipient_user_id: null }]);
  await admin!.query("DELETE FROM user_matches WHERE id=1");
  expect((await admin!.query<RowDataPacket[]>("SELECT match_id FROM messages"))[0]).toEqual([{ match_id: null }]);
  await admin!.query("DELETE FROM messages WHERE id=1");
  expect((await admin!.query<RowDataPacket[]>("SELECT * FROM message_events"))[0]).toEqual([]);
  for (const profile of [801,802]) {
    await admin!.query("INSERT INTO messages (id,sender_profile_id,receiver_profile_id,content) VALUES (1,801,802,'Synthetic cascade')");
    await insert("00000000-0000-4000-8000-000000000006", "broadcast", 1, null);
    await admin!.query(`DELETE FROM profiles WHERE id=${profile}`);
    expect((await admin!.query<RowDataPacket[]>("SELECT * FROM messages"))[0]).toEqual([]);
    expect((await admin!.query<RowDataPacket[]>("SELECT * FROM message_events"))[0]).toEqual([]);
    if (profile === 801) await admin!.query("INSERT INTO profiles (id,user_id) VALUES (801,501)");
  }
});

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
      for (const statement of [...mobileFixture.schema, ...socialFixture.schema, ...authMeFixture.sqliteSchema, ...authMeFixture.data]) sqlite.exec(statement);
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
    expect(body.data.refreshToken).toEqual(expect.any(String));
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

describe("Own profile and current-token refresh on MariaDB/MySQL", () => {
  const validateProfile = addFormats(new Ajv2020({ strict: true, allErrors: true }))
    .addSchema(authMeSchema, "auth-me-response.schema.json").compile(profileSchema);
  const credential = `101|${secret}`;
  const profileRequest = (authorization = `Bearer ${credential}`, query = "") => new Request(
    `http://localhost/api/v1/profile${query}`, { headers: { Authorization: authorization } },
  );
  const refreshRequest = (authorization = `Bearer ${credential}`) => new Request("http://localhost/api/v1/auth/refresh", {
    method: "POST", headers: { Authorization: authorization },
  });
  const storedTokens = async () => (await admin!.query<RowDataPacket[]>(
    "SELECT CAST(id AS CHAR) AS id,tokenable_type,CAST(tokenable_id AS CHAR) AS tokenable_id,name,token,abilities,expires_at,last_used_at,created_at,updated_at FROM personal_access_tokens ORDER BY id",
  ))[0];

  beforeEach(async () => {
    await seedMe();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
  });
  afterEach(() => vi.useRealTimers());

  it("returns the direct complete own profile with APP_URL main photo and no auth/me envelope", async () => {
    const profile = await getOwnProfile(credential, now);
    expect({ ...profile, interests: [...profile.interests].sort((a, b) => a.id - b.id) }).toEqual({
      ...authMeExpected.profile, profileImage: "http://localhost:3000/profile-photos/main.jpg", personalityTraits: [],
    });
    expect(profile.personalityTraits).toEqual([]);
    expect(profile).not.toHaveProperty("user");
    expect(validateProfile({ success: true, data: profile }), JSON.stringify(validateProfile.errors)).toBe(true);
    expect(await meActivity()).toEqual({
      token: { last_used_at: "2026-01-02 03:04:05.000000", updated_at: "2026-01-02 03:04:05.000000" },
      user: { last_seen_at: "2026-01-02 03:04:05.000000", updated_at: "2026-01-02 03:04:05.123456" },
    });
  });

  it("keeps profileImage on APP_URL while photos use PUBLIC_STORAGE_URL", async () => {
    vi.stubEnv("APP_URL", "https://app.example.invalid/base/");
    vi.stubEnv("PUBLIC_STORAGE_URL", "https://storage.example.invalid/photos/");
    const response = await ownProfile(profileRequest());
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(response.headers.get("Content-Type")).toContain("application/json");
    expect(validateProfile(body), JSON.stringify(validateProfile.errors)).toBe(true);
    expect(body.data.profileImage).toBe("https://app.example.invalid/base/profile-photos/main.jpg");
    expect(body.data.photos[0].url).toBe("https://storage.example.invalid/photos/profile-photos/main.jpg");
    for (const value of [secret, "SYNTHETIC_PASSWORD", "SYNTHETIC_REMEMBER", "SYNTHETIC_OTP", "SYNTHETIC_PUSH", "Bob Private"]) {
      expect(JSON.stringify(body)).not.toContain(value);
    }
  });

  it("keeps both old validators closed while allowing own-profile fields only on the profile contract", () => {
    const profile = { ...authMeExpected.profile, profileImage: null, personalityTraits: [] };
    expect(validateProfile({ success: true, data: profile })).toBe(true);
    expect(validateProfile({ success: true, data: { ...profile, unexpected: [] } })).toBe(false);
    expect(validateMe({ success: true, data: { ...authMeExpected, profile } })).toBe(false);
    expect(validateLogin({ success: true, data: { ...authMeExpected, profile, token: "synthetic", token_type: "Bearer",
      refreshToken: `r1.00000000-0000-4000-8000-000000000000.${"a".repeat(64)}`,
    } })).toBe(false);
  });

  it("returns null profileImage, not another photo, when no main photo exists", async () => {
    await admin!.query("UPDATE profile_photos SET is_main=0 WHERE profile_id=801");
    const body = await (await ownProfile(profileRequest())).json();
    expect(body.data.profileImage).toBeNull();
    expect(body.data.photoCount).toBe(2);
    expect(validateProfile(body), JSON.stringify(validateProfile.errors)).toBe(true);
  });

  it("does not query settings or require the user DTO to project a profile", async () => {
    await admin!.query("UPDATE users SET username=NULL WHERE id=501");
    await admin!.query("RENAME TABLE settings TO profile_test_hidden_settings");
    try {
      expect((await getOwnProfile(credential, now)).id).toBe(801);
      expect((await ownProfile(profileRequest())).status).toBe(200);
    } finally {
      await admin!.query("RENAME TABLE profile_test_hidden_settings TO settings");
    }
  });

  it("reads fresh state on two requests with the same Bearer and ignores cross-owner query IDs", async () => {
    const first = await ownProfile(profileRequest(undefined, "?userId=702&profileId=802&id=802"));
    expect((await first.json()).data).toMatchObject({ id: 801, bio: "Synthetic bio" });
    await admin!.query("UPDATE profiles SET bio='Synthetic fresh profile' WHERE id=801");
    const second = await ownProfile(profileRequest(undefined, "?user_id=702&profile_id=802"));
    expect(second.status).toBe(200);
    expect((await second.json()).data).toMatchObject({ id: 801, bio: "Synthetic fresh profile" });
  });

  it.each(["missing", "soft-deleted"])("returns 404 with no activity for a %s own profile", async (state) => {
    await admin!.query(state === "missing"
      ? "UPDATE profiles SET user_id=NULL WHERE id=801"
      : "UPDATE profiles SET deleted_at='2026-01-01 00:00:00' WHERE id=801");
    const before = await meActivity();
    await expect(getOwnProfile(credential, now)).rejects.toBeInstanceOf(ProfileNotConfiguredError);
    const response = await ownProfile(profileRequest());
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ success: false, message: "Profil non configur\u00e9" });
    expect(await meActivity()).toEqual(before);
  });

  it.each(["invalid enum", "duplicate profile"])("returns 503 with no activity for %s", async (failure) => {
    await admin!.query(failure === "invalid enum"
      ? "UPDATE profiles SET faith_level='invalid' WHERE id=801"
      : "UPDATE profiles SET user_id=501 WHERE id=802");
    const before = await meActivity();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const response = await ownProfile(profileRequest());
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ success: false, message: "Service temporarily unavailable" });
    expect(await meActivity()).toEqual(before);
  });

  it.each(["Basic abc", "Bearer 101|wrong", "Bearer 999|unknown", "Bearer 101|bad, Bearer duplicate"])(
    "rejects %s on both new HTTP handlers without activity", async (authorization) => {
      const before = await meActivity();
      const tokens = await storedTokens();
      for (const response of [await ownProfile(profileRequest(authorization)), await refresh(refreshRequest(authorization))]) {
        expect(response.status).toBe(401);
        expect(response.headers.get("WWW-Authenticate")).toBe("Bearer");
        expect(response.headers.get("Cache-Control")).toBe("private, no-store");
        expect(await response.json()).toEqual({ message: "Unauthenticated." });
      }
      expect(await meActivity()).toEqual(before);
      expect(await storedTokens()).toEqual(tokens);
    },
  );

  it("rejects absent Bearer and body-only refreshToken even when storage is unavailable", async () => {
    vi.stubEnv("DB_DATABASE", `${databaseName}_absent`);
    expect((await ownProfile(new Request("http://localhost/api/v1/profile"))).status).toBe(401);
    const response = await refresh(new Request("http://localhost/api/v1/auth/refresh", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ refreshToken: credential }),
    }));
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ message: "Unauthenticated." });
  });

  it("reports storage outages as 503 on both handlers without activity or rotation", async () => {
    const before = await meActivity();
    const tokens = await storedTokens();
    vi.stubEnv("DB_DATABASE", `${databaseName}_absent`);
    vi.spyOn(console, "error").mockImplementation(() => {});
    for (const response of [await ownProfile(profileRequest()), await refresh(refreshRequest())]) {
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ success: false, message: "Service temporarily unavailable" });
    }
    expect(await meActivity()).toEqual(before);
    expect(await storedTokens()).toEqual(tokens);
  });

  it.each(["expired", "revoked"])("rejects a persisted %s token on both handlers without activity", async (state) => {
    await admin!.query(state === "expired"
      ? "UPDATE personal_access_tokens SET expires_at='2025-01-01 00:00:00' WHERE id=101"
      : "DELETE FROM personal_access_tokens WHERE id=101");
    const before = await meActivity();
    await expect(refreshCurrentToken(credential, now)).rejects.toBeInstanceOf(UnauthenticatedError);
    expect((await ownProfile(profileRequest())).status).toBe(401);
    expect((await refresh(refreshRequest())).status).toBe(401);
    expect(await meActivity()).toEqual(before);
  });

  it("rotates only the current token, retaining other devices, owners and model tokens with restricted policy", async () => {
    for (const [id, owner, plaintext, type] of [
      [102, 501, "synthetic-mysql-old-device", "Modules\\Core\\Models\\User"],
      [103, 702, "synthetic-mysql-other-owner", "Modules\\Core\\Models\\User"],
      [104, 501, "synthetic-mysql-other-model", "Unrelated\\Model"],
    ] as const) await admin!.execute(`INSERT INTO personal_access_tokens
      (id,tokenable_type,tokenable_id,name,token,abilities,created_at)
      VALUES (?,?,?,'auth_token',?,'["*"]','2026-01-01 00:00:00')`,
      [id, type, owner, createHash("sha256").update(plaintext).digest("hex")]);
    await admin!.query(`UPDATE personal_access_tokens SET abilities='["messages:read"]',
      expires_at='2027-01-02 03:04:05.123456' WHERE id=101`);
    const before = await storedTokens();
    const result = await refreshCurrentToken(credential, now);
    expect(result.token_type).toBe("Bearer");
    const [id, plaintext] = result.token.split("|");
    const tokens = await storedTokens();
    expect(tokens).toHaveLength(before.length);
    expect(tokens.filter((row) => row.id !== id)).toEqual(before.filter((row) => row.id !== "101"));
    expect(tokens.find((row) => row.id === id)).toMatchObject({
      token: createHash("sha256").update(plaintext).digest("hex"), abilities: '["messages:read"]',
      expires_at: "2027-01-02 03:04:05.123456", created_at: "2026-01-02 03:04:05.000000",
      updated_at: "2026-01-02 03:04:05.000000", last_used_at: null,
    });
    expect(await verifyDatabaseSanctumPersonalToken(credential, { now })).toBeNull();
    expect(await verifyDatabaseSanctumPersonalToken(result.token, { now })).toEqual({ tokenId: id, userId: "501", abilities: ["messages:read"] });
    expect(await verifyDatabaseSanctumPersonalToken("102|synthetic-mysql-old-device", { now })).not.toBeNull();
    expect(await verifyDatabaseSanctumPersonalToken("103|synthetic-mysql-other-owner", { now })).not.toBeNull();
  });

  it("returns only nested token/token_type over HTTP and replaces rather than accumulating sessions", async () => {
    const response = await refresh(refreshRequest());
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(body).toEqual({ success: true, message: "Token rafra\u00eechi avec succ\u00e8s", data: { token: expect.any(String), token_type: "Bearer" } });
    expect(Object.keys(body.data).sort()).toEqual(["token", "token_type"]);
    expect((await storedTokens())).toHaveLength(1);
    expect((await refresh(refreshRequest())).status).toBe(401);
    const next = await refreshCurrentToken(body.data.token, now);
    expect(await storedTokens()).toHaveLength(1);
    expect(await verifyDatabaseSanctumPersonalToken(body.data.token, { now })).toBeNull();
    expect(await verifyDatabaseSanctumPersonalToken(next.token, { now })).not.toBeNull();
  });

  it("rotates without profiles, settings or a valid user DTO", async () => {
    await admin!.query("UPDATE users SET username=NULL WHERE id=501");
    await admin!.query("RENAME TABLE profiles TO refresh_test_hidden_profiles, settings TO refresh_test_hidden_settings");
    try {
      const response = await refresh(refreshRequest());
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(await verifyDatabaseSanctumPersonalToken(body.data.token, { now })).not.toBeNull();
    } finally {
      await admin!.query("RENAME TABLE refresh_test_hidden_profiles TO profiles, refresh_test_hidden_settings TO settings");
    }
  });

  it.each(["prefix", "trigger"])("rolls back deletion and keeps the old credential valid on %s issuance failure", async (failure) => {
    const before = await storedTokens();
    const activity = await meActivity();
    if (failure === "prefix") vi.stubEnv("SANCTUM_TOKEN_PREFIX", "invalid,prefix");
    else await admin!.query("CREATE TRIGGER fail_refresh_issue BEFORE INSERT ON personal_access_tokens FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='synthetic refresh issuance failure'");
    try {
      await expect(refreshCurrentToken(credential, now)).rejects.toThrow();
      vi.spyOn(console, "error").mockImplementation(() => {});
      expect((await refresh(refreshRequest())).status).toBe(503);
      expect(await storedTokens()).toEqual(before);
      expect(await meActivity()).toEqual(activity);
      expect(await verifyDatabaseSanctumPersonalToken(credential, { now })).not.toBeNull();
    } finally {
      if (failure === "trigger") await admin!.query("DROP TRIGGER fail_refresh_issue");
    }
  });

  it("allows exactly one concurrent rotation of a single valid old credential", async () => {
    const results = await Promise.allSettled([
      refreshCurrentToken(credential, now), refreshCurrentToken(credential, now),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected" && result.reason instanceof UnauthenticatedError)).toHaveLength(1);
    for (const result of results) if (result.status === "fulfilled") {
      expect(await verifyDatabaseSanctumPersonalToken(result.value.token, { now })).not.toBeNull();
    }
    expect(await verifyDatabaseSanctumPersonalToken(credential, { now })).toBeNull();
    expect(await storedTokens()).toHaveLength(1);
  });

  it("uses current locked expiry and abilities after waiting behind the account lock, not the initial snapshot", async () => {
    await admin!.query(`UPDATE personal_access_tokens SET expires_at='2030-01-02 03:04:05.654321', abilities='["*"]' WHERE id=101`);
    await admin!.beginTransaction();
    let pending: Promise<PromiseSettledResult<Awaited<ReturnType<typeof refreshCurrentToken>>>[]> | undefined;
    try {
      await admin!.query("SELECT id FROM users WHERE id=501 FOR UPDATE");
      pending = Promise.allSettled([refreshCurrentToken(credential, now)]);
      await new Promise((resolve) => setTimeout(resolve, 100));
      await admin!.query(`UPDATE personal_access_tokens SET expires_at='2027-01-02 03:04:05.123456', abilities='["messages:read"]' WHERE id=101`);
      await admin!.commit();
      const [result] = await pending;
      expect(result.status).toBe("fulfilled");
      if (result.status !== "fulfilled") throw result.reason;
      const tokens = await storedTokens();
      expect(tokens).toHaveLength(1);
      expect(tokens[0]).toMatchObject({ expires_at: "2027-01-02 03:04:05.123456", abilities: '["messages:read"]' });
      expect(await verifyDatabaseSanctumPersonalToken(result.value.token, { now })).toMatchObject({ abilities: ["messages:read"] });
    } finally {
      await admin!.rollback();
      if (pending) await pending;
    }
  });
});
