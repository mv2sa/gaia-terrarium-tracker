'use strict';

// A2-09.3a passkey registration orchestration.
//
// Drives passkey registration for an authenticated Local Auth Owner WITHOUT mounting Better Auth's
// HTTP handler and WITHOUT issuing a Better Auth session. All Better Auth interaction is through the
// injected `authApi` seam (which wraps `auth.api.generatePasskeyRegistrationOptions` /
// `auth.api.verifyPasskeyRegistration`), so this module is unit-testable with a fake authApi and
// never performs a real WebAuthn ceremony in tests.
//
// Flow:
//   generateOptions -> ensure a one-per-owner bridged BA user, mint a single-use context token,
//     ask Better Auth for registration options (resolveUser consumes the token), capture ONLY the
//     challenge Set-Cookie, and record a ceremony binding that cookie to the owner.
//   verify -> atomically consume the ceremony for this owner, then ask Better Auth to verify the
//     attestation with ONLY the challenge cookie relayed back (never the browser's full cookie).

const { parseChallengeCookie, sanitizedErrorLabel } = require('../auth-v2/passkey-ceremony-helpers');

function createPasskeyRegistrationService(deps = {}) {
  const {
    authApi,
    bridgeStore,
    ensureBridgeUser,
    enabled = false,
    logger = console
  } = deps;

  function unavailable(code = 'PASSKEY_REGISTRATION_UNAVAILABLE') {
    return { status: 503, body: { error: 'Passkey registration is unavailable.', code } };
  }

  async function generateOptions({ ownerId, ownerName } = {}) {
    if (!enabled) return unavailable();
    if (!ownerId) return { status: 400, body: { error: 'Owner identity required.', code: 'PASSKEY_OWNER_REQUIRED' } };
    let baUserId;
    try {
      baUserId = await ensureBridgeUser({ ownerId, ownerName });
    } catch (err) {
      logger.error('[passkey] bridge user provisioning failed:', sanitizedErrorLabel(err));
      return unavailable('PASSKEY_BRIDGE_USER_FAILED');
    }
    const token = bridgeStore.mintContext({ ownerId, baUserId, ownerName });

    let result;
    try {
      result = await authApi.generateRegistrationOptions({ context: token });
    } catch (err) {
      logger.error('[passkey] generate options failed:', sanitizedErrorLabel(err));
      return unavailable('PASSKEY_OPTIONS_FAILED');
    }

    const challenge = parseChallengeCookie(result && result.setCookie);
    if (!challenge) {
      logger.error('[passkey] missing challenge cookie from registration options');
      return unavailable('PASSKEY_CHALLENGE_MISSING');
    }

    // Retain the HttpOnly challenge cookie server-side; hand the browser only an opaque handle.
    const ceremonyHandle = bridgeStore.recordCeremony({
      ownerId,
      challengeCookieName: challenge.name,
      challengeCookieValue: challenge.value
    });
    return { status: 200, body: { options: result.options, ceremonyHandle } };
  }

  async function verify({ ownerId, ceremonyHandle, attestation } = {}) {
    if (!enabled) return unavailable();
    if (!ownerId) return { status: 400, body: { error: 'Owner identity required.', code: 'PASSKEY_OWNER_REQUIRED' } };

    const record = ceremonyHandle ? bridgeStore.consumeCeremony({ ownerId, handle: ceremonyHandle }) : null;
    if (!record) {
      return { status: 403, body: { error: 'Passkey registration challenge is invalid or expired.', code: 'PASSKEY_CEREMONY_INVALID' } };
    }

    try {
      await authApi.verifyRegistration({
        cookieHeader: `${record.challengeCookieName}=${record.challengeCookieValue}`,
        attestation
      });
    } catch (err) {
      logger.error('[passkey] verify registration failed:', sanitizedErrorLabel(err));
      return { status: 400, body: { error: 'Passkey could not be registered.', code: 'PASSKEY_VERIFICATION_FAILED' } };
    }
    return { status: 201, body: { registered: true } };
  }

  return { generateOptions, verify };
}

module.exports = { createPasskeyRegistrationService, parseChallengeCookie, sanitizedErrorLabel };
