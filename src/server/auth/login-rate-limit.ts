import "server-only";
import { createHash } from "node:crypto";
import { withWriteDatabase } from "../database";
import { sqlAuthTime } from "./time";

export class LoginRateLimitError extends Error {
  constructor(public retryAfter: number) { super("Login attempt limit exceeded"); }
}

export function authSubjectBucket(scope: string, subject: string): string {
  return createHash("sha256").update(`${scope}:account:v1:${subject.toLowerCase()}`).digest("hex");
}

async function reserveAttempt(subject: string, now: Date, scope: string, globalLimit: number, subjectLimit: number): Promise<void> {
  const time = sqlAuthTime(now);
  const nowMs = now.getTime();
  const windowMs = 60_000;
  const hash = (value: string) => createHash("sha256").update(value).digest("hex");
  const globalKey = hash(`${scope}:global:v1`);
  const accountKey = authSubjectBucket(scope, subject);
  const retryAfter = await withWriteDatabase(async (database) => {
    const plans: { key: string; attempts: number; start: string }[] = [];
    const save = async () => {
      for (const plan of plans) {
        await database.run("UPDATE auth_login_attempts SET attempts=?,window_started_at=?,updated_at=? WHERE bucket=?", [plan.attempts, plan.start, time, plan.key]);
      }
    };
    // A common lock order serializes reservation only, never password verification.
    for (const [key, limit] of [[globalKey, globalLimit], [accountKey, subjectLimit]] as const) {
      const insert = "INSERT INTO auth_login_attempts (bucket,attempts,window_started_at,updated_at) VALUES (?,0,?,?)";
      await database.run(database.dialect === "mysql"
        ? `${insert} ON DUPLICATE KEY UPDATE bucket=bucket`
        : `${insert} ON CONFLICT(bucket) DO NOTHING`, [key, time, time]);
      const [row] = await database.all(`SELECT attempts,window_started_at FROM auth_login_attempts WHERE bucket = ?${database.dialect === "mysql" ? " FOR UPDATE" : ""}`, [key]);
      const attempts = typeof row?.attempts === "string" && /^[0-9]+$/.exec(row.attempts)?.[0] === row.attempts
        ? Number(row.attempts) : row?.attempts;
      const start = row?.window_started_at;
      if (typeof attempts !== "number" || !Number.isSafeInteger(attempts) || attempts < 0 ||
          typeof start !== "string" || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d{1,6})?$/.test(start)) {
        throw new Error("Invalid login counter storage");
      }
      const startedMs = Date.parse(`${start.replace(" ", "T")}Z`);
      if (!Number.isFinite(startedMs)) throw new Error("Invalid login counter clock");
      const reset = nowMs - startedMs >= windowMs;
      if (!reset && attempts >= limit) {
        await save();
        return Math.max(1, Math.ceil((startedMs + windowMs - nowMs) / 1000));
      }
      // Cross-scope expiry cleanup must not acquire locks inside a reservation.
      plans.push({ key, attempts: reset ? 1 : attempts + 1, start: reset ? time : start });
    }
    await save();
    return 0;
  });
  if (retryAfter > 0) throw new LoginRateLimitError(retryAfter);
}

export function reserveLoginAttempt(email: string, now: Date) {
  return reserveAttempt(email, now, "login", 60, 5);
}

export function reserveRegistrationAttempt(email: string, now: Date) {
  return reserveAttempt(email, now, "register", 20, 3);
}

export function reserveOtpSendAttempt(phone: string, now: Date) {
  return reserveAttempt(phone, now, "otp-send", 20, 1);
}

export function reservePasswordChangeAttempt(userId: string, now: Date) {
  return reserveAttempt(userId, now, "password-change", 20, 5);
}

export function reservePasswordForgotAttempt(email: string, now: Date) {
  return reserveAttempt(email, now, "password-forgot", 20, 1);
}

export function reservePasswordResetAttempt(proofId: string, now: Date) {
  return reserveAttempt(proofId, now, "password-reset", 20, 5);
}

export function reserveAccountDeletionAttempt(userId: string, now: Date) {
  return reserveAttempt(userId, now, "account-delete", 20, 5);
}

export function reserveSocialChallengeAttempt(provider: string, now: Date) {
  return reserveAttempt(provider, now, "social-challenge", 20, 5);
}

export function reserveSocialLoginAttempt(challengeId: string, now: Date) {
  return reserveAttempt(challengeId, now, "social-login", 20, 5);
}

export function reserveSocialLinkAttempt(userId: string, now: Date) {
  return reserveAttempt(userId, now, "social-link", 20, 5);
}
