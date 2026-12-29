import "server-only";
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { isIP } from "node:net";
import nodemailer from "nodemailer";
import { withReadDatabase, withWriteDatabase } from "../database";
import { sqlAuthTime } from "./time";

export class PasswordMailUnavailableError extends Error {
  constructor() {
    super("Password mail delivery unavailable");
    this.name = "PasswordMailUnavailableError";
  }
}

const resetIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const tokenPattern = /^pr1\.([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.[0-9a-f]{64}$/i;
const mailboxPattern = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/;
const loopback = (host: string) => ["127.0.0.1", "localhost", "::1", "[::1]"].includes(host.toLowerCase());
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

function encryptionKey(): Buffer {
  const key = process.env.PASSWORD_RESET_ENCRYPTION_KEY;
  if (!key || key.length !== 64 || /[^0-9a-f]/i.test(key)) throw new PasswordMailUnavailableError();
  return Buffer.from(key, "hex");
}

function validateToken(token: string, resetId: string): void {
  if (!resetIdPattern.test(resetId) || resetId.length !== 36 ||
    token.length !== 105 || tokenPattern.exec(token)?.[1] !== resetId) throw new PasswordMailUnavailableError();
}

export function sealPasswordResetToken(token: string, resetId: string): string {
  try {
    validateToken(token, resetId);
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", encryptionKey(), nonce);
    cipher.setAAD(Buffer.from(resetId));
    const ciphertext = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
    return ["v1", nonce.toString("hex"), cipher.getAuthTag().toString("hex"), ciphertext.toString("hex")].join(".");
  } catch { throw new PasswordMailUnavailableError(); }
}

export function openPasswordResetToken(encrypted: string, resetId: string): string {
  try {
    if (!/^v1\.[0-9a-f]{24}\.[0-9a-f]{32}\.[0-9a-f]{210}$/.test(encrypted) || encrypted.length !== 271) {
      throw new PasswordMailUnavailableError();
    }
    const [, nonce, tag, ciphertext] = encrypted.split(".");
    const decipher = createDecipheriv("aes-256-gcm", encryptionKey(), Buffer.from(nonce, "hex"));
    decipher.setAAD(Buffer.from(resetId));
    decipher.setAuthTag(Buffer.from(tag, "hex"));
    const token = Buffer.concat([decipher.update(Buffer.from(ciphertext, "hex")), decipher.final()]).toString("utf8");
    validateToken(token, resetId);
    return token;
  } catch { throw new PasswordMailUnavailableError(); }
}

export function passwordResetMail(): { resetUrl: string; send(email: string, token: string): Promise<void> } {
  try {
    encryptionKey();
    const { MAIL_MAILER, MAIL_HOST: host, MAIL_PORT: port, MAIL_FROM_ADDRESS: from,
      MAIL_ENCRYPTION: encryption, MAIL_USERNAME: user, MAIL_PASSWORD: pass, PASSWORD_RESET_URL } = process.env;
    if (MAIL_MAILER !== "smtp" || !host || host.length > 253 || /\s/.test(host) ||
      (!isIP(host) && !/^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(host)) ||
      !port || /[^0-9]/.test(port) || Number(port) < 1 || Number(port) > 65535 ||
      !from || from.length > 255 || !mailboxPattern.test(from) || /[\r\n]/.test(from) ||
      !["tls", "ssl", "none"].includes(encryption ?? "") ||
      (encryption === "none" && !loopback(host)) ||
      (!!user !== !!pass) ||
      !PASSWORD_RESET_URL || /\s/.test(PASSWORD_RESET_URL) || [...PASSWORD_RESET_URL].some((character) => character.charCodeAt(0) < 32)) throw new PasswordMailUnavailableError();
    const url = new URL(PASSWORD_RESET_URL);
    if ((url.protocol !== "https:" && !(url.protocol === "http:" && loopback(url.hostname))) ||
      url.username || url.password || /^https?:\/\/[^/]*@/i.test(PASSWORD_RESET_URL) || url.search || url.hash || PASSWORD_RESET_URL.includes("?") ||
      PASSWORD_RESET_URL.includes("#")) throw new PasswordMailUnavailableError();
    const resetUrl = url.toString();
    const transport = nodemailer.createTransport({
      host, port: Number(port), secure: encryption === "ssl", requireTLS: encryption === "tls",
      ignoreTLS: encryption === "none", tls: { rejectUnauthorized: true, minVersion: "TLSv1.2" },
      ...(user && pass ? { auth: { user, pass } } : {}),
      dnsTimeout: 5000, connectionTimeout: 5000, greetingTimeout: 5000, socketTimeout: 5000,
      logger: false, debug: false, transactionLog: false, pool: false,
    });
    return { resetUrl, async send(email, token) {
      try {
        if (email.length > 255 || !mailboxPattern.test(email) || /[\r\n]/.test(email)) throw new PasswordMailUnavailableError();
        validateToken(token, tokenPattern.exec(token)?.[1] ?? "");
        const link = new URL(resetUrl);
        link.hash = `token=${encodeURIComponent(token)}`;
        const result = await transport.sendMail({
          from, to: email, envelope: { from, to: [email] }, subject: "Reinitialisation de votre mot de passe Ndolo",
          text: `Pour reinitialiser votre mot de passe Ndolo, ouvrez ce lien :\n\n${link.toString()}\n\nCe lien expire apres 60 minutes. Si vous n'avez pas fait cette demande, ignorez ce message.`,
          disableFileAccess: true, disableUrlAccess: true,
        });
        if (!result.accepted.some((recipient) => typeof recipient === "string" && recipient.toLowerCase() === email.toLowerCase())) {
          throw new PasswordMailUnavailableError();
        }
      } catch { throw new PasswordMailUnavailableError(); }
      finally { transport.close(); }
    } };
  } catch { throw new PasswordMailUnavailableError(); }
}

export async function deliverPasswordResetMail(options: { limit?: number; now?: Date } = {}): Promise<{ accepted: number; failed: number; skipped: number }> {
  try {
    const mail = passwordResetMail();
    const limit = options.limit ?? 20;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new PasswordMailUnavailableError();
    const clock = () => options.now ?? new Date();
    const counts = { accepted: 0, failed: 0, skipped: 0 };
    for (let index = 0; index < limit; index++) {
      const now = clock();
      const lease = randomUUID();
      const job = await withWriteDatabase(async (db) => {
        const [row] = await db.all<{ reset_id: string; attempts: number }>(`SELECT reset_id, attempts FROM auth_password_mail
          WHERE sent_at IS NULL AND attempts < 5 AND available_at <= ?
          AND (lease_id IS NULL OR lease_expires_at <= ?) ORDER BY available_at, reset_id LIMIT 1${db.dialect === "mysql" ? " FOR UPDATE" : ""}`,
        [sqlAuthTime(now), sqlAuthTime(now)]);
        if (!row) return null;
        await db.run(`UPDATE auth_password_mail SET lease_id = ?, lease_expires_at = ?, attempts = attempts + 1 WHERE reset_id = ?`,
          [lease, sqlAuthTime(new Date(now.getTime() + 60_000)), row.reset_id]);
        return { resetId: row.reset_id, attempts: Number(row.attempts) + 1 };
      }, "READ COMMITTED");
      if (!job) break;

      // No user locks after a job lock, and no network inside a SQL transaction.
      const [proof] = await withReadDatabase((db) => db.all<{
        encrypted_token: string; token_hash: string; password_fingerprint: string;
        email_fingerprint: string; email: string; password: string;
      }>(`SELECT m.encrypted_token, r.token_hash, r.password_fingerprint, r.email_fingerprint, u.email, u.password
        FROM auth_password_mail m JOIN auth_password_resets r ON r.id = m.reset_id JOIN users u ON u.id = r.user_id
        WHERE m.reset_id = ? AND m.lease_id = ? AND m.sent_at IS NULL AND m.lease_expires_at > ? AND r.expires_at > ?`,
      [job.resetId, lease, sqlAuthTime(clock()), sqlAuthTime(clock())]));
      let token: string | undefined;
      try {
        if (proof && typeof proof.password === "string" && proof.password && typeof proof.email === "string" &&
          digest(proof.password) === proof.password_fingerprint && digest(proof.email) === proof.email_fingerprint) {
          const opened = openPasswordResetToken(proof.encrypted_token, job.resetId);
          if (digest(opened) === proof.token_hash) token = opened;
        }
      } catch { /* An invalid encrypted proof is discarded, never sent. */ }
      if (!token || !proof) {
        await withWriteDatabase(async (db) => {
          const retired = await db.run("DELETE FROM auth_password_mail WHERE reset_id = ? AND lease_id = ?", [job.resetId, lease]);
          if (retired) await db.run("DELETE FROM auth_password_resets WHERE id = ? AND user_id IS NULL", [job.resetId]);
        }, "READ COMMITTED");
        counts.skipped++;
        continue;
      }
      try {
        await mail.send(proof.email, token);
      } catch {
        const retry = new Date(clock().getTime() + Math.min(3600, 60 * 2 ** (job.attempts - 1)) * 1000);
        await withWriteDatabase((db) => db.run(`UPDATE auth_password_mail SET available_at = ?, lease_id = NULL, lease_expires_at = NULL
          WHERE reset_id = ? AND lease_id = ?`, [sqlAuthTime(retry), job.resetId, lease]), "READ COMMITTED");
        counts.failed++;
        continue;
      }
      await withWriteDatabase((db) => db.run(`UPDATE auth_password_mail SET sent_at = ?, encrypted_token = '', lease_id = NULL, lease_expires_at = NULL
        WHERE reset_id = ? AND lease_id = ?`, [sqlAuthTime(clock()), job.resetId, lease]), "READ COMMITTED");
      counts.accepted++;
    }
    return counts;
  } catch { throw new PasswordMailUnavailableError(); }
}
