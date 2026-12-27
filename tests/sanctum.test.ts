import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import {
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

function verify(value = credential, expirationMinutes: number | null = null) {
  return verifySanctumPersonalToken(value, repository, { now, expirationMinutes });
}

describe("Sanctum personal-token interoperability, synthetic records only", () => {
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
