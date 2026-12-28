import "server-only";
import { createHash, createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { withWriteDatabase } from "../database";
import { LoginRateLimitError, reserveOtpSendAttempt } from "./login-rate-limit";
import { canonicalPhone } from "./otp-input";
import { smsDelivery, SmsUnavailableError } from "./sms";
import { sqlAuthTime } from "./time";

export class InvalidOtpError extends Error {}

function key(): Buffer {
  const value = process.env.OTP_HASH_KEY;
  if (typeof value !== "string" || value.length !== 64 || /[^a-fA-F0-9]/.test(value)) throw new Error("OTP secret configuration unavailable");
  return Buffer.from(value, "hex");
}

function codeHash(secret: Buffer, phone: string, nonce: string, code: string) {
  return createHmac("sha256", secret).update(`${phone}\0${nonce}\0${code}`).digest();
}

function timestamp(value: unknown): number {
  if (typeof value !== "string") throw new Error("Invalid OTP storage");
  const parts = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?$/.exec(value);
  if (!parts || parts[0] !== value) throw new Error("Invalid OTP clock");
  const date = new Date(`${parts[1]}T${parts[2]}Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 19) !== `${parts[1]}T${parts[2]}`) throw new Error("Invalid OTP clock");
  return date.getTime() + Number(`0.${parts[3] ?? "0"}`) * 1000;
}

function counter(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new Error("Invalid OTP counter");
  return value;
}

export async function sendPhoneCode(rawPhone: string, now = new Date()) {
  const phone = canonicalPhone(rawPhone);
  const secret = key();
  const deliver = smsDelivery();
  await reserveOtpSendAttempt(phone, now);
  const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
  const nonce = randomUUID();
  const hash = codeHash(secret, phone, nonce, code).toString("hex");
  const time = sqlAuthTime(now);
  const expiry = sqlAuthTime(new Date(now.getTime() + 600_000));
  const wait = await withWriteDatabase(async (database) => {
    const insert = `INSERT INTO auth_phone_challenges (phone,window_started_at,created_at,updated_at) VALUES (?,?,?,?)`;
    await database.run(database.dialect === "mysql" ? `${insert} ON DUPLICATE KEY UPDATE phone=phone` : `${insert} ON CONFLICT(phone) DO NOTHING`, [phone, time, time, time]);
    const [row] = await database.all(`SELECT last_sent_at,window_started_at,send_count FROM auth_phone_challenges WHERE phone=?${database.dialect === "mysql" ? " FOR UPDATE" : ""}`, [phone]);
    if (!row) throw new Error("OTP challenge unavailable");
    const started = timestamp(row.window_started_at);
    const reset = now.getTime() - started >= 3_600_000;
    const count = reset ? 0 : counter(row.send_count);
    if (row.last_sent_at !== null && now.getTime() < timestamp(row.last_sent_at) + 60_000) return Math.ceil((timestamp(row.last_sent_at) + 60_000 - now.getTime()) / 1000);
    if (count >= 5) return Math.max(1, Math.ceil((started + 3_600_000 - now.getTime()) / 1000));
    await database.run(`UPDATE auth_phone_challenges SET nonce=?,code_hash=?,expires_at=?,attempts=0,last_sent_at=?,
      window_started_at=?,send_count=?,delivered_at=NULL,consumed_at=NULL,verified_at=NULL,
      proof_hash=NULL,proof_expires_at=NULL,proof_used_at=NULL,updated_at=? WHERE phone=?`,
      [nonce, hash, expiry, time, reset ? time : row.window_started_at as string, count + 1, time, phone]);
    return 0;
  });
  if (wait > 0) throw new LoginRateLimitError(wait);
  try {
    await deliver(phone, code);
    const accepted = await withWriteDatabase((database) => database.run(
      "UPDATE auth_phone_challenges SET delivered_at=?,updated_at=? WHERE phone=? AND nonce=?", [time, time, phone, nonce],
    ));
    if (accepted !== 1) throw new SmsUnavailableError();
  } catch {
    await withWriteDatabase((database) => database.run(
      "UPDATE auth_phone_challenges SET code_hash=NULL,expires_at=NULL,delivered_at=NULL,updated_at=? WHERE phone=? AND nonce=?", [time, phone, nonce],
    )).catch(() => {});
    throw new SmsUnavailableError();
  }
  return { phone, expires_in_minutes: 10, code: null };
}

export async function verifyPhoneCode(rawPhone: string, code: string, now = new Date()) {
  const phone = canonicalPhone(rawPhone);
  const secret = key();
  const time = sqlAuthTime(now);
  if (/^[0-9]{6}$/.exec(code)?.[0] !== code) throw new InvalidOtpError();
  const result = await withWriteDatabase(async (database) => {
    const [row] = await database.all(`SELECT nonce,code_hash,expires_at,attempts,delivered_at,consumed_at
      FROM auth_phone_challenges WHERE phone=?${database.dialect === "mysql" ? " FOR UPDATE" : ""}`, [phone]);
    if (!row || row.code_hash === null || row.expires_at === null || row.delivered_at === null || row.consumed_at !== null) return null;
    if (timestamp(row.expires_at) <= now.getTime() || counter(row.attempts) >= 5) return null;
    if (typeof row.nonce !== "string" || typeof row.code_hash !== "string" || row.code_hash.length !== 64 || /[^a-f0-9]/.test(row.code_hash)) throw new Error("Invalid OTP challenge data");
    const correct = timingSafeEqual(Buffer.from(row.code_hash, "hex"), codeHash(secret, phone, row.nonce, code));
    if (!correct) {
      await database.run("UPDATE auth_phone_challenges SET attempts=attempts+1,updated_at=? WHERE phone=?", [time, phone]);
      return null;
    }
    const proof = `pv1.${row.nonce}.${randomBytes(32).toString("hex")}`;
    const proofHash = createHash("sha256").update(proof).digest("hex");
    await database.run(`UPDATE auth_phone_challenges SET code_hash=NULL,consumed_at=?,verified_at=?,
      proof_hash=?,proof_expires_at=?,proof_used_at=NULL,updated_at=? WHERE phone=?`,
      [time, time, proofHash, sqlAuthTime(new Date(now.getTime() + 300_000)), time, phone]);
    return proof;
  });
  if (result === null) throw new InvalidOtpError();
  return { phone, phone_verified: true, verification_token: result, next_step: "onboarding_step" };
}
