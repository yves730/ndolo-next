import "server-only";
import { withWriteDatabase, type WriteDatabase } from "./database";
import { UnauthenticatedError } from "./auth/errors";
import { getSanctumTokenLookup, type SanctumIdentity } from "./auth/sanctum";
import { verifySanctumOnDatabase } from "./auth/sanctum-database";
import { sqlAuthTime } from "./auth/time";
import { MatchingError } from "./matching-errors";

export type MatchingProfile = Record<string, unknown> & { id: string; user_id: string | null };
export type MatchingRow = Record<string, unknown> & {
  id: string; profile_id: string; matched_profile_id: string; status: string;
};
export type MatchContext = {
  database: WriteDatabase;
  actor: MatchingProfile;
  identity: SanctumIdentity;
  clock: () => Date;
  target?: MatchingProfile;
  match?: MatchingRow;
};

export function matchingId(database: Pick<WriteDatabase, "dialect">, value: string): string | bigint {
  const maximum = database.dialect === "sqlite" ? "9223372036854775807" : "18446744073709551615";
  if (typeof value !== "string" || /^[1-9][0-9]*$/.exec(value)?.[0] !== value || value.length > maximum.length ||
      (value.length === maximum.length && value > maximum)) throw new Error("Invalid matching identifier");
  return database.dialect === "sqlite" ? BigInt(value) : value;
}

export async function withMatchContext<T>(
  credential: string,
  target: undefined | { profileId: string } | { matchId: string },
  work: (context: MatchContext) => Promise<T>,
  now?: Date,
): Promise<T> {
  const lookup = getSanctumTokenLookup(credential);
  if (!lookup) throw new UnauthenticatedError();
  const clock = () => now ?? new Date();
  return withWriteDatabase(async (database) => {
    const identity = await verifySanctumOnDatabase(credential, database, { now: clock() });
    if (!identity) throw new UnauthenticatedError();
    const lock = database.dialect === "mysql" ? " FOR UPDATE" : "";
    const id = (value: string) => matchingId(database, value);
    const fail = (status: 400 | 404 | 409, message: string): never => {
      throw new MatchingError(status, { success: false, message });
    };
    const ownProfile = async () => {
      const rows = await database.all<MatchingProfile>(`SELECT p.*, CAST(p.id AS CHAR) AS id,
        CAST(p.user_id AS CHAR) AS user_id FROM profiles p WHERE p.user_id=? AND p.deleted_at IS NULL LIMIT 2`, [id(identity.userId)]);
      if (!rows.length) fail(400, "Profil non configur\u00e9");
      if (rows.length !== 1) throw new Error("Invalid matching actor storage");
      id(rows[0].id);
      return rows[0];
    };
    const profile = async (profileId: string, locked = false) => {
      const rows = await database.all<MatchingProfile>(`SELECT p.*, CAST(p.id AS CHAR) AS id,
        CAST(p.user_id AS CHAR) AS user_id FROM profiles p WHERE p.id=? LIMIT 1${locked ? lock : ""}`, [id(profileId)]);
      return rows[0];
    };
    const relation = async (matchId: string, locked = false) => {
      const rows = await database.all<MatchingRow>(`SELECT m.*, CAST(m.id AS CHAR) AS id,
        CAST(m.profile_id AS CHAR) AS profile_id, CAST(m.matched_profile_id AS CHAR) AS matched_profile_id
        FROM user_matches m WHERE m.id=? AND m.deleted_at IS NULL LIMIT 1${locked ? lock : ""}`, [id(matchId)]);
      const row = rows[0];
      if (row) { id(row.id); id(row.profile_id); id(row.matched_profile_id); }
      return row;
    };
    const observedActor = await ownProfile();
    let targetId: string | undefined;
    let observedMatch: MatchingRow | undefined;
    if (target) {
      const rawId = "profileId" in target ? target.profileId : target.matchId;
      const requestedId = typeof rawId === "string" ? rawId.replace(/^0+/, "") : rawId;
      try { id(requestedId); } catch { fail(404, "profileId" in target ? "Profil non trouv\u00e9" : "Match non trouv\u00e9"); }
      if ("profileId" in target) targetId = requestedId;
      else {
        observedMatch = await relation(requestedId);
        if (!observedMatch) fail(404, "Match non trouv\u00e9");
        if (observedMatch.profile_id !== observedActor.id && observedMatch.matched_profile_id !== observedActor.id) {
          throw new MatchingError(403, { success: false, message: "Vous n'\u00eates pas autoris\u00e9 \u00e0 modifier ce match" });
        }
        targetId = observedMatch.profile_id === observedActor.id ? observedMatch.matched_profile_id : observedMatch.profile_id;
      }
    }
    const observedTarget = targetId === undefined ? undefined : await profile(targetId);
    if (targetId !== undefined && (!observedTarget || (target && "profileId" in target && observedTarget.deleted_at !== null))) {
      fail(404, "Profil non trouv\u00e9");
    }
    // Observe without locks first: every participant account must precede every profile lock.
    const userIds = new Set([identity.userId]);
    if (observedTarget?.user_id !== null && observedTarget?.user_id !== undefined) userIds.add(observedTarget.user_id);
    const sorted = (values: Iterable<string>) => [...values].sort((a, b) => BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0);
    for (const userId of sorted(userIds)) {
      const rows = await database.all(`SELECT id FROM users WHERE id=? LIMIT 1${lock}`, [id(userId)]);
      if (!rows.length) {
        if (userId === identity.userId) throw new UnauthenticatedError();
        fail(409, "Le profil a chang\u00e9, veuillez r\u00e9essayer");
      }
    }
    const revalidate = async () => {
      const current = await verifySanctumOnDatabase(credential, database, { now: clock() }, true);
      if (!current || current.userId !== identity.userId || current.tokenId !== identity.tokenId) throw new UnauthenticatedError();
    };
    await revalidate();
    let actor = observedActor;
    let partner = observedTarget;
    if (target) {
      for (const profileId of sorted(new Set([observedActor.id, targetId!]))) {
        const current = await profile(profileId, true);
        if (profileId === observedActor.id) {
          if (!current || current.deleted_at !== null || current.user_id !== identity.userId) fail(400, "Profil non configur\u00e9");
          actor = current;
        }
        if (profileId === targetId) {
          if (!current || ("profileId" in target && current.deleted_at !== null)) fail(404, "Profil non trouv\u00e9");
          if (current.user_id !== observedTarget!.user_id) fail(409, "Le profil a chang\u00e9, veuillez r\u00e9essayer");
          partner = current;
        }
      }
    }
    // READ COMMITTED is essential here: observations made before a lock wait are not authority.
    const currentActor = await ownProfile();
    if (currentActor.id !== actor.id || currentActor.user_id !== identity.userId) fail(409, "Le profil a chang\u00e9, veuillez r\u00e9essayer");
    actor = currentActor;
    let match: MatchingRow | undefined;
    if (observedMatch) {
      match = await relation(observedMatch.id, true);
      if (!match) fail(404, "Match non trouv\u00e9");
      if (match.profile_id !== observedMatch.profile_id || match.matched_profile_id !== observedMatch.matched_profile_id) {
        fail(409, "Le match a chang\u00e9, veuillez r\u00e9essayer");
      }
    }
    await revalidate();
    const result = await work({ database, actor, identity, clock, target: partner, match });
    await revalidate();
    const time = sqlAuthTime(clock());
    if (await database.run(`UPDATE personal_access_tokens SET last_used_at=?, updated_at=?
      WHERE id=? AND token=? AND tokenable_type=? AND tokenable_id=?`,
    [time, time, id(identity.tokenId), lookup.hash, "Modules\\Core\\Models\\User", id(identity.userId)]) !== 1) throw new UnauthenticatedError();
    if (await database.run("UPDATE users SET last_seen_at=? WHERE id=?", [time, id(identity.userId)]) !== 1) throw new UnauthenticatedError();
    return result;
  }, "READ COMMITTED");
}
