import "server-only";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, relative, resolve } from "node:path";
import { mysqlConfig } from "../../../scripts/mysql-config.mjs";
import type { WriteDatabase } from "../database";

// This is a pilot contract, not schema discovery: new domains require a deletion review.
const tableColumns: Record<string, string> = {
  users: "id name email email_verified_at password remember_token created_at updated_at last_seen_at phone_verification_code push_token username",
  profiles: "id denomination_id deleted_at user_id first_name last_name gender marital_status marriage_intention date_of_birth height bio favorite_bible_verse faith_level church_name profile_location_id location_precise profession_id education_level looking_for_gender min_age_preference max_age_preference relationship_goals is_active is_verified created_at updated_at location_display",
  profile_photos: "id profile_id path thumbnail_path is_main order created_at updated_at",
  interest_profile: "id profile_id interest_id created_at updated_at",
  personality_trait_profile: "profile_id personality_trait_id created_at updated_at",
  personal_access_tokens: "id tokenable_type tokenable_id name token abilities last_used_at expires_at created_at updated_at",
  auth_login_attempts: "bucket attempts window_started_at updated_at",
  auth_refresh_sessions: "id user_id refresh_hash password_fingerprint abilities expires_at revoked_at created_at updated_at window_started_at refresh_attempts auth_method social_identity_id",
  auth_social_identities: "id provider subject user_id created_at",
  auth_social_challenges: "id provider nonce_hash expires_at consumed_at created_at",
  auth_session_access_tokens: "access_token_id session_id created_at",
  auth_registration_operations: "id user_id created_at welcome_pending",
  profile_photo_operations: "id user_id created_at",
  profile_photo_cleanup: "path created_at last_attempted_at",
  auth_password_resets: "id user_id token_hash password_fingerprint email_fingerprint expires_at created_at",
  auth_password_mail: "reset_id encrypted_token attempts available_at lease_id lease_expires_at sent_at created_at",
  auth_account_deletions: "id created_at",
  user_matches: "id profile_id matched_profile_id match_score status message matched_at created_at updated_at deleted_at",
  matching_events: "id event_type match_id sender_profile_id recipient_user_id created_at processed_at",
  messages: "id sender_profile_id receiver_profile_id match_id content message_type attachments is_read is_blocked delivery_status read_at delivered_at created_at updated_at deleted_at",
  message_events: "id event_type message_id recipient_user_id available_at created_at processed_at",
  professions: "id name created_at updated_at",
  interests: "id name slug description icon color category is_active sort_order created_at updated_at",
  personality_traits: "id label emoji created_at updated_at",
  denominations: "id name slug description history beliefs logo website founded_year founder color is_active sort_order created_at updated_at deleted_at",
  church_practices: "id name slug description category tradition color icon is_active sort_order created_at updated_at",
  denomination_practices: "id denomination_id church_practice_id created_at updated_at",
  churches: "id denomination_id deleted_at is_active is_verified",
  profile_locations: "id city state country latitude longitude created_at updated_at",
  settings: "id key value created_at updated_at",
  auth_phone_challenges: "phone nonce code_hash expires_at attempts last_sent_at window_started_at send_count delivered_at consumed_at verified_at proof_hash proof_expires_at proof_used_at created_at updated_at",
  ndolo_migrations: "name checksum started_at applied_at",
  ndolo_recipe_seeds: "name source_checksum seeded_at",
  __ndolo_recipe_migrations: "name",
};
const requiredTables = Object.keys(tableColumns).filter((table) => !["ndolo_migrations", "ndolo_recipe_seeds", "__ndolo_recipe_migrations"].includes(table));
const allowedTables = new Set(Object.keys(tableColumns));
const foreignKeys = [
  ["denomination_practices", "denomination_id", "denominations", "CASCADE"],
  ["denomination_practices", "church_practice_id", "church_practices", "CASCADE"],
  ["churches", "denomination_id", "denominations", "SET NULL"],
  ["profiles", "denomination_id", "denominations", "SET NULL"],
  ["profiles", "user_id", "users", "SET NULL"],
  ["profiles", "profile_location_id", "profile_locations", "SET NULL"],
  ["profiles", "profession_id", "professions", "SET NULL"],
  ["profile_photos", "profile_id", "profiles", "CASCADE"],
  ["interest_profile", "profile_id", "profiles", "CASCADE"],
  ["interest_profile", "interest_id", "interests", "CASCADE"],
  ["personality_trait_profile", "profile_id", "profiles", "CASCADE"],
  ["personality_trait_profile", "personality_trait_id", "personality_traits", "CASCADE"],
  ["auth_refresh_sessions", "user_id", "users", "CASCADE"],
  ["auth_refresh_sessions", "social_identity_id", "auth_social_identities", "CASCADE"],
  ["auth_social_identities", "user_id", "users", "CASCADE"],
  ["auth_session_access_tokens", "access_token_id", "personal_access_tokens", "CASCADE"],
  ["auth_session_access_tokens", "session_id", "auth_refresh_sessions", "CASCADE"],
  ["auth_registration_operations", "user_id", "users", "CASCADE"],
  ["profile_photo_operations", "user_id", "users", "CASCADE"],
  ["auth_password_resets", "user_id", "users", "CASCADE"],
  ["auth_password_mail", "reset_id", "auth_password_resets", "CASCADE"],
  ["user_matches", "profile_id", "profiles", "CASCADE"],
  ["user_matches", "matched_profile_id", "profiles", "CASCADE"],
  ["matching_events", "match_id", "user_matches", "CASCADE"],
  ["matching_events", "sender_profile_id", "profiles", "CASCADE"],
  ["matching_events", "recipient_user_id", "users", "CASCADE"],
  ["messages", "sender_profile_id", "profiles", "CASCADE"],
  ["messages", "receiver_profile_id", "profiles", "CASCADE"],
  ["messages", "match_id", "user_matches", "SET NULL"],
  ["message_events", "message_id", "messages", "CASCADE"],
  ["message_events", "recipient_user_id", "users", "CASCADE"],
].map(([table, column, target, rule]) => JSON.stringify([table, column, target, "id", rule]));

// Requires trusted, fully visible metadata and no concurrent DDL through deletion commit.
// The caller owns activation and the surrounding deletion transaction.
export async function assertAccountDeletionSchema(database: WriteDatabase): Promise<void> {
  try {
    const fail = () => { throw new Error(); };
    const tables: string[] = [];
    const edges: string[] = [];
    const columns = new Map<string, string[]>();
    if (database.dialect === "mysql") {
      const config = mysqlConfig();
      if (process.env.NODE_ENV === "production" && !/^ndolo_next_http_\d+_[0-9a-f]{10,32}$/.test(config.database)) fail();
      if (!["127.0.0.1", "::1", "localhost"].includes(config.host) ||
          (config.database !== "ndolo_next_recipe" && !/^ndolo_next_(test|http)_\d+_[0-9a-f]{10,32}$/.test(config.database))) fail();
      const selected = await database.all("SELECT DATABASE() AS name");
      if (selected.length !== 1 || selected[0].name !== config.database) fail();
      const enabled = await database.all("SELECT @@SESSION.foreign_key_checks AS enabled");
      if (enabled.length !== 1 || (enabled[0].enabled !== 1 && enabled[0].enabled !== "1")) fail();
      // Privileged local pilot only: partial metadata cannot prove that no external cascades exist.
      // Never grant production accounts these privileges to work around this guard.
      const privileges = await database.all(`SELECT PRIVILEGE_TYPE AS privilege FROM information_schema.USER_PRIVILEGES
        WHERE GRANTEE = CONCAT(QUOTE(SUBSTRING_INDEX(CURRENT_USER(), '@', 1)), '@', QUOTE(SUBSTRING_INDEX(CURRENT_USER(), '@', -1)))`);
      if (!["SELECT", "TRIGGER"].every((privilege) => privileges.some((row) => row.privilege === privilege))) fail();
      const objects = await database.all(`SELECT TABLE_NAME AS name, TABLE_TYPE AS type, ENGINE AS engine
        FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?`, [config.database]);
      for (const object of objects) {
        if (object.type !== "BASE TABLE" || object.engine !== "InnoDB") fail();
        tables.push(String(object.name));
      }
      if ((await database.all("SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ?", [config.database])).length) fail();
      const metadata = await database.all(`SELECT TABLE_NAME AS table_name, COLUMN_NAME AS name
        FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ?`, [config.database]);
      for (const row of metadata) {
        const table = String(row.table_name);
        columns.set(table, [...(columns.get(table) ?? []), String(row.name)]);
      }
      const links = await database.all(`SELECT k.TABLE_SCHEMA AS source_schema, k.TABLE_NAME AS table_name, k.COLUMN_NAME AS column_name,
        k.REFERENCED_TABLE_NAME AS target, k.REFERENCED_COLUMN_NAME AS target_column,
        k.REFERENCED_TABLE_SCHEMA AS target_schema, k.ORDINAL_POSITION AS position,
        k.CONSTRAINT_NAME AS constraint_name, r.DELETE_RULE AS delete_rule, r.UPDATE_RULE AS update_rule
        FROM information_schema.KEY_COLUMN_USAGE k JOIN information_schema.REFERENTIAL_CONSTRAINTS r
        ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.TABLE_NAME = k.TABLE_NAME AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME
        WHERE (k.TABLE_SCHEMA = ? OR k.REFERENCED_TABLE_SCHEMA = ?) AND k.REFERENCED_TABLE_NAME IS NOT NULL`, [config.database, config.database]);
      const constraints = new Set<string>();
      for (const link of links) {
        const key = JSON.stringify([link.table_name, link.constraint_name]);
        if (link.source_schema !== config.database || link.target_schema !== config.database || Number(link.position) !== 1 || constraints.has(key) ||
            !["RESTRICT", "NO ACTION"].includes(String(link.update_rule))) fail();
        constraints.add(key);
        edges.push(JSON.stringify([link.table_name, link.column_name, link.target, link.target_column, link.delete_rule]));
      }
    } else if (database.dialect === "sqlite") {
      if (process.env.NODE_ENV === "production") fail();
      if ((process.env.DB_CONNECTION ?? "sqlite") !== "sqlite" || process.env.DB_URL !== undefined ||
          !["true", "1"].includes(process.env.DB_FOREIGN_KEYS ?? "true")) fail();
      const path = process.env.DB_DATABASE;
      if (!path?.trim() || path.startsWith("\\\\") || path.startsWith("//")) fail();
      const actual = realpathSync(resolve(path!));
      const temporary = relative(realpathSync(tmpdir()), actual);
      if (actual !== resolve("var/recipe.sqlite") &&
          (!temporary || temporary === ".." || temporary.startsWith("..\\") || temporary.startsWith("../") || isAbsolute(temporary))) fail();
      const attached = await database.all("PRAGMA database_list");
      const main = attached.filter((row) => row.name === "main");
      if (main.length !== 1 || !main[0].file || realpathSync(String(main[0].file)) !== actual ||
          attached.some((row) => !["main", "temp"].includes(String(row.name)))) fail();
      const enabled = await database.all("PRAGMA foreign_keys");
      if (enabled.length !== 1 || enabled[0].foreign_keys !== 1) fail();
      if ((await database.all("SELECT name FROM sqlite_temp_master WHERE type IN ('table','view','trigger')")).length) fail();
      const objects = await database.all("SELECT name, type FROM sqlite_master WHERE type IN ('table','view','trigger')");
      for (const object of objects) {
        if (object.type !== "table") fail();
        if (object.name !== "sqlite_sequence") tables.push(String(object.name));
      }
      // table_xinfo includes generated/hidden columns; table_list distinguishes virtual/shadow tables.
      const kinds = await database.all("PRAGMA table_list");
      if (kinds.some((row) => row.type === "virtual" || row.type === "shadow")) fail();
      for (const table of tables) {
        if (!allowedTables.has(table)) fail();
        const fields = await database.all("SELECT name FROM pragma_table_xinfo(?)", [table]);
        columns.set(table, fields.map((row) => String(row.name)));
        const links = await database.all("SELECT * FROM pragma_foreign_key_list(?)", [table]);
        const constraints = new Set<unknown>();
        for (const link of links) {
          if (link.seq !== 0 || constraints.has(link.id) || link.on_update !== "NO ACTION" || link.match !== "NONE") fail();
          constraints.add(link.id);
          edges.push(JSON.stringify([table, link.from, link.table, link.to, link.on_delete]));
        }
      }
    } else fail();

    if (new Set(tables).size !== tables.length || tables.some((table) => !allowedTables.has(table)) ||
        requiredTables.some((table) => !tables.includes(table))) fail();
    for (const table of tables) {
      // Synthetic SQLite fixtures range from id/name only to the timestamped recipe.
      const contracts = database.dialect === "sqlite" && table === "professions"
        ? ["id name", "id name created_at", tableColumns[table]] : [tableColumns[table]];
      if (!contracts.some((expected) => JSON.stringify(columns.get(table)?.toSorted()) === JSON.stringify(expected.split(" ").sort()))) fail();
    }
    if (JSON.stringify(edges.sort()) !== JSON.stringify([...foreignKeys].sort())) fail();
  } catch {
    // Never expose schema names, connection details, or driver errors to the caller.
    throw new Error("Account deletion is unavailable");
  }
}
