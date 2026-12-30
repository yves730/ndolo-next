import { createHash, createHmac, randomBytes } from "node:crypto";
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
import publicFixture from "../fixtures/public-references.json";
import authFixture from "../fixtures/auth-me.json";

vi.mock("server-only", () => ({}));
vi.mock("@/server/auth/sms", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/server/auth/sms")>(),
  smsDelivery: vi.fn(),
}));

import { InvalidOtpError, sendPhoneCode, verifyPhoneCode } from "@/server/auth/otp";
import { LoginRateLimitError } from "@/server/auth/login-rate-limit";
import { smsDelivery, SmsUnavailableError } from "@/server/auth/sms";
import { POST as send } from "@/app/api/v1/auth/send-verification-code/route";
import { POST as verify } from "@/app/api/v1/auth/verify-phone/route";

const databaseName = `ndolo_next_test_otp_${process.pid}_${randomBytes(6).toString("hex")}`;
const phone = "+33612345678";
const now = new Date("2026-12-01T12:00:00.000Z");
const later = (ms: number) => new Date(now.getTime() + ms);
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const sqlTime = (date: Date) => date.toISOString().replace("T", " ").replace("Z", "000");
let admin: Connection | undefined;
let created = false;
let baseline: Awaited<ReturnType<typeof accounts>>;
const deliveries: { phone: string; code: string }[] = [];
const deliver = vi.fn(async (destination: string, code: string) => { deliveries.push({ phone: destination, code }); });

async function rows(sql: string, parameters: (string | number)[] = []) {
  return (await admin!.execute<RowDataPacket[]>(sql, parameters))[0];
}
async function accounts() {
  return {
    users: await rows("SELECT * FROM users ORDER BY id"),
    tokens: await rows("SELECT * FROM personal_access_tokens ORDER BY id"),
    operations: await rows("SELECT * FROM auth_registration_operations ORDER BY id"),
  };
}
const challenges = () => rows("SELECT * FROM auth_phone_challenges ORDER BY phone");
function request(body: unknown = { phone }) {
  return new Request("http://localhost/api/v1/auth/verify-phone", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
}

beforeAll(async () => {
  const config = mysqlConfig();
  if (!["127.0.0.1", "localhost", "::1"].includes(config.host) || config.database !== "ndolo_next_recipe") {
    throw new Error("OTP MySQL tests require the dedicated local recipe configuration");
  }
  admin = await createConnection({ ...config, database: undefined, connectTimeout: 5000 });
  await admin.query(`CREATE DATABASE \`${databaseName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`);
  created = true;
  await admin.query(`USE \`${databaseName}\``);
  await admin.query("SET SESSION time_zone = '+00:00'");
  for (const sql of [...migration001, ...migration002, ...migration003, ...migration004, ...migration005, ...migration006, ...migration007, ...migration008, ...migration009, ...migration010, ...migration011, ...migration012]) await admin.query(sql);
  await admin.query("INSERT INTO professions (id,name) VALUES (42,'Architecte')");
  for (const sql of [...publicFixture.data, ...authFixture.data]) await admin.query(sql);
  await admin.execute(`INSERT INTO personal_access_tokens (id,tokenable_type,tokenable_id,name,token,abilities,created_at)
    VALUES (101,?,501,'auth_token',?,'["*"]','2026-01-01 00:00:00')`, ["Modules\\Core\\Models\\User", digest("synthetic-otp-baseline")]);
});

afterAll(async () => {
  if (!admin) return;
  try { if (created) await admin.query(`DROP DATABASE \`${databaseName}\``); }
  finally { await admin.end(); }
});

beforeEach(async () => {
  for (const table of ["message_events", "messages", "matching_events", "user_matches"]) await admin!.query(`DELETE FROM ${table}`);
  vi.stubEnv("DB_CONNECTION", "mysql");
  vi.stubEnv("DB_DATABASE", databaseName);
  vi.stubEnv("DB_URL", undefined);
  vi.stubEnv("OTP_HASH_KEY", "a".repeat(64));
  deliveries.length = 0;
  deliver.mockReset().mockImplementation(async (destination, code) => { deliveries.push({ phone: destination, code }); });
  vi.mocked(smsDelivery).mockReset().mockReturnValue(deliver);
  await admin!.query("DELETE FROM auth_account_deletions");
  await admin!.query("DELETE FROM auth_social_identities");
  await admin!.query("DELETE FROM auth_social_challenges");
  await admin!.query("DELETE FROM auth_password_mail");
  await admin!.query("DELETE FROM auth_password_resets");
  await admin!.query("DELETE FROM auth_phone_challenges");
  await admin!.query("DELETE FROM auth_login_attempts");
  baseline = await accounts();
  expect(baseline.users).toHaveLength(2);
});

afterEach(async () => {
  try { if (baseline && admin) expect(await accounts()).toEqual(baseline); }
  finally { vi.restoreAllMocks(); vi.unstubAllEnvs(); }
});

describe("Anonymous OTP on isolated local MariaDB/MySQL with fake SMS", () => {
  it("stores hashes and native counters, consumes once and persists the five-minute receipt deadline", async () => {
    expect(await sendPhoneCode(phone, now)).toEqual({ phone, expires_in_minutes: 10, code: null });
    expect(deliveries[0].phone === phone && /^[0-9]{6}$/.test(deliveries[0].code)).toBe(true);
    expect((await challenges())[0]).toMatchObject({ attempts: 0, send_count: 1, expires_at: sqlTime(later(600_000)) });
    const result = await verifyPhoneCode(phone, deliveries[0].code, later(1_000));
    expect(result.phone_verified).toBe(true);
    expect(/^pv1\.[a-f0-9-]{36}\.[a-f0-9]{64}$/.test(result.verification_token)).toBe(true);
    const stored = await challenges();
    expect(stored[0]).toMatchObject({ code_hash: null, proof_hash: digest(result.verification_token),
      consumed_at: sqlTime(later(1_000)), proof_expires_at: sqlTime(later(301_000)), proof_used_at: null });
    expect(JSON.stringify(stored).includes(result.verification_token)).toBe(false);
    await expect(verifyPhoneCode(phone, deliveries[0].code, later(2_000))).rejects.toBeInstanceOf(InvalidOtpError);
    expect(await challenges()).toEqual(stored);
  });

  it("serializes simultaneous verifications so exactly one wins", async () => {
    await sendPhoneCode(phone, now);
    const results = await Promise.allSettled(Array.from({ length: 6 }, () => verifyPhoneCode(phone, deliveries[0].code, now)));
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected" && result.reason instanceof InvalidOtpError)).toHaveLength(5);
    const winner = results.find((result) => result.status === "fulfilled");
    expect((await challenges())[0].proof_hash === digest(winner!.value.verification_token)).toBe(true);
  });

  it("serializes concurrent resends at the last hourly quota slot with exactly one SMS", async () => {
    for (let index = 0; index < 4; index++) await sendPhoneCode(phone, later(index * 60_000));
    const previousNonce = (await challenges())[0].nonce;
    const results = await Promise.allSettled(Array.from({ length: 6 }, () => sendPhoneCode(phone, later(240_000))));
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected" && result.reason instanceof LoginRateLimitError)).toHaveLength(5);
    expect(deliveries).toHaveLength(5);
    expect((await challenges())[0]).toMatchObject({ send_count: 5, attempts: 0 });
    expect((await challenges())[0].nonce === previousNonce).toBe(false);
    await expect(sendPhoneCode(phone, later(300_000))).rejects.toBeInstanceOf(LoginRateLimitError);
    expect(deliveries).toHaveLength(5);
    await sendPhoneCode(phone, later(3_600_000));
    expect((await challenges())[0].send_count).toBe(1);
  });

  it("persists five wrong attempts across transactions and blocks the correct code afterwards", async () => {
    await sendPhoneCode(phone, now);
    const code = deliveries[0].code;
    const wrong = code === "000000" ? "000001" : "000000";
    for (let index = 1; index <= 5; index++) {
      await expect(verifyPhoneCode(phone, wrong, later(index))).rejects.toBeInstanceOf(InvalidOtpError);
      expect((await challenges())[0].attempts).toBe(index);
    }
    await expect(verifyPhoneCode(phone, code, later(6))).rejects.toBeInstanceOf(InvalidOtpError);
    expect((await challenges())[0]).toMatchObject({ attempts: 5, proof_hash: null, consumed_at: null });
  });

  it("expires after ten minutes and rotates the nonce/hash after the sixty-second cooldown", async () => {
    await sendPhoneCode(phone, now);
    const previous = (await challenges())[0];
    await expect(sendPhoneCode(phone, later(59_999))).rejects.toBeInstanceOf(LoginRateLimitError);
    expect(deliveries).toHaveLength(1);
    await sendPhoneCode(phone, later(60_000));
    const current = (await challenges())[0];
    expect(current.nonce === previous.nonce || current.code_hash === previous.code_hash).toBe(false);
    if (deliveries[0].code !== deliveries[1].code) {
      await expect(verifyPhoneCode(phone, deliveries[0].code, later(60_001))).rejects.toBeInstanceOf(InvalidOtpError);
    }
    await expect(verifyPhoneCode(phone, deliveries[1].code, later(660_001))).rejects.toBeInstanceOf(InvalidOtpError);
  });

  it("rejects the code at the exact ten-minute expiry boundary", async () => {
    await sendPhoneCode(phone, now);
    const before = await challenges();
    const rejected = await verifyPhoneCode(phone, deliveries[0].code, later(600_000)).then(
      () => false, (error: unknown) => { expect(error).toBeInstanceOf(InvalidOtpError); return true; },
    );
    expect(rejected).toBe(true);
    expect(await challenges()).toEqual(before);
  });

  it("verifies a seeded leading-zero credential without numeric coercion", async () => {
    const nonce = "00000000-0000-4000-8000-000000000001";
    const code = "000001";
    const hash = createHmac("sha256", Buffer.from("a".repeat(64), "hex")).update(`${phone}\0${nonce}\0${code}`).digest("hex");
    await admin!.execute(`INSERT INTO auth_phone_challenges
      (phone,nonce,code_hash,expires_at,delivered_at,window_started_at,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?)`, [phone, nonce, hash, sqlTime(later(600_000)), sqlTime(now), sqlTime(now), sqlTime(now), sqlTime(now)]);
    expect((await verifyPhoneCode(phone, code, now)).phone_verified).toBe(true);
    expect((await challenges())[0].code_hash).toBeNull();
    expect(deliver).not.toHaveBeenCalled();
  });

  it("rejects a pending delivery without burning attempts then allows verification after acceptance", async () => {
    let release!: () => void;
    let entered!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { entered = resolve; });
    deliver.mockImplementationOnce(async (destination, code) => { deliveries.push({ phone: destination, code }); entered(); await pending; });
    const sending = sendPhoneCode(phone, now);
    try {
      await started;
      await expect(verifyPhoneCode(phone, deliveries[0].code, now)).rejects.toBeInstanceOf(InvalidOtpError);
      expect((await challenges())[0]).toMatchObject({ attempts: 0, delivered_at: null });
    } finally { release(); await sending; }
    expect((await verifyPhoneCode(phone, deliveries[0].code, now)).phone_verified).toBe(true);
  });

  it("enforces an injected native-number global bucket without creating a challenge", async () => {
    await admin!.execute("INSERT INTO auth_login_attempts (bucket,attempts,window_started_at,updated_at) VALUES (?,20,?,?)",
      [digest("otp-send:global:v1"), sqlTime(now), sqlTime(now)]);
    await expect(sendPhoneCode(phone, now)).rejects.toBeInstanceOf(LoginRateLimitError);
    expect(await challenges()).toEqual([]);
    expect(deliver).not.toHaveBeenCalled();
  });

  it("rolls back failed challenge updates, preserving the prior code and never sending another SMS", async () => {
    await sendPhoneCode(phone, now);
    const before = await challenges();
    await admin!.query("CREATE TRIGGER fail_otp_write BEFORE UPDATE ON auth_phone_challenges FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='synthetic challenge failure'");
    try {
      await expect(sendPhoneCode(phone, later(60_000))).rejects.toThrow("synthetic challenge failure");
      expect(await challenges()).toEqual(before);
      expect(deliveries).toHaveLength(1);
    } finally { await admin!.query("DROP TRIGGER fail_otp_write"); }
    expect((await verifyPhoneCode(phone, deliveries[0].code, later(60_001))).phone_verified).toBe(true);
  });

  it("runs send/verify POSTs with real clocks and root success only, without publishing the code", async () => {
    const sent = await send(request());
    expect(sent.status).toBe(200);
    const body = await sent.json();
    expect(body.success).toBe(true);
    expect(body.data.code).toBeNull();
    expect(JSON.stringify(body).includes(deliveries[0].code)).toBe(false);
    const response = await verify(request({ phone, code: deliveries[0].code }));
    expect(response.status).toBe(200);
    const verified = await response.json();
    expect(verified.success && verified.data.phone_verified && verified.data.verification_token.startsWith("pv1.")).toBe(true);
  });

  it("fails closed before SQL changes for missing/wrong keys and invalid delivery configuration", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const value of [undefined, "invalid"]) {
      vi.stubEnv("OTP_HASH_KEY", value);
      const response = await send(request());
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ success: false, message: "Service temporarily unavailable" });
    }
    expect(smsDelivery).not.toHaveBeenCalled();
    vi.stubEnv("OTP_HASH_KEY", "a".repeat(64));
    vi.mocked(smsDelivery).mockImplementationOnce(() => { throw new SmsUnavailableError(); });
    expect((await send(request())).status).toBe(503);
    expect(await challenges()).toEqual([]);
    expect(await rows("SELECT * FROM auth_login_attempts")).toEqual([]);
    expect(deliver).not.toHaveBeenCalled();
    expect(log.mock.calls.every((args) => args.length === 1 && args[0] === "Phone verification service unavailable")).toBe(true);
  });

  it("never acknowledges failed delivery and invalidates the rejected pending code", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    deliver.mockImplementationOnce(async (destination, code) => {
      deliveries.push({ phone: destination, code }); throw new Error(`${destination} ${code} ${"a".repeat(64)}`);
    });
    const response = await send(request());
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ success: false, message: "Service temporarily unavailable" });
    expect((await challenges())[0]).toMatchObject({ code_hash: null, expires_at: null, delivered_at: null });
    expect((await verify(request({ phone, code: deliveries[0].code }))).status).toBe(422);
    expect(log.mock.calls).toEqual([["Phone verification service unavailable"]]);
  });
});
