import { describe, expect, it, vi } from 'vitest';
import {
  PASSKEY_CAPABILITY_PATH,
  PASSKEY_SIGNIN_OPTIONS_PATH,
  PASSKEY_SIGNIN_VERIFY_PATH,
  authenticatePasskey,
  describeSigninCeremonyError,
  fetchPasskeySigninCapability,
  shouldRevealPasskeySigninButton
} from '../../public/app/domain/passkey-signin.js';

function jsonResponse(status, body) {
  return { ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body) };
}

describe('domain/passkey-signin: fetchPasskeySigninCapability', () => {
  it('reports available + eligible + signin-enabled when the capability endpoint returns a full payload', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, {
      secureContextEligible: true,
      signinEnabled: true,
      code: 'PASSKEY_SECURE_CONTEXT_ELIGIBLE',
      message: 'eligible message'
    }));

    const result = await fetchPasskeySigninCapability({ fetchImpl });

    expect(fetchImpl).toHaveBeenCalledWith(PASSKEY_CAPABILITY_PATH);
    expect(result).toEqual({
      available: true,
      secureContextEligible: true,
      signinEnabled: true,
      message: 'eligible message',
      code: 'PASSKEY_SECURE_CONTEXT_ELIGIBLE'
    });
  });

  it('defaults signinEnabled to false when the server omits it (signin flag off)', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, {
      secureContextEligible: true,
      code: 'PASSKEY_SECURE_CONTEXT_ELIGIBLE',
      message: 'eligible message'
    }));
    const result = await fetchPasskeySigninCapability({ fetchImpl });
    expect(result).toMatchObject({ available: true, secureContextEligible: true, signinEnabled: false });
  });

  it('defaults message/code to empty strings when the server omits them', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, { secureContextEligible: true }));
    const result = await fetchPasskeySigninCapability({ fetchImpl });
    expect(result).toEqual({ available: true, secureContextEligible: true, signinEnabled: false, message: '', code: '' });
  });

  it('reports available + ineligible with the server message when secureContextEligible is false', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, {
      secureContextEligible: false,
      signinEnabled: true,
      code: 'PASSKEY_REQUIRES_SECURE_CONTEXT',
      message: 'Passkeys require HTTPS or a localhost origin.'
    }));

    const result = await fetchPasskeySigninCapability({ fetchImpl });

    expect(result.available).toBe(true);
    expect(result.secureContextEligible).toBe(false);
    expect(result.message).toBe('Passkeys require HTTPS or a localhost origin.');
  });

  it('treats a 404 (Auth v2 feature off) as unavailable so callers keep the control hidden', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(404, { error: 'Not found' }));

    const result = await fetchPasskeySigninCapability({ fetchImpl });

    expect(result).toEqual({ available: false });
  });

  it('treats a network error as unavailable', async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new Error('network down'));

    const result = await fetchPasskeySigninCapability({ fetchImpl });

    expect(result).toEqual({ available: false });
  });

  it('treats an unparseable/unexpected payload as unavailable', async () => {
    const fetchImpl = vi.fn().mockResolvedValue({ ok: true, json: () => Promise.reject(new Error('bad json')) });

    const result = await fetchPasskeySigninCapability({ fetchImpl });

    expect(result).toEqual({ available: false });

    const fetchImpl2 = vi.fn().mockResolvedValue(jsonResponse(200, { secureContextEligible: 'nope' }));
    expect(await fetchPasskeySigninCapability({ fetchImpl: fetchImpl2 })).toEqual({ available: false });
  });
});

describe('domain/passkey-signin: shouldRevealPasskeySigninButton', () => {
  const eligibleCapability = { available: true, signinEnabled: true, secureContextEligible: true };
  const browser = { PublicKeyCredential: class {}, navigator: { credentials: { get: vi.fn() } } };

  it('reveals the button when the server capability is fully eligible AND the browser is a secure context', () => {
    expect(shouldRevealPasskeySigninButton(eligibleCapability, true, browser)).toBe(true);
    expect(shouldRevealPasskeySigninButton(eligibleCapability, true, {})).toBe(false);
    expect(shouldRevealPasskeySigninButton(eligibleCapability, true, { ...browser, navigator: {} })).toBe(false);
  });

  it('hides the button when window.isSecureContext is false, even though the server reports eligible', () => {
    // This is the exact live-testing bug: the server's secureContextEligible is derived from its
    // configured BETTER_AUTH_BASE_URL (loopback), not the keeper's actual LAN/Tailscale HTTP origin.
    expect(shouldRevealPasskeySigninButton(eligibleCapability, false, browser)).toBe(false);
  });

  it('hides the button when the server capability is not available, even on a secure context', () => {
    expect(shouldRevealPasskeySigninButton({ available: false }, true, browser)).toBe(false);
  });

  it('hides the button when signinEnabled is false, even on a secure context', () => {
    expect(shouldRevealPasskeySigninButton({ available: true, signinEnabled: false, secureContextEligible: true }, true, browser)).toBe(false);
  });

  it('hides the button when the server reports secureContextEligible: false, even on a secure context', () => {
    expect(shouldRevealPasskeySigninButton({ available: true, signinEnabled: true, secureContextEligible: false }, true, browser)).toBe(false);
  });

  it('hides the button for a null/undefined capability', () => {
    expect(shouldRevealPasskeySigninButton(null, true, browser)).toBe(false);
    expect(shouldRevealPasskeySigninButton(undefined, true, browser)).toBe(false);
  });
});

describe('domain/passkey-signin: describeSigninCeremonyError', () => {
  it('classifies a NotAllowedError (user cancel / timeout) as CEREMONY_CANCELED', () => {
    const err = new Error('cancel');
    err.name = 'NotAllowedError';
    err.code = 'ERROR_PASSTHROUGH_SEE_CAUSE_PROPERTY';
    err.cause = { name: 'NotAllowedError' };

    const result = describeSigninCeremonyError(err);

    expect(result).toEqual({
      ok: false,
      code: 'CEREMONY_CANCELED',
      message: 'Passkey sign-in was canceled or timed out.'
    });
  });

  it('classifies a NotAllowedError surfaced only via err.cause.name (no own err.name)', () => {
    const err = { cause: { name: 'NotAllowedError' } };
    expect(describeSigninCeremonyError(err).code).toBe('CEREMONY_CANCELED');
  });

  it('classifies the unsupported-browser message distinctly', () => {
    const result = describeSigninCeremonyError(new Error('WebAuthn is not supported in this browser'));
    expect(result.code).toBe('WEBAUTHN_UNSUPPORTED');
    expect(result.message).toContain('does not support passkeys');
  });

  it('classifies invalid domain/RP id errors', () => {
    const err = new Error('bad domain');
    err.code = 'ERROR_INVALID_DOMAIN';
    expect(describeSigninCeremonyError(err).code).toBe('ERROR_INVALID_DOMAIN');
    expect(describeSigninCeremonyError(err).message).toContain('can\u2019t sign in with passkeys');

    const err2 = new Error('bad rp');
    err2.code = 'ERROR_INVALID_RP_ID';
    expect(describeSigninCeremonyError(err2).code).toBe('ERROR_INVALID_RP_ID');
  });

  it('falls back to a generic sanitized message for anything else, never leaking raw text', () => {
    const err = new Error('some raw browser-internal detail that should not leak');
    const result = describeSigninCeremonyError(err);
    expect(result.code).toBe('CEREMONY_FAILED');
    expect(result.message).not.toContain('raw browser-internal detail');
  });

  it('preserves a server-side error code even without a recognized name/message', () => {
    const err = new Error('boom');
    err.code = 'SOME_OTHER_CODE';
    expect(describeSigninCeremonyError(err).code).toBe('SOME_OTHER_CODE');
  });
});

describe('domain/passkey-signin: authenticatePasskey', () => {
  it('completes the full ceremony: options -> WebAuthn get -> verify -> authenticated', async () => {
    const optionsPayload = { options: { challenge: 'abc', rpId: 'example.com' }, ceremonyHandle: 'handle-1' };
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(jsonResponse(200, optionsPayload))
      .mockResolvedValueOnce(jsonResponse(200, { authenticated: true }));
    const assertion = { id: 'cred-1' };
    const startAuthenticationImpl = vi.fn().mockResolvedValue(assertion);

    const result = await authenticatePasskey({ fetchImpl, startAuthenticationImpl });

    expect(result).toEqual({ ok: true });
    expect(fetchImpl).toHaveBeenNthCalledWith(1, PASSKEY_SIGNIN_OPTIONS_PATH, {
      signal: expect.any(AbortSignal),
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    expect(startAuthenticationImpl).toHaveBeenCalledWith({ optionsJSON: optionsPayload.options });
    expect(fetchImpl).toHaveBeenNthCalledWith(2, PASSKEY_SIGNIN_VERIFY_PATH, {
      signal: expect.any(AbortSignal),
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ceremonyHandle: 'handle-1', response: assertion })
    });
  });

  it('fails fast with WEBAUTHN_UNAVAILABLE when no startAuthentication implementation is available', async () => {
    const fetchImpl = vi.fn();
    const result = await authenticatePasskey({ fetchImpl });
    expect(result).toEqual({ ok: false, code: 'WEBAUTHN_UNAVAILABLE', message: 'Passkeys are not available in this browser.' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('fails fast with WEBAUTHN_UNAVAILABLE when startAuthenticationImpl is not a function', async () => {
    const fetchImpl = vi.fn();
    const result = await authenticatePasskey({ fetchImpl, startAuthenticationImpl: 'not-a-function' });
    expect(result.code).toBe('WEBAUTHN_UNAVAILABLE');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('reports a network error when the options request itself fails', async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new Error('down'));
    const result = await authenticatePasskey({ fetchImpl, startAuthenticationImpl: vi.fn() });
    expect(result).toEqual({ ok: false, code: 'NETWORK_ERROR', message: 'Could not reach the server to start passkey sign-in.' });
  });

  it.each([
    [503, 'PASSKEY_SIGNIN_UNAVAILABLE', 'turned off on this server'],
    [403, 'PASSKEY_ORIGIN_REJECTED', 'can\u2019t sign in with passkeys'],
    [429, 'PASSKEY_RATE_LIMITED', 'Too many passkey attempts'],
    [500, 'OPTIONS_FAILED', 'Could not start passkey sign-in']
  ])('maps an options %i response to %s', async (status, expectedCode, expectedMessageFragment) => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(status, {}));
    const result = await authenticatePasskey({ fetchImpl, startAuthenticationImpl: vi.fn() });
    expect(result.ok).toBe(false);
    expect(result.code).toBe(expectedCode);
    expect(result.message).toContain(expectedMessageFragment);
  });

  it('preserves a server-provided error code from the options response over the mapped default', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(403, { code: 'PASSKEY_ORIGIN_REJECTED_CUSTOM' }));
    const result = await authenticatePasskey({ fetchImpl, startAuthenticationImpl: vi.fn() });
    expect(result.code).toBe('PASSKEY_ORIGIN_REJECTED_CUSTOM');
  });

  it('fails with OPTIONS_MALFORMED when the options response is missing options/ceremonyHandle', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, { options: null, ceremonyHandle: null }));
    const result = await authenticatePasskey({ fetchImpl, startAuthenticationImpl: vi.fn() });
    expect(result).toEqual({ ok: false, code: 'OPTIONS_MALFORMED', message: 'The server sent an incomplete passkey sign-in request.' });
  });

  it('surfaces a sanitized ceremony-cancel result when startAuthentication throws (user cancel)', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, { options: {}, ceremonyHandle: 'h' }));
    const cancelError = new Error('cancel');
    cancelError.name = 'NotAllowedError';
    const startAuthenticationImpl = vi.fn().mockRejectedValue(cancelError);

    const result = await authenticatePasskey({ fetchImpl, startAuthenticationImpl });

    expect(result.ok).toBe(false);
    expect(result.code).toBe('CEREMONY_CANCELED');
    // Only the options call happened -- verify must never be attempted after a ceremony failure.
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('surfaces a sanitized unsupported-browser result when startAuthentication throws that message', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, { options: {}, ceremonyHandle: 'h' }));
    const startAuthenticationImpl = vi.fn().mockRejectedValue(new Error('WebAuthn is not supported in this browser'));

    const result = await authenticatePasskey({ fetchImpl, startAuthenticationImpl });

    expect(result.code).toBe('WEBAUTHN_UNSUPPORTED');
  });

  it('reports a network error when the verify request itself fails after a successful ceremony', async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(jsonResponse(200, { options: {}, ceremonyHandle: 'h' }))
      .mockRejectedValueOnce(new Error('down'));
    const startAuthenticationImpl = vi.fn().mockResolvedValue({ id: 'cred' });

    const result = await authenticatePasskey({ fetchImpl, startAuthenticationImpl });

    expect(result).toEqual({
      ok: false,
      recheck: true,
      code: 'NETWORK_ERROR',
      message: 'Could not confirm passkey sign-in. Recheck sign-in status.'
    });
  });

  it.each(['options', 'options body', 'verify', 'verify body'])('bounds a stalled %s without replay', async phase => {
    vi.useFakeTimers();
    try {
      const held = Promise.withResolvers();
      const verify = phase.startsWith('verify');
      const fetchImpl = vi.fn(async url => {
        if (verify && url === PASSKEY_SIGNIN_OPTIONS_PATH) return jsonResponse(200, { options: {}, ceremonyHandle: 'h' });
        return phase.endsWith('body') ? { ok: true, json: () => held.promise } : held.promise;
      });
      const startAuthenticationImpl = vi.fn().mockResolvedValue({ id: 'synthetic' });
      const pending = authenticatePasskey({ fetchImpl, startAuthenticationImpl });
      await vi.advanceTimersByTimeAsync(15001);
      expect(fetchImpl.mock.calls.at(-1)[1].signal?.aborted).toBe(true);
      const result = await pending;
      expect(result.ok).toBe(false);
      expect(Boolean(result.recheck)).toBe(verify);
      held.resolve(jsonResponse(200, { authenticated: true }));
      await vi.advanceTimersByTimeAsync(1);
      expect(fetchImpl).toHaveBeenCalledTimes(verify ? 2 : 1);
      expect(startAuthenticationImpl).toHaveBeenCalledTimes(Number(verify));
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it.each([
    [401, 'PASSKEY_AUTH_FAILED', 'didn\u2019t match an account'],
    [503, 'PASSKEY_SIGNIN_UNAVAILABLE', 'turned off on this server'],
    [403, 'PASSKEY_ORIGIN_REJECTED', 'can\u2019t sign in with passkeys'],
    [429, 'PASSKEY_RATE_LIMITED', 'Too many passkey attempts'],
    [400, 'VERIFY_FAILED', 'couldn\u2019t complete passkey sign-in']
  ])('maps a verify %i response to %s', async (status, expectedCode, expectedMessageFragment) => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(jsonResponse(200, { options: {}, ceremonyHandle: 'h' }))
      .mockResolvedValueOnce(jsonResponse(status, {}));
    const startAuthenticationImpl = vi.fn().mockResolvedValue({ id: 'cred' });

    const result = await authenticatePasskey({ fetchImpl, startAuthenticationImpl });

    expect(result.ok).toBe(false);
    expect(result.code).toBe(expectedCode);
    expect(result.message).toContain(expectedMessageFragment);
  });

  it('preserves a server-provided error code from the verify response over the mapped default', async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(jsonResponse(200, { options: {}, ceremonyHandle: 'h' }))
      .mockResolvedValueOnce(jsonResponse(401, { code: 'PASSKEY_AUTH_FAILED_CUSTOM' }));
    const startAuthenticationImpl = vi.fn().mockResolvedValue({ id: 'cred' });

    const result = await authenticatePasskey({ fetchImpl, startAuthenticationImpl });

    expect(result.code).toBe('PASSKEY_AUTH_FAILED_CUSTOM');
  });

  it('fails with VERIFY_FAILED when the server responds 2xx but authenticated is not true', async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(jsonResponse(200, { options: {}, ceremonyHandle: 'h' }))
      .mockResolvedValueOnce(jsonResponse(200, { authenticated: false }));
    const startAuthenticationImpl = vi.fn().mockResolvedValue({ id: 'cred' });

    const result = await authenticatePasskey({ fetchImpl, startAuthenticationImpl });

    expect(result.ok).toBe(false);
    expect(result.code).toBe('VERIFY_FAILED');
  });

  it('does not throw and fails sanitized when the verify body is literal null JSON', async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(jsonResponse(200, { options: {}, ceremonyHandle: 'h' }))
      .mockResolvedValueOnce({ ok: true, status: 200, json: () => Promise.resolve(null) });
    const startAuthenticationImpl = vi.fn().mockResolvedValue({ id: 'cred' });

    const result = await authenticatePasskey({ fetchImpl, startAuthenticationImpl });

    expect(result.ok).toBe(false);
    expect(result.code).toBe('VERIFY_FAILED');
  });

  it('treats a null options body as malformed rather than throwing', async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce({ ok: true, status: 200, json: () => Promise.resolve(null) });
    const startAuthenticationImpl = vi.fn();

    const result = await authenticatePasskey({ fetchImpl, startAuthenticationImpl });

    expect(result.ok).toBe(false);
    expect(result.code).toBe('OPTIONS_MALFORMED');
    expect(startAuthenticationImpl).not.toHaveBeenCalled();
  });

  it('does not throw when the options fetch resolves to a missing response object', async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(undefined);
    const startAuthenticationImpl = vi.fn();

    const result = await authenticatePasskey({ fetchImpl, startAuthenticationImpl });

    expect(result.ok).toBe(false);
    expect(result.code).toBe('OPTIONS_FAILED');
    expect(startAuthenticationImpl).not.toHaveBeenCalled();
  });

  it('does not throw when the verify fetch resolves to a missing response object', async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(jsonResponse(200, { options: {}, ceremonyHandle: 'h' }))
      .mockResolvedValueOnce(undefined);
    const startAuthenticationImpl = vi.fn().mockResolvedValue({ id: 'cred' });

    const result = await authenticatePasskey({ fetchImpl, startAuthenticationImpl });

    expect(result.ok).toBe(false);
    expect(result.code).toBe('VERIFY_FAILED');
  });
});
