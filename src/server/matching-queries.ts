import "server-only";
import type { QueryValue, ReadDatabase } from "./database";
import { projectOtherProfile } from "./auth/me-profile";
import { sqlAuthTime } from "./auth/time";
import { matchingId, withMatchContext, type MatchingRow } from "./matching-auth";
import { MatchingError } from "./matching-errors";

function integer(value: unknown): number {
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  if (typeof value === "bigint" || (typeof value === "string" && /^-?\d+$/.exec(value)?.[0] === value)) {
    const number = Number(value);
    if (Number.isSafeInteger(number)) return number;
  }
  throw new Error("Invalid matching storage data");
}

function profileId(value: unknown): string {
  const number = integer(value);
  if (number <= 0) throw new Error("Invalid matching storage data");
  return String(number);
}

function timestamp(value: unknown): string | null {
  if (value === null) return null;
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) throw new Error("Invalid matching storage data");
    value = value.toISOString();
  }
  if (typeof value !== "string") throw new Error("Invalid matching storage data");
  const parts = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}:\d{2})?$/.exec(value);
  if (!parts || parts[0] !== value) throw new Error("Invalid matching storage data");
  const local = new Date(`${parts[1]}T${parts[2]}Z`);
  if (!Number.isFinite(local.getTime()) || local.toISOString().slice(0, 19) !== `${parts[1]}T${parts[2]}`) {
    throw new Error("Invalid matching storage data");
  }
  if (parts[4] && parts[4] !== "Z" && (Number(parts[4].slice(1, 3)) > 23 || Number(parts[4].slice(4, 6)) > 59)) {
    throw new Error("Invalid matching storage data");
  }
  const utc = new Date(`${parts[1]}T${parts[2]}${parts[4] ?? "Z"}`);
  if (!Number.isFinite(utc.getTime())) throw new Error("Invalid matching storage data");
  return `${utc.toISOString().slice(0, 19)}.${(parts[3] ?? "").padEnd(6, "0")}Z`;
}

const statusLabels = {
  pending: "En attente", accepted: "Accept\u00e9", declined: "Refus\u00e9", blocked: "Bloqu\u00e9",
} as const;

export async function projectMatchRecord(database: ReadDatabase, row: Record<string, unknown>, now: Date) {
  const id = integer(row.id);
  if (id <= 0 || typeof row.status !== "string" || !Object.hasOwn(statusLabels, row.status) ||
    (row.message !== null && typeof row.message !== "string")) throw new Error("Invalid matching storage data");
  const status = row.status as keyof typeof statusLabels;
  const [profile, matchedProfile] = await Promise.all([
    projectOtherProfile(database, profileId(row.profile_id), now),
    projectOtherProfile(database, profileId(row.matched_profile_id), now),
  ]);
  return {
    id, profile, matchedProfile, matchScore: row.match_score === null ? 0 : integer(row.match_score),
    status, statusLabel: statusLabels[status], message: row.message,
    matchedAt: timestamp(row.matched_at), isAccepted: status === "accepted", isPending: status === "pending",
    isDeclined: status === "declined", isBlocked: status === "blocked",
    createdAt: timestamp(row.created_at), updatedAt: timestamp(row.updated_at),
  };
}

function queryInteger(value: string | undefined, fallback: number, field: string): number {
  if (value === undefined) return fallback;
  if (typeof value === "string" && /^[+-]?\d+$/.exec(value)?.[0] === value && Number.isSafeInteger(Number(value))) {
    return Number(value);
  }
  throw new MatchingError(422, { success: false, message: "The given data was invalid.", errors: {
    [field]: [`The ${field} must be an integer.`],
  } });
}

export async function getMatchCollection(
  credential: string,
  kind: "matches" | "requests" | "sent" | "recent" | "likes",
  options: { limit?: string; days?: string } = {},
  now?: Date,
) {
  return withMatchContext(credential, undefined, async ({ database, actor, clock }) => {
    const instant = clock();
    const actorId = matchingId(database, actor.id);
    const accepted = kind === "matches" || kind === "recent";
    const conditions = ["m.deleted_at IS NULL", accepted
      ? "(m.profile_id = ? OR m.matched_profile_id = ?)"
      : kind === "sent" ? "m.profile_id = ?" : "m.matched_profile_id = ?", "m.status = ?"];
    const params: QueryValue[] = accepted ? [actorId, actorId, "accepted"] : [actorId, "pending"];
    let limit = 10;
    let days = 7;
    if (kind === "recent") {
      limit = queryInteger(options.limit, 10, "limit");
      days = queryInteger(options.days, 7, "days");
      const cutoff = new Date(instant.getTime());
      cutoff.setUTCDate(cutoff.getUTCDate() - days);
      if (!Number.isFinite(cutoff.getTime()) || cutoff.getUTCFullYear() < 1000 || cutoff.getUTCFullYear() > 9999) {
        throw new MatchingError(422, { success: false, message: "The given data was invalid.", errors: {
          days: ["The days must produce a valid date."],
        } });
      }
      conditions.push("m.matched_at IS NOT NULL", "m.matched_at >= ?");
      params.push(sqlAuthTime(cutoff));
    }
    // Query Builder ignores negative limits; unlike discovery this is not Collection.take.
    const sqlLimit = kind === "recent" && limit >= 0 ? ` LIMIT ${limit}` : "";
    const rows = await database.all<MatchingRow>(`SELECT m.*, CAST(m.id AS CHAR) AS id,
      CAST(m.profile_id AS CHAR) AS profile_id, CAST(m.matched_profile_id AS CHAR) AS matched_profile_id
      FROM user_matches m WHERE ${conditions.join(" AND ")}
      ORDER BY m.${accepted ? "matched_at" : "created_at"} DESC${sqlLimit}`, params);
    const data = await Promise.all(rows.map((record) => projectMatchRecord(database, record, instant)));
    return {
      success: true as const, data,
      ...(kind === "recent" ? { meta: { count: data.length, days: options.days ?? days, limit: options.limit ?? limit } }
        : kind === "likes" ? { meta: { count: data.length } } : {}),
    };
  }, now);
}
