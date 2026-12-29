import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import meSchema from "../contracts/auth-me-response.schema.json";
import profileSchema from "../contracts/profile-response.schema.json";
import openapi from "../contracts/openapi.json";
import expected from "./fixtures/auth-me.expected.json";
import { createSqliteSessionFixture, sessionEmail, sessionPassword, sessionNow } from "./support/session-fixture";
import { apiValidator } from "./support/api-validator.mjs";

vi.mock("server-only", () => ({}));

import { getOwnProfile, ProfileNotConfiguredError } from "@/server/profile";
import { getAuthMe, UnauthenticatedError } from "@/server/auth/me";
import { refreshCurrentToken } from "@/server/auth/refresh";
import { loginAccount, logoutCurrentToken } from "@/server/auth/sessions";
import { GET as profile } from "@/app/api/v1/profile/route";
import { POST as refresh } from "@/app/api/v1/auth/refresh/route";

const ajv = addFormats(new Ajv2020({ strict: true, allErrors: true })).addSchema(meSchema, "auth-me-response.schema.json");
const validateProfile = ajv.compile(profileSchema);
const validateMe = ajv.getSchema(meSchema.$id)!;
const validateRefresh = apiValidator(openapi.paths["/api/v1/auth/refresh"].post.responses["200"].content["application/json"].schema);
let directory: string;
let path: string;

function database<T>(run: (database: Database.Database) => T) {
  const db = new Database(path, { fileMustExist: true });
  try { return run(db); } finally { db.close(); }
}

function tokens() {
  return database((db) => db.prepare("SELECT * FROM personal_access_tokens ORDER BY id").all()) as Record<string, unknown>[];
}

function activities() {
  return database((db) => ({
    token: db.prepare("SELECT last_used_at,updated_at FROM personal_access_tokens WHERE id=101").get(),
    user: db.prepare("SELECT last_seen_at,updated_at FROM users WHERE id=501").get(),
  }));
}

function request(token?: string, method = "GET", body?: string) {
  return new Request("http://localhost/api/v1/profile?profile_id=802&user_id=702", {
    method, headers: token ? { Authorization: `Bearer ${token}`, "Content-Type": "application/json" } : { "Content-Type": "application/json" }, body,
  });
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "ndolo-restore-"));
  path = join(directory, "session.sqlite");
  createSqliteSessionFixture(path);
  vi.stubEnv("DB_CONNECTION", "sqlite");
  vi.stubEnv("DB_DATABASE", path);
  vi.stubEnv("DB_FOREIGN_KEYS", "true");
  vi.stubEnv("DB_URL", undefined);
  vi.stubEnv("APP_URL", "http://localhost:3000");
  vi.stubEnv("PUBLIC_STORAGE_URL", undefined);
  vi.stubEnv("SANCTUM_TOKEN_PREFIX", undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

describe("Own profile and Bearer session restoration on SQLite", () => {
  it("returns the direct profile envelope with mainPhoto, not the account/settings envelope", async () => {
    const data = await getOwnProfile("101|synthetic-old-A", sessionNow);
    expect(data).toEqual({ ...expected.profile, profileImage: "http://localhost:3000/profile-photos/main.jpg", personalityTraits: [] });
    expect(validateProfile({ success: true, data }), JSON.stringify(validateProfile.errors)).toBe(true);
    expect(validateMe({ success: true, data: { ...expected, profile: data } })).toBe(false);
    const me = await getAuthMe("101|synthetic-old-A", sessionNow);
    expect(me.profile).not.toHaveProperty("profileImage");
    expect(validateMe({ success: true, data: me })).toBe(true);
  });

  it("supports independent requests with the stored access token and ignores another owner's query IDs", async () => {
    const loggedIn = await loginAccount({ email: sessionEmail, password: sessionPassword }, new Date());
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await profile(request(loggedIn.token));
      const body = await response.json();
      expect(response.status).toBe(200);
      expect(response.headers.get("Cache-Control")).toBe("private, no-store");
      expect(validateProfile(body)).toBe(true);
      expect(body.data.id).toBe(801);
      expect(JSON.stringify(body)).not.toContain("Bob Private");
      expect(body).not.toHaveProperty("user");
    }
  });

  it("does not depend on account DTO fields or settings to restore a profile", async () => {
    database((db) => db.exec("UPDATE users SET username=NULL WHERE id=501; DROP TABLE settings"));
    expect((await profile(request("101|synthetic-old-A"))).status).toBe(200);
    await expect(getAuthMe("101|synthetic-old-A", sessionNow)).rejects.toThrow();
  });

  it("preserves legacy application-root profileImage separately from public-storage photo URLs", async () => {
    vi.stubEnv("PUBLIC_STORAGE_URL", "https://media.example.invalid/public");
    const data = await getOwnProfile("101|synthetic-old-A", sessionNow);
    expect(data.profileImage).toBe("http://localhost:3000/profile-photos/main.jpg");
    expect(data.photos[0].url).toBe("https://media.example.invalid/public/profile-photos/main.jpg");
    database((db) => db.exec("UPDATE profile_photos SET is_main=0"));
    expect((await getOwnProfile("101|synthetic-old-A", sessionNow)).profileImage).toBeNull();
  });

  it("selects an actual main photo instead of falling back to the first ordinary photo", async () => {
    database((db) => db.exec("UPDATE profile_photos SET is_main=CASE WHEN id=9001 THEN 1 ELSE 0 END"));
    const data = await getOwnProfile("101|synthetic-old-A", sessionNow);
    expect(data.photos[0].id).toBe(9002);
    expect(data.profileImage).toBe("http://localhost:3000/profile-photos/second.jpg");
  });

  it.each(["missing", "soft deleted"])("keeps the no-profile 404 for %s without activity writes or automatic creation", async (kind) => {
    database((db) => db.exec(kind === "missing"
      ? "UPDATE profiles SET user_id=NULL WHERE id=801"
      : "UPDATE profiles SET deleted_at='2026-01-01 00:00:00' WHERE id=801"));
    const before = activities();
    const response = await profile(request("101|synthetic-old-A"));
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ success: false, message: "Profil non configur\u00e9" });
    expect(activities()).toEqual(before);
    await expect(getOwnProfile("101|synthetic-old-A", sessionNow)).rejects.toBeInstanceOf(ProfileNotConfiguredError);
    expect((await getAuthMe("101|synthetic-old-A", sessionNow)).profile).toBeNull();
  });

  it.each([undefined, "101|wrong", "999|unknown"])("returns 401 for unusable stored credentials (%s)", async (token) => {
    expect((await profile(request(token))).status).toBe(401);
  });

  it("does not mask a storage outage as an empty or missing profile", async () => {
    vi.stubEnv("DB_DATABASE", join(directory, "absent.sqlite"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const response = await profile(request("101|synthetic-old-A"));
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ success: false, message: "Service temporarily unavailable" });
  });
});

describe("Authenticated current-token rotation on SQLite", () => {
  it("replaces only the current token and returns the nested legacy contract", async () => {
    const before = tokens();
    const response = await refresh(request("101|synthetic-old-A", "POST", '{}'));
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(validateRefresh(body), JSON.stringify(validateRefresh.errors)).toBe(true);
    expect(body).not.toHaveProperty("token");
    expect(body.data).not.toHaveProperty("refreshToken");
    const after = tokens();
    expect(after).toHaveLength(before.length);
    for (const untouched of before.filter((row) => row.id !== 101)) expect(after).toContainEqual(untouched);
    expect((await profile(request("101|synthetic-old-A"))).status).toBe(401);
    expect((await profile(request(body.data.token))).status).toBe(200);
    await logoutCurrentToken(body.data.token, sessionNow);
    await expect(getOwnProfile(body.data.token, sessionNow)).rejects.toBeInstanceOf(UnauthenticatedError);
  });

  it("preserves limited capabilities and absolute expiration instead of escalating or extending", async () => {
    database((db) => db.exec("UPDATE personal_access_tokens SET abilities='[\"messages:read\"]',expires_at='2030-01-02 03:04:05.123456' WHERE id=101"));
    const result = await refreshCurrentToken("101|synthetic-old-A", sessionNow);
    const [id] = result.token.split("|");
    const policy = database((db) => db.prepare("SELECT abilities,expires_at,created_at FROM personal_access_tokens WHERE id=?").get(id));
    expect(policy).toEqual({ abilities: '["messages:read"]', expires_at: "2030-01-02 03:04:05.123456", created_at: "2026-01-02 03:04:05.987000" });
  });

  it("does not require profile/settings data to rotate a valid credential", async () => {
    database((db) => db.exec("UPDATE users SET username=NULL WHERE id=501; UPDATE profiles SET date_of_birth=NULL WHERE id=801; DROP TABLE settings"));
    const result = await refreshCurrentToken("101|synthetic-old-A", sessionNow);
    expect(result.token).toContain("|");
    await logoutCurrentToken(result.token, sessionNow);
  });

  it("never treats an unissued refreshToken body as authentication", async () => {
    const before = tokens();
    const response = await refresh(request(undefined, "POST", '{"refreshToken":"101|synthetic-old-A"}'));
    expect(response.status).toBe(401);
    expect(tokens()).toEqual(before);
  });

  it.each(["expired", "revoked", "wrong", "other model"])("does not revive or rotate %s credentials", async (kind) => {
    if (kind === "expired") database((db) => db.exec("UPDATE personal_access_tokens SET expires_at='2025-01-01 00:00:00' WHERE id=101"));
    if (kind === "revoked") database((db) => db.exec("DELETE FROM personal_access_tokens WHERE id=101"));
    const before = tokens();
    const credential = kind === "other model" ? "104|synthetic-other-model" : kind === "wrong" ? "101|wrong" : "101|synthetic-old-A";
    expect((await refresh(request(credential, "POST"))).status).toBe(401);
    expect(tokens()).toEqual(before);
  });

  it.each(["insert failure", "invalid prefix"])("rolls back current-token deletion on %s", async (kind) => {
    if (kind === "insert failure") database((db) => db.exec("CREATE TRIGGER fail_refresh BEFORE INSERT ON personal_access_tokens BEGIN SELECT RAISE(ABORT,'synthetic rotation failure'); END"));
    else vi.stubEnv("SANCTUM_TOKEN_PREFIX", "invalid prefix");
    const before = tokens();
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await refresh(request("101|synthetic-old-A", "POST"))).status).toBe(503);
    expect(tokens()).toEqual(before);
    expect((await profile(request("101|synthetic-old-A"))).status).toBe(200);
  });
});
