import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import references from "./fixtures/public-references.json";
import me from "./fixtures/auth-me.json";
import { authSchema } from "./support/sanctum-schema";

vi.mock("server-only", () => ({}));

import { sendTextMessage } from "@/server/messaging-send";
import { parseMessageInput, type MessageInput } from "@/server/messaging-input";
import { UnauthenticatedError } from "@/server/auth/errors";
import { getMatchCollection } from "@/server/matching-queries";
import * as storage from "@/server/database";

const now = new Date("2026-01-02T03:04:05.987Z");
const credential = "101|messaging-actor";
const partner = "102|messaging-partner";
let directory: string;
let path: string;

function db<T>(work: (database: Database.Database) => T): T {
  const database = new Database(path);
  database.pragma("foreign_keys=ON");
  try { return work(database); } finally { database.close(); }
}

function rows(table: "messages" | "message_events" | "user_matches" | "users" | "personal_access_tokens") {
  return db((database) => database.prepare(`SELECT * FROM ${table} ORDER BY id`).all()) as Record<string, unknown>[];
}

function input(overrides: Partial<MessageInput> = {}): MessageInput {
  return { matchId: "1", receiverProfileId: "802", content: "Bonjour", messageType: "text", ...overrides };
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "ndolo-messaging-send-"));
  path = join(directory, "messaging.sqlite");
  vi.stubEnv("DB_CONNECTION", "sqlite");
  vi.stubEnv("DB_DATABASE", path);
  vi.stubEnv("DB_FOREIGN_KEYS", "true");
  vi.stubEnv("DB_URL", undefined);
  vi.stubEnv("APP_URL", "http://localhost:3000");
  db((database) => {
    database.exec("CREATE TABLE professions (id INTEGER PRIMARY KEY,name TEXT NOT NULL UNIQUE)");
    database.exec("INSERT INTO professions VALUES (42,'Architecte')");
    for (const sql of [...references.schema, ...authSchema.schema, ...me.sqliteSchema,
      ...references.data, ...me.data]) database.exec(sql);
    for (const [id, owner, secret] of [[101, 501, "messaging-actor"], [102, 702, "messaging-partner"]] as const) {
      database.prepare(`INSERT INTO personal_access_tokens
        (id,tokenable_type,tokenable_id,name,token,abilities,created_at)
        VALUES (?,?,?,'auth_token',?,'["*"]','2026-01-01 00:00:00')`)
        .run(id, "Modules\\Core\\Models\\User", owner, createHash("sha256").update(secret).digest("hex"));
    }
    database.exec("INSERT INTO user_matches (id,profile_id,matched_profile_id,status) VALUES (1,801,802,'pending')");
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

describe("atomic text message send", () => {
  it("sends on pending with an explicit DTO, queues three events and updates only actor activity", async () => {
    const before = rows("users").find((row) => row.id === 702);
    const result = await sendTextMessage(credential, input(), now);
    expect(result).toEqual({ success: true, message: {
      id: 1, sender_profile_id: 801, receiver_profile_id: 802, match_id: 1, content: "Bonjour", message_type: "text",
      attachments: [], is_read: false, is_blocked: false, delivery_status: "sent", read_at: null, delivered_at: null,
      created_at: expect.any(String), updated_at: expect.any(String), deleted_at: null,
    }, data: { id: 1, content: "Bonjour", is_blocked: false, created_at: result.message.created_at } });
    expect(rows("messages")[0]).toMatchObject({ sender_profile_id: 801, receiver_profile_id: 802,
      attachments: "[]", delivery_status: "sent", is_read: 0, is_blocked: 0, read_at: null, delivered_at: null });
    expect(rows("message_events")).toHaveLength(3);
    expect(rows("message_events")).toEqual(expect.arrayContaining([
      expect.objectContaining({ event_type: "broadcast", recipient_user_id: null, available_at: "2026-01-02 03:04:05.987000", processed_at: null }),
      expect.objectContaining({ event_type: "notification", recipient_user_id: 702, available_at: "2026-01-02 03:04:05.987000", processed_at: null }),
      expect.objectContaining({ event_type: "reminder", recipient_user_id: 702, available_at: "2026-01-02 03:19:05.987000", processed_at: null }),
    ]));
    expect(rows("users").find((row) => row.id === 702)).toEqual(before);
    expect(rows("users").find((row) => row.id === 501)?.last_seen_at).toBe("2026-01-02 03:04:05.987000");
    expect(JSON.stringify(result)).not.toMatch(/password|SYNTHETIC|senderProfile|receiverProfile|push_token/);
  });

  it("allows accepted, prayer and verse and repeated legitimate text without changing matching records", async () => {
    db((database) => database.exec("UPDATE user_matches SET status='accepted'"));
    const before = rows("user_matches");
    await sendTextMessage(credential, input(), now);
    await sendTextMessage(credential, input(), now);
    await sendTextMessage(credential, input({ messageType: "prayer" }), now);
    await sendTextMessage(partner, input({ receiverProfileId: "801", messageType: "verse" }), now);
    expect(rows("messages")).toHaveLength(4);
    expect(rows("message_events")).toHaveLength(12);
    expect(rows("user_matches")).toEqual(before);
  });

  it.each(["blocked", "declined"])("rejects %s and rolls back all activity", async (status) => {
    db((database) => database.prepare("UPDATE user_matches SET status=?").run(status));
    const before = rows("personal_access_tokens");
    await expect(sendTextMessage(credential, input(), now)).rejects.toMatchObject({ status: 422, body: { errors: { match_id: expect.any(Array) } } });
    expect(rows("messages")).toHaveLength(0);
    expect(rows("message_events")).toHaveLength(0);
    expect(rows("personal_access_tokens")).toEqual(before);
  });

  it("rejects wrong receiver, self, missing/archived match, intruder and unconfigured actor", async () => {
    db((database) => database.exec(`INSERT INTO profiles (id,user_id) VALUES (803,NULL),(804,NULL);
      INSERT INTO user_matches (id,profile_id,matched_profile_id,status) VALUES (2,803,804,'accepted')`));
    for (const candidate of [input({ receiverProfileId: "803" }), input({ receiverProfileId: "999" }),
      input({ receiverProfileId: "801" }), input({ matchId: "999" }), input({ matchId: "2" }),
      input({ matchId: "9223372036854775808" }), input({ receiverProfileId: "9223372036854775808" })]) {
      await expect(sendTextMessage(credential, candidate, now)).rejects.toMatchObject({ status: 422 });
    }
    db((database) => database.exec("UPDATE user_matches SET deleted_at='2026-01-01' WHERE id=1"));
    await expect(sendTextMessage(credential, input(), now)).rejects.toMatchObject({ status: 422 });
    db((database) => database.exec("UPDATE profiles SET deleted_at='2026-01-01' WHERE id=801"));
    await expect(sendTextMessage(credential, input(), now)).rejects.toMatchObject({ status: 422, body: { errors: { receiver_profile_id: expect.any(Array) } } });
    expect(rows("messages")).toHaveLength(0);
  });

  it("allows soft-deleted and orphan targets but still queues broadcast", async () => {
    db((database) => database.exec("UPDATE profiles SET deleted_at='2026-01-01',user_id=NULL WHERE id=802"));
    await sendTextMessage(credential, input(), now);
    expect(rows("messages")).toHaveLength(1);
    expect(rows("message_events")).toEqual([expect.objectContaining({ event_type: "broadcast", recipient_user_id: null })]);
  });

  it("does not add global blocks, activity, minor, preference or premium gates", async () => {
    db((database) => database.exec(`UPDATE profiles SET is_active=0,date_of_birth='2020-01-01',looking_for_gender='other';
      INSERT INTO user_matches (profile_id,matched_profile_id,status) VALUES (802,801,'blocked')`));
    await expect(sendTextMessage(credential, input(), now)).resolves.toMatchObject({ success: true });
  });

  it("ignores privileged POST fields without persisting or echoing them", async () => {
    const parsed = parseMessageInput({ match_id: "0001", receiver_profile_id: "000802", content: " Bonjour ",
      sender_profile_id: 802, is_blocked: true, is_read: true, delivery_status: "delivered", attachments: [], admin: true });
    expect((await sendTextMessage(credential, parsed, now)).message).toMatchObject({ sender_profile_id: 801,
      content: "Bonjour", is_blocked: false, is_read: false, delivery_status: "sent" });
  });

  it("keeps the three-conversation quota advisory rather than enforcing it", async () => {
    db((database) => {
      for (const id of [803, 804, 805]) {
        database.prepare("INSERT INTO profiles (id,user_id) VALUES (?,NULL)").run(id);
        database.prepare("INSERT INTO user_matches (id,profile_id,matched_profile_id,status) VALUES (?,801,?,'accepted')").run(id, id);
        for (const [sender, receiver] of [[801, id], [id, 801]]) {
          database.prepare(`INSERT INTO messages (sender_profile_id,receiver_profile_id,match_id,content,message_type)
            VALUES (?,?,?,'Bonjour','text')`).run(sender, receiver, id);
        }
      }
    });
    expect((await sendTextMessage(credential, input(), now)).message.id).toBe(7);
    expect(rows("messages")).toHaveLength(7);
    expect(rows("message_events")).toHaveLength(3);
  });

  it("rejects all nonclean source content before insert without recording sanctions", async () => {
    for (const content of ["a@example.invalid", "22 66 77 88", "a[a]example", "twitter"]) {
      await expect(sendTextMessage(credential, input({ content }), now)).rejects.toMatchObject({ status: 422, body: { errors: { content: expect.any(Array) } } });
    }
    expect(rows("messages")).toHaveLength(0);
    expect(rows("message_events")).toHaveLength(0);
  });

  it("rolls back message, partial outbox and activity when queuing a reminder fails", async () => {
    db((database) => database.exec(`CREATE TRIGGER fail_message_event BEFORE INSERT ON message_events
      WHEN NEW.event_type='reminder' BEGIN SELECT RAISE(ABORT, 'synthetic outbox failure'); END`));
    const users = rows("users");
    const tokens = rows("personal_access_tokens");
    await expect(sendTextMessage(credential, input(), now)).rejects.toThrow("synthetic outbox failure");
    expect(rows("messages")).toHaveLength(0);
    expect(rows("message_events")).toHaveLength(0);
    expect(rows("users")).toEqual(users);
    expect(rows("personal_access_tokens")).toEqual(tokens);
  });

  it("does not mask unauthenticated errors or retain writes when auth expires during work", async () => {
    await expect(sendTextMessage("invalid", input(), now)).rejects.toBeInstanceOf(UnauthenticatedError);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    db((database) => database.exec("UPDATE personal_access_tokens SET expires_at='2026-01-02 03:04:06.000000' WHERE id=101"));
    const original = storage.withWriteDatabase;
    vi.spyOn(storage, "withWriteDatabase").mockImplementation((work, isolation) => original((database) => work({
      ...database,
      run: async (sql, params) => {
        const result = await database.run(sql, params);
        if (sql.includes("INSERT INTO message_events")) vi.setSystemTime(new Date("2026-01-02T03:04:07Z"));
        return result;
      },
    }), isolation));
    await expect(sendTextMessage(credential, input())).rejects.toBeInstanceOf(UnauthenticatedError);
    expect(rows("messages")).toHaveLength(0);
    expect(rows("message_events")).toHaveLength(0);
  });

  it("preserves 409 conflicts from participant revalidation", async () => {
    const original = storage.withWriteDatabase;
    let changed = false;
    vi.spyOn(storage, "withWriteDatabase").mockImplementation((work, isolation) => original((database) => work({
      ...database,
      all: async (sql, params) => {
        if (!changed && sql.startsWith("SELECT id FROM users")) {
          changed = true;
          await database.run("UPDATE profiles SET user_id=NULL WHERE id=802");
        }
        return database.all(sql, params);
      },
    }), isolation));
    await expect(sendTextMessage(credential, input(), now)).rejects.toMatchObject({ status: 409, body: { success: false } });
    expect(rows("messages")).toHaveLength(0);
  });

  it("locks accounts numerically before profiles and the match, with the MySQL exact-insert-ID query", async () => {
    const original = storage.withWriteDatabase;
    const locked: string[] = [];
    let selectedInsertId = false;
    vi.spyOn(storage, "withWriteDatabase").mockImplementation((work, isolation) => {
      expect(isolation).toBe("READ COMMITTED");
      return original((database) => work({
        ...database, dialect: "mysql",
        all: async (sql, params) => {
          if (sql.endsWith(" FOR UPDATE")) {
            if (sql.startsWith("SELECT id FROM users")) locked.push(`user:${params![0]}`);
            else if (sql.includes("FROM profiles p")) locked.push(`profile:${params![0]}`);
            else if (sql.includes("FROM user_matches")) locked.push("match");
          }
          if (sql.includes("FROM messages WHERE id=LAST_INSERT_ID()")) selectedInsertId = true;
          return database.all(sql.replace(/ FOR UPDATE$/, "").replace("LAST_INSERT_ID()", "last_insert_rowid()"), params);
        },
      }), isolation);
    });
    await sendTextMessage(partner, input({ receiverProfileId: "801" }), now);
    expect(locked.slice(0, 5)).toEqual(["user:501", "user:702", "profile:801", "profile:802", "match"]);
    expect(selectedInsertId).toBe(true);
  });

  it("revalidates the fresh clock after a simulated participant lock wait before inserting", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    db((database) => database.exec("UPDATE personal_access_tokens SET expires_at='2026-01-02 03:04:06.000000' WHERE id=101"));
    const original = storage.withWriteDatabase;
    const writes: string[] = [];
    vi.spyOn(storage, "withWriteDatabase").mockImplementation((work, isolation) => original((database) => work({
      ...database,
      all: async (sql, params) => {
        if (sql.startsWith("SELECT id FROM users")) vi.setSystemTime(new Date("2026-01-02T03:04:07Z"));
        return database.all(sql, params);
      },
      run: async (sql, params) => {
        writes.push(sql);
        return database.run(sql, params);
      },
    }), isolation));
    await expect(sendTextMessage(credential, input())).rejects.toBeInstanceOf(UnauthenticatedError);
    expect(writes).toEqual([]);
    expect(rows("messages")).toHaveLength(0);
    expect(rows("message_events")).toHaveLength(0);
  });

  it("rejects unsafe serialized IDs and invalid clocks before commit", async () => {
    db((database) => database.exec("UPDATE user_matches SET id=9007199254740993 WHERE id=1"));
    await expect(sendTextMessage(credential, input({ matchId: "9007199254740993" }), now)).rejects.toThrow("Unsafe message output identifier");
    expect(rows("messages")).toHaveLength(0);
    await expect(sendTextMessage(credential, input({ matchId: "9007199254740993" }), new Date("invalid"))).rejects.toThrow();
    expect(rows("message_events")).toHaveLength(0);
  });

  it("keeps pending requests visible after sending and leaves accepted matching scopes unchanged", async () => {
    const requests = await getMatchCollection(partner, "requests", {}, now);
    expect(requests.data).toHaveLength(1);
    await sendTextMessage(credential, input(), now);
    expect(await getMatchCollection(partner, "requests", {}, now)).toEqual(requests);
    db((database) => database.exec("UPDATE user_matches SET status='accepted',matched_at='2026-01-02 03:00:00' WHERE id=1"));
    const recent = await getMatchCollection(credential, "recent", {}, now);
    expect(recent.data).toHaveLength(1);
    await sendTextMessage(credential, input(), now);
    expect(await getMatchCollection(credential, "recent", {}, now)).toEqual(recent);
  });
});
