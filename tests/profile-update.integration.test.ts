import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import references from "./fixtures/public-references.json";
import me from "./fixtures/auth-me.json";
import { authSchema } from "./support/sanctum-schema";
import { apiValidator } from "./support/api-validator.mjs";
import profileSchema from "../contracts/profile-response.schema.json";

vi.mock("server-only", () => ({}));

import { getOwnProfile, updateOwnProfile } from "@/server/profile";
import { parseProfileInput, ProfileInputError } from "@/server/profile-input";
import { getAuthMe } from "@/server/auth/me";
import { GET, PUT } from "@/app/api/v1/profile/route";

const validate = apiValidator(profileSchema);
const now = new Date("2026-01-02T03:04:05.987Z");
const secret = "synthetic-profile-update";
const credential = `101|${secret}`;
const tables = ["profiles", "interest_profile", "personality_trait_profile", "profile_photos", "profile_locations"];
let directory: string;
let path: string;

function database<T>(work: (db: Database.Database) => T): T {
  const db = new Database(path, { fileMustExist: true });
  db.pragma("foreign_keys = ON");
  try { return work(db); } finally { db.close(); }
}

function state(): Record<string, unknown[]> {
  return database((db) => ({
    ...Object.fromEntries(tables.map((table) => [table, db.prepare(`SELECT * FROM ${table} ORDER BY 1,2`).all()])),
    users: db.prepare("SELECT id,name,username,email_verified_at,last_seen_at,updated_at FROM users ORDER BY id").all(),
    tokens: db.prepare("SELECT id,tokenable_id,last_used_at,updated_at FROM personal_access_tokens ORDER BY id").all(),
  }));
}

function request(body: unknown, token = credential) {
  return new Request("http://localhost:3000/api/v1/profile", {
    method: "PUT", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
}

async function update(body: Record<string, unknown>, token = credential) {
  return updateOwnProfile(token, await parseProfileInput(request(body, token), now), now);
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "ndolo-profile-update-"));
  path = join(directory, "profile.sqlite");
  for (const [key, value] of Object.entries({ DB_CONNECTION: "sqlite", DB_DATABASE: path,
    DB_FOREIGN_KEYS: "true", APP_URL: "http://localhost:3000" })) vi.stubEnv(key, value);
  for (const key of ["DB_URL", "PUBLIC_STORAGE_URL", "SANCTUM_TOKEN_PREFIX"]) vi.stubEnv(key, undefined);
  const db = new Database(path);
  try {
    db.exec("BEGIN");
    db.exec("CREATE TABLE professions (id INTEGER PRIMARY KEY,name TEXT NOT NULL UNIQUE)");
    db.exec("INSERT INTO professions (id,name) VALUES (42,'Architecte'),(43,'Enseignant')");
    for (const sql of [...references.schema, ...authSchema.schema, ...me.sqliteSchema, ...references.data, ...me.data]) db.exec(sql);
    db.exec("INSERT INTO personality_trait_profile (profile_id,personality_trait_id) VALUES (801,41),(802,7)");
    db.prepare(`INSERT INTO personal_access_tokens (id,tokenable_type,tokenable_id,name,token,abilities,created_at)
      VALUES (101,?,501,'auth_token',?,'["*"]','2026-01-01 00:00:00')`)
      .run("Modules\\Core\\Models\\User", createHash("sha256").update(secret).digest("hex"));
    db.exec("COMMIT");
  } finally { db.close(); }
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

describe("own profile partial updates on isolated SQLite", () => {
  it("PUTs active mobile fields then GETs the full projection without changing auth/me's shape", async () => {
    const before = state();
    const response = await PUT(request({ first_name: "Clara", last_name: "Fixture", gender: "female",
      date_of_birth: "1994-06-15", height: 172, bio: "Updated bio", favoriteBibleVerse: "Updated verse",
      denomination_id: 12, profession_id: 43, faith_level: "leader", church_name: "Updated church",
      education: "master", marital_status: "divorced", marriageIntention: "few-years", looking_for_gender: "male",
      min_age_preference: 28, max_age_preference: 45, relationship_goals: ["marriage", "friendship"],
      location_display: "Yaounde, Cameroon", interests: [71], personalityTraits: [7, 41] }));
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    const body = await response.json();
    expect(body.success).toBe(true);
    expect(body.message).toEqual(expect.any(String));
    expect(validate({ success: true, data: body.data }), JSON.stringify(validate.errors)).toBe(true);
    expect(body.data).toMatchObject({ id: 801, firstName: "Clara", lastName: "Fixture", gender: "female",
      dateOfBirth: "1994-06-15T00:00:00.000000Z", height: 172, bio: "Updated bio", favoriteBibleVerse: "Updated verse",
      denomination: { id: 12 }, profession: { id: 43 }, faithLevel: "leader", churchName: "Updated church",
      educationLevel: "master", maritalStatus: "divorced", marriageIntention: "few-years", lookingForGender: "male",
      minAgePreference: 28, maxAgePreference: 45, relationshipGoals: ["marriage", "friendship"],
      location: null, locationDisplay: "Yaounde, Cameroon", locationPrecise: false, photoCount: 2, interestCount: 1,
      isVerified: false, profileImage: "http://localhost:3000/profile-photos/main.jpg" });
    expect(body.data.interests.map((row: { id: number }) => row.id)).toEqual([71]);
    expect(body.data.personalityTraits.map((row: { id: number }) => row.id).sort((a: number, b: number) => a - b)).toEqual([7, 41]);
    const get = await GET(new Request("http://localhost:3000/api/v1/profile", { headers: { Authorization: `Bearer ${credential}` } }));
    expect(get.status).toBe(200);
    expect(get.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await get.json()).toEqual({ success: true, data: body.data });
    const auth = await getAuthMe(credential, now);
    expect(auth.profile).not.toHaveProperty("personalityTraits");
    expect(auth.profile).not.toHaveProperty("profileImage");
    const after = state();
    expect(after.profile_locations).toEqual(before.profile_locations);
    expect(after.profile_photos).toEqual(before.profile_photos);
    expect(database((db) => db.prepare("SELECT * FROM profiles WHERE id=802").get())).toEqual(
      (before.profiles as { id: number }[]).find((row) => row.id === 802),
    );
    expect(JSON.stringify(body)).not.toMatch(/SYNTHETIC_|synthetic-profile-update|Bob Private|syntheticsecret/);
  });

  it("uses profile IDs for pivots, preserves omitted fields and commits account/token activity", async () => {
    const before = await getOwnProfile(credential, now);
    const result = await update({ bio: "Only bio", personality_traits: [7], interests: [71] });
    expect(result).toEqual({ ...before, bio: "Only bio", interests: result.interests, interestCount: 1,
      personalityTraits: result.personalityTraits, updatedAt: result.updatedAt });
    expect(result.id).toBe(801);
    database((db) => {
      expect(db.prepare("SELECT profile_id,interest_id FROM interest_profile").all()).toEqual([{ profile_id: 801, interest_id: 71 }]);
      expect(db.prepare("SELECT profile_id,personality_trait_id FROM personality_trait_profile ORDER BY profile_id").all())
        .toEqual([{ profile_id: 801, personality_trait_id: 7 }, { profile_id: 802, personality_trait_id: 7 }]);
      expect(db.prepare("SELECT last_seen_at FROM users WHERE id=501").get()).toEqual({ last_seen_at: "2026-01-02 03:04:05.987000" });
      expect(db.prepare("SELECT last_used_at FROM personal_access_tokens WHERE id=101").get()).toEqual({ last_used_at: "2026-01-02 03:04:05.987000" });
    });
  });

  it("keeps null/omitted pivots, clears [] pivots and clears nullable scalars without touching required names", async () => {
    const before = await getOwnProfile(credential, now);
    const unchanged = await update({ interests: null, personalityTraits: null });
    expect(unchanged.interests).toEqual(before.interests);
    expect(unchanged.personalityTraits).toEqual(before.personalityTraits);
    const cleared = await update({ height: null, bio: " \t ", favorite_bible_verse: null, denomination_id: null,
      profession_id: null, faith_level: null, church_name: "", education_level: null, marital_status: null,
      marriage_intention: null, looking_for_gender: null, min_age_preference: null, max_age_preference: null,
      relationship_goals: null, location_display: null, interests: [], personality_traits: [] });
    expect(cleared).toMatchObject({ firstName: "Alice", lastName: "Example", gender: "female", height: null,
      bio: null, favoriteBibleVerse: null, denomination: null, profession: null, faithLevel: null,
      churchName: null, educationLevel: null, maritalStatus: null, marriageIntention: null, lookingForGender: null,
      minAgePreference: null, maxAgePreference: null, relationshipGoals: null, location: null, locationPrecise: false,
      interests: [], interestCount: 0, personalityTraits: [] });
    expect(database((db) => db.prepare("SELECT profile_location_id,location_display FROM profiles WHERE id=801").get()))
      .toEqual({ profile_location_id: null, location_display: null });
  });

  it("keeps relationship goals separate from marriage intention for strings and arrays", async () => {
    expect(await update({ relationship_goals: "friendship" })).toMatchObject({ relationshipGoals: "friendship", marriageIntention: "within-year" });
    expect(await update({ marriage_intention: "immediately", relationship_goals: [] }))
      .toMatchObject({ relationshipGoals: [], marriageIntention: "immediately" });
  });

  it.each(["id", "user_id", "profile_id", "role", "roles", "is_verified", "is_active", "email_verified_at",
    "email", "password", "photos", "profile_location_id", "locationId", "occupation", "latitude", "longitude", "firstName", "unexpected"])(
    "rejects privileged/unknown key %s instead of silently applying a valid companion field", async (key) => {
      const before = state();
      const response = await PUT(request({ bio: "Must not commit", [key]: "forbidden" }));
      expect(response.status).toBe(422);
      expect((await response.json()).errors).toHaveProperty(key);
      expect(state()).toEqual(before);
    },
  );

  it.each([
    { first_name: null }, { last_name: " " }, { gender: null }, { date_of_birth: null },
    { first_name: "a".repeat(101) }, { bio: "a".repeat(1001) }, { favorite_bible_verse: "a".repeat(1001) },
    { church_name: "a".repeat(201) }, { location_display: "a".repeat(501) },
    { date_of_birth: "2024-02-30" }, { date_of_birth: "2008-01-03" }, { date_of_birth: "1925-01-02" },
    { height: 49 }, { height: 251 }, { height: "172" }, { min_age_preference: 17 }, { max_age_preference: 101 },
    { min_age_preference: 40, max_age_preference: 30 }, { gender: "unknown" }, { education_level: "unknown" },
    { faith_level: "unknown" }, { interests: [8, 8] }, { personality_traits: [7, 7] }, { interests: "8" },
    { personalityTraits: ["7"] }, { education: "master", education_level: "bachelor" },
    { marriageIntention: "few-years", marriage_intention: "immediately" },
    { favoriteBibleVerse: "one", favorite_bible_verse: "two" }, { personalityTraits: [7], personality_traits: [41] },
  ])("rejects invalid input %j before any writes", async (body) => {
    const before = state();
    await expect(update(body)).rejects.toBeInstanceOf(ProfileInputError);
    expect(state()).toEqual(before);
  });

  it("counts Unicode code points and accepts inclusive age/height bounds", async () => {
    const name = "\u{1F600}".repeat(100);
    expect(await update({ first_name: name, date_of_birth: "2008-01-02", height: 50 })).toMatchObject({ firstName: name, age: 18, height: 50 });
    expect(await update({ date_of_birth: "1926-01-02", height: 250 })).toMatchObject({ age: 100, height: 250 });
  });

  it.each([{ profession_id: 99999 }, { denomination_id: 99999 }, { denomination_id: 91 },
    { interests: [99999] }, { personality_traits: [99999] }])("rejects missing/deleted references %j atomically", async (body) => {
    const before = state();
    const response = await PUT(request({ bio: "Must roll back", ...body }));
    expect(response.status).toBe(422);
    expect((await response.json()).errors).toHaveProperty(Object.keys(body)[0]);
    expect(state()).toEqual(before);
  });

  it.each([{ min_age_preference: 41 }, { max_age_preference: 24 }])("validates a single bound against the stored other bound: %j", async (body) => {
    const before = state();
    await expect(update(body)).rejects.toMatchObject({ status: 422, body: { errors: expect.any(Object) } });
    expect(state()).toEqual(before);
  });

  it.each(["missing", "deleted"])("returns 404 for a %s own profile without activity", async (kind) => {
    database((db) => db.exec(kind === "missing" ? "DELETE FROM profiles WHERE id=801" : "UPDATE profiles SET deleted_at='2026-01-01' WHERE id=801"));
    const before = state();
    const response = await PUT(request({ bio: "No profile" }));
    expect(response.status).toBe(404);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(state()).toEqual(before);
  });

  it.each(["101|wrong", "999|unknown"])("returns 401 for invalid token %s without activity", async (token) => {
    const before = state();
    const response = await PUT(request({ bio: "Unauthenticated" }, token));
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toBe("Bearer");
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await response.json()).toEqual({ message: "Unauthenticated." });
    expect(state()).toEqual(before);
  });

  it.each(["profile", "interest", "trait", "projection", "user activity", "token activity"])(
    "rolls back scalars, both pivots and activity when %s fails", async (failure) => {
      database((db) => {
        const target = { profile: "UPDATE ON profiles", interest: "INSERT ON interest_profile", trait: "INSERT ON personality_trait_profile",
          "user activity": "UPDATE OF last_seen_at ON users", "token activity": "UPDATE OF last_used_at ON personal_access_tokens" };
        if (failure === "projection") db.exec(`CREATE TRIGGER fail_profile_update AFTER UPDATE OF bio ON profiles
          BEGIN UPDATE profile_photos SET path='../private' WHERE profile_id=NEW.id AND is_main=1; END`);
        else db.exec(`CREATE TRIGGER fail_profile_update BEFORE ${target[failure as keyof typeof target]} BEGIN SELECT RAISE(ABORT,'synthetic profile failure'); END`);
      });
      const before = state();
      vi.spyOn(console, "error").mockImplementation(() => {});
      const response = await PUT(request({ bio: "Must roll back", interests: [71], personality_traits: [7] }));
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ success: false, message: "Service temporarily unavailable" });
      expect(state()).toEqual(before);
    },
  );

  it.each([
    { body: "{", type: "application/json", status: 400 },
    { body: "{}", type: "text/plain", status: 415 },
    { body: JSON.stringify({ bio: "a".repeat(65_537) }), type: "application/json", status: 413 },
  ])("enforces JSON and the body size limit without Content-Length ($status)", async ({ body, type, status }) => {
    const before = state();
    const response = await PUT(new Request("http://localhost:3000/api/v1/profile", {
      method: "PUT", headers: { Authorization: `Bearer ${credential}`, "Content-Type": type }, body,
    }));
    expect(response.status).toBe(status);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(state()).toEqual(before);
  });
});
