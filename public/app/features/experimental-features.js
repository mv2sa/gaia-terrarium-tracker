import { acceptInitialAuth, readAuthState, subscribeAuthState } from './auth/role.js';
import {
  EXPERIMENTAL_STATE_KEY, experimentalFeatureEnabled, experimentalIdentityEligible, experimentalIdentityKey,
  experimentalRecoveryAuthorityVerified, experimentalLocalOwner, hasProtectedRecoveryPointer, hasSelectiveRestoreRecoveryPointer
} from '../core/experimental-access.js';
import { syncBuzz } from './buzz/index.js';
import { hasRestoreResult, preserveRestoreFocus, syncRestoreHelp } from './backup-restore/restore-notice.js';
import { syncLiveCameraAccess } from './overview/live-camera.js';
import { initializeSmartPlugSync, syncSmartPlugSync } from './settings/smart-plug-sync.js';
import { syncHardwareCardsSurface } from './settings/hardware-cards.js';
import { holdAccountScope, invalidateAccountScope, settleAccountReceipt } from './settings/account-workflow.js';

const SETTINGS_URL = '/api/experimental-features';
const ROWS = {
  keeper_ai: { id: 'experimental-keeper-ai', on: 'Shows Keeper AI setup, Reports review and care research where available.' },
  blue_whale: { id: 'experimental-blue-whale', on: 'Shows Backup & Restore, including protected export and recovery tools.' },
  monitoring_incidents: { id: 'experimental-monitoring-incidents', on: 'Shows the shared inbox and monitoring controls.' },
  smart_plug_sync: { id: 'experimental-smart-plug-sync', on: 'Shows plug registration and daily schedule linking for dedicated test bulbs.' },
  hardware_cards: { id: 'experimental-hardware-cards', on: 'Replaces legacy lighting, water, and fan tables with Dynamic Environmental Hardware Cards.' }
};
const LOCAL_OWNER_FLAGS = ['smart_plug_sync', 'monitoring_incidents'];
const OPTIONAL_FLAGS = ['smart_plug_sync', 'monitoring_incidents', 'hardware_cards'];
const RETIRED_FLAGS = new Set(['timelapse_buffer']);
const UNKNOWN = { keeper_ai: null, blue_whale: null };
const READ_ERROR = 'Couldn’t verify the saved setting. Reload to check.';
const WRITE_ERROR = 'Couldn’t confirm the change. Reload to check.';
const AUTHORITY_ERROR = 'Couldn’t verify the account or Demo Mode. Reload to check.';
const SCOPE_CHANGE = 'The account or Demo Mode changed in another page. Reload this page before using experimental features.';

function isOwner(ctx) {
  return ctx.state.auth?.role === 'owner' && experimentalIdentityEligible(ctx);
}

const state = ctx => ctx.state[EXPERIMENTAL_STATE_KEY];
const doc = ctx => ctx.deps?.document || globalThis.document;
const node = (ctx, id) => doc(ctx)?.getElementById(id);
const UPLOADS_UNAVAILABLE = 'New backups and uploads are unavailable.';

function addRecoveryNotice(section, message) {
  const notices = [...section.querySelectorAll('[data-experimental-recovery-notice]')];
  let notice = notices.shift();
  notices.forEach(duplicate => duplicate.remove());
  if (!message) { notice?.remove(); return; }
  if (!notice) {
    notice = section.ownerDocument.createElement('p');
    notice.dataset.experimentalRecoveryNotice = '';
    notice.className = 'experimental-recovery-notice';
    notice.setAttribute('role', 'status');
    (section.querySelector(':scope > .settings-section-content') || section).prepend(notice);
  }
  if (notice.textContent !== message) {
    notice.toggleAttribute('data-uploads-unavailable', message === UPLOADS_UNAVAILABLE);
    notice.hidden = message === UPLOADS_UNAVAILABLE && section.hasAttribute('data-restore-notice');
    notice.textContent = message;
  }
}

function paintSurface(section, eligible, enabled, recoveryMessage, result = false) {
  if (!section) return;
  const recovery = eligible && !enabled && Boolean(recoveryMessage || result);
  section.hidden = !eligible || (!enabled && !recovery);
  section.dataset.experimentalState = recovery ? 'recovery-only' : enabled ? 'on' : 'off';
  addRecoveryNotice(section, recovery ? recoveryMessage : '');
}

function backupRecoveryMessage(ctx, work) {
  const protectedJob = work?.protectedRecoveryOnly || hasProtectedRecoveryPointer(ctx);
  const stagedJob = work?.selectiveRecoveryOnly || hasSelectiveRestoreRecoveryPointer(ctx);
  if (protectedJob && stagedJob) return 'Protected and staged restores have separate status checks. New backups and uploads are unavailable.';
  if (protectedJob) return 'Check the protected restore panel for recovery options. New backups and uploads are unavailable.';
  if (stagedJob) return UPLOADS_UNAVAILABLE;
  return work?.active ? 'Current backup or destination work can finish or be checked. No new jobs can start while this setting is off or unverified.' : '';
}

function renderSurfaces(ctx, work) {
  const s = state(ctx);
  const owner = isOwner(ctx);
  const eligible = experimentalIdentityEligible(ctx);
  const keeper = experimentalFeatureEnabled(ctx, 'keeper_ai');
  const backup = experimentalFeatureEnabled(ctx, 'blue_whale');
  const card = node(ctx, 'experimental-features-section');
  if (card) card.hidden = !owner && !(s.scopeChanged && ctx.state.auth?.role === 'owner' && !ctx.state.demoModeActive);
  syncHardwareCardsSurface(ctx);
  syncSmartPlugSync(ctx);
  syncBuzz(ctx, { checking: Boolean(s.needsRefresh || (s.request && !s.request.feature)) });
  const backupRecovery = owner && !backup ? backupRecoveryMessage(ctx, work.blue_whale) : '';
  const section = node(ctx, 'data-protection-section');
  paintSurface(section, owner, backup, backupRecovery, hasRestoreResult(ctx));
  syncRestoreHelp(section, backup);
  paintSurface(node(ctx, 'keeper-ai-settings-section'), owner, keeper, work.keeper_ai?.settings
    ? 'Current Keeper AI setup work and edits are kept. No new setup action can start while this setting is off or unverified.' : '');
  paintSurface(node(ctx, 'keeper-review'), eligible, keeper, work.keeper_ai?.review
    ? 'Outstanding requests can finish, and this review and your question are kept. New requests are paused while this setting is off or unverified.' : '');
  ctx.actions?.syncExperimentalLegacyExport?.();
  const keeperState = keeper ? true : (s.features?.keeper_ai === false ? false : null);
  if (s.keeperAdmission !== keeperState) {
    s.keeperAdmission = keeperState;
    ctx.actions?.syncExperimentalKeeperAvailability?.(keeper);
    if (keeper && !ctx.state.keeperCare?.status) ctx.actions?.enterKeeperCare?.();
  }
  const backupAdmission = JSON.stringify([s.identity, backup, backupRecovery, experimentalRecoveryAuthorityVerified(ctx)]);
  if (s.backupAdmission !== backupAdmission) {
    s.backupAdmission = backupAdmission;
    ctx.actions?.syncExperimentalBackupAvailability?.(backup);
  }
}

function valueFor(s, feature) {
  if (OPTIONAL_FLAGS.includes(feature) && !Object.hasOwn(s.features, feature)) return s.features === UNKNOWN ? null : false;
  return s.features[feature];
}

function canSetFlag(ctx, feature) {
  return LOCAL_OWNER_FLAGS.includes(feature)
    ? experimentalLocalOwner(ctx) && experimentalRecoveryAuthorityVerified(ctx) && doc(ctx)?.visibilityState !== 'hidden'
    : isOwner(ctx);
}

function renderControls(ctx) {
  const s = state(ctx);
  for (const id of ['experimental-smart-plug-row', 'experimental-monitoring-incidents-row']) {
    const row = node(ctx, id);
    if (row) row.hidden = !experimentalLocalOwner(ctx);
  }
  for (const [feature, row] of Object.entries(ROWS)) {
    const input = node(ctx, `${row.id}-enabled`);
    if (!input) continue;
    const value = valueFor(s, feature);
    const error = s.errors[feature] || (OPTIONAL_FLAGS.includes(feature) && s.features === UNKNOWN ? s.errors.keeper_ai : null);
    const saving = s.request?.feature === feature;
    const checking = s.needsRefresh || (value === null && s.request && !s.request.feature);
    const status = node(ctx, `${row.id}-status`);
    const [feedbackState, message] = saving ? ['saving', 'Saving…'] : checking ? ['unknown', 'Checking saved setting…']
      : error ? [error.kind, error.message]
      : value === null ? ['unknown', 'Checking saved setting…']
      : value ? ['on', row.on] : ['off', ''];
    // Keep focus on the native switch during the save. Listeners also enforce aria-disabled.
    input.disabled = false;
    input.checked = value === true;
    input.setAttribute('aria-disabled', String(!canSetFlag(ctx, feature) || value === null || Boolean(s.request)));
    input.setAttribute('aria-busy', String(saving || Boolean(checking)));
    if (status) {
      status.dataset.state = feedbackState;
      // Take the empty Off status out of the layout, not out of the accessibility tree.
      status.classList.toggle('visually-hidden', feedbackState === 'off');
      if (status.textContent !== message) status.textContent = message;
    }
  }
}

function workStatus(ctx) {
  return ctx.deps?.experimentalWorkStatus?.() || {};
}

function render(ctx) {
  const section = node(ctx, 'data-protection-section');
  if (section?.dataset.experimentalState === 'recovery-only' && isOwner(ctx) && experimentalFeatureEnabled(ctx, 'blue_whale')) {
    preserveRestoreFocus(ctx, section);
  }
  renderControls(ctx);
  renderSurfaces(ctx, workStatus(ctx));
  renderAccountCheck(ctx);
}

function renderAccountCheck(ctx) {
  const s = state(ctx), panel = node(ctx, 'account-verification');
  if (!panel) return;
  const auth = ctx.state.auth;
  const checking = Boolean(s.recordProbe || s.suspended);
  const retry = node(ctx, 'btn-account-verification-retry');
  const focused = doc(ctx).activeElement === retry;
  panel.hidden = (!s.initialAccountMissing && (!auth?.enabled || !auth.authenticated || auth.role !== 'owner')) || ctx.state.demoModeActive ||
    !(checking || s.recordCheckRequired || s.scopeChanged);
  // A native disabled button loses keyboard focus. Keep this retry in place
  // while its read is pending; the click handler also checks the probe.
  retry.hidden = panel.hidden || (checking && retry.hidden) || Boolean(s.scopeChanged);
  retry.setAttribute('aria-disabled', String(checking));
  node(ctx, 'account-verification-status').textContent = panel.hidden ? '' : s.scopeChanged
    ? 'Your account or workspace changed. Reload this page.' : checking
      ? 'Checking your account and workspace…' : 'Couldn’t verify your account and workspace. Check your connection and try again.';
  if (focused && retry.hidden) {
    const section = node(ctx, 'account-management-section');
    const heading = section?.querySelector('.settings-section-toggle') || section?.querySelector('h3');
    if (heading && heading.tabIndex < 0) heading.tabIndex = -1;
    heading?.focus();
  }
}

async function decode(response) {
  if (!response?.ok) throw new Error('Experimental settings unavailable');
  const payload = await response.json();
  const features = payload?.features;
  if (!features || typeof features !== 'object' || Array.isArray(features)
      || Object.keys(payload).length !== 1
      || Object.keys(features).some(key => !Object.hasOwn(ROWS, key) && !RETIRED_FLAGS.has(key))
      || typeof features.keeper_ai !== 'boolean' || typeof features.blue_whale !== 'boolean'
      || [...OPTIONAL_FLAGS, ...RETIRED_FLAGS].some(key => Object.hasOwn(features, key) && features[key] !== null && typeof features[key] !== 'boolean')) {
    throw new Error('Invalid experimental settings');
  }
  return Object.fromEntries(Object.entries(features).filter(([key]) => !RETIRED_FLAGS.has(key)));
}

const SIGNED_OUT = Symbol('verified sign-out');

async function probeIdentity(ctx, fetchImpl, signal) {
  const auth = await readAuthState(fetchImpl, { signal });
  if (signal.aborted) throw new Error('Account check interrupted');
  if (auth.enabled && !auth.authenticated && ctx.state.auth?.authenticated) return SIGNED_OUT;
  // An account change is already conclusive. A delayed Demo read must not
  // extend the lifetime of the previous keeper's record editors.
  const account = experimentalIdentityKey({ state: { auth, demoModeActive: ctx.state.demoModeActive } });
  const first = state(ctx).initialAccountMissing;
  if (!first && account !== experimentalIdentityKey(ctx)) return account;
  let demoModeActive = false;
  if (auth.authenticated) {
    const response = await fetchImpl('/api/demo/status', { cache: 'no-store', signal });
    if (!response?.ok) throw new Error('Demo Mode status unavailable');
    const demo = await response.json();
    if (typeof demo?.provisioned !== 'boolean'
      || (demo.expired !== undefined && typeof demo.expired !== 'boolean')
      || (demo.oversized !== undefined && typeof demo.oversized !== 'boolean')) {
      throw new Error('Demo Mode status unverified');
    }
    demoModeActive = demo.provisioned && !demo.expired && !demo.oversized;
    // Demo-role accounts remain Demo-role when their workspace disappears.
    // Compare actual availability and the workspace generation independently.
    if (demoModeActive !== (ctx.state.demoModeActive === true)) return null;
    if (demoModeActive) {
      if (typeof demo.generation !== 'string' || !demo.generation.trim()) throw new Error('Demo generation unavailable');
      if (demo.generation !== ctx.state.demoWorkspaceGeneration || demo.terrariumId !== ctx.state.demoTerrariumId) return null;
    }
  }
  return first ? { auth, account } : experimentalIdentityKey({ state: { auth, demoModeActive } });
}

function closeKeeperScope(ctx, signedOut = false) {
  ctx.state.changedLiveCameras?.clear();
  syncLiveCameraAccess(ctx);
  ctx.deps?.stopLiveCameraFeeds?.();
  ctx.actions?.resetCameraLiveConfig?.();
  ctx.actions?.resetLiveMonitorModeSetting?.({ accessLost: true });
  if (state(ctx).scopeChanged) {
    invalidateAccountScope({ signedOut });
    const passkeys = node(ctx, 'passkeys-section');
    if (passkeys) passkeys.hidden = true;
    ctx.deps?.stopOverviewLivePoll?.();
  }
  ctx.actions?.invalidateEvidenceViews?.({ accessLost: state(ctx).scopeChanged === true });
  ctx.actions?.invalidateKeeperCare?.();
  ctx.actions?.invalidateKeeperReview?.({ reason: 'auth', refresh: false });
  ctx.actions?.invalidateKeeperSettings?.({ access: true });
  ctx.actions?.invalidateFleetBriefing?.();
}

function setReadError(s, message, kind = 'error') {
  const error = { message, kind };
  s.features = UNKNOWN;
  s.errors = { keeper_ai: error, blue_whale: error };
}

// Record authority can settle while a settings PUT is still pending. Only the
// latest visible check may release a hold; it never submits a record or setting.
function checkRecordIdentity(ctx) {
  const s = state(ctx);
  if (!s?.bound || s.suspended || s.scopeChanged || doc(ctx)?.visibilityState === 'hidden') return Promise.resolve(false);
  if (s.recordProbe) return s.recordProbe.result;
  const probe = { controller: new AbortController() };
  // A camera test begun before a fresh foreground check cannot authorize a
  // follow-up write, even if the same account has already been verified again.
  s.recordCheckGeneration = (s.recordCheckGeneration || 0) + 1;
  s.recordProbe = probe;
  s.recordCheckRequired = true;
  renderAccountCheck(ctx);
  syncLiveCameraAccess(ctx);
  const timer = setTimeout(() => probe.controller.abort(), 30000);
  const current = () => s.recordProbe === probe && s.bound && !s.suspended && !s.scopeChanged &&
    !probe.controller.signal.aborted && doc(ctx)?.visibilityState !== 'hidden' && s.identity === experimentalIdentityKey(ctx);
  const fetchImpl = ctx.deps?.fetch || ctx.deps?.window?.fetch || globalThis.fetch;
  probe.result = probeIdentity(ctx, fetchImpl, probe.controller.signal).then(verified => {
    if (!current()) return false;
    if (s.initialAccountMissing && verified?.auth) {
      // Publish only after both Local Auth and workspace checks succeeded.
      // Bind the gate first so subscribers cannot start a competing probe.
      s.identity = verified.account;
      s.initialAccountMissing = false;
      if (!acceptInitialAuth(verified.auth)) return false;
      verified = s.identity;
    }
    if (verified !== s.identity) {
      s.scopeChanged = true;
      setReadError(s, SCOPE_CHANGE, 'blocked');
      closeKeeperScope(ctx, verified === SIGNED_OUT);
      render(ctx);
      return false;
    }
    s.recordCheckRequired = false;
    return true;
  }).catch(() => false).finally(() => {
    clearTimeout(timer);
    if (s.recordProbe === probe) {
      s.recordProbe = null;
      if (s.recordCheckRequired && !s.scopeChanged) holdAccountScope();
      renderAccountCheck(ctx);
      syncLiveCameraAccess(ctx);
      if (!s.recordCheckRequired && !s.scopeChanged && !s.suspended) {
        if (!ctx.state.demoModeActive && node(ctx, 'tab-overview')?.classList.contains('active')) {
          void ctx.deps?.startLiveMonitorMode?.();
        }
        const reconciled = settleAccountReceipt();
        if (node(ctx, 'tab-settings')?.classList.contains('active')) {
          if (!reconciled) void ctx.actions?.loadAccountRoster?.();
          void ctx.actions?.loadPasskeyCapability?.();
        }
      }
    }
  });
  return probe.result;
}

export async function recheckRecordAccount(ctx) {
  const s = state(ctx);
  if (!s?.bound || !s.recordCheckRequired || s.recordPrompt || s.recordProbe || s.scopeChanged || s.suspended) return;
  const prompt = new AbortController();
  s.recordPrompt = prompt;
  try {
    const confirmed = await ctx.deps.showConfirmDialog({
      title: 'Check your account before saving?', signal: prompt.signal,
      message: 'Gaia couldn’t verify your account or workspace. Rechecking keeps your draft if they still match. You’ll need to save separately.',
      confirmLabel: 'Recheck account', cancelLabel: 'Keep editing'
    });
    if (!confirmed || prompt.signal.aborted) return;
    ctx.actions.showToast('Checking your account. Please wait before saving.', 'info');
    const verified = await checkRecordIdentity(ctx);
    if (prompt.signal.aborted || s.scopeChanged) return;
    if (verified) ctx.actions.showToast('Account verified. Save when you’re ready.', 'success');
    else ctx.actions.showToast('Couldn’t verify your account. Your draft is kept. Try again when connected.', 'error');
  } finally {
    if (s.recordPrompt === prompt) s.recordPrompt = null;
  }
}

async function requestDecision(ctx, feature, enabled, returnCheck) {
  const s = state(ctx);
  if (!s?.bound || s.suspended || s.scopeChanged || s.identity !== experimentalIdentityKey(ctx)) return;
  if (s.request) {
    // Keep an already-dispatched save in its slot, but close both admissions now.
    if (!feature && s.request.feature && !s.needsRefresh) {
      s.needsRefresh = true;
      s.authorityVerified = false;
      render(ctx);
    }
    return;
  }
  if (feature && !experimentalIdentityEligible(ctx)) return;
  const controller = new AbortController();
  const request = { controller, feature };
  const generation = s.identityGeneration;
  s.request = request;
  const ownsSlot = () => s.request === request && !controller.signal.aborted;
  const current = () => ownsSlot() && !s.suspended && generation === s.identityGeneration && s.identity === experimentalIdentityKey(ctx);
  if (!feature) {
    s.features = UNKNOWN;
    s.authorityVerified = false;
    render(ctx);
  } else if (LOCAL_OWNER_FLAGS.includes(feature)) render(ctx);
  else renderControls(ctx);
  let errorCopy = AUTHORITY_ERROR;
  try {
    const fetchImpl = ctx.deps?.fetch || ctx.deps?.window?.fetch || globalThis.fetch;
    const options = { cache: 'no-store', signal: controller.signal };
    if (!feature) {
      const verified = await (returnCheck || checkRecordIdentity(ctx));
      if (!current() || s.scopeChanged) return;
      if (!verified) throw new Error(AUTHORITY_ERROR);
      if (!experimentalIdentityEligible(ctx)) return;
      s.authorityVerified = true;
      renderSurfaces(ctx, workStatus(ctx));
    }
    errorCopy = READ_ERROR;
    if (feature) Object.assign(options, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ feature, enabled }) });
    const response = await fetchImpl(SETTINGS_URL, options);
    if ((feature === 'smart_plug_sync' || feature === 'hardware_cards') && !enabled && response?.status === 409) {
      const { code } = (await response.json().catch(() => null)) || {};
      if (current() && !s.needsRefresh) {
        const activeMessage = feature === 'hardware_cards'
          ? 'Stop Smart Plug Sync on all linked hardware cards first. This setting stays on until each plug confirms the stop.'
          : 'Stop all linked schedules first. This setting stays on until each plug confirms the stop.';
        s.errors[feature] = { kind: 'blocked', message: code === 'SMART_PLUG_SYNC_ACTIVE'
          ? activeMessage
          : 'Smart Plug Sync is busy. Check the plug status and try again.' };
      }
      return;
    }
    const features = await decode(response);
    if (!current() || s.needsRefresh) return;
    if (feature && valueFor({ features }, feature) !== enabled) throw new Error('Save not confirmed');
    s.features = features;
    s.errors = Object.fromEntries(OPTIONAL_FLAGS.filter(key => features[key] === null)
      .map(key => [key, { message: READ_ERROR, kind: 'error' }]));
  } catch {
    if (!current() || s.needsRefresh) return;
    if (feature) {
      s.features = { ...s.features, [feature]: null };
      s.errors[feature] = { message: WRITE_ERROR, kind: 'error' };
    } else {
      setReadError(s, errorCopy);
    }
  } finally {
    if (ownsSlot()) {
      const canPaint = current();
      s.request = null;
      // A held PUT can finish while cached, but no decisions or new reads belong here.
      if (!s.suspended && s.needsRefresh) {
        s.needsRefresh = false;
        // The new GET closes the flags synchronously before any completed PUT paint.
        if (doc(ctx)?.visibilityState !== 'hidden') await requestDecision(ctx, undefined, undefined, request.returnCheck);
      } else if (canPaint) render(ctx);
    }
  }
}

function write(ctx, feature, enabled) {
  const s = state(ctx);
  const value = valueFor(s, feature);
  if (!canSetFlag(ctx, feature) || s.request || typeof value !== 'boolean' || value === enabled) {
    renderControls(ctx);
    return;
  }
  const work = !enabled && workStatus(ctx)[feature];
  if (work?.active || work?.legacyActive) {
    s.errors[feature] = { message: work.message, kind: 'blocked' };
    renderControls(ctx);
    return;
  }
  void requestDecision(ctx, feature, enabled);
}

function detachRead(s) {
  s.recordPrompt?.abort();
  s.recordPrompt = null;
  s.recordProbe?.controller.abort();
  s.recordProbe = null;
  if (s.request) s.request.returnCheck = null;
  if (!s.request || s.request.feature) return;
  const request = s.request;
  s.request = null;
  request.controller.abort();
}

export function syncExperimentalIdentity(ctx) {
  const s = state(ctx);
  if (!s?.bound) return;
  const next = experimentalIdentityKey(ctx);
  if (s.identity === next && s.workspaceGeneration === ctx.state.demoWorkspaceGeneration &&
      s.demoActive === Boolean(ctx.state.demoModeActive)) { render(ctx); return; }
  if (s.scopeChanged) return;
  s.identityGeneration++;
  detachRead(s);
  Object.assign(s, { identity: next, workspaceGeneration: ctx.state.demoWorkspaceGeneration, demoActive: Boolean(ctx.state.demoModeActive),
    features: UNKNOWN, errors: {}, authorityVerified: false });
  closeKeeperScope(ctx);
  render(ctx);
  if (experimentalIdentityEligible(ctx)) return requestDecision(ctx);
}

export function initializeExperimentalFeatures(ctx, { signal } = {}) {
  if (signal?.aborted || state(ctx)?.bound) return;
  // The legacy display fallback after a failed boot read is not an account.
  // Comparing it to a second read could retire the registry while it is loading.
  const missingAccount = ctx.state.authStatusAvailable === false;
  const s = ctx.state[EXPERIMENTAL_STATE_KEY] = {
    bound: true, initialAccountMissing: missingAccount, request: null, features: UNKNOWN, errors: {}, identity: experimentalIdentityKey(ctx), identityGeneration: 0,
    authorityVerified: false, suspended: false, workspaceGeneration: ctx.state.demoWorkspaceGeneration,
    demoActive: Boolean(ctx.state.demoModeActive), recordCheckRequired: missingAccount || doc(ctx)?.visibilityState === 'hidden'
  };
  const options = signal ? { signal } : undefined;
  for (const [feature, row] of Object.entries(ROWS)) {
    const input = node(ctx, `${row.id}-enabled`);
    input?.addEventListener('click', event => { if (input.getAttribute('aria-disabled') === 'true') event.preventDefault(); }, options);
    input?.addEventListener('change', () => write(ctx, feature, input.checked), options);
  }
  subscribeAuthState(() => { void syncExperimentalIdentity(ctx); }, { signal });
  let returning = false;
  const refresh = event => {
    if (s.suspended || s.scopeChanged) return;
    const passkeys = node(ctx, 'passkeys-section');
    if (passkeys) passkeys.hidden = true;
    holdAccountScope({ focus: event?.type === 'focus' && doc(ctx)?.visibilityState !== 'hidden' });
    if (doc(ctx)?.visibilityState === 'hidden') {
      returning = false;
      s.recordCheckRequired = true;
      s.authorityVerified = false;
      detachRead(s);
      if (s.request?.feature) s.needsRefresh = true;
      syncBuzz(ctx, { checking: true });
      return;
    }
    if (returning) return;
    // Coalesce notifications from the same return, never two different visits.
    // A previous GET can still be waiting on either identity or feature settings.
    returning = true;
    queueMicrotask(() => { returning = false; });
    s.recordCheckRequired = true;
    detachRead(s);
    if (s.request?.feature) s.request.returnCheck = checkRecordIdentity(ctx);
    void requestDecision(ctx);
  };
  ctx.deps?.window?.addEventListener('focus', refresh, options);
  node(ctx, 'btn-account-verification-retry')?.addEventListener('click', event => {
    if (event.currentTarget.getAttribute('aria-disabled') !== 'true' && s.recordCheckRequired && !s.recordProbe) refresh();
  }, options);
  node(ctx, 'btn-overview-camera-recheck')?.addEventListener('click', () => {
    if (s.recordCheckRequired && !s.recordProbe) refresh();
  }, options);
  ctx.deps?.window?.addEventListener('pagehide', event => {
    if (!event.persisted || s.suspended) return;
    holdAccountScope();
    s.identityGeneration++;
    returning = false;
    Object.assign(s, { suspended: true, features: UNKNOWN, authorityVerified: false, needsRefresh: false, recordCheckRequired: true });
    detachRead(s);
    render(ctx);
  }, options);
  ctx.deps?.window?.addEventListener('pageshow', event => {
    if (!event.persisted && missingAccount) return;
    if (!s.suspended) { refresh(); return; }
    if (!event.persisted) return;
    s.suspended = false;
    refresh();
  }, options);
  doc(ctx)?.addEventListener('visibilitychange', refresh, options);
  initializeSmartPlugSync(ctx, { signal });
  signal?.addEventListener('abort', () => {
    detachRead(s);
    s.request?.controller.abort();
    Object.assign(s, { bound: false, request: null, features: UNKNOWN, authorityVerified: false });
    render(ctx);
  }, { once: true });
  if (missingAccount) setReadError(s, AUTHORITY_ERROR);
  render(ctx);
  if (!missingAccount) return requestDecision(ctx);
}
