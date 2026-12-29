import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSqliteSessionFixture, sessionNow } from "./support/session-fixture";
import { apiValidator } from "./support/api-validator.mjs";
import profileSchema from "../contracts/profile-response.schema.json";

vi.mock("server-only", () => ({}));

import { GET, POST, PUT } from "@/app/api/v1/profile/route";
import { getAuthMe } from "@/server/auth/me";
import { UnauthenticatedError } from "@/server/auth/authenticated";
import { createOwnProfile } from "@/server/profile";
import { parseProfileInput } from "@/server/profile-input";
import * as storage from "@/server/database";

const credential = "101|synthetic-old-A";
const required = { first_name: " Clara ", last_name: " Fixture ", gender: "female", date_of_birth: "1994-06-15" };
const validate = apiValidator(profileSchema);
const tables = ["users", "personal_access_tokens", "profiles", "interest_profile", "personality_trait_profile",
  "profile_photos", "profile_locations"];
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

function request(body?: unknown, token: string | null = credential, method = "POST") {
  return new Request("http://localhost:3000/api/v1/profile", {
    method, headers: { "Content-Type": "application/json", ...(token === null ? {} : { Authorization: `Bearer ${token}` }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "ndolo-profile-creation-"));
  path = join(directory, "profile.sqlite");
  for (const [key, value] of Object.entries({ DB_CONNECTION: "sqlite", DB_DATABASE: path,
    DB_FOREIGN_KEYS: "true", APP_URL: "http://localhost:3000" })) vi.stubEnv(key, value);
  for (const key of ["DB_URL", "PUBLIC_STORAGE_URL", "SANCTUM_TOKEN_PREFIX"]) vi.stubEnv(key, undefined);
  createSqliteSessionFixture(path);
  database((db) => {
    db.exec("DELETE FROM profiles WHERE user_id=501");
    db.exec("INSERT INTO interest_profile (profile_id,interest_id) VALUES (802,71)");
    db.exec("INSERT INTO personality_trait_profile (profile_id,personality_trait_id) VALUES (802,7)");
  });
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(sessionNow);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

describe("explicit profile onboarding on isolated SQLite", () => {
  it("leaves GET and PUT at 404 without implicitly creating a profile", async () => {
    const before = state();
    for (const response of [await GET(request(undefined, credential, "GET")), await PUT(request({ bio: "No profile" }, credential, "PUT"))]) {
      expect(response.status).toBe(404);
      expect(response.headers.get("Cache-Control")).toBe("private, no-store");
      expect(await response.json()).toMatchObject({ success: false });
    }
    expect(state()).toEqual(before);
    expect((await getAuthMe(credential, sessionNow)).profile).toBeNull();
    expect(database((db) => db.prepare("SELECT id FROM profiles WHERE user_id=501").all())).toEqual([]);
  });

  it.each(["first_name", "last_name", "gender", "date_of_birth"])("requires %s after shared parsing without writes", async (field) => {
    const body: Record<string, unknown> = { ...required };
    delete body[field];
    const before = state();
    const response = await POST(request(body));
    expect(response.status).toBe(422);
    expect((await response.json()).errors).toHaveProperty(field);
    expect(state()).toEqual(before);
  });

  it.each([
    { first_name: " " }, { last_name: null }, { gender: "unknown" }, { date_of_birth: "2024-02-30" },
    { date_of_birth: "2015-01-01" }, { min_age_preference: 40, max_age_preference: 25 },
    { interests: [8, 8] }, { is_verified: true }, { user_id: 702 }, { photos: [] },
    { education: "master", education_level: "bachelor" },
  ])("reuses shared validation for %j without creating a row", async (input) => {
    const before = state();
    expect((await POST(request({ ...required, ...input }))).status).toBe(422);
    expect(state()).toEqual(before);
  });

  it.each(["imported password", "social"])("creates minimal honest defaults for an authenticated %s account", async (kind) => {
    if (kind === "social") database((db) => db.exec("UPDATE users SET password='' WHERE id=501"));
    const before = state();
    const response = await POST(request(required));
    expect(response.status).toBe(201);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    const body = await response.json();
    expect(validate({ success: true, data: body.data }), JSON.stringify(validate.errors)).toBe(true);
    expect(body.data).toMatchObject({ firstName: "Clara", lastName: "Fixture", gender: "female",
      dateOfBirth: "1994-06-15T00:00:00.000000Z", isActive: true, isVerified: false, bio: null,
      profession: null, denomination: null, location: null, locationPrecise: false, photos: [], photoCount: 0,
      profileImage: null, interests: [], personalityTraits: [], lookingForGender: null, maritalStatus: null });
    const get = await GET(request(undefined, credential, "GET"));
    expect(get.status).toBe(200);
    expect(await get.json()).toEqual({ success: true, data: body.data });
    const after = state();
    expect(after.users).toEqual(before.users.map((user) => {
      const row = user as Record<string, unknown>;
      return row.id === 501 ? { ...row, last_seen_at: "2026-01-02 03:04:05.987000" } : row;
    }));
    expect(after.personal_access_tokens).toEqual(before.personal_access_tokens.map((token) => {
      const row = token as Record<string, unknown>;
      return row.id === 101 ? { ...row, last_used_at: "2026-01-02 03:04:05.987000", updated_at: "2026-01-02 03:04:05.987000" } : row;
    }));
    expect(after.profiles.filter((row) => (row as { user_id: number }).user_id !== 501)).toEqual(before.profiles);
    for (const table of ["interest_profile", "personality_trait_profile", "profile_photos", "profile_locations"]) {
      expect(after[table]).toEqual(before[table]);
    }
    expect(JSON.stringify(body)).not.toMatch(/SYNTHETIC_|synthetic-old|Bob Private|syntheticsecret/);
  });

  it("applies shared scalars, aliases, references and profile-ID pivots then GETs the same projection", async () => {
    const before = state();
    const response = await POST(request({ ...required, bio: "Onboarded", denomination_id: 12, profession_id: 42,
      education: "master", favoriteBibleVerse: "Test verse", marriageIntention: "few-years",
      relationship_goals: ["marriage"], location_display: "Yaounde", interests: [8, 71], personalityTraits: [7, 41] }));
    expect(response.status).toBe(201);
    const { data } = await response.json();
    expect(data).toMatchObject({ bio: "Onboarded", denomination: { id: 12 }, profession: { id: 42 },
      educationLevel: "master", favoriteBibleVerse: "Test verse", marriageIntention: "few-years",
      relationshipGoals: ["marriage"], locationDisplay: "Yaounde", location: null, interestCount: 2 });
    expect(data.interests.map((row: { id: number }) => row.id).sort((a: number, b: number) => a - b)).toEqual([8, 71]);
    expect(data.personalityTraits.map((row: { id: number }) => row.id)).toEqual([7, 41]);
    expect(await (await GET(request(undefined, credential, "GET"))).json()).toEqual({ success: true, data });
    database((db) => {
      expect(db.prepare("SELECT interest_id FROM interest_profile WHERE profile_id=? ORDER BY interest_id").all(data.id))
        .toEqual([{ interest_id: 8 }, { interest_id: 71 }]);
      expect(db.prepare("SELECT personality_trait_id FROM personality_trait_profile WHERE profile_id=? ORDER BY personality_trait_id").all(data.id))
        .toEqual([{ personality_trait_id: 7 }, { personality_trait_id: 41 }]);
      expect(db.prepare("SELECT * FROM profiles WHERE user_id=702").all())
        .toEqual(before.profiles.filter((row) => (row as { user_id: number }).user_id === 702));
      expect(db.prepare("SELECT * FROM interest_profile WHERE profile_id=802").all()).toEqual(before.interest_profile);
      expect(db.prepare("SELECT * FROM personality_trait_profile WHERE profile_id=802").all()).toEqual(before.personality_trait_profile);
    });
  });

  it.each([{ profession_id: 99999 }, { denomination_id: 99999 }, { denomination_id: 91 },
    { interests: [99999] }, { personality_traits: [99999] }])("rolls back insertion and activity for invalid references %j", async (input) => {
    const before = state();
    const response = await POST(request({ ...required, bio: "Must roll back", ...input }));
    expect(response.status).toBe(422);
    expect((await response.json()).errors).toHaveProperty(Object.keys(input)[0]);
    expect(state()).toEqual(before);
    expect((await POST(request(required))).status).toBe(201);
  });

  it.each(["active", "soft-deleted", "active and soft-deleted"])("conflicts with any %s owned profile without resurrection or activity", async (kind) => {
    expect((await POST(request(required))).status).toBe(201);
    if (kind !== "active") database((db) => db.exec("UPDATE profiles SET deleted_at='2026-01-01' WHERE user_id=501"));
    if (kind === "active and soft-deleted") database((db) => db.exec(`INSERT INTO profiles
      (user_id,first_name,last_name,gender,date_of_birth) VALUES (501,'Other','Profile','female','1994-06-15')`));
    const before = state();
    const response = await POST(request({ ...required, bio: "Do not replace" }));
    expect(response.status).toBe(409);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await response.json()).toMatchObject({ success: false });
    expect(state()).toEqual(before);
    if (kind === "soft-deleted") {
      expect((await GET(request(undefined, credential, "GET"))).status).toBe(404);
      expect((await PUT(request({ bio: "No resurrection" }, credential, "PUT"))).status).toBe(404);
      expect(state()).toEqual(before);
    }
  });

  it.each([null, "101|wrong", "999|unknown", "104|synthetic-other-model"])("rejects missing/invalid/unrelated credentials %s", async (token) => {
    const before = state();
    const response = await POST(request(required, token));
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toBe("Bearer");
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await response.json()).toEqual({ message: "Unauthenticated." });
    expect(state()).toEqual(before);
  });

  it("uses the default authorization clock after the token expires while reading the body", async () => {
    database((db) => db.exec("UPDATE personal_access_tokens SET expires_at='2026-01-02 03:04:06.987000' WHERE id=101"));
    const before = state();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start(value) { controller = value; } });
    const pending = POST(new Request("http://localhost:3000/api/v1/profile", {
      method: "POST", headers: { Authorization: `Bearer ${credential}`, "Content-Type": "application/json" },
      body, duplex: "half",
    } as RequestInit));
    vi.setSystemTime(new Date(sessionNow.getTime() + 2000));
    controller.enqueue(new TextEncoder().encode(JSON.stringify(required)));
    controller.close();
    const response = await pending;
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toBe("Bearer");
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await response.json()).toEqual({ message: "Unauthenticated." });
    expect(state()).toEqual(before);
  });

  it.each([false, true])("revalidates after reference work, preserving only an explicitly fixed test clock (%s)", async (fixed) => {
    database((db) => db.exec("UPDATE personal_access_tokens SET expires_at='2026-01-02 03:04:06.987000' WHERE id=101"));
    const before = state();
    const write = storage.withWriteDatabase;
    let advanced = false;
    vi.spyOn(storage, "withWriteDatabase").mockImplementation((work, isolation) => write((db) => work({
      ...db,
      async run(sql, parameters) {
        const result = await db.run(sql, parameters);
        if (sql.startsWith("INSERT INTO personality_trait_profile")) {
          advanced = true;
          vi.setSystemTime(new Date(sessionNow.getTime() + 2000));
        }
        return result;
      },
    }), isolation));
    const input = await parseProfileInput(request({ ...required, interests: [8], personality_traits: [7] }), sessionNow);
    const result = createOwnProfile(credential, input, fixed ? sessionNow : undefined);
    if (fixed) expect(await result).toMatchObject({ firstName: "Clara", interestCount: 1, personalityTraits: [{ id: 7 }] });
    else {
      await expect(result).rejects.toBeInstanceOf(UnauthenticatedError);
      expect(state()).toEqual(before);
    }
    expect(advanced).toBe(true);
  });

  it("bounds the entire body read to five seconds even with partial progress and a stalled cancel", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(sessionNow);
    const before = state();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const cancel = vi.fn(() => new Promise<void>(() => {}));
    const body = new ReadableStream<Uint8Array>({ start(value) { controller = value; }, cancel });
    const pending = POST(new Request("http://localhost:3000/api/v1/profile", {
      method: "POST", headers: { Authorization: `Bearer ${credential}`, "Content-Type": "application/json" },
      body, duplex: "half",
    } as RequestInit));
    controller.enqueue(new TextEncoder().encode('{"first_name":'));
    await vi.advanceTimersByTimeAsync(4000);
    controller.enqueue(new TextEncoder().encode('"Clara"'));
    await vi.advanceTimersByTimeAsync(1000);
    const response = await pending;
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ message: "Malformed JSON" });
    expect(cancel).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    expect(state()).toEqual(before);
  });

  it.each(["scalar", "interest", "trait", "projection", "user activity", "token activity"])("rolls back the new profile, pivots and activity when %s fails", async (failure) => {
    database((db) => {
      const targets = { scalar: "UPDATE ON profiles", interest: "INSERT ON interest_profile", trait: "INSERT ON personality_trait_profile",
        "user activity": "UPDATE OF last_seen_at ON users", "token activity": "UPDATE OF last_used_at ON personal_access_tokens" };
      if (failure === "projection") db.exec(`CREATE TRIGGER fail_creation AFTER UPDATE OF bio ON profiles
        BEGIN UPDATE profiles SET gender='invalid' WHERE id=NEW.id; END`);
      else db.exec(`CREATE TRIGGER fail_creation BEFORE ${targets[failure as keyof typeof targets]}
        BEGIN SELECT RAISE(ABORT,'synthetic creation failure'); END`);
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const before = state();
    const response = await POST(request({ ...required, bio: "Must roll back", interests: [8], personality_traits: [7] }));
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ success: false, message: "Service temporarily unavailable" });
    expect(state()).toEqual(before);
  });

  it.each([
    { body: "{", type: "application/json", status: 400 },
    { body: "{}", type: "text/plain", status: 415 },
    { body: JSON.stringify({ bio: "a".repeat(65_537) }), type: "application/json", status: 413 },
  ])("reuses the JSON parser and 64 KiB body limit ($status)", async ({ body, type, status }) => {
    const before = state();
    const response = await POST(new Request("http://localhost:3000/api/v1/profile", {
      method: "POST", headers: { Authorization: `Bearer ${credential}`, "Content-Type": type }, body,
    }));
    expect(response.status).toBe(status);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(state()).toEqual(before);
  });
});
