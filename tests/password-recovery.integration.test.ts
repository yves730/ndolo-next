import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import Mail from "nodemailer/lib/mailer/index.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSqliteSessionFixture, sessionEmail, sessionPassword, sessionHash, sessionNow } from "./support/session-fixture";

vi.mock("server-only", () => ({}));

import { withWriteDatabase } from "@/server/database";
import { changeAccountPassword, requestPasswordReset, resetAccountPassword } from "@/server/auth/password-recovery";
import { parseChangePasswordInput, parseForgotPasswordInput, parseResetPasswordInput, PasswordInputError } from "@/server/auth/password-input";
import { handlePasswordRequest } from "@/server/auth/password-handler";
import { deliverPasswordResetMail, openPasswordResetToken } from "@/server/auth/password-mail";
import * as passwords from "@/server/auth/password";
import { createMobileSession, refreshMobileSession } from "@/server/auth/mobile-sessions";
import { verifyDatabaseSanctumPersonalToken } from "@/server/auth/sanctum-database";
import { loginAccount, InvalidCredentialsError } from "@/server/auth/sessions";
import { UnauthenticatedError } from "@/server/auth/errors";
import { POST as canonicalChange } from "@/app/api/v1/auth/change-password/route";
import { POST as mobileChange } from "@/app/api/v1/profile/change-password/route";
import { POST as forgot } from "@/app/api/v1/auth/forgot-password/route";
import { POST as reset } from "@/app/api/v1/auth/reset-password/route";

let directory: string;
let path: string;
const newPassword = "synthetic-new-password-42";
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const changeInput = { current_password: sessionPassword, password: newPassword, password_confirmation: newPassword };
const later = (milliseconds: number) => new Date(sessionNow.getTime() + milliseconds);

function database<T>(work: (db: Database.Database) => T): T {
  const db = new Database(path, { fileMustExist: true });
  db.pragma("foreign_keys = ON");
  try { return work(db); } finally { db.close(); }
}

function rows(sql: string) {
  return database((db) => db.prepare(sql).all()) as Record<string, unknown>[];
}

function state() {
  // Quotas intentionally commit outside the password transaction.
  return Object.fromEntries(["users", "personal_access_tokens", "auth_refresh_sessions", "auth_session_access_tokens", "auth_password_resets", "auth_password_mail"]
    .map((table) => [table, rows(`SELECT * FROM ${table} ORDER BY 1`)]));
}

function request(body: unknown, bearer?: string) {
  return new Request("http://localhost/api/v1/auth/password", {
    method: "POST", headers: { "Content-Type": "application/json", ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) },
    body: JSON.stringify(body),
  });
}

async function proof(now = sessionNow) {
  await requestPasswordReset({ email: sessionEmail }, now);
  const [mail] = rows("SELECT reset_id,encrypted_token FROM auth_password_mail");
  return openPasswordResetToken(String(mail.encrypted_token), String(mail.reset_id));
}

const create = (owner = "501", now = sessionNow) => withWriteDatabase((db) => createMobileSession(db, owner, sessionHash, now));
const verify = (token: string, now = sessionNow) => verifyDatabaseSanctumPersonalToken(token, { now });

async function expectNewPassword() {
  const [user] = rows("SELECT password,remember_token FROM users WHERE id=501");
  expect(user.password).toMatch(/^\$2[aby]\$04\$/);
  expect(user.remember_token).toBeNull();
  expect(await passwords.verifyLaravelPassword(newPassword, String(user.password))).toBe(true);
  expect(await passwords.verifyLaravelPassword(sessionPassword, String(user.password))).toBe(false);
  expect(JSON.stringify(state())).not.toContain(newPassword);
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "ndolo-password-recovery-"));
  path = join(directory, "password.sqlite");
  createSqliteSessionFixture(path);
  database((db) => {
    db.prepare("UPDATE users SET password=? WHERE id=702").run(sessionHash);
    db.exec("UPDATE users SET remember_token='synthetic-remember' WHERE id=501");
  });
  for (const [key, value] of Object.entries({
    DB_CONNECTION: "sqlite", DB_DATABASE: path, DB_FOREIGN_KEYS: "true", APP_URL: "http://localhost:3000",
    HASH_DRIVER: "bcrypt", BCRYPT_ROUNDS: "4", PASSWORD_RESET_ENCRYPTION_KEY: "a".repeat(64),
    MAIL_MAILER: "smtp", MAIL_HOST: "127.0.0.1", MAIL_PORT: "2525", MAIL_ENCRYPTION: "none",
    MAIL_FROM_ADDRESS: "fixture@example.invalid", PASSWORD_RESET_URL: "http://127.0.0.1/reset",
  })) vi.stubEnv(key, value);
  for (const key of ["DB_URL", "PUBLIC_STORAGE_URL", "SANCTUM_TOKEN_PREFIX", "AUTH_ACCESS_TTL_SECONDS", "AUTH_REFRESH_TTL_SECONDS", "MAIL_USERNAME", "MAIL_PASSWORD"]) vi.stubEnv(key, undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

describe("Password recovery on real SQLite storage", () => {
  it.each(["canonical", "mobile"] as const)("changes through the %s route and revokes all owner sessions/proofs only", async (kind) => {
    const now = new Date();
    const current = await create("501", now);
    const independent = await create("501", now);
    const other = await create("702", now);
    await proof(now);
    const preserved = rows("SELECT * FROM personal_access_tokens WHERE id IN (103,104) ORDER BY id");
    const otherFamily = rows("SELECT * FROM auth_refresh_sessions WHERE user_id=702");
    const response = await (kind === "canonical" ? canonicalChange : mobileChange)(request(kind === "canonical" ? changeInput : {
      current_password: sessionPassword, new_password: newPassword, new_password_confirmation: newPassword,
    }, current.token));
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await response.json()).toEqual({ success: true, message: expect.any(String) });
    await expectNewPassword();
    expect(rows("SELECT * FROM personal_access_tokens WHERE tokenable_id=501").filter((row) => row.tokenable_type === "Modules\\Core\\Models\\User")).toEqual([]);
    expect(rows("SELECT * FROM personal_access_tokens WHERE id IN (101,102)")).toEqual([]);
    expect(rows("SELECT * FROM personal_access_tokens WHERE id IN (103,104) ORDER BY id")).toEqual(preserved);
    expect(rows("SELECT * FROM auth_refresh_sessions WHERE user_id=702")).toEqual(otherFamily);
    expect(rows("SELECT * FROM auth_refresh_sessions WHERE user_id=501 AND revoked_at IS NULL")).toEqual([]);
    for (const old of [current, independent]) {
      expect(await verify(old.token, now)).toBeNull();
      await expect(refreshMobileSession(old.refreshToken, now)).rejects.toBeInstanceOf(UnauthenticatedError);
    }
    expect(await verify(other.token, now)).not.toBeNull();
    expect(rows("SELECT * FROM auth_password_resets")).toEqual([]);
    expect(rows("SELECT * FROM auth_password_mail")).toEqual([]);
  });

  it("returns wrong-old-password 400 and wrong-Bearer 401 without changing account state", async () => {
    const before = state();
    const wrong = await canonicalChange(request({ ...changeInput, current_password: "wrong-old-password" }, "101|synthetic-old-A"));
    expect(wrong.status).toBe(400);
    const unauthorized = await mobileChange(request(changeInput, "101|wrong"));
    expect(unauthorized.status).toBe(401);
    expect(unauthorized.headers.get("WWW-Authenticate")).toBe("Bearer");
    expect(state()).toEqual(before);
  });

  it("parses actual mobile/canonical inputs, rejects conflicting aliases, and validates optional reset fields", async () => {
    expect(await parseChangePasswordInput(request(changeInput))).toEqual(changeInput);
    expect(await parseChangePasswordInput(request({ current_password: sessionPassword, new_password: newPassword, new_password_confirmation: newPassword }))).toEqual(changeInput);
    await expect(parseChangePasswordInput(request({ ...changeInput, new_password: "contradictory-password" }))).rejects.toBeInstanceOf(PasswordInputError);
    await expect(parseChangePasswordInput(request({ current_password: sessionPassword, password: newPassword }))).rejects.toMatchObject({ status: 422 });
    expect(await parseForgotPasswordInput(request({ email: ` ${sessionEmail} ` }))).toEqual({ email: sessionEmail });
    expect(await parseResetPasswordInput(request({ token: "synthetic", password: newPassword }))).toEqual({ token: "synthetic", password: newPassword });
    await expect(parseResetPasswordInput(request({ token: "synthetic", password: newPassword, password_confirmation: "different" }))).rejects.toMatchObject({ status: 422 });
    await expect(parseResetPasswordInput(request({ token: "synthetic", password: newPassword, user_id: 501 }))).rejects.toMatchObject({ status: 422 });
  });

  it("returns the identical generic forgot body for local, unknown and social-only accounts", async () => {
    const send = vi.spyOn(Mail.prototype, "sendMail").mockRejectedValue(new Error("Unexpected SMTP delivery"));
    database((db) => db.exec("UPDATE users SET password='' WHERE id=702"));
    const [social] = rows("SELECT email FROM users WHERE id=702");
    const bodies = [];
    for (const email of [sessionEmail, "unknown@example.invalid", social.email]) {
      const response = await forgot(request({ email }));
      expect(response.status).toBe(200);
      expect(response.headers.get("Cache-Control")).toBe("private, no-store");
      bodies.push(await response.json());
    }
    expect(bodies[0]).toEqual({ success: true, message: expect.any(String) });
    expect(bodies[1]).toEqual(bodies[0]);
    expect(bodies[2]).toEqual(bodies[0]);
    expect(rows("SELECT user_id FROM auth_password_resets WHERE user_id IS NOT NULL")).toEqual([{ user_id: 501 }]);
    expect(rows("SELECT user_id FROM auth_password_resets WHERE user_id IS NULL")).toEqual([{ user_id: null }, { user_id: null }]);
    const jobs = rows("SELECT r.user_id,r.token_hash,m.reset_id,m.encrypted_token FROM auth_password_mail m JOIN auth_password_resets r ON r.id=m.reset_id");
    expect(jobs).toHaveLength(3);
    const before = state();
    for (const job of jobs) {
      const token = openPasswordResetToken(String(job.encrypted_token), String(job.reset_id));
      expect(job.token_hash).toBe(digest(token));
      expect(JSON.stringify(before)).not.toContain(token);
      if (job.user_id === null) {
        await expect(resetAccountPassword({ token, password: newPassword, email: sessionEmail })).rejects.toMatchObject({ status: 400 });
      }
    }
    expect(state()).toEqual(before);
    expect(send).not.toHaveBeenCalled();
    database((db) => db.exec("DELETE FROM auth_password_resets WHERE user_id IS NOT NULL"));
    expect(await deliverPasswordResetMail({ now: new Date() })).toEqual({ accepted: 0, failed: 0, skipped: 2 });
    expect(send).not.toHaveBeenCalled();
    expect(rows("SELECT * FROM auth_password_mail")).toEqual([]);
    expect(rows("SELECT * FROM auth_password_resets")).toEqual([]);
  });

  it("fails missing mail configuration identically before looking up any account", async () => {
    database((db) => db.exec("UPDATE users SET password='' WHERE id=702"));
    const [social] = rows("SELECT email FROM users WHERE id=702");
    vi.stubEnv("PASSWORD_RESET_ENCRYPTION_KEY", undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const before = state();
    for (const email of [sessionEmail, "unknown@example.invalid", social.email]) {
      const response = await handlePasswordRequest(request({ email }), "forgot");
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ success: false, message: "Service temporarily unavailable" });
    }
    expect(error.mock.calls).toEqual(Array.from({ length: 3 }, () => ["Password service unavailable"]));
    expect(state()).toEqual(before);
  });

  it("returns identical forgot 503s for every account kind when the queue table is unavailable", async () => {
    database((db) => db.exec("UPDATE users SET password='' WHERE id=702"));
    const [social] = rows("SELECT email FROM users WHERE id=702");
    const before = state();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    database((db) => db.exec("ALTER TABLE auth_password_mail RENAME TO unavailable_password_mail"));
    try {
      for (const email of [sessionEmail, "unknown@example.invalid", social.email]) {
        const response = await handlePasswordRequest(request({ email }), "forgot");
        expect(response.status).toBe(503);
        expect(response.headers.get("Cache-Control")).toBe("private, no-store");
        expect(await response.json()).toEqual({ success: false, message: "Service temporarily unavailable" });
      }
    } finally { database((db) => db.exec("ALTER TABLE unavailable_password_mail RENAME TO auth_password_mail")); }
    expect(error.mock.calls).toEqual(Array.from({ length: 3 }, () => ["Password service unavailable"]));
    expect(state()).toEqual(before);
  });

  it("queues authenticated ciphertext and fingerprints without SMTP or plaintext storage", async () => {
    const send = vi.spyOn(Mail.prototype, "sendMail").mockRejectedValue(new Error("Unexpected SMTP delivery"));
    const token = await proof();
    const [stored] = rows("SELECT * FROM auth_password_resets");
    const [mail] = rows("SELECT * FROM auth_password_mail");
    expect(token).toMatch(/^pr1\.[0-9a-f-]{36}\.[0-9a-f]{64}$/);
    expect(stored).toMatchObject({ token_hash: digest(token), password_fingerprint: digest(sessionHash), email_fingerprint: digest(sessionEmail), expires_at: "2026-01-02 04:04:05.987000" });
    expect(mail).toMatchObject({ reset_id: stored.id, attempts: 0, sent_at: null, lease_id: null });
    expect(mail.encrypted_token).toMatch(/^v1\./);
    expect(JSON.stringify(state())).not.toContain(token);
    expect(JSON.stringify(state())).not.toContain(sessionPassword);
    expect(send).not.toHaveBeenCalled();
  });

  it("consumes a minimal mobile reset once, cascades mail and revokes current/independent/legacy sessions", async () => {
    const current = await create();
    const independent = await create();
    const other = await create("702");
    const token = await proof(new Date());
    const otherTokens = rows("SELECT * FROM personal_access_tokens WHERE tokenable_id=702 OR id=104 ORDER BY id");
    const otherFamily = rows("SELECT * FROM auth_refresh_sessions WHERE user_id=702");
    const response = await reset(request({ token, password: newPassword }));
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await response.json()).toEqual({ success: true, message: expect.any(String) });
    await expectNewPassword();
    for (const old of [current, independent]) {
      expect(await verify(old.token)).toBeNull();
      await expect(refreshMobileSession(old.refreshToken, sessionNow)).rejects.toBeInstanceOf(UnauthenticatedError);
    }
    expect(rows("SELECT id FROM personal_access_tokens WHERE id IN (101,102,103,104) ORDER BY id")).toEqual([{ id: 103 }, { id: 104 }]);
    expect(rows("SELECT * FROM personal_access_tokens WHERE tokenable_id=501").filter((row) => row.tokenable_type === "Modules\\Core\\Models\\User")).toEqual([]);
    expect(rows("SELECT * FROM auth_refresh_sessions WHERE user_id=501 AND revoked_at IS NULL")).toEqual([]);
    expect(rows("SELECT * FROM personal_access_tokens WHERE tokenable_id=702 OR id=104 ORDER BY id")).toEqual(otherTokens);
    expect(rows("SELECT * FROM auth_refresh_sessions WHERE user_id=702")).toEqual(otherFamily);
    expect(await verify(other.token)).not.toBeNull();
    expect(rows("SELECT * FROM auth_password_resets")).toEqual([]);
    expect(rows("SELECT * FROM auth_password_mail")).toEqual([]);
    const before = state();
    expect((await reset(request({ token, password: "synthetic-replay-password" }))).status).toBe(400);
    expect(state()).toEqual(before);
  });

  it("rejects the exact 60-minute expiry without consuming or changing anything", async () => {
    const token = await proof();
    const before = state();
    await expect(resetAccountPassword({ token, password: newPassword }, later(3600_000))).rejects.toMatchObject({ status: 400 });
    expect(state()).toEqual(before);
    await resetAccountPassword({ token, password: newPassword }, later(3599_999));
    await expectNewPassword();
  });

  it("resamples the default clock after hashing and rejects a proof that expired during hashing", async () => {
    const token = await proof();
    const before = state();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(later(3599_999));
    const realHash = passwords.hashLaravelPassword;
    const hash = vi.spyOn(passwords, "hashLaravelPassword").mockImplementationOnce(async (password) => {
      const result = await realHash(password);
      vi.setSystemTime(later(3600_000));
      return result;
    });
    await expect(resetAccountPassword({ token, password: newPassword })).rejects.toMatchObject({ status: 400 });
    expect(hash).toHaveBeenCalledOnce();
    expect(state()).toEqual(before);
  });

  it("resends after the quota window, invalidates old ciphertext/proof and accepts matching optional email/confirmation", async () => {
    const old = await proof();
    const token = await proof(later(60_001));
    expect(token).not.toBe(old);
    expect(rows("SELECT * FROM auth_password_mail")).toHaveLength(1);
    const before = state();
    await expect(resetAccountPassword({ token: old, password: newPassword }, later(60_001))).rejects.toMatchObject({ status: 400 });
    await expect(resetAccountPassword({ token, password: newPassword, email: "wrong@example.invalid" }, later(60_001))).rejects.toMatchObject({ status: 400 });
    expect(state()).toEqual(before);
    const parsed = await parseResetPasswordInput(request({ token, password: newPassword, email: sessionEmail, password_confirmation: newPassword }));
    await resetAccountPassword(parsed, later(60_001));
    await expectNewPassword();
  });

  it("rejects independently changed password and email fingerprints", async () => {
    const token = await proof();
    for (const field of ["password", "email"]) {
      const replacement = field === "password" ? await passwords.hashLaravelPassword("external-new-password") : "renamed@example.invalid";
      database((db) => db.prepare(`UPDATE users SET ${field}=? WHERE id=501`).run(replacement));
      const before = state();
      await expect(resetAccountPassword({ token, password: newPassword }, sessionNow)).rejects.toMatchObject({ status: 400 });
      expect(state()).toEqual(before);
      database((db) => db.prepare(`UPDATE users SET ${field}=? WHERE id=501`).run(field === "password" ? sessionHash : sessionEmail));
    }
  });

  it("returns 400 for malformed and forged proofs without password or session mutations", async () => {
    const token = await proof(new Date());
    const before = state();
    for (const invalid of ["not-a-token", `${token.slice(0, -1)}${token.endsWith("0") ? "1" : "0"}`]) {
      const response = await handlePasswordRequest(request({ token: invalid, password: newPassword }), "reset");
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ success: false, message: expect.any(String) });
    }
    expect(state()).toEqual(before);
  });

  it("rolls back password, session revocation and proof consumption on each write failure", async () => {
    await create();
    const token = await proof();
    for (const [event, table] of [["UPDATE", "users"], ["DELETE", "personal_access_tokens"], ["DELETE", "auth_password_resets"]]) {
      const before = state();
      database((db) => db.exec(`CREATE TRIGGER fail_password BEFORE ${event} ON ${table} BEGIN SELECT RAISE(ABORT,'synthetic password failure'); END`));
      try {
        await expect(changeAccountPassword("101|synthetic-old-A", changeInput, sessionNow)).rejects.toThrow("synthetic password failure");
        expect(state()).toEqual(before);
        await expect(resetAccountPassword({ token, password: newPassword }, sessionNow)).rejects.toThrow("synthetic password failure");
        expect(state()).toEqual(before);
      } finally { database((db) => db.exec("DROP TRIGGER fail_password")); }
    }
    await resetAccountPassword({ token, password: newPassword }, sessionNow);
    await expectNewPassword();
  });

  it("rolls back resend deletion and new proof when mail insertion fails", async () => {
    const token = await proof();
    const before = state();
    database((db) => db.exec("CREATE TRIGGER fail_mail BEFORE INSERT ON auth_password_mail BEGIN SELECT RAISE(ABORT,'synthetic mail failure'); END"));
    await expect(requestPasswordReset({ email: sessionEmail }, later(60_001))).rejects.toThrow("synthetic mail failure");
    expect(state()).toEqual(before);
    database((db) => db.exec("DROP TRIGGER fail_mail"));
    await resetAccountPassword({ token, password: newPassword }, later(60_001));
  });

  it("allows exactly one of two concurrent resets to consume the same proof", async () => {
    const token = await proof();
    const candidates = [newPassword, "synthetic-competing-password"];
    const realHash = passwords.hashLaravelPassword;
    let release!: () => void;
    let observed!: () => void;
    const paused = new Promise<void>((resolve) => { release = resolve; });
    const hashed = new Promise<void>((resolve) => { observed = resolve; });
    vi.spyOn(passwords, "hashLaravelPassword").mockImplementationOnce(async (password) => {
      const hash = await realHash(password);
      observed();
      await paused;
      return hash;
    });
    // Both calls observe the same proof; avoid competing synchronous SQLite BEGINs.
    const first = resetAccountPassword({ token, password: candidates[0] }, sessionNow);
    const settledFirst = Promise.allSettled([first]);
    await hashed;
    let second: PromiseSettledResult<void>[];
    try { second = await Promise.allSettled([resetAccountPassword({ token, password: candidates[1] }, sessionNow)]); }
    finally { release(); }
    const results = [...await settledFirst, ...second];
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected" && result.reason instanceof PasswordInputError && result.reason.status === 400)).toHaveLength(1);
    const [user] = rows("SELECT password FROM users WHERE id=501");
    const winner = results.findIndex((result) => result.status === "fulfilled");
    expect(await passwords.verifyLaravelPassword(candidates[winner], String(user.password))).toBe(true);
    expect(await passwords.verifyLaravelPassword(candidates[1 - winner], String(user.password))).toBe(false);
    expect(rows("SELECT * FROM auth_password_resets")).toEqual([]);
    expect(rows("SELECT * FROM auth_password_mail")).toEqual([]);
  });

  it("cannot restore an old hash or session when change overlaps verified login and refresh", async () => {
    const initial = await create();
    const realVerify = passwords.verifyLaravelPassword;
    const realHash = passwords.hashLaravelPassword;
    let release!: () => void;
    let observed!: () => void;
    const paused = new Promise<void>((resolve) => { release = resolve; });
    const verified = new Promise<void>((resolve) => { observed = resolve; });
    vi.spyOn(passwords, "verifyLaravelPassword").mockImplementationOnce(async (password, hash) => {
      const valid = await realVerify(password, hash);
      observed();
      await paused;
      return valid;
    });
    const login = Promise.allSettled([loginAccount({ email: sessionEmail, password: sessionPassword }, sessionNow)]);
    await verified;
    let releaseChange!: () => void;
    let observedHash!: () => void;
    const pausedChange = new Promise<void>((resolve) => { releaseChange = resolve; });
    const hashed = new Promise<void>((resolve) => { observedHash = resolve; });
    vi.spyOn(passwords, "hashLaravelPassword").mockImplementationOnce(async (password) => {
      const hash = await realHash(password);
      observedHash();
      await pausedChange;
      return hash;
    });
    const change = Promise.allSettled([changeAccountPassword("101|synthetic-old-A", changeInput, sessionNow)]);
    let refresh: PromiseSettledResult<Awaited<ReturnType<typeof refreshMobileSession>>>;
    try {
      await hashed;
      [refresh] = await Promise.allSettled([refreshMobileSession(initial.refreshToken, sessionNow)]);
    } finally { releaseChange(); }
    const [changed] = await change;
    release();
    const [loggedIn] = await login;
    expect(changed.status).toBe("fulfilled");
    expect(loggedIn.status).toBe("rejected");
    if (loggedIn.status === "rejected") expect(loggedIn.reason).toBeInstanceOf(InvalidCredentialsError);
    expect(refresh.status).toBe("fulfilled");
    if (refresh.status === "fulfilled") expect(await verify(refresh.value.token)).toBeNull();
    await expectNewPassword();
    expect(await verify(initial.token)).toBeNull();
    expect(rows("SELECT * FROM auth_refresh_sessions WHERE user_id=501 AND revoked_at IS NULL")).toEqual([]);
    await expect(loginAccount({ email: sessionEmail, password: sessionPassword }, sessionNow)).rejects.toBeInstanceOf(InvalidCredentialsError);
    const fresh = await loginAccount({ email: sessionEmail, password: newPassword }, sessionNow);
    expect(await verify(fresh.token)).not.toBeNull();
  });
});
