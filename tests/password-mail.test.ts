import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
import { deliverPasswordResetMail, openPasswordResetToken, passwordResetMail,
  PasswordMailUnavailableError, sealPasswordResetToken } from "../src/server/auth/password-mail";
import { sqlAuthTime } from "../src/server/auth/time";
import { createSmtpFixture } from "./support/smtp-fixture.mjs";

type Fixture = { host: string; port: number; messages: { raw: string }[]; close(): Promise<void> };
const now = new Date("2026-12-29T12:00:00.000Z");
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
let smtp: Fixture;
let directory: string;
let db: Database.Database;

async function replaceSmtp(options: { reject?: boolean | "data" | "recipient"; hang?: boolean | "greeting" | "data"; onData?: () => void } = {}) {
  await smtp.close();
  smtp = await createSmtpFixture(options);
  vi.stubEnv("MAIL_PORT", String(smtp.port));
}

function enqueue(placeholder = false) {
  const id = randomUUID();
  const token = `pr1.${id}.${"a".repeat(64)}`;
  const user = placeholder ? null : Number(db.prepare("INSERT INTO users (email, password) VALUES (?, ?)")
    .run("recipient@example.invalid", "synthetic-password-hash").lastInsertRowid);
  db.prepare(`INSERT INTO auth_password_resets VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
    id, user, hash(token), hash("synthetic-password-hash"), hash("recipient@example.invalid"),
    sqlAuthTime(new Date(now.getTime() + 3600_000)), sqlAuthTime(now));
  db.prepare(`INSERT INTO auth_password_mail VALUES (?, ?, 0, ?, NULL, NULL, NULL, ?)`).run(
    id, sealPasswordResetToken(token, id), sqlAuthTime(now), sqlAuthTime(now));
  return { id, token, user };
}

beforeEach(async () => {
  smtp = await createSmtpFixture();
  directory = await mkdtemp(join(tmpdir(), "ndolo-password-mail-"));
  vi.stubEnv("DB_CONNECTION", "sqlite");
  vi.stubEnv("DB_DATABASE", join(directory, "fixture.sqlite"));
  vi.stubEnv("DB_URL", undefined);
  vi.stubEnv("DB_FOREIGN_KEYS", "true");
  vi.stubEnv("MAIL_MAILER", "smtp");
  vi.stubEnv("MAIL_HOST", smtp.host);
  vi.stubEnv("MAIL_PORT", String(smtp.port));
  vi.stubEnv("MAIL_FROM_ADDRESS", "ndolo@example.invalid");
  vi.stubEnv("MAIL_ENCRYPTION", "none");
  vi.stubEnv("MAIL_USERNAME", undefined);
  vi.stubEnv("MAIL_PASSWORD", undefined);
  vi.stubEnv("PASSWORD_RESET_URL", "https://ndolo.example.invalid/reset");
  vi.stubEnv("PASSWORD_RESET_ENCRYPTION_KEY", "b".repeat(64));
  db = new Database(process.env.DB_DATABASE!);
  db.pragma("foreign_keys = ON");
  db.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT NOT NULL, password TEXT);
    CREATE TABLE auth_password_resets (id TEXT PRIMARY KEY, user_id INTEGER UNIQUE REFERENCES users(id),
      token_hash TEXT NOT NULL, password_fingerprint TEXT NOT NULL, email_fingerprint TEXT NOT NULL,
      expires_at TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE auth_password_mail (reset_id TEXT PRIMARY KEY REFERENCES auth_password_resets(id) ON DELETE CASCADE,
      encrypted_token TEXT NOT NULL, attempts INTEGER NOT NULL, available_at TEXT NOT NULL,
      lease_id TEXT, lease_expires_at TEXT, sent_at TEXT, created_at TEXT NOT NULL);`);
});

afterEach(async () => {
  db?.close();
  await smtp?.close();
  await rm(directory, { recursive: true, force: true });
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("password reset mail, real loopback SMTP only", () => {
  it("uses randomized authenticated encryption bound to the reset ID and token ID", () => {
    const { id, token } = enqueue();
    const first = sealPasswordResetToken(token, id);
    expect(first).not.toContain(token);
    expect(first).not.toEqual(sealPasswordResetToken(token, id));
    expect(openPasswordResetToken(first, id)).toBe(token);
    expect(() => openPasswordResetToken(first, randomUUID())).toThrow(PasswordMailUnavailableError);
    expect(() => sealPasswordResetToken(token, randomUUID())).toThrow(PasswordMailUnavailableError);
    expect(() => sealPasswordResetToken(`${token}\n`, id)).toThrow(PasswordMailUnavailableError);
    const parts = first.split(".");
    parts[2] = `${parts[2][0] === "0" ? "1" : "0"}${parts[2].slice(1)}`;
    expect(() => openPasswordResetToken(parts.join("."), id)).toThrow(PasswordMailUnavailableError);
    vi.stubEnv("PASSWORD_RESET_ENCRYPTION_KEY", "c".repeat(64));
    expect(() => openPasswordResetToken(first, id)).toThrow(PasswordMailUnavailableError);
  });

  it.each([
    ["MAIL_MAILER", "log"], ["MAIL_HOST", "localhost\n"], ["MAIL_HOST", "host:25"],
    ["MAIL_PORT", "0"], ["MAIL_PORT", "65536"], ["MAIL_PORT", "25\n"],
    ["MAIL_FROM_ADDRESS", "sender@example.invalid\r\nBcc: attacker@example.invalid"],
    ["MAIL_FROM_ADDRESS", "not-an-address"], ["MAIL_ENCRYPTION", ""],
    ["MAIL_USERNAME", "user"], ["MAIL_PASSWORD", "password"],
    ["PASSWORD_RESET_URL", "http://outside.example.invalid/reset"],
    ["PASSWORD_RESET_URL", "https://user:pass@example.invalid/reset"],
    ["PASSWORD_RESET_URL", "https://@example.invalid/reset"],
    ["PASSWORD_RESET_URL", "https://example.invalid/reset?"],
    ["PASSWORD_RESET_URL", "https://example.invalid/reset#"],
    ["PASSWORD_RESET_ENCRYPTION_KEY", "x".repeat(64)], ["PASSWORD_RESET_ENCRYPTION_KEY", undefined],
  ])("synchronously rejects invalid %s before delivery (%#)", (key, value) => {
    vi.stubEnv(key!, value);
    expect(() => passwordResetMail()).toThrow(PasswordMailUnavailableError);
    expect(smtp.messages).toHaveLength(0);
  });

  it("does not permit plaintext outside loopback; HTTPS outside loopback is required", () => {
    vi.stubEnv("MAIL_HOST", "smtp.example.invalid");
    expect(() => passwordResetMail()).toThrow(PasswordMailUnavailableError);
    vi.stubEnv("MAIL_ENCRYPTION", "tls");
    expect(passwordResetMail().resetUrl).toBe("https://ndolo.example.invalid/reset");
    vi.stubEnv("PASSWORD_RESET_URL", "http://127.0.0.1/reset");
    expect(passwordResetMail().resetUrl).toBe("http://127.0.0.1/reset");
  });

  it("adds a fragment only on send and accepts a real SMTP recipient", async () => {
    const { token } = enqueue();
    const mail = passwordResetMail();
    expect(mail.resetUrl).not.toContain(token);
    expect(smtp.messages).toHaveLength(0);
    await mail.send("recipient@example.invalid", token);
    expect(smtp.messages).toHaveLength(1);
    // Nodemailer may quoted-printable encode '=' and fold long lines.
    const raw = smtp.messages[0].raw.replace(/=\r\n/g, "").replace(/=3D/g, "=");
    expect(raw).toContain(`https://ndolo.example.invalid/reset#token=${token}`);
    await expect(mail.send("a@example.invalid\r\nBcc:x@example.invalid", token)).rejects.toThrow(PasswordMailUnavailableError);
    expect(smtp.messages).toHaveLength(1);
  });

  it("requires STARTTLS instead of silently downgrading", async () => {
    const { token } = enqueue();
    vi.stubEnv("MAIL_ENCRYPTION", "tls");
    await expect(passwordResetMail().send("recipient@example.invalid", token)).rejects.toThrow(PasswordMailUnavailableError);
    expect(smtp.messages).toHaveLength(0);
  });

  it("ACKs an accepted message and erases its encrypted delivery token", async () => {
    const { id } = enqueue();
    await expect(deliverPasswordResetMail({ now })).resolves.toEqual({ accepted: 1, failed: 0, skipped: 0 });
    expect(db.prepare("SELECT * FROM auth_password_mail WHERE reset_id = ?").get(id)).toMatchObject({
      attempts: 1, encrypted_token: "", sent_at: sqlAuthTime(now), lease_id: null, lease_expires_at: null,
    });
    expect(db.prepare("SELECT * FROM auth_password_resets").all()).toHaveLength(1);
    await expect(deliverPasswordResetMail({ now })).resolves.toEqual({ accepted: 0, failed: 0, skipped: 0 });
    expect(smtp.messages).toHaveLength(1);
  });

  it("never delivers a placeholder and cleans only its own mail and unbound proof", async () => {
    const { id } = enqueue(true);
    const pending = enqueue(true);
    db.prepare("UPDATE auth_password_mail SET available_at = ? WHERE reset_id = ?")
      .run(sqlAuthTime(new Date(now.getTime() + 60_000)), pending.id);
    expect(db.prepare("SELECT * FROM users").all()).toHaveLength(0);
    await expect(deliverPasswordResetMail({ now })).resolves.toEqual({ accepted: 0, failed: 0, skipped: 1 });
    expect(smtp.messages).toHaveLength(0);
    expect(db.prepare("SELECT * FROM auth_password_mail WHERE reset_id = ?").get(id)).toBeUndefined();
    expect(db.prepare("SELECT * FROM auth_password_resets WHERE id = ?").get(id)).toBeUndefined();
    expect(db.prepare("SELECT * FROM auth_password_mail WHERE reset_id = ?").get(pending.id)).toBeDefined();
    expect(db.prepare("SELECT * FROM auth_password_resets WHERE id = ?").get(pending.id)).toBeDefined();
  });

  it.each(["MAIL_MAILER", "PASSWORD_RESET_ENCRYPTION_KEY"])("fails closed on missing %s before claiming a placeholder", async (key) => {
    const { id } = enqueue(true);
    vi.stubEnv(key, undefined);
    await expect(deliverPasswordResetMail({ now })).rejects.toThrow(PasswordMailUnavailableError);
    expect(smtp.messages).toHaveLength(0);
    expect(db.prepare("SELECT * FROM auth_password_mail WHERE reset_id = ?").get(id)).toMatchObject({ attempts: 0, lease_id: null });
    expect(db.prepare("SELECT * FROM auth_password_resets WHERE id = ?").get(id)).toMatchObject({ user_id: null });
  });

  it.each(["expiry", "password", "email", "hash", "ciphertext", "no-password"])("discards only an invalid %s job", async (invalid) => {
    const { id, user } = enqueue();
    enqueue();
    if (invalid === "expiry") db.prepare("UPDATE auth_password_resets SET expires_at = ? WHERE id = ?").run(sqlAuthTime(now), id);
    if (invalid === "password") db.prepare("UPDATE users SET password = 'changed' WHERE id = ?").run(user);
    if (invalid === "email") db.prepare("UPDATE users SET email = 'changed@example.invalid' WHERE id = ?").run(user);
    if (invalid === "hash") db.prepare("UPDATE auth_password_resets SET token_hash = 'invalid' WHERE id = ?").run(id);
    if (invalid === "ciphertext") db.prepare("UPDATE auth_password_mail SET encrypted_token = 'invalid' WHERE reset_id = ?").run(id);
    if (invalid === "no-password") db.prepare("UPDATE users SET password = NULL WHERE id = ?").run(user);
    await expect(deliverPasswordResetMail({ now })).resolves.toEqual({ accepted: 1, failed: 0, skipped: 1 });
    expect(db.prepare("SELECT * FROM auth_password_mail WHERE reset_id = ?").get(id)).toBeUndefined();
    expect(db.prepare("SELECT * FROM auth_password_resets WHERE id = ?").get(id)).toBeDefined();
    expect(smtp.messages).toHaveLength(1);
  });

  it("backs off SMTP failures, clears leases, and stops after five attempts without logging", async () => {
    await replaceSmtp({ reject: true });
    const logs = ["log", "error", "warn", "info", "debug"].map((method) => vi.spyOn(console, method as "log").mockImplementation(() => {}));
    const { id } = enqueue();
    let time = now;
    for (let attempt = 1; attempt <= 5; attempt++) {
      await expect(deliverPasswordResetMail({ now: time })).resolves.toEqual({ accepted: 0, failed: 1, skipped: 0 });
      const next = new Date(time.getTime() + 60 * 2 ** (attempt - 1) * 1000);
      expect(db.prepare("SELECT * FROM auth_password_mail WHERE reset_id = ?").get(id)).toMatchObject({
        attempts: attempt, lease_id: null, lease_expires_at: null, sent_at: null, available_at: sqlAuthTime(next),
      });
      await expect(deliverPasswordResetMail({ now: time })).resolves.toEqual({ accepted: 0, failed: 0, skipped: 0 });
      time = next;
    }
    await expect(deliverPasswordResetMail({ now: time })).resolves.toEqual({ accepted: 0, failed: 0, skipped: 0 });
    for (const log of logs) expect(log).not.toHaveBeenCalled();
  });

  it("bounds an unresponsive SMTP greeting at five seconds", async () => {
    await replaceSmtp({ hang: true });
    const { token } = enqueue();
    const start = Date.now();
    await expect(passwordResetMail().send("recipient@example.invalid", token)).rejects.toThrow("Password mail delivery unavailable");
    expect(Date.now() - start).toBeGreaterThanOrEqual(4500);
    expect(Date.now() - start).toBeLessThan(8000);
  });

  it("respects active leases, reclaims expired leases, and limits batches", async () => {
    const { id } = enqueue();
    enqueue();
    db.prepare("UPDATE auth_password_mail SET lease_id = ?, lease_expires_at = ? WHERE reset_id = ?")
      .run(randomUUID(), sqlAuthTime(new Date(now.getTime() + 60_000)), id);
    await expect(deliverPasswordResetMail({ now, limit: 1 })).resolves.toEqual({ accepted: 1, failed: 0, skipped: 0 });
    await expect(deliverPasswordResetMail({ now })).resolves.toEqual({ accepted: 0, failed: 0, skipped: 0 });
    await expect(deliverPasswordResetMail({ now: new Date(now.getTime() + 60_000) })).resolves.toEqual({ accepted: 1, failed: 0, skipped: 0 });
  });

  it.each([false, true])("does not ACK or retry over a replacement lease (failure=%s)", async (failure) => {
    const { id } = enqueue();
    const replacementLease = randomUUID();
    const replacementToken = "replacement-encrypted-payload";
    await replaceSmtp({ reject: failure ? "data" : undefined, onData() {
      // This write also proves that SMTP happens outside the worker's transaction.
      db.prepare("UPDATE auth_password_mail SET lease_id = ?, encrypted_token = ?, attempts = 0 WHERE reset_id = ?")
        .run(replacementLease, replacementToken, id);
    } });
    await expect(deliverPasswordResetMail({ now, limit: 1 })).resolves.toEqual({ accepted: failure ? 0 : 1, failed: failure ? 1 : 0, skipped: 0 });
    expect(db.prepare("SELECT * FROM auth_password_mail WHERE reset_id = ?").get(id)).toMatchObject({
      lease_id: replacementLease, encrypted_token: replacementToken, attempts: 0, sent_at: null, available_at: sqlAuthTime(now),
    });
  });

  it("another worker cannot reclaim a job while its SMTP delivery is pending", async () => {
    enqueue();
    const first = deliverPasswordResetMail({ now });
    // SQLite's synchronous BEGIN cannot wait for another transaction on the same JS stack.
    await new Promise((resolve) => setImmediate(resolve));
    const results = await Promise.all([first, deliverPasswordResetMail({ now })]);
    expect(results.reduce((sum, result) => sum + result.accepted, 0)).toBe(1);
    expect(smtp.messages).toHaveLength(1);
  });
});
