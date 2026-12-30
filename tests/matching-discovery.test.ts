import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { QueryValue, WriteDatabase } from "@/server/database";

vi.mock("server-only", () => ({}));
import { getDiscovery } from "@/server/matching-discovery";
import { UnauthenticatedError } from "@/server/auth/errors";
import * as storage from "@/server/database";

const now = new Date("2024-02-29T23:59:59.123Z");
const credential = "101|synthetic-discovery";
let db: Database.Database;
let database: WriteDatabase;

beforeEach(() => {
  vi.stubEnv("APP_URL", "https://app.example.invalid/root/");
  vi.stubEnv("PUBLIC_STORAGE_URL", "https://cdn.example.invalid/public");
  db = new Database(":memory:");
  // Independent schema and synthetic records: no shared profile/expected DTO fixtures.
  db.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY, last_seen_at TEXT);
    CREATE TABLE personal_access_tokens (id INTEGER PRIMARY KEY, name TEXT, tokenable_type TEXT,
      tokenable_id INTEGER, token TEXT, abilities TEXT, created_at TEXT, expires_at TEXT, last_used_at TEXT, updated_at TEXT);
    CREATE TABLE profiles (id INTEGER PRIMARY KEY, user_id INTEGER, first_name TEXT DEFAULT 'Synthetic',
      last_name TEXT DEFAULT 'Candidate', gender TEXT, looking_for_gender TEXT, date_of_birth TEXT DEFAULT '1990-01-01',
      min_age_preference INTEGER, max_age_preference INTEGER, deleted_at TEXT, is_active INTEGER DEFAULT 1,
      is_verified INTEGER DEFAULT 0, denomination_id INTEGER, faith_level TEXT, relationship_goals TEXT,
      education_level TEXT, marital_status TEXT, marriage_intention TEXT, profile_location_id INTEGER,
      profession_id INTEGER, height INTEGER, bio TEXT, favorite_bible_verse TEXT,
      church_name TEXT, location_precise TEXT, created_at TEXT, updated_at TEXT);
    CREATE TABLE user_matches (id INTEGER PRIMARY KEY, profile_id INTEGER, matched_profile_id INTEGER, status TEXT, deleted_at TEXT);
    CREATE TABLE denominations (id INTEGER PRIMARY KEY, name TEXT, deleted_at TEXT);
    CREATE TABLE professions (id INTEGER PRIMARY KEY, name TEXT);
    CREATE TABLE profile_locations (id INTEGER PRIMARY KEY, city TEXT, state TEXT, country TEXT, latitude TEXT, longitude TEXT);
    CREATE TABLE profile_photos (id INTEGER PRIMARY KEY, profile_id INTEGER, path TEXT, is_main INTEGER, \`order\` INTEGER, thumbnail_path TEXT, created_at TEXT);
    CREATE TABLE interests (id INTEGER PRIMARY KEY, name TEXT);
    CREATE TABLE interest_profile (profile_id INTEGER, interest_id INTEGER);
    CREATE TABLE personality_traits (id INTEGER PRIMARY KEY);
    CREATE TABLE personality_trait_profile (profile_id INTEGER, personality_trait_id INTEGER);
    INSERT INTO users VALUES (1, NULL), (2, 'untouched');
    INSERT INTO profiles (id,user_id,gender,looking_for_gender,is_active) VALUES (10,1,'female','female',0);`);
  db.prepare(`INSERT INTO personal_access_tokens (id,name,tokenable_type,tokenable_id,token,abilities,created_at)
    VALUES (101,'auth_token',?,1,?,'["*"]','2024-02-01 00:00:00')`)
    .run("Modules\\Core\\Models\\User", createHash("sha256").update("synthetic-discovery").digest("hex"));
  database = {
    dialect: "sqlite",
    async all<T extends Record<string, unknown>>(sql: string, params: QueryValue[] = []) {
      return db.prepare<QueryValue[], T>(sql).safeIntegers(true).all(...params);
    },
    async run(sql, params = []) { return Number(db.prepare(sql).run(...params).changes); },
  };
  vi.spyOn(storage, "withWriteDatabase").mockImplementation(async (work) => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = await work(database);
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  });
});

afterEach(() => {
  db.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

function candidate(id: number | bigint, dob = "1990-01-01", gender = "male") {
  db.prepare("INSERT INTO profiles (id,user_id,gender,date_of_birth) VALUES (?,2,?,?)").run(id, gender, dob);
}

describe("discovery hard constraints", () => {
  it("uses actor legacy gender, not lookingFor, allows inactive actor and keeps nonblocked swipes", async () => {
    db.exec("UPDATE profiles SET gender='  FeMmE  ', looking_for_gender='female' WHERE id=10");
    for (let id = 20; id <= 29; id++) candidate(id);
    candidate(30, "1990-01-01", "female");
    db.exec(`UPDATE profiles SET is_active=0 WHERE id=20;
      UPDATE profiles SET deleted_at='2024-01-01' WHERE id=21;
      INSERT INTO user_matches VALUES (1,10,22,'blocked',NULL),(2,23,10,'blocked',NULL),
        (3,10,24,'pending',NULL),(4,25,10,'accepted',NULL),(5,10,26,'declined',NULL),
        (6,27,10,'blocked','2024-01-01'),(7,28,29,'blocked',NULL);`);
    const result = await getDiscovery(credential, {}, now);
    expect(result.data.map((p) => p.id)).toEqual([24, 25, 26, 27, 28, 29]);
    expect(result.meta).toEqual({ count: 6, limit: 20 });
    expect(db.prepare("SELECT last_seen_at FROM users WHERE id=2").get()).toEqual({ last_seen_at: "untouched" });
    expect(db.prepare("SELECT last_seen_at FROM users WHERE id=1").get()).toEqual({ last_seen_at: "2024-02-29 23:59:59.123000" });
  });

  it.each(["male", " Homme ", "hOmMe"])("normalizes actor %s and filters raw opposite candidate gender", async (gender) => {
    db.prepare("UPDATE profiles SET gender=? WHERE id=10").run(gender);
    candidate(20);
    candidate(21, "1990-01-01", "female");
    candidate(22, "1990-01-01", "Femme");
    expect((await getDiscovery(credential, {}, now)).data.map((p) => p.id)).toEqual([21]);
  });

  it("does not add a gender or adult/reciprocal age gate when actor gender/preferences are absent", async () => {
    db.exec("UPDATE profiles SET gender=NULL,date_of_birth='2010-01-01' WHERE id=10");
    candidate(20, "2011-01-01");
    candidate(21, "2012-01-01", "female");
    db.exec("UPDATE profiles SET min_age_preference=90,max_age_preference=100 WHERE id=20");
    expect((await getDiscovery(credential, {}, now)).data.map((p) => p.id)).toEqual([20, 21]);
  });

  it("uses inclusive DOB bounds and PHP leap rollover rather than inclusive age buckets", async () => {
    db.exec("UPDATE profiles SET min_age_preference=21,max_age_preference=24 WHERE id=10");
    ["2003-02-28", "2003-03-01", "2003-03-02", "2000-02-28", "2000-02-29", "1999-03-01"].forEach((dob, index) => candidate(20 + index, dob));
    expect((await getDiscovery(credential, {}, now)).data.map((p) => p.id)).toEqual([20, 21, 24]);
  });

  it("applies exact ordinary birthday boundaries using the UTC clock", async () => {
    db.exec("UPDATE profiles SET min_age_preference=20,max_age_preference=30 WHERE id=10");
    ["2006-12-30", "2006-12-31", "1996-12-30", "1996-12-29"].forEach((dob, index) => candidate(20 + index, dob));
    expect((await getDiscovery(credential, {}, new Date("2026-12-30T00:00:00Z"))).data.map((p) => p.id)).toEqual([20, 22]);
  });

  it("treats zero age preferences as absent, without requiring an adult actor", async () => {
    db.exec("UPDATE profiles SET min_age_preference=0,max_age_preference=0,date_of_birth='2010-01-01' WHERE id=10");
    candidate(20, "2011-01-01");
    expect((await getDiscovery(credential, {}, now)).data.map((p) => p.id)).toEqual([20]);
  });

  it("authenticates before query validation and requires a nondeleted actor", async () => {
    await expect(getDiscovery("101|wrong", { limit: "bad" }, now)).rejects.toBeInstanceOf(UnauthenticatedError);
    db.exec("UPDATE profiles SET deleted_at='2024-01-01' WHERE id=10");
    await expect(getDiscovery(credential, { limit: "bad" }, now)).rejects.toMatchObject({ status: 400 });
  });
});

describe("score ordering and Collection.take", () => {
  beforeEach(() => {
    for (let id = 20; id < 50; id++) candidate(id);
    db.exec(`UPDATE profiles SET faith_level='mature',relationship_goals='"marriage"' WHERE id IN (10,48,49);
      INSERT INTO interests VALUES (1,'Reading');
      INSERT INTO interest_profile VALUES (10,1),(49,1);`);
  });

  it("scores every candidate without a hidden cap, stably sorts ties and defaults to twenty", async () => {
    const result = await getDiscovery(credential, {}, now);
    expect(result.data.map((p) => p.id)).toEqual([49, 48, ...Array.from({ length: 18 }, (_, i) => 20 + i)]);
    expect(result.data.slice(0, 3).map((p) => p.matchScore)).toEqual([90, 60, 15]);
    expect((await getDiscovery(credential, { limit: "1000" }, now)).data).toHaveLength(30);
    expect((await getDiscovery(credential, { limit: "-1000" }, now)).data).toHaveLength(30);
  });

  it.each([["+02", [49, 48]], ["-02", [46, 47]], ["0", []], ["-0", []], ["0001", [49]]] as const)("takes %s and keeps raw query metadata", async (limit, ids) => {
    const result = await getDiscovery(credential, { limit }, now);
    expect(result.data.map((p) => p.id)).toEqual(ids);
    expect(result.meta).toEqual({ count: ids.length, limit });
  });

  it.each(["", "1.5", "1e2", " 2", "2\n", "NaN", "9007199254740993", "1 OR 1=1"])("rejects invalid limit %j with 422", async (limit) => {
    await expect(getDiscovery(credential, { limit }, now)).rejects.toMatchObject({ status: 422, body: { errors: { limit: expect.any(Array) } } });
  });
});

describe("selective PotentialMatch resource", () => {
  it("uses APP_URL/storage for every photo and projects only public resource fields", async () => {
    candidate(20, "2000-02-29");
    db.exec(`INSERT INTO denominations VALUES (1,'Synthetic denomination',NULL);
      INSERT INTO professions VALUES (1,'Engineer');
      INSERT INTO profile_locations VALUES (1,'  City','State  ','Country','bad-private-coordinate','bad-private-coordinate');
      UPDATE profiles SET profile_location_id=1,denomination_id=1,profession_id=1,education_level='master',
        height=180,bio='Bio',favorite_bible_verse='Verse',location_precise='invalid',looking_for_gender='invalid',
        created_at='invalid',updated_at='invalid' WHERE id=20;
      INSERT INTO profile_photos VALUES (2,20,'photos/second.jpg',0,2,'../invalid-private-thumbnail','invalid'),
        (1,20,'photos/main.jpg',1,1,NULL,'invalid');
      INSERT INTO interests VALUES (1,'Reading'),(2,'0'),(3,'');
      INSERT INTO interest_profile VALUES (20,1),(20,2),(20,3);`);
    expect(await getDiscovery(credential, {}, now)).toEqual({ success: true, data: [{
      id: 20, firstName: "Synthetic", lastName: "Candidate", age: 24, bio: "Bio", favoriteBibleVerse: "Verse",
      matchScore: 15, isVerified: false, isActive: true,
      profileImage: "https://app.example.invalid/root/storage/photos/main.jpg",
      photos: [{ id: 1, url: "https://app.example.invalid/root/storage/photos/main.jpg", isMain: true },
        { id: 2, url: "https://app.example.invalid/root/storage/photos/second.jpg", isMain: false }],
      interests: ["Reading"], location: "  City", locationFull: "City, State", distance: null,
      occupation: "Engineer", denomination: "Synthetic denomination", educationLevel: "master", height: 180,
    }], meta: { count: 1, limit: 20 } });
  });

  it("keeps null fields and source trailing comma when only city exists", async () => {
    candidate(20);
    const empty = (await getDiscovery(credential, {}, now)).data[0];
    expect(empty).toMatchObject({ photos: [], profileImage: null, interests: [], location: null,
      locationFull: null, occupation: null, denomination: null, educationLevel: null, height: null });
    db.exec("INSERT INTO profile_locations VALUES (1,'City',NULL,'Country',NULL,NULL); UPDATE profiles SET profile_location_id=1 WHERE id=20");
    expect((await getDiscovery(credential, {}, now)).data[0].locationFull).toBe("City,");
  });

  it("accepts valid legacy casts on actor and candidate without rewriting them", async () => {
    candidate(20);
    db.exec(`UPDATE profiles SET marital_status=' SINGLE ',marriage_intention='Dans les 6 mois' WHERE id=10;
      UPDATE profiles SET marital_status='',marriage_intention=' WITHIN-6-MONTHS ' WHERE id=20;`);
    const before = db.prepare("SELECT id,marital_status,marriage_intention FROM profiles ORDER BY id").all();
    expect((await getDiscovery(credential, {}, now)).data).toMatchObject([{ id: 20, matchScore: 15 }]);
    expect(db.prepare("SELECT id,marital_status,marriage_intention FROM profiles ORDER BY id").all()).toEqual(before);
  });

  it("ignores actor and unselected candidate persisted-only data without querying traits or countries", async () => {
    candidate(20);
    candidate(21);
    db.exec(`UPDATE profiles SET faith_level='mature',relationship_goals='"marriage"' WHERE id IN (10,20);
      UPDATE profiles SET marital_status='private-unknown',marriage_intention='private-unknown',
        education_level='private-unknown',profile_location_id=999 WHERE id IN (10,21);
      INSERT INTO personality_traits VALUES (1);
      INSERT INTO personality_trait_profile VALUES (21,'not-an-id');`);
    const spy = vi.spyOn(database, "all");
    const result = await getDiscovery(credential, { limit: "1" }, now);
    expect(result.data).toMatchObject([{ id: 20, matchScore: 60, educationLevel: null }]);
    expect(result.meta).toEqual({ count: 1, limit: "1" });
    for (const [sql] of spy.mock.calls) {
      expect(sql).not.toMatch(/personality_trait|\bcountry\b/);
      if (sql.includes("FROM profiles WHERE id IN")) expect(sql).not.toMatch(/marital_status|marriage_intention|education_level|profile_location_id/);
    }
    // Selecting the candidate still validates education because PotentialMatch exposes it.
    await expect(getDiscovery(credential, { limit: "2" }, now)).rejects.toThrow("Invalid auth/me storage data");
  });

  it("does not validate chosen candidate marital/intention, traits or country, which the resource omits", async () => {
    candidate(20);
    db.exec(`INSERT INTO profile_locations VALUES (1,'City','State',NULL,NULL,NULL);
      UPDATE profiles SET marital_status='unknown',marriage_intention='unknown',profile_location_id=1 WHERE id=20;
      INSERT INTO personality_traits VALUES (1);
      INSERT INTO personality_trait_profile VALUES (20,'not-an-id');`);
    expect((await getDiscovery(credential, {}, now)).data).toMatchObject([
      { id: 20, matchScore: 15, location: "City", locationFull: "City, State", educationLevel: null },
    ]);
  });

  it.each(["not-an-enum", "Master's Degree"])("rejects noncanonical stored education %s", async (education) => {
    candidate(20);
    db.prepare("UPDATE profiles SET education_level=? WHERE id=20").run(education);
    await expect(getDiscovery(credential, {}, now)).rejects.toThrow("Invalid auth/me storage data");
  });

  it("rejects invalid stored DOB without emitting an invented age", async () => {
    candidate(20, "2000-02-30");
    await expect(getDiscovery(credential, {}, now)).rejects.toThrow("Invalid auth/me storage data");
  });

  it.each(["../escape.jpg", "%252e%252e/escape.jpg", "https://external.invalid/a", "photos/a?x=1"])("rejects unsafe stored photo %s", async (path) => {
    candidate(20);
    db.prepare("INSERT INTO profile_photos VALUES (1,20,?,1,0,NULL,NULL)").run(path);
    await expect(getDiscovery(credential, {}, now)).rejects.toThrow("Invalid auth/me storage data");
  });

  it.each(["https://user:password@app.invalid", "https://app.invalid/?x=1", "https://app.invalid/#hash"])("uses hardened APP_URL validation: %s", async (base) => {
    candidate(20);
    vi.stubEnv("APP_URL", base);
    db.exec("INSERT INTO profile_photos VALUES (1,20,'photo.jpg',1,0,NULL,NULL)");
    await expect(getDiscovery(credential, {}, now)).rejects.toThrow("Invalid public storage URL configuration");
  });

  it("binds exact SQLite identifiers and refuses unsafe JSON IDs without rounding", async () => {
    candidate(BigInt("9007199254740993"));
    const all = vi.spyOn(database, "all");
    await expect(getDiscovery(credential, {}, now)).rejects.toThrow("Invalid matching storage data");
    const candidateQueries = all.mock.calls.filter(([sql]) => sql.includes("WHERE p.id = ?") || sql.includes("FROM profiles WHERE id IN"));
    expect(candidateQueries.length).toBeGreaterThan(0);
    expect(candidateQueries.some(([, params]) => params?.includes(BigInt("9007199254740993")))).toBe(true);
    expect(candidateQueries.flatMap(([, params]) => params ?? []).some((value) => typeof value === "number")).toBe(false);
  });

  it("passes decimal string identifiers on the MySQL query branch (SQLite SQL adapter)", async () => {
    candidate(20);
    database.dialect = "mysql";
    const all = database.all.bind(database);
    const spy = vi.spyOn(database, "all").mockImplementation((sql, params) => all(sql.replace(/ FOR UPDATE/g, ""), params));
    expect((await getDiscovery(credential, {}, now)).data.map((p) => p.id)).toEqual([20]);
    const scoreQuery = spy.mock.calls.find(([sql]) => sql.includes("FROM profiles WHERE id IN"));
    expect(scoreQuery?.[1]).toEqual(["10", "20"]);
    const hydration = spy.mock.calls.find(([sql]) => sql.includes("WHERE p.id = ?"));
    expect(hydration?.[1]).toEqual(["20"]);
  });

  it("rolls back activity if the token expires while hydrating", async () => {
    candidate(20);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    db.exec("UPDATE personal_access_tokens SET expires_at='2024-03-01 00:00:00' WHERE id=101");
    const all = database.all.bind(database);
    vi.spyOn(database, "all").mockImplementation(async (sql, params) => {
      const rows = await all(sql, params);
      if (sql.includes("FROM profile_photos")) vi.setSystemTime(new Date("2024-03-01T00:00:01Z"));
      return rows;
    });
    await expect(getDiscovery(credential)).rejects.toBeInstanceOf(UnauthenticatedError);
    expect(db.prepare("SELECT last_seen_at FROM users WHERE id=1").get()).toEqual({ last_seen_at: null });
  });
});
