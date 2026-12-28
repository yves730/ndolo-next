import "server-only";
import { createHash, timingSafeEqual } from "node:crypto";

export type SanctumTokenRecord = {
  name?: string;
  id: string;
  tokenable_type: string;
  tokenable_id: string;
  token: string;
  abilities: string | null;
  created_at: string | null;
  expires_at: string | null;
};

export type SanctumTokenRepository = {
  findById(id: string): SanctumTokenRecord | null;
  findByHash(hash: string): SanctumTokenRecord | null;
  hasUser(id: string): boolean;
};

export type SanctumIdentity = {
  tokenId: string;
  userId: string;
  abilities: string[];
};

export type SanctumVerificationOptions = {
  now?: Date;
  expirationMinutes?: number | null;
};

function canonicalId(value: string): string | null {
  return value.length !== 0 && !/[^0-9]/.test(value) ? value.replace(/^0+(?=\d)/, "") : null;
}

function timestampMicros(value: string): bigint | null {
  const parts = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}:\d{2})?$/.exec(value);
  if (!parts || parts[0] !== value) return null;
  const local = new Date(`${parts[1]}T${parts[2]}Z`);
  if (!Number.isFinite(local.getTime()) || local.toISOString().slice(0, 19) !== `${parts[1]}T${parts[2]}`) {
    return null;
  }
  const date = new Date(`${parts[1]}T${parts[2]}${parts[4] ?? "Z"}`);
  if (!Number.isFinite(date.getTime())) return null;
  return BigInt(date.getTime()) * BigInt(1000) + BigInt((parts[3] ?? "").padEnd(6, "0"));
}

export function getSanctumTokenLookup(
  credential: string,
): { tokenId: string | null; hash: string } | null {
  if (credential === "" || credential === "0") return null;

  const delimiter = credential.indexOf("|");
  let expectedId: string | null = null;
  let plaintext = credential;
  if (delimiter !== -1) {
    expectedId = canonicalId(credential.slice(0, delimiter));
    plaintext = credential.slice(delimiter + 1);
    if (expectedId === null || plaintext === "" || plaintext === "0") return null;
  }

  return { tokenId: expectedId, hash: createHash("sha256").update(plaintext, "utf8").digest("hex") };
}

export function verifySanctumPersonalToken(
  credential: string,
  repository: SanctumTokenRepository,
  options: SanctumVerificationOptions = {},
): SanctumIdentity | null {
  const lookup = getSanctumTokenLookup(credential);
  if (lookup === null) return null;
  const expectedId = lookup.tokenId;
  const digest = Buffer.from(lookup.hash, "hex");
  const record = expectedId !== null
    ? repository.findById(expectedId)
    : repository.findByHash(lookup.hash);
  if (!record || record.token.length !== 64 || !/^[a-f0-9]{64}$/.test(record.token)) return null;
  if (!timingSafeEqual(Buffer.from(record.token, "hex"), digest)) return null;

  const tokenId = canonicalId(record.id);
  const userId = canonicalId(record.tokenable_id);
  if (tokenId === null || userId === null || (expectedId !== null && expectedId !== tokenId)) return null;
  if (record.tokenable_type !== "Modules\\Core\\Models\\User") return null;

  const now = options.now ?? new Date();
  const expiration = options.expirationMinutes ?? 0;
  if (!Number.isFinite(now.getTime()) || !Number.isSafeInteger(expiration) || expiration < 0) {
    throw new Error("Invalid Sanctum verification configuration");
  }
  const nowMicros = BigInt(now.getTime()) * BigInt(1000);
  if (record.expires_at !== null) {
    const expires = timestampMicros(record.expires_at);
    if (expires === null || expires < nowMicros) return null;
  }
  if (expiration !== 0) {
    const created = record.created_at === null ? null : timestampMicros(record.created_at);
    if (created === null || created <= nowMicros - BigInt(expiration) * BigInt(60_000_000)) return null;
  }

  let abilities: unknown;
  try {
    abilities = record.abilities === null ? [] : JSON.parse(record.abilities);
  } catch {
    return null;
  }
  if (!Array.isArray(abilities) || !abilities.every((ability) => typeof ability === "string")) return null;
  if (!repository.hasUser(userId)) return null;

  return { tokenId, userId, abilities };
}

export function tokenCan(identity: SanctumIdentity, ability: string): boolean {
  return identity.abilities.includes("*") || identity.abilities.includes(ability);
}
