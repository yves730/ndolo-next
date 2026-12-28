# Bearer login and logout

## Scope and evidence

This document describes the login/logout target on SQLite/MySQL. The user
decision is authoritative: adapt the backend to the unchanged mobile, not the
reverse. See [the mobile session contract](mobile-session-contract.md) and
[OpenAPI](../contracts/openapi.json). Historical evidence in
[the evolution log](evolution.md) does not validate this new contract.
No new runtime results, live Laravel or published-mobile parity are asserted
before parent verification.

Sources read:

- `../RaiNdolo/Modules/Core/app/Http/Controllers/api/AuthController.php`: `login`, `logout`, `me`.
- `../RaiNdolo/Modules/Core/app/Http/Requests/Api/LoginRequest.php`: required email/password, minimum eight password characters and Laravel `remember` boolean.
- `../Ndolo-Mobile/services/auth/authService.ts`: unwraps `response.data.data`, stores `token`, calls logout without a body and clears local tokens in `finally`.
- [auth/me contract](auth-me.md) and [Sanctum compatibility](sanctum-compatibility.md): existing projection, token verification and owner namespace.

Older scope statements describe earlier lots, not proof that the session target
has shipped. Managed refresh families now form part of the target; cookie
sessions, a logout-all route, reset, OTP, provider login and implicit role/ban
filtering remain outside it. Login MUST return refreshToken in its existing
data envelope so the unchanged mobile can persist both credentials. Refresh
with JSON body proof returns credentials at ROOT, not under data. Existing mobile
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

Login `data` contains exactly the five `me` fields plus `token`, `token_type`
and REQUIRED `refreshToken`:
`user`, nullable `profile`, `subscription_enabled`, nullable
`subscription_alternative_message`, `available_payment_methods`, `token` and
`token_type: "Bearer"`, `refreshToken`. Reuse the complete `projectAuthMe` projection and its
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
format as a client requirement. The independent refresh credential is strictly
lowercase `r1.UUIDv4.hex64`, with UUID version/variant checked and a separate
32-byte random secret. Store only its SHA-256 hash in DB. See the mobile contract
for the exact pattern, stable proof policy and closed root refresh response.

`POST /api/v1/auth/logout` takes no body and requires a single Bearer credential.
Missing, invalid, expired or revoked credentials give 401 with
`WWW-Authenticate: Bearer`. A successful deletion returns 200, not 204.
For a managed PAT, close the current family and revoke ALL its linked PATs and
its refresh proof atomically, scoped by immutable token/family IDs, owner ID and
the exact `Modules\Core\Models\User` model namespace. Other independent sessions
of that owner, other owners and polymorphic models remain untouched. Unmanaged
legacy logout still deletes only the current PAT. A `mobile_session` PAT without
its bridge is denied, never treated as unmanaged. Replaying a revoked access or
refresh credential must fail. Local mobile cleanup in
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
is unnecessary. New token abilities are `["*"]`; unlike the old Laravel static
source, managed accesses have explicit finite expiry. Family absolute lifetime
is `AUTH_REFRESH_TTL_SECONDS` (default `2592000`, 30 days) and access lifetime
is `AUTH_ACCESS_TTL_SECONDS` (default `900`, 15 minutes), clipped to the family
deadline. Configuration ranges are owned by the parent backend implementation;
invalid configuration fails safely before revocation. Existing global expiry
policy still applies. No remember-dependent expiry, sliding deadline or
reactivation. Family proof stays stable until revocation/expiry; body refresh
does not revoke valid sibling accesses, allowing parallel 401 recovery without
mobile singleflight. This intentionally retains stolen-proof replay risk until
revocation/expiry, not a promise of refresh rotation/replay detection.
Production TLS is mandatory; SecureStorage is a client-side defense that the
backend cannot implement on behalf of the unchanged AsyncStorage client.
Prefixes must be at most 128 printable ASCII characters without comma/whitespace;
an invalid configuration fails before any old token is revoked.

The write sequence must preserve these boundaries:

1. Parse and validate input, atomically admit against shared counters, read the candidate account/hash and perform bounded password verification outside the write transaction.
2. Start the write transaction and lock/recheck the account identity and unchanged stored password hash. Never issue a token using a stale verified password after a concurrent password change.
3. Project the entire `projectAuthMe` DTO, including profile relations and public settings, within that transaction before revoking tokens.
4. Revoke ALL prior managed families AND personal access tokens for that account ID AND exact owner model namespace. Create a new family with SHA-256 fingerprint of the stored user password hash, absolute deadline and hashed refresh secret; insert the mobile_session PAT and its family link atomically. Preserve unrelated owners/models.
5. Commit all session changes or none. Only then return the complete success DTO and both plaintext credentials; never log them.

A projection failure, changed-hash recheck failure, delete/insert failure or
commit failure must never leave a partially rotated session or return success.
Rate counters are separate admission state and may remain consumed after a
failed login transaction. Laravel currently commits rotation before constructing
its success payload; preventing that post-commit payload failure is an explicit
correction, not an accidental compatibility difference.

Logout must revalidate the immutable token/owner/family under its transaction.
Test owner/model/link swaps and concurrent revocation so no unrelated row can
be deleted by token ID alone. All session operations lock owner/user before
family/session, then token rows. Me/profile/logout and both refresh branches
must reject revoked/expired/password-invalid families; store
`SHA256(storedUserPasswordHash)` and invalidate family plus all its accesses
on password-hash change. Missing bridge for name `mobile_session` denies access.
Hash incompatibility and storage/native failures remain safe 503 without logs.

Presence of JSON `refreshToken` selects authoritative body proof, even with an
expired or valid Bearer: invalid proof is 401, never Bearer fallback. Without
that field the existing Bearer-only rotation retains its nested envelope,
abilities, explicit absolute expiry and family attachment if managed, with no
unknown plaintext refresh credential returned. Body refresh returns ONLY root
`token`, stable `refreshToken`, `token_type: "Bearer"`. It issues/links atomically
without revoking valid siblings or extending family life. A shared session
window admits 30 successful refresh attempts per 60 seconds across workers
and managed branches, then 429/Retry-After; failures/rollbacks do not count as
successful issuance. Expired accesses cannot authenticate, but active family
proof recovers. See the mobile contract for all failure and concurrency cases.

## Migration and recipe boundaries

Historical migration `003` covers shared login counters only; retain existing
migration checksums. Managed families, password fingerprints, PAT bridges and
session refresh quotas require additive SQLite/MySQL persistence owned by the
parent implementation, not a claim that 003 already provides them. Do not seed
credentials or expand public recipe fixtures into real authentication accounts.
No users, passwords or tokens belong in public recipe seeds. Synthetic fixtures
belong only in isolated test databases. Counter keys are pseudonymous, not
anonymous. No raw credential/hash/private payload values belong in logs.

## Validation checklist

The following remains the acceptance checklist; completed evidence is listed
separately below so unexecuted environments are not mistaken for passed tests.

1. Validate OpenAPI JSON and response schemas with the external auth/me alias registered; accept profile-null and full-profile login with REQUIRED refreshToken, reject missing refreshToken, extra fields, missing settings and malformed credentials. Validate closed root body-refresh versus nested Bearer-only oneOf. Preserve public-reference and me contracts.
2. Exercise real HTTP login parsing: media type, malformed JSON, bounded streaming with missing/false length, exact 16 KiB boundary, required fields, password 8/1024 boundaries, Laravel remember values and boolean alias. Confirm 400/413/415/422 and cache headers.
3. Verify supported synthetic bcrypt (including PHP `$2y$`) and Argon hashes with correct/wrong passwords; reject malformed/unsupported and over-budget hashes as 503 before unbounded native work. Confirm no rehash and maximum four active native calls.
4. Compare unknown-email and wrong-password 401 bodies; verify successful login has exactly the full me DTO plus Bearer token/type and refreshToken. Exercise accounts without profiles and with no additional role/ban filter.
5. Check five account attempts and sixty global attempts per fixed window, including successful attempts; verify the next request gets 429, integer `Retry-After`, recovery after rollover, validation failures not counted, lowercase-email pseudonyms, spoofed XFF ignored, shared counters across independent workers and concurrent admission without overshoot.
6. Login with prior same-owner families/PATs and unrelated owners/models. Verify all same-owner families/PATs are revoked, unrelated rows survive, only hashes are persisted, prefix participates in verification, abilities are *, finite access expiry is clipped to absolute family expiry and remember flags do not change TTL.
7. Inject profile/settings failures, changed password between verify and lock, token deletion/insertion failure and transaction failure. Confirm 503 without leaked details or partial rotation. Test concurrent logins under each engine's locking semantics.
8. Exercise native JSON body refresh without Bearer and with expired Bearer, invalid body proof with valid Bearer (401, no fallback), stable proof under concurrent 401s, sibling access survival, shared quota/Retry-After, absolute deadlines and password invalidation. Verify managed logout closes only current family/all linked PATs, legacy logout only current PAT, missing bridge denies and rollback is atomic.
9. Apply/rerun additive migrations and recipe setup, retaining prior checksums and no seeded credentials. Parent must run lint, typecheck, standard/MySQL tests, build and native-protocol HTTP journeys. Separate those results from actual phone UI/offline/503 acceptance.

## Evidence boundary

No test totals or completed results are asserted for this new contract until
parent verification. Historical login-only evidence is not evidence of managed
refresh recovery. PHP fixtures must stay synthetic and low-cost, not recommended
production settings; native bcrypt/Argon availability and stored hash budgets
must be checked before rollout. Native API protocol testing does not prove
all phone UI, identity reconstruction or offline/503 behavior. Those independent
limitations cannot be fixed by server transport and are not a demand to change
mobile wire handling. No mobile file is edited here.
