import "server-only";
import { randomBytes, randomUUID } from "node:crypto";
import { withWriteDatabase, type WriteDatabase } from "../database";
import { prepareRegistrationPhotos, RegistrationPhotoCapacityError, RegistrationPhotoError } from "../registration-photos";
import { LoginRateLimitError, reserveRegistrationAttempt } from "./login-rate-limit";
import { projectAuthMe } from "./me-profile";
import { createMobileSession } from "./mobile-sessions";
import { hashLaravelPassword, PasswordCapacityError, PasswordPolicyError } from "./password";
import { RegistrationInputError, type RegistrationInput } from "./register-input";
import { sqlAuthTime } from "./time";

export class RegistrationServiceError extends Error {
  readonly status = 503;
  readonly body = { message: "Registration is temporarily unavailable." };
  constructor() { super("Registration is temporarily unavailable"); }
}

function duplicate(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false;
  const { code, errno } = error as { code?: unknown; errno?: unknown };
  return code === "ER_DUP_ENTRY" || errno === 1062 || code === "SQLITE_CONSTRAINT_UNIQUE" || code === "SQLITE_CONSTRAINT_PRIMARYKEY";
}

async function insertedId(database: WriteDatabase): Promise<string> {
  const [row] = await database.all(database.dialect === "mysql"
    ? "SELECT CAST(LAST_INSERT_ID() AS CHAR) AS id"
    : "SELECT CAST(last_insert_rowid() AS CHAR) AS id");
  const value = row?.id;
  if (typeof value !== "string" || !/^[1-9][0-9]*$/.test(value) ||
    BigInt(value) > (database.dialect === "sqlite" ? BigInt("9223372036854775807") : BigInt("18446744073709551615"))) {
    throw new RegistrationServiceError();
  }
  return value;
}

type RegistrationResult = Awaited<ReturnType<typeof projectAuthMe>> & Awaited<ReturnType<typeof createMobileSession>>;

export async function registerAccount(input: RegistrationInput, now = new Date()): Promise<RegistrationResult> {
  const time = sqlAuthTime(now);
  const operationId = randomUUID();
  let photos: Awaited<ReturnType<typeof prepareRegistrationPhotos>>;
  try {
    await reserveRegistrationAttempt(input.email, now);
    photos = await prepareRegistrationPhotos(input.photos ?? []);
  } catch (error) {
    if (error instanceof LoginRateLimitError || error instanceof RegistrationPhotoError || error instanceof RegistrationPhotoCapacityError) throw error;
    throw new RegistrationServiceError();
  }
  let callbackCompleted = false;
  let payload: RegistrationResult | undefined;
  try {
    let passwordHash: string;
    try {
      passwordHash = await hashLaravelPassword(input.password);
    } catch (error) {
      if (error instanceof PasswordPolicyError) {
        throw new RegistrationInputError(422, {
          message: "Les donn\u00e9es fournies sont invalides.", errors: { password: ["This password is not supported by the password policy."] },
        });
      }
      throw error;
    }
    return await withWriteDatabase(async (database) => {
      const bind = (id: string | number) => database.dialect === "sqlite" ? BigInt(id) : String(id);
      const invalidReference = (field: string): never => {
        throw new RegistrationInputError(422, {
          message: "Les donn\u00e9es fournies sont invalides.", errors: { [field]: ["The selected reference does not exist."] },
        });
      };
      if (input.denomination_id !== undefined) {
        const rows = await database.all("SELECT id FROM denominations WHERE id=? AND deleted_at IS NULL LIMIT 1", [bind(input.denomination_id)]);
        if (!rows.length) invalidReference("denomination_id");
      }
      if (input.profession_id !== undefined) {
        const rows = await database.all("SELECT id FROM professions WHERE id=? LIMIT 1", [bind(input.profession_id)]);
        if (!rows.length) invalidReference("profession_id");
      }
      if (input.interests?.length) {
        const rows = await database.all(`SELECT id FROM interests WHERE id IN (${input.interests.map(() => "?").join(",")})`, input.interests.map(bind));
        if (rows.length !== input.interests.length) invalidReference("interests");
      }
      try {
        await database.run(`INSERT INTO users (name,username,email,email_verified_at,password,created_at,updated_at)
          VALUES (?,NULL,?,NULL,?,?,?)`, [input.name, input.email, passwordHash, time, time]);
      } catch (error) {
        // Only the initial users insert can be classified as an email conflict.
        if (duplicate(error)) throw new RegistrationInputError(422, {
          message: "Les donn\u00e9es fournies sont invalides.", errors: { email: ["This email address is already registered."] },
        });
        throw error;
      }
      const userId = await insertedId(database);
      const owner = bind(userId);
      const slug = input.name.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
        .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "user";
      for (let attempt = 0; ; attempt++) {
        const suffix = `-${userId}${attempt ? `-${randomBytes(8).toString("hex")}` : ""}`;
        const username = `${slug.slice(0, 255 - suffix.length)}${suffix}`;
        try {
          if (await database.run("UPDATE users SET username=? WHERE id=?", [username, owner]) !== 1) throw new RegistrationServiceError();
          break;
        } catch (error) {
          if (!duplicate(error) || attempt >= 3) throw error;
        }
      }
      const intention = typeof input.relationship_goals === "string" &&
        ["immediately", "within-6-months", "within-year", "few-years", "not-sure"].includes(input.relationship_goals)
        ? input.relationship_goals : null;
      await database.run(`INSERT INTO profiles
        (user_id,first_name,last_name,gender,date_of_birth,denomination_id,profession_id,faith_level,church_name,
         education_level,bio,location_display,looking_for_gender,min_age_preference,max_age_preference,
         relationship_goals,marriage_intention,height,marital_status,is_active,is_verified,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,0,?,?)`,
      [owner, input.first_name, input.last_name, input.gender, input.date_of_birth,
        input.denomination_id === undefined ? null : bind(input.denomination_id),
        input.profession_id === undefined ? null : bind(input.profession_id), input.faith_level ?? null,
        input.church_name ?? null, input.education_level ?? null, input.bio ?? null, input.location_display ?? null,
        input.looking_for_gender ?? null, input.min_age_preference ?? null, input.max_age_preference ?? null,
        input.relationship_goals === undefined ? null : JSON.stringify(input.relationship_goals), intention,
        input.height ?? null, input.marital_status ?? null, time, time]);
      const profileId = bind(await insertedId(database));
      for (const interest of input.interests ?? []) {
        await database.run("INSERT INTO interest_profile (profile_id,interest_id,created_at,updated_at) VALUES (?,?,?,?)",
          [profileId, bind(interest), time, time]);
      }
      for (const photo of photos.rows) {
        await database.run(`INSERT INTO profile_photos (profile_id,path,thumbnail_path,is_main,\`order\`,created_at,updated_at)
          VALUES (?,?,?,?,?,?,?)`, [profileId, photo.path, photo.thumbnailPath, photo.isMain ? 1 : 0, photo.order, time, time]);
      }
      await database.run(`INSERT INTO auth_registration_operations (id,user_id,created_at,welcome_pending) VALUES (?,?,?,1)`,
        [operationId, owner, time]);
      const data = await projectAuthMe(database, { userId }, now);
      const pair = await createMobileSession(database, userId, passwordHash, now);
      payload = { ...data, ...pair };
      await photos.publish();
      callbackCompleted = true;
      return payload;
    });
  } catch (error) {
    if (callbackCompleted) {
      // A failed COMMIT acknowledgement must not delete files belonging to a committed account.
      let committed: boolean;
      try {
        committed = await withWriteDatabase(async (database) => {
          // A locking current read waits for an uncertain original transaction to resolve.
          const rows = await database.all(`SELECT id FROM auth_registration_operations WHERE id=? LIMIT 1${database.dialect === "mysql" ? " FOR UPDATE" : ""}`, [operationId]);
          return rows.length === 1;
        });
      } catch {
        throw new RegistrationServiceError();
      }
      if (committed) {
        if (payload) return payload;
        throw new RegistrationServiceError();
      }
    }
    try { await photos.discard(); } catch { throw new RegistrationServiceError(); }
    if (error instanceof RegistrationInputError) throw error;
    if (error instanceof PasswordCapacityError) throw error;
    throw new RegistrationServiceError();
  }
}
