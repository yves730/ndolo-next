import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { QueryValue, WriteDatabase } from "@/server/database";
import references from "./fixtures/public-references.json";
import me from "./fixtures/auth-me.json";
import attempts from "./fixtures/login-attempts-schema.json";
import { authSchema } from "./support/sanctum-schema";

vi.mock("server-only", () => ({}));
import { assertAccountDeletionSchema } from "@/server/auth/account-deletion-guard";

type Row = Record<string, unknown>;
let directory: string;
let sqlite: Database.Database;
let database: WriteDatabase;
const unavailable = new Error("Account deletion is unavailable");
const bookkeeping: Record<string, string> = {
  ndolo_migrations: "name TEXT PRIMARY KEY, checksum TEXT NOT NULL, started_at TEXT NOT NULL, applied_at TEXT",
  ndolo_recipe_seeds: "name TEXT PRIMARY KEY, source_checksum TEXT NOT NULL, seeded_at TEXT NOT NULL",
  __ndolo_recipe_migrations: "name TEXT PRIMARY KEY",
};
const preservedTables = ["professions", "interests", "personality_traits", "denominations", "church_practices",
  "denomination_practices", "churches", "profile_locations", "settings", "auth_phone_challenges", "auth_social_challenges", ...Object.keys(bookkeeping)];

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "ndolo-deletion-guard-"));
  const path = join(directory, "guard.sqlite");
  sqlite = new Database(path);
  sqlite.pragma("foreign_keys = ON");
  sqlite.exec("BEGIN");
  sqlite.exec("CREATE TABLE professions (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE)");
  for (const sql of [...references.schema, ...authSchema.schema, ...me.sqliteSchema, ...attempts.schema]) sqlite.exec(sql);
  sqlite.exec("COMMIT");
  database = {
    dialect: "sqlite",
    async all<T extends Row>(sql: string, params: QueryValue[] = []) { return sqlite.prepare<QueryValue[], T>(sql).all(...params); },
    run: vi.fn(async () => { throw new Error("Guard must not write"); }),
  };
  for (const [key, value] of Object.entries({ DB_CONNECTION: "sqlite", DB_DATABASE: path, DB_FOREIGN_KEYS: "true", NODE_ENV: "test" })) vi.stubEnv(key, value);
  vi.stubEnv("DB_URL", undefined);
});

afterEach(() => {
  sqlite.close();
  rmSync(directory, { recursive: true, force: true });
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function mysql(name = "ndolo_next_test_123_0123456789abcdef") {
  vi.stubEnv("DB_CONNECTION", "mysql");
  vi.stubEnv("DB_HOST", "127.0.0.1");
  vi.stubEnv("DB_PORT", "3306");
  vi.stubEnv("DB_DATABASE", name);
  const objects = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name<>'sqlite_sequence'").all() as Row[];
  const columns: Row[] = [];
  const links: Row[] = [];
  for (const object of objects) {
    for (const field of sqlite.prepare("SELECT name FROM pragma_table_xinfo(?)").all(object.name)) {
      columns.push({ table_name: object.name, ...(field as Row) });
    }
    for (const field of sqlite.prepare("SELECT * FROM pragma_foreign_key_list(?)").all(object.name) as Row[]) {
      links.push({ source_schema: name, table_name: object.name, column_name: field.from, target: field.table, target_column: field.to,
        target_schema: name, position: 1, constraint_name: `fk_${field.id}`, delete_rule: field.on_delete, update_rule: "RESTRICT" });
    }
  }
  // Unlike the minimal SQLite auth fixtures, migration 001 always includes both timestamps.
  columns.push({ table_name: "professions", name: "created_at" }, { table_name: "professions", name: "updated_at" });
  const metadata = {
    selected: [{ name }] as Row[],
    foreignKeyChecks: [{ enabled: 1 }] as Row[],
    privileges: [{ privilege: "SELECT" }, { privilege: "TRIGGER" }] as Row[],
    objects: objects.map((row) => ({ ...row, type: "BASE TABLE", engine: "InnoDB" })) as Row[],
    triggers: [] as Row[], columns, links,
  };
  database = {
    dialect: "mysql",
    all: vi.fn(async (sql: string): Promise<Row[]> => {
      if (sql === "SELECT DATABASE() AS name") return metadata.selected;
      if (sql === "SELECT @@SESSION.foreign_key_checks AS enabled") return metadata.foreignKeyChecks;
      if (sql.includes("information_schema.USER_PRIVILEGES")) return metadata.privileges;
      if (sql.includes("information_schema.TABLES")) return metadata.objects;
      if (sql.includes("information_schema.TRIGGERS")) return metadata.triggers;
      if (sql.includes("information_schema.COLUMNS")) return metadata.columns;
      if (sql.includes("information_schema.KEY_COLUMN_USAGE")) return metadata.links;
      throw new Error("Unexpected metadata query");
    }) as WriteDatabase["all"],
    run: vi.fn(async () => { throw new Error("Guard must not write"); }),
  };
  return metadata;
}

describe("account deletion SQLite pilot guard", () => {
  it("accepts the complete genuine fixture graph without consulting the activation flag or writing", async () => {
    vi.stubEnv("ACCOUNT_DELETION_ENABLED", "false");
    await expect(assertAccountDeletionSchema(database)).resolves.toBeUndefined();
    expect(database.run).not.toHaveBeenCalled();
  });

  it.each(["ndolo_migrations", "ndolo_recipe_seeds", "__ndolo_recipe_migrations"])("permits optional bookkeeping %s", async (table) => {
    sqlite.exec(`CREATE TABLE ${table} (${bookkeeping[table]})`);
    await expect(assertAccountDeletionSchema(database)).resolves.toBeUndefined();
  });

  it.each(["", "ALTER TABLE professions ADD COLUMN created_at TEXT", "ALTER TABLE professions ADD COLUMN created_at TEXT; ALTER TABLE professions ADD COLUMN updated_at TEXT"])("accepts the known SQLite professions variant: %s", async (sql) => {
    if (sql) sqlite.exec(sql);
    await expect(assertAccountDeletionSchema(database)).resolves.toBeUndefined();
  });

  it.each(preservedTables)("rejects unknown non-FK columns on preserved or bookkeeping table %s", async (table) => {
    if (bookkeeping[table]) sqlite.exec(`CREATE TABLE ${table} (${bookkeeping[table]})`);
    const column = table === "settings" ? "user_id" : "billing_customer_id";
    sqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`);
    await expect(assertAccountDeletionSchema(database)).rejects.toEqual(unavailable);
  });

  it.each(Object.keys(bookkeeping))("rejects incomplete bookkeeping schema %s", async (table) => {
    sqlite.exec(`CREATE TABLE ${table} (unexpected_name TEXT PRIMARY KEY)`);
    await expect(assertAccountDeletionSchema(database)).rejects.toEqual(unavailable);
  });

  it.each(["payments", "legacy_messages"])("rejects unknown %s even without a foreign key", async (table) => {
    sqlite.exec(`CREATE TABLE ${table} (id INTEGER PRIMARY KEY)`);
    await expect(assertAccountDeletionSchema(database)).rejects.toEqual(unavailable);
  });

  it.each(["users", "profiles", "profile_photos", "interest_profile", "personality_trait_profile", "personal_access_tokens",
    "auth_login_attempts", "auth_refresh_sessions", "auth_session_access_tokens", "auth_registration_operations",
    "profile_photo_operations", "profile_photo_cleanup", "auth_password_resets", "auth_password_mail", "auth_account_deletions", "auth_social_identities", "user_matches", "matching_events", "messages", "message_events"])("rejects an extra erased column on %s", async (table) => {
    sqlite.exec(`ALTER TABLE ${table} ADD COLUMN future_billing_id TEXT`);
    await expect(assertAccountDeletionSchema(database)).rejects.toEqual(unavailable);
  });

  it("also detects generated erased columns", async () => {
    sqlite.exec("ALTER TABLE users ADD COLUMN future_avatar TEXT GENERATED ALWAYS AS (name) VIRTUAL");
    await expect(assertAccountDeletionSchema(database)).rejects.toEqual(unavailable);
  });

  it.each(["settings", "auth_phone_challenges", "ndolo_recipe_seeds"])("rejects a new user FK on otherwise known %s", async (table) => {
    if (table === "ndolo_recipe_seeds") sqlite.exec(`CREATE TABLE ndolo_recipe_seeds (${bookkeeping.ndolo_recipe_seeds})`);
    sqlite.exec(`ALTER TABLE ${table} ADD COLUMN user_id INTEGER REFERENCES users(id) ON DELETE CASCADE`);
    await expect(assertAccountDeletionSchema(database)).rejects.toEqual(unavailable);
  });

  it.each([
    "CREATE TRIGGER future_cleanup AFTER DELETE ON users BEGIN DELETE FROM settings; END",
    "CREATE VIEW public_users AS SELECT id FROM users",
    "CREATE TEMP TABLE payments (id INTEGER)",
    "CREATE TEMP VIEW public_users AS SELECT id FROM users",
    "CREATE TEMP TRIGGER future_cleanup AFTER DELETE ON main.users BEGIN DELETE FROM settings; END",
    "ATTACH DATABASE ':memory:' AS billing",
    "PRAGMA foreign_keys = OFF",
    "DROP TABLE auth_account_deletions",
    "DROP TABLE auth_social_challenges",
    "ALTER TABLE auth_refresh_sessions DROP COLUMN auth_method",
    "ALTER TABLE users DROP COLUMN push_token",
  ])("fails closed for unsupported DDL: %s", async (sql) => {
    sqlite.exec(sql);
    await expect(assertAccountDeletionSchema(database)).rejects.toEqual(unavailable);
  });

  it.each(["CASCADE", "RESTRICT", "NO ACTION"])("rejects changed profiles.user_id delete rule %s", async (rule) => {
    const all = database.all.bind(database);
    database.all = async <T extends Row>(sql: string, params?: QueryValue[]) => {
      const rows = await all<T>(sql, params);
      return params?.[0] === "profiles" && sql.includes("pragma_foreign_key_list")
        ? rows.map((row) => row.from === "user_id" ? { ...row, on_delete: rule } : row) : rows;
    };
    await expect(assertAccountDeletionSchema(database)).rejects.toEqual(unavailable);
  });

  it.each(["auth_social_identities", "auth_refresh_sessions"])("requires the social CASCADE edge on %s", async (table) => {
    const all = database.all.bind(database);
    database.all = async <T extends Row>(sql: string, params?: QueryValue[]) => {
      const rows = await all<T>(sql, params);
      return params?.[0] === table && sql.includes("pragma_foreign_key_list")
        ? rows.map((row) => row.from === (table === "auth_social_identities" ? "user_id" : "social_identity_id") ? { ...row, on_delete: "SET NULL" } : row) : rows;
    };
    await expect(assertAccountDeletionSchema(database)).rejects.toEqual(unavailable);
  });

  it.each([
    ["user_matches", "profile_id", "profiles"],
    ["user_matches", "matched_profile_id", "profiles"],
    ["matching_events", "match_id", "user_matches"],
    ["matching_events", "sender_profile_id", "profiles"],
    ["matching_events", "recipient_user_id", "users"],
  ])("requires the approved 011 edge %s.%s -> %s", async (table, column, target) => {
    const links = sqlite.prepare("SELECT * FROM pragma_foreign_key_list(?)").all(table);
    expect(links).toContainEqual(expect.objectContaining({ from: column, table: target, to: "id", on_delete: "CASCADE" }));
    const all = database.all.bind(database);
    database.all = async <T extends Row>(sql: string, params?: QueryValue[]) => {
      const rows = await all<T>(sql, params);
      return params?.[0] === table && sql.includes("pragma_foreign_key_list")
        ? rows.filter((row) => row.from !== column) : rows;
    };
    await expect(assertAccountDeletionSchema(database)).rejects.toEqual(unavailable);
  });

  it("refuses a peer entity cascading from an approved matching relation", async () => {
    sqlite.exec("CREATE TABLE legacy_messages (id INTEGER PRIMARY KEY, match_id INTEGER REFERENCES user_matches(id) ON DELETE CASCADE)");
    await expect(assertAccountDeletionSchema(database)).rejects.toEqual(unavailable);
  });

  it.each([
    ["NODE_ENV", "production"], ["DB_FOREIGN_KEYS", "false"], ["DB_FOREIGN_KEYS", "0"],
    ["DB_CONNECTION", "mysql"], ["DB_URL", "sqlite://secret"], ["DB_DATABASE", ""],
    ["DB_DATABASE", "\\\\server\\share\\guard.sqlite"], ["DB_DATABASE", "var/recipe.sqlite"],
  ])("rejects unsafe or mismatched local configuration %s=%s", async (key, value) => {
    vi.stubEnv(key, value);
    await expect(assertAccountDeletionSchema(database)).rejects.toEqual(unavailable);
  });

  it("does not leak driver or metadata errors", async () => {
    database.all = vi.fn().mockRejectedValue(new Error("credentials and private schema"));
    await expect(assertAccountDeletionSchema(database)).rejects.toEqual(unavailable);
  });
});

describe("account deletion MySQL metadata guard (no MySQL connection)", () => {
  it.each([
    ["messages", "sender_profile_id", "profiles", "CASCADE"],
    ["messages", "receiver_profile_id", "profiles", "CASCADE"],
    ["messages", "match_id", "user_matches", "SET NULL"],
    ["message_events", "message_id", "messages", "CASCADE"],
    ["message_events", "recipient_user_id", "users", "CASCADE"],
  ])("requires the exact 012 edge %s.%s -> %s (%s) on both engines", async (table, column, target, rule) => {
    expect(sqlite.prepare("SELECT * FROM pragma_foreign_key_list(?)").all(table))
      .toContainEqual(expect.objectContaining({ from: column, table: target, to: "id", on_delete: rule }));
    const all = database.all.bind(database);
    database.all = async <T extends Row>(sql: string, params?: QueryValue[]) => {
      const rows = await all<T>(sql, params);
      return params?.[0] === table && sql.includes("pragma_foreign_key_list")
        ? rows.filter((row) => row.from !== column) : rows;
    };
    await expect(assertAccountDeletionSchema(database)).rejects.toEqual(unavailable);
    const metadata = mysql();
    const edge = metadata.links.find((row) => row.table_name === table && row.column_name === column)!;
    edge.delete_rule = rule === "CASCADE" ? "SET NULL" : "CASCADE";
    await expect(assertAccountDeletionSchema(database)).rejects.toEqual(unavailable);
  });

  it.each(["messages", "message_events"])("requires every 012 column on %s", async (table) => {
    const metadata = mysql();
    const expected = metadata.columns.filter((row) => row.table_name === table);
    for (const column of expected) {
      metadata.columns = metadata.columns.filter((row) => row !== column);
      await expect(assertAccountDeletionSchema(database)).rejects.toEqual(unavailable);
      metadata.columns.push(column);
    }
  });

  it.each(["missing edge", "changed target", "peer cascade"])("refuses unexpected 011 graph: %s", async (change) => {
    const metadata = mysql();
    const edge = metadata.links.find((row) => row.table_name === "matching_events" && row.column_name === "match_id")!;
    expect(edge).toMatchObject({ target: "user_matches", target_column: "id", delete_rule: "CASCADE" });
    if (change === "missing edge") metadata.links = metadata.links.filter((row) => row !== edge);
    if (change === "changed target") edge.target = "profiles";
    if (change === "peer cascade") metadata.links.push({ ...edge, table_name: "users", column_name: "id" });
    await expect(assertAccountDeletionSchema(database)).rejects.toEqual(unavailable);
  });

  it.each([1, "1"])("accepts canonical enabled session foreign key enforcement: %j", async (enabled) => {
    const metadata = mysql();
    metadata.foreignKeyChecks = [{ enabled }];
    await expect(assertAccountDeletionSchema(database)).resolves.toBeUndefined();
    expect(database.all).toHaveBeenCalledWith("SELECT @@SESSION.foreign_key_checks AS enabled");
  });

  it.each([
    { rows: [{ enabled: 0 }] }, { rows: [] }, { rows: [{}] }, { rows: [{ enabled: null }] },
    { rows: [{ enabled: "01" }] }, { rows: [{ enabled: "1\n" }] }, { rows: [{ enabled: " 1" }] },
    { rows: [{ enabled: "1.0" }] }, { rows: [{ enabled: "0" }] }, { rows: [{ enabled: true }] },
    { rows: [{ enabled: 2 }] }, { rows: [{ enabled: 1 }, { enabled: 1 }] },
  ])("fails closed for disabled, missing or malformed session foreign_key_checks: $rows", async ({ rows }) => {
    const metadata = mysql();
    metadata.foreignKeyChecks = rows;
    await expect(assertAccountDeletionSchema(database)).rejects.toEqual(unavailable);
    expect(database.all).not.toHaveBeenCalledWith(expect.stringContaining("information_schema.TABLES"), expect.anything());
  });

  it.each([
    { privileges: [] }, { privileges: [{ privilege: "SELECT" }] }, { privileges: [{ privilege: "TRIGGER" }] },
    { privileges: [{ privilege: "SELECT" }, { privilege: "SELECT" }] },
  ])("fails closed without both global metadata privileges: $privileges", async ({ privileges }) => {
    const metadata = mysql();
    metadata.privileges = privileges;
    await expect(assertAccountDeletionSchema(database)).rejects.toEqual(unavailable);
    expect(database.all).not.toHaveBeenCalledWith(expect.stringContaining("information_schema.TABLES"), expect.anything());
  });

  it("requires global privileges of CURRENT_USER rather than database-scoped grants", async () => {
    mysql();
    await expect(assertAccountDeletionSchema(database)).resolves.toBeUndefined();
    expect(database.all).toHaveBeenCalledWith(expect.stringMatching(/FROM information_schema\.USER_PRIVILEGES\s+WHERE GRANTEE = CONCAT\(QUOTE\(SUBSTRING_INDEX\(CURRENT_USER\(\), '@', 1\)\), '@', QUOTE\(SUBSTRING_INDEX\(CURRENT_USER\(\), '@', -1\)\)\)/));
  });

  it("fails closed when privilege visibility cannot be read", async () => {
    mysql();
    const all = database.all.bind(database);
    database.all = async <T extends Row>(sql: string, params?: QueryValue[]) => {
      if (sql.includes("information_schema.USER_PRIVILEGES")) throw new Error("sensitive privilege error");
      return all<T>(sql, params);
    };
    await expect(assertAccountDeletionSchema(database)).rejects.toEqual(unavailable);
  });

  it("queries and rejects incoming external-schema CASCADE links", async () => {
    const metadata = mysql();
    metadata.links.push({ ...metadata.links[0], source_schema: "external_billing", table_name: "payments", column_name: "user_id", target: "users" });
    await expect(assertAccountDeletionSchema(database)).rejects.toEqual(unavailable);
    const name = String(metadata.selected[0].name);
    expect(database.all).toHaveBeenCalledWith(expect.stringMatching(/WHERE \(k\.TABLE_SCHEMA = \? OR k\.REFERENCED_TABLE_SCHEMA = \?\)/), [name, name]);
    expect(database.all).toHaveBeenCalledWith(expect.stringContaining("k.TABLE_SCHEMA AS source_schema"), [name, name]);
  });

  it("rejects an external source even when all FK table and column names match a known link", async () => {
    const metadata = mysql();
    metadata.links[0].source_schema = "external_billing";
    await expect(assertAccountDeletionSchema(database)).rejects.toEqual(unavailable);
  });

  it.each(Object.keys(bookkeeping))("accepts exact MySQL bookkeeping schema %s", async (table) => {
    sqlite.exec(`CREATE TABLE ${table} (${bookkeeping[table]})`);
    mysql();
    await expect(assertAccountDeletionSchema(database)).resolves.toBeUndefined();
  });

  it.each(preservedTables)("rejects unknown MySQL columns on preserved or bookkeeping table %s", async (table) => {
    if (bookkeeping[table]) sqlite.exec(`CREATE TABLE ${table} (${bookkeeping[table]})`);
    const metadata = mysql();
    metadata.columns.push({ table_name: table, name: table === "settings" ? "user_id" : "billing_customer_id" });
    await expect(assertAccountDeletionSchema(database)).rejects.toEqual(unavailable);
  });

  it.each(["professions", "settings", "profile_locations", ...Object.keys(bookkeeping)])("rejects missing MySQL columns on %s", async (table) => {
    if (bookkeeping[table]) sqlite.exec(`CREATE TABLE ${table} (${bookkeeping[table]})`);
    const metadata = mysql();
    const column = table === "professions" ? "updated_at" : table === "settings" ? "value" : table === "profile_locations" ? "city" : "name";
    metadata.columns = metadata.columns.filter((row) => row.table_name !== table || row.name !== column);
    await expect(assertAccountDeletionSchema(database)).rejects.toEqual(unavailable);
  });

  it("allows the isolated HTTP MySQL fixture in production-build mode", async () => {
    mysql("ndolo_next_http_123_0123456789abcdef");
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("ACCOUNT_DELETION_ENABLED", "true");
    await expect(assertAccountDeletionSchema(database)).resolves.toBeUndefined();
    expect(database.run).not.toHaveBeenCalled();
  });

  it.each(["ndolo_next_recipe", "ndolo_next_test_123_0123456789abcdef", "ndolo_next_http_123_abc"])("rejects %s in production-build mode", async (name) => {
    mysql(name);
    vi.stubEnv("NODE_ENV", "production");
    await expect(assertAccountDeletionSchema(database)).rejects.toEqual(unavailable);
    expect(database.all).not.toHaveBeenCalled();
  });

  it.each(["remote host", "unknown domain", "extra column", "changed FK", "trigger", "view"])("still rejects %s for the production HTTP fixture", async (change) => {
    const metadata = mysql("ndolo_next_http_123_0123456789abcdef");
    vi.stubEnv("NODE_ENV", "production");
    if (change === "remote host") vi.stubEnv("DB_HOST", "db.internal");
    if (change === "unknown domain") metadata.objects.push({ name: "payments", type: "BASE TABLE", engine: "InnoDB" });
    if (change === "extra column") metadata.columns.push({ table_name: "users", name: "billing_id" });
    if (change === "changed FK") metadata.links[0].delete_rule = "SET NULL";
    if (change === "trigger") metadata.triggers.push({ TRIGGER_NAME: "future_trigger" });
    if (change === "view") metadata.objects.push({ name: "future_view", type: "VIEW", engine: "InnoDB" });
    await expect(assertAccountDeletionSchema(database)).rejects.toEqual(unavailable);
  });

  it.each(["ndolo_next_recipe", "ndolo_next_test_123_0123456789", "ndolo_next_http_123_0123456789abcdef0123456789abcdef"])("accepts genuine metadata on %s", async (name) => {
    const metadata = mysql();
    const original = String(metadata.selected[0].name);
    vi.stubEnv("DB_DATABASE", name);
    metadata.selected[0].name = name;
    for (const link of metadata.links) {
      if (link.source_schema === original) link.source_schema = name;
      if (link.target_schema === original) link.target_schema = name;
    }
    await expect(assertAccountDeletionSchema(database)).resolves.toBeUndefined();
    expect(database.run).not.toHaveBeenCalled();
  });

  it.each(["localhost", "::1"])("permits the existing loopback host %s", async (host) => {
    mysql();
    vi.stubEnv("DB_HOST", host);
    await expect(assertAccountDeletionSchema(database)).resolves.toBeUndefined();
  });

  it.each([
    ["DB_HOST", "db.internal"], ["DB_HOST", "127.0.0.1.evil"], ["DB_DATABASE", "ndolo_production"],
    ["DB_DATABASE", "ndolo_next_test_1_abc"], ["DB_DATABASE", "ndolo_next_http_1_ABCDEF012345"],
    ["DB_DATABASE", "ndolo_next_test_1_0123456789\n"], ["DB_URL", "mysql://secret"],
    ["DB_PORT", "invalid"], ["NODE_ENV", "production"],
  ])("rejects unsafe configuration %s=%s before metadata reads", async (key, value) => {
    mysql();
    vi.stubEnv(key, value);
    await expect(assertAccountDeletionSchema(database)).rejects.toEqual(unavailable);
    expect(database.all).not.toHaveBeenCalled();
  });

  it.each([
    "unknown domain", "extra column", "missing column", "missing proof", "view", "trigger", "nontransactional",
    "new public FK", "changed delete", "changed update", "missing FK", "composite FK", "cross schema", "wrong database",
  ])("rejects unsupported metadata: %s", async (change) => {
    const metadata = mysql();
    if (change === "unknown domain") metadata.objects.push({ name: "payments", type: "BASE TABLE", engine: "InnoDB" });
    if (change === "extra column") metadata.columns.push({ table_name: "users", name: "billing_id" });
    if (change === "missing column") metadata.columns = metadata.columns.filter((row) => row.table_name !== "users" || row.name !== "password");
    if (change === "missing proof") metadata.objects = metadata.objects.filter((row) => row.name !== "auth_account_deletions");
    if (change === "view") metadata.objects.push({ name: "future_view", type: "VIEW", engine: "InnoDB" });
    if (change === "trigger") metadata.triggers.push({ TRIGGER_NAME: "future_trigger" });
    if (change === "nontransactional") metadata.objects[0].engine = "MyISAM";
    if (change === "new public FK") metadata.links.push({ ...metadata.links[0], table_name: "settings", column_name: "user_id", target: "users" });
    if (change === "changed delete") metadata.links[0].delete_rule = "SET NULL";
    if (change === "changed update") metadata.links[0].update_rule = "CASCADE";
    if (change === "missing FK") metadata.links.pop();
    if (change === "composite FK") metadata.links.push({ ...metadata.links[0], position: 2 });
    if (change === "cross schema") metadata.links[0].target_schema = "another_schema";
    if (change === "wrong database") metadata.selected[0].name = "another_schema";
    await expect(assertAccountDeletionSchema(database)).rejects.toEqual(unavailable);
  });
});
