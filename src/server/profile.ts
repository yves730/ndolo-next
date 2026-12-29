import "server-only";
import { withAuthenticatedAccount } from "./auth/authenticated";
import { projectOwnProfile } from "./auth/me-profile";
import { invalidProfileField, type ProfileInput } from "./profile-input";
import { sqlAuthTime } from "./auth/time";
import type { QueryValue } from "./database";

export class ProfileNotConfiguredError extends Error {}

export async function getOwnProfile(credential: string, now = new Date()) {
  return withAuthenticatedAccount(credential, async (database, identity, clock) => {
    const profile = await projectOwnProfile(database, identity, clock, true);
    if (profile === null) throw new ProfileNotConfiguredError();
    return profile;
  }, now);
}

export async function updateOwnProfile(credential: string, input: ProfileInput, now = new Date()) {
  // Authentication can wait on the account lock; project current state, not its older snapshot.
  return withAuthenticatedAccount(credential, async (database, identity, clock) => {
    const owner = database.dialect === "sqlite" ? BigInt(identity.userId) : identity.userId;
    const rows = await database.all(`SELECT CAST(id AS CHAR) AS id,min_age_preference,max_age_preference
      FROM profiles WHERE user_id=? AND deleted_at IS NULL LIMIT 2${database.dialect === "mysql" ? " FOR UPDATE" : ""}`, [owner]);
    if (!rows.length) throw new ProfileNotConfiguredError();
    if (rows.length !== 1 || typeof rows[0].id !== "string" || !/^[1-9][0-9]*$/.test(rows[0].id)) throw new Error("Invalid profile storage");
    const profileId = database.dialect === "sqlite" ? BigInt(rows[0].id) : rows[0].id;
    const bind = (id: number) => database.dialect === "sqlite" ? BigInt(id) : String(id);
    const age = (value: unknown): number | null => {
      if (value === null) return null;
      const number = typeof value === "string" && /^[0-9]+$/.test(value) ? Number(value) : value;
      if (typeof number !== "number" || !Number.isSafeInteger(number) || number < 18 || number > 100) throw new Error("Invalid stored preference");
      return number;
    };
    if (input.min_age_preference !== undefined || input.max_age_preference !== undefined) {
      const minimum = input.min_age_preference === undefined ? age(rows[0].min_age_preference) : input.min_age_preference;
      const maximum = input.max_age_preference === undefined ? age(rows[0].max_age_preference) : input.max_age_preference;
      if (minimum !== null && maximum !== null && minimum > maximum) invalidProfileField("max_age_preference", "Maximum age must not be less than minimum age.");
    }
    for (const [field, table, active] of [
      ["profession_id", "professions", ""], ["denomination_id", "denominations", " AND deleted_at IS NULL"],
    ] as const) {
      const id = input[field];
      if (id != null && !(await database.all(`SELECT id FROM ${table} WHERE id=?${active} LIMIT 1`, [bind(id)])).length) {
        invalidProfileField(field, "The selected reference does not exist.");
      }
    }
    for (const [field, table] of [["interests", "interests"], ["personality_traits", "personality_traits"]] as const) {
      const values = input[field];
      if (values?.length) {
        const references = await database.all(`SELECT id FROM ${table} WHERE id IN (${values.map(() => "?").join(",")})`, values.map(bind));
        if (references.length !== values.length) invalidProfileField(field, "The selected references do not exist.");
      }
    }
    const changes: string[] = [];
    const parameters: QueryValue[] = [];
    // This literal whitelist, not request keys, defines the writable SQL columns.
    for (const field of ["first_name", "last_name", "gender", "date_of_birth", "height", "bio", "favorite_bible_verse",
      "denomination_id", "profession_id", "faith_level", "church_name", "education_level", "marital_status",
      "marriage_intention", "looking_for_gender", "min_age_preference", "max_age_preference", "relationship_goals", "location_display"] as const) {
      const value = input[field];
      if (value !== undefined) {
        changes.push(`${field}=?`);
        parameters.push(field === "relationship_goals" && value !== null ? JSON.stringify(value) : value as QueryValue);
      }
    }
    if (input.location_display !== undefined) changes.push("profile_location_id=NULL", "location_precise=0");
    const time = sqlAuthTime(clock);
    changes.push("updated_at=?");
    parameters.push(time, profileId, owner);
    if (await database.run(`UPDATE profiles SET ${changes.join(",")} WHERE id=? AND user_id=? AND deleted_at IS NULL`, parameters) !== 1) {
      throw new Error("Profile update unavailable");
    }
    for (const [field, table, foreignKey] of [["interests", "interest_profile", "interest_id"],
      ["personality_traits", "personality_trait_profile", "personality_trait_id"]] as const) {
      const values = input[field];
      if (values !== undefined && values !== null) {
        await database.run(`DELETE FROM ${table} WHERE profile_id=?`, [profileId]);
        for (const id of values) await database.run(`INSERT INTO ${table} (profile_id,${foreignKey},created_at,updated_at) VALUES (?,?,?,?)`, [profileId, bind(id), time, time]);
      }
    }
    const profile = await projectOwnProfile(database, identity, clock, true);
    if (profile === null) throw new ProfileNotConfiguredError();
    return profile;
  }, now, "READ COMMITTED");
}
