import "server-only";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { withReadDatabase, withWriteDatabase, type WriteDatabase } from "../database";
import { verifyDatabaseSanctumPersonalToken, verifySanctumForWrite } from "./sanctum-database";
import { UnauthenticatedError } from "./errors";
import { revokeUserMobileSessions } from "./mobile-sessions";
import { hashLaravelPassword, verifyLaravelPassword, verifyDummyPassword, PasswordPolicyError } from "./password";
import { passwordResetMail, sealPasswordResetToken } from "./password-mail";
import { PasswordInputError, invalidPasswordField, type ChangePasswordInput, type ForgotPasswordInput, type ResetPasswordInput } from "./password-input";
import { reservePasswordChangeAttempt, reservePasswordForgotAttempt, reservePasswordResetAttempt } from "./login-rate-limit";
import { sqlAuthTime } from "./time";

const ownerType = "Modules\\Core\\Models\\User";
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const proofPattern = /^pr1\.([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.[0-9a-f]{64}$/;
type ResetRow = Record<string, unknown> & { user_id: string };

function invalidProof(): never {
  throw new PasswordInputError(400, { success: false, message: "Impossible de r\u00e9initialiser le mot de passe" });
}
function wrongPassword(): never {
  throw new PasswordInputError(400, { success: false, message: "Le mot de passe actuel est incorrect" });
}
function equalHash(stored: unknown, expected: string): boolean {
  if (typeof stored !== "string" || stored.length !== 64 || /[^0-9a-f]/.test(stored)) throw new Error("Invalid password proof storage");
  return timingSafeEqual(Buffer.from(stored, "hex"), Buffer.from(expected, "hex"));
}
function validProof(row: ResetRow | undefined, input: ResetPasswordInput, now: Date): boolean {
  if (!row || typeof row.password !== "string" || !row.password || typeof row.email !== "string") return false;
  const expiry = row.expires_at;
  if (typeof expiry !== "string" || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d{1,6})?$/.exec(expiry)) throw new Error("Invalid password proof expiry");
  const [whole, fraction = ""] = expiry.split(".");
  const date = new Date(`${whole.replace(" ", "T")}Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 19) !== whole.replace(" ", "T")) throw new Error("Invalid password proof expiry");
  return `${whole}.${fraction.padEnd(6, "0")}` > sqlAuthTime(now) &&
    equalHash(row.token_hash, digest(input.token)) && equalHash(row.password_fingerprint, digest(row.password)) &&
    equalHash(row.email_fingerprint, digest(row.email)) && (input.email === undefined || input.email === row.email);
}
async function newHash(password: string) {
  try { return await hashLaravelPassword(password); }
  catch (error) {
    if (error instanceof PasswordPolicyError) invalidPasswordField("password", "This password is not supported by the password policy.");
    throw error;
  }
}
async function replacePassword(database: WriteDatabase, userId: string, hash: string, now: Date) {
  const id = database.dialect === "sqlite" ? BigInt(userId) : userId;
  if (await database.run("UPDATE users SET password=?,remember_token=NULL,updated_at=? WHERE id=?", [hash, sqlAuthTime(now), id]) !== 1) throw new Error("Password update unavailable");
  await revokeUserMobileSessions(database, userId, now);
  await database.run("DELETE FROM personal_access_tokens WHERE tokenable_type=? AND tokenable_id=?", [ownerType, id]);
  await database.run("DELETE FROM auth_password_resets WHERE user_id=?", [id]);
}

export async function changeAccountPassword(credential: string, input: ChangePasswordInput, now?: Date): Promise<void> {
  const clock = () => now ?? new Date();
  const identity = await verifyDatabaseSanctumPersonalToken(credential, { now: clock() });
  if (!identity) throw new UnauthenticatedError();
  await reservePasswordChangeAttempt(identity.userId, clock());
  const [observed] = await withReadDatabase((db) => db.all("SELECT password FROM users WHERE id=? LIMIT 1", [db.dialect === "sqlite" ? BigInt(identity.userId) : identity.userId]));
  if (!observed || observed.password === null || observed.password === "") { await verifyDummyPassword(input.current_password); wrongPassword(); }
  if (typeof observed.password !== "string") throw new Error("Invalid password storage");
  if (!await verifyLaravelPassword(input.current_password, observed.password)) wrongPassword();
  const hash = await newHash(input.password);
  await withWriteDatabase(async (db) => {
    // Acquire the account lock before sampling the clock for credential revalidation.
    const [user] = await db.all(`SELECT password FROM users WHERE id=? LIMIT 1${db.dialect === "mysql" ? " FOR UPDATE" : ""}`, [db.dialect === "sqlite" ? BigInt(identity.userId) : identity.userId]);
    const current = await verifySanctumForWrite(credential, db, { now: clock() });
    if (!current || current.userId !== identity.userId) throw new UnauthenticatedError();
    if (!user || user.password !== observed.password) wrongPassword();
    await replacePassword(db, current.userId, hash, clock());
  }, "READ COMMITTED");
}

export async function requestPasswordReset(input: ForgotPasswordInput, now?: Date): Promise<void> {
  const clock = () => now ?? new Date();
  passwordResetMail();
  await reservePasswordForgotAttempt(input.email, clock());
  await withWriteDatabase(async (db) => {
    const users = await db.all<{ id: string; email: string; password: string | null }>(`SELECT CAST(id AS CHAR) AS id,email,password FROM users WHERE email=? LIMIT 2${db.dialect === "mysql" ? " FOR UPDATE" : ""}`, [input.email]);
    if (users.length > 1) throw new Error("Ambiguous password account storage");
    const user = users[0];
    if (user && (typeof user.email !== "string" || typeof user.id !== "string" || !/^[1-9][0-9]*$/.test(user.id) || (user.password !== null && typeof user.password !== "string"))) throw new Error("Invalid password account storage");
    const eligible = user && typeof user.password === "string" && user.password.length > 0;
    const id = randomUUID();
    const token = `pr1.${id}.${randomBytes(32).toString("hex")}`;
    const encrypted = sealPasswordResetToken(token, id);
    // Every address exercises the same queue writes. Unbound placeholders can never reset an account.
    const owner = eligible ? (db.dialect === "sqlite" ? BigInt(user.id) : user.id) : null;
    const created = clock();
    const time = sqlAuthTime(created);
    await db.run("DELETE FROM auth_password_resets WHERE user_id=?", [owner]);
    await db.run(`INSERT INTO auth_password_resets (id,user_id,token_hash,password_fingerprint,email_fingerprint,expires_at,created_at)
      VALUES (?,?,?,?,?,?,?)`, [id, owner, digest(token), digest(eligible ? user.password! : "not-a-local-account"), digest(eligible ? user.email : input.email), sqlAuthTime(new Date(created.getTime() + 3600_000)), time]);
    await db.run(`INSERT INTO auth_password_mail (reset_id,encrypted_token,attempts,available_at,lease_id,lease_expires_at,sent_at,created_at)
      VALUES (?,?,0,?,NULL,NULL,NULL,?)`, [id, encrypted, time, time]);
  }, "READ COMMITTED");
}

export async function resetAccountPassword(input: ResetPasswordInput, now?: Date): Promise<void> {
  const clock = () => now ?? new Date();
  const match = proofPattern.exec(input.token);
  await reservePasswordResetAttempt(match?.[1] ?? "invalid", clock());
  if (!match || match[0] !== input.token) invalidProof();
  const [observed] = await withReadDatabase((db) => db.all<ResetRow>(`SELECT CAST(r.user_id AS CHAR) AS user_id,r.token_hash,r.password_fingerprint,r.email_fingerprint,r.expires_at,u.password,u.email
    FROM auth_password_resets r JOIN users u ON u.id=r.user_id WHERE r.id=? LIMIT 1`, [match[1]]));
  if (!validProof(observed, input, clock())) invalidProof();
  const hash = await newHash(input.password);
  await withWriteDatabase(async (db) => {
    const owner = db.dialect === "sqlite" ? BigInt(observed.user_id) : observed.user_id;
    const lock = db.dialect === "mysql" ? " FOR UPDATE" : "";
    const [user] = await db.all(`SELECT password,email FROM users WHERE id=? LIMIT 1${lock}`, [owner]);
    const [proof] = await db.all<ResetRow>(`SELECT CAST(user_id AS CHAR) AS user_id,token_hash,password_fingerprint,email_fingerprint,expires_at FROM auth_password_resets WHERE id=? LIMIT 1${lock}`, [match[1]]);
    if (!proof || proof.user_id !== observed.user_id || !validProof({ ...proof, ...user }, input, clock())) invalidProof();
    await replacePassword(db, observed.user_id, hash, clock());
  }, "READ COMMITTED");
}
