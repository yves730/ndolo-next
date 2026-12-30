import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import references from "./fixtures/public-references.json";
import me from "./fixtures/auth-me.json";
import { authSchema } from "./support/sanctum-schema";
import type { QueryValue, WriteDatabase } from "@/server/database";

vi.mock("server-only", () => ({}));

import { getConversations, getHistory, projectHistoryMessage } from "@/server/messaging-queries";
import { projectMatchRecord } from "@/server/matching-queries";
import { UnauthenticatedError } from "@/server/auth/errors";
import * as storage from "@/server/database";

const now = new Date("2026-01-02T12:00:00.000Z");
const credential = "101|messaging-queries-actor";
let db: Database.Database;
let database: WriteDatabase;

beforeEach(() => {
  vi.stubEnv("APP_URL", "https://app.example.invalid");
  vi.stubEnv("PUBLIC_STORAGE_URL", "https://cdn.example.invalid/media");
  db = new Database(":memory:");
  db.pragma("foreign_keys=ON");
  db.exec("CREATE TABLE professions (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE)");
  db.exec("INSERT INTO professions VALUES (42,'Architecte')");
  for (const sql of [...references.schema, ...authSchema.schema, ...me.sqliteSchema, ...references.data, ...me.data]) db.exec(sql);
  db.exec(`INSERT INTO users (id,name,email,password,last_seen_at) VALUES
    (703,'Third','third@example.invalid','THIRD_PRIVATE_PASSWORD','2026-01-02 11:55:00');
    INSERT INTO profiles (id,user_id,first_name,last_name,date_of_birth) VALUES (803,703,'Third','Person','1990-01-01')`);
  for (const [tokenId, owner, secret] of [[101, 501, "messaging-queries-actor"], [102, 702, "messaging-queries-peer"], [103, 703, "messaging-queries-third"]] as const) {
    db.prepare(`INSERT INTO personal_access_tokens (id,tokenable_type,tokenable_id,name,token,abilities,created_at)
      VALUES (?,?,?,'auth_token',?,'["*"]','2026-01-01 00:00:00')`)
      .run(tokenId, "Modules\\Core\\Models\\User", owner, createHash("sha256").update(secret).digest("hex"));
  }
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

function match(id: number | bigint, from = 801, to = 802, status = "accepted", deleted: string | null = null) {
  db.prepare(`INSERT INTO user_matches (id,profile_id,matched_profile_id,status,message,created_at,updated_at,deleted_at)
    VALUES (?,?,?,?,'Original like','2025-12-01 00:00:00',NULL,?)`).run(id, from, to, status, deleted);
}

function message(id: number | bigint, matchId: number | bigint | null = 11, from = 802, to = 801,
  created: string | null = "2026-01-02 11:00:00.123456", blocked = 0, read = 0, deleted: string | null = null) {
  db.prepare(`INSERT INTO messages (id,match_id,sender_profile_id,receiver_profile_id,content,created_at,is_blocked,is_read,deleted_at)
    VALUES (?,?,?,?,?,?,?,?,?)`).run(id, matchId, from, to, `Message ${id}`, created, blocked, read, deleted);
}

function activity() {
  return {
    users: db.prepare("SELECT * FROM users ORDER BY id").all(),
    tokens: db.prepare("SELECT * FROM personal_access_tokens ORDER BY id").all(),
  };
}

describe("conversation reads with real authentication and schema 012", () => {
  it("keeps accepted empty matches and pending visible messages with legacy and oriented mobile fields", async () => {
    match(11, 802, 801, "pending");
    match(12, 801, 803);
    match(13, 802, 803);
    message(1011);
    message(1012, 11, 801, 802, "2026-01-02 11:01:00", 0, 0);
    message(1013, 11, 802, 801, "2026-01-02 11:02:00", 1);
    message(1014, 11, 802, 801, "2026-01-02 11:03:00", 0, 0, "2026-01-02");
    db.exec("UPDATE users SET last_seen_at='2026-01-02 11:55:00.000001' WHERE id=702");
    const result = await getConversations(credential, now);
    expect(result.data.map((item) => item.id)).toEqual(["11", "12"]);
    expect(result.data[0]).toMatchObject({
      id: "11", user: { id: "802", firstName: "Bob", lastName: "Private", profileImage: null, isOnline: true },
      profile: { id: 802 }, matchedProfile: { id: 801, photo: { url: "https://cdn.example.invalid/media/profile-photos/main.jpg" } },
      message: "Original like", content: "Message 1012", lastMessage: "Message 1012", timestamp: "11:01", unreadCount: 2,
      isToday: true, status: "pending", isPending: true,
    });
    expect(result.data[0].profile).not.toHaveProperty("photo");
    expect(result.data[1]).toMatchObject({
      id: "12", user: { id: "803", isOnline: false }, content: null, lastMessage: "", timestamp: "", isToday: false, unreadCount: 0,
    });
    const legacy = await projectMatchRecord(database, {
      id: "11", profile_id: "802", matched_profile_id: "801", status: "pending", message: "Original like",
      match_score: null, matched_at: null, created_at: "2025-12-01 00:00:00", updated_at: null,
    }, now);
    expect(legacy.matchedProfile).not.toHaveProperty("photo");
    const serialized = JSON.stringify(result);
    for (const secret of ["email", "password", "remember_token", "phone_verification_code", "push_token", "SYNTHETIC_", "THIRD_PRIVATE"]) {
      expect(serialized).not.toContain(secret);
    }
    expect(Object.keys(result)).toEqual(["success", "data"]);
  });

  it("selects only own live pending/accepted matches, dropping pending without visible messages and missing/deleted peers", async () => {
    match(11, 801, 802, "pending");
    match(12, 801, 803, "pending");
    match(13, 802, 801, "blocked");
    match(14, 803, 801, "declined");
    match(15, 802, 803);
    match(16, 803, 802);
    message(1, 11, 802, 801, undefined, 1);
    message(2, 12, 803, 801, undefined, 0, 0, "2026-01-02");
    expect(await getConversations(credential, now)).toEqual({ success: true, data: [] });
    db.exec("UPDATE user_matches SET status='accepted' WHERE id IN (11,12)");
    expect((await getConversations(credential, now)).data.map((item) => item.id)).toEqual(["11", "12"]);
    db.exec("UPDATE profiles SET deleted_at='2026-01-02' WHERE id=803");
    expect((await getConversations(credential, now)).data.map((item) => item.id)).toEqual(["11"]);
    db.exec("UPDATE user_matches SET deleted_at='2026-01-02' WHERE id=11");
    expect((await getConversations(credential, now)).data).toEqual([]);
    db.pragma("foreign_keys=OFF");
    db.exec("UPDATE user_matches SET deleted_at=NULL,matched_profile_id=999 WHERE id=11");
    db.pragma("foreign_keys=ON");
    expect((await getConversations(credential, now)).data).toEqual([]);
  });

  it("uses created_at for latest message, then whole seconds and stable ties for final ordering", async () => {
    match(11); match(12, 803, 801); match(13, 802, 801);
    message(901, 11, 802, 801, "2026-01-02 11:00:00.100000");
    message(902, 11, 802, 801, "2026-01-01 11:00:00");
    message(903, 12, 803, 801, "2026-01-02 11:00:00.900000");
    message(904, 13, 802, 801, "2026-01-02 11:00:01");
    const all = database.all.bind(database);
    vi.spyOn(database, "all").mockImplementation(async (sql, params) => {
      const rows = await all(sql, params);
      return sql.includes("FROM user_matches m") ? rows.sort((a, b) => Number(a.id) - Number(b.id)) : rows;
    });
    const result = await getConversations(credential, now);
    expect(result.data.map((item) => item.id)).toEqual(["13", "11", "12"]);
    expect(result.data[1].lastMessage).toBe("Message 901");
  });

  it.each([
    ["2026-01-02 04:07:00", "04:07", true], ["2026-01-01 12:00:00", "Yesterday", false],
    ["2025-12-29 10:00:00", "Monday", false], ["2026-01-04 10:00:00", "Sunday", false],
    ["2025-12-28 10:00:00", "28/12/2025", false], [null, "", false],
  ])("formats source UTC date %s as %s", async (created, expected, isToday) => {
    match(11); message(1, 11, 802, 801, created);
    expect((await getConversations(credential, now)).data[0]).toMatchObject({ timestamp: expected, isToday });
  });

  it("uses APP_URL/path, source photo order for fallback, and main-only CDN photo aliases", async () => {
    match(11, 802, 801);
    db.exec(`INSERT INTO profile_photos (id,profile_id,path,is_main,\`order\`) VALUES
      (9010,802,'profile-photos/first.jpg',0,50),(9011,802,'profile-photos/other.jpg',0,0)`);
    const first = (await getConversations(credential, now)).data[0];
    expect(first.user.profileImage).toBe("https://app.example.invalid/profile-photos/other.jpg");
    expect(first.profile?.profileImage).toBeNull();
    expect(first.profile).not.toHaveProperty("photo");
    db.exec("UPDATE profile_photos SET is_main=1 WHERE id=9010");
    const main = (await getConversations(credential, now)).data[0];
    expect(main.user.profileImage).toBe("https://app.example.invalid/profile-photos/first.jpg");
    expect(main.profile).toMatchObject({ photo: { url: "https://cdn.example.invalid/media/profile-photos/first.jpg" } });
    db.exec("UPDATE profiles SET user_id=NULL WHERE id=802");
    expect((await getConversations(credential, now)).data[0].user.isOnline).toBe(false);
  });

  it.each([
    [null, false], ["2026-01-02 11:54:59.999999", false], ["2026-01-02 11:55:00.000000", false],
    ["2026-01-02 11:55:00.000001", true], ["2026-01-02 12:00:00.000000", true],
    ["2026-01-02 12:04:59.999999", true], ["2026-01-02 12:05:00.000000", true],
    ["2026-01-02 12:05:00.000001", true], ["2027-01-02 12:00:00.000000", true],
  ])("keeps Carbon 3 signed online semantics for last_seen_at=%s", async (seen, expected) => {
    match(11);
    db.prepare("UPDATE users SET last_seen_at=? WHERE id=702").run(seen);
    expect((await getConversations(credential, now)).data[0].user.isOnline).toBe(expected);
  });

  it("does not cap conversations", async () => {
    for (let index = 0; index < 65; index++) {
      db.prepare("INSERT INTO profiles (id,first_name,last_name,date_of_birth) VALUES (?,'Peer','Person','1990-01-01')").run(900 + index);
      match(100 + index, 801, 900 + index);
    }
    expect((await getConversations(credential, now)).data).toHaveLength(65);
  });

  it("refuses unsafe match and nested profile IDs without activity changes", async () => {
    match(BigInt("9007199254740993"));
    const before = activity();
    await expect(getConversations(credential, now)).rejects.toThrow("Invalid matching storage data");
    expect(activity()).toEqual(before);
    db.exec(`DELETE FROM user_matches;
      INSERT INTO profiles (id,first_name,last_name,date_of_birth) VALUES (9007199254740993,'Unsafe','Peer','1990-01-01');
      INSERT INTO user_matches (id,profile_id,matched_profile_id,status) VALUES (11,801,9007199254740993,'accepted')`);
    await expect(getConversations(credential, now)).rejects.toThrow("Invalid matching storage data");
    expect(activity()).toEqual(before);
  });
});

describe("complete chronological history", () => {
  it.each(["pending", "accepted", "blocked", "declined"])("permits %s participants in either orientation without reading messages", async (status) => {
    match(11, 802, 801, status);
    message(1, 11, 802, 801, "2026-01-02 11:00:00.123456");
    message(2, 11, 801, 802, "2026-01-01 11:00:00.000001", 0, 1);
    message(3, 11, 802, 801, undefined, 1);
    message(4, 11, 802, 801, undefined, 0, 0, "2026-01-02");
    message(5, null);
    const before = db.prepare("SELECT * FROM messages ORDER BY id").all();
    const expected = { success: true, messages: [
      { id: 2, content: "Message 2", sender_id: 801, receiver_id: 802, is_blocked: false, is_read: true, message_type: "text", created_at: "2026-01-01T11:00:00.000001Z" },
      { id: 1, content: "Message 1", sender_id: 802, receiver_id: 801, is_blocked: false, is_read: false, message_type: "text", created_at: "2026-01-02T11:00:00.123456Z" },
    ] };
    expect(await getHistory(credential, "00011", now)).toEqual(expected);
    expect(await getHistory("102|messaging-queries-peer", "11", now)).toEqual(expected);
    expect(db.prepare("SELECT * FROM messages ORDER BY id").all()).toEqual(before);
    db.exec("UPDATE profiles SET deleted_at='2026-01-02' WHERE id=802");
    expect(await getHistory(credential, "11", now)).toEqual(expected);
  });

  it("returns every row beyond mobile's 50 and keeps other match IDs isolated", async () => {
    match(11); match(12, 801, 803);
    for (let index = 1; index <= 120; index++) message(index, 11, index % 2 ? 801 : 802, index % 2 ? 802 : 801,
      `2026-01-02 11:00:00.${String(index).padStart(6, "0")}`);
    message(121, 12, 803, 801);
    const result = await getHistory(credential, "11", now);
    expect(result.messages.map((item) => item.id)).toEqual(Array.from({ length: 120 }, (_, index) => index + 1));
  });

  it("returns exact source 403 for missing, archived, intruder and invalid IDs with no activity writes", async () => {
    match(11); match(12, 802, 803); match(13, 801, 803, "accepted", "2026-01-02");
    const before = activity();
    for (const value of ["999", "12", "13", "501", "801", "0", "-11", "11.0", "1e1", " 11", "11\n", "11 OR 1=1", "18446744073709551616"]) {
      await expect(getHistory(credential, value, now)).rejects.toMatchObject({
        status: 403, body: { success: false, message: "Match introuvable ou vous n'\u00eates pas autoris\u00e9 \u00e0 voir cette conversation" },
      });
    }
    await expect(getHistory("103|messaging-queries-third", "11", now)).rejects.toMatchObject({ status: 403 });
    expect(activity()).toEqual(before);
  });

  it("binds unsafe route IDs exactly without rounding to another match", async () => {
    match(BigInt("9007199254740992"));
    await expect(getHistory(credential, "9007199254740993", now)).rejects.toMatchObject({ status: 403 });
    await expect(getHistory(credential, "9007199254740992", now)).rejects.toThrow("Invalid messaging storage data");
  });

  it("fails the complete read rather than leaking or silently dropping a corrupt third-party message", async () => {
    match(11); message(1); message(2, 11, 803, 801);
    const before = activity();
    await expect(getHistory(credential, "11", now)).rejects.toThrow("Invalid messaging storage data");
    await expect(getConversations(credential, now)).rejects.toThrow("Invalid messaging storage data");
    expect(activity()).toEqual(before);
  });

  it("refuses unsafe message IDs in both projections rather than rounding JSON numbers", async () => {
    match(11); message(BigInt("9007199254740993"));
    const before = activity();
    await expect(getHistory(credential, "11", now)).rejects.toThrow("Invalid messaging storage data");
    await expect(getConversations(credential, now)).rejects.toThrow("Invalid messaging storage data");
    expect(activity()).toEqual(before);
  });
});

describe("read authentication, revalidation and side effects", () => {
  it("requires auth before ID validation and rejects unconfigured actor but permits an empty account", async () => {
    const before = activity();
    await expect(getConversations("101|wrong", now)).rejects.toBeInstanceOf(UnauthenticatedError);
    await expect(getHistory("101|wrong", "invalid", now)).rejects.toBeInstanceOf(UnauthenticatedError);
    expect(activity()).toEqual(before);
    expect(await getConversations(credential, now)).toEqual({ success: true, data: [] });
    match(11);
    expect(await getHistory(credential, "11", now)).toEqual({ success: true, messages: [] });
    db.exec("UPDATE profiles SET deleted_at='2026-01-02' WHERE id=801");
    await expect(getConversations(credential, now)).rejects.toMatchObject({ status: 400, body: { success: false, message: "Profil non configur\u00e9" } });
    await expect(getHistory(credential, "invalid", now)).rejects.toMatchObject({ status: 400 });
  });

  it.each(["inbox", "history"])("updates only actor activity for %s, with no match/message/event changes", async (kind) => {
    match(11); message(1);
    const peer = db.prepare("SELECT * FROM users WHERE id<>501 ORDER BY id").all();
    const rows = ["user_matches", "messages", "message_events"].map((table) => db.prepare(`SELECT * FROM ${table}`).all());
    const all = vi.spyOn(database, "all");
    if (kind === "inbox") await getConversations(credential, now);
    else await getHistory(credential, "11", now);
    expect(db.prepare("SELECT * FROM users WHERE id<>501 ORDER BY id").all()).toEqual(peer);
    expect(["user_matches", "messages", "message_events"].map((table) => db.prepare(`SELECT * FROM ${table}`).all())).toEqual(rows);
    expect(db.prepare("SELECT last_seen_at FROM users WHERE id=501").get()).toEqual({ last_seen_at: "2026-01-02 12:00:00.000000" });
    expect(db.prepare("SELECT last_used_at FROM personal_access_tokens WHERE id=101").get()).toEqual({ last_used_at: "2026-01-02 12:00:00.000000" });
    const accountLocks = all.mock.calls.filter(([sql]) => sql.startsWith("SELECT id FROM users WHERE id=?"));
    expect(accountLocks.map(([, params]) => params)).toEqual([[BigInt(501)]]);
    expect(all.mock.calls.some(([sql]) => sql.includes("FOR UPDATE"))).toBe(false);
  });

  it.each(["inbox", "history"])("revalidates a fresh clock after %s projection and rolls back expired activity", async (kind) => {
    match(11); message(1);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    db.exec("UPDATE personal_access_tokens SET expires_at='2026-01-02 12:00:01' WHERE id=101");
    const before = activity();
    const all = database.all.bind(database);
    vi.spyOn(database, "all").mockImplementation(async (sql, params) => {
      const result = await all(sql, params);
      if (sql.includes("FROM messages")) vi.setSystemTime(new Date(now.getTime() + 1001));
      return result;
    });
    await expect(kind === "inbox" ? getConversations(credential) : getHistory(credential, "11")).rejects.toBeInstanceOf(UnauthenticatedError);
    expect(activity()).toEqual(before);
  });

  it("samples the context clock after the actor lock wait for online and display time", async () => {
    match(11); message(1, 11, 802, 801, "2026-01-01 23:59:00");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T23:59:59Z"));
    db.exec("UPDATE users SET last_seen_at='2026-01-01 23:56:00' WHERE id=702");
    const all = database.all.bind(database);
    vi.spyOn(database, "all").mockImplementation(async (sql, params) => {
      const result = await all(sql, params);
      if (sql.startsWith("SELECT id FROM users WHERE id=?")) vi.setSystemTime(new Date("2026-01-02T00:02:00Z"));
      return result;
    });
    expect((await getConversations(credential)).data[0]).toMatchObject({ timestamp: "Yesterday", isToday: false, user: { isOnline: false } });
  });

  it.each(["inbox", "history"])("does not lock the peer, match or profiles on the MySQL %s path", async (kind) => {
    match(11); message(1);
    database.dialect = "mysql";
    const all = database.all.bind(database);
    const calls = vi.spyOn(database, "all").mockImplementation((sql, params) => all(sql.replace(/ FOR UPDATE$/, ""), params));
    if (kind === "inbox") await getConversations(credential, now);
    else await getHistory(credential, "11", now);
    const locks = calls.mock.calls.filter(([sql]) => sql.endsWith(" FOR UPDATE"));
    expect(locks.some(([sql, params]) => sql.startsWith("SELECT id FROM users") && params?.[0] === "501")).toBe(true);
    for (const [sql] of locks) expect(sql.includes("FROM users WHERE id=?") || sql.includes("FROM personal_access_tokens")).toBe(true);
    expect(locks.some(([, params]) => params?.[0] === "702" || params?.[0] === "802" || params?.[0] === "11")).toBe(false);
  });
});

describe("minimal history projection", () => {
  const row = { id: "1", content: "Hello", sender_profile_id: "801", receiver_profile_id: "802", is_blocked: 0, is_read: 0,
    message_type: "text", created_at: "2026-01-02 03:04:05.123456", email: "private@example.invalid", attachments: "private" };

  it.each(["text", "image", "audio", "prayer", "verse", "system"])("retains source %s type and nullable created_at only", (message_type) => {
    expect(projectHistoryMessage({ ...row, message_type, created_at: null })).toEqual({
      id: 1, content: "Hello", sender_id: 801, receiver_id: 802, is_blocked: false, is_read: false, message_type, created_at: null,
    });
    expect(projectHistoryMessage({ ...row, created_at: "2026-01-02T04:04:05.123456+01:00" }).created_at).toBe("2026-01-02T03:04:05.123456Z");
  });

  it.each([
    { id: "9007199254740993" }, { sender_profile_id: "9007199254740993" }, { receiver_profile_id: "9007199254740993" },
    { id: 0 }, { content: null }, { message_type: "unknown" }, { is_read: 2 }, { is_blocked: 1 },
    { created_at: "2026-02-30 00:00:00" }, { created_at: "2026-01-02T00:00:00+24:00" }, { created_at: new Date(NaN) },
  ])("fails corrupt fields without a partial DTO: %j", (patch) => {
    expect(() => projectHistoryMessage({ ...row, ...patch })).toThrow("Invalid messaging storage data");
  });
});
