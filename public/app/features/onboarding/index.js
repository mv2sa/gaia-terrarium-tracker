/* v8 ignore start -- Onboarding and setup-validation DOM orchestration extracted from public/app.js; covered by smoke and app integration tests. */
import { appState } from '../../app-state.js';
import { captureRegistryWrite } from '../terrarium-manager/registry.js';
import * as onboarding from '../core/onboarding.js';
import * as modalFocus from '../core/modal-focus.js';
import * as setupValidation from '../setup-validation.js';
import {
  clearFieldValidity,
  validateFieldGroup,
  bindLiveValidityClearing
} from '../../core/form-validation.js';
import { checklistStatusBadge } from './view-model.js';
import { isFirstRunChecklistEligible, settleChecklist, evidenceLoading } from '../evidence/view-state.js';
import { TERRARIUM_THEMES } from '../settings/constants.js';
import { releaseFieldDrafts } from '../../core/idle-return.js';
import { registerUnloadGuard } from '../../core/unload-guard.js';
import { hasSelectiveRestoreRecoveryPointer } from '../../core/experimental-access.js';
import { subscribeAuthState } from '../auth/role.js';

let activeCtx = null;
let submitInFlight = false;
let sheetReader = null;
let onboardingRestoreBusy = false;
let onboardingRestoreMode = false;
let onboardingRestoreController = null;
let onboardingRestoreModule = null;
const checklistControlContexts = new WeakMap();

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

function lockBodyScroll(...args) { return call('lockBodyScroll', ...args); }
function unlockBodyScroll(...args) { return call('unlockBodyScroll', ...args); }
function showConfirmDialog(...args) { return call('showConfirmDialog', ...args); }
function showToast(...args) { return call('showToast', ...args); }
function escapeHtml(...args) { return call('escapeHtml', ...args); }
function escapeAttr(...args) { return call('escapeAttr', ...args); }
function readCareSheetFile(...args) { return call('readCareSheetFile', ...args); }
function setSelectedDateAndSync(...args) { return call('setSelectedDateAndSync', ...args); }
function populateSwitcher(...args) { return call('populateSwitcher', ...args); }
function applyTerrariumSettings(...args) { return call('applyTerrariumSettings', ...args); }
function fetchConfig(...args) { return call('fetchConfig', ...args); }
function fetchData(...args) { return call('fetchData', ...args); }
function getActiveTabId(...args) { return call('getActiveTabId', ...args); }
function loadBaseline(...args) { return call('loadBaseline', ...args); }
function loadSensorAssignment(...args) { return call('loadSensorAssignment', ...args); }
function loadCameraLiveConfig(...args) { return call('loadCameraLiveConfig', ...args); }
function confirmDiscardSettingsChanges(...args) { return call('confirmDiscardSettingsChanges', ...args); }
function invalidateSettingsForms(...args) { return call('invalidateSettingsForms', ...args); }
function apiPathForTerrarium(...args) { return call('apiPathForTerrarium', ...args); }

const ONBOARDING_LAST_STEP = onboarding.ONBOARDING_LAST_STEP;

function setOnboardingError(message) {
  const el = document.getElementById('onboarding-error');
  if (!el) return;
  const msg = String(message || '').trim();
  el.textContent = msg;
  el.hidden = !msg;
}

function clearOnboardingError() {
  setOnboardingError('');
}

function canUseFirstRunRestore(initial) {
  if (!initial) return false;
  const s = activeCtx?.state || appState;
  const auth = s.auth;
  return auth?.enabled === true && auth.authenticated === true
    && typeof auth.userId === 'string' && auth.userId.trim().length > 0
    && auth.role === 'owner' && s.backupAvailabilityKnown === true && s.demoModeActive !== true;
}

function setOnboardingRestoreMode(active) {
  onboardingRestoreMode = Boolean(active);
  const overlay = document.getElementById('onboarding-overlay');
  if (!overlay) return;
  const steps = document.getElementById('onboarding-steps');
  const footer = overlay.querySelector('.onboarding-footer');
  const errorEl = document.getElementById('onboarding-error');
  const mount = document.getElementById('onboarding-restore-mount');
  if (steps) steps.hidden = onboardingRestoreMode;
  if (footer) footer.hidden = onboardingRestoreMode;
  overlay.querySelectorAll('.onboarding-pane').forEach(pane => {
    pane.hidden = onboardingRestoreMode;
    if (onboardingRestoreMode) pane.classList.remove('active');
    else pane.classList.toggle('active', Number(pane.dataset.pane) === appState.onboardingStep);
  });
  if (onboardingRestoreMode && errorEl) errorEl.hidden = true;
  if (!onboardingRestoreMode && mount) mount.hidden = true;
  const title = document.getElementById('onboarding-title');
  if (title) {
    const icon = onboardingRestoreMode ? 'ph-upload-simple' : 'ph-plant';
    const headingText = onboardingRestoreMode
      ? 'Restore From Backup'
      : appState.onboardingInitial
        ? 'Welcome — Set Up Your First Terrarium'
        : 'New Terrarium Setup';
    title.innerHTML = `<span class="icon ph ${icon}" aria-hidden="true"></span> ${headingText}`;
  }
}

async function handleOnboardingRestoreComplete({ result, jumpDate } = {}) {
  onboardingRestoreBusy = false;
  setOnboardingRestoreMode(false);
  call('invalidateEvidenceViews');
  const registryState = await call('fetchTerrariums');
  const lifecycleState = activeCtx?.state || appState;
  if (registryState?.needsSetup === true || !Array.isArray(lifecycleState.terrariumsRegistry) || lifecycleState.terrariumsRegistry.length === 0) {
    onboardingRestoreController?.resetCompleted();
    goToOnboardingStep(1);
    setOnboardingRestoreMode(false);
    setOnboardingError('No enclosure was restored from that archive. Restore a backup containing at least one enclosure, or create a terrarium to finish setup.');
    return;
  }
  lifecycleState.checklistGeneration = (lifecycleState.checklistGeneration || 0) + 1;
  lifecycleState.checklistRenderedContext = null;
  document.getElementById('onboarding-checklist-items')?.replaceChildren();
  const checklistCard = document.getElementById('onboarding-checklist-card');
  if (checklistCard) { checklistCard.hidden = true; delete checklistCard.dataset.hasTasks; }
  settleChecklist(activeCtx);
  appState.onboardingPreviousTheme = null;
  invalidateSettingsForms({ resetOverviewReading: true });
  const targetDate = jumpDate || new Date().toLocaleDateString('en-CA');
  const targetTab = jumpDate ? 'tab-overview' : getActiveTabId();
  appState.onboardingInitial = false;
  document.body.classList.remove('onboarding-initial');
  const overlay = document.getElementById('onboarding-overlay');
  if (overlay) {
    const release = dep('releaseFieldDrafts') || releaseFieldDrafts;
    if (typeof release === 'function') release(overlay, { owner: 'settings' });
    overlay.hidden = true;
  }
  unlockBodyScroll('onboarding');
  appState.onboardingPreviousFocus = null;
  populateSwitcher(appState.activeTerrarium);
  applyTerrariumSettings();
  if (jumpDate) call('switchTab', 'tab-overview');
  call('syncStateToUrl', targetDate, targetTab, appState.activeTerrarium);
  setSelectedDateAndSync(targetDate);
  fetchConfig();
  fetchData();
  loadOnboardingChecklist();
  loadSensorAssignment();
  call('checkRenderStatus');
  document.getElementById('tab-overview-heading')?.focus?.({ preventScroll: true });
  if (result?.restore_audit?.view_latest_data_date && jumpDate) {
    showToast(`Opened latest restored data (${jumpDate}).`, 'success');
  }
}

async function openOnboardingRestore({ recoverExisting = false } = {}) {
  if (submitInFlight || !canUseFirstRunRestore(appState.onboardingInitial)) return;
  const mount = document.getElementById('onboarding-restore-mount');
  if (!mount) return;
  setOnboardingRestoreMode(true);
  try {
    const mod = await import('../backup-restore/onboarding-restore.js');
    onboardingRestoreModule = mod;
    if (!onboardingRestoreMode || !canUseFirstRunRestore(appState.onboardingInitial)) return;
    if (!onboardingRestoreController) {
      onboardingRestoreController = mod.createOnboardingRestoreController(activeCtx || { state: appState, deps: {}, actions: {} }, {
        mount,
        document: dep('document') || document,
        window: dep('window') || window,
        fetch: (...args) => (dep('fetch') || fetch)(...args),
        showToast: dep('showToast') || action('showToast') || showToast,
        showConfirmDialog,
        onBack: () => {
          setOnboardingRestoreMode(false);
          document.getElementById('btn-open-onboarding-restore')?.focus?.({ preventScroll: true });
        },
        onComplete: payload => { void handleOnboardingRestoreComplete(payload); },
        onBusyChange: busy => { onboardingRestoreBusy = Boolean(busy); }
      });
    }
    onboardingRestoreController.open({ recoverExisting });
  } catch (err) {
    setOnboardingRestoreMode(false);
    setOnboardingError(err?.message || 'Restore interface could not be loaded.');
  }
}

function openOnboarding(initial = false) {
  if (submitInFlight || onboardingRestoreBusy) return;
  const overlay = document.getElementById('onboarding-overlay');
  if (!overlay) return;
  if (!overlay.hidden && isOnboardingDirty()) return;
  cancelSheetImport();
  appState.onboardingInitial = initial;
  appState.onboardingStep = 1;

  // Remember what had focus so we can restore it when the wizard closes (a11y).
  appState.onboardingPreviousFocus = document.activeElement;
  let currentTheme = (activeCtx?.state || appState).activeTerrariumTheme;
  if (!currentTheme) {
    const matched = Array.from(document.body.classList).find(c => c.startsWith('theme-'));
    if (matched) currentTheme = matched.replace('theme-', '');
  }
  appState.onboardingPreviousTheme = currentTheme || 'tropical';

  // Reset fields
  ['ob-name', 'ob-species', 'ob-resident', 'ob-gender', 'ob-gender-confirmed', 'ob-origin', 'ob-dob', 'ob-dob-confirmed', 'ob-diet', 'ob-care-sheet'].forEach(id => {
    const el = document.getElementById(id);
    if (!el) return;
    if (el.type === 'checkbox') {
      el.checked = false;
    } else if (id === 'ob-gender') {
      el.value = 'unknown_unsexed';
    } else {
      el.value = '';
    }
  });
  const themeSel = document.getElementById('ob-theme');
  if (themeSel) themeSel.value = 'tropical';
  applyThemePreview(themeSel?.value || 'tropical');
  const camEl = document.getElementById('ob-camera');
  const senEl = document.getElementById('ob-sensors');
  if (camEl) camEl.checked = false;
  if (senEl) senEl.checked = false;
  const hasResidentEl = document.getElementById('ob-has-resident');
  if (hasResidentEl) hasResidentEl.checked = true;
  updateOnboardingResidentFieldsVisibility();
  // Clear any stale required-field indication from a previous session.
  ['ob-name', 'ob-species'].forEach(id => {
    const el = document.getElementById(id);
    if (el) clearFieldValidity(el);
  });

  const release = dep('releaseFieldDrafts') || releaseFieldDrafts;
  if (typeof release === 'function') release(overlay, { owner: 'settings' });

  document.body.classList.toggle('onboarding-initial', initial);
  const restoreCallout = document.getElementById('onboarding-restore-callout');
  const restoreEligible = canUseFirstRunRestore(initial);
  if (restoreCallout) restoreCallout.hidden = !restoreEligible;
  onboardingRestoreController?.close();
  setOnboardingRestoreMode(false);
  overlay.hidden = false;
  lockBodyScroll('onboarding');
  clearOnboardingError();
  goToOnboardingStep(1);
  const restoreCtx = activeCtx || { state: appState, deps: { window } };
  if (restoreEligible && (hasSelectiveRestoreRecoveryPointer(restoreCtx) || onboardingRestoreController?.hasActiveJob() ||
      onboardingRestoreModule?.hasDetachedOnboardingRestore(restoreCtx, document.getElementById('onboarding-restore-mount')))) {
    void openOnboardingRestore({ recoverExisting: true });
  }
}

export function applyThemePreview(theme) {
  if (!TERRARIUM_THEMES.has(theme)) return;
  TERRARIUM_THEMES.forEach(t => document.body.classList.remove(`theme-${t}`));
  document.body.classList.add(`theme-${theme}`);
}

function isOnboardingDirty() {
  const fieldValues = Object.fromEntries(onboarding.ONBOARDING_FIELD_IDS.map(id => {
    const field = document.getElementById(id);
    return [id, field?.type === 'checkbox' ? field.checked : field?.value];
  }));
  return onboarding.isOnboardingDirty(fieldValues);
}

async function closeOnboarding(force = false) {
  if (submitInFlight || onboardingRestoreBusy || onboardingRestoreController?.isBusy()) return;
  if (appState.onboardingInitial) return; // initial setup is mandatory
  if (force !== true && isOnboardingDirty()) {
    const discard = await showConfirmDialog({
      title: 'Discard terrarium setup?',
      message: 'Anything you entered will be lost.',
      icon: '🌱',
      confirmLabel: 'Discard setup',
      cancelLabel: 'Keep editing',
      variant: 'danger'
    });
    if (!discard) return;
  }
  cancelSheetImport();
  const resetTheme = appState.onboardingPreviousTheme || (activeCtx?.state || appState).activeTerrariumTheme || 'tropical';
  applyThemePreview(resetTheme);
  appState.onboardingPreviousTheme = null;
  const overlay = document.getElementById('onboarding-overlay');
  if (overlay) {
    const release = dep('releaseFieldDrafts') || releaseFieldDrafts;
    if (typeof release === 'function') release(overlay, { owner: 'settings' });
    overlay.hidden = true;
  }
  unlockBodyScroll('onboarding');
  // Restore focus to the control that opened the wizard.
  if (appState.onboardingPreviousFocus && typeof appState.onboardingPreviousFocus.focus === 'function') {
    appState.onboardingPreviousFocus.focus();
  }
  appState.onboardingPreviousFocus = null;
}

// Focusable, currently-visible controls within the wizard (hidden panes/buttons are excluded
// because display:none / [hidden] elements have a null offsetParent).
function getOnboardingFocusable() {
  const overlay = document.getElementById('onboarding-overlay');
  if (!overlay || overlay.hidden) return [];
  const selector = 'button, input, select, textarea, summary, [href], [tabindex]:not([tabindex="-1"])';
  return Array.from(overlay.querySelectorAll(selector)).filter(el =>
    !el.disabled && !el.closest('fieldset:disabled') && !el.closest('[hidden]') && el.getAttribute('aria-hidden') !== 'true' && el.offsetParent !== null
  );
}

function focusFirstOnboardingField() {
  const pane = document.querySelector('.onboarding-pane.active');
  if (!pane) return;
  const target = pane.querySelector('input:not([disabled]), select, textarea, button');
  if (target) target.focus({ preventScroll: true });
}

function onboardingKeydown(e) {
  const overlay = document.getElementById('onboarding-overlay');
  if (!overlay || overlay.hidden) return;
  if (e.key === 'Escape') {
    e.preventDefault();
    closeOnboarding();
    return;
  }
  if (e.key !== 'Tab') return;
  const focusable = getOnboardingFocusable();
  if (focusable.length === 0) return;
  const isOutside = !overlay.contains(document.activeElement);
  const target = modalFocus.nextFocusTarget(focusable, document.activeElement, e.shiftKey, isOutside);
  if (target) {
    e.preventDefault();
    target.focus();
  }
}

function goToOnboardingStep(step) {
  appState.onboardingStep = onboarding.clampOnboardingStep(step, ONBOARDING_LAST_STEP);
  clearOnboardingError();
  document.querySelectorAll('.onboarding-pane').forEach(p => {
    p.classList.toggle('active', Number(p.dataset.pane) === appState.onboardingStep);
  });
  document.querySelectorAll('.onboarding-step').forEach(s => {
    const n = Number(s.dataset.step);
    s.classList.toggle('active', n === appState.onboardingStep);
    s.classList.toggle('done', n < appState.onboardingStep);
  });
  const backBtn = document.getElementById('onboarding-back');
  const nextBtn = document.getElementById('onboarding-next');
  const createBtn = document.getElementById('onboarding-create');
  if (backBtn) backBtn.disabled = appState.onboardingStep === 1;
  const onLast = appState.onboardingStep === ONBOARDING_LAST_STEP;
  if (nextBtn) nextBtn.hidden = onLast;
  if (createBtn) {
    createBtn.hidden = !onLast;
    createBtn.setAttribute('aria-hidden', onLast ? 'false' : 'true');
  }

  // Announce the step to assistive tech and move focus into the new pane.
  const status = document.getElementById('onboarding-step-status');
  if (status) {
    const labels = { 1: 'Basics', 2: 'Resident', 3: 'Care Sheet' };
    status.textContent = onboarding.onboardingStepStatusText(appState.onboardingStep, ONBOARDING_LAST_STEP, labels);
  }
  focusFirstOnboardingField();
}

// Evergreen EV-01A2: default-on (existing occupied setup keeps zero extra clicks). Unchecking is
// the one explicit, intentional signal for a resident-less enclosure -- never inferred from a
// blank species field.
function onboardingHasResident() {
  return document.getElementById('ob-has-resident')?.checked !== false;
}

// Hides the resident-detail fields (and Step 3's care-sheet controls, which need a species to
// attach to) with the `hidden` attribute rather than `display:none` inline style, so they also
// leave the tab/focus order automatically. Toggling back on preserves whatever the keeper had
// already typed -- nothing is cleared just because the switch was flipped.
function updateOnboardingResidentFieldsVisibility() {
  const hasResident = onboardingHasResident();
  const fields = document.getElementById('ob-resident-fields');
  const note = document.getElementById('ob-residentless-note');
  const careSheetFields = document.getElementById('ob-care-sheet-fields');
  const careSheetNote = document.getElementById('ob-care-sheet-residentless-note');
  if (fields) fields.hidden = !hasResident;
  if (note) note.hidden = hasResident;
  if (careSheetFields) careSheetFields.hidden = !hasResident;
  if (careSheetNote) careSheetNote.hidden = hasResident;
  if (!hasResident) {
    cancelSheetImport();
    // The species field is now hidden and not required; clear any stale required-field mark
    // from a previous attempt so it does not silently block Next/Create once revealed again.
    const speciesField = document.getElementById('ob-species');
    if (speciesField) clearFieldValidity(speciesField);
  }
}

function onboardingStepField(step) {
  if (step === 1) return document.getElementById('ob-name');
  if (step === 2) return onboardingHasResident() ? document.getElementById('ob-species') : null;
  return null;
}

// Per-field required-value messages, aligned with core/onboarding.validateOnboardingStepValues.
function onboardingFieldMessage(field) {
  if (!field) return '';
  const value = field.value.trim();
  if (field.id === 'ob-name') return value ? '' : 'Terrarium name is required.';
  if (field.id === 'ob-species') return value ? '' : 'Resident species is required.';
  return '';
}

// Validate one wizard step's required field: mark it inline and focus it (only the active
// pane's field is validated). `navigate` re-opens the step first so a failed field on an
// off-screen step (e.g. Create pressed on step 3) becomes visible before focusing.
function validateOnboardingStep(step, { navigate = false } = {}) {
  const field = onboardingStepField(step);
  if (!field) return true;
  const focusField = navigate ? () => goToOnboardingStep(step) : undefined;
  return validateFieldGroup([field], onboardingFieldMessage, { focus: true, focusField }).ok;
}

function cancelSheetImport() {
  if (sheetReader && sheetReader.readyState === FileReader.LOADING) sheetReader.abort();
}

function importOnboardingSheet(event) {
  if (submitInFlight || !event.target.files?.length) return;
  cancelSheetImport();
  const reader = readCareSheetFile(event.target, document.getElementById('ob-care-sheet'));
  if (!reader) return;
  sheetReader = reader;
  const create = document.getElementById('onboarding-create');
  create.disabled = true;
  create.textContent = 'Reading care sheet…';
  reader.onloadend = () => {
    if (sheetReader !== reader) return;
    sheetReader = null;
    create.disabled = false;
    create.textContent = 'Create Terrarium';
  };
}

function setupOnboardingWizard({ signal } = {}) {
  const overlay = document.getElementById('onboarding-overlay');
  if (!overlay || overlay.dataset.ready === 'true') return;
  overlay.dataset.ready = 'true';

  const options = signal ? { signal } : undefined;
  subscribeAuthState(() => {
    onboardingRestoreController?.interrupt();
    const eligible = canUseFirstRunRestore(appState.onboardingInitial);
    const callout = document.getElementById('onboarding-restore-callout');
    if (callout) callout.hidden = !eligible;
    if (!eligible && onboardingRestoreMode) {
      onboardingRestoreController?.close();
      setOnboardingRestoreMode(false);
    }
  }, options);

  // Live clearing: a required-field error clears as soon as the keeper types a value, and is
  // (re)shown on blur. Only the two required fields are managed here.
  bindLiveValidityClearing(overlay, target =>
    (target?.id === 'ob-name' || target?.id === 'ob-species') ? onboardingFieldMessage(target) : null);

  document.getElementById('onboarding-close')?.addEventListener('click', () => closeOnboarding(), options);
  overlay.addEventListener('click', (e) => { if (e.target === overlay) closeOnboarding(); }, options);
  document.addEventListener('keydown', onboardingKeydown, options);

  document.getElementById('ob-has-resident')?.addEventListener('change', updateOnboardingResidentFieldsVisibility, options);
  document.getElementById('ob-theme')?.addEventListener('change', (e) => {
    applyThemePreview(e.target.value);
  }, options);
  document.getElementById('onboarding-back')?.addEventListener('click', () => goToOnboardingStep(appState.onboardingStep - 1), options);
  document.getElementById('onboarding-next')?.addEventListener('click', () => {
    if (validateOnboardingStep(appState.onboardingStep)) goToOnboardingStep(appState.onboardingStep + 1);
  }, options);
  document.getElementById('onboarding-create')?.addEventListener('click', submitOnboarding, options);

  document.getElementById('ob-care-sheet-file')?.addEventListener('change', importOnboardingSheet, options);
  document.getElementById('ob-care-sheet')?.addEventListener('input', cancelSheetImport, options);
  document.getElementById('btn-open-onboarding-restore')?.addEventListener('click', () => {
    void openOnboardingRestore({ recoverExisting: false });
  }, options);
  registerUnloadGuard('onboarding-restore', () => Boolean(onboardingRestoreBusy || onboardingRestoreController?.isBusy()));
  signal?.addEventListener('abort', () => {
    cancelSheetImport();
    onboardingRestoreController?.dispose();
    onboardingRestoreController = null;
    onboardingRestoreBusy = false;
    onboardingRestoreMode = false;
  }, { once: true });
}

// Evergreen EV-01A2: the server contract is an explicit `occupancy: 'residentless'` marker with
// every resident field omitted -- never a blank/empty species string, which would be an
// ambiguous, unintentional-looking payload. The (default-on) occupied path is byte-for-byte the
// prior payload shape.
function buildOnboardingPayload() {
  const base = {
    name: document.getElementById('ob-name').value.trim(),
    theme: document.getElementById('ob-theme').value,
    hasCamera: !!document.getElementById('ob-camera')?.checked,
    hasSensors: !!document.getElementById('ob-sensors')?.checked
  };
  if (!onboardingHasResident()) {
    return { ...base, occupancy: 'residentless' };
  }
  return {
    ...base,
    species: document.getElementById('ob-species').value.trim(),
    resident: document.getElementById('ob-resident').value.trim(),
    gender: document.getElementById('ob-gender')?.value || 'unknown_unsexed',
    gender_confirmed: document.getElementById('ob-gender-confirmed')?.checked === true,
    origin: document.getElementById('ob-origin').value.trim(),
    dob: document.getElementById('ob-dob').value,
    dob_confirmed: document.getElementById('ob-dob-confirmed')?.checked === true,
    diet: document.getElementById('ob-diet').value,
    careSheet: document.getElementById('ob-care-sheet').value.trim()
  };
}

async function createOnboardingTerrarium(payload) {
  const uncertain = 'Could not confirm creation. Check the enclosure list before trying again.';
  let resp;
  try {
    resp = await fetch('/api/terrariums', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
  } catch { throw new Error(uncertain); }
  const data = await resp.json().catch(() => null);
  if (!resp.ok) throw new Error(data?.error || 'Failed to create terrarium');
  const registered = Array.isArray(data?.terrariums) ? data.terrariums.filter(row => row?.id === data.created) : [];
  if (typeof data?.created !== 'string' || !data.created.trim() || registered.length !== 1 || registered[0].name !== payload.name) {
    throw new Error(uncertain);
  }
  return data;
}

async function submitOnboarding() {
  if (submitInFlight || sheetReader) return;
  if (!validateOnboardingStep(1, { navigate: true })) return;
  if (!validateOnboardingStep(2, { navigate: true })) return;
  const payload = buildOnboardingPayload();

  submitInFlight = true;
  const createBtn = document.getElementById('onboarding-create');
  if (createBtn) { createBtn.disabled = true; createBtn.textContent = 'Creating...'; }
  clearOnboardingError();

  const { sameActor, ready, publish } = captureRegistryWrite(appState, () => call('replaceRemovedSelection'));
  try {
    const previous = appState.activeTerrarium;
    const proceed = await confirmDiscardSettingsChanges({
      reason: 'create a new enclosure',
      resetOnConfirm: false
    });
    if (proceed !== true || previous !== appState.activeTerrarium || !ready(activeCtx)) return;
    const data = await createOnboardingTerrarium(payload);
    const result = await publish(data, `Created ${payload.name}.`);
    if (!sameActor()) return;
    if (!result || !appState.terrariumsRegistry.some(row => row.id === data.created)) {
      throw new Error(`Created ${payload.name}. The enclosure list changed. Reload to check the current list.`);
    }
    const followCreation = previous === appState.activeTerrarium &&
      appState.terrariumsRegistry.some(row => row.id === data.created && row.role !== 'reference');
    if (followCreation) {
      call('invalidateEvidenceViews', { keepDrafts: true });
      appState.activeTerrarium = data.created;
    }
    // The create response does not carry the registry's authoritative needs_setup/scope fields.
    // Retire the installation-only card and fence its outstanding reads until the next trusted
    // registry response publishes readiness; never infer completion from an enclosure list.
    const lifecycleState = activeCtx?.state || appState;
    lifecycleState.registryReadinessGeneration = (lifecycleState.registryReadinessGeneration || 0) + 1;
    lifecycleState.registryReadinessKnown = false;
    lifecycleState.registryNeedsSetup = null;
    lifecycleState.registryReadinessScope = null;
    lifecycleState.checklistGeneration = (lifecycleState.checklistGeneration || 0) + 1;
    lifecycleState.checklistRenderedContext = null;
    document.getElementById('onboarding-checklist-items')?.replaceChildren();
    const checklistCard = document.getElementById('onboarding-checklist-card');
    if (checklistCard) { checklistCard.hidden = true; delete checklistCard.dataset.hasTasks; }
    settleChecklist(activeCtx);
    appState.onboardingPreviousTheme = null;
    if (followCreation) {
      invalidateSettingsForms({ resetOverviewReading: true });
      call('syncStateToUrl', appState.selectedDate, getActiveTabId(), appState.activeTerrarium);
      setSelectedDateAndSync(new Date().toLocaleDateString('en-CA'));
    }

    appState.onboardingInitial = false; // allow the modal to close now that a terrarium exists
    document.body.classList.remove('onboarding-initial');
    const overlay = document.getElementById('onboarding-overlay');
    if (overlay) {
      const release = dep('releaseFieldDrafts') || releaseFieldDrafts;
      if (typeof release === 'function') release(overlay, { owner: 'settings' });
      overlay.hidden = true;
    }
    unlockBodyScroll('onboarding');
    appState.onboardingPreviousFocus = null; // focus now moves into the freshly loaded dashboard

    populateSwitcher(appState.activeTerrarium);
    if (followCreation) loadCreatedTerrarium();
    showToast(
      data.restoredData
        ? `Created ${payload.name} and restored its preserved data.`
        : `Created ${payload.name}.`,
      'success'
    );
  } catch (err) {
    if (sameActor()) setOnboardingError(err.message);
  } finally {
    submitInFlight = false;
    if (createBtn) { createBtn.disabled = false; createBtn.textContent = 'Create Terrarium'; }
  }
}

function loadCreatedTerrarium() {
  applyTerrariumSettings();
  fetchConfig();
  fetchData();
  loadOnboardingChecklist();
  // A first enclosure created during mandatory onboarding needs the same
  // deferred panels as an enclosure selected during normal startup.
  if (getActiveTabId() === 'tab-settings') {
    if (!appState.demoModeActive) call('loadSetupValidation');
    loadBaseline();
    call('loadOverviewReading');
    call('checkRenderStatus');
    loadCameraLiveConfig();
    call('loadLiveMonitorModeSetting');
  }
  loadSensorAssignment();
}

// A keeper can permanently dismiss a checklist item only when it is an incomplete, purely
// optional item: never the two consent/manual-ack items (those gate real AI/report features and
// must stay visible until actually accepted) and never a `needs_review`/`needs_ack` item (those
// point at a real setup problem the keeper should still see). `item.complete !== true` is
// redundant with `status === 'optional'` today (see lib/onboarding-checklist.js) but is kept as
// an explicit guard so a future status change can never make a completed item dismissible.
function isDismissibleChecklistItem(item = {}) {
  return item.complete !== true && item.status === 'optional' && item.source !== 'manual_ack';
}

function renderOnboardingChecklist(data = {}, renderedContext = null) {
  const state = activeCtx?.state || appState;
  if (!isFirstRunChecklistEligible(state) || (renderedContext && (
    renderedContext.registryGeneration !== state.registryReadinessGeneration
    || renderedContext.registryScope !== state.registryReadinessScope
  ))) {
    state.checklistRenderedContext = null;
    settleChecklist(activeCtx);
    return;
  }
  state.checklistRenderedContext = renderedContext;
  const card = document.getElementById('onboarding-checklist-card');
  const summary = document.getElementById('onboarding-checklist-summary');
  const itemsEl = document.getElementById('onboarding-checklist-items');
  if (!card || !summary || !itemsEl) return;
  const items = Array.isArray(data.items) ? data.items : [];
  const status = data.summary?.status || 'in_progress';
  const unavailable = items.filter(item => item.review_state === 'unavailable' || item.check_state === 'unavailable').length;
  const badge = checklistStatusBadge(unavailable ? 'unavailable' : status);
  summary.className = `setup-check-badge ${badge.className}`;
  const complete = items.filter(item => item.complete === true && item.review_state !== 'unavailable' && item.check_state !== 'unavailable').length;
  summary.textContent = `${complete}/${data.summary?.total || items.length} complete · ${unavailable ? `${unavailable} ${unavailable === 1 ? 'check' : 'checks'} unavailable` : badge.label}`;
  const visibleItems = items.filter(item => item.complete !== true || item.review_state === 'unavailable' || item.check_state === 'unavailable');
  card.dataset.hasTasks = String(visibleItems.length > 0);
  settleChecklist(activeCtx);
  itemsEl.innerHTML = visibleItems.map(item => {
    const itemBadge = checklistStatusBadge(item.check_state === 'unavailable' ? 'unavailable' : item.review_state || item.status);
    // `item.status` (not the checklist-file `acknowledged` flag) is the authoritative signal for
    // whether the two manual-ack items still need action: it is derived live from
    // currentSafetyAcceptance()/currentBetaPrivacyConsent() (see lib/onboarding-checklist.js), so
    // a withdrawn/stale/corrupt consent always re-shows this action even if the checklist file
    // still has a stale `acknowledged: true` from before.
    const unavailable = item.review_state === 'unavailable' || item.check_state === 'unavailable';
    const canAck = !unavailable && item.source === 'manual_ack' && item.status === 'needs_ack';
    const canDismiss = !unavailable && isDismissibleChecklistItem(item);
    return `
      <div class="onboarding-checklist-item ${itemBadge.className}">
        <div>
          <strong>${escapeHtml(item.label || item.id)}</strong>
          <p>${escapeHtml(item.action || '')}</p>
        </div>
        <div class="setup-check-actions">
          <span class="setup-check-badge ${itemBadge.className}">${escapeHtml(item.review_label || itemBadge.label)}</span>
          ${canAck ? `<button type="button" class="btn secondary small" data-action="ack-onboarding-checklist" data-item-id="${escapeAttr(item.id)}">${item.id === 'safety-language-reviewed' ? 'Accept' : 'Acknowledge'}</button>` : ''}
          ${canDismiss ? `<button type="button" class="btn secondary small" data-action="dismiss-onboarding-checklist" data-item-id="${escapeAttr(item.id)}">Dismiss</button>` : ''}
        </div>
      </div>
    `;
  }).join('') || '<p class="section-desc">All first-run checklist items are complete.</p>';
  itemsEl.querySelectorAll('button').forEach(button => checklistControlContexts.set(button, renderedContext));
}

async function loadOnboardingChecklist() {
  const state = activeCtx?.state || appState;
  state.checklistRenderedContext = null;
  const generation = state.checklistGeneration = (state.checklistGeneration || 0) + 1;
  document.getElementById('onboarding-checklist-items')?.replaceChildren();
  const card = document.getElementById('onboarding-checklist-card');
  if (card) { card.hidden = true; delete card.dataset.hasTasks; }
  settleChecklist(activeCtx);
  if (!isFirstRunChecklistEligible(state)) return;
  const registryGeneration = state.registryReadinessGeneration;
  const registryScope = state.registryReadinessScope;
  const request = call('captureRequestContext', ['terrarium']);
  const current = () => generation === state.checklistGeneration
    && registryGeneration === state.registryReadinessGeneration
    && registryScope === state.registryReadinessScope
    && isFirstRunChecklistEligible(state)
    && call('requestContextIsCurrent', request) !== false;
  const contextLabel = document.getElementById('onboarding-checklist-context');
  if (contextLabel) contextLabel.textContent = 'Setup tasks across enclosures';
  try {
    const resp = await fetch(apiPathForTerrarium('/api/onboarding-checklist', request?.terrarium));
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(data.error || 'Failed to load onboarding checklist');
    if (!current()) return;
    renderOnboardingChecklist(data, { request, generation, registryGeneration, registryScope });
  } catch (_) {
    if (!current()) return;
    const card = document.getElementById('onboarding-checklist-card');
    if (card) { card.dataset.hasTasks = 'true'; settleChecklist(activeCtx); }
    const summary = document.getElementById('onboarding-checklist-summary');
    if (summary) { summary.textContent = 'Check unavailable'; summary.className = 'setup-check-badge info'; }
    const items = document.getElementById('onboarding-checklist-items');
    if (items) items.innerHTML = '<p role="alert">Setup checklist could not be loaded. Other enclosure sources remain available.</p><button type="button" class="btn secondary small" data-checklist-retry>Retry checklist</button>';
  }
}

function checklistContextCurrent(context) {
  const state = activeCtx?.state || appState;
  return !!context && context === state.checklistRenderedContext && context.generation === state.checklistGeneration
    && context.registryGeneration === state.registryReadinessGeneration
    && context.registryScope === state.registryReadinessScope
    && isFirstRunChecklistEligible(state)
    && !!context.request && call('requestContextIsCurrent', context.request) !== false;
}

async function acknowledgeOnboardingChecklistItem(itemId, context = (activeCtx?.state || appState).checklistRenderedContext) {
  if (!itemId || !checklistContextCurrent(context)) return;
  const { request } = context;
  try {
    const resp = await fetch(apiPathForTerrarium('/api/onboarding-checklist/ack', request.terrarium), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ itemId })
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(data.error || 'Failed to update checklist');
    if (!checklistContextCurrent(context)) return;
    renderOnboardingChecklist(data, context);
    showToast('Checklist updated.', 'success');
  } catch (err) {
    if (!checklistContextCurrent(context)) return;
    showToast(err.message, 'error');
  }
}

// Permanently dismisses one incomplete, purely-optional checklist item (see
// `isDismissibleChecklistItem`) so a keeper who has decided not to address it (e.g. email
// recovery on a install that will stay setup-token-only) can clear it from the first-run
// checklist without acknowledging or completing it. Mirrors `acknowledgeOnboardingChecklistItem`'s
// request/re-render/toast shape, but posts to the dismiss endpoint and never opens a review
// dialog -- optional items have no consent content to review.
async function dismissOnboardingChecklistItem(itemId, context = (activeCtx?.state || appState).checklistRenderedContext) {
  if (!itemId || !checklistContextCurrent(context)) return;
  const { request } = context;
  try {
    const resp = await fetch(apiPathForTerrarium('/api/onboarding-checklist/dismiss', request.terrarium), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ itemId })
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(data.error || 'Failed to dismiss checklist item');
    if (!checklistContextCurrent(context)) return;
    renderOnboardingChecklist(data, context);
    showToast('Checklist item dismissed.', 'success');
  } catch (err) {
    if (!checklistContextCurrent(context)) return;
    showToast(err.message, 'error');
  }
}

function renderSetupValidation(data, focusKey = null) {
  const body = document.getElementById('setup-validation-body');
  if (!body) return;
  body.innerHTML = setupValidation.buildSetupValidationHtml(data, escapeHtml);
  const refresh = document.getElementById('btn-refresh-setup-validation');
  if (focusKey && document.activeElement === refresh) {
    const row = Array.from(body.querySelectorAll('[data-setup-check-id]')).find(row =>
      row.dataset.setupCheckId === focusKey.checkId && row.dataset.setupTerrariumId === focusKey.terrariumId);
    const passed = row?.closest('.setup-passed-checks');
    (passed?.querySelector('summary') || row?.querySelector('button') || refresh)?.focus({ preventScroll: true });
  }
}

async function loadSetupValidation(options = {}) {
  const body = document.getElementById('setup-validation-body');
  if (!body) return;
  const focused = document.activeElement?.closest('[data-setup-check-id]');
  const focusKey = options.focusKey || (focused && body.contains(focused)
    ? { checkId: focused.dataset.setupCheckId, terrariumId: focused.dataset.setupTerrariumId } : null);
  if (body.contains(document.activeElement)) document.getElementById('btn-refresh-setup-validation')?.focus({ preventScroll: true });
  body.innerHTML = evidenceLoading('Loading setup checks…');
  const request = call('captureRequestContext', ['terrarium']);
  const state = activeCtx?.state || appState;
  const generation = state.setupValidationGeneration = (state.setupValidationGeneration || 0) + 1;
  const current = () => generation === state.setupValidationGeneration && call('requestContextIsCurrent', request) !== false;
  try {
    const resp = await fetch('/api/setup-checks');
    if (options.verifyRestore && resp.redirected) throw new Error('Failed to load setup validation');
    const data = await resp.json().catch(() => null);
    if (!resp.ok || !data) throw new Error(data?.error || 'Failed to load setup validation');
    if (options.verifyRestore && (!Array.isArray(data?.global_checks) || !Array.isArray(data?.terrariums))) {
      throw new Error('Incomplete setup checks');
    }
    if (!current()) return;
    renderSetupValidation(data, focusKey);
    return true;
  } catch (err) {
    if (!current()) return;
    body.innerHTML = `<p class="section-desc">Could not load setup validation: ${escapeHtml(err.message)}</p>`;
  }
}

async function retestSetupCheck(checkId, btn = null) {
  if (!checkId) return;
  const terrariumId = btn?.dataset?.terrariumId || appState.activeTerrarium;
  const request = call('captureRequestContext', ['terrarium']);
  const state = activeCtx?.state || appState;
  const generation = state.setupValidationGeneration;
  const current = () => generation === state.setupValidationGeneration && call('requestContextIsCurrent', request) !== false;
  const originalText = btn?.textContent;
  const focusKey = btn === document.activeElement ? { checkId, terrariumId: btn.dataset.terrariumId || '' } : null;
  if (focusKey) document.getElementById('btn-refresh-setup-validation')?.focus({ preventScroll: true });
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Retesting…';
  }
  try {
    const resp = await fetch(apiPathForTerrarium('/api/setup-checks/retest', terrariumId), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ checkId })
    });
    const data = await resp.json().catch(() => null);
    if (!resp.ok || !data) throw new Error(data?.error || 'Setup retest failed');
    if (!current()) return;
    const reviewStatus = data.check_state === 'unavailable' ? 'unavailable' : data.status;
    showToast(`${data.label || checkId}: ${setupValidation.setupStatusLabel(reviewStatus)}`, reviewStatus === 'error' ? 'error' : reviewStatus === 'warning' ? 'warning' : 'info');
    await loadSetupValidation({ focusKey });
  } catch (err) {
    if (!current()) return;
    showToast(err.message, 'error');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = originalText || 'Retest';
    }
  }
}

function setupSetupValidationControls({ signal } = {}) {
  const options = signal ? { signal } : undefined;
  document.getElementById('btn-refresh-setup-validation')?.addEventListener('click', loadSetupValidation, options);
  document.getElementById('setup-validation-body')?.addEventListener('click', event => {
    const btn = event.target.closest('[data-action="setup-retest"]');
    if (!btn) return;
    retestSetupCheck(btn.dataset.checkId, btn);
  }, options);
}

function setupOnboardingChecklistControls({ signal } = {}) {
  settleChecklist(activeCtx);
  const options = signal ? { signal } : undefined;
  document.getElementById('btn-view-setup-checklist')?.addEventListener('click', async () => {
    const proceed = await call('confirmDiscardSettingsChanges', { reason: 'view the first-run checklist' });
    if (!proceed) return;
    call('switchTab', 'tab-overview');
    call('syncStateToUrl', appState.selectedDate, 'tab-overview', appState.activeTerrarium);
    document.getElementById('tab-overview-heading')?.focus();
  }, options);
  document.getElementById('onboarding-checklist-items')?.addEventListener('click', event => {
    if (event.target.closest('[data-checklist-retry]')) { loadOnboardingChecklist(); return; }
    const ackBtn = event.target.closest('[data-action="ack-onboarding-checklist"]');
    if (ackBtn) {
      acknowledgeOnboardingChecklistItem(ackBtn.dataset.itemId, checklistControlContexts.get(ackBtn) || null);
      return;
    }
    const dismissBtn = event.target.closest('[data-action="dismiss-onboarding-checklist"]');
    if (dismissBtn) dismissOnboardingChecklistItem(dismissBtn.dataset.itemId, checklistControlContexts.get(dismissBtn) || null);
  }, options);
}

export function bindOnboardingControls(ctx, ports = {}, { signal } = {}) {
  if (ctx) init(ctx);
  const options = signal ? { signal } : undefined;
  const doc = ctx?.deps?.document || (typeof document !== 'undefined' ? document : null);
  const btnOpenOnboarding = doc?.getElementById('btn-open-onboarding');
  if (btnOpenOnboarding) {
    btnOpenOnboarding.addEventListener('click', () => openOnboarding(false), options);
  }
  setupOnboardingWizard({ signal });
  setupSetupValidationControls({ signal });
  setupOnboardingChecklistControls({ signal });
}

export {
  setOnboardingError,
  clearOnboardingError,
  openOnboarding,
  closeOnboarding,
  isOnboardingDirty,
  setupOnboardingWizard,
  buildOnboardingPayload,
  renderOnboardingChecklist,
  loadOnboardingChecklist,
  acknowledgeOnboardingChecklistItem,
  dismissOnboardingChecklistItem,
  loadSetupValidation,
  setupSetupValidationControls,
  setupOnboardingChecklistControls
};
