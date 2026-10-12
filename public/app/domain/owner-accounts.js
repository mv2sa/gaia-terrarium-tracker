// Evergreen EV-03B shared Owner-authority domain helpers: pure, injectable roster/eligibility and
// re-auth grant orchestration reused by promotion (EV-03A), demote/remove-access, and re-enable
// (EV-03B). Factored out of the original public/app/domain/account-promotion.js so every consumer
// shares one roster fetch, one set of eligibility predicates, and one re-auth grant request
// implementation instead of four near-identical copies -- see docs/features/auth.md ("Keeper
// authority and continuity") for the frozen backend contract this talks to:
//   GET  /api/auth/accounts                      -- roster + authority revision
//   POST /api/auth/reauth/password                -- password re-auth grant (any action)
//   POST /api/auth-v2/passkey/reauth/options       -- passkey re-auth ceremony start (any action)
//   POST /api/auth-v2/passkey/reauth/verify        -- passkey re-auth ceremony finish (any action)
//
// The re-auth grant is a five-minute, single-use, memory-only capability. Every function here
// resolves it and hands it back to the caller as a plain string; nothing in this module (or any
// feature module that calls it) ever writes the grant into the DOM, localStorage, a URL, or a
// log -- callers must keep it in a JS variable only and discard it on cancel/error/success/roster
// revision change.

export const MAX_LABEL_BYTES = 120;
export const PASSWORD_REAUTH_PATH = '/api/auth/reauth/password';
export const PASSKEY_REAUTH_OPTIONS_PATH = '/api/auth-v2/passkey/reauth/options';
export const PASSKEY_REAUTH_VERIFY_PATH = '/api/auth-v2/passkey/reauth/verify';

export async function readJsonBody(resp) {
  try {
    const data = await resp.json();
    return data && typeof data === 'object' ? data : {};
  } catch (_err) {
    return {};
  }
}

// A fresh, authoritative read of the roster and the current authority revision. Every Owner
// authority modal calls this itself (rather than trusting any cache) on open, before every
// re-auth request, and after any denial -- so a grant is always bound to a genuinely current
// revision and target eligibility is always re-checked against live server state, not a possibly
// stale DOM snapshot.
//
// A failed read also carries a structured `authLoss` signal: `true` exactly when the server
// itself rejected THIS request as unauthenticated/unauthorized (401 `AUTH_REQUIRED` -- no live
// Local Auth session -- or 403 `FORBIDDEN` -- session present but no longer Owner-role), `false`
// for every other failure (network error, malformed payload, or any other status). This lets a
// caller distinguish "the calling session itself was just lost" from an ordinary transient
// failure -- but `authLoss: true` describes ONLY the outcome of this one read, never the outcome
// of some earlier, unrelated request. It must never be treated as evidence that a separate pending
// mutation (e.g. a demote/remove-access confirm whose own response was lost) reached the server:
// an unrelated session expiry, a browser/extension blocking cookies, or a second tab signing out
// produce this identical response with no such mutation ever having been attempted. See
// owner-actions.js's `classifyOwnerActionRosterOutcome` for the one caller that reconciles this
// signal for an ambiguous self demote/remove-access outcome, and why it treats `authLoss` as its
// own truthful "signed out, status unknown" outcome rather than proof of anything else.
export async function fetchAccountRoster({ fetchImpl = fetch } = {}) {
  let resp;
  try {
    resp = await fetchImpl('/api/auth/accounts');
  } catch (_err) {
    return { ok: false, authLoss: false };
  }
  if (!resp.ok) {
    return { ok: false, authLoss: resp.status === 401 || resp.status === 403 };
  }
  const data = await readJsonBody(resp);
  if (!Array.isArray(data.accounts) || !Number.isSafeInteger(data.authority_revision)) {
    return { ok: false, authLoss: false };
  }
  return { ok: true, accounts: data.accounts, authorityRevision: data.authority_revision };
}

// Active-Owner eligibility, shared by demote/remove-access sole-Owner suppression, self-action
// detection, and outcome reconciliation. Mirrors the server's own active-Owner gate
// (`isActiveOwner()` in lib/authorization.js): canonical Owner role (including the legacy `admin`
// alias), enabled, not removed, and not `revocation_pending`. A missing/corrupt account fails
// closed (never active) rather than silently treating an unknown shape as an active Owner.
export function isActiveOwnerAccount(account) {
  return !!account && (account.role === 'owner' || account.role === 'admin') &&
    account.disabled !== true && account.removed !== true && account.revocation_pending !== true;
}

// Active-Keeper eligibility, shared by promotion (EV-03A) roster decoration/open/reconciliation.
// Mirrors the server's own active-Keeper gate (`isActiveKeeper()` in lib/authorization.js):
// canonical Keeper role, enabled, not removed, and not `revocation_pending`.
export function isActiveKeeperAccount(account) {
  return !!account && account.role === 'keeper' && account.disabled !== true &&
    account.removed !== true && account.revocation_pending !== true;
}

// A Keeper eligible for `reenable_keeper` re-auth: canonical Keeper role, currently disabled
// (whether an ordinary manual disable or a remove-access tombstone -- `reenableKeeper()` in
// lib/local-auth.js accepts both identically), and not `revocation_pending`. Mirrors the server's
// own target check in routes/auth.js's `/api/auth/reauth/password` handler.
export function isRestorableKeeperAccount(account) {
  return !!account && account.role === 'keeper' && account.disabled === true && account.revocation_pending !== true;
}

// How many accounts in this roster are currently active Owners. Demote/Remove-access controls
// must never render for a sole active Owner: the server's own `run()` in lib/owner-authority.js
// unconditionally denies (`FINAL_OWNER_REQUIRED`) any transition that would leave zero active
// Owners, so hiding the control client-side is a UX affordance only -- the server remains the
// sole authority.
export function countActiveOwners(accounts) {
  return Array.isArray(accounts) ? accounts.filter(isActiveOwnerAccount).length : 0;
}

function byteLength(text) {
  return new TextEncoder().encode(text).length;
}

// Explicit continuity display-label validation, shared by promotion and demote/remove-access
// (both require actor/subject labels; re-enable does not). Mirrors the server's own rule
// (`validateDisplayLabel` in lib/local-auth.js): trimmed, no control characters, <= 120 UTF-8
// bytes. Labels are historical continuity evidence entered by the keeper -- never inferred from
// username/email -- so an empty value is always invalid here, unlike the roster's own optional
// display_label.
export function validateContinuityLabel(value) {
  const raw = typeof value === 'string' ? value : '';
  const text = raw.trim();
  if (!text) return { ok: false, value: text, error: 'Enter a display label before continuing.' };
  if (/[\u0000-\u001f\u007f]/.test(text)) {
    return { ok: false, value: text, error: 'Remove line breaks or control characters from the label.' };
  }
  if (byteLength(text) > MAX_LABEL_BYTES) {
    return { ok: false, value: text, error: `Keep the label to ${MAX_LABEL_BYTES} bytes or fewer.` };
  }
  return { ok: true, value: text, error: '' };
}

function reauthErrorResult(status, data) {
  const code = data && data.code;
  if (status === 429) {
    return { ok: false, code: code || 'REAUTH_RATE_LIMITED', message: 'Too many attempts. Wait a moment and try again.' };
  }
  if (status === 401) {
    return { ok: false, code: code || 'REAUTH_FAILED', message: 'That didn\u2019t confirm it\u2019s you. Try again.' };
  }
  return { ok: false, code: code || 'REAUTH_FAILED', message: 'Could not confirm it\u2019s you right now. Try again.' };
}

// Password re-auth: exact frozen body `{password, target_id, action, final_role,
// authority_revision}` -> `{grant, expires_at}`. `action`/`finalRole` default to the EV-03A
// promotion transition so existing callers stay unchanged; demote/remove-access/re-enable pass
// their own exact action/final role. Never throws.
export async function requestPasswordGrant({
  fetchImpl = fetch, password, targetId, authorityRevision, action = 'promote_owner', finalRole = 'owner'
} = {}) {
  let resp;
  try {
    resp = await fetchImpl(PASSWORD_REAUTH_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        password,
        target_id: targetId,
        action,
        final_role: finalRole,
        authority_revision: authorityRevision
      })
    });
  } catch (_err) {
    return { ok: false, code: 'NETWORK_ERROR', message: 'Could not reach the server. Check your connection and try again.' };
  }
  const data = await readJsonBody(resp);
  if (!resp.ok) return reauthErrorResult(resp.status, data);
  if (typeof data.grant !== 'string' || !data.grant) {
    return { ok: false, code: 'REAUTH_MALFORMED', message: 'The server sent an incomplete response. Try again.' };
  }
  return { ok: true, grant: data.grant, expiresAt: data.expires_at };
}

function passkeyReauthErrorResult(status, data) {
  const code = data && data.code;
  if (status === 503) {
    return { ok: false, code: code || 'PASSKEY_REAUTH_UNAVAILABLE', message: 'Passkey confirmation is turned off on this server right now. Use your password instead.' };
  }
  if (status === 403) {
    return { ok: false, code: code || 'PASSKEY_ORIGIN_REJECTED', message: 'This address can\u2019t confirm with a passkey. Open the app from its exact configured secure address.' };
  }
  if (status === 429) {
    return { ok: false, code: code || 'PASSKEY_RATE_LIMITED', message: 'Too many passkey attempts. Wait a moment and try again.' };
  }
  if (status === 401) {
    return { ok: false, code: code || 'REAUTH_FAILED', message: 'That passkey didn\u2019t confirm this operation. Try again, or use your password.' };
  }
  return { ok: false, code: code || 'PASSKEY_REAUTH_FAILED', message: 'This device couldn\u2019t confirm with a passkey. Try again, or use your password.' };
}

// Browser WebAuthn ceremony errors -> sanitized, re-auth-facing copy. Never surface a raw
// DOMException/browser message verbatim; mirrors passkey-registration.js/passkey-signin.js's
// classification of the handful of documented `startAuthentication()` cases.
export function describePasskeyReauthCeremonyError(err) {
  const name = (err && err.name) || (err && err.cause && err.cause.name);
  if (name === 'NotAllowedError') {
    return { ok: false, code: 'CEREMONY_CANCELED', message: 'Passkey confirmation was canceled or timed out.' };
  }
  if (err && err.message === 'WebAuthn is not supported in this browser') {
    return { ok: false, code: 'WEBAUTHN_UNSUPPORTED', message: 'This browser does not support passkeys. Use your password instead.' };
  }
  const code = err && err.code;
  if (code === 'ERROR_INVALID_DOMAIN' || code === 'ERROR_INVALID_RP_ID') {
    return { ok: false, code, message: 'This address can\u2019t confirm with a passkey. Open the app from its exact configured secure address.' };
  }
  return { ok: false, code: code || 'CEREMONY_FAILED', message: 'This device couldn\u2019t complete the passkey confirmation. Try again, or use your password.' };
}

// Full passkey re-auth ceremony: options -> browser ceremony -> verify. Resolves to
// `{ ok: true, grant, expiresAt }` or `{ ok: false, code, message }`. Never throws. Every request
// carries the exact same actor/target/action/final-role/authority-revision binding the server
// requires; there is no login/session wording anywhere in the returned copy because this ceremony
// never signs anyone in. `action`/`finalRole` default to the EV-03A promotion transition so
// existing callers stay unchanged.
export async function requestPasskeyGrant({
  fetchImpl = fetch, startAuthenticationImpl, targetId, authorityRevision, action = 'promote_owner', finalRole = 'owner'
} = {}) {
  if (typeof startAuthenticationImpl !== 'function') {
    return { ok: false, code: 'WEBAUTHN_UNAVAILABLE', message: 'Passkeys are not available in this browser. Use your password instead.' };
  }
  const binding = {
    target_id: targetId,
    action,
    final_role: finalRole,
    authority_revision: authorityRevision
  };

  let optionsResp;
  try {
    optionsResp = await fetchImpl(PASSKEY_REAUTH_OPTIONS_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(binding)
    });
  } catch (_err) {
    return { ok: false, code: 'NETWORK_ERROR', message: 'Could not reach the server to start passkey confirmation.' };
  }
  const optionsData = await readJsonBody(optionsResp);
  if (!optionsResp.ok) return passkeyReauthErrorResult(optionsResp.status, optionsData);
  const options = optionsData && optionsData.options;
  const ceremonyHandle = optionsData && optionsData.ceremonyHandle;
  if (!options || !ceremonyHandle) {
    return { ok: false, code: 'OPTIONS_MALFORMED', message: 'The server sent an incomplete passkey confirmation request.' };
  }

  let response;
  try {
    response = await startAuthenticationImpl({ optionsJSON: options });
  } catch (err) {
    return describePasskeyReauthCeremonyError(err);
  }

  let verifyResp;
  try {
    verifyResp = await fetchImpl(PASSKEY_REAUTH_VERIFY_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...binding, ceremonyHandle, response })
    });
  } catch (_err) {
    return { ok: false, code: 'NETWORK_ERROR', message: 'Could not reach the server to finish passkey confirmation. Try again.' };
  }
  const verifyData = await readJsonBody(verifyResp);
  if (!verifyResp.ok) return passkeyReauthErrorResult(verifyResp.status, verifyData);
  if (typeof verifyData.grant !== 'string' || !verifyData.grant) {
    return { ok: false, code: 'REAUTH_MALFORMED', message: 'The server sent an incomplete response. Try again.' };
  }
  return { ok: true, grant: verifyData.grant, expiresAt: verifyData.expires_at };
}
