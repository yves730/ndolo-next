import { createHash, randomBytes } from "node:crypto";
import { setImmediate } from "node:timers/promises";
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
import { sessionHash, sessionPassword } from "../support/session-fixture";

vi.mock("server-only", () => ({}));

import * as storage from "@/server/database";
import { sendTextMessage } from "@/server/messaging-send";
import { getConversations, getHistory } from "@/server/messaging-queries";
import { parseMessageInput, type MessageInput } from "@/server/messaging-input";
import { transitionMatch } from "@/server/matching-mutations";
import { deleteOwnAccount } from "@/server/auth/account-deletion";
import { assertAccountDeletionSchema } from "@/server/auth/account-deletion-guard";
import { UnauthenticatedError } from "@/server/auth/errors";
import { POST as messagesPOST } from "@/app/api/v1/messages/route";
import { GET as conversationsGET } from "@/app/api/v1/messages/conversations/route";
import { GET as historyGET } from "@/app/api/v1/messages/conversation/[matchId]/route";

const databaseName = `ndolo_next_test_${process.pid}_${randomBytes(6).toString("hex")}`;
const now = new Date("2026-01-02T03:04:05.987Z");
const actor = "101|synthetic-messaging-actor";
const peer = "102|synthetic-messaging-peer";
const third = "103|synthetic-messaging-third";
const time = "2026-01-02 03:04:05.987000";
const isoTime = "2026-01-02T03:04:05.987000Z";
const tables = ["message_events", "messages", "matching_events", "user_matches", "auth_social_identities", "auth_social_challenges",
  "auth_account_deletions", "auth_password_mail", "auth_password_resets", "profile_photo_cleanup", "profile_photo_operations",
  "auth_session_access_tokens", "auth_refresh_sessions", "auth_registration_operations", "auth_phone_challenges",
  "auth_login_attempts", "personality_trait_profile", "profile_photos", "interest_profile", "settings", "denomination_practices",
  "churches", "profiles", "profile_locations", "church_practices", "denominations", "interests", "personality_traits",
  "professions", "personal_access_tokens", "users"];
let admin: Connection | undefined;
let observer: Connection | undefined;
let created = false;
let mariaDB = false;

async function rows(sql: string, params: storage.QueryValue[] = [], connection = admin!) {
  return (await connection.execute<RowDataPacket[]>(sql, params))[0];
}

async function state() {
  const result: Record<string, RowDataPacket[]> = {};
  for (const table of ["users", "profiles", "personal_access_tokens", "user_matches", "matching_events", "messages",
    "message_events", "auth_account_deletions", "profile_photo_cleanup"])
    result[table] = await rows(`SELECT * FROM ${table} ORDER BY ${table === "profile_photo_cleanup" ? "path" : "id"}`);
  return result;
}

function input(patch: Partial<MessageInput> = {}): MessageInput {
  return { matchId: "11", receiverProfileId: "802", content: "Bonjour", messageType: "text", ...patch };
}

function request(path = "messages", credential = actor, body?: Record<string, unknown>) {
  return new Request(`http://localhost:3000/api/v1/${path}`, { method: body ? "POST" : "GET",
    headers: { Authorization: `Bearer ${credential}`, "Content-Type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

async function post(credential = actor, patch: Record<string, unknown> = {}) {
  const response = await messagesPOST(request("messages", credential, {
    match_id: "11", receiver_profile_id: "802", content: "Bonjour", ...patch,
  }));
  const body = await response.json();
  expect(response.status, JSON.stringify(body)).toBe(201);
  expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  return body as Awaited<ReturnType<typeof sendTextMessage>>;
}

async function match(id = "11", from = "801", to = "802", status = "pending") {
  await admin!.execute(`INSERT INTO user_matches (id,profile_id,matched_profile_id,status,message,created_at)
    VALUES (?,?,?,?,'Original like','2025-12-01')`, [id, from, to, status]);
}

async function cloneProfile(id: string, owner: number | null = null) {
  await admin!.execute(`INSERT INTO profiles (id,user_id,first_name,last_name,gender,date_of_birth,denomination_id,
    faith_level,education_level,marital_status,marriage_intention,profile_location_id,relationship_goals,is_active,is_verified,created_at,updated_at)
    SELECT ?,?,first_name,last_name,gender,date_of_birth,denomination_id,faith_level,education_level,marital_status,
    marriage_intention,profile_location_id,relationship_goals,is_active,is_verified,created_at,updated_at FROM profiles WHERE id=802`, [id, owner]);
}

async function message(id: string, matchId: string | null = "11", from = "802", to = "801",
  createdAt: string | null = time, blocked = 0, read = 0, deleted: string | null = null) {
  await admin!.execute(`INSERT INTO messages (id,match_id,sender_profile_id,receiver_profile_id,content,created_at,is_blocked,is_read,deleted_at)
    VALUES (?,?,?,?,?,?,?,?,?)`, [id, matchId, from, to, `Message ${id}`, createdAt, blocked, read, deleted]);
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
      timer = setTimeout(() => reject(new Error("Messaging synchronization timed out")), 5000);
    })]);
  } finally { clearTimeout(timer); }
}

function settled<T>(promise: Promise<T>) {
  return promise.then((value) => ({ value, error: undefined }), (error: unknown) => ({ value: undefined, error }));
}

// Instrument only barriers and connection identity; every SQL statement and transaction stays real.
function traceQueries(hook: (sql: string, params: storage.QueryValue[], phase: "before" | "after", thread: number) => Promise<void>) {
  const write = storage.withWriteDatabase;
  vi.spyOn(storage, "withWriteDatabase").mockImplementation((work, isolation) => write(async (db) => {
    const [connection] = await db.all<{ id: number }>("SELECT CONNECTION_ID() AS id");
    await db.run("SET SESSION innodb_lock_wait_timeout=8");
    return work({ ...db,
      async all<Row extends Record<string, unknown>>(sql: string, params: storage.QueryValue[] = []) {
        await hook(sql, params, "before", connection.id);
        const result = await db.all<Row>(sql, params);
        await hook(sql, params, "after", connection.id);
        return result;
      },
    });
  }, isolation));
}

const accountLock = (sql: string, params: storage.QueryValue[]) =>
  /SELECT id FROM users WHERE id=\? LIMIT 1 FOR UPDATE/.test(sql) && params[0] === "501";

async function observedLockWait(waiter: number, blocker: number) {
  const deadline = performance.now() + 4000;
  while (performance.now() < deadline) {
    if (mariaDB) {
      // INNODB_TRX snapshots can stay stale under continuous polling on MariaDB.
      const [status] = await rows("SHOW ENGINE INNODB STATUS", [], observer!);
      const transactions = String(status.Status).split("---TRANSACTION");
      if (transactions.some((section) => section.includes(`MariaDB thread id ${waiter},`) &&
        section.includes("LOCK WAIT") && section.includes(`\`${databaseName}\`.\`users\``) && section.includes("waiting"))) return;
    } else {
      const waits = await rows(`SELECT w.REQUESTING_ENGINE_TRANSACTION_ID FROM performance_schema.data_lock_waits w
        JOIN performance_schema.threads r ON r.THREAD_ID=w.REQUESTING_THREAD_ID
        JOIN performance_schema.threads b ON b.THREAD_ID=w.BLOCKING_THREAD_ID
        WHERE r.PROCESSLIST_ID=? AND b.PROCESSLIST_ID=?`, [waiter, blocker], observer!);
      if (waits.length) return;
    }
    await setImmediate();
  }
  throw new Error(`No observed InnoDB user-row lock wait: waiter=${waiter}, blocker=${blocker}`);
}

beforeAll(async () => {
  const config = mysqlConfig();
  if (!["127.0.0.1", "localhost", "::1"].includes(config.host) || config.database !== "ndolo_next_recipe")
    throw new Error("Messaging tests require the dedicated local recipe configuration");
  admin = await createConnection({ ...config, database: undefined, connectTimeout: 5000 });
  await admin.query(`CREATE DATABASE \`${databaseName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`);
  created = true;
  await admin.query(`USE \`${databaseName}\``);
  await admin.query("SET SESSION time_zone = '+00:00'");
  for (const sql of [...migration001, ...migration002, ...migration003, ...migration004, ...migration005, ...migration006,
    ...migration007, ...migration008, ...migration009, ...migration010, ...migration011, ...migration012]) await admin.query(sql);
  observer = await createConnection({ ...config, database: databaseName, connectTimeout: 5000 });
  mariaDB = String((await rows("SELECT VERSION() AS version"))[0].version).includes("MariaDB");
});

afterAll(async () => {
  try { await observer?.end(); }
  finally {
    if (admin) {
      try { if (created) await admin.query(`DROP DATABASE \`${databaseName}\``); }
      finally { await admin.end(); }
    }
  }
});

beforeEach(async () => {
  if (!created) return;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  for (const [key, value] of Object.entries({ DB_CONNECTION: "mysql", DB_DATABASE: databaseName, APP_URL: "http://localhost:3000",
    ACCOUNT_DELETION_ENABLED: "true", HASH_DRIVER: "bcrypt", BCRYPT_ROUNDS: "4" })) vi.stubEnv(key, value);
  for (const key of ["DB_URL", "PUBLIC_STORAGE_URL", "SANCTUM_TOKEN_PREFIX", "AUTH_ACCESS_TTL_SECONDS"]) vi.stubEnv(key, undefined);
  for (const table of tables) await admin!.query(`DELETE FROM \`${table}\``);
  for (const table of ["messages", "user_matches"]) await admin!.query(`ALTER TABLE ${table} AUTO_INCREMENT=1`);
  await admin!.query("INSERT INTO professions (id,name) VALUES (42,'Architecte')");
  for (const sql of [...references.data, ...me.data]) await admin!.query(sql);
  await admin!.query("DELETE FROM profiles WHERE id IN (8,12,15,18)");
  await admin!.execute("UPDATE users SET password=?", [sessionHash]);
  await admin!.execute("INSERT INTO users (id,name,email,password) VALUES (703,'Synthetic third','third@example.invalid',?)", [sessionHash]);
  await cloneProfile("803", 703);
  for (const [id, owner, credential] of [[101, 501, actor], [102, 702, peer], [103, 703, third]] as const)
    await admin!.execute(`INSERT INTO personal_access_tokens (id,tokenable_type,tokenable_id,name,token,abilities,created_at)
      VALUES (?,?,?,'auth_token',?,'["*"]','2026-01-01')`,
    [id, "Modules\\Core\\Models\\User", owner, createHash("sha256").update(credential.split("|")[1]).digest("hex")]);
});

afterEach(async () => {
  try { if (created) await admin!.rollback(); }
  finally { vi.restoreAllMocks(); vi.useRealTimers(); vi.unstubAllEnvs(); }
});

describe("messaging on isolated migrated MariaDB/MySQL", () => {
  it.each(["pending", "accepted"])("sends on %s with literal DTO/outbox and actor-only activity", async (status) => {
    await match("11", "801", "802", status);
    const before = await state();
    const result = await sendTextMessage(actor, parseMessageInput({ match_id: "00011", receiver_profile_id: "000802",
      content: " Bonjour ", sender_profile_id: 802, is_read: true, is_blocked: true, attachments: [], delivery_status: "read" }));
    expect(result).toEqual({ success: true, message: {
      id: 1, sender_profile_id: 801, receiver_profile_id: 802, match_id: 11, content: "Bonjour", message_type: "text",
      attachments: [], is_read: false, is_blocked: false, delivery_status: "sent", read_at: null, delivered_at: null,
      created_at: isoTime, updated_at: isoTime, deleted_at: null,
    }, data: { id: 1, content: "Bonjour", is_blocked: false, created_at: isoTime } });
    expect(JSON.parse(JSON.stringify(result))).toEqual(result);
    expect(await rows("SELECT m.*,CAST(attachments AS CHAR) AS attachments FROM messages m")).toEqual([{ id: "1", sender_profile_id: "801", receiver_profile_id: "802", match_id: "11",
      content: "Bonjour", message_type: "text", attachments: "[]", is_read: 0, is_blocked: 0, delivery_status: "sent",
      read_at: null, delivered_at: null, created_at: time, updated_at: time, deleted_at: null }]);
    expect(await rows("SELECT event_type,message_id,recipient_user_id,available_at,created_at,processed_at FROM message_events ORDER BY event_type"))
      .toEqual([
        { event_type: "broadcast", message_id: "1", recipient_user_id: null, available_at: time, created_at: time, processed_at: null },
        { event_type: "notification", message_id: "1", recipient_user_id: "702", available_at: time, created_at: time, processed_at: null },
        { event_type: "reminder", message_id: "1", recipient_user_id: "702", available_at: "2026-01-02 03:19:05.987000", created_at: time, processed_at: null },
      ]);
    const after = await state();
    expect(after.users).toEqual(before.users.map((row) => row.id === "501" ? { ...row, last_seen_at: time } : row));
    expect(after.personal_access_tokens).toEqual(before.personal_access_tokens.map((row) => row.id === "101"
      ? { ...row, last_used_at: time, updated_at: time } : row));
    expect(after.profiles).toEqual(before.profiles);
    expect(after.user_matches).toEqual(before.user_matches);
    expect(after.matching_events).toEqual(before.matching_events);
  });

  it("keeps quota/premium advisory after three reciprocal partners, and uses only the selected relation status", async () => {
    await match();
    for (const id of ["803", "804", "805"]) {
      if (id !== "803") await cloneProfile(id);
      await match(id, "801", id, "accepted");
      await message(`${id}1`, id, "801", id);
      await message(`${id}2`, id, id, "801");
    }
    await match("12", "802", "801", "blocked");
    await admin!.query("UPDATE profiles SET is_active=0,looking_for_gender='other'");
    const before = await rows("SELECT * FROM user_matches ORDER BY id");
    expect((await sendTextMessage(actor, input())).message.id).toBe(8053);
    expect(await rows("SELECT * FROM messages")).toHaveLength(7);
    expect(await rows("SELECT * FROM message_events")).toHaveLength(3);
    expect(await rows("SELECT * FROM user_matches ORDER BY id")).toEqual(before);
  });

  it("allows deleted/orphan targets with broadcast only and no target activity", async () => {
    await match();
    await admin!.query("UPDATE profiles SET user_id=NULL,deleted_at='2026-01-01' WHERE id=802");
    const peers = await rows("SELECT * FROM users WHERE id<>501 ORDER BY id");
    expect((await sendTextMessage(actor, input())).message.receiver_profile_id).toBe(802);
    expect(await rows("SELECT event_type,recipient_user_id FROM message_events"))
      .toEqual([{ event_type: "broadcast", recipient_user_id: null }]);
    expect(await rows("SELECT * FROM users WHERE id<>501 ORDER BY id")).toEqual(peers);
  });

  it("serves authenticated HTTP handlers with parsed safe JSON, exact errors and private no-store headers", async () => {
    await match();
    const before = await state();
    const unauthenticated = await messagesPOST(request("messages", "101|wrong", { match_id: 11, receiver_profile_id: 802, content: "Bonjour" }));
    expect(unauthenticated.status).toBe(401);
    expect(unauthenticated.headers.get("WWW-Authenticate")).toBe("Bearer");
    expect(unauthenticated.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await unauthenticated.json()).toEqual({ message: "Unauthenticated." });
    const mismatch = await messagesPOST(request("messages", actor, { match_id: 11, receiver_profile_id: 803, content: "Bonjour" }));
    expect(mismatch.status).toBe(422);
    expect(mismatch.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await mismatch.json()).toEqual({ success: false, message: "Les donnees fournies sont invalides.", errors: {
      match_id: ["Vous ne pouvez envoyer des messages qu'aux profils avec lesquels vous avez un match valide."],
    } });
    expect(await state()).toEqual(before);
    expect((await post()).data).toEqual({ id: 1, content: "Bonjour", is_blocked: false, created_at: isoTime });
    const history = await historyGET(request("messages/conversation/11"), { params: Promise.resolve({ matchId: "11" }) });
    expect(history.status).toBe(200);
    expect(history.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await history.json()).toEqual({ success: true, messages: [{ id: 1, content: "Bonjour", sender_id: 801,
      receiver_id: 802, is_blocked: false, is_read: false, message_type: "text", created_at: isoTime }] });
    const inbox = await conversationsGET(request("messages/conversations"));
    expect(inbox.status).toBe(200);
    expect(inbox.headers.get("Cache-Control")).toBe("private, no-store");
    expect((await inbox.json()).data.map((item: { id: string; lastMessage: string }) => ({ id: item.id, lastMessage: item.lastMessage })))
      .toEqual([{ id: "11", lastMessage: "Bonjour" }]);
  });

  it.each(["blocked", "declined"])("rejects selected %s with exact 422 and full rollback", async (status) => {
    await match("11", "801", "802", status);
    const before = await state();
    await expect(sendTextMessage(actor, input())).rejects.toMatchObject({ status: 422, body: {
      success: false, message: "Les donnees fournies sont invalides.", errors: {
        match_id: ["Vous ne pouvez envoyer des messages qu'aux profils avec lesquels vous avez un match valide."],
      },
    } });
    expect(await state()).toEqual(before);
  });

  it("rejects wrong credentials, intruders, mismatched receiver, self, missing and archived relations without writes", async () => {
    await match();
    await match("12", "802", "803", "accepted");
    const before = await state();
    await expect(sendTextMessage("101|wrong", input())).rejects.toBeInstanceOf(UnauthenticatedError);
    for (const candidate of [input({ receiverProfileId: "803" }), input({ receiverProfileId: "999" })])
      await expect(sendTextMessage(actor, candidate)).rejects.toMatchObject({ status: 422, body: {
        success: false, message: "Les donnees fournies sont invalides.", errors: {
          match_id: ["Vous ne pouvez envoyer des messages qu'aux profils avec lesquels vous avez un match valide."],
        },
      } });
    await expect(sendTextMessage(actor, input({ receiverProfileId: "801" }))).rejects.toMatchObject({ status: 422, body: {
      success: false, message: "Les donnees fournies sont invalides.", errors: {
        receiver_profile_id: ["Vous ne pouvez pas vous envoyer un message a vous-meme."],
      },
    } });
    await expect(sendTextMessage(actor, input({ matchId: "12" }))).rejects.toMatchObject({ status: 422, body: {
      errors: { match_id: ["Vous n'\u00eates pas autoris\u00e9 \u00e0 modifier ce match"] },
    } });
    await expect(sendTextMessage(third, input())).rejects.toMatchObject({ status: 422 });
    await expect(sendTextMessage(actor, input({ matchId: "999" }))).rejects.toMatchObject({ status: 422,
      body: { errors: { match_id: ["Match non trouv\u00e9"] } } });
    expect(await state()).toEqual(before);
    await admin!.query("UPDATE user_matches SET deleted_at='2026-01-01' WHERE id=11");
    const archived = await state();
    await expect(sendTextMessage(actor, input())).rejects.toMatchObject({ status: 422, body: { errors: { match_id: ["Match non trouv\u00e9"] } } });
    expect(await state()).toEqual(archived);
  });

  it.each([false, true])("serializes concurrent POSTs (reverse=%s) with two legitimate messages and six events, not deduplication", async (reverse) => {
    await match();
    const locked = signal();
    const attempted = signal();
    const release = signal();
    let firstThread = 0;
    let waitingThread = 0;
    traceQueries(async (sql, params, phase, thread) => {
      if (!accountLock(sql, params)) return;
      if (phase === "before" && firstThread && thread !== firstThread) { waitingThread = thread; attempted.resolve(); }
      if (phase === "after" && !firstThread) { firstThread = thread; locked.resolve(); await bounded(release.promise); }
    });
    const first = settled(post());
    let second: ReturnType<typeof settled<Awaited<ReturnType<typeof sendTextMessage>>>> | undefined;
    try {
      await bounded(locked.promise);
      second = settled(post(reverse ? peer : actor, reverse ? { receiver_profile_id: "801" } : {}));
      await bounded(attempted.promise);
      await observedLockWait(waitingThread, firstThread);
      release.resolve();
      const results = await bounded(Promise.all([first, second]));
      expect(results.map((result) => result.error)).toEqual([undefined, undefined]);
      expect(results.map((result) => result.value?.message.id)).toEqual([1, 2]);
      expect(await rows("SELECT id,sender_profile_id,receiver_profile_id,content FROM messages ORDER BY id"))
        .toEqual([{ id: "1", sender_profile_id: "801", receiver_profile_id: "802", content: "Bonjour" },
          { id: "2", sender_profile_id: reverse ? "802" : "801", receiver_profile_id: reverse ? "801" : "802", content: "Bonjour" }]);
      expect(await rows("SELECT event_type,COUNT(*) AS n FROM message_events GROUP BY event_type ORDER BY event_type"))
        .toEqual([{ event_type: "broadcast", n: "2" }, { event_type: "notification", n: "2" }, { event_type: "reminder", n: "2" }]);
    } finally { release.resolve(); await first; await second; }
  });

  it.each(["block", "unmatch"] as const)("honors winning concurrent %s after a real pair lock wait", async (action) => {
    await match();
    const locked = signal();
    const attempted = signal();
    const release = signal();
    let winner = 0;
    let waiter = 0;
    traceQueries(async (sql, params, phase, thread) => {
      if (!accountLock(sql, params)) return;
      if (phase === "before" && winner && thread !== winner) { waiter = thread; attempted.resolve(); }
      if (phase === "after" && !winner) { winner = thread; locked.resolve(); await bounded(release.promise); }
    });
    const transition = settled(transitionMatch(peer, "11", action));
    let sending: ReturnType<typeof settled<Awaited<ReturnType<typeof sendTextMessage>>>> | undefined;
    try {
      await bounded(locked.promise);
      sending = settled(sendTextMessage(actor, input()));
      await bounded(attempted.promise);
      await observedLockWait(waiter, winner);
      release.resolve();
      expect((await bounded(transition)).error).toBeUndefined();
      expect((await bounded(sending)).error).toMatchObject({ status: 422 });
      expect(await rows("SELECT status,deleted_at FROM user_matches WHERE id=11"))
        .toEqual([{ status: action === "block" ? "blocked" : "pending", deleted_at: action === "unmatch" ? time : null }]);
      const before = await state();
      await expect(sendTextMessage(actor, input())).rejects.toMatchObject({ status: 422 });
      expect(await state()).toEqual(before);
      expect(before.messages).toEqual([]);
      expect(before.message_events).toEqual([]);
      expect(before.users.find((row) => row.id === "501")?.last_seen_at).toBe("2026-01-02 03:04:05.123456");
    } finally { release.resolve(); await transition; await sending; }
  });

  it.each(["revoke", "expire", "clock"])("revalidates %s after an observed real user-row lock wait with no activity", async (kind) => {
    await match();
    await admin!.query("UPDATE personal_access_tokens SET expires_at='2026-01-02 03:04:06.987000' WHERE id=101");
    const attempted = signal();
    let thread = 0;
    traceQueries(async (sql, params, phase, id) => {
      if (phase === "before" && accountLock(sql, params)) { thread = id; attempted.resolve(); }
    });
    let sending: ReturnType<typeof settled<Awaited<ReturnType<typeof sendTextMessage>>>> | undefined;
    try {
      await admin!.beginTransaction();
      await rows("SELECT id FROM users WHERE id=501 FOR UPDATE");
      sending = settled(sendTextMessage(actor, input()));
      await bounded(attempted.promise);
      await observedLockWait(thread, admin!.threadId);
      if (kind === "clock") vi.setSystemTime(new Date("2026-01-02T03:04:07.987Z"));
      else await observer!.query(kind === "revoke" ? "DELETE FROM personal_access_tokens WHERE id=101"
        : "UPDATE personal_access_tokens SET expires_at='2025-01-01' WHERE id=101");
      await admin!.commit();
      const before = await state();
      expect((await bounded(sending)).error).toBeInstanceOf(UnauthenticatedError);
      expect(await state()).toEqual(before);
    } finally { await admin!.rollback(); await sending; }
  });

  it("resamples conversation clock after a real actor barrier across midnight, without touching the peer", async () => {
    await match("11", "801", "802", "accepted");
    await message("1", "11", "802", "801", "2026-01-01 23:59:00");
    await admin!.query("UPDATE users SET last_seen_at='2026-01-01 23:56:00' WHERE id=702");
    vi.setSystemTime(new Date("2026-01-01T23:59:59Z"));
    const attempted = signal();
    let thread = 0;
    traceQueries(async (sql, params, phase, id) => {
      if (phase === "before" && accountLock(sql, params)) { thread = id; attempted.resolve(); }
    });
    const peers = await rows("SELECT * FROM users WHERE id<>501 ORDER BY id");
    let reading: ReturnType<typeof settled<Awaited<ReturnType<typeof getConversations>>>> | undefined;
    try {
      await admin!.beginTransaction();
      await rows("SELECT id FROM users WHERE id=501 FOR UPDATE");
      reading = settled(getConversations(actor));
      await bounded(attempted.promise);
      await observedLockWait(thread, admin!.threadId);
      vi.setSystemTime(new Date("2026-01-02T00:02:00Z"));
      await admin!.commit();
      const result = await bounded(reading);
      expect(result.error).toBeUndefined();
      expect(result.value?.data[0]).toMatchObject({ timestamp: "Yesterday", isToday: false,
        user: { id: "802", isOnline: false } });
      expect(await rows("SELECT * FROM users WHERE id<>501 ORDER BY id")).toEqual(peers);
      expect(await rows("SELECT last_seen_at FROM users WHERE id=501")).toEqual([{ last_seen_at: "2026-01-02 00:02:00.000000" }]);
    } finally { await admin!.rollback(); await reading; }
  });

  it("rolls back the message, two already inserted events and activity on reminder trigger failure", async () => {
    await match();
    await admin!.query(`CREATE TRIGGER fail_messaging_reminder BEFORE INSERT ON message_events FOR EACH ROW
      BEGIN IF NEW.event_type='reminder' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='synthetic messaging outbox failure'; END IF; END`);
    try {
      const before = await state();
      await expect(sendTextMessage(actor, input())).rejects.toThrow("synthetic messaging outbox failure");
      expect(await state()).toEqual(before);
      vi.spyOn(console, "error").mockImplementation(() => {});
      const response = await messagesPOST(request("messages", actor, { match_id: 11, receiver_profile_id: 802, content: "Bonjour" }));
      expect(response.status).toBe(503);
      expect(response.headers.get("Cache-Control")).toBe("private, no-store");
      expect(await response.json()).toEqual({ success: false, message: "Service temporarily unavailable" });
      expect(await state()).toEqual(before);
    } finally { await admin!.query("DROP TRIGGER fail_messaging_reminder"); }
  });

  it("rolls back inserted content and outbox when the fresh authorization clock expires during work", async () => {
    await match();
    await admin!.query("UPDATE personal_access_tokens SET expires_at='2026-01-02 03:04:06.987000' WHERE id=101");
    const before = await state();
    let sawInsertedRow = false;
    traceQueries(async (sql, _params, phase) => {
      if (phase === "after" && sql.includes("FROM messages WHERE id=LAST_INSERT_ID()")) {
        sawInsertedRow = true;
        vi.setSystemTime(new Date("2026-01-02T03:04:07.987Z"));
      }
    });
    await expect(sendTextMessage(actor, input())).rejects.toBeInstanceOf(UnauthenticatedError);
    expect(sawInsertedRow).toBe(true);
    expect(await state()).toEqual(before);
  });

  it.each(["pending", "accepted", "blocked", "declined"])("reads complete %s history, hiding blocked/deleted rows without marking read", async (status) => {
    await match("11", "802", "801", status);
    await match("12", "801", "803", "accepted");
    await message("1", "11", "802", "801", null);
    await message("2", "11", "801", "802", "2026-01-01 12:00:00.000001", 0, 1);
    await message("3", "11", "802", "801", time, 1);
    await message("4", "11", "802", "801", time, 0, 0, "2026-01-02");
    await message("5", null);
    await message("6", "12", "803", "801");
    const expected = { success: true, messages: [
      { id: 1, content: "Message 1", sender_id: 802, receiver_id: 801, is_blocked: false, is_read: false, message_type: "text", created_at: null },
      { id: 2, content: "Message 2", sender_id: 801, receiver_id: 802, is_blocked: false, is_read: true, message_type: "text", created_at: "2026-01-01T12:00:00.000001Z" },
    ] };
    const before = await state();
    expect(await getHistory(actor, "00011")).toEqual(expected);
    expect(await getHistory(peer, "11")).toEqual(expected);
    const after = await state();
    for (const table of ["messages", "message_events", "user_matches", "profiles"]) expect(after[table]).toEqual(before[table]);
    await admin!.query("UPDATE profiles SET deleted_at='2026-01-01' WHERE id=802");
    expect(await getHistory(actor, "11")).toEqual(expected);
  });

  it("returns all 120 history rows in deterministic microsecond/id order, not a mobile page", async () => {
    await match();
    for (let id = 120; id >= 1; id--) await message(String(id), "11", id % 2 ? "801" : "802", id % 2 ? "802" : "801", time);
    const result = await getHistory(actor, "11");
    expect(result.messages).toHaveLength(120);
    expect(result.messages.slice(0, 12).map((item) => item.id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    expect(result).toEqual({ success: true, messages: Array.from({ length: 120 }, (_, index) => ({
      id: index + 1, content: `Message ${index + 1}`, sender_id: index % 2 ? 802 : 801, receiver_id: index % 2 ? 801 : 802,
      is_blocked: false, is_read: false, message_type: "text", created_at: isoTime,
    })) });
  });

  it("selects the numerically latest message when timestamps tie, not the largest text alias", async () => {
    await match();
    await message("2");
    await message("10");
    expect((await getConversations(actor)).data[0]).toMatchObject({
      id: "11", lastMessage: "Message 10", content: "Message 10", unreadCount: 2,
    });
  });

  it("keeps legacy conversation keys/orientation, NULL defaults and unread source semantics without leaks", async () => {
    await match("11", "802", "801", "pending");
    await match("12", "801", "803", "accepted");
    await message("1");
    await message("2", "11", "801", "802", "2026-01-02 03:05:00");
    await message("3", "11", "802", "801", "2026-01-02 03:06:00", 1);
    await message("4", "11", "802", "801", "2026-01-02 03:07:00", 0, 0, time);
    await admin!.query("UPDATE users SET last_seen_at=NULL WHERE id=703");
    const before = await state();
    const result = await getConversations(actor);
    expect(result.data.map((item) => item.id)).toEqual(["11", "12"]);
    const { profile, matchedProfile, ...conversation } = result.data[0];
    expect(conversation).toEqual({ id: "11", matchScore: 0, status: "pending", statusLabel: "En attente", message: "Original like",
      matchedAt: null, isAccepted: false, isPending: true, isDeclined: false, isBlocked: false,
      createdAt: "2025-12-01T00:00:00.000000Z", updatedAt: null,
      user: { id: "802", firstName: "Bob", lastName: "Private", profileImage: null, isOnline: true },
      lastMessage: "Message 2", content: "Message 2", timestamp: "03:05", unreadCount: 2, isToday: true });
    expect(profile).toMatchObject({ id: 802, firstName: "Bob", photos: [], photoCount: 0, interests: [], interestCount: 0 });
    expect(profile).not.toHaveProperty("photo");
    expect(matchedProfile).toMatchObject({ id: 801, photo: { id: 9002,
      url: "http://localhost:3000/storage/profile-photos/main.jpg", isMain: true } });
    expect(result.data[1]).toMatchObject({ id: "12", content: null, lastMessage: "", timestamp: "", unreadCount: 0,
      isToday: false, user: { id: "803", isOnline: false } });
    expect(Object.keys(result)).toEqual(["success", "data"]);
    expect(Object.keys(result.data[0]).sort()).toEqual(["content", "createdAt", "id", "isAccepted", "isBlocked", "isDeclined", "isPending",
      "isToday", "lastMessage", "matchScore", "matchedAt", "matchedProfile", "message", "profile", "status", "statusLabel", "timestamp",
      "unreadCount", "updatedAt", "user"]);
    expect(JSON.stringify(result)).not.toMatch(/password|remember_token|email|push_token|SYNTHETIC_|syntheticsecret/);
    expect(JSON.parse(JSON.stringify(result))).toEqual(result);
    const after = await state();
    for (const table of ["messages", "message_events", "user_matches", "profiles"]) expect(after[table]).toEqual(before[table]);
    expect(after.users.filter((row) => row.id !== "501")).toEqual(before.users.filter((row) => row.id !== "501"));
    expect(after.personal_access_tokens.filter((row) => row.id !== "101")).toEqual(before.personal_access_tokens.filter((row) => row.id !== "101"));
  });

  it.each([
    ["2026-01-02 02:59:05.987000", false], ["2026-01-02 02:59:05.987001", true],
    ["2026-01-02 03:09:05.986999", true], ["2026-01-02 03:09:05.987000", true], [null, false],
  ])("preserves Carbon's signed profile-oriented online threshold for %s", async (seen, expected) => {
    await match("11", "801", "802", "accepted");
    await admin!.execute("UPDATE users SET last_seen_at=? WHERE id=702", [seen]);
    expect((await getConversations(actor)).data[0].user)
      .toEqual({ id: "802", firstName: "Bob", lastName: "Private", profileImage: null, isOnline: expected });
  });

  it("excludes empty pending, blocked, declined, archived and deleted-peer conversations but keeps empty accepted", async () => {
    await match();
    expect(await getConversations(actor)).toEqual({ success: true, data: [] });
    await admin!.query("UPDATE user_matches SET status='accepted'");
    expect((await getConversations(actor)).data.map((item) => item.id)).toEqual(["11"]);
    for (const status of ["blocked", "declined"]) {
      await admin!.execute("UPDATE user_matches SET status=?", [status]);
      expect(await getConversations(actor)).toEqual({ success: true, data: [] });
    }
    await admin!.query("UPDATE user_matches SET status='accepted',deleted_at='2026-01-01'");
    expect(await getConversations(actor)).toEqual({ success: true, data: [] });
    await admin!.query("UPDATE user_matches SET deleted_at=NULL");
    await admin!.query("UPDATE profiles SET deleted_at='2026-01-01' WHERE id=802");
    expect(await getConversations(actor)).toEqual({ success: true, data: [] });
  });

  it("refuses unauthorized histories with exact 403, and corrupted participants/boolean rows atomically", async () => {
    await match();
    await match("12", "802", "803", "accepted");
    const before = await state();
    for (const id of ["999", "12", "0", "11 OR 1=1", "18446744073709551616"])
      await expect(getHistory(actor, id)).rejects.toMatchObject({ status: 403, body: {
        success: false, message: "Match introuvable ou vous n'\u00eates pas autoris\u00e9 \u00e0 voir cette conversation",
      } });
    await expect(getHistory(third, "11")).rejects.toMatchObject({ status: 403 });
    await expect(getConversations("101|wrong")).rejects.toBeInstanceOf(UnauthenticatedError);
    expect(await state()).toEqual(before);
    await message("1", "11", "803", "801");
    for (const corrupt of ["participants", "boolean"]) {
      if (corrupt === "boolean") await admin!.query("UPDATE messages SET sender_profile_id=802,is_read=2");
      const snapshot = await state();
      await expect(getHistory(actor, "11")).rejects.toThrow("Invalid messaging storage data");
      await expect(getConversations(actor)).rejects.toThrow("Invalid messaging storage data");
      expect(await state()).toEqual(snapshot);
    }
  });

  it("reads the exact inserted ID at the safe-number ceiling, then rolls back unsafe auto IDs without rounding", async () => {
    await match();
    await message("9007199254740990");
    expect((await post()).message.id).toBe(9007199254740991);
    const before = await state();
    await expect(sendTextMessage(actor, input())).rejects.toThrow("Unsafe message output identifier");
    expect(await state()).toEqual(before);
    expect((await getHistory(actor, "11")).messages.map((item) => item.id)).toEqual([9007199254740990, 9007199254740991]);
    expect(await rows("SELECT CAST(AUTO_INCREMENT AS CHAR) AS next_id FROM information_schema.TABLES WHERE TABLE_SCHEMA=? AND TABLE_NAME='messages'", [databaseName]))
      .toEqual([{ next_id: "9007199254740993" }]);
    const snapshot = await state();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const response = await messagesPOST(request("messages", actor, { match_id: 11, receiver_profile_id: 802, content: "Bonjour" }));
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ success: false, message: "Service temporarily unavailable" });
    expect(await state()).toEqual(snapshot);
  });

  it("binds future BIGINT match IDs exactly and fails safely without poisoning another pair", async () => {
    await match("9007199254740993");
    await match("9007199254740992", "802", "803", "accepted");
    await match("12", "801", "803", "accepted");
    const before = await state();
    await expect(sendTextMessage(actor, input({ matchId: "9007199254740993" }))).rejects.toThrow("Unsafe message output identifier");
    await expect(sendTextMessage(actor, input({ matchId: "9007199254740992" }))).rejects.toMatchObject({ status: 422 });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const response = await messagesPOST(request("messages", actor, { match_id: "9007199254740993", receiver_profile_id: 802, content: "Bonjour" }));
    expect(response.status).toBe(503);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await response.json()).toEqual({ success: false, message: "Service temporarily unavailable" });
    expect(await state()).toEqual(before);
    expect((await sendTextMessage(actor, input({ matchId: "12", receiverProfileId: "803" }))).message.match_id).toBe(12);
    expect((await getHistory(actor, "12")).messages).toHaveLength(1);
    expect(await rows("SELECT CAST(match_id AS CHAR) AS match_id FROM messages")).toEqual([{ match_id: "12" }]);
  });

  it("rejects unsafe persisted history IDs without partial output or activity", async () => {
    await match();
    await message("9007199254740993");
    const before = await state();
    await expect(getHistory(actor, "11")).rejects.toThrow("Invalid messaging storage data");
    await expect(getConversations(actor)).rejects.toThrow("Invalid messaging storage data");
    expect(await state()).toEqual(before);
  });

  it("completes unrelated deletion A while deletion B holds its account/profile locks before checking B-to-C messages", async () => {
    await match("11", "802", "803", "accepted");
    await sendTextMessage(peer, input({ receiverProfileId: "803" }));
    await admin!.query("DELETE FROM profile_photos WHERE profile_id=801");
    const before = await state();
    const locked = signal();
    const release = signal();
    let bAccountThread = 0;
    let bProfilesHeld = false;
    let bCheckingMessages = false;
    let bReleased = false;
    const aChecks: string[] = [];
    traceQueries(async (sql, params, phase, thread) => {
      if (phase === "after" && /SELECT password,email FROM users WHERE id=\? LIMIT 1 FOR UPDATE/.test(sql) && params[0] === "702")
        bAccountThread = thread;
      if (phase === "after" && sql.includes("FROM profiles WHERE user_id=? ORDER BY") && sql.endsWith(" FOR UPDATE") && params[0] === "702") {
        expect(thread).toBe(bAccountThread);
        expect(bAccountThread).not.toBe(0);
        bProfilesHeld = true;
        locked.resolve();
        // The test's bounded A completion owns the deadline; finally releases B even when A times out.
        await release.promise;
        bReleased = true;
      }
      if (sql.includes("SELECT m.id FROM messages m") && params[0] === "702" && phase === "before")
        bCheckingMessages = true;
      if (phase === "after" && params[0] === "501") {
        if (sql.includes("SELECT m.id FROM messages m")) aChecks.push("messages");
        if (sql.includes("SELECT id FROM message_events WHERE recipient_user_id=?")) aChecks.push("events");
      }
    });
    const deletionB = settled(deleteOwnAccount(peer, { password: sessionPassword }));
    let deletionA: ReturnType<typeof settled<void>> | undefined;
    try {
      await bounded(Promise.race([locked.promise, deletionB.then(() => { throw new Error("Deletion B completed before its profile barrier"); })]));
      expect(bProfilesHeld).toBe(true);
      expect(bCheckingMessages).toBe(false);
      deletionA = settled(deleteOwnAccount(actor, { password: sessionPassword }));
      expect((await bounded(deletionA)).error).toBeUndefined();
      expect(aChecks).toEqual(["messages", "events"]);
      expect(bReleased).toBe(false);
      expect(bCheckingMessages).toBe(false);
      expect(await rows("SELECT id FROM users WHERE id=501")).toEqual([]);
      expect(await rows("SELECT id FROM profiles WHERE id=801")).toEqual([]);
      expect(await rows("SELECT * FROM auth_account_deletions")).toHaveLength(1);
      for (const table of ["messages", "message_events", "user_matches", "matching_events"])
        expect(await rows(`SELECT * FROM ${table} ORDER BY id`)).toEqual(before[table]);
      release.resolve();
      expect((await bounded(deletionB)).error).toEqual(new Error("Account deletion is unavailable"));
      expect(bCheckingMessages).toBe(true);
      const after = await state();
      expect(after.users).toEqual(before.users.filter((row) => row.id !== "501"));
      expect(after.profiles).toEqual(before.profiles.filter((row) => row.id !== "801"));
      expect(after.personal_access_tokens).toEqual(before.personal_access_tokens.filter((row) => row.id !== "101"));
      for (const table of ["messages", "message_events", "user_matches", "matching_events", "profile_photo_cleanup"])
        expect(after[table]).toEqual(before[table]);
      expect(after.auth_account_deletions).toHaveLength(1);
    } finally { release.resolve(); await deletionA; await deletionB; }
  });

  it.each(["messages-first", "deletion-first"])("serializes account deletion (%s) through the real schema-012 guard", async (order) => {
    await match();
    // Fixture photo names are not generated upload paths; erase them before testing the unrelated retention guard.
    await admin!.query("DELETE FROM profile_photos WHERE profile_id=801");
    await storage.withWriteDatabase(assertAccountDeletionSchema, "READ COMMITTED");
    const locked = signal();
    const attempted = signal();
    const release = signal();
    let winner = 0;
    let waiter = 0;
    const deletionLock = (sql: string) => /SELECT password,email FROM users WHERE id=\? LIMIT 1 FOR UPDATE/.test(sql);
    traceQueries(async (sql, params, phase, thread) => {
      const firstLock = order === "messages-first" ? accountLock(sql, params) : deletionLock(sql);
      const secondLock = order === "messages-first" ? deletionLock(sql) : accountLock(sql, params);
      if (phase === "before" && secondLock && winner && thread !== winner) { waiter = thread; attempted.resolve(); }
      if (phase === "after" && firstLock && !winner) { winner = thread; locked.resolve(); await bounded(release.promise); }
    });
    const peers = await rows("SELECT * FROM users WHERE id<>501 ORDER BY id");
    let sending: ReturnType<typeof settled<Awaited<ReturnType<typeof sendTextMessage>>>> | undefined;
    let deletion: ReturnType<typeof settled<void>> | undefined;
    try {
      if (order === "messages-first") sending = settled(sendTextMessage(actor, input()));
      else deletion = settled(deleteOwnAccount(actor, { password: sessionPassword }));
      await bounded(locked.promise);
      if (order === "messages-first") deletion = settled(deleteOwnAccount(actor, { password: sessionPassword }));
      else sending = settled(sendTextMessage(actor, input()));
      await bounded(attempted.promise);
      await observedLockWait(waiter, winner);
      release.resolve();
      const sent = await bounded(sending!);
      const erased = await bounded(deletion!);
      if (order === "messages-first") {
        expect(sent.error).toBeUndefined();
        expect(erased.error).toEqual(new Error("Account deletion is unavailable"));
        expect(await rows("SELECT id FROM users WHERE id=501")).toEqual([{ id: "501" }]);
        expect(await rows("SELECT id FROM profiles WHERE id=801")).toEqual([{ id: "801" }]);
        expect(await rows("SELECT id FROM personal_access_tokens WHERE id=101")).toEqual([{ id: "101" }]);
        expect(await rows("SELECT * FROM messages")).toHaveLength(1);
        expect(await rows("SELECT * FROM message_events")).toHaveLength(3);
        expect(await rows("SELECT * FROM auth_account_deletions")).toEqual([]);
      } else {
        expect(erased.error).toBeUndefined();
        expect(sent.error).toBeInstanceOf(UnauthenticatedError);
        expect(await rows("SELECT id FROM users WHERE id=501")).toEqual([]);
        expect(await rows("SELECT id FROM profiles WHERE id=801")).toEqual([]);
        expect(await rows("SELECT id FROM personal_access_tokens WHERE tokenable_id=501")).toEqual([]);
        expect(await rows("SELECT * FROM user_matches")).toEqual([]);
        expect(await rows("SELECT * FROM messages")).toEqual([]);
        expect(await rows("SELECT * FROM message_events")).toEqual([]);
        expect(await rows("SELECT * FROM auth_account_deletions")).toHaveLength(1);
      }
      expect(await rows("SELECT * FROM users WHERE id<>501 ORDER BY id")).toEqual(peers);
      expect(await rows("SELECT * FROM profile_photo_cleanup")).toEqual([]);
    } finally { release.resolve(); await sending; await deletion; }
  });
});
