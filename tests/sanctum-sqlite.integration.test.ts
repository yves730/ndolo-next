import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import authSchema from "./fixtures/sanctum-schema.json";

vi.mock("server-only", () => ({}));

import { verifySqliteSanctumPersonalToken } from "@/server/auth/sanctum-sqlite";

const now = new Date("2026-01-02T03:04:05.000Z");
const ownerType = "Modules\\Core\\Models\\User";
const secret = "synthetic-sqlite-token-A";
let directory: string;
let path: string;

function withDatabase<T>(run: (database: Database.Database) => T): T {
  const database = new Database(path, { fileMustExist: true });
  try {
    return run(database);
  } finally {
    database.close();
  }
}

function addToken(id: bigint, owner: bigint, plaintext: string, type = ownerType) {
  withDatabase((database) => database.prepare(`
    INSERT INTO personal_access_tokens
      (id, tokenable_type, tokenable_id, name, token, abilities, created_at)
    VALUES (?, ?, ?, 'auth_token', ?, '["*"]', '2026-01-01 00:00:00')
  `).run(id, type, owner, createHash("sha256").update(plaintext).digest("hex")));
}

function verify(credential = `101|${secret}`, expirationMinutes: number | null = null) {
  return verifySqliteSanctumPersonalToken(credential, { now, expirationMinutes });
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "ndolo-sanctum-sqlite-"));
  path = join(directory, "auth.sqlite");
  vi.stubEnv("DB_CONNECTION", "sqlite");
  vi.stubEnv("DB_DATABASE", path);
  vi.stubEnv("DB_FOREIGN_KEYS", "true");
  vi.stubEnv("DB_URL", undefined);
  const database = new Database(path);
  try {
    database.exec("BEGIN");
    database.exec(authSchema.schema.join(";\n"));
    database.prepare("INSERT INTO users (id,name,email,password,phone_verification_code,push_token) VALUES (501, 'Synthetic A', 'a@example.invalid', 'not-a-real-password-hash', 'not-a-real-otp', 'not-a-real-push-token'), (702, 'Synthetic B', 'b@example.invalid', 'not-a-real-password-hash', NULL, NULL)").run();
    database.exec("COMMIT");
  } finally {
    database.close();
  }
  addToken(BigInt(101), BigInt(501), secret);
  addToken(BigInt(102), BigInt(501), "synthetic-sqlite-token-B");
  addToken(BigInt(103), BigInt(702), "synthetic-sqlite-token-C");
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

describe("Sanctum verification on real isolated SQLite tables", () => {
  it("resolves an existing token and owner without leaking database or user attributes", () => {
    expect(verify()).toEqual({ tokenId: "101", userId: "501", abilities: ["*"] });
    expect(verify(secret)).toEqual(verify());
  });

  it("preserves large token and user IDs through SQLite bindings and projections", () => {
    const id = BigInt("9007199254740993");
    withDatabase((database) => database.prepare("INSERT INTO users (id,name,email,password) VALUES (?, 'Synthetic large ID', 'large@example.invalid', 'not-a-password')").run(id));
    addToken(id, id, "synthetic-large-id-token");
    expect(verify(`${id}|synthetic-large-id-token`)).toEqual({
      tokenId: id.toString(), userId: id.toString(), abilities: ["*"],
    });
  });

  it("canonicalizes leading zero IDs and rejects IDs outside SQLite integer range", () => {
    expect(verify(`000101|${secret}`)?.userId).toBe("501");
    expect(verify(`9223372036854775808|${secret}`)).toBeNull();
  });

  it.each(["101|wrong", "999|unknown", "invalid|secret", "101|x' OR 1=1 --"])("rejects %s without affecting other token rows", (credential) => {
    expect(verify(credential)).toBeNull();
    expect(verify("103|synthetic-sqlite-token-C")?.userId).toBe("702");
  });

  it("does not cache a token after it is revoked by its owner backend", () => {
    expect(verify()).not.toBeNull();
    withDatabase((database) => database.prepare("DELETE FROM personal_access_tokens WHERE id = ?").run(101));
    expect(verify()).toBeNull();
    expect(verify("102|synthetic-sqlite-token-B")?.userId).toBe("501");
    expect(verify("103|synthetic-sqlite-token-C")?.userId).toBe("702");
  });

  it("rejects a token with an absent owner", () => {
    withDatabase((database) => database.prepare("DELETE FROM users WHERE id = ?").run(501));
    expect(verify()).toBeNull();
    expect(verify("103|synthetic-sqlite-token-C")?.userId).toBe("702");
  });

  it("does not resolve an unrelated owner type to a user with the same ID", () => {
    addToken(BigInt(104), BigInt(501), "synthetic-other-model-token", "App\\Models\\User");
    expect(verify("104|synthetic-other-model-token")).toBeNull();
  });

  it.each([
    ["2026-01-02 03:04:06", true],
    ["2026-01-02 03:04:05", true],
    ["2026-01-02 03:04:04", false],
    ["invalid", false],
  ] as const)("enforces the persisted expiry %s", (expiry, valid) => {
    withDatabase((database) => database.prepare("UPDATE personal_access_tokens SET expires_at = ? WHERE id = 101").run(expiry));
    expect(verify() !== null).toBe(valid);
  });

  it("applies global expiration in addition to persisted per-token expiry", () => {
    expect(verify(undefined, 60)).toBeNull();
    withDatabase((database) => database.prepare("UPDATE personal_access_tokens SET created_at = '2026-01-02 03:03:05.000001' WHERE id = 101").run());
    expect(verify(undefined, 1)).not.toBeNull();
  });

  it.each([null, "[]", '["messages:read"]'])("loads abilities without requiring wildcard authentication (%s)", (abilities) => {
    withDatabase((database) => database.prepare("UPDATE personal_access_tokens SET abilities = ? WHERE id = 101").run(abilities));
    expect(verify()).toEqual({ tokenId: "101", userId: "501", abilities: abilities === null ? [] : JSON.parse(abilities) });
  });

  it.each(["bad-json", "{}", '[42]'])("rejects invalid persisted abilities", (abilities) => {
    withDatabase((database) => database.prepare("UPDATE personal_access_tokens SET abilities = ? WHERE id = 101").run(abilities));
    expect(verify()).toBeNull();
  });

  it("does not update token/user activity as a side effect of verification", () => {
    expect(verify()).not.toBeNull();
    expect(withDatabase((database) => database.prepare("SELECT last_used_at, updated_at FROM personal_access_tokens WHERE id = 101").get())).toEqual({ last_used_at: null, updated_at: null });
    expect(withDatabase((database) => database.prepare("SELECT last_seen_at FROM users WHERE id = 501").get())).toEqual({ last_seen_at: null });
  });

  it("rejects malformed stored hashes without exposing them", () => {
    withDatabase((database) => database.prepare("UPDATE personal_access_tokens SET token = 'malformed' WHERE id = 101").run());
    expect(verify()).toBeNull();
  });

  it("surfaces an incompatible storage type separately from invalid credentials", () => {
    withDatabase((database) => database.prepare("UPDATE personal_access_tokens SET abilities = ? WHERE id = 101").run(Buffer.from("[]")));
    expect(() => verify()).toThrow("Incompatible Sanctum token storage");
  });

  it.each(["users", "personal_access_tokens"])("surfaces missing %s tables as storage failures", (table) => {
    withDatabase((database) => database.exec(`DROP TABLE ${table}`));
    expect(() => verify()).toThrow();
  });

  it("never creates an absent authentication database", () => {
    const missing = join(directory, "absent.sqlite");
    vi.stubEnv("DB_DATABASE", missing);
    expect(() => verify()).toThrow();
    expect(existsSync(missing)).toBe(false);
  });
});
