import { describe, expect, it, vi } from 'vitest';
import { reenablePath, requestReenable, reconcileAmbiguousReenableOutcome } from '../../public/app/domain/owner-reenable.js';

function jsonResponse(status, body) {
  return { ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body) };
}

describe('owner-reenable domain: reenablePath', () => {
  it('escapes the target id', () => {
    expect(reenablePath('a b/c')).toBe('/api/auth/accounts/a%20b%2Fc/reenable');
  });
});

describe('owner-reenable domain: requestReenable', () => {
  it('POSTs the exact frozen body (no labels) and resolves on success', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, {
      user: { id: 'keeper-1', role: 'keeper' }, authority_revision: 4
    }));
    const result = await requestReenable({ fetchImpl, targetId: 'keeper-1', grant: 'g1', authorityRevision: 3 });
    expect(fetchImpl).toHaveBeenCalledWith(reenablePath('keeper-1'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ grant: 'g1', authority_revision: 3 })
    });
    expect(result).toEqual({ ok: true, user: { id: 'keeper-1', role: 'keeper' }, authorityRevision: 4 });
  });

  it('marks every denial stale and never promises unsafe direct enable', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(403, { code: 'ACCOUNT_REENABLE_DENIED' }));
    const result = await requestReenable({ fetchImpl, targetId: 't', grant: 'g', authorityRevision: 1 });
    expect(result).toMatchObject({ ok: false, stale: true, code: 'ACCOUNT_REENABLE_DENIED' });
    expect(result.message.toLowerCase()).not.toMatch(/enable.*directly|instant/);
  });

  it('a 503 gets a temporarily-unavailable message', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(503, {}));
    const result = await requestReenable({ fetchImpl, targetId: 't', grant: 'g', authorityRevision: 1 });
    expect(result.message).toContain('temporarily unavailable');
  });

  it('never throws on a network error, marked non-stale', async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new Error('offline'));
    const result = await requestReenable({ fetchImpl, targetId: 't', grant: 'g', authorityRevision: 1 });
    expect(result).toEqual({ ok: false, stale: false, code: 'NETWORK_ERROR', message: expect.any(String) });
  });

  it('treats a malformed 200 (missing user/authority_revision) as stale/malformed', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, {}));
    const result = await requestReenable({ fetchImpl, targetId: 't', grant: 'g', authorityRevision: 1 });
    expect(result).toMatchObject({ ok: false, stale: true, code: 'REENABLE_MALFORMED' });
  });

  it('never leaks the grant string into an error result', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(403, { code: 'ACCOUNT_REENABLE_DENIED' }));
    const result = await requestReenable({ fetchImpl, targetId: 't', grant: 'super-secret-grant-token', authorityRevision: 1 });
    expect(JSON.stringify(result)).not.toContain('super-secret-grant-token');
  });
});

describe('owner-reenable domain: reconcileAmbiguousReenableOutcome', () => {
  const boundRevision = 3;

  it('reconciles as success when the target is now an active Keeper and the revision advanced', () => {
    const decision = reconcileAmbiguousReenableOutcome({
      freshAccount: { id: 'k1', role: 'keeper', disabled: false, removed: false },
      freshAuthorityRevision: boundRevision + 1, previousAuthorityRevision: boundRevision
    });
    expect(decision).toEqual({ outcome: 'success' });
  });

  it('does not reconcile as success when nothing advanced', () => {
    const decision = reconcileAmbiguousReenableOutcome({
      freshAccount: { id: 'k1', role: 'keeper', disabled: false, removed: false },
      freshAuthorityRevision: boundRevision, previousAuthorityRevision: boundRevision
    });
    expect(decision.outcome).not.toBe('success');
  });

  it('retries in place when the target is still disabled/restorable at the same revision', () => {
    const decision = reconcileAmbiguousReenableOutcome({
      freshAccount: { id: 'k1', role: 'keeper', disabled: true },
      freshAuthorityRevision: boundRevision, previousAuthorityRevision: boundRevision
    });
    expect(decision).toEqual({ outcome: 'retry' });
  });

  it.each([
    ['missing target', undefined, boundRevision],
    ['revocation_pending target', { id: 'k1', role: 'keeper', disabled: true, revocation_pending: true }, boundRevision],
    ['unexplained revision jump while still disabled', { id: 'k1', role: 'keeper', disabled: true }, boundRevision + 1]
  ])('is denied for %s', (_name, freshAccount, freshAuthorityRevision) => {
    const decision = reconcileAmbiguousReenableOutcome({ freshAccount, freshAuthorityRevision, previousAuthorityRevision: boundRevision });
    expect(decision).toEqual({ outcome: 'denied' });
  });
});
