import "server-only";
import { withReadOnlyDatabase } from "../sqlite";
import {
  verifySanctumPersonalToken,
  type SanctumTokenRecord,
  type SanctumVerificationOptions,
} from "./sanctum";

function sqliteId(value: string): bigint | null {
  const id = BigInt(value);
  return id >= BigInt(0) && id <= BigInt("9223372036854775807") ? id : null;
}

function tokenRecord(row: Record<string, unknown> | undefined): SanctumTokenRecord | null {
  if (row === undefined) return null;
  if (
    typeof row.id !== "string" ||
    typeof row.tokenable_type !== "string" ||
    typeof row.tokenable_id !== "string" ||
    typeof row.token !== "string" ||
    (row.abilities !== null && typeof row.abilities !== "string") ||
    (row.created_at !== null && typeof row.created_at !== "string") ||
    (row.expires_at !== null && typeof row.expires_at !== "string")
  ) {
    throw new Error("Incompatible Sanctum token storage");
  }
  return {
    id: row.id,
    tokenable_type: row.tokenable_type,
    tokenable_id: row.tokenable_id,
    token: row.token,
    abilities: row.abilities,
    created_at: row.created_at,
    expires_at: row.expires_at,
  };
}

export function verifySqliteSanctumPersonalToken(
  credential: string,
  options: SanctumVerificationOptions = {},
) {
  return withReadOnlyDatabase((database) => {
    // CAST to text preserves BIGINT identities without converting them to JS numbers.
    const projection = `SELECT CAST(id AS TEXT) AS id, tokenable_type,
      CAST(tokenable_id AS TEXT) AS tokenable_id, token, abilities, created_at, expires_at
      FROM personal_access_tokens`;
    const byId = database.prepare<[bigint], Record<string, unknown>>(`${projection} WHERE id = ?`);
    const byHash = database.prepare<[string], Record<string, unknown>>(`${projection} WHERE token = ?`);
    const user = database.prepare<[bigint], { present: number }>("SELECT 1 AS present FROM users WHERE id = ?");

    return verifySanctumPersonalToken(credential, {
      findById(id) {
        const key = sqliteId(id);
        return key === null ? null : tokenRecord(byId.get(key));
      },
      findByHash(hash) {
        return tokenRecord(byHash.get(hash));
      },
      hasUser(id) {
        const key = sqliteId(id);
        return key !== null && user.get(key) !== undefined;
      },
    }, options);
  });
}
