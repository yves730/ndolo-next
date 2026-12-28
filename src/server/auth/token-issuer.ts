import "server-only";
import { createHash, randomBytes } from "node:crypto";
import type { WriteDatabase } from "../database";
import { sqlAuthTime } from "./time";

export async function issuePersonalToken(
  database: WriteDatabase,
  userId: string,
  now: Date,
  policy: { abilities: string[]; expiresAt: string | null; name?: "auth_token" | "mobile_session" } = { abilities: ["*"], expiresAt: null },
) {
  const prefix = process.env.SANCTUM_TOKEN_PREFIX ?? "";
  if (prefix.length > 128 || /[^\x21-\x7e]|,/.test(prefix)) throw new Error("Invalid token prefix configuration");
  const secret = prefix + randomBytes(32).toString("hex");
  const tokenHash = createHash("sha256").update(secret).digest("hex");
  const owner = database.dialect === "sqlite" ? BigInt(userId) : userId;
  const time = sqlAuthTime(now);
  await database.run(`INSERT INTO personal_access_tokens
    (tokenable_type,tokenable_id,name,token,abilities,expires_at,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?)`,
    ["Modules\\Core\\Models\\User", owner, policy.name ?? "auth_token", tokenHash, JSON.stringify(policy.abilities), policy.expiresAt, time, time]);
  const [inserted] = await database.all(`SELECT CAST(${database.dialect === "mysql" ? "LAST_INSERT_ID()" : "last_insert_rowid()"} AS CHAR) AS id`);
  if (typeof inserted?.id !== "string" || !/^[1-9][0-9]*$/.test(inserted.id)) throw new Error("Invalid issued token identity");
  return { token: `${inserted.id}|${secret}`, token_type: "Bearer" as const };
}
