import "server-only";
import { withWriteDatabase } from "../database";
import { UnauthenticatedError } from "./authenticated";
import { getSanctumTokenLookup } from "./sanctum";
import { verifySanctumForWrite } from "./sanctum-database";
import { issuePersonalToken } from "./token-issuer";

export async function refreshCurrentToken(credential: string, now = new Date()) {
  const lookup = getSanctumTokenLookup(credential);
  if (lookup === null) throw new UnauthenticatedError();
  return withWriteDatabase(async (database) => {
    const identity = await verifySanctumForWrite(credential, database, { now });
    if (identity === null) throw new UnauthenticatedError();
    const tokenId = database.dialect === "sqlite" ? BigInt(identity.tokenId) : identity.tokenId;
    const userId = database.dialect === "sqlite" ? BigInt(identity.userId) : identity.userId;
    const [policy] = await database.all(`SELECT expires_at FROM personal_access_tokens WHERE id = ?${database.dialect === "mysql" ? " FOR UPDATE" : ""}`, [tokenId]);
    if (!policy || (policy.expires_at !== null && typeof policy.expires_at !== "string")) {
      throw new Error("Invalid current token policy");
    }
    const deleted = await database.run("DELETE FROM personal_access_tokens WHERE id=? AND token=? AND tokenable_type=? AND tokenable_id=?",
      [tokenId, lookup.hash, "Modules\\Core\\Models\\User", userId]);
    if (deleted !== 1) throw new UnauthenticatedError();
    return issuePersonalToken(database, identity.userId, now, {
      abilities: identity.abilities,
      expiresAt: policy.expires_at,
    });
  });
}
