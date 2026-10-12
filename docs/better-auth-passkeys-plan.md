# Better Auth passkeys implementation plan

Interim Local Auth already gates the homelab beta app. This post-foundation plan describes how to migrate or supersede that interim state with Better Auth, passkeys, users, invites, and recovery.

## Current auth state

Implemented now:

- setup-token first-admin bootstrap.
- scrypt password hashing in `lib/local-auth.js`.
- 30-day HttpOnly/SameSite session cookie.
- full app/API/media route gate.
- account/setup-token rate limiting.
- setup token and auth state excluded from backups/restore/diagnostics.

Better Auth remains the preferred Auth v2 path because it brings a maintained auth core and passkey plugin.

## Implementation sequence

1. **Dependency/Docker PR**
   - Add `better-auth`, `@better-auth/passkey`, and `better-sqlite3`.
   - Prove Docker build on the production image.
   - Keep `server.js` CommonJS and isolate Better Auth in ESM files.

2. **ESM boundary PR**
   - Add `lib/auth-v2/auth.mjs`.
   - Mount `/api/auth/*` before app JSON body parser where Better Auth needs raw handler behavior.
   - Add `/api/auth/ok` smoke test.

   > **Superseded by the A2-05..A2-09 implementation.** Local Auth owns `/api/auth/*`; Auth v2 is
   > namespaced under `/api/auth-v2/*` (readiness probe `/api/auth-v2/ok`). Any future Better Auth
   > handler must mount under `/api/auth-v2/*`, never `/api/auth/*`. See the A2-09.3 section below.

3. **Schema/storage PR**
   - Store Better Auth DB under `NOTES_DIR/auth/auth.db`.
   - Keep `lib/auth-data-protection.js` exclusions.
   - Add migration/bootstrap command or startup migration with tests.

4. **Session migration/supersession PR**
   - Decide whether to migrate interim users/sessions or force one-time re-login.
   - Recommended: migrate the first admin username/password hash only if feasible; otherwise require setup-token rebootstrap and clearly document it.
   - Do not keep two active auth systems long-term.

5. **Passkeys PR**
   - Configure `AUTH_RP_ID` and allowed origins explicitly.
   - Require secure context except localhost.
   - Add passkey registration UI; add list/delete UI only if the app-owned list/delete service is
     implemented (see the A2-09.3a architecture below), otherwise defer those controls.
   - Preserve password fallback until passkeys are proven.

6. **Users/invites/recovery PR**
   - Multiple admin-equivalent users.
   - Invite flow.
   - SMTP reset email flow using env-only credentials.
   - Existing username-only users get email backfill prompt when SMTP is configured.

## Required tests

- Docker build with native `better-sqlite3`.
- Auth route mounted before body parser (applies only to a future authentication cutover if a
  raw handler is ever mounted; the A2-09.3a registration proxy mounts no handler — see below).
- Session required for app/API/media.
- Passkey RP/origin mismatch failures.
- Localhost passkey dev path.
- Invite token single-use/expiry.
- Reset token single-use/expiry and session revocation.
- No user enumeration on recovery request.
- Backup/restore/diagnostics still exclude auth DB/tokens.

## Non-goals for Auth v2

- Public SaaS roles/permissions.
- Self-service public signup.
- Storing SMTP/API provider keys in the UI.
- Moving managed demo public access before demo isolation and auth are verified.

## Decision point before coding

Before adding dependencies, decide whether Auth v2 should:

1. replace interim Local Auth immediately after migration, or
2. run behind a feature flag until passkeys/invites/recovery all land.

Recommendation: feature flag until passkeys and recovery are tested, then remove interim auth in one cleanup PR.

## A2-09.3 — passkey registration (safe, non-cutover) and the separately owner-gated sign-in cutover

Status of the merged, inert foundations (behind `AUTH_V2_ENABLED='1'`, Local Auth still the sole
session authority):

- **A2-09.1 (PR #269):** pure secure-context *eligibility* determination and a flag-gated
  `GET/HEAD /api/auth-v2/passkey/capability` endpoint with plain-HTTP LAN capability messaging.
  Derives only from the trusted `BETTER_AUTH_BASE_URL`; imports no adapter; issues no session.
- **A2-09.2 (PR #270):** the `@better-auth/passkey` plugin configured in the flag-gated adapter and
  strict `passkey`-table schema validation. No handler is mounted; nothing authenticates.

### Preferred architecture — programmatic registration proxy (verified, no handler mount)

Empirically verified against `@better-auth/passkey@1.6.23` (route enumeration + source in
`dist/index.mjs`):

- Passkey routes under the `/api/auth-v2` basePath are `/passkey/generate-register-options`,
  `/passkey/verify-registration`, `/passkey/generate-authenticate-options`,
  `/passkey/verify-authentication`, `/passkey/list-user-passkeys`, `/passkey/delete-passkey`,
  `/passkey/update-passkey`.
- Registration supports `registration.requireSession: false` with a
  `resolveUser({ ctx, context })` callback returning `{ id, name, displayName }`; `context` is the
  request's `context` query value. `resolveUser` runs during **option generation**, not verification.
- `generate-register-options` creates a verification record and sets a signed passkey **challenge
  cookie** (logical key `better-auth-passkey`; Better Auth applies its configured/default name and
  secure cookie prefixes, so the proxy must **derive and parse the effective cookie name** rather
  than hard-coding it). This is *not* a session cookie. `verify-registration` consumes that
  challenge, may invoke `afterVerification`, and inserts the credential row; it does **not** call
  `createSession`/`setSessionCookie`, so no Better Auth **session** row or session cookie is issued.
  Only `verify-authentication` issues a session. Note Better Auth persists the raw `context` in its
  verification record, so the bridge token must be inert/consumed by then (item 6).

Therefore the secure, reversible way to ship **registration** does **not** mount the raw handler
at all:

1. **No `toNodeHandler` mount.** Do not mount Better Auth's HTTP handler. That keeps
   `generate-authenticate-options` / `verify-authentication` (the session-issuing routes)
   **unreachable by construction** — they are never exposed. Tests assert an explicit **route
   matrix**: unproxied Better Auth authentication/management paths (e.g.
   `/api/auth-v2/passkey/verify-authentication`, `generate-authenticate-options`,
   `list-user-passkeys`, `delete-passkey`, `update-passkey`) return 404; the proxy-owned
   registration paths behave as the Owner-gated proxy (not a raw handler); the pre-existing
   `/api/auth-v2/passkey/capability` and `/api/auth-v2/ok` keep their current behavior.
2. **Local-Auth + Owner-gated Express proxy routes** (mounted in the normal domain-route position,
   *after* `localAuthGate`, `terrariumScoping`, `arcadiaScopePolicy`, `authorizationGate`, and
   `apiMutationGuard`) call the Better Auth server API programmatically —
   `auth.api.generatePasskeyRegistrationOptions(...)` and `auth.api.verifyPasskeyRegistration(...)`
   — only when `AUTH_V2_ENABLED='1'` and a passkey-registration flag is on. Add both routes to the
   centralized authorization policy (Owner-only) so the route-inventory contract covers them.
   Because direct `auth.api.*` dispatch bypasses Better Auth's router `originCheckMiddleware` and
   its HTTP `onRequest` rate limiter, the proxy MUST enforce its own protections (item 5); Better
   Auth's `trustedOrigins` and `apiMutationGuard` alone are insufficient (`apiMutationGuard` does
   not cover GET, trusts request `Host`, and permits requests without Origin/Referer).
3. **Challenge-cookie relay bound to the owner, never the full browser cookie.** The proxy captures
   **only** the effective passkey challenge `Set-Cookie` from option generation, returns it to the
   browser, and on verification forwards **only** that single challenge cookie into the `auth.api`
   call. It MUST NOT pass the browser's full `Cookie` header into Better Auth — otherwise
   `getSessionFromCtx` could consume/refresh an existing Better Auth session and bypass
   `resolveUser`. Because `resolveUser` runs at generation but not verification, the proxy MUST also
   persist its own **ceremony record** binding a hash of the issued challenge cookie to the
   immutable Local Auth owner/session identity, and check + **atomically consume** that record
   before invoking verification — so a stolen challenge cookie cannot complete registration for
   another account. Assert no Better Auth session row/cookie is produced by either call.
4. **Owner→Better Auth user bridge without a session.** Configure the plugin with
   `registration.requireSession: false` and a `resolveUser` that validates a bridge context token
   (item 6) and maps it to an **idempotent one-per-owner** Better Auth user row. The bridged user
   row must exist before the passkey FK insert, be created race-safe/idempotently, and carry **no**
   password account, verified-email claim, session, or pre-existing passkey. (A successful
   registration does, by definition, create the new passkey credential row.)
5. **Proxy-owned origin + rate-limit enforcement.** On BOTH the generation `GET` and the
   verification `POST`, validate the request `Origin` against the exact configured allow-list
   (`AUTH_ALLOWED_ORIGINS`, fallback the validated `BETTER_AUTH_BASE_URL` origin; every entry HTTPS
   or loopback), rejecting missing/untrusted origins; apply proxy-owned Owner- and IP-keyed rate
   limits to option generation and verification; and pass only an explicit allow-list of headers
   into the `auth.api` call. RP/origin for the plugin still come only from trusted config
   (A2-09.2 `resolvePasskeyOptions`), never a request `Host`/`Origin`. Treat A2-09.1
   `evaluatePasskeyCapability` as configured-origin eligibility/UI guidance only, not request-origin
   enforcement.
6. **Bridge context token contract.** The proxy mints the context **server-side** for the
   authenticated Local Auth Owner and **rejects any client-supplied context**. The token is
   CSPRNG-generated, TTL-bound, atomically consumed during option generation, bound to the immutable
   Local Auth owner/session identity, and never logged. Only the **live bridge-token store** holds a
   hash of the token; the raw `context` that Better Auth persists in its verification record is by
   then already consumed, inert, TTL-bounded, and is deleted together with the challenge/ceremony
   record.
7. **List/delete are app-owned, not Better Auth session calls.** `auth.api.listPasskeys` /
   `auth.api.deletePasskey` require `sessionMiddleware`, so a bridged user alone cannot invoke them.
   Either **defer** list/delete (and the corresponding UI), or implement an **app-owned** passkey
   storage/read/delete service keyed by the bridged owner id with explicit ownership checks and no
   Better Auth session creation. The register/list/delete UI controls are conditional on whichever
   of these is implemented.
8. **Browser ceremony targets the proxy only.** The browser calls **only** the Owner-gated Express
   proxy endpoints. The stock `@better-auth/passkey` client hardcodes Better Auth passkey paths, so
   either the proxy owns those exact paths or the frontend uses custom `fetch` + WebAuthn
   orchestration; no raw Better Auth handler endpoint is ever contacted.
9. **Local Auth stays the sole session authority; account access is unaffected.** No Local Auth
   route or session behavior changes; the flag is off by default; the regression harness proves
   setup/login/status/logout/recover are unchanged with `AUTH_V2_ENABLED='1'`.
10. **UI (designer).** A passkey **registration** control on the account/settings surface, shown
    only on secure-context-eligible origins, with password sign-in kept first-class; list/delete
    controls only when the app-owned list/delete service (item 7) is implemented.

### Passkey authentication (sign-in) — owner-gated cutover design (A2-09.3c)

Passkey **authentication** is the only part that establishes an app session, so it stands up a
second session authority — the **Auth v2 cutover** hard pause. It requires explicit owner sign-off
and a rollback window. This section is the reviewed *design*; implementing it is a separate,
explicitly-authorized step, and **activating** it in production (setting the flag + a coordinated
runtime restart) is a further owner action. The design keeps Local Auth authoritative and the
password + setup-token break-glass path fully working throughout.

#### Non-negotiable invariants

1. **Default-off and reversible.** A new, independent flag `AUTH_V2_PASSKEY_SIGNIN` (exact value
   `1`, and only when `AUTH_V2_ENABLED=1`) gates every sign-in path. With it off, nothing changes:
   password login is unaffected and no passkey sign-in route exists. Merging the code inert changes
   no account access; only the owner setting the flag activates it.
2. **Local Auth remains the session authority.** A successful passkey assertion results in a normal
   **Local Auth** session (the existing `tt_session` cookie via `lib/local-auth.js`), NOT a Better
   Auth session presented to the app. Better Auth is used only to *verify the WebAuthn assertion*;
   the app never trusts a Better Auth session cookie as an app session. There is exactly one app
   session mechanism before, during, and after cutover.
3. **Password path always available.** Password login and `SETUP_TOKEN` break-glass recovery keep
   working the entire time; passkey sign-in is strictly additive. There is no state in which the
   only way in is a passkey.

#### Credential store: no scrypt migration prerequisite

Passkey verification does **not** need a Better Auth password account, so no scrypt→Better Auth
password migration is a prerequisite for sign-in — and creating one would contradict the merged
A2-09.3a invariant that the bridged user has no password account. The existing verification bridge
is retained only as **migration evidence**, not as a sign-in dependency. Any *future* password
migration is a separate effort: it must use a supported Better Auth account API, preserve the Local
Auth scrypt hash intact (no weakening of the password store), expose no route and issue no session,
and never log plaintext or hashes.

#### Sign-in flow (programmatic proxy, mirroring A2-09.3a — no raw handler mount)

Reuse the A2-09.3a pattern: do **not** mount Better Auth's `toNodeHandler`. Two Express proxy routes,
enabled only under `AUTH_V2_PASSKEY_SIGNIN`, call `auth.api.*` programmatically so the
session-issuing surface is never network-exposed as a raw handler:

1. `POST /api/auth-v2/passkey/signin/options` → calls
   `auth.api.generatePasskeyAuthenticationOptions(...)`; returns the WebAuthn request options plus
   an opaque, server-retained challenge handle (same challenge-cookie-server-side + ceremony-record
   pattern as registration; the HttpOnly Better Auth challenge cookie never reaches the browser).
2. `POST /api/auth-v2/passkey/signin/verify` → atomically consumes the single-use ceremony record,
   relays only the challenge cookie to `auth.api.verifyPasskeyAuthentication(...)`, then mints a
   Local Auth session (see session bridging below).

**Routing / gating.** These routes are **pre-session** (the caller is not yet authenticated). The
existing `localAuthGate` (`lib/middleware/local-auth-gate.js`) rejects unauthenticated requests, so
the design must *conditionally exempt exactly these two paths* from `localAuthGate` — and create that
exemption **only while both `AUTH_V2_ENABLED=1` and `AUTH_V2_PASSKEY_SIGNIN=1`**. They remain
`PUBLIC` in the centralized authorization policy and still pass the normal mutation/origin
middleware. With the flag off, neither the routes nor their gate exemption exist. This is the precise
meaning of "inert merge": no route, no exemption, no behavior change until the owner sets the flag.

**Hardening (public allocation surface).** Because options-generation allocates memory/DB ceremony
records for unauthenticated callers, list every mitigation explicitly:

- Strict **required-Origin** check on both POSTs against a proxy-owned exact-origin allow-list
  (trusted config only, never request `Host`/`Origin`) — this is the CSRF defense for the
  pre-session POSTs; the `auth.api` path bypasses Better Auth's own origin/rate-limit middleware.
- The verified assertion origin must equal the exact validated request origin the ceremony was
  bound to (bind ceremony → origin at options time; re-check at verify time).
- IP-keyed rate limits (global + trusted-proxy-aware) **and** per-credential limits, kept
  **independent** from password/recovery limiters so passkey abuse can never lock out password login.
- Bounded ceremony TTL and a bounded cap on outstanding options/verification records; bounded
  request bodies and credential-ID lengths; `Cache-Control: no-store` on both responses.
- Single-use challenge handle bound to the challenge-cookie hash **and** the exact origin.
- Non-enumerating, constant-shaped responses whether or not a passkey/user exists.
- **User verification required:** Better Auth 1.6.23 generates with `userVerification: 'preferred'`
  and verifies with `requireUserVerification: false`, so the design must add an
  `authentication.afterVerification` hook that **rejects unless `authenticationInfo.userVerified ===
  true`**.
- **Counter / clone defense:** the library enforces origin, RP ID, and nonzero-counter regression,
  but zero-counter authenticators give no clone signal, and the read/check/update is not atomic.
  Serialize (CAS/lock) verification **per credential** so counters cannot regress through concurrent
  assertions; document that clone detection only applies to nonzero-counter authenticators.
- Secure-context is enforced by the browser WebAuthn API; A2-09.1 eligibility is capability/UI
  guidance (it gates whether the affordance is offered), **not** a server authorization control.

#### Session bridging detail (fail-closed)

Better Auth 1.6.23 `verifyPasskeyAuthentication` **unconditionally** creates a Better Auth session
row, sets its cookie, and returns the session+user
(`node_modules/@better-auth/passkey/dist/index.mjs`). "Discard the artifact" is therefore
insufficient — the DB session would remain valid. On a verified assertion the proxy must, in order:

1. Capture but **never forward** any Better Auth `Set-Cookie`/session headers.
2. **Immediately and unconditionally revoke/delete the returned Better Auth session row** as the
   first post-verification action — *before* any owner mapping or Local Auth work — and confirm
   success. This runs on **every** verified outcome, so a subsequently rejected (non-bridge or
   mismatched) user never leaves a live Better Auth session behind.
3. Resolve the returned Better Auth user and **fail closed** unless *all* hold: the verified
   credential belongs to that user; the user's id is exactly the canonical bridge id
   `localauth:<ownerId>` for an **existing, active, Owner-authorized** Local Auth user; no
   client-supplied identifier influenced the mapping; non-bridge Better Auth users are rejected.
4. Only *after* both revocation and mapping succeed, perform a dedicated Local Auth sign-in operation
   that atomically loads current auth state, validates the canonical active Owner, then **creates and
   persists a new Local Auth session** and calls `setSessionCookie` to serialize it. Note
   `setSessionCookie` (`lib/local-auth.js`) only serializes an already-created token — it does not
   create or persist a session, and a `tt_session` token must **never** be derived from Better Auth
   output.

Any revocation or mapping failure fails closed (no Local Auth session issued). Tests must prove:
zero residual Better Auth session rows on the success path **and** on both the mapping-rejection and
the downstream-Local-Auth-failure paths, no Better Auth cookie reaches the browser, and that
downstream authorization/terrarium-scoping/audit are identical to a password sign-in. The audit
log (A2-10) records a sanitized `local_auth_passkey_signin` success/failure outcome.

#### Staging (each step separately mergeable, default-off)

1. Sign-in proxy routes behind `AUTH_V2_PASSKEY_SIGNIN` with the conditional `localAuthGate`
   exemption, fail-closed Better-Auth-session revocation + Local Auth session minting; full route
   matrix + zero-residual-Better-Auth-session + no-second-session-authority tests; audit wiring.
2. Frontend: a "Sign in with a passkey" affordance on the login screen, shown only when eligible
   and the flag is on, with password kept first-class.
3. Owner-authorized production activation (flag on) + coordinated runtime restart — a separate
   hard-pause step, never autopilot.

#### Disable vs. emergency recovery

A server cannot clear cookies on clients that are not currently talking to it, so distinguish two
paths rather than claiming a flag flip clears everything:

- **Normal disable** (`AUTH_V2_PASSKEY_SIGNIN` off): the routes/UI simply cease to exist. Existing
  Local Auth sessions and password login remain fully usable; nothing is revoked. No data migration
  is unwound. This is the ordinary, reversible off switch.
- **Emergency recovery** (`SETUP_TOKEN` break-glass / suspected passkey compromise): durably
  **disable/delete the Owner's passkeys before reporting recovery success** so a compromised
  credential cannot immediately sign in again; revoke all Local Auth **and** any residual Better
  Auth sessions; and expire both cookies on the *current* response (remote cookies are neutralized
  by server-side session revocation, not by cookie clearing).

  Crash-safe ordering across Local Auth and Auth v2 state:

  1. Write a **durable recovery marker** first (before mutating any auth state).
  2. While the marker is present, **all passkey sign-in fails closed** (the options/verify routes
     refuse) regardless of flag state.
  3. Replay the recovery steps (idempotently): disable/delete the Owner's passkeys, then revoke all
     Local Auth and any residual Better Auth sessions, then perform Local Auth password/session
     recovery.
  4. Report recovery success only **after** every one of those states is durably persisted.
  5. **Clear the marker last.**
  6. On startup, if the marker is present, **resume and complete recovery before accepting any
     authentication**, so a mid-recovery crash can never leave a usable passkey or a half-recovered
     account.

### Registration slice evidence (A2-09.3a)

Route matrix — unproxied Better Auth authentication/management paths
(`verify-authentication`, `generate-authenticate-options`, `list-user-passkeys`, `delete-passkey`,
`update-passkey`) return 404, proxy-owned registration paths behave as the Owner-gated proxy, and
`/api/auth-v2/passkey/capability` + `/api/auth-v2/ok` keep current behavior; RP/origin-mismatch and
missing-origin rejections; localhost dev path; non-Owner and unauthenticated refusals; server-side
context minting with client-supplied context rejected; single-use/expiry/owner-binding of the
bridge context token; a ceremony record binding the challenge-cookie hash to the Local Auth owner,
atomically consumed before verification (a stolen challenge cookie cannot complete registration for
another account); idempotent one-per-owner bridged user with no password account or session (the
new passkey credential is expected); registration issuing **no** Better Auth session row or cookie
(only the challenge cookie is relayed); proxy-owned rate limits; backup/restore/diagnostics still
excluding `auth.db`, its sidecars, and the bridge-token store; and no regression to the
`/api/auth-v2/ok` probe or Local Auth setup/login/status/logout/recover authority.

Until passkey **authentication** is separately authorized, A2-09 remains **in progress**; the
registration slice keeps Local Auth the sole session authority and claims no passkey sign-in.
