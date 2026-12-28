import "server-only";
import { createHash, randomBytes } from "node:crypto";
import { withReadDatabase, withWriteDatabase } from "../database";
import type { LoginCredentials } from "./login-input";
import { reserveLoginAttempt } from "./login-rate-limit";
import { verifyDummyPassword, verifyLaravelPassword } from "./password";
import { projectAuthMe } from "./me-profile";
import { UnauthenticatedError } from "./me";
import { getSanctumTokenLookup } from "./sanctum";
import { verifySanctumForWrite } from "./sanctum-database";
import { sqlAuthTime } from "./time";

export class InvalidCredentialsError extends Error {}

export async function loginAccount(credentials: LoginCredentials, now = new Date()) {
  await reserveLoginAttempt(credentials.email, now);
  const rows = await withReadDatabase((database) => database.all(
    "SELECT CAST(id AS CHAR) AS id,password FROM users WHERE email = ? LIMIT 2", [credentials.email],
  ));
  if (rows.length > 1) throw new Error("Ambiguous login account storage");
  const account = rows[0];
  // Social-only accounts have no local password and receive the same generic refusal.
  if (!account || account.password === null || account.password === "") {
    await verifyDummyPassword(credentials.password);
    throw new InvalidCredentialsError();
  }
  if (typeof account.id !== "string" || !/^[0-9]+$/.test(account.id) || typeof account.password !== "string") {
    throw new Error("Invalid login account storage");
  }
  if (!await verifyLaravelPassword(credentials.password, account.password)) throw new InvalidCredentialsError();

  return withWriteDatabase(async (database) => {
    const userId = database.dialect === "sqlite" ? BigInt(account.id as string) : account.id as string;
    const [locked] = await database.all(`SELECT password FROM users WHERE id = ? LIMIT 1${database.dialect === "mysql" ? " FOR UPDATE" : ""}`, [userId]);
    if (!locked || locked.password !== account.password) throw new InvalidCredentialsError();
    const data = await projectAuthMe(database, { userId: account.id as string }, now);
    const prefix = process.env.SANCTUM_TOKEN_PREFIX ?? "";
    if (prefix.length > 128 || /[^\x21-\x7e]|,/.test(prefix)) throw new Error("Invalid token prefix configuration");
    const secret = prefix + randomBytes(32).toString("hex");
    const tokenHash = createHash("sha256").update(secret).digest("hex");
    const time = sqlAuthTime(now);
    await database.run("DELETE FROM personal_access_tokens WHERE tokenable_type=? AND tokenable_id=?", ["Modules\\Core\\Models\\User", userId]);
    await database.run(`INSERT INTO personal_access_tokens
      (tokenable_type,tokenable_id,name,token,abilities,expires_at,created_at,updated_at)
      VALUES (?,?,'auth_token',?,'["*"]',NULL,?,?)`, ["Modules\\Core\\Models\\User", userId, tokenHash, time, time]);
    const [inserted] = await database.all(`SELECT CAST(${database.dialect === "mysql" ? "LAST_INSERT_ID()" : "last_insert_rowid()"} AS CHAR) AS id`);
    if (typeof inserted?.id !== "string" || !/^[1-9][0-9]*$/.test(inserted.id)) throw new Error("Invalid issued token identity");
    return { ...data, token: `${inserted.id}|${secret}`, token_type: "Bearer" as const };
  });
}

export async function logoutCurrentToken(credential: string, now = new Date()): Promise<void> {
  const lookup = getSanctumTokenLookup(credential);
  if (lookup === null) throw new UnauthenticatedError();
  await withWriteDatabase(async (database) => {
    const identity = await verifySanctumForWrite(credential, database, { now });
    if (identity === null) throw new UnauthenticatedError();
    const tokenId = database.dialect === "sqlite" ? BigInt(identity.tokenId) : identity.tokenId;
    const userId = database.dialect === "sqlite" ? BigInt(identity.userId) : identity.userId;
    const deleted = await database.run("DELETE FROM personal_access_tokens WHERE id=? AND token=? AND tokenable_type=? AND tokenable_id=?", [tokenId, lookup.hash, "Modules\\Core\\Models\\User", userId]);
    if (deleted !== 1) throw new UnauthenticatedError();
  });
}
