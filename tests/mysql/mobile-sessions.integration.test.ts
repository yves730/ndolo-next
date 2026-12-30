import { createHash, randomBytes, randomUUID } from "node:crypto";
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
import publicFixture from "../fixtures/public-references.json";
import authMeFixture from "../fixtures/auth-me.json";
import { sessionEmail, sessionPassword, sessionHash, sessionNow } from "../support/session-fixture";

vi.mock("server-only", () => ({}));

import { withWriteDatabase } from "@/server/database";
import { createMobileSession, refreshMobileSession, revokeAccessMobileSession, RefreshRateLimitError } from "@/server/auth/mobile-sessions";
import { UnauthenticatedError } from "@/server/auth/errors";
import { verifyDatabaseSanctumPersonalToken } from "@/server/auth/sanctum-database";
import { loginAccount, logoutCurrentToken } from "@/server/auth/sessions";
import { POST as refresh } from "@/app/api/v1/auth/refresh/route";

const databaseName = `ndolo_next_test_${process.pid}_${randomBytes(6).toString("hex")}`;
let admin: Connection | undefined;
let created = false;
const familyId = (refreshToken: string) => refreshToken.split(".")[1];
const tokenId = (token: string) => token.split("|")[0];
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const sqlTime = (date: Date) => date.toISOString().replace("T", " ").replace("Z", "000");
const create = (now = sessionNow, owner = "501") => withWriteDatabase((db) => createMobileSession(db, owner, sessionHash, now));
const verify = (token: string, now = sessionNow) => verifyDatabaseSanctumPersonalToken(token, { now });
async function rows(sql: string, parameters: (string | number)[] = []) {
  return (await admin!.execute<RowDataPacket[]>(sql, parameters))[0];
}
async function state() {
  return {
    families: await rows("SELECT * FROM auth_refresh_sessions ORDER BY id"),
    links: await rows("SELECT * FROM auth_session_access_tokens ORDER BY access_token_id"),
    tokens: await rows("SELECT * FROM personal_access_tokens ORDER BY id"),
  };
}
function request(refreshToken: unknown, bearer?: string) {
  return new Request("http://localhost/api/v1/auth/refresh", {
    method: "POST", headers: { "Content-Type": "application/json", ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) },
    body: JSON.stringify({ refreshToken }),
  });
}

beforeAll(async () => {
  const config = mysqlConfig();
  if (!["127.0.0.1", "localhost", "::1"].includes(config.host) || config.database !== "ndolo_next_recipe") {
    throw new Error("MySQL integration tests require the dedicated local recipe configuration");
  }
  admin = await createConnection({ ...config, database: undefined, connectTimeout: 5000 });
  await admin.query(`CREATE DATABASE \`${databaseName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`);
  created = true;
  await admin.query(`USE \`${databaseName}\``);
  await admin.query("SET SESSION time_zone = '+00:00'");
  for (const statement of [...migration001, ...migration002, ...migration003, ...migration004, ...migration005, ...migration006, ...migration007, ...migration008, ...migration009, ...migration010, ...migration011, ...migration012]) await admin.query(statement);
});

afterAll(async () => {
  if (!admin) return;
  try {
    if (created) await admin.query(`DROP DATABASE \`${databaseName}\``);
  } finally { await admin.end(); }
});

beforeEach(async () => {
  for (const table of ["message_events", "messages", "matching_events", "user_matches"]) await admin!.query(`DELETE FROM ${table}`);
  vi.stubEnv("DB_CONNECTION", "mysql");
  vi.stubEnv("DB_DATABASE", databaseName);
  vi.stubEnv("DB_URL", undefined);
  vi.stubEnv("APP_URL", "http://localhost:3000");
  vi.stubEnv("PUBLIC_STORAGE_URL", undefined);
  vi.stubEnv("SANCTUM_TOKEN_PREFIX", undefined);
  vi.stubEnv("AUTH_ACCESS_TTL_SECONDS", undefined);
  vi.stubEnv("AUTH_REFRESH_TTL_SECONDS", undefined);
  for (const table of ["auth_social_identities", "auth_social_challenges", "auth_account_deletions", "auth_password_mail", "auth_password_resets", "profile_photo_cleanup", "profile_photo_operations", "auth_session_access_tokens", "auth_refresh_sessions", "auth_login_attempts", "profile_photos", "interest_profile", "settings", "denomination_practices", "churches", "profiles", "profile_locations", "church_practices", "denominations", "interests", "personality_traits", "professions", "personal_access_tokens", "users"]) {
    await admin!.query(`DELETE FROM \`${table}\``);
  }
  await admin!.query("INSERT INTO professions (id,name) VALUES (42,'Architecte')");
  for (const statement of [...publicFixture.data, ...authMeFixture.data]) await admin!.query(statement);
  await admin!.execute("UPDATE users SET password=? WHERE id IN (501,702)", [sessionHash]);
  for (const [id, owner, model, secret] of [
    [101, 501, "Modules\\Core\\Models\\User", "old-owner"],
    [103, 702, "Modules\\Core\\Models\\User", "other-owner"],
    [104, 501, "Unrelated\\Model", "other-model"],
  ] as const) await admin!.execute(`INSERT INTO personal_access_tokens
    (id,tokenable_type,tokenable_id,name,token,abilities,created_at)
    VALUES (?,?,?,'auth_token',?,'["*"]','2026-01-01 00:00:00')`, [id, model, owner, digest(secret)]);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("Mobile session lifecycle on isolated MariaDB/MySQL", () => {
  it("persists hashes and default lifetimes, and login revokes only previous owner families and PATs", async () => {
    const old = await create();
    const second = await create();
    const other = await create(sessionNow, "702");
    const result = await loginAccount({ email: sessionEmail, password: sessionPassword }, sessionNow);
    const stored = await state();
    expect(stored.families).toContainEqual(expect.objectContaining({
      id: familyId(result.refreshToken), refresh_hash: digest(result.refreshToken), password_fingerprint: digest(sessionHash),
      expires_at: sqlTime(new Date(sessionNow.getTime() + 30 * 86400_000)), revoked_at: null,
    }));
    expect(stored.tokens).toContainEqual(expect.objectContaining({
      id: tokenId(result.token), name: "mobile_session", token: digest(result.token.split("|")[1]),
      expires_at: sqlTime(new Date(sessionNow.getTime() + 900_000)),
    }));
    for (const secret of [result.refreshToken, result.token, result.token.split("|")[1], sessionHash, sessionPassword]) expect(JSON.stringify(stored)).not.toContain(secret);
    for (const previous of [old, second]) {
      expect(await verify(previous.token)).toBeNull();
      await expect(refreshMobileSession(previous.refreshToken, sessionNow)).rejects.toBeInstanceOf(UnauthenticatedError);
    }
    expect(await verify("101|old-owner")).toBeNull();
    expect(await verify(other.token)).not.toBeNull();
    expect(await verify(result.token)).not.toBeNull();
    expect(stored.tokens).toContainEqual(expect.objectContaining({ id: "104" }));
  });

  it("serializes concurrent body refreshes with stable echo and every returned sibling usable in any arrival order", async () => {
    const now = new Date();
    const initial = await create(now);
    const responses = await Promise.all(Array.from({ length: 6 }, () => refresh(request(initial.refreshToken))));
    const bodies = [];
    for (const response of responses) {
      expect(response.status).toBe(200);
      expect(response.headers.get("Cache-Control")).toBe("private, no-store");
      const body = await response.json();
      expect(body).toEqual({ token: expect.any(String), refreshToken: initial.refreshToken, token_type: "Bearer" });
      bodies.push(body);
    }
    expect(new Set(bodies.map((body) => body.token)).size).toBe(6);
    for (const body of bodies.reverse()) expect(await verify(body.token, new Date())).not.toBeNull();
    expect(await verify(initial.token, new Date())).not.toBeNull();
    expect((await rows("SELECT refresh_attempts FROM auth_refresh_sessions WHERE id=?", [familyId(initial.refreshToken)]))[0].refresh_attempts).toBe(6);
  });

  it("never falls back on invalid body credentials, keeps empty-body legacy rotation and distinguishes SQL failures", async () => {
    const now = new Date();
    const initial = await create(now);
    const before = await state();
    for (const credential of [null, "", "invalid", `r1.${randomUUID()}.${"a".repeat(64)}`, `r1.${familyId(initial.refreshToken)}.${"0".repeat(64)}`]) {
      expect((await refresh(request(credential, initial.token))).status).toBe(401);
      expect(await state()).toEqual(before);
    }
    const legacy = await refresh(new Request("http://localhost/api/v1/auth/refresh", {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${initial.token}` },
    }));
    expect(legacy.status).toBe(200);
    const body = await legacy.json();
    expect(body.data).toEqual({ token: expect.any(String), token_type: "Bearer" });
    expect(await verify(initial.token, now)).toBeNull();
    expect(await verify(body.data.token, now)).not.toBeNull();
    expect((await refresh(request(initial.refreshToken))).status).toBe(200);
    const unchanged = await state();
    vi.stubEnv("DB_DATABASE", `${databaseName}_absent`);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const unavailable = await refresh(request(initial.refreshToken));
    expect(unavailable.status).toBe(503);
    expect(await unavailable.json()).toEqual({ success: false, message: "Service temporarily unavailable" });
    expect(await state()).toEqual(unchanged);
  });

  it("revokes a whole family on logout, rejecting cross-owner links and preserving other families/models", async () => {
    const initial = await create();
    const sibling = await refreshMobileSession(initial.refreshToken, sessionNow);
    const independent = await create();
    const other = await create(sessionNow, "702");
    for (const id of [103, 104]) await admin!.execute("INSERT INTO auth_session_access_tokens VALUES (?,?,?)", [id, familyId(initial.refreshToken), sqlTime(sessionNow)]);
    const before = await state();
    await expect(withWriteDatabase((db) => revokeAccessMobileSession(db, { tokenId: "103", userId: "702", abilities: ["*"] }, sessionNow))).rejects.toBeInstanceOf(UnauthenticatedError);
    expect(await state()).toEqual(before);
    await logoutCurrentToken(sibling.token, sessionNow);
    for (const token of [initial.token, sibling.token]) expect(await verify(token)).toBeNull();
    await expect(refreshMobileSession(initial.refreshToken, sessionNow)).rejects.toBeInstanceOf(UnauthenticatedError);
    for (const token of [independent.token, other.token, "103|other-owner"]) expect(await verify(token)).not.toBeNull();
    expect((await state()).tokens).toContainEqual(expect.objectContaining({ id: "104" }));
  });

  it("fails closed on changed passwords, revoked/deleted families and missing managed bridges", async () => {
    for (const damage of ["password", "revoked", "deleted", "bridge"]) {
      const initial = await create(new Date());
      if (damage === "password") await admin!.execute("UPDATE users SET password=? WHERE id=501", [`${sessionHash}-changed`]);
      if (damage === "revoked") await admin!.execute("UPDATE auth_refresh_sessions SET revoked_at=? WHERE id=?", [sqlTime(new Date()), familyId(initial.refreshToken)]);
      if (damage === "deleted") await admin!.execute("DELETE FROM auth_refresh_sessions WHERE id=?", [familyId(initial.refreshToken)]);
      if (damage === "bridge") await admin!.execute("DELETE FROM auth_session_access_tokens WHERE access_token_id=?", [tokenId(initial.token)]);
      const before = await state();
      expect(await verify(initial.token, new Date())).toBeNull();
      expect((await refresh(new Request("http://localhost/api/v1/auth/refresh", { method: "POST", headers: { Authorization: `Bearer ${initial.token}` } }))).status).toBe(401);
      if (damage !== "bridge") expect((await refresh(request(initial.refreshToken))).status).toBe(401);
      expect(await state()).toEqual(before);
      await admin!.execute("UPDATE users SET password=? WHERE id=501", [sessionHash]);
    }
  });

  it("enforces family capabilities/deadline, permits expired access refresh and prunes only its expired PATs", async () => {
    const initial = await create();
    const independent = await create();
    const sibling = await refreshMobileSession(initial.refreshToken, sessionNow);
    await admin!.execute("UPDATE personal_access_tokens SET expires_at='2025-01-01 00:00:00' WHERE id IN (?,?)", [tokenId(initial.token), tokenId(independent.token)]);
    const deadline = "2026-01-02 03:05:05.123456";
    await admin!.execute("UPDATE auth_refresh_sessions SET abilities=?,expires_at=? WHERE id=?", ['["messages:read"]', deadline, familyId(initial.refreshToken)]);
    expect(await verify(sibling.token)).toBeNull();
    expect(await verify(initial.token)).toBeNull();
    const next = await refreshMobileSession(initial.refreshToken, sessionNow);
    expect(await verify(next.token)).toMatchObject({ abilities: ["messages:read"] });
    const stored = await state();
    expect(stored.tokens).toContainEqual(expect.objectContaining({ id: tokenId(next.token), abilities: '["messages:read"]', expires_at: deadline }));
    expect(stored.tokens).not.toContainEqual(expect.objectContaining({ id: tokenId(initial.token) }));
    for (const id of [tokenId(independent.token), tokenId(sibling.token), "103", "104"]) expect(stored.tokens).toContainEqual(expect.objectContaining({ id }));
    expect(stored.families).toContainEqual(expect.objectContaining({ id: familyId(initial.refreshToken), expires_at: deadline }));
    await expect(refreshMobileSession(initial.refreshToken, new Date("2026-01-02T03:05:05.124Z"))).rejects.toBeInstanceOf(UnauthenticatedError);
    expect(await state()).toEqual(stored);
  });

  it("atomically enforces the concurrent 30-per-family budget and resets at the next window", async () => {
    const now = new Date();
    const initial = await create(now);
    const independent = await create(now);
    for (let i = 0; i < 28; i++) await refreshMobileSession(initial.refreshToken, now);
    const results = await Promise.allSettled(Array.from({ length: 4 }, () => refreshMobileSession(initial.refreshToken, now)));
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(2);
    expect(results.filter((result) => result.status === "rejected" && result.reason instanceof RefreshRateLimitError)).toHaveLength(2);
    for (const result of results) if (result.status === "fulfilled") expect(await verify(result.value.token, now)).not.toBeNull();
    const before = await state();
    const response = await refresh(request(initial.refreshToken));
    expect(response.status).toBe(429);
    expect(Number(response.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(await state()).toEqual(before);
    await refreshMobileSession(independent.refreshToken, now);
    await refreshMobileSession(initial.refreshToken, new Date(now.getTime() + 60_000));
    expect((await rows("SELECT refresh_attempts FROM auth_refresh_sessions WHERE id=?", [familyId(initial.refreshToken)]))[0].refresh_attempts).toBe(1);
  });

  it("rolls back invalid TTLs and family/PAT/bridge insertion failures, leaving old refresh usable", async () => {
    const initial = await create();
    for (const [access, refreshTtl] of [["59", "120"], ["900", "899"], ["900", "7776001"]]) {
      vi.stubEnv("AUTH_ACCESS_TTL_SECONDS", access);
      vi.stubEnv("AUTH_REFRESH_TTL_SECONDS", refreshTtl);
      const before = await state();
      await expect(loginAccount({ email: sessionEmail, password: sessionPassword }, sessionNow)).rejects.toThrow("Invalid authentication configuration");
      await expect(refreshMobileSession(initial.refreshToken, sessionNow)).rejects.toThrow("Invalid authentication configuration");
      expect(await state()).toEqual(before);
    }
    vi.stubEnv("AUTH_ACCESS_TTL_SECONDS", "60");
    vi.stubEnv("AUTH_REFRESH_TTL_SECONDS", "120");
    const configured = await create();
    expect((await state()).families).toContainEqual(expect.objectContaining({ id: familyId(configured.refreshToken), expires_at: sqlTime(new Date(sessionNow.getTime() + 120_000)) }));
    // Use direct transactional creation here so the login rate limit does not hide insertion failures.
    for (const table of ["auth_refresh_sessions", "personal_access_tokens", "auth_session_access_tokens"]) {
      const before = await state();
      await admin!.query(`CREATE TRIGGER fail_mobile_insert BEFORE INSERT ON ${table} FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='synthetic mobile failure'`);
      try {
        await expect(withWriteDatabase(async (db) => {
          await revokeAccessMobileSession(db, { tokenId: tokenId(initial.token), userId: "501", abilities: ["*"] }, sessionNow);
          return createMobileSession(db, "501", sessionHash, sessionNow);
        })).rejects.toThrow("synthetic mobile failure");
        expect(await state()).toEqual(before);
        if (table !== "auth_refresh_sessions") {
          await expect(refreshMobileSession(initial.refreshToken, sessionNow)).rejects.toThrow("synthetic mobile failure");
          expect(await state()).toEqual(before);
        }
      } finally { await admin!.query("DROP TRIGGER fail_mobile_insert"); }
      expect(await verify(initial.token)).not.toBeNull();
      expect((await refreshMobileSession(initial.refreshToken, sessionNow)).refreshToken).toBe(initial.refreshToken);
    }
  });
});
