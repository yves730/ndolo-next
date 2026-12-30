import "server-only";
import type { QueryValue } from "./database";
import { birthDate, enumValue, photoUrl, validatedBase } from "./auth/me-profile";
import { matchingId, withMatchContext } from "./matching-auth";
import { MatchingError } from "./matching-errors";
import { loadScoringProfiles, scoreDiscovery } from "./matching-score";

function invalidStorage(): never {
  throw new Error("Invalid matching storage data");
}

function integer(value: unknown): number {
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  if (typeof value === "bigint" || (typeof value === "string" && /^-?\d+$/.exec(value)?.[0] === value)) {
    const number = Number(value);
    if (Number.isSafeInteger(number)) return number;
  }
  return invalidStorage();
}

function positiveId(value: unknown): number {
  const number = integer(value);
  return number > 0 ? number : invalidStorage();
}

function text(value: unknown): string | null {
  return value === null || typeof value === "string" ? value : invalidStorage();
}

function boolean(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  const number = integer(value);
  return number === 0 || number === 1 ? number === 1 : invalidStorage();
}

export type PotentialMatch = {
  id: number; firstName: string; lastName: string; age: number; bio: string | null;
  favoriteBibleVerse: string | null; matchScore: number; isVerified: boolean; isActive: boolean;
  profileImage: string | null; photos: { id: number; url: string; isMain: boolean }[];
  interests: string[]; location: string | null; locationFull: string | null; distance: null;
  occupation: string | null; denomination: string | null; educationLevel: string | null; height: number | null;
};

export async function getDiscovery(credential: string, options: { limit?: string } = {}, now?: Date) {
  return withMatchContext(credential, undefined, async ({ database, actor, clock }) => {
    let limit = 20;
    if (options.limit !== undefined) {
      if (typeof options.limit !== "string" || /^[+-]?\d+$/.exec(options.limit)?.[0] !== options.limit ||
          !Number.isSafeInteger(Number(options.limit))) {
        throw new MatchingError(422, { success: false, message: "The given data was invalid.", errors: {
          limit: ["The limit must be an integer."],
        } });
      }
      limit = Number(options.limit);
    }
    const instant = clock();
    const actorId = matchingId(database, actor.id);
    const conditions = ["p.id <> ?", "p.deleted_at IS NULL", "p.is_active = 1",
      `NOT EXISTS (SELECT 1 FROM user_matches m WHERE m.deleted_at IS NULL AND m.status = 'blocked'
        AND ((m.profile_id = ? AND m.matched_profile_id = p.id)
          OR (m.matched_profile_id = ? AND m.profile_id = p.id)))`];
    const params: QueryValue[] = [actorId, actorId, actorId];
    const gender = enumValue(actor.gender, "gender").value;
    if (gender !== null) {
      conditions.push("p.gender = ?");
      params.push(gender === "male" ? "female" : "male");
    }
    for (const [field, operator] of [["min_age_preference", "<="], ["max_age_preference", ">="]] as const) {
      if (actor[field] === null) continue;
      const years = integer(actor[field]);
      if (years === 0) continue;
      // Carbon subYears uses PHP's overflowing calendar arithmetic, including Feb 29 -> Mar 1.
      const cutoff = new Date(instant.getTime());
      cutoff.setUTCFullYear(cutoff.getUTCFullYear() - years);
      if (!Number.isFinite(cutoff.getTime()) || cutoff.getUTCFullYear() < 1000 || cutoff.getUTCFullYear() > 9999) return invalidStorage();
      conditions.push(`DATE(p.date_of_birth) ${operator} ?`);
      params.push(cutoff.toISOString().slice(0, 10));
    }
    const rows = await database.all(`SELECT CAST(p.id AS CHAR) AS id FROM profiles p WHERE ${conditions.join(" AND ")}`, params);
    const ids = rows.map((row) => {
      if (typeof row.id !== "string") return invalidStorage();
      matchingId(database, row.id);
      return row.id;
    });
    const scores = await loadScoringProfiles(database, [actor.id, ...ids], "discovery");
    const own = scores.get(actor.id) ?? invalidStorage();
    const ranked = ids.map((id) => ({ id, score: scoreDiscovery(own, scores.get(id) ?? invalidStorage()) }))
      .sort((a, b) => b.score - a.score);
    const selected = limit < 0 ? ranked.slice(limit) : ranked.slice(0, limit);
    const data: PotentialMatch[] = [];
    for (const candidate of selected) {
      const key = matchingId(database, candidate.id);
      const profiles = await database.all(`SELECT p.first_name, p.last_name, p.date_of_birth, p.bio,
        p.favorite_bible_verse, p.is_verified, p.is_active, p.education_level, p.height,
        CAST(l.id AS CHAR) AS location_id, l.city, l.state, r.name AS occupation, d.name AS denomination
        FROM profiles p LEFT JOIN profile_locations l ON l.id = p.profile_location_id
        LEFT JOIN professions r ON r.id = p.profession_id
        LEFT JOIN denominations d ON d.id = p.denomination_id AND d.deleted_at IS NULL
        WHERE p.id = ?`, [key]);
      if (profiles.length !== 1) return invalidStorage();
      const p = profiles[0];
      const photoRows = await database.all(`SELECT CAST(id AS CHAR) AS id, path, is_main
        FROM profile_photos WHERE profile_id = ? ORDER BY \`order\``, [key]);
      const interests = await database.all(`SELECT i.name FROM interests i
        INNER JOIN interest_profile ip ON ip.interest_id = i.id WHERE ip.profile_id = ?`, [key]);
      const base = photoRows.length
        ? validatedBase(`${(process.env.APP_URL ?? "http://localhost:3000").replace(/\/+$/, "")}/storage`) : "";
      const photos = photoRows.map((photo) => ({
        id: positiveId(photo.id), url: photoUrl(photo.path, base), isMain: boolean(photo.is_main),
      }));
      const city = text(p.city);
      const state = text(p.state);
      data.push({
        id: positiveId(candidate.id), firstName: text(p.first_name) ?? invalidStorage(),
        lastName: text(p.last_name) ?? invalidStorage(), age: birthDate(p.date_of_birth, instant).age,
        bio: text(p.bio), favoriteBibleVerse: text(p.favorite_bible_verse), matchScore: candidate.score,
        isVerified: boolean(p.is_verified), isActive: boolean(p.is_active),
        profileImage: photos.find((photo) => photo.isMain)?.url ?? null, photos,
        interests: interests.map((interest) => text(interest.name) ?? "").filter((name) => name !== "" && name !== "0"),
        location: city, locationFull: p.location_id === null ? null : `${city ?? ""}, ${state ?? ""}`.replace(/^[ \t\n\r\x00\x0b]+|[ \t\n\r\x00\x0b]+$/g, ""),
        distance: null, occupation: text(p.occupation), denomination: text(p.denomination),
        educationLevel: enumValue(p.education_level, "education").value,
        height: p.height === null ? null : integer(p.height),
      });
    }
    return { success: true as const, data, meta: { count: data.length, limit: options.limit ?? limit } };
  }, now);
}
