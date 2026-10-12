import { describe, expect, it, vi } from 'vitest';
import {
  MAX_LABEL_BYTES,
  PASSWORD_REAUTH_PATH,
  PASSKEY_REAUTH_OPTIONS_PATH,
  PASSKEY_REAUTH_VERIFY_PATH,
  promotePath,
  validateContinuityLabel,
  requestPasswordGrant,
  requestPasskeyGrant,
  confirmPromotion,
  fetchAccountRoster,
  describePasskeyReauthCeremonyError,
  isActiveKeeperAccount,
  reconcileAmbiguousPromotionOutcome
} from '../../public/app/domain/account-promotion.js';

function jsonResponse(status, body) {
  return { ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body) };
}

describe('account-promotion domain: validateContinuityLabel', () => {
  it('requires a non-empty, trimmed value', () => {
    expect(validateContinuityLabel('')).toMatchObject({ ok: false });
    expect(validateContinuityLabel('   ')).toMatchObject({ ok: false, value: '' });
    expect(validateContinuityLabel(null)).toMatchObject({ ok: false });
    expect(validateContinuityLabel(undefined)).toMatchObject({ ok: false });
  });

  it('trims and accepts a normal label, never inferring a default from username/email', () => {
    const result = validateContinuityLabel('  Primary keeper  ');
    expect(result).toEqual({ ok: true, value: 'Primary keeper', error: '' });
  });

  it('rejects control characters', () => {
    expect(validateContinuityLabel('bad\nlabel')).toMatchObject({ ok: false });
    expect(validateContinuityLabel('bad\tlabel')).toMatchObject({ ok: false });
  });

  it(`rejects a label over ${MAX_LABEL_BYTES} UTF-8 bytes`, () => {
    // Each 'é' is 2 UTF-8 bytes, so 61 of them is 122 bytes -- over the 120-byte limit.
    const over = 'é'.repeat(61);
    expect(validateContinuityLabel(over)).toMatchObject({ ok: false });
    // 60 of them is exactly 120 bytes -- right at the boundary, must still pass.
    const atLimit = 'é'.repeat(60);
    expect(validateContinuityLabel(atLimit)).toMatchObject({ ok: true, value: atLimit });
  });
});

describe('account-promotion domain: requestPasswordGrant', () => {
  it('POSTs the exact frozen body and resolves the grant on success', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, { grant: 'g1', expires_at: '2026-01-01T00:05:00.000Z' }));
    const result = await requestPasswordGrant({
      fetchImpl, password: 'hunter2', targetId: 'keeper-1', authorityRevision: 3
    });
    expect(fetchImpl).toHaveBeenCalledWith(PASSWORD_REAUTH_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        password: 'hunter2', target_id: 'keeper-1', action: 'promote_owner',
        final_role: 'owner', authority_revision: 3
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
    expect(result.ok).toBe(false);
    expect(result.code).toBe(code);
    expect(result.message).not.toContain('undefined');
  });

  it('preserves a server-provided error code', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(401, { code: 'REAUTH_FAILED', error: 'nope' }));
    const result = await requestPasswordGrant({ fetchImpl, password: 'x', targetId: 't', authorityRevision: 1 });
    expect(result.code).toBe('REAUTH_FAILED');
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

describe('account-promotion domain: requestPasskeyGrant', () => {
  const binding = { targetId: 'keeper-1', authorityRevision: 3 };

  it('is unavailable with no injected ceremony implementation', async () => {
    const fetchImpl = vi.fn();
    const result = await requestPasskeyGrant({ fetchImpl, ...binding });
    expect(result).toMatchObject({ ok: false, code: 'WEBAUTHN_UNAVAILABLE' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('runs the full options -> ceremony -> verify ceremony and resolves the grant', async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(jsonResponse(200, { options: { challenge: 'c' }, ceremonyHandle: 'h1' }))
      .mockResolvedValueOnce(jsonResponse(200, { grant: 'g2', expires_at: '2026-01-01T00:05:00.000Z' }));
    const startAuthenticationImpl = vi.fn().mockResolvedValue({ id: 'cred-1' });
    const result = await requestPasskeyGrant({ fetchImpl, startAuthenticationImpl, ...binding });

    expect(fetchImpl).toHaveBeenNthCalledWith(1, PASSKEY_REAUTH_OPTIONS_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ target_id: 'keeper-1', action: 'promote_owner', final_role: 'owner', authority_revision: 3 })
    });
    expect(startAuthenticationImpl).toHaveBeenCalledWith({ optionsJSON: { challenge: 'c' } });
    expect(fetchImpl).toHaveBeenNthCalledWith(2, PASSKEY_REAUTH_VERIFY_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        target_id: 'keeper-1', action: 'promote_owner', final_role: 'owner', authority_revision: 3,
        ceremonyHandle: 'h1', response: { id: 'cred-1' }
      })
    });
    expect(result).toEqual({ ok: true, grant: 'g2', expiresAt: '2026-01-01T00:05:00.000Z' });
  });

  it('never mints a login session and copy never uses login/session wording', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(401, { code: 'REAUTH_FAILED' }));
    const result = await requestPasskeyGrant({ fetchImpl, startAuthenticationImpl: vi.fn(), ...binding });
    expect(result.message.toLowerCase()).not.toMatch(/log ?in|session/);
  });

  it.each([
    [503, 'PASSKEY_REAUTH_UNAVAILABLE'],
    [403, 'PASSKEY_ORIGIN_REJECTED'],
    [429, 'PASSKEY_RATE_LIMITED'],
    [401, 'REAUTH_FAILED']
  ])('maps a %i options response to a sanitized error', async (status, code) => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(status, {}));
    const result = await requestPasskeyGrant({ fetchImpl, startAuthenticationImpl: vi.fn(), ...binding });
    expect(result).toMatchObject({ ok: false, code });
  });

  it('does not attempt verify when the ceremony itself throws', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, { options: {}, ceremonyHandle: 'h1' }));
    const cancelError = new Error('The user aborted a request.');
    cancelError.name = 'NotAllowedError';
    const startAuthenticationImpl = vi.fn().mockRejectedValue(cancelError);
    const result = await requestPasskeyGrant({ fetchImpl, startAuthenticationImpl, ...binding });
    expect(result).toMatchObject({ ok: false, code: 'CEREMONY_CANCELED' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('maps a verify-side failure distinctly from options failures', async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(jsonResponse(200, { options: {}, ceremonyHandle: 'h1' }))
      .mockResolvedValueOnce(jsonResponse(401, { code: 'REAUTH_FAILED' }));
    const startAuthenticationImpl = vi.fn().mockResolvedValue({ id: 'cred-1' });
    const result = await requestPasskeyGrant({ fetchImpl, startAuthenticationImpl, ...binding });
    expect(result).toMatchObject({ ok: false, code: 'REAUTH_FAILED' });
  });

  it('never throws on a network error', async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new Error('offline'));
    const result = await requestPasskeyGrant({ fetchImpl, startAuthenticationImpl: vi.fn(), ...binding });
    expect(result).toMatchObject({ ok: false, code: 'NETWORK_ERROR' });
  });

  it('treats a malformed options/verify response as a failure', async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(jsonResponse(200, {}));
    const result = await requestPasskeyGrant({ fetchImpl, startAuthenticationImpl: vi.fn(), ...binding });
    expect(result).toMatchObject({ ok: false, code: 'OPTIONS_MALFORMED' });
  });
});

describe('account-promotion domain: describePasskeyReauthCeremonyError', () => {
  it('classifies documented WebAuthn ceremony errors distinctly', () => {
    expect(describePasskeyReauthCeremonyError({ message: 'WebAuthn is not supported in this browser' }))
      .toMatchObject({ code: 'WEBAUTHN_UNSUPPORTED' });
    expect(describePasskeyReauthCeremonyError({ code: 'ERROR_INVALID_RP_ID' })).toMatchObject({ code: 'ERROR_INVALID_RP_ID' });
    expect(describePasskeyReauthCeremonyError(new Error('mystery'))).toMatchObject({ code: 'CEREMONY_FAILED' });
  });
});

describe('account-promotion domain: confirmPromotion', () => {
  it('POSTs the exact frozen body to the target-scoped path and resolves on success', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, { user: { id: 'keeper-1', role: 'owner' }, authority_revision: 4 }));
    const result = await confirmPromotion({
      fetchImpl, targetId: 'keeper-1', grant: 'g1', authorityRevision: 3, actorLabel: 'Primary keeper', subjectLabel: 'Second keeper'
    });
    expect(fetchImpl).toHaveBeenCalledWith(promotePath('keeper-1'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ grant: 'g1', authority_revision: 3, actor_label: 'Primary keeper', subject_label: 'Second keeper' })
    });
    expect(result).toEqual({ ok: true, user: { id: 'keeper-1', role: 'owner' }, authorityRevision: 4 });
  });

  it('escapes the target id in the URL path', () => {
    expect(promotePath('a b/c')).toBe('/api/auth/accounts/a%20b%2Fc/promote');
  });

  it.each([
    [403, { code: 'PROMOTION_DENIED' }],
    [409, {}],
    [400, { code: 'PROMOTION_DENIED' }]
  ])('marks a %i response stale so the caller returns to re-auth rather than retrying', async (status, body) => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(status, body));
    const result = await confirmPromotion({ fetchImpl, targetId: 't', grant: 'g', authorityRevision: 1, actorLabel: 'a', subjectLabel: 'b' });
    expect(result.ok).toBe(false);
    expect(result.stale).toBe(true);
  });

  it('a 429 is not marked stale (no grant consumption implied)', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(429, {}));
    const result = await confirmPromotion({ fetchImpl, targetId: 't', grant: 'g', authorityRevision: 1, actorLabel: 'a', subjectLabel: 'b' });
    expect(result).toMatchObject({ ok: false, stale: false, code: 'REAUTH_RATE_LIMITED' });
  });

  it('never throws on a network error and marks it explicitly non-stale (retryable in place)', async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new Error('offline'));
    const result = await confirmPromotion({ fetchImpl, targetId: 't', grant: 'g', authorityRevision: 1, actorLabel: 'a', subjectLabel: 'b' });
    expect(result).toEqual({ ok: false, stale: false, code: 'NETWORK_ERROR', message: expect.any(String) });
  });

  it('treats a malformed 200 (missing user/authority_revision) as stale/malformed', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, {}));
    const result = await confirmPromotion({ fetchImpl, targetId: 't', grant: 'g', authorityRevision: 1, actorLabel: 'a', subjectLabel: 'b' });
    expect(result).toMatchObject({ ok: false, stale: true, code: 'PROMOTION_MALFORMED' });
  });

  it('never leaks the grant string into an error result', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(403, { code: 'PROMOTION_DENIED' }));
    const result = await confirmPromotion({ fetchImpl, targetId: 't', grant: 'super-secret-grant-token', authorityRevision: 1, actorLabel: 'a', subjectLabel: 'b' });
    expect(JSON.stringify(result)).not.toContain('super-secret-grant-token');
  });
});

describe('account-promotion domain: fetchAccountRoster', () => {
  it('resolves accounts and authority revision on success', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, {
      accounts: [{ id: 'a', role: 'owner', disabled: false }], authority_revision: 5
    }));
    const result = await fetchAccountRoster({ fetchImpl });
    expect(result).toEqual({ ok: true, accounts: [{ id: 'a', role: 'owner', disabled: false }], authorityRevision: 5 });
  });

  it('fails closed on a non-2xx response, malformed payload, or network error', async () => {
    expect(await fetchAccountRoster({ fetchImpl: vi.fn().mockResolvedValue(jsonResponse(200, { accounts: [] })) })).toEqual({ ok: false, authLoss: false });
    expect(await fetchAccountRoster({ fetchImpl: vi.fn().mockRejectedValue(new Error('offline')) })).toEqual({ ok: false, authLoss: false });
  });

  it('signals a structured authLoss for 401/403 responses (re-exported from owner-accounts.js)', async () => {
    expect(await fetchAccountRoster({ fetchImpl: vi.fn().mockResolvedValue(jsonResponse(401, {})) })).toEqual({ ok: false, authLoss: true });
    expect(await fetchAccountRoster({ fetchImpl: vi.fn().mockResolvedValue(jsonResponse(403, {})) })).toEqual({ ok: false, authLoss: true });
  });
});

describe('account-promotion domain: isActiveKeeperAccount', () => {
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
    ['revocation_pending', { ...KEEPER, revocation_pending: true }],
    ['removed and revocation_pending together', { ...KEEPER, removed: true, revocation_pending: true }]
  ])('rejects %s', (_name, account) => {
    expect(isActiveKeeperAccount(account)).toBe(false);
  });
});

describe('account-promotion domain: reconcileAmbiguousPromotionOutcome', () => {
  const boundRevision = 3;
  const subjectLabel = 'Second keeper';

  it('reconciles as success when the target is now Owner with the exact submitted label and the revision advanced', () => {
    const decision = reconcileAmbiguousPromotionOutcome({
      freshAccount: { id: 'k1', role: 'owner', display_label: subjectLabel },
      freshAuthorityRevision: boundRevision + 1,
      previousAuthorityRevision: boundRevision,
      subjectLabel
    });
    expect(decision).toEqual({ outcome: 'success' });
  });

  it('does not reconcile as success when the label does not match, even if promoted and advanced', () => {
    const decision = reconcileAmbiguousPromotionOutcome({
      freshAccount: { id: 'k1', role: 'owner', display_label: 'Someone else entirely' },
      freshAuthorityRevision: boundRevision + 1,
      previousAuthorityRevision: boundRevision,
      subjectLabel
    });
    expect(decision.outcome).not.toBe('success');
  });

  it('does not reconcile as success when promoted but the revision did not advance', () => {
    const decision = reconcileAmbiguousPromotionOutcome({
      freshAccount: { id: 'k1', role: 'owner', display_label: subjectLabel },
      freshAuthorityRevision: boundRevision,
      previousAuthorityRevision: boundRevision,
      subjectLabel
    });
    expect(decision.outcome).not.toBe('success');
  });

  it('retries in place when the target is still an eligible active Keeper at the same revision', () => {
    const decision = reconcileAmbiguousPromotionOutcome({
      freshAccount: { id: 'k1', role: 'keeper', disabled: false },
      freshAuthorityRevision: boundRevision,
      previousAuthorityRevision: boundRevision,
      subjectLabel
    });
    expect(decision).toEqual({ outcome: 'retry' });
  });

  it.each([
    ['missing target', undefined, boundRevision],
    ['disabled Keeper', { id: 'k1', role: 'keeper', disabled: true }, boundRevision],
    ['removed Keeper', { id: 'k1', role: 'keeper', removed: true }, boundRevision],
    ['revocation_pending Keeper', { id: 'k1', role: 'keeper', revocation_pending: true }, boundRevision],
    ['still Keeper but at an unexplained different revision', { id: 'k1', role: 'keeper', disabled: false }, boundRevision + 1],
    ['some other unexplained role', { id: 'k1', role: 'demo', disabled: false }, boundRevision]
  ])('is denied (not success, not retry) for %s', (_name, freshAccount, freshAuthorityRevision) => {
    const decision = reconcileAmbiguousPromotionOutcome({ freshAccount, freshAuthorityRevision, previousAuthorityRevision: boundRevision, subjectLabel });
    expect(decision).toEqual({ outcome: 'denied' });
  });
});
