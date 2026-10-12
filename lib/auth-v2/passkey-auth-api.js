'use strict';
const { createAuthRuntimeOwnership } = require('./runtime-ownership');

// A2-09.3a Better Auth API seam for the passkey registration proxy.
//
// Lazily creates ONE Better Auth adapter (sharing the injected bridge store, so `resolveUser`
// consumes the same single-use context tokens the proxy mints) and exposes only the two
// registration server-API calls the proxy needs, plus the idempotent bridge-user provisioning.
// It never mounts an HTTP handler, so the session-issuing passkey authentication routes are never
// exposed. All Better Auth interaction is programmatic through `auth.api.*`.

// Extracts the first Set-Cookie string from a Headers object or a plain headers map.
function firstSetCookie(headers) {
  if (!headers) return null;
  const raw = typeof headers.get === 'function' ? headers.get('set-cookie') : headers['set-cookie'];
  if (!raw) return null;
  return Array.isArray(raw) ? raw[0] : raw;
}

function createPasskeyAuthApi(deps = {}) {
  const {
    env,
    authStoragePaths,
    notesDir,
    bridgeStore,
    trustedOrigin,
    importImpl,
    runtimeLifecycle,
    logger = console
  } = deps;

  // istanbul ignore next -- the native ESM dynamic import is exercised by the real-server
  // subprocess test, outside Jest instrumentation; unit tests always inject importImpl.
  const resolvedImport = importImpl || ((specifier) => import(specifier));

  const state = { promise: null, auth: null, error: null };
  let ownedAdapter;
  const ownership = createAuthRuntimeOwnership({ runtimeLifecycle, label: deps.runtimeLabel || 'passkey-auth',
    closeResource: () => ownedAdapter?.close?.() });

  async function ensureAuth() {
    if (state.auth) return state.auth;
    if (state.error) throw state.error;
    if (state.promise) return state.promise;
    state.promise = (async () => {
      try {
        const mod = await resolvedImport('./auth-v2-adapter.mjs');
        const auth = mod.createAuthV2Adapter({ env, authStoragePaths, notesDir, bridgeStore });
        ownedAdapter = auth;
        await auth.$context;
        state.auth = auth;
        return auth;
      } catch (err) {
        logger.error('[passkey] auth adapter init failed:', err && (err.code || err.name) ? (err.code || err.name) : 'UNKNOWN_ERROR');
        state.error = new Error('PASSKEY_AUTH_UNAVAILABLE');
        throw state.error;
      }
    })();
    return state.promise;
  }

  async function ensureBridgeUser({ ownerId, ownerName } = {}) {
    const auth = await ensureAuth();
    return auth.ensurePasskeyBridgeUser({ ownerId, ownerName });
  }

  async function generateRegistrationOptions({ context } = {}) {
    const auth = await ensureAuth();
    const res = await auth.api.generatePasskeyRegistrationOptions({
      query: { context },
      headers: { origin: trustedOrigin },
      returnHeaders: true
    });
    const options = res && res.response !== undefined ? res.response : res;
    return { options, setCookie: firstSetCookie(res && res.headers) };
  }

  async function verifyRegistration({ cookieHeader, attestation } = {}) {
    const auth = await ensureAuth();
    await auth.api.verifyPasskeyRegistration({
      body: attestation,
      headers: { origin: trustedOrigin, cookie: cookieHeader },
      returnHeaders: true
    });
  }

  async function generateAuthenticationOptions() {
    const auth = await ensureAuth();
    const res = await auth.api.generatePasskeyAuthenticationOptions({
      headers: { origin: trustedOrigin },
      returnHeaders: true
    });
    const options = res && res.response !== undefined ? res.response : res;
    return { options, setCookie: firstSetCookie(res && res.headers) };
  }

  async function verifyAuthentication({ cookieHeader, response, expectedOrigin } = {}) {
    const auth = await ensureAuth();
    const res = await auth.api.verifyPasskeyAuthentication({
      body: { response },
      // The proxy binds each ceremony to an exact origin; relay it so the adapter's afterVerification
      // hook can require the verified assertion origin to match it (see auth-v2-adapter.mjs).
      headers: { origin: trustedOrigin, cookie: cookieHeader, 'x-tt-ceremony-origin': expectedOrigin },
      returnHeaders: true
    });
    const payload = res && res.response !== undefined ? res.response : res;
    return { session: payload && payload.session, user: payload && payload.user };
  }

  async function revokeSession(sessionToken) {
    const auth = await ensureAuth();
    await auth.revokePasskeySession(sessionToken);
  }

  async function deleteSessionsAndPasskeysForLocalUser(localUserId) {
    const auth = await ensureAuth();
    return auth.deleteSessionsAndPasskeysForLocalUser(localUserId);
  }

  async function ready() {
    await ensureAuth();
  }

  async function pruneExpiredVerifications() {
    const auth = await ensureAuth();
    auth.pruneExpiredPasskeyVerifications();
  }

  const api = {
    ensureBridgeUser,
    generateRegistrationOptions,
    verifyRegistration,
    generateAuthenticationOptions,
    verifyAuthentication,
    revokeSession,
    deleteSessionsAndPasskeysForLocalUser,
    ready,
    pruneExpiredVerifications
  };
  return { ...Object.fromEntries(Object.entries(api).map(([name, fn]) =>
    [name, (...args) => ownership.run(() => fn(...args))])), close: ownership.close };
}

module.exports = { createPasskeyAuthApi, firstSetCookie };
