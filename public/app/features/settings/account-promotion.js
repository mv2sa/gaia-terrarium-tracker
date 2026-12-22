/* v8 ignore start -- Settings DOM orchestration; covered by frontend unit tests below. */
// Evergreen EV-03A Promote to Owner modal/flow (Settings -> Data & Support -> Account Management).
// Owner-only, lazy-loaded by public/app/features/settings/account-management.js's own render step
// (never a static import there -- see its comment) only when the roster actually contains an
// eligible/labeled account, so none of this weighs down the main app bundle chunk for an
// Owner-only install or for any Keeper/Demo session (which never renders or fetches this roster
// at all).
//
// This is a single accessible, focus-trapped, three-step dialog:
//   1. Continuity labels  -- explicit actor/subject display labels (historical evidence only).
//   2. Re-auth            -- password, or passkey when capability allows; no default/preselected
//                            method, and the password field is cleared immediately after use.
//   3. Review & confirm   -- exact target identity, both labels, the Keeper -> Owner role change,
//                            and one primary Confirm promotion action.
//
// The re-auth grant returned by public/app/domain/account-promotion.js is held ONLY in the
// `modalState` variable below -- never written into the DOM, localStorage, a URL, or a log -- and
// is discarded on cancel, on any error, on success, and whenever a fresh server read shows the
// authority revision has moved on since the grant was issued (see syncAuthorityRevision()).
import {
  validateContinuityLabel,
  requestPasswordGrant,
  requestPasskeyGrant,
  confirmPromotion,
  fetchAccountRoster,
  isActiveKeeperAccount,
  reconcileAmbiguousPromotionOutcome
} from '../../domain/account-promotion.js';
import { fetchPasskeySigninCapability, shouldRevealPasskeySigninButton } from '../../domain/passkey-signin.js';
import { validateFieldGroup, clearFieldValidity, bindLiveValidityClearing } from '../../core/form-validation.js';
import { releaseFieldDrafts } from '../../core/idle-return.js';
import { beginAccountOperation } from '../../core/unload-guard.js';
import { accountRequest, beginAccountWorkflow } from './account-workflow.js';
import { accountDisplayName, resetAccountReauthControls } from './account-management.js';
import { syncAccountPasswordField, focusAccountPasswordField } from './account-password-field.js';
// The shared appContext singleton (same registry public/app.js populates) rather than a `ctx`
// parameter threaded in from account-management.js -- this module is a separate lazy chunk, so
// importing the singleton directly here costs nothing in the main bundle chunk and keeps the
// call site in account-management.js's render step as small as possible.
import { appContext } from '../../runtime-context.js';

// The vendored (byte-verified) @simplewebauthn/browser ceremony is loaded lazily so a keeper who
// only ever confirms with a password never pays for it.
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

// Account Management's own row markup never changes for this feature (see its comment): this
// decorates the freshly-rendered rows in place with the continuity label and the Promote to Owner
// control, using real DOM nodes (never innerHTML) so there is no escaping concern. Re-runs on
// every roster render, so there is never a stale/duplicate control to reconcile.
export function enhanceRoster(list, accounts) {
  if (!list || !Array.isArray(accounts)) return;
  accounts.forEach(account => enhanceAccountRow(list, account));
}

function enhanceAccountRow(list, account) {
  const row = findAccountRow(list, account.id);
  if (!row) return;
  const label = typeof account.display_label === 'string' ? account.display_label.trim() : '';
  const strongEl = label ? row.querySelector(':scope > div > strong') : null;
  if (strongEl) {
    const p = document.createElement('p');
    p.className = 'account-management-continuity';
    p.textContent = label;
    strongEl.insertAdjacentElement('afterend', p);
  }
  // Evergreen EV-03A: only an active, enabled Keeper is ever eligible -- never Demo, never
  // disabled/removed/pending removal, never an existing Owner (direct Owner invitation stays out
  // of scope). Shared with the fresh-open check and denial reconciliation below.
  if (!isActiveKeeperAccount(account)) return;
  const actions = row.querySelector('.setup-check-actions');
  if (!actions) return;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'btn secondary small account-management-promote';
  btn.dataset.accountId = String(account.id);
  btn.textContent = 'Promote to Owner';
  btn.addEventListener('click', () => openAccountPromotionModal({ account }));
  actions.insertBefore(btn, actions.lastElementChild);
}

function elements() {
  return {
    modal: document.getElementById('account-promotion-modal'),
    card: document.getElementById('account-promotion-card'),
    closeBtn: document.getElementById('btn-account-promotion-close'),
    stepIndicator: document.getElementById('account-promotion-step-indicator'),
    announce: document.getElementById('account-promotion-announce'),
    identity: document.getElementById('account-promotion-target-identity'),
    stepLabels: document.getElementById('account-promotion-step-labels'),
    stepReauth: document.getElementById('account-promotion-step-reauth'),
    stepReview: document.getElementById('account-promotion-step-review'),
    actorLabelInput: document.getElementById('account-promotion-actor-label'),
    subjectLabelInput: document.getElementById('account-promotion-subject-label'),
    reauthTarget: document.getElementById('account-promotion-reauth-target'),
    reauthMessage: document.getElementById('account-promotion-reauth-message'),
    passwordInput: document.getElementById('account-promotion-password'),
    passwordBtn: document.getElementById('btn-account-promotion-password'),
    passkeyBtn: document.getElementById('btn-account-promotion-passkey'),
    reviewIdentity: document.getElementById('account-promotion-review-identity'),
    reviewActorLabel: document.getElementById('account-promotion-review-actor-label'),
    reviewSubjectLabel: document.getElementById('account-promotion-review-subject-label'),
    reviewMessage: document.getElementById('account-promotion-review-message'),
    cancelBtn: document.getElementById('btn-account-promotion-cancel'),
    continueBtn: document.getElementById('btn-account-promotion-continue'),
    confirmBtn: document.getElementById('btn-account-promotion-confirm')
  };
}

// Deliberately duplicated rather than exported from components.js: this whole module is a lazy
// chunk, so pulling a shared helper out of the (main-chunk) components.js module for one focus
// trap is not worth the extra export surface there. Mirrors showSystemDialog()'s own trap logic.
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
    closePromotionModal();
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
  syncAccountPasswordField(modal, stepReauth, 'account-promotion-password', name === 'reauth');
  // One primary CTA per dialog state: Continue only exists in step 1, Confirm only in step 3.
  // Step 2 intentionally has no primary button -- password/passkey are equally-weighted secondary
  // choices with no preselected default.
  if (continueBtn) continueBtn.hidden = name !== 'labels';
  if (confirmBtn) confirmBtn.hidden = name !== 'review';
  if (stepIndicator) stepIndicator.textContent = STEP_LABELS[name] || '';
  announce(STEP_LABELS[name] || '');
}

// Re-syncs modalState.authorityRevision to a FRESH server read (never a cache) and discards any
// held grant when the revision has moved on since this modal opened or since the grant was
// issued -- a grant bound to the old revision can never successfully redeem, so it must not be
// reused. Returns false when a held grant was just discarded this way. `session` guards against
// mutating a modal that has since closed and/or reopened while this fetch was in flight.
async function syncAuthorityRevision(session) {
  if (isStaleSession(session)) return true;
  const roster = await fetchAccountRoster({ fetchImpl: accountRequest });
  if (isStaleSession(session) || !roster.ok) return true; // now-stale, or a transient network hiccup: let the real request surface any actual error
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

// Always re-reads the live roster before opening rather than trusting the row/account object the
// click came from: this both supplies a genuinely current authority revision to bind every
// subsequent request to, and re-confirms the target is still an eligible active Keeper (in case
// it changed between the last render and this click).
export async function openAccountPromotionModal({ account } = {}) {
  if (!account || !account.id) return;
  const previousFocus = document.activeElement;
  const opening = beginAccountWorkflow(() => { if (modalState) hideModalOnly(); }, () => modalState?.mutationInFlight);
  if (!opening) return;
  modalSession = opening;
  const roster = await fetchAccountRoster({ fetchImpl: opening.fetchImpl });
  if (isStaleSession(opening)) { opening.release(); return; }
  const fresh = roster.ok && roster.accounts.find(acc => String(acc.id) === String(account.id));
  if (!roster.ok || !isActiveKeeperAccount(fresh)) {
    opening.release();
    showToast('This account is no longer available to promote.', 'error');
    return;
  }
  modalState = {
    account: fresh,
    authorityRevision: roster.authorityRevision,
    actorLabel: '',
    subjectLabel: '',
    grant: null,
    expiresAt: null,
    mutationInFlight: false,
    previousFocus
  };
  const { modal, identity, reauthTarget } = elements();
  if (!modal) return;
  resetAccountReauthControls(elements());
  resetLabelFields();
  releaseFieldDrafts(modal, { owner: 'settings' });
  setMutationPending(false);
  setReauthMessage('');
  setReviewMessage('');
  const { confirmBtn } = elements();
  if (confirmBtn) {
    confirmBtn.disabled = false;
    confirmBtn.textContent = 'Confirm promotion';
  }
  const label = accountDisplayName(fresh);
  if (identity) identity.textContent = `${label} \u2022 Keeper \u2192 Owner`;
  if (reauthTarget) reauthTarget.textContent = label;
  showStep('labels');
  bindOnce();
  openModalUi('account-promotion-modal');
  document.addEventListener('keydown', onKeydown, true);
  const { actorLabelInput } = elements();
  setTimeout(() => actorLabelInput?.focus(), 0);
}

// Low-level modal-hiding shared by every closing path: clears the never-retained password field,
// tears down the keydown listener, hides the dialog, and invalidates the session (see
// modalSession above) so any in-flight async operation from this session becomes stale. Does not
// decide where focus goes -- callers own that, because it differs by outcome (see
// closePromotionModal vs. closeModalAfterRosterOutcome below).
function hideModalOnly() {
  const { modal, stepReauth } = elements();
  resetLabelFields();
  syncAccountPasswordField(modal, stepReauth, 'account-promotion-password', false);
  releaseFieldDrafts(modal, { owner: 'settings' });
  document.removeEventListener('keydown', onKeydown, true);
  closeModalUi('account-promotion-modal');
  modalSession?.release();
  modalSession = null;
  modalState = null;
}

function setMutationPending(pending) {
  const { modal, closeBtn, cancelBtn } = elements();
  [closeBtn, cancelBtn].forEach(button => { if (button) button.disabled = pending; });
  if (modal) modal.setAttribute('aria-busy', pending ? 'true' : 'false');
}

// Cancel/Close/Escape/backdrop: no server mutation was attempted (or none is trusted to have
// happened), so the roster never needs refreshing and focus always returns to the exact live
// control that opened the dialog.
export function closePromotionModal() {
  if (modalState?.mutationInFlight) return;
  const previousFocus = modalState?.previousFocus;
  hideModalOnly();
  if (previousFocus && typeof previousFocus.focus === 'function') previousFocus.focus();
}

// Moves focus to a surviving, sensible control after a roster-affecting close (success, or a
// denial that reveals the target is no longer eligible) -- never the original Promote button,
// which the fresh roster render may have just removed or replaced. Prefers the target's own
// roster row (mirroring the Timeline sighting-resolution focus pattern:
// `public/app/features/observations/index.js`'s `targetEl.tabIndex = -1; targetEl.focus(...)`),
// then falls back to the Account Management section heading/retry control.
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

// Shared "roster-affecting close": awaits a fresh Account Management roster render (so a
// surviving row/removed control actually exists before focus moves) before hiding the modal and
// focusing a sensible surviving target. `session` guards against this same close being reached
// twice, or reached after the modal has already been closed/reopened for a different account
// while the roster reload was in flight.
async function closeModalAfterRosterOutcome(accountId, session) {
  const rosterRendered = await call('loadAccountRoster');
  if (isStaleSession(session)) return;
  hideModalOnly();
  focusSurvivingRosterTarget(accountId, rosterRendered === true);
}

// Shared success reconciliation: an ordinary 200 confirm, or a NETWORK_ERROR outcome the fresh
// roster proves actually committed, both land here so the toast/roster-refresh/focus sequence
// never diverges between the two paths.
async function finishSuccessfulPromotion(accountLabel, accountId, session) {
  showToast(`${accountLabel} is now an Owner.`, 'success');
  await closeModalAfterRosterOutcome(accountId, session);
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
  focusAccountPasswordField('account-promotion-password', () => !isStaleSession(session));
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
  const { reviewIdentity, reviewActorLabel, reviewSubjectLabel, confirmBtn } = elements();
  const label = accountDisplayName(modalState.account);
  if (reviewIdentity) reviewIdentity.textContent = label;
  if (reviewActorLabel) reviewActorLabel.textContent = modalState.actorLabel;
  if (reviewSubjectLabel) reviewSubjectLabel.textContent = modalState.subjectLabel;
  if (confirmBtn) {
    confirmBtn.disabled = false;
    confirmBtn.textContent = 'Confirm promotion';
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
  // Never retained: cleared immediately, whether the request succeeds or fails.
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
    authorityRevision: modalState.authorityRevision
  });
  if (isStaleSession(session)) return; // modal closed/reopened mid-request: never touch it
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
    authorityRevision: modalState.authorityRevision
  });
  if (isStaleSession(session)) return; // modal closed/reopened mid-ceremony: never touch it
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

// Any promotion denial means the single-use grant is already dead (see confirmPromotion's own
// comment on the domain module): discard it, reload the roster so authority revision and target
// eligibility are fresh, and return to re-auth rather than retrying silently. If the target is no
// longer an eligible active Keeper (promoted/disabled/removed/pending elsewhere), the flow closes
// with an explanatory toast instead of re-showing a dead re-auth step. `prefetchedRoster` lets a
// caller that already re-read the roster (the NETWORK_ERROR reconciliation below) hand it in
// rather than fetching twice.
async function handlePromotionDenied(result, session, prefetchedRoster) {
  if (isStaleSession(session)) return;
  const roster = prefetchedRoster || await fetchAccountRoster({ fetchImpl: accountRequest });
  if (isStaleSession(session)) return;
  const targetId = modalState.account.id;
  const fresh = roster.ok && roster.accounts.find(acc => String(acc.id) === String(targetId));
  if (!roster.ok || !isActiveKeeperAccount(fresh)) {
    showToast('This account is no longer available to promote.', 'error');
    await closeModalAfterRosterOutcome(targetId, session);
    return;
  }
  call('loadAccountRoster'); // refresh the visible roster behind the modal too (fire-and-forget; the modal itself stays open)
  modalState.account = fresh;
  modalState.authorityRevision = roster.authorityRevision;
  showStep('reauth');
  setReauthMessage(result.message || 'Accounts changed. Confirm again.');
  focusAccountPasswordField('account-promotion-password', () => !isStaleSession(session));
}

// A confirm request's own fetch can fail (NETWORK_ERROR) after the server already committed the
// promotion -- the response was lost, not the request. Re-reads the live roster and asks the pure
// domain decision function what actually happened, rather than guessing from the network error
// alone (see reconcileAmbiguousPromotionOutcome's own comment on the domain module).
async function handleConfirmNetworkError({ targetId, subjectLabel, boundAuthorityRevision, session }) {
  const roster = await fetchAccountRoster({ fetchImpl: accountRequest });
  if (isStaleSession(session)) return;
  if (!roster.ok) {
    // Could not even confirm the outcome this time -- nothing here proves the grant was
    // consumed, so stay on the review step and let the keeper retry rather than discarding real
    // evidence on a second, unrelated network hiccup.
    setReviewMessage('Could not confirm whether that went through. Check your connection and try again.');
    return;
  }
  const fresh = roster.accounts.find(acc => String(acc.id) === String(targetId));
  const decision = reconcileAmbiguousPromotionOutcome({
    freshAccount: fresh,
    freshAuthorityRevision: roster.authorityRevision,
    previousAuthorityRevision: boundAuthorityRevision,
    subjectLabel
  });
  if (decision.outcome === 'success') {
    modalState.grant = null;
    modalState.expiresAt = null;
    await finishSuccessfulPromotion(accountDisplayName(fresh), targetId, session);
    return;
  }
  if (decision.outcome === 'retry') {
    setReviewMessage('Could not confirm the result of that request. This account has not been promoted yet \u2014 try confirming again.');
    return;
  }
  modalState.grant = null;
  modalState.expiresAt = null;
  await handlePromotionDenied({ message: 'Accounts changed. Confirm again.' }, session, roster);
}

async function handleConfirmPromotion() {
  const { confirmBtn } = elements();
  if (!modalState || modalState.mutationInFlight) return;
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
      await handlePromotionDenied({ message: 'Accounts changed. Confirm again.' }, session);
      return;
    }
    const targetId = modalState.account.id;
    const subjectLabel = modalState.subjectLabel;
    const boundAuthorityRevision = modalState.authorityRevision;
    const finish = session.trackMutation();
    const result = await confirmPromotion({
      fetchImpl: accountRequest,
      targetId,
      grant: modalState.grant,
      authorityRevision: boundAuthorityRevision,
      actorLabel: modalState.actorLabel,
      subjectLabel
    });
    if (!finish(() => { void call('loadAccountRoster'); })) return;
    if (isStaleSession(session)) return; // modal was replaced; never touch its new state
    if (!result.ok) {
      // A network error means the server's response was lost, not necessarily the request itself --
      // reconcile against a fresh roster read rather than assuming failure. Keep the modal protected
      // until that reconciliation establishes a final/unknown outcome.
      if (result.code === 'NETWORK_ERROR') {
        await handleConfirmNetworkError({ targetId, subjectLabel, boundAuthorityRevision, session });
        return;
      }
      modalState.grant = null;
      modalState.expiresAt = null;
      await handlePromotionDenied(result, session);
      return;
    }
    modalState.grant = null;
    modalState.expiresAt = null;
    await finishSuccessfulPromotion(accountDisplayName(modalState.account), targetId, session);
  } finally {
    try {
      if (!isStaleSession(session) && modalState) {
        modalState.mutationInFlight = false;
        setMutationPending(false);
        if (confirmBtn) { confirmBtn.disabled = false; confirmBtn.textContent = originalText || 'Confirm promotion'; }
      }
    } finally {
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
    actorLabelInput, subjectLabelInput
  } = elements();
  if (!modal || modal.dataset.accountPromotionReady === 'true') return;
  modal.dataset.accountPromotionReady = 'true';
  closeBtn?.addEventListener('click', () => closePromotionModal());
  cancelBtn?.addEventListener('click', () => closePromotionModal());
  continueBtn?.addEventListener('click', handleContinueFromLabels);
  passwordBtn?.addEventListener('click', submitPassword);
  passkeyBtn?.addEventListener('click', () => { void modalSession?.authenticate(handlePasskeySubmit); });
  confirmBtn?.addEventListener('click', handleConfirmPromotion);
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
  modal.addEventListener('click', event => { if (event.target === modal) closePromotionModal(); });
  bindLiveValidityClearing(modal, field => {
    if (field === actorLabelInput || field === subjectLabelInput) return validateContinuityLabel(field.value).error;
    return null;
  });
}
