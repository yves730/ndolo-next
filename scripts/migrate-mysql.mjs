import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import nextEnv from "@next/env";
import { createConnection } from "mysql2/promise";
import { mysqlConfig } from "./mysql-config.mjs";

const { loadEnvConfig } = nextEnv;
const lockName = "ndolo_next_recipe:pilot-v1";
const migrationNames = ["001-reference-pilot", "002-auth-me", "003-login-attempts", "004-mobile-refresh-sessions", "005-registration-otp", "006-profile-personality-traits", "007-profile-photos", "008-password-recovery", "009-account-deletion"];
class RecipeError extends Error {}

async function main() {
  loadEnvConfig(process.cwd());
  const config = mysqlConfig();
  if (config.database !== "ndolo_next_recipe" || !["127.0.0.1", "::1", "localhost"].includes(config.host)) {
    throw new RecipeError("Migration requires a loopback DB_HOST and DB_DATABASE=ndolo_next_recipe.");
  }
  const migrations = migrationNames.map((name) => {
    const source = readFileSync(new URL(`../migrations/mysql/${name}.json`, import.meta.url), "utf8");
    const statements = JSON.parse(source);
    if (!Array.isArray(statements) || statements.length === 0 || statements.some((sql) =>
      typeof sql !== "string" || !/^(CREATE TABLE [a-z_]+ \(|ALTER TABLE [a-z_]+ ADD COLUMN )/.test(sql))) {
      throw new RecipeError("Invalid versioned migration file; no changes made.");
    }
    return { name, statements, checksum: createHash("sha256").update(source).digest("hex") };
  });
  const connection = await createConnection({ ...config, database: undefined });
  let locked = false;
  let started = false;
  let completed = 0;
  let current;
  try {
    const [[lock]] = await connection.execute("SELECT GET_LOCK(?, 10) AS acquired", [lockName]);
    if (Number(lock.acquired) !== 1) throw new RecipeError("Recipe database is locked; no changes made.");
    locked = true;
    await connection.query("SET SESSION sql_mode = 'STRICT_ALL_TABLES,NO_ZERO_DATE,NO_ZERO_IN_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION'");
    const [schemas] = await connection.execute(
      "SELECT DEFAULT_CHARACTER_SET_NAME AS charset, DEFAULT_COLLATION_NAME AS collation FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?",
      [config.database],
    );
    if (schemas.length && (schemas[0].charset !== "utf8mb4" || schemas[0].collation !== "utf8mb4_bin")) {
      throw new RecipeError("Existing recipe database has incompatible charset/collation; left unchanged.");
    }
    if (!schemas.length) {
      await connection.query("CREATE DATABASE `ndolo_next_recipe` CHARACTER SET utf8mb4 COLLATE utf8mb4_bin");
    }
    await connection.query("USE `ndolo_next_recipe`");
    const [tables] = await connection.execute(
      "SELECT TABLE_NAME AS name, TABLE_TYPE AS type, ENGINE AS engine FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?",
      [config.database],
    );
    const hasLog = tables.some((table) => table.name === "ndolo_migrations" && table.type === "BASE TABLE");
    const [records] = hasLog
      ? await connection.query("SELECT name, checksum, applied_at FROM ndolo_migrations ORDER BY name")
      : [[]];
    if (records.some((record) => !migrationNames.includes(record.name)) || records.length > migrations.length) {
      throw new RecipeError("Unknown migration history; database left unchanged.");
    }
    for (const [index, record] of records.entries()) {
      if (record.name !== migrations[index].name || record.checksum !== migrations[index].checksum) {
        throw new RecipeError("Migration checksum mismatch; database left unchanged.");
      }
      if (record.applied_at === null) {
        throw new RecipeError("PARTIAL DDL detected: migration was started but not completed. Manual review required; no automatic repair or drop.");
      }
      console.log(`${record.name}: migration checksum verified; already applied, skipped.`);
    }
    // Even empty unknown tables can belong to another application.
    if (!records.length && tables.some((table) => table.name !== "ndolo_migrations" || table.type !== "BASE TABLE" || table.engine !== "InnoDB")) {
      throw new RecipeError("Unknown tables/views before first migration; database left unchanged.");
    }
    const [[objects]] = await connection.execute(
      "SELECT (SELECT COUNT(*) FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = ?) + (SELECT COUNT(*) FROM information_schema.EVENTS WHERE EVENT_SCHEMA = ?) + (SELECT COUNT(*) FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ?) AS total",
      [config.database, config.database, config.database],
    );
    if (Number(objects.total) !== 0) throw new RecipeError("Unknown database objects; database left unchanged.");
    if (!hasLog) {
      await connection.query("CREATE TABLE ndolo_migrations (name VARCHAR(191) NOT NULL, checksum CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL, started_at DATETIME(6) NOT NULL, applied_at DATETIME(6) NULL, PRIMARY KEY (name)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin");
    }
    for (const migration of migrations.slice(records.length)) {
      current = migration;
      completed = 0;
      if (migration.name === "002-auth-me" || migration.name === "003-login-attempts" || migration.name === "004-mobile-refresh-sessions" || migration.name === "005-registration-otp" || migration.name === "006-profile-personality-traits" || migration.name === "007-profile-photos" || migration.name === "008-password-recovery" || migration.name === "009-account-deletion") {
        const expected = ["ndolo_migrations", ...migrations.slice(0, migrations.indexOf(migration)).flatMap(({ statements }) =>
          statements.flatMap((sql) => {
            const match = /^CREATE TABLE ([a-z_]+) /.exec(sql);
            return match ? [match[1]] : [];
          }))];
        const [stageTables] = await connection.execute(
          "SELECT TABLE_NAME AS name, TABLE_TYPE AS type, ENGINE AS engine FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?",
          [config.database],
        );
        if (stageTables.length !== expected.length || stageTables.some((table) =>
          !expected.includes(table.name) || table.type !== "BASE TABLE" || table.engine !== "InnoDB")) {
          throw new RecipeError(`Incompatible schema before ${migration.name}; manual review required. Nothing repaired or dropped.`);
        }
      }
      if (migration.name === "002-auth-me") {
        const [stageColumns] = await connection.execute(
          "SELECT TABLE_NAME AS name, COLUMN_NAME AS column_name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME IN ('users', 'profiles')",
          [config.database],
        );
        const required = {
          users: ["id", "name", "email", "email_verified_at", "password", "remember_token", "created_at", "updated_at", "last_seen_at", "phone_verification_code", "push_token"],
          profiles: ["id", "denomination_id", "deleted_at"],
        };
        if (stageColumns.length !== Object.values(required).flat().length || stageColumns.some((column) =>
          !required[column.name]?.includes(column.column_name))) {
          throw new RecipeError("Incompatible users/profiles columns after 001; manual review required before 002.");
        }
      }
      // Persist intent before implicit-commit DDL. An interruption must not look unapplied.
      await connection.execute("INSERT INTO ndolo_migrations (name, checksum, started_at) VALUES (?, ?, UTC_TIMESTAMP(6))", [migration.name, migration.checksum]);
      started = true;
      for (const statement of migration.statements) {
        await connection.query(statement);
        completed += 1;
      }
      await connection.execute("UPDATE ndolo_migrations SET applied_at = UTC_TIMESTAMP(6) WHERE name = ? AND checksum = ?", [migration.name, migration.checksum]);
      started = false;
      console.log(`Applied ${migration.name}. Minimal synthetic pilot schema, not a production schema.`);
    }
  } catch (error) {
    if (started) {
      console.error(`PARTIAL DDL (${current.name}): ${completed}/${current.statements.length} statements completed. MySQL DDL implicitly commits; changes are NOT atomic. Manual review required. Nothing will be dropped or recreated.`);
    }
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
  console.error(error instanceof RecipeError ? error.message : "MySQL migration failed. Check configuration, connectivity and schema manually; driver details suppressed to protect credentials.");
  process.exitCode = 1;
});
