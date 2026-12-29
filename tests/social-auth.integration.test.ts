import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createSocialJwksFixture } from "./support/social-jwks-fixture.mjs";
import { createSqliteSessionFixture, sessionEmail, sessionHash, sessionPassword } from "./support/session-fixture";

vi.mock("server-only", () => ({}));

let fixture: Awaited<ReturnType<typeof createSocialJwksFixture>>;
let auth: typeof import("@/server/auth/social-auth");
let handler: typeof import("@/server/auth/social-handler");
let directory: string;
let path: string;
let now: Date;
const credential = "101|synthetic-old-A";
const nativeFetch = globalThis.fetch;
const tables = ["users", "profiles", "auth_social_identities", "auth_social_challenges", "personal_access_tokens",
  "auth_refresh_sessions", "auth_session_access_tokens"];
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

function database<T>(work: (db: Database.Database) => T): T {
  const db = new Database(path, { fileMustExist: true });
  db.pragma("foreign_keys = ON");
  try { return work(db); } finally { db.close(); }
}
function state() {
  // Rate reservations intentionally survive rejected authentication transactions.
  return database((db) => Object.fromEntries(tables.map((table) => [table, db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all()])));
}
function request(body: unknown, bearer?: string, method = "POST") {
  return new Request("http://localhost/api/v1/auth/social-login", { method,
    headers: { "Content-Type": "application/json", ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) },
    ...(method === "GET" ? {} : { body: JSON.stringify(body) }) });
}
async function proof(provider: "google" | "apple" = "google", claims: Record<string, unknown> = {}) {
  const challenge = await auth.issueSocialChallenge(provider, now);
  const second = Math.floor(now.getTime() / 1000);
  return { provider, challenge_id: challenge.challenge_id, id_token: await fixture.sign(provider,
    { nonce: challenge.nonce, iat: second, exp: second + 300, ...claims }) };
}

beforeAll(async () => { fixture = await createSocialJwksFixture(); });
afterAll(async () => { await fixture?.close(); });
beforeEach(async () => {
  vi.resetModules();
  directory = mkdtempSync(join(tmpdir(), "ndolo-social-auth-"));
  path = join(directory, "auth.sqlite");
  createSqliteSessionFixture(path);
  now = new Date(Math.floor(Date.now() / 1000) * 1000);
  for (const [key, value] of Object.entries({ DB_CONNECTION: "sqlite", DB_DATABASE: path, DB_FOREIGN_KEYS: "true",
    APP_URL: "http://localhost:3000", GOOGLE_CLIENT_IDS: "google-client.apps.googleusercontent.com",
    APPLE_CLIENT_IDS: "com.ndolo.fixture", ACCOUNT_DELETION_ENABLED: "true" })) vi.stubEnv(key, value);
  for (const key of ["DB_URL", "SANCTUM_TOKEN_PREFIX", "AUTH_ACCESS_TTL_SECONDS", "AUTH_REFRESH_TTL_SECONDS", "PUBLIC_STORAGE_URL"]) vi.stubEnv(key, undefined);
  fixture.requests.length = 0;
  vi.stubGlobal("fetch", vi.fn((input: string | URL | Request, init?: RequestInit) => {
    const urls: Record<string, string> = { "https://www.googleapis.com/oauth2/v3/certs": "/google/oauth2/v3/certs",
      "https://appleid.apple.com/auth/keys": "/apple/auth/keys" };
    const target = urls[String(input)];
    if (!target) throw new Error(`Unexpected network request: ${String(input)}`);
    return nativeFetch(`${fixture.origin}${target}`, init);
  }));
  // Reset the provider's JWKS cache before importing any route or authentication module.
  auth = await import("@/server/auth/social-auth");
  handler = await import("@/server/auth/social-handler");
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

describe("social authentication with real signed proofs on isolated SQLite", () => {
  it("persists only a nonce hash and a bounded, anonymous five-minute challenge", async () => {
    const challenge = await auth.issueSocialChallenge("google", now);
    expect(challenge).toEqual({ challenge_id: expect.any(String), nonce: expect.stringMatching(/^[0-9a-f]{64}$/), expires_in: 300 });
    expect(state().auth_social_challenges).toEqual([expect.objectContaining({ id: challenge.challenge_id,
      provider: "google", nonce_hash: digest(challenge.nonce), consumed_at: null })]);
    expect(JSON.stringify(state())).not.toContain(challenge.nonce);
    const { sqlAuthTime } = await import("@/server/auth/time");
    expect(state().auth_social_challenges[0]).toMatchObject({ created_at: sqlAuthTime(now), expires_at: sqlAuthTime(new Date(+now + 300000)) });
  });

  it.each(["google", "apple"] as const)("returns 201 for %s without inventing a password, profile, DOB or verification", async (provider) => {
    const profiles = state().profiles;
    const { POST } = await import("@/app/api/v1/auth/social-login/route");
    const response = await POST(request(await proof(provider)));
    expect(response.status).toBe(201);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    const { data } = await response.json();
    expect(data).toMatchObject({ is_new_user: true, profile: null, token: expect.any(String), refreshToken: expect.any(String) });
    expect(state().users).toContainEqual(expect.objectContaining({ email: `${provider}@example.invalid`, password: "",
      username: expect.stringMatching(new RegExp(`^${provider}-`)) }));
    expect(state().profiles).toEqual(profiles);
    expect(state().auth_refresh_sessions).toEqual([expect.objectContaining({ auth_method: "social", social_identity_id: expect.any(String), password_fingerprint: digest("") })]);
    const { getAuthMe } = await import("@/server/auth/me");
    const { refreshMobileSession } = await import("@/server/auth/mobile-sessions");
    const { verifyDatabaseSanctumPersonalToken } = await import("@/server/auth/sanctum-database");
    expect(await getAuthMe(data.token, now)).toMatchObject({ profile: null });
    const sibling = await refreshMobileSession(data.refreshToken, now);
    expect(sibling.refreshToken).toBe(data.refreshToken);
    expect(await verifyDatabaseSanctumPersonalToken(sibling.token, { now })).not.toBeNull();
    const { loginAccount, InvalidCredentialsError } = await import("@/server/auth/sessions");
    await expect(loginAccount({ email: `${provider}@example.invalid`, password: sessionPassword }, now)).rejects.toBeInstanceOf(InvalidCredentialsError);
    expect(fixture.requests).toEqual([{ path: provider === "google" ? "/google/oauth2/v3/certs" : "/apple/auth/keys" }]);
  });

  it("onboards only through explicit POST /profile and GET returns the submitted profile", async () => {
    const { data } = await auth.loginSocialAccount(await proof(), now);
    const { GET, POST } = await import("@/app/api/v1/profile/route");
    expect((await GET(request(undefined, data.token, "GET"))).status).toBe(404);
    const response = await POST(request({ first_name: "Fixture", last_name: "Onboarded", gender: "female", date_of_birth: "1994-06-15" }, data.token));
    expect(response.status).toBe(201);
    const body = await response.json();
    expect(body.data).toMatchObject({ firstName: "Fixture", lastName: "Onboarded", gender: "female", isVerified: false,
      dateOfBirth: "1994-06-15T00:00:00.000000Z", photos: [] });
    expect(await (await GET(request(undefined, data.token, "GET"))).json()).toEqual({ success: true, data: body.data });
  });

  it("returns a known provider/subject without email or name and never overwrites local claims", async () => {
    const initial = await auth.loginSocialAccount(await proof(), now);
    const before = state().users;
    const response = await handler.handleSocialRequest(request(await proof("google", { email: undefined, name: undefined })), "google");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ is_new_user: false, profile: null });
    const third = await auth.loginSocialAccount(await proof("google", { email: "changed@example.invalid", name: "Changed" }), now);
    expect(third.isNewUser).toBe(false);
    expect(state().users).toEqual(before);
    expect(state().auth_social_identities).toHaveLength(1);
    const { verifyDatabaseSanctumPersonalToken } = await import("@/server/auth/sanctum-database");
    expect(await verifyDatabaseSanctumPersonalToken(initial.data.token, { now })).toBeNull();
  });

  it("requires explicit linking on verified email collision even with an opportunistic app Bearer", async () => {
    for (const bearer of [undefined, credential]) {
      const input = await proof("google", { email: sessionEmail.toUpperCase() });
      const before = state();
      const response = await handler.handleSocialRequest(request(input, bearer), "login");
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: "ACCOUNT_LINK_REQUIRED" });
      expect(state()).toEqual(before);
    }
  });

  it("links with local password plus provider B proof, idempotently, without replacing sessions", async () => {
    const before = state();
    for (let i = 0; i < 2; i++) {
      const input = { ...await proof("apple"), current_password: sessionPassword };
      const response = await handler.handleSocialRequest(request(input, credential), "link");
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ success: true, message: expect.any(String) });
    }
    expect(state().auth_social_identities).toEqual([expect.objectContaining({ provider: "apple", subject: "apple-fixture-subject", user_id: 501 })]);
    expect(state().personal_access_tokens).toEqual(before.personal_access_tokens);
    expect(state().auth_refresh_sessions).toEqual(before.auth_refresh_sessions);
    expect(state().users).toEqual(before.users);
  });

  it("rejects foreign subjects and occupied provider slots without overwriting either owner", async () => {
    await auth.linkSocialAccount(credential, { ...await proof(), current_password: sessionPassword }, now);
    database((db) => db.prepare("UPDATE users SET password=? WHERE id=702").run(sessionHash));
    for (const [bearer, sub] of [["103|synthetic-other-owner", "google-fixture-subject"], [credential, "other-subject"]]) {
      const input = { ...await proof("google", { sub }), current_password: sessionPassword };
      const before = state();
      await expect(auth.linkSocialAccount(bearer, input, now)).rejects.toMatchObject({ status: 409 });
      expect(state()).toEqual(before);
    }
  });

  it("requires current password and refuses passwordless linking without consuming proof", async () => {
    const input = { ...await proof("apple"), current_password: "incorrect" };
    const before = state();
    expect((await handler.handleSocialRequest(request(input, credential), "link")).status).toBe(401);
    expect(state()).toEqual(before);
    database((db) => db.exec("UPDATE users SET password='' WHERE id=501"));
    const passwordless = state();
    expect((await handler.handleSocialRequest(request({ ...input, current_password: sessionPassword }, credential), "link")).status).toBe(401);
    expect(state()).toEqual(passwordless);
  });

  it("rejects wrong nonce, wrong provider, expired challenge and replay without account mutations", async () => {
    const nonce = await proof("google", { nonce: "a".repeat(64) });
    const appleChallenge = await auth.issueSocialChallenge("apple", now);
    const wrong = { provider: "google" as const, challenge_id: appleChallenge.challenge_id,
      id_token: await fixture.sign("google", { nonce: appleChallenge.nonce, iat: Math.floor(+now / 1000), exp: Math.floor(+now / 1000) + 600 }) };
    // Keep the signed token valid past the challenge deadline to exercise the SQL recheck.
    const expired = await proof("google", { exp: Math.floor(+now / 1000) + 600 });
    for (const input of [nonce, wrong, expired]) {
      const before = state();
      await expect(auth.loginSocialAccount(input, input === expired ? new Date(+now + 300000) : now)).rejects.toMatchObject({ status: 401 });
      expect(state()).toEqual(before);
    }
    const valid = await proof();
    await auth.loginSocialAccount(valid, now);
    const before = state();
    await expect(auth.loginSocialAccount(valid, now)).rejects.toMatchObject({ status: 401 });
    expect(state()).toEqual(before);
  });

  it("does not create accounts for unverified email, expired tokens or forged signatures", async () => {
    const unverified = await proof("google", { email_verified: false });
    const expired = await proof("google", { exp: Math.floor(+now / 1000) - 1, iat: Math.floor(+now / 1000) - 30 });
    const signed = await proof();
    const parts = signed.id_token.split(".");
    parts[2] = `${parts[2][0] === "a" ? "b" : "a"}${parts[2].slice(1)}`;
    for (const input of [unverified, expired, { ...signed, id_token: parts.join(".") }]) {
      const before = state();
      await expect(auth.loginSocialAccount(input, now)).rejects.toMatchObject({ status: 401 });
      expect(state()).toEqual(before);
    }
  });

  it("rolls back user, identity, challenge consumption and every session insertion failure", async () => {
    const targets = ["INSERT ON users", "INSERT ON auth_social_identities", "UPDATE OF consumed_at ON auth_social_challenges",
      "INSERT ON auth_refresh_sessions", "INSERT ON personal_access_tokens", "INSERT ON auth_session_access_tokens"];
    for (const target of targets) {
      const input = await proof();
      const before = state();
      // These triggers are only for transaction rollback, never the deletion schema guard.
      database((db) => db.exec(`CREATE TRIGGER fail_social BEFORE ${target} BEGIN SELECT RAISE(ABORT,'synthetic social failure'); END`));
      try {
        await expect(auth.loginSocialAccount(input, now)).rejects.toThrow("synthetic social failure");
        expect(state()).toEqual(before);
      } finally { database((db) => db.exec("DROP TRIGGER fail_social; DELETE FROM auth_login_attempts")); }
    }
  });

  it("rolls back revocations and linking identity insertion if challenge consumption fails", async () => {
    const { withWriteDatabase } = await import("@/server/database");
    const { createMobileSession } = await import("@/server/auth/mobile-sessions");
    await withWriteDatabase((db) => createMobileSession(db, "501", sessionHash, now));
    await auth.linkSocialAccount(credential, { ...await proof(), current_password: sessionPassword }, now);
    const login = await proof();
    const link = { ...await proof("apple"), current_password: sessionPassword };
    const before = state();
    database((db) => db.exec("CREATE TRIGGER fail_consume BEFORE UPDATE OF consumed_at ON auth_social_challenges BEGIN SELECT RAISE(ABORT,'synthetic consume failure'); END"));
    await expect(auth.loginSocialAccount(login, now)).rejects.toThrow("synthetic consume failure");
    expect(state()).toEqual(before);
    await expect(auth.linkSocialAccount(credential, link, now)).rejects.toThrow("synthetic consume failure");
    expect(state()).toEqual(before);
    database((db) => db.exec("DROP TRIGGER fail_consume; CREATE TRIGGER fail_bridge BEFORE INSERT ON auth_session_access_tokens BEGIN SELECT RAISE(ABORT,'synthetic bridge failure'); END"));
    await expect(auth.loginSocialAccount(login, now)).rejects.toThrow("synthetic bridge failure");
    expect(state()).toEqual(before);
  });

  it("budgets social-link by authenticated user, not fresh challenge or provider", async () => {
    const google = await proof();
    const apple = await proof("apple");
    for (let i = 0; i < 5; i++) await expect(auth.linkSocialAccount(credential,
      { ...(i % 2 ? google : apple), current_password: "incorrect" }, now)).rejects.toMatchObject({ status: 401 });
    const fresh = { ...await proof("apple"), current_password: sessionPassword };
    const before = state();
    const response = await handler.handleSocialRequest(request(fresh, credential), "link");
    expect(response.status).toBe(429);
    expect(Number(response.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(state()).toEqual(before);
    database((db) => db.prepare("UPDATE users SET password=? WHERE id=702").run(sessionHash));
    await auth.linkSocialAccount("103|synthetic-other-owner", fresh, now);
    expect(state().auth_social_identities).toEqual([expect.objectContaining({ user_id: 702 })]);
  });

  it("preserves the password auth DTO and password-mode storage defaults", async () => {
    const { getAuthMe } = await import("@/server/auth/me");
    const before = await getAuthMe(credential, now);
    const { loginAccount } = await import("@/server/auth/sessions");
    const data = await loginAccount({ email: sessionEmail, password: sessionPassword }, now);
    const { token, refreshToken, token_type, ...projection } = data;
    expect(token).toEqual(expect.any(String));
    expect(refreshToken).toEqual(expect.any(String));
    expect(token_type).toBe("Bearer");
    expect(projection).toEqual(before);
    expect(data).not.toHaveProperty("is_new_user");
    expect(state().auth_refresh_sessions).toEqual([expect.objectContaining({ auth_method: "password", social_identity_id: null })]);
  });

  it("deletes linked identities under the 010 guard but leaves anonymous challenges untouched", async () => {
    database((db) => db.exec("DELETE FROM profile_photos WHERE profile_id=801"));
    await auth.linkSocialAccount(credential, { ...await proof(), current_password: sessionPassword }, now);
    await auth.issueSocialChallenge("apple", now);
    const challenges = state().auth_social_challenges;
    const { deleteOwnAccount } = await import("@/server/auth/account-deletion");
    await deleteOwnAccount(credential, { password: sessionPassword }, now);
    expect(state().users).toEqual([expect.objectContaining({ id: 702 })]);
    expect(state().auth_social_identities).toEqual([]);
    expect(state().auth_social_challenges).toEqual(challenges);
    expect(state().personal_access_tokens).toEqual(expect.arrayContaining([expect.objectContaining({ id: 103 }), expect.objectContaining({ id: 104 })]));
  });
});
