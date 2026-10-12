'use strict';

const crypto = require('crypto');
const { parseChallengeCookie, sanitizedErrorLabel } = require('../auth-v2/passkey-ceremony-helpers');
const { transitionFor } = require('../owner-authority-schema');

const MAX_CREDENTIAL_ID_LENGTH = 512;
const DEFAULT_TTL_MS = 5 * 60 * 1000;
const DEFAULT_CAPACITY = 1000;

function createPasskeyReauthService(deps = {}) {
  const { authApi, reauthGrantStore, enabled = false, bridgeUserPrefix = 'localauth:',
    now = Date.now, randomBytes = crypto.randomBytes, ttlMs = DEFAULT_TTL_MS,
    capacity = DEFAULT_CAPACITY, logger = console } = deps;
  const ceremonies = new Map();
  const hash = value => crypto.createHash('sha256').update(String(value)).digest('hex');
  let verifyQueue = Promise.resolve();

  function unavailable() {
    return { status: 503, body: { error: 'Passkey re-authentication is unavailable.', code: 'PASSKEY_REAUTH_UNAVAILABLE' } };
  }
  function failed() {
    return { status: 401, body: { error: 'Re-authentication failed.', code: 'REAUTH_FAILED' } };
  }
  function prune() {
    const current = now();
    for (const [key, record] of ceremonies) if (record.expiresAt <= current) ceremonies.delete(key);
  }
  function validBinding(input) {
    return input && input.actorUserId && input.sessionId && input.targetId && input.origin &&
      transitionFor(input.action, input.finalRole) &&
      Number.isSafeInteger(input.authorityRevision) && input.authorityRevision >= 0;
  }

  async function generateOptions(input = {}) {
    if (!enabled || !validBinding(input)) return unavailable();
    prune();
    if (ceremonies.size >= capacity) return unavailable();
    const handle = randomBytes(32).toString('base64url');
    const key = hash(handle);
    ceremonies.set(key, { ...input, challengeCookieName: null, challengeCookieValue: null,
      pending: true, expiresAt: Infinity });
    let result;
    try {
      await authApi.pruneExpiredVerifications();
      result = await authApi.generateAuthenticationOptions();
    } catch (error) {
      logger.error('[passkey] reauth options failed:', sanitizedErrorLabel(error));
      ceremonies.set(key, { ...ceremonies.get(key), pending: false, expiresAt: now() + ttlMs });
      return unavailable();
    }
    const challenge = parseChallengeCookie(result?.setCookie);
    if (!challenge) {
      ceremonies.set(key, { ...ceremonies.get(key), pending: false, expiresAt: now() + ttlMs });
      return unavailable();
    }
    ceremonies.set(key, { ...input, challengeCookieName: challenge.name,
      challengeCookieValue: challenge.value, pending: false, expiresAt: now() + ttlMs });
    return { status: 200, body: { options: result.options, ceremonyHandle: handle } };
  }

  async function verify(input = {}) {
    if (!enabled || !validBinding(input)) return unavailable();
    const credentialId = typeof input.response?.id === 'string' ? input.response.id : '';
    if (!credentialId || credentialId.length > MAX_CREDENTIAL_ID_LENGTH || typeof input.ceremonyHandle !== 'string') return failed();
    prune();
    const key = hash(input.ceremonyHandle);
    const record = ceremonies.get(key);
    if (!record) return failed();
    ceremonies.delete(key);
    const fields = ['actorUserId', 'sessionId', 'targetId', 'origin', 'action', 'finalRole', 'authorityRevision'];
    if (record.pending || record.expiresAt <= now() || fields.some(field => record[field] !== input[field])) return failed();
    const run = async () => {
      let result;
      try {
        result = await authApi.verifyAuthentication({
          cookieHeader: `${record.challengeCookieName}=${record.challengeCookieValue}`,
          response: input.response,
          expectedOrigin: input.origin
        });
      } catch (error) {
        logger.error('[passkey] reauth verify failed:', sanitizedErrorLabel(error));
        return failed();
      }
      const token = result?.session?.token;
      const baUserId = result?.user?.id;
      if (!token) return failed();
      try {
        await authApi.revokeSession(token);
      } catch (error) {
        logger.error('[passkey] reauth session revoke failed:', sanitizedErrorLabel(error));
        return failed();
      }
      if (result.session.userId !== baUserId || baUserId !== `${bridgeUserPrefix}${input.actorUserId}`) return failed();
      const grant = reauthGrantStore?.issue({ actorUserId: input.actorUserId, sessionId: input.sessionId,
        targetId: input.targetId, action: input.action, finalRole: input.finalRole,
        authorityRevision: input.authorityRevision });
      return grant ? { status: 200, body: grant } : unavailable();
    };
    const response = verifyQueue.then(run);
    verifyQueue = response.then(() => undefined, () => undefined);
    return response;
  }

  return { generateOptions, verify };
}

module.exports = { createPasskeyReauthService };
