import "server-only";
import { withWriteDatabase } from "../database";
import { getSanctumTokenLookup } from "./sanctum";
import { verifySanctumOnDatabase } from "./sanctum-database";
import { projectAuthMe } from "./me-profile";

export class UnauthenticatedError extends Error {}

export async function getAuthMe(credential: string, now = new Date()) {
  const lookup = getSanctumTokenLookup(credential);
  if (lookup === null) throw new UnauthenticatedError();

  return withWriteDatabase(async (database) => {
    const identity = await verifySanctumOnDatabase(credential, database, { now }, true);
    if (identity === null) throw new UnauthenticatedError();
    const data = await projectAuthMe(database, identity, now);
    const tokenId = database.dialect === "sqlite" ? BigInt(identity.tokenId) : identity.tokenId;
    const userId = database.dialect === "sqlite" ? BigInt(identity.userId) : identity.userId;
    const time = `${now.toISOString().replace("T", " ").slice(0, -1)}000`;

    // Both activity writes commit only after projection has succeeded.
    const tokenRows = await database.run(`UPDATE personal_access_tokens SET last_used_at = ?, updated_at = ?
      WHERE id = ? AND token = ? AND tokenable_type = ? AND tokenable_id = ?`,
      [time, time, tokenId, lookup.hash, "Modules\\Core\\Models\\User", userId]);
    if (tokenRows !== 1) throw new UnauthenticatedError();
    const userRows = await database.run("UPDATE users SET last_seen_at = ? WHERE id = ?", [time, userId]);
    if (userRows !== 1) throw new UnauthenticatedError();
    return data;
  });
}
