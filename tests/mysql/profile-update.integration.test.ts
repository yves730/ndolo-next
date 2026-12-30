import { createHash, randomBytes } from "node:crypto";
import { createConnection, type Connection, type RowDataPacket } from "mysql2/promise";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mysqlConfig } from "../../scripts/mysql-config.mjs";
import migration001 from "../../migrations/mysql/001-reference-pilot.json";
import migration002 from "../../migrations/mysql/002-auth-me.json";
import migration003 from "../../migrations/mysql/003-login-attempts.json";
import migration004 from "../../migrations/mysql/004-mobile-refresh-sessions.json";
import migration005 from "../../migrations/mysql/005-registration-otp.json";
import migration006 from "../../migrations/mysql/006-profile-personality-traits.json";
import migration007 from "../../migrations/mysql/007-profile-photos.json";
import migration008 from "../../migrations/mysql/008-password-recovery.json";
import migration009 from "../../migrations/mysql/009-account-deletion.json";
import migration010 from "../../migrations/mysql/010-social-auth.json";
import migration011 from "../../migrations/mysql/011-matching.json";
import migration012 from "../../migrations/mysql/012-messaging.json";
import references from "../fixtures/public-references.json";
import me from "../fixtures/auth-me.json";
import { apiValidator } from "../support/api-validator.mjs";
import profileSchema from "../../contracts/profile-response.schema.json";

vi.mock("server-only", () => ({}));

import { getOwnProfile, updateOwnProfile } from "@/server/profile";
import { parseProfileInput } from "@/server/profile-input";
import { getAuthMe } from "@/server/auth/me";
import { GET, PUT } from "@/app/api/v1/profile/route";
import * as storage from "@/server/database";

const databaseName = `ndolo_next_test_${process.pid}_${randomBytes(6).toString("hex")}`;
const validate = apiValidator(profileSchema);
const now = new Date("2026-01-02T03:04:05.987Z");
const secret = "synthetic-profile-update";
const credential = `101|${secret}`;
const otherCredential = `102|${secret}-second`;
const tables = ["auth_social_identities", "auth_social_challenges", "auth_account_deletions", "auth_password_mail", "auth_password_resets", "profile_photo_cleanup", "profile_photo_operations", "auth_session_access_tokens", "auth_refresh_sessions", "auth_registration_operations", "auth_phone_challenges",
  "auth_login_attempts", "personality_trait_profile", "profile_photos", "interest_profile", "settings",
  "denomination_practices", "churches", "profiles", "profile_locations", "church_practices", "denominations",
  "interests", "personality_traits", "professions", "personal_access_tokens", "users"];
let admin: Connection | undefined;
let created = false;

async function rows(sql: string, parameters: (string | number)[] = []) {
  return (await admin!.execute<RowDataPacket[]>(sql, parameters))[0];
}

async function state() {
  const result: Record<string, RowDataPacket[]> = {};
  for (const table of ["profiles", "interest_profile", "personality_trait_profile", "profile_photos", "profile_locations"]) {
    result[table] = await rows(`SELECT * FROM \`${table}\` ORDER BY 1,2`);
  }
  result.users = await rows("SELECT id,name,username,email_verified_at,last_seen_at,updated_at FROM users ORDER BY id");
  result.tokens = await rows("SELECT id,tokenable_id,last_used_at,updated_at FROM personal_access_tokens ORDER BY id");
  return result;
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

beforeAll(async () => {
  const config = mysqlConfig();
  if (!["127.0.0.1", "localhost", "::1"].includes(config.host) || config.database !== "ndolo_next_recipe") {
    throw new Error("MySQL profile update tests require the dedicated local recipe configuration");
  }
  admin = await createConnection({ ...config, database: undefined, connectTimeout: 5000 });
  await admin.query(`CREATE DATABASE \`${databaseName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`);
  created = true;
  await admin.query(`USE \`${databaseName}\``);
  await admin.query("SET SESSION time_zone = '+00:00'");
  for (const sql of [...migration001, ...migration002, ...migration003, ...migration004, ...migration005, ...migration006, ...migration007, ...migration008, ...migration009, ...migration010, ...migration011, ...migration012]) await admin.query(sql);
});

afterAll(async () => {
  if (!admin) return;
  try { if (created) await admin.query(`DROP DATABASE \`${databaseName}\``); }
  finally { await admin.end(); }
});

beforeEach(async () => {
  if (!created) return;
  for (const table of ["message_events", "messages", "matching_events", "user_matches"]) await admin!.query(`DELETE FROM ${table}`);
  for (const [key, value] of Object.entries({ DB_CONNECTION: "mysql", DB_DATABASE: databaseName,
    APP_URL: "http://localhost:3000" })) vi.stubEnv(key, value);
  for (const key of ["DB_URL", "PUBLIC_STORAGE_URL", "SANCTUM_TOKEN_PREFIX"]) vi.stubEnv(key, undefined);
  // Deletes are restricted to this file's randomly named, guarded database.
  for (const table of tables) await admin!.query(`DELETE FROM \`${table}\``);
  await admin!.query("INSERT INTO professions (id,name) VALUES (42,'Architecte'),(43,'Enseignant')");
  for (const sql of [...references.data, ...me.data]) await admin!.query(sql);
  await admin!.query("INSERT INTO personality_trait_profile (profile_id,personality_trait_id) VALUES (801,41),(802,7)");
  for (const id of [101, 102]) await admin!.execute(`INSERT INTO personal_access_tokens
    (id,tokenable_type,tokenable_id,name,token,abilities,created_at)
    VALUES (?, ?,501,'auth_token',?,'["*"]','2026-01-01 00:00:00')`,
  [id, "Modules\\Core\\Models\\User", createHash("sha256").update(id === 101 ? secret : `${secret}-second`).digest("hex")]);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("own profile partial updates on isolated MariaDB/MySQL", () => {
  it("PUTs active mobile fields and GETs the complete own profile with traits, not auth/me traits", async () => {
    const before = await state();
    const response = await PUT(request({ first_name: "Clara", last_name: "Fixture", gender: "female",
      date_of_birth: "1994-06-15", height: 172, bio: "Updated bio", favoriteBibleVerse: "Updated verse",
      denomination_id: 12, profession_id: 43, faith_level: "leader", church_name: "Updated church", education: "master",
      marital_status: "divorced", marriageIntention: "few-years", looking_for_gender: "male", min_age_preference: 28,
      max_age_preference: 45, relationship_goals: ["friendship"], location_display: "Yaounde, Cameroon",
      interests: [71], personalityTraits: [7, 41] }));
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
      minAgePreference: 28, maxAgePreference: 45, relationshipGoals: ["friendship"], location: null,
      locationDisplay: "Yaounde, Cameroon", locationPrecise: false, photoCount: 2, interestCount: 1, isVerified: false,
      profileImage: "http://localhost:3000/profile-photos/main.jpg" });
    expect(body.data.personalityTraits.map((row: { id: number }) => row.id).sort((a: number, b: number) => a - b)).toEqual([7, 41]);
    expect(body.data.interests.map((row: { id: number }) => row.id)).toEqual([71]);
    const get = await GET(new Request("http://localhost:3000/api/v1/profile", { headers: { Authorization: `Bearer ${credential}` } }));
    expect(get.status).toBe(200);
    expect(get.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await get.json()).toEqual({ success: true, data: body.data });
    expect((await getAuthMe(credential, now)).profile).not.toHaveProperty("personalityTraits");
    const after = await state();
    expect(after.profile_locations).toEqual(before.profile_locations);
    expect(after.profile_photos).toEqual(before.profile_photos);
    expect(after.profiles.find((row) => Number(row.id) === 802)).toEqual(before.profiles.find((row) => Number(row.id) === 802));
    expect(JSON.stringify(body)).not.toMatch(/SYNTHETIC_|synthetic-profile-update|Bob Private|syntheticsecret/);
  });

  it("preserves omitted scalars and null pivots, then clears nullable fields and [] pivots using the profile ID", async () => {
    const before = await getOwnProfile(credential, now);
    const partial = await update({ bio: "Only bio", interests: null, personality_traits: null });
    expect(partial).toEqual({ ...before, bio: "Only bio", updatedAt: partial.updatedAt });
    const cleared = await update({ height: null, bio: " ", favorite_bible_verse: null, denomination_id: null,
      profession_id: null, faith_level: null, church_name: "", education_level: null, marital_status: null,
      marriage_intention: null, looking_for_gender: null, min_age_preference: null, max_age_preference: null,
      relationship_goals: null, location_display: null, interests: [], personalityTraits: [] });
    expect(cleared).toMatchObject({ id: 801, firstName: "Alice", lastName: "Example", height: null, bio: null,
      favoriteBibleVerse: null, denomination: null, profession: null, faithLevel: null, churchName: null,
      educationLevel: null, maritalStatus: null, marriageIntention: null, lookingForGender: null,
      minAgePreference: null, maxAgePreference: null, relationshipGoals: null, location: null,
      locationPrecise: false, interests: [], personalityTraits: [] });
    expect(await rows("SELECT profile_id FROM interest_profile WHERE profile_id=801")).toEqual([]);
    expect(await rows("SELECT profile_id FROM personality_trait_profile WHERE profile_id=801")).toEqual([]);
    expect(await rows("SELECT profile_id FROM personality_trait_profile WHERE profile_id=802")).toHaveLength(1);
    expect((await rows("SELECT profile_location_id,location_display FROM profiles WHERE id=801"))[0])
      .toMatchObject({ profile_location_id: null, location_display: null });
    expect((await rows("SELECT last_seen_at FROM users WHERE id=501"))[0].last_seen_at).toBe("2026-01-02 03:04:05.987000");
    expect((await rows("SELECT last_used_at FROM personal_access_tokens WHERE id=101"))[0].last_used_at).toBe("2026-01-02 03:04:05.987000");
  });

  it("keeps relationship_goals string/array distinct from marriage_intention", async () => {
    expect(await update({ relationship_goals: "friendship" })).toMatchObject({ relationshipGoals: "friendship", marriageIntention: "within-year" });
    expect(await update({ relationship_goals: [], marriage_intention: "immediately" }))
      .toMatchObject({ relationshipGoals: [], marriageIntention: "immediately" });
  });

  it.each([{ profession_id: 99999 }, { denomination_id: 99999 }, { denomination_id: 91 },
    { interests: [99999] }, { personality_traits: [99999] }, { interests: [8, 8] }, { personalityTraits: [7, 7] },
    { user_id: 702 }, { profile_id: 802 }, { is_verified: true }, { role: "admin" }, { locationId: 51 },
    { occupation: "Free text" }, { photos: [] }, { unknown: "value" },
    { education: "master", education_level: "bachelor" }, { personality_traits: [7], personalityTraits: [41] },
  ])("rejects invalid references, privilege escalation and unknown input %j without writes", async (body) => {
    const before = await state();
    const response = await PUT(request({ bio: "Must not commit", ...body }));
    expect(response.status).toBe(422);
    expect((await response.json()).errors).toEqual(expect.any(Object));
    expect(await state()).toEqual(before);
  });

  it.each([{ min_age_preference: 41 }, { max_age_preference: 24 }])("checks one-sided bounds against persisted values %j", async (body) => {
    const before = await state();
    await expect(update(body)).rejects.toMatchObject({ status: 422, body: { errors: expect.any(Object) } });
    expect(await state()).toEqual(before);
  });

  it.each(["missing", "deleted"])("returns 404 for a %s own profile without activity", async (kind) => {
    await admin!.query(kind === "missing" ? "DELETE FROM profiles WHERE id=801" : "UPDATE profiles SET deleted_at='2026-01-01' WHERE id=801");
    const before = await state();
    const response = await PUT(request({ bio: "No profile" }));
    expect(response.status).toBe(404);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await state()).toEqual(before);
  });

  it.each(["101|wrong", "999|unknown"])("returns 401 for invalid token %s without writes", async (token) => {
    const before = await state();
    const response = await PUT(request({ bio: "Unauthenticated" }, token));
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toBe("Bearer");
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await response.json()).toEqual({ message: "Unauthenticated." });
    expect(await state()).toEqual(before);
  });

  it.each(["profile", "interest", "trait", "projection", "user activity", "token activity"])(
    "rolls back scalars, pivots and all activity when %s fails", async (failure) => {
      const target = { profile: "UPDATE ON profiles", interest: "INSERT ON interest_profile", trait: "INSERT ON personality_trait_profile",
        "user activity": "UPDATE ON users", "token activity": "UPDATE ON personal_access_tokens" };
      if (failure === "projection") await admin!.query(`CREATE TRIGGER fail_profile_update AFTER UPDATE ON profiles
        FOR EACH ROW UPDATE profile_photos SET path='../private' WHERE profile_id=NEW.id AND is_main=1`);
      else await admin!.query(`CREATE TRIGGER fail_profile_update BEFORE ${target[failure as keyof typeof target]}
        FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='synthetic profile failure'`);
      try {
        const before = await state();
        vi.spyOn(console, "error").mockImplementation(() => {});
        const response = await PUT(request({ bio: "Must roll back", interests: [71], personality_traits: [7] }));
        expect(response.status).toBe(503);
        expect(await response.json()).toEqual({ success: false, message: "Service temporarily unavailable" });
        expect(await state()).toEqual(before);
      } finally { await admin!.query("DROP TRIGGER fail_profile_update"); }
    },
  );

  it("serializes disjoint concurrent updates without overwriting omitted fields", async () => {
    for (let round = 0; round < 4; round++) {
      await Promise.all([
        update({ bio: `Concurrent bio ${round}`, interests: [71] }),
        update({ church_name: `Concurrent church ${round}`, personality_traits: [7] }, otherCredential),
      ]);
      const profile = await getOwnProfile(credential, now);
      expect(profile).toMatchObject({ bio: `Concurrent bio ${round}`, churchName: `Concurrent church ${round}`, interestCount: 1 });
      expect(profile.interests.map((row: { id: number }) => row.id)).toEqual([71]);
      expect(profile.personalityTraits!.map((row: { id: number }) => row.id)).toEqual([7]);
    }
  });

  it.each([
    { name: "scalar bio update", input: { bio: "Waiting updater bio" }, expectedBio: "Waiting updater bio" },
    { name: "no-op with the same updated_at", input: {}, expectedBio: "Committed while waiting" },
  ])("returns newly committed scalars and untouched relations after waiting on the account lock: $name", async ({ input, expectedBio }) => {
    const completedReads: string[] = [];
    let signalAccountLock!: () => void;
    const atAccountLock = new Promise<void>((resolve) => { signalAccountLock = resolve; });
    const write = storage.withWriteDatabase;
    const writeSpy = vi.spyOn(storage, "withWriteDatabase").mockImplementation((work, isolation) => write(async (db) => work({
      ...db,
      async all<Row extends Record<string, unknown>>(sql: string, params: storage.QueryValue[] = []) {
        if (sql === "SELECT 1 AS present FROM users WHERE id = ? LIMIT 1 FOR UPDATE") signalAccountLock();
        const result = await db.all<Row>(sql, params);
        completedReads.push(sql);
        return result;
      },
    }), isolation));
    let settled: Promise<unknown> | undefined;
    try {
      await admin!.beginTransaction();
      await rows("SELECT id FROM users WHERE id=501 FOR UPDATE");
      // Observe rejection immediately, including failures before the lock barrier.
      const pending = update(input).then(
        (profile) => ({ kind: "response" as const, profile }),
        (error: unknown) => ({ kind: "failure" as const, error }),
      );
      settled = pending;
      const first = await Promise.race([atAccountLock.then(() => ({ kind: "account lock" as const })), pending]);
      if (first.kind === "failure") throw first.error;
      if (first.kind !== "account lock") throw new Error("Profile update completed before reaching the account lock");
      expect(completedReads).toContain("SELECT 1 AS present FROM users WHERE id = ? LIMIT 1");
      expect(completedReads.some((sql) => sql.includes("FROM personal_access_tokens") && !sql.includes("FOR UPDATE"))).toBe(true);
      expect(writeSpy).toHaveBeenCalledWith(expect.any(Function), "READ COMMITTED");
      const time = "2026-01-02 03:04:05.987000";
      await admin!.execute("UPDATE profiles SET bio=?,updated_at=? WHERE id=801", ["Committed while waiting", time]);
      await admin!.query("DELETE FROM interest_profile WHERE profile_id=801");
      await admin!.execute("INSERT INTO interest_profile (profile_id,interest_id,created_at,updated_at) VALUES (801,71,?,?)", [time, time]);
      await admin!.query("DELETE FROM personality_trait_profile WHERE profile_id=801");
      await admin!.execute("INSERT INTO personality_trait_profile (profile_id,personality_trait_id,created_at,updated_at) VALUES (801,7,?,?)", [time, time]);
      await admin!.commit();

      const response = await pending;
      if (response.kind === "failure") throw response.error;
      expect(validate({ success: true, data: response.profile }), JSON.stringify(validate.errors)).toBe(true);
      expect(response.profile).toMatchObject({ id: 801, bio: expectedBio, updatedAt: "2026-01-02T03:04:05.987000Z", interestCount: 1 });
      expect(response.profile.interests.map((row: { id: number }) => row.id)).toEqual([71]);
      expect(response.profile.personalityTraits!.map((row: { id: number }) => row.id)).toEqual([7]);
    } finally {
      try { await admin!.rollback(); }
      finally { await settled; }
    }
  });

  it("serializes conflicting one-sided age updates and rejects the second invalid resulting range", async () => {
    for (let round = 0; round < 4; round++) {
      await admin!.query("UPDATE profiles SET min_age_preference=25,max_age_preference=40 WHERE id=801");
      const results = await Promise.allSettled([
        update({ min_age_preference: 35 }),
        update({ max_age_preference: 30 }, otherCredential),
      ]);
      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      const failed = results.filter((result) => result.status === "rejected");
      expect(failed).toHaveLength(1);
      expect((failed[0] as PromiseRejectedResult).reason).toMatchObject({ status: 422, body: { errors: expect.any(Object) } });
      const profile = await getOwnProfile(credential, now);
      expect([[35, 40], [25, 30]]).toContainEqual([profile.minAgePreference, profile.maxAgePreference]);
    }
  });
});
