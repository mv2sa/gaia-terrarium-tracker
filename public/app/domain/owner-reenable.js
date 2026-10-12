// Evergreen EV-03B Restore-access (`reenable_keeper`) domain orchestration: pure, injectable
// network logic for restoring a disabled or removed-tombstone Keeper via fresh password/passkey
// re-auth. No DOM, no app-state, no ctx seam -- mirrors public/app/domain/owner-actions.js's
// structure, reusing the shared roster fetch/eligibility helpers from
// public/app/domain/owner-accounts.js.
//
// Re-enable is a DIRECT, synchronous authority transition (docs/features/auth.md, "Keeper
// authority and continuity"; lib/local-auth.js's `reenableKeeper()`) -- unlike demote/remove
// access, it never enters the pending revocation saga, so there is no operation id, no 202, and
// no continuity labels (the server body is exactly `{grant, authority_revision}`, no
// actor_label/subject_label). It applies identically to an ordinary manually-disabled Keeper and a
// removed remove-access tombstone: `reenableKeeper()` only requires canonical Keeper role,
// currently disabled, and not `revocation_pending`.
//
//   POST /api/auth/accounts/:id/reenable -- exact frozen body `{grant, authority_revision}` ->
//                                            `{user, authority_revision}`

import { isRestorableKeeperAccount, readJsonBody } from './owner-accounts.js';

export function reenablePath(targetId) {
  return `/api/auth/accounts/${encodeURIComponent(targetId)}/reenable`;
}

// A re-enable failure means the single-use grant is dead either way (the server consumes it as
// part of the same atomic check that can deny the request) -- callers must discard the grant and
// return to re-auth rather than retrying silently. Denial copy stays generic and never implies
// unsafe direct enable (docs/features/auth.md: "copy must not promise unsafe direct enable").
function reenableErrorResult(status, data) {
  const code = data && data.code;
  return {
    ok: false,
    stale: true,
    code: code || 'ACCOUNT_REENABLE_DENIED',
    message: status === 503
      ? 'This action is temporarily unavailable. Try again shortly.'
      : 'This confirmation is no longer valid \u2014 the accounts list may have changed. Reload and try again.'
  };
}

// Exact frozen body `{grant, authority_revision}` -> `{user, authority_revision}`. Never throws.
export async function requestReenable({ fetchImpl = fetch, targetId, grant, authorityRevision } = {}) {
  let resp;
  try {
    resp = await fetchImpl(reenablePath(targetId), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ grant, authority_revision: authorityRevision })
    });
  } catch (_err) {
    return { ok: false, stale: false, code: 'NETWORK_ERROR', message: 'Could not reach the server. Check your connection and try again.' };
  }
  const data = await readJsonBody(resp);
  if (!resp.ok) return reenableErrorResult(resp.status, data);
  if (!data.user || typeof data.user !== 'object' || !Number.isSafeInteger(data.authority_revision)) {
    return { ok: false, stale: true, code: 'REENABLE_MALFORMED', message: 'The server sent an incomplete response. Reload the accounts list.' };
  }
  return { ok: true, user: data.user, authorityRevision: data.authority_revision };
}

// A re-enable request's own fetch can fail (NETWORK_ERROR) after the server already committed the
// restore -- the response was lost in transit, not the request. Mirrors
// owner-actions.js's `reconcileAmbiguousOwnerActionOutcome`:
//   - 'success' -- the target is now an active (non-disabled, non-removed, non-pending) Keeper and
//     the authority revision advanced: the restore committed.
//   - 'retry'   -- the target is still an eligible disabled/removed Keeper at the same revision:
//     nothing committed, so the grant remains safe to retry in place.
//   - 'denied'  -- anything else: the true outcome cannot be trusted from this evidence alone.
export function reconcileAmbiguousReenableOutcome({ freshAccount, freshAuthorityRevision, previousAuthorityRevision } = {}) {
  const advanced = Number.isSafeInteger(freshAuthorityRevision) && Number.isSafeInteger(previousAuthorityRevision) &&
    freshAuthorityRevision > previousAuthorityRevision;
  if (freshAccount && advanced && freshAccount.role === 'keeper' && freshAccount.disabled === false &&
      freshAccount.removed === false && freshAccount.revocation_pending !== true) {
    return { outcome: 'success' };
  }
  if (isRestorableKeeperAccount(freshAccount) && freshAuthorityRevision === previousAuthorityRevision) {
    return { outcome: 'retry' };
  }
  return { outcome: 'denied' };
}
