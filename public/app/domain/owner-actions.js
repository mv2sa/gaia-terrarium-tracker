// Evergreen EV-03B Demote-to-Keeper / Remove-access domain orchestration: pure, injectable
// network logic for the Owner-authority revocation saga. No DOM, no app-state, no ctx seam --
// mirrors public/app/domain/account-promotion.js's structure exactly, reusing the shared roster
// fetch/eligibility/label-validation/re-auth-grant helpers from
// public/app/domain/owner-accounts.js so the four Owner-authority transitions (promote, demote,
// remove-access, re-enable) share one implementation of everything except the final action
// request and its outcome reconciliation.
//
// This module talks to the exact EV-03B frozen backend shapes (docs/features/auth.md, "Keeper
// authority and continuity"; docs/projects/project-evergreen.md, "EV-03 execution contract"):
//   POST   /api/auth/accounts/:id/demote          -- Owner -> Keeper (active)
//   DELETE /api/auth/accounts/:id                 -- Owner -> Keeper (disabled/removed tombstone)
//   POST   /api/auth/owner-operations/:id/retry    -- another active Owner retries stalled cleanup
//   GET    /api/auth/owner-operations/:id          -- another active Owner inspects operation status
//
// Both mutating routes return the SAME shape either way: 200 `{operation_id, phase:'complete'}`
// once the whole saga finished synchronously, or 202 `{operation_id, phase, pending:true}` when
// durable cleanup could not finish inline and will complete via retry/startup recovery. Neither is
// a failure -- both mean the grant was consumed and the transition is now in roll-forward-only
// territory (lib/owner-authority.js). Every non-2xx/202 response means the grant is already dead
// (the server consumes it before any check that can still deny the request), so every denial here
// is treated as `stale: true` and returns the caller to a fresh re-auth -- there is no "safe to
// retry with the same grant" denial case for this saga, unlike NETWORK_ERROR's own ambiguous
// reconciliation below.

import { isActiveOwnerAccount, readJsonBody } from './owner-accounts.js';

export function accountPath(targetId) {
  return `/api/auth/accounts/${encodeURIComponent(targetId)}`;
}

export function demotePath(targetId) {
  return `${accountPath(targetId)}/demote`;
}

export function ownerOperationStatusPath(operationId) {
  return `/api/auth/owner-operations/${encodeURIComponent(operationId)}`;
}

export function ownerOperationRetryPath(operationId) {
  return `${ownerOperationStatusPath(operationId)}/retry`;
}

// Owner-authority denial copy stays generic and fixed on purpose (docs/features/auth.md: "final
// Owner/eligibility/stale revision errors are generic fixed codes"): the UI never says "Delete
// Account", never distinguishes *why* a stale revision happened, and never implies the keeper did
// anything wrong. `FINAL_OWNER_REQUIRED` gets its own copy because it is the one denial reason a
// keeper can actually act on (promote another Keeper first); every other denial is the same
// "reload and confirm again" guidance the promotion flow already uses.
function ownerActionErrorResult(status, data) {
  const code = data && data.code;
  if (code === 'FINAL_OWNER_REQUIRED') {
    return { ok: false, stale: true, code, message: 'Another active Owner must remain. Promote a Keeper to Owner first, then try again.' };
  }
  if (code === 'OWNER_MUTATION_IN_PROGRESS') {
    return { ok: false, stale: true, code, message: 'Another owner change is already in progress. Wait for it to finish, then try again.' };
  }
  if (status === 503) {
    return { ok: false, stale: true, code: code || 'OWNER_OPERATION_UNAVAILABLE', message: 'This action is temporarily unavailable. Try again shortly.' };
  }
  return { ok: false, stale: true, code: code || 'OWNER_MUTATION_DENIED', message: 'That confirmation is no longer valid \u2014 the accounts list may have changed. Reload and confirm again.' };
}

// Exact frozen body `{grant, authority_revision, actor_label, subject_label}` against the
// action-specific path/method -> `{operationId, phase, pending}`. Never throws.
export async function requestOwnerTransition({
  fetchImpl = fetch, targetId, action, grant, authorityRevision, actorLabel, subjectLabel
} = {}) {
  const isRemove = action === 'remove_owner_access';
  let resp;
  try {
    resp = await fetchImpl(isRemove ? accountPath(targetId) : demotePath(targetId), {
      method: isRemove ? 'DELETE' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant,
        authority_revision: authorityRevision,
        actor_label: actorLabel,
        subject_label: subjectLabel
      })
    });
  } catch (_err) {
    return { ok: false, stale: false, code: 'NETWORK_ERROR', message: 'Could not reach the server. Check your connection and try again.' };
  }
  const data = await readJsonBody(resp);
  if (resp.status !== 200 && resp.status !== 202) return ownerActionErrorResult(resp.status, data);
  if (typeof data.operation_id !== 'string' || !data.operation_id || typeof data.phase !== 'string') {
    return { ok: false, stale: true, code: 'OPERATION_MALFORMED', message: 'The server sent an incomplete response. Reload the accounts list.' };
  }
  return { ok: true, pending: resp.status === 202, operationId: data.operation_id, phase: data.phase,
    ...(data.pushCleanupPending === true ? { pushCleanupPending: true } : {}) };
}

const FINAL_STATE_BY_ACTION = {
  demote_owner: { role: 'keeper', disabled: false, removed: false },
  remove_owner_access: { role: 'keeper', disabled: true, removed: true }
};

// Whether `account` already reflects the fully-finalized end state of `action` (used only by
// ambiguous-outcome reconciliation below -- ordinary status/roster reads use `revocation_pending`
// directly instead).
export function isFinalStateForAction(account, action) {
  const expected = FINAL_STATE_BY_ACTION[action];
  if (!expected || !account) return false;
  return account.role === expected.role && account.disabled === expected.disabled &&
    account.removed === expected.removed && account.revocation_pending !== true;
}

// A demote/remove-access request's own fetch can fail (NETWORK_ERROR) after the server already
// committed the pending transition -- the response was lost in transit, not the request. Rather
// than guessing, the caller re-reads the live roster and hands the target's fresh row plus both
// authority revisions to this pure decision function:
//   - 'committed' -- the authority revision advanced AND the target is either still mid-cleanup
//     (`revocation_pending: true`) or already shows the fully-finalized end state for `action`:
//     the transition committed (pending or complete), so the caller should reconcile this as
//     success rather than retry.
//   - 'retry'     -- the target is still an eligible active Owner and the revision has not moved:
//     nothing committed, so the grant and review step remain safe to retry in place.
//   - 'denied'    -- anything else (target missing/ineligible, or an unexplained role/revision
//     combination): the true outcome cannot be trusted from this evidence alone, so the caller
//     must return to a fresh re-auth (or a closed, truthful state) rather than assume either
//     outcome.
export function reconcileAmbiguousOwnerActionOutcome({
  freshAccount, freshAuthorityRevision, previousAuthorityRevision, action
} = {}) {
  const advanced = Number.isSafeInteger(freshAuthorityRevision) && Number.isSafeInteger(previousAuthorityRevision) &&
    freshAuthorityRevision > previousAuthorityRevision;
  if (freshAccount && advanced && (freshAccount.revocation_pending === true || isFinalStateForAction(freshAccount, action))) {
    return { outcome: 'committed', pending: freshAccount.revocation_pending === true };
  }
  if (isActiveOwnerAccount(freshAccount) && freshAuthorityRevision === previousAuthorityRevision) {
    return { outcome: 'retry' };
  }
  return { outcome: 'denied' };
}

// The single reconciliation contract the feature module consumes for a demote/remove-access
// confirm's own NETWORK_ERROR, covering the follow-up roster read whether IT succeeds or fails --
// `reconcileAmbiguousOwnerActionOutcome` above only ever sees the success case. Ora-9 flagged that
// treating the read's own `authLoss` (401/403 -- see owner-accounts.js's `fetchAccountRoster`) as
// proof the mutation reached the server was wrong: countless unrelated causes (an unrelated session
// expiry, a browser/extension blocking cookies, a second tab signing out) produce the identical
// 401/403 with no mutation ever attempted, and a real Playwright case that aborts the confirm
// request before the server ever receives it reproduces exactly that response. Positive commit
// evidence can only ever come from actually reading the target's own post-mutation state:
//   - 'committed' / 'retry' / 'denied' -- exactly `reconcileAmbiguousOwnerActionOutcome`'s own
//     outcomes, produced only when the roster read itself succeeded and returned a real,
//     attributable account/revision snapshot to reconcile against.
//   - 'authLossUnknown' -- the roster read failed because THIS read was itself unauthenticated/
//     unauthorized. Real evidence the calling session cannot continue, but NEVER evidence the
//     mutation happened -- the caller must show a neutral "signed out, status unknown" state, never
//     pending/committed copy, before sending an actor who has no session left to sign back in.
//   - 'unknown' -- any other roster failure (a further network error, malformed payload, or a
//     non-auth status): nothing can be inferred either way; safe only to let the keeper retry.
export function classifyOwnerActionRosterOutcome({ roster, targetId, previousAuthorityRevision, action } = {}) {
  if (!roster || roster.ok !== true) {
    return { outcome: roster && roster.authLoss === true ? 'authLossUnknown' : 'unknown' };
  }
  const freshAccount = roster.accounts.find(acc => String(acc.id) === String(targetId));
  return reconcileAmbiguousOwnerActionOutcome({
    freshAccount, freshAuthorityRevision: roster.authorityRevision, previousAuthorityRevision, action
  });
}

// Shared response parsing for both the retry and status endpoints -- their bodies are shaped
// identically (`{operation_id, phase}` on success, `{code}` on denial), only the HTTP verb and
// side effect differ.
function parseOperationResponse(resp, data) {
  if (resp.status === 403 && data.phase === 'denied') {
    return { ok: false, code: 'OPERATION_DENIED', phase: 'denied', message: 'This operation did not complete and was denied. It cannot be retried.' };
  }
  if (resp.status === 403) {
    return { ok: false, code: (data && data.code) || 'OWNER_OPERATION_DENIED', message: 'You can\u2019t manage this pending operation right now.' };
  }
  if (resp.status !== 200 && resp.status !== 202) {
    return { ok: false, code: (data && data.code) || 'OWNER_OPERATION_FAILED', message: 'Could not reach the pending operation right now. Try again.' };
  }
  const operationId = data.operation_id;
  const phase = data.phase;
  if (typeof operationId !== 'string' || !operationId || typeof phase !== 'string') {
    return { ok: false, code: 'OPERATION_MALFORMED', message: 'The server sent an incomplete response.' };
  }
  return { ok: true, operationId, phase, complete: phase === 'complete', pending: phase !== 'complete' };
}

// Another active Owner inspecting a pending operation's current phase. Never throws.
export async function checkOwnerOperationStatus({ fetchImpl = fetch, operationId } = {}) {
  let resp;
  try {
    resp = await fetchImpl(ownerOperationStatusPath(operationId));
  } catch (_err) {
    return { ok: false, code: 'NETWORK_ERROR', message: 'Could not reach the server. Check your connection and try again.' };
  }
  const data = await readJsonBody(resp);
  return parseOperationResponse(resp, data);
}

// Another active Owner retrying a pending operation's stalled cleanup. Never throws.
export async function retryOwnerOperation({ fetchImpl = fetch, operationId } = {}) {
  let resp;
  try {
    resp = await fetchImpl(ownerOperationRetryPath(operationId), { method: 'POST' });
  } catch (_err) {
    return { ok: false, code: 'NETWORK_ERROR', message: 'Could not reach the server. Check your connection and try again.' };
  }
  const data = await readJsonBody(resp);
  return parseOperationResponse(resp, data);
}
