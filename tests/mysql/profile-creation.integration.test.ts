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

vi.mock("server-only", () => ({}));

import { POST } from "@/app/api/v1/profile/route";
import * as storage from "@/server/database";

const databaseName = `ndolo_next_test_${process.pid}_${randomBytes(6).toString("hex")}`;
const now = new Date("2026-01-02T03:04:05.987Z");
const credential = "101|synthetic-profile-creation";
const tables = ["auth_social_identities", "auth_social_challenges", "auth_account_deletions", "auth_password_mail",
  "auth_password_resets", "profile_photo_cleanup", "profile_photo_operations", "auth_session_access_tokens",
  "auth_refresh_sessions", "auth_registration_operations", "auth_phone_challenges", "auth_login_attempts",
  "personality_trait_profile", "profile_photos", "interest_profile", "settings", "denomination_practices",
  "churches", "profiles", "profile_locations", "church_practices", "denominations", "interests",
  "personality_traits", "professions", "personal_access_tokens", "users"];
let admin: Connection | undefined;
let created = false;

async function rows(sql: string) {
  return (await admin!.query<RowDataPacket[]>(sql))[0];
}

async function state() {
  const result: Record<string, RowDataPacket[]> = {};
  for (const table of ["profiles", "interest_profile", "personality_trait_profile", "profile_photos", "profile_locations", "users", "personal_access_tokens"]) {
    result[table] = await rows(`SELECT * FROM \`${table}\` ORDER BY 1`);
  }
  return result;
}

function request() {
  return new Request("http://localhost:3000/api/v1/profile", {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${credential}` },
    body: JSON.stringify({ first_name: "Clara", last_name: "Fixture", gender: "female", date_of_birth: "1994-06-15",
      profession_id: 42, interests: [8], personality_traits: [7] }),
  });
}

beforeAll(async () => {
  const config = mysqlConfig();
  if (!["127.0.0.1", "localhost", "::1"].includes(config.host) || config.database !== "ndolo_next_recipe") {
    throw new Error("MySQL profile creation tests require the dedicated local recipe configuration");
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
  for (const [key, value] of Object.entries({ DB_CONNECTION: "mysql", DB_DATABASE: databaseName,
    APP_URL: "http://localhost:3000" })) vi.stubEnv(key, value);
  for (const key of ["DB_URL", "PUBLIC_STORAGE_URL", "SANCTUM_TOKEN_PREFIX"]) vi.stubEnv(key, undefined);
  // Cleanup is confined to this file's randomly named, guarded test database.
  for (const table of tables) await admin!.query(`DELETE FROM \`${table}\``);
  await admin!.query("INSERT INTO professions (id,name) VALUES (42,'Architecte')");
  for (const sql of [...references.data, ...me.data]) await admin!.query(sql);
  await admin!.query("DELETE FROM profiles WHERE user_id=501");
  await admin!.execute(`INSERT INTO personal_access_tokens
    (id,tokenable_type,tokenable_id,name,token,abilities,created_at,expires_at)
    VALUES (101,?,501,'auth_token',?,'["*"]','2026-01-01 00:00:00','2026-01-02 03:04:06.987000')`,
  ["Modules\\Core\\Models\\User", createHash("sha256").update("synthetic-profile-creation").digest("hex")]);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("profile creation authorization across real MySQL lock waits", () => {
  it("creates while the credential remains valid", async () => {
    const response = await POST(request());
    expect(response.status).toBe(201);
    expect((await response.json()).data).toMatchObject({ firstName: "Clara", isVerified: false, interestCount: 1 });
  });

  it.each(["account", "reference"])("rejects expiry during the %s lock wait and rolls back profile, pivots and activity", async (target) => {
    const before = await state();
    let signalWait!: () => void;
    const atWait = new Promise<void>((resolve) => { signalWait = resolve; });
    const write = storage.withWriteDatabase;
    let inserted = false;
    const spy = vi.spyOn(storage, "withWriteDatabase").mockImplementation((work, isolation) => write((db) => work({
      ...db,
      async all<Row extends Record<string, unknown>>(sql: string, parameters: storage.QueryValue[] = []) {
        if (target === "account" && sql === "SELECT 1 AS present FROM users WHERE id = ? LIMIT 1 FOR UPDATE") signalWait();
        return db.all<Row>(sql, parameters);
      },
      async run(sql, parameters) {
        if (target === "reference" && sql.startsWith("UPDATE profiles SET")) signalWait();
        const result = await db.run(sql, parameters);
        if (sql.startsWith("INSERT INTO profiles")) inserted = true;
        return result;
      },
    }), isolation));
    let settled: Promise<unknown> | undefined;
    try {
      await admin!.beginTransaction();
      await rows(target === "account" ? "SELECT id FROM users WHERE id=501 FOR UPDATE" : "SELECT id FROM professions WHERE id=42 FOR UPDATE");
      const pending = POST(request()).then(
        (response) => ({ kind: "response" as const, response }),
        (error: unknown) => ({ kind: "failure" as const, error }),
      );
      settled = pending;
      const first = await Promise.race([atWait.then(() => ({ kind: "wait" as const })), pending]);
      if (first.kind === "failure") throw first.error;
      if (first.kind !== "wait") throw new Error("Profile creation finished before the lock barrier");
      expect(spy).toHaveBeenCalledWith(expect.any(Function), "READ COMMITTED");
      expect(inserted).toBe(target === "reference");
      vi.setSystemTime(new Date(now.getTime() + 2000));
      await admin!.commit();
      const result = await pending;
      if (result.kind === "failure") throw result.error;
      expect(result.response.status).toBe(401);
      expect(result.response.headers.get("WWW-Authenticate")).toBe("Bearer");
      expect(result.response.headers.get("Cache-Control")).toBe("private, no-store");
      expect(await result.response.json()).toEqual({ message: "Unauthenticated." });
      expect(await state()).toEqual(before);
    } finally {
      try { await admin!.rollback(); }
      finally { await settled; }
    }
  });
});
