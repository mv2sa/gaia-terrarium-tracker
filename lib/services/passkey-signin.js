'use strict';

const { parseChallengeCookie, sanitizedErrorLabel } = require('../auth-v2/passkey-ceremony-helpers');

// Upper bound on the WebAuthn credential id we will look up / lock on. A base64url credential id is
// far shorter than this; the cap simply prevents an unauthenticated caller from submitting an
// oversized key (also bounds the per-credential lock map key size).
const MAX_CREDENTIAL_ID_LENGTH = 512;

function createPasskeySigninService(deps = {}) {
  const {
    authApi,
    bridgeStore,
    getLocalAuthService,
    auditRecorder,
    enabled = false,
    bridgeUserPrefix = 'localauth:',
    logger = console
  } = deps;

  // Serialize sign-in verification so Better Auth's non-atomic read/verify/counter-update cannot
  // race between concurrent assertions (clone / counter-regression defense). Sign-in is rare and
  // single-owner, so one global queue is sufficient and simpler (and strictly stronger) than
  // per-credential locks. The queued fn never rejects (its body is fully guarded), so the tail
  // always resolves and the chain cannot wedge.
  let verifyQueue = Promise.resolve();
  function serializeVerify(fn) {
    const result = verifyQueue.then(fn);
    verifyQueue = result.then(() => {});
    return result;
  }

  function unavailable(code = 'PASSKEY_SIGNIN_UNAVAILABLE') {
    return { status: 503, body: { error: 'Passkey sign-in is unavailable.', code } };
  }

  function authFailed() {
    return { status: 401, body: { error: 'Authentication failed.', code: 'PASSKEY_AUTH_FAILED' } };
  }
  function humanAuthAvailable() {
    const local = getLocalAuthService?.();
    return !(typeof local?.humanAuthAvailable === 'function' && !local.humanAuthAvailable());
  }

  function audit(outcome, ownerId) {
    if (!auditRecorder) return;
    try {
      const actorUserId = (typeof ownerId === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(ownerId)) ? ownerId : undefined;
      auditRecorder({
        event: 'local_auth_passkey_signin',
        outcome,
        actorUserId
      });
    } catch (err) {
      logger.error('[passkey] signin audit failed:', sanitizedErrorLabel(err));
    }
  }

  async function generateOptions({ origin } = {}) {
    if (!enabled) return unavailable();
    if (!humanAuthAvailable()) return unavailable('AUTH_RECOVERY_REQUIRED');
    if (!origin) return unavailable('PASSKEY_SIGNIN_UNAVAILABLE');

    // Atomically RESERVE a ceremony slot BEFORE the first await, so concurrent pre-session requests
    // cannot all create Better Auth verification rows: at most `maxSigninCeremonies` reservations
    // (hence generate calls) can be outstanding at once. A reservation that never finalizes expires
    // by TTL rather than being released early, so repeated failures throttle against the same cap.
    let ceremonyHandle;
    try {
      ceremonyHandle = bridgeStore.reserveSigninCeremony({ origin });
    } catch (err) {
      logger.error('[passkey] reserve signin ceremony failed:', sanitizedErrorLabel(err));
      return unavailable('PASSKEY_SIGNIN_UNAVAILABLE');
    }
    if (!ceremonyHandle) {
      logger.error('[passkey] signin ceremony capacity exhausted');
      return unavailable('PASSKEY_SIGNIN_UNAVAILABLE');
    }

    let result;
    try {
      // Prune expired Better Auth verification rows first, then generate. Both go through the same
      // adapter; a failure here means the adapter is unavailable, so fail closed as unavailable.
      await authApi.pruneExpiredVerifications();
      result = await authApi.generateAuthenticationOptions();
    } catch (err) {
      logger.error('[passkey] generate options failed:', sanitizedErrorLabel(err));
      bridgeStore.failSigninCeremony({ handle: ceremonyHandle });
      return unavailable('PASSKEY_OPTIONS_FAILED');
    }

    const challenge = parseChallengeCookie(result && result.setCookie);
    if (!challenge) {
      logger.error('[passkey] missing challenge cookie from authentication options');
      bridgeStore.failSigninCeremony({ handle: ceremonyHandle });
      return unavailable('PASSKEY_CHALLENGE_MISSING');
    }

    // Upgrade the reservation into a consumable ceremony bound to the retained challenge cookie.
    if (!bridgeStore.finalizeSigninCeremony({
      handle: ceremonyHandle,
      challengeCookieName: challenge.name,
      challengeCookieValue: challenge.value
    })) {
      logger.error('[passkey] finalize signin ceremony failed');
      bridgeStore.failSigninCeremony({ handle: ceremonyHandle });
      return unavailable('PASSKEY_SIGNIN_UNAVAILABLE');
    }

    return { status: 200, body: { options: result.options, ceremonyHandle } };
  }

  async function verify({ origin, ceremonyHandle, response } = {}) {
    if (!enabled) return unavailable();
    if (!humanAuthAvailable()) return unavailable('AUTH_RECOVERY_REQUIRED');

    // Bound the credential id up front (also the per-credential lock key).
    const credentialId = (response && typeof response.id === 'string') ? response.id : '';
    if (!credentialId || credentialId.length > MAX_CREDENTIAL_ID_LENGTH) {
      audit('failure');
      return authFailed();
    }

    // Consume the origin-bound, single-use ceremony BEFORE any expensive work. consumeSigninCeremony
    // only returns a record when the request origin equals the exact origin the ceremony was bound to.
    const record = (origin && ceremonyHandle) ? bridgeStore.consumeSigninCeremony({ handle: ceremonyHandle, origin }) : null;
    if (!record) {
      audit('failure');
      return authFailed();
    }

    return serializeVerify(async () => {
      let baResult;
      try {
        baResult = await authApi.verifyAuthentication({
          cookieHeader: `${record.challengeCookieName}=${record.challengeCookieValue}`,
          response,
          // The exact validated ceremony origin; the adapter's afterVerification hook rejects unless
          // the verified assertion origin equals it.
          expectedOrigin: origin
        });
      } catch (err) {
        logger.error('[passkey] signin verify failed:', sanitizedErrorLabel(err));
        audit('failure');
        return authFailed();
      }

      const session = baResult && baResult.session;
      const user = baResult && baResult.user;
      const baSessionToken = session && session.token;

      // A missing token means Better Auth did not return a revocable session — fail closed rather
      // than mint a Local Auth session while a Better Auth session may persist.
      if (!baSessionToken) {
        logger.error('[passkey] signin verify returned no revocable session token');
        audit('failure');
        return authFailed();
      }

      // Revoke the transient Better Auth session FIRST and unconditionally (the adapter confirms the
      // row is actually gone) before any owner mapping or Local Auth minting.
      try {
        await authApi.revokeSession(baSessionToken);
      } catch (err) {
        logger.error('[passkey] signin BA session revoke failed:', sanitizedErrorLabel(err));
        audit('failure');
        return authFailed();
      }

      // The revoked session must have belonged to the returned user.
      const baUserId = user && user.id;
      if (!baUserId || session.userId !== baUserId) {
        audit('failure');
        return authFailed();
      }

      // Owner mapping fail-closed: only a canonical bridged user maps to a Local Auth owner.
      const ownerId = (typeof baUserId === 'string' && baUserId.startsWith(bridgeUserPrefix))
        ? baUserId.slice(bridgeUserPrefix.length)
        : null;
      if (!ownerId) {
        audit('failure');
        return authFailed();
      }

      let local;
      try {
        local = getLocalAuthService().startSessionForUser(ownerId);
      } catch (err) {
        logger.error('[passkey] signin local session mint failed:', sanitizedErrorLabel(err));
        audit('failure', ownerId);
        return authFailed();
      }
      if (!local || local.status !== 200) {
        audit('failure', ownerId);
        return authFailed();
      }

      audit('success', ownerId);
      return { status: 200, body: { authenticated: true }, sessionToken: local.token };
    });
  }

  return { generateOptions, verify };
}

module.exports = { createPasskeySigninService };
