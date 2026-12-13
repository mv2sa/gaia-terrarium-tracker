/* v8 ignore start -- Baseline Settings DOM orchestration extracted from public/app.js; covered by smoke/visual and app integration tests. */
import { appState } from '../../app-state.js';
import * as environmentTargets from '../../domain/environment-targets.js';
import * as scheduleTime from '../../domain/schedule-time.js';
import { inventoryDraft, populateInventoryField } from './inventory-editor.js';
import { classifyResidentContext, residentContextErrorCopy } from '../../domain/resident-context.js';
import {
  applyFieldValidity
} from '../../core/form-validation.js';
import {
  activeBaselineSaveLabel,
  beginSettingsWrite,
  captureSettingsContext,
  finishSettingsWrite,
  hasPendingSettingsWrite,
  markSettingsFormClean,
  reapplyBaselinePanelControlState,
  refreshSettingsFormsForTerrarium,
  setBaselineFormSaveReady,
  settingsContextIsCurrent,
  settingsFormsNeedReloadForTerrarium,
  updateBaselineFormSaveAvailability
} from './state.js';
import {
  clearBaselineValidationError,
  bindBaselineValidation,
  validateBaselineFormFields,
  validateBaselineScheduleRows,
  baselineScheduleIssues,
  baselineFieldIssues,
  announceBaselineError,
  focusBaselineField
} from './baseline-validation.js';
import { smartPlugScheduleSaved, syncSmartPlugSync } from './smart-plug-sync.js';
import { populateHardwareCards, collectHardwareCardsDraft, isHardwareCardsModeActive } from './hardware-cards.js';
import {
  initBaskingProbes,
  invalidateBaskingProbesDiscovery,
  populateBaskingProbes,
  collectBaskingProbesDraft,
  refreshBaskingProbesDiscovery
} from './basking-probes.js';

let activeCtx = null;
let scheduleAddBound = false;

export function init(ctx) {
  activeCtx = ctx;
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

export async function loadBaseline() {
  const ctx = captureSettingsContext(['terrarium']);
  const terrariumId = ctx.terrarium;
  if (hasPendingSettingsWrite(terrariumId)) return;
  if (settingsContextIsCurrent(ctx)) {
    invalidateBaskingProbesDiscovery();
    appState.currentBaseline = null;
    appState.baselineFormTerrarium = null;
    clearBaselineValidationError();
    setBaselineFormSaveReady(false);
    syncSmartPlugSync(activeCtx);
  }
  try {
    const resp = await fetch(apiPathForTerrarium('/api/baseline', terrariumId));
    // Read the body before branching on `resp.ok`: with the Evergreen cutover active, an
    // unavailable/ambiguous resident context is a typed 503 envelope
    // (`{ outcome, data: null, code, reason }`), not a bare error body. With the cutover off
    // (today's production default), this is always a plain non-envelope object and
    // `classifyResidentContext` returns null, so every branch below falls through to the
    // existing legacy behavior unchanged.
    const body = await resp.json().catch(() => null);
    if (!settingsContextIsCurrent(ctx)) return;
    if (hasPendingSettingsWrite(terrariumId)) return;
    const classified = classifyResidentContext(body);
    if (classified?.outcome === 'unavailable' || classified?.outcome === 'ambiguous') {
      renderBaselineContextError(classified);
      return;
    }
    if (!resp.ok) throw new Error('Failed to fetch baseline configuration');
    const data = classified ? classified.data : body;
    if (!data || typeof data !== 'object' || Array.isArray(data) ||
      (Object.hasOwn(data, 'bioactive') && typeof data.bioactive !== 'boolean')) {
      throw new Error('Baseline configuration is unavailable or malformed. Reload before editing.');
    }
    appState.currentBaseline = data;
    appState.baselineFormTerrarium = terrariumId;
    populateBaselineForm(data);
    void refreshBaskingProbesDiscovery(terrariumId);
    markSettingsFormClean('enclosureBaseline');
    updateBaselineFormSaveAvailability();
  } catch (err) {
    if (!settingsContextIsCurrent(ctx)) return;
    appState.currentBaseline = null;
    appState.baselineFormTerrarium = null;
    updateBaselineFormSaveAvailability();
    renderBaselineLoadError(`Baseline settings could not be loaded: ${err.message}`);
  }
}

// This load runs in the background on every Settings visit, so report the failure inline in the
// same retryable surface as a resident-context fault. A toast is gone before it can be read and
// offers nothing to act on.
function renderBaselineLoadError(message) {
  const roster = document.getElementById('resident-roster');
  if (!roster) return;
  roster.innerHTML = renderErrorState({
    icon: '⚠️',
    title: 'Baseline settings unavailable',
    message,
    retry: { label: 'Retry', onClick: 'loadBaseline()' }
  });
}

// Unavailable/ambiguous resident context means the whole baseline authority file could not be
// read/resolved (it is the same occupancy authority document) -- never render this as the calm
// "No active residents" empty state. `renderErrorState()` replaces the roster area (the most
// resident-adjacent visible section) with an explicit, retryable fault; other baseline sections
// simply stay unpopulated rather than guessing at partial data.
function renderBaselineContextError(classified) {
  const roster = document.getElementById('resident-roster');
  const copy = residentContextErrorCopy(classified);
  if (roster) {
    roster.innerHTML = renderErrorState({
      icon: '⚠️',
      title: copy.title,
      message: copy.message,
      retry: { label: 'Retry', onClick: 'loadBaseline()' }
    });
  }
  appState.currentBaseline = null;
  appState.baselineFormTerrarium = null;
  updateBaselineFormSaveAvailability();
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

function displayTempToC(value) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return null;
  const n = Number(value);
  return temperatureUnit() === 'f' ? (n - 32) * 5 / 9 : n;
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
      const celsius = temperatureDisplayValueToC(input.value, from);
      if (celsius === null) return;
      input.value = formatTargetInputValue(temperatureCToDisplayValue(celsius, to));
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
  const humidityDay = targets.humidity_day || targets.humidity || {};
  const humidityNight = targets.humidity_night || targets.humidity || {};
  document.getElementById('target-temp-day-min').value = formatTargetInputValue(convertTempC(targets.temperature_day?.min_c));
  document.getElementById('target-temp-day-max').value = formatTargetInputValue(convertTempC(targets.temperature_day?.max_c));
  document.getElementById('target-temp-night-min').value = formatTargetInputValue(convertTempC(targets.temperature_night?.min_c));
  document.getElementById('target-temp-night-max').value = formatTargetInputValue(convertTempC(targets.temperature_night?.max_c));
  document.getElementById('target-temp-basking-min').value = formatTargetInputValue(convertTempC(targets.temperature_basking?.min_c));
  document.getElementById('target-temp-basking-max').value = formatTargetInputValue(convertTempC(targets.temperature_basking?.max_c));
  document.getElementById('target-humidity-min').value = humidityDay.min_pct ?? '';
  document.getElementById('target-humidity-max').value = humidityDay.max_pct ?? '';
  document.getElementById('target-humidity-night-min').value = humidityNight.min_pct ?? '';
  document.getElementById('target-humidity-night-max').value = humidityNight.max_pct ?? '';
  setEnvironmentTargetSource(targets.source || 'manual');
}

export function populateBaselineForm(data) {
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
  populateInventoryField('soil-litter', data.soil?.leaf_litter);
  populateInventoryField('soil-deep', data.soil?.deep_soil);
  populateInventoryField('soil-drainage', data.soil?.drainage);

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

  if (sch.ventilation) {
    document.getElementById('fan-desc').value = sch.ventilation.fans || '';
    document.getElementById('fan-airflow').value = sch.ventilation.airflow || '';
    if (Array.isArray(sch.ventilation.timer)) {
      sch.ventilation.timer.forEach(t => addDescRow('table-ventilation', t));
    }
  }

  // Cleanup crew
  const cc = data.cleanup_crew || {};
  populateInventoryField('cc-springtails', cc.springtails, true);
  populateInventoryField('cc-isopods', cc.isopods, true);
  populateInventoryField('cc-other', cc.other, true);

  // Plants
  const pl = data.plants || {};
  populateInventoryField('plant-bg', pl.background, true);
  populateInventoryField('plant-cork', pl.cork_mounted, true);
  populateInventoryField('plant-ground', pl.ground, true);
  populateHardwareCards(data);
  reapplyBaselinePanelControlState();
  syncSmartPlugSync(activeCtx);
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

function schedulePreviewText(tr) {
  const start = tr.querySelector('.input-start')?.value || '';
  const end = tr.querySelector('.input-end')?.value || '';
  const duration = tr.querySelector('.input-duration-min')?.value || '';
  const maxIntensity = tr.querySelector('.input-max-intensity')?.value || '';
  const preview = tr.querySelector('.schedule-preview');
  if (!preview) return;
  let text = '';
  if (!start) {
    text = 'Not shown on charts: start time required';
    preview.className = 'schedule-preview warning';
  } else if (end) {
    text = `24h chart: duration span ${start}-${end}${maxIntensity ? ` · max ${maxIntensity}%` : ''}`;
    preview.className = 'schedule-preview valid';
  } else if (duration) {
    text = `24h chart: duration span from ${start} for ${duration} min${maxIntensity ? ` · max ${maxIntensity}%` : ''}`;
    preview.className = 'schedule-preview valid';
  } else {
    text = `24h chart: instant line at ${start}${maxIntensity ? ` · max ${maxIntensity}%` : ''}`;
    preview.className = 'schedule-preview valid';
  }
  preview.textContent = text;
}

function attachSchedulePreview(tr) {
  tr.querySelectorAll('input, select').forEach(input => input.addEventListener('input', () => schedulePreviewText(tr)));
  schedulePreviewText(tr);
}

function scheduleIdForRow(tr, fallbackPrefix) {
  const label = tr.querySelector('.input-label')?.value || tr.querySelector('.input-desc')?.value || fallbackPrefix;
  const start = tr.querySelector('.input-start')?.value || 'time';
  return `${fallbackPrefix}-${label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')}-${start.replace(':', '')}`;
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
    <td><button type="button" class="btn danger small" onclick="this.closest('tr').remove()">&times; Delete</button></td>
  `;
  tbody.appendChild(tr);
  attachSchedulePreview(tr);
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
    <td><button type="button" class="btn danger small" onclick="this.closest('tr').remove()">&times; Delete</button></td>
  `;
  if (isFan) {
    if (entry.id) tr.dataset.fanTimingId = entry.id;
    tr.setAttribute('role', 'row');
    const labels = ['Label', 'Start', 'End', 'Venting Description', 'Max %', 'Chart Preview'];
    [...tr.cells].forEach((cell, index) => {
      cell.setAttribute('role', 'cell');
      if (!labels[index]) return;
      const field = cell.querySelector('input');
      if (field && !field.hasAttribute('aria-label')) field.setAttribute('aria-label', labels[index]);
      const label = Object.assign(document.createElement('span'), { className: 'fan-schedule-cell-label', textContent: labels[index] });
      label.setAttribute('aria-hidden', 'true');
      cell.prepend(label);
    });
  }
  tbody.appendChild(tr);
  attachSchedulePreview(tr);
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
    <td><button type="button" class="btn danger small" onclick="this.closest('tr').remove()">&times; Delete</button></td>
  `;
  tbody.appendChild(tr);
  attachSchedulePreview(tr);
};

function fieldValue(id) {
  return document.getElementById(id)?.value || '';
}

export function collectBaselineDraftForSave(previousBaseline = appState.currentBaseline) {
  const getLightsData = (tableId) => {
    return Array.from(document.querySelectorAll(`#${tableId} tbody tr`)).map(tr => ({
      id: scheduleIdForRow(tr, tableId.replace(/^table-/, '')),
      label: tr.querySelector('.input-label').value.trim(),
      start_time: tr.querySelector('.input-start').value,
      end_time: tr.querySelector('.input-end').value,
      action: 'ON',
      max_intensity_pct: parseOptionalRowPercent(tr.querySelector('.input-max-intensity')?.value),
      chart_visible: true
    })).filter(x => x.start_time);
  };

  const getDescData = (tableId) => {
    const isFan = tableId === 'table-ventilation';
    return Array.from(document.querySelectorAll(`#${tableId} tbody tr`)).map(tr => ({
      ...(isFan ? (tr.dataset.fanTimingId ? { id: tr.dataset.fanTimingId } : {}) : { id: scheduleIdForRow(tr, tableId.replace(/^table-/, '')) }),
      label: tr.querySelector('.input-label').value.trim(),
      start_time: tr.querySelector('.input-start').value,
      end_time: tr.querySelector('.input-end').value,
      action: 'run',
      desc: tr.querySelector('.input-desc').value.trim(),
      max_intensity_pct: isFan ? parseOptionalRowPercent(tr.querySelector('.input-max-intensity')?.value) : null,
      chart_visible: true
    })).filter(x => x.start_time && x.desc);
  };

  const getMistData = (tableId) => {
    return Array.from(document.querySelectorAll(`#${tableId} tbody tr`)).map(tr => ({
      id: scheduleIdForRow(tr, tableId.replace(/^table-/, '')),
      label: tr.querySelector('.input-label').value.trim(),
      start_time: tr.querySelector('.input-start').value,
      end_time: tr.querySelector('.input-end').value,
      action: 'run',
      desc: tr.querySelector('.input-desc').value.trim(),
      chart_visible: true
    })).filter(x => x.start_time && x.end_time && x.desc);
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
  const parseOptionalPercent = (id) => {
    const value = parseOptionalNumber(id);
    return value !== null && value >= 0 && value <= 100 ? value : null;
  };
  const parseOptionalTempC = (id) => displayTempToC(parseOptionalNumber(id));

  const residentRoster = collectResidentsForBaseline(previousBaseline);
  const careProfiles = collectCareProfilesForBaseline();
  const primaryCareProfile = careProfiles.find(profile => profile.id === residentRoster.resident?.care_profile_id) || careProfiles[0] || {};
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
    care_sheet: careProfiles.length ? primaryCareProfile.care_sheet || '' : previousBaseline?.care_sheet || '',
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
    soil: inventoryDraft(previousBaseline?.soil, { leaf_litter: 'soil-litter', deep_soil: 'soil-deep', drainage: 'soil-drainage' }, id => fieldValue(id).trim()),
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
        min_pct: parseOptionalPercent('target-humidity-min'),
        max_pct: parseOptionalPercent('target-humidity-max')
      },
      humidity_night: {
        min_pct: parseOptionalPercent('target-humidity-night-min'),
        max_pct: parseOptionalPercent('target-humidity-night-max')
      },
      humidity: {
        min_pct: parseOptionalPercent('target-humidity-min'),
        max_pct: parseOptionalPercent('target-humidity-max')
      },
      source: persistedEnvironmentTargetSource()
    },
    baskingProbes: collectBaskingProbesDraft(previousBaseline),
    schedules: hardwareCardsActive && previousBaseline?.schedules ? previousBaseline.schedules : legacySchedules,
    ...(hardwareCardsActive ? { hardware: collectHardwareCardsDraft() } : {}),
    cleanup_crew: inventoryDraft(previousBaseline?.cleanup_crew, { springtails: 'cc-springtails', isopods: 'cc-isopods', other: 'cc-other' }, parseLines),
    plants: inventoryDraft(previousBaseline?.plants, { background: 'plant-bg', cork_mounted: 'plant-cork', ground: 'plant-ground' }, parseLines)
  };
}

export { validateBaselineFormFields, validateBaselineScheduleRows };

export async function saveBaseline() {
  const btnSave = document.getElementById('btn-save-baseline');
  const saveTerrarium = appState.activeTerrarium;
  if (appState.baselineFormTerrarium !== saveTerrarium || appState.currentConfigTerrarium !== saveTerrarium || hasPendingSettingsWrite(saveTerrarium)) {
    showToast(`Enclosure settings for ${getTerrariumName()} are still loading. Wait for the form to refresh before saving.`, 'error');
    return;
  }
  clearBaselineValidationError();
  const baselineData = collectBaselineDraftForSave(appState.currentBaseline);
  // Mark every invalid field (schedule rows first, so their richer guidance leads), then focus
  // the first and surface it in the existing toast.
  const issues = [...baselineScheduleIssues(), ...baselineFieldIssues({ draftBaseline: baselineData, currentBaseline: appState.currentBaseline })];
  if (issues.length) {
    issues.forEach(({ field, message }) => applyFieldValidity(field, message));
    announceBaselineError(issues[0].message);
    focusBaselineField(issues[0].field);
    showToast(issues[0].message, 'error');
    return;
  }
  let refreshAfterStaleWrite = false;
  let savedCurrentBaseline = false;
  beginSettingsWrite(saveTerrarium);
  syncSmartPlugSync(activeCtx);
  const saveCtx = captureSettingsContext(['terrarium']);
  btnSave.disabled = true;
  btnSave.textContent = 'Saving...';

  try {
    const resp = await fetch(apiPathForTerrarium('/api/baseline', saveTerrarium), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(baselineData)
    });

    if (resp.ok) {
      const saved = await resp.json().catch(() => ({}));
      // Legacy save response nests the canonical baseline under `.baseline` (`{ ok, baseline,
      // baseline_markdown_status }`). With the cutover active, the response instead spreads the
      // `{ outcome, data, context }` authority envelope flat alongside `ok: true`, so the
      // canonical baseline lives at `.data`, not `.baseline`. `classifyResidentContext` tells the
      // two shapes apart; the legacy shape is untouched when the cutover is off.
      const classified = classifyResidentContext(saved);
      const savedBaseline = classified ? classified.data : (saved.baseline || baselineData);
      if (settingsContextIsCurrent(saveCtx)) {
        savedCurrentBaseline = true;
        appState.currentBaseline = savedBaseline;
        appState.baselineFormTerrarium = saveTerrarium;
        populateBaselineForm(savedBaseline);
        const activeEntry = appState.terrariumsRegistry.find(t => t.id === saveTerrarium);
        // Keep the switcher's legacy resident/species alias in sync every time, not only when a
        // resident is present: a save that results in zero active residents must clear the stale
        // alias immediately rather than leaving the switcher showing a departed resident's name
        // until the next full registry refetch.
        if (activeEntry) {
          if (savedBaseline.resident?.name) activeEntry.resident = savedBaseline.resident.name;
          else delete activeEntry.resident;
          if (savedBaseline.resident?.species) activeEntry.species = savedBaseline.resident.species;
          else delete activeEntry.species;
          populateSwitcher(saveTerrarium);
          applyTerrariumSettings();
        }
        markSettingsFormClean('enclosureBaseline');
        showToast('Enclosure baseline configuration saved successfully!', 'success');
        if (getActiveTabId() === 'tab-trends') loadTrends();
      }
      if (!settingsContextIsCurrent(saveCtx) && appState.activeTerrarium === saveTerrarium) {
        refreshAfterStaleWrite = true;
      }
    } else {
      const errData = await resp.json().catch(() => ({}));
      const classifiedError = classifyResidentContext(errData);
      if (classifiedError?.outcome === 'unavailable' || classifiedError?.outcome === 'ambiguous') {
        throw new Error(residentContextErrorCopy(classifiedError).message);
      }
      if (errData?.outcome === 'conflict') {
        throw new Error('This roster no longer matches the server\u2019s record. Reload Settings and try again.');
      }
      throw new Error(errData.error || 'Failed to save baseline');
    }
  } catch (err) {
    if (settingsContextIsCurrent(saveCtx) || appState.activeTerrarium === saveTerrarium) {
      showToast(err.message, 'error');
    }
    if (!settingsContextIsCurrent(saveCtx) && appState.activeTerrarium === saveTerrarium) {
      refreshAfterStaleWrite = true;
    }
  } finally {
    finishSettingsWrite(saveTerrarium);
    if (savedCurrentBaseline) smartPlugScheduleSaved(activeCtx, saveTerrarium);
    else syncSmartPlugSync(activeCtx);
    if (!refreshAfterStaleWrite && settingsFormsNeedReloadForTerrarium(saveTerrarium)) {
      refreshAfterStaleWrite = true;
    }
    if (refreshAfterStaleWrite) {
      await refreshSettingsFormsForTerrarium(saveTerrarium);
    } else if (settingsContextIsCurrent(saveCtx)) {
      btnSave.disabled = false;
      btnSave.innerHTML = `<span class="icon ph ph-floppy-disk" aria-hidden="true"></span> ${activeBaselineSaveLabel()}`;
    }
  }
}
