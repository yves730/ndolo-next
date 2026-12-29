import "server-only";
import { withWriteDatabase, type WriteDatabase } from "../database";
import { getSanctumTokenLookup, type SanctumIdentity } from "./sanctum";
import { verifySanctumForWrite } from "./sanctum-database";
import { sqlAuthTime } from "./time";
import { UnauthenticatedError } from "./errors";

export { UnauthenticatedError } from "./errors";

export async function withAuthenticatedAccount<T>(
  credential: string,
  project: (database: WriteDatabase, identity: SanctumIdentity, now: Date) => Promise<T>,
  now = new Date(),
  isolation: "REPEATABLE READ" | "READ COMMITTED" = "REPEATABLE READ",
): Promise<T> {
  const lookup = getSanctumTokenLookup(credential);
  if (lookup === null) throw new UnauthenticatedError();
  return withWriteDatabase(async (database) => {
    const identity = await verifySanctumForWrite(credential, database, { now });
    if (identity === null) throw new UnauthenticatedError();
    const data = await project(database, identity, now);
    const tokenId = database.dialect === "sqlite" ? BigInt(identity.tokenId) : identity.tokenId;
    const userId = database.dialect === "sqlite" ? BigInt(identity.userId) : identity.userId;
    const time = sqlAuthTime(now);
    const tokenRows = await database.run(`UPDATE personal_access_tokens SET last_used_at = ?, updated_at = ?
      WHERE id = ? AND token = ? AND tokenable_type = ? AND tokenable_id = ?`,
      [time, time, tokenId, lookup.hash, "Modules\\Core\\Models\\User", userId]);
    if (tokenRows !== 1) throw new UnauthenticatedError();
    const userRows = await database.run("UPDATE users SET last_seen_at = ? WHERE id = ?", [time, userId]);
    if (userRows !== 1) throw new UnauthenticatedError();
    return data;
  }, isolation);
}
