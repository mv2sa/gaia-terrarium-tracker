/* v8 ignore start -- Settings DOM orchestration extracted from public/app.js; covered by frontend unit tests below. */
// Owner-only account management card wiring for the Data & Support settings subpage: lists every
// account via `GET /api/auth/accounts` and lets the Owner disable an active Keeper/Demo account
// via `PATCH /api/auth/accounts/:id`. Follows the same ctx-seam + card pattern as
// `passkeys.js`. This module never fetches for a non-Owner caller: the roster is real
// account data, and role-aware nav already hides the whole Data & Support subpage from
// Keeper/Demo, so skipping the network call here is defense in depth, not the only guard.
//
// Evergreen EV-03B: this file only owns the baseline roster row shell (name, badges, and the
// plain "Disable" control for an active non-Owner). Every Owner-authority control -- Promote to
// Owner (EV-03A), Demote to Keeper / Remove access, and Restore access -- is added by lazily
// loaded, dynamically-`import()`-ed sibling modules that each decorate these freshly-rendered rows
// in place (see `renderAccountRoster()` below), so none of their re-auth/ceremony/pending-operation
// orchestration weighs down this file's main bundle chunk. A disabled account (whether an ordinary
// manual disable or a remove-access tombstone) never gets a plain "Enable" control here -- the
// server refuses a direct `disabled:false` PATCH outright (`ACCOUNT_REENABLE_DENIED`) because
// restoring access always needs fresh re-auth through `account-reenable.js`'s Restore access
// dialog instead.
import { appState } from '../../app-state.js';
import { appContext } from '../../runtime-context.js';
import { currentRole } from '../auth/role.js';

let activeCtx = appContext;
// Cache of the last successfully loaded roster, keyed for the toggle handler to look up the
// account being acted on without re-fetching or parsing it back out of the DOM.
let lastAccounts = [];

export function init(ctx) {
  activeCtx = ctx;
  return ctx;
}

function dep(name) {
  return activeCtx?.deps?.[name];
}

function action(name) {
  return activeCtx?.actions?.[name];
}

function call(name, ...args) {
  const fn = dep(name) || action(name);
  return typeof fn === 'function' ? fn(...args) : undefined;
}

function showToast(...args) { return call('showToast', ...args); }
function showConfirmDialog(...args) { return call('showConfirmDialog', ...args); }
function escapeHtml(value) { return call('escapeHtml', value) ?? ''; }
function escapeAttr(value) { return call('escapeAttr', value) ?? ''; }

const OWNER_ROLES = new Set(['owner', 'admin']);

function isOwnerRole(role) {
  return OWNER_ROLES.has(role);
}

function roleBadge(role) {
  if (isOwnerRole(role)) return { text: 'Owner', variant: 'ok' };
  if (role === 'keeper') return { text: 'Keeper', variant: 'info' };
  if (role === 'demo') return { text: 'Demo', variant: 'info' };
  return { text: role || 'Unknown', variant: 'warning' };
}

function accountDisplayName(account = {}) {
  return account.username || account.email || `Account ${account.id}`;
}

function elements() {
  return {
    loading: document.getElementById('account-management-loading'),
    list: document.getElementById('account-management-list'),
    empty: document.getElementById('account-management-empty'),
    fault: document.getElementById('account-management-fault'),
    faultDetail: document.getElementById('account-management-fault-detail')
  };
}

function showLoading() {
  const { loading, list, empty, fault } = elements();
  if (loading) loading.hidden = false;
  if (list) list.hidden = true;
  if (empty) empty.hidden = true;
  if (fault) fault.hidden = true;
}

function showUnavailable() {
  const { loading, list, empty, fault } = elements();
  if (loading) loading.hidden = true;
  if (list) list.hidden = true;
  if (empty) empty.hidden = true;
  if (fault) fault.hidden = true;
}

function showFault(message) {
  const { loading, list, empty, fault, faultDetail } = elements();
  if (loading) loading.hidden = true;
  if (list) list.hidden = true;
  if (empty) empty.hidden = true;
  if (fault) fault.hidden = false;
  if (faultDetail) faultDetail.textContent = message || 'Unexpected error.';
}

function renderAccountRow(account) {
  const rawName = accountDisplayName(account);
  const name = escapeHtml(rawName);
  const badge = roleBadge(account.role);
  const disabled = account.disabled === true;
  const pending = account.revocation_pending === true;
  const owner = isOwnerRole(account.role);
  const rowClasses = ['setup-check-row', 'account-management-row',
    disabled ? 'account-management-row-disabled' : '',
    pending ? 'account-management-row-pending' : ''
  ].filter(Boolean).join(' ');
  const emailLine = account.email && account.email !== account.username
    ? `<p>${escapeHtml(account.email)}</p>`
    : '';
  const statusBadge = pending
    ? '<span class="setup-check-badge warning">Access removal pending</span>'
    : `<span class="setup-check-badge ${disabled ? 'error' : 'ok'}">${disabled ? 'Disabled' : 'Active'}</span>`;
  // The Owner branch intentionally renders no button here: Demote to Keeper / Remove access (or a
  // sole-active-Owner explanation) is inserted by account-owner-actions.js's lazy enhancer, and a
  // pending row's status/retry panel by the same module. A disabled non-Owner row shows a plain
  // hint that account-reenable.js's enhancer replaces with the real Restore access control for an
  // eligible Keeper; a disabled Demo account (no re-enable path exists yet) keeps this hint as-is
  // rather than ever offering a control that would only error.
  let actionHtml;
  if (owner) {
    actionHtml = pending ? '<span class="account-management-hint">Finishing in the background\u2026</span>' : '';
  } else if (disabled) {
    actionHtml = '<span class="account-management-hint account-management-restore-placeholder">Restoring access needs fresh confirmation.</span>';
  } else {
    actionHtml = `<button type="button" class="btn danger small account-management-toggle" data-account-id="${escapeAttr(String(account.id))}">Disable</button>`;
  }
  return `
    <div class="${rowClasses}" data-account-id="${escapeAttr(String(account.id))}">
      <div>
        <strong>${name}</strong>
        ${emailLine}
      </div>
      <div class="setup-check-actions">
        <span class="setup-check-badge ${badge.variant}">${badge.text}</span>
        ${statusBadge}
        ${actionHtml}
      </div>
    </div>
  `;
}

function renderAccountRoster(accounts) {
  lastAccounts = Array.isArray(accounts) ? accounts : [];
  const { loading, list, empty, fault } = elements();
  if (loading) loading.hidden = true;
  if (fault) fault.hidden = true;
  const hasOtherAccounts = lastAccounts.some(acc => !isOwnerRole(acc.role));
  if (empty) empty.hidden = hasOtherAccounts;
  if (!list) return;
  list.hidden = lastAccounts.length === 0;
  list.innerHTML = lastAccounts.map(renderAccountRow).join('');
  // Evergreen EV-03A/EV-03B: continuity labels, Promote to Owner, Demote to Keeper/Remove access
  // (plus pending-operation status/retry), and Restore access each live entirely in their own
  // lazy-loaded module (never a static import here) so they never weigh down this file's main
  // bundle chunk. Each re-fetches its own fresh authority revision/target eligibility on open
  // rather than this file tracking or pushing any Owner-authority state.
  import('./account-promotion.js').then(({ enhanceRoster }) => enhanceRoster(list, lastAccounts));
  import('./account-owner-actions.js').then(({ enhanceRoster }) => enhanceRoster(list, lastAccounts));
  import('./account-reenable.js').then(({ enhanceRoster }) => enhanceRoster(list, lastAccounts));
}

export async function loadAccountRoster() {
  // Owner-only data: never fetch it for a Keeper/Demo session, even though role-aware nav already
  // hides the whole Data & Support subpage from those roles. Also skip when Local Auth is disabled
  // (e.g. smoke server with LOCAL_AUTH_ENABLED=0) because the endpoint returns 403 and there are
  // no accounts to manage, and in demo mode: an Owner viewing a demo terrarium hits a 403 because
  // the server refuses real account data for a demo scope (issue #325 — matches the demo-context
  // guard used across the Oracle settings). In those skip cases, hide the loading placeholder so the
  // card doesn't appear stuck mid-load; do not surface a fault because the feature is intentionally unavailable.
  if (!isOwnerRole(currentRole()) || appState.auth?.enabled !== true
    || appState.demoModeActive || String(appState.activeTerrarium || '').startsWith('demo-')) {
    showUnavailable();
    return false;
  }
  showLoading();
  try {
    const resp = await fetch('/api/auth/accounts');
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(data.error || 'Failed to load accounts.');
    renderAccountRoster(data.accounts);
    return true;
  } catch (err) {
    showFault(err.message);
    return false;
  }
}

function accountManagementErrorMessage(status, data) {
  if (data?.code === 'CANNOT_DISABLE_OWNER') return "Owner accounts can't be disabled.";
  if (data?.code === 'ACCOUNT_NOT_FOUND') return 'That account no longer exists. Refresh the list and try again.';
  if (status === 403) return "You don't have permission to manage accounts.";
  return data?.error || 'Failed to update the account.';
}

// Always disables -- this control never re-enables an account (see the module-level comment
// above). `account.disabled` is only ever flipped to `true` here; restoring access is a separate,
// re-auth-gated action owned by account-reenable.js.
async function disableAccount(account, btn) {
  const originalText = btn ? btn.textContent : '';
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Disabling\u2026';
  }
  try {
    const resp = await fetch(`/api/auth/accounts/${encodeURIComponent(account.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ disabled: true })
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(accountManagementErrorMessage(resp.status, data));
    account.disabled = data.disabled === true;
    renderAccountRoster(lastAccounts);
    showToast(`${accountDisplayName(account)} disabled.`, 'success');
  } catch (err) {
    showToast(err.message || 'Failed to update the account.', 'error');
    if (btn) {
      btn.disabled = false;
      btn.textContent = originalText;
    }
  }
}

async function handleAccountToggleClick(event) {
  const btn = event.target.closest('.account-management-toggle');
  if (!btn) return;
  const accountId = btn.dataset.accountId;
  const account = lastAccounts.find(acc => String(acc.id) === accountId);
  if (!account) return;
  const confirmed = await showConfirmDialog({
    title: 'Disable this account?',
    message: `Disabling ${accountDisplayName(account)} immediately revokes their active sessions and blocks them from signing back in. Restoring access afterward needs fresh confirmation.`,
    icon: '⚠️',
    confirmLabel: 'Disable account',
    cancelLabel: 'Cancel',
    variant: 'danger'
  });
  if (!confirmed) return;
  await disableAccount(account, btn);
}

export function setupAccountManagementControls() {
  document.getElementById('btn-account-management-retry')?.addEventListener('click', loadAccountRoster);
  const list = document.getElementById('account-management-list');
  if (list && list.dataset.accountManagementReady !== 'true') {
    list.dataset.accountManagementReady = 'true';
    list.addEventListener('click', handleAccountToggleClick);
  }
}

export {
  renderAccountRoster,
  accountDisplayName
};
