'use strict';

// A2-09.3a composition for the Owner-gated passkey registration proxy. Builds the shared bridge
// store, the CJS Better Auth API seam (which injects that same store into the adapter's
// resolveUser), the registration service, the proxy-owned origin allow-list and rate limiter, and
// returns the Express router. Flag-gated: inert (503) unless AUTH_V2_ENABLED=1 AND
// AUTH_V2_PASSKEY_REGISTRATION=1. No Better Auth HTTP handler is mounted.

const { createPasskeyBridgeStore } = require('../auth-v2/passkey-bridge');
const { createPasskeyAuthApi } = require('../auth-v2/passkey-auth-api');
const { createOriginAllowlist, createPasskeyRateLimiter } = require('../auth-v2/passkey-guards');
const { createPasskeyRegistrationService } = require('../services/passkey-registration');
const { createPasskeyRouter } = require('../../routes/passkey');

function trustedOriginFrom(baseUrl) {
  if (!baseUrl) return undefined;
  try {
    return new URL(baseUrl).origin;
  } catch {
    return undefined;
  }
}

function createPasskeyRegistrationRouter({ env = process.env, notesDir, authStoragePaths, getLocalAuthService, importImpl, logger = console, runtimeLifecycle, createRouter } = {}) {
  const enabled = env.AUTH_V2_ENABLED === '1' && env.AUTH_V2_PASSKEY_REGISTRATION === '1';
  const bridgeStore = createPasskeyBridgeStore();
  const trustedOrigin = trustedOriginFrom(env.BETTER_AUTH_BASE_URL);

  const authApi = createPasskeyAuthApi({ env, authStoragePaths, notesDir, bridgeStore, trustedOrigin, importImpl, logger,
    runtimeLifecycle, runtimeLabel: 'passkey-registration' });
  const service = createPasskeyRegistrationService({
    authApi,
    bridgeStore,
    ensureBridgeUser: authApi.ensureBridgeUser,
    enabled,
    logger
  });
  const serializedService = { ...service, verify: input => {
    const local = getLocalAuthService?.();
    return typeof local?.enqueueAuthority === 'function' ? local.enqueueAuthority(() =>
      local.isLiveActiveOwnerSession?.({ ownerId: input?.ownerId, sessionId: input?.sessionId })
        ? service.verify(input)
        : { status: 403, body: { error: 'Forbidden', code: 'FORBIDDEN' } }) : service.verify(input);
  } };
  const isAllowedOrigin = createOriginAllowlist({
    configuredOrigins: String(env.AUTH_ALLOWED_ORIGINS || '').split(',').map(value => value.trim()).filter(Boolean),
    baseUrl: env.BETTER_AUTH_BASE_URL
  });
  const rateLimit = createPasskeyRateLimiter();

  return createPasskeyRouter({ createRouter, service: serializedService, isAllowedOrigin, rateLimit, logger });
}

module.exports = { createPasskeyRegistrationRouter, trustedOriginFrom };
