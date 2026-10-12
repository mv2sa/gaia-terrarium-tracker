'use strict';

const { stageLegacyAuthMigration } = require('./auth-v2-legacy-import');
const { evaluatePasskeyCapability } = require('./passkey-capability');
const { createAuthRuntimeOwnership } = require('./runtime-ownership');
const { createRuntimeRouter } = require('../runtime-router');

const AUTH_V2_PROBE_PATH = '/api/auth-v2/ok';
const AUTH_V2_PASSKEY_CAPABILITY_PATH = '/api/auth-v2/passkey/capability';
const AUTH_V2_UNAVAILABLE_CODE = 'AUTH_V2_UNAVAILABLE';
const AUTH_V2_METHOD_NOT_ALLOWED_CODE = 'AUTH_V2_METHOD_NOT_ALLOWED';
const AUTH_V2_LEGACY_MIGRATION_BLOCKED_CODE = 'AUTH_V2_LEGACY_MIGRATION_BLOCKED';

const READY_LEGACY_MIGRATION_STATUSES = new Set([
  'AUTH_V2_LEGACY_MIGRATION_SOURCE_ABSENT',
  'AUTH_V2_LEGACY_MIGRATION_SKIPPED'
]);

function isAuthV2Enabled(env) {
  return !!(env && env.AUTH_V2_ENABLED === '1');
}

function isLegacyMigrationReady(result) {
  return result !== null && typeof result === 'object' && READY_LEGACY_MIGRATION_STATUSES.has(result.status);
}

function isPromiseLike(value) {
  return value !== null && typeof value === 'object' && typeof value.then === 'function';
}

function createMountAuthV2PreParser(deps = {}) {
  const {
    env = process.env,
    logger = console,
    probePath = AUTH_V2_PROBE_PATH,
    passkeyCapabilityPath = AUTH_V2_PASSKEY_CAPABILITY_PATH,
    importImpl,
    authStoragePaths,
    notesDir,
    runtimeLifecycle,
    stageLegacyMigration = stageLegacyAuthMigration
  } = deps;
  // This default is the ESM dynamic-import seam. It cannot be exercised by the CJS Jest
  // runner, so tests always inject importImpl; production uses the real dynamic import.
  // istanbul ignore next -- native dynamic import is exercised by the real-server subprocess test, outside Jest instrumentation.
  const resolvedImportImpl = importImpl || ((specifier) => import(specifier));

  if (!isAuthV2Enabled(env)) {
    return function mountDisabledAuthV2PreParser() {
      // Feature flag is not exactly '1': do not import Better Auth or register the probe.
    };
  }

  return function mountAuthV2PreParser(app, runtime) {
    app = createRuntimeRouter(app);
    const resolvedNotesDir = notesDir || runtime?.paths?.notesDir;
    const loadState = { status: 'idle', promise: null, error: null, adapter: null };
    let ownedAdapter;
    const ownership = createAuthRuntimeOwnership({ runtimeLifecycle, label: 'auth-v2-probe',
      closeResource: () => ownedAdapter?.close?.() });

    async function ensureAdapter() {
      if (loadState.adapter) {
        return loadState.adapter;
      }
      if (loadState.error) {
        throw loadState.error;
      }
      if (loadState.promise) {
        return loadState.promise;
      }
      loadState.promise = (async () => {
        try {
          const { createAuthV2Adapter } = await resolvedImportImpl('./auth-v2-adapter.mjs');
          const adapter = createAuthV2Adapter({
            env,
            authStoragePaths,
            notesDir: resolvedNotesDir,
            logger
          });
          ownedAdapter = adapter;
          if (isPromiseLike(adapter.$context)) {
            await adapter.$context;
          }
          loadState.adapter = adapter;
          return adapter;
        } catch (err) {
          const code = err && (err.code || err.name);
          logger.error('[auth-v2] adapter load failed:', typeof code === 'string' ? code : 'UNKNOWN_ERROR');
          loadState.error = new Error(AUTH_V2_UNAVAILABLE_CODE);
          throw loadState.error;
        }
      })();
      return loadState.promise;
    }

    async function prepareLegacyMigration() {
      if (!resolvedNotesDir) {
        return { status: 'AUTH_V2_LEGACY_MIGRATION_SKIPPED', reason: 'No NOTES_DIR available for legacy migration staging.' };
      }
      try {
        return stageLegacyMigration({ notesDir: resolvedNotesDir, logger });
      } catch (err) {
        const code = err && (err.code || err.name);
        logger.error('[auth-v2] legacy migration staging failed:', typeof code === 'string' ? code : 'UNKNOWN_ERROR');
        return { status: 'AUTH_V2_LEGACY_MIGRATION_FAILED', error: 'Legacy migration staging failed.' };
      }
    }

    app.use(async function authV2PreParser(req, res, next) {
      if (req.path === passkeyCapabilityPath) {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.setHeader('Allow', 'GET, HEAD');
          res.setHeader('Cache-Control', 'no-store');
          return res.status(405).json({
            error: 'Method not allowed',
            code: AUTH_V2_METHOD_NOT_ALLOWED_CODE
          });
        }
        res.setHeader('Cache-Control', 'no-store');
        return res.status(200).json({
          ...evaluatePasskeyCapability(env.BETTER_AUTH_BASE_URL),
          // Whether passkey REGISTRATION is actually enabled on this server. The UI uses this to
          // avoid presenting an enroll control that would only fail closed with 503.
          registrationEnabled: env.AUTH_V2_PASSKEY_REGISTRATION === '1',
          // Whether passkey SIGN-IN is enabled (A2-09.3c). The login page uses this to decide whether
          // to offer the "Sign in with a passkey" affordance; off means the signin endpoints do not
          // exist, so the control must be hidden rather than presented as a dead button.
          signinEnabled: env.AUTH_V2_PASSKEY_SIGNIN === '1'
        });
      }

      if (req.path !== probePath) {
        return next();
      }

      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.setHeader('Allow', 'GET, HEAD');
        res.setHeader('Cache-Control', 'no-store');
        return res.status(405).json({
          error: 'Method not allowed',
          code: AUTH_V2_METHOD_NOT_ALLOWED_CODE
        });
      }

      try {
        const migrationResult = await ownership.run(async () => {
          await ensureAdapter();
          return prepareLegacyMigration();
        });
        if (!isLegacyMigrationReady(migrationResult)) {
          res.setHeader('Cache-Control', 'no-store');
          return res.status(503).json({
            error: 'Auth v2 unavailable',
            code: AUTH_V2_LEGACY_MIGRATION_BLOCKED_CODE
          });
        }
        res.setHeader('Cache-Control', 'no-store');
        return res.status(200).json({ ok: true });
      } catch (_err) {
        res.setHeader('Cache-Control', 'no-store');
        return res.status(503).json({
          error: 'Auth v2 unavailable',
          code: AUTH_V2_UNAVAILABLE_CODE
        });
      }
    });
    return { close: ownership.close };
  };
}

module.exports = {
  AUTH_V2_PROBE_PATH,
  AUTH_V2_PASSKEY_CAPABILITY_PATH,
  AUTH_V2_LEGACY_MIGRATION_BLOCKED_CODE,
  isAuthV2Enabled,
  isLegacyMigrationReady,
  createMountAuthV2PreParser
};
