/* v8 ignore start -- Settings DOM orchestration; covered by frontend unit tests below. */
// Evergreen EV-03B Restore access modal + roster decoration (Settings -> Data & Support ->
// Account Management). Owner-only, lazy-loaded by account-management.js's own render step (never
// a static import there) so this module's re-auth/ceremony orchestration never weighs down the
// main app bundle chunk.
//
// This is a two-step dialog -- password/passkey re-auth, then review & confirm -- rather than
// account-promotion.js's/account-owner-actions.js's three steps: `reenableKeeper()` needs no
// continuity labels (its body is exactly `{grant, authority_revision}`), because restoring access
// is not itself a new continuity transition -- the original demote/remove-access event already
// recorded who acted and why. It applies identically to an ordinary manually-disabled Keeper and a
// removed remove-access tombstone, and it is a DIRECT, synchronous transition: a successful
// confirm is always a plain 200, never a pending 202/operation id, so there is no pending-panel
// concern here the way there is for Demote/Remove access.
import {
  fetchAccountRoster,
  isRestorableKeeperAccount,
  requestPasswordGrant,
  requestPasskeyGrant
} from '../../domain/owner-accounts.js';
import { requestReenable, reconcileAmbiguousReenableOutcome } from '../../domain/owner-reenable.js';
import { fetchPasskeySigninCapability, shouldRevealPasskeySigninButton } from '../../domain/passkey-signin.js';
import { releaseFieldDrafts } from '../../core/idle-return.js';
import { beginAccountOperation } from '../../core/unload-guard.js';
import { accountMutation, accountRequest, beginAccountWorkflow, changeUncertain, uncertainAccountChange } from './account-workflow.js';
import { accountDisplayName, resetAccountReauthControls } from './account-management.js';
import { syncAccountPasswordField, focusAccountPasswordField } from './account-password-field.js';
import { appContext } from '../../runtime-context.js';

const importVendorWebAuthn = () => import('../../../vendor/simplewebauthn-browser/index.js');

let modalState = null;
let modalSession;

function isStaleSession(session) {
  return session !== modalSession || !session?.current();
}

function dep(name) { return appContext?.deps?.[name]; }
function action(name) { return appContext?.actions?.[name]; }
function call(name, ...args) {
  const fn = dep(name) || action(name);
  return typeof fn === 'function' ? fn(...args) : undefined;
}
function showToast(...args) { return call('showToast', ...args); }
function openModalUi(...args) { return call('openModal', ...args); }
function closeModalUi(...args) { return call('closeModal', ...args); }

function findAccountRow(list, accountId) {
  return Array.from(list.children).find(row => row?.dataset?.accountId === String(accountId));
}

// Account Management's own row markup never changes for this feature: the disabled-account
// placeholder hint (`.account-management-restore-placeholder`) is replaced in place with the real
// Restore access control only for an eligible disabled/removed Keeper -- a disabled Demo account
// (no re-enable path exists on the server yet) keeps the placeholder hint as-is rather than ever
// offering a control that would only error.
export function enhanceRoster(list, accounts) {
  if (!list || !Array.isArray(accounts)) return;
  accounts.forEach(account => enhanceAccountRow(list, account));
}

function enhanceAccountRow(list, account) {
  if (!isRestorableKeeperAccount(account)) return;
  const row = findAccountRow(list, account.id);
  if (!row) return;
  const placeholder = row.querySelector('.account-management-restore-placeholder');
  if (!placeholder) return;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'btn secondary small account-management-restore';
  btn.dataset.accountId = String(account.id);
  btn.textContent = 'Restore access';
  btn.addEventListener('click', () => openReenableModal({ account }));
  placeholder.replaceWith(btn);
}

function elements() {
  return {
    modal: document.getElementById('account-reenable-modal'),
    card: document.getElementById('account-reenable-card'),
    closeBtn: document.getElementById('btn-account-reenable-close'),
    stepIndicator: document.getElementById('account-reenable-step-indicator'),
    announce: document.getElementById('account-reenable-announce'),
    identity: document.getElementById('account-reenable-target-identity'),
    stepReauth: document.getElementById('account-reenable-step-reauth'),
    stepReview: document.getElementById('account-reenable-step-review'),
    reauthTarget: document.getElementById('account-reenable-reauth-target'),
    reauthMessage: document.getElementById('account-reenable-reauth-message'),
    passwordInput: document.getElementById('account-reenable-password'),
    passwordBtn: document.getElementById('btn-account-reenable-password'),
    passkeyBtn: document.getElementById('btn-account-reenable-passkey'),
    reviewIdentity: document.getElementById('account-reenable-review-identity'),
    reviewMessage: document.getElementById('account-reenable-review-message'),
    cancelBtn: document.getElementById('btn-account-reenable-cancel'),
    confirmBtn: document.getElementById('btn-account-reenable-confirm')
  };
}

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled]):not([hidden])',
  'input:not([disabled]):not([hidden])',
  'select:not([disabled]):not([hidden])',
  'textarea:not([disabled]):not([hidden])',
  '[tabindex]:not([tabindex="-1"]):not([hidden])'
].join(',');

function focusableWithin(root) {
  if (!root) return [];
  return Array.from(root.querySelectorAll(FOCUSABLE_SELECTOR)).filter(el => {
    const style = window.getComputedStyle(el);
    return style.display !== 'none' && style.visibility !== 'hidden';
  });
}

function onKeydown(event) {
  const { modal, card } = elements();
  if (!modal || modal.hidden) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    closeReenableModal();
    return;
  }
  if (event.key !== 'Tab') return;
  const focusable = focusableWithin(card);
  if (focusable.length === 0) {
    event.preventDefault();
    card?.focus();
    return;
  }
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}

function announce(message) {
  const { announce: node } = elements();
  if (node) node.textContent = message;
}

function setReauthMessage(message) {
  const { reauthMessage } = elements();
  if (!reauthMessage) return;
  reauthMessage.hidden = !message;
  reauthMessage.textContent = message || '';
}

function setReviewMessage(message) {
  const { reviewMessage } = elements();
  if (!reviewMessage) return;
  reviewMessage.hidden = !message;
  reviewMessage.textContent = message || '';
}

const STEP_LABELS = {
  reauth: 'Step 1 of 2: Confirm it\u2019s you',
  review: 'Step 2 of 2: Review and confirm'
};

function showStep(name) {
  const { modal, stepReauth, stepReview, stepIndicator, confirmBtn } = elements();
  if (stepReauth) stepReauth.hidden = name !== 'reauth';
  if (stepReview) stepReview.hidden = name !== 'review';
  syncAccountPasswordField(modal, stepReauth, 'account-reenable-password', name === 'reauth');
  if (confirmBtn) confirmBtn.hidden = name !== 'review';
  if (stepIndicator) stepIndicator.textContent = STEP_LABELS[name] || '';
  announce(STEP_LABELS[name] || '');
}

async function syncAuthorityRevision(session) {
  if (isStaleSession(session)) return true;
  const roster = await fetchAccountRoster({ fetchImpl: accountRequest });
  if (isStaleSession(session) || !roster.ok) return true;
  if (roster.authorityRevision === modalState.authorityRevision) return true;
  modalState.authorityRevision = roster.authorityRevision;
  if (modalState.grant) {
    modalState.grant = null;
    modalState.expiresAt = null;
    return false;
  }
  return true;
}

// Always re-reads the live roster before opening (mirrors account-promotion.js/
// account-owner-actions.js): supplies a genuinely current authority revision and re-confirms the
// target is still an eligible disabled/removed Keeper rather than trusting a possibly-stale row.
export async function openReenableModal({ account } = {}) {
  if (!account || !account.id) return;
  const previousFocus = document.activeElement;
  const opening = beginAccountWorkflow(() => { if (modalState) hideModalOnly(); }, () => modalState?.mutationInFlight);
  if (!opening) return;
  modalSession = opening;
  const roster = await fetchAccountRoster({ fetchImpl: opening.fetchImpl });
  if (isStaleSession(opening)) { opening.release(); return; }
  const fresh = roster.ok && roster.accounts.find(acc => String(acc.id) === String(account.id));
  if (!roster.ok || !isRestorableKeeperAccount(fresh)) {
    opening.release();
    showToast('This account is no longer available to restore.', 'error');
    return;
  }
  modalState = {
    account: fresh,
    authorityRevision: roster.authorityRevision,
    grant: null,
    expiresAt: null,
    mutationInFlight: false,
    previousFocus
  };
  const { modal, identity, reauthTarget, stepReauth, confirmBtn } = elements();
  if (!modal) return;
  setReauthMessage('');
  setReviewMessage('');
  if (confirmBtn) {
    confirmBtn.disabled = false;
    confirmBtn.textContent = 'Restore access';
  }
  syncAccountPasswordField(modal, stepReauth, 'account-reenable-password', false);
  releaseFieldDrafts(modal, { owner: 'settings' });
  setMutationPending(false);
  resetAccountReauthControls(elements());
  const label = accountDisplayName(fresh);
  if (identity) identity.textContent = `${label} \u2022 Restore access`;
  if (reauthTarget) reauthTarget.textContent = label;
  bindOnce();
  openModalUi('account-reenable-modal');
  showStep('reauth');
  document.addEventListener('keydown', onKeydown, true);
  const session = modalSession;
  refreshPasskeyAvailability(session);
  focusAccountPasswordField('account-reenable-password', () => !isStaleSession(session));
}

function hideModalOnly() {
  const { modal, stepReauth } = elements();
  syncAccountPasswordField(modal, stepReauth, 'account-reenable-password', false);
  releaseFieldDrafts(modal, { owner: 'settings' });
  document.removeEventListener('keydown', onKeydown, true);
  closeModalUi('account-reenable-modal');
  modalSession?.release();
  modalSession = null;
  modalState = null;
}

function setMutationPending(pending) {
  const { modal, closeBtn, cancelBtn } = elements();
  [closeBtn, cancelBtn].forEach(button => { if (button) button.disabled = pending; });
  if (modal) modal.setAttribute('aria-busy', pending ? 'true' : 'false');
}

export function closeReenableModal() {
  if (modalState?.mutationInFlight) return;
  const previousFocus = modalState?.previousFocus;
  hideModalOnly();
  if (previousFocus && typeof previousFocus.focus === 'function') previousFocus.focus();
}

function focusSurvivingRosterTarget(accountId, rosterRendered) {
  const list = document.getElementById('account-management-list');
  const row = rosterRendered && list && !list.hidden &&
    Array.from(list.children).find(child => child?.dataset?.accountId === String(accountId));
  if (row) {
    row.tabIndex = -1;
    row.focus({ preventScroll: true });
    return;
  }
  const heading = document.querySelector('#account-management-section .settings-section-toggle') ||
    document.querySelector('#account-management-section h3');
  if (heading && typeof heading.focus === 'function') {
    if (heading.tagName !== 'BUTTON' && heading.tagName !== 'A' && !heading.hasAttribute('tabindex')) heading.tabIndex = -1;
    heading.focus({ preventScroll: true });
    return;
  }
  const retry = document.getElementById('btn-account-management-retry');
  if (retry && !retry.hidden && typeof retry.focus === 'function') retry.focus({ preventScroll: true });
}

async function closeModalAfterRosterOutcome(accountId, session) {
  const rosterRendered = await call('loadAccountRoster');
  if (isStaleSession(session)) return;
  hideModalOnly();
  focusSurvivingRosterTarget(accountId, rosterRendered === true);
}

async function finishSuccessfulReenable(accountLabel, accountId, session) {
  showToast(`${accountLabel}\u2019s access was restored.`, 'success');
  await closeModalAfterRosterOutcome(accountId, session);
}

async function refreshPasskeyAvailability(session) {
  const { passkeyBtn } = elements();
  if (!passkeyBtn || isStaleSession(session)) return;
  passkeyBtn.hidden = true;
  try {
    const capability = await fetchPasskeySigninCapability({ fetchImpl: fetch });
    if (!isStaleSession(session) && shouldRevealPasskeySigninButton(capability, window.isSecureContext, window)) {
      passkeyBtn.hidden = false;
    }
  } catch (_err) {
    // Any capability failure just keeps the passkey option hidden; password stays available.
  }
}

function enterReviewStep() {
  if (!modalState) return;
  const { reviewIdentity, confirmBtn } = elements();
  const label = accountDisplayName(modalState.account);
  if (reviewIdentity) reviewIdentity.textContent = label;
  if (confirmBtn) {
    confirmBtn.disabled = false;
    confirmBtn.textContent = 'Restore access';
  }
  setReviewMessage('');
  showStep('review');
  setTimeout(() => confirmBtn?.focus(), 0);
}

async function handlePasswordSubmit() {
  const { passwordInput, passwordBtn, passkeyBtn } = elements();
  if (!modalState || !passwordInput) return;
  const session = modalSession;
  const password = passwordInput.value;
  passwordInput.value = '';
  setReauthMessage('');
  if (!password) {
    setReauthMessage('Enter your password.');
    return;
  }
  await syncAuthorityRevision(session);
  if (isStaleSession(session)) return;
  const originalText = passwordBtn ? passwordBtn.textContent : '';
  if (passwordBtn) { passwordBtn.disabled = true; passwordBtn.textContent = 'Confirming\u2026'; }
  if (passkeyBtn) passkeyBtn.disabled = true;
  const result = await requestPasswordGrant({
    fetchImpl: session.fetchImpl,
    password,
    targetId: modalState.account.id,
    authorityRevision: modalState.authorityRevision,
    action: 'reenable_keeper',
    finalRole: 'keeper'
  });
  if (isStaleSession(session)) return;
  if (passwordBtn) { passwordBtn.disabled = false; passwordBtn.textContent = originalText || 'Confirm with password'; }
  if (passkeyBtn) passkeyBtn.disabled = false;
  if (!result.ok) {
    setReauthMessage(result.message);
    return;
  }
  modalState.grant = result.grant;
  modalState.expiresAt = result.expiresAt;
  enterReviewStep();
}

async function handlePasskeySubmit() {
  const { passwordBtn, passkeyBtn } = elements();
  if (!modalState) return;
  const session = modalSession;
  setReauthMessage('');
  await syncAuthorityRevision(session);
  if (isStaleSession(session)) return;
  const originalText = passkeyBtn ? passkeyBtn.textContent : '';
  if (passkeyBtn) { passkeyBtn.disabled = true; passkeyBtn.textContent = 'Waiting for your device\u2026'; }
  if (passwordBtn) passwordBtn.disabled = true;
  let startAuthenticationImpl;
  try {
    const vendor = await importVendorWebAuthn();
    startAuthenticationImpl = vendor.startAuthentication;
  } catch (_err) {
    startAuthenticationImpl = undefined;
  }
  if (isStaleSession(session)) return;
  const result = await requestPasskeyGrant({
    fetchImpl: session.fetchImpl,
    startAuthenticationImpl: startAuthenticationImpl && (options => session.ceremony(startAuthenticationImpl, options)),
    targetId: modalState.account.id,
    authorityRevision: modalState.authorityRevision,
    action: 'reenable_keeper',
    finalRole: 'keeper'
  });
  if (isStaleSession(session)) return;
  if (passkeyBtn) { passkeyBtn.disabled = false; passkeyBtn.textContent = originalText || 'Confirm with a passkey'; }
  if (passwordBtn) passwordBtn.disabled = false;
  if (!result.ok) {
    setReauthMessage(result.message);
    return;
  }
  modalState.grant = result.grant;
  modalState.expiresAt = result.expiresAt;
  enterReviewStep();
}

async function handleReenableDenied(result, session, prefetchedRoster) {
  if (isStaleSession(session)) return;
  const roster = prefetchedRoster || await fetchAccountRoster({ fetchImpl: accountRequest });
  if (isStaleSession(session)) return;
  const targetId = modalState.account.id;
  const fresh = roster.ok && roster.accounts.find(acc => String(acc.id) === String(targetId));
  if (!roster.ok || !isRestorableKeeperAccount(fresh)) {
    showToast(!roster.ok && result.message ? result.message : 'This account is no longer available to restore.', 'error');
    await closeModalAfterRosterOutcome(targetId, session);
    return;
  }
  call('loadAccountRoster');
  modalState.account = fresh;
  modalState.authorityRevision = roster.authorityRevision;
  showStep('reauth');
  setReauthMessage(result.message || 'Accounts changed. Confirm again.');
  focusAccountPasswordField('account-reenable-password', () => !isStaleSession(session));
}

async function handleConfirmNetworkError({ targetId, boundAuthorityRevision, session }) {
  const roster = await fetchAccountRoster({ fetchImpl: accountRequest });
  if (isStaleSession(session)) return;
  if (!roster.ok) {
    uncertainAccountChange(modalState, setReviewMessage);
    return;
  }
  const fresh = roster.accounts.find(acc => String(acc.id) === String(targetId));
  const decision = reconcileAmbiguousReenableOutcome({
    freshAccount: fresh,
    freshAuthorityRevision: roster.authorityRevision,
    previousAuthorityRevision: boundAuthorityRevision
  });
  if (decision.outcome === 'success') {
    modalState.grant = null;
    modalState.expiresAt = null;
    await finishSuccessfulReenable(accountDisplayName(fresh), targetId, session);
    return;
  }
  if (decision.outcome === 'retry') {
    uncertainAccountChange(modalState, setReviewMessage);
    return;
  }
  modalState.grant = null;
  modalState.expiresAt = null;
  await handleReenableDenied({ message: 'Accounts changed. Confirm again.' }, session, roster);
}

async function handleConfirmReenable() {
  const { confirmBtn } = elements();
  if (!modalState || modalState.mutationInFlight || modalState.uncertain) return;
  const session = modalSession;
  modalState.mutationInFlight = true;
  setMutationPending(true);
  const originalText = confirmBtn ? confirmBtn.textContent : '';
  if (confirmBtn) { confirmBtn.disabled = true; confirmBtn.textContent = 'Restoring\u2026'; }
  const releaseOperation = beginAccountOperation();
  try {
    const grantStillValid = await syncAuthorityRevision(session);
    if (isStaleSession(session)) return;
    if (!grantStillValid || !modalState.grant) {
      await handleReenableDenied({ message: 'Accounts changed. Confirm again.' }, session);
      return;
    }
    const targetId = modalState.account.id;
    const boundAuthorityRevision = modalState.authorityRevision;
    const finish = session.trackMutation(undefined, targetId);
    const result = await requestReenable({
      fetchImpl: accountMutation,
      targetId,
      grant: modalState.grant,
      authorityRevision: boundAuthorityRevision
    });
    if (!finish(() => call('loadAccountRoster', { uncertain: changeUncertain(result), refusal: result.message }))) return;
    if (isStaleSession(session)) return;
    if (!result.ok) {
      if (changeUncertain(result)) {
        await handleConfirmNetworkError({ targetId, boundAuthorityRevision, session });
        return;
      }
      modalState.grant = null;
      modalState.expiresAt = null;
      await handleReenableDenied(result, session);
      return;
    }
    modalState.grant = null;
    modalState.expiresAt = null;
    await finishSuccessfulReenable(accountDisplayName(modalState.account), targetId, session);
  } finally {
    try {
      if (!isStaleSession(session) && modalState) {
        modalState.mutationInFlight = false;
        setMutationPending(false);
        if (confirmBtn) { confirmBtn.disabled = Boolean(modalState.uncertain); confirmBtn.textContent = originalText || 'Restore access'; }
      }
    } finally {
      session.completed();
      releaseOperation();
    }
  }
}

function submitPassword() {
  if (!elements().passwordBtn?.disabled) void modalSession?.authenticate(handlePasswordSubmit);
}

function bindOnce() {
  const { modal, closeBtn, cancelBtn, passwordBtn, passkeyBtn, confirmBtn } = elements();
  if (!modal || modal.dataset.accountReenableReady === 'true') return;
  modal.dataset.accountReenableReady = 'true';
  closeBtn?.addEventListener('click', () => closeReenableModal());
  cancelBtn?.addEventListener('click', () => closeReenableModal());
  passwordBtn?.addEventListener('click', submitPassword);
  passkeyBtn?.addEventListener('click', () => { void modalSession?.authenticate(handlePasskeySubmit); });
  confirmBtn?.addEventListener('click', handleConfirmReenable);
  modal.addEventListener('keydown', event => {
    if (event.key === 'Enter' && event.target === elements().passwordInput) {
      event.preventDefault();
      submitPassword();
    }
  });
  modal.addEventListener('click', event => { if (event.target === modal) closeReenableModal(); });
}
