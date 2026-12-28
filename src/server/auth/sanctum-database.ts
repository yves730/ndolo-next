import "server-only";
import { withReadDatabase, type ReadDatabase, type WriteDatabase } from "../database";
import {
  getSanctumTokenLookup,
  verifySanctumPersonalToken,
  type SanctumTokenRecord,
  type SanctumVerificationOptions,
} from "./sanctum";
import { validateManagedAccess } from "./mobile-sessions";

function databaseId(value: string, dialect: ReadDatabase["dialect"]): string | bigint | null {
  if (value.length === 0 || /[^0-9]/.test(value)) return null;
  const id = BigInt(value);
  const maximum = dialect === "sqlite" ? "9223372036854775807" : "18446744073709551615";
  if (id > BigInt(maximum)) return null;
  // SQLite numeric strings can compare as rounded REALs; MySQL accepts exact decimal strings.
  return dialect === "sqlite" ? id : id.toString();
}

function tokenRecord(row: Record<string, unknown> | undefined): SanctumTokenRecord | null {
  if (row === undefined) return null;
  if (
    typeof row.id !== "string" ||
    typeof row.name !== "string" ||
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
    name: row.name,
    tokenable_type: row.tokenable_type,
    tokenable_id: row.tokenable_id,
    token: row.token,
    abilities: row.abilities,
    created_at: row.created_at,
    expires_at: row.expires_at,
  };
}

export async function verifyDatabaseSanctumPersonalToken(
  credential: string,
  options: SanctumVerificationOptions = {},
) {
  if (getSanctumTokenLookup(credential) === null) return null;
  return withReadDatabase((database) => verifySanctumOnDatabase(credential, database, options));
}

export async function verifySanctumOnDatabase(
  credential: string,
  database: ReadDatabase,
  options: SanctumVerificationOptions = {},
  lockToken = false,
) {
  const lookup = getSanctumTokenLookup(credential);
  if (lookup === null) return null;

    const key = lookup.tokenId === null ? lookup.hash : databaseId(lookup.tokenId, database.dialect);
    if (key === null) return null;
    const rows = await database.all(`SELECT CAST(id AS CHAR) AS id, name, tokenable_type,
      CAST(tokenable_id AS CHAR) AS tokenable_id, token, abilities, created_at, expires_at
      FROM personal_access_tokens WHERE ${lookup.tokenId === null ? "token" : "id"} = ? LIMIT 1${lockToken && database.dialect === "mysql" ? " FOR UPDATE" : ""}`, [key]);
    const candidate = tokenRecord(rows[0]);
    if (candidate === null || databaseId(candidate.id, database.dialect) === null) return null;

    const ownerKey = databaseId(candidate.tokenable_id, database.dialect);
    let ownerExists = false;
    if (candidate.tokenable_type === "Modules\\Core\\Models\\User" && ownerKey !== null) {
      const owners = await database.all("SELECT 1 AS present FROM users WHERE id = ? LIMIT 1", [ownerKey]);
      ownerExists = owners.length !== 0;
    }

    const identity = verifySanctumPersonalToken(credential, {
      findById: () => candidate,
      findByHash: () => candidate,
      hasUser: () => ownerExists,
    }, options);
    if (identity && !await validateManagedAccess(database, identity, candidate.name!, options.now ?? new Date(), lockToken)) return null;
    return identity;
}

export async function verifySanctumForWrite(
  credential: string,
  database: WriteDatabase,
  options: SanctumVerificationOptions = {},
) {
  // SQLite's BEGIN IMMEDIATE already serializes writers. MySQL locks account first,
  // then token, matching login rotation and avoiding opposite lock ordering in me.
  if (database.dialect === "sqlite") return verifySanctumOnDatabase(credential, database, options, true);
  const observed = await verifySanctumOnDatabase(credential, database, options);
  if (observed === null) return null;
  const owners = await database.all("SELECT 1 AS present FROM users WHERE id = ? LIMIT 1 FOR UPDATE", [observed.userId]);
  if (owners.length === 0) return null;
  const current = await verifySanctumOnDatabase(credential, database, options, true);
  return current?.userId === observed.userId && current.tokenId === observed.tokenId ? current : null;
}
