import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSqliteSessionFixture, sessionEmail, sessionPassword, sessionHash, sessionNow } from "./support/session-fixture";

vi.mock("server-only", () => ({}));

import { withWriteDatabase } from "@/server/database";
import { createMobileSession, refreshMobileSession, revokeAccessMobileSession, RefreshRateLimitError } from "@/server/auth/mobile-sessions";
import { UnauthenticatedError } from "@/server/auth/errors";
import { verifyDatabaseSanctumPersonalToken } from "@/server/auth/sanctum-database";
import { loginAccount, logoutCurrentToken } from "@/server/auth/sessions";
import { POST as refresh } from "@/app/api/v1/auth/refresh/route";

let directory: string;
let path: string;
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const familyId = (refreshToken: string) => refreshToken.split(".")[1];
const tokenId = (token: string) => token.split("|")[0];
const sqlTime = (date: Date) => date.toISOString().replace("T", " ").replace("Z", "000");

function database<T>(work: (db: Database.Database) => T): T {
  const db = new Database(path, { fileMustExist: true });
  db.pragma("foreign_keys = ON");
  try { return work(db); } finally { db.close(); }
}

function state() {
  return database((db) => ({
    families: db.prepare("SELECT * FROM auth_refresh_sessions ORDER BY id").all(),
    links: db.prepare("SELECT * FROM auth_session_access_tokens ORDER BY access_token_id").all(),
    tokens: db.prepare("SELECT * FROM personal_access_tokens ORDER BY id").all(),
  }));
}

const create = (now = sessionNow, owner = "501") => withWriteDatabase((db) => createMobileSession(db, owner, sessionHash, now));
const verify = (token: string, now = sessionNow) => verifyDatabaseSanctumPersonalToken(token, { now });
function request(refreshToken: unknown, bearer?: string) {
  return new Request("http://localhost/api/v1/auth/refresh", {
    method: "POST", headers: { "Content-Type": "application/json", ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) },
    body: JSON.stringify({ refreshToken }),
  });
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "ndolo-mobile-sessions-"));
  path = join(directory, "sessions.sqlite");
  createSqliteSessionFixture(path);
  vi.stubEnv("DB_CONNECTION", "sqlite");
  vi.stubEnv("DB_DATABASE", path);
  vi.stubEnv("DB_FOREIGN_KEYS", "true");
  vi.stubEnv("DB_URL", undefined);
  vi.stubEnv("APP_URL", "http://localhost:3000");
  vi.stubEnv("PUBLIC_STORAGE_URL", undefined);
  vi.stubEnv("SANCTUM_TOKEN_PREFIX", undefined);
  vi.stubEnv("AUTH_ACCESS_TTL_SECONDS", undefined);
  vi.stubEnv("AUTH_REFRESH_TTL_SECONDS", undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

describe("Mobile session lifecycle on real SQLite", () => {
  it("logs in with PHP credentials, persists only hashes and revokes every previous owner family/PAT", async () => {
    const old = await create();
    const independent = await create();
    database((db) => db.prepare("UPDATE users SET password=? WHERE id=702").run(sessionHash));
    const other = await create(sessionNow, "702");
    const result = await loginAccount({ email: sessionEmail, password: sessionPassword }, sessionNow);
    expect(result.refreshToken).toMatch(/^r1\.[0-9a-f-]{36}\.[0-9a-f]{64}$/);
    expect(result.token_type).toBe("Bearer");
    const stored = state();
    expect(stored.families).toContainEqual(expect.objectContaining({
      id: familyId(result.refreshToken), refresh_hash: digest(result.refreshToken), password_fingerprint: digest(sessionHash),
      expires_at: sqlTime(new Date(sessionNow.getTime() + 30 * 86400_000)), revoked_at: null,
    }));
    expect(stored.tokens).toContainEqual(expect.objectContaining({
      id: Number(tokenId(result.token)), name: "mobile_session", token: digest(result.token.split("|")[1]),
      expires_at: sqlTime(new Date(sessionNow.getTime() + 900_000)),
    }));
    const serialized = JSON.stringify(stored);
    for (const secret of [result.token, result.token.split("|")[1], result.refreshToken, sessionPassword, sessionHash]) expect(serialized).not.toContain(secret);
    for (const previous of [old, independent]) {
      expect(await verify(previous.token)).toBeNull();
      await expect(refreshMobileSession(previous.refreshToken, sessionNow)).rejects.toBeInstanceOf(UnauthenticatedError);
    }
    expect(await verify("101|synthetic-old-A")).toBeNull();
    expect(await verify("102|synthetic-old-B")).toBeNull();
    expect(await verify(other.token)).not.toBeNull();
    expect(await verify(result.token)).not.toBeNull();
    expect(stored.tokens).toContainEqual(expect.objectContaining({ id: 104, tokenable_type: "Unrelated\\Model" }));
  });

  it("serves body-only refresh at the root with stable echo and keeps all out-of-order sibling accesses valid", async () => {
    const now = new Date();
    const initial = await create(now);
    const responses = [];
    for (let i = 0; i < 3; i++) {
      const response = await refresh(request(initial.refreshToken));
      expect(response.status).toBe(200);
      expect(response.headers.get("Cache-Control")).toBe("private, no-store");
      const body = await response.json();
      expect(body).toEqual({ token: expect.any(String), refreshToken: initial.refreshToken, token_type: "Bearer" });
      responses.push(body);
    }
    expect(new Set(responses.map((body) => body.token)).size).toBe(3);
    for (const token of [responses[2].token, responses[0].token, initial.token, responses[1].token]) expect(await verify(token, new Date())).not.toBeNull();
  });

  it("never falls back to a valid Bearer for invalid body credentials but retains the empty-body legacy branch", async () => {
    const now = new Date();
    const initial = await create(now);
    const before = state();
    for (const value of ["", null, 42, "not-issued", `r1.${randomUUID()}.${"a".repeat(64)}`]) {
      const response = await refresh(request(value, initial.token));
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ message: "Unauthenticated." });
      expect(state()).toEqual(before);
    }
    const response = await refresh(new Request("http://localhost/api/v1/auth/refresh", {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${initial.token}` },
    }));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.data).toEqual({ token: expect.any(String), token_type: "Bearer" });
    expect(await verify(initial.token, now)).toBeNull();
    expect(await verify(body.data.token, now)).not.toBeNull();
    expect((await refresh(request(initial.refreshToken))).status).toBe(200);
  });

  it("logs out the entire family while preserving independent families and cross-owner/model linked rows", async () => {
    const initial = await create();
    const sibling = await refreshMobileSession(initial.refreshToken, sessionNow);
    const independent = await create();
    database((db) => {
      for (const id of [103, 104]) db.prepare("INSERT INTO auth_session_access_tokens VALUES (?,?,?)").run(id, familyId(initial.refreshToken), sqlTime(sessionNow));
    });
    const before = state();
    await expect(withWriteDatabase((db) => revokeAccessMobileSession(db, { tokenId: "103", userId: "702", abilities: ["*"] }, sessionNow))).rejects.toBeInstanceOf(UnauthenticatedError);
    expect(state()).toEqual(before);
    await logoutCurrentToken(sibling.token, sessionNow);
    for (const token of [initial.token, sibling.token]) expect(await verify(token)).toBeNull();
    await expect(refreshMobileSession(initial.refreshToken, sessionNow)).rejects.toBeInstanceOf(UnauthenticatedError);
    expect(await verify(independent.token)).not.toBeNull();
    expect(await verify("103|synthetic-other-owner")).not.toBeNull();
    expect(state().tokens).toContainEqual(expect.objectContaining({ id: 104 }));
    expect(state().families).toContainEqual(expect.objectContaining({ id: familyId(initial.refreshToken), revoked_at: sqlTime(sessionNow) }));
  });

  it("invalidates access and refresh when the persisted password fingerprint changes", async () => {
    const initial = await create();
    database((db) => db.prepare("UPDATE users SET password=? WHERE id=501").run(`${sessionHash}-changed`));
    const before = state();
    expect(await verify(initial.token)).toBeNull();
    await expect(refreshMobileSession(initial.refreshToken, sessionNow)).rejects.toBeInstanceOf(UnauthenticatedError);
    expect(state()).toEqual(before);
  });

  it("fails closed for revoked/deleted families and missing bridges instead of treating the marker as legacy", async () => {
    for (const damage of ["revoked", "deleted", "bridge"]) {
      const initial = await create(new Date());
      database((db) => {
        if (damage === "revoked") db.prepare("UPDATE auth_refresh_sessions SET revoked_at=? WHERE id=?").run(sqlTime(new Date()), familyId(initial.refreshToken));
        if (damage === "deleted") db.prepare("DELETE FROM auth_refresh_sessions WHERE id=?").run(familyId(initial.refreshToken));
        if (damage === "bridge") db.prepare("DELETE FROM auth_session_access_tokens WHERE access_token_id=?").run(tokenId(initial.token));
      });
      const before = state();
      expect(await verify(initial.token, new Date())).toBeNull();
      const response = await refresh(new Request("http://localhost/api/v1/auth/refresh", { method: "POST", headers: { Authorization: `Bearer ${initial.token}` } }));
      expect(response.status).toBe(401);
      if (damage !== "bridge") expect((await refresh(request(initial.refreshToken))).status).toBe(401);
      expect(state()).toEqual(before);
    }
  });

  it("does not escalate abilities and clips newly issued access expiry to the absolute family deadline", async () => {
    const initial = await create();
    const deadline = "2026-01-02 03:05:05.123456";
    database((db) => db.prepare("UPDATE auth_refresh_sessions SET abilities=?,expires_at=? WHERE id=?").run('["messages:read"]', deadline, familyId(initial.refreshToken)));
    expect(await verify(initial.token)).toBeNull();
    const next = await refreshMobileSession(initial.refreshToken, sessionNow);
    expect(await verify(next.token)).toMatchObject({ abilities: ["messages:read"] });
    expect(state().tokens).toContainEqual(expect.objectContaining({ id: Number(tokenId(next.token)), abilities: '["messages:read"]', expires_at: deadline }));
    expect(state().families).toContainEqual(expect.objectContaining({ id: familyId(initial.refreshToken), expires_at: deadline }));
  });

  it("refreshes an expired access, prunes only expired same-family PATs, and never extends family expiry", async () => {
    const initial = await create();
    const independent = await create();
    const sibling = await refreshMobileSession(initial.refreshToken, sessionNow);
    database((db) => {
      db.prepare("UPDATE personal_access_tokens SET expires_at=? WHERE id IN (?,?)").run("2025-01-01 00:00:00.000000", tokenId(initial.token), tokenId(independent.token));
    });
    expect(await verify(initial.token)).toBeNull();
    const deadline = sqlTime(new Date(sessionNow.getTime() + 30 * 86400_000));
    const next = await refreshMobileSession(initial.refreshToken, sessionNow);
    expect(await verify(next.token)).not.toBeNull();
    expect(await verify(sibling.token)).not.toBeNull();
    expect(state().tokens).not.toContainEqual(expect.objectContaining({ id: Number(tokenId(initial.token)) }));
    expect(state().tokens).toContainEqual(expect.objectContaining({ id: Number(tokenId(independent.token)) }));
    expect(state().tokens).toContainEqual(expect.objectContaining({ id: 103 }));
    expect(state().families).toContainEqual(expect.objectContaining({ id: familyId(initial.refreshToken), expires_at: deadline }));
    const before = state();
    await expect(refreshMobileSession(initial.refreshToken, new Date(sessionNow.getTime() + 30 * 86400_000 + 1))).rejects.toBeInstanceOf(UnauthenticatedError);
    expect(state()).toEqual(before);
  });

  it("rejects wrong and unissued refresh secrets without mutations and reports SQL outages as 503", async () => {
    const initial = await create(new Date());
    const before = state();
    for (const credential of [`r1.${familyId(initial.refreshToken)}.${"0".repeat(64)}`, `r1.${randomUUID()}.${"a".repeat(64)}`]) {
      expect((await refresh(request(credential))).status).toBe(401);
      expect(state()).toEqual(before);
    }
    database((db) => db.exec("ALTER TABLE auth_refresh_sessions RENAME TO hidden_refresh_sessions"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const response = await refresh(request(initial.refreshToken));
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ success: false, message: "Service temporarily unavailable" });
  });

  it("admits 30 refreshes per family/window, returns Retry-After, and resets only at the next window", async () => {
    const now = new Date();
    const initial = await create(now);
    const independent = await create(now);
    for (let i = 0; i < 30; i++) await refreshMobileSession(initial.refreshToken, now);
    const before = state();
    await expect(refreshMobileSession(initial.refreshToken, now)).rejects.toBeInstanceOf(RefreshRateLimitError);
    const response = await refresh(request(initial.refreshToken));
    expect(response.status).toBe(429);
    expect(Number(response.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(state()).toEqual(before);
    await refreshMobileSession(independent.refreshToken, now);
    await expect(refreshMobileSession(initial.refreshToken, new Date(now.getTime() - 1))).rejects.toBeInstanceOf(RefreshRateLimitError);
    await refreshMobileSession(initial.refreshToken, new Date(now.getTime() + 60_000));
    expect(state().families).toContainEqual(expect.objectContaining({ id: familyId(initial.refreshToken), refresh_attempts: 1 }));
  });

  it("validates configured TTLs transactionally and applies valid custom lifetimes", async () => {
    const initial = await create();
    for (const [access, refreshTtl] of [["", "900"], ["59", "900"], ["900", "899"], ["900", "7776001"], ["1e3", "2592000"]]) {
      vi.stubEnv("AUTH_ACCESS_TTL_SECONDS", access);
      vi.stubEnv("AUTH_REFRESH_TTL_SECONDS", refreshTtl);
      const before = state();
      await expect(withWriteDatabase(async (db) => {
        await revokeAccessMobileSession(db, { tokenId: tokenId(initial.token), userId: "501", abilities: ["*"] }, sessionNow);
        return createMobileSession(db, "501", sessionHash, sessionNow);
      })).rejects.toThrow("Invalid authentication configuration");
      await expect(refreshMobileSession(initial.refreshToken, sessionNow)).rejects.toThrow("Invalid authentication configuration");
      expect(state()).toEqual(before);
    }
    vi.stubEnv("AUTH_ACCESS_TTL_SECONDS", "60");
    vi.stubEnv("AUTH_REFRESH_TTL_SECONDS", "120");
    const next = await create();
    expect(state().tokens).toContainEqual(expect.objectContaining({ id: Number(tokenId(next.token)), expires_at: sqlTime(new Date(sessionNow.getTime() + 60_000)) }));
    expect(state().families).toContainEqual(expect.objectContaining({ id: familyId(next.refreshToken), expires_at: sqlTime(new Date(sessionNow.getTime() + 120_000)) }));
  });

  it("rolls back family, PAT and bridge insertion failures and preserves the old refresh credential", async () => {
    const initial = await create();
    for (const table of ["auth_refresh_sessions", "personal_access_tokens", "auth_session_access_tokens"]) {
      const before = state();
      database((db) => db.exec(`CREATE TRIGGER fail_mobile_insert BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'synthetic mobile failure'); END`));
      try {
        await expect(loginAccount({ email: sessionEmail, password: sessionPassword }, sessionNow)).rejects.toThrow();
        expect(state()).toEqual(before);
        if (table !== "auth_refresh_sessions") {
          await expect(refreshMobileSession(initial.refreshToken, sessionNow)).rejects.toThrow();
          expect(state()).toEqual(before);
        }
      } finally { database((db) => db.exec("DROP TRIGGER fail_mobile_insert")); }
      expect(await verify(initial.token)).not.toBeNull();
      expect((await refreshMobileSession(initial.refreshToken, sessionNow)).refreshToken).toBe(initial.refreshToken);
    }
  });
});
