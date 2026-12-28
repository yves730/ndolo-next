import "server-only";
import bcrypt from "bcrypt";
import argon2 from "argon2";

// Process-local resource limits, not a statement about password strength.
const MAX_ACTIVE_VERIFICATIONS = 4;
let activeVerifications = 0;

// PHP cost-12 hash of the synthetic password "ndolo-synthetic-dummy-only".
const DUMMY_HASH = "$2b$12$oZSVS3yZuBQeAxBKmoeF3.RSObl9of/qXAmEZBo5qjhygRZS3djT6";

export class PasswordCapacityError extends Error {
  constructor() {
    super("Password verification capacity exceeded");
    this.name = "PasswordCapacityError";
  }
}

export class PasswordPolicyError extends Error {
  constructor() {
    super("Password exceeds the bcrypt byte limit");
    this.name = "PasswordPolicyError";
  }
}

export async function hashLaravelPassword(password: string): Promise<string> {
  const driver = process.env.HASH_DRIVER ?? "bcrypt";
  const configurationError = () => new Error("Invalid password hashing configuration");
  const integer = (value: string | undefined, fallback: number, minimum: number, maximum: number) => {
    if (value === undefined) return fallback;
    if (!/^[1-9][0-9]*$(?![\s\S])/.test(value)) throw configurationError();
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) throw configurationError();
    return parsed;
  };

  let rounds = 12;
  let memoryCost = 65536;
  let timeCost = 4;
  let parallelism = 1;
  if (driver === "bcrypt") {
    rounds = integer(process.env.BCRYPT_ROUNDS, 12, 4, 16);
    // Creation only: legacy verification must retain bcrypt's truncation behavior.
    if (Buffer.byteLength(password, "utf8") > 72) throw new PasswordPolicyError();
  } else if (["argon", "argon2i", "argon2id"].includes(driver)) {
    memoryCost = integer(process.env.ARGON_MEMORY, 65536, 8, 262144);
    timeCost = integer(process.env.ARGON_TIME, 4, 1, 10);
    parallelism = integer(process.env.ARGON_THREADS, 1, 1, 8);
    if (memoryCost < 8 * parallelism) throw configurationError();
  } else {
    throw configurationError();
  }

  if (activeVerifications >= MAX_ACTIVE_VERIFICATIONS) throw new PasswordCapacityError();
  activeVerifications++;
  try {
    return await (driver === "bcrypt"
      ? bcrypt.hash(password, rounds)
      : argon2.hash(password, {
        type: driver === "argon2id" ? argon2.argon2id : argon2.argon2i,
        memoryCost,
        timeCost,
        parallelism,
      }));
  } catch {
    throw new Error("Password hashing unavailable");
  } finally {
    activeVerifications--;
  }
}

export async function verifyLaravelPassword(password: string, hash: string): Promise<boolean> {
  let normalizedHash: string;
  let isBcrypt = false;
  const storageError = () => new Error("Invalid password storage");

  if (typeof hash !== "string") throw storageError();
  const bcryptMatch = /^\$2[aby]\$(\d{2})\$[./A-Za-z0-9]{21}[.Oeu][./A-Za-z0-9]{30}[.CGKOSWaeimquy26]$/.exec(hash);
  if (bcryptMatch && bcryptMatch[0] === hash) {
    const cost = Number(bcryptMatch[1]);
    if (cost < 4 || cost > 16) throw storageError();
    normalizedHash = hash.replace(/^\$2y\$/, "$2b$");
    isBcrypt = true;
  } else {
    const phc = /^\$argon2(?:i|id)\$v=19\$m=([1-9]\d*),t=([1-9]\d*),p=([1-9]\d*)\$([A-Za-z0-9+/]+)\$([A-Za-z0-9+/]+)$/.exec(hash);
    if (!phc || phc[0] !== hash) throw storageError();
    const memory = Number(phc[1]);
    const time = Number(phc[2]);
    const parallelism = Number(phc[3]);
    if (
      ![memory, time, parallelism].every(Number.isSafeInteger) ||
      memory < 8 || memory > 262144 || time < 1 || time > 10 ||
      parallelism < 1 || parallelism > 8 || memory < 8 * parallelism
    ) throw storageError();

    // PHC uses canonical unpadded base64; permissive decoding alone is insufficient.
    for (const [encoded, minimumBytes] of [[phc[4], 8], [phc[5], 4]] as const) {
      const decoded = Buffer.from(encoded, "base64");
      if (decoded.length < minimumBytes || decoded.toString("base64").replace(/=+$/, "") !== encoded) {
        throw storageError();
      }
    }
    normalizedHash = hash;
  }

  if (activeVerifications >= MAX_ACTIVE_VERIFICATIONS) throw new PasswordCapacityError();
  activeVerifications++;
  try {
    return await (isBcrypt ? bcrypt.compare(password, normalizedHash) : argon2.verify(normalizedHash, password));
  } catch {
    // Native errors can contain supplied material. Do not expose their message or cause.
    throw storageError();
  } finally {
    activeVerifications--;
  }
}

export async function verifyDummyPassword(password: string): Promise<void> {
  await verifyLaravelPassword(password, DUMMY_HASH);
}
