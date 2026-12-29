/* v8 ignore start -- Settings DOM orchestration extracted from public/app.js; covered by smoke/visual and app integration tests. */
// A2-09.3b Owner-only passkey ENROLLMENT card wiring: capability load + the enroll button/WebAuthn
// ceremony. Follows the standard Settings card pattern -- render and manage the persistent
// Settings card's current state, reading/writing the merged A2-09.3a `/api/auth-v2/passkey/*`
// endpoints. Sign-in is separately gated. `GET /api/auth-v2/passkey/capability` is unauthenticated,
// Owner-agnostic trusted-config eligibility (no session/credential data), so it is safe to load in
// Demo Mode too -- that is what lets the whole section hide correctly when Auth v2 is off,
// everywhere. Only the ENROLL action touches a real Owner credential; that control lives inside
// `#passkeys-live-controls`, which `backup-restore/index.js`'s `DEMO_GLOBAL_SURFACES` pattern hides
// while Demo Mode is active, consistent with the Arcadia isolation contract.
// `startRegistration` is resolved via the ctx seam (`dep('startRegistration')`), which
// public/app.js registers as a `callWindowUi('startRegistration', vendorStartRegistration, ...)`
// bridge to the vendored `@simplewebauthn/browser` -- the same window-override-for-tests
// convention app.js already uses for showConfirmDialog/renderEmptyState/etc.
// The ceremony/network orchestration lives in a domain module that is imported LAZILY (dynamic
// import) only when the Settings tab actually loads the Passkeys card or the owner enrolls, so
// none of it weighs down the app's main bundle chunk. The importer is an injectable seam so tests
// can deterministically exercise the chunk-load-failure paths.
import { currentRole, currentUserId } from '../auth/role.js';
import { accountScopeHeld, beginAccountWorkflow } from './account-workflow.js';
import { browserSupportsPasskey } from '../../domain/passkey-signin.js';
import { showStatusToast } from '../../core/ui-primitives.js';

const importDomainDefault = () => import('../../domain/passkey-registration.js');

let activeCtx = null;
// Monotonic generation token guarding concurrent `loadPasskeyCapability()` calls. Each invocation
// claims the next generation when it starts (and every start synchronously hides the section), but
// only the invocation whose generation is still the latest may apply a terminal UI state
// (hide / ineligible / enroll-ready). A stale earlier result therefore can never reveal, hide, or
// overwrite a newer invocation's outcome, even when capability fetches resolve out of order.
let capabilityGeneration = 0;
let enrollment;

export function init(ctx) {
  enrollment?.release();
  activeCtx = ctx;
  // Re-initializing invalidates any in-flight capability load: its terminal state must not apply
  // against the freshly reset context.
  capabilityGeneration += 1;
  hideSection();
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

function reportEnrollment(message, type, summary = message) {
  showStatusToast(dep('showToast') || action('showToast'), elements().resultEl, summary, type, () => {
    if (type === 'success') setResultMessage(`\u2705 ${message}`, 'ok');
    else setResultMessage(`\u26a0\ufe0f ${message}`, 'error');
  });
}

function elements() {
  return {
    section: document.getElementById('passkeys-section'),
    loadingRow: document.getElementById('passkeys-loading'),
    emptyContainer: document.getElementById('passkeys-empty-container'),
    enrollPanel: document.getElementById('passkeys-enroll-panel'),
    enrollBtn: document.getElementById('btn-passkeys-enroll'),
    resultEl: document.getElementById('passkeys-enroll-result')
  };
}

function hideSection() {
  const { section } = elements();
  if (section) section.hidden = true;
}

function ownerAvailable() {
  const auth = activeCtx?.state?.auth;
  return currentRole() === 'owner' && auth?.enabled === true && auth.authenticated === true &&
    !accountScopeHeld();
}

function showIneligible(message) {
  const { section, loadingRow, emptyContainer, enrollPanel } = elements();
  const description = document.getElementById('passkeys-description');
  if (description) description.hidden = true;
  if (section) section.hidden = false;
  if (loadingRow) loadingRow.hidden = true;
  if (enrollPanel) enrollPanel.hidden = true;
  if (emptyContainer) {
    emptyContainer.hidden = false;
    emptyContainer.innerHTML = call('renderEmptyState', {
      icon: '\ud83d\udd12',
      title: 'Passkeys need a secure connection',
      message: message || 'Passkeys require HTTPS or a localhost origin. Sign in with your password.'
    }) || '';
  }
}

function showEnrollReady(signinEnabled) {
  const { section, loadingRow, emptyContainer, enrollPanel, enrollBtn } = elements();
  const description = document.getElementById('passkeys-description');
  if (description) {
    description.hidden = false;
    const capability = signinEnabled ? 'You can sign in with a passkey or your password.'
      : 'Passkey sign-in is off. You can enroll now and keep signing in with your password.';
    description.textContent = `${capability} Signing out keeps enrolled passkeys.`;
  }
  if (section) section.hidden = false;
  if (loadingRow) loadingRow.hidden = true;
  if (emptyContainer) {
    emptyContainer.hidden = true;
    emptyContainer.innerHTML = '';
  }
  if (enrollPanel) enrollPanel.hidden = false;
  if (enrollBtn) {
    enrollBtn.disabled = false;
    enrollBtn.hidden = false;
    enrollBtn.innerHTML = '<span class="icon ph ph-key" aria-hidden="true"></span> Enroll a passkey';
  }
}

// The client-side secure-context check (A2-09.3e) that catches an origin the SERVER cannot see:
// `secureContextEligible` above is computed from the server's own configured
// BETTER_AUTH_BASE_URL, not the browser's actual origin, so a keeper reaching the app over a
// plain-HTTP LAN/Tailscale address while the server is configured with a loopback base URL would
// otherwise still see the Enroll control even though WebAuthn can never run there. `isSecureContext`
// is injectable (mirroring `importDomain` above) so tests can exercise both branches deterministically
// without a real browser origin.
const CLIENT_INSECURE_MESSAGE = 'Passkeys need a secure connection \u2014 use https:// or a localhost address. Sign in with your password.';

export async function loadPasskeyCapability({ importDomain = importDomainDefault, isSecureContext = window.isSecureContext } = {}) {
  if (enrollment?.prompt && enrollment.current()) {
    const { section } = elements();
    if (section) section.hidden = false;
    return;
  }
  enrollment?.release();
  const generation = ++capabilityGeneration;
  const owner = currentUserId();
  const isCurrent = () => generation === capabilityGeneration && ownerAvailable() && owner === currentUserId();
  hideSection();
  setResultMessage('', null);
  if (!ownerAvailable()) return;
  let capability;
  try {
    const { fetchPasskeyCapability } = await importDomain();
    if (!isCurrent()) return;
    capability = await fetchPasskeyCapability({ fetchImpl: fetch });
  } catch (_err) {
    // A chunk-load/network failure is treated as "feature unavailable" — hide rather than strand
    // the card in a loading state; there is nothing actionable to retry here.
    if (isCurrent()) hideSection();
    return;
  }
  if (!capability?.available) {
    if (isCurrent()) hideSection();
    return;
  }
  // Registration flag off on the server: there is nothing to enroll, so don't show a button that
  // would only 503. Hide the section rather than present a dead control.
  if (!capability?.registrationEnabled) {
    if (isCurrent()) hideSection();
    return;
  }
  if (!capability.secureContextEligible) {
    if (isCurrent()) showIneligible(capability.message);
    return;
  }
  if (!isSecureContext) {
    if (isCurrent()) showIneligible(CLIENT_INSECURE_MESSAGE);
    return;
  }
  if (!browserSupportsPasskey(window, 'create')) return;
  if (isCurrent()) showEnrollReady(capability.signinEnabled && browserSupportsPasskey(window, 'get'));
}

function setResultMessage(message, variant) {
  const { resultEl } = elements();
  if (!resultEl) return;
  const text = String(message || '');
  // The panel controls availability. Clearing an earlier result should not
  // remove the live region while a new enrollment is pending.
  resultEl.hidden = false;
  resultEl.classList.toggle('visually-hidden', !text);
  resultEl.replaceChildren();
  if (text) {
    let cleanText = text;
    let iconClass = '';
    if (text.startsWith('\u2705 ')) {
      cleanText = text.slice(2).trim();
      iconClass = 'icon ph ph-check-circle';
    } else if (text.startsWith('\u26a0\ufe0f ')) {
      cleanText = text.slice(2).trim();
      iconClass = 'icon ph ph-warning';
    }
    if (iconClass) {
      const icon = document.createElement('span');
      icon.className = iconClass;
      icon.setAttribute('aria-hidden', 'true');
      resultEl.append(icon, ` ${cleanText}`);
    } else {
      resultEl.textContent = cleanText;
    }
  }
  resultEl.classList.remove('ok', 'error');
  if (variant) resultEl.classList.add(variant);
}

export async function enrollPasskeyFromSettings({ importDomain = importDomainDefault } = {}) {
  if (!ownerAvailable() || activeCtx?.state?.demoModeActive || !window.isSecureContext || !browserSupportsPasskey(window, 'create')) return;
  const { enrollBtn } = elements();
  if (enrollBtn?.disabled) return;
  const restoreButton = () => {
    if (!enrollBtn) return;
    enrollBtn.disabled = false;
    enrollBtn.innerHTML = '<span class="icon ph ph-key" aria-hidden="true"></span> Enroll a passkey';
  };
  const workflow = beginAccountWorkflow(reason => {
    if (reason === 'superseded' && ownerAvailable() && !activeCtx.state.demoModeActive) restoreButton();
    else hideSection();
  });
  if (!workflow) return;
  enrollment = workflow;
  const isCurrent = workflow.current;
  if (enrollBtn) {
    enrollBtn.disabled = true;
    enrollBtn.textContent = 'Waiting for your device\u2026';
  }
  setResultMessage('', null);

  try {
    const { enrollPasskey } = await importDomain();
    if (!isCurrent()) return;
    const result = await enrollPasskey({
      fetchImpl: workflow.fetchImpl,
      startRegistrationImpl: options => {
        if (!isCurrent()) throw new Error('Account changed.');
        workflow.prompt = true;
        return dep('startRegistration')(options, workflow);
      }
    });
    if (!isCurrent()) return;
    if (result.ok) {
      reportEnrollment('Passkey enrolled on this device. Your password still works for signing in.',
        'success', 'Passkey enrolled. Your password still works.');
    } else {
      reportEnrollment(result.message, 'error');
    }
  } catch (_err) {
    if (!isCurrent()) return;
    // A chunk-load or unexpected failure must never leak an exception or strand the button; show
    // one sanitized message (never the raw error) and let the owner retry.
    reportEnrollment('Passkey enrollment is unavailable right now. Try again.', 'error');
  } finally {
    if (isCurrent()) restoreButton();
    workflow.release();
    if (enrollment === workflow) enrollment = null;
  }
}

export function setupPasskeysControls() {
  const btn = document.getElementById('btn-passkeys-enroll');
  if (!btn || btn.dataset.passkeysBound === 'true') return;
  btn.dataset.passkeysBound = 'true';
  btn.addEventListener('click', enrollPasskeyFromSettings);
}
