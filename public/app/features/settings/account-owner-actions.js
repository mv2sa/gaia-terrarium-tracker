/* v8 ignore start -- Settings DOM orchestration; covered by frontend unit tests below. */
// Evergreen EV-03B Demote to Keeper / Remove access modal + roster decoration (Settings ->
// Data & Support -> Account Management). Owner-only, lazy-loaded by account-management.js's own
// render step (never a static import there) so this module's re-auth/ceremony/pending-operation
// orchestration never weighs down the main app bundle chunk.
//
// This mirrors account-promotion.js's three-step dialog shape (continuity labels -> password/
// passkey re-auth -> review & confirm) almost exactly, sharing its focus-trap/step-indicator
// conventions, because that interaction quality is already reviewed and keepers should not have
// to learn a second pattern for the mirror-image Owner transition. Two differences that are
// specific to this saga (docs/features/auth.md, "Keeper authority and continuity"):
//
//   - A successful submit can resolve to `pending: true` (202) instead of `complete` (200): the
//     durable revocation saga could not finish cleanup inline. That is not a failure -- the grant
//     was consumed and the transition is now roll-forward-only. This modal always closes after any
//     successful submit; the roster row itself (via `enhanceRoster()` below) then shows an
//     "Access removal pending" badge with its own compact status/retry panel for another active
//     Owner to inspect later, using the operation id remembered in `sessionStorage` (a non-secret,
//     non-authorizing opaque id -- never a grant) so a reload in the same tab keeps tracking it.
//   - Acting on your OWN account (Owner target === the current session) ends your own access and
//     immediately revokes your session cookie once the server commits, whether the response is
//     200 or 202. The review step requires an explicit acknowledgement checkbox before Confirm
//     enables, and a successful self-submit shows a brief truthful status line, then navigates to
//     `/login` -- it never renders a false success in the old (about-to-be-revoked) session, and
//     it never lingers so long that the keeper thinks nothing happened. If the confirm request
//     itself errors and the follow-up roster reconciliation read can't attribute a real committed
//     state (see classifyOwnerActionRosterOutcome in domain/owner-actions.js), a self action still
//     redirects to sign-in once the keeper's own session is confirmed lost -- but with neutral
//     "status unknown" copy, never a false claim that the demotion/removal happened or is pending.
import {
  countActiveOwners,
  fetchAccountRoster,
  isActiveOwnerAccount,
  requestPasswordGrant,
  requestPasskeyGrant,
  validateContinuityLabel
} from '../../domain/owner-accounts.js';
import {
  classifyOwnerActionRosterOutcome,
  requestOwnerTransition
} from '../../domain/owner-actions.js';
import {
  enhanceRoster as enhanceOwnerRoster,
  rememberPendingOperation
} from './account-owner-roster.js';
import { fetchPasskeySigninCapability, shouldRevealPasskeySigninButton } from '../../domain/passkey-signin.js';
import { validateFieldGroup, clearFieldValidity, bindLiveValidityClearing } from '../../core/form-validation.js';
import { releaseFieldDrafts } from '../../core/idle-return.js';
import { beginAccountOperation } from '../../core/unload-guard.js';
import { accountMutation, accountRequest, beginAccountWorkflow, changeUncertain, uncertainAccountChange } from './account-workflow.js';
import { accountDisplayName, resetAccountReauthControls } from './account-management.js';
import { syncAccountPasswordField, focusAccountPasswordField } from './account-password-field.js';
import { currentUserId } from '../auth/role.js';
// The shared appContext singleton (same registry public/app.js populates), matching
// account-promotion.js's own convention for a separate lazy chunk.
import { appContext } from '../../runtime-context.js';

const importVendorWebAuthn = () => import('../../../vendor/simplewebauthn-browser/index.js');

const ACTION_COPY = {
  demote_owner: {
    title: 'Demote to Keeper',
    roleChange: 'Owner \u2192 Keeper',
    reviewExplanation: 'This account keeps its Keeper login and password, but immediately loses Owner-level access. Every active session, password reset link, and passkey is revoked \u2014 they will need to sign in again and re-register any passkeys.',
    confirmLabel: 'Confirm demotion',
    selfWarning: 'Demoting yourself immediately signs you out everywhere and revokes your passkeys and any reset links, even though you keep your Keeper login and password afterward. Another active Owner must already exist.',
    toastComplete: name => `${name} was demoted to Keeper.`,
    toastPending: name => `${name} is being demoted to Keeper \u2014 finishing in the background.`,
    selfComplete: 'You are now a Keeper.',
    selfPending: 'You are being demoted to Keeper. Cleanup is finishing in the background.'
  },
  remove_owner_access: {
    title: 'Remove access',
    roleChange: 'Owner \u2192 Keeper (access removed)',
    reviewExplanation: 'This immediately signs them out everywhere, revokes their passkeys, and blocks sign-in. Access can be restored later with fresh confirmation.',
    confirmLabel: 'Confirm removal',
    selfWarning: 'Removing your own access immediately signs you out everywhere, revokes your passkeys, and blocks your own sign-in. Another active Owner must already exist -- restoring access afterward needs a fresh Owner operation.',
    toastComplete: name => `${name}\u2019s access was removed.`,
    toastPending: name => `${name}\u2019s access is being removed \u2014 finishing in the background.`,
    selfComplete: 'Your Owner access has been removed.',
    selfPending: 'Your Owner access is being removed. Cleanup is finishing in the background.'
  }
};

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

export function enhanceRoster(list, accounts) {
  return enhanceOwnerRoster(list, accounts, { openOwnerActionModal, call });
}

// --- shared modal plumbing (mirrors account-promotion.js) --------------------------------------
function elements() {
  return {
    modal: document.getElementById('account-owner-action-modal'),
    card: document.getElementById('account-owner-action-card'),
    title: document.getElementById('account-owner-action-title'),
    closeBtn: document.getElementById('btn-account-owner-action-close'),
    stepIndicator: document.getElementById('account-owner-action-step-indicator'),
    announce: document.getElementById('account-owner-action-announce'),
    identity: document.getElementById('account-owner-action-target-identity'),
    selfWarning: document.getElementById('account-owner-action-self-warning'),
    stepLabels: document.getElementById('account-owner-action-step-labels'),
    stepReauth: document.getElementById('account-owner-action-step-reauth'),
    stepReview: document.getElementById('account-owner-action-step-review'),
    actorLabelInput: document.getElementById('account-owner-action-actor-label'),
    subjectLabelInput: document.getElementById('account-owner-action-subject-label'),
    reauthTarget: document.getElementById('account-owner-action-reauth-target'),
    reauthMessage: document.getElementById('account-owner-action-reauth-message'),
    passwordInput: document.getElementById('account-owner-action-password'),
    passwordBtn: document.getElementById('btn-account-owner-action-password'),
    passkeyBtn: document.getElementById('btn-account-owner-action-passkey'),
    reviewIdentity: document.getElementById('account-owner-action-review-identity'),
    reviewActorLabel: document.getElementById('account-owner-action-review-actor-label'),
    reviewSubjectLabel: document.getElementById('account-owner-action-review-subject-label'),
    reviewRoleChange: document.getElementById('account-owner-action-review-role-change'),
    reviewExplanation: document.getElementById('account-owner-action-review-explanation'),
    selfAckRow: document.getElementById('account-owner-action-self-ack-row'),
    selfAck: document.getElementById('account-owner-action-self-ack'),
    reviewMessage: document.getElementById('account-owner-action-review-message'),
    cancelBtn: document.getElementById('btn-account-owner-action-cancel'),
    continueBtn: document.getElementById('btn-account-owner-action-continue'),
    confirmBtn: document.getElementById('btn-account-owner-action-confirm')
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
    closeOwnerActionModal();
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
  labels: 'Step 1 of 3: Continuity labels',
  reauth: 'Step 2 of 3: Confirm it\u2019s you',
  review: 'Step 3 of 3: Review and confirm'
};

function showStep(name) {
  const { modal, stepLabels, stepReauth, stepReview, stepIndicator, continueBtn, confirmBtn } = elements();
  if (stepLabels) stepLabels.hidden = name !== 'labels';
  if (stepReauth) stepReauth.hidden = name !== 'reauth';
  if (stepReview) stepReview.hidden = name !== 'review';
  syncAccountPasswordField(modal, stepReauth, 'account-owner-action-password', name === 'reauth');
  if (continueBtn) continueBtn.hidden = name !== 'labels';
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

function resetLabelFields() {
  const { actorLabelInput, subjectLabelInput } = elements();
  [actorLabelInput, subjectLabelInput].forEach(field => {
    if (!field) return;
    field.value = '';
    clearFieldValidity(field);
  });
}

function updateConfirmEnabled() {
  const { confirmBtn, selfAck } = elements();
  if (!confirmBtn) return;
  confirmBtn.disabled = Boolean(modalState?.uncertain) || !!(modalState?.isSelf && selfAck && !selfAck.checked);
}

// Always re-reads the live roster before opening (mirrors account-promotion.js): supplies a
// genuinely current authority revision, re-confirms the target is still an eligible active Owner,
// and re-derives the sole-active-Owner/self checks against live data rather than a possibly-stale
// row/account object the click came from.
export async function openOwnerActionModal({ account, action: transitionAction } = {}) {
  if (!account || !account.id || !ACTION_COPY[transitionAction]) return;
  const previousFocus = document.activeElement;
  const opening = beginAccountWorkflow(() => { if (modalState) hideModalOnly(); }, () => modalState?.mutationInFlight);
  if (!opening) return;
  modalSession = opening;
  const roster = await fetchAccountRoster({ fetchImpl: opening.fetchImpl });
  if (isStaleSession(opening)) { opening.release(); return; }
  const fresh = roster.ok && roster.accounts.find(acc => String(acc.id) === String(account.id));
  if (!roster.ok || !isActiveOwnerAccount(fresh) || countActiveOwners(roster.accounts) <= 1) {
    opening.release();
    showToast('This account is no longer available for this change.', 'error');
    return;
  }
  const isSelf = String(fresh.id) === String(currentUserId());
  const copy = ACTION_COPY[transitionAction];
  modalState = {
    account: fresh,
    transitionAction,
    isSelf,
    authorityRevision: roster.authorityRevision,
    actorLabel: '',
    subjectLabel: '',
    grant: null,
    expiresAt: null,
    mutationInFlight: false,
    previousFocus
  };
  const {
    modal, title, identity, selfWarning, reauthTarget,
    selfAckRow, selfAck, reviewExplanation, reviewRoleChange, confirmBtn, cancelBtn
  } = elements();
  if (!modal) return;
  resetAccountReauthControls(elements());
  resetLabelFields();
  releaseFieldDrafts(modal, { owner: 'settings' });
  setMutationPending(false);
  setReauthMessage('');
  setReviewMessage('');
  if (selfAck) selfAck.checked = false;
  if (confirmBtn) confirmBtn.textContent = copy.confirmLabel;
  if (cancelBtn) { cancelBtn.hidden = false; cancelBtn.disabled = false; }
  const label = accountDisplayName(fresh);
  if (title) title.textContent = copy.title;
  if (identity) identity.textContent = `${label} \u2022 ${copy.roleChange}`;
  // The static "Confirm it's really you before changing <name>'s access." copy reads sensibly for
  // both self and non-self (the prominent self-warning banner just above already makes clear this
  // is a self-action) -- no separate self-phrased intro needed here.
  if (reauthTarget) reauthTarget.textContent = label;
  if (reviewExplanation) reviewExplanation.textContent = copy.reviewExplanation;
  if (reviewRoleChange) reviewRoleChange.textContent = copy.roleChange;
  if (selfWarning) {
    selfWarning.hidden = !isSelf;
    selfWarning.textContent = isSelf ? copy.selfWarning : '';
  }
  if (selfAckRow) selfAckRow.hidden = !isSelf;
  updateConfirmEnabled();
  showStep('labels');
  bindOnce();
  openModalUi('account-owner-action-modal');
  document.addEventListener('keydown', onKeydown, true);
  const { actorLabelInput } = elements();
  setTimeout(() => actorLabelInput?.focus(), 0);
}

function hideModalOnly() {
  const { modal, stepReauth, selfAck } = elements();
  resetLabelFields();
  syncAccountPasswordField(modal, stepReauth, 'account-owner-action-password', false);
  if (selfAck) selfAck.checked = false;
  releaseFieldDrafts(modal, { owner: 'settings' });
  document.removeEventListener('keydown', onKeydown, true);
  closeModalUi('account-owner-action-modal');
  modalSession?.release();
  modalSession = null;
  modalState = null;
}

function setMutationPending(pending) {
  const { modal, closeBtn, cancelBtn } = elements();
  [closeBtn, cancelBtn].forEach(button => { if (button) button.disabled = pending; });
  if (modal) modal.setAttribute('aria-busy', pending ? 'true' : 'false');
}

export function closeOwnerActionModal() {
  if (modalState?.mutationInFlight) return;
  const previousFocus = modalState?.previousFocus;
  hideModalOnly();
  if (previousFocus && typeof previousFocus.focus === 'function') previousFocus.focus();
}

// Mirrors account-promotion.js's focusSurvivingRosterTarget(): prefers the target's own roster
// row, then the Account Management heading/retry control.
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

// Navigates the current (about-to-be-revoked) session to /login after a self demote/remove-access
// commits (200 or 202). Shows a brief, truthful status line in the still-mounted review step
// first -- never a false success -- so the keeper is not surprised by an instant blank redirect.
// The actual navigation and its delay are both swappable via `__configureSelfRedirectForTests()`
// so tests never depend on a real timer or a real `window.location` assignment.
let navigateToLogin = () => { window.location.href = '/login'; };
let selfRedirectDelayMs = 1200;

export function __configureSelfRedirectForTests({ navigate, delayMs } = {}) {
  if (typeof navigate === 'function') navigateToLogin = navigate;
  if (Number.isFinite(delayMs)) selfRedirectDelayMs = delayMs;
}

function redirectAfterSelfChange({ pending, transitionAction, pushCleanupPending }) {
  const { modal, selfAck } = elements();
  resetLabelFields();
  if (selfAck) selfAck.checked = false;
  releaseFieldDrafts(modal, { owner: 'settings' });
  const copy = ACTION_COPY[transitionAction];
  const cleanup = pushCleanupPending ? ' Alert cleanup is pending.' : '';
  const message = `${pending ? copy.selfPending : copy.selfComplete}${cleanup} Signing you out\u2026`;
  setReviewMessage(message);
  announce(message);
  const { confirmBtn, cancelBtn } = elements();
  if (confirmBtn) confirmBtn.hidden = true;
  if (cancelBtn) cancelBtn.hidden = true;
  setTimeout(navigateToLogin, selfRedirectDelayMs);
}

// A self action's confirm request can fail with a network error, and the follow-up roster
// reconciliation read can ITSELF then fail authenticated/authorized (401/403) -- see
// classifyOwnerActionRosterOutcome's own comment for why that is real evidence THIS session
// cannot continue, but never evidence the demotion/removal itself happened. This is a distinct,
// deliberately action-agnostic and copy-neutral sibling of redirectAfterSelfChange above: it never
// says "demoted"/"removed", "complete", or "pending" -- only that the keeper is signed out and the
// true status is unknown -- before sending them to the one place (sign-in) that can actually answer
// that question.
const SIGNED_OUT_STATUS_UNKNOWN_MESSAGE =
  'We couldn\u2019t confirm whether that went through, and you appear to be signed out. Sign in again to check the current status.';

function redirectAfterSelfAuthLossUnknown() {
  const { modal, selfAck } = elements();
  resetLabelFields();
  if (selfAck) selfAck.checked = false;
  releaseFieldDrafts(modal, { owner: 'settings' });
  setReviewMessage(SIGNED_OUT_STATUS_UNKNOWN_MESSAGE);
  announce(SIGNED_OUT_STATUS_UNKNOWN_MESSAGE);
  const { confirmBtn, cancelBtn } = elements();
  if (confirmBtn) confirmBtn.hidden = true;
  if (cancelBtn) cancelBtn.hidden = true;
  setTimeout(navigateToLogin, selfRedirectDelayMs);
}

async function finishNonSelfSuccess(result, session) {
  const { account, transitionAction } = modalState;
  const copy = ACTION_COPY[transitionAction];
  const label = accountDisplayName(account);
  if (result.operationId) rememberPendingOperation(account.id, result.operationId, result.phase);
  const message = result.pending ? copy.toastPending(label) : copy.toastComplete(label);
  if (result.pushCleanupPending) showToast(`${message} Alert cleanup is pending.`, 'warning');
  else showToast(message, 'success');
  await closeModalAfterRosterOutcome(account.id, session);
}

async function handleContinueFromLabels() {
  const { actorLabelInput, subjectLabelInput } = elements();
  if (!modalState) return;
  const session = modalSession;
  const result = validateFieldGroup(
    [actorLabelInput, subjectLabelInput],
    field => validateContinuityLabel(field.value).error
  );
  if (!result.ok) return;
  modalState.actorLabel = validateContinuityLabel(actorLabelInput.value).value;
  modalState.subjectLabel = validateContinuityLabel(subjectLabelInput.value).value;
  await syncAuthorityRevision(session);
  if (isStaleSession(session)) return;
  showStep('reauth');
  setReauthMessage('');
  await refreshPasskeyAvailability(session);
  if (isStaleSession(session)) return;
  focusAccountPasswordField('account-owner-action-password', () => !isStaleSession(session));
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
  const { reviewIdentity, reviewActorLabel, reviewSubjectLabel, confirmBtn, selfAck } = elements();
  const label = accountDisplayName(modalState.account);
  if (reviewIdentity) reviewIdentity.textContent = label;
  if (reviewActorLabel) reviewActorLabel.textContent = modalState.actorLabel;
  if (reviewSubjectLabel) reviewSubjectLabel.textContent = modalState.subjectLabel;
  if (confirmBtn) confirmBtn.textContent = ACTION_COPY[modalState.transitionAction].confirmLabel;
  if (selfAck) selfAck.checked = false;
  setReviewMessage('');
  updateConfirmEnabled();
  showStep('review');
  setTimeout(() => (modalState.isSelf ? selfAck : confirmBtn)?.focus(), 0);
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
    action: modalState.transitionAction,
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
    action: modalState.transitionAction,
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

// Mirrors account-promotion.js's handlePromotionDenied: discards the grant, reloads the roster so
// authority revision/eligibility are fresh, and either returns to re-auth or closes with a toast
// if the target (or the sole-Owner condition) is no longer eligible.
async function handleOwnerActionDenied(result, session, prefetchedRoster) {
  if (isStaleSession(session)) return;
  const roster = prefetchedRoster || await fetchAccountRoster({ fetchImpl: accountRequest });
  if (isStaleSession(session)) return;
  const targetId = modalState.account.id;
  const fresh = roster.ok && roster.accounts.find(acc => String(acc.id) === String(targetId));
  if (!roster.ok || !isActiveOwnerAccount(fresh) || countActiveOwners(roster.accounts) <= 1) {
    showToast(!roster.ok && result.message ? result.message : 'This account is no longer available for this change.', 'error');
    await closeModalAfterRosterOutcome(targetId, session);
    return;
  }
  call('loadAccountRoster');
  modalState.account = fresh;
  modalState.authorityRevision = roster.authorityRevision;
  showStep('reauth');
  setReauthMessage(result.message || 'Accounts changed. Confirm again.');
  focusAccountPasswordField('account-owner-action-password', () => !isStaleSession(session));
}

async function handleConfirmNetworkError({ targetId, boundAuthorityRevision, transitionAction, isSelf, session }) {
  const roster = await fetchAccountRoster({ fetchImpl: accountRequest });
  if (isStaleSession(session)) return;
  const decision = classifyOwnerActionRosterOutcome({
    roster, targetId, previousAuthorityRevision: boundAuthorityRevision, action: transitionAction
  });
  if (decision.outcome === 'committed') {
    modalState.grant = null;
    modalState.expiresAt = null;
    if (isSelf) {
      redirectAfterSelfChange({ pending: decision.pending, transitionAction });
      return;
    }
    await finishNonSelfSuccess({ pending: decision.pending, operationId: undefined, phase: decision.pending ? 'pending_committed' : 'complete' }, session);
    return;
  }
  if (decision.outcome === 'retry') {
    uncertainAccountChange(modalState, setReviewMessage);
    return;
  }
  if (decision.outcome === 'authLossUnknown') {
    // Real evidence THIS read's own session cannot continue -- but never evidence the mutation
    // itself reached the server (a real Playwright case reproduces exactly this by aborting the
    // confirm request before the server ever receives it, then faking this same 401). Only a self
    // action's own session loss is actionable here: redirect to sign-in with neutral, action-
    // agnostic copy that never claims the demotion/removal happened or is pending. A non-self
    // action never redirects on someone else's behalf -- it stays on the exact same generic retry
    // copy as any other unattributable failure below.
    if (isSelf) {
      modalState.grant = null;
      modalState.expiresAt = null;
      redirectAfterSelfAuthLossUnknown();
      return;
    }
    uncertainAccountChange(modalState, setReviewMessage);
    return;
  }
  if (decision.outcome === 'unknown') {
    uncertainAccountChange(modalState, setReviewMessage);
    return;
  }
  modalState.grant = null;
  modalState.expiresAt = null;
  await handleOwnerActionDenied({ message: 'Accounts changed. Confirm again.' }, session, roster);
}

async function handleConfirmOwnerAction() {
  const { confirmBtn } = elements();
  if (!modalState || modalState.mutationInFlight || modalState.uncertain) return;
  const session = modalSession;
  modalState.mutationInFlight = true;
  setMutationPending(true);
  const originalText = confirmBtn ? confirmBtn.textContent : '';
  if (confirmBtn) { confirmBtn.disabled = true; confirmBtn.textContent = 'Confirming\u2026'; }
  const releaseOperation = beginAccountOperation();
  try {
    const grantStillValid = await syncAuthorityRevision(session);
    if (isStaleSession(session)) return;
    if (!grantStillValid || !modalState.grant) {
      await handleOwnerActionDenied({ message: 'Accounts changed. Confirm again.' }, session);
      return;
    }
    const { account, transitionAction, isSelf, actorLabel, subjectLabel } = modalState;
    const boundAuthorityRevision = modalState.authorityRevision;
    const targetId = account.id;
    const finish = session.trackMutation(isSelf ? navigateToLogin : undefined, targetId);
    const result = await requestOwnerTransition({
      fetchImpl: accountMutation,
      targetId,
      action: transitionAction,
      grant: modalState.grant,
      authorityRevision: boundAuthorityRevision,
      actorLabel,
      subjectLabel
    });
    if (!finish(async current => {
      if (result.ok && isSelf) { navigateToLogin(); return; }
      if (isSelf) {
        // A roster repaint can supersede another repaint, but cannot discard
        // the separate evidence that the original Owner was signed out.
        const roster = await fetchAccountRoster({ fetchImpl: accountRequest });
        if (!current()) return;
        if (roster.authLoss) { navigateToLogin(); return; }
      }
      if (result.operationId) rememberPendingOperation(targetId, result.operationId, result.phase);
      return call('loadAccountRoster', { uncertain: changeUncertain(result), refusal: result.message });
    })) return;
    if (isStaleSession(session)) return;
    if (!result.ok) {
      if (changeUncertain(result)) {
        await handleConfirmNetworkError({ targetId, boundAuthorityRevision, transitionAction, isSelf, session });
        return;
      }
      modalState.grant = null;
      modalState.expiresAt = null;
      await handleOwnerActionDenied(result, session);
      return;
    }
    modalState.grant = null;
    modalState.expiresAt = null;
    if (isSelf) {
      redirectAfterSelfChange({ pending: result.pending, transitionAction, pushCleanupPending: result.pushCleanupPending });
      return;
    }
    await finishNonSelfSuccess(result, session);
  } finally {
    try {
      if (!isStaleSession(session) && modalState) {
        modalState.mutationInFlight = false;
        setMutationPending(false);
        if (confirmBtn) { confirmBtn.textContent = originalText; }
        updateConfirmEnabled();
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
  const {
    modal, closeBtn, cancelBtn, continueBtn, passwordBtn, passkeyBtn, confirmBtn,
    actorLabelInput, subjectLabelInput, selfAck
  } = elements();
  if (!modal || modal.dataset.accountOwnerActionReady === 'true') return;
  modal.dataset.accountOwnerActionReady = 'true';
  closeBtn?.addEventListener('click', () => closeOwnerActionModal());
  cancelBtn?.addEventListener('click', () => closeOwnerActionModal());
  continueBtn?.addEventListener('click', handleContinueFromLabels);
  passwordBtn?.addEventListener('click', submitPassword);
  passkeyBtn?.addEventListener('click', () => { void modalSession?.authenticate(handlePasskeySubmit); });
  confirmBtn?.addEventListener('click', handleConfirmOwnerAction);
  selfAck?.addEventListener('change', updateConfirmEnabled);
  modal.addEventListener('keydown', event => {
    if (event.key === 'Enter' && event.target === elements().passwordInput) {
      event.preventDefault();
      submitPassword();
    }
  });
  [actorLabelInput, subjectLabelInput].forEach(field => {
    field?.addEventListener('keydown', event => {
      if (event.key === 'Enter') { event.preventDefault(); handleContinueFromLabels(); }
    });
  });
  modal.addEventListener('click', event => { if (event.target === modal) closeOwnerActionModal(); });
  bindLiveValidityClearing(modal, field => {
    if (field === actorLabelInput || field === subjectLabelInput) return validateContinuityLabel(field.value).error;
    return null;
  });
}
