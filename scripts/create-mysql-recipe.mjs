import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import nextEnv from "@next/env";
import Database from "better-sqlite3";
import { createConnection } from "mysql2/promise";
import { mysqlConfig } from "./mysql-config.mjs";

const { loadEnvConfig } = nextEnv;
const lockName = "ndolo_next_recipe:pilot-v1";
const seedName = "public-references-v1";
// Explicit projections only: never read arbitrary user or token data from SQLite.
const columns = {
  professions: ["id", "name", "created_at", "updated_at"],
  interests: ["id", "name", "slug", "description", "icon", "color", "category", "is_active", "sort_order", "created_at", "updated_at"],
  personality_traits: ["id", "label", "emoji", "created_at", "updated_at"],
  denominations: ["id", "name", "slug", "description", "history", "beliefs", "logo", "website", "founded_year", "founder", "color", "is_active", "sort_order", "created_at", "updated_at", "deleted_at"],
  church_practices: ["id", "name", "slug", "description", "category", "tradition", "color", "icon", "is_active", "sort_order", "created_at", "updated_at"],
  denomination_practices: ["id", "denomination_id", "church_practice_id", "created_at", "updated_at"],
  churches: ["id", "denomination_id", "deleted_at", "is_active", "is_verified"],
  profiles: ["id", "denomination_id", "deleted_at"],
};
class RecipeError extends Error {}

function canonicalRows(table, rows) {
  return rows.map((row) => columns[table].map((column) => {
    const value = row[column];
    if (value === null) return null;
    if (!["string", "number", "bigint"].includes(typeof value) ||
        (typeof value === "number" && !Number.isSafeInteger(value))) {
      throw new RecipeError("Unsupported recipe value type; no data copied.");
    }
    const text = String(value);
    if (column === "id" || column.endsWith("_id")) {
      if (!/^[1-9][0-9]*$/.test(text) || BigInt(text) > 18446744073709551615n) {
        throw new RecipeError("Unsupported recipe identity; no data copied.");
      }
    }
    if (column.endsWith("_at")) {
      if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{1,6})?$/.test(text)) {
        throw new RecipeError("Unsupported recipe date format; no data copied.");
      }
      const [seconds, fraction = ""] = text.split(".");
      return `${seconds}.${fraction.padEnd(6, "0")}`;
    }
    return text;
  }));
}

async function main() {
  loadEnvConfig(process.cwd());
  const config = mysqlConfig();
  if (config.database !== "ndolo_next_recipe" || !["127.0.0.1", "::1", "localhost"].includes(config.host)) {
    throw new RecipeError("Seed requires a loopback DB_HOST and DB_DATABASE=ndolo_next_recipe.");
  }
  const source = new Database(fileURLToPath(new URL("../var/recipe.sqlite", import.meta.url)), { readonly: true, fileMustExist: true });
  let data;
  try {
    source.defaultSafeIntegers(true);
    data = source.transaction(() => {
      const tables = source.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map((row) => row.name);
      const allowed = [...Object.keys(columns), "__ndolo_recipe_migrations"];
      if (tables.length !== allowed.length || tables.some((table) => !allowed.includes(table))) {
        throw new RecipeError("SQLite source is not the recognized synthetic recipe; no data copied.");
      }
      for (const table of allowed) {
        const expected = columns[table] ?? ["name"];
        const actual = source.prepare(`PRAGMA table_info("${table}")`).all().map((column) => column.name);
        if (actual.length !== expected.length || actual.some((column) => !expected.includes(column))) {
          throw new RecipeError("Unsupported SQLite recipe columns; no data copied.");
        }
      }
      const markers = source.prepare("SELECT name FROM __ndolo_recipe_migrations").all();
      if (markers.length !== 1 || markers[0].name !== seedName) {
        throw new RecipeError("SQLite recipe marker is missing or unknown; no data copied.");
      }
      const professions = source.prepare("SELECT id, name FROM professions ORDER BY id").all().map((row) => [String(row.id), row.name]);
      if (JSON.stringify(professions) !== JSON.stringify([["7", "Ingenieur"], ["42", "Architecte"], ["103", "Medecin"]])) {
        throw new RecipeError("SQLite professions do not match the synthetic recipe identity; no data copied.");
      }
      const snapshot = Object.fromEntries(Object.keys(columns).map((table) => [table,
        canonicalRows(table, source.prepare(`SELECT ${columns[table].map((column) => `\`${column}\``).join(",")} FROM \`${table}\` ORDER BY id`).all()),
      ]));
      return snapshot;
    })();
  } finally {
    source.close();
  }
  const checksum = createHash("sha256").update(JSON.stringify(data)).digest("hex");
  const migrationChecksums = new Map(["001-reference-pilot", "002-auth-me", "003-login-attempts", "004-mobile-refresh-sessions", "005-registration-otp", "006-profile-personality-traits", "007-profile-photos", "008-password-recovery", "009-account-deletion", "010-social-auth", "011-matching", "012-messaging"].map((name) => [name,
    createHash("sha256").update(readFileSync(new URL(`../migrations/mysql/${name}.json`, import.meta.url))).digest("hex"),
  ]));
  const connection = await createConnection(config);
  let locked = false;
  let inTransaction = false;
  try {
    const [[lock]] = await connection.execute("SELECT GET_LOCK(?, 10) AS acquired", [lockName]);
    if (Number(lock.acquired) !== 1) throw new RecipeError("Recipe database is locked; no data copied.");
    locked = true;
    await connection.query("SET SESSION sql_mode = 'STRICT_ALL_TABLES,NO_ZERO_DATE,NO_ZERO_IN_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION'");
    const [[objects]] = await connection.execute(
      "SELECT (SELECT COUNT(*) FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = ?) + (SELECT COUNT(*) FROM information_schema.EVENTS WHERE EVENT_SCHEMA = ?) + (SELECT COUNT(*) FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ?) AS total",
      [config.database, config.database, config.database],
    );
    if (Number(objects.total) !== 0) throw new RecipeError("Unknown destination routines, events or triggers; no data copied.");
    const [tables] = await connection.execute(
      "SELECT TABLE_NAME AS name, TABLE_TYPE AS type, ENGINE AS engine FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?",
      [config.database],
    );
    const authTables = ["users", "personal_access_tokens", "profile_locations", "profile_photos", "profile_photo_operations", "profile_photo_cleanup", "interest_profile", "personality_trait_profile", "settings", "auth_login_attempts", "auth_refresh_sessions", "auth_session_access_tokens", "auth_registration_operations", "auth_phone_challenges", "auth_password_resets", "auth_password_mail", "auth_account_deletions", "auth_social_identities", "auth_social_challenges", "message_events", "messages", "matching_events", "user_matches"];
    const expectedTables = [...Object.keys(columns), ...authTables, "ndolo_migrations", "ndolo_recipe_seeds"];
    if (tables.length !== expectedTables.length || tables.some((table) =>
      !expectedTables.includes(table.name) || table.type !== "BASE TABLE" || table.engine !== "InnoDB")) {
      throw new RecipeError("Unknown or incompatible destination schema; no data copied. Run/review the migration first.");
    }
    const [migrations] = await connection.query("SELECT name, checksum, applied_at FROM ndolo_migrations");
    if (migrations.length !== migrationChecksums.size || new Set(migrations.map((migration) => migration.name)).size !== migrationChecksums.size ||
        migrations.some((migration) => !migrationChecksums.has(migration.name) ||
          migration.checksum !== migrationChecksums.get(migration.name) || migration.applied_at === null)) {
      throw new RecipeError("Destination migration is unknown, changed or partial; no data copied.");
    }
    await connection.beginTransaction();
    inTransaction = true;
    const [seeds] = await connection.query("SELECT name, source_checksum FROM ndolo_recipe_seeds FOR UPDATE");
    if (seeds.length) {
      if (seeds.length !== 1 || seeds[0].name !== seedName || seeds[0].source_checksum !== checksum) {
        throw new RecipeError("Destination has a different or unknown seed checksum; nothing overwritten.");
      }
      const destination = {};
      for (const table of Object.keys(columns)) {
        const [rows] = await connection.query(`SELECT ${columns[table].map((column) => `\`${column}\``).join(",")} FROM \`${table}\` ORDER BY id FOR UPDATE`);
        destination[table] = canonicalRows(table, rows);
      }
      if (createHash("sha256").update(JSON.stringify(destination)).digest("hex") !== checksum) {
        throw new RecipeError("Recorded seed data has changed; nothing overwritten.");
      }
      await connection.commit();
      inTransaction = false;
      console.log("Identical source checksum and destination data verified; seed skipped.");
      return;
    }
    for (const table of [...Object.keys(columns), ...authTables]) {
      const [rows] = await connection.query(`SELECT 1 FROM \`${table}\` LIMIT 1 FOR UPDATE`);
      if (rows.length) throw new RecipeError("Unrecorded nonempty destination; no data copied or overwritten.");
    }
    for (const table of Object.keys(columns)) {
      const names = columns[table];
      const sql = `INSERT INTO \`${table}\` (${names.map((name) => `\`${name}\``).join(",")}) VALUES (${names.map(() => "?").join(",")})`;
      for (const row of data[table]) await connection.execute(sql, row);
    }
    await connection.execute("INSERT INTO ndolo_recipe_seeds (name, source_checksum, seeded_at) VALUES (?, ?, UTC_TIMESTAMP(6))", [seedName, checksum]);
    await connection.commit();
    inTransaction = false;
    console.log("Copied eight allowlisted synthetic reference tables in one data transaction; users and tokens were not seeded.");
  } catch (error) {
    if (inTransaction) await connection.rollback();
    throw error;
  } finally {
    try {
      if (locked) await connection.execute("SELECT RELEASE_LOCK(?)", [lockName]);
    } finally {
      await connection.end();
    }
  }
}

main().catch((error) => {
  console.error(error instanceof RecipeError ? error.message : "MySQL recipe seed failed. No overwrite or truncate was attempted; driver details suppressed to protect credentials. Review connection state before retrying after an uncertain commit.");
  process.exitCode = 1;
});
