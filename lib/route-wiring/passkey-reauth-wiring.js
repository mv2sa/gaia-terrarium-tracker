'use strict';

const express = require('express');
const { createPasskeyAuthApi } = require('../auth-v2/passkey-auth-api');
const { createOriginAllowlist, createPasskeyRateLimiter } = require('../auth-v2/passkey-guards');
const { createPasskeyReauthService } = require('../services/passkey-reauth');
const { createPasskeyReauthRouter: buildRouter } = require('../../routes/passkey');
const { trustedOriginFrom } = require('./passkey-registration-wiring');

function createPasskeyReauthRouter({ env = process.env, notesDir, authStoragePaths,
  getLocalAuthService, reauthGrantStore, importImpl, logger = console, runtimeLifecycle, createRouter = express.Router } = {}) {
  const enabled = env.AUTH_V2_ENABLED === '1' && env.AUTH_V2_PASSKEY_SIGNIN === '1';
  if (!enabled) return createRouter();
  const trustedOrigin = trustedOriginFrom(env.BETTER_AUTH_BASE_URL);
  const authApi = createPasskeyAuthApi({ env, authStoragePaths, notesDir, bridgeStore: null,
    runtimeLifecycle, runtimeLabel: 'passkey-reauth',
    trustedOrigin, importImpl, logger });
  const service = createPasskeyReauthService({ authApi, reauthGrantStore, enabled, logger });
  const isAllowedOrigin = createOriginAllowlist({
    configuredOrigins: String(env.AUTH_ALLOWED_ORIGINS || '').split(',').map(value => value.trim()).filter(Boolean),
    baseUrl: env.BETTER_AUTH_BASE_URL
  });
  return buildRouter({ createRouter, service, getLocalAuthService, isAllowedOrigin,
    rateLimit: createPasskeyRateLimiter(), logger });
}

module.exports = { createPasskeyReauthRouter };
