'use strict';

// A2-09 secure-context passkey ELIGIBILITY. WebAuthn/passkeys require a secure context: HTTPS, or
// a loopback origin (http://localhost / http://127.0.0.1 / http://[::1]), which browsers treat as
// secure. On a plain-HTTP LAN origin (e.g. http://192.168.x.x) passkeys cannot be offered, so the
// product shows a capability explanation and keeps password login as the first-class control.
//
// This reports SECURE-CONTEXT ELIGIBILITY only — whether the configured origin *could* support
// passkeys once the Better Auth passkey plugin/handler lands. It deliberately does NOT claim
// passkeys are operational; that additionally requires handler readiness (a later slice). This
// avoids advertising a broken affordance.
//
// The determination is derived ONLY from the configured trusted base URL (BETTER_AUTH_BASE_URL),
// never from an arbitrary request Host/Origin header, matching the same trusted-origin rule the
// Auth v2 spike and Stargate apply to passkey RP/origin and mail links.

const PASSKEY_SECURE_CONTEXT_ELIGIBLE_CODE = 'PASSKEY_SECURE_CONTEXT_ELIGIBLE';
const PASSKEY_REQUIRES_SECURE_CONTEXT_CODE = 'PASSKEY_REQUIRES_SECURE_CONTEXT';
const PASSKEY_CONFIG_UNKNOWN_CODE = 'PASSKEY_CONFIG_UNKNOWN';

const WEB_PROTOCOLS = new Set(['http:', 'https:']);
const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

const ELIGIBLE_MESSAGE = 'The configured app URL can support passkeys once they are enabled. Password sign-in remains available.';
const INSECURE_MESSAGE = 'Passkeys require HTTPS or a localhost origin. On this plain-HTTP LAN address, sign in with your password; passkeys can be enabled once the app is served over HTTPS.';
const UNKNOWN_MESSAGE = 'Passkey eligibility is unknown until a valid trusted app URL is configured. Sign in with your password.';

function normalizeHostname(hostname) {
  return String(hostname || '').toLowerCase();
}

function isLoopbackHostname(hostname) {
  return LOOPBACK_HOSTNAMES.has(normalizeHostname(hostname));
}

function unknown() {
  return Object.freeze({ secureContextEligible: false, code: PASSKEY_CONFIG_UNKNOWN_CODE, message: UNKNOWN_MESSAGE });
}

// Returns a frozen eligibility descriptor. `secureContextEligible` is true only for an http/https
// origin that is a secure context (HTTPS or loopback HTTP). A missing, unparseable, or non-web
// (e.g. ftp:/file:) base URL fails closed to "unknown" rather than implying anything about
// passkeys.
function evaluatePasskeyCapability(baseUrl) {
  if (typeof baseUrl !== 'string' || !baseUrl.trim()) {
    return unknown();
  }

  let parsed;
  try {
    parsed = new URL(baseUrl);
  } catch {
    return unknown();
  }

  if (!WEB_PROTOCOLS.has(parsed.protocol)) {
    return unknown();
  }

  const secureContextEligible = parsed.protocol === 'https:' || isLoopbackHostname(parsed.hostname);
  if (secureContextEligible) {
    return Object.freeze({ secureContextEligible: true, code: PASSKEY_SECURE_CONTEXT_ELIGIBLE_CODE, message: ELIGIBLE_MESSAGE });
  }
  return Object.freeze({ secureContextEligible: false, code: PASSKEY_REQUIRES_SECURE_CONTEXT_CODE, message: INSECURE_MESSAGE });
}

module.exports = {
  PASSKEY_SECURE_CONTEXT_ELIGIBLE_CODE,
  PASSKEY_REQUIRES_SECURE_CONTEXT_CODE,
  PASSKEY_CONFIG_UNKNOWN_CODE,
  isLoopbackHostname,
  evaluatePasskeyCapability
};
