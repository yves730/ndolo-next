import "server-only";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { withWriteDatabase, type ReadDatabase, type WriteDatabase } from "../database";
import { UnauthenticatedError } from "./errors";
import type { SanctumIdentity } from "./sanctum";
import { sqlAuthTime } from "./time";
import { issuePersonalToken } from "./token-issuer";

const ownerType = "Modules\\Core\\Models\\User";
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const refreshPattern = /^r1\.([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.[0-9a-f]{64}$/;
const digestPattern = /^[0-9a-f]{64}$/;
const windowMicros = BigInt(60_000_000);

export class RefreshRateLimitError extends Error {
  readonly retryAfter: number;

  constructor(retryAfter: number) {
    super("Too many refresh requests");
    this.retryAfter = retryAfter;
  }
}

function ttl(name: string, fallback: number, minimum: number, maximum: number): number {
  const value = process.env[name];
  if (value === undefined) return fallback;
  if (value === "" || /[^0-9]/.test(value)) throw new Error("Invalid authentication configuration");
  const seconds = Number(value);
  if (!Number.isSafeInteger(seconds) || seconds < minimum || seconds > maximum) {
    throw new Error("Invalid authentication configuration");
  }
  return seconds;
}

function accessTtl(): number {
  return ttl("AUTH_ACCESS_TTL_SECONDS", 900, 60, 86400);
}

function refreshTtl(accessSeconds: number): number {
  return ttl("AUTH_REFRESH_TTL_SECONDS", 2592000, accessSeconds, 7776000);
}

function storageError(): never {
  throw new Error("Incompatible mobile session storage");
}

function databaseId(database: ReadDatabase, value: unknown): string | bigint {
  if (typeof value !== "string" || value === "" || value[0] === "0" || /[^0-9]/.test(value) || value.length > 20) return storageError();
  const id = BigInt(value);
  const maximum = database.dialect === "sqlite" ? BigInt("9223372036854775807") : BigInt("18446744073709551615");
  if (id > maximum) return storageError();
  return database.dialect === "sqlite" ? id : value;
}

function sessionId(value: unknown): string {
  if (typeof value !== "string" || value.length !== 36 || !uuidPattern.test(value)) return storageError();
  return value;
}

function hash(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function equalDigest(stored: unknown, expected: string): boolean {
  if (typeof stored !== "string" || stored.length !== 64 || !digestPattern.test(stored)) return storageError();
  return timingSafeEqual(Buffer.from(stored, "hex"), Buffer.from(expected, "hex"));
}

function timestamp(value: unknown): bigint {
  if (typeof value !== "string") return storageError();
  const parts = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?$/.exec(value);
  if (!parts || parts[0] !== value) return storageError();
  const date = new Date(`${parts[1]}T${parts[2]}Z`);
  if (!Number.isFinite(date.getTime()) || date.getUTCFullYear() < 1000 ||
      date.toISOString().slice(0, 19) !== `${parts[1]}T${parts[2]}`) return storageError();
  return BigInt(date.getTime()) * BigInt(1000) + BigInt((parts[3] ?? "").padEnd(6, "0"));
}

function abilities(value: unknown): string[] {
  if (typeof value !== "string") return storageError();
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return storageError();
  }
  if (!Array.isArray(parsed) || !parsed.every((ability) => typeof ability === "string")) return storageError();
  return parsed;
}

function active(row: Record<string, unknown>, now: bigint): boolean {
  const expires = timestamp(row.expires_at);
  if (row.revoked_at !== null) {
    timestamp(row.revoked_at);
    return false;
  }
  return expires >= now;
}

function passwordMatches(password: unknown, fingerprint: unknown): boolean {
  if (password === null || password === "") return false;
  if (typeof password !== "string") return storageError();
  return equalDigest(fingerprint, hash(password));
}

function forUpdate(database: ReadDatabase, lock: boolean): string {
  return lock && database.dialect === "mysql" ? " FOR UPDATE" : "";
}

async function sessionPasswordMatches(database: ReadDatabase, row: Record<string, unknown>, password: unknown, lock: boolean): Promise<boolean> {
  if (row.auth_method === "password") return row.social_identity_id === null && passwordMatches(password, row.password_fingerprint);
  if (row.auth_method !== "social" || typeof row.social_identity_id !== "string" ||
      !uuidPattern.test(row.social_identity_id) || row.social_identity_id.length !== 36) return false;
  const [identity] = await database.all(`SELECT CAST(user_id AS CHAR) AS user_id FROM auth_social_identities
    WHERE id=? LIMIT 1${forUpdate(database, lock)}`, [row.social_identity_id]);
  if (!identity || identity.user_id !== row.user_id || typeof password !== "string") return false;
  return equalDigest(row.password_fingerprint, hash(password));
}

async function familyForAccess(database: ReadDatabase, identity: SanctumIdentity, lock: boolean) {
  const [row] = await database.all(`SELECT s.id, CAST(s.user_id AS CHAR) AS user_id,
    s.refresh_hash,s.password_fingerprint,s.abilities,s.expires_at,s.revoked_at,
    s.created_at,s.updated_at,s.window_started_at,s.refresh_attempts,s.auth_method,s.social_identity_id,
    CAST(p.tokenable_id AS CHAR) AS access_owner, p.tokenable_type AS access_owner_type
    FROM auth_session_access_tokens b
    LEFT JOIN auth_refresh_sessions s ON s.id=b.session_id
    LEFT JOIN personal_access_tokens p ON p.id=b.access_token_id
    WHERE b.access_token_id=? LIMIT 1${forUpdate(database, lock)}`,
  [databaseId(database, identity.tokenId)]);
  return row;
}

function owned(row: Record<string, unknown>, identity: SanctumIdentity): boolean {
  return row.user_id === identity.userId && row.access_owner === identity.userId && row.access_owner_type === ownerType;
}

async function issueAccess(database: WriteDatabase, userId: string, id: string, claims: string[], expiresAt: string, now: Date) {
  const issued = await issuePersonalToken(database, userId, now, {
    abilities: claims,
    expiresAt,
    name: "mobile_session",
  });
  await attachMobileAccess(database, id, issued.token.slice(0, issued.token.indexOf("|")), now);
  return issued;
}

function accessExpiry(now: Date, deadline: string, seconds: number): string {
  const candidate = sqlAuthTime(new Date(now.getTime() + seconds * 1000));
  // Keep the original absolute deadline, including any stored microseconds.
  if (timestamp(candidate) <= timestamp(deadline)) return candidate;
  const [whole, fraction = ""] = deadline.split(".");
  return `${whole}.${fraction.padEnd(6, "0")}`;
}

export async function createMobileSession(database: WriteDatabase, userId: string, passwordHash: string, now: Date, socialIdentityId?: string) {
  const time = sqlAuthTime(now);
  const accessSeconds = accessTtl();
  const refreshSeconds = refreshTtl(accessSeconds);
  if (typeof passwordHash !== "string" || (passwordHash === "" && socialIdentityId === undefined)) throw new UnauthenticatedError();
  const owner = databaseId(database, userId);
  if (socialIdentityId !== undefined) {
    if (typeof socialIdentityId !== "string" || socialIdentityId.length !== 36 || !uuidPattern.test(socialIdentityId)) throw new UnauthenticatedError();
    const [identity] = await database.all(`SELECT CAST(user_id AS CHAR) AS user_id FROM auth_social_identities
      WHERE id=? LIMIT 1${forUpdate(database, true)}`, [socialIdentityId]);
    if (!identity || identity.user_id !== userId) throw new UnauthenticatedError();
  }
  const id = randomUUID();
  const refreshToken = `r1.${id}.${randomBytes(32).toString("hex")}`;
  const expiresAt = sqlAuthTime(new Date(now.getTime() + refreshSeconds * 1000));
  await database.run(`INSERT INTO auth_refresh_sessions
    (id,user_id,refresh_hash,password_fingerprint,abilities,expires_at,revoked_at,created_at,updated_at,window_started_at,refresh_attempts,auth_method,social_identity_id)
    VALUES (?,?,?,?,?,?,NULL,?,?,?,0,?,?)`,
  [id, owner, hash(refreshToken), hash(passwordHash), JSON.stringify(["*"]), expiresAt, time, time, time,
    socialIdentityId === undefined ? "password" : "social", socialIdentityId ?? null]);
  const issued = await issueAccess(database, userId, id, ["*"], accessExpiry(now, expiresAt, accessSeconds), now);
  return { ...issued, refreshToken };
}

export async function attachMobileAccess(database: WriteDatabase, id: string, accessTokenId: string, now: Date): Promise<void> {
  const time = sqlAuthTime(now);
  await database.run("INSERT INTO auth_session_access_tokens (access_token_id,session_id,created_at) VALUES (?,?,?)",
    [databaseId(database, accessTokenId), sessionId(id), time]);
}

export async function revokeUserMobileSessions(database: WriteDatabase, userId: string, now: Date): Promise<void> {
  const time = sqlAuthTime(now);
  const owner = databaseId(database, userId);
  await database.all(`SELECT id FROM users WHERE id=? LIMIT 1${forUpdate(database, true)}`, [owner]);
  await database.run(`UPDATE auth_refresh_sessions SET revoked_at=COALESCE(revoked_at,?),updated_at=? WHERE user_id=?`,
    [time, time, owner]);
  await database.run(`DELETE FROM personal_access_tokens WHERE tokenable_type=? AND tokenable_id=? AND id IN
    (SELECT b.access_token_id FROM auth_session_access_tokens b
    INNER JOIN auth_refresh_sessions s ON s.id=b.session_id WHERE s.user_id=?)`, [ownerType, owner, owner]);
}

export async function revokeAccessMobileSession(database: WriteDatabase, identity: SanctumIdentity, now: Date): Promise<boolean> {
  const time = sqlAuthTime(now);
  const owner = databaseId(database, identity.userId);
  // Match refresh's user-first lock order even when called outside token verification.
  await database.all(`SELECT id FROM users WHERE id=? LIMIT 1${forUpdate(database, true)}`, [owner]);
  const row = await familyForAccess(database, identity, true);
  if (!row) return false;
  if (!owned(row, identity)) throw new UnauthenticatedError();
  const id = sessionId(row.id);
  await database.run(`UPDATE auth_refresh_sessions SET revoked_at=COALESCE(revoked_at,?),updated_at=? WHERE id=? AND user_id=?`,
    [time, time, id, owner]);
  await database.run(`DELETE FROM personal_access_tokens WHERE tokenable_type=? AND tokenable_id=? AND id IN
    (SELECT access_token_id FROM auth_session_access_tokens WHERE session_id=?)`, [ownerType, owner, id]);
  return true;
}

export async function validateManagedAccess(database: ReadDatabase, identity: SanctumIdentity, name: string, now: Date, lock = false): Promise<boolean> {
  if (name !== "mobile_session") return true;
  const time = timestamp(sqlAuthTime(now));
  const [user] = await database.all(`SELECT password FROM users WHERE id=? LIMIT 1${forUpdate(database, lock)}`,
    [databaseId(database, identity.userId)]);
  if (!user) return false;
  const row = await familyForAccess(database, identity, lock);
  if (!row || !owned(row, identity)) return false;
  sessionId(row.id);
  const claims = abilities(row.abilities);
  if (!active(row, time) || !await sessionPasswordMatches(database, row, user.password, lock)) return false;
  return identity.abilities.every((ability) => claims.includes("*") || claims.includes(ability));
}

export async function managedSessionIdForAccess(database: ReadDatabase, identity: SanctumIdentity): Promise<string | null> {
  const row = await familyForAccess(database, identity, true);
  if (!row) return null;
  if (!owned(row, identity) || row.revoked_at !== null) throw new UnauthenticatedError();
  // The caller validates expiry/password with its request clock before rotating access.
  return sessionId(row.id);
}

export async function refreshMobileSession(refreshToken: string, now = new Date()) {
  const match = typeof refreshToken === "string" ? refreshPattern.exec(refreshToken) : null;
  if (!match || match[0] !== refreshToken) throw new UnauthenticatedError();
  const id = match[1];
  const time = sqlAuthTime(now);
  const nowMicros = timestamp(time);
  const accessSeconds = accessTtl();
  refreshTtl(accessSeconds);
  const expectedHash = hash(refreshToken);
  return withWriteDatabase(async (database) => {
    const [observed] = await database.all(`SELECT CAST(user_id AS CHAR) AS user_id,refresh_hash,auth_method,social_identity_id
      FROM auth_refresh_sessions WHERE id=? LIMIT 1`, [id]);
    // Do not let an incorrect secret acquire a victim account's row lock.
    if (!observed || !equalDigest(observed.refresh_hash, expectedHash)) throw new UnauthenticatedError();
    const owner = databaseId(database, observed.user_id);
    const [user] = await database.all(`SELECT password FROM users WHERE id=? LIMIT 1${forUpdate(database, true)}`, [owner]);
    if (!user) throw new UnauthenticatedError();
    const [row] = await database.all(`SELECT s.id,CAST(s.user_id AS CHAR) AS user_id,
      s.refresh_hash,s.password_fingerprint,s.abilities,s.expires_at,s.revoked_at,
      s.created_at,s.updated_at,s.window_started_at,s.refresh_attempts,s.auth_method,s.social_identity_id
      FROM auth_refresh_sessions s WHERE s.id=? LIMIT 1${forUpdate(database, true)}`, [id]);
    if (!row || row.user_id !== observed.user_id || !equalDigest(row.refresh_hash, expectedHash)) throw new UnauthenticatedError();
    sessionId(row.id);
    const claims = abilities(row.abilities);
    if (!active(row, nowMicros) || !await sessionPasswordMatches(database, row, user.password, true)) throw new UnauthenticatedError();
    const started = timestamp(row.window_started_at);
    if (typeof row.refresh_attempts !== "number" || !Number.isInteger(row.refresh_attempts) ||
        row.refresh_attempts < 0 || row.refresh_attempts > 30) return storageError();
    // A backwards clock cannot reset an existing admission window.
    const resetWindow = nowMicros >= started + windowMicros;
    const attempts = resetWindow ? 0 : row.refresh_attempts;
    if (attempts >= 30) {
      const remaining = (started + windowMicros - nowMicros + BigInt(999_999)) / BigInt(1_000_000);
      throw new RefreshRateLimitError(Math.max(1, Number(remaining)));
    }
    const expiresAt = accessExpiry(now, row.expires_at as string, accessSeconds);
    await database.run(`DELETE FROM personal_access_tokens WHERE tokenable_type=? AND tokenable_id=?
      AND expires_at<? AND id IN (SELECT access_token_id FROM auth_session_access_tokens WHERE session_id=?)`,
    [ownerType, owner, time, id]);
    const issued = await issueAccess(database, row.user_id as string, id, claims, expiresAt, now);
    await database.run(`UPDATE auth_refresh_sessions SET window_started_at=?,refresh_attempts=?,updated_at=?
      WHERE id=? AND user_id=?`, [resetWindow ? time : row.window_started_at as string, attempts + 1, time, id, owner]);
    return { ...issued, refreshToken };
  });
}
