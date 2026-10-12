# Local Auth library spike

Project Amora Track 6 needs local password + passkey auth, SQLite storage under `NOTES_DIR`, 30-day sessions, SMTP recovery, and a full-surface access gate. This spike evaluated Better Auth as the leading implementation candidate and Passport + SimpleWebAuthn as fallback.

## Verdict

Use **Better Auth** as the leading candidate, behind an ESM boundary, unless implementation uncovers a blocker in route integration or schema ownership.

Keep **Passport + SimpleWebAuthn** as the fallback if Better Auth cannot satisfy the app's middleware ordering, setup-token/recovery semantics, or database migration needs without awkward workarounds.

## Spike checks

Package metadata checked with `npm view`:

- `better-auth@1.6.23`
  - ESM package (`type: "module"`, main/module `./dist/index.mjs`).
  - SQLite path uses a `better-sqlite3` peer dependency.
  - Includes adapters and built-in rate limiting.
- `@better-auth/passkey`
  - Passkey plugin is powered by SimpleWebAuthn.
  - Requires explicit RP/origin configuration for non-localhost passkeys.
- `@simplewebauthn/server@13.3.2`
  - Node `>=20`.
  - Remains viable as fallback with Passport.

Temporary install/import check run outside the repo:

```bash
npm install better-auth @better-auth/passkey better-sqlite3
```

The temporary script successfully:

- dynamically imported `better-auth` from CommonJS-style Node.
- dynamically imported `@better-auth/passkey`.
- opened an in-memory `better-sqlite3` database.
- created a Better Auth instance with email/password and passkey plugin.
- exposed an auth handler and API methods.

No app package files were modified by the spike.

## Integration shape

Better Auth's Express docs state CommonJS is not directly supported and show ESM imports. Keep `server.js` CommonJS and isolate auth wiring in ESM files, for example:

```text
lib/auth/index.mjs
lib/auth/express-adapter.mjs
```

`server.js` should dynamically import the auth adapter during async startup. The Better Auth handler must be mounted before `express.json()` for `/api/auth/*`.

Target middleware order:

1. pre-auth assets/routes.
2. Better Auth `/api/auth/*` handler before body parsing.
3. app JSON/body parsing for non-auth routes.
4. CORS/origin/mutation guard.
5. central `requireAuth` for protected app/API/media/static surfaces.
6. terrarium scoping and app routes.

## Required configuration

Add future `.env.example` values before implementation:

- `BETTER_AUTH_SECRET` or equivalent secret setting with at least 32 bytes of entropy.
- `BETTER_AUTH_URL` or explicit base URL.
- `AUTH_RP_ID`.
- `AUTH_ALLOWED_ORIGINS`.
- SMTP variables already exist for email recovery.

Passkey config must be explicit:

- `rpID` from `AUTH_RP_ID`.
- `origin` from `AUTH_ALLOWED_ORIGINS` / configured app origin.
- no dynamic RP ID derivation from arbitrary request hosts.

## SQLite storage

Use a separate auth DB under `NOTES_DIR`, for example:

```text
NOTES_DIR/auth/auth.db
```

This DB is sensitive auth state:

- exclude it from default backups.
- do not overwrite it during app-data restore.
- do not include it in diagnostics bundles.

Better Auth CLI/schema migration must be incorporated into app startup or an explicit setup command. The implementation PR must prove a fresh DB can initialize in Docker and tests.

## Sessions and rate limiting

Better Auth sessions are cookie-based and default to 7 days. Configure:

- `session.expiresIn` for 30 days.
- a reasonable `updateAge`.
- server-side logout/session revocation.
- password/reset session revocation.

Better Auth includes IP-based rate limiting and custom rules. Project Amora still requires account/identifier-based fallback for login and setup-token flows because Docker/Tailscale/reverse proxies can obscure client IPs. Do not rely on Better Auth's IP limiter alone.

## SMTP recovery seam

Better Auth can cover core email/password and session flows, but Project Amora's recovery requirements include:

- non-enumerating recovery request.
- environment-only SMTP credentials.
- short-lived single-use hashed reset token.
- reset revokes active sessions.
- `SETUP_TOKEN` fallback remains valid, strict-rate-limited, audited, and rotatable.

Implementation may use Better Auth reset APIs where they match these semantics, but setup-token recovery and SMTP test-email behavior should remain app-owned.

`lib/smtp-config.js` defines the setup-validation shape for email recovery. SMTP is `configured` only when `SMTP_HOST`, `SMTP_PORT`, and `SMTP_FROM` are present; partial config is a warning, and no SMTP is informational because setup-token recovery remains available. Existing username-only users need an email backfill prompt once SMTP recovery is configured.

## Fallback plan

Use Passport + `@simplewebauthn/server` if Better Auth blocks on:

- Express/CommonJS integration despite the ESM boundary.
- SQLite migration control under `NOTES_DIR`.
- setup-token bootstrap/recovery customization.
- passkey RP/origin requirements.
- tests requiring deterministic direct control of session/auth tables.

Fallback requires app-owned SQLite schema for users, password hashes, sessions, passkeys, invite/reset tokens, audit events, and rate-limit counters.

## Next implementation gates

- Add auth ESM boundary with a tiny `/api/auth/ok` smoke test.
- Prove Docker image installs `better-sqlite3` successfully when dependencies are added.
- Reuse the auth DB path and setup-token generation created by `lib/auth-bootstrap.js`.
- Keep `/style-guide` test bypass test-only and production-protected.

## Interim Local Auth foundation

PR 2.3 added an app-owned password/session gate in `lib/local-auth.js` so sensitive routes can be protected before the Better Auth/passkey dependency is introduced. This is intentionally narrow:

- setup-token bootstrap for the first admin account.
- scrypt password hashing.
- HttpOnly/SameSite session cookie with a 30-day expiration.
- account/identifier and setup-token rate-limit buckets.
- production-on, Jest-off-by-default route gate.

Better Auth remains the leading candidate for the passkey/plugin phase. When that phase lands, either migrate this interim state into Better Auth-managed tables or explicitly supersede it with a one-time migration path.

`lib/auth-data-protection.js` defines the auth paths that Backup/Restore and Diagnostics Bundle must exclude or refuse to overwrite: `NOTES_DIR/setup-token.txt` and everything under `NOTES_DIR/auth/`, including the interim `local-auth.json` state and future `auth.db`.
