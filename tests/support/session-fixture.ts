import { createHash } from "node:crypto";
import Database from "better-sqlite3";
import references from "../fixtures/public-references.json";
import { authSchema } from "./sanctum-schema";
import me from "../fixtures/auth-me.json";
import attempts from "../fixtures/login-attempts-schema.json";
import passwords from "../fixtures/php-passwords.json";

export const sessionPassword = passwords.fixtures[0].password;
export const sessionHash = passwords.fixtures[0].hash;
export const sessionEmail = "alice@example.invalid";
export const sessionNow = new Date("2026-01-02T03:04:05.987Z");

export function createSqliteSessionFixture(path: string) {
  const database = new Database(path);
  try {
    database.exec("BEGIN");
    database.exec("CREATE TABLE professions (id INTEGER PRIMARY KEY,name TEXT NOT NULL UNIQUE)");
    database.exec("INSERT INTO professions (id,name) VALUES (42,'Architecte')");
    for (const sql of [...references.schema, ...authSchema.schema, ...me.sqliteSchema, ...attempts.schema, ...references.data, ...me.data]) database.exec(sql);
    database.prepare("UPDATE users SET password=? WHERE id=501").run(sessionHash);
    const insert = database.prepare(`INSERT INTO personal_access_tokens
      (id,tokenable_type,tokenable_id,name,token,abilities,created_at)
      VALUES (?,?,?,?,?,'["*"]','2026-01-01 00:00:00')`);
    for (const [id, owner, name, secret, type] of [
      [101, 501, "auth_token", "synthetic-old-A", "Modules\\Core\\Models\\User"],
      [102, 501, "other_device", "synthetic-old-B", "Modules\\Core\\Models\\User"],
      [103, 702, "auth_token", "synthetic-other-owner", "Modules\\Core\\Models\\User"],
      [104, 501, "auth_token", "synthetic-other-model", "Unrelated\\Model"],
    ] as const) insert.run(id, type, owner, name, createHash("sha256").update(secret).digest("hex"));
    database.exec("COMMIT");
  } finally { database.close(); }
}
