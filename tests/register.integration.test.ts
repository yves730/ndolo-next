import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import sharp from "sharp";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import schema from "../contracts/auth-me-response.schema.json";
import { createSqliteSessionFixture, sessionNow } from "./support/session-fixture";

vi.mock("server-only", () => ({}));

import * as storage from "@/server/database";
import * as media from "@/server/registration-photos";
import { registerAccount } from "@/server/auth/register";
import { parseRegistrationInput } from "@/server/auth/register-input";
import { reserveLoginAttempt, reserveRegistrationAttempt } from "@/server/auth/login-rate-limit";
import { getAuthMe } from "@/server/auth/me";
import { refreshMobileSession } from "@/server/auth/mobile-sessions";
import { POST } from "@/app/api/v1/auth/register/route";
import { GET as photoRoute } from "@/app/storage/profile-photos/[filename]/route";

const validate = addFormats(new Ajv2020({ strict: true, allErrors: true })).compile(schema);
const ownedPaths = new Set<string>();
const preparations: Awaited<ReturnType<typeof media.prepareRegistrationPhotos>>[] = [];
const uploadRoot = resolve(process.cwd(), "var", "uploads");
const uuidPhoto = /^profile-photos\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?:-thumb)?\.jpg$/;
const tables = ["users", "profiles", "interest_profile", "profile_photos", "profile_locations", "personal_access_tokens", "auth_refresh_sessions", "auth_session_access_tokens", "auth_registration_operations", "auth_phone_challenges"];
let directory: string;
let path: string;
let jpeg: string;
let png: string;

function database<T>(work: (db: Database.Database) => T): T {
  const db = new Database(path, { fileMustExist: true });
  try { return work(db); } finally { db.close(); }
}
function state() {
  return database((db) => Object.fromEntries(tables.map((table) => [table, db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all()])));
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
  return registerAccount(await parseRegistrationInput(request(payload(extra)), sessionNow), sessionNow);
}
async function assertPhotosAbsent() {
  expect(ownedPaths.size).toBeGreaterThan(0);
  for (const file of ownedPaths) await expect(stat(resolve(uploadRoot, file))).rejects.toMatchObject({ code: "ENOENT" });
  for (const prepared of preparations) expect(prepared.discard).toHaveBeenCalledOnce();
}

beforeAll(async () => {
  const image = sharp({ create: { width: 600, height: 600, channels: 3, background: "#2468ac" } });
  jpeg = (await image.clone().jpeg().toBuffer()).toString("base64");
  png = (await image.clone().png().toBuffer()).toString("base64");
});
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "ndolo-register-"));
  path = join(directory, "register.sqlite");
  createSqliteSessionFixture(path);
  for (const [key, value] of Object.entries({ DB_CONNECTION: "sqlite", DB_DATABASE: path, DB_FOREIGN_KEYS: "true",
    APP_URL: "http://localhost:3000", HASH_DRIVER: "bcrypt", BCRYPT_ROUNDS: "4" })) vi.stubEnv(key, value);
  for (const key of ["DB_URL", "PUBLIC_STORAGE_URL", "SANCTUM_TOKEN_PREFIX", "AUTH_ACCESS_TTL_SECONDS", "AUTH_REFRESH_TTL_SECONDS"]) vi.stubEnv(key, undefined);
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
    // Only this fixture's committed registration rows, never the seeded legacy photos.
    const photos = database((db) => db.prepare(`SELECT p.path,p.thumbnail_path FROM profile_photos p
      JOIN profiles pr ON pr.id=p.profile_id JOIN auth_registration_operations o ON o.user_id=pr.user_id`).all()) as { path: string; thumbnail_path: string }[];
    for (const row of photos) for (const file of [row.path, row.thumbnail_path]) {
      expect(file).toMatch(uuidPhoto);
      ownedPaths.add(file);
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
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("registration on isolated SQLite", () => {
  it("returns 201 with full AuthMe and usable pair, unverified account and real published JPEGs", async () => {
    const before = state();
    const response = await POST(request(payload({ photos: [{ data: jpeg }, { data: png, is_main: true }] })));
    expect(response.status).toBe(201);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    const body = await response.json();
    expect(body.success).toBe(true);
    const { token, refreshToken, token_type, ...data } = body.data;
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
    expect(data.profile).toMatchObject({ firstName: "Clara", lastName: "Fixture", isVerified: false,
      denomination: { id: 30 }, profession: { id: 42 }, interestCount: 2, photoCount: 2,
      location: null, locationDisplay: "Douala, Cameroon", locationPrecise: false, marriageIntention: "within-year" });
    expect(data.profile.interests.map((item: { id: number }) => item.id)).toEqual([8, 42]);
    for (const photo of data.profile.photos) for (const url of [photo.url, photo.thumbnailUrl]) {
      const filename = new URL(url).pathname.split("/").pop()!;
      const served = await photoRoute(new Request(url), { params: Promise.resolve({ filename }) });
      expect(served.status).toBe(200);
      expect(served.headers.get("Content-Type")).toBe("image/jpeg");
      expect(served.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(served.headers.get("Cache-Control")).toBe("private, no-store");
      const bytes = Buffer.from(await served.arrayBuffer());
      expect(bytes).toEqual(await readFile(resolve(uploadRoot, "profile-photos", filename)));
      expect(await sharp(bytes).metadata()).toMatchObject({ format: "jpeg", width: filename.includes("-thumb") ? 400 : 600 });
    }
    const after = state();
    expect(after.users.slice(0, 2)).toEqual(before.users);
    expect(after.auth_registration_operations).toHaveLength(1);
    expect(after.auth_phone_challenges).toEqual([]);
    const user = database((db) => db.prepare("SELECT password,email_verified_at FROM users WHERE id=?").get(data.user.id)) as { password: string; email_verified_at: null };
    expect(user.password).toMatch(/^\$2[aby]\$04\$/);
    expect(user.email_verified_at).toBeNull();
    for (const secret of ["Synthetic-register-42!", user.password, "SYNTHETIC_OTP", "Bob Private", "syntheticsecret"]) expect(JSON.stringify(body)).not.toContain(secret);
  });

  it("allows empty photos/location/goals and strips privileged fields without fabricated coordinates", async () => {
    const result = await register({ photos: [], location_display: "", relationship_goals: [], is_verified: true,
      email_verified_at: "2026-01-01", role: "admin", user_id: 501, profile_location_id: 51, latitude: 4, longitude: 9 });
    expect(result.user.email_verified_at).toBeNull();
    expect(result.profile).toMatchObject({ isVerified: false, photos: [], location: null, locationDisplay: "", relationshipGoals: [] });
    expect(result.user.id).not.toBe(501);
    expect((state().profile_locations)).toHaveLength(1);
  });

  it("rejects unsupported phone/proof fields before creating any state", async () => {
    const before = state();
    for (const field of ["phone", "phone_verification_token", "verification_token"]) {
      const response = await POST(request(payload({ [field]: "synthetic-proof" })));
      expect(response.status).toBe(422);
      expect((await response.json()).errors).toHaveProperty(field);
    }
    expect(state()).toEqual(before);
  });

  it("validates reference IDs and enums through the real parser and database", async () => {
    const before = state();
    for (const extra of [{ denomination_id: 99999 }, { profession_id: 99999 }, { interests: [99999] },
      { gender: "admin" }, { faith_level: "unknown" }, { interests: [8, 8] }]) {
      const response = await POST(request(payload(extra)));
      expect(response.status).toBe(422);
      expect((await response.json()).errors).toHaveProperty(Object.keys(extra)[0]);
      expect(state()).toEqual(before);
    }
  });

  it("distinguishes duplicate email 422 from generic SQL 503 and never logs secrets", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const before = state();
    const duplicate = await POST(request(payload({ email: "alice@example.invalid" })));
    expect(duplicate.status).toBe(422);
    expect((await duplicate.json()).errors).toHaveProperty("email");
    database((db) => db.exec("CREATE TRIGGER fail_user BEFORE INSERT ON users BEGIN SELECT RAISE(ABORT,'private SQL synthetic-proof'); END"));
    const unavailable = await POST(request(payload()));
    expect(unavailable.status).toBe(503);
    expect(await unavailable.json()).toEqual({ success: false, message: "Service temporarily unavailable" });
    expect(error.mock.calls).toEqual([["Registration service unavailable"]]);
    expect(state()).toEqual(before);
  });

  it("retries a username collision without changing the existing owner", async () => {
    database((db) => db.exec("UPDATE users SET username='clara-fixture-703' WHERE id=501"));
    const before = database((db) => db.prepare("SELECT * FROM users WHERE id=501").get());
    const result = await register();
    expect(result.user.username).toMatch(/^clara-fixture-703-[0-9a-f]{16}$/);
    expect(database((db) => db.prepare("SELECT * FROM users WHERE id=501").get())).toEqual(before);
  });

  it.each(["profiles", "auth_refresh_sessions", "auth_registration_operations"])("atomically rolls back %s insertion failure and compensates owned photos", async (table) => {
    const before = state();
    database((db) => db.exec(`CREATE TRIGGER fail_insert BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT,'synthetic registration failure'); END`));
    await expect(register({ photos: [{ data: png }] })).rejects.toThrow("Registration is temporarily unavailable");
    expect(state()).toEqual(before);
    await assertPhotosAbsent();
  });

  it("compensates real published files when the transaction fails after its callback", async () => {
    const before = state();
    const write = storage.withWriteDatabase;
    vi.spyOn(storage, "withWriteDatabase").mockImplementation((work) => write(async (db) => {
      const result = await work(db);
      if (result && typeof result === "object" && "token" in result) {
        for (const file of ownedPaths) expect((await stat(resolve(uploadRoot, file))).isFile()).toBe(true);
        throw new Error("synthetic pre-commit failure");
      }
      return result;
    }));
    await expect(register({ photos: [{ data: jpeg }] })).rejects.toThrow("Registration is temporarily unavailable");
    expect(state()).toEqual(before);
    await assertPhotosAbsent();
  });

  it("recovers committed payload and files after a lost commit acknowledgement", async () => {
    const write = storage.withWriteDatabase;
    vi.spyOn(storage, "withWriteDatabase").mockImplementation(async (work) => {
      const result = await write(work);
      if (result && typeof result === "object" && "token" in result) throw new Error("synthetic lost commit acknowledgement");
      return result;
    });
    const result = await register({ photos: [{ data: jpeg }] });
    expect(await getAuthMe(result.token, sessionNow)).toMatchObject({ user: result.user, profile: result.profile });
    expect(state().auth_registration_operations).toHaveLength(1);
    for (const prepared of preparations) expect(prepared.discard).not.toHaveBeenCalled();
    for (const file of ownedPaths) expect(await sharp(await readFile(resolve(uploadRoot, file))).metadata()).toMatchObject({ format: "jpeg" });
  });

  it("isolates registration/login buckets and returns 429 with retry timing without account writes", async () => {
    const now = new Date();
    const email = "budget@example.invalid";
    for (let i = 0; i < 3; i++) await reserveRegistrationAttempt(email.toUpperCase(), now);
    await reserveLoginAttempt(email, now);
    const before = state();
    const response = await POST(request(payload({ email })));
    expect(response.status).toBe(429);
    expect(Number(response.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(state()).toEqual(before);
    expect(JSON.stringify(database((db) => db.prepare("SELECT * FROM auth_login_attempts").all()))).not.toContain(email);
    await reserveRegistrationAttempt(email, new Date(now.getTime() + 60_000));
  });
});
