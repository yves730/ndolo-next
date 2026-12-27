import "server-only";
import { resolve } from "node:path";
import Database from "better-sqlite3";

export function openReadOnlySqliteDatabase(): Database.Database {
  if ((process.env.DB_CONNECTION ?? "sqlite") !== "sqlite") {
    throw new Error("Only SQLite is supported by this migration stage");
  }
  if (process.env.DB_URL?.trim()) {
    throw new Error("DB_URL requires an explicit migration decision");
  }

  const path = process.env.DB_DATABASE;
  if (path !== undefined && path.trim() === "") {
    throw new Error("Empty SQLite path");
  }
  const foreignKeys = process.env.DB_FOREIGN_KEYS ?? "true";
  if (!["true", "false", "1", "0"].includes(foreignKeys)) {
    throw new Error("Invalid DB_FOREIGN_KEYS setting");
  }

  // The database is external runtime data, not an asset to trace into the build.
  const databasePath = resolve(/* turbopackIgnore: true */ path ?? "database/database.sqlite");
  const database = new Database(databasePath, {
    readonly: true,
    fileMustExist: true,
    timeout: 1000,
  });

  try {
    database.pragma(`foreign_keys = ${foreignKeys === "true" || foreignKeys === "1" ? "ON" : "OFF"}`);
    return database;
  } catch (error) {
    database.close();
    throw error;
  }
}

export function withReadOnlyDatabase<T>(read: (database: Database.Database) => T): T {
  const database = openReadOnlySqliteDatabase();
  try {
    return database.transaction(() => read(database))();
  } finally {
    database.close();
  }
}
