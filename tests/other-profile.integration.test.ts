import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import references from "./fixtures/public-references.json";
import me from "./fixtures/auth-me.json";
import expectedMe from "./fixtures/auth-me.expected.json";
import { authSchema } from "./support/sanctum-schema";
import { apiValidator } from "./support/api-validator.mjs";
import schema from "../contracts/other-profile-response.schema.json";

vi.mock("server-only", () => ({}));

import { getOtherProfile, OtherProfileNotFoundError } from "@/server/other-profile";
import { GET } from "@/app/api/v1/profiles/[id]/route";
import { GET as ownGET } from "@/app/api/v1/profile/route";
import { GET as authGET } from "@/app/api/v1/auth/me/route";
import * as storage from "@/server/database";

const validate = apiValidator(schema);
const now = new Date("2026-01-02T03:04:05.987Z");
const secret = "synthetic-other-profile";
const credential = `101|${secret}`;
const tables = ["profiles", "profile_locations", "profile_photos", "interest_profile", "personality_trait_profile", "users", "personal_access_tokens"];
const expected = {
  ...expectedMe.profile, id: 802, firstName: "Bob", lastName: "Private", fullName: "Bob Private",
  gender: "male", genderLabel: "Homme", dateOfBirth: "1993-04-20T00:00:00.000000Z", age: 32,
  height: 180, bio: "Synthetic private bio", favoriteBibleVerse: "Private test verse",
  churchName: "Synthetic private church", lookingForGender: "female", lookingForGenderLabel: "Femme",
  photos: expectedMe.profile.photos.map((photo) => ({ ...photo, id: photo.id + 100 })),
  profileImage: "http://localhost:3000/profile-photos/main.jpg",
};
let directory: string;
let path: string;

function database<T>(work: (db: Database.Database) => T): T {
  const db = new Database(path, { fileMustExist: true });
  db.pragma("foreign_keys = ON");
  try { return work(db); } finally { db.close(); }
}

function state() {
  return database((db) => Object.fromEntries(tables.map((table) => [table, db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all()])));
}

function request(id = "802", authorization: string | undefined = `Bearer ${credential}`, query = "") {
  return new Request(`http://localhost:3000/api/v1/profiles/${encodeURIComponent(id)}${query}`, {
    headers: authorization === undefined ? {} : { Authorization: authorization },
  });
}

function get(id = "802", authorization: string | undefined = `Bearer ${credential}`, query = "") {
  return GET(request(id, authorization, query), { params: Promise.resolve({ id }) });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  directory = mkdtempSync(join(tmpdir(), "ndolo-other-profile-"));
  path = join(directory, "profile.sqlite");
  for (const [key, value] of Object.entries({ DB_CONNECTION: "sqlite", DB_DATABASE: path,
    DB_FOREIGN_KEYS: "true", APP_URL: "http://localhost:3000" })) vi.stubEnv(key, value);
  for (const key of ["DB_URL", "PUBLIC_STORAGE_URL", "SANCTUM_TOKEN_PREFIX"]) vi.stubEnv(key, undefined);
  const db = new Database(path);
  try {
    db.exec("BEGIN");
    db.exec("CREATE TABLE professions (id INTEGER PRIMARY KEY,name TEXT NOT NULL UNIQUE)");
    db.exec("INSERT INTO professions (id,name) VALUES (42,'Architecte')");
    for (const sql of [...references.schema, ...authSchema.schema, ...me.sqliteSchema, ...references.data, ...me.data]) db.exec(sql);
    db.exec(`INSERT INTO personality_trait_profile (profile_id,personality_trait_id) VALUES (801,41),(802,7);
      INSERT INTO profile_photos (id,profile_id,path,thumbnail_path,is_main,\`order\`,created_at,updated_at)
        SELECT id+100,802,path,thumbnail_path,is_main,\`order\`,created_at,updated_at FROM profile_photos WHERE profile_id=801;
      INSERT INTO interest_profile (id,profile_id,interest_id,created_at,updated_at)
        SELECT id+2,802,interest_id,created_at,updated_at FROM interest_profile WHERE profile_id=801`);
    for (const [id, owner, token] of [[101, 501, secret], [102, 702, `${secret}-target`]] as const) {
      db.prepare(`INSERT INTO personal_access_tokens (id,tokenable_type,tokenable_id,name,token,abilities,created_at)
        VALUES (?,?,?,'auth_token',?,'["*"]','2026-01-01 00:00:00')`)
        .run(id, "Modules\\Core\\Models\\User", owner, createHash("sha256").update(token).digest("hex"));
    }
    db.exec("COMMIT");
  } finally { db.close(); }
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

describe("other profile consultation on isolated SQLite", () => {
  it("returns the exact full source DTO by profile ID, including coordinates even when precise is false", async () => {
    const before = state();
    expect(await getOtherProfile(credential, "802", now)).toEqual(expected);
    const response = await get();
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    const body = await response.json();
    expect(body).toEqual({ success: true, data: expected });
    expect(validate(body), JSON.stringify(validate.errors)).toBe(true);
    expect(body.data).not.toHaveProperty("personalityTraits");
    expect(JSON.stringify(body)).not.toMatch(/SYNTHETIC_|synthetic-other-profile|syntheticsecret|bob@example|user_id|password/);
    const after = state();
    for (const table of tables.filter((name) => !["users", "personal_access_tokens"].includes(name))) expect(after[table]).toEqual(before[table]);
    expect(after.users).toEqual(before.users.map((row) => {
      const user = row as Record<string, unknown>;
      return user.id === 501 ? { ...user, last_seen_at: "2026-01-02 03:04:05.987000" } : user;
    }));
    expect(after.personal_access_tokens).toEqual(before.personal_access_tokens.map((row) => {
      const token = row as Record<string, unknown>;
      return token.id === 101 ? { ...token, last_used_at: "2026-01-02 03:04:05.987000", updated_at: "2026-01-02 03:04:05.987000" } : token;
    }));
    await expect(getOtherProfile(credential, "702", now)).rejects.toBeInstanceOf(OtherProfileNotFoundError);
  });

  it("keeps self consultation distinct from unchanged private GET and auth/me DTOs", async () => {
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

  it("preserves nullable fields, empty collections and the source display fallback rather than the private raw label", async () => {
    database((db) => db.exec(`DELETE FROM profile_photos WHERE profile_id=802; DELETE FROM interest_profile WHERE profile_id=802;
      UPDATE profiles SET gender=NULL,marital_status=NULL,marriage_intention=NULL,height=NULL,bio=NULL,
      favorite_bible_verse=NULL,denomination_id=NULL,faith_level=NULL,church_name=NULL,profile_location_id=NULL,
      profession_id=NULL,education_level=NULL,looking_for_gender=NULL,min_age_preference=NULL,max_age_preference=NULL,
      relationship_goals=NULL,location_precise=NULL,created_at=NULL,updated_at=NULL,location_display='Private raw label' WHERE id=802`));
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
    database((db) => db.exec("UPDATE profiles SET profile_location_id=NULL,location_display='Private raw label' WHERE id=801"));
    const headers = { Authorization: `Bearer ${credential}` };
    expect((await (await ownGET(new Request("http://localhost:3000/api/v1/profile", { headers }))).json()).data.locationDisplay).toBe("Private raw label");
    expect((await (await authGET(new Request("http://localhost:3000/api/v1/auth/me", { headers }))).json()).data.profile.locationDisplay).toBe("Private raw label");
  });

  it.each(["inactive target", "minor target", "inactive viewer", "minor viewer", "viewer without profile", "orphan target"])(
    "continues to allow authenticated consultation: %s", async (kind) => {
      database((db) => db.exec({
        "inactive target": "UPDATE profiles SET is_active=0 WHERE id=802",
        "minor target": "UPDATE profiles SET date_of_birth='2010-04-20' WHERE id=802",
        "inactive viewer": "UPDATE profiles SET is_active=0 WHERE id=801",
        "minor viewer": "UPDATE profiles SET date_of_birth='2010-04-20' WHERE id=801",
        "viewer without profile": "DELETE FROM profiles WHERE id=801",
        "orphan target": "UPDATE profiles SET user_id=NULL WHERE id=802",
      }[kind]!));
      const response = await get();
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ success: true, data: { ...expected,
        ...(kind === "inactive target" ? { isActive: false } : {}),
        ...(kind === "minor target" ? { dateOfBirth: "2010-04-20T00:00:00.000000Z", age: 15 } : {}),
      } });
    },
  );

  it("ignores privileged/filter query parameters and normalizes leading zero decimal IDs", async () => {
    const response = await get("000802", `Bearer ${credential}`, "?user_id=501&profile_id=801&is_active=1&min_age=18&include=personalityTraits&blocked=true");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true, data: expected });
    vi.stubEnv("PUBLIC_STORAGE_URL", "https://media.example.invalid/public");
    const data = await getOtherProfile(credential, "802", now);
    expect(data.profileImage).toBe(expected.profileImage);
    expect(data.photos[0].url).toBe("https://media.example.invalid/public/profile-photos/main.jpg");
  });

  it.each(["0", "000", "-802", "+802", "802.0", "8e2", " 802", "802 ", "802\n", "802x", "", "702", "999999", "9007199254740993", "9223372036854775807", "9223372036854775808", "18446744073709551616"])(
    "returns generic 404 without any writes for absent/invalid/out-of-range ID %j", async (id) => {
      const before = state();
      const response = await get(id);
      expect(response.status).toBe(404);
      expect(response.headers.get("Cache-Control")).toBe("private, no-store");
      expect(await response.json()).toEqual({ success: false, message: "Profil introuvable" });
      expect(state()).toEqual(before);
    },
  );

  it("passes an in-range decimal above Number precision to SQLite without rounding", async () => {
    const write = storage.withWriteDatabase;
    const bindings: storage.QueryValue[][] = [];
    vi.spyOn(storage, "withWriteDatabase").mockImplementation((work, isolation) => write(async (db) => work({
      ...db,
      async all<Row extends Record<string, unknown>>(sql: string, params: storage.QueryValue[] = []) {
        if (/\bFROM\s+profiles\b/i.test(sql)) bindings.push(params);
        return db.all<Row>(sql, params);
      },
    }), isolation));
    const before = state();
    expect((await get("0009007199254740993")).status).toBe(404);
    expect(bindings.some((params) => params.includes(BigInt("9007199254740993")))).toBe(true);
    expect(state()).toEqual(before);
  });

  it("returns generic 503 for an existing exact BIGINT profile beyond the numeric DTO cap, not its rounded neighbor", async () => {
    const id = "9007199254740993";
    const neighbor = "9007199254740992";
    const columns = "last_name,gender,marital_status,marriage_intention,date_of_birth,height,bio,favorite_bible_verse,denomination_id,faith_level,church_name,profile_location_id,location_display,location_precise,profession_id,education_level,looking_for_gender,min_age_preference,max_age_preference,relationship_goals,is_active,is_verified,created_at,updated_at,deleted_at";
    database((db) => {
      const insert = db.prepare(`INSERT INTO profiles (id,user_id,first_name,${columns})
        SELECT ?,NULL,?,${columns} FROM profiles WHERE id=802`);
      insert.run(BigInt(neighbor), "Rounded neighbor");
      insert.run(BigInt(id), "Exact BIGINT target");
      db.prepare("UPDATE profile_photos SET profile_id=? WHERE profile_id=802").run(BigInt(id));
      db.prepare("UPDATE interest_profile SET profile_id=? WHERE profile_id=802").run(BigInt(id));
      expect(db.prepare("SELECT CAST(id AS TEXT) AS id,first_name FROM profiles WHERE id IN (?,?) ORDER BY id")
        .all(BigInt(neighbor), BigInt(id))).toEqual([
        { id: neighbor, first_name: "Rounded neighbor" }, { id, first_name: "Exact BIGINT target" },
      ]);
    });
    // Residual PHP parity limit: lookup is exact, but existing Next DTO IDs must be safe JSON numbers.
    const snapshot = () => database((db) => Object.fromEntries(tables.map((table) => [table,
      db.prepare(`SELECT * FROM ${table} ORDER BY 1`).safeIntegers(true).all(),
    ])));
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
    const before = snapshot();
    const response = await get(id);
    expect(response.status).toBe(503);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await response.json()).toEqual({ success: false, message: "Service temporarily unavailable" });
    expect(bindings.some((params) => params.includes(BigInt(id)))).toBe(true);
    expect(bindings.some((params) => params.includes(BigInt(neighbor)))).toBe(false);
    expect(snapshot()).toEqual(before);
  });

  it.each(["missing", "soft deleted"])("returns 404 for a %s target without activity", async (kind) => {
    database((db) => db.exec(kind === "missing" ? "DELETE FROM profiles WHERE id=802" : "UPDATE profiles SET deleted_at='2026-01-01' WHERE id=802"));
    const before = state();
    expect((await get()).status).toBe(404);
    await expect(getOtherProfile(credential, "802", now)).rejects.toBeInstanceOf(OtherProfileNotFoundError);
    expect(state()).toEqual(before);
  });

  it.each(["", "Basic abc", "Bearer", "Bearer 101|wrong", "Bearer 999|unknown", `Bearer ${credential}, Bearer duplicate`])(
    "authenticates before target lookup for %j", async (authorization) => {
      const read = storage.withWriteDatabase;
      const targetReads: string[] = [];
      vi.spyOn(storage, "withWriteDatabase").mockImplementation((work, isolation) => read(async (db) => work({
        ...db,
        async all<Row extends Record<string, unknown>>(sql: string, params: storage.QueryValue[] = []) {
          if (/\bFROM\s+profiles\b/i.test(sql)) targetReads.push(sql);
          return db.all<Row>(sql, params);
        },
      }), isolation));
      const before = state();
      const response = await get("not-an-id", authorization);
      expect(response.status).toBe(401);
      expect(response.headers.get("WWW-Authenticate")).toBe("Bearer");
      expect(response.headers.get("Cache-Control")).toBe("private, no-store");
      expect(await response.json()).toEqual({ message: "Unauthenticated." });
      expect(targetReads).toEqual([]);
      expect(state()).toEqual(before);
    },
  );

  it("rejects missing, expired and revoked Bearer credentials without activity", async () => {
    expect((await GET(new Request("http://localhost:3000/api/v1/profiles/802"), { params: Promise.resolve({ id: "802" }) })).status).toBe(401);
    database((db) => db.exec("UPDATE personal_access_tokens SET expires_at='2025-01-01' WHERE id=101"));
    const before = state();
    expect((await get()).status).toBe(401);
    expect(state()).toEqual(before);
    database((db) => db.exec("DELETE FROM personal_access_tokens WHERE id=101"));
    const revoked = state();
    expect((await get()).status).toBe(401);
    expect(state()).toEqual(revoked);
  });

  it.each(["birth", "enum", "media", "user activity", "token activity"])("returns generic 503 and rolls back all activity on %s failure", async (kind) => {
    database((db) => {
      if (kind === "birth") db.exec("UPDATE profiles SET date_of_birth='2099-01-01' WHERE id=802");
      if (kind === "enum") db.exec("UPDATE profiles SET faith_level='corrupt' WHERE id=802");
      if (kind === "media") db.exec("UPDATE profile_photos SET path='../private' WHERE id=9102");
      if (kind === "user activity") db.exec("CREATE TRIGGER fail_activity BEFORE UPDATE OF last_seen_at ON users BEGIN SELECT RAISE(ABORT,'synthetic SQL failure'); END");
      if (kind === "token activity") db.exec("CREATE TRIGGER fail_activity BEFORE UPDATE OF last_used_at ON personal_access_tokens BEGIN SELECT RAISE(ABORT,'synthetic SQL failure'); END");
    });
    const before = state();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const response = await get();
    expect(response.status).toBe(503);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await response.json()).toEqual({ success: false, message: "Service temporarily unavailable" });
    expect(state()).toEqual(before);
  });
});
