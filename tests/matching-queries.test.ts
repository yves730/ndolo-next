import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import references from "./fixtures/public-references.json";
import me from "./fixtures/auth-me.json";
import expectedMe from "./fixtures/auth-me.expected.json";
import { authSchema } from "./support/sanctum-schema";
import type { WriteDatabase, QueryValue } from "@/server/database";

vi.mock("server-only", () => ({}));

import { getMatchCollection, projectMatchRecord } from "@/server/matching-queries";
import * as storage from "@/server/database";
import { MatchingError } from "@/server/matching-errors";
import { UnauthenticatedError } from "@/server/auth/errors";

const now = new Date("2026-01-02T03:04:05.987Z");
const credential = "101|synthetic-matching-queries";
const row = {
  id: BigInt(11), profile_id: BigInt(802), matched_profile_id: BigInt(801), match_score: null, status: "pending",
  message: "A source message", matched_at: null,
  created_at: "2026-01-01 04:05:06.123456", updated_at: "2026-01-02 03:04:05.987654",
};
let db: Database.Database;
let database: WriteDatabase;

beforeEach(() => {
  vi.stubEnv("APP_URL", "http://localhost:3000");
  vi.stubEnv("PUBLIC_STORAGE_URL", undefined);
  db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  db.exec("CREATE TABLE professions (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE)");
  db.exec("INSERT INTO professions (id,name) VALUES (42,'Architecte')");
  for (const sql of [...references.schema, ...authSchema.schema, ...me.sqliteSchema,
    ...references.data, ...me.data]) db.exec(sql);
  db.prepare(`INSERT INTO personal_access_tokens (id,tokenable_type,tokenable_id,name,token,abilities,created_at)
    VALUES (101,?,501,'auth_token',?,'["*"]','2026-01-01 00:00:00')`)
    .run("Modules\\Core\\Models\\User", createHash("sha256").update("synthetic-matching-queries").digest("hex"));
  database = {
    dialect: "sqlite",
    async all<T extends Record<string, unknown>>(sql: string, params: QueryValue[] = []) {
      return db.prepare<QueryValue[], T>(sql).safeIntegers(true).all(...params);
    },
    async run(sql: string, params: QueryValue[] = []) {
      return Number(db.prepare(sql).run(...params).changes);
    },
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
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

function insertMatch(id: number, from: number, to: number, status: string, matchedAt: string | null = null, deletedAt: string | null = null) {
  db.prepare(`INSERT INTO user_matches (id,profile_id,matched_profile_id,status,matched_at,created_at,updated_at,deleted_at)
    VALUES (?,?,?,?,?,?,?,?)`).run(id, from, to, status, matchedAt, `2026-01-01 00:00:${String(id).padStart(2, "0")}`, null, deletedAt);
}

function seedCollections() {
  for (let id = 803; id <= 825; id++) {
    db.prepare(`INSERT INTO profiles (id,first_name,last_name,date_of_birth,is_active,is_verified)
      VALUES (?,'Synthetic','Counterpart','1990-01-01',1,0)`).run(id);
  }
  insertMatch(11, 802, 801, "pending");
  insertMatch(12, 801, 802, "pending");
  insertMatch(13, 801, 803, "accepted", "2026-01-01 00:00:00.000001");
  insertMatch(14, 804, 801, "accepted", "2026-01-02 00:00:00.000001");
  insertMatch(15, 801, 805, "accepted", "2025-12-01 00:00:00.000001");
  insertMatch(16, 806, 801, "accepted");
  insertMatch(17, 801, 807, "accepted", "2026-01-02 01:00:00", "2026-01-02");
  insertMatch(18, 801, 808, "declined");
  insertMatch(19, 809, 801, "blocked");
  insertMatch(20, 810, 801, "pending");
  insertMatch(21, 802, 803, "accepted", "2026-01-02 02:00:00");
  insertMatch(22, 804, 805, "pending");
}

describe("own match collections with schema 011 and real authentication", () => {
  beforeEach(seedCollections);

  it.each([
    ["matches", [14, 13, 15, 16]], ["requests", [20, 11]], ["sent", [12]], ["likes", [20, 11]], ["recent", [14, 13]],
  ] as const)("returns only the actor's %s with source status, order, orientation and HTTP envelope", async (kind, ids) => {
    const body = await getMatchCollection(credential, kind, undefined, now);
    expect(body.success).toBe(true);
    expect(body.data.map((match) => match.id)).toEqual(ids);
    expect(body.data[0].profile?.id).toBe(kind === "sent" ? 801 : kind === "requests" || kind === "likes" ? 810 : 804);
    expect(body.data[0].matchedProfile?.id).toBe(kind === "sent" ? 802 : 801);
    expect(body.data[0].profile).toHaveProperty("photos");
    expect(body.data[0].matchedProfile).toHaveProperty("interests");
    expect(body).not.toHaveProperty("isPremium");
    if (kind === "likes") expect(body).toMatchObject({ meta: { count: 2 } });
    else if (kind === "recent") expect(body).toMatchObject({ meta: { count: 2, limit: 10, days: 7 } });
    else expect(body).not.toHaveProperty("meta");
  });

  it("keeps likes ungated and ignores nonsignificant numeric options for non-recent lists", async () => {
    for (const kind of ["matches", "requests", "sent", "likes"] as const) {
      const baseline = await getMatchCollection(credential, kind, undefined, now);
      expect(await getMatchCollection(credential, kind, { limit: "invalid", days: "invalid" }, now)).toEqual(baseline);
    }
  });

  it("applies inclusive exact recent cutoff, signed inputs and raw meta values", async () => {
    insertMatch(23, 811, 801, "accepted", "2025-12-26 03:04:05.987000");
    insertMatch(24, 812, 801, "accepted", "2025-12-26 03:04:05.986999");
    const body = await getMatchCollection(credential, "recent", { limit: "+03", days: "+07" }, now);
    expect(body.data.map((match) => match.id)).toEqual([14, 13, 23]);
    expect(body).toMatchObject({ meta: { count: 3, days: "+07", limit: "+03" } });
    expect((await getMatchCollection(credential, "recent", { limit: "0" }, now)).data).toEqual([]);
    expect((await getMatchCollection(credential, "recent", { days: "-1" }, now)).data).toEqual([]);
  });

  it("has no invented cap, keeps all matches unbounded and ignores a negative SQL limit", async () => {
    for (let index = 0; index < 13; index++) insertMatch(30 + index, 801, 811 + index, "accepted", "2026-01-01 00:00:00");
    expect((await getMatchCollection(credential, "matches", undefined, now)).data).toHaveLength(17);
    expect((await getMatchCollection(credential, "recent", undefined, now)).data).toHaveLength(10);
    expect((await getMatchCollection(credential, "recent", { limit: "100" }, now)).data).toHaveLength(15);
    expect((await getMatchCollection(credential, "recent", { limit: "-1" }, now)).data).toHaveLength(15);
  });

  it.each(["limit", "days"] as const)("validates significant %s inputs as signed safe integers", async (field) => {
    for (const value of ["", "1.5", "1e2", " 2", "2\n", "NaN", "9007199254740993", "1 OR 1=1"]) {
      await expect(getMatchCollection(credential, "recent", { [field]: value }, now)).rejects.toMatchObject({ status: 422 });
    }
  });

  it("rejects an unrepresentable recent cutoff with 422", async () => {
    await expect(getMatchCollection(credential, "recent", { days: "9007199254740991" }, now)).rejects.toBeInstanceOf(MatchingError);
    await expect(getMatchCollection(credential, "recent", { days: "9007199254740991" }, now)).rejects.toMatchObject({ status: 422 });
  });

  it("does not filter a soft-deleted counterpart's relation and preserves a null nested resource", async () => {
    db.exec("UPDATE profiles SET deleted_at='2026-01-01' WHERE id=804");
    const body = await getMatchCollection(credential, "matches", undefined, now);
    expect(body.data.map((match) => match.id)).toEqual([14, 13, 15, 16]);
    expect(body.data[0].profile).toBeNull();
    expect(body.data[0].matchedProfile?.id).toBe(801);
  });

  it("requires authentication and a live own profile before validating query options", async () => {
    await expect(getMatchCollection("101|wrong", "recent", { limit: "invalid" }, now)).rejects.toBeInstanceOf(UnauthenticatedError);
    db.exec("UPDATE profiles SET deleted_at='2026-01-01' WHERE id=801");
    await expect(getMatchCollection(credential, "recent", { limit: "invalid" }, now)).rejects.toMatchObject({
      status: 400, body: { success: false, message: "Profil non configur\u00e9" },
    });
  });

  it("updates only actor activity and never mutates match records", async () => {
    const relations = db.prepare("SELECT * FROM user_matches ORDER BY id").all();
    const partner = db.prepare("SELECT * FROM users WHERE id=702").get();
    await getMatchCollection(credential, "matches", undefined, now);
    expect(db.prepare("SELECT * FROM user_matches ORDER BY id").all()).toEqual(relations);
    expect(db.prepare("SELECT * FROM users WHERE id=702").get()).toEqual(partner);
    expect(db.prepare("SELECT last_seen_at FROM users WHERE id=501").get()).toEqual({ last_seen_at: "2026-01-02 03:04:05.987000" });
  });

  it("uses the context clock and rolls back when credentials expire during projection", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    db.exec("UPDATE personal_access_tokens SET expires_at='2026-01-02 03:04:06' WHERE id=101");
    const users = db.prepare("SELECT * FROM users ORDER BY id").all();
    const tokens = db.prepare("SELECT * FROM personal_access_tokens ORDER BY id").all();
    const all = database.all.bind(database);
    vi.spyOn(database, "all").mockImplementation(async (sql, params) => {
      const result = await all(sql, params);
      if (sql.includes("FROM user_matches")) vi.setSystemTime(new Date(now.getTime() + 1000));
      return result;
    });
    await expect(getMatchCollection(credential, "matches")).rejects.toBeInstanceOf(UnauthenticatedError);
    expect(db.prepare("SELECT * FROM users ORDER BY id").all()).toEqual(users);
    expect(db.prepare("SELECT * FROM personal_access_tokens ORDER BY id").all()).toEqual(tokens);
  });
});

describe("legacy match projection", () => {
  it("keeps raw orientation, full consultation relations, message, zero default and microseconds", async () => {
    const data = await projectMatchRecord(database, row, now);
    expect(data).toEqual({
      id: 11,
      profile: {
        ...expectedMe.profile, id: 802, firstName: "Bob", lastName: "Private", fullName: "Bob Private",
        gender: "male", genderLabel: "Homme", dateOfBirth: "1993-04-20T00:00:00.000000Z", age: 32,
        height: 180, bio: "Synthetic private bio", favoriteBibleVerse: "Private test verse",
        churchName: "Synthetic private church", lookingForGender: "female", lookingForGenderLabel: "Femme",
        photos: [], photoCount: 0, interests: [], interestCount: 0, profileImage: null,
      },
      matchedProfile: { ...expectedMe.profile, profileImage: "http://localhost:3000/profile-photos/main.jpg" },
      matchScore: 0, status: "pending", statusLabel: "En attente", message: "A source message",
      matchedAt: null, isAccepted: false, isPending: true, isDeclined: false, isBlocked: false,
      createdAt: "2026-01-01T04:05:06.123456Z", updatedAt: "2026-01-02T03:04:05.987654Z",
    });
    expect(data.profile).not.toHaveProperty("personalityTraits");
    expect(data.matchedProfile).not.toHaveProperty("personalityTraits");
  });

  it.each([
    ["pending", "En attente"], ["accepted", "Accept\u00e9"], ["declined", "Refus\u00e9"], ["blocked", "Bloqu\u00e9"],
  ])("projects %s without changing nullable fields", async (status, statusLabel) => {
    const data = await projectMatchRecord(database, {
      ...row, status, message: null, match_score: "73", matched_at: "2026-01-02 03:04:05.000001",
      created_at: null, updated_at: new Date("2026-01-02T03:04:05.987Z"),
    }, now);
    expect(data).toMatchObject({
      status, statusLabel, message: null, matchScore: 73, matchedAt: "2026-01-02T03:04:05.000001Z",
      isAccepted: status === "accepted", isPending: status === "pending",
      isDeclined: status === "declined", isBlocked: status === "blocked",
      createdAt: null, updatedAt: "2026-01-02T03:04:05.987000Z",
    });
  });

  it("keeps an inactive/minor counterpart and returns null for missing or soft-deleted profiles", async () => {
    db.exec("UPDATE profiles SET is_active=0,date_of_birth='2010-04-20' WHERE id=802");
    expect((await projectMatchRecord(database, row, now)).profile).toMatchObject({ id: 802, age: 15, isActive: false });
    db.exec("UPDATE profiles SET deleted_at='2026-01-02' WHERE id=802");
    expect((await projectMatchRecord(database, row, now)).profile).toBeNull();
    expect((await projectMatchRecord(database, { ...row, matched_profile_id: BigInt(999) }, now)).matchedProfile).toBeNull();
  });

  it("normalizes timestamp offsets without discarding microseconds", async () => {
    const data = await projectMatchRecord(database, { ...row, matched_at: "2026-01-02T04:04:05.123456+01:00" }, now);
    expect(data.matchedAt).toBe("2026-01-02T03:04:05.123456Z");
  });

  it.each([
    { id: "9007199254740993" }, { profile_id: "9007199254740993" }, { id: 0 },
    { match_score: "invalid" }, { status: "unknown" }, { message: undefined },
    { matched_at: "2026-02-30 00:00:00" }, { created_at: "2026-01-02T00:00:00+24:00" },
    { updated_at: new Date(NaN) },
  ])("rejects corrupt storage rather than emitting a partial or rounded DTO: %j", async (patch) => {
    await expect(projectMatchRecord(database, { ...row, ...patch }, now)).rejects.toThrow("Invalid matching storage data");
  });
});
