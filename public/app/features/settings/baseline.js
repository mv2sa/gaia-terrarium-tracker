/* v8 ignore start -- Baseline Settings DOM orchestration extracted from public/app.js; covered by smoke/visual and app integration tests. */
import { appState } from '../../app-state.js';
import { holdEditor } from './editor-hold.js';
import * as environmentTargets from '../../domain/environment-targets.js';
import * as scheduleTime from '../../domain/schedule-time.js';
import { inventoryDraft, populateInventoryGroup, soilFields, crewFields, plantFields } from './inventory-editor.js';
import { baselinePatch, loadedRevision, hasCollapsedLighting, rememberScheduleRow, scheduleRowsForDraft, savedSettings, revisionHeader, unknownSave, conflictingSave } from './baseline-patch.js';
import { classifyResidentContext, residentContextErrorCopy } from '../../domain/resident-context.js';
import { bindSettingsRoster } from '../residents/roster-scope.js';
import { captureRecordActor, recordAccessChanged, recordWriteReady } from '../evidence/record-actor.js';
import { blockingReasons } from '../../core/unload-guard.js';
import { showStatusToast } from '../../core/ui-primitives.js';
import { whenShellVisible } from '../../core/loading-splash.js';
import { invalidateLifecycleDialog } from '../residents/lifecycle-dialogs.js';
import {
  applyFieldValidity
} from '../../core/form-validation.js';
import {
  activeSettingsFormsAreReady,
  beginSettingsWrite,
  captureSettingsContext,
  confirmDiscardSettingsChanges,
  finishSettingsWrite,
  hasPendingSettingsWrite,
  isSettingsFormDirty,
  loadedBaselineForms as loadedForms,
  lockBaselineForm,
  markSettingsFormClean,
  reapplyBaselinePanelControlState,
  registerSettingsInvalidationHook,
  resetSettingsDirtyTrackers,
  refreshSettingsFormsForTerrarium,
  setBaselineFormSaveReady,
  settingsReadStatus,
  trackRosterRetryFocus,
  settingsContextIsCurrent,
  settingsFormsNeedReloadForTerrarium,
  updateBaselineFormSaveAvailability,
  updateSettingsDirtyIndicator
} from './state.js';
import {
  clearBaselineValidationError,
  bindBaselineValidation,
  validateBaselineFormFields,
  validateBaselineScheduleRows,
  baselineScheduleIssues,
  baselineFieldIssues,
  rejectBaselineSave,
  scheduleConflict,
  announceBaselineError,
  focusBaselineField
} from './baseline-validation.js';
import { smartPlugScheduleSaved, smartPlugScheduleUncertain, syncSmartPlugSync } from './smart-plug-sync.js';
import {
  populateHardwareCards, collectHardwareCardsDraft, initialHardwareCardsDraft, isHardwareCardsModeActive,
  legacyScheduleSnapshot, prepareHardwareSave
} from './hardware-cards.js';
import {
  initBaskingProbes,
  resetBaskingProbes,
  populateBaskingProbes,
  collectBaskingProbesDraft,
  maybeRefreshBaskingProbesDiscovery
} from './basking-probes.js';

let activeCtx = null;
let scheduleAddBound = false;
const displayedTemperatures = new WeakMap();
let baselineRead = 0;

export function init(ctx) {
  activeCtx = ctx;
  if (!appState.baselineFormTerrarium) bindSettingsRoster(appState, null);
  registerSettingsInvalidationHook(clearResidentRosters);
  initBaskingProbes(ctx);
  if (!scheduleAddBound && typeof document !== 'undefined') {
    scheduleAddBound = true;
    document.addEventListener('click', event => {
      const btn = event.target?.closest?.('[data-schedule-add]');
      if (!btn) return;
      const tableId = btn.getAttribute('data-schedule-add');
      if (tableId === 'table-main-lights' || tableId === 'table-uvb-lights') {
        addLightsRow(tableId);
      } else if (tableId === 'table-fogger' || tableId === 'table-ventilation') {
        addDescRow(tableId);
      } else if (tableId === 'table-mist-king') {
        addMistRow(tableId);
      }
      updateSettingsDirtyIndicator();
    });
  }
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

function escapeAttr(...args) { return call('escapeAttr', ...args); }
function showToast(...args) { return call('showToast', ...args); }
function reportValidationError(message) {
  showStatusToast(dep('showToast') || action('showToast'), document.getElementById('baseline-validation-error'),
    message, 'error', () => announceBaselineError(message));
}
function renderErrorState(...args) { return call('renderErrorState', ...args) || ''; }
function apiPathForTerrarium(...args) { return call('apiPathForTerrarium', ...args); }
function getTerrariumName(...args) { return call('getTerrariumName', ...args); }
function temperatureUnit(...args) { return call('temperatureUnit', ...args); }
function temperatureUnitLabel(...args) { return call('temperatureUnitLabel', ...args); }
function convertTempC(...args) { return call('convertTempC', ...args); }
function loadTrends(...args) { return call('loadTrends', ...args); }
function populateSwitcher(...args) { return call('populateSwitcher', ...args); }
function applyTerrariumSettings(...args) { return call('applyTerrariumSettings', ...args); }
function getActiveTabId(...args) { return call('getActiveTabId', ...args); }
function renderResidentRoster(...args) { return call('renderResidentRoster', ...args); }
function renderCareProfiles(...args) { return call('renderCareProfiles', ...args); }
function collectResidentsForBaseline(...args) { return call('collectResidentsForBaseline', ...args); }
function collectCareProfilesForBaseline(...args) { return call('collectCareProfilesForBaseline', ...args); }

function clearResidentRosters() {
  bindSettingsRoster(appState, null);
  for (const id of ['resident-roster', 'resident-roster-archived', 'resident-roster-status']) {
    document.getElementById(id)?.replaceChildren();
  }
  for (const id of ['resident-roster-archived-section', 'btn-start-succession', 'resident-roster-topology-note']) {
    const el = document.getElementById(id);
    if (el) el.hidden = true;
  }
  const add = document.getElementById('btn-add-resident');
  if (add) {
    add.disabled = true;
    delete add.dataset.hydraPanelDisabled;
    // A hidden description is still read by assistive technology. Only a successful
    // legacy roster read can establish that the compatibility explanation applies.
    add.removeAttribute('aria-describedby');
  }
}

const markdownHolds = new WeakMap();
function markMarkdownOnly(terrariumId) {
  const form = document.getElementById('baseline-form');
  if (!form) return;
  loadedForms.delete(form);
  form.dataset.markdownOnly = terrariumId;
  if (!markdownHolds.has(form)) markdownHolds.set(form, holdEditor(form));
  if (!document.getElementById('baseline-markdown-notice')) {
    const notice = document.createElement('p');
    notice.id = 'baseline-markdown-notice';
    notice.className = 'section-desc';
    notice.setAttribute('role', 'status');
    notice.textContent = 'This enclosure has a text-only baseline. Restore a JSON baseline to edit enclosure settings.';
    form.before(notice);
  }
  updateBaselineFormSaveAvailability();
  return 'markdown-only';
}

function releaseMarkdownHold(form) {
  if (!form) return;
  markdownHolds.get(form)?.();
  markdownHolds.delete(form);
  delete form.dataset.markdownOnly;
}

export async function loadBaseline({ requireRevision = false, rosterRetry = false } = {}) {
  if (recordAccessChanged(activeCtx)) return;
  const sameActor = captureRecordActor(activeCtx);
  const ctx = captureSettingsContext(['terrarium']);
  const terrariumId = ctx.terrarium;
  if (appState.baselineFormTerrarium === terrariumId && blockingReasons().includes('resident-lifecycle')) return;
  if (hasPendingSettingsWrite(terrariumId)) return;
  if (appState.baselineFormTerrarium === terrariumId && isSettingsFormDirty('enclosureBaseline')) {
    const previousRead = baselineRead;
    const discard = await confirmDiscardSettingsChanges({ reason: 'reload enclosure settings', dirtyKeys: ['enclosureBaseline'], resetOnConfirm: false });
    if (!discard || previousRead !== baselineRead || !settingsContextIsCurrent(ctx) ||
        appState.baselineFormTerrarium !== terrariumId || hasPendingSettingsWrite(terrariumId)) return;
    resetSettingsDirtyTrackers(['enclosureBaseline']);
  }
  const read = ++baselineRead;
  const current = () => sameActor() && read === baselineRead && settingsContextIsCurrent(ctx);
  if (settingsContextIsCurrent(ctx)) {
    invalidateLifecycleDialog();
    clearResidentRosters();
    resetBaskingProbes();
    appState.currentBaseline = null;
    appState.baselineFormTerrarium = null;
    releaseMarkdownHold(document.getElementById('baseline-form'));
    settingsReadStatus('baseline', '', rosterRetry ? current : undefined);
    document.getElementById('baseline-schedule-error')?.remove();
    clearBaselineValidationError();
    setBaselineFormSaveReady(false);
    syncSmartPlugSync(activeCtx);
  }
  try {
    const url = apiPathForTerrarium('/api/baseline', terrariumId);
    const resp = requireRevision ? await fetch(url, { cache: 'no-store', redirect: 'error' }) : await fetch(url);
    // Read the body before branching on `resp.ok`: with the Evergreen cutover active, an
    // unavailable/ambiguous resident context is a typed 503 envelope
    // (`{ outcome, data: null, code, reason }`), not a bare error body. With the cutover off
    // (today's production default), this is always a plain non-envelope object and
    // `classifyResidentContext` returns null, so every branch below falls through to the
    // existing legacy behavior unchanged.
    const body = await resp.json().catch(() => null);
    if (!current()) return;
    if (hasPendingSettingsWrite(terrariumId)) return;
    if (body?.code === 'BASELINE_SCHEDULE_AMBIGUOUS') {
      settingsReadStatus('baseline', scheduleConflict);
      const notice = document.createElement('div');
      notice.id = 'baseline-schedule-error';
      notice.innerHTML = renderErrorState({ icon: '⚠️', title: 'Schedule entries could not be matched', message: scheduleConflict,
        retry: { label: 'Retry', onClick: 'loadBaseline()' } });
      document.getElementById('baseline-form')?.prepend(notice);
      return;
    }
    const classified = classifyResidentContext(body);
    if (resp.status === 503 && body?.code === 'RESIDENT_CONTEXT_UNAVAILABLE' && body.data === null &&
        body.reason === 'authority_unavailable' && resp.headers?.get?.('X-Baseline-State') === 'markdown-only') {
      return markMarkdownOnly(terrariumId);
    }
    if (classified?.outcome === 'unavailable' || classified?.outcome === 'ambiguous') {
      renderBaselineContextError(classified);
      return;
    }
    if (!resp.ok) throw new Error('Retry before editing or saving changes.');
    const data = classified ? classified.data : body;
    if (!data || typeof data !== 'object' || Array.isArray(data) ||
      (Object.hasOwn(data, 'bioactive') && typeof data.bioactive !== 'boolean')) {
      throw new Error('The response was incomplete or invalid. Retry before editing.');
    }
    const revision = loadedRevision(resp, data);
    if ((requireRevision || data.context_epoch) && !revision) throw new Error('The saved Settings version could not be verified.');
    appState.currentBaseline = data;
    appState.baselineFormTerrarium = terrariumId;
    populateBaselineForm(data, revision, Boolean(classified), hasCollapsedLighting(resp));
    markSettingsFormClean('enclosureBaseline');
    updateBaselineFormSaveAvailability();
    void maybeRefreshBaskingProbesDiscovery(terrariumId);
    return Boolean(revision && loadedForms.get(document.getElementById('baseline-form'))?.revision === revision);
  } catch (err) {
    if (!current()) return;
    clearResidentRosters();
    appState.currentBaseline = null;
    appState.baselineFormTerrarium = null;
    updateBaselineFormSaveAvailability();
    renderBaselineLoadError(err instanceof TypeError ? 'Check your connection and retry before editing.' : err.message);
  }
}

// This load runs in the background on every Settings visit, so report the failure inline in the
// same retryable surface as a resident-context fault. A toast is gone before it can be read and
// offers nothing to act on.
function renderBaselineLoadError(message) {
  renderRosterError('Baseline settings unavailable', message);
}

// Unavailable/ambiguous resident context means the whole baseline authority file could not be
// read/resolved (it is the same occupancy authority document) -- never render this as the calm
// "No active residents" empty state. `renderErrorState()` replaces the roster area (the most
// resident-adjacent visible section) with an explicit, retryable fault; other baseline sections
// simply stay unpopulated rather than guessing at partial data.
function renderBaselineContextError(classified) {
  const copy = residentContextErrorCopy(classified);
  appState.currentBaseline = null;
  appState.baselineFormTerrarium = null;
  renderRosterError(copy.title, copy.message);
}

function renderRosterError(title, message) {
  const roster = document.getElementById('resident-roster');
  if (roster) {
    roster.innerHTML = renderErrorState({ icon: '⚠️', title, message, retry: { label: 'Retry' } });
    const sameActor = captureRecordActor(activeCtx);
    const terrarium = appState.activeTerrarium;
    const retry = roster.querySelector('button');
    const current = () => sameActor() && appState.activeTerrarium === terrarium;
    retry?.addEventListener('focus', () => trackRosterRetryFocus(retry, current));
    retry?.addEventListener('click', () => {
      if (!retry.isConnected || !current()) return;
      void loadBaseline({ rosterRetry: true });
    });
  }
  settingsReadStatus('baseline', `${title}. ${message}`);
  updateBaselineFormSaveAvailability();
  // Give the newly revealed polite region a frame before publishing. A retry
  // or enclosure change removes the failed card and retires its announcement.
  const status = document.getElementById('resident-roster-status');
  const fault = roster?.querySelector('.error-state');
  if (status && fault) {
    const notice = document.createElement('span');
    notice.className = 'visually-hidden';
    status.replaceChildren(notice);
    whenShellVisible(() => requestAnimationFrame(() => requestAnimationFrame(() => {
      if (notice.isConnected && fault.isConnected && roster.contains(fault)) notice.textContent = `${title}. ${message}`;
    })));
  }
}

export function sourceLabelForEnvironmentTargets(source) {
  if (source === 'llm_generated') return 'AI generated, pending keeper save';
  if (source === 'generated_reviewed') return 'AI generated, keeper-reviewed';
  if (source === 'care_profile_applied') return 'Care profile range, pending keeper save';
  if (source === 'care_profile_reviewed') return 'Care profile range, keeper-reviewed';
  return 'manual';
}

export function setEnvironmentTargetSource(source) {
  appState.environmentTargetsSource = source || 'manual';
  const status = document.getElementById('target-source-status');
  if (status) status.textContent = `Source: ${sourceLabelForEnvironmentTargets(appState.environmentTargetsSource)}`;
}

export function persistedEnvironmentTargetSource(source = appState.environmentTargetsSource) {
  if (source === 'llm_generated') return 'generated_reviewed';
  if (source === 'care_profile_applied') return 'care_profile_reviewed';
  return source || 'manual';
}

export function formatTargetInputValue(value) {
  return environmentTargets.formatTargetInputValue(value);
}

function readTemperature(input, unit) {
  if (!input || input.value === '') return null;
  const displayed = displayedTemperatures.get(input);
  if (displayed?.text !== input.value) return temperatureDisplayValueToC(input.value, unit);
  const raw = displayed.celsius;
  return typeof raw === 'string' && raw.trim() && Number.isFinite(Number(raw)) ? Number(raw) : raw;
}

function displayTemperature(input, celsius, value) {
  input.value = formatTargetInputValue(value);
  displayedTemperatures.set(input, { text: input.value, celsius });
}

function temperatureDisplayValueToC(value, unit) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return null;
  const n = Number(value);
  return unit === 'f' ? (n - 32) * 5 / 9 : n;
}

function temperatureCToDisplayValue(value, unit) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return null;
  const c = Number(value);
  return unit === 'f' ? (c * 9 / 5) + 32 : c;
}

export function convertTargetTemperatureInputsUnit(fromUnit, toUnit) {
  const from = fromUnit === 'f' ? 'f' : 'c';
  const to = toUnit === 'f' ? 'f' : 'c';
  if (from === to) return;
  ['target-temp-day-min', 'target-temp-day-max', 'target-temp-night-min', 'target-temp-night-max', 'target-temp-basking-min', 'target-temp-basking-max']
    .forEach(id => {
      const input = document.getElementById(id);
      if (!input || input.value === '') return;
      const celsius = readTemperature(input, from);
      if (celsius === null) return;
      displayTemperature(input, celsius, temperatureCToDisplayValue(celsius, to));
    });
}

export function updateTargetTemperatureControls() {
  const unitLabel = temperatureUnitLabel();
  const examples = temperatureUnit() === 'f'
    ? { dayMin: 'e.g. 72', dayMax: 'e.g. 82', baskingMin: 'optional', baskingMax: 'optional' }
    : { dayMin: 'e.g. 22', dayMax: 'e.g. 28', baskingMin: 'optional', baskingMax: 'optional' };
  const labelText = {
    'target-temp-day-min-label': `Day Temp Min (${unitLabel})`,
    'target-temp-day-max-label': `Day Temp Max (${unitLabel})`,
    'target-temp-night-min-label': `Night Temp Min (${unitLabel})`,
    'target-temp-night-max-label': `Night Temp Max (${unitLabel})`,
    'target-temp-basking-min-label': `Basking Temp Min (${unitLabel})`,
    'target-temp-basking-max-label': `Basking Temp Max (${unitLabel})`
  };
  Object.entries(labelText).forEach(([id, text]) => {
    const label = document.getElementById(id);
    if (label) label.textContent = text;
  });
  const dayMin = document.getElementById('target-temp-day-min');
  const dayMax = document.getElementById('target-temp-day-max');
  const baskingMin = document.getElementById('target-temp-basking-min');
  const baskingMax = document.getElementById('target-temp-basking-max');
  if (dayMin) dayMin.placeholder = examples.dayMin;
  if (dayMax) dayMax.placeholder = examples.dayMax;
  if (baskingMin) baskingMin.placeholder = examples.baskingMin;
  if (baskingMax) baskingMax.placeholder = examples.baskingMax;
}

export function refreshUnitSensitiveBaselineDisplays(terrariumId = appState.activeTerrarium) {
  if (appState.baselineFormTerrarium !== terrariumId || !appState.currentBaseline) return;
}

export function populateEnvironmentTargetFields(targets = {}) {
  updateTargetTemperatureControls();
  const humidityDay = environmentTargets.humidityPeriod(targets, 'humidity_day');
  const humidityNight = environmentTargets.humidityPeriod(targets, 'humidity_night');
  for (const group of ['day', 'night', 'basking']) {
    for (const end of ['min', 'max']) {
      const value = targets[`temperature_${group}`]?.[`${end}_c`];
      displayTemperature(document.getElementById(`target-temp-${group}-${end}`), value, convertTempC(value));
    }
  }
  document.getElementById('target-humidity-min').value = humidityDay.min_pct ?? '';
  document.getElementById('target-humidity-max').value = humidityDay.max_pct ?? '';
  document.getElementById('target-humidity-night-min').value = humidityNight.min_pct ?? '';
  document.getElementById('target-humidity-night-max').value = humidityNight.max_pct ?? '';
  setEnvironmentTargetSource(targets.source || 'manual');
}

export function populateBaselineForm(data, revision = loadedRevision(null, data), enveloped = Boolean(data.context_epoch), collapsedLighting = false) {
  clearBaselineValidationError();
  bindBaselineValidation();
  const bioactive = document.getElementById('baseline-bioactive');
  if (bioactive) bioactive.checked = data.bioactive !== false;
  // Resident
  renderResidentRoster(data);
  renderCareProfiles(data);

  // Enclosure
  document.getElementById('enc-dim').value = data.enclosure?.dimensions || '';
  document.getElementById('enc-door').value = data.enclosure?.door || '';
  document.getElementById('enc-camera').value = data.enclosure?.camera || '';
  const cameraLocation = document.getElementById('enc-camera-location');
  if (cameraLocation) cameraLocation.value = data.enclosure?.camera_location || 'unknown';

  // Soil
  populateInventoryGroup(data.soil, soilFields);

  populateEnvironmentTargetFields(data.environment_targets || {});
  populateBaskingProbes(data, appState.baselineFormTerrarium || appState.activeTerrarium);

  // General Instructions

  // Schedules (Main Lights, UVB, Fogger, Rain/Water Cycles, Ventilation)
  const sch = data.schedules || {};

  // Clean schedules tables first
  document.querySelector('#table-main-lights tbody').innerHTML = '';
  document.querySelector('#table-uvb-lights tbody').innerHTML = '';
  document.querySelector('#table-fogger tbody').innerHTML = '';
  document.querySelector('#table-mist-king tbody').innerHTML = '';
  document.querySelector('#table-ventilation tbody').innerHTML = '';

  if (Array.isArray(sch.main_lights)) {
    sch.main_lights.forEach(t => addLightsRow('table-main-lights', t));
  }

  if (sch.uvb_lights) {
    document.getElementById('uvb-bulb').value = sch.uvb_lights.bulb || '';
    document.getElementById('uvb-last-changed').value = sch.uvb_lights.last_changed_date || '';
    if (Array.isArray(sch.uvb_lights.timer)) {
      sch.uvb_lights.timer.forEach(t => addLightsRow('table-uvb-lights', t));
    }
  } else {
    document.getElementById('uvb-bulb').value = '';
    document.getElementById('uvb-last-changed').value = '';
  }

  if (Array.isArray(sch.fogger)) {
    sch.fogger.forEach(t => addDescRow('table-fogger', t));
  }

  if (Array.isArray(sch.mist_king)) {
    sch.mist_king.forEach(t => addMistRow('table-mist-king', t));
  }

  document.getElementById('fan-desc').value = sch.ventilation?.fans || '';
  document.getElementById('fan-airflow').value = sch.ventilation?.airflow || '';
  if (Array.isArray(sch.ventilation?.timer)) {
    sch.ventilation.timer.forEach(t => addDescRow('table-ventilation', t));
  }

  populateInventoryGroup(data.cleanup_crew, crewFields, true);
  populateInventoryGroup(data.plants, plantFields, true);
  populateHardwareCards(data, collapsedLighting);
  reapplyBaselinePanelControlState();
  const form = document.getElementById('baseline-form');
  if (form && revision) {
    releaseMarkdownHold(form);
    document.getElementById('baseline-markdown-notice')?.remove();
    const loaded = { revision, enveloped, collapsedLighting, terrarium: appState.baselineFormTerrarium,
      saved: data, originalLegacy: legacyScheduleSnapshot(), before: collectBaselineDraftForSave(data, { snapshot: true }) };
    loaded.changes = () => baselineChanges(loaded, collectBaselineDraftForSave(loaded.saved)).patch;
    loaded.temperatureValue = input => readTemperature(input, temperatureUnit());
    loadedForms.set(form, loaded);
  } else if (form) loadedForms.delete(form);
  bindSettingsRoster(appState, revision);
  syncSmartPlugSync(activeCtx);
}

// Lifecycle consent discards the entire shared draft on a confirmed commit only.
// Rehydrate hidden targets and equipment before the caller establishes the new clean snapshot.
export function acceptCommittedRoster(previousRevision, data) {
  const loaded = loadedForms.get(document.getElementById('baseline-form'));
  const revision = loadedRevision(null, data);
  if (!loaded || !revision || loaded.revision !== previousRevision ||
      loaded.terrarium !== appState.activeTerrarium || loaded.terrarium !== appState.baselineFormTerrarium) return;
  const saved = { ...loaded.saved, residents: data.residents, primary_resident_id: data.primary_resident_id,
    resident: data.resident, context_epoch: revision };
  appState.currentBaseline = saved;
  populateBaselineForm(saved, revision, loaded.enveloped, loaded.collapsedLighting);
}

export function minutesToInputTime(minutes) {
  return scheduleTime.minutesToInputTime(minutes);
}

export function scheduleEntryForForm(row = {}) {
  return scheduleTime.scheduleEntryForForm(row);
}

export function parseOptionalRowPercent(value, fallback = 100) {
  return scheduleTime.parseOptionalRowPercent(value, fallback);
}

const scheduleTimings = new WeakMap();

function scheduleTiming(tr) {
  const original = scheduleTimings.get(tr);
  const start_time = tr.querySelector('.input-start').value;
  const end = tr.querySelector('.input-end');
  const end_time = end.value;
  const chart_visible = original?.chart_visible !== false;
  if (original?.duration_minutes && !end.dataset.manualEnd && end_time === original.end_time) {
    return { start_time, chart_visible, timing_mode: 'duration', duration_minutes: original.duration_minutes };
  }
  return { start_time, end_time, chart_visible };
}

function schedulePreviewText(tr) {
  const { start_time: start, end_time: end, duration_minutes: duration, chart_visible: visible } = scheduleTiming(tr);
  const maxIntensity = tr.querySelector('.input-max-intensity')?.value || '';
  const preview = tr.querySelector('.schedule-preview');
  if (!preview) return;
  const chart = visible ? '24h chart' : 'Hidden on chart';
  const maximum = maxIntensity ? ` · max ${maxIntensity}%` : '';
  let text;
  if (!start) {
    text = 'Not shown on charts: start time required';
    preview.className = 'schedule-preview warning';
  } else if (duration) {
    const interval = Number.isInteger(duration) ? `${duration} min` : `${Number((duration * 60).toPrecision(12))} sec`;
    text = `${chart}: from ${start} for ${interval}${maximum}`;
    preview.className = 'schedule-preview valid';
  } else if (end) {
    text = `${chart}: duration span ${start}-${end}${maximum}`;
    preview.className = 'schedule-preview valid';
  } else {
    text = `${chart}: instant line at ${start}${maximum}`;
    preview.className = 'schedule-preview valid';
  }
  preview.textContent = text;
}

function labelScheduleCells(tr) {
  const table = tr.closest('table');
  const heading = table?.tHead?.rows[0];
  if (!heading) return;
  // Keep table navigation available when the narrow layout reflows the cells.
  if (!table.hasAttribute('role')) {
    table.setAttribute('role', 'table');
    table.tHead.setAttribute('role', 'rowgroup');
    heading.setAttribute('role', 'row');
    for (const cell of heading.cells) cell.setAttribute('role', 'columnheader');
    tr.parentElement.setAttribute('role', 'rowgroup');
  }
  tr.setAttribute('role', 'row');
  [...tr.cells].forEach((cell, index) => {
    cell.setAttribute('role', 'cell');
    if (cell.querySelector('button')) return;
    const text = heading.cells[index]?.textContent.trim();
    if (!text) return;
    const field = cell.querySelector('input');
    if (field && !field.hasAttribute('aria-label')) field.setAttribute('aria-label', text);
    const label = Object.assign(document.createElement('span'), { className: 'schedule-cell-label', textContent: text });
    label.setAttribute('aria-hidden', 'true');
    cell.prepend(label);
  });
}

function attachSchedulePreview(tr, row) {
  if (row.id) tr.dataset.scheduleOrigin = row.id;
  tr.querySelector('button.danger').addEventListener('click', () => {
    tr.remove();
    updateSettingsDirtyIndicator();
  });
  labelScheduleCells(tr);
  const entry = scheduleEntryForForm(row);
  const duration = entry.timing_mode === 'duration';
  const end = tr.querySelector('.input-end');
  const timing = { chart_visible: entry.chart_visible, end_time: end.value, duration_minutes: duration ? entry.duration_minutes : null };
  scheduleTimings.set(tr, timing);
  if (timing.duration_minutes) {
    const start = tr.querySelector('.input-start');
    // A manual End edit switches this row to clock time. Returning to a
    // previously derived display value must not silently restore the duration.
    const editEnd = () => {
      if (end.value !== timing.end_time) end.dataset.manualEnd = 'true';
    };
    end.addEventListener('input', editEnd);
    end.addEventListener('change', () => { editEnd(); schedulePreviewText(tr); });
    const moveEnd = () => {
      if (end.dataset.manualEnd || end.value !== timing.end_time) return;
      const minutes = scheduleTime.parseClockMinutes(start.value);
      end.value = minutes === null ? '' : scheduleTime.eventLabelForMinutes(minutes + timing.duration_minutes);
      timing.end_time = end.value;
    };
    start.addEventListener('input', moveEnd);
    start.addEventListener('change', () => { moveEnd(); schedulePreviewText(tr); });
  }
  if (duration && entry.end_time.length > 5) {
    end.step = 'any';
    end.addEventListener('change', () => {
      if (/^\d\d:\d\d:00$/.test(end.value)) end.value = end.value.slice(0, 5);
      schedulePreviewText(tr);
    });
  }
  rememberScheduleRow(tr, row);
  tr.querySelectorAll('input, select').forEach(input => input.addEventListener('input', () => schedulePreviewText(tr)));
  schedulePreviewText(tr);
}

// Repeater Row Manipulation Functions (bound to window for onclick callbacks)
export function addLightsRow(tableId, row = {}) {
  const entry = scheduleEntryForForm(row);
  const tbody = document.querySelector(`#${tableId} tbody`);
  const tr = document.createElement('tr');
  tr.innerHTML = `
    <td><input type="text" class="input-label" placeholder="e.g. Main light period" value="${escapeAttr(entry.label)}"></td>
    <td><input type="time" class="input-start" required value="${escapeAttr(entry.start_time)}"></td>
    <td><input type="time" class="input-end" value="${escapeAttr(entry.end_time)}"></td>
    <td><input type="number" min="0" max="100" step="1" class="input-max-intensity" value="${escapeAttr(entry.max_intensity_pct ?? 100)}" aria-label="Maximum intensity percent"></td>
    <td><span class="schedule-preview" aria-live="polite"></span></td>
    <td><button type="button" class="btn danger small">&times; Delete</button></td>
  `;
  tbody.appendChild(tr);
  attachSchedulePreview(tr, row);
};

function addDescRow(tableId, row = {}) {
  const entry = scheduleEntryForForm(row);
  const isFan = tableId === 'table-ventilation';
  const tbody = document.querySelector(`#${tableId} tbody`);
  const tr = document.createElement('tr');
  tr.innerHTML = `
    <td><input type="text" class="input-label" placeholder="e.g. Morning fog" value="${escapeAttr(entry.label)}"></td>
    <td><input type="time" class="input-start" required value="${escapeAttr(entry.start_time)}"></td>
    <td><input type="time" class="input-end" value="${escapeAttr(entry.end_time)}"></td>
    <td><input type="text" class="input-desc" required placeholder="e.g. Humidity cycle" value="${escapeAttr(entry.desc)}"></td>
    ${isFan ? `<td><input type="number" min="0" max="100" step="1" class="input-max-intensity" value="${escapeAttr(entry.max_intensity_pct ?? 100)}" aria-label="Maximum fan intensity percent"></td>` : ''}
    <td><span class="schedule-preview" aria-live="polite"></span></td>
    <td><button type="button" class="btn danger small">&times; Delete</button></td>
  `;
  if (isFan && entry.id) tr.dataset.fanTimingId = entry.id;
  tbody.appendChild(tr);
  attachSchedulePreview(tr, row);
};

function addMistRow(tableId, row = {}) {
  const entry = scheduleEntryForForm(row);
  const tbody = document.querySelector(`#${tableId} tbody`);
  const tr = document.createElement('tr');
  tr.innerHTML = `
    <td><input type="text" class="input-label" placeholder="e.g. Full soil soak" value="${escapeAttr(entry.label)}"></td>
    <td><input type="time" class="input-start" required value="${escapeAttr(entry.start_time)}"></td>
    <td><input type="time" class="input-end" required value="${escapeAttr(entry.end_time)}"></td>
    <td><input type="text" class="input-desc" required placeholder="e.g. Water soak" value="${escapeAttr(entry.desc)}"></td>
    <td><span class="schedule-preview" aria-live="polite"></span></td>
    <td><button type="button" class="btn danger small">&times; Delete</button></td>
  `;
  tbody.appendChild(tr);
  attachSchedulePreview(tr, row);
};

function fieldValue(id) {
  return document.getElementById(id)?.value || '';
}

export function collectBaselineDraftForSave(previousBaseline = appState.currentBaseline, { snapshot = false } = {}) {
  const scheduleRows = tableId => scheduleRowsForDraft(tableId, previousBaseline?.schedules);
  const getLightsData = (tableId) => {
    return scheduleRows(tableId).map(({ tr, id }) => ({
      id,
      label: tr.querySelector('.input-label').value.trim(),
      ...scheduleTiming(tr),
      action: 'ON',
      max_intensity_pct: parseOptionalRowPercent(tr.querySelector('.input-max-intensity')?.value)
    })).filter(x => x.start_time);
  };

  const getDescData = (tableId) => {
    const isFan = tableId === 'table-ventilation';
    return scheduleRows(tableId).map(({ tr, id }) => ({
      ...(id ? { id } : {}),
      label: tr.querySelector('.input-label').value.trim(),
      ...scheduleTiming(tr),
      action: 'run',
      desc: tr.querySelector('.input-desc').value.trim(),
      max_intensity_pct: isFan ? parseOptionalRowPercent(tr.querySelector('.input-max-intensity')?.value) : null
    })).filter(x => x.start_time && x.desc);
  };

  const getMistData = (tableId) => {
    return scheduleRows(tableId).map(({ tr, id }) => ({
      id,
      label: tr.querySelector('.input-label').value.trim(),
      ...scheduleTiming(tr),
      action: 'run',
      desc: tr.querySelector('.input-desc').value.trim()
    })).filter(x => x.start_time && (x.end_time || x.duration_minutes) && x.desc);
  };

  const parseLines = (id) => fieldValue(id).split('\n')
    .map(line => line.trim())
    .filter(line => line.length > 0);
  const parseOptionalNumber = (id) => {
    const raw = document.getElementById(id)?.value;
    if (raw === '' || raw === null || raw === undefined) return null;
    const value = Number(raw);
    return Number.isFinite(value) ? value : null;
  };
  const parseOptionalTempC = id => readTemperature(document.getElementById(id), temperatureUnit());

  const residentRoster = collectResidentsForBaseline(previousBaseline);
  const careProfiles = collectCareProfilesForBaseline();
  const linkedId = residentRoster.resident?.care_profile_id;
  const primaryCareProfile = linkedId ? careProfiles.find(profile => profile.id === linkedId) : null;
  const hardwareCardsActive = isHardwareCardsModeActive(activeCtx);
  const legacySchedules = {
    main_lights: getLightsData('table-main-lights'),
    uvb_lights: {
      bulb: fieldValue('uvb-bulb').trim(),
      last_changed_date: fieldValue('uvb-last-changed'),
      timer: getLightsData('table-uvb-lights')
    },
    fogger: getDescData('table-fogger'),
    mist_king: getMistData('table-mist-king'),
    ventilation: {
      fans: fieldValue('fan-desc').trim(),
      airflow: fieldValue('fan-airflow').trim(),
      timer: getDescData('table-ventilation')
    }
  };
  return {
    bioactive: document.getElementById('baseline-bioactive')?.checked ?? previousBaseline?.bioactive ?? true,
    resident: residentRoster.resident,
    residents: residentRoster.residents,
    primary_resident_id: residentRoster.primary_resident_id,
    care_profiles: careProfiles,
    care_sheet: primaryCareProfile?.care_sheet ?? (linkedId == null && !careProfiles.length ? previousBaseline?.care_sheet || '' : ''),
    care_reconciliation_acceptances: Array.isArray(previousBaseline?.care_reconciliation_acceptances)
      ? previousBaseline.care_reconciliation_acceptances
      : [],
    general_instructions: previousBaseline?.general_instructions || '',
    enclosure: {
      dimensions: fieldValue('enc-dim').trim(),
      door: fieldValue('enc-door').trim(),
      camera: fieldValue('enc-camera').trim(),
      camera_location: fieldValue('enc-camera-location').trim() || 'unknown'
    },
    soil: inventoryDraft(previousBaseline?.soil, soilFields, id => fieldValue(id).trim()),
    environment_targets: {
      temperature_day: {
        min_c: parseOptionalTempC('target-temp-day-min'),
        max_c: parseOptionalTempC('target-temp-day-max')
      },
      temperature_night: {
        min_c: parseOptionalTempC('target-temp-night-min'),
        max_c: parseOptionalTempC('target-temp-night-max')
      },
      temperature_basking: {
        min_c: parseOptionalTempC('target-temp-basking-min'),
        max_c: parseOptionalTempC('target-temp-basking-max')
      },
      humidity_day: {
        min_pct: parseOptionalNumber('target-humidity-min'),
        max_pct: parseOptionalNumber('target-humidity-max')
      },
      humidity_night: {
        min_pct: parseOptionalNumber('target-humidity-night-min'),
        max_pct: parseOptionalNumber('target-humidity-night-max')
      },
      humidity: {
        min_pct: parseOptionalNumber('target-humidity-min'),
        max_pct: parseOptionalNumber('target-humidity-max')
      },
      source: persistedEnvironmentTargetSource()
    },
    baskingProbes: collectBaskingProbesDraft(previousBaseline),
    schedules: !snapshot && hardwareCardsActive && previousBaseline?.schedules ? previousBaseline.schedules : legacySchedules,
    ...(hardwareCardsActive ? { hardware: collectHardwareCardsDraft() } : {}),
    cleanup_crew: inventoryDraft(previousBaseline?.cleanup_crew, crewFields, parseLines),
    plants: inventoryDraft(previousBaseline?.plants, plantFields, parseLines)
  };
}

export { validateBaselineFormFields, validateBaselineScheduleRows };

function baselineChanges(loaded, draft) {
  const patch = baselinePatch(loaded, draft, initialHardwareCardsDraft());
  const issue = prepareHardwareSave(patch, loaded);
  return { patch, issue };
}

async function submitChanges(url, loaded, patch, ctx, sameActor) {
  if (loaded.uncertain) {
    const read = await fetch(url, { cache: 'no-store' }).catch(() => null);
    const body = await read?.json().catch(() => null);
    if (!read?.ok || !body || !settingsContextIsCurrent(ctx)) throw new Error(unknownSave);
    const confirmed = savedSettings(read, body, loaded, loaded.uncertain, true);
    if (confirmed && JSON.stringify(patch) === JSON.stringify(loaded.uncertain)) return confirmed;
    if (loadedRevision(read, body.data || body) !== loaded.revision) throw new Error(conflictingSave);
  }
  if (!sameActor() || !settingsContextIsCurrent(ctx) || !recordWriteReady(activeCtx) ||
      document.querySelector('#baseline-form[data-restore-held], #baseline-form[data-markdown-only]')) {
    throw new Error('Check your account, then review the draft and save again.');
  }
  loaded.uncertain = patch;
  const resp = await fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json', [revisionHeader]: loaded.revision }, body: JSON.stringify(patch)
  }).catch(() => null);
  const body = await resp?.json().catch(() => null);
  if (resp && !resp.ok && settingsContextIsCurrent(ctx)) {
    if (resp.status < 500) loaded.uncertain = null;
    else if (patch.hardware || patch.schedules) throw new Error(unknownSave);
    return { rejected: true, body };
  }
  const receipt = resp && savedSettings(resp, body, loaded, patch);
  if (!receipt) throw new Error(unknownSave);
  return receipt;
}

function publishSave({ data, revision, enveloped, collapsedLighting }, terrarium) {
  appState.currentBaseline = data;
  appState.baselineFormTerrarium = terrarium;
  populateBaselineForm(data, revision, enveloped, collapsedLighting);
  const activeEntry = appState.terrariumsRegistry.find(t => t.id === terrarium);
  // Clear the switcher's alias when there are no active residents.
  if (activeEntry) {
    if (data.resident?.name) activeEntry.resident = data.resident.name;
    else delete activeEntry.resident;
    if (data.resident?.species) activeEntry.species = data.resident.species;
    else delete activeEntry.species;
    populateSwitcher(terrarium);
    applyTerrariumSettings();
  }
  markSettingsFormClean('enclosureBaseline');
  showToast('Enclosure baseline configuration saved successfully!', 'success');
  if (getActiveTabId() === 'tab-trends') loadTrends();
}

export async function saveBaseline() {
  if (!recordWriteReady(activeCtx) || document.getElementById('baseline-form')?.closest('[inert]')) return;
  const sameActor = captureRecordActor(activeCtx);
  const btnSave = document.getElementById('btn-save-baseline');
  const saveTerrarium = appState.activeTerrarium;
  if (!activeSettingsFormsAreReady()) {
    showToast(`Enclosure settings for ${getTerrariumName()} are still loading. Wait for the form to refresh before saving.`, 'error');
    return;
  }
  clearBaselineValidationError();
  const form = document.getElementById('baseline-form');
  const loaded = loadedForms.get(form);
  const baselineData = collectBaselineDraftForSave(loaded?.saved || appState.currentBaseline);
  // Mark every invalid field (schedule rows first, so their richer guidance leads), then focus
  // the first and surface it in the existing toast.
  const issues = [...baselineScheduleIssues(), ...baselineFieldIssues({ draftBaseline: baselineData, currentBaseline: loaded?.saved || appState.currentBaseline })];
  if (!isHardwareCardsModeActive(activeCtx)) {
    for (const field of form.querySelectorAll('.input-end')) {
      const row = field.closest('tr');
      const timing = scheduleTiming(row);
      const start = row.querySelector('.input-start');
      const changed = field.dataset.manualEnd || field.value !== field.defaultValue || start.value !== start.defaultValue;
      if (timing.end_time?.length > 5 || (changed && timing.end_time && timing.start_time === timing.end_time)) {
        issues.push({ field, message: 'Choose a different end time in whole minutes, or restore the saved duration.' });
      }
    }
  }
  if (issues.length) {
    issues.forEach(({ field, message }) => applyFieldValidity(field, message));
    focusBaselineField(issues[0].field);
    reportValidationError(issues[0].message);
    return;
  }
  if (!loaded || loaded.terrarium !== saveTerrarium) {
    showToast('Reload saved settings before editing.', 'error');
    return;
  }
  const { patch, issue } = baselineChanges(loaded, baselineData);
  if (issue) {
    if (issue.field) {
      applyFieldValidity(issue.field, issue.message);
      focusBaselineField(issue.field);
    }
    reportValidationError(issue.message);
    return;
  }
  if (!Object.keys(patch).length && !loaded.uncertain) {
    showToast('No changes to save.', 'info');
    return;
  }
  let refreshAfterStaleWrite = false;
  let rejected = false;
  beginSettingsWrite(saveTerrarium);
  syncSmartPlugSync(activeCtx);
  const saveCtx = captureSettingsContext(['terrarium']);
  btnSave.disabled = true;
  btnSave.textContent = 'Saving...';

  try {
    const url = apiPathForTerrarium('/api/baseline', saveTerrarium);
    // Release before handling a refusal so its invalid field can receive focus.
    const unlock = lockBaselineForm(form);
    const receipt = await submitChanges(url, loaded, patch, saveCtx, sameActor).finally(unlock);
    if (!sameActor()) return;
    if (settingsContextIsCurrent(saveCtx)) {
      if (receipt.rejected) {
        rejected = true;
        rejectBaselineSave(receipt.body);
      }
      // Invalidate the old observation before painting the newly saved hours.
      smartPlugScheduleSaved(activeCtx, saveTerrarium, patch, loaded.saved);
      publishSave(receipt, saveTerrarium);
    } else if (appState.activeTerrarium === saveTerrarium) refreshAfterStaleWrite = true;
  } catch (err) {
    if (!sameActor()) return;
    // A lost response can follow a committed write. The original patch stays
    // on this form for reconciliation before a retry can send another write.
    if (loadedForms.get(form) === loaded && (loaded.uncertain?.hardware || loaded.uncertain?.schedules)) {
      smartPlugScheduleUncertain(activeCtx, saveTerrarium, loaded.uncertain, loaded.saved);
    }
    if (settingsContextIsCurrent(saveCtx) || appState.activeTerrarium === saveTerrarium) {
      if (rejected) reportValidationError(err.message);
      else showToast(err.message, 'error');
    }
    if (!settingsContextIsCurrent(saveCtx) && appState.activeTerrarium === saveTerrarium) {
      refreshAfterStaleWrite = true;
    }
  } finally {
    finishSettingsWrite(saveTerrarium);
    syncSmartPlugSync(activeCtx);
    if (!refreshAfterStaleWrite && sameActor() && settingsFormsNeedReloadForTerrarium(saveTerrarium)) {
      refreshAfterStaleWrite = true;
    }
    if (refreshAfterStaleWrite) {
      await refreshSettingsFormsForTerrarium(saveTerrarium);
    } else if (settingsContextIsCurrent(saveCtx)) {
      updateBaselineFormSaveAvailability();
    }
  }
}
