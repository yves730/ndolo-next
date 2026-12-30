import { createHash, randomBytes } from "node:crypto";
import { createConnection, type Connection, type RowDataPacket } from "mysql2/promise";
import Mail from "nodemailer/lib/mailer/index.js";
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
import { sessionEmail, sessionPassword, sessionHash, sessionNow } from "../support/session-fixture";
import { createSmtpFixture } from "../support/smtp-fixture.mjs";

vi.mock("server-only", () => ({}));

import { withWriteDatabase, type QueryValue } from "@/server/database";
import * as databases from "@/server/database";
import { changeAccountPassword, requestPasswordReset, resetAccountPassword } from "@/server/auth/password-recovery";
import { parseResetPasswordInput, PasswordInputError } from "@/server/auth/password-input";
import { handlePasswordRequest } from "@/server/auth/password-handler";
import { deliverPasswordResetMail, openPasswordResetToken } from "@/server/auth/password-mail";
import * as passwords from "@/server/auth/password";
import { createMobileSession, refreshMobileSession } from "@/server/auth/mobile-sessions";
import { verifyDatabaseSanctumPersonalToken } from "@/server/auth/sanctum-database";
import { loginAccount, InvalidCredentialsError } from "@/server/auth/sessions";
import { UnauthenticatedError } from "@/server/auth/errors";
import { POST as mobileChange } from "@/app/api/v1/profile/change-password/route";

const databaseName = `ndolo_next_test_${process.pid}_${randomBytes(6).toString("hex")}`;
let admin: Connection | undefined;
let created = false;
const newPassword = "synthetic-new-password-42";
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const later = (milliseconds: number) => new Date(sessionNow.getTime() + milliseconds);
const changeInput = { current_password: sessionPassword, password: newPassword, password_confirmation: newPassword };

async function rows(sql: string, parameters: (string | number)[] = []) {
  return (await admin!.execute<RowDataPacket[]>(sql, parameters))[0];
}

async function state() {
  // Rate-limit reservations deliberately survive a failed password transaction.
  const result: Record<string, RowDataPacket[]> = {};
  for (const table of ["users", "personal_access_tokens", "auth_refresh_sessions", "auth_session_access_tokens", "auth_password_resets", "auth_password_mail"]) {
    result[table] = await rows(`SELECT * FROM ${table} ORDER BY 1`);
  }
  return result;
}

function request(body: unknown, bearer?: string) {
  return new Request("http://localhost/api/v1/auth/password", {
    method: "POST", headers: { "Content-Type": "application/json", ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) },
    body: JSON.stringify(body),
  });
}

async function proof(now = sessionNow) {
  await requestPasswordReset({ email: sessionEmail }, now);
  const [mail] = await rows("SELECT reset_id,encrypted_token FROM auth_password_mail");
  return openPasswordResetToken(mail.encrypted_token, mail.reset_id);
}

const create = (owner = "501", now = sessionNow) => withWriteDatabase((db) => createMobileSession(db, owner, sessionHash, now));
const verify = (token: string, now = sessionNow) => verifyDatabaseSanctumPersonalToken(token, { now });

async function expectNewPassword() {
  const [user] = await rows("SELECT password,remember_token FROM users WHERE id=501");
  expect(user.password).toMatch(/^\$2[aby]\$04\$/);
  expect(user.remember_token).toBeNull();
  expect(await passwords.verifyLaravelPassword(newPassword, user.password)).toBe(true);
  expect(await passwords.verifyLaravelPassword(sessionPassword, user.password)).toBe(false);
  expect(JSON.stringify(await state())).not.toContain(newPassword);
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
  try { if (created) await admin.query(`DROP DATABASE \`${databaseName}\``); }
  finally { await admin.end(); }
});

beforeEach(async () => {
  for (const table of ["message_events", "messages", "matching_events", "user_matches"]) await admin!.query(`DELETE FROM ${table}`);
  for (const [key, value] of Object.entries({
    DB_CONNECTION: "mysql", DB_DATABASE: databaseName, APP_URL: "http://localhost:3000", HASH_DRIVER: "bcrypt", BCRYPT_ROUNDS: "4",
    PASSWORD_RESET_ENCRYPTION_KEY: "a".repeat(64), MAIL_MAILER: "smtp", MAIL_HOST: "127.0.0.1", MAIL_PORT: "2525", MAIL_ENCRYPTION: "none",
    MAIL_FROM_ADDRESS: "fixture@example.invalid", PASSWORD_RESET_URL: "http://127.0.0.1/reset",
  })) vi.stubEnv(key, value);
  for (const key of ["DB_URL", "PUBLIC_STORAGE_URL", "SANCTUM_TOKEN_PREFIX", "AUTH_ACCESS_TTL_SECONDS", "AUTH_REFRESH_TTL_SECONDS", "MAIL_USERNAME", "MAIL_PASSWORD"]) vi.stubEnv(key, undefined);
  for (const table of ["auth_social_identities", "auth_social_challenges", "auth_account_deletions", "auth_password_mail", "auth_password_resets", "profile_photo_cleanup", "profile_photo_operations", "auth_session_access_tokens", "auth_refresh_sessions", "auth_login_attempts", "profile_photos", "interest_profile", "settings", "denomination_practices", "churches", "profiles", "profile_locations", "church_practices", "denominations", "interests", "personality_traits", "professions", "personal_access_tokens", "users"]) {
    await admin!.query(`DELETE FROM \`${table}\``);
  }
  await admin!.query("INSERT INTO professions (id,name) VALUES (42,'Architecte')");
  for (const statement of [...references.data, ...me.data]) await admin!.query(statement);
  await admin!.execute("UPDATE users SET password=?,remember_token='synthetic-remember' WHERE id IN (501,702)", [sessionHash]);
  for (const [id, owner, model, secret] of [
    [101, 501, "Modules\\Core\\Models\\User", "synthetic-old-A"],
    [102, 501, "Modules\\Core\\Models\\User", "synthetic-old-B"],
    [103, 702, "Modules\\Core\\Models\\User", "synthetic-other-owner"],
    [104, 501, "Unrelated\\Model", "synthetic-other-model"],
  ] as const) await admin!.execute(`INSERT INTO personal_access_tokens
    (id,tokenable_type,tokenable_id,name,token,abilities,created_at)
    VALUES (?,?,?,'auth_token',?,'["*"]','2026-01-01 00:00:00')`, [id, model, owner, digest(secret)]);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("Password recovery on isolated MariaDB/MySQL", () => {
  it("leases different jobs to concurrent workers and accepts each once over loopback SMTP", async () => {
    const smtp = await createSmtpFixture();
    vi.stubEnv("MAIL_PORT", String(smtp.port));
    try {
      await requestPasswordReset({ email: sessionEmail }, sessionNow);
      await requestPasswordReset({ email: "bob@example.invalid" }, sessionNow);
      const results = await Promise.all([deliverPasswordResetMail({ limit: 1, now: sessionNow }), deliverPasswordResetMail({ limit: 1, now: sessionNow })]);
      expect(results).toEqual([{ accepted: 1, failed: 0, skipped: 0 }, { accepted: 1, failed: 0, skipped: 0 }]);
      expect(smtp.messages).toHaveLength(2);
      expect(new Set(smtp.messages.map((message) => message.text.match(/pr1\.[0-9a-f-]{36}\.[0-9a-f]{64}/)?.[0])).size).toBe(2);
      const jobs = await rows("SELECT encrypted_token,attempts,lease_id,sent_at FROM auth_password_mail");
      expect(jobs).toHaveLength(2);
      for (const job of jobs) expect(job).toMatchObject({ encrypted_token: "", attempts: 1, lease_id: null, sent_at: expect.any(String) });
    } finally { await smtp.close(); }
  });
  it("changes via the mobile alias, rejects bad credentials and revokes only the owner's families, legacy PATs and proofs", async () => {
    const now = new Date();
    const current = await create("501", now);
    const independent = await create("501", now);
    const other = await create("702", now);
    await proof(now);
    const before = await state();
    expect((await handlePasswordRequest(request({ ...changeInput, current_password: "wrong-password" }, current.token), "change")).status).toBe(400);
    expect((await handlePasswordRequest(request(changeInput, "101|wrong"), "change")).status).toBe(401);
    expect(await state()).toEqual(before);
    const response = await mobileChange(request({ current_password: sessionPassword, new_password: newPassword, new_password_confirmation: newPassword }, current.token));
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await response.json()).toEqual({ success: true, message: expect.any(String) });
    await expectNewPassword();
    for (const old of [current, independent]) {
      expect(await verify(old.token, now)).toBeNull();
      await expect(refreshMobileSession(old.refreshToken, now)).rejects.toBeInstanceOf(UnauthenticatedError);
    }
    expect(await rows("SELECT id FROM personal_access_tokens WHERE id IN (101,102,103,104) ORDER BY id")).toEqual([{ id: "103" }, { id: "104" }]);
    const stored = await state();
    expect(stored.personal_access_tokens.filter((row) => row.tokenable_id === "501" && row.tokenable_type === "Modules\\Core\\Models\\User")).toEqual([]);
    expect(stored.personal_access_tokens.filter((row) => ["103", "104"].includes(row.id))).toEqual(before.personal_access_tokens.filter((row) => ["103", "104"].includes(row.id)));
    expect(stored.auth_refresh_sessions.filter((row) => row.user_id === "702")).toEqual(before.auth_refresh_sessions.filter((row) => row.user_id === "702"));
    expect(stored.auth_refresh_sessions.filter((row) => row.user_id === "501" && row.revoked_at === null)).toEqual([]);
    expect(stored.auth_password_resets).toEqual([]);
    expect(stored.auth_password_mail).toEqual([]);
    expect(await verify(other.token, now)).not.toBeNull();
  });

  it("keeps forgot generic, queues ciphertext without SMTP and fails missing config equally for every account kind", async () => {
    const send = vi.spyOn(Mail.prototype, "sendMail").mockRejectedValue(new Error("Unexpected SMTP delivery"));
    await admin!.query("UPDATE users SET password='' WHERE id=702");
    const [social] = await rows("SELECT email FROM users WHERE id=702");
    const bodies = [];
    for (const email of [sessionEmail, "unknown@example.invalid", social.email]) {
      const response = await handlePasswordRequest(request({ email }), "forgot");
      expect(response.status).toBe(200);
      expect(response.headers.get("Cache-Control")).toBe("private, no-store");
      bodies.push(await response.json());
    }
    expect(bodies[0]).toEqual({ success: true, message: expect.any(String) });
    expect(bodies[1]).toEqual(bodies[0]);
    expect(bodies[2]).toEqual(bodies[0]);
    expect(await rows("SELECT user_id FROM auth_password_resets WHERE user_id IS NOT NULL")).toEqual([{ user_id: "501" }]);
    expect(await rows("SELECT user_id FROM auth_password_resets WHERE user_id IS NULL")).toEqual([{ user_id: null }, { user_id: null }]);
    const jobs = await rows("SELECT r.*,m.reset_id,m.encrypted_token,m.attempts,m.lease_id,m.sent_at FROM auth_password_mail m JOIN auth_password_resets r ON r.id=m.reset_id");
    expect(jobs).toHaveLength(3);
    const queued = await state();
    for (const job of jobs) {
      const token = openPasswordResetToken(job.encrypted_token, job.reset_id);
      expect(job).toMatchObject({ token_hash: digest(token), attempts: 0, lease_id: null, sent_at: null });
      expect(JSON.stringify(queued)).not.toContain(token);
      if (job.user_id === null) {
        await expect(resetAccountPassword({ token, password: newPassword, email: sessionEmail })).rejects.toMatchObject({ status: 400 });
      } else {
        expect(job).toMatchObject({ user_id: "501", password_fingerprint: digest(sessionHash), email_fingerprint: digest(sessionEmail) });
      }
    }
    expect(await state()).toEqual(queued);
    expect(JSON.stringify(await state())).not.toContain(sessionPassword);
    expect(send).not.toHaveBeenCalled();
    await admin!.query("DELETE FROM auth_password_resets WHERE user_id IS NOT NULL");
    expect(await deliverPasswordResetMail({ now: new Date() })).toEqual({ accepted: 0, failed: 0, skipped: 2 });
    expect(send).not.toHaveBeenCalled();
    expect(await rows("SELECT * FROM auth_password_mail")).toEqual([]);
    expect(await rows("SELECT * FROM auth_password_resets")).toEqual([]);
    const before = await state();
    vi.stubEnv("PASSWORD_RESET_ENCRYPTION_KEY", undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const email of [sessionEmail, "unknown@example.invalid", social.email]) {
      const response = await handlePasswordRequest(request({ email }), "forgot");
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ success: false, message: "Service temporarily unavailable" });
    }
    expect(error.mock.calls).toEqual(Array.from({ length: 3 }, () => ["Password service unavailable"]));
    expect(await state()).toEqual(before);
  });

  it("returns identical forgot 503s for every account kind when the queue table is unavailable", async () => {
    await admin!.query("UPDATE users SET password='' WHERE id=702");
    const [social] = await rows("SELECT email FROM users WHERE id=702");
    const before = await state();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await admin!.query("RENAME TABLE auth_password_mail TO unavailable_password_mail");
    try {
      for (const email of [sessionEmail, "unknown@example.invalid", social.email]) {
        const response = await handlePasswordRequest(request({ email }), "forgot");
        expect(response.status).toBe(503);
        expect(response.headers.get("Cache-Control")).toBe("private, no-store");
        expect(await response.json()).toEqual({ success: false, message: "Service temporarily unavailable" });
      }
    } finally { await admin!.query("RENAME TABLE unavailable_password_mail TO auth_password_mail"); }
    expect(error.mock.calls).toEqual(Array.from({ length: 3 }, () => ["Password service unavailable"]));
    expect(await state()).toEqual(before);
  });

  it("enforces exact expiry, resend, optional email/confirmation and replay with atomic reset revocation", async () => {
    const current = await create();
    const independent = await create();
    const other = await create("702");
    const old = await proof();
    expect((await rows("SELECT expires_at FROM auth_password_resets"))[0].expires_at).toBe("2026-01-02 04:04:05.987000");
    const before = await state();
    await expect(resetAccountPassword({ token: old, password: newPassword }, later(3600_000))).rejects.toMatchObject({ status: 400 });
    expect(await state()).toEqual(before);
    const token = await proof(later(60_001));
    const resent = await state();
    expect(resent.auth_password_resets).toHaveLength(1);
    expect(resent.auth_password_mail).toHaveLength(1);
    for (const input of [{ token: old, password: newPassword }, { token, password: newPassword, email: "wrong@example.invalid" }, { token: "invalid", password: newPassword }]) {
      await expect(resetAccountPassword(input, later(60_001))).rejects.toMatchObject({ status: 400 });
    }
    await expect(parseResetPasswordInput(request({ token, password: newPassword, password_confirmation: "different" }))).rejects.toMatchObject({ status: 422 });
    expect(await state()).toEqual(resent);
    await resetAccountPassword(await parseResetPasswordInput(request({ token, password: newPassword, email: sessionEmail, password_confirmation: newPassword })), later(60_001));
    await expectNewPassword();
    for (const oldSession of [current, independent]) {
      expect(await verify(oldSession.token)).toBeNull();
      await expect(refreshMobileSession(oldSession.refreshToken, later(60_001))).rejects.toBeInstanceOf(UnauthenticatedError);
    }
    expect(await verify(other.token)).not.toBeNull();
    expect(await rows("SELECT id FROM personal_access_tokens WHERE id IN (101,102,103,104) ORDER BY id")).toEqual([{ id: "103" }, { id: "104" }]);
    const stored = await state();
    expect(stored.personal_access_tokens.filter((row) => row.tokenable_id === "501" && row.tokenable_type === "Modules\\Core\\Models\\User")).toEqual([]);
    expect(stored.auth_refresh_sessions.filter((row) => row.user_id === "501" && row.revoked_at === null)).toEqual([]);
    expect(stored.personal_access_tokens.filter((row) => row.tokenable_id === "702" || row.id === "104")).toEqual(resent.personal_access_tokens.filter((row) => row.tokenable_id === "702" || row.id === "104"));
    expect(stored.auth_refresh_sessions.filter((row) => row.user_id === "702")).toEqual(resent.auth_refresh_sessions.filter((row) => row.user_id === "702"));
    expect(await rows("SELECT * FROM auth_password_mail")).toEqual([]);
    expect(await rows("SELECT * FROM auth_password_resets")).toEqual([]);
    const consumed = await state();
    await expect(resetAccountPassword({ token, password: newPassword }, later(60_001))).rejects.toMatchObject({ status: 400 });
    expect(await state()).toEqual(consumed);
  });

  it("binds proofs to both the stored password and email and rejects forged secrets without changes", async () => {
    const token = await proof();
    for (const field of ["password", "email"]) {
      const replacement = field === "password" ? await passwords.hashLaravelPassword("external-new-password") : "renamed@example.invalid";
      await admin!.execute(`UPDATE users SET ${field}=? WHERE id=501`, [replacement]);
      const before = await state();
      await expect(resetAccountPassword({ token, password: newPassword }, sessionNow)).rejects.toMatchObject({ status: 400 });
      expect(await state()).toEqual(before);
      await admin!.execute(`UPDATE users SET ${field}=? WHERE id=501`, [field === "password" ? sessionHash : sessionEmail]);
    }
    const before = await state();
    await expect(resetAccountPassword({ token: `${token.slice(0, -1)}${token.endsWith("0") ? "1" : "0"}`, password: newPassword }, sessionNow)).rejects.toMatchObject({ status: 400 });
    expect(await state()).toEqual(before);
  });

  it("resamples the default clock after waiting for the user lock and rejects newly expired proofs", async () => {
    await create();
    const token = await proof();
    const before = await state();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(later(3599_999));
    let requested!: () => void;
    const lockRequested = new Promise<void>((resolve) => { requested = resolve; });
    const realWrite = databases.withWriteDatabase;
    vi.spyOn(databases, "withWriteDatabase").mockImplementation((work, isolation) => realWrite((db) => work({
      ...db,
      async all<T extends Record<string, unknown>>(sql: string, parameters?: QueryValue[]) {
        const result = db.all<T>(sql, parameters);
        if (/SELECT password,email FROM users .*FOR UPDATE$/.test(sql)) requested();
        return result;
      },
    }), isolation));
    await admin!.beginTransaction();
    await rows("SELECT id FROM users WHERE id=501 FOR UPDATE");
    const pending = Promise.allSettled([resetAccountPassword({ token, password: newPassword })]);
    try {
      // The real locking SELECT is submitted while our transaction owns the user.
      await Promise.race([lockRequested, pending.then(() => { throw new Error("Reset finished before requesting the user lock"); })]);
      vi.setSystemTime(later(3600_000));
    } finally { await admin!.rollback(); }
    const [result] = await pending;
    expect(result.status).toBe("rejected");
    if (result.status === "rejected") {
      expect(result.reason).toBeInstanceOf(PasswordInputError);
      expect(result.reason).toMatchObject({ status: 400 });
    }
    expect(await state()).toEqual(before);
  });

  it("revalidates change credentials after the account lock when access and family expire during the wait", async () => {
    const initial = await create();
    await create();
    await proof();
    const expiry = later(1000).toISOString().replace("T", " ").replace("Z", "000");
    await admin!.execute("UPDATE personal_access_tokens SET expires_at=? WHERE id=?", [expiry, initial.token.split("|")[0]]);
    await admin!.execute("UPDATE auth_refresh_sessions SET expires_at=? WHERE id=?", [expiry, initial.refreshToken.split(".")[1]]);
    expect(await verify(initial.token)).not.toBeNull();
    const before = await state();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(sessionNow);
    const hash = vi.spyOn(passwords, "hashLaravelPassword");
    let requested!: () => void;
    const lockRequested = new Promise<void>((resolve) => { requested = resolve; });
    const realWrite = databases.withWriteDatabase;
    vi.spyOn(databases, "withWriteDatabase").mockImplementation((work, isolation) => realWrite((db) => work({
      ...db,
      async all<T extends Record<string, unknown>>(sql: string, parameters?: QueryValue[]) {
        const result = db.all<T>(sql, parameters);
        if (sql === "SELECT password FROM users WHERE id=? LIMIT 1 FOR UPDATE") requested();
        return result;
      },
    }), isolation));
    await admin!.beginTransaction();
    await rows("SELECT id FROM users WHERE id=501 FOR UPDATE");
    const pending = Promise.allSettled([changeAccountPassword(initial.token, changeInput)]);
    try {
      await Promise.race([lockRequested, pending.then(() => { throw new Error("Change finished before requesting the account lock"); })]);
      expect(hash).toHaveBeenCalledExactlyOnceWith(newPassword);
      expect(await hash.mock.results[0].value).toMatch(/^\$2[aby]\$04\$/);
      vi.setSystemTime(later(1001));
    } finally { await admin!.rollback(); }
    const [result] = await pending;
    expect(result.status).toBe("rejected");
    if (result.status === "rejected") expect(result.reason).toBeInstanceOf(UnauthenticatedError);
    expect(await state()).toEqual(before);
    const response = await handlePasswordRequest(request(changeInput, initial.token), "change");
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ message: "Unauthenticated." });
    expect(hash).toHaveBeenCalledOnce();
    expect(await state()).toEqual(before);
  });

  it("rolls back change and reset on password-update, PAT-delete and reset-delete failures", async () => {
    await create();
    const token = await proof();
    for (const [event, table] of [["UPDATE", "users"], ["DELETE", "personal_access_tokens"], ["DELETE", "auth_password_resets"]]) {
      const before = await state();
      await admin!.query(`CREATE TRIGGER fail_password BEFORE ${event} ON ${table} FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='synthetic password failure'`);
      try {
        await expect(changeAccountPassword("101|synthetic-old-A", changeInput, sessionNow)).rejects.toThrow("synthetic password failure");
        expect(await state()).toEqual(before);
        await expect(resetAccountPassword({ token, password: newPassword }, sessionNow)).rejects.toThrow("synthetic password failure");
        expect(await state()).toEqual(before);
      } finally { await admin!.query("DROP TRIGGER fail_password"); }
    }
    await resetAccountPassword({ token, password: newPassword }, sessionNow);
    await expectNewPassword();
  });

  it("preserves the previous proof and encrypted mail when resend mail insertion fails", async () => {
    const token = await proof();
    const before = await state();
    await admin!.query("CREATE TRIGGER fail_mail BEFORE INSERT ON auth_password_mail FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='synthetic mail failure'");
    try {
      await expect(requestPasswordReset({ email: sessionEmail }, later(60_001))).rejects.toThrow("synthetic mail failure");
      expect(await state()).toEqual(before);
    } finally { await admin!.query("DROP TRIGGER fail_mail"); }
    await resetAccountPassword({ token, password: newPassword }, later(60_001));
  });

  it("allows one concurrent reset winner and never overwrites it with the losing password", async () => {
    const token = await proof();
    const candidates = [newPassword, "synthetic-competing-password"];
    const results = await Promise.allSettled(candidates.map((password) => resetAccountPassword({ token, password }, sessionNow)));
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected" && result.reason instanceof PasswordInputError && result.reason.status === 400)).toHaveLength(1);
    const [user] = await rows("SELECT password FROM users WHERE id=501");
    const winner = results.findIndex((result) => result.status === "fulfilled");
    expect(await passwords.verifyLaravelPassword(candidates[winner], user.password)).toBe(true);
    expect(await passwords.verifyLaravelPassword(candidates[1 - winner], user.password)).toBe(false);
    expect(await rows("SELECT * FROM auth_password_resets")).toEqual([]);
    expect(await rows("SELECT * FROM auth_password_mail")).toEqual([]);
  });

  it("prevents verified old login and overlapping refresh from restoring sessions after change", async () => {
    const initial = await create();
    const realVerify = passwords.verifyLaravelPassword;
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
    let results: [PromiseSettledResult<void>, PromiseSettledResult<Awaited<ReturnType<typeof refreshMobileSession>>>];
    try {
      results = await Promise.allSettled([
        changeAccountPassword("101|synthetic-old-A", changeInput, sessionNow),
        refreshMobileSession(initial.refreshToken, sessionNow),
      ]);
    } finally { release(); }
    const [loggedIn] = await login;
    expect(results[0].status).toBe("fulfilled");
    const refresh = results[1];
    if (refresh.status === "fulfilled") expect(await verify(refresh.value.token)).toBeNull();
    else expect(refresh.reason).toBeInstanceOf(UnauthenticatedError);
    expect(loggedIn.status).toBe("rejected");
    if (loggedIn.status === "rejected") expect(loggedIn.reason).toBeInstanceOf(InvalidCredentialsError);
    await expectNewPassword();
    expect(await verify(initial.token)).toBeNull();
    expect(await rows("SELECT * FROM auth_refresh_sessions WHERE user_id=501 AND revoked_at IS NULL")).toEqual([]);
    await expect(loginAccount({ email: sessionEmail, password: sessionPassword }, sessionNow)).rejects.toBeInstanceOf(InvalidCredentialsError);
    const fresh = await loginAccount({ email: sessionEmail, password: newPassword }, sessionNow);
    expect(await verify(fresh.token)).not.toBeNull();
  });
});
