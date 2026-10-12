// Disable Better Auth telemetry before the module is loaded so there is no egress.
// This is forced regardless of any external env value (e.g. BETTER_AUTH_TELEMETRY=1).
process.env.BETTER_AUTH_TELEMETRY = 'false';

const { betterAuth } = await import('better-auth');
const { passkey } = await import('@better-auth/passkey');
const Database = (await import('better-sqlite3')).default;
const nodeFs = await import('node:fs');
const path = await import('node:path');
// Single hardened opener for NOTES_DIR/auth/auth.db, shared with the invitation service so the
// symlink rejection and exact 0700/0600 mode enforcement have exactly one implementation.
const { openSecureAuthDatabase, AUTH_DIR_MODE, AUTH_DB_FILE_MODE, AUTH_DB_BUSY_TIMEOUT_MS } = (await import('./secure-auth-db.js')).default;
const { validateBetterAuthSchema } = await import('./auth-schema.js');

const AUTH_V2_CONFIG_ERROR_CODE = 'AUTH_V2_CONFIG_INVALID';
const AUTH_V2_INIT_ERROR_CODE = 'AUTH_V2_INIT_FAILED';
const AUTH_V2_SCHEMA_ERROR_CODE = 'AUTH_V2_SCHEMA_INVALID';
const MIN_SECRET_BYTES = 32;

function rejectConfig(message) {
  const err = new Error(message);
  err.code = AUTH_V2_CONFIG_ERROR_CODE;
  throw err;
}

function rejectInit(message, cause) {
  const err = new Error(message);
  err.code = AUTH_V2_INIT_ERROR_CODE;
  if (cause) err.cause = cause;
  throw err;
}

function validateAuthV2Config(env) {
  const secret = env.BETTER_AUTH_SECRET;
  if (!secret || Buffer.byteLength(String(secret), 'utf8') < MIN_SECRET_BYTES) {
    rejectConfig('BETTER_AUTH_SECRET is required and must be at least 32 bytes.');
  }

  const baseURL = env.BETTER_AUTH_BASE_URL;
  if (!baseURL) {
    rejectConfig('BETTER_AUTH_BASE_URL is required and must be an explicit, valid URL.');
  }
  let parsed;
  try {
    parsed = new URL(baseURL);
  } catch (_err) {
    rejectConfig('BETTER_AUTH_BASE_URL is required and must be an explicit, valid URL.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    rejectConfig('BETTER_AUTH_BASE_URL is required and must be an explicit, valid URL.');
  }
}

function rejectSchema(message, details) {
  const err = new Error(`${message}${details ? ` (${details})` : ''}`);
  err.code = AUTH_V2_SCHEMA_ERROR_CODE;
  throw err;
}

function validateRequiredSchema(database) {
  validateBetterAuthSchema(database, rejectSchema);
}

function prepareAuthStorage(authStoragePaths, notesDir, logger, fsImpl) {
  if (typeof authStoragePaths !== 'function') {
    rejectConfig('authStoragePaths is required to resolve auth storage paths.');
  }
  if (typeof notesDir !== 'string' || !notesDir.trim()) {
    rejectConfig('NOTES_DIR is required to resolve auth storage paths.');
  }
  const paths = authStoragePaths(notesDir);
  const database = openSecureAuthDatabase({
    authDir: paths.authDir,
    authDbFile: paths.authDbFile,
    Database,
    fs: fsImpl,
    reject: rejectInit,
    logger
  });
  return { paths, database };
}

const PASSKEY_RP_NAME = 'Gaia Terrarium Tracker';
const BRIDGE_USER_PREFIX = 'localauth:';

// Passkey relying-party identity is derived ONLY from trusted configuration (AUTH_RP_ID /
// AUTH_ALLOWED_ORIGINS), falling back to the validated BETTER_AUTH_BASE_URL — never from an
// incoming request Host/Origin. This matches the auth-spike rule forbidding RP/origin derivation
// from arbitrary request hosts, preventing host-header spoofing of the WebAuthn relying party.
function resolvePasskeyOptions(env, baseURL) {
  const parsed = new URL(baseURL);
  const rpID = (env.AUTH_RP_ID && env.AUTH_RP_ID.trim()) ? env.AUTH_RP_ID.trim() : parsed.hostname;
  const configuredOrigins = String(env.AUTH_ALLOWED_ORIGINS || '')
    .split(',')
    .map(value => value.trim())
    .filter(Boolean);
  const origin = configuredOrigins.length > 0 ? configuredOrigins : parsed.origin;
  return { rpID, rpName: PASSKEY_RP_NAME, origin };
}

// When (and only when) a bridge store is injected, registration runs WITHOUT a Better Auth session:
// resolveUser atomically consumes the owner-bound context token minted by the CJS registration
// proxy and maps it to the bridged Better Auth user. The probe adapter (no bridge store) keeps the
// default requireSession behavior unchanged.
function buildPasskeyOptions(env, baseURL, bridgeStore) {
  const options = {
    ...resolvePasskeyOptions(env, baseURL),
    authentication: {
      // Sign-in hardening enforced inside the ceremony (only ever runs on the authentication path;
      // never fires for registration). Reject unless BOTH:
      //   * the authenticator asserted user verification (Better Auth defaults requireUserVerification
      //     to false), and
      //   * the verified assertion origin equals the EXACT origin the proxy bound this ceremony to
      //     (passed per-request as x-tt-ceremony-origin). This prevents an assertion produced at one
      //     allow-listed origin from being replayed under a ceremony bound to a different one.
      afterVerification: async ({ ctx, verification }) => {
        const info = verification && verification.authenticationInfo;
        if (!info || info.userVerified !== true) {
          const err = new Error('Passkey user verification required.');
          err.status = 401;
          throw err;
        }
        const headers = ctx && ctx.headers;
        const expectedOrigin = headers
          ? (typeof headers.get === 'function' ? headers.get('x-tt-ceremony-origin') : headers['x-tt-ceremony-origin'])
          : undefined;
        if (!expectedOrigin || info.origin !== expectedOrigin) {
          const err = new Error('Passkey assertion origin mismatch.');
          err.status = 401;
          throw err;
        }
      }
    }
  };
  if (!bridgeStore) return options;
  return {
    ...options,
    registration: {
      requireSession: false,
      resolveUser: async ({ context }) => {
        const record = bridgeStore.consumeContext(context);
        if (!record) {
          const err = new Error('Invalid or expired passkey registration context.');
          err.status = 400;
          throw err;
        }
        return { id: record.baUserId, name: record.ownerName, displayName: record.ownerName };
      }
    }
  };
}

function createAuthV2Adapter({ env = process.env, authStoragePaths, notesDir, logger = console, fs = nodeFs, bridgeStore = null, createAuth = betterAuth } = {}) {
  validateAuthV2Config(env);
  const { database } = prepareAuthStorage(authStoragePaths, notesDir, logger, fs);

  const secret = env.BETTER_AUTH_SECRET;
  const baseURL = env.BETTER_AUTH_BASE_URL;

  let auth;
  try { auth = createAuth({
    secret,
    baseURL,
    database,
    telemetry: { enabled: false },
    // Disable Better Auth's internal logger so it never emits raw errors, stack traces, or
    // filesystem paths (e.g. on a failed passkey verification). The application logs sanitized
    // code/name labels only.
    logger: { disabled: true },
    plugins: [passkey(buildPasskeyOptions(env, baseURL, bridgeStore))]
  }); } catch (error) {
    database.close();
    throw error;
  }

  // Idempotent one-per-owner bridged Better Auth user for passkey registration. Carries no
  // password, no verified email, and no session — it exists only to satisfy the passkey FK. The id
  // is derived deterministically from the Local Auth owner id so re-registration reuses one row.
  auth.ensurePasskeyBridgeUser = ({ ownerId, ownerName } = {}) => {
    if (!ownerId) {
      const err = new Error('ownerId is required to provision a bridge user.');
      err.status = 400;
      throw err;
    }
    const id = `${BRIDGE_USER_PREFIX}${ownerId}`;
    const nowMs = Date.now();
    database
      .prepare('INSERT OR IGNORE INTO user (id,name,email,emailVerified,createdAt,updatedAt) VALUES (?,?,?,?,?,?)')
      .run(id, ownerName == null ? id : String(ownerName), `${ownerId}.localauth@bridge.invalid`, 0, nowMs, nowMs);
    return id;
  };

  auth.revokePasskeySession = async (sessionToken) => {
    if (!sessionToken || typeof sessionToken !== 'string') {
      const err = new Error('A session token is required to revoke a passkey session.');
      err.status = 400;
      throw err;
    }
    const ctx = await auth.$context;
    await ctx.internalAdapter.deleteSession(sessionToken);
    // Confirm the row is actually gone; deleteSession returns no result, so a silent no-op must not
    // be mistaken for a successful revocation before a Local Auth session is minted.
    const residual = await ctx.internalAdapter.findSession(sessionToken);
    if (residual) {
      const err = new Error('Better Auth session revocation could not be confirmed.');
      err.status = 500;
      throw err;
    }
  };

  // The only Better Auth credential-cleanup seam. Local Auth owns the account; Better Auth owns
  // these bridge credentials. Wait for the public context (including migrations/schema checks),
  // then perform both deletes and their residual checks in one SQLite transaction. User/account
  // rows are deliberately retained for FK-safe, idempotent bridge identity.
  auth.deleteSessionsAndPasskeysForLocalUser = async (localUserId) => {
    if (typeof localUserId !== 'string' || !localUserId) throw new Error('A Local Auth user id is required.');
    await auth.$context;
    const bridgeId = `${BRIDGE_USER_PREFIX}${localUserId}`;
    const transaction = database.transaction(() => {
      database.prepare('DELETE FROM session WHERE userId = ?').run(bridgeId);
      database.prepare('DELETE FROM passkey WHERE userId = ?').run(bridgeId);
      const sessions = database.prepare('SELECT COUNT(*) AS count FROM session WHERE userId = ?').get(bridgeId).count;
      const passkeys = database.prepare('SELECT COUNT(*) AS count FROM passkey WHERE userId = ?').get(bridgeId).count;
      if (sessions !== 0 || passkeys !== 0) throw new Error('Better Auth credential cleanup could not be confirmed.');
    });
    transaction();
  };

  // Delete expired Better Auth `verification` rows. A passkey authentication-options request creates
  // one such row per call; unconsumed/abandoned options would otherwise accumulate unbounded. Called
  // before generating new sign-in options so the table stays bounded. Format-agnostic: any row whose
  // expiresAt cannot be parsed to a past instant is left untouched (never deletes a live/unknown row).
  auth.pruneExpiredPasskeyVerifications = () => {
    const rows = database.prepare('SELECT id, expiresAt FROM verification').all();
    const nowMs = Date.now();
    const del = database.prepare('DELETE FROM verification WHERE id = ?');
    for (const row of rows) {
      const t = new Date(row.expiresAt).getTime();
      if (!Number.isNaN(t) && t < nowMs) del.run(row.id);
    }
  };

  // Wrap the context promise so that awaited initialization runs the supported
  // programmatic migration and validates the resulting schema before the probe
  // reports ready.
  const originalContext = auth.$context;
  auth.$context = originalContext.then(async (ctx) => {
    if (typeof ctx.runMigrations !== 'function') {
      throw new Error('Better Auth context does not expose runMigrations.');
    }
    await ctx.runMigrations();
    validateRequiredSchema(database);
    return ctx;
  });

  let closePromise;
  auth.close = () => {
    if (!closePromise) closePromise = (async () => {
      try { await auth.$context; }
      finally { database.close(); }
    })();
    return closePromise;
  };

  return auth;
}

export {
  AUTH_V2_CONFIG_ERROR_CODE,
  AUTH_V2_INIT_ERROR_CODE,
  AUTH_V2_SCHEMA_ERROR_CODE,
  AUTH_DIR_MODE,
  AUTH_DB_FILE_MODE,
  AUTH_DB_BUSY_TIMEOUT_MS,
  createAuthV2Adapter,
  resolvePasskeyOptions,
  validateRequiredSchema
};
