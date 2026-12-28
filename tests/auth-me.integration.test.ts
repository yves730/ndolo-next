import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import publicFixture from "./fixtures/public-references.json";
import { authSchema } from "./support/sanctum-schema";
import fixture from "./fixtures/auth-me.json";
import expected from "./fixtures/auth-me.expected.json";
import schema from "../contracts/auth-me-response.schema.json";

vi.mock("server-only", () => ({}));

import { getAuthMe, UnauthenticatedError } from "@/server/auth/me";
import { GET } from "@/app/api/v1/auth/me/route";

const validate = addFormats(new Ajv2020({ strict: true, allErrors: true })).compile(schema);
const now = new Date("2026-01-02T03:04:05.987Z");
const secret = "synthetic-auth-me-token";
let directory: string;
let path: string;

function database<T>(action: (database: Database.Database) => T) {
  const connection = new Database(path, { fileMustExist: true });
  try { return action(connection); } finally { connection.close(); }
}

function activities() {
  return database((db) => ({
    token: db.prepare("SELECT last_used_at,updated_at FROM personal_access_tokens WHERE id = 101").get(),
    user: db.prepare("SELECT last_seen_at,updated_at FROM users WHERE id = 501").get(),
  }));
}

function request(authorization?: string) {
  return new Request("http://localhost:3000/api/v1/auth/me", {
    headers: authorization === undefined ? {} : { Authorization: authorization },
  });
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "ndolo-auth-me-"));
  path = join(directory, "auth.sqlite");
  vi.stubEnv("DB_CONNECTION", "sqlite");
  vi.stubEnv("DB_DATABASE", path);
  vi.stubEnv("DB_FOREIGN_KEYS", "true");
  vi.stubEnv("DB_URL", undefined);
  vi.stubEnv("APP_URL", "http://localhost:3000");
  vi.stubEnv("PUBLIC_STORAGE_URL", undefined);
  const db = new Database(path);
  try {
    db.exec("BEGIN");
    db.exec("CREATE TABLE professions (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE)");
    db.exec("INSERT INTO professions (id,name) VALUES (42,'Architecte')");
    for (const sql of [...publicFixture.schema, ...authSchema.schema, ...fixture.sqliteSchema, ...publicFixture.data, ...fixture.data]) db.exec(sql);
    db.prepare(`INSERT INTO personal_access_tokens
      (id,tokenable_type,tokenable_id,name,token,abilities,created_at)
      VALUES (101,?,501,'auth_token',?,'["*"]','2026-01-01 00:00:00')`)
      .run("Modules\\Core\\Models\\User", createHash("sha256").update(secret).digest("hex"));
    db.exec("COMMIT");
  } finally { db.close(); }
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(directory, { recursive: true, force: true });
});

describe("GET auth/me on isolated SQLite", () => {
  it("projects every loaded field and commits token/account activity together", async () => {
    const data = await getAuthMe(`101|${secret}`, now);
    expect(data).toEqual(expected);
    expect(validate({ success: true, data }), JSON.stringify(validate.errors)).toBe(true);
    expect(activities()).toEqual({
      token: { last_used_at: "2026-01-02 03:04:05.987000", updated_at: "2026-01-02 03:04:05.987000" },
      user: { last_seen_at: "2026-01-02 03:04:05.987000", updated_at: "2026-01-02 03:04:05.123456" },
    });
    expect(await getAuthMe(`101|${secret}`, now)).toEqual(data);
  });

  it("serves the full success schema over its HTTP handler without private fields", async () => {
    const response = await GET(request(`Bearer 101|${secret}`));
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(validate(body), JSON.stringify(validate.errors)).toBe(true);
    const json = JSON.stringify(body);
    for (const privateValue of [secret, "SYNTHETIC_PASSWORD", "SYNTHETIC_REMEMBER", "SYNTHETIC_OTP", "SYNTHETIC_PUSH", "syntheticsecret", "Bob Private"]) {
      expect(json).not.toContain(privateValue);
    }
    expect(body.data.profile).not.toHaveProperty("profileImage");
    expect(body.data.profile).not.toHaveProperty("personalityTraits");
  });

  it.each([undefined, "", "Basic abc", "Bearer", "Bearer 101|wrong", `Bearer 101|${secret}, Bearer duplicate`, "Bearer 999|unknown"])(
    "returns 401 without activity for invalid Authorization %s",
    async (authorization) => {
      const before = activities();
      const response = await GET(request(authorization));
      expect(response.status).toBe(401);
      expect(response.headers.get("WWW-Authenticate")).toBe("Bearer");
      expect(await response.json()).toEqual({ message: "Unauthenticated." });
      expect(activities()).toEqual(before);
    },
  );

  it("does not need storage to reject a missing credential", async () => {
    vi.stubEnv("DB_DATABASE", join(directory, "absent.sqlite"));
    expect((await GET(request())).status).toBe(401);
  });

  it("distinguishes unavailable storage from invalid credentials", async () => {
    vi.stubEnv("DB_DATABASE", join(directory, "absent.sqlite"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const response = await GET(request(`Bearer 101|${secret}`));
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ success: false, message: "Service temporarily unavailable" });
  });

  it("accepts an account without a profile and omits soft-deleted profiles", async () => {
    database((db) => db.prepare("UPDATE profiles SET deleted_at = '2026-01-01 00:00:00' WHERE user_id = 501").run());
    expect((await getAuthMe(`101|${secret}`, now)).profile).toBeNull();
    database((db) => db.prepare("DELETE FROM profiles WHERE user_id = 501").run());
    expect((await getAuthMe(`101|${secret}`, now)).profile).toBeNull();
  });

  it("returns null relationships, empty collections and source defaults", async () => {
    database((db) => db.exec(`DELETE FROM profile_photos; DELETE FROM interest_profile; DELETE FROM settings;
      UPDATE profiles SET denomination_id=NULL, profession_id=NULL, profile_location_id=NULL,
      bio=NULL, favorite_bible_verse=NULL, marital_status=NULL, marriage_intention=NULL,
      education_level=NULL, looking_for_gender=NULL, height=NULL, min_age_preference=NULL,
      max_age_preference=NULL, relationship_goals=NULL WHERE id=801;`));
    const data = await getAuthMe(`101|${secret}`, now);
    expect(data.profile).toMatchObject({ denomination: null, profession: null, location: null, locationDisplay: "Non sp\u00e9cifi\u00e9e", photos: [], photoCount: 0, interests: [], interestCount: 0 });
    expect(data.subscription_enabled).toBe(false);
    expect(data.available_payment_methods).toEqual(["stripe"]);
    expect(data.subscription_alternative_message).toBe("La version premium arrive tr\u00e8s bient\u00f4t ! Profitez de l'application gratuitement pour l'instant.");
    expect(validate({ success: true, data })).toBe(true);
  });

  it("uses related location, keeps inactive interests, and hides deleted denominations", async () => {
    database((db) => {
      db.exec("ALTER TABLE profiles ADD COLUMN interests TEXT");
      db.exec("ALTER TABLE profiles ADD COLUMN location_display TEXT");
      db.exec("UPDATE profiles SET interests='legacy-not-a-relation', location_display='Wrong legacy display' WHERE id=801");
      db.exec("UPDATE denominations SET is_active=0 WHERE id=30");
    });
    let data = await getAuthMe(`101|${secret}`, now);
    expect(data.profile!.interestCount).toBe(2);
    expect(data.profile!.locationDisplay).toBe("Douala, Littoral, Cameroon");
    expect(data.profile!.denomination).toEqual({ id: 30, name: "Communaute B" });
    database((db) => db.exec("UPDATE denominations SET deleted_at='2026-01-01 00:00:00' WHERE id=30"));
    data = await getAuthMe(`101|${secret}`, now);
    expect(data.profile!.denomination).toBeNull();
  });

  it.each(["null birth", "future birth", "bad date", "bad enum", "missing username", "duplicate profile", "missing settings", "bad media path", "unsafe public ID"])(
    "fails safely for %s without activity writes", async (failure) => {
      database((db) => {
        if (failure === "null birth") db.exec("UPDATE profiles SET date_of_birth=NULL WHERE id=801");
        if (failure === "future birth") db.exec("UPDATE profiles SET date_of_birth='2099-01-01' WHERE id=801");
        if (failure === "bad date") db.exec("UPDATE profiles SET date_of_birth='2026-02-30' WHERE id=801");
        if (failure === "bad enum") db.exec("UPDATE profiles SET faith_level='unknown' WHERE id=801");
        if (failure === "missing username") db.exec("UPDATE users SET username=NULL WHERE id=501");
        if (failure === "duplicate profile") db.exec("UPDATE profiles SET user_id=501 WHERE id=802");
        if (failure === "missing settings") db.exec("DROP TABLE settings");
        if (failure === "bad media path") db.exec("UPDATE profile_photos SET path='../private' WHERE id=9002");
        if (failure === "unsafe public ID") db.exec("UPDATE profiles SET id=9007199254740993 WHERE id=802; UPDATE profiles SET user_id=501 WHERE id=9007199254740993; UPDATE profiles SET user_id=NULL WHERE id=801");
      });
      const before = activities();
      vi.spyOn(console, "error").mockImplementation(() => {});
      expect((await GET(request(`Bearer 101|${secret}`))).status).toBe(503);
      expect(activities()).toEqual(before);
    },
  );

  it("rolls back the first activity write if the second write fails", async () => {
    database((db) => db.exec("CREATE TRIGGER fail_activity BEFORE UPDATE OF last_seen_at ON users BEGIN SELECT RAISE(ABORT, 'synthetic activity failure'); END"));
    const before = activities();
    await expect(getAuthMe(`101|${secret}`, now)).rejects.toThrow();
    expect(activities()).toEqual(before);
  });

  it("rejects revoked and expired tokens without activity", async () => {
    database((db) => db.exec("UPDATE personal_access_tokens SET expires_at='2025-01-01 00:00:00' WHERE id=101"));
    const before = activities();
    await expect(getAuthMe(`101|${secret}`, now)).rejects.toBeInstanceOf(UnauthenticatedError);
    expect(activities()).toEqual(before);
    database((db) => db.exec("DELETE FROM personal_access_tokens WHERE id=101"));
    expect((await GET(request(`Bearer 101|${secret}`))).status).toBe(401);
  });

  it("normalizes legacy enums and preserves PHP setting truthiness", async () => {
    database((db) => db.exec(`UPDATE profiles SET gender=' Femme ', marital_status='C\u00e9libataire', marriage_intention='Dans les 6 mois' WHERE id=801;
      UPDATE settings SET value='"false"' WHERE key='payment.stripe_enabled';
      UPDATE settings SET value='"0"' WHERE key='payment.paypal_enabled';`));
    const data = await getAuthMe(`101|${secret}`, now);
    expect(data.profile).toMatchObject({ gender: "female", maritalStatus: "single", marriageIntention: "within-6-months" });
    expect(data.available_payment_methods).toEqual(["stripe"]);
  });

  it("uses an explicitly configured media origin without fetching files", async () => {
    vi.stubEnv("PUBLIC_STORAGE_URL", "https://media.example.invalid/public");
    const data = await getAuthMe(`101|${secret}`, now);
    expect(data.profile!.photos[0].url).toBe("https://media.example.invalid/public/profile-photos/main.jpg");
  });

  it("does not replace an existing but empty address with the missing-location fallback", async () => {
    database((db) => db.exec("UPDATE profile_locations SET city='',state=NULL,country='0' WHERE id=51"));
    expect((await getAuthMe(`101|${secret}`, now)).profile!.locationDisplay).toBe("");
  });
});
