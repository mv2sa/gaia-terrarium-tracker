import { describe, expect, it, vi } from 'vitest';
import {
  PASSKEY_CAPABILITY_PATH,
  PASSKEY_REGISTRATION_OPTIONS_PATH,
  PASSKEY_REGISTRATION_VERIFY_PATH,
  describeCeremonyError,
  enrollPasskey,
  fetchPasskeyCapability
} from '../../public/app/domain/passkey-registration.js';

function jsonResponse(status, body) {
  return { ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body) };
}

describe('domain/passkey-registration: fetchPasskeyCapability', () => {
  it('reports available + eligible when the capability endpoint returns a full payload', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, {
      secureContextEligible: true,
      registrationEnabled: true,
      signinEnabled: true,
      code: 'PASSKEY_SECURE_CONTEXT_ELIGIBLE',
      message: 'eligible message'
    }));

    const result = await fetchPasskeyCapability({ fetchImpl });

    expect(fetchImpl).toHaveBeenCalledWith(PASSKEY_CAPABILITY_PATH);
    expect(result).toEqual({
      available: true,
      secureContextEligible: true,
      registrationEnabled: true,
      signinEnabled: true,
      message: 'eligible message',
      code: 'PASSKEY_SECURE_CONTEXT_ELIGIBLE'
    });
  });

  it('defaults registrationEnabled to false when the server omits it (registration flag off)', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, {
      secureContextEligible: true,
      code: 'PASSKEY_SECURE_CONTEXT_ELIGIBLE',
      message: 'eligible message'
    }));
    const result = await fetchPasskeyCapability({ fetchImpl });
    expect(result).toMatchObject({ available: true, secureContextEligible: true, registrationEnabled: false, signinEnabled: false });
  });

  it('reports available + ineligible with the server message when secureContextEligible is false', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, {
      secureContextEligible: false,
      code: 'PASSKEY_REQUIRES_SECURE_CONTEXT',
      message: 'Passkeys require HTTPS or a localhost origin.'
    }));

    const result = await fetchPasskeyCapability({ fetchImpl });

    expect(result.available).toBe(true);
    expect(result.secureContextEligible).toBe(false);
    expect(result.message).toBe('Passkeys require HTTPS or a localhost origin.');
  });

  it('treats a 404 (Auth v2 feature off) as unavailable so callers hide the whole section', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(404, { error: 'Not found' }));

    const result = await fetchPasskeyCapability({ fetchImpl });

    expect(result).toEqual({ available: false });
  });

  it('treats a network error as unavailable', async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new Error('network down'));

    const result = await fetchPasskeyCapability({ fetchImpl });

    expect(result).toEqual({ available: false });
  });

  it('treats an unparseable/unexpected payload as unavailable', async () => {
    const fetchImpl = vi.fn().mockResolvedValue({ ok: true, json: () => Promise.reject(new Error('bad json')) });

    const result = await fetchPasskeyCapability({ fetchImpl });

    expect(result).toEqual({ available: false });

    const fetchImpl2 = vi.fn().mockResolvedValue(jsonResponse(200, { secureContextEligible: 'nope' }));
    expect(await fetchPasskeyCapability({ fetchImpl: fetchImpl2 })).toEqual({ available: false });
  });
});

describe('domain/passkey-registration: describeCeremonyError', () => {
  it('classifies a NotAllowedError (user cancel / no authenticator) as CEREMONY_CANCELED', () => {
    const err = new Error('cancel');
    err.name = 'NotAllowedError';
    err.code = 'ERROR_PASSTHROUGH_SEE_CAUSE_PROPERTY';
    err.cause = { name: 'NotAllowedError' };

    const result = describeCeremonyError(err);

    expect(result).toEqual({
      ok: false,
      code: 'CEREMONY_CANCELED',
      message: 'Passkey enrollment was canceled or timed out before a passkey was created.'
    });
  });

  it('classifies the unsupported-browser message distinctly', () => {
    const result = describeCeremonyError(new Error('WebAuthn is not supported in this browser'));
    expect(result.code).toBe('WEBAUTHN_UNSUPPORTED');
    expect(result.message).toContain('does not support passkeys');
  });

  it('classifies invalid domain/RP id errors', () => {
    const err = new Error('bad domain');
    err.code = 'ERROR_INVALID_DOMAIN';
    expect(describeCeremonyError(err).code).toBe('ERROR_INVALID_DOMAIN');

    const err2 = new Error('bad rp');
    err2.code = 'ERROR_INVALID_RP_ID';
    expect(describeCeremonyError(err2).code).toBe('ERROR_INVALID_RP_ID');
  });

  it('classifies an already-registered authenticator', () => {
    const err = new Error('dup');
    err.code = 'ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED';
    const result = describeCeremonyError(err);
    expect(result.message).toContain('already has a passkey');
  });

  it('falls back to a generic sanitized message for anything else, never leaking raw text', () => {
    const err = new Error('some raw browser-internal detail that should not leak');
    const result = describeCeremonyError(err);
    expect(result.code).toBe('CEREMONY_FAILED');
    expect(result.message).not.toContain('raw browser-internal detail');
  });
});

describe('domain/passkey-registration: enrollPasskey', () => {
  it('completes the full ceremony: options -> WebAuthn create -> verify', async () => {
    const optionsPayload = { options: { challenge: 'abc', user: { id: 'def' } }, ceremonyHandle: 'handle-1' };
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(jsonResponse(200, optionsPayload))
      .mockResolvedValueOnce(jsonResponse(201, { registered: true }));
    const attestation = { id: 'cred-1' };
    const startRegistrationImpl = vi.fn().mockResolvedValue(attestation);

    const result = await enrollPasskey({ fetchImpl, startRegistrationImpl });

    expect(result).toEqual({ ok: true });
    expect(fetchImpl).toHaveBeenNthCalledWith(1, PASSKEY_REGISTRATION_OPTIONS_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    expect(startRegistrationImpl).toHaveBeenCalledWith({ optionsJSON: optionsPayload.options });
    expect(fetchImpl).toHaveBeenNthCalledWith(2, PASSKEY_REGISTRATION_VERIFY_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ceremonyHandle: 'handle-1', attestation })
    });
  });

  it('fails fast with WEBAUTHN_UNAVAILABLE when no startRegistration implementation is available', async () => {
    const fetchImpl = vi.fn();
    const result = await enrollPasskey({ fetchImpl });
    expect(result).toEqual({ ok: false, code: 'WEBAUTHN_UNAVAILABLE', message: 'Passkeys are not available in this browser.' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('reports a network error when the options request itself fails', async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new Error('down'));
    const result = await enrollPasskey({ fetchImpl, startRegistrationImpl: vi.fn() });
    expect(result).toEqual({ ok: false, code: 'NETWORK_ERROR', message: 'Could not reach the server to start passkey enrollment.' });
  });

  it.each([
    [503, 'PASSKEY_REGISTRATION_UNAVAILABLE', 'turned off on this server'],
    // A bare 403 with no `code` is what the cross-origin mutation guard actually returns
    // (`{error: '...'}`, no `code`) -- it must read as an ORIGIN problem, never an Owner-role one.
    [403, 'PASSKEY_ORIGIN_REJECTED', 'Open the app from its exact configured secure address'],
    [429, 'PASSKEY_RATE_LIMITED', 'Too many passkey attempts'],
    [500, 'OPTIONS_FAILED', 'Could not start passkey enrollment']
  ])('maps an options %i response to %s', async (status, expectedCode, expectedMessageFragment) => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(status, {}));
    const result = await enrollPasskey({ fetchImpl, startRegistrationImpl: vi.fn() });
    expect(result.ok).toBe(false);
    expect(result.code).toBe(expectedCode);
    expect(result.message).toContain(expectedMessageFragment);
  });

  it('preserves a server-provided error code from the options response over the mapped default', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(403, { code: 'PASSKEY_ORIGIN_REJECTED' }));
    const result = await enrollPasskey({ fetchImpl, startRegistrationImpl: vi.fn() });
    expect(result.code).toBe('PASSKEY_ORIGIN_REJECTED');
    expect(result.message).toContain('Open the app from its exact configured secure address');
  });

  it('maps a 403 with an unrecognized code to the origin message too (only FORBIDDEN is Owner-role)', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(403, { code: 'SOME_OTHER_CODE' }));
    const result = await enrollPasskey({ fetchImpl, startRegistrationImpl: vi.fn() });
    expect(result.code).toBe('SOME_OTHER_CODE');
    expect(result.message).toContain('Open the app from its exact configured secure address');
  });

  it('keeps the Owner-role message only when the server explicitly returns code FORBIDDEN', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(403, { code: 'FORBIDDEN' }));
    const result = await enrollPasskey({ fetchImpl, startRegistrationImpl: vi.fn() });
    expect(result.code).toBe('FORBIDDEN');
    expect(result.message).toBe('Only the Owner account can enroll a passkey.');
  });

  it('fails with OPTIONS_MALFORMED when the options response is missing options/ceremonyHandle', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, { options: null, ceremonyHandle: null }));
    const result = await enrollPasskey({ fetchImpl, startRegistrationImpl: vi.fn() });
    expect(result).toEqual({ ok: false, code: 'OPTIONS_MALFORMED', message: 'The server sent an incomplete passkey enrollment request.' });
  });

  it('surfaces a sanitized ceremony-cancel result when startRegistration throws (user cancel)', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, { options: {}, ceremonyHandle: 'h' }));
    const cancelError = new Error('cancel');
    cancelError.name = 'NotAllowedError';
    const startRegistrationImpl = vi.fn().mockRejectedValue(cancelError);

    const result = await enrollPasskey({ fetchImpl, startRegistrationImpl });

    expect(result.ok).toBe(false);
    expect(result.code).toBe('CEREMONY_CANCELED');
    // Only the options call happened -- verify must never be attempted after a ceremony failure.
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('reports a network error when the verify request itself fails after a successful ceremony', async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(jsonResponse(200, { options: {}, ceremonyHandle: 'h' }))
      .mockRejectedValueOnce(new Error('down'));
    const startRegistrationImpl = vi.fn().mockResolvedValue({ id: 'cred' });

    const result = await enrollPasskey({ fetchImpl, startRegistrationImpl });

    expect(result).toEqual({
      ok: false,
      code: 'NETWORK_ERROR',
      message: 'Created the passkey, but could not reach the server to finish enrollment. Try again.'
    });
  });

  it.each([
    [503, 'PASSKEY_REGISTRATION_UNAVAILABLE'],
    [403, 'PASSKEY_ORIGIN_REJECTED'],
    [429, 'PASSKEY_RATE_LIMITED'],
    [400, 'VERIFY_FAILED']
  ])('maps a verify %i response to %s', async (status, expectedCode) => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(jsonResponse(200, { options: {}, ceremonyHandle: 'h' }))
      .mockResolvedValueOnce(jsonResponse(status, {}));
    const startRegistrationImpl = vi.fn().mockResolvedValue({ id: 'cred' });

    const result = await enrollPasskey({ fetchImpl, startRegistrationImpl });

    expect(result.ok).toBe(false);
    expect(result.code).toBe(expectedCode);
  });

  it('keeps the Owner-role message for a verify 403 only when the server returns code FORBIDDEN', async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(jsonResponse(200, { options: {}, ceremonyHandle: 'h' }))
      .mockResolvedValueOnce(jsonResponse(403, { code: 'FORBIDDEN' }));
    const startRegistrationImpl = vi.fn().mockResolvedValue({ id: 'cred' });

    const result = await enrollPasskey({ fetchImpl, startRegistrationImpl });

    expect(result.code).toBe('FORBIDDEN');
    expect(result.message).toBe('Only the Owner account can enroll a passkey.');
  });

  it('fails with VERIFY_FAILED when the server responds 2xx but registered is not true', async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(jsonResponse(200, { options: {}, ceremonyHandle: 'h' }))
      .mockResolvedValueOnce(jsonResponse(200, { registered: false }));
    const startRegistrationImpl = vi.fn().mockResolvedValue({ id: 'cred' });

    const result = await enrollPasskey({ fetchImpl, startRegistrationImpl });

    expect(result.ok).toBe(false);
    expect(result.code).toBe('VERIFY_FAILED');
  });
});
