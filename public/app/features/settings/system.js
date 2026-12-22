/* v8 ignore start -- Settings form orchestration extracted from public/app.js; covered by smoke/visual and app integration tests. */
import { appState } from '../../app-state.js';
import { captureRegistryWrite } from '../terrarium-manager/registry.js';
import { recordWriteReady } from '../evidence/record-actor.js';
import { SINGLE_EMOJI_PATTERN, TERRARIUM_THEMES } from './constants.js';
import { pendingConfigCheck, saveScopedConfig } from './config-reconciliation.js';
import {
  validateFieldGroup,
  bindLiveValidityClearing
} from '../../core/form-validation.js';
import {
  beginSettingsWrite,
  captureSettingsContext,
  finishSettingsWrite,
  getCleanSettingsSnapshot,
  hasPendingSettingsWrite,
  isSettingsFormDirty,
  markSettingsFormClean,
  registerSettingsInvalidationHook,
  resumeMissingSettingsLoads,
  resetSettingsDirtyTrackers,
  setDashboardConfigControlsEnabled,
  setSensorAssignmentControlsEnabled,
  settingsContextIsCurrent,
  snapshotFormFields,
  shouldRefreshBaselineTargetsAfterConfigSave,
  updateSettingsDirtyIndicator,
  updateBaselineFormSaveAvailability
} from './state.js';

let activeCtx = null;
let editorOwner = null;

// A missing form control must never silently clobber a saved setting on submit: return the control's
// value when it exists (honouring a legitimately empty value), otherwise the caller-supplied fallback,
// which preserves the current config. Guards the same silent-clobber hazard as the checkbox above —
// e.g. a missing upload-instructions textarea would otherwise erase saved instructions.
export function readControlValue(id, whenAbsent) {
  const el = document.getElementById(id);
  return el ? el.value : whenAbsent;
}

export function init(ctx) {
  activeCtx = ctx;
  registerSettingsInvalidationHook(releaseBrandingEditor);
  return ctx;
}

function releaseBrandingEditor() {
  editorOwner = null;
  const form = document.getElementById('terrarium-branding-form');
  if (!form?.dataset.saving) return;
  delete form.dataset.saving;
  setDashboardConfigControlsEnabled(true);
  const button = form.querySelector('button[type="submit"]');
  if (button) button.textContent = 'Save Dashboard Configuration';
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

// Per-field Dashboard Configuration validation, aligned with the server rules in
// lib/services/terrariums.js (name required; icon must be a single emoji; theme must be known).
function brandingFieldMessage(field) {
  if (field.id === 'terrarium-display-name') {
    return field.value.trim() ? '' : 'Terrarium name is required.';
  }
  if (field.id === 'terrarium-icon') {
    const icon = field.value.trim();
    return icon && !SINGLE_EMOJI_PATTERN.test(icon) ? 'Use a single emoji, or leave this blank.' : '';
  }
  if (field.id === 'terrarium-theme') {
    return TERRARIUM_THEMES.has(field.value) ? '' : 'Choose a valid color theme.';
  }
  return '';
}

function brandingFields() {
  return ['terrarium-display-name', 'terrarium-icon', 'terrarium-theme']
    .map(id => document.getElementById(id))
    .filter(Boolean);
}

function validateBrandingForm({ focus = true } = {}) {
  return validateFieldGroup(brandingFields(), brandingFieldMessage, { focus });
}

// Bind live clearing once so a Dashboard Configuration error clears as the keeper edits and is
// re-shown on blur. Called from the branding form wiring.
function bindBrandingFormValidation() {
  const form = document.getElementById('terrarium-branding-form');
  if (!form) return;
  bindLiveValidityClearing(form, target => {
    const managed = target && ['terrarium-display-name', 'terrarium-icon', 'terrarium-theme'].includes(target.id);
    return managed ? brandingFieldMessage(target) : null;
  });
}

export function populateBrandingForm(t = call('getActiveTerrarium'), { force = false } = {}) {
  if (!t) return;
  if (!force && isSettingsFormDirty('dashboardConfig')) return;
  const nameInput = document.getElementById('terrarium-display-name');
  const iconInput = document.getElementById('terrarium-icon');
  const themeInput = document.getElementById('terrarium-theme');
  const cameraPrefixInput = document.getElementById('terrarium-camera-prefix');
  if (nameInput) {
    nameInput.value = t.name || '';
    nameInput.placeholder = `e.g. ${t.name || 'Enclosure Name'}`;
  }
  if (iconInput) {
    iconInput.value = t.icon || '';
    iconInput.placeholder = `e.g. ${call('getTerrariumEmoji', t)}`;
  }
  if (themeInput) {
    themeInput.value = TERRARIUM_THEMES.has(t.theme) ? t.theme : 'tropical';
  }
  if (cameraPrefixInput) {
    cameraPrefixInput.value = t.camera_prefix || '';
    cameraPrefixInput.placeholder = t.camera_prefix || 'e.g. Cloud Forest 4k';
  }
  const cameraToggle = document.getElementById('edit-terrarium-camera');
  const sensorsToggle = document.getElementById('edit-terrarium-sensors');
  if (cameraToggle) cameraToggle.checked = t.has_camera !== false;
  if (sensorsToggle) sensorsToggle.checked = t.has_sensors !== false;
  bindBrandingFormValidation();
  markSettingsFormClean('dashboardConfig');
}

const brandingWrites = new Map();

const brandingKeys = {
  'terrarium-display-name': 'name', 'terrarium-icon': 'icon', 'terrarium-theme': 'theme',
  'terrarium-camera-prefix': 'cameraPrefix', 'edit-terrarium-camera': 'hasCamera', 'edit-terrarium-sensors': 'hasSensors'
};

function brandingEdits(editor) {
  const clean = getCleanSettingsSnapshot('dashboardConfig');
  if (!clean || !editor.isConnected) return [];
  return snapshotFormFields(editor).flatMap(field => {
    const before = clean.find(item => item.key === field.key);
    const input = editor.elements.namedItem(field.key);
    const property = 'checked' in field ? 'checked' : 'value';
    return input && before && Object.hasOwn(brandingKeys, field.key) && before[property] !== field[property]
      ? [{ input, property, value: input[property], key: brandingKeys[field.key], submitted: field[property] }] : [];
  });
}

// A registry read can precede a late commit. Rebase edits for display, then
// send only those fields on the next save so other changes stay intact.
function reconcileBrandingReturn(editor, saved) {
  const changes = brandingEdits(editor);
  populateBrandingForm(saved, { force: true });
  for (const { input, property, value } of changes) input[property] = value;
  updateSettingsDirtyIndicator();
  call('applyTerrariumSettings');
}

// A failed reply can hide a committed rename. Reuse the registry refresh,
// keeping the write hold if that read is inconclusive. Never repeat the PATCH.
async function recoverBrandingReceipt({ publish, sameActor, editor, terrarium }) {
  appState.registryRefreshRequired = true;
  try {
    if (!await publish(null, 'Dashboard save status unknown.') || !sameActor()) return;
    call('populateSwitcher', appState.activeTerrarium);
    const saved = appState.terrariumsRegistry.find(row => row.id === terrarium);
    if (saved && terrarium === appState.activeTerrarium) reconcileBrandingReturn(editor, saved);
    showToast('Dashboard save interrupted. Review the refreshed settings before saving again.', 'info');
  } catch (error) {
    if (sameActor()) showToast(error.message, 'error');
  }
}

export async function saveTerrariumBranding(e) {
  e.preventDefault();
  const terrarium = appState.activeTerrarium;
  if (!terrarium || e.target.dataset.saving || appState.demoModeActive) return;
  if (brandingWrites.get(terrarium)?.()) {
    showToast('Wait for the earlier dashboard save to finish, then review your edits.', 'info');
    return;
  }
  const editor = e.target;
  const epoch = appState.evidenceEpoch;
  const originalName = call('getTerrariumName') || terrarium;
  const { sameActor, ready, publish } = captureRegistryWrite(appState, () => call('replaceRemovedSelection'));
  const current = () => sameActor() && terrarium === appState.activeTerrarium && epoch === appState.evidenceEpoch && editor.isConnected;
  const btnSave = e.target.querySelector('button[type="submit"]');
  const validation = validateBrandingForm({ focus: true });
  if (!validation.ok) {
    showToast(validation.message, 'error');
    return;
  }

  const patch = Object.fromEntries(brandingEdits(editor).map(({ key, submitted }) => [key, submitted]));
  if (!Object.keys(patch).length) {
    showToast('No dashboard changes to save.', 'info');
    return;
  }
  const sensorAssignmentDirty = isSettingsFormDirty('sensorAssignment');
  let refreshSensorAssignmentAfterSave = !sensorAssignmentDirty;
  let sensorDisableDiscardConfirmed = false;
  if (sensorAssignmentDirty && patch.hasSensors === false) {
    const discardSensorAssignment = await call('showConfirmDialog', {
      title: 'Disable sensors with unsaved assignments?',
      message: 'You have unsaved Sensor Assignment changes. Disable sensors and discard those unsaved probe edits?',
      icon: '⚠️',
      confirmLabel: 'Disable sensors',
      cancelLabel: 'Review assignments',
      variant: 'danger'
    });
    if (!discardSensorAssignment || !current()) return;
    refreshSensorAssignmentAfterSave = true;
    sensorDisableDiscardConfirmed = true;
    setSensorAssignmentControlsEnabled(false);
  }

  brandingWrites.set(terrarium, sameActor);
  editorOwner = sameActor;
  editor.dataset.saving = 'true';
  if (btnSave) {
    btnSave.disabled = true;
    btnSave.textContent = 'Saving...';
  }
  setDashboardConfigControlsEnabled(false);

  let saveSucceeded = false;
  let awaitingReceipt = false;
  try {
    if (!ready(activeCtx)) return;
    awaitingReceipt = true;
    const resp = await fetch(`/api/terrariums/${encodeURIComponent(terrarium)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch)
    });

    if (!resp.ok) {
      awaitingReceipt = resp.status >= 500;
      const errData = await resp.json().catch(() => ({}));
      throw new Error(errData.error || 'Failed to save terrarium branding');
    }

    const data = await resp.json();
    awaitingReceipt = false;
    if (!await publish(data, 'Dashboard configuration saved.') || !sameActor()) return;
    call('populateSwitcher', appState.activeTerrarium);
    const saved = appState.terrariumsRegistry.find(row => row.id === terrarium);
    if (!current() || !saved) {
      if (saved && terrarium === appState.activeTerrarium) reconcileBrandingReturn(editor, saved);
      showToast(`Dashboard configuration saved for ${originalName}.`, 'success');
      return;
    }
    saveSucceeded = true;
    call('applyTerrariumSettings');
    if (call('getActiveTabId') === 'tab-settings' && refreshSensorAssignmentAfterSave) {
      if (isSettingsFormDirty('sensorAssignment') && !sensorDisableDiscardConfirmed) {
        const refreshDirtySensors = await call('showConfirmDialog', {
          title: 'Refresh Sensor Assignment?',
          message: 'Sensor Assignment changed while Dashboard Configuration was saving. Refresh the sensor card and discard those unsaved probe edits?',
          icon: '⚠️',
          confirmLabel: 'Refresh sensor card',
          cancelLabel: 'Keep editing assignments',
          variant: 'danger'
        });
        if (!current()) return;
        if (refreshDirtySensors) call('loadSensorAssignment', { admit: true });
      } else {
        if (sensorDisableDiscardConfirmed) call('loadSensorAssignment', { admit: true });
        else call('loadSensorAssignment');
      }
    }
    populateBrandingForm(call('getActiveTerrarium'), { force: true });
    showToast('Dashboard configuration saved!', 'success');
  } catch (err) {
    if (awaitingReceipt && sameActor()) {
      await recoverBrandingReceipt({ publish, sameActor, editor, terrarium });
      return;
    }
    if (sameActor()) showToast(current() ? err.message : `Dashboard configuration for ${originalName}: ${err.message}`, 'error');
  } finally {
    if (brandingWrites.get(terrarium) === sameActor) brandingWrites.delete(terrarium);
    if (editorOwner === sameActor) releaseBrandingEditor();
    if (current()) {
      if (sensorDisableDiscardConfirmed && !saveSucceeded) setSensorAssignmentControlsEnabled(true);
      if (sensorDisableDiscardConfirmed && saveSucceeded) resetSettingsDirtyTrackers(['sensorAssignment']);
    }
  }
}

function configStatus(message) {
  const status = document.getElementById('config-form-status');
  if (status) {
    status.hidden = !message;
    status.textContent = message;
  }
}

function applyTemperatureConfig(savedConfig, saveTerrarium) {
  const previousTemperatureUnit = call('temperatureUnit');
  appState.currentConfig = savedConfig;
  appState.currentConfigTerrarium = saveTerrarium;
  const nextTemperatureUnit = call('temperatureUnit');
  call('updateTargetTemperatureControls');
  const baselineDirty = isSettingsFormDirty('enclosureBaseline');
  const shouldRefreshBaselineTargets = shouldRefreshBaselineTargetsAfterConfigSave({
    baseline: appState.currentBaseline,
    baselineTerrarium: appState.baselineFormTerrarium,
    saveTerrarium,
    activeTabId: call('getActiveTabId'),
    baselineDirty
  });
  if (shouldRefreshBaselineTargets) {
    call('populateEnvironmentTargetFields', appState.currentBaseline.environment_targets || {});
    markSettingsFormClean('enclosureBaseline');
    call('refreshUnitSensitiveBaselineDisplays', saveTerrarium);
  } else if (appState.baselineFormTerrarium === saveTerrarium && baselineDirty) {
    if (previousTemperatureUnit !== nextTemperatureUnit) {
      call('convertTargetTemperatureInputsUnit', previousTemperatureUnit, nextTemperatureUnit);
    }
  } else {
    call('refreshUnitSensitiveBaselineDisplays', saveTerrarium);
  }
  // Remember the server value as the comparison point without replacing a newer
  // edit, or a draft which differs from what we found during reconciliation.
  const unit = document.getElementById('temperature-unit');
  const draft = unit?.value;
  if (unit) unit.value = savedConfig.temperatureUnit;
  markSettingsFormClean('systemEngine');
  if (unit) unit.value = draft;
  updateSettingsDirtyIndicator();
  updateBaselineFormSaveAvailability();
  if (call('getActiveTabId') === 'tab-trends') call('loadTrends');
}

export function setupSystemSettingsControls() {
  const configForm = document.getElementById('config-form');
  if (!configForm || configForm.dataset.settingsSystemBound === 'true') return;
  configForm.dataset.settingsSystemBound = 'true';
  configForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!recordWriteReady(activeCtx)) return;
    const saveTerrarium = appState.activeTerrarium;
    if (!saveTerrarium || !appState.currentConfig || appState.currentConfigTerrarium !== saveTerrarium || hasPendingSettingsWrite(saveTerrarium)) {
      showToast(`System settings for ${call('getTerrariumName')} are still loading. Wait for the form to refresh before saving.`, 'error');
      return;
    }
    const ctx = activeCtx;
    const check = pendingConfigCheck(ctx);
    if (check === 'overviewSensor') {
      configStatus('Check the Overview reading display before saving the temperature unit.');
      return;
    }
    const btnSave = configForm.querySelector('button[type="submit"]');
    const value = readControlValue('temperature-unit', appState.currentConfig.temperatureUnit) || 'c';

    beginSettingsWrite(saveTerrarium);
    const saveCtx = captureSettingsContext(['terrarium']);
    const current = () => activeCtx === ctx && settingsContextIsCurrent(saveCtx);
    try {
      configStatus('');
      if (btnSave) {
        btnSave.disabled = true;
        btnSave.textContent = check ? 'Checking…' : 'Saving...';
      }
      const result = await saveScopedConfig(ctx, saveCtx, 'temperatureUnit', value, current);
      if (!result || !current()) return;
      if (result.kind === 'rejected') return showToast('Configuration could not be saved.', 'error');
      if (result.config) applyTemperatureConfig(result.config, saveTerrarium);
      if (result.kind === 'saved') showToast('Settings saved successfully!', 'success');
      else configStatus(result.message);
    } catch {
      if (current()) showToast('Configuration could not be saved.', 'error');
    } finally {
      finishSettingsWrite(saveTerrarium);
      await resumeMissingSettingsLoads(saveTerrarium);
      if (btnSave && current() && pendingConfigCheck(ctx) === 'temperatureUnit') {
        btnSave.textContent = 'Check temperature unit';
      }
    }
  });
}
