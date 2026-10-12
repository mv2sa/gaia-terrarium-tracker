import { describe, expect, it, vi } from 'vitest';
import {
  accountPath,
  demotePath,
  ownerOperationStatusPath,
  ownerOperationRetryPath,
  requestOwnerTransition,
  isFinalStateForAction,
  reconcileAmbiguousOwnerActionOutcome,
  classifyOwnerActionRosterOutcome,
  checkOwnerOperationStatus,
  retryOwnerOperation
} from '../../public/app/domain/owner-actions.js';

function jsonResponse(status, body) {
  return { ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body) };
}

describe('owner-actions domain: paths', () => {
  it('escapes the target id in every path', () => {
    expect(accountPath('a b/c')).toBe('/api/auth/accounts/a%20b%2Fc');
    expect(demotePath('a b/c')).toBe('/api/auth/accounts/a%20b%2Fc/demote');
    expect(ownerOperationStatusPath('op 1')).toBe('/api/auth/owner-operations/op%201');
    expect(ownerOperationRetryPath('op 1')).toBe('/api/auth/owner-operations/op%201/retry');
  });
});

describe('owner-actions domain: requestOwnerTransition', () => {
  const body = {
    targetId: 'owner-2', grant: 'g1', authorityRevision: 3, actorLabel: 'Household Owner', subjectLabel: 'Second Owner'
  };

  it('POSTs demote_owner to the demote path with the exact frozen body', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, { operation_id: 'op-1', phase: 'complete' }));
    const result = await requestOwnerTransition({ fetchImpl, action: 'demote_owner', ...body });
    expect(fetchImpl).toHaveBeenCalledWith(demotePath('owner-2'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ grant: 'g1', authority_revision: 3, actor_label: 'Household Owner', subject_label: 'Second Owner' })
    });
    expect(result).toEqual({ ok: true, pending: false, operationId: 'op-1', phase: 'complete' });
  });

  it('DELETEs remove_owner_access to the account path with the exact frozen body', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, { operation_id: 'op-2', phase: 'complete' }));
    const result = await requestOwnerTransition({ fetchImpl, action: 'remove_owner_access', ...body });
    expect(fetchImpl).toHaveBeenCalledWith(accountPath('owner-2'), expect.objectContaining({ method: 'DELETE' }));
    expect(result).toEqual({ ok: true, pending: false, operationId: 'op-2', phase: 'complete' });
  });

  it('a 202 is a success with pending:true, never treated as a failure', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(202, { operation_id: 'op-3', phase: 'pending_committed' }));
    const result = await requestOwnerTransition({ fetchImpl, action: 'demote_owner', ...body });
    expect(result).toEqual({ ok: true, pending: true, operationId: 'op-3', phase: 'pending_committed' });
  });

  it.each([
    ['FINAL_OWNER_REQUIRED', 403],
    ['OWNER_MUTATION_IN_PROGRESS', 403],
    ['OWNER_MUTATION_DENIED', 403],
    ['OWNER_CONTINUITY_OUTBOX_FULL', 503],
    ['OWNER_OPERATION_CAPACITY', 503],
    ['OWNER_CREDENTIAL_CLEANUP_UNAVAILABLE', 503]
  ])('every denial code (%s) marks the grant stale and never says Delete Account', async (code, status) => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(status, { code }));
    const result = await requestOwnerTransition({ fetchImpl, action: 'demote_owner', ...body });
    expect(result).toMatchObject({ ok: false, stale: true, code });
    expect(result.message.toLowerCase()).not.toContain('delete account');
  });

  it('an unexpected 500 is treated the same generic, stale way', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(500, { code: 'OWNER_OPERATION_FAILED' }));
    const result = await requestOwnerTransition({ fetchImpl, action: 'demote_owner', ...body });
    expect(result).toMatchObject({ ok: false, stale: true });
  });

  it('never throws on a network error and marks it explicitly non-stale', async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new Error('offline'));
    const result = await requestOwnerTransition({ fetchImpl, action: 'demote_owner', ...body });
    expect(result).toEqual({ ok: false, stale: false, code: 'NETWORK_ERROR', message: expect.any(String) });
  });

  it('treats a malformed 200/202 (missing operation_id/phase) as a failure', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, {}));
    const result = await requestOwnerTransition({ fetchImpl, action: 'demote_owner', ...body });
    expect(result).toMatchObject({ ok: false, code: 'OPERATION_MALFORMED' });
  });

  it('never leaks the grant string into an error result', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(403, { code: 'OWNER_MUTATION_DENIED' }));
    const result = await requestOwnerTransition({ fetchImpl, action: 'demote_owner', ...body, grant: 'super-secret-grant-token' });
    expect(JSON.stringify(result)).not.toContain('super-secret-grant-token');
  });
});

describe('owner-actions domain: isFinalStateForAction', () => {
  it('recognizes the demote_owner final state', () => {
    expect(isFinalStateForAction({ role: 'keeper', disabled: false, removed: false }, 'demote_owner')).toBe(true);
    expect(isFinalStateForAction({ role: 'keeper', disabled: false, removed: false, revocation_pending: true }, 'demote_owner')).toBe(false);
  });

  it('recognizes the remove_owner_access final state', () => {
    expect(isFinalStateForAction({ role: 'keeper', disabled: true, removed: true }, 'remove_owner_access')).toBe(true);
    expect(isFinalStateForAction({ role: 'keeper', disabled: false, removed: false }, 'remove_owner_access')).toBe(false);
  });

  it('rejects an unknown action or missing account', () => {
    expect(isFinalStateForAction({ role: 'keeper' }, 'promote_owner')).toBe(false);
    expect(isFinalStateForAction(undefined, 'demote_owner')).toBe(false);
  });
});

describe('owner-actions domain: reconcileAmbiguousOwnerActionOutcome', () => {
  const boundRevision = 3;

  it('reconciles as committed (pending) when the target is now revocation_pending and the revision advanced', () => {
    const decision = reconcileAmbiguousOwnerActionOutcome({
      freshAccount: { id: 'o1', role: 'owner', disabled: false, removed: false, revocation_pending: true },
      freshAuthorityRevision: boundRevision + 1, previousAuthorityRevision: boundRevision, action: 'demote_owner'
    });
    expect(decision).toEqual({ outcome: 'committed', pending: true });
  });

  it('reconciles as committed (not pending) when the target already shows the final state', () => {
    const decision = reconcileAmbiguousOwnerActionOutcome({
      freshAccount: { id: 'o1', role: 'keeper', disabled: false, removed: false },
      freshAuthorityRevision: boundRevision + 1, previousAuthorityRevision: boundRevision, action: 'demote_owner'
    });
    expect(decision).toEqual({ outcome: 'committed', pending: false });
  });

  it('retries in place when the target is still an eligible active Owner at the same revision', () => {
    const decision = reconcileAmbiguousOwnerActionOutcome({
      freshAccount: { id: 'o1', role: 'owner', disabled: false },
      freshAuthorityRevision: boundRevision, previousAuthorityRevision: boundRevision, action: 'demote_owner'
    });
    expect(decision).toEqual({ outcome: 'retry' });
  });

  it.each([
    ['missing target', undefined, boundRevision, 'demote_owner'],
    ['disabled Owner (not yet pending)', { id: 'o1', role: 'owner', disabled: true }, boundRevision, 'demote_owner'],
    ['still Owner but at an unexplained different revision', { id: 'o1', role: 'owner', disabled: false }, boundRevision + 1, 'demote_owner'],
    ['some other unexplained role at the same revision', { id: 'o1', role: 'demo' }, boundRevision, 'demote_owner']
  ])('is denied (not committed, not retry) for %s', (_name, freshAccount, freshAuthorityRevision, action) => {
    const decision = reconcileAmbiguousOwnerActionOutcome({ freshAccount, freshAuthorityRevision, previousAuthorityRevision: boundRevision, action });
    expect(decision).toEqual({ outcome: 'denied' });
  });
});

describe('owner-actions domain: classifyOwnerActionRosterOutcome', () => {
  const boundRevision = 3;

  it('reconciles as committed (pending) when the roster read succeeds and shows revocation_pending at an advanced revision', () => {
    const roster = {
      ok: true,
      accounts: [{ id: 'o1', role: 'owner', disabled: false, removed: false, revocation_pending: true }],
      authorityRevision: boundRevision + 1
    };
    const decision = classifyOwnerActionRosterOutcome({ roster, targetId: 'o1', previousAuthorityRevision: boundRevision, action: 'demote_owner' });
    expect(decision).toEqual({ outcome: 'committed', pending: true });
  });

  it('reconciles as committed (not pending) when the roster read succeeds and shows the final state', () => {
    const roster = {
      ok: true,
      accounts: [{ id: 'o1', role: 'keeper', disabled: false, removed: false }],
      authorityRevision: boundRevision + 1
    };
    const decision = classifyOwnerActionRosterOutcome({ roster, targetId: 'o1', previousAuthorityRevision: boundRevision, action: 'demote_owner' });
    expect(decision).toEqual({ outcome: 'committed', pending: false });
  });

  it('retries in place when the roster read succeeds and the target is unchanged at the same revision', () => {
    const roster = { ok: true, accounts: [{ id: 'o1', role: 'owner', disabled: false }], authorityRevision: boundRevision };
    const decision = classifyOwnerActionRosterOutcome({ roster, targetId: 'o1', previousAuthorityRevision: boundRevision, action: 'demote_owner' });
    expect(decision).toEqual({ outcome: 'retry' });
  });

  it('is denied when the roster read succeeds but the target/revision combination is unexplained', () => {
    const roster = { ok: true, accounts: [{ id: 'o1', role: 'demo' }], authorityRevision: boundRevision };
    const decision = classifyOwnerActionRosterOutcome({ roster, targetId: 'o1', previousAuthorityRevision: boundRevision, action: 'demote_owner' });
    expect(decision).toEqual({ outcome: 'denied' });
  });

  // Ora-9's release blocker: a self action's confirm request can fail with NETWORK_ERROR before
  // the server ever receives the mutation (e.g. a Playwright-aborted request), and the follow-up
  // roster read can independently, coincidentally fail 401/403 for an entirely unrelated reason.
  // That combination must NEVER be reconciled as 'committed' (pending or otherwise) -- it is its
  // own distinct, honest "the read itself lost auth" outcome, clearly not the roster.ok successes
  // above.
  it('is authLossUnknown -- distinct from committed/pending -- when the roster read itself fails authenticated/authorized', () => {
    const roster = { ok: false, authLoss: true };
    const decision = classifyOwnerActionRosterOutcome({ roster, targetId: 'o1', previousAuthorityRevision: boundRevision, action: 'demote_owner' });
    expect(decision).toEqual({ outcome: 'authLossUnknown' });
    expect(decision.outcome).not.toBe('committed');
  });

  it('is unknown (not authLossUnknown, not committed) for any other roster failure', () => {
    expect(classifyOwnerActionRosterOutcome({ roster: { ok: false, authLoss: false }, targetId: 'o1', previousAuthorityRevision: boundRevision, action: 'demote_owner' }))
      .toEqual({ outcome: 'unknown' });
    expect(classifyOwnerActionRosterOutcome({ roster: undefined, targetId: 'o1', previousAuthorityRevision: boundRevision, action: 'demote_owner' }))
      .toEqual({ outcome: 'unknown' });
  });
});

describe('owner-actions domain: checkOwnerOperationStatus / retryOwnerOperation', () => {
  it('a 200 complete response reports complete:true, pending:false', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, { operation_id: 'op-1', phase: 'complete' }));
    expect(await checkOwnerOperationStatus({ fetchImpl, operationId: 'op-1' })).toEqual({
      ok: true, operationId: 'op-1', phase: 'complete', complete: true, pending: false
    });
  });

  it('a 202 in-progress response reports complete:false, pending:true', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(202, { operation_id: 'op-1', phase: 'sqlite_cleaned' }));
    expect(await retryOwnerOperation({ fetchImpl, operationId: 'op-1' })).toEqual({
      ok: true, operationId: 'op-1', phase: 'sqlite_cleaned', complete: false, pending: true
    });
  });

  it('a 403 with phase "denied" is a terminal denial that cannot be retried', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(403, { phase: 'denied' }));
    const result = await checkOwnerOperationStatus({ fetchImpl, operationId: 'op-1' });
    expect(result).toMatchObject({ ok: false, code: 'OPERATION_DENIED', phase: 'denied' });
  });

  it('a 403 without phase "denied" means the caller is not authorized to view/retry it', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(403, { code: 'OWNER_OPERATION_DENIED' }));
    const result = await retryOwnerOperation({ fetchImpl, operationId: 'op-1' });
    expect(result).toMatchObject({ ok: false, code: 'OWNER_OPERATION_DENIED' });
  });

  it('never throws on a network error for status or retry', async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new Error('offline'));
    expect(await checkOwnerOperationStatus({ fetchImpl, operationId: 'op-1' })).toMatchObject({ ok: false, code: 'NETWORK_ERROR' });
    expect(await retryOwnerOperation({ fetchImpl, operationId: 'op-1' })).toMatchObject({ ok: false, code: 'NETWORK_ERROR' });
  });

  it('retry POSTs to the retry path', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, { operation_id: 'op-1', phase: 'complete' }));
    await retryOwnerOperation({ fetchImpl, operationId: 'op-1' });
    expect(fetchImpl).toHaveBeenCalledWith(ownerOperationRetryPath('op-1'), { method: 'POST' });
  });

  it('status GETs the status path with no body', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, { operation_id: 'op-1', phase: 'complete' }));
    await checkOwnerOperationStatus({ fetchImpl, operationId: 'op-1' });
    expect(fetchImpl).toHaveBeenCalledWith(ownerOperationStatusPath('op-1'));
  });

  it('treats a malformed 200 (missing phase/operation_id) as a failure', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, {}));
    expect(await checkOwnerOperationStatus({ fetchImpl, operationId: 'op-1' })).toMatchObject({ ok: false, code: 'OPERATION_MALFORMED' });
  });
});
