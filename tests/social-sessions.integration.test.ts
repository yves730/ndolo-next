import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSqliteSessionFixture, sessionHash, sessionNow } from "./support/session-fixture";

vi.mock("server-only", () => ({}));

import { withWriteDatabase } from "@/server/database";
import { createMobileSession, refreshMobileSession } from "@/server/auth/mobile-sessions";
import { UnauthenticatedError } from "@/server/auth/errors";
import { verifyDatabaseSanctumPersonalToken } from "@/server/auth/sanctum-database";
import { logoutCurrentToken } from "@/server/auth/sessions";
import { refreshCurrentToken } from "@/server/auth/refresh";
import { sqlAuthTime } from "@/server/auth/time";

let directory: string;
let path: string;
let identityId: string;
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const familyId = (refreshToken: string) => refreshToken.split(".")[1];

function database<T>(work: (db: Database.Database) => T): T {
  const db = new Database(path, { fileMustExist: true });
  db.pragma("foreign_keys = ON");
  try { return work(db); } finally { db.close(); }
}
function state() {
  return database((db) => Object.fromEntries(["auth_refresh_sessions", "auth_session_access_tokens", "personal_access_tokens"]
    .map((table) => [table, db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all()])));
}
const create = (password = "", id = identityId) => withWriteDatabase((db) => createMobileSession(db, "501", password, sessionNow, id));
const verify = (token: string) => verifyDatabaseSanctumPersonalToken(token, { now: sessionNow });

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "ndolo-social-sessions-"));
  path = join(directory, "sessions.sqlite");
  createSqliteSessionFixture(path);
  identityId = randomUUID();
  database((db) => {
    db.prepare("UPDATE users SET password='' WHERE id=501").run();
    db.prepare("INSERT INTO auth_social_identities (id,provider,subject,user_id,created_at) VALUES (?,'google','synthetic-subject',501,?)")
      .run(identityId, sqlAuthTime(sessionNow));
  });
  for (const [key, value] of Object.entries({ DB_CONNECTION: "sqlite", DB_DATABASE: path, DB_FOREIGN_KEYS: "true", APP_URL: "http://localhost:3000" })) vi.stubEnv(key, value);
  for (const key of ["DB_URL", "SANCTUM_TOKEN_PREFIX", "AUTH_ACCESS_TTL_SECONDS", "AUTH_REFRESH_TTL_SECONDS"]) vi.stubEnv(key, undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

describe("social mobile session families on isolated SQLite", () => {
  it("persists social ownership and the empty password fingerprint, refreshes and logs out all siblings", async () => {
    const initial = await create();
    expect(state().auth_refresh_sessions).toContainEqual(expect.objectContaining({
      id: familyId(initial.refreshToken), auth_method: "social", social_identity_id: identityId,
      password_fingerprint: digest(""), refresh_hash: digest(initial.refreshToken),
    }));
    expect(await verify(initial.token)).toMatchObject({ userId: "501" });
    const sibling = await refreshMobileSession(initial.refreshToken, sessionNow);
    expect(sibling.refreshToken).toBe(initial.refreshToken);
    expect(await verify(sibling.token)).not.toBeNull();
    expect(await verify(initial.token)).not.toBeNull();
    await logoutCurrentToken(sibling.token, sessionNow);
    expect(await verify(initial.token)).toBeNull();
    expect(await verify(sibling.token)).toBeNull();
    await expect(refreshMobileSession(initial.refreshToken, sessionNow)).rejects.toBeInstanceOf(UnauthenticatedError);
    expect(database((db) => db.prepare("SELECT id FROM auth_social_identities").all())).toEqual([{ id: identityId }]);
  });

  it("retains social mode and identity across the legacy Bearer access rotation", async () => {
    const initial = await create();
    const rotated = await refreshCurrentToken(initial.token, sessionNow);
    expect(await verify(initial.token)).toBeNull();
    expect(await verify(rotated.token)).not.toBeNull();
    expect((await refreshMobileSession(initial.refreshToken, sessionNow)).refreshToken).toBe(initial.refreshToken);
    expect(state().auth_refresh_sessions).toContainEqual(expect.objectContaining({ auth_method: "social", social_identity_id: identityId }));
  });

  it.each(["", sessionHash])("invalidates social access and refresh after password fingerprint changes from %j", async (password) => {
    database((db) => db.prepare("UPDATE users SET password=? WHERE id=501").run(password));
    const initial = await create(password);
    database((db) => db.prepare("UPDATE users SET password=? WHERE id=501").run(`${password}-changed`));
    const before = state();
    expect(await verify(initial.token)).toBeNull();
    await expect(refreshMobileSession(initial.refreshToken, sessionNow)).rejects.toBeInstanceOf(UnauthenticatedError);
    expect(state()).toEqual(before);
  });

  it.each(["missing id", "missing identity", "wrong owner", "unknown mode", "malformed id"])("fails closed without password fallback for %s", async (damage) => {
    database((db) => db.prepare("UPDATE users SET password=? WHERE id=501").run(sessionHash));
    const initial = await create(sessionHash);
    database((db) => {
      if (damage === "missing id") db.prepare("UPDATE auth_refresh_sessions SET social_identity_id=NULL").run();
      if (damage === "wrong owner") db.prepare("UPDATE auth_social_identities SET user_id=702 WHERE id=?").run(identityId);
      if (damage === "unknown mode") db.prepare("UPDATE auth_refresh_sessions SET auth_method='unknown'").run();
      if (damage === "malformed id") {
        db.pragma("foreign_keys = OFF");
        db.prepare("UPDATE auth_refresh_sessions SET social_identity_id='not-a-uuid'").run();
      }
      if (damage === "missing identity") {
        db.pragma("foreign_keys = OFF");
        db.prepare("DELETE FROM auth_social_identities WHERE id=?").run(identityId);
      }
    });
    const before = state();
    expect(await verify(initial.token)).toBeNull();
    await expect(refreshMobileSession(initial.refreshToken, sessionNow)).rejects.toBeInstanceOf(UnauthenticatedError);
    expect(state()).toEqual(before);
  });

  it("cascades identity deletion through families and bridges without accepting orphan managed PATs", async () => {
    const initial = await create();
    database((db) => db.prepare("DELETE FROM auth_social_identities WHERE id=?").run(identityId));
    expect(state().auth_refresh_sessions).toEqual([]);
    expect(state().auth_session_access_tokens).toEqual([]);
    expect(await verify(initial.token)).toBeNull();
    await expect(refreshMobileSession(initial.refreshToken, sessionNow)).rejects.toBeInstanceOf(UnauthenticatedError);
  });

  it.each(["missing", "wrong owner", "empty", "malformed"])("does not create a social family for %s identity", async (damage) => {
    if (damage === "wrong owner") database((db) => db.prepare("UPDATE auth_social_identities SET user_id=702").run());
    const id = damage === "missing" ? randomUUID() : damage === "empty" ? "" : damage === "malformed" ? "not-a-uuid" : identityId;
    const before = state();
    await expect(create("", id)).rejects.toBeInstanceOf(UnauthenticatedError);
    expect(state()).toEqual(before);
  });

  it("preserves password-mode nonempty validation and explicit storage defaults", async () => {
    await expect(withWriteDatabase((db) => createMobileSession(db, "501", "", sessionNow))).rejects.toBeInstanceOf(UnauthenticatedError);
    database((db) => db.prepare("UPDATE users SET password=? WHERE id=501").run(sessionHash));
    const initial = await withWriteDatabase((db) => createMobileSession(db, "501", sessionHash, sessionNow));
    expect(state().auth_refresh_sessions).toContainEqual(expect.objectContaining({ auth_method: "password", social_identity_id: null }));
    expect(await verify(initial.token)).not.toBeNull();
    database((db) => db.prepare("UPDATE users SET password='' WHERE id=501").run());
    expect(await verify(initial.token)).toBeNull();
    await expect(refreshMobileSession(initial.refreshToken, sessionNow)).rejects.toBeInstanceOf(UnauthenticatedError);
  });

  it.each(["501", "702"])("rejects password-mode families with an unexpected identity owned by %s", async (owner) => {
    database((db) => {
      db.prepare("UPDATE users SET password=? WHERE id=501").run(sessionHash);
      db.prepare("UPDATE auth_social_identities SET user_id=? WHERE id=?").run(owner, identityId);
    });
    const initial = await withWriteDatabase((db) => createMobileSession(db, "501", sessionHash, sessionNow));
    database((db) => db.prepare("UPDATE auth_refresh_sessions SET social_identity_id=? WHERE id=?")
      .run(identityId, familyId(initial.refreshToken)));
    const before = state();
    expect(await verify(initial.token)).toBeNull();
    await expect(refreshMobileSession(initial.refreshToken, sessionNow)).rejects.toBeInstanceOf(UnauthenticatedError);
    await expect(refreshCurrentToken(initial.token, sessionNow)).rejects.toBeInstanceOf(UnauthenticatedError);
    expect(state()).toEqual(before);
  });

  it("enforces unique subject/provider, user/provider and nonce hashes with case-sensitive subjects", () => {
    database((db) => {
      const insert = db.prepare("INSERT INTO auth_social_identities (id,provider,subject,user_id,created_at) VALUES (?,?,?,?,?)");
      expect(() => insert.run(randomUUID(), "google", "synthetic-subject", 702, sqlAuthTime(sessionNow))).toThrow();
      expect(() => insert.run(randomUUID(), "google", "another-subject", 501, sqlAuthTime(sessionNow))).toThrow();
      insert.run(randomUUID(), "google", "SYNTHETIC-SUBJECT", 702, sqlAuthTime(sessionNow));
      insert.run(randomUUID(), "apple", "synthetic-subject", 501, sqlAuthTime(sessionNow));
      const challenge = db.prepare("INSERT INTO auth_social_challenges (id,provider,nonce_hash,expires_at,created_at) VALUES (?,'google',?,?,?)");
      challenge.run(randomUUID(), digest("nonce"), sqlAuthTime(sessionNow), sqlAuthTime(sessionNow));
      expect(() => challenge.run(randomUUID(), digest("nonce"), sqlAuthTime(sessionNow), sqlAuthTime(sessionNow))).toThrow();
    });
  });
});
