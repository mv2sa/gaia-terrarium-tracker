// A2-09.3d passkey SIGN-IN orchestration for the server-rendered /login page. Pure
// ceremony/network choreography with every side effect injected, so it stays testable without a
// browser or a real server. Mirrors public/app/domain/passkey-registration.js's structure and
// sanitized-copy conventions; see docs/better-auth-passkeys-plan.md ("A2-09.3 — passkey
// registration") for why sign-in is a separate, later, owner-gated cutover from enrollment. This
// module talks to the three A2-09.3c/A2-09.3d endpoints:
//   GET  /api/auth-v2/passkey/capability      -- secure-context eligibility + signinEnabled flag
//   POST /api/auth-v2/passkey/signin/options   -- start a sign-in ceremony (unauthenticated)
//   POST /api/auth-v2/passkey/signin/verify     -- finish a sign-in ceremony; sets tt_session
//
// `startAuthenticationImpl` is always injected by the caller (the real
// `@simplewebauthn/browser` `startAuthentication` in production; a fake in tests) so this module
// never touches `navigator.credentials` directly and stays reusable outside a DOM context.

export const PASSKEY_CAPABILITY_PATH = '/api/auth-v2/passkey/capability';
export const PASSKEY_SIGNIN_OPTIONS_PATH = '/api/auth-v2/passkey/signin/options';
export const PASSKEY_SIGNIN_VERIFY_PATH = '/api/auth-v2/passkey/signin/verify';

async function readJson(resp) {
  try {
    const data = await resp.json();
    return data && typeof data === 'object' ? data : {};
  } catch (_err) {
    return {};
  }
}

// Whether the login page should offer the "Sign in with a passkey" affordance at all. The
// capability endpoint only exists when AUTH_V2_ENABLED='1'; any network failure, non-2xx status,
// or unparseable/unexpected payload means the Auth v2 feature is off, and the caller must keep the
// control hidden rather than show an error -- there is nothing actionable to retry.
export async function fetchPasskeySigninCapability({ fetchImpl = fetch } = {}) {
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
    // Whether the server actually has passkey SIGN-IN turned on (AUTH_V2_PASSKEY_SIGNIN). Absent/
    // false means the signin endpoints do not exist, so the caller hides the control rather than
    // presenting a dead button.
    signinEnabled: data.signinEnabled === true,
    message: typeof data.message === 'string' ? data.message : '',
    code: typeof data.code === 'string' ? data.code : ''
  };
}

// Whether the login page should reveal the "Sign in with a passkey" button, combining the
// server-reported capability with the BROWSER's own `window.isSecureContext`. The server's
// `secureContextEligible` is derived from its configured BETTER_AUTH_BASE_URL (loopback there
// reads as eligible), not from the actual origin the keeper's browser loaded the page from, so a
// keeper reaching the app over a plain-HTTP LAN/Tailscale address would otherwise still see a
// button that can never complete a WebAuthn ceremony from that origin. `isSecureContext` is a
// plain injected value (mirroring `fetchImpl`) rather than read from `window` directly, so this
// stays testable without a real browser origin.
export function browserSupportsPasskey(browser, method) {
  return typeof browser?.PublicKeyCredential === 'function' && typeof browser.navigator?.credentials?.[method] === 'function';
}

export function shouldRevealPasskeySigninButton(capability, isSecureContext, browser) {
  return !!(
    capability &&
    capability.available &&
    capability.signinEnabled &&
    capability.secureContextEligible &&
    isSecureContext && browserSupportsPasskey(browser, 'get')
  );
}

function optionsErrorResult(status, data) {
  const code = data && data.code;
  if (status === 503) {
    return { ok: false, code: code || 'PASSKEY_SIGNIN_UNAVAILABLE', message: 'Passkey sign-in is turned off on this server right now.' };
  }
  if (status === 403) {
    return { ok: false, code: code || 'PASSKEY_ORIGIN_REJECTED', message: 'This address can\u2019t sign in with passkeys. Open the app from its exact configured secure address.' };
  }
  if (status === 429) {
    return { ok: false, code: code || 'PASSKEY_RATE_LIMITED', message: 'Too many passkey attempts. Wait a moment and try again.' };
  }
  return { ok: false, code: code || 'OPTIONS_FAILED', message: 'Could not start passkey sign-in. Try again, or use your password.' };
}

function verifyErrorResult(status, data) {
  const code = data && data.code;
  if (status === 401) {
    return { ok: false, code: code || 'PASSKEY_AUTH_FAILED', message: 'That passkey didn\u2019t match an account here. Try again, or sign in with your password.' };
  }
  if (status === 503) {
    return { ok: false, code: code || 'PASSKEY_SIGNIN_UNAVAILABLE', message: 'Passkey sign-in is turned off on this server right now.' };
  }
  if (status === 403) {
    return { ok: false, code: code || 'PASSKEY_ORIGIN_REJECTED', message: 'This address can\u2019t sign in with passkeys. Open the app from its exact configured secure address.' };
  }
  if (status === 429) {
    return { ok: false, code: code || 'PASSKEY_RATE_LIMITED', message: 'Too many passkey attempts. Wait a moment and try again.' };
  }
  return { ok: false, code: code || 'VERIFY_FAILED', message: 'This device couldn\u2019t complete passkey sign-in. Try again, or use your password.' };
}

// Browser WebAuthn ceremony errors -> sanitized, sign-in-facing copy. Never surface a raw
// DOMException/browser message verbatim; classify the handful of documented
// `@simplewebauthn/browser` `startAuthentication()` cases and fall back to one generic message.
export function describeSigninCeremonyError(err) {
  const name = (err && err.name) || (err && err.cause && err.cause.name);
  if (name === 'NotAllowedError') {
    return { ok: false, code: 'CEREMONY_CANCELED', message: 'Passkey sign-in was canceled or timed out.' };
  }
  if (err && err.message === 'WebAuthn is not supported in this browser') {
    return { ok: false, code: 'WEBAUTHN_UNSUPPORTED', message: 'This browser does not support passkeys. Try a current version of Chrome, Edge, Safari, or Firefox.' };
  }
  const code = err && err.code;
  if (code === 'ERROR_INVALID_DOMAIN' || code === 'ERROR_INVALID_RP_ID') {
    return { ok: false, code, message: 'This address can\u2019t sign in with passkeys. Open the app from its exact configured secure address.' };
  }
  return { ok: false, code: code || 'CEREMONY_FAILED', message: 'This device couldn\u2019t complete passkey sign-in. Try again, or use your password.' };
}

// Each network leg has its own budget including the response body. The
// authenticator owns its separate user-interaction timeout.
async function post(fetchImpl, url, body) {
  const controller = new AbortController();
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => { controller.abort(); reject(new Error('Sign-in timed out')); }, 15000);
  });
  async function send() {
    const response = await fetchImpl(url, {
      method: 'POST', signal: controller.signal,
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });
    return [response, await readJson(response)];
  }
  try { return await Promise.race([send(), deadline]); }
  finally { clearTimeout(timer); }
}

// Full sign-in ceremony: request options from the unauthenticated proxy, run the browser WebAuthn
// ceremony via the injected `startAuthenticationImpl`, then verify. Resolves to `{ ok: true }` on
// success (the server has already set the tt_session cookie) or `{ ok: false, code, message }`
// describing a sanitized, user-facing failure. Never throws.
export async function authenticatePasskey({ fetchImpl = fetch, startAuthenticationImpl } = {}) {
  if (typeof startAuthenticationImpl !== 'function') {
    return { ok: false, code: 'WEBAUTHN_UNAVAILABLE', message: 'Passkeys are not available in this browser.' };
  }

  let optionsResp, optionsData;
  try {
    [optionsResp, optionsData] = await post(fetchImpl, PASSKEY_SIGNIN_OPTIONS_PATH, {});
  } catch (_err) {
    return { ok: false, code: 'NETWORK_ERROR', message: 'Could not reach the server to start passkey sign-in.' };
  }
  if (!optionsResp || !optionsResp.ok) return optionsErrorResult(optionsResp && optionsResp.status, optionsData);
  const options = optionsData && optionsData.options;
  const ceremonyHandle = optionsData && optionsData.ceremonyHandle;
  if (!options || !ceremonyHandle) {
    return { ok: false, code: 'OPTIONS_MALFORMED', message: 'The server sent an incomplete passkey sign-in request.' };
  }

  let response;
  try {
    response = await startAuthenticationImpl({ optionsJSON: options });
  } catch (err) {
    return describeSigninCeremonyError(err);
  }

  let verifyResp, verifyData;
  try {
    [verifyResp, verifyData] = await post(fetchImpl, PASSKEY_SIGNIN_VERIFY_PATH, { ceremonyHandle, response });
  } catch (_err) {
    return { ok: false, code: 'NETWORK_ERROR', recheck: true, message: 'Could not confirm passkey sign-in. Recheck sign-in status.' };
  }
  if (!verifyResp || !verifyResp.ok || verifyData.authenticated !== true) {
    const failure = verifyErrorResult(verifyResp?.status, verifyData);
    if (!verifyResp || verifyResp.status >= 500 || verifyResp.ok) failure.recheck = true;
    return failure;
  }
  return { ok: true };
}
