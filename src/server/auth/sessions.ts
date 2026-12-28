import "server-only";
import { withReadDatabase, withWriteDatabase } from "../database";
import type { LoginCredentials } from "./login-input";
import { reserveLoginAttempt } from "./login-rate-limit";
import { verifyDummyPassword, verifyLaravelPassword } from "./password";
import { projectAuthMe } from "./me-profile";
import { UnauthenticatedError } from "./errors";
import { getSanctumTokenLookup } from "./sanctum";
import { verifySanctumForWrite } from "./sanctum-database";
import { createMobileSession, revokeAccessMobileSession, revokeUserMobileSessions } from "./mobile-sessions";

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
    await revokeUserMobileSessions(database, account.id as string, now);
    await database.run("DELETE FROM personal_access_tokens WHERE tokenable_type=? AND tokenable_id=?", ["Modules\\Core\\Models\\User", userId]);
    return { ...data, ...await createMobileSession(database, account.id as string, account.password as string, now) };
  });
}

export async function logoutCurrentToken(credential: string, now = new Date()): Promise<void> {
  const lookup = getSanctumTokenLookup(credential);
  if (lookup === null) throw new UnauthenticatedError();
  await withWriteDatabase(async (database) => {
    const identity = await verifySanctumForWrite(credential, database, { now });
    if (identity === null) throw new UnauthenticatedError();
    if (await revokeAccessMobileSession(database, identity, now)) return;
    const tokenId = database.dialect === "sqlite" ? BigInt(identity.tokenId) : identity.tokenId;
    const userId = database.dialect === "sqlite" ? BigInt(identity.userId) : identity.userId;
    const deleted = await database.run("DELETE FROM personal_access_tokens WHERE id=? AND token=? AND tokenable_type=? AND tokenable_id=?", [tokenId, lookup.hash, "Modules\\Core\\Models\\User", userId]);
    if (deleted !== 1) throw new UnauthenticatedError();
  });
}
