// A2-09.3b passkey ENROLLMENT (registration only) orchestration. Pure ceremony/network
// choreography with every side effect injected, so it stays testable without a browser or a real
// server. This module never signs anyone in: passkey sign-in is a separate, later, owner-gated
// cutover (see docs/better-auth-passkeys-plan.md, "A2-09.3 — passkey registration"). It only talks
// to the three merged A2-09.3a endpoints:
//   GET  /api/auth-v2/passkey/capability             -- secure-context eligibility + UI copy
//   POST /api/auth-v2/passkey/registration/options    -- start a registration ceremony
//   POST /api/auth-v2/passkey/registration/verify      -- finish a registration ceremony
//
// `startRegistrationImpl` is always injected by the caller (the real `@simplewebauthn/browser`
// `startRegistration` in production; a fake in tests) so this module never touches
// `navigator.credentials` directly and stays reusable outside a DOM context.

export const PASSKEY_CAPABILITY_PATH = '/api/auth-v2/passkey/capability';
export const PASSKEY_REGISTRATION_OPTIONS_PATH = '/api/auth-v2/passkey/registration/options';
export const PASSKEY_REGISTRATION_VERIFY_PATH = '/api/auth-v2/passkey/registration/verify';

async function readJson(resp) {
  try {
    const data = await resp.json();
    return data && typeof data === 'object' ? data : {};
  } catch (_err) {
    return {};
  }
}

// Whether the Passkeys section should render at all, and if so, whether this origin is eligible.
// The capability endpoint only exists when AUTH_V2_ENABLED='1'; any network failure, non-2xx
// status, or unparseable/unexpected payload means the Auth v2 feature is off, and the caller must
// hide the whole section rather than show an error -- there is nothing actionable to retry.
export async function fetchPasskeyCapability({ fetchImpl = fetch } = {}) {
  let resp;
  try {
    resp = await fetchImpl(PASSKEY_CAPABILITY_PATH);
  } catch (_err) {
    return { available: false };
  }
  if (!resp || !resp.ok) return { available: false };
  const data = await readJson(resp);
  if (!data || typeof data.secureContextEligible !== 'boolean') return { available: false };
  return {
    available: true,
    secureContextEligible: data.secureContextEligible === true,
    // Whether the server actually has passkey REGISTRATION turned on
    // (AUTH_V2_PASSKEY_REGISTRATION). Absent/false means the enroll endpoints would only 503, so
    // the UI hides the control rather than presenting a dead button.
    registrationEnabled: data.registrationEnabled === true,
    signinEnabled: data.signinEnabled === true,
    message: typeof data.message === 'string' ? data.message : '',
    code: typeof data.code === 'string' ? data.code : ''
  };
}

// 403 from either endpoint means one of two very different things, and the copy must not conflate
// them: the cross-origin mutation guard rejects with `{error: '...'}` and NO `code` at all, and the
// dedicated passkey origin check rejects with `PASSKEY_ORIGIN_REJECTED` -- both are an ORIGIN
// problem (this address cannot complete the ceremony) that a password-owning Owner cannot fix by
// re-authenticating. Only the server's actual Owner-role check replies with `FORBIDDEN`, which is
// the one case where the enrolling account itself (not the address) is the problem.
function forbidden403Result(code) {
  if (code === 'FORBIDDEN') {
    return { ok: false, code, message: 'Only the Owner account can enroll a passkey.' };
  }
  return {
    ok: false,
    code: code || 'PASSKEY_ORIGIN_REJECTED',
    message: 'This address can\u2019t enroll passkeys. Open the app from its exact configured secure address (https://\u2026 or http://localhost).'
  };
}

function optionsErrorResult(status, data) {
  const code = data && data.code;
  if (status === 503) {
    return { ok: false, code: code || 'PASSKEY_REGISTRATION_UNAVAILABLE', message: 'Passkey enrollment is turned off on this server right now.' };
  }
  if (status === 403) {
    return forbidden403Result(code);
  }
  if (status === 429) {
    return { ok: false, code: code || 'PASSKEY_RATE_LIMITED', message: 'Too many passkey attempts. Wait a moment and try again.' };
  }
  return { ok: false, code: code || 'OPTIONS_FAILED', message: 'Could not start passkey enrollment. Try again.' };
}

function verifyErrorResult(status, data) {
  const code = data && data.code;
  if (status === 503) {
    return { ok: false, code: code || 'PASSKEY_REGISTRATION_UNAVAILABLE', message: 'Passkey enrollment is turned off on this server right now.' };
  }
  if (status === 403) {
    return forbidden403Result(code);
  }
  if (status === 429) {
    return { ok: false, code: code || 'PASSKEY_RATE_LIMITED', message: 'Too many passkey attempts. Wait a moment and try again.' };
  }
  return { ok: false, code: code || 'VERIFY_FAILED', message: 'This device could not finish passkey enrollment. Try again.' };
}

// Browser WebAuthn ceremony errors -> sanitized, keeper-facing copy. Never surface a raw
// DOMException/browser message verbatim; classify the handful of documented
// `@simplewebauthn/browser` `startRegistration()` cases and fall back to one generic message.
export function describeCeremonyError(err) {
  const name = (err && err.name) || (err && err.cause && err.cause.name);
  if (name === 'NotAllowedError') {
    return { ok: false, code: 'CEREMONY_CANCELED', message: 'Passkey enrollment was canceled or timed out before a passkey was created.' };
  }
  if (err && err.message === 'WebAuthn is not supported in this browser') {
    return { ok: false, code: 'WEBAUTHN_UNSUPPORTED', message: 'This browser does not support passkeys. Try a current version of Chrome, Edge, Safari, or Firefox.' };
  }
  const code = err && err.code;
  if (code === 'ERROR_INVALID_DOMAIN' || code === 'ERROR_INVALID_RP_ID') {
    return { ok: false, code, message: 'This address cannot register passkeys right now. Passkeys must be enrolled from the app\u2019s configured secure address.' };
  }
  if (code === 'ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED') {
    return { ok: false, code, message: 'This device already has a passkey for this account.' };
  }
  return { ok: false, code: code || 'CEREMONY_FAILED', message: 'This device could not create a passkey. Try again, or try a different device.' };
}

// Full enrollment ceremony: request options from the proxy, run the browser WebAuthn ceremony via
// the injected `startRegistrationImpl`, then verify. Resolves to `{ ok: true }` on success or
// `{ ok: false, code, message }` describing a sanitized, user-facing failure. Never throws.
export async function enrollPasskey({ fetchImpl = fetch, startRegistrationImpl } = {}) {
  if (typeof startRegistrationImpl !== 'function') {
    return { ok: false, code: 'WEBAUTHN_UNAVAILABLE', message: 'Passkeys are not available in this browser.' };
  }

  let optionsResp;
  try {
    optionsResp = await fetchImpl(PASSKEY_REGISTRATION_OPTIONS_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
  } catch (_err) {
    return { ok: false, code: 'NETWORK_ERROR', message: 'Could not reach the server to start passkey enrollment.' };
  }
  const optionsData = await readJson(optionsResp);
  if (!optionsResp.ok) return optionsErrorResult(optionsResp.status, optionsData);
  const options = optionsData && optionsData.options;
  const ceremonyHandle = optionsData && optionsData.ceremonyHandle;
  if (!options || !ceremonyHandle) {
    return { ok: false, code: 'OPTIONS_MALFORMED', message: 'The server sent an incomplete passkey enrollment request.' };
  }

  let attestation;
  try {
    attestation = await startRegistrationImpl({ optionsJSON: options });
  } catch (err) {
    return describeCeremonyError(err);
  }

  let verifyResp;
  try {
    verifyResp = await fetchImpl(PASSKEY_REGISTRATION_VERIFY_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ceremonyHandle, attestation })
    });
  } catch (_err) {
    return { ok: false, code: 'NETWORK_ERROR', message: 'Created the passkey, but could not reach the server to finish enrollment. Try again.' };
  }
  const verifyData = await readJson(verifyResp);
  if (!verifyResp.ok || verifyData.registered !== true) return verifyErrorResult(verifyResp.status, verifyData);
  return { ok: true };
}
