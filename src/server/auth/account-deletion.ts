import "server-only";
import { randomUUID } from "node:crypto";
import { withReadDatabase, withWriteDatabase } from "../database";
import { queuePhotoCleanup, flushPhotoCleanup } from "../photo-cleanup";
import { assertAccountDeletionSchema } from "./account-deletion-guard";
import { verifyDatabaseSanctumPersonalToken, verifySanctumForWrite } from "./sanctum-database";
import { verifyLaravelPassword, verifyDummyPassword } from "./password";
import { PasswordInputError, type AccountDeletionInput } from "./password-input";
import { authSubjectBucket, reserveAccountDeletionAttempt } from "./login-rate-limit";
import { UnauthenticatedError } from "./errors";
import { sqlAuthTime } from "./time";

const generatedPath = /^profile-photos\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?:-thumb)?\.jpg$/;
function wrongPassword(): never {
  throw new PasswordInputError(422, { success: false, message: "Le mot de passe est incorrect." });
}

export async function deleteOwnAccount(credential: string, input: AccountDeletionInput, now?: Date): Promise<void> {
  if (process.env.ACCOUNT_DELETION_ENABLED !== "true") throw new Error("Account deletion is unavailable");
  const clock = () => now ?? new Date();
  const observedIdentity = await verifyDatabaseSanctumPersonalToken(credential, { now: clock() });
  if (!observedIdentity) throw new UnauthenticatedError();
  await reserveAccountDeletionAttempt(observedIdentity.userId, clock());
  const [observed] = await withReadDatabase((db) => db.all("SELECT password FROM users WHERE id=? LIMIT 1",
    [db.dialect === "sqlite" ? BigInt(observedIdentity.userId) : observedIdentity.userId]));
  if (!observed || observed.password === null || observed.password === "") { await verifyDummyPassword(input.password); wrongPassword(); }
  if (typeof observed.password !== "string") throw new Error("Invalid deletion account storage");
  if (!await verifyLaravelPassword(input.password, observed.password)) wrongPassword();
  const operationId = randomUUID();
  let completed = false;
  try {
    await withWriteDatabase(async (db) => {
      const owner = db.dialect === "sqlite" ? BigInt(observedIdentity.userId) : observedIdentity.userId;
      const lock = db.dialect === "mysql" ? " FOR UPDATE" : "";
      const [user] = await db.all(`SELECT password,email FROM users WHERE id=? LIMIT 1${lock}`, [owner]);
      const identity = await verifySanctumForWrite(credential, db, { now: clock() });
      if (!identity || identity.userId !== observedIdentity.userId) throw new UnauthenticatedError();
      if (!user || user.password !== observed.password) wrongPassword();
      if (typeof user.email !== "string") throw new Error("Invalid deletion account storage");
      await assertAccountDeletionSchema(db);
      // Corrupt cross-owner links must not let identity deletion cascade into a peer's family.
      const foreignFamilies = await db.all(`SELECT s.id FROM auth_refresh_sessions s
        JOIN auth_social_identities i ON i.id=s.social_identity_id
        WHERE i.user_id=? AND s.user_id<>? LIMIT 1${lock}`, [owner, owner]);
      if (foreignFamilies.length) throw new Error("Account deletion is unavailable");
      const profiles = await db.all<{ id: string }>(`SELECT CAST(id AS CHAR) AS id FROM profiles WHERE user_id=? ORDER BY id${lock}`, [owner]);
      // The actor lock excludes valid sends; READ COMMITTED sees earlier committed messages.
      // Do not lock joined peer rows here: simultaneous deletions must not form a lock cycle.
      const messages = await db.all(`SELECT m.id FROM messages m
        LEFT JOIN profiles s ON s.id=m.sender_profile_id
        LEFT JOIN profiles r ON r.id=m.receiver_profile_id
        LEFT JOIN user_matches x ON x.id=m.match_id
        LEFT JOIN profiles a ON a.id=x.profile_id
        LEFT JOIN profiles b ON b.id=x.matched_profile_id
        WHERE s.user_id=? OR r.user_id=? OR a.user_id=? OR b.user_id=? LIMIT 1`,
      [owner, owner, owner, owner]);
      const events = await db.all("SELECT id FROM message_events WHERE recipient_user_id=? LIMIT 1", [owner]);
      if (messages.length || events.length) throw new Error("Account deletion is unavailable");
      const photos = await db.all<{ path: string; thumbnail_path: string | null }>(`SELECT f.path,f.thumbnail_path
        FROM profile_photos f JOIN profiles p ON p.id=f.profile_id WHERE p.user_id=? ORDER BY f.id${lock}`, [owner]);
      const proofs = await db.all<{ id: string }>(`SELECT id FROM auth_password_resets WHERE user_id=? ORDER BY id${lock}`, [owner]);
      const paths = photos.flatMap((photo) => [photo.path, photo.thumbnail_path]);
      if (paths.some((path) => path !== null && (typeof path !== "string" || generatedPath.exec(path)?.[0] !== path))) {
        throw new Error("Account media deletion is unavailable");
      }
      if (profiles.some((profile) => typeof profile.id !== "string" || !/^[1-9][0-9]*$/.test(profile.id))) throw new Error("Invalid deletion profile storage");
      // Metadata checks can take time; authorize again immediately before the destructive writes.
      if (!await verifySanctumForWrite(credential, db, { now: clock() })) throw new UnauthenticatedError();
      const time = clock();
      await queuePhotoCleanup(db, paths, time);
      // A relation belongs to both participants, including archived pairs; unrelated pairs stay intact.
      await db.run(`DELETE FROM matching_events WHERE recipient_user_id=?
        OR sender_profile_id IN (SELECT id FROM profiles WHERE user_id=?)
        OR match_id IN (SELECT id FROM user_matches
          WHERE profile_id IN (SELECT id FROM profiles WHERE user_id=?)
          OR matched_profile_id IN (SELECT id FROM profiles WHERE user_id=?))`, [owner, owner, owner, owner]);
      await db.run(`DELETE FROM user_matches WHERE profile_id IN (SELECT id FROM profiles WHERE user_id=?)
        OR matched_profile_id IN (SELECT id FROM profiles WHERE user_id=?)`, [owner, owner]);
      for (const table of ["interest_profile", "personality_trait_profile", "profile_photos"]) {
        await db.run(`DELETE FROM ${table} WHERE profile_id IN (SELECT id FROM profiles WHERE user_id=?)`, [owner]);
      }
      await db.run("DELETE FROM profiles WHERE user_id=?", [owner]);
      await db.run("DELETE FROM personal_access_tokens WHERE tokenable_type=? AND tokenable_id=?", ["Modules\\Core\\Models\\User", owner]);
      await db.run("DELETE FROM auth_refresh_sessions WHERE user_id=?", [owner]);
      await db.run("DELETE FROM auth_social_identities WHERE user_id=?", [owner]);
      await db.run("DELETE FROM auth_password_resets WHERE user_id=?", [owner]);
      await db.run("DELETE FROM auth_registration_operations WHERE user_id=?", [owner]);
      await db.run("DELETE FROM profile_photo_operations WHERE user_id=?", [owner]);
      // Email subjects are shared across case variants and in-flight requests; retain their rate budgets.
      const buckets = [
        ...["password-change", "account-delete", "social-link"].map((scope) => authSubjectBucket(scope, identity.userId)),
        ...proofs.map((proof) => authSubjectBucket("password-reset", proof.id)),
      ];
      await db.run(`DELETE FROM auth_login_attempts WHERE bucket IN (${buckets.map(() => "?").join(",")})`, buckets);
      await db.run("INSERT INTO auth_account_deletions (id,created_at) VALUES (?,?)", [operationId, sqlAuthTime(time)]);
      if (await db.run("DELETE FROM users WHERE id=? AND password=?", [owner, observed.password as string]) !== 1) throw new Error("Account deletion unavailable");
      completed = true;
    }, "READ COMMITTED");
  } catch (error) {
    if (!completed) throw error;
    let committed: boolean;
    try {
      committed = await withWriteDatabase(async (db) => (await db.all(`SELECT id FROM auth_account_deletions WHERE id=? LIMIT 1${db.dialect === "mysql" ? " FOR UPDATE" : ""}`, [operationId])).length === 1);
    } catch { throw new Error("Account deletion commit status unavailable"); }
    if (!committed) throw error;
  }
  // Erasure is committed; transient disk failure must retain the durable job, not fabricate a rollback.
  await flushPhotoCleanup();
}
