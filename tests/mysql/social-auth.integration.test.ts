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
import { createSocialJwksFixture } from "../support/social-jwks-fixture.mjs";
import { sessionEmail, sessionHash, sessionPassword } from "../support/session-fixture";
import type { QueryValue } from "@/server/database";

vi.mock("server-only", () => ({}));

const databaseName = `ndolo_next_test_${process.pid}_${randomBytes(6).toString("hex")}`;
const nativeFetch = globalThis.fetch;
const credential = "101|social-fixture-owner";
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
let admin: Connection | undefined;
let created = false;
let fixture: Awaited<ReturnType<typeof createSocialJwksFixture>>;
let auth: typeof import("@/server/auth/social-auth");
let storage: typeof import("@/server/database");
let now: Date;

async function rows(sql: string, parameters: (string | number)[] = []) {
  return (await admin!.execute<RowDataPacket[]>(sql, parameters))[0];
}
async function state() {
  const result: Record<string, RowDataPacket[]> = {};
  for (const table of ["users", "profiles", "auth_social_identities", "auth_social_challenges", "auth_refresh_sessions", "personal_access_tokens", "auth_session_access_tokens"]) {
    result[table] = await rows(`SELECT * FROM ${table} ORDER BY 1`);
  }
  return result;
}
async function proof(provider: "google" | "apple" = "google", claims: Record<string, unknown> = {}) {
  const challenge = await auth.issueSocialChallenge(provider, now);
  const second = Math.floor(+now / 1000);
  return { provider, challenge_id: challenge.challenge_id, id_token: await fixture.sign(provider,
    { nonce: challenge.nonce, iat: second, exp: second + 300, ...claims }) };
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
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
  for (const statement of [...migration001, ...migration002, ...migration003, ...migration004, ...migration005,
    ...migration006, ...migration007, ...migration008, ...migration009, ...migration010, ...migration011, ...migration012]) await admin.query(statement);
  fixture = await createSocialJwksFixture();
});
afterAll(async () => {
  try { await fixture?.close(); }
  finally {
    if (admin) {
      try { if (created) await admin.query(`DROP DATABASE \`${databaseName}\``); }
      finally { await admin.end(); }
    }
  }
});
beforeEach(async () => {
  for (const table of ["message_events", "messages", "matching_events", "user_matches"]) await admin!.query(`DELETE FROM ${table}`);
  vi.resetModules();
  now = new Date(Math.floor(Date.now() / 1000) * 1000);
  for (const [key, value] of Object.entries({ DB_CONNECTION: "mysql", DB_DATABASE: databaseName,
    APP_URL: "http://localhost:3000", GOOGLE_CLIENT_IDS: "google-client.apps.googleusercontent.com",
    APPLE_CLIENT_IDS: "com.ndolo.fixture", ACCOUNT_DELETION_ENABLED: "true" })) vi.stubEnv(key, value);
  for (const key of ["DB_URL", "PUBLIC_STORAGE_URL", "SANCTUM_TOKEN_PREFIX", "AUTH_ACCESS_TTL_SECONDS", "AUTH_REFRESH_TTL_SECONDS"]) vi.stubEnv(key, undefined);
  for (const table of ["auth_social_identities", "auth_social_challenges", "auth_account_deletions", "auth_password_mail",
    "auth_password_resets", "auth_registration_operations", "auth_phone_challenges", "profile_photo_cleanup", "profile_photo_operations",
    "auth_session_access_tokens", "auth_refresh_sessions", "auth_login_attempts", "profile_photos", "interest_profile",
    "personality_trait_profile", "settings", "denomination_practices", "churches", "profiles", "profile_locations",
    "church_practices", "denominations", "interests", "personality_traits", "professions", "personal_access_tokens", "users"]) await admin!.query(`DELETE FROM \`${table}\``);
  await admin!.query("INSERT INTO professions (id,name) VALUES (42,'Architecte')");
  for (const statement of [...references.data, ...me.data]) await admin!.query(statement);
  await admin!.execute("UPDATE users SET password=?", [sessionHash]);
  await admin!.execute(`INSERT INTO personal_access_tokens (id,tokenable_type,tokenable_id,name,token,abilities,created_at)
    VALUES (101,?,501,'auth_token',?,'["*"]','2026-01-01 00:00:00')`, ["Modules\\Core\\Models\\User", digest("social-fixture-owner")]);
  fixture.requests.length = 0;
  vi.stubGlobal("fetch", vi.fn((input: string | URL | Request, init?: RequestInit) => {
    const urls: Record<string, string> = { "https://www.googleapis.com/oauth2/v3/certs": "/google/oauth2/v3/certs",
      "https://appleid.apple.com/auth/keys": "/apple/auth/keys" };
    const target = urls[String(input)];
    if (!target) throw new Error(`Unexpected network request: ${String(input)}`);
    return nativeFetch(`${fixture.origin}${target}`, init);
  }));
  storage = await import("@/server/database");
  auth = await import("@/server/auth/social-auth");
});
afterEach(async () => {
  await admin?.rollback();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("social authentication on isolated MariaDB/MySQL through migration 010", () => {
  it("verifies real Google/Apple signatures, creates honest accounts and restores social families", async () => {
    const profiles = await rows("SELECT * FROM profiles ORDER BY id");
    for (const provider of ["google", "apple"] as const) {
      const first = await auth.loginSocialAccount(await proof(provider), now);
      expect(first).toMatchObject({ isNewUser: true, data: { is_new_user: true, profile: null } });
      expect(await rows("SELECT password,username FROM users WHERE email=?", [`${provider}@example.invalid`]))
        .toEqual([expect.objectContaining({ password: "", username: expect.stringMatching(new RegExp(`^${provider}-`)) })]);
      const { getAuthMe } = await import("@/server/auth/me");
      const { refreshMobileSession } = await import("@/server/auth/mobile-sessions");
      expect(await getAuthMe(first.data.token, now)).toMatchObject({ profile: null });
      const refreshed = await refreshMobileSession(first.data.refreshToken, now);
      expect(refreshed.refreshToken).toBe(first.data.refreshToken);
      expect(await getAuthMe(refreshed.token, now)).toMatchObject({ profile: null });
      const returning = await auth.loginSocialAccount(await proof(provider, { email: undefined, name: undefined }), now);
      expect(returning).toMatchObject({ isNewUser: false, data: { is_new_user: false } });
    }
    expect(await rows("SELECT * FROM profiles ORDER BY id")).toEqual(profiles);
    expect(await rows("SELECT auth_method,social_identity_id FROM auth_refresh_sessions")).toEqual([
      expect.objectContaining({ auth_method: "social", social_identity_id: expect.any(String) }),
      expect.objectContaining({ auth_method: "social", social_identity_id: expect.any(String) }),
      expect.objectContaining({ auth_method: "social", social_identity_id: expect.any(String) }),
      expect.objectContaining({ auth_method: "social", social_identity_id: expect.any(String) }),
    ]);
    expect(fixture.requests).toEqual([{ path: "/google/oauth2/v3/certs" }, { path: "/apple/auth/keys" }]);
  });

  it("keeps collisions unlinked, then permits explicit idempotent linking without session replacement", async () => {
    const input = await proof("apple", { email: sessionEmail.toUpperCase() });
    const before = await state();
    await expect(auth.loginSocialAccount(input, now)).rejects.toMatchObject({ status: 409, body: { code: "ACCOUNT_LINK_REQUIRED" } });
    expect(await state()).toEqual(before);
    for (let i = 0; i < 2; i++) await auth.linkSocialAccount(credential, { ...(i ? await proof("apple") : input), current_password: sessionPassword }, now);
    expect(await rows("SELECT provider,subject,CAST(user_id AS CHAR) AS user_id FROM auth_social_identities"))
      .toEqual([{ provider: "apple", subject: "apple-fixture-subject", user_id: "501" }]);
    expect((await state()).personal_access_tokens).toEqual(before.personal_access_tokens);
    expect((await state()).users).toEqual(before.users);
    const conflict = { ...await proof("apple", { sub: "replacement-subject" }), current_password: sessionPassword };
    const linked = await state();
    await expect(auth.linkSocialAccount(credential, conflict, now)).rejects.toMatchObject({ status: 409 });
    expect(await state()).toEqual(linked);
  });

  it("allows only one concurrent use of a challenge and rolls back the losing new account", async () => {
    const challenge = await auth.issueSocialChallenge("google", now);
    const inputs = await Promise.all(["first", "second"].map(async (sub) => ({ provider: "google" as const,
      challenge_id: challenge.challenge_id, id_token: await fixture.sign("google", { nonce: challenge.nonce,
        sub, email: `${sub}@example.invalid`, iat: Math.floor(+now / 1000), exp: Math.floor(+now / 1000) + 300 }) })));
    const results = await Promise.allSettled(inputs.map((input) => auth.loginSocialAccount(input, now)));
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected").map((result) => result.reason)).toEqual([expect.objectContaining({ status: 401 })]);
    const stored = await state();
    expect(stored.users).toHaveLength(3);
    expect(stored.auth_social_identities).toHaveLength(1);
    expect(stored.auth_refresh_sessions).toHaveLength(1);
    expect(stored.auth_session_access_tokens).toHaveLength(1);
    expect(stored.auth_social_challenges).toEqual([expect.objectContaining({ consumed_at: expect.any(String) })]);
  });

  it.each(["same subject", "normalized email"])("maps a concurrent %s unique-key race to 409 with no orphans", async (race) => {
    const first = await proof("google", { sub: "race-subject", email: "RACE@example.invalid" });
    const second = await proof("google", { sub: race === "same subject" ? "race-subject" : "other-subject",
      email: race === "same subject" ? "different@example.invalid" : "race@example.invalid" });
    const original = storage.withWriteDatabase;
    const bothRead = deferred();
    const identitiesRead = deferred();
    let arrivals = 0;
    let identityArrivals = 0;
    // Force both READ COMMITTED transactions beyond the collision lookup before either INSERT.
    vi.spyOn(storage, "withWriteDatabase").mockImplementation((work, isolation) => original((db) => work({ ...db,
      async all<T extends Record<string, unknown>>(sql: string, params?: QueryValue[]) {
        const result = await db.all<T>(sql, params);
        if (sql === "SELECT id FROM users WHERE LOWER(email)=? LIMIT 1") {
          if (++arrivals === 2) bothRead.resolve();
          await bothRead.promise;
        }
        if (race === "same subject" && sql === "SELECT id FROM auth_social_identities WHERE provider=? AND subject=? LIMIT 1 FOR UPDATE") {
          if (++identityArrivals === 2) identitiesRead.resolve();
          await identitiesRead.promise;
        }
        return result;
      },
    }), isolation));
    const results = await Promise.allSettled([auth.loginSocialAccount(first, now), auth.loginSocialAccount(second, now)]);
    expect(arrivals).toBe(2);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected").map((result) => result.reason))
      .toEqual([expect.objectContaining({ status: 409, body: expect.objectContaining({ code: "ACCOUNT_LINK_REQUIRED" }) })]);
    const stored = await state();
    expect(stored.users).toHaveLength(3);
    expect(stored.auth_social_identities).toHaveLength(1);
    expect(stored.auth_refresh_sessions).toHaveLength(1);
    expect(stored.auth_session_access_tokens).toHaveLength(1);
    expect(stored.auth_social_challenges.filter((row) => row.consumed_at !== null)).toHaveLength(1);
    expect(await rows("SELECT email FROM users WHERE id NOT IN (501,702)"))
      .toEqual([{ email: race === "same subject" ? expect.stringMatching(/^(race|different)@example\.invalid$/) : "race@example.invalid" }]);
    if (race === "same subject") expect(identityArrivals).toBe(2);
  });

  it("does not resurrect an observed existing identity when account deletion wins the transaction race", async () => {
    await admin!.query("DELETE FROM profile_photos WHERE profile_id=801");
    await auth.linkSocialAccount(credential, { ...await proof(), current_password: sessionPassword }, now);
    const input = await proof();
    const challenges = (await state()).auth_social_challenges;
    const observed = deferred();
    const resume = deferred();
    const original = storage.withReadDatabase;
    const spy = vi.spyOn(storage, "withReadDatabase").mockImplementation(async (work) => {
      let identityLookup = false;
      const result = await original((db) => work({ ...db, async all(sql, params) {
        if (sql.includes("FROM auth_social_identities")) identityLookup = true;
        return db.all(sql, params);
      } }));
      if (identityLookup) { observed.resolve(); await resume.promise; }
      return result;
    });
    const pending = auth.loginSocialAccount(input, now);
    const settled = Promise.allSettled([pending]);
    try {
      await observed.promise;
      const { deleteOwnAccount } = await import("@/server/auth/account-deletion");
      await deleteOwnAccount(credential, { password: sessionPassword }, now);
    } finally { resume.resolve(); }
    expect(await settled).toEqual([{ status: "rejected", reason: expect.objectContaining({ status: 409 }) }]);
    spy.mockRestore();
    const stored = await state();
    expect(stored.users).toEqual([expect.objectContaining({ id: "702" })]);
    expect(stored.auth_social_identities).toEqual([]);
    expect(stored.auth_refresh_sessions).toEqual([]);
    expect(stored.auth_session_access_tokens).toEqual([]);
    expect(stored.auth_social_challenges).toEqual(challenges);
  });

  it("rolls back every new-account mutation when proof consumption, identity or session writes fail", async () => {
    for (const [event, table] of [["INSERT", "users"], ["INSERT", "auth_social_identities"], ["UPDATE", "auth_social_challenges"],
      ["INSERT", "auth_refresh_sessions"], ["INSERT", "personal_access_tokens"], ["INSERT", "auth_session_access_tokens"]]) {
      const input = await proof();
      const before = await state();
      await admin!.query(`CREATE TRIGGER fail_social BEFORE ${event} ON ${table} FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='synthetic social failure'`);
      try {
        await expect(auth.loginSocialAccount(input, now)).rejects.toThrow("synthetic social failure");
        expect(await state()).toEqual(before);
      } finally {
        await admin!.query("DROP TRIGGER fail_social");
        await admin!.query("DELETE FROM auth_login_attempts");
      }
    }
  });

  it("rechecks provider proof and app session expiry after a real link row-lock wait", async () => {
    const { createMobileSession } = await import("@/server/auth/mobile-sessions");
    const { sqlAuthTime } = await import("@/server/auth/time");
    const { UnauthenticatedError } = await import("@/server/auth/errors");
    for (const expiry of ["proof", "app session"]) {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(now);
      const pair = await storage.withWriteDatabase((db) => createMobileSession(db, "501", sessionHash, now));
      if (expiry === "app session") await admin!.execute("UPDATE auth_refresh_sessions SET expires_at=? WHERE id=?",
        [sqlAuthTime(new Date(+now + 2000)), pair.refreshToken.split(".")[1]]);
      const input = { ...await proof("apple", { exp: Math.floor(+now / 1000) + (expiry === "proof" ? 2 : 300) }), current_password: sessionPassword };
      const before = await state();
      const waiting = deferred();
      const original = storage.withWriteDatabase;
      const spy = vi.spyOn(storage, "withWriteDatabase").mockImplementation((work, isolation) => original((db) => work({ ...db,
        async all<T extends Record<string, unknown>>(sql: string, params?: QueryValue[]) {
          const pending = db.all<T>(sql, params);
          if (sql === "SELECT password FROM users WHERE id=? LIMIT 1 FOR UPDATE") waiting.resolve();
          return pending;
        },
      }), isolation));
      await admin!.beginTransaction();
      await admin!.query("SELECT id FROM users WHERE id=501 FOR UPDATE");
      const settled = Promise.allSettled([auth.linkSocialAccount(pair.token, input)]);
      try {
        await waiting.promise;
        vi.setSystemTime(new Date(+now + 3000));
      } finally { await admin!.commit(); }
      expect(await settled).toEqual([{ status: "rejected",
        reason: expect.any(expiry === "proof" ? auth.SocialProofError : UnauthenticatedError) }]);
      expect(await state()).toEqual(before);
      spy.mockRestore();
      vi.useRealTimers();
    }
  });
});
