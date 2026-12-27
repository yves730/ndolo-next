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
import fixture from "../fixtures/public-references.json";
import lookups from "../../contracts/lookup-responses.schema.json";
import professionsSchema from "../../contracts/professions-response.schema.json";

vi.mock("server-only", () => ({}));

import { GET as professions } from "@/app/api/v1/professions/route";
import { GET as interests } from "@/app/api/v1/interests/route";
import { GET as traits } from "@/app/api/v1/personality-traits/route";
import { GET as denominations } from "@/app/api/v1/denominations/route";
import { verifyDatabaseSanctumPersonalToken } from "@/server/auth/sanctum-database";
import { withReadDatabase } from "@/server/database";

const ajv = new Ajv2020({ strict: true, allErrors: true }).addSchema(lookups);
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
  for (const statement of migration) await admin.query(statement);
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
  for (const table of ["denomination_practices", "churches", "profiles", "church_practices", "denominations", "interests", "personality_traits", "professions", "personal_access_tokens", "users"]) {
    await admin!.query(`DELETE FROM \`${table}\``);
  }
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
