import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/server/database", () => ({ withReadDatabase: vi.fn() }));

import { withReadDatabase, type ReadDatabase } from "@/server/database";
import { verifyDatabaseSanctumPersonalToken } from "@/server/auth/sanctum-database";

import {
  getSanctumTokenLookup,
  tokenCan,
  verifySanctumPersonalToken,
  type SanctumTokenRecord,
  type SanctumTokenRepository,
} from "@/server/auth/sanctum";

const plaintext = "synthetic-only-personal-token";
const credential = `101|${plaintext}`;
const now = new Date("2026-01-02T03:04:05.000Z");
let record: SanctumTokenRecord;
let repository: SanctumTokenRepository;

beforeEach(() => {
  record = {
    id: "101",
    tokenable_type: "Modules\\Core\\Models\\User",
    tokenable_id: "501",
    name: "auth_token",
    token: createHash("sha256").update(plaintext).digest("hex"),
    abilities: '["*"]',
    created_at: "2026-01-01 00:00:00",
    expires_at: null,
  };
  repository = {
    findById: vi.fn((id) => id === record.id ? record : null),
    findByHash: vi.fn((hash) => hash === record.token ? record : null),
    hasUser: vi.fn((id) => id === "501"),
  };
});

describe.each(["sqlite", "mysql"] as const)("async Sanctum adapter (%s), synthetic records only", (dialect) => {
  let all: ReturnType<typeof vi.fn<ReadDatabase["all"]>>;

  beforeEach(() => {
    all = vi.fn<ReadDatabase["all"]>();
    all.mockResolvedValueOnce([record]).mockResolvedValueOnce([{ present: 1 }]);
    vi.mocked(withReadDatabase).mockImplementation((read) => read({ dialect, all: all as ReadDatabase["all"] }));
  });

  it("matches the synchronous identity using explicit projections and exact bound IDs", async () => {
    expect(await verifyDatabaseSanctumPersonalToken(credential, { now })).toEqual(verify());
    expect(all).toHaveBeenNthCalledWith(1, expect.stringContaining("CAST(id AS CHAR) AS id"), [
      dialect === "sqlite" ? BigInt(101) : "101",
    ]);
    expect(all.mock.calls[0][0]).toContain("CAST(tokenable_id AS CHAR) AS tokenable_id");
    expect(all.mock.calls[0][0]).not.toMatch(/SELECT\s+\*|password|phone_verification_code/i);
    expect(all).toHaveBeenNthCalledWith(2, "SELECT 1 AS present FROM users WHERE id = ? LIMIT 1", [
      dialect === "sqlite" ? BigInt(501) : "501",
    ]);
  });

  it("shares bare-token hash lookup and leading-zero parsing", async () => {
    expect(await verifyDatabaseSanctumPersonalToken(plaintext, { now })).toEqual(verify());
    expect(all).toHaveBeenNthCalledWith(1, expect.stringContaining("WHERE token = ?"), [record.token]);
    all.mockResolvedValueOnce([record]).mockResolvedValueOnce([{ present: 1 }]);
    expect(await verifyDatabaseSanctumPersonalToken(`000101|${plaintext}`, { now })).toEqual(verify());
  });

  it("rejects malformed credentials before opening a database", async () => {
    vi.mocked(withReadDatabase).mockClear();
    expect(await verifyDatabaseSanctumPersonalToken("101|0", { now })).toBeNull();
    expect(withReadDatabase).not.toHaveBeenCalled();
    expect(all).not.toHaveBeenCalled();
  });

  it("preserves the dialect maximum token and owner IDs", async () => {
    const id = dialect === "sqlite" ? "9223372036854775807" : "18446744073709551615";
    record.id = id;
    record.tokenable_id = id;
    expect(await verifyDatabaseSanctumPersonalToken(`${id}|${plaintext}`, { now })).toEqual({
      tokenId: id, userId: id, abilities: ["*"],
    });
    expect(all.mock.calls[0][1]).toEqual([dialect === "sqlite" ? BigInt(id) : id]);
    expect(all.mock.calls[1][1]).toEqual([dialect === "sqlite" ? BigInt(id) : id]);
  });

  it("rejects token lookup IDs above the dialect maximum without querying", async () => {
    const id = dialect === "sqlite" ? "9223372036854775808" : "18446744073709551616";
    expect(await verifyDatabaseSanctumPersonalToken(`${id}|${plaintext}`, { now })).toBeNull();
    expect(all).not.toHaveBeenCalled();
  });

  it("rejects an out-of-range owner without querying users", async () => {
    record.tokenable_id = dialect === "sqlite" ? "9223372036854775808" : "18446744073709551616";
    expect(await verifyDatabaseSanctumPersonalToken(credential, { now })).toBeNull();
    expect(all).toHaveBeenCalledTimes(1);
  });

  it("does not fetch an owner from an unknown polymorphic namespace", async () => {
    record.tokenable_type = "App\\Models\\User";
    expect(await verifyDatabaseSanctumPersonalToken(credential, { now })).toBeNull();
    expect(all).toHaveBeenCalledTimes(1);
  });

  it.each(["hash", "expiry", "abilities", "id", "owner"])("retains core rejection of invalid %s", async (field) => {
    if (field === "hash") record.token = "a".repeat(64);
    if (field === "expiry") record.expires_at = "2026-01-01 00:00:00";
    if (field === "abilities") record.abilities = '["read",42]';
    if (field === "id") record.id = "102";
    if (field === "owner") record.tokenable_id = "-1";
    expect(await verifyDatabaseSanctumPersonalToken(credential, { now })).toBeNull();
  });

  it("rejects missing tokens and orphaned owners", async () => {
    all.mockReset().mockResolvedValueOnce([]);
    expect(await verifyDatabaseSanctumPersonalToken(credential, { now })).toBeNull();
    expect(all).toHaveBeenCalledTimes(1);
    all.mockResolvedValueOnce([record]).mockResolvedValueOnce([]);
    expect(await verifyDatabaseSanctumPersonalToken(credential, { now })).toBeNull();
  });

  it.each(["id", "tokenable_id", "name", "token", "abilities", "created_at", "expires_at"])(
    "reports incompatible storage shapes for %s",
    async (field) => {
      all.mockReset().mockResolvedValueOnce([{ ...record, [field]: 42 }]);
      await expect(verifyDatabaseSanctumPersonalToken(credential, { now })).rejects.toThrow("Incompatible Sanctum token storage");
      expect(all).toHaveBeenCalledTimes(1);
    },
  );

  it.each([1, 2])("propagates SQL failure on query %s", async (query) => {
    all.mockReset();
    if (query === 2) all.mockResolvedValueOnce([record]);
    all.mockRejectedValueOnce(new Error("synthetic SQL failure"));
    await expect(verifyDatabaseSanctumPersonalToken(credential, { now })).rejects.toThrow("synthetic SQL failure");
  });
});

function verify(value = credential, expirationMinutes: number | null = null) {
  return verifySanctumPersonalToken(value, repository, { now, expirationMinutes });
}

describe("Sanctum personal-token interoperability, synthetic records only", () => {
  it("shares canonical ID and bare-token lookup parsing with database adapters", () => {
    expect(getSanctumTokenLookup(`000101|${plaintext}`)).toEqual({ tokenId: "101", hash: record.token });
    expect(getSanctumTokenLookup(plaintext)).toEqual({ tokenId: null, hash: record.token });
    const secret = "synthetic-prefix|synthetic-secret";
    expect(getSanctumTokenLookup(`101|${secret}`)).toEqual({
      tokenId: "101",
      hash: createHash("sha256").update(secret).digest("hex"),
    });
  });

  it.each(["", "0", "101|", "101|0", "bad|secret", "|secret", "-101|secret", "101\n|secret"])(
    "does not produce a lookup for malformed credentials (%s)",
    (value) => expect(getSanctumTokenLookup(value)).toBeNull(),
  );

  it("keeps token and user identities separate and never returns credential/hash", () => {
    expect(verify()).toEqual({ tokenId: "101", userId: "501", abilities: ["*"] });
    expect(repository.findById).toHaveBeenCalledWith("101");
    expect(repository.findByHash).not.toHaveBeenCalled();
  });

  it("supports the bare-token hash lookup of Sanctum 4.5", () => {
    expect(verify(plaintext)?.userId).toBe("501");
    expect(repository.findById).not.toHaveBeenCalled();
    expect(repository.findByHash).toHaveBeenCalledWith(record.token);
  });

  it("canonicalizes decimal IDs without unsafe numeric conversion", () => {
    expect(verify(`000101|${plaintext}`)?.tokenId).toBe("101");
    record.id = "9007199254740993";
    expect(verify(`${record.id}|${plaintext}`)?.tokenId).toBe("9007199254740993");
  });

  it("hashes everything after the first delimiter, including prefixes", () => {
    const secret = "synthetic-prefix|synthetic-secret";
    record.token = createHash("sha256").update(secret).digest("hex");
    expect(verify(`101|${secret}`)?.userId).toBe("501");
  });

  it.each(["", "0", "101|", "101|0", "bad|secret", "|secret", "-101|secret", "102|wrong", "101|wrong"])(
    "rejects an absent, malformed, unknown or wrong credential (%s)",
    (value) => expect(verify(value)).toBeNull(),
  );

  it.each(["bad-hash", "a".repeat(63), "g".repeat(64)])("rejects malformed stored hashes", (hash) => {
    record.token = hash;
    expect(verify()).toBeNull();
  });

  it.each(["\n", "\r", "\r\n"])("rejects a stored hash with trailing line terminators", (suffix) => {
    record.token += suffix;
    expect(verify()).toBeNull();
  });

  it("does not accept uppercased stored hashes as equivalent", () => {
    record.token = record.token.toUpperCase();
    expect(verify()).toBeNull();
  });

  it.each(["", "-1", "1.5", "101\n", "101\r"])("rejects malformed credential or stored IDs", (id) => {
    expect(verify(`${id}|${plaintext}`)).toBeNull();
    record.id = id;
    expect(verify(plaintext)).toBeNull();
    record.id = "101";
    record.tokenable_id = id;
    expect(verify()).toBeNull();
  });

  it("preserves a large owner ID without number conversion", () => {
    record.tokenable_id = "9007199254740993";
    vi.mocked(repository.hasUser).mockImplementation((id) => id === "9007199254740993");
    expect(verify()?.userId).toBe("9007199254740993");
  });

  it("does not authenticate a token owned by another polymorphic model", () => {
    record.tokenable_type = "App\\Models\\User";
    expect(verify()).toBeNull();
    expect(repository.hasUser).not.toHaveBeenCalled();
  });

  it("rejects an orphaned owner and a revoked token", () => {
    vi.mocked(repository.hasUser).mockReturnValue(false);
    expect(verify()).toBeNull();
    vi.mocked(repository.findById).mockReturnValue(null);
    expect(verify()).toBeNull();
  });

  it("rejects mismatched token records returned by an adapter", () => {
    vi.mocked(repository.findById).mockReturnValue({ ...record, id: "999" });
    expect(verify()).toBeNull();
  });

  it.each([
    [null, true],
    ["2026-01-02 03:04:06", true],
    ["2026-01-02 03:04:05.000000", true],
    ["2026-01-02 03:04:04.999999", false],
    ["2026-02-30 03:04:05", false],
    ["invalid", false],
  ] as const)("checks explicit expiry %s", (expiry, valid) => {
    record.expires_at = expiry;
    expect(verify() !== null).toBe(valid);
  });

  it("combines per-token expiry and global age without using idle timestamps", () => {
    record.created_at = "2026-01-02 03:03:05";
    expect(verify(credential, 1)).toBeNull();
    record.created_at = "2026-01-02 03:03:05.000001";
    expect(verify(credential, 1)).not.toBeNull();
    record.expires_at = "2026-01-02 03:04:04";
    expect(verify(credential, 1)).toBeNull();
  });

  it("does not require created_at when global expiration is disabled", () => {
    record.created_at = null;
    expect(verify()).not.toBeNull();
    expect(verify(credential, 10)).toBeNull();
    expect(verify(credential, 0)).not.toBeNull();
    expect(verifySanctumPersonalToken(credential, repository)).not.toBeNull();
  });

  it.each([
    ["2026-01-02T03:04:05.000000Z", true],
    ["2026-01-02T05:04:05.000000+02:00", true],
    ["2026-01-01T23:04:05.000000-04:00", true],
    ["2026-01-01T23:04:04.999999-04:00", false],
    ["2026-01-02 03:04:05\n", false],
  ] as const)("checks explicit timezone and date rollover (%s)", (expiry, valid) => {
    record.expires_at = expiry;
    expect(verify() !== null).toBe(valid);
  });

  it("retains millisecond precision in the injected clock", () => {
    const clock = new Date("2026-01-02T03:04:05.123Z");
    record.expires_at = "2026-01-02 03:04:05.123000";
    expect(verifySanctumPersonalToken(credential, repository, { now: clock })).not.toBeNull();
    record.expires_at = "2026-01-02 03:04:05.122999";
    expect(verifySanctumPersonalToken(credential, repository, { now: clock })).toBeNull();
  });

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])("rejects invalid global expiration %s", (expirationMinutes) => {
    expect(() => verify(credential, expirationMinutes)).toThrow("Invalid Sanctum verification configuration");
  });

  it("rejects an invalid verification clock", () => {
    expect(() => verifySanctumPersonalToken(credential, repository, { now: new Date("invalid") })).toThrow();
  });

  it.each([null, "[]", '["messages:read"]'])("separates authentication from abilities (%s)", (abilities) => {
    record.abilities = abilities;
    const identity = verify()!;
    expect(identity).not.toBeNull();
    expect(tokenCan(identity, "messages:write")).toBe(false);
    expect(tokenCan(identity, "messages:read")).toBe(abilities === '["messages:read"]');
  });

  it("recognizes the wildcard without granting abilities from partial names", () => {
    expect(tokenCan(verify()!, "messages:read")).toBe(true);
    record.abilities = '["messages:read"]';
    expect(tokenCan(verify()!, "messages")).toBe(false);
  });

  it.each(["not-json", "{}", '["read",42]'])("fails closed for malformed abilities", (abilities) => {
    record.abilities = abilities;
    expect(verify()).toBeNull();
  });

  it("does not disguise storage failures as invalid credentials", () => {
    vi.mocked(repository.findById).mockImplementation(() => { throw new Error("synthetic repository failure"); });
    expect(() => verify()).toThrow("synthetic repository failure");
  });

  it.each(["findByHash", "hasUser"] as const)("propagates failures from %s", (method) => {
    vi.mocked(repository[method]).mockImplementation(() => { throw new Error("synthetic repository failure"); });
    expect(() => verify(method === "findByHash" ? plaintext : credential)).toThrow("synthetic repository failure");
  });
});
