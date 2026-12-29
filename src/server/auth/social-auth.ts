import "server-only";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { withReadDatabase, withWriteDatabase, type WriteDatabase } from "../database";
import { getSocialProviderConfig, verifySocialIdToken, SocialProofError, type SocialProvider } from "./social-provider";
import type { SocialLoginInput, SocialLinkInput } from "./social-input";
import { reserveSocialChallengeAttempt, reserveSocialLoginAttempt, reserveSocialLinkAttempt } from "./login-rate-limit";
import { createMobileSession, revokeUserMobileSessions } from "./mobile-sessions";
import { projectAuthMe } from "./me-profile";
import { verifyDatabaseSanctumPersonalToken, verifySanctumForWrite } from "./sanctum-database";
import { verifyDummyPassword, verifyLaravelPassword } from "./password";
import { UnauthenticatedError } from "./errors";
import { sqlAuthTime } from "./time";

export { SocialProofError } from "./social-provider";

export class SocialConflictError extends Error {
  readonly status = 409;
  readonly body: Record<string, unknown>;
  constructor(code = "SOCIAL_IDENTITY_CONFLICT") {
    super("Social account conflict");
    this.body = { success: false, message: "Impossible d'associer ce compte.", code };
  }
}

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const lock = (db: WriteDatabase) => db.dialect === "mysql" ? " FOR UPDATE" : "";
const owner = (db: WriteDatabase, id: string) => db.dialect === "sqlite" ? BigInt(id) : id;
type Identity = Record<string, unknown> & { id: string; user_id: string };
type Proof = Awaited<ReturnType<typeof verifySocialIdToken>>;

function duplicate(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const { code, errno } = error as { code?: unknown; errno?: unknown };
  return code === "ER_DUP_ENTRY" || errno === 1062 || code === "SQLITE_CONSTRAINT_UNIQUE" || code === "SQLITE_CONSTRAINT_PRIMARYKEY";
}

function timestamp(value: unknown): number {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d{1,6})?$/.test(value)) throw new Error("Invalid social challenge storage");
  const ms = Date.parse(`${value.replace(" ", "T")}Z`);
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 19) !== value.slice(0, 19).replace(" ", "T")) throw new Error("Invalid social challenge clock");
  return ms;
}

function validateProof(row: Record<string, unknown> | undefined, input: SocialLoginInput, proof: Proof, now: Date) {
  if (!row || row.provider !== input.provider || row.consumed_at !== null || proof.provider !== input.provider) throw new SocialProofError();
  const created = timestamp(row.created_at);
  const expires = timestamp(row.expires_at);
  const current = now.getTime();
  if (typeof row.nonce_hash !== "string" || !/^[0-9a-f]{64}$/.test(row.nonce_hash)) throw new Error("Invalid social nonce storage");
  if (typeof proof.nonce !== "string" || !/^[0-9a-f]{64}$/.test(proof.nonce) ||
      !Number.isFinite(proof.issuedAt) || !Number.isFinite(proof.expiresAt) ||
      proof.expiresAt * 1000 <= current || proof.issuedAt > Math.floor(current / 1000) ||
      current - proof.issuedAt * 1000 > 600000 || proof.issuedAt < Math.floor(created / 1000) ||
      created > current || expires <= current || current - created >= 300000 || expires > created + 300000 ||
      !timingSafeEqual(Buffer.from(row.nonce_hash, "hex"), Buffer.from(digest(proof.nonce), "hex"))) throw new SocialProofError();
}

async function validateChallenge(db: WriteDatabase, input: SocialLoginInput, proof: Proof, clock: () => Date) {
  const [row] = await db.all(`SELECT provider,nonce_hash,expires_at,consumed_at,created_at FROM auth_social_challenges WHERE id=? LIMIT 1${lock(db)}`, [input.challenge_id]);
  validateProof(row, input, proof, clock());
  return row;
}

async function consume(db: WriteDatabase, id: string, now: Date) {
  if (await db.run("UPDATE auth_social_challenges SET consumed_at=? WHERE id=? AND consumed_at IS NULL", [sqlAuthTime(now), id]) !== 1) throw new SocialProofError();
}

export async function issueSocialChallenge(provider: SocialProvider, now?: Date) {
  getSocialProviderConfig(provider);
  await reserveSocialChallengeAttempt(provider, now ?? new Date());
  const created = now ?? new Date();
  const challenge_id = randomUUID();
  const nonce = randomBytes(32).toString("hex");
  await withWriteDatabase((db) => db.run(`INSERT INTO auth_social_challenges (id,provider,nonce_hash,expires_at,consumed_at,created_at)
    VALUES (?,?,?,?,NULL,?)`, [challenge_id, provider, digest(nonce), sqlAuthTime(new Date(created.getTime() + 300000)), sqlAuthTime(created)]));
  return { challenge_id, nonce, expires_in: 300 };
}

export async function loginSocialAccount(input: SocialLoginInput, now?: Date) {
  const clock = () => now ?? new Date();
  await reserveSocialLoginAttempt(input.challenge_id, clock());
  const proof = await verifySocialIdToken(input.provider, input.id_token, clock());
  const [observed] = await withReadDatabase((db) => db.all<Identity>(
    "SELECT id,CAST(user_id AS CHAR) AS user_id FROM auth_social_identities WHERE provider=? AND subject=? LIMIT 1", [input.provider, proof.subject]));
  try {
    return await withWriteDatabase(async (db) => {
      let userId: string;
      let password: string;
      let identityId: string;
      let challenge: Record<string, unknown>;
      if (observed) {
        const [user] = await db.all(`SELECT password FROM users WHERE id=? LIMIT 1${lock(db)}`, [owner(db, observed.user_id)]);
        if (!user) throw new SocialConflictError();
        challenge = await validateChallenge(db, input, proof, clock);
        const [identity] = await db.all<Identity>(`SELECT id,CAST(user_id AS CHAR) AS user_id FROM auth_social_identities WHERE provider=? AND subject=? LIMIT 1${lock(db)}`, [input.provider, proof.subject]);
        if (!identity || identity.id !== observed.id || identity.user_id !== observed.user_id) throw new SocialConflictError();
        if (typeof user.password !== "string") throw new Error("Invalid social account storage");
        userId = observed.user_id;
        password = user.password;
        identityId = identity.id;
      } else {
        if (!proof.emailVerified || !z.string().email().max(255).safeParse(proof.email).success) throw new SocialProofError();
        const email = proof.email!.toLowerCase();
        const collisions = await db.all("SELECT id FROM users WHERE LOWER(email)=? LIMIT 1", [email]);
        if (collisions.length) throw new SocialConflictError("ACCOUNT_LINK_REQUIRED");
        const time = sqlAuthTime(clock());
        const name = typeof proof.displayName === "string" && proof.displayName.trim()
          ? [...proof.displayName.trim()].slice(0, 255).join("") : `Utilisateur ${input.provider === "google" ? "Google" : "Apple"}`;
        // The inserted account is already exclusively owned by this transaction.
        await db.run("INSERT INTO users (name,username,email,email_verified_at,password,created_at,updated_at) VALUES (?,NULL,?,?,'',?,?)", [name, email, time, time, time]);
        const [inserted] = await db.all(db.dialect === "mysql" ? "SELECT CAST(LAST_INSERT_ID() AS CHAR) AS id" : "SELECT CAST(last_insert_rowid() AS CHAR) AS id");
        if (typeof inserted?.id !== "string" || !/^[1-9][0-9]*$/.test(inserted.id)) throw new Error("Invalid social account id");
        userId = inserted.id;
        password = "";
        for (let attempt = 0; ; attempt++) {
          try {
            await db.run("UPDATE users SET username=? WHERE id=?", [`${input.provider}-${userId}${attempt ? `-${randomBytes(8).toString("hex")}` : ""}`, owner(db, userId)]);
            break;
          } catch (error) { if (!duplicate(error) || attempt >= 3) throw error; }
        }
        challenge = await validateChallenge(db, input, proof, clock);
        const [identity] = await db.all(`SELECT id FROM auth_social_identities WHERE provider=? AND subject=? LIMIT 1${lock(db)}`, [input.provider, proof.subject]);
        if (identity) throw new SocialConflictError();
        identityId = randomUUID();
        await db.run("INSERT INTO auth_social_identities (id,provider,subject,user_id,created_at) VALUES (?,?,?,?,?)", [identityId, input.provider, proof.subject, owner(db, userId), sqlAuthTime(clock())]);
      }
      const current = clock();
      // Identity locks can wait beyond proof/challenge expiry.
      validateProof(challenge, input, proof, current);
      await consume(db, input.challenge_id, current);
      const data = await projectAuthMe(db, { userId }, current);
      await revokeUserMobileSessions(db, userId, current);
      await db.run("DELETE FROM personal_access_tokens WHERE tokenable_type=? AND tokenable_id=?", ["Modules\\Core\\Models\\User", owner(db, userId)]);
      const pair = await createMobileSession(db, userId, password, current, identityId);
      return { isNewUser: !observed, data: { ...data, ...pair, is_new_user: !observed } };
    }, "READ COMMITTED");
  } catch (error) {
    if (duplicate(error)) throw new SocialConflictError("ACCOUNT_LINK_REQUIRED");
    throw error;
  }
}

export async function linkSocialAccount(credential: string, input: SocialLinkInput, now?: Date): Promise<void> {
  const clock = () => now ?? new Date();
  const account = await verifyDatabaseSanctumPersonalToken(credential, { now: clock() });
  if (!account) throw new UnauthenticatedError();
  await reserveSocialLinkAttempt(account.userId, clock());
  const [observed] = await withReadDatabase((db) => db.all("SELECT password FROM users WHERE id=? LIMIT 1", [db.dialect === "sqlite" ? BigInt(account.userId) : account.userId]));
  if (!observed || observed.password === null || observed.password === "") {
    await verifyDummyPassword(input.current_password);
    throw new SocialProofError();
  }
  if (typeof observed.password !== "string") throw new Error("Invalid password storage");
  if (!await verifyLaravelPassword(input.current_password, observed.password)) throw new SocialProofError();
  const proof = await verifySocialIdToken(input.provider, input.id_token, clock());
  try {
    await withWriteDatabase(async (db) => {
      const [user] = await db.all(`SELECT password FROM users WHERE id=? LIMIT 1${lock(db)}`, [owner(db, account.userId)]);
      const current = await verifySanctumForWrite(credential, db, { now: clock() });
      if (!current || current.userId !== account.userId) throw new UnauthenticatedError();
      if (!user || user.password !== observed.password) throw new SocialProofError();
      const challenge = await validateChallenge(db, input, proof, clock);
      const identities = await db.all<Identity>(`SELECT id,subject,CAST(user_id AS CHAR) AS user_id FROM auth_social_identities WHERE provider=? AND (subject=? OR user_id=?)${lock(db)}`, [input.provider, proof.subject, owner(db, account.userId)]);
      if (identities.some((identity) => identity.user_id !== account.userId || identity.subject !== proof.subject)) throw new SocialConflictError();
      if (!identities.length) await db.run("INSERT INTO auth_social_identities (id,provider,subject,user_id,created_at) VALUES (?,?,?,?,?)", [randomUUID(), input.provider, proof.subject, owner(db, account.userId), sqlAuthTime(clock())]);
      const completed = clock();
      const authorized = await verifySanctumForWrite(credential, db, { now: completed });
      if (!authorized || authorized.userId !== account.userId || authorized.tokenId !== current.tokenId) throw new UnauthenticatedError();
      validateProof(challenge, input, proof, completed);
      await consume(db, input.challenge_id, completed);
    }, "READ COMMITTED");
  } catch (error) {
    if (duplicate(error)) throw new SocialConflictError();
    throw error;
  }
}
