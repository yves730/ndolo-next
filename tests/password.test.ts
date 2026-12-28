import bcrypt from "bcrypt";
import argon2 from "argon2";
import { afterEach, describe, expect, it, vi } from "vitest";
import php from "./fixtures/php-passwords.json";

vi.mock("server-only", () => ({}));

import { PasswordCapacityError, verifyDummyPassword, verifyLaravelPassword } from "@/server/auth/password";

afterEach(() => vi.restoreAllMocks());

describe("PHP password interoperability (synthetic inputs only)", () => {
  for (const [index, fixture] of php.fixtures.entries()) {
    it(`matches PHP fixture ${index + 1} (${fixture.algorithm}) including PHP's expected mismatches`, async () => {
      for (const candidate of fixture.cases) {
        const nativeResult = fixture.algorithm === "2y"
          ? await bcrypt.compare(candidate.password, fixture.hash.replace(/^\$2y\$/, "$2b$"))
          : await argon2.verify(fixture.hash, candidate.password);
        expect(nativeResult).toBe(candidate.expected);
        expect(await verifyLaravelPassword(candidate.password, fixture.hash)).toBe(candidate.expected);
      }
    });
  }

  it.each(["2a", "2b"])("accepts the known bcrypt fixture under the %s prefix", async (prefix) => {
    const fixture = php.fixtures[0];
    const hash = fixture.hash.replace("2y", prefix);
    expect(await verifyLaravelPassword(fixture.password, hash)).toBe(true);
    expect(await verifyLaravelPassword("wrong-synthetic-password", hash)).toBe(false);
  });

  it("exercises bytes, not characters, at the PHP bcrypt truncation boundary", () => {
    const [ascii, unicode] = php.fixtures.slice(-2);
    expect(Buffer.byteLength(ascii.password)).toBeGreaterThan(72);
    expect(Buffer.byteLength(unicode.password)).toBeGreaterThan(72);
    expect(Buffer.from(unicode.password).subarray(0, 72).equals(
      Buffer.from(unicode.cases[1].password).subarray(0, 72),
    )).toBe(true);
    expect(unicode.password.slice(0, 72)).not.toBe(unicode.cases[1].password.slice(0, 72));
  });
});

const bcryptHash = php.fixtures[0].hash;
const argonHash = php.fixtures[4].hash;
const invalidHashes = [
  "", "plaintext", "Synthetic-Interop-Only!", "$scrypt$unsupported", bcryptHash.replace("2y", "2x"),
  bcryptHash.replace("$04$", "$03$"), bcryptHash.replace("$04$", "$17$"),
  bcryptHash.replace("$04$", "$4$"), bcryptHash.slice(0, -1), `${bcryptHash}x`, `${bcryptHash}\n`,
  `${bcryptHash.slice(0, -1)}!`, `${bcryptHash.slice(0, -1)}B`,
  argonHash.replace("argon2id", "argon2d"), argonHash.replace("v=19", "v=16"),
  argonHash.replace("v=19$", ""), argonHash.replace("m=32", "m=7"),
  argonHash.replace("m=32", "m=262145"), argonHash.replace("m=32", "m=9007199254740992"),
  argonHash.replace("m=32", "m=032"), argonHash.replace("m=32", "m=-32"),
  argonHash.replace("m=32", "m=3.2"), argonHash.replace("t=1", "t=0"),
  argonHash.replace("t=1", "t=11"), argonHash.replace("t=1", "t=9007199254740992"),
  argonHash.replace("p=1", "p=0"), argonHash.replace("p=1", "p=9"),
  argonHash.replace("p=1", "p=8"), argonHash.replace("p=1", "p=9007199254740992"),
  argonHash.replace("m=32,t=1,p=1", "t=1,m=32,p=1"),
  argonHash.replace("p=1", "p=1,p=1"), argonHash.replace("p=1", "p=1,keyid=YQ"),
  argonHash.replace("$LldFUkw3RlUvWklIc1VTZw$", "$YQ$"),
  argonHash.replace("$LldFUkw3RlUvWklIc1VTZw$", "$LldFUkw3RlUvWklIc1VTZx$"),
  argonHash.replace("$LldFUkw3RlUvWklIc1VTZw$", "$LldFUkw3RlUvWklIc1VTZw==$"),
  `${argonHash.split("$").slice(0, -1).join("$")}$YQ`,
  `${argonHash}!`, `${argonHash}\n`,
];

describe("storage validation", () => {
  it.each(invalidHashes.map((hash, index) => ({ hash, index })))("rejects malformed or overbudget storage $index before native work", async ({ hash }) => {
    const compare = vi.spyOn(bcrypt, "compare");
    const verify = vi.spyOn(argon2, "verify");
    await expect(verifyLaravelPassword("Synthetic-Interop-Only!", hash)).rejects.toThrow("Invalid password storage");
    expect(compare).not.toHaveBeenCalled();
    expect(verify).not.toHaveBeenCalled();
  });

  it("accepts inclusive configured bounds without running expensive verifications", async () => {
    const compare = vi.spyOn(bcrypt, "compare").mockImplementation(async () => false);
    const verify = vi.spyOn(argon2, "verify").mockResolvedValue(false);
    for (const cost of ["04", "16"]) {
      await expect(verifyLaravelPassword("synthetic", bcryptHash.replace("$04$", `$${cost}$`))).resolves.toBe(false);
    }
    for (const parameters of ["m=8,t=1,p=1", "m=262144,t=10,p=8"]) {
      await expect(verifyLaravelPassword("synthetic", argonHash.replace("m=32,t=1,p=1", parameters))).resolves.toBe(false);
    }
    expect(compare).toHaveBeenCalledTimes(2);
    expect(verify).toHaveBeenCalledTimes(2);
  });

  it("sanitizes native errors and never logs supplied material", async () => {
    const logs = ["log", "info", "warn", "error", "debug", "trace"].map((method) =>
      vi.spyOn(console, method as "log").mockImplementation(() => {}),
    );
    vi.spyOn(bcrypt, "compare").mockImplementation(async () => { throw new Error(`synthetic ${bcryptHash}`); });
    vi.spyOn(argon2, "verify").mockRejectedValue(new Error(`synthetic ${argonHash}`));
    for (const hash of [bcryptHash, argonHash, "plaintext"]) {
      const error = await verifyLaravelPassword("synthetic", hash).catch((error: unknown) => error);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe("Invalid password storage");
      expect((error as Error).cause).toBeUndefined();
      expect((error as Error).stack).not.toContain(hash);
    }
    for (const log of logs) expect(log).not.toHaveBeenCalled();
  });
});

describe("shared process capacity", () => {
  it("rejects the fifth operation immediately, shares slots with dummy and Argon2, and releases on success and failure", async () => {
    const pending: { resolve: (result: boolean) => void; reject: (error: Error) => void }[] = [];
    const native = () => new Promise<boolean>((resolve, reject) => pending.push({ resolve, reject }));
    const compare = vi.spyOn(bcrypt, "compare").mockImplementation(native);
    const verify = vi.spyOn(argon2, "verify").mockImplementation(native);
    const operations = [
      verifyLaravelPassword("synthetic", bcryptHash),
      verifyLaravelPassword("synthetic", argonHash),
      verifyDummyPassword("synthetic"),
      verifyLaravelPassword("synthetic", bcryptHash),
    ];
    const settled = Promise.allSettled(operations);
    try {
      expect(pending).toHaveLength(4);
      await expect(verifyLaravelPassword("synthetic", bcryptHash)).rejects.toBeInstanceOf(PasswordCapacityError);
      await expect(verifyLaravelPassword("synthetic", argonHash)).rejects.toBeInstanceOf(PasswordCapacityError);
      await expect(verifyDummyPassword("synthetic")).rejects.toBeInstanceOf(PasswordCapacityError);
      expect(compare).toHaveBeenCalledTimes(3);
      expect(verify).toHaveBeenCalledTimes(1);

      pending[0].resolve(false);
      await expect(operations[0]).resolves.toBe(false);
      const replacement = verifyLaravelPassword("synthetic", argonHash);
      expect(pending).toHaveLength(5);
      pending[4].reject(new Error("synthetic native failure"));
      await expect(replacement).rejects.toThrow("Invalid password storage");
      const afterFailure = verifyDummyPassword("synthetic");
      expect(pending).toHaveLength(6);
      pending[5].resolve(false);
      await expect(afterFailure).resolves.toBeUndefined();
    } finally {
      for (const operation of pending) operation.resolve(true);
      await settled;
    }
    compare.mockImplementation(async () => false);
    verify.mockResolvedValue(false);
    await expect(Promise.all(Array.from({ length: 4 }, () =>
      verifyLaravelPassword("synthetic", bcryptHash),
    ))).resolves.toEqual([false, false, false, false]);
  });

  it("uses one fixed valid cost-12 dummy hash and discards the verification result", async () => {
    const compare = vi.spyOn(bcrypt, "compare");
    await expect(verifyDummyPassword("ndolo-synthetic-dummy-only")).resolves.toBeUndefined();
    await expect(verifyDummyPassword("wrong-synthetic-password")).resolves.toBeUndefined();
    const hash = compare.mock.calls[0][1];
    expect(hash).toMatch(/^\$2b\$12\$/);
    expect(compare.mock.calls[1][1]).toBe(hash);
    expect(await bcrypt.compare("ndolo-synthetic-dummy-only", hash)).toBe(true);
  });
});
