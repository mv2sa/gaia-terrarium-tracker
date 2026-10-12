'use strict';

const express = require('express');
const { createPasskeyBridgeStore } = require('../auth-v2/passkey-bridge');
const { createPasskeyAuthApi } = require('../auth-v2/passkey-auth-api');
const { createOriginAllowlist, createPasskeyRateLimiter } = require('../auth-v2/passkey-guards');
const { createPasskeySigninService } = require('../services/passkey-signin');
const { createAuthAuditRecorder } = require('../auth-audit');
const { trustedOriginFrom } = require('./passkey-registration-wiring');
const { createPasskeySigninRouter: buildSigninRouter } = require('../../routes/passkey');

function createPasskeySigninRouter({ env = process.env, notesDir, authStoragePaths, getLocalAuthService, importImpl, logger = console, runtimeLifecycle, createRouter = express.Router } = {}) {
  const enabled = env.AUTH_V2_ENABLED === '1' && env.AUTH_V2_PASSKEY_SIGNIN === '1';
  // Default-off contract: when the flags are off, NO sign-in route exists at all (an empty router),
  // and the Better Auth adapter is never constructed. A disabled deployment therefore has no
  // pre-session surface and touches no auth.db — the route only comes into being on explicit
  // owner activation.
  if (!enabled) return createRouter();

  const bridgeStore = createPasskeyBridgeStore();
  const trustedOrigin = trustedOriginFrom(env.BETTER_AUTH_BASE_URL);

  const authApi = createPasskeyAuthApi({
    runtimeLifecycle, runtimeLabel: 'passkey-signin',
    env,
    authStoragePaths,
    notesDir,
    bridgeStore: null,
    trustedOrigin,
    importImpl,
    logger
  });

  const auditRecorder = createAuthAuditRecorder(notesDir);

  const service = createPasskeySigninService({
    authApi,
    bridgeStore,
    getLocalAuthService,
    auditRecorder,
    enabled,
    logger
  });

  const isAllowedOrigin = createOriginAllowlist({
    configuredOrigins: String(env.AUTH_ALLOWED_ORIGINS || '').split(',').map(v => v.trim()).filter(Boolean),
    baseUrl: env.BETTER_AUTH_BASE_URL
  });

  const rateLimit = createPasskeyRateLimiter();

  const setSessionCookie = (res, token) => getLocalAuthService().setSessionCookie(res, token);

  return buildSigninRouter({ createRouter, service, isAllowedOrigin, rateLimit, setSessionCookie, logger });
}

module.exports = { createPasskeySigninRouter };
