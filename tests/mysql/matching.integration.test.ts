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
import schema from "../../contracts/matching-responses.schema.json";
import { apiValidator } from "../support/api-validator.mjs";
import { sessionHash, sessionPassword } from "../support/session-fixture";

vi.mock("server-only", () => ({}));

import * as storage from "@/server/database";
import { likeProfile } from "@/server/matching-mutations";
import { deleteOwnAccount } from "@/server/auth/account-deletion";
import { GET as discoveryGET } from "@/app/api/v1/matches/route";
import { GET as discoverGET } from "@/app/api/v1/matches/discover/route";
import { GET as matchesGET } from "@/app/api/v1/matches/my-matches/route";
import { GET as aliasGET } from "@/app/api/v1/my-matches/route";
import { GET as requestsGET } from "@/app/api/v1/matches/requests/route";
import { GET as sentGET } from "@/app/api/v1/matches/sent/route";
import { GET as likesGET } from "@/app/api/v1/matches/who-liked-me/route";
import { GET as recentGET } from "@/app/api/v1/matches/recent/route";
import { POST as likePOST } from "@/app/api/v1/matches/like/[profileId]/route";
import { POST as passPOST } from "@/app/api/v1/matches/pass/[profileId]/route";
import { POST as acceptPOST } from "@/app/api/v1/matches/[matchId]/accept/route";
import { POST as declinePOST } from "@/app/api/v1/matches/[matchId]/decline/route";
import { POST as blockPOST } from "@/app/api/v1/matches/[matchId]/block/route";
import { DELETE as unmatchDELETE } from "@/app/api/v1/matches/[matchId]/route";

const databaseName = `ndolo_next_test_${process.pid}_${randomBytes(6).toString("hex")}`;
const now = new Date("2026-01-02T03:04:05.987Z");
const actor = "101|synthetic-matching-actor";
const partner = "102|synthetic-matching-partner";
const outsider = "103|synthetic-matching-outsider";
const tables = ["message_events", "messages", "matching_events", "user_matches", "auth_social_identities", "auth_social_challenges",
  "auth_account_deletions", "auth_password_mail", "auth_password_resets", "profile_photo_cleanup",
  "profile_photo_operations", "auth_session_access_tokens", "auth_refresh_sessions", "auth_registration_operations",
  "auth_phone_challenges", "auth_login_attempts", "personality_trait_profile", "profile_photos", "interest_profile",
  "settings", "denomination_practices", "churches", "profiles", "profile_locations", "church_practices",
  "denominations", "interests", "personality_traits", "professions", "personal_access_tokens", "users"];
const validators = Object.fromEntries(["discovery", "collection", "recent", "likes", "like", "transition", "message"]
  .map((name) => [name, apiValidator({ ...schema, $ref: `#/$defs/${name}` })]));
let admin: Connection | undefined;
let created = false;

async function rows(sql: string, params: (string | number)[] = []) {
  return (await admin!.execute<RowDataPacket[]>(sql, params))[0];
}

async function state() {
  const result: Record<string, RowDataPacket[]> = {};
  for (const table of ["users", "profiles", "personal_access_tokens", "user_matches", "matching_events"])
    result[table] = await rows(`SELECT * FROM ${table} ORDER BY 1`);
  return result;
}

function request(path: string, credential = actor, method = "GET") {
  return new Request(`http://localhost:3000/api/v1/${path}`, { method,
    headers: { Authorization: `Bearer ${credential}`, "Content-Type": "application/json" },
    ...(method === "POST" ? { body: JSON.stringify({ superLike: true, profileId: "999", status: "accepted" }) } : {}),
  });
}

async function json(response: Response, kind: string, status = 200) {
  const body = await response.json();
  expect(response.status, JSON.stringify(body)).toBe(status);
  expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  if (status === 200) expect(validators[kind](body), JSON.stringify(validators[kind].errors)).toBe(true);
  return body;
}

function like(credential = actor, profileId = "802") {
  return likePOST(request(`matches/like/${profileId}`, credential, "POST"), { params: Promise.resolve({ profileId }) });
}

function pass(credential = actor, profileId = "802") {
  return passPOST(request(`matches/pass/${profileId}`, credential, "POST"), { params: Promise.resolve({ profileId }) });
}

function transition(action: "accept" | "decline" | "block" | "unmatch", matchId: string, credential = actor) {
  const route = { accept: acceptPOST, decline: declinePOST, block: blockPOST, unmatch: unmatchDELETE }[action];
  return route(request(`matches/${matchId}/${action}`, credential, action === "unmatch" ? "DELETE" : "POST"),
    { params: Promise.resolve({ matchId }) });
}

function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

async function bounded<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Matching synchronization timed out")), 5000);
    })]);
  } finally { clearTimeout(timer); }
}

async function cloneProfile(id: string, owner: number | null = null) {
  await admin!.execute(`INSERT INTO profiles (id,user_id,first_name,last_name,gender,date_of_birth,
    denomination_id,faith_level,education_level,marital_status,marriage_intention,profile_location_id,
    relationship_goals,is_active,is_verified,created_at,updated_at)
    SELECT ?,?,first_name,last_name,gender,date_of_birth,denomination_id,faith_level,education_level,
    marital_status,marriage_intention,profile_location_id,relationship_goals,is_active,is_verified,created_at,updated_at
    FROM profiles WHERE id=802`, [id, owner]);
}

beforeAll(async () => {
  const config = mysqlConfig();
  if (!["127.0.0.1", "localhost", "::1"].includes(config.host) || config.database !== "ndolo_next_recipe")
    throw new Error("Matching tests require the dedicated local recipe configuration");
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
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  for (const [key, value] of Object.entries({ DB_CONNECTION: "mysql", DB_DATABASE: databaseName,
    APP_URL: "http://localhost:3000", ACCOUNT_DELETION_ENABLED: "true", HASH_DRIVER: "bcrypt", BCRYPT_ROUNDS: "4" }))
    vi.stubEnv(key, value);
  for (const key of ["DB_URL", "PUBLIC_STORAGE_URL", "SANCTUM_TOKEN_PREFIX", "AUTH_ACCESS_TTL_SECONDS"])
    vi.stubEnv(key, undefined);
  for (const table of tables) await admin!.query(`DELETE FROM \`${table}\``);
  await admin!.query("ALTER TABLE user_matches AUTO_INCREMENT=1");
  await admin!.query("INSERT INTO professions (id,name) VALUES (42,'Architecte')");
  for (const sql of [...references.data, ...me.data]) await admin!.query(sql);
  await admin!.query("DELETE FROM profiles WHERE id IN (8,12,15,18)");
  await admin!.query("INSERT INTO users (id,name,email,password) VALUES (703,'Synthetic outsider','outsider@example.invalid','synthetic')");
  await cloneProfile("803", 703);
  await admin!.query("INSERT INTO interest_profile (profile_id,interest_id) VALUES (802,8)");
  await admin!.query("INSERT INTO personality_trait_profile (profile_id,personality_trait_id) VALUES (801,41),(801,7),(802,7)");
  await admin!.query(`INSERT INTO profile_photos (id,profile_id,path,is_main,\`order\`)
    VALUES (9101,802,'profile-photos/bob.jpg',1,0)`);
  for (const [id, owner, credential] of [[101,501,actor], [102,702,partner], [103,703,outsider]] as const)
    await admin!.execute(`INSERT INTO personal_access_tokens (id,tokenable_type,tokenable_id,name,token,abilities,created_at)
      VALUES (?,?,?,'auth_token',?,'["*"]','2026-01-01 00:00:00')`,
    [id, "Modules\\Core\\Models\\User", owner, createHash("sha256").update(credential.split("|")[1]).digest("hex")]);
});

afterEach(async () => {
  try { if (created) await admin!.rollback(); }
  finally { vi.restoreAllMocks(); vi.useRealTimers(); vi.unstubAllEnvs(); }
});

describe("matching on isolated migrated MariaDB/MySQL", () => {
  it.each([false, true])("serializes real reciprocal likes (reverse launch=%s) into one accepted row and two directed events", async (reverse) => {
    const write = storage.withWriteDatabase;
    const both = signal();
    const firstLocked = signal();
    let arrivals = 0;
    let transactions = 0;
    // Both independent transactions reach the first account lock before either may acquire it.
    vi.spyOn(storage, "withWriteDatabase").mockImplementation((work, isolation) => {
      const index = transactions++;
      return write(async (db) => work({ ...db,
      async all<Row extends Record<string, unknown>>(sql: string, params: storage.QueryValue[] = []) {
        if (/FROM users WHERE id=\? LIMIT 1 FOR UPDATE/.test(sql) && params[0] === "501") {
          if (++arrivals === 2) both.resolve();
          await bounded(both.promise);
          if (index !== 0) await bounded(firstLocked.promise);
          const result = await db.all<Row>(sql, params);
          if (index === 0) firstLocked.resolve();
          return result;
        }
        return db.all<Row>(sql, params);
      },
      }), isolation);
    });
    const calls = reverse ? [() => like(partner, "801"), () => like()] : [() => like(), () => like(partner, "801")];
    const bodies = await Promise.all(calls.map(async (call) => json(await call(), "like")));
    expect(arrivals).toBe(2);
    expect(bodies.map((body) => body.data.status).sort()).toEqual(["accepted", "pending"]);
    expect(new Set(bodies.map((body) => body.matchId)).size).toBe(1);
    const [match] = await rows("SELECT * FROM user_matches");
    expect(await rows("SELECT * FROM user_matches")).toHaveLength(1);
    // Laravel weights: 25 + 20*(1/2) + 15*(1/2) + 15 + 10 + 5 + 5 + 5 = 82.5 -> 82.
    expect(match).toMatchObject({ profile_id: reverse ? "802" : "801", matched_profile_id: reverse ? "801" : "802",
      status: "accepted", match_score: 82, matched_at: "2026-01-02 03:04:05.987000" });
    const events = await rows("SELECT event_type,match_id,sender_profile_id,recipient_user_id,processed_at FROM matching_events ORDER BY event_type");
    expect(events).toEqual([
      { event_type: "like", match_id: match.id, sender_profile_id: match.profile_id,
        recipient_user_id: String(match.matched_profile_id) === "802" ? "702" : "501", processed_at: null },
      { event_type: "match", match_id: match.id, sender_profile_id: match.matched_profile_id,
        recipient_user_id: String(match.profile_id) === "801" ? "501" : "702", processed_at: null },
    ]);
  });

  it("deduplicates repeated parallel outgoing likes and never touches target activity", async () => {
    const before = await state();
    const bodies = await Promise.all(Array.from({ length: 8 }, async () => json(await like(), "like")));
    expect(new Set(bodies.map((body) => body.matchId)).size).toBe(1);
    expect(bodies.every((body) => body.data.status === "pending" && body.matched === false)).toBe(true);
    expect(await rows("SELECT * FROM user_matches")).toHaveLength(1);
    expect(await rows("SELECT event_type,sender_profile_id,recipient_user_id FROM matching_events"))
      .toEqual([{ event_type: "like", sender_profile_id: "801", recipient_user_id: "702" }]);
    const after = await state();
    expect(after.users).toEqual(before.users.map((row) => String(row.id) === "501"
      ? { ...row, last_seen_at: "2026-01-02 03:04:05.987000" } : row));
    expect(after.personal_access_tokens).toEqual(before.personal_access_tokens.map((row) => String(row.id) === "101"
      ? { ...row, last_used_at: "2026-01-02 03:04:05.987000", updated_at: "2026-01-02 03:04:05.987000" } : row));
    expect(after.profiles).toEqual(before.profiles);
  });

  it.each(["expire", "revoke", "clock"])("revalidates %s after an observed real actor-row lock wait with no mutation/activity", async (kind) => {
    await admin!.query("UPDATE personal_access_tokens SET expires_at='2026-01-02 03:04:06.987000' WHERE id=101");
    const other = await createConnection({ ...mysqlConfig(), database: databaseName, connectTimeout: 5000 });
    const atLock = signal();
    const write = storage.withWriteDatabase;
    vi.spyOn(storage, "withWriteDatabase").mockImplementation((work, isolation) => write(async (db) => {
      await db.run("SET SESSION innodb_lock_wait_timeout=5");
      return work({ ...db,
        async all<Row extends Record<string, unknown>>(sql: string, params: storage.QueryValue[] = []) {
          if (/FROM users WHERE id=\? LIMIT 1 FOR UPDATE/.test(sql) && params[0] === "501") atLock.resolve();
          return db.all<Row>(sql, params);
        },
      });
    }, isolation));
    let pending: Promise<Response> | undefined;
    try {
      await admin!.beginTransaction();
      await rows("SELECT id FROM users WHERE id=501 FOR UPDATE");
      pending = like();
      await bounded(Promise.race([atLock.promise, pending.then(() => { throw new Error("Call completed before actor lock"); })]));
      if (kind === "clock") vi.setSystemTime(new Date("2026-01-02T03:04:07.987Z"));
      else {
        await other.beginTransaction();
        await other.query(kind === "expire" ? "UPDATE personal_access_tokens SET expires_at='2025-01-01' WHERE id=101"
          : "DELETE FROM personal_access_tokens WHERE id=101");
        await other.commit();
      }
      const before = await state();
      await admin!.commit();
      const response = await bounded(pending);
      expect(response.headers.get("WWW-Authenticate")).toBe("Bearer");
      expect(await json(response, "", 401)).toEqual({ message: "Unauthenticated." });
      expect(await state()).toEqual(before);
    } finally {
      await admin!.rollback();
      await pending;
      await other.end();
    }
  });

  it.each(["like", "match"])("rolls back relation and actor activity when the %s outbox SQL trigger fails", async (kind) => {
    if (kind === "match") await json(await like(), "like");
    await admin!.query(`CREATE TRIGGER fail_matching_event BEFORE INSERT ON matching_events
      FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='synthetic matching outbox failure'`);
    try {
      const before = await state();
      vi.spyOn(console, "error").mockImplementation(() => {});
      expect(await json(await (kind === "like" ? like() : like(partner, "801")), "", 503))
        .toEqual({ success: false, message: "Service temporarily unavailable" });
      expect(await state()).toEqual(before);
    } finally { await admin!.query("DROP TRIGGER fail_matching_event"); }
  });

  it.each(["explicit", "reciprocal"])("uses independent persisted score expectations for %s acceptance", async (kind) => {
    const first = await json(await like(), "like");
    expect((await rows("SELECT match_score FROM user_matches"))[0].match_score).toBe(82);
    await admin!.query("UPDATE profiles SET denomination_id=12,faith_level='leader',education_level='master',marital_status='divorced',marriage_intention='few-years',profile_location_id=NULL WHERE id=802");
    const result = kind === "explicit" ? await json(await transition("accept", first.matchId, partner), "transition")
      : await json(await like(partner, "801"), "like");
    // Changed vector: 10 interests + 7.5 traits + 7.5 adjacent faith + 2.5 intention = 27.5 -> 27.
    expect((await rows("SELECT match_score,status FROM user_matches"))[0])
      .toEqual({ match_score: kind === "explicit" ? 82 : 27, status: "accepted" });
    if (kind === "explicit") expect(result.data.matchScore).toBe(82);
    await json(await transition("accept", first.matchId, partner), "transition");
    expect(await rows("SELECT * FROM matching_events")).toHaveLength(2);
  });

  it("projects discovery DTO/schema with its own score, storage URLs and no target activity", async () => {
    await admin!.query("UPDATE profiles SET is_active=0 WHERE id=803");
    const before = await state();
    vi.stubEnv("PUBLIC_STORAGE_URL", "https://media.example.invalid/private");
    const body = await json(await discoveryGET(request("matches?limit=%2B0001&verified=1&gender=female&days[]=ignored")), "discovery");
    // Discovery's separate weights: round(30*1/2) + 25 + 15 + 30 = 85, not persisted 82.
    expect(body).toEqual({ success: true, data: [{ id: 802, firstName: "Bob", lastName: "Private", age: 32,
      bio: "Synthetic private bio", favoriteBibleVerse: "Private test verse", matchScore: 85, isVerified: false,
      isActive: true, profileImage: "http://localhost:3000/storage/profile-photos/bob.jpg",
      photos: [{ id: 9101, url: "http://localhost:3000/storage/profile-photos/bob.jpg", isMain: true }],
      interests: ["Art"], location: "Douala", locationFull: "Douala, Littoral", distance: null,
      occupation: "Architecte", denomination: "Communaute B", educationLevel: "bachelor", height: 180,
    }], meta: { count: 1, limit: "+0001" } });
    expect(await json(await discoverGET(request("matches/discover?limit=%2B0001")), "discovery")).toEqual(body);
    expect((await state()).users.filter((row) => String(row.id) !== "501"))
      .toEqual(before.users.filter((row) => String(row.id) !== "501"));
    expect((await state()).personal_access_tokens.filter((row) => String(row.id) !== "101"))
      .toEqual(before.personal_access_tokens.filter((row) => String(row.id) !== "101"));
  });

  it("applies exact DOB boundaries, gender/activity/deletion and bidirectional blocks, not swipe exclusions", async () => {
    await admin!.query("UPDATE profiles SET looking_for_gender='female',is_active=0 WHERE id=801");
    await admin!.query("UPDATE profiles SET is_active=0 WHERE id=803");
    const candidates = [
      ["810", "2001-01-02", ""], ["811", "1986-01-02", ""],
      ["812", "2001-01-03", ""], ["813", "1986-01-01", ""],
      ["814", "1993-04-20", "gender='female'"], ["815", "1993-04-20", "is_active=0"],
      ["816", "1993-04-20", "deleted_at='2026-01-01'"],
      ["817", "1993-04-20", ""], ["818", "1993-04-20", ""],
      ["819", "1993-04-20", ""], ["820", "1993-04-20", ""], ["821", "1993-04-20", ""],
    ];
    for (const [id, birth, extra] of candidates) {
      await cloneProfile(id);
      await admin!.execute(`UPDATE profiles SET date_of_birth=?${extra ? `,${extra}` : ""} WHERE id=?`, [birth, id]);
    }
    await admin!.query(`INSERT INTO user_matches (profile_id,matched_profile_id,status,deleted_at) VALUES
      (801,817,'blocked',NULL),(818,801,'blocked',NULL),(801,819,'pending',NULL),
      (820,801,'accepted',NULL),(801,821,'declined',NULL),(801,810,'blocked','2026-01-01')`);
    const body = await json(await discoveryGET(request("matches?limit=1000000")), "discovery");
    expect(body.data.map((profile: { id: number }) => profile.id).sort()).toEqual([802,810,811,819,820,821]);
    expect(body.meta).toEqual({ count: 6, limit: "1000000" });
    expect(await json(await discoveryGET(request("matches?limit=0")), "discovery"))
      .toEqual({ success: true, data: [], meta: { count: 0, limit: "0" } });
    const tail = await json(await discoveryGET(request("matches?limit=-2")), "discovery");
    expect(tail.data).toEqual(body.data.slice(-2));
    expect(tail.meta).toEqual({ count: 2, limit: "-2" });
  });

  it.each(["limit=1.5", "limit=", "limit=1&limit=2", "limit[]=2", "limit=9007199254740992"])("rejects invalid discovery query %s without activity", async (query) => {
    const before = await state();
    const body = await json(await discoveryGET(request(`matches?${query}`)), "", 422);
    expect(body).toEqual({ success: false, message: "The given data was invalid.", errors: { limit: ["The limit must be an integer."] } });
    expect(await state()).toEqual(before);
  });

  it("isolates sent/recipient/accepted collections and enforces recipient-only transitions", async () => {
    const first = await json(await like(), "like");
    await cloneProfile("804");
    await admin!.query(`INSERT INTO user_matches (profile_id,matched_profile_id,status,matched_at)
      VALUES (803,804,'accepted','2026-01-02 03:04:05.987000')`);
    const sent = await json(await sentGET(request("matches/sent")), "collection");
    expect(sent.data).toHaveLength(1);
    expect(sent.data[0]).toMatchObject({ id: Number(first.matchId), profile: { id: 801 }, matchedProfile: { id: 802 },
      matchScore: 82, status: "pending", isPending: true, isAccepted: false });
    expect((await json(await requestsGET(request("matches/requests")), "collection")).data).toEqual([]);
    expect((await json(await requestsGET(request("matches/requests", partner)), "collection")).data).toEqual(sent.data);
    expect(await json(await likesGET(request("matches/who-liked-me", partner)), "likes"))
      .toEqual({ success: true, data: sent.data, meta: { count: 1 } });
    expect((await json(await sentGET(request("matches/sent", partner)), "collection")).data).toEqual([]);
    const before = await state();
    for (const action of ["accept", "decline"] as const) await json(await transition(action, first.matchId), "", 403);
    for (const action of ["accept", "decline", "block", "unmatch"] as const)
      await json(await transition(action, first.matchId, outsider), "", 403);
    expect(await state()).toEqual(before);
    await json(await transition("accept", first.matchId, partner), "transition");
    const own = await json(await matchesGET(request("matches/my-matches")), "collection");
    expect(own.data).toHaveLength(1);
    expect((await json(await matchesGET(request("matches/my-matches", partner)), "collection")).data).toEqual(own.data);
    expect(await json(await aliasGET(request("my-matches")), "collection")).toEqual(own);
    const unrelated = await json(await matchesGET(request("matches/my-matches", outsider)), "collection");
    expect(unrelated.data).toHaveLength(1);
    expect(unrelated.data[0]).toMatchObject({ profile: { id: 803 }, matchedProfile: { id: 804 } });
    await admin!.query("UPDATE user_matches SET matched_at='2025-12-26 03:04:05.987000'");
    const recent = await json(await recentGET(request("matches/recent?days=%2B007&limit=-1")), "recent");
    expect(recent.meta).toEqual({ count: 1, days: "+007", limit: "-1" });
    await admin!.query("UPDATE user_matches SET matched_at='2025-12-26 03:04:05.986999'");
    expect((await json(await recentGET(request("matches/recent")), "recent")).data).toEqual([]);
  });

  it("keeps pass directed, status-preserving likes, blocks and soft-deleted relations/profiles", async () => {
    const first = await json(await like(partner, "801"), "like");
    await json(await pass(), "message");
    expect(await rows("SELECT profile_id,matched_profile_id,status,match_score FROM user_matches ORDER BY profile_id"))
      .toEqual([{ profile_id: "801", matched_profile_id: "802", status: "declined", match_score: null },
        { profile_id: "802", matched_profile_id: "801", status: "pending", match_score: 82 }]);
    await json(await pass(), "message");
    expect(await rows("SELECT * FROM user_matches")).toHaveLength(2);
    expect(await rows("SELECT * FROM matching_events")).toHaveLength(1);
    await json(await transition("block", first.matchId), "transition");
    expect((await json(await like(partner, "801"), "like")).data.status).toBe("blocked");
    expect((await json(await discoveryGET(request("matches")), "discovery")).data.map((p: { id: number }) => p.id)).not.toContain(802);
    await json(await pass(partner, "801"), "message");
    expect((await rows("SELECT status FROM user_matches WHERE id=?", [first.matchId]))[0].status).toBe("declined");
    await json(await transition("accept", first.matchId), "", 400);
    await json(await transition("unmatch", first.matchId), "message");
    await json(await transition("block", first.matchId), "", 404);
    await admin!.query("UPDATE profiles SET deleted_at='2026-01-01' WHERE id=802");
    const before = await state();
    await json(await like(), "", 404);
    await json(await pass(), "", 404);
    expect(await state()).toEqual(before);
  });

  it("binds exact unsigned BIGINT profile and relation IDs, never their rounded neighbor", async () => {
    const exact = "9007199254740993";
    const neighbor = "9007199254740992";
    await cloneProfile(neighbor);
    await cloneProfile(exact);
    const write = storage.withWriteDatabase;
    const bindings: storage.QueryValue[][] = [];
    vi.spyOn(storage, "withWriteDatabase").mockImplementation((work, isolation) => write(async (db) => work({ ...db,
      async all<Row extends Record<string, unknown>>(sql: string, params: storage.QueryValue[] = []) {
        if (/FROM profiles p WHERE p.id=\?/.test(sql) || /FROM user_matches m WHERE m.id=\?/.test(sql)) bindings.push(params);
        return db.all<Row>(sql, params);
      },
    }), isolation));
    const body = await json(await like(actor, exact), "like");
    expect((await rows("SELECT CAST(matched_profile_id AS CHAR) AS target FROM user_matches"))[0].target).toBe(exact);
    expect(bindings.some((params) => params.includes(exact))).toBe(true);
    expect(bindings.some((params) => params.includes(neighbor))).toBe(false);
    await admin!.query("DELETE FROM matching_events");
    await admin!.execute("UPDATE user_matches SET id=? WHERE id=?", [exact, body.matchId]);
    await admin!.execute("INSERT INTO user_matches (id,profile_id,matched_profile_id,status) VALUES (?,803,802,'pending')", [neighbor]);
    await json(await transition("unmatch", exact), "message");
    expect((await rows("SELECT deleted_at FROM user_matches WHERE id=?", [exact]))[0].deleted_at).not.toBeNull();
    expect((await rows("SELECT deleted_at FROM user_matches WHERE id=?", [neighbor]))[0].deleted_at).toBeNull();
    const before = await state();
    await json(await like(actor, "18446744073709551615"), "", 404);
    await json(await transition("unmatch", "18446744073709551615"), "", 404);
    expect(bindings.filter((params) => params.includes("18446744073709551615"))).toHaveLength(2);
    await json(await like(actor, "18446744073709551616"), "", 404);
    expect(await state()).toEqual(before);
  });

  it("passes an accepted outgoing pair without clearing historical score/time, allows self-pass and keeps declined likes unchanged", async () => {
    const first = await json(await like(), "like");
    await json(await transition("accept", first.matchId, partner), "transition");
    const events = await rows("SELECT * FROM matching_events ORDER BY id");
    await json(await pass(), "message");
    expect(await rows("SELECT status,match_score,matched_at FROM user_matches"))
      .toEqual([{ status: "declined", match_score: 82, matched_at: "2026-01-02 03:04:05.987000" }]);
    expect((await json(await like(), "like")).data).toEqual({ status: "declined" });
    await json(await pass(actor, "801"), "message");
    expect(await rows("SELECT status,match_score FROM user_matches WHERE profile_id=matched_profile_id"))
      .toEqual([{ status: "declined", match_score: null }]);
    expect(await rows("SELECT * FROM matching_events ORDER BY id")).toEqual(events);
    await admin!.query("UPDATE profiles SET deleted_at='2026-01-01' WHERE id=802");
    await admin!.query("UPDATE user_matches SET status='accepted' WHERE profile_id<>matched_profile_id");
    const collection = await json(await matchesGET(request("matches/my-matches")), "collection");
    expect(collection.data).toHaveLength(1);
    expect(collection.data[0]).toMatchObject({ profile: { id: 801 }, matchedProfile: null });
  });

  it("exposes the documented archived-pair uniqueness limitation as a safe 503 with full rollback", async () => {
    const first = await json(await like(), "like");
    await json(await transition("unmatch", first.matchId), "message");
    const before = await state();
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await json(await like(), "", 503)).toEqual({ success: false, message: "Service temporarily unavailable" });
    expect(await state()).toEqual(before);
  });

  it("serializes account deletion behind matching and erases both directions without touching an unrelated pair", async () => {
    await admin!.execute("UPDATE users SET password=? WHERE id=501", [sessionHash]);
    await admin!.query("DELETE FROM profile_photos WHERE profile_id=801");
    await cloneProfile("804");
    await admin!.query(`INSERT INTO user_matches (profile_id,matched_profile_id,status,deleted_at) VALUES
      (802,801,'pending',NULL),(801,803,'blocked','2026-01-01'),
      (802,803,'accepted',NULL),(803,804,'pending',NULL)`);
    await admin!.query(`INSERT INTO matching_events (id,event_type,match_id,sender_profile_id,recipient_user_id,created_at)
      SELECT UUID(),'like',id,profile_id,703,'2026-01-01' FROM user_matches WHERE profile_id IN (801,802) AND matched_profile_id=803`);
    const peerRows = await rows("SELECT * FROM user_matches WHERE profile_id<>801 AND matched_profile_id<>801 ORDER BY id");
    const peerEvents = await rows("SELECT * FROM matching_events WHERE sender_profile_id<>801 ORDER BY id");
    const peerUsers = await rows("SELECT * FROM users WHERE id<>501 ORDER BY id");
    const locked = signal();
    const release = signal();
    const deletionWaiting = signal();
    const write = storage.withWriteDatabase;
    vi.spyOn(storage, "withWriteDatabase").mockImplementation((work, isolation) => write(async (db) => {
      await db.run("SET SESSION innodb_lock_wait_timeout=5");
      return work({ ...db,
        async all<Row extends Record<string, unknown>>(sql: string, params: storage.QueryValue[] = []) {
          if (/SELECT password,email FROM users.*FOR UPDATE/.test(sql)) deletionWaiting.resolve();
          const result = await db.all<Row>(sql, params);
          if (/SELECT id FROM users WHERE id=\? LIMIT 1 FOR UPDATE/.test(sql) && params[0] === "501") {
            locked.resolve();
            await bounded(release.promise);
          }
          return result;
        },
      });
    }, isolation));
    const matching = likeProfile(actor, "802");
    let deletion: Promise<void> | undefined;
    // Attach rejection handlers immediately so a synchronization failure cannot leak a running transaction.
    const matchingResult = matching.then((value) => ({ value }), (error: unknown) => ({ error }));
    let deletionResult: Promise<{ error?: unknown }> | undefined;
    try {
      await bounded(Promise.race([locked.promise, matching.then(() => { throw new Error("Matching did not pause"); })]));
      deletion = deleteOwnAccount(actor, { password: sessionPassword });
      deletionResult = deletion.then(() => ({}), (error: unknown) => ({ error }));
      await bounded(Promise.race([deletionWaiting.promise, deletion.then(() => { throw new Error("Deletion bypassed account lock"); })]));
      release.resolve();
      expect(await bounded(matchingResult)).toMatchObject({ value: { data: { status: "accepted" } } });
      const erased = await bounded(deletionResult);
      if (erased.error) throw erased.error;
      expect(await rows("SELECT * FROM users WHERE id=501")).toEqual([]);
      expect(await rows("SELECT * FROM profiles WHERE user_id=501")).toEqual([]);
      expect(await rows("SELECT * FROM personal_access_tokens WHERE tokenable_id=501")).toEqual([]);
      expect(await rows("SELECT * FROM matching_events ORDER BY id")).toEqual(peerEvents);
      expect(await rows("SELECT * FROM user_matches ORDER BY id")).toEqual(peerRows);
      expect(await rows("SELECT * FROM users WHERE id<>501 ORDER BY id")).toEqual(peerUsers);
      expect(await rows("SELECT * FROM auth_account_deletions")).toHaveLength(1);
    } finally {
      release.resolve();
      await matchingResult;
      await deletionResult;
    }
  });
});
