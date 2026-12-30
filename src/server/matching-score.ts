import type { ReadDatabase } from "./database";
import { enumValue as profileEnumValue } from "./auth/me-profile";
import { matchingId } from "./matching-auth";

export type ScoreProfile = {
  id: string;
  interestIds: string[];
  denominationId: string | null;
  faithLevel: string | null;
  goals: string[];
  traitIds: string[];
  educationLevel: string | null;
  maritalStatus: string | null;
  marriageIntention: string | null;
  location: { city: string; country: string } | null;
};

const faithLevels = ["new_convert", "growing_disciple", "mature", "leader"];
const intentions = ["immediately", "within-6-months", "within-year", "few-years", "not-sure"];
const educationLevels = ["primary", "middle_school", "high_school", "vocational", "bachelor", "master", "doctorate", "other"];
const maritalStatuses = ["single", "divorced", "widowed", "separated"];

function genericError(): never {
  throw new Error("Invalid matching storage data");
}

function enumValue(value: unknown, values: string[]): string | null {
  if (value === null) return null;
  if (typeof value !== "string" || !values.includes(value)) return genericError();
  return value;
}

function faithValue(value: unknown): string | null {
  // Explicit historical hierarchy aliases; never written back to storage.
  if (value === "nouveau_croyant") value = "new_convert";
  if (value === "en_croissance") value = "growing_disciple";
  return enumValue(value, faithLevels);
}

function identifier(value: unknown): string {
  if (typeof value !== "string" || !/^[1-9][0-9]*$/.test(value)) return genericError();
  return value;
}

function goalsValue(value: unknown): string[] {
  if (value === null || value === "") return [];
  if (typeof value !== "string") return genericError();
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { return genericError(); }
  if (parsed === null || parsed === "") return [];
  // PHP empty("0") is true, but the approved string fix treats every nonempty
  // goal string, including "0", as one goal. Arrays retain duplicates verbatim.
  if (typeof parsed === "string") return [parsed];
  if (Array.isArray(parsed) && parsed.every((goal) => typeof goal === "string")) return parsed;
  return genericError();
}

export async function loadScoringProfiles(
  database: ReadDatabase,
  ids: string[],
  scope: "persisted" | "discovery" = "persisted",
): Promise<Map<string, ScoreProfile>> {
  const profiles = new Map<string, ScoreProfile>();
  try {
    const uniqueIds = [...new Set(ids.map(identifier))];
    for (let offset = 0; offset < uniqueIds.length; offset += 256) {
      const chunk = uniqueIds.slice(offset, offset + 256);
      const params = chunk.map((id) => matchingId(database, id));
      const placeholders = chunk.map(() => "?").join(",");
      const rows = await database.all(`SELECT CAST(id AS CHAR) AS id,
        CAST(denomination_id AS CHAR) AS denomination_id, faith_level${scope === "discovery"
          ? ", CAST(relationship_goals AS CHAR) AS relationship_goals" : `, education_level,
        marital_status, marriage_intention, CAST(profile_location_id AS CHAR) AS profile_location_id`}
        FROM profiles WHERE id IN (${placeholders})`, params);
      const locationProfiles = new Map<string, ScoreProfile[]>();
      for (const row of rows) {
        const id = identifier(row.id);
        if (!chunk.includes(id) || profiles.has(id)) return genericError();
        const profile: ScoreProfile = {
          id, interestIds: [], traitIds: [],
          denominationId: row.denomination_id === null ? null : identifier(row.denomination_id),
          faithLevel: faithValue(row.faith_level), goals: scope === "discovery" ? goalsValue(row.relationship_goals) : [],
          educationLevel: scope === "persisted" ? enumValue(row.education_level, educationLevels) : null,
          maritalStatus: scope === "persisted" ? profileEnumValue(row.marital_status, "marital").value : null,
          marriageIntention: scope === "persisted" ? profileEnumValue(row.marriage_intention, "intention").value : null,
          location: null,
        };
        profiles.set(id, profile);
        if (scope === "persisted" && row.profile_location_id !== null) {
          const locationId = identifier(row.profile_location_id);
          const associated = locationProfiles.get(locationId) ?? [];
          associated.push(profile);
          locationProfiles.set(locationId, associated);
        }
      }
      const interests = await database.all(`SELECT CAST(p.profile_id AS CHAR) AS profile_id,
        CAST(i.id AS CHAR) AS interest_id FROM interest_profile p
        INNER JOIN interests i ON i.id = p.interest_id WHERE p.profile_id IN (${placeholders})`, params);
      const traits = scope === "persisted" ? await database.all(`SELECT CAST(p.profile_id AS CHAR) AS profile_id,
        CAST(t.id AS CHAR) AS personality_trait_id FROM personality_trait_profile p
        INNER JOIN personality_traits t ON t.id = p.personality_trait_id WHERE p.profile_id IN (${placeholders})`, params) : [];
      for (const [pivotRows, field, column] of [
        [interests, "interestIds", "interest_id"], [traits, "traitIds", "personality_trait_id"],
      ] as const) {
        for (const row of pivotRows) {
          const id = identifier(row.profile_id);
          const profile = profiles.get(id);
          if (!profile || !chunk.includes(id)) return genericError();
          profile[field].push(identifier(row[column]));
        }
      }
      const locationIds = [...locationProfiles.keys()];
      if (locationIds.length) {
        const locations = await database.all(`SELECT CAST(id AS CHAR) AS id, city, country
          FROM profile_locations WHERE id IN (${locationIds.map(() => "?").join(",")})`, locationIds.map((id) => matchingId(database, id)));
        for (const row of locations) {
          const id = identifier(row.id);
          const associated = locationProfiles.get(id);
          if (!associated || typeof row.city !== "string" || typeof row.country !== "string") return genericError();
          for (const profile of associated) profile.location = { city: row.city, country: row.country };
          locationProfiles.delete(id);
        }
        if (locationProfiles.size) return genericError();
      }
    }
    return profiles;
  } catch {
    return genericError();
  }
}

function jaccard(left: string[], right: string[]): number {
  if (!Array.isArray(left) || !Array.isArray(right) ||
    !left.every((value) => typeof value === "string") || !right.every((value) => typeof value === "string")) return genericError();
  if (!left.length || !right.length) return 0;
  const rightSet = new Set(right);
  // array_intersect counts every matching left entry; only the union is unique.
  return left.filter((value) => rightSet.has(value)).length / new Set([...left, ...right]).size;
}

function present(value: string | null): boolean {
  // Preserve PHP truthiness for scalar equality components, notably "0".
  return value !== null && value !== "" && value !== "0";
}

function same(left: string | null, right: string | null): boolean {
  return present(left) && present(right) && left === right;
}

function faithScore(a: ScoreProfile, b: ScoreProfile, adjacent: number): number {
  const left = faithValue(a.faithLevel);
  const right = faithValue(b.faithLevel);
  if (left === null || right === null) return 0;
  const difference = Math.abs(faithLevels.indexOf(left) - faithLevels.indexOf(right));
  return difference === 0 ? 15 : difference === 1 ? adjacent : 0;
}

export function scoreDiscovery(a: ScoreProfile, b: ScoreProfile): number {
  const denomination = !present(a.denominationId) || !present(b.denominationId)
    ? 15 : a.denominationId === b.denominationId ? 25 : 0;
  return Math.min(100, Math.max(0, Math.round(30 * jaccard(a.interestIds, b.interestIds)) +
    denomination + faithScore(a, b, 10) + Math.round(30 * jaccard(a.goals, b.goals))));
}

export function scorePersisted(a: ScoreProfile, b: ScoreProfile): number {
  const educationA = enumValue(a.educationLevel, educationLevels);
  const educationB = enumValue(b.educationLevel, educationLevels);
  const maritalA = enumValue(a.maritalStatus, maritalStatuses);
  const maritalB = enumValue(b.maritalStatus, maritalStatuses);
  const intentionA = enumValue(a.marriageIntention, intentions);
  const intentionB = enumValue(b.marriageIntention, intentions);
  let intention = 0;
  if (intentionA !== null && intentionB !== null) {
    const difference = Math.abs(intentions.indexOf(intentionA) - intentions.indexOf(intentionB));
    intention = difference === 0 ? 5 : difference === 1 ? 2.5 : 0;
  }
  let location = 0;
  if (a.location && b.location && same(a.location.country, b.location.country)) {
    location = same(a.location.city, b.location.city) ? 5 : 2.5;
  }
  const total = (same(a.denominationId, b.denominationId) ? 25 : 0) +
    20 * jaccard(a.interestIds, b.interestIds) + 15 * jaccard(a.traitIds, b.traitIds) +
    faithScore(a, b, 7.5) + (same(educationA, educationB) ? 10 : 0) +
    (same(maritalA, maritalB) ? 5 : 0) + intention + location;
  return Math.min(100, Math.max(0, Math.trunc(total)));
}
