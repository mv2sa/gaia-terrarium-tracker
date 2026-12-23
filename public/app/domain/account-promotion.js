// Evergreen EV-03A Keeper -> Owner promotion: pure, injectable network/ceremony orchestration.
// No DOM, no app-state, no ctx seam -- every side effect (fetch, the WebAuthn ceremony) is
// injected so this stays testable without a browser or a real server, mirroring
// public/app/domain/passkey-registration.js and public/app/domain/passkey-signin.js.
//
// This module talks to the exact EV-03A frozen backend shapes (docs/features/auth.md, "Keeper
// authority and continuity"):
//   POST /api/auth/reauth/password              -- password re-auth grant
//   POST /api/auth-v2/passkey/reauth/options     -- passkey re-auth ceremony start
//   POST /api/auth-v2/passkey/reauth/verify      -- passkey re-auth ceremony finish
//   POST /api/auth/accounts/:id/promote          -- direct serialized Keeper -> Owner promotion
//
// The re-auth grant is a five-minute, single-use, memory-only capability. Every function here
// resolves it and hands it back to the caller as a plain string; nothing in this module (or the
// feature module that calls it) ever writes the grant into the DOM, localStorage, a URL, or a
// log -- callers must keep it in a JS variable only and discard it on cancel/error/success/roster
// revision change.
//
// Passkey re-auth is a DISTINCT ceremony from passkey sign-in: it never mints a Local Auth login
// session and its copy never uses login/session wording (the server itself revokes the transient
// Better Auth session before issuing a grant). `startAuthenticationImpl` is always injected by the
// caller (the real vendored `@simplewebauthn/browser` `startAuthentication` in production, a fake
// in tests) so this module never touches `navigator.credentials` directly.
//
// Evergreen EV-03B factored the roster fetch, eligibility predicates, label validation, and the
// generic password/passkey re-auth grant requests out to public/app/domain/owner-accounts.js so
// demote/remove-access/re-enable can share them instead of duplicating four near-identical
// copies. They are re-exported here unchanged so every existing import of this module keeps
// working exactly as before.
import {
  MAX_LABEL_BYTES,
  PASSWORD_REAUTH_PATH,
  PASSKEY_REAUTH_OPTIONS_PATH,
  PASSKEY_REAUTH_VERIFY_PATH,
  readJsonBody,
  fetchAccountRoster,
  isActiveKeeperAccount,
  validateContinuityLabel,
  requestPasswordGrant,
  requestPasskeyGrant,
  describePasskeyReauthCeremonyError
} from './owner-accounts.js';

export {
  MAX_LABEL_BYTES,
  PASSWORD_REAUTH_PATH,
  PASSKEY_REAUTH_OPTIONS_PATH,
  PASSKEY_REAUTH_VERIFY_PATH,
  fetchAccountRoster,
  isActiveKeeperAccount,
  validateContinuityLabel,
  requestPasswordGrant,
  requestPasskeyGrant,
  describePasskeyReauthCeremonyError
};

export function promotePath(targetId) {
  return `/api/auth/accounts/${encodeURIComponent(targetId)}/promote`;
}

// A promote request's own fetch can fail (NETWORK_ERROR) after the server already committed the
// promotion -- the response was lost in transit, not the request. Rather than guessing, the
// caller re-reads the live roster and hands the target's fresh row plus both authority revisions
// to this pure decision function:
//   - 'success' -- the target is now Owner, its explicit display_label matches the exact
//     subject label just submitted, and the authority revision advanced: the promotion committed,
//     so the caller should reconcile this as success.
//   - 'retry'   -- the target is still an eligible active Keeper and the revision has not moved:
//     nothing committed, so the grant and review step remain safe to retry in place.
//   - 'denied'  -- anything else (target missing/ineligible, or an unexplained role/revision
//     combination): the true outcome cannot be trusted from this evidence alone, so the caller
//     must return to a fresh re-auth (or a closed, truthful state) rather than assume either
//     outcome.
export function reconcileAmbiguousPromotionOutcome({ freshAccount, freshAuthorityRevision, previousAuthorityRevision, subjectLabel } = {}) {
  const advanced = Number.isSafeInteger(freshAuthorityRevision) && Number.isSafeInteger(previousAuthorityRevision) &&
    freshAuthorityRevision > previousAuthorityRevision;
  if (freshAccount && freshAccount.role === 'owner' && advanced &&
      typeof freshAccount.display_label === 'string' && freshAccount.display_label === subjectLabel) {
    return { outcome: 'success' };
  }
  if (isActiveKeeperAccount(freshAccount) && freshAuthorityRevision === previousAuthorityRevision) {
    return { outcome: 'retry' };
  }
  return { outcome: 'denied' };
}

// A promote failure means the single-use grant is now dead either way (the server consumes it as
// part of the same atomic check that can deny the request, and a stale-revision grant can never
// bind successfully even if retried) -- callers must discard the grant and return to re-auth
// rather than retrying silently. `stale: true` marks the cases most likely explained by a changed
// roster/authority revision, but every non-network failure gets the same "start over" treatment
// because the grant is gone regardless of the precise reason (the server keeps denial reasons
// generic on purpose).
function promoteErrorResult(status, data) {
  const code = data && data.code;
  if (status === 503) return { ok: false, stale: true, code, message: 'Promotion is temporarily unavailable. Try again shortly.' };
  if (status === 429) {
    return { ok: false, stale: false, code: code || 'REAUTH_RATE_LIMITED', message: 'Too many attempts. Wait a moment and try again.' };
  }
  if (status === 400) {
    return { ok: false, stale: true, code: code || 'PROMOTION_DENIED', message: 'That confirmation is no longer valid. Reload and confirm again.' };
  }
  // 403 (PROMOTION_DENIED) and 409 (a defensive/forward-compatible conflict status) both mean the
  // grant, target eligibility, or authority revision no longer line up -- treat identically.
  return { ok: false, stale: true, code: code || 'PROMOTION_DENIED', message: 'This confirmation is no longer valid \u2014 the accounts list may have changed. Reload and confirm again.' };
}

// Exact frozen body `{grant, authority_revision, actor_label, subject_label}` ->
// `{user, authority_revision}`. Never throws.
export async function confirmPromotion({ fetchImpl = fetch, targetId, grant, authorityRevision, actorLabel, subjectLabel } = {}) {
  let resp;
  try {
    resp = await fetchImpl(promotePath(targetId), {
      method: 'POST',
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
  if (!resp.ok) return promoteErrorResult(resp.status, data);
  if (!data.user || typeof data.user !== 'object' || !Number.isSafeInteger(data.authority_revision)) {
    return { ok: false, stale: true, code: 'PROMOTION_MALFORMED', message: 'The server sent an incomplete response. Reload the accounts list.' };
  }
  return { ok: true, user: data.user, authorityRevision: data.authority_revision };
}
