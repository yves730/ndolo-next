import { randomBytes, randomUUID } from "node:crypto";
import { readFile, rm, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { createConnection, type Connection, type RowDataPacket } from "mysql2/promise";
import sharp from "sharp";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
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
import authMeFixture from "../fixtures/auth-me.json";
import schema from "../../contracts/auth-me-response.schema.json";

vi.mock("server-only", () => ({}));

import * as storage from "@/server/database";
import * as media from "@/server/registration-photos";
import { registerAccount } from "@/server/auth/register";
import { parseRegistrationInput } from "@/server/auth/register-input";
import { getAuthMe } from "@/server/auth/me";
import { refreshMobileSession } from "@/server/auth/mobile-sessions";
import { reserveLoginAttempt, reserveRegistrationAttempt, reserveOtpSendAttempt } from "@/server/auth/login-rate-limit";
import { POST } from "@/app/api/v1/auth/register/route";
import { GET as photoRoute } from "@/app/storage/profile-photos/[filename]/route";

const databaseName = `ndolo_next_test_${process.pid}_${randomBytes(6).toString("hex")}`;
const validate = addFormats(new Ajv2020({ strict: true, allErrors: true })).compile(schema);
const uploadRoot = resolve(process.cwd(), "var", "uploads");
const uuidPhoto = /^profile-photos\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?:-thumb)?\.jpg$/;
const ownedPaths = new Set<string>();
const preparations: Awaited<ReturnType<typeof media.prepareRegistrationPhotos>>[] = [];
const tables = ["auth_social_identities", "auth_social_challenges", "auth_account_deletions", "auth_password_mail", "auth_password_resets", "profile_photo_cleanup", "profile_photo_operations", "auth_session_access_tokens", "auth_refresh_sessions", "auth_registration_operations", "auth_phone_challenges", "auth_login_attempts", "profile_photos", "interest_profile", "settings", "denomination_practices", "churches", "profiles", "profile_locations", "church_practices", "denominations", "interests", "personality_traits", "professions", "personal_access_tokens", "users"];
let admin: Connection | undefined;
let created = false;
let jpeg: string;

async function rows(sql: string, parameters: (string | number)[] = []) {
  return (await admin!.execute<RowDataPacket[]>(sql, parameters))[0];
}
async function state() {
  const result: Record<string, RowDataPacket[]> = {};
  for (const table of tables.filter((name) => name !== "auth_login_attempts")) result[table] = await rows(`SELECT * FROM \`${table}\` ORDER BY 1`);
  return result;
}
function payload(extra: Record<string, unknown> = {}) {
  return { first_name: "Clara", last_name: "Fixture", gender: "female", date_of_birth: "1994-06-15",
    email: `${randomUUID()}@example.invalid`, password: "Synthetic-register-42!", password_confirmation: "Synthetic-register-42!",
    interests: [8, 42], denomination_id: 30, profession_id: 42, faith_level: "mature",
    location_display: "Douala, Cameroon", relationship_goals: "within-year", ...extra };
}
function request(body: Record<string, unknown>) {
  return new Request("http://localhost:3000/api/v1/auth/register", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
}
async function register(extra: Record<string, unknown> = {}) {
  return registerAccount(await parseRegistrationInput(request(payload(extra))));
}

beforeAll(async () => {
  const config = mysqlConfig();
  if (!["127.0.0.1", "localhost", "::1"].includes(config.host) || config.database !== "ndolo_next_recipe") {
    throw new Error("MySQL registration tests require the dedicated local recipe configuration");
  }
  admin = await createConnection({ ...config, database: undefined, connectTimeout: 5000 });
  await admin.query(`CREATE DATABASE \`${databaseName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`);
  created = true;
  await admin.query(`USE \`${databaseName}\``);
  await admin.query("SET SESSION time_zone = '+00:00'");
  for (const sql of [...migration001, ...migration002, ...migration003, ...migration004, ...migration005, ...migration006, ...migration007, ...migration008, ...migration009, ...migration010, ...migration011, ...migration012]) await admin.query(sql);
  jpeg = (await sharp({ create: { width: 600, height: 600, channels: 3, background: "#2468ac" } }).jpeg().toBuffer()).toString("base64");
});
afterAll(async () => {
  if (!admin) return;
  try { if (created) await admin.query(`DROP DATABASE \`${databaseName}\``); }
  finally { await admin.end(); }
});
beforeEach(async () => {
  if (!created) return;
  for (const table of ["message_events", "messages", "matching_events", "user_matches"]) await admin!.query(`DELETE FROM ${table}`);
  for (const [key, value] of Object.entries({ DB_CONNECTION: "mysql", DB_DATABASE: databaseName,
    APP_URL: "http://localhost:3000", HASH_DRIVER: "bcrypt", BCRYPT_ROUNDS: "4" })) vi.stubEnv(key, value);
  for (const key of ["DB_URL", "PUBLIC_STORAGE_URL", "SANCTUM_TOKEN_PREFIX", "AUTH_ACCESS_TTL_SECONDS", "AUTH_REFRESH_TTL_SECONDS"]) vi.stubEnv(key, undefined);
  // Every table is in this file's randomly named, guarded database.
  for (const table of tables) await admin!.query(`DELETE FROM \`${table}\``);
  await admin!.query("INSERT INTO professions (id,name) VALUES (42,'Architecte')");
  for (const sql of [...publicFixture.data, ...authMeFixture.data]) await admin!.query(sql);
  const prepare = media.prepareRegistrationPhotos;
  vi.spyOn(media, "prepareRegistrationPhotos").mockImplementation(async (...args) => {
    const prepared = await prepare(...args);
    for (const row of prepared.rows) for (const file of [row.path, row.thumbnailPath]) {
      expect(file).toMatch(uuidPhoto);
      ownedPaths.add(file);
    }
    vi.spyOn(prepared, "discard");
    preparations.push(prepared);
    return prepared;
  });
});
afterEach(async () => {
  try {
    if (created) {
      const photos = await rows(`SELECT p.path,p.thumbnail_path FROM profile_photos p JOIN profiles pr ON pr.id=p.profile_id
        JOIN auth_registration_operations o ON o.user_id=pr.user_id`);
      for (const row of photos) for (const file of [row.path, row.thumbnail_path]) {
        expect(file).toMatch(uuidPhoto);
        ownedPaths.add(file);
      }
    }
    for (const file of ownedPaths) {
      expect(file).toMatch(uuidPhoto);
      await rm(resolve(uploadRoot, file), { force: true });
    }
  } finally {
    ownedPaths.clear();
    preparations.length = 0;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  }
});

describe("registration on isolated MariaDB/MySQL", () => {
  it("returns full safe AuthMe plus usable credentials and serves committed JPEG/thumbnail files", async () => {
    const before = await state();
    const response = await POST(request(payload({ photos: [{ data: jpeg }] })));
    expect(response.status).toBe(201);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    const body = await response.json();
    const { token, refreshToken, token_type, ...data } = body.data;
    expect(body.success).toBe(true);
    expect(validate({ success: true, data }), JSON.stringify(validate.errors)).toBe(true);
    expect(token).toMatch(/^\d+\|.+/);
    expect(refreshToken).toMatch(/^r1\./);
    expect(token_type).toBe("Bearer");
    expect(await getAuthMe(token)).toEqual(data);
    const refreshed = await refreshMobileSession(refreshToken);
    expect(refreshed.refreshToken).toBe(refreshToken);
    expect(await getAuthMe(refreshed.token)).toEqual(data);
    expect(data.user).toMatchObject({ name: "Clara Fixture", email_verified_at: null });
    expect(data.profile.id).not.toBe(data.user.id);
    expect(data.profile).toMatchObject({ isVerified: false, location: null, locationDisplay: "Douala, Cameroon",
      locationPrecise: false, denomination: { id: 30 }, profession: { id: 42 }, interestCount: 2, marriageIntention: "within-year" });
    for (const url of [data.profile.photos[0].url, data.profile.photos[0].thumbnailUrl]) {
      const filename = new URL(url).pathname.split("/").pop()!;
      const response = await photoRoute(new Request(url), { params: Promise.resolve({ filename }) });
      expect(response.status).toBe(200);
      expect(response.headers.get("Content-Type")).toBe("image/jpeg");
      expect(response.headers.get("Cache-Control")).toBe("private, no-store");
      const bytes = Buffer.from(await response.arrayBuffer());
      expect(bytes).toEqual(await readFile(resolve(uploadRoot, "profile-photos", filename)));
      expect(await sharp(bytes).metadata()).toMatchObject({ format: "jpeg", width: filename.includes("-thumb") ? 400 : 600 });
    }
    const [user] = await rows("SELECT password,email_verified_at FROM users WHERE id=?", [data.user.id]);
    expect(user.password).toMatch(/^\$2[aby]\$04\$/);
    expect(user.email_verified_at).toBeNull();
    for (const secret of ["Synthetic-register-42!", user.password, "Bob Private", "SYNTHETIC_OTP", "syntheticsecret"]) expect(JSON.stringify(body)).not.toContain(secret);
    expect(await rows("SELECT * FROM users WHERE id IN (501,702) ORDER BY id")).toEqual(before.users);
    expect(await rows("SELECT * FROM auth_phone_challenges")).toEqual([]);
    expect(await rows("SELECT * FROM auth_registration_operations")).toHaveLength(1);
  });

  it("allows empty fields, preserves raw location labels and ignores privileged ownership/verification input", async () => {
    const empty = await register({ photos: [], location_display: "", relationship_goals: [], role: "admin", is_verified: true,
      email_verified_at: "2026-01-01", user_id: 501, profile_location_id: 51, latitude: 4, longitude: 9 });
    expect(empty.user.email_verified_at).toBeNull();
    expect(empty.profile).toMatchObject({ isVerified: false, photos: [], location: null, locationDisplay: "", relationshipGoals: [] });
    const raw = await register({ location_display: "  Douala, Cameroon  " });
    expect(raw.profile).toMatchObject({ location: null, locationDisplay: "  Douala, Cameroon  " });
    expect(await rows("SELECT * FROM profile_locations")).toHaveLength(1);
  });

  it("rejects phone/proofs, invalid enums and unknown reference IDs without account writes", async () => {
    const before = await state();
    for (const extra of [{ phone: "+237600000000" }, { phone_verification_token: "synthetic-proof" }, { verification_token: "synthetic-proof" },
      { gender: "admin" }, { faith_level: "unknown" }, { denomination_id: 99999 }, { profession_id: 99999 }, { interests: [99999] }]) {
      const response = await POST(request(payload(extra)));
      expect(response.status).toBe(422);
      expect((await response.json()).errors).toHaveProperty(Object.keys(extra)[0]);
      expect(await state()).toEqual(before);
    }
  });

  it("separates duplicate email 422 from SQL 503 and logs only a generic message", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const before = await state();
    const duplicate = await POST(request(payload({ email: "alice@example.invalid" })));
    expect(duplicate.status).toBe(422);
    expect((await duplicate.json()).errors).toHaveProperty("email");
    await admin!.query("CREATE TRIGGER fail_registration BEFORE INSERT ON users FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='private synthetic-proof'");
    try {
      const response = await POST(request(payload()));
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ success: false, message: "Service temporarily unavailable" });
      expect(error.mock.calls).toEqual([["Registration service unavailable"]]);
      expect(await state()).toEqual(before);
    } finally { await admin!.query("DROP TRIGGER fail_registration"); }
  });

  it("falls back on a username collision without mutating its owner", async () => {
    const [next] = await rows("SELECT AUTO_INCREMENT AS next_id FROM information_schema.TABLES WHERE TABLE_SCHEMA=? AND TABLE_NAME='users'", [databaseName]);
    const username = `clara-fixture-${next.next_id}`;
    await admin!.execute("UPDATE users SET username=? WHERE id=501", [username]);
    const before = await rows("SELECT * FROM users WHERE id=501");
    const result = await register();
    expect(result.user.username).toMatch(new RegExp(`^${username}-[0-9a-f]{16}$`));
    expect(await rows("SELECT * FROM users WHERE id=501")).toEqual(before);
  });

  it("rolls back profile/session/operation failures, preserving all old state and compensating owned photos", async () => {
    for (const table of ["profiles", "auth_refresh_sessions", "auth_registration_operations"]) {
      const before = await state();
      await admin!.query(`CREATE TRIGGER fail_registration BEFORE INSERT ON ${table} FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='synthetic rollback'`);
      try {
        await expect(register({ photos: [{ data: jpeg }] })).rejects.toThrow("Registration is temporarily unavailable");
        expect(await state()).toEqual(before);
        expect(ownedPaths.size).toBeGreaterThan(0);
        for (const file of ownedPaths) await expect(stat(resolve(uploadRoot, file))).rejects.toMatchObject({ code: "ENOENT" });
        for (const prepared of preparations) expect(prepared.discard).toHaveBeenCalledOnce();
      } finally { await admin!.query("DROP TRIGGER fail_registration"); }
    }
  });

  it("recovers the committed operation after a lost acknowledgement without discarding published files", async () => {
    const write = storage.withWriteDatabase;
    vi.spyOn(storage, "withWriteDatabase").mockImplementation(async (work) => {
      const result = await write(work);
      if (result && typeof result === "object" && "token" in result) throw new Error("synthetic lost commit acknowledgement");
      return result;
    });
    const result = await register({ photos: [{ data: jpeg }] });
    expect(await getAuthMe(result.token)).toMatchObject({ user: result.user, profile: result.profile });
    expect(await rows("SELECT * FROM auth_registration_operations")).toHaveLength(1);
    for (const prepared of preparations) expect(prepared.discard).not.toHaveBeenCalled();
    for (const file of ownedPaths) expect(await sharp(await readFile(resolve(uploadRoot, file))).metadata()).toMatchObject({ format: "jpeg" });
  });

  it("resets stale login, registration and OTP scopes concurrently without cross-scope cleanup", async () => {
    const now = new Date();
    const stale = new Date(now.getTime() - 2 * 86_400_000);
    const reservations = [
      () => reserveLoginAttempt("stale@example.invalid", now),
      () => reserveRegistrationAttempt("stale@example.invalid", now),
      () => reserveOtpSendAttempt("+12025550123", now),
    ];
    await reserveLoginAttempt("stale@example.invalid", stale);
    await reserveRegistrationAttempt("stale@example.invalid", stale);
    await reserveOtpSendAttempt("+12025550123", stale);
    for (let round = 0; round < 5; round++) {
      await admin!.execute("UPDATE auth_login_attempts SET window_started_at=?,updated_at=?",
        [stale.toISOString().replace("T", " ").replace("Z", "000"), stale.toISOString().replace("T", " ").replace("Z", "000")]);
      await expect(Promise.all(reservations.map((reserve) => reserve()))).resolves.toHaveLength(3);
      const counters = await rows("SELECT attempts FROM auth_login_attempts");
      expect(counters).toHaveLength(6);
      expect(counters.every((row) => Number(row.attempts) === 1)).toBe(true);
    }
  });

  it("isolates registration rate buckets from login and returns 429 without account writes", async () => {
    const now = new Date();
    const email = "budget@example.invalid";
    for (let i = 0; i < 3; i++) await reserveRegistrationAttempt(email.toUpperCase(), now);
    await reserveLoginAttempt(email, now);
    const before = await state();
    const response = await POST(request(payload({ email })));
    expect(response.status).toBe(429);
    expect(Number(response.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(await state()).toEqual(before);
    expect(JSON.stringify(await rows("SELECT * FROM auth_login_attempts"))).not.toContain(email);
    await reserveRegistrationAttempt(email, new Date(now.getTime() + 60_000));
  });
});
