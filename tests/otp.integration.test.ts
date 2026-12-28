import { createHash, createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSqliteSessionFixture } from "./support/session-fixture";

vi.mock("server-only", () => ({}));
vi.mock("@/server/auth/sms", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/server/auth/sms")>(),
  smsDelivery: vi.fn(),
}));

import { InvalidOtpError, sendPhoneCode, verifyPhoneCode } from "@/server/auth/otp";
import { LoginRateLimitError } from "@/server/auth/login-rate-limit";
import { smsDelivery, SmsUnavailableError } from "@/server/auth/sms";
import { POST as send } from "@/app/api/v1/auth/send-verification-code/route";
import { POST as resend } from "@/app/api/v1/auth/resend-verification-code/route";
import { POST as verify } from "@/app/api/v1/auth/verify-phone/route";

const phone = "+33612345678";
const now = new Date("2026-12-01T12:00:00.000Z");
const later = (milliseconds: number) => new Date(now.getTime() + milliseconds);
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const sqlTime = (date: Date) => date.toISOString().replace("T", " ").replace("Z", "000");
let directory: string;
let path: string;
let baseline: ReturnType<typeof accounts>;
const deliveries: { phone: string; code: string }[] = [];
const deliver = vi.fn(async (destination: string, code: string) => { deliveries.push({ phone: destination, code }); });

function database<T>(work: (db: Database.Database) => T): T {
  const db = new Database(path, { fileMustExist: true });
  try { return work(db); } finally { db.close(); }
}
function accounts() {
  return database((db) => ({
    users: db.prepare("SELECT * FROM users ORDER BY id").all(),
    tokens: db.prepare("SELECT * FROM personal_access_tokens ORDER BY id").all(),
    operations: db.prepare("SELECT * FROM auth_registration_operations ORDER BY id").all(),
  }));
}
function challenges() {
  return database((db) => db.prepare("SELECT * FROM auth_phone_challenges ORDER BY phone").all() as Record<string, unknown>[]);
}
function request(body: unknown = { phone }) {
  return new Request("http://localhost/api/v1/auth/verify-phone", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
}
function wrongCode(code: string) { return code === "000000" ? "000001" : "000000"; }

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "ndolo-otp-"));
  path = join(directory, "otp.sqlite");
  createSqliteSessionFixture(path);
  vi.stubEnv("DB_CONNECTION", "sqlite");
  vi.stubEnv("DB_DATABASE", path);
  vi.stubEnv("DB_FOREIGN_KEYS", "true");
  vi.stubEnv("DB_URL", undefined);
  vi.stubEnv("OTP_HASH_KEY", "a".repeat(64));
  deliveries.length = 0;
  deliver.mockReset().mockImplementation(async (destination, code) => { deliveries.push({ phone: destination, code }); });
  vi.mocked(smsDelivery).mockReset().mockReturnValue(deliver);
  baseline = accounts();
});

afterEach(() => {
  try { expect(accounts()).toEqual(baseline); }
  finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("Anonymous OTP on real SQLite with only the SMS boundary replaced", () => {
  it("delivers six digits privately, stores a hash and returns a one-use possession receipt with a five-minute TTL", async () => {
    const sent = await sendPhoneCode(phone, now);
    expect(sent).toEqual({ phone, code: null, expires_in_minutes: 10 });
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0].phone === phone && /^[0-9]{6}$/.test(deliveries[0].code)).toBe(true);
    const [pending] = challenges();
    expect(pending).toMatchObject({ attempts: 0, send_count: 1, expires_at: sqlTime(later(600_000)), delivered_at: sqlTime(now) });
    expect(typeof pending.code_hash === "string" && /^[a-f0-9]{64}$/.test(pending.code_hash)).toBe(true);
    expect(pending.code_hash === deliveries[0].code).toBe(false);
    const result = await verifyPhoneCode(phone, deliveries[0].code, later(1_000));
    expect(result).toMatchObject({ phone, phone_verified: true });
    expect(/^pv1\.[a-f0-9-]{36}\.[a-f0-9]{64}$/.test(result.verification_token)).toBe(true);
    const [stored] = challenges();
    expect(stored).toMatchObject({ code_hash: null, consumed_at: sqlTime(later(1_000)), verified_at: sqlTime(later(1_000)),
      proof_hash: digest(result.verification_token), proof_expires_at: sqlTime(later(301_000)), proof_used_at: null });
    expect(JSON.stringify(stored).includes(result.verification_token)).toBe(false);
    await expect(verifyPhoneCode(phone, deliveries[0].code, later(2_000))).rejects.toBeInstanceOf(InvalidOtpError);
    expect(challenges()).toEqual([stored]);
  });

  it("commits each of five wrong attempts and then blocks even the correct code", async () => {
    await sendPhoneCode(phone, now);
    const code = deliveries[0].code;
    for (let attempt = 1; attempt <= 5; attempt++) {
      await expect(verifyPhoneCode(phone, wrongCode(code), later(attempt))).rejects.toBeInstanceOf(InvalidOtpError);
      expect(challenges()[0].attempts).toBe(attempt);
    }
    await expect(verifyPhoneCode(phone, code, later(6))).rejects.toBeInstanceOf(InvalidOtpError);
    expect(challenges()[0]).toMatchObject({ attempts: 5, consumed_at: null, proof_hash: null });
  });

  it("expires the challenge after ten minutes without burning an attempt", async () => {
    await sendPhoneCode(phone, now);
    const before = challenges();
    await expect(verifyPhoneCode(phone, deliveries[0].code, later(600_001))).rejects.toBeInstanceOf(InvalidOtpError);
    expect(challenges()).toEqual(before);
  });

  it("rejects the code at the exact ten-minute expiry boundary", async () => {
    await sendPhoneCode(phone, now);
    const before = challenges();
    const rejected = await verifyPhoneCode(phone, deliveries[0].code, later(600_000)).then(
      () => false, (error: unknown) => { expect(error).toBeInstanceOf(InvalidOtpError); return true; },
    );
    expect(rejected).toBe(true);
    expect(challenges()).toEqual(before);
  });

  it("verifies a seeded leading-zero credential without converting it to a number", async () => {
    const nonce = "00000000-0000-4000-8000-000000000001";
    const code = "000001";
    const hash = createHmac("sha256", Buffer.from("a".repeat(64), "hex")).update(`${phone}\0${nonce}\0${code}`).digest("hex");
    database((db) => db.prepare(`INSERT INTO auth_phone_challenges
      (phone,nonce,code_hash,expires_at,delivered_at,window_started_at,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?)`).run(phone, nonce, hash, sqlTime(later(600_000)), sqlTime(now), sqlTime(now), sqlTime(now), sqlTime(now)));
    expect((await verifyPhoneCode(phone, code, now)).phone_verified).toBe(true);
    expect(challenges()[0].code_hash).toBeNull();
    expect(deliver).not.toHaveBeenCalled();
  });

  it("enforces the sixty-second cooldown and rotates the nonce on resend", async () => {
    await sendPhoneCode(phone, now);
    const old = challenges()[0];
    await expect(sendPhoneCode(phone, later(59_999))).rejects.toBeInstanceOf(LoginRateLimitError);
    expect(deliveries).toHaveLength(1);
    expect(challenges()).toEqual([old]);
    await sendPhoneCode(phone, later(60_000));
    expect(deliveries).toHaveLength(2);
    expect(challenges()[0].nonce === old.nonce).toBe(false);
    expect(challenges()[0].code_hash === old.code_hash).toBe(false);
    // Independent random draws can coincide; nonce/hash rotation must still occur.
    if (deliveries[0].code !== deliveries[1].code) {
      await expect(verifyPhoneCode(phone, deliveries[0].code, later(60_001))).rejects.toBeInstanceOf(InvalidOtpError);
    }
    expect((await verifyPhoneCode(phone, deliveries[1].code, later(60_002))).phone_verified).toBe(true);
  });

  it("limits sends to five per hour and resets the hourly window", async () => {
    for (let index = 0; index < 5; index++) await sendPhoneCode(phone, later(index * 60_000));
    const before = challenges();
    await expect(sendPhoneCode(phone, later(300_000))).rejects.toBeInstanceOf(LoginRateLimitError);
    expect(deliveries).toHaveLength(5);
    expect(challenges()).toEqual(before);
    await sendPhoneCode(phone, later(3_600_000));
    expect(deliveries).toHaveLength(6);
    expect(challenges()[0].send_count).toBe(1);
  });

  it("enforces the persisted global send bucket without producing a challenge or SMS", async () => {
    database((db) => db.prepare("INSERT INTO auth_login_attempts (bucket,attempts,window_started_at,updated_at) VALUES (?,20,?,?)")
      .run(digest("otp-send:global:v1"), sqlTime(now), sqlTime(now)));
    await expect(sendPhoneCode(phone, now)).rejects.toBeInstanceOf(LoginRateLimitError);
    expect(challenges()).toEqual([]);
    expect(deliver).not.toHaveBeenCalled();
    await sendPhoneCode(phone, later(60_000));
    expect(deliveries).toHaveLength(1);
  });

  it("rejects verification while delivery is pending without consuming an attempt", async () => {
    let release!: () => void;
    let entered!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { entered = resolve; });
    deliver.mockImplementationOnce(async (destination, code) => {
      deliveries.push({ phone: destination, code }); entered(); await pending;
    });
    const sending = sendPhoneCode(phone, now);
    try {
      await started;
      await expect(verifyPhoneCode(phone, deliveries[0].code, now)).rejects.toBeInstanceOf(InvalidOtpError);
      expect(challenges()[0]).toMatchObject({ delivered_at: null, attempts: 0, consumed_at: null });
    } finally { release(); await sending; }
    expect((await verifyPhoneCode(phone, deliveries[0].code, now)).phone_verified).toBe(true);
  });

  it("rolls back a failed challenge write and never invokes the delivery function", async () => {
    database((db) => db.exec("CREATE TRIGGER fail_otp BEFORE UPDATE ON auth_phone_challenges BEGIN SELECT RAISE(ABORT,'synthetic challenge failure'); END"));
    await expect(sendPhoneCode(phone, now)).rejects.toThrow("synthetic challenge failure");
    expect(challenges()).toEqual([]);
    expect(deliver).not.toHaveBeenCalled();
  });
});

describe("OTP POST handlers with real clocks and a fake SMS collector", () => {
  it("serves send/verify with root success, no public code, and no account/token mutation", async () => {
    const response = await send(request());
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    const body = await response.json();
    expect(body.success).toBe(true);
    expect(body.data).toEqual({ phone, code: null, expires_in_minutes: 10 });
    expect(JSON.stringify(body).includes(deliveries[0].code)).toBe(false);
    const verified = await verify(request({ phone, code: deliveries[0].code }));
    expect(verified.status).toBe(200);
    expect(verified.headers.get("Cache-Control")).toBe("private, no-store");
    const result = await verified.json();
    expect(result.success).toBe(true);
    expect(result.data.phone_verified).toBe(true);
    expect(result.data.verification_token.startsWith("pv1.")).toBe(true);
    const repeated = await verify(request({ phone, code: deliveries[0].code }));
    expect(repeated.status).toBe(422);
    expect((await repeated.json()).success).toBe(false);
  });

  it("resend uses the same cooldown and returns a root failure with Retry-After", async () => {
    expect((await send(request())).status).toBe(200);
    const response = await resend(request());
    expect(response.status).toBe(429);
    expect(Number(response.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect((await response.json()).success).toBe(false);
    expect(deliveries).toHaveLength(1);
  });

  it("returns root success false while the fake provider is pending without burning attempts", async () => {
    let release!: () => void;
    let entered!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { entered = resolve; });
    deliver.mockImplementationOnce(async (destination, code) => { deliveries.push({ phone: destination, code }); entered(); await pending; });
    const sending = send(request());
    try {
      await started;
      const response = await verify(request({ phone, code: deliveries[0].code }));
      expect(response.status).toBe(422);
      expect((await response.json()).success).toBe(false);
      expect(challenges()[0]).toMatchObject({ delivered_at: null, attempts: 0 });
    } finally { release(); expect((await sending).status).toBe(200); }
    const response = await verify(request({ phone, code: deliveries[0].code }));
    expect(response.status).toBe(200);
    expect((await response.json()).success).toBe(true);
  });

  it("returns the same generic 422 for unknown and expired challenges, never account-enumerating 404", async () => {
    const unknown = await verify(request({ phone, code: "000000" }));
    expect(unknown.status).toBe(422);
    const expected = await unknown.json();
    await sendPhoneCode(phone, new Date(Date.now() - 600_001));
    const expired = await verify(request({ phone, code: deliveries[0].code }));
    expect(expired.status).toBe(422);
    expect(await expired.json()).toEqual(expected);
    expect(expected.success).toBe(false);
  });

  it.each([undefined, "", "a".repeat(63), "g".repeat(64), `${"a".repeat(64)}\n`])("fails closed on invalid hash configuration (%#)", async (value) => {
    vi.stubEnv("OTP_HASH_KEY", value);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const route of [send, resend, verify]) {
      const response = await route(request({ phone, code: "000000" }));
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ success: false, message: "Service temporarily unavailable" });
    }
    expect(smsDelivery).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
    expect(challenges()).toEqual([]);
    expect(database((db) => db.prepare("SELECT * FROM auth_login_attempts").all())).toEqual([]);
    expect(log.mock.calls.every((args) => args.length === 1 && args[0] === "Phone verification service unavailable")).toBe(true);
  });

  it("fails before any database change when the delivery factory rejects configuration", async () => {
    vi.mocked(smsDelivery).mockImplementation(() => { throw new SmsUnavailableError(); });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const route of [send, resend]) {
      const response = await route(request());
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ success: false, message: "Service temporarily unavailable" });
    }
    expect(challenges()).toEqual([]);
    expect(database((db) => db.prepare("SELECT * FROM auth_login_attempts").all())).toEqual([]);
    expect(deliver).not.toHaveBeenCalled();
    expect(log.mock.calls).toEqual([["Phone verification service unavailable"], ["Phone verification service unavailable"]]);
  });

  it("invalidates a pending challenge on delivery rejection and redacts provider errors", async () => {
    deliver.mockImplementationOnce(async (destination, code) => {
      deliveries.push({ phone: destination, code });
      throw new Error([destination, code, "a".repeat(64)].join(" "));
    });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const response = await send(request());
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ success: false, message: "Service temporarily unavailable" });
    expect(challenges()[0]).toMatchObject({ code_hash: null, expires_at: null, delivered_at: null, proof_hash: null });
    const rejected = await verify(request({ phone, code: deliveries[0].code }));
    expect(rejected.status).toBe(422);
    expect(log.mock.calls).toEqual([["Phone verification service unavailable"]]);
  });

  it("maps SQL failures to generic 503 without logging sensitive database error details", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const sensitiveMessage = `${phone} 000001 ${"a".repeat(64)}`;
    database((db) => db.exec(`CREATE TRIGGER fail_otp BEFORE UPDATE ON auth_phone_challenges
      BEGIN SELECT RAISE(ABORT,'${sensitiveMessage}'); END`));
    const response = await send(request());
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ success: false, message: "Service temporarily unavailable" });
    expect(log.mock.calls).toEqual([["Phone verification service unavailable"]]);
    expect(challenges()).toEqual([]);
    expect(deliver).not.toHaveBeenCalled();
  });

  it.each(["invalid", "0612345678", "+123", null, 33612345678])("rejects invalid phones before side effects (%#)", async (invalid) => {
    for (const route of [send, resend, verify]) expect((await route(request({ phone: invalid, code: "000000" }))).status).toBe(422);
    expect(challenges()).toEqual([]);
    expect(smsDelivery).not.toHaveBeenCalled();
  });

  it.each(["12345", "1234567", "12345\n", "123456\n", " 123456", "abcdef", 123456, null])("requires exactly six ASCII digits as a string (%#)", async (code) => {
    expect((await verify(request({ phone, code }))).status).toBe(422);
    expect(challenges()).toEqual([]);
    expect(smsDelivery).not.toHaveBeenCalled();
  });

  it("treats a leading-zero six-digit code as a credential, not a malformed number", async () => {
    const response = await verify(request({ phone, code: "000001" }));
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({ success: false, message: "Code invalide ou expire." });
  });

  it.each([send, resend, verify])("bounds and validates JSON bodies before accessing storage (%#)", async (route) => {
    for (const [body, headers, status] of [
      ["{}", { "Content-Type": "text/plain" }, 415],
      ["{", { "Content-Type": "application/json" }, 400],
      ["x".repeat(4097), { "Content-Type": "application/json" }, 413],
      ["{}", { "Content-Type": "application/json", "Content-Length": "4097" }, 413],
      ["[]", { "Content-Type": "application/json" }, 422],
    ] as const) {
      const response = await route(new Request("http://localhost/api/v1/auth/verify-phone", { method: "POST", headers, body }));
      expect(response.status).toBe(status);
      expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    }
    expect(challenges()).toEqual([]);
    expect(smsDelivery).not.toHaveBeenCalled();
  });
});
