import { describe, expect, it, vi } from 'vitest';
import {
  MAX_LABEL_BYTES,
  PASSWORD_REAUTH_PATH,
  PASSKEY_REAUTH_OPTIONS_PATH,
  PASSKEY_REAUTH_VERIFY_PATH,
  fetchAccountRoster,
  isActiveOwnerAccount,
  isActiveKeeperAccount,
  isRestorableKeeperAccount,
  countActiveOwners,
  validateContinuityLabel,
  requestPasswordGrant,
  requestPasskeyGrant,
  describePasskeyReauthCeremonyError
} from '../../public/app/domain/owner-accounts.js';

function jsonResponse(status, body) {
  return { ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body) };
}

describe('owner-accounts domain: fetchAccountRoster', () => {
  it('resolves accounts and authority revision on success', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, {
      accounts: [{ id: 'a', role: 'owner', disabled: false }], authority_revision: 5
    }));
    const result = await fetchAccountRoster({ fetchImpl });
    expect(result).toEqual({ ok: true, accounts: [{ id: 'a', role: 'owner', disabled: false }], authorityRevision: 5 });
  });

  it('fails closed on a non-2xx response, malformed payload, or network error', async () => {
    expect(await fetchAccountRoster({ fetchImpl: vi.fn().mockResolvedValue(jsonResponse(200, { accounts: [] })) })).toEqual({ ok: false, authLoss: false });
    expect(await fetchAccountRoster({ fetchImpl: vi.fn().mockResolvedValue(jsonResponse(500, {})) })).toEqual({ ok: false, authLoss: false });
    expect(await fetchAccountRoster({ fetchImpl: vi.fn().mockRejectedValue(new Error('offline')) })).toEqual({ ok: false, authLoss: false });
  });

  it('signals a structured authLoss for 401 (no session) and 403 (forbidden) responses', async () => {
    expect(await fetchAccountRoster({ fetchImpl: vi.fn().mockResolvedValue(jsonResponse(401, { code: 'AUTH_REQUIRED' })) }))
      .toEqual({ ok: false, authLoss: true });
    expect(await fetchAccountRoster({ fetchImpl: vi.fn().mockResolvedValue(jsonResponse(403, { code: 'FORBIDDEN' })) }))
      .toEqual({ ok: false, authLoss: true });
  });
});

describe('owner-accounts domain: isActiveOwnerAccount', () => {
  it.each([
    ['owner', { id: 'o1', role: 'owner', disabled: false }],
    ['legacy admin alias', { id: 'o1', role: 'admin', disabled: false }]
  ])('accepts an active, enabled, non-removed, non-pending %s', (_name, account) => {
    expect(isActiveOwnerAccount(account)).toBe(true);
  });

  it.each([
    ['missing account', undefined],
    ['keeper role', { id: 'k1', role: 'keeper' }],
    ['demo role', { id: 'd1', role: 'demo' }],
    ['disabled', { id: 'o1', role: 'owner', disabled: true }],
    ['removed', { id: 'o1', role: 'owner', removed: true }],
    ['revocation_pending', { id: 'o1', role: 'owner', revocation_pending: true }]
  ])('rejects %s', (_name, account) => {
    expect(isActiveOwnerAccount(account)).toBe(false);
  });
});

describe('owner-accounts domain: isActiveKeeperAccount', () => {
  const KEEPER = { id: 'k1', role: 'keeper', disabled: false };

  it('accepts an active, enabled, non-removed, non-pending Keeper', () => {
    expect(isActiveKeeperAccount(KEEPER)).toBe(true);
  });

  it.each([
    ['missing account', undefined],
    ['non-keeper role (owner)', { ...KEEPER, role: 'owner' }],
    ['non-keeper role (demo)', { ...KEEPER, role: 'demo' }],
    ['disabled', { ...KEEPER, disabled: true }],
    ['removed', { ...KEEPER, removed: true }],
    ['revocation_pending', { ...KEEPER, revocation_pending: true }]
  ])('rejects %s', (_name, account) => {
    expect(isActiveKeeperAccount(account)).toBe(false);
  });
});

describe('owner-accounts domain: isRestorableKeeperAccount', () => {
  it('accepts a disabled, non-pending Keeper regardless of removed (ordinary disable or tombstone)', () => {
    expect(isRestorableKeeperAccount({ id: 'k1', role: 'keeper', disabled: true, removed: false })).toBe(true);
    expect(isRestorableKeeperAccount({ id: 'k1', role: 'keeper', disabled: true, removed: true })).toBe(true);
  });

  it.each([
    ['missing account', undefined],
    ['not disabled', { id: 'k1', role: 'keeper', disabled: false }],
    ['non-keeper role', { id: 'o1', role: 'owner', disabled: true }],
    ['demo role', { id: 'd1', role: 'demo', disabled: true }],
    ['revocation_pending', { id: 'k1', role: 'keeper', disabled: true, revocation_pending: true }]
  ])('rejects %s', (_name, account) => {
    expect(isRestorableKeeperAccount(account)).toBe(false);
  });
});

describe('owner-accounts domain: countActiveOwners', () => {
  it('counts only active Owners, ignoring non-array input', () => {
    expect(countActiveOwners([
      { id: 'o1', role: 'owner' },
      { id: 'o2', role: 'admin' },
      { id: 'o3', role: 'owner', disabled: true },
      { id: 'k1', role: 'keeper' }
    ])).toBe(2);
    expect(countActiveOwners(undefined)).toBe(0);
    expect(countActiveOwners(null)).toBe(0);
  });
});

describe('owner-accounts domain: validateContinuityLabel', () => {
  it('requires a non-empty, trimmed value', () => {
    expect(validateContinuityLabel('')).toMatchObject({ ok: false });
    expect(validateContinuityLabel('   ')).toMatchObject({ ok: false, value: '' });
    expect(validateContinuityLabel(null)).toMatchObject({ ok: false });
  });

  it('trims and accepts a normal label', () => {
    expect(validateContinuityLabel('  Primary owner  ')).toEqual({ ok: true, value: 'Primary owner', error: '' });
  });

  it('rejects control characters', () => {
    expect(validateContinuityLabel('bad\nlabel')).toMatchObject({ ok: false });
  });

  it(`rejects a label over ${MAX_LABEL_BYTES} UTF-8 bytes`, () => {
    expect(validateContinuityLabel('é'.repeat(61))).toMatchObject({ ok: false });
    expect(validateContinuityLabel('é'.repeat(60))).toMatchObject({ ok: true });
  });
});

describe('owner-accounts domain: requestPasswordGrant', () => {
  it('defaults to the promote_owner/owner transition when action/finalRole are omitted', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, { grant: 'g1', expires_at: '2026-01-01T00:05:00.000Z' }));
    await requestPasswordGrant({ fetchImpl, password: 'x', targetId: 't', authorityRevision: 1 });
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body)).toMatchObject({ action: 'promote_owner', final_role: 'owner' });
  });

  it('POSTs the exact action/final_role for a demote_owner transition', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, { grant: 'g1', expires_at: '2026-01-01T00:05:00.000Z' }));
    const result = await requestPasswordGrant({
      fetchImpl, password: 'hunter2', targetId: 'owner-2', authorityRevision: 3, action: 'demote_owner', finalRole: 'keeper'
    });
    expect(fetchImpl).toHaveBeenCalledWith(PASSWORD_REAUTH_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        password: 'hunter2', target_id: 'owner-2', action: 'demote_owner', final_role: 'keeper', authority_revision: 3
      })
    });
    expect(result).toEqual({ ok: true, grant: 'g1', expiresAt: '2026-01-01T00:05:00.000Z' });
  });

  it.each([
    [401, {}, 'REAUTH_FAILED'],
    [429, {}, 'REAUTH_RATE_LIMITED'],
    [500, {}, 'REAUTH_FAILED']
  ])('maps a %i response to a sanitized, non-enumerating error', async (status, body, code) => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(status, body));
    const result = await requestPasswordGrant({ fetchImpl, password: 'x', targetId: 't', authorityRevision: 1 });
    expect(result).toMatchObject({ ok: false, code });
  });

  it('never throws on a network error', async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new Error('offline'));
    const result = await requestPasswordGrant({ fetchImpl, password: 'x', targetId: 't', authorityRevision: 1 });
    expect(result).toMatchObject({ ok: false, code: 'NETWORK_ERROR' });
  });

  it('treats a malformed 200 (missing grant) as a failure', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, {}));
    const result = await requestPasswordGrant({ fetchImpl, password: 'x', targetId: 't', authorityRevision: 1 });
    expect(result).toMatchObject({ ok: false, code: 'REAUTH_MALFORMED' });
  });

  it('never logs/returns the password itself, even on failure', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(401, { code: 'REAUTH_FAILED' }));
    const result = await requestPasswordGrant({ fetchImpl, password: 'super-secret-pw', targetId: 't', authorityRevision: 1 });
    expect(JSON.stringify(result)).not.toContain('super-secret-pw');
  });
});

describe('owner-accounts domain: requestPasskeyGrant', () => {
  it('is unavailable with no injected ceremony implementation', async () => {
    const fetchImpl = vi.fn();
    const result = await requestPasskeyGrant({ fetchImpl, targetId: 'k1', authorityRevision: 3 });
    expect(result).toMatchObject({ ok: false, code: 'WEBAUTHN_UNAVAILABLE' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('runs the full options -> ceremony -> verify ceremony with the exact action/final_role binding', async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(jsonResponse(200, { options: { challenge: 'c' }, ceremonyHandle: 'h1' }))
      .mockResolvedValueOnce(jsonResponse(200, { grant: 'g2', expires_at: '2026-01-01T00:05:00.000Z' }));
    const startAuthenticationImpl = vi.fn().mockResolvedValue({ id: 'cred-1' });
    const result = await requestPasskeyGrant({
      fetchImpl, startAuthenticationImpl, targetId: 'owner-2', authorityRevision: 3, action: 'remove_owner_access', finalRole: 'keeper'
    });

    expect(fetchImpl).toHaveBeenNthCalledWith(1, PASSKEY_REAUTH_OPTIONS_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ target_id: 'owner-2', action: 'remove_owner_access', final_role: 'keeper', authority_revision: 3 })
    });
    expect(startAuthenticationImpl).toHaveBeenCalledWith({ optionsJSON: { challenge: 'c' } });
    expect(fetchImpl).toHaveBeenNthCalledWith(2, PASSKEY_REAUTH_VERIFY_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        target_id: 'owner-2', action: 'remove_owner_access', final_role: 'keeper', authority_revision: 3,
        ceremonyHandle: 'h1', response: { id: 'cred-1' }
      })
    });
    expect(result).toEqual({ ok: true, grant: 'g2', expiresAt: '2026-01-01T00:05:00.000Z' });
  });

  it.each([
    [503, 'PASSKEY_REAUTH_UNAVAILABLE'],
    [403, 'PASSKEY_ORIGIN_REJECTED'],
    [429, 'PASSKEY_RATE_LIMITED'],
    [401, 'REAUTH_FAILED']
  ])('maps a %i options response to a sanitized error', async (status, code) => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(status, {}));
    const result = await requestPasskeyGrant({ fetchImpl, startAuthenticationImpl: vi.fn(), targetId: 't', authorityRevision: 1 });
    expect(result).toMatchObject({ ok: false, code });
  });

  it('does not attempt verify when the ceremony itself throws', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, { options: {}, ceremonyHandle: 'h1' }));
    const cancelError = new Error('The user aborted a request.');
    cancelError.name = 'NotAllowedError';
    const startAuthenticationImpl = vi.fn().mockRejectedValue(cancelError);
    const result = await requestPasskeyGrant({ fetchImpl, startAuthenticationImpl, targetId: 't', authorityRevision: 1 });
    expect(result).toMatchObject({ ok: false, code: 'CEREMONY_CANCELED' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('never throws on a network error', async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new Error('offline'));
    const result = await requestPasskeyGrant({ fetchImpl, startAuthenticationImpl: vi.fn(), targetId: 't', authorityRevision: 1 });
    expect(result).toMatchObject({ ok: false, code: 'NETWORK_ERROR' });
  });

  it('treats a malformed options/verify response as a failure', async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(jsonResponse(200, {}));
    const result = await requestPasskeyGrant({ fetchImpl, startAuthenticationImpl: vi.fn(), targetId: 't', authorityRevision: 1 });
    expect(result).toMatchObject({ ok: false, code: 'OPTIONS_MALFORMED' });
  });
});

describe('owner-accounts domain: describePasskeyReauthCeremonyError', () => {
  it('classifies documented WebAuthn ceremony errors distinctly', () => {
    expect(describePasskeyReauthCeremonyError({ message: 'WebAuthn is not supported in this browser' }))
      .toMatchObject({ code: 'WEBAUTHN_UNSUPPORTED' });
    expect(describePasskeyReauthCeremonyError({ code: 'ERROR_INVALID_RP_ID' })).toMatchObject({ code: 'ERROR_INVALID_RP_ID' });
    expect(describePasskeyReauthCeremonyError(new Error('mystery'))).toMatchObject({ code: 'CEREMONY_FAILED' });
  });
});
