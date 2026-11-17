import { subscribeAuthState } from './auth/role.js';
import {
  EXPERIMENTAL_STATE_KEY,
  experimentalFeaturesEnabled,
  experimentalIdentityEligible,
  experimentalRecoveryAvailable,
  isDemo,
  hasProtectedRecoveryPointer,
  hasSelectiveRestoreRecoveryPointer
} from '../core/experimental-access.js';

/**
 * A deliberately small registry.  This is a reveal gate, not a feature/job
 * framework: each entry only describes the surfaces that should be discoverable
 * once the installation-wide switch is on.
 */
const EXPERIMENTAL_FEATURE_REGISTRY = Object.freeze({
  backupRestore: Object.freeze({
    id: 'backup-restore',
    label: 'Backup & Restore',
    ownerOnly: true,
    selectors: ['#data-protection-section']
  }),
  keeperAiSettings: Object.freeze({
    id: 'keeper-ai-settings',
    label: 'Keeper AI Settings',
    ownerOnly: true,
    selectors: ['#keeper-ai-settings-section']
  }),
  keeperAiReports: Object.freeze({
    id: 'keeper-ai-reports',
    label: 'Keeper AI in Reports',
    ownerOnly: false,
    selectors: ['#keeper-review']
  })
});

const STATUS = Object.freeze({ UNKNOWN: 'unknown', OFF: 'off', ON: 'on', ERROR: 'error' });

function makeState(ctx) {
  const existing = ctx?.state?.[EXPERIMENTAL_STATE_KEY];
  if (existing) return existing;
  const value = {
    status: STATUS.UNKNOWN,
    enabled: false,
    generation: 0,
    request: null,
    bound: false,
    lastError: ''
  };
  if (ctx?.state) ctx.state[EXPERIMENTAL_STATE_KEY] = value;
  return value;
}

function state(ctx) {
  return ctx?.state?.[EXPERIMENTAL_STATE_KEY] || null;
}

function isOwner(ctx) {
  return ctx?.state?.auth?.role === 'owner';
}

function identityKey(ctx) {
  const auth = ctx?.state?.auth || {};
  return JSON.stringify([auth.enabled === true, auth.authenticated === true, auth.role || null,
    auth.userId || null, ctx?.state?.demoModeActive === true]);
}

function workStatus(ctx) {
  try {
    return ctx?.deps?.experimentalWorkStatus?.() || {};
  } catch {
    return {};
  }
}

function statusMessage(ctx, status, error = '') {
  if (status === STATUS.UNKNOWN) return 'Checking the installation-wide setting… No experimental requests will start until this check finishes.';
  if (status === STATUS.ERROR) return error || 'The experimental-features setting could not be verified. Nothing experimental is shown. Retry when ready.';
  if (status === STATUS.ON) return 'On. This only reveals experimental entry points; it does not enable AI, send provider requests, create keys, or start jobs.';
  if (experimentalRecoveryAvailable(ctx) || workStatus(ctx).recoveryOnly) {
    return hasSelectiveRestoreRecoveryPointer(ctx)
      ? 'Off elsewhere. The already-staged archive remains available below for same-job recovery. No new upload or restore job can start.'
      : 'Off elsewhere. A protected restore already in progress remains available below so it can be resumed or cancelled safely. No new experimental work can start.';
  }
  return 'Off. Experimental Backup & Restore and Keeper AI entry points stay hidden. Deterministic Reports and the historical archive remain available.';
}

function node(ctx, selector) {
  return (ctx?.deps?.document || globalThis.document)?.querySelector(selector);
}

function registeredSurface(doc, key) {
  return EXPERIMENTAL_FEATURE_REGISTRY[key].selectors
    .map(selector => doc.querySelector(selector)).find(Boolean) || null;
}

function addRecoveryNotice(ctx, section, visible, message = '') {
  if (!section) return;
  const notices = [...section.querySelectorAll('[data-experimental-recovery-notice]')];
  let notice = notices.shift();
  notices.forEach(duplicate => duplicate.remove());
  if (!visible) {
    notice?.remove();
    return;
  }
  if (!notice) {
    notice = (ctx?.deps?.document || document).createElement('p');
    notice.dataset.experimentalRecoveryNotice = '';
    notice.className = 'experimental-recovery-notice';
    notice.setAttribute('role', 'status');
    const content = section.querySelector(':scope > .settings-section-content');
    (content || section).prepend(notice);
  }
  notice.textContent = message || 'Experimental features were turned off elsewhere. Existing work remains visible so it can finish or be reconciled safely; no new experimental work can start.';
}

function renderSurfaces(ctx) {
  const doc = ctx?.deps?.document || globalThis.document;
  if (!doc) return;
  ctx.actions?.refreshKeeperCare?.();
  if (experimentalFeaturesEnabled(ctx) && !ctx.state.keeperCare?.status) ctx.actions?.enterKeeperCare?.();
  const enabled = experimentalFeaturesEnabled(ctx);
  const work = workStatus(ctx);
  const recoveryOnly = !enabled && (experimentalRecoveryAvailable(ctx) || work.recoveryOnly === true || work.active === true);
  const protectedRecoveryOnly = !enabled && (hasProtectedRecoveryPointer(ctx) || work.protectedRecoveryOnly === true);
  const selectiveRecoveryOnly = !enabled && (hasSelectiveRestoreRecoveryPointer(ctx) || work.selectiveRecoveryOnly === true);
  const owner = ctx?.state?.auth?.role === 'owner';
  const eligible = experimentalIdentityEligible(ctx);

  const card = doc.getElementById('experimental-features-section');
  if (card) card.hidden = !owner || isDemo(ctx);

  const backup = registeredSurface(doc, 'backupRestore');
  if (backup) {
    backup.hidden = !owner || isDemo(ctx) || (!enabled && !recoveryOnly);
    backup.dataset.experimentalState = recoveryOnly ? 'recovery-only' : (enabled ? 'on' : 'off');
    backup.classList.toggle('experimental-recovery-only', recoveryOnly);
    addRecoveryNotice(ctx, backup, owner && recoveryOnly,
      protectedRecoveryOnly && selectiveRecoveryOnly
        ? 'This recovery-only exception preserves access to already-started protected and staged restores. It does not reopen backup choices, keys, destinations, or new exports.'
        : protectedRecoveryOnly
          ? 'This recovery-only exception preserves access to an already-started protected restore. It does not reopen backup choices, keys, destinations, or new exports.'
          : selectiveRecoveryOnly
            ? 'This recovery-only exception preserves access to the already-staged archive so it can be finished, resumed, or cancelled. It does not allow a new upload or restore job.'
            : 'Experimental features were turned off elsewhere. Existing backup or destination work remains visible so it can finish or be reconciled safely; no new experimental work can start.');
    const regular = doc.getElementById('experimental-backup-regular-controls');
    if (regular) regular.hidden = false;
  }

  const keeperSettings = registeredSurface(doc, 'keeperAiSettings');
  const keeperSettingsRecovery = !enabled && work.keeperSettingsActive === true;
  if (keeperSettings) {
    keeperSettings.hidden = !owner || isDemo(ctx) || (!enabled && !keeperSettingsRecovery);
    keeperSettings.dataset.experimentalState = keeperSettingsRecovery ? 'recovery-only' : (enabled ? 'on' : 'off');
    addRecoveryNotice(ctx, keeperSettings, owner && keeperSettingsRecovery,
      'Experimental features were turned off elsewhere. The current Keeper AI setup action remains visible to finish; no new setup action can start.');
  }

  doc.querySelectorAll('.legacy-profile-export-section').forEach(section => {
    section.hidden = !owner || !enabled;
  });

  const keeperReview = registeredSurface(doc, 'keeperAiReports');
  const keeperActive = Boolean(work.keeperReviewActive);
  if (keeperReview) {
    const reviewRecovery = !enabled && keeperActive;
    keeperReview.hidden = !eligible || (!enabled && !reviewRecovery);
    keeperReview.dataset.experimentalState = reviewRecovery ? 'recovery-only' : (enabled ? 'on' : 'off');
    keeperReview.classList.toggle('experimental-recovery-only', reviewRecovery);
    if (reviewRecovery) {
      let notice = keeperReview.querySelector(':scope > [data-experimental-recovery-notice]');
      if (!notice) {
        notice = doc.createElement('p');
        notice.dataset.experimentalRecoveryNotice = '';
        notice.className = 'experimental-recovery-notice';
        notice.setAttribute('role', 'status');
        keeperReview.prepend(notice);
      }
      notice.textContent = 'Experimental features were turned off elsewhere. Outstanding requests can finish, and this review and your question are kept. Re-enable experiments before sending again.';
    } else keeperReview.querySelector(':scope > [data-experimental-recovery-notice]')?.remove();
  }
}

function renderGateControl(ctx) {
  const s = state(ctx);
  const input = node(ctx, '#experimental-features-enabled');
  const statusEl = node(ctx, '#experimental-features-status');
  const retry = node(ctx, '#experimental-features-retry');
  if (!input || !s) return;
  const loading = s.status === STATUS.UNKNOWN;
  const failed = s.status === STATUS.ERROR;
  input.checked = s.status === STATUS.ON && s.enabled === true;
  input.disabled = !isOwner(ctx) || loading || Boolean(s.request);
  input.setAttribute('aria-busy', String(Boolean(s.request)));
  input.setAttribute('aria-label', input.checked ? 'Turn off Experimental features' : 'Turn on Experimental features');
  if (statusEl) {
    statusEl.textContent = statusMessage(ctx, s.status, s.lastError);
    statusEl.dataset.state = s.status;
  }
  if (retry) {
    retry.hidden = !failed;
    retry.disabled = Boolean(s.request);
  }
  const section = node(ctx, '#experimental-features-section');
  section?.setAttribute('aria-busy', String(Boolean(s.request)));
}

function render(ctx) {
  renderGateControl(ctx);
  renderSurfaces(ctx);
  ctx?.actions?.syncExperimentalBackupAvailability?.(experimentalFeaturesEnabled(ctx));
}

async function decode(response) {
  if (!response?.ok) throw new Error('The experimental-features setting could not be read.');
  const payload = await response.json();
  if (!payload || typeof payload.enabled !== 'boolean') throw new Error('The experimental-features response was not understood.');
  return payload.enabled;
}

function canRequest(ctx) {
  return experimentalIdentityEligible(ctx);
}

async function read(ctx) {
  const s = makeState(ctx);
  const generation = ++s.generation;
  const requestIdentity = identityKey(ctx);
  s.request?.abort?.();
  const controller = new AbortController();
  s.request = controller;
  s.status = STATUS.UNKNOWN;
  s.enabled = false;
  s.lastError = '';
  render(ctx);
  if (!canRequest(ctx)) {
    if (generation === s.generation) {
      s.request = null;
      s.status = STATUS.OFF;
      render(ctx);
    }
    return false;
  }
  try {
    const fetchImpl = ctx.deps?.fetch || ctx.deps?.window?.fetch || globalThis.fetch;
    const response = await fetchImpl('/api/experimental-features', { cache: 'no-store', signal: controller.signal });
    const enabled = await decode(response);
    if (generation !== s.generation || controller.signal.aborted || requestIdentity !== identityKey(ctx)) return false;
    s.enabled = enabled;
    s.status = enabled ? STATUS.ON : STATUS.OFF;
    s.lastError = '';
    render(ctx);
    return enabled;
  } catch (error) {
    if (generation !== s.generation || controller.signal.aborted || requestIdentity !== identityKey(ctx)) return false;
    s.enabled = false;
    s.status = STATUS.ERROR;
    s.lastError = error?.name === 'AbortError'
      ? 'The experimental-features check was interrupted. Nothing experimental is shown. Retry when ready.'
      : 'The experimental-features setting could not be verified. Nothing experimental is shown. Retry when ready.';
    render(ctx);
    return false;
  } finally {
    if (s.request === controller) {
      s.request = null;
      renderGateControl(ctx);
    }
  }
}

async function write(ctx, enabled) {
  const s = makeState(ctx);
  if (!isOwner(ctx) || isDemo(ctx) || s.request) return false;
  if (!enabled) {
    const work = workStatus(ctx);
    if (work.active === true) {
      renderGateControl(ctx);
      const statusEl = node(ctx, '#experimental-features-status');
      if (statusEl) statusEl.textContent = work.message || 'Finish or cancel the active experimental work before turning this off. Nothing was changed.';
      return false;
    }
  }
  const generation = ++s.generation;
  const requestIdentity = identityKey(ctx);
  const controller = new AbortController();
  s.request = controller;
  renderGateControl(ctx);
  try {
    const fetchImpl = ctx.deps?.fetch || ctx.deps?.window?.fetch || globalThis.fetch;
    const response = await fetchImpl('/api/experimental-features', {
      method: 'PUT',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled }),
      signal: controller.signal
    });
    const next = await decode(response);
    if (generation !== s.generation || controller.signal.aborted || requestIdentity !== identityKey(ctx)) return false;
    s.enabled = next;
    s.status = next ? STATUS.ON : STATUS.OFF;
    s.lastError = '';
    render(ctx);
    return next;
  } catch {
    if (generation !== s.generation || controller.signal.aborted || requestIdentity !== identityKey(ctx)) return false;
    s.enabled = false;
    s.status = STATUS.ERROR;
    s.lastError = 'The experimental-features setting could not be saved. Nothing experimental is shown. Retry when ready.';
    render(ctx);
    return false;
  } finally {
    if (s.request === controller) {
      s.request = null;
      renderGateControl(ctx);
    }
  }
}

function bind(ctx, { signal } = {}) {
  const input = node(ctx, '#experimental-features-enabled');
  const retry = node(ctx, '#experimental-features-retry');
  if (!input || state(ctx)?.bound) return;
  const gateState = makeState(ctx);
  gateState.bound = true;
  const options = signal ? { signal } : undefined;
  input.addEventListener('change', () => void write(ctx, input.checked), options);
  retry?.addEventListener('click', () => void read(ctx), options);
  gateState.unsubscribeAuth?.();
  gateState.unsubscribeAuth = subscribeAuthState(() => { void syncExperimentalIdentity(ctx); }, { signal });
  const refresh = () => {
    if (document.visibilityState === 'hidden' || !canRequest(ctx)) return;
    void read(ctx);
  };
  ctx.deps?.window?.addEventListener('focus', refresh, options);
  ctx.deps?.window?.addEventListener('pageshow', refresh, options);
  ctx.deps?.document?.addEventListener('visibilitychange', refresh, options);
  signal?.addEventListener('abort', () => {
    const s = state(ctx);
    s?.request?.abort?.();
    s?.unsubscribeAuth?.();
    if (s) { s.bound = false; s.unsubscribeAuth = null; }
  }, { once: true });
  render(ctx);
}

export function syncExperimentalIdentity(ctx) {
  const s = makeState(ctx);
  const nextIdentity = identityKey(ctx);
  if (s.identityKey === nextIdentity) {
    render(ctx);
    return Promise.resolve(experimentalFeaturesEnabled(ctx));
  }
  ctx.actions?.invalidateKeeperCare?.();
  s.identityKey = nextIdentity;
  s.generation++;
  s.request?.abort?.();
  s.request = null;
  s.enabled = false;
  s.lastError = '';
  if (!experimentalIdentityEligible(ctx)) {
    ctx.actions?.invalidateKeeperReview?.({ reason: 'auth', refresh: false });
    ctx.actions?.invalidateKeeperSettings?.({ access: true });
    s.status = STATUS.OFF;
    render(ctx);
    return Promise.resolve(false);
  }
  s.status = STATUS.UNKNOWN;
  render(ctx);
  return read(ctx);
}

export async function initializeExperimentalFeatures(ctx, { signal } = {}) {
  const s = makeState(ctx);
  s.identityKey = identityKey(ctx);
  s.status = STATUS.UNKNOWN;
  s.enabled = false;
  s.lastError = '';
  bind(ctx, { signal });
  if (!experimentalIdentityEligible(ctx)) {
    s.status = STATUS.OFF;
    render(ctx);
    return false;
  }
  const enabled = await read(ctx);
  render(ctx);
  return enabled;
}
