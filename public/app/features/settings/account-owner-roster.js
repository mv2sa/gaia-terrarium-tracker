import {
  countActiveOwners,
  isActiveOwnerAccount
} from '../../domain/owner-accounts.js';
import {
  checkOwnerOperationStatus,
  retryOwnerOperation
} from '../../domain/owner-actions.js';
import { accountDisplayName } from './account-management.js';
import { accountRequest, beginAccountWorkflow } from './account-workflow.js';

// --- sessionStorage-backed pending-operation memory ------------------------------------------
// A remembered `{operationId, phase}` per pending target account id. This is a plain opaque
// operation id -- never a re-auth grant, never a credential -- so it is safe to persist for the
// tab's lifetime (never localStorage, never a URL) purely so the SAME acting Owner can reload
// Settings and keep tracking/retrying a cleanup they just started. It is only ever a convenience:
// the server itself retries pending operations automatically on next startup regardless (see
// docs/features/auth.md), and a genuinely different Owner session that never had this value can
// still check/retry by pasting an operation id communicated out of band (see the manual entry in
// the pending panel below).
const PENDING_OP_PREFIX = 'tt-owner-op:';

export function rememberPendingOperation(accountId, operationId, phase) {
  try {
    window.sessionStorage?.setItem(`${PENDING_OP_PREFIX}${accountId}`, JSON.stringify({ operationId, phase }));
  } catch (_err) { /* storage unavailable (privacy mode, quota) -- the manual entry path still works */ }
}

function forgetPendingOperation(accountId) {
  try { window.sessionStorage?.removeItem(`${PENDING_OP_PREFIX}${accountId}`); } catch (_err) { /* ignore */ }
}

function recallPendingOperation(accountId) {
  try {
    const raw = window.sessionStorage?.getItem(`${PENDING_OP_PREFIX}${accountId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return typeof parsed?.operationId === 'string' && parsed.operationId ? parsed : null;
  } catch (_err) {
    return null;
  }
}

const PHASE_LABELS = {
  pending_committed: 'Cleanup starting\u2026',
  sqlite_cleaned: 'Revoking sessions and passkeys\u2026',
  cleanup_checkpointed: 'Finishing cleanup\u2026',
  authority_finalized: 'Finishing up\u2026',
  audit_published: 'Finishing up\u2026',
  continuity_published: 'Finishing up\u2026',
  complete: 'Complete.',
  denied: 'This operation was denied and cannot be retried.'
};

function findAccountRow(list, accountId) {
  return Array.from(list.children).find(row => row?.dataset?.accountId === String(accountId));
}

export function enhanceRoster(list, accounts, { openOwnerActionModal, call }) {
  if (!list || !Array.isArray(accounts)) return;
  const activeOwners = countActiveOwners(accounts);
  accounts.forEach(account => enhanceAccountRow(list, account, activeOwners, { openOwnerActionModal, call }));
}

function enhanceAccountRow(list, account, activeOwners, { openOwnerActionModal, call }) {
  const row = findAccountRow(list, account.id);
  if (!row) return;
  const actions = row.querySelector('.setup-check-actions');
  if (!actions) return;
  if (account.revocation_pending === true) {
    actions.appendChild(buildPendingPanel(account, { call }));
    return;
  }
  if (!isActiveOwnerAccount(account)) return;
  if (activeOwners <= 1) {
    const hint = document.createElement('span');
    hint.className = 'account-management-hint';
    hint.textContent = 'Only active Owner \u2014 promote a Keeper first';
    actions.appendChild(hint);
    return;
  }
  const demoteBtn = document.createElement('button');
  demoteBtn.type = 'button';
  demoteBtn.className = 'btn secondary small account-management-demote';
  demoteBtn.dataset.accountId = String(account.id);
  demoteBtn.textContent = 'Demote to Keeper';
  demoteBtn.addEventListener('click', () => openOwnerActionModal({ account, action: 'demote_owner' }));
  const removeBtn = document.createElement('button');
  removeBtn.type = 'button';
  removeBtn.className = 'btn danger small account-management-remove';
  removeBtn.dataset.accountId = String(account.id);
  removeBtn.textContent = 'Remove access';
  removeBtn.addEventListener('click', () => openOwnerActionModal({ account, action: 'remove_owner_access' }));
  actions.appendChild(demoteBtn);
  actions.appendChild(removeBtn);
}

function buildPendingPanel(account, { call }) {
  const known = recallPendingOperation(account.id);
  const panel = document.createElement('div');
  panel.className = 'account-management-pending-panel';
  panel.dataset.accountId = String(account.id);

  const status = document.createElement('p');
  status.className = 'account-management-pending-status';
  status.hidden = true;
  if (known?.phase) {
    status.hidden = false;
    status.textContent = PHASE_LABELS[known.phase] || 'Cleanup is finishing in the background.';
  }

  const manualRow = document.createElement('div');
  manualRow.className = 'account-management-pending-manual';
  const input = document.createElement('input');
  input.type = 'text';
  input.dataset.draftPolicy = 'ignore';
  input.className = 'form-control-sm account-management-pending-op-input';
  input.placeholder = 'Operation ID';
  input.setAttribute('aria-label', `Pending operation ID for ${accountDisplayName(account)}`);
  if (known?.operationId) input.value = known.operationId;
  const checkBtn = document.createElement('button');
  checkBtn.type = 'button';
  checkBtn.className = 'btn secondary small account-management-pending-check';
  checkBtn.textContent = 'Check status';
  const retryBtn = document.createElement('button');
  retryBtn.type = 'button';
  retryBtn.className = 'btn secondary small account-management-pending-retry';
  retryBtn.textContent = 'Retry cleanup';
  manualRow.append(input, checkBtn, retryBtn);

  const hint = document.createElement('p');
  hint.className = 'account-management-hint';
  hint.textContent = known
    ? 'Cleanup also retries automatically the next time the server restarts.'
    : 'Cleanup is finishing in the background and also retries automatically the next time the server restarts. If another Owner started this, paste the operation ID here to check or retry it.';

  async function runPendingAction(fn, busyText) {
    if (!panel.isConnected || checkBtn.disabled || retryBtn.disabled) return;
    const operationId = input.value.trim();
    if (!operationId) {
      status.hidden = false;
      status.dataset.tone = 'error';
      status.textContent = 'Enter an operation ID first.';
      return;
    }
    const workflow = beginAccountWorkflow(() => {});
    if (!workflow) return;
    const finish = workflow.trackMutation(undefined, account.id);
    checkBtn.disabled = true;
    retryBtn.disabled = true;
    status.hidden = false;
    status.dataset.tone = '';
    status.textContent = busyText;
    const result = await fn({ fetchImpl: accountRequest, operationId });
    const retry = fn === retryOwnerOperation;
    const current = finish(() => call?.('loadAccountRoster', { uncertain: retry && !result.ok }));
    workflow.completed();
    workflow.release();
    if (!current) return;
    if (!panel.isConnected) {
      if (retry) void call?.('loadAccountRoster', { uncertain: !result.ok });
      return;
    }
    checkBtn.disabled = false;
    retryBtn.disabled = false;
    if (!result.ok || result.operationId !== operationId) {
      status.dataset.tone = 'error';
      status.textContent = retry ? 'Cleanup could not be confirmed. Check status before retrying.' : result.message || 'Could not confirm the operation.';
      return;
    }
    status.dataset.tone = '';
    status.textContent = PHASE_LABELS[result.phase] || (result.complete ? 'Complete.' : 'Still finishing\u2026');
    rememberPendingOperation(account.id, operationId, result.phase);
    if (result.complete) {
      forgetPendingOperation(account.id);
      call?.('loadAccountRoster');
    }
  }

  checkBtn.addEventListener('click', () => runPendingAction(checkOwnerOperationStatus, 'Checking\u2026'));
  retryBtn.addEventListener('click', () => runPendingAction(retryOwnerOperation, 'Retrying\u2026'));

  panel.append(status, manualRow, hint);
  return panel;
}
