import bcrypt from "bcrypt";
import argon2 from "argon2";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import {
  hashLaravelPassword, PasswordCapacityError, PasswordPolicyError, verifyLaravelPassword,
} from "@/server/auth/password";

beforeEach(() => {
  for (const key of ["HASH_DRIVER", "BCRYPT_ROUNDS", "ARGON_MEMORY", "ARGON_TIME", "ARGON_THREADS"]) {
    vi.stubEnv(key, undefined);
  }
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("password creation (synthetic inputs only)", () => {
  it("defaults to bcrypt cost 12", async () => {
    const hash = await hashLaravelPassword("synthetic-password-only");
    expect(hash).toMatch(/^\$2b\$12\$/);
    await expect(verifyLaravelPassword("synthetic-password-only", hash)).resolves.toBe(true);
  });

  it.each(["a".repeat(72), "\u00e9".repeat(36)])("accepts the inclusive bcrypt byte boundary (%#)", async (password) => {
    vi.stubEnv("BCRYPT_ROUNDS", "4");
    const hash = await hashLaravelPassword(password);
    expect(hash).toMatch(/^\$2b\$04\$/);
    await expect(verifyLaravelPassword(password, hash)).resolves.toBe(true);
    await expect(verifyLaravelPassword("wrong-synthetic-password", hash)).resolves.toBe(false);
  });

  it.each(["a".repeat(73), "\u00e9".repeat(37), `${"a".repeat(71)}\u00e9`])("rejects new bcrypt passwords exceeding 72 UTF-8 bytes (%#)", async (password) => {
    const native = vi.spyOn(bcrypt, "hash");
    const error = await hashLaravelPassword(password).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(PasswordPolicyError);
    expect((error as Error).message).toBe("Password exceeds the bcrypt byte limit");
    expect((error as Error).cause).toBeUndefined();
    expect(native).not.toHaveBeenCalled();
  });

  it.each(["argon", "argon2i", "argon2id"])("creates interoperable %s hashes for long input", async (driver) => {
    vi.stubEnv("HASH_DRIVER", driver);
    vi.stubEnv("ARGON_MEMORY", "32");
    vi.stubEnv("ARGON_TIME", "1");
    vi.stubEnv("ARGON_THREADS", "1");
    const password = "\u00e9".repeat(100);
    const hash = await hashLaravelPassword(password);
    expect(hash).toContain(`$${driver === "argon2id" ? "argon2id" : "argon2i"}$v=19$m=32,t=1,p=1$`);
    await expect(verifyLaravelPassword(password, hash)).resolves.toBe(true);
    await expect(verifyLaravelPassword(`${password}x`, hash)).resolves.toBe(false);
  });

  it("uses bounded Argon2 defaults", async () => {
    vi.stubEnv("HASH_DRIVER", "argon2id");
    const native = vi.spyOn(argon2, "hash").mockResolvedValue("synthetic-mocked-hash");
    await expect(hashLaravelPassword("synthetic")).resolves.toBe("synthetic-mocked-hash");
    expect(native).toHaveBeenCalledWith("synthetic", {
      type: argon2.argon2id, memoryCost: 65536, timeCost: 4, parallelism: 1,
    });
  });

  it.each([
    ["HASH_DRIVER", ""], ["HASH_DRIVER", "unsupported"],
    ...["", "3", "17", "04", "4.0", "4\n", " 4", "NaN", "9007199254740992"].map((value) => ["BCRYPT_ROUNDS", value]),
    ...["", "7", "262145", "032", "32.5", "9007199254740992"].map((value) => ["ARGON_MEMORY", value]),
    ...["", "0", "11", "1e0"].map((value) => ["ARGON_TIME", value]),
    ...["", "0", "9", "-1"].map((value) => ["ARGON_THREADS", value]),
  ])("rejects invalid creation configuration %s (%#) before native work", async (key, value) => {
    if (key.startsWith("ARGON_")) vi.stubEnv("HASH_DRIVER", "argon2id");
    vi.stubEnv(key, value);
    const bcryptHash = vi.spyOn(bcrypt, "hash");
    const argonHash = vi.spyOn(argon2, "hash");
    const error = await hashLaravelPassword("synthetic").catch((error: unknown) => error);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(PasswordPolicyError);
    expect((error as Error).message).toBe("Invalid password hashing configuration");
    expect((error as Error).cause).toBeUndefined();
    expect(bcryptHash).not.toHaveBeenCalled();
    expect(argonHash).not.toHaveBeenCalled();
  });

  it("enforces memory >= eight times parallelism", async () => {
    vi.stubEnv("HASH_DRIVER", "argon2id");
    vi.stubEnv("ARGON_MEMORY", "32");
    vi.stubEnv("ARGON_THREADS", "8");
    await expect(hashLaravelPassword("synthetic")).rejects.toThrow("Invalid password hashing configuration");
  });

  it("accepts inclusive creation bounds without expensive work", async () => {
    const bcryptHash = vi.spyOn(bcrypt, "hash").mockImplementation(async () => "synthetic");
    const argonHash = vi.spyOn(argon2, "hash").mockResolvedValue("synthetic");
    for (const rounds of ["4", "16"]) {
      vi.stubEnv("BCRYPT_ROUNDS", rounds);
      await hashLaravelPassword("synthetic");
      expect(bcryptHash).toHaveBeenLastCalledWith("synthetic", Number(rounds));
    }
    vi.stubEnv("HASH_DRIVER", "argon2id");
    for (const [memory, time, threads] of [["8", "1", "1"], ["262144", "10", "8"]]) {
      vi.stubEnv("ARGON_MEMORY", memory);
      vi.stubEnv("ARGON_TIME", time);
      vi.stubEnv("ARGON_THREADS", threads);
      await hashLaravelPassword("synthetic");
      expect(argonHash).toHaveBeenLastCalledWith("synthetic", {
        type: argon2.argon2id, memoryCost: Number(memory), timeCost: Number(time), parallelism: Number(threads),
      });
    }
  });

  it.each(["bcrypt", "argon2id"])("sanitizes native %s failures, logs nothing, and releases capacity", async (driver) => {
    vi.stubEnv("HASH_DRIVER", driver);
    const logs = ["log", "info", "warn", "error", "debug", "trace"].map((method) =>
      vi.spyOn(console, method as "log").mockImplementation(() => {}),
    );
    vi.spyOn(bcrypt, "hash").mockImplementation(async () => { throw new Error("synthetic-sensitive-material"); });
    vi.spyOn(argon2, "hash").mockRejectedValue(new Error("synthetic-sensitive-material"));
    for (let index = 0; index < 6; index++) {
      const error = await hashLaravelPassword("synthetic").catch((error: unknown) => error);
      expect((error as Error).message).toBe("Password hashing unavailable");
      expect((error as Error).cause).toBeUndefined();
      expect((error as Error).stack).not.toContain("synthetic-sensitive-material");
    }
    for (const log of logs) expect(log).not.toHaveBeenCalled();
  });

  it("shares all four slots between hashing and verification and releases them", async () => {
    const validHash = await bcrypt.hash("synthetic", 4);
    const pending: ((hash: string) => void)[] = [];
    vi.spyOn(bcrypt, "hash").mockImplementation(() => new Promise<string>((resolve) => pending.push(resolve)));
    vi.spyOn(argon2, "hash").mockImplementation(() => new Promise<string>((resolve) => pending.push(resolve)));
    const compare = vi.spyOn(bcrypt, "compare").mockImplementation(async () => true);
    const operations = [hashLaravelPassword("synthetic"), hashLaravelPassword("synthetic")];
    vi.stubEnv("HASH_DRIVER", "argon2id");
    operations.push(hashLaravelPassword("synthetic"), hashLaravelPassword("synthetic"));
    try {
      expect(pending).toHaveLength(4);
      await expect(hashLaravelPassword("synthetic")).rejects.toBeInstanceOf(PasswordCapacityError);
      await expect(verifyLaravelPassword("synthetic", validHash)).rejects.toBeInstanceOf(PasswordCapacityError);
      expect(compare).not.toHaveBeenCalled();
    } finally {
      for (const resolve of pending) resolve(validHash);
      await Promise.all(operations);
    }
    await expect(verifyLaravelPassword("synthetic", validHash)).resolves.toBe(true);
  });
});
