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
import expectedMe from "../fixtures/auth-me.expected.json";
import { apiValidator } from "../support/api-validator.mjs";
import schema from "../../contracts/other-profile-response.schema.json";

vi.mock("server-only", () => ({}));

import { getOtherProfile, OtherProfileNotFoundError } from "@/server/other-profile";
import { GET } from "@/app/api/v1/profiles/[id]/route";
import { GET as ownGET } from "@/app/api/v1/profile/route";
import { GET as authGET } from "@/app/api/v1/auth/me/route";
import * as storage from "@/server/database";

const databaseName = `ndolo_next_test_${process.pid}_${randomBytes(6).toString("hex")}`;
const validate = apiValidator(schema);
const now = new Date("2026-01-02T03:04:05.987Z");
const secret = "synthetic-other-profile";
const credential = `101|${secret}`;
const tables = ["auth_social_identities", "auth_social_challenges", "auth_account_deletions", "auth_password_mail", "auth_password_resets",
  "profile_photo_cleanup", "profile_photo_operations", "auth_session_access_tokens", "auth_refresh_sessions",
  "auth_registration_operations", "auth_phone_challenges", "auth_login_attempts", "personality_trait_profile",
  "profile_photos", "interest_profile", "settings", "denomination_practices", "churches", "profiles", "profile_locations",
  "church_practices", "denominations", "interests", "personality_traits", "professions", "personal_access_tokens", "users"];
const expected = {
  ...expectedMe.profile, id: 802, firstName: "Bob", lastName: "Private", fullName: "Bob Private",
  gender: "male", genderLabel: "Homme", dateOfBirth: "1993-04-20T00:00:00.000000Z", age: 32,
  height: 180, bio: "Synthetic private bio", favoriteBibleVerse: "Private test verse",
  churchName: "Synthetic private church", lookingForGender: "female", lookingForGenderLabel: "Femme",
  photos: expectedMe.profile.photos.map((photo) => ({ ...photo, id: photo.id + 100 })),
  profileImage: "http://localhost:3000/profile-photos/main.jpg",
};
let admin: Connection | undefined;
let created = false;

async function rows(sql: string, parameters: (string | number)[] = []) {
  return (await admin!.execute<RowDataPacket[]>(sql, parameters))[0];
}

async function state() {
  const result: Record<string, RowDataPacket[]> = {};
  for (const table of ["profiles", "profile_locations", "profile_photos", "interest_profile", "personality_trait_profile", "users", "personal_access_tokens"]) {
    result[table] = await rows(`SELECT * FROM \`${table}\` ORDER BY 1`);
  }
  return result;
}

function get(id = "802", authorization = `Bearer ${credential}`, query = "") {
  return GET(new Request(`http://localhost:3000/api/v1/profiles/${encodeURIComponent(id)}${query}`, {
    headers: { Authorization: authorization },
  }), { params: Promise.resolve({ id }) });
}

beforeAll(async () => {
  const config = mysqlConfig();
  if (!["127.0.0.1", "localhost", "::1"].includes(config.host) || config.database !== "ndolo_next_recipe") {
    throw new Error("MySQL other-profile tests require the dedicated local recipe configuration");
  }
  admin = await createConnection({ ...config, database: undefined, connectTimeout: 5000 });
  await admin.query(`CREATE DATABASE \`${databaseName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`);
  created = true;
  await admin.query(`USE \`${databaseName}\``);
  await admin.query("SET SESSION time_zone = '+00:00'");
  for (const sql of [...migration001, ...migration002, ...migration003, ...migration004, ...migration005,
    ...migration006, ...migration007, ...migration008, ...migration009, ...migration010, ...migration011, ...migration012]) await admin.query(sql);
});

afterAll(async () => {
  if (!admin) return;
  try { if (created) await admin.query(`DROP DATABASE \`${databaseName}\``); }
  finally { await admin.end(); }
});

beforeEach(async () => {
  if (!created) return;
  for (const table of ["message_events", "messages", "matching_events", "user_matches"]) await admin!.query(`DELETE FROM ${table}`);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  for (const [key, value] of Object.entries({ DB_CONNECTION: "mysql", DB_DATABASE: databaseName,
    APP_URL: "http://localhost:3000" })) vi.stubEnv(key, value);
  for (const key of ["DB_URL", "PUBLIC_STORAGE_URL", "SANCTUM_TOKEN_PREFIX"]) vi.stubEnv(key, undefined);
  // Only this file's guarded, randomly named database is reset.
  for (const table of tables) await admin!.query(`DELETE FROM \`${table}\``);
  await admin!.query("INSERT INTO professions (id,name) VALUES (42,'Architecte')");
  for (const sql of [...references.data, ...me.data]) await admin!.query(sql);
  await admin!.query("INSERT INTO personality_trait_profile (profile_id,personality_trait_id) VALUES (801,41),(802,7)");
  await admin!.query(`INSERT INTO profile_photos (id,profile_id,path,thumbnail_path,is_main,\`order\`,created_at,updated_at)
    SELECT id+100,802,path,thumbnail_path,is_main,\`order\`,created_at,updated_at FROM profile_photos WHERE profile_id=801`);
  await admin!.query(`INSERT INTO interest_profile (id,profile_id,interest_id,created_at,updated_at)
    SELECT id+2,802,interest_id,created_at,updated_at FROM interest_profile WHERE profile_id=801`);
  for (const [id, owner, token] of [[101, 501, secret], [102, 702, `${secret}-target`]] as const) {
    await admin!.execute(`INSERT INTO personal_access_tokens (id,tokenable_type,tokenable_id,name,token,abilities,created_at)
      VALUES (?,?,?,'auth_token',?,'["*"]','2026-01-01 00:00:00')`,
    [id, "Modules\\Core\\Models\\User", owner, createHash("sha256").update(token).digest("hex")]);
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("other profile consultation on isolated MariaDB/MySQL", () => {
  it("returns the exact full source DTO and changes only the actor account/token activity", async () => {
    const before = await state();
    expect(await getOtherProfile(credential, "802", now)).toEqual(expected);
    const response = await get();
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    const body = await response.json();
    expect(body).toEqual({ success: true, data: expected });
    expect(validate(body), JSON.stringify(validate.errors)).toBe(true);
    expect(body.data).not.toHaveProperty("personalityTraits");
    expect(JSON.stringify(body)).not.toMatch(/SYNTHETIC_|synthetic-other-profile|syntheticsecret|bob@example|user_id|password/);
    const after = await state();
    for (const table of Object.keys(before).filter((name) => !["users", "personal_access_tokens"].includes(name))) expect(after[table]).toEqual(before[table]);
    expect(after.users).toEqual(before.users.map((user) => Number(user.id) === 501
      ? { ...user, last_seen_at: "2026-01-02 03:04:05.987000" } : user));
    expect(after.personal_access_tokens).toEqual(before.personal_access_tokens.map((token) => Number(token.id) === 101
      ? { ...token, last_used_at: "2026-01-02 03:04:05.987000", updated_at: "2026-01-02 03:04:05.987000" } : token));
    await expect(getOtherProfile(credential, "702", now)).rejects.toBeInstanceOf(OtherProfileNotFoundError);
  });

  it("keeps self consultation in the other shape and leaves private GET/auth DTOs unchanged", async () => {
    const headers = { Authorization: `Bearer ${credential}` };
    const ownBefore = await (await ownGET(new Request("http://localhost:3000/api/v1/profile", { headers }))).json();
    const authBefore = await (await authGET(new Request("http://localhost:3000/api/v1/auth/me", { headers }))).json();
    expect(authBefore).toEqual({ success: true, data: expectedMe });
    expect(ownBefore.data.personalityTraits).toHaveLength(1);
    expect(await (await get("801")).json()).toEqual({ success: true, data: {
      ...expectedMe.profile, profileImage: "http://localhost:3000/profile-photos/main.jpg",
    } });
    expect(await (await ownGET(new Request("http://localhost:3000/api/v1/profile", { headers }))).json()).toEqual(ownBefore);
    expect(await (await authGET(new Request("http://localhost:3000/api/v1/auth/me", { headers }))).json()).toEqual(authBefore);
  });

  it("preserves nulls/empty collections and does not expose the private raw location fallback", async () => {
    await admin!.query("DELETE FROM profile_photos WHERE profile_id=802");
    await admin!.query("DELETE FROM interest_profile WHERE profile_id=802");
    await admin!.query(`UPDATE profiles SET gender=NULL,marital_status=NULL,marriage_intention=NULL,height=NULL,bio=NULL,
      favorite_bible_verse=NULL,denomination_id=NULL,faith_level=NULL,church_name=NULL,profile_location_id=NULL,
      profession_id=NULL,education_level=NULL,looking_for_gender=NULL,min_age_preference=NULL,max_age_preference=NULL,
      relationship_goals=NULL,location_precise=NULL,created_at=NULL,updated_at=NULL,location_display='Private raw label' WHERE id=802`);
    const response = await get();
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toEqual({ success: true, data: { ...expected,
      gender: null, genderLabel: null, maritalStatus: null, maritalStatusLabel: null,
      marriageIntention: null, marriageIntentionLabel: null, height: null, bio: null, favoriteBibleVerse: null,
      denomination: null, faithLevel: null, faithLevelLabel: null, churchName: null, location: null,
      locationDisplay: "Non sp\u00e9cifi\u00e9e", profession: null, educationLevel: null, educationLevelLabel: null,
      lookingForGender: null, lookingForGenderLabel: null, minAgePreference: null, maxAgePreference: null,
      relationshipGoals: null, photos: [], photoCount: 0, interests: [], interestCount: 0,
      profileImage: null, createdAt: null, updatedAt: null,
    } });
    expect(validate(body), JSON.stringify(validate.errors)).toBe(true);
    await admin!.query("UPDATE profiles SET profile_location_id=NULL,location_display='Private raw label' WHERE id=801");
    const headers = { Authorization: `Bearer ${credential}` };
    expect((await (await ownGET(new Request("http://localhost:3000/api/v1/profile", { headers }))).json()).data.locationDisplay).toBe("Private raw label");
    expect((await (await authGET(new Request("http://localhost:3000/api/v1/auth/me", { headers }))).json()).data.profile.locationDisplay).toBe("Private raw label");
  });

  it.each(["inactive target", "minor target", "inactive viewer", "minor viewer", "viewer without profile", "orphan target"])(
    "allows legacy authenticated consultation: %s", async (kind) => {
      await admin!.query({
        "inactive target": "UPDATE profiles SET is_active=0 WHERE id=802",
        "minor target": "UPDATE profiles SET date_of_birth='2010-04-20' WHERE id=802",
        "inactive viewer": "UPDATE profiles SET is_active=0 WHERE id=801",
        "minor viewer": "UPDATE profiles SET date_of_birth='2010-04-20' WHERE id=801",
        "viewer without profile": "DELETE FROM profiles WHERE id=801",
        "orphan target": "UPDATE profiles SET user_id=NULL WHERE id=802",
      }[kind]!);
      const response = await get();
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ success: true, data: { ...expected,
        ...(kind === "inactive target" ? { isActive: false } : {}),
        ...(kind === "minor target" ? { dateOfBirth: "2010-04-20T00:00:00.000000Z", age: 15 } : {}),
      } });
    },
  );

  it("normalizes leading zeros, ignores query filters and keeps photo origins separate", async () => {
    const response = await get("000802", `Bearer ${credential}`, "?user_id=501&profile_id=801&is_active=1&min_age=18&include=personalityTraits&blocked=true");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true, data: expected });
    vi.stubEnv("PUBLIC_STORAGE_URL", "https://media.example.invalid/public");
    const data = await getOtherProfile(credential, "802", now);
    expect(data.profileImage).toBe(expected.profileImage);
    expect(data.photos[0].url).toBe("https://media.example.invalid/public/profile-photos/main.jpg");
  });

  it.each(["0", "000", "-802", "+802", "802.0", "8e2", " 802", "802 ", "802\n", "802x", "", "702", "999999", "9007199254740993", "18446744073709551615", "18446744073709551616"])(
    "returns generic 404 without activity for absent/invalid/out-of-range ID %j", async (id) => {
      const before = await state();
      const response = await get(id);
      expect(response.status).toBe(404);
      expect(response.headers.get("Cache-Control")).toBe("private, no-store");
      expect(await response.json()).toEqual({ success: false, message: "Profil introuvable" });
      expect(await state()).toEqual(before);
    },
  );

  it("passes the exact unsigned BIGINT upper bound to MySQL as a normalized decimal string", async () => {
    const write = storage.withWriteDatabase;
    const bindings: storage.QueryValue[][] = [];
    vi.spyOn(storage, "withWriteDatabase").mockImplementation((work, isolation) => write(async (db) => work({
      ...db,
      async all<Row extends Record<string, unknown>>(sql: string, params: storage.QueryValue[] = []) {
        if (/\bFROM\s+profiles\b/i.test(sql)) bindings.push(params);
        return db.all<Row>(sql, params);
      },
    }), isolation));
    const before = await state();
    expect((await get("00018446744073709551615")).status).toBe(404);
    expect(bindings.some((params) => params.includes("18446744073709551615"))).toBe(true);
    expect(await state()).toEqual(before);
  });

  it("returns generic 503 for an existing exact BIGINT profile beyond the numeric DTO cap, not its rounded neighbor", async () => {
    const id = "9007199254740993";
    const neighbor = "9007199254740992";
    const columns = "last_name,gender,marital_status,marriage_intention,date_of_birth,height,bio,favorite_bible_verse,denomination_id,faith_level,church_name,profile_location_id,location_display,location_precise,profession_id,education_level,looking_for_gender,min_age_preference,max_age_preference,relationship_goals,is_active,is_verified,created_at,updated_at,deleted_at";
    for (const [key, name] of [[neighbor, "Rounded neighbor"], [id, "Exact BIGINT target"]]) {
      await admin!.execute(`INSERT INTO profiles (id,user_id,first_name,${columns})
        SELECT ?,NULL,?,${columns} FROM profiles WHERE id=802`, [key, name]);
    }
    await admin!.execute("UPDATE profile_photos SET profile_id=? WHERE profile_id=802", [id]);
    await admin!.execute("UPDATE interest_profile SET profile_id=? WHERE profile_id=802", [id]);
    expect(await rows("SELECT CAST(id AS CHAR) AS id,first_name FROM profiles WHERE id IN (?,?) ORDER BY id", [neighbor, id]))
      .toEqual([{ id: neighbor, first_name: "Rounded neighbor" }, { id, first_name: "Exact BIGINT target" }]);
    // Residual PHP parity limit: exact BIGINT lookup does not widen existing numeric Next DTO IDs.
    const snapshot = async () => ({ ...await state(), exactIds: await rows("SELECT CAST(id AS CHAR) AS id FROM profiles ORDER BY id") });
    const write = storage.withWriteDatabase;
    const bindings: storage.QueryValue[][] = [];
    vi.spyOn(storage, "withWriteDatabase").mockImplementation((work, isolation) => write(async (db) => work({
      ...db,
      async all<Row extends Record<string, unknown>>(sql: string, params: storage.QueryValue[] = []) {
        if (/\bFROM\s+profiles\b/i.test(sql)) bindings.push(params);
        return db.all<Row>(sql, params);
      },
    }), isolation));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const before = await snapshot();
    const response = await get(id);
    expect(response.status).toBe(503);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await response.json()).toEqual({ success: false, message: "Service temporarily unavailable" });
    expect(bindings.some((params) => params.includes(id))).toBe(true);
    expect(bindings.some((params) => params.includes(neighbor))).toBe(false);
    expect(await snapshot()).toEqual(before);
  });

  it.each(["missing", "soft deleted"])("returns 404 for a %s target without activity", async (kind) => {
    await admin!.query(kind === "missing" ? "DELETE FROM profiles WHERE id=802" : "UPDATE profiles SET deleted_at='2026-01-01' WHERE id=802");
    const before = await state();
    expect((await get()).status).toBe(404);
    await expect(getOtherProfile(credential, "802", now)).rejects.toBeInstanceOf(OtherProfileNotFoundError);
    expect(await state()).toEqual(before);
  });

  it.each(["", "Basic abc", "Bearer", "Bearer 101|wrong", "Bearer 999|unknown", `Bearer ${credential}, Bearer duplicate`])(
    "returns 401 before target lookup for %j", async (authorization) => {
      const write = storage.withWriteDatabase;
      const targetReads: string[] = [];
      vi.spyOn(storage, "withWriteDatabase").mockImplementation((work, isolation) => write(async (db) => work({
        ...db,
        async all<Row extends Record<string, unknown>>(sql: string, params: storage.QueryValue[] = []) {
          if (/\bFROM\s+profiles\b/i.test(sql)) targetReads.push(sql);
          return db.all<Row>(sql, params);
        },
      }), isolation));
      const before = await state();
      const response = await get("not-an-id", authorization);
      expect(response.status).toBe(401);
      expect(response.headers.get("WWW-Authenticate")).toBe("Bearer");
      expect(response.headers.get("Cache-Control")).toBe("private, no-store");
      expect(await response.json()).toEqual({ message: "Unauthenticated." });
      expect(targetReads).toEqual([]);
      expect(await state()).toEqual(before);
    },
  );

  it("rejects missing, expired and revoked credentials without activity", async () => {
    expect((await GET(new Request("http://localhost:3000/api/v1/profiles/802"), { params: Promise.resolve({ id: "802" }) })).status).toBe(401);
    await admin!.query("UPDATE personal_access_tokens SET expires_at='2025-01-01' WHERE id=101");
    const before = await state();
    expect((await get()).status).toBe(401);
    expect(await state()).toEqual(before);
    await admin!.query("DELETE FROM personal_access_tokens WHERE id=101");
    const revoked = await state();
    expect((await get()).status).toBe(401);
    expect(await state()).toEqual(revoked);
  });

  it.each(["birth", "enum", "media", "user activity", "token activity"])("returns generic 503 and rolls back activity on %s failure", async (kind) => {
    if (kind === "birth") await admin!.query("UPDATE profiles SET date_of_birth='2099-01-01' WHERE id=802");
    if (kind === "enum") await admin!.query("UPDATE profiles SET faith_level='corrupt' WHERE id=802");
    if (kind === "media") await admin!.query("UPDATE profile_photos SET path='../private' WHERE id=9102");
    const activity = kind === "user activity" || kind === "token activity";
    if (activity) await admin!.query(`CREATE TRIGGER fail_activity BEFORE UPDATE ON ${kind === "user activity" ? "users" : "personal_access_tokens"}
      FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='synthetic SQL failure'`);
    try {
      const before = await state();
      vi.spyOn(console, "error").mockImplementation(() => {});
      const response = await get();
      expect(response.status).toBe(503);
      expect(response.headers.get("Cache-Control")).toBe("private, no-store");
      expect(await response.json()).toEqual({ success: false, message: "Service temporarily unavailable" });
      expect(await state()).toEqual(before);
    } finally { if (activity) await admin!.query("DROP TRIGGER fail_activity"); }
  });

  it("rechecks the fresh clock after waiting for the actor lock instead of accepting an expired token", async () => {
    await admin!.query("UPDATE personal_access_tokens SET expires_at='2026-01-02 03:04:06.987000' WHERE id=101");
    const before = await state();
    let signalLock!: () => void;
    const atLock = new Promise<void>((resolve) => { signalLock = resolve; });
    const write = storage.withWriteDatabase;
    vi.spyOn(storage, "withWriteDatabase").mockImplementation((work, isolation) => write(async (db) => work({
      ...db,
      async all<Row extends Record<string, unknown>>(sql: string, params: storage.QueryValue[] = []) {
        if (/\bFROM\s+users\b/i.test(sql) && /FOR UPDATE/i.test(sql)) signalLock();
        return db.all<Row>(sql, params);
      },
    }), isolation));
    let settled: Promise<unknown> | undefined;
    try {
      await admin!.beginTransaction();
      await rows("SELECT id FROM users WHERE id=501 FOR UPDATE");
      const pending = get().then(
        (response) => ({ kind: "response" as const, response }),
        (error: unknown) => ({ kind: "failure" as const, error }),
      );
      settled = pending;
      const first = await Promise.race([atLock.then(() => ({ kind: "lock" as const })), pending]);
      if (first.kind === "failure") throw first.error;
      expect(first.kind).toBe("lock");
      vi.setSystemTime(new Date("2026-01-02T03:04:07.987Z"));
      await admin!.commit();
      const result = await pending;
      if (result.kind === "failure") throw result.error;
      expect(result.response.status).toBe(401);
      expect(await result.response.json()).toEqual({ message: "Unauthenticated." });
      expect(await state()).toEqual(before);
    } finally {
      try { await admin!.rollback(); }
      finally { await settled; }
    }
  });
});
