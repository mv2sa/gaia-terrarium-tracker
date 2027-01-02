/* v8 ignore start -- Backup/restore and demo-mode DOM orchestration extracted from public/app.js; covered by smoke and app integration tests. */
import {
  formatBackupExportJobSummary as formatBackupExportJobSummaryViewModel,
  formatBytes,
  formatRestorePreviewSummary as formatRestorePreviewSummaryViewModel,
} from '../data-protection.js';
import { currentRole } from '../auth/role.js';
import { invalidateAccountScope } from '../settings/account-workflow.js';
import { clearCarePreview, requestRestoreArchive } from './care-preview.js';
import { blockingReasons, registerUnloadGuard } from '../../core/unload-guard.js';
import { showStatusToast } from '../../core/ui-primitives.js';
import { recordEditorBlocksNavigation } from '../evidence/paging.js';
import { captureRecordActor, recordWriteReady } from '../evidence/record-actor.js';
import { changeDemoSession, holdWorkspaceForReload } from './demo-transition.js';
import { isOnboardingDirty, ONBOARDING_FIELD_IDS } from '../core/onboarding.js';
import { prepareFieldDraftCommit } from '../../core/field-drafts.js';
import { createSelectiveExportController } from './selective-export.js';
import { fetchVerifiedArchive } from './download-verification.js';
import { awaitingInitialTerrarium, createStagedRestoreController, detachedRestoreHold, PAUSE_FALLBACK, releaseDetachedRestore } from './staged-restore.js';
import { canReconnectRestore, isSameRestoreArchive, readRestorePointer } from './restore-session.js';
import { createBackupKeyOwnerWorkflow } from './owner-workflow.js';
import { createBackupDestinationsController } from './destinations.js';
import { experimentalFeatureEnabled, experimentalIdentityEligible, experimentalIdentityKey, experimentalRecoveryAuthorityVerified, hasProtectedRecoveryPointer, hasSelectiveRestoreRecoveryPointer } from '../../core/experimental-access.js';
let activeCtx = null;
let selectiveExport;
let stagedRestore;
let backupKeyWorkflow;
let backupDestinations;
let activeExperimentalSignal = null;
let backupControlsBound = false;
const dataProtectionBindings = new WeakMap();
let protectedRestoreFeaturePromise;
let protectedRestoreFeature;
let mediaMergeFeaturePromise;
let mediaMergeView;
let backupHealthFeaturePromise;
let backupHealth;
let retention, retentionImport;
function protectionBusy() {
  return Boolean(state().dataProtectionBusy || state().retentionWriteBusy || retention?.active());
}

function syncRetention() {
  const ctx = activeCtx;
  const signal = activeExperimentalSignal;
  if (retention) return retention.sync();
  const root = doc()?.getElementById('backup-retention');
  if (!root || signal?.aborted || !experimentalAllowed() || !experimentalRecoveryAuthorityVerified(ctx)
      || !state().auth?.enabled || !state().auth?.userId || state().restoredReadOnly !== false
      || !state().backupAvailabilityKnown) return;
  retentionImport ||= import('./retention-view.js');
  void retentionImport.then(feature => {
    if (retention || signal?.aborted || ctx !== activeCtx || !experimentalAllowed()) return;
    const controller = feature.createRetentionController(ctx, {
      root, document: doc(), window: ctx.deps.window || window, fetch: (...args) => fetch(...args),
      currentRole: experimentalRole, showConfirmDialog,
      syncBackupControls: () => {
        if (ctx !== activeCtx) return;
        selectiveExport?.sync();
        stagedRestore?.sync();
        backupDestinations?.sync();
        backupKeyWorkflow?.sync();
      },
      conflictingWork: () => Boolean(ctx.state.dataProtectionBusy || stagedRestore?.active() || stagedRestore?.model.busy
        || protectedRestoreFeature?.hasActiveProtectedRestoreJob() || backupDestinations?.model.busy
        || backupDestinations?.model.cancelBusy || backupDestinations?.hasUnresolvedAttempt() || backupKeyWorkflow?.active
        || hasProtectedRecoveryPointer(ctx) || hasSelectiveRestoreRecoveryPointer(ctx)
        || backupDestinations?.model.requestBinding || selectiveExport?.model.operation),
      refreshHealth: () => { backupHealth?.reset(); backupHealth?.sync(); }
    });
    retention = controller;
    controller.bind({ signal });
    signal?.addEventListener('abort', () => { if (retention === controller) retention = null; }, { once: true });
  }, () => {
    retentionImport = null;
    if (!signal?.aborted && ctx === activeCtx && experimentalAllowed()) showToast('Reload to open retention controls.', 'error');
  });
}
function loadProtectedRestoreFeature() {
  protectedRestoreFeaturePromise ||= import('./protected-restore.js').then(feature => {
    protectedRestoreFeature = feature;
    return feature;
  });
  return protectedRestoreFeaturePromise;
}
function loadMediaMergeFeature() {
  mediaMergeFeaturePromise ||= import('./media-merge-view.js');
  return mediaMergeFeaturePromise;
}
function loadBackupHealthFeature() {
  backupHealthFeaturePromise ||= import('./health-dashboard.js');
  return backupHealthFeaturePromise;
}

function retryProtectedRestoreRecovery(current, signal, context = activeCtx) {
  if (!current() || !experimentalRecoveryAuthorityVerified(context) || !hasProtectedRecoveryPointer(context)) return;
  void loadProtectedRestoreFeature().then(feature => {
    if (!current() || activeCtx !== context || !experimentalRecoveryAuthorityVerified(context)) return;
    feature.init(context);
    return feature.rehydrateProtectedRestoreJob({ signal, current });
  });
}

// Shared with the file-input change guard below (`setupDataProtectionControls()`) -- one message,
// one literal, for the one underlying reason a v1 restore action is ever refused: an active
// protected-restore job already owns the durable upload-once staging slot and, once past
// `previewed`, the single global apply/rollback lock too.
const PROTECTED_RESTORE_JOB_ACTIVE_MESSAGE = 'Resume or abort the active protected restore first.';
const RESTORE_ARCHIVE_FALLBACK_FILENAME = 'terrarium-tracker-backup.zip';

// Shared guard for both v1 restore actions (Dry Run and legacy Apply Restore): starting a v1
// restore while a protected-restore job is active (previewed, applying, interrupted, or aborting --
// see `hasActiveProtectedRestoreJob()` in `protected-restore.js`, the same single source of truth
// the file-input change guard below already uses) would attempt a second concurrent upload/apply
// against that same job -- including when the keeper never changed the file input at all and it
// still holds the original protected-archive selection. Neither Dry Run nor legacy Apply may
// proceed in that case: no restore request is made, and the active job/pointer/panel are left
// completely untouched.
//
// Deliberately synchronous (never awaits `loadProtectedRestoreFeature()` itself): the protected-
// restore feature module is only ever dynamically imported once something could actually make a
// job active -- the initial protected-archive detection catch path below, or the one-time reload-
// rehydration call in `setupDataProtectionControls()` -- so if it has not loaded yet, no protected
// job can possibly be active yet either, and Dry Run/Apply's own synchronous "uploading..." status
// text must not be delayed by an otherwise-pointless await on every ordinary v1 restore click.
function blockedByActiveProtectedRestoreJob() {
  if (!protectedRestoreFeature?.hasActiveProtectedRestoreJob()) return false;
  showToast(PROTECTED_RESTORE_JOB_ACTIVE_MESSAGE, 'error');
  return true;
}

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

function state() { return activeCtx?.state || {}; }

const experimentalRole = () => experimentalIdentityEligible(activeCtx) ? currentRole() : null;

function experimentalAllowed() {
  return experimentalRole() === 'owner' && experimentalFeatureEnabled(activeCtx, 'blue_whale');
}

function hasStagedRecovery(ctx) {
  const pause = detachedRestoreHold(doc())?.pausedArchive || stagedRestore?.model.pausedArchive;
  return hasSelectiveRestoreRecoveryPointer(ctx) || Boolean((pause && !pause.workspaceStatus) || stagedRestore?.active());
}

export function experimentalBackupWorkStatus() {
  const protectedRecoveryActive = Boolean(protectedRestoreFeature?.hasActiveProtectedRestoreJob?.())
    || hasProtectedRecoveryPointer(activeCtx);
  const selectiveRecoveryActive = hasStagedRecovery(activeCtx);
  const selectiveModel = selectiveExport?.model;
  const stagedModel = stagedRestore?.model;
  const destinationModel = backupDestinations?.model;
  const active = protectionBusy()
    || Boolean(selectiveModel?.operation)
    || Boolean(stagedModel?.busy)
    || Boolean(stagedRestore?.active?.())
    || Boolean(backupKeyWorkflow?.active)
    || Boolean(destinationModel?.busy || destinationModel?.cancelBusy || destinationModel?.requestBinding)
    || protectedRecoveryActive || selectiveRecoveryActive;
  return {
    active,
    protectedRecoveryOnly: protectedRecoveryActive,
    selectiveRecoveryOnly: selectiveRecoveryActive,
    message: 'Finish or cancel the current backup, restore, retention, key, destination or protected export work before turning this off. Nothing was changed.'
  };
}

export function syncExperimentalBackupAvailability(enabled = experimentalAllowed()) {
  if (!activeCtx || !backupControlsBound) return;
  if (reconcileDetachedHold(activeExperimentalSignal)) return;
  const owner = currentRole() === 'owner' && experimentalIdentityEligible(activeCtx);
  const recoveryOnly = owner && experimentalRecoveryAuthorityVerified(activeCtx) && !enabled
    && (hasProtectedRecoveryPointer(activeCtx) || hasStagedRecovery(activeCtx));
  if (owner && (enabled || recoveryOnly)) {
    setupDataProtectionControls({ signal: activeExperimentalSignal, recoveryOnly });
  }
  backupKeyWorkflow?.sync();
  backupDestinations?.sync();
  backupHealth?.sync();
  syncRetention();
  selectiveExport?.sync();
  stagedRestore?.sync();
}
function doc() { return dep('document') || (typeof document !== 'undefined' ? document : null); }
function closeOnboarding(...args) { return call('closeOnboarding', ...args); }
function fetchTerrariums(...args) { return call('fetchTerrariums', ...args); }
function applyTerrariumSettings(...args) { return call('applyTerrariumSettings', ...args); }
function fetchConfig(...args) { return call('fetchConfig', ...args); }
function fetchData(...args) { return call('fetchData', ...args); }
function loadOnboardingChecklist(...args) { return call('loadOnboardingChecklist', ...args); }
function syncStateToUrl(...args) { return call('syncStateToUrl', ...args); }
function getActiveTabId(...args) { return call('getActiveTabId', ...args); }
function showToast(...args) { return call('showToast', ...args); }
function toastPort() { return dep('showToast') || action('showToast') || showToast; }
function setOnboardingError(...args) { return call('setOnboardingError', ...args); }
function populateSwitcher(...args) { return call('populateSwitcher', ...args); }
function openOnboarding(...args) { return call('openOnboarding', ...args); }
function setSelectedDateAndSync(...args) { return call('setSelectedDateAndSync', ...args); }
function switchTab(...args) { return call('switchTab', ...args); }
function readJsonResponse(...args) { return call('readJsonResponse', ...args); }
function showConfirmDialog(...args) { return call('showConfirmDialog', ...args); }
function anySettingsFormDirty(...args) { return call('anySettingsFormDirty', ...args); }
function confirmDiscardSettingsChanges(...args) { return call('confirmDiscardSettingsChanges', ...args); }
function loadTrends(...args) { return call('loadTrends', ...args); }
function refreshSettingsFormsForTerrarium(...args) { return call('refreshSettingsFormsForTerrarium', ...args); }
function loadBaseline(...args) { return call('loadBaseline', ...args); }
function loadSensorAssignment(...args) { return call('loadSensorAssignment', ...args); }
function loadSetupValidation(...args) { return call('loadSetupValidation', ...args); }
function checkRenderStatus(...args) { return call('checkRenderStatus', ...args); }
function invalidateSettingsForms(...args) { return call('invalidateSettingsForms', ...args); }

const DEMO_GLOBAL_SURFACES = Object.freeze([
  {
    liveIds: ['diagnostics-live-actions', 'diagnostics-live-content'],
    unavailableId: 'diagnostics-demo-unavailable'
  },
  {
    liveIds: ['data-protection-live-controls'],
    unavailableId: 'data-protection-demo-unavailable'
  },
  {
    liveIds: ['support-diagnostics-live-controls'],
    unavailableId: 'support-diagnostics-demo-unavailable'
  },
  {
    liveIds: ['manage-terrariums-live-controls'],
    unavailableId: 'manage-terrariums-demo-unavailable'
  },
  {
    liveIds: ['passkeys-live-controls'],
    unavailableId: 'passkeys-demo-unavailable'
  }
]);

function setDemoGlobalSurfaceAvailability(active) {
  const documentRef = doc();
  if (!documentRef) return;
  const help = documentRef.getElementById('setup-validation-demo');
  if (help) help.hidden = !active;
  documentRef.querySelectorAll('#setup-validation-body, .setup-validation-controls, #terrarium-branding-form').forEach(el => { el.hidden = active; });
  for (const surface of DEMO_GLOBAL_SURFACES) {
    for (const liveId of surface.liveIds) {
      const live = documentRef.getElementById(liveId);
      if (live) live.hidden = active;
    }
    const unavailable = documentRef.getElementById(surface.unavailableId);
    if (unavailable) unavailable.hidden = !active;
  }
}

function setDemoModeRibbon(active, availabilityKnown = true, generation = null) {
  if (active || !availabilityKnown) invalidateAccountScope();
  state().demoModeActive = active === true;
  state().demoWorkspaceGeneration = active && typeof generation === 'string' && generation.trim() ? generation : null;
  state().backupAvailabilityKnown = availabilityKnown;
  call('syncExperimentalIdentity');
  const ribbon = doc().getElementById('demo-mode-ribbon');
  if (ribbon) ribbon.hidden = !state().demoModeActive;
  setDemoGlobalSurfaceAvailability(state().demoModeActive);
  selectiveExport?.reset();
  stagedRestore?.suspend();
  backupKeyWorkflow?.reset();
  backupDestinations?.reset();
  backupHealth?.reset();
  mediaMergeView?.reset();
  retention?.reset();
  syncRetention();
  selectiveExport?.sync();
  stagedRestore?.sync();
  backupKeyWorkflow?.sync();
  backupDestinations?.sync();
  backupHealth?.sync();
  if (!active && availabilityKnown) recoverStagedRestore(activeExperimentalSignal);
  // Owner-only change-review validation (issue #388) must never fetch or display live replay
  // state in Demo Mode. Entering Demo: its own availability check hides/resets the card, stops
  // polling, and invalidates any outstanding request. Exiting Demo: this resyncs it for a real
  // Owner session already on the Setup & Hardware subpage instead of leaving it blank until the
  // next unrelated navigation.
}

const DEMO_SIGN_IN_REQUIRED = 'Enable Local Auth and sign in to use the demo.';

function setDemoLauncherAvailability(available) {
  const documentRef = doc();
  const button = documentRef?.getElementById('btn-start-demo-mode');
  if (!button) return;
  const status = documentRef.getElementById('demo-launcher-status');
  button.disabled = !available;
  button.dataset.demoLauncherAvailable = available ? 'true' : 'false';
  button.setAttribute('aria-describedby', 'demo-launcher-status');
  button.removeAttribute('title');
  if (status) {
    status.hidden = available;
    status.textContent = available ? '' : DEMO_SIGN_IN_REQUIRED;
  }
  if (available) {
    button.removeAttribute('aria-disabled');
  } else {
    button.setAttribute('aria-disabled', 'true');
  }
}

function invalidateDemoTransitionState() {
  call('stopLiveCameraFeeds');
  call('invalidateEvidenceViews');
  const current = state();
  current.terrariumsRegistry = [];
  current.defaultTerrarium = null;
  current.configCacheByTerrarium?.clear();
  call('populateSwitcher', null);
  Object.values(current.trendCharts || {}).forEach(chart => chart?.destroy?.());
  Object.assign(current, {
    currentConfig: null,
    currentConfigTerrarium: null,
    currentBaseline: null,
    baselineFormTerrarium: null,
    currentObservations: [],
    currentTrendBuckets: [],
    currentEnvironmentEvents: null,
    currentUploads: [],
    currentCaretakerNote: null,
    caretakerDrafts: new Map(),
    caretakerNoteGeneration: (current.caretakerNoteGeneration || 0) + 1,
    caretakerNoteReady: false,
    lastSensorScanByChannel: {},
    trendCharts: {},
    hasExistingNote: false
  });
  const noteInput = doc().getElementById('txt-caretaker-note');
  if (noteInput) { noteInput.value = ''; delete noteInput.dataset.noteScope; delete noteInput.dataset.noteDirty; }
  invalidateSettingsForms({ resetOverviewReading: true });
}

async function refreshDemoDashboard() {
  const current = captureRecordActor(activeCtx);
  const epoch = state().evidenceEpoch;
  const valid = () => current() && epoch === state().evidenceEpoch;
  applyTerrariumSettings();
  await fetchConfig();
  if (!valid()) return false;
  await Promise.all([fetchData(), loadOnboardingChecklist()]);
  if (!valid()) return false;
  const activeTab = getActiveTabId();
  if (activeTab === 'tab-trends') {
    await loadTrends();
  }
  if (activeTab === 'tab-settings') {
    await Promise.all([!state().demoModeActive && loadSetupValidation(), loadBaseline(), loadSensorAssignment(),
      call('loadOverviewReading'), call('loadCameraLiveConfig'), call('loadLiveMonitorModeSetting'), checkRenderStatus()]);
  }
  return valid();
}

async function requireAuthenticatedDemoSession() {
  const authResp = await fetch('/api/auth/status');
  const auth = authResp.ok ? await authResp.json() : {};
  if (auth.enabled !== true || auth.authenticated !== true) {
    throw new Error(DEMO_SIGN_IN_REQUIRED);
  }
  if (state().auth?.userId && state().auth.userId !== auth.user?.id) throw new Error('Your account changed. Reload before entering Demo.');
}

export async function refreshDemoModeRibbon(authStatus = null) {
  const source = state();
  if (source.demoTransition) return;
  const request = source.demoStatusRead = (source.demoStatusRead || 0) + 1;
  const current = () => state() === source && source.demoStatusRead === request && !source.demoTransition;
  try {
    let auth = authStatus;
    if (!auth) {
      const authResp = await fetch('/api/auth/status');
      if (!authResp.ok) throw new Error('auth status unavailable');
      auth = await authResp.json();
    }
    if (!current()) return;
    if (auth.enabled !== true || auth.authenticated !== true) {
      setDemoLauncherAvailability(false);
      state().inactiveDemoGeneration = null;
      state().demoTerrariumId = null;
      invalidateDemoTransitionState();
      setDemoModeRibbon(false);
      return;
    }
    setDemoLauncherAvailability(true);
    const resp = await fetch('/api/demo/status');
    if (!resp.ok) throw new Error('status unavailable');
    const data = await resp.json();
    if (!current()) return;
    const active = data.provisioned === true && data.expired !== true && data.oversized !== true;
    state().inactiveDemoGeneration = data.provisioned === true && !active ? data.generation : null;
    state().demoTerrariumId = active ? data.terrariumId : null;
    if (!active) invalidateDemoTransitionState();
    setDemoModeRibbon(active, true, data.generation);
  } catch (_) {
    if (!current()) return;
    setDemoLauncherAvailability(false);
    state().inactiveDemoGeneration = null;
    state().demoTerrariumId = null;
    invalidateDemoTransitionState();
    setDemoModeRibbon(false, false);
  }
}

export function demoAssetImageUrl(imageRef = '') {
  const prefix = 'demo://assets/';
  if (!String(imageRef).startsWith(prefix)) return '';
  const assetId = String(imageRef).slice(prefix.length);
  return `/api/images/timelapse/demo-asset/${encodeURIComponent(assetId)}`;
}

function workspaceBusy() {
  return experimentalBackupWorkStatus().active || dep('experimentalWorkStatus')?.()?.blue_whale?.legacyActive ||
    call('hasPendingSettingsWrite') || doc().querySelector('#terrarium-branding-form[data-saving]');
}

async function confirmWorkspaceChange(reason) {
  if (recordEditorBlocksNavigation(activeCtx)) return false;
  if (workspaceBusy()) {
    showToast('Wait for the current operation to finish before changing workspaces.', 'info');
    return false;
  }
  if (doc().getElementById('onboarding-overlay')?.hidden === false) {
    const fields = ONBOARDING_FIELD_IDS.map(id => {
      const field = doc().getElementById(id);
      return [id, field?.type === 'checkbox' ? field.checked : field?.value];
    });
    if (isOnboardingDirty(Object.fromEntries(fields)) && !await showConfirmDialog({ title: 'Discard terrarium setup?',
      message: 'Entering Demo clears this unfinished setup.', confirmLabel: 'Discard setup', cancelLabel: 'Keep editing', variant: 'danger' })) return false;
  }
  if (anySettingsFormDirty() && !await confirmDiscardSettingsChanges({ reason, resetOnConfirm: false })) return false;
  if (!blockingReasons().includes('caretaker-note')) return true;
  return showConfirmDialog({ title: 'Discard unsaved caretaker notes?',
    message: 'Changing workspaces clears all unsaved day notes and their retry details. An unconfirmed note may already be saved.',
    confirmLabel: 'Discard notes', cancelLabel: 'Keep notes', variant: 'danger' });
}

// One workspace mutation can own the shell at a time. Keep the outgoing editors
// intact until acknowledgement, and reject older replies after account changes.
async function changeWorkspace(reason, change) {
  const source = state();
  if (source.demoTransition || !recordWriteReady(activeCtx)) return;
  const actor = captureRecordActor(activeCtx);
  const epoch = source.evidenceEpoch;
  const current = () => state() === source && actor() && epoch === source.evidenceEpoch;
  source.demoTransition = true;
  source.demoStatusRead = (source.demoStatusRead || 0) + 1;
  const held = [];
  try {
    if (!await confirmWorkspaceChange(reason) || !current() || !recordWriteReady(activeCtx) || workspaceBusy()) return;
    for (const element of doc().querySelectorAll('.tab-pane, #onboarding-overlay, #demo-mode-ribbon, .tab-btn, #terrarium-picker-trigger, #date-select, #gaia-overview-link')) {
      if (!element.inert) { element.inert = true; held.push(element); }
    }
    return await change(current);
  } catch (error) {
    if (source === state() && (error.holdWorkspace || (!current() && !source.terrariumsRegistry?.length))) {
      held.length = 0;
      holdWorkspaceForReload(doc(), source, current, fetch);
    }
    throw error;
  } finally {
    for (const element of held) element.inert = false;
    source.demoTransition = Boolean(source.demoRecoveryRequired);
  }
}

async function enterDemoSandbox(current = () => true) {
  const data = await changeDemoSession(state(), 'provision', current, fetch);
  state().inactiveDemoGeneration = null;
  state().demoTerrariumId = data.terrariumId;
  setDemoModeRibbon(true, true, data.generation);
  invalidateDemoTransitionState();
  state().selectedDate = data.anchorDate || state().selectedDate;
  const dateInput = doc().getElementById('date-select');
  if (dateInput) dateInput.value = state().selectedDate;
  if ((await fetchTerrariums())?.stale) throw new Error('Demo enclosure list changed. Reload before editing.');
  if (!await refreshDemoDashboard()) return;
  syncStateToUrl(state().selectedDate, getActiveTabId(), state().activeTerrarium);
  return data;
}

export async function startDemoModeFromOnboarding() {
  const btn = doc().getElementById('btn-start-demo-mode');
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Preparing demo…';
  }
  try {
    if (!await changeWorkspace('enter Demo', async current => {
      await requireAuthenticatedDemoSession();
      if (current() && recordWriteReady(activeCtx) && !workspaceBusy()) return enterDemoSandbox(current);
    })) return;
    state().onboardingInitial = false;
    doc().body.classList.remove('onboarding-initial');
    closeOnboarding(true);
    showToast('Demo workspace is ready. Synthetic sample data is loaded in the dashboard.', 'success');
  } catch (err) {
    if (err.message === DEMO_SIGN_IN_REQUIRED) setDemoLauncherAvailability(false);
    setOnboardingError(err.message);
  } finally {
    if (btn) {
      btn.disabled = btn.dataset.demoLauncherAvailable === 'false';
      btn.innerHTML = '<span class="icon ph ph-flask" aria-hidden="true"></span> Explore Demo';
    }
  }
}

export async function autoEnterDemoSandboxForDemoRole() {
  if (currentRole() !== 'demo') return;
  if (state().demoModeActive === true) return;
  try {
    await enterDemoSandbox();
  } catch (err) {
    console.error('Auto-enter demo sandbox failed:', err);
    showToast(err.message || 'Could not enter demo sandbox.', 'error');
  }
}

export async function resetDemoMode() {
  const actor = captureRecordActor(activeCtx);
  if (!recordWriteReady(activeCtx)) return;
  const confirmed = await showConfirmDialog({
    title: 'Reset Arcadia demo?',
    message: 'This discards only your current Demo Mode edits and restores the pristine synthetic scenario.',
    icon: '🧪',
    confirmLabel: 'Reset Demo',
    cancelLabel: 'Cancel',
    variant: 'danger'
  });
  if (!confirmed || !actor()) return;
  try { await changeWorkspace('reset Demo', resetWorkspace); }
  catch { showToast('Reload to check the Demo workspace.', 'error'); }
}

async function resetWorkspace(current) {
  const btn = doc().getElementById('btn-reset-demo-mode');
  const originalText = btn?.textContent;
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Resetting…';
  }
  try {
    const data = await changeDemoSession(state(), 'reset', current, fetch);
    state().demoTerrariumId = data.terrariumId;
    setDemoModeRibbon(true, true, data.generation);
    invalidateDemoTransitionState();
    state().selectedDate = data.anchorDate || state().selectedDate;
    const dateInput = doc().getElementById('date-select');
    if (dateInput) dateInput.value = state().selectedDate;
    if ((await fetchTerrariums())?.stale) throw new Error('Demo enclosure list changed. Reload before editing.');
    if (!await refreshDemoDashboard()) return;
    syncStateToUrl(state().selectedDate, getActiveTabId(), state().activeTerrarium);
    showToast('Arcadia was restored to its pristine synthetic scenario.', 'success');
  } catch (err) {
    if (!current() || err.holdWorkspace) throw err;
    showToast(err.message || 'Failed to reset demo workspace.', 'error');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = originalText || 'Reset Demo';
    }
  }
}

export async function exitDemoMode() {
  try { await changeWorkspace('exit Demo', exitWorkspace); }
  catch { showToast('Reload to verify the current workspace and enclosure list.', 'error'); }
}

async function exitWorkspace(current) {
  try {
    await changeDemoSession(state(), 'exit', current, fetch);
  } catch (err) {
    if (err.holdWorkspace) throw err;
    showToast(err.message || 'Failed to clear demo workspace.', 'error');
    return;
  }
  state().demoTerrariumId = null;
  setDemoModeRibbon(false);
  invalidateDemoTransitionState();
  state().activeTerrarium = null;
  const { needsSetup, stale } = await fetchTerrariums({ selectDefault: true });
  if (stale) throw new Error('Enclosure list changed. Reload before editing.');
  if (needsSetup) {
    state().activeTerrarium = null;
    state().defaultTerrarium = null;
    state().terrariumsRegistry = [];
    populateSwitcher(null);
    syncStateToUrl(state().selectedDate, getActiveTabId(), '');
    showToast('Demo workspace cleared. Create your first terrarium to continue.', 'info');
    openOnboarding(true);
    return;
  }
  if (!await refreshDemoDashboard()) return;
  syncStateToUrl(state().selectedDate, getActiveTabId(), state().activeTerrarium, { replace: true });
  showToast('Demo workspace cleared.', 'info');
}

function setRestorePreviewOutput(value, message, type) {
  const output = doc().getElementById('restore-preview-output');
  const publish = () => { if (output) output.textContent = value; };
  if (message) showStatusToast(toastPort(), output, message, type, publish);
  else publish();
  const actions = doc().getElementById('restore-audit-actions');
  if (actions) {
    actions.hidden = true;
    actions.innerHTML = '';
  }
}

function setDataProtectionBusy(busy) {
  state().dataProtectionBusy = busy === true;
}

function formatBackupBytes(bytes) {
  return formatBytes(bytes);
}

function formatBackupExportJobSummary(job, options = {}) {
  return formatBackupExportJobSummaryViewModel(job, options);
}

function formatRestorePreviewSummary(data) {
  return formatRestorePreviewSummaryViewModel(data);
}

export function showRestoreAuditActions(audit) {
  const actions = doc().getElementById('restore-audit-actions');
  if (!actions) return;
  actions.innerHTML = '';
  if (!audit?.view_latest_data_date) {
    actions.hidden = true;
    return;
  }
  const button = doc().createElement('button');
  button.type = 'button';
  button.className = 'btn secondary small';
  button.textContent = `View latest restored data (${audit.view_latest_data_date})`;
  button.addEventListener('click', () => {
    setSelectedDateAndSync(audit.view_latest_data_date, 'tab-timeline');
    switchTab('tab-timeline');
  });
  actions.appendChild(button);
  actions.hidden = false;
}

function selectedRestoreArchiveFile() {
  const input = doc().getElementById('restore-archive-file');
  const file = input?.files?.[0];
  if (!file) throw new Error('Choose a backup ZIP first.');
  return file;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function backupJobIsComplete(job) {
  return job?.status === 'ready' || job?.status === 'failed' || job?.phase === 'failed';
}

function backupJobFailed(job) {
  return job?.status === 'failed' || job?.phase === 'failed';
}

async function startBackupExportJob() {
  const resp = await fetch('/api/backup/export/jobs', { method: 'POST' });
  const data = await readJsonResponse(resp);
  if (resp.status === 409 && data.active_job_id) throw new Error('Another backup is running. Try again when it finishes.');
  if (!resp.ok) throw new Error(data.error || 'Failed to start backup export.');
  return data;
}

async function fetchBackupExportJob(jobId) {
  const resp = await fetch(`/api/backup/export/jobs/${encodeURIComponent(jobId)}`);
  const data = await readJsonResponse(resp);
  if (!resp.ok) throw new Error(data.error || 'Failed to refresh backup export progress.');
  return data;
}

async function pollBackupExportJob(job, onProgress) {
  let current = job;
  if (typeof onProgress === 'function') onProgress(current);
  setRestorePreviewOutput(formatBackupExportJobSummary(current));
  while (!backupJobIsComplete(current)) {
    await sleep(750);
    current = await fetchBackupExportJob(job.job_id);
    if (current.job_id !== job.job_id) throw new Error('The backup job changed. No file was downloaded.');
    if (typeof onProgress === 'function') onProgress(current);
    setRestorePreviewOutput(formatBackupExportJobSummary(current));
  }
  return current;
}

async function downloadReadyBackupExportJob(job) {
  const { blob, disposition } = await fetchVerifiedArchive(fetch, job);
  const url = URL.createObjectURL(blob);
  const link = doc().createElement('a');
  const match = disposition.match(/filename="([^"]+)"/);
  link.href = url;
  link.download = match ? match[1] : 'terrarium-tracker-backup.zip';
  doc().body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

export async function downloadBackupArchive() {
  if (!experimentalAllowed() || state().retentionWriteBusy) return;
  const btn = doc().getElementById('btn-download-backup');
  const originalText = btn?.textContent;
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Starting…';
  }
  setDataProtectionBusy(true);
  let lastJob = null;
  try {
    const started = await startBackupExportJob();
    lastJob = started;
    if (btn) btn.textContent = 'Preparing…';
    lastJob = await pollBackupExportJob(started, job => { lastJob = job; });
    if (backupJobFailed(lastJob)) {
      throw new Error(lastJob.error?.message || 'Backup export failed.');
    }
    if (btn) btn.textContent = 'Downloading…';
    await downloadReadyBackupExportJob(lastJob);
    setRestorePreviewOutput(`${formatBackupExportJobSummary(lastJob)}\nDownload started.`, 'Backup download started.', 'success');
  } catch (err) {
    const failureSummary = lastJob
      ? formatBackupExportJobSummary({
          ...lastJob,
          status: backupJobFailed(lastJob) ? lastJob.status : 'failed',
          phase: backupJobFailed(lastJob) ? lastJob.phase : 'download',
          error: lastJob.error || { message: err.message }
        })
      : `Backup export failed\nStatus: Failed\nPhase: start\nError: ${err.message}\nAction: Try Download Backup again. If it fails again, download diagnostics or check server logs.`;
    setRestorePreviewOutput(failureSummary, err.message, 'error');
  } finally {
    setDataProtectionBusy(false);
    if (btn) {
      btn.disabled = false;
      btn.textContent = originalText || 'Download Backup';
    }
  }
}

export async function restoreArchiveRequest(apply = false) {
  if (!experimentalAllowed()) return null;
  const mode = doc().getElementById('restore-mode')?.value || 'additive';
  let archiveFile;
  try { archiveFile = selectedRestoreArchiveFile(); }
  catch (error) { clearCarePreview(state()); throw error; }
  return requestRestoreArchive({ state: state(), deps: { fetch: (...args) => fetch(...args) } }, archiveFile, mode, apply,
    () => (doc().getElementById('restore-mode')?.value || 'additive') === mode ? doc().getElementById('restore-archive-file')?.files?.[0] : null,
    RESTORE_ARCHIVE_FALLBACK_FILENAME);
}

export async function dryRunRestoreArchive() {
  if (!experimentalAllowed() || state().retentionWriteBusy) return;
  if (blockedByActiveProtectedRestoreJob()) return;
  clearCarePreview(state());
  const btn = doc().getElementById('btn-restore-dry-run');
  const originalText = btn?.textContent;
  setDataProtectionBusy(true);
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Previewing…';
  }
  try {
    const file = selectedRestoreArchiveFile();
    setRestorePreviewOutput(`Restore dry-run progress\nStatus: Uploading backup ZIP\nArchive: ${file.name || 'selected backup.zip'} (${formatBackupBytes(file.size || 0)})\nAction: Keep this page open while the archive uploads and the server validates checksums.`,
      'Uploading backup ZIP for dry-run preview…', 'info');
    const data = await restoreArchiveRequest(false);
    setRestorePreviewOutput(formatRestorePreviewSummary(data), 'Restore dry-run complete. Review the preview before applying.', 'success');
  } catch (err) {
    if (err.code === 'PROTECTED_RESTORE_JOB_REQUIRED') {
      setRestorePreviewOutput('Protected resident archive detected. Switching to the protected restore preview below…');
      const feature = await loadProtectedRestoreFeature();
      feature.init(activeCtx);
      await feature.handleProtectedRestoreDetected(selectedRestoreArchiveFile());
      return;
    }
    setRestorePreviewOutput(`Restore dry-run failed\nError: ${err.message}`, err.message, 'error');
  } finally {
    setDataProtectionBusy(false);
    if (btn) {
      btn.disabled = false;
      btn.textContent = originalText || 'Dry Run';
    }
  }
}

export async function applyRestoreArchive() {
  if (!experimentalAllowed() || state().retentionWriteBusy) return;
  if (blockedByActiveProtectedRestoreJob()) return;
  const proceed = await showConfirmDialog({
    title: 'Apply restore?',
    message: 'This can write terrarium data. Run and review Dry Run first. Additive mode refuses conflicts; overwrite mode replaces explicit conflicting files.',
    icon: '⚠️',
    confirmLabel: 'Apply restore',
    cancelLabel: 'Cancel',
    variant: 'danger'
  });
  if (!proceed) return;
  if (anySettingsFormDirty()) {
    const discard = await confirmDiscardSettingsChanges({ reason: 'apply a restore' });
    if (!discard) return;
  }
  if (!experimentalAllowed() || state().retentionWriteBusy) return;
  const btn = doc().getElementById('btn-restore-apply');
  const commitFile = prepareFieldDraftCommit(doc().getElementById('restore-archive-file'), { owner: 'backup-restore' });
  const commitMode = prepareFieldDraftCommit(doc().getElementById('restore-mode'), { owner: 'backup-restore' });
  const originalText = btn?.textContent;
  setDataProtectionBusy(true);
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Applying…';
  }
  try {
    const file = selectedRestoreArchiveFile();
    setRestorePreviewOutput(`Restore apply progress\nStatus: Uploading backup ZIP\nArchive: ${file.name || 'selected backup.zip'} (${formatBackupBytes(file.size || 0)})\nAction: Keep this page open while the archive uploads, validates, and applies.`,
      'Uploading backup ZIP for restore apply…', 'info');
    const data = await restoreArchiveRequest(true);
    const previewWithAudit = { ...(data.preview || {}), restore_audit: data.restore_audit };
    setRestorePreviewOutput(`${formatRestorePreviewSummary(previewWithAudit)}\n\nApplied restore: ${data.files_written?.length || 0} file(s) written.`,
      `Restore applied: ${data.files_written?.length || 0} file(s) written.`, 'success');
    showRestoreAuditActions(data.restore_audit);
    commitFile();
    commitMode();
    await fetchTerrariums();
    setSelectedDateAndSync(new Date().toLocaleDateString('en-CA'));
    applyTerrariumSettings();
    fetchConfig();
    fetchData();
    if (getActiveTabId() === 'tab-trends') loadTrends();
    await refreshSettingsFormsForTerrarium(state().activeTerrarium, { confirmDirty: false });
  } catch (err) {
    clearCarePreview(state());
    if (err.code === 'PROTECTED_RESTORE_JOB_REQUIRED') {
      setRestorePreviewOutput('Protected resident archive detected. Preview it below before applying.');
      const feature = await loadProtectedRestoreFeature();
      feature.init(activeCtx);
      await feature.handleProtectedRestoreDetected(selectedRestoreArchiveFile());
      return;
    }
    setRestorePreviewOutput(err.message, err.message, 'error');
  } finally {
    setDataProtectionBusy(false);
    if (btn) {
      btn.disabled = false;
      btn.textContent = originalText || 'Apply Restore';
    }
  }
}

async function refreshAfterStagedRestore(data, stillCurrent = () => true, replaceDrafts = () => true) {
  const ctx = activeCtx;
  const blocked = () => doc().getElementById('caretaker-modal')?.hidden === false || recordEditorBlocksNavigation(ctx);
  if (blocked()) return false;
  const actor = experimentalIdentityKey(ctx);
  const initial = awaitingInitialTerrarium(ctx.state, ctx.deps.window || window);
  let scope = ctx.state.activeTerrarium;
  const current = () => stillCurrent() && ctx === activeCtx && actor === experimentalIdentityKey(ctx) &&
    scope === state().activeTerrarium && !state().demoModeActive;
  retention?.reset();
  showRestoreAuditActions(data.restore_audit);
  selectiveExport?.reset();
  backupHealth?.reset();
  const registry = await fetchTerrariums({ verifyRestore: true });
  if (initial && registry?.needsSetup === false && ctx.state.registryReadinessKnown &&
      ctx.state.registryReadinessScope === 'real' && ctx.state.registryNeedsSetup === false) scope = ctx.state.defaultTerrarium;
  if (!current() || registry?.stale || registry?.needsSetup !== false || !scope ||
      !state().terrariumsRegistry?.some(item => item.id === scope) || blocked() || !replaceDrafts()) return false;
  if (data.status === 'applied' || (data.status === undefined && data.success === true)) setSelectedDateAndSync(new Date().toLocaleDateString('en-CA'));
  const tab = getActiveTabId();
  if (await refreshSettingsFormsForTerrarium(scope, { confirmDirty: false, verifyRestore: true }) !== true || !current() || tab !== getActiveTabId()) return false;
  const loaded = tab === 'tab-trends' ? await loadTrends() : await fetchData({ verifyRestore: true });
  if (!current() || tab !== getActiveTabId() || (['tab-overview', 'tab-timeline', 'tab-trends'].includes(tab) && loaded !== true)) return false;
  selectiveExport?.sync();
  backupHealth?.sync();
  syncRetention();
  return true;
}

function reconcileDetachedHold(signal) {
  const d = doc(), hold = detachedRestoreHold(d);
  if (!hold) return false;
  const ctx = activeCtx;
  const read = () => {
    try { return readRestorePointer((ctx.deps.window || window).localStorage); } catch { return null; }
  };
  const saved = read();
  const reconnect = canReconnectRestore(saved, hold.pausedArchive);
  if (reconnect && experimentalRecoveryAuthorityVerified(ctx) && experimentalRole() === 'owner') {
    if (hold.holdNotice.querySelector('button')) hold.holdNotice.textContent = 'Settings editing is paused. Check the same restore in Data & Support.';
    return false;
  }
  if (!hold.pausedArchive.workspaceStatus || (hold.pausedArchive.workspaceStatus === 'aborted' && hold.pausedArchive.restore_scope === 'keeper_continuity')) {
    const notice = hold.holdNotice;
    if (!notice.querySelector('button')) {
      notice.textContent = 'Editing is paused. Keep this page open. Check the original restore in its tab or try again when this browser can access the same job. ';
      const retry = d.createElement('button');
      retry.type = 'button';
      retry.className = 'btn secondary small';
      retry.textContent = 'Check for same restore';
      retry.addEventListener('click', () => {
        if (!backupControlsBound || detachedRestoreHold(d) !== hold) return;
        activeCtx.actions?.syncExperimentalIdentity?.();
        syncExperimentalBackupAvailability();
        if (retry.isConnected) retry.textContent = 'Still unavailable. Check again';
      });
      notice.appendChild(retry);
    }
    return true;
  }
  if (hold.holdNotice.textContent !== PAUSE_FALLBACK) hold.holdNotice.textContent = PAUSE_FALLBACK;
  if (hold.check && !hold.check.signal?.aborted) return true;
  const check = { signal }, sameActor = captureRecordActor(ctx);
  const current = () => ctx === activeCtx && sameActor() && !signal?.aborted && detachedRestoreHold(d) === hold &&
    hold.check === check && experimentalRole() === 'owner' && experimentalRecoveryAuthorityVerified(ctx) &&
    state().backupAvailabilityKnown && !state().demoModeActive && !hasProtectedRecoveryPointer(ctx) &&
    !protectionBusy() && !anySettingsFormDirty() && (saved ? isSameRestoreArchive(saved, read()) : !read());
  hold.check = check;
  if (!current()) { delete hold.check; return true; }
  void refreshAfterStagedRestore({ status: hold.pausedArchive.workspaceStatus }, current).then(ready => {
    if (!ready || !current()) return;
    releaseDetachedRestore(d, hold);
    syncExperimentalBackupAvailability();
  }).catch(() => { /* Keep the visible reload instruction and editor pause. */ }).finally(() => {
    if (hold.check === check) delete hold.check;
  });
  return true;
}

function syncManagedKeyStatus() {
  selectiveExport?.sync();
  stagedRestore?.sync();
  backupHealth?.syncKeyStatus();
}

function bindOwnerWorkflow(ctx, signal) {
  // A gate upgrade keeps the live confirmation and its original listener set.
  if (backupKeyWorkflow) return backupKeyWorkflow.sync();
  const workflow = createBackupKeyOwnerWorkflow(ctx, {
    document: doc(), window: ctx.deps.window || window,
    fetch: (...args) => fetch(...args), currentRole: experimentalRole,
    isExperimentalEnabled: () => experimentalAllowed(),
    isRecoveryAllowed: () => hasProtectedRecoveryPointer(ctx) || hasSelectiveRestoreRecoveryPointer(ctx),
    onStatusChange: syncManagedKeyStatus
  });
  backupKeyWorkflow = workflow;
  workflow?.bind({ signal });
  signal?.addEventListener('abort', () => {
    if (backupKeyWorkflow === workflow) backupKeyWorkflow = null;
  }, { once: true });
}

function setupSelectiveBackupControls(signal) {
  const ctx = activeCtx;
  bindOwnerWorkflow(ctx, signal);
  backupDestinations = createBackupDestinationsController(ctx, {
    document: doc(), window: ctx.deps.window || window,
    fetch: (...args) => fetch(...args), currentRole: experimentalRole,
    isExperimentalEnabled: () => experimentalAllowed(),
    getSelectionFingerprint: () => selectiveExport?.currentSelectionFingerprint(),
    onStateChange: () => selectiveExport?.sync()
  });
  backupDestinations?.bind({ signal });
  selectiveExport = createSelectiveExportController(ctx, {
    document: doc(), window: ctx.deps.window || window,
    fetch: (...args) => fetch(...args), currentRole: experimentalRole, showToast: toastPort(),
    isDestinationPreparationBlocked: () => backupDestinations?.isSourcePreparationBlocked() !== false,
    getDestinationPreparationState: () => backupDestinations?.getSourcePreparationState(),
    onSelectionChanged: change => backupDestinations?.selectionChanged(change),
    onDestinationPreparationState: state => state === 'preparing'
      ? backupDestinations?.beginSourcePreparation() === true
      : (backupDestinations?.failSourcePreparation(), true),
    onSettledDestinationSource: (source, scope) => backupDestinations?.setSource(source, scope),
    getManagedSelection: () => backupKeyWorkflow?.getManagedSelection() || null,
    getManagedSelectionSummary: () => backupKeyWorkflow?.getManagedSelectionSummary() || null,
    isExperimentalEnabled: () => experimentalAllowed(),
    isRestoreActive: () => Boolean(stagedRestore?.active() || protectedRestoreFeature?.hasActiveProtectedRestoreJob()),
    syncRestore: () => stagedRestore?.sync(),
    navigateProtectedProfile: () => ctx.deps.switchSettingsSubPage('residents-care', { focusPanel: true, syncUrl: true })
  });
  setupStagedRestore(ctx, signal);
  selectiveExport.bind({ signal });
  const healthRoot = doc()?.getElementById('backup-health');
  if (healthRoot) {
    void loadBackupHealthFeature().then(feature => {
      if (signal?.aborted || activeCtx !== ctx) return;
      const controller = feature.createBackupHealthController(ctx, {
        document: doc(),
        window: ctx.deps.window || window,
        fetch: (...args) => fetch(...args),
        currentRole: experimentalRole,
        isExperimentalEnabled: () => experimentalAllowed(),
        getKeyStatusSnapshot: () => backupKeyWorkflow?.getStatusSnapshot?.() || null
      });
      if (!controller) return;
      backupHealth = controller;
      controller.bind({ signal });
      signal?.addEventListener('abort', () => { if (backupHealth === controller) backupHealth = null; }, { once: true });
    });
  }
  const mediaMergeRoot = doc()?.getElementById('backup-media-merge');
  if (mediaMergeRoot) {
    void loadMediaMergeFeature().then(feature => {
      if (signal?.aborted || activeCtx !== ctx) return;
      mediaMergeView = feature.createMediaMergeViewController(ctx, {
        root: mediaMergeRoot,
        document: doc(),
        window: ctx.deps.window || window,
        showToast
      });
      mediaMergeView.bind({ signal });
    });
  }
}

function bindStagedRestore(controller, signal) {
  controller.bind({ signal });
  signal?.addEventListener('abort', () => {
    if (controller === stagedRestore) stagedRestore = null;
  }, { once: true });
}

function recoverStagedRestore(signal) {
  const controller = stagedRestore, ctx = activeCtx;
  if (!controller || !hasStagedRecovery(ctx)) return;
  void controller.recover(() => !signal?.aborted && controller === stagedRestore && ctx === activeCtx);
}

function setupStagedRestore(ctx, signal) {
  if (!stagedRestore) {
    stagedRestore = createStagedRestoreController(ctx, {
      document: doc(), window: ctx.deps.window || window,
      fetch: (...args) => fetch(...args), currentRole: experimentalRole, showToast: toastPort(), showConfirmDialog,
      isExperimentalEnabled: () => experimentalAllowed(),
      isRecoveryAllowed: () => hasStagedRecovery(ctx),
      anySettingsFormDirty, confirmDiscardSettingsChanges,
      onApplied: refreshAfterStagedRestore,
      getManagedRestoreSelections: () => backupKeyWorkflow?.getManagedRestoreSelections() || [],
      confirmRestoreMaterial: options => backupKeyWorkflow?.confirmRestoreMaterial(options),
      cancelRestoreMaterial: () => backupKeyWorkflow?.cancelRestoreMaterial(),
      refreshKeyStatus: () => backupKeyWorkflow?.refresh(),
      isProtectedActive: () => Boolean(protectedRestoreFeature?.hasActiveProtectedRestoreJob()),
      adoptProtectedJob: async (job, { current = () => true } = {}) => {
        if (!current()) return false;
        const feature = await loadProtectedRestoreFeature();
        if (!current() || activeCtx !== ctx) return false;
        feature.init(ctx);
        return feature.adoptStagedProtectedRestoreJob(job, { current });
      },
      syncExport: () => selectiveExport?.sync()
    });
    bindStagedRestore(stagedRestore, signal);
  } else {
    stagedRestore.sync();
  }
}

// An active protected-restore job (previewed, applying, interrupted, or aborting) has durable
// server-side state -- an owner-token lock, a staged upload, and possibly already-published media
// or a baseline. Silently resetting that job just because the keeper picked a different file in
// the plain v1 file input would abandon it in a recoverable-but-now-invisible state, with its
// localStorage reload-recovery pointer and the panel both gone. So a new selection while a
// protected job is active is rejected outright: only the newly chosen file is discarded (the input
export function setupDemoControls({ signal } = {}) {
  const options = signal ? { signal } : undefined;
  const d = doc();
  const btnStart = d?.getElementById('btn-start-demo-mode');
  const btnExit = d?.getElementById('btn-exit-demo-mode');
  if (btnStart) {
    btnStart.addEventListener('click', startDemoModeFromOnboarding, options);
    if (currentRole() === 'demo') btnStart.hidden = true;
  }
  d?.getElementById('btn-reset-demo-mode')?.addEventListener('click', resetDemoMode, options);
  if (btnExit) {
    btnExit.addEventListener('click', exitDemoMode, options);
    if (currentRole() === 'demo') btnExit.hidden = true;
  }
}

// itself is cleared), and the existing job/pointer/panel are left completely untouched with normal
// guidance to Resume or Abort it first. `dryRunRestoreArchive()`/`applyRestoreArchive()` above
// guard against the same active job through the identical `hasActiveProtectedRestoreJob()` source
// of truth (`blockedByActiveProtectedRestoreJob()`), including when the keeper never changes the
// file input at all and it still holds the original protected-archive selection.
export function setupDataProtectionControls({ signal, recoveryOnly = false } = {}) {
  if (signal?.aborted || reconcileDetachedHold(signal)) return;
  if (!experimentalAllowed() && !(recoveryOnly && currentRole() === 'owner'
      && experimentalIdentityEligible(activeCtx) && experimentalRecoveryAuthorityVerified(activeCtx))) return;
  const bindingCtx = activeCtx;
  const identity = experimentalIdentityKey(bindingCtx);
  const current = () => !signal?.aborted && activeCtx === bindingCtx && identity === experimentalIdentityKey(bindingCtx);
  const root = doc()?.getElementById('data-protection-live-controls');
  const existingBinding = root && dataProtectionBindings.get(root);
  if (existingBinding === true && !recoveryOnly) {
    retryProtectedRestoreRecovery(current, signal, bindingCtx);
    return;
  }
  if (existingBinding === 'recovery' && recoveryOnly) {
    retryProtectedRestoreRecovery(current, signal, bindingCtx);
    return;
  }
  if (existingBinding === true && recoveryOnly) {
    // Turning the gate off does not dispose active work. Re-render existing controllers so their
    // new-work buttons close while current status, progress, refresh, cancel, and completion
    // controls remain usable.
    backupKeyWorkflow?.sync();
    backupDestinations?.sync();
    selectiveExport?.sync();
    stagedRestore?.sync();
    retryProtectedRestoreRecovery(current, signal, bindingCtx);
    return;
  }
  if (root) {
    dataProtectionBindings.set(root, recoveryOnly ? 'recovery' : true);
    signal?.addEventListener('abort', () => dataProtectionBindings.delete(root), { once: true });
  }
  const options = signal ? { signal } : undefined;
  const selective = Boolean(doc()?.getElementById('backup-selective'));
  if (selective && !recoveryOnly) setupSelectiveBackupControls(signal);
  if (!recoveryOnly) doc()?.getElementById('restore-mode')?.addEventListener('change', () => clearCarePreview(state()), options);
  if (!selective && !recoveryOnly) {
    doc()?.getElementById('btn-download-backup')?.addEventListener('click', downloadBackupArchive, options);
    doc()?.getElementById('btn-restore-dry-run')?.addEventListener('click', dryRunRestoreArchive, options);
    doc()?.getElementById('btn-restore-apply')?.addEventListener('click', applyRestoreArchive, options);
  }
  if (!recoveryOnly) doc()?.getElementById('restore-archive-file')?.addEventListener('change', async () => {
    clearCarePreview(state());
    const feature = protectedRestoreFeature || await loadProtectedRestoreFeature();
    if (signal?.aborted || activeCtx !== bindingCtx) return;
    feature.init(bindingCtx);
    if (!feature.hasActiveProtectedRestoreJob()) return;
    const input = doc()?.getElementById('restore-archive-file');
    if (input) input.value = '';
    showToast(PROTECTED_RESTORE_JOB_ACTIVE_MESSAGE, 'error');
  }, options);
  if (recoveryOnly) {
    bindOwnerWorkflow(bindingCtx, signal);
    setupStagedRestore(bindingCtx, signal);
    recoverStagedRestore(signal);
    loadProtectedRestoreFeature().then(feature => {
      if (!current()) return;
      feature.init(bindingCtx);
      feature.setupProtectedRestoreControls({ signal });
      feature.rehydrateProtectedRestoreJob({ signal, current });
    });
    registerUnloadGuard('data-protection', protectionBusy);
    return;
  }
  loadProtectedRestoreFeature().then(feature => {
    if (!current()) return;
    feature.init(bindingCtx);
    feature.setupProtectedRestoreControls({ signal });
    // Reload recovery: a protected restore job durably exists server-side even after the browser
    // reloads mid-recovery, so rehydrate any persisted job id/hash through the existing GET-by-id
    // status endpoint once, here, at initialization -- never inside `init()` itself, which is
    // re-invoked every time a protected archive is (re-)detected.
    feature.rehydrateProtectedRestoreJob({ signal, current });
  });
  // Demo status is resolved before the install-wide gate so a demo session can
  // never query the real gate. When a real owner reloads, that ordering means
  // the normal demo-mode sync happened before this controller existed; replay
  // the existing staged-restore pointer now, without starting any new job.
  if (!state().demoModeActive && state().backupAvailabilityKnown === true) recoverStagedRestore(signal);
  registerUnloadGuard('data-protection', protectionBusy);
}

export function bindBackupRestoreControls(ctx, ports = {}, { signal } = {}) {
  if (ctx) init(ctx);
  activeExperimentalSignal = signal || null;
  backupControlsBound = true;
  signal?.addEventListener('abort', () => {
    if (activeExperimentalSignal === signal) backupControlsBound = false;
  }, { once: true });
  registerUnloadGuard('data-protection', protectionBusy);
  setupDemoControls({ signal });
  setupDataProtectionControls({ signal });
  syncExperimentalBackupAvailability();
}
