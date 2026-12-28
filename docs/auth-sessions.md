# Bearer login and logout

## Scope and evidence

This document describes the implemented login/logout contract on SQLite/MySQL.
Local results are recorded below and in [the evolution log](evolution.md).
No live Laravel, production-data or published-mobile parity is asserted.

Sources read:

- `../RaiNdolo/Modules/Core/app/Http/Controllers/api/AuthController.php`: `login`, `logout`, `me`.
- `../RaiNdolo/Modules/Core/app/Http/Requests/Api/LoginRequest.php`: required email/password, minimum eight password characters and Laravel `remember` boolean.
- `../Ndolo-Mobile/services/auth/authService.ts`: unwraps `response.data.data`, stores `token`, calls logout without a body and clears local tokens in `finally`.
- [auth/me contract](auth-me.md) and [Sanctum compatibility](sanctum-compatibility.md): existing projection, token verification and owner namespace.

Older scope statements in those documents describe their earlier lots, not proof
that the session target here has shipped. No cookie sessions, logout-all route,
refresh, reset, OTP, provider login or implicit role/ban filtering is added here.
The mobile refresh flow remains a separate lot. Its optional `refreshToken`
handling does not justify returning a refresh token from login. Existing mobile
response logging and Laravel request logging are not behavior to reproduce:
passwords, credentials and complete private payloads must not be logged.

## HTTP contract

Every response, including errors, has `Cache-Control: private, no-store`.

`POST /api/v1/auth/login` is public and accepts an `application/json` object.
Bound the streamed body to 16 KiB (16384 bytes), even without a truthful
`Content-Length`. Unsupported media type gives 415, malformed JSON gives 400 and
an oversized body gives 413. Valid JSON with invalid fields gives 422.

| Field | Accepted values |
| --- | --- |
| `email` | Required valid email string; do not validate account existence |
| `password` | Required string, 8 through 1024 characters |
| `remember` | Optional Laravel boolean: `true`, `false`, `0`, `1`, `"0"`, `"1"` |
| `rememberMe` | Optional boolean alias used by clients |

Neither remember field changes persistence, token expiry or cookie state.
Do not accept textual `"true"`/`"false"` as Laravel booleans or silently coerce
passwords. Preserve password bytes for verification.

Exact JSON messages below use ASCII Unicode escapes; decoded French retains its
accents. The rate-limit message intentionally remains ASCII.

| Status | Body |
| --- | --- |
| 200 login | `{"success":true,"message":"Connexion r\u00e9ussie","data":{...}}` |
| 401 login | `{"success":false,"message":"Identifiants incorrects"}` |
| 422 login | `{"message":"Les donn\u00e9es fournies sont invalides.","errors":{"field":["validation message"]}}` |
| 429 login | `{"success":false,"message":"Trop de tentatives. Reessayez plus tard."}` |
| 200 logout | `{"success":true,"message":"D\u00e9connexion r\u00e9ussie"}` |
| 401 logout | `{"message":"Unauthenticated."}` |
| 503 either | `{"success":false,"message":"Service temporarily unavailable"}` |

The 422 `errors` object maps failing field names to nonempty arrays of strings;
it is not a `success:false` envelope. Unknown email and wrong password both give
the identical 401 body: deliberately remove the Laravel `exists:users,email`
enumeration leak. This is response-shape parity, not a claim of equal timing.
The safe 503 reuses `ReferenceUnavailable`, without SQL, hash, exception or account
details. OpenAPI leaves the parser-error bodies unspecified, not invented.

Login `data` contains exactly the five `me` fields plus `token` and `token_type`:
`user`, nullable `profile`, `subscription_enabled`, nullable
`subscription_alternative_message`, `available_payment_methods`, `token` and
`token_type: "Bearer"`. Reuse the complete `projectAuthMe` projection and its
public settings semantics, dates, exclusions and failure behavior. Do not return
only an account stub or silently replace a failed profile/settings read.

OpenAPI references `./auth-me-response.schema.json#/$defs/user` and
`#/$defs/profile` through that same external file, without copying profile
definitions. Login defines its own closed `data` object: adding tokens with
`allOf` over the already closed `me.data` would reject valid responses. The test
resolver must register the auth/me schema under the external filename alias
with `addSchema`, despite its existing URN `$id`.

The wire token matches `^[0-9]+\|[^\s,]+$`: decimal ID, pipe, nonempty opaque
secret without whitespace or commas. Do not fix its length or expose a CRC
format as a client requirement. No `refreshToken` is returned.

`POST /api/v1/auth/logout` takes no body and requires a single Bearer credential.
Missing, invalid, expired or revoked credentials give 401 with
`WWW-Authenticate: Bearer`. A successful deletion returns 200, not 204.
Only the current token is deleted, scoped by token ID, owner ID and the exact
`Modules\Core\Models\User` model namespace. Other tokens, owners and polymorphic models remain
untouched. Replaying the deleted credential must fail. Local mobile cleanup in
`finally` is not evidence of server-side revocation when the server returns 503.

## Resource bounds and password verification

Use database-backed fixed windows shared by all workers and both database
adapters: at most five validated request attempts per account and sixty globally
per sixty seconds. Count successful logins as well as failed credentials; input
validation failures do not consume these counters. Admission is before hashing,
atomic under concurrency, and not reset by successful authentication.
Rate-limited responses include `Retry-After` as integer seconds until admission
can resume. Counter storage failure fails safely with 503, not unlimited access.

Account counter keys are SHA-256 pseudonyms of lowercased email, never plaintext
email. These are pseudonymous identifiers, not anonymous data. Do not derive a
trusted caller identity from client-controlled `X-Forwarded-For`. The global
counter is shared, not an attacker-controlled per-IP bucket.

Limit concurrent native verification calls to four per process in addition to
the shared counters. Use established `bcrypt` and `argon2` libraries; support PHP
`$2y$` bcrypt interoperability without a custom password algorithm. Admit bcrypt
costs only in `4..16`; Argon memory at most `262144` KiB, time at most `10` and
threads at most `8`. Validate stored hash syntax and resource parameters before
invoking native work. Malformed, unsupported or over-budget stored hashes and
native verifier failures are safe 503 errors, not incorrect-password 401s.
No plaintext comparison fallback and no automatic password rehash on login.
A missing account or an account without a local password (NULL/empty, such as
social-only authentication) receives the generic 401 after dummy verification.
This is distinct from an unsupported nonempty stored hash. The dummy bcrypt
comparison reduces the obvious fast unknown-account path but does not guarantee
identical timing for accounts with different algorithms or costs.

The shared global budget also counts account-limited refusals while global
capacity remains. The operational thresholds are conservative recipe values,
not a production sizing guarantee. Account limits can temporarily deny service
to an account under targeted attempts. Production still needs calibrated edge
limits, slow-request timeouts, TLS and a trusted-proxy policy; XFF is not trusted.

## Token lifecycle and atomicity

Generate each secret from 32 cryptographically random bytes encoded as hex,
with configured `SANCTUM_TOKEN_PREFIX` included in the secret. Store only the
SHA-256 hash of the complete prefixed secret; return `id|secret` only after
commit. Sanctum verifies that hash, so duplicating its CRC entropy decoration
is unnecessary. Token abilities are `["*"]` and `expires_at` is NULL, matching
the current manual source. Existing verifier/global expiry policy still applies;
NULL is not a promise to bypass that policy. No remember-dependent expiry.
Prefixes must be at most 128 printable ASCII characters without comma/whitespace;
an invalid configuration fails before any old token is revoked.

The write sequence must preserve these boundaries:

1. Parse and validate input, atomically admit against shared counters, read the candidate account/hash and perform bounded password verification outside the write transaction.
2. Start the write transaction and lock/recheck the account identity and unchanged stored password hash. Never issue a token using a stale verified password after a concurrent password change.
3. Project the entire `projectAuthMe` DTO, including profile relations and public settings, within that transaction before revoking tokens.
4. Revoke ALL personal access tokens for that account ID AND exact owner model namespace, then insert the replacement token with a bound owner and hashed secret.
5. Commit all session changes or none. Only then return the complete success DTO and plaintext credential; never log it.

A projection failure, changed-hash recheck failure, delete/insert failure or
commit failure must never leave a partially rotated session or return success.
Rate counters are separate admission state and may remain consumed after a
failed login transaction. Laravel currently commits rotation before constructing
its success payload; preventing that post-commit payload failure is an explicit
correction, not an accidental compatibility difference.

Logout must revalidate the immutable authenticated token/owner under its write
transaction and delete only that credential. Test owner/model swaps and concurrent
revocation so the implementation cannot delete an unrelated row by token ID alone.
All write-side session operations lock account before token rows on MySQL.
Me/logout first observe the credential, lock that owner, then verify it again
under token lock. This avoids an inverted lock order against login rotation.

## Migration and recipe boundaries

Migration `003` is additive and limited to the minimal shared rate-counter schema
needed by this lot; retain existing migration checksums. Provide only the minimal
SQLite/MySQL recipe plumbing for those counters. Do not expand this into a full
user/token migration or seed credentials. No users, passwords or tokens belong
in public recipe seeds. Synthetic authentication fixtures belong only in isolated
test databases. The implemented 003 migration preserves the 001/002 checksums.
Its bucket keys are pseudonymous, not anonymous; stale rows are pruned on window
rollover with a one-day retention threshold. No real credential is seeded.

## Validation checklist

The following remains the acceptance checklist; completed evidence is listed
separately below so unexecuted environments are not mistaken for passed tests.

1. Validate OpenAPI JSON and response schemas with the external auth/me alias registered; accept profile-null and full-profile login responses, reject extra fields, missing settings, malformed tokens and refresh tokens. Preserve all existing public-reference and `me` contracts.
2. Exercise real HTTP login parsing: media type, malformed JSON, bounded streaming with missing/false length, exact 16 KiB boundary, required fields, password 8/1024 boundaries, Laravel remember values and boolean alias. Confirm 400/413/415/422 and cache headers.
3. Verify supported synthetic bcrypt (including PHP `$2y$`) and Argon hashes with correct/wrong passwords; reject malformed/unsupported and over-budget hashes as 503 before unbounded native work. Confirm no rehash and maximum four active native calls.
4. Compare unknown-email and wrong-password 401 bodies; verify successful login has exactly the full `me` DTO plus Bearer token. Exercise accounts without profiles and with no additional role/ban filter.
5. Check five account attempts and sixty global attempts per fixed window, including successful attempts; verify the next request gets 429, integer `Retry-After`, recovery after rollover, validation failures not counted, lowercase-email pseudonyms, spoofed XFF ignored, shared counters across independent workers and concurrent admission without overshoot.
6. Login with multiple existing same-owner tokens and unrelated owners/models. Verify all same-owner tokens are revoked, unrelated rows survive, only the new secret hash is persisted, prefix participates in verification, abilities are `*`, expiry is NULL and remember flags do not change it.
7. Inject profile/settings failures, changed password between verify and lock, token deletion/insertion failure and transaction failure. Confirm 503 without leaked details or partial rotation. Test concurrent logins under each engine's locking semantics.
8. Use the issued token for real HTTP `me`, logout without a body, then replay both `me` and logout to observe 401. Verify other-owner/model tokens survive, invalid/expired credentials cause no deletion, and storage failure returns safe 503 without a partial delete.
9. Apply and rerun migration 003 and recipe setup; confirm idempotence, unchanged 001/002 checksums, minimal counters and no seeded users/tokens. Run lint, typecheck, standard tests, MySQL integration tests, build and the expanded `test:auth:http` journey.

## Verified local results

- `npm run check`: lint, TypeScript, 320 standard tests and production build passed.
- `npm run test:mysql`: 47 MariaDB 10.11 tests passed, including 12 session cases.
- 53 password tests use independent PHP bcrypt/Argon fixtures, including Unicode.
- SQLite tests verify projection/insertion failure rollback, changed password
  rejection, owner/model isolation, bounded parsing and shared account/global quotas.
- MariaDB tests also verify simultaneous rotations, consistent login/me locks,
  concurrent quota reservation and rollback of insertion/deletion failures.
- `npm run test:auth:http`: real production server login -> me -> logout -> 401,
  safe 503 on storage failure and quota 429/Retry-After, on a temporary database.
- Migration and public seed reruns verified checksums without overwrites.

PHP-generated fixtures are synthetic and low-cost for testing, not recommended
production password settings. The test does not create usable accounts in the
main recipe. Live Laravel, remote MySQL CI and published-mobile parity still
require their own evidence. Native bcrypt/Argon binaries must be available for
the target Node/platform, and persisted hash parameters must be checked before rollout.
