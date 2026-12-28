import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import openapi from "../contracts/openapi.json";
import { apiValidator } from "./support/api-validator.mjs";
import expected from "./fixtures/auth-me.expected.json";
import passwords from "./fixtures/php-passwords.json";
import { createSqliteSessionFixture, sessionEmail, sessionPassword, sessionHash, sessionNow } from "./support/session-fixture";

vi.mock("server-only", () => ({}));

import { loginAccount, logoutCurrentToken, InvalidCredentialsError } from "@/server/auth/sessions";
import { getAuthMe, UnauthenticatedError } from "@/server/auth/me";
import { reserveLoginAttempt, LoginRateLimitError } from "@/server/auth/login-rate-limit";
import * as passwordVerifier from "@/server/auth/password";
import { POST as login } from "@/app/api/v1/auth/login/route";
import { POST as logout } from "@/app/api/v1/auth/logout/route";
import { GET as me } from "@/app/api/v1/auth/me/route";

const validateLogin = apiValidator(openapi.paths["/api/v1/auth/login"].post.responses["200"].content["application/json"].schema);
const validateLogout = apiValidator(openapi.paths["/api/v1/auth/logout"].post.responses["200"].content["application/json"].schema);
let directory: string;
let path: string;

function database<T>(action: (database: Database.Database) => T) {
  const db = new Database(path, { fileMustExist: true });
  try { return action(db); } finally { db.close(); }
}

function tokenRows() {
  return database((db) => db.prepare("SELECT id,tokenable_type,tokenable_id,name,token FROM personal_access_tokens ORDER BY id").all());
}

function loginRequest(body: unknown = { email: sessionEmail, password: sessionPassword }) {
  return new Request("http://localhost/api/v1/auth/login", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "ndolo-sessions-"));
  path = join(directory, "sessions.sqlite");
  createSqliteSessionFixture(path);
  vi.stubEnv("DB_CONNECTION", "sqlite");
  vi.stubEnv("DB_DATABASE", path);
  vi.stubEnv("DB_FOREIGN_KEYS", "true");
  vi.stubEnv("DB_URL", undefined);
  vi.stubEnv("APP_URL", "http://localhost:3000");
  vi.stubEnv("PUBLIC_STORAGE_URL", undefined);
  vi.stubEnv("SANCTUM_TOKEN_PREFIX", undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

describe("Login / me / logout on real SQLite storage", () => {
  it("issues an opaque Sanctum token, stores only its hash, and revokes same-owner old devices", async () => {
    const result = await loginAccount({ email: sessionEmail, password: sessionPassword }, sessionNow);
    const { token, token_type, refreshToken, ...data } = result;
    expect(data).toEqual(expected);
    expect(token_type).toBe("Bearer");
    expect(refreshToken).toEqual(expect.any(String));
    const [id, secret] = token.split("|");
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    const rows = database((db) => db.prepare("SELECT * FROM personal_access_tokens ORDER BY id").all()) as Record<string, unknown>[];
    expect(rows).toHaveLength(3);
    expect(rows.find((row) => String(row.id) === id)).toMatchObject({
      token: createHash("sha256").update(secret).digest("hex"), abilities: '["*"]',
      expires_at: new Date(sessionNow.getTime() + 15 * 60_000).toISOString().replace("T", " ").replace("Z", "000"),
      name: "mobile_session", tokenable_id: 501,
    });
    expect(rows.every((row) => row.token !== secret)).toBe(true);
    await expect(getAuthMe("101|synthetic-old-A", sessionNow)).rejects.toBeInstanceOf(UnauthenticatedError);
    expect((await getAuthMe(token, sessionNow)).user.id).toBe(501);
    await logoutCurrentToken(token, sessionNow);
    await expect(getAuthMe(token, sessionNow)).rejects.toBeInstanceOf(UnauthenticatedError);
    expect((await getAuthMe("103|synthetic-other-owner", sessionNow)).user.id).toBe(702);
    expect(tokenRows()).toHaveLength(2);
  });

  it("serves the exact success contracts and complete HTTP-handler journey", async () => {
    const response = await login(loginRequest({ email: sessionEmail, password: sessionPassword, rememberMe: true }));
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(validateLogin(body), JSON.stringify(validateLogin.errors)).toBe(true);
    expect(body.data.refreshToken).toEqual(expect.any(String));
    const request = new Request("http://localhost/api/v1/auth/me", { headers: { Authorization: `Bearer ${body.data.token}` } });
    expect((await me(request)).status).toBe(200);
    const outgoing = await logout(new Request("http://localhost/api/v1/auth/logout", {
      method: "POST", headers: { Authorization: `Bearer ${body.data.token}` }, body: '{"all":true}',
    }));
    expect(outgoing.status).toBe(200);
    expect(validateLogout(await outgoing.json())).toBe(true);
    expect((await me(request)).status).toBe(401);
    expect((await logout(new Request("http://localhost/api/v1/auth/logout", { method: "POST", headers: { Authorization: `Bearer ${body.data.token}` } }))).status).toBe(401);
  });

  it.each([sessionEmail, "unknown@example.invalid"])("returns the same 401 for wrong credentials (%s), without touching tokens", async (email) => {
    const before = tokenRows();
    const response = await login(loginRequest({ email, password: "wrong-password" }));
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ success: false, message: "Identifiants incorrects" });
    expect(tokenRows()).toEqual(before);
  });

  it("verifies PHP Argon2id hashes and preserves a configured token prefix", async () => {
    database((db) => db.prepare("UPDATE users SET password=? WHERE id=501").run(passwords.fixtures[4].hash));
    vi.stubEnv("SANCTUM_TOKEN_PREFIX", "ndolo_test_");
    const result = await loginAccount({ email: sessionEmail, password: sessionPassword }, sessionNow);
    expect(result.token.split("|")[1]).toMatch(/^ndolo_test_[0-9a-f]{64}$/);
    expect((await getAuthMe(result.token, sessionNow)).user.id).toBe(501);
  });

  it.each(["projection", "insert", "hash", "prefix"])("does not revoke existing sessions on %s failure", async (failure) => {
    if (failure === "projection") database((db) => db.exec("DROP TABLE settings"));
    if (failure === "insert") database((db) => db.exec("CREATE TRIGGER fail_issue BEFORE INSERT ON personal_access_tokens BEGIN SELECT RAISE(ABORT, 'synthetic issuance failure'); END"));
    if (failure === "hash") database((db) => db.exec("UPDATE users SET password='unsupported-hash' WHERE id=501"));
    if (failure === "prefix") vi.stubEnv("SANCTUM_TOKEN_PREFIX", "bad prefix");
    const before = tokenRows();
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await login(loginRequest())).status).toBe(503);
    expect(tokenRows()).toEqual(before);
  });

  it("rejects a password changed between verification and locking", async () => {
    const before = tokenRows();
    vi.spyOn(passwordVerifier, "verifyLaravelPassword").mockImplementationOnce(async () => {
      database((db) => db.prepare("UPDATE users SET password=? WHERE id=501").run(passwords.fixtures[4].hash));
      return true;
    });
    await expect(loginAccount({ email: sessionEmail, password: sessionPassword }, sessionNow)).rejects.toBeInstanceOf(InvalidCredentialsError);
    expect(tokenRows()).toEqual(before);
  });

  it("counts shared account/global attempts, including case variants, without storing raw email", async () => {
    for (let i = 0; i < 5; i++) await reserveLoginAttempt(i % 2 ? sessionEmail.toUpperCase() : sessionEmail, sessionNow);
    await expect(reserveLoginAttempt(sessionEmail, sessionNow)).rejects.toBeInstanceOf(LoginRateLimitError);
    await reserveLoginAttempt(sessionEmail, new Date(sessionNow.getTime() + 60_001));
    const rows = database((db) => db.prepare("SELECT * FROM auth_login_attempts").all());
    expect(rows).toHaveLength(2);
    expect(JSON.stringify(rows)).not.toContain(sessionEmail);
    expect(JSON.stringify(rows)).not.toContain(sessionPassword);
  });

  it("enforces the global budget across different account names", async () => {
    for (let i = 0; i < 60; i++) await reserveLoginAttempt(`synthetic-${i}@example.invalid`, sessionNow);
    await expect(reserveLoginAttempt("another@example.invalid", sessionNow)).rejects.toBeInstanceOf(LoginRateLimitError);
  });

  it("also charges the global budget for requests refused by an exhausted account bucket", async () => {
    for (let i = 0; i < 5; i++) await reserveLoginAttempt(sessionEmail, sessionNow);
    database((db) => db.prepare("UPDATE auth_login_attempts SET attempts=55 WHERE bucket=?")
      .run(createHash("sha256").update("login:global:v1").digest("hex")));
    for (let i = 0; i < 5; i++) await expect(reserveLoginAttempt(sessionEmail, sessionNow)).rejects.toBeInstanceOf(LoginRateLimitError);
    await expect(reserveLoginAttempt("fresh@example.invalid", sessionNow)).rejects.toBeInstanceOf(LoginRateLimitError);
    const attempts = database((db) => db.prepare("SELECT attempts FROM auth_login_attempts ORDER BY attempts").all());
    expect(attempts).toEqual([{ attempts: 5 }, { attempts: 60 }]);
  });

  it("does not offer password login for an account without a local password", async () => {
    database((db) => db.exec("UPDATE users SET password='' WHERE id=501"));
    const before = tokenRows();
    const response = await login(loginRequest());
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ success: false, message: "Identifiants incorrects" });
    expect(tokenRows()).toEqual(before);
  });

  it("returns 429 with Retry-After before expensive password work", async () => {
    for (let i = 0; i < 5; i++) await reserveLoginAttempt(sessionEmail, new Date());
    const check = vi.spyOn(passwordVerifier, "verifyLaravelPassword");
    const response = await login(loginRequest());
    expect(response.status).toBe(429);
    expect(Number(response.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(check).not.toHaveBeenCalled();
  });

  it("resets its own window without deleting unrelated stale counters", async () => {
    await reserveLoginAttempt(sessionEmail, sessionNow);
    const stale = createHash("sha256").update("synthetic-stale-counter").digest("hex");
    database((db) => db.prepare("INSERT INTO auth_login_attempts VALUES (?,1,'2025-01-01 00:00:00','2025-01-01 00:00:00')").run(stale));
    await reserveLoginAttempt(sessionEmail, new Date(sessionNow.getTime() + 60_001));
    expect(database((db) => db.prepare("SELECT bucket FROM auth_login_attempts WHERE bucket=?").get(stale))).toEqual({ bucket: stale });
  });

  it("never logs credentials or successful tokens", async () => {
    const logs = [vi.spyOn(console, "log"), vi.spyOn(console, "info"), vi.spyOn(console, "warn"), vi.spyOn(console, "error")];
    const response = await login(loginRequest());
    const body = await response.json();
    expect(response.status).toBe(200);
    const logged = JSON.stringify(logs.flatMap((spy) => spy.mock.calls));
    for (const secret of [sessionPassword, sessionHash, body.data.token, "SYNTHETIC_OTP_501", "SYNTHETIC_PUSH_501"]) expect(logged).not.toContain(secret);
  });

  it.each([undefined, "Basic abc", "Bearer 101|wrong", "Bearer 999|unknown"])("does not delete any session for invalid logout %s", async (authorization) => {
    const before = tokenRows();
    const response = await logout(new Request("http://localhost/api/v1/auth/logout", {
      method: "POST", headers: authorization ? { Authorization: authorization } : {},
    }));
    expect(response.status).toBe(401);
    expect(tokenRows()).toEqual(before);
  });

  it("rolls back a failed token deletion", async () => {
    database((db) => db.exec("CREATE TRIGGER fail_logout BEFORE DELETE ON personal_access_tokens BEGIN SELECT RAISE(ABORT, 'synthetic deletion failure'); END"));
    const before = tokenRows();
    await expect(logoutCurrentToken("101|synthetic-old-A", sessionNow)).rejects.toThrow();
    expect(tokenRows()).toEqual(before);
  });
});
