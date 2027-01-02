/* v8 ignore start -- Terrarium switcher/config DOM orchestration extracted from public/app.js; covered by smoke and app integration tests. */
import { appState } from '../../app-state.js';
import {
  invalidateSettingsForms,
  isSettingsFormDirty,
  markSettingsFormClean,
  onSettingsSectionExit,
  populateBrandingForm,
  setConfigFormSaveReady,
  settingsReadStatus,
  setSettingsCapabilityEmpty,
  shouldRefreshBaselineTargetsAfterConfigSave,
  updateConfigFormSaveAvailability
} from '../settings/index.js';
import { currentRole } from '../auth/role.js';
import { invalidateEvidenceViews, recordEditorBlocksNavigation } from '../evidence/paging.js';
import { settleChecklist } from '../evidence/view-state.js';
import { prepareNoteDiscard } from '../observations/caretaker-note.js';
import { captureRegistryWrite, registryDefault, validateRegistryRead } from './registry.js';

let activeCtx = null;
let pickerReturnPosition = null;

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

const TERRARIUM_ID_PATTERN = /^[a-z0-9-]+$/;
export const CONFIG_CACHE_TTL_MS = 60 * 60 * 1000;
const TERRARIUM_THEMES = new Set(['tropical', 'savannah', 'treebark', 'wetlands']);
const TERRARIUM_THEME_EMOJIS = { tropical: '🦎', savannah: '🏜️', treebark: '🪵', wetlands: '🐸' };
const TERRARIUM_HABITAT_DESCRIPTORS = {
  tropical: 'bioactive enclosure',
  savannah: 'savannah enclosure',
  treebark: 'woodland enclosure',
  wetlands: 'wetlands enclosure'
};
const TIMELAPSE_RENDER_STATUS_ID = 'timelapse-render-status';
let timelapseRenderStatus = typeof document !== 'undefined' ? document.getElementById(TIMELAPSE_RENDER_STATUS_ID) : null;

// The status node is the visible capability reason for disabled timelapse controls.
// Resolve it lazily so late-rendered or test-injected DOM is picked up, and guarantee
// a stable id for the aria-describedby wiring.
function resolveTimelapseRenderStatus() {
  if (!timelapseRenderStatus || !timelapseRenderStatus.isConnected) {
    timelapseRenderStatus = typeof document !== 'undefined'
      ? (document.getElementById(TIMELAPSE_RENDER_STATUS_ID) || document.querySelector('.timelapse-render-status'))
      : null;
  }
  if (timelapseRenderStatus && !timelapseRenderStatus.id) {
    timelapseRenderStatus.id = TIMELAPSE_RENDER_STATUS_ID;
  }
  return timelapseRenderStatus;
}

function escapeHtml(...args) { return call('escapeHtml', ...args); }
function confirmDiscardSettingsChanges(...args) { return call('confirmDiscardSettingsChanges', ...args); }
function syncStateToUrl(...args) { return call('syncStateToUrl', ...args); }
function getActiveTabId(...args) { return call('getActiveTabId', ...args); }
function fetchData(...args) { return call('fetchData', ...args); }
function loadTrends(...args) { return call('loadTrends', ...args); }
function loadBaseline(...args) { return call('loadBaseline', ...args); }
function loadSensorAssignment(...args) { return call('loadSensorAssignment', ...args); }
function checkRenderStatus(...args) { return call('checkRenderStatus', ...args); }
function showToast(...args) { return call('showToast', ...args); }

// The temperature-unit config loads in the background on every Settings visit. Surface a failure
// on the form itself: a toast disappears before it can be read and offers nothing to act on.
function setConfigFormStatus(message) {
  const el = document.getElementById('config-form-status');
  if (!el) return;
  el.textContent = message || '';
  el.hidden = !message;
}
function showConfirmDialog(...args) { return call('showConfirmDialog', ...args); }
function anySettingsFormDirty(...args) { return call('anySettingsFormDirty', ...args); }
function beginSettingsWrite(...args) { return call('beginSettingsWrite', ...args); }
function finishSettingsWrite(...args) { return call('finishSettingsWrite', ...args); }
function captureSettingsContext(...args) { return call('captureSettingsContext', ...args); }
function hasPendingSettingsWrite(...args) { return call('hasPendingSettingsWrite', ...args); }
function settingsContextIsCurrent(...args) { return call('settingsContextIsCurrent', ...args); }
function temperatureUnit(...args) { return call('temperatureUnit', ...args); }
function updateBaselineFormSaveAvailability(...args) { return call('updateBaselineFormSaveAvailability', ...args); }
function updateTargetTemperatureControls(...args) { return call('updateTargetTemperatureControls', ...args); }
function populateEnvironmentTargetFields(...args) { return call('populateEnvironmentTargetFields', ...args); }
function refreshUnitSensitiveBaselineDisplays(...args) { return call('refreshUnitSensitiveBaselineDisplays', ...args); }
function convertTargetTemperatureInputsUnit(...args) { return call('convertTargetTemperatureInputsUnit', ...args); }

function cloneConfig(config) {
  return JSON.parse(JSON.stringify(config));
}

function cacheConfig(terrariumId, config, fetchedAt) {
  if (!terrariumId || !config || typeof config !== 'object' || Array.isArray(config) || !Number.isFinite(fetchedAt)) return;
  appState.configCacheByTerrarium.set(terrariumId, {
    config: cloneConfig(config),
    fetchedAt
  });
}

export function cachedConfigForTerrarium(terrariumId, nowMs = Date.now()) {
  const entry = appState.configCacheByTerrarium.get(terrariumId);
  if (!entry || !Number.isFinite(nowMs) || !Number.isFinite(entry.fetchedAt)) return null;
  const age = nowMs - entry.fetchedAt;
  if (age < 0 || age > CONFIG_CACHE_TTL_MS) return null;
  return cloneConfig(entry.config);
}

function syncCurrentConfigCache(terrariumId) {
  const entry = appState.configCacheByTerrarium.get(terrariumId);
  if (!entry || appState.currentConfigTerrarium !== terrariumId || !appState.currentConfig) return;
  if (JSON.stringify(entry.config) !== JSON.stringify(appState.currentConfig)) {
    // A successful Settings save updates currentConfig outside this module. Preserve the original
    // fetch timestamp when copying that new value into the snapshot: switching away must not reset
    // the one-hour freshness clock and keep an old response alive indefinitely.
    cacheConfig(terrariumId, appState.currentConfig, entry.fetchedAt);
  }
}

export function getTerrariumIdFromUrl() {
  const terrariumParam = new URLSearchParams(window.location.search).get('terrarium');
  return terrariumParam && TERRARIUM_ID_PATTERN.test(terrariumParam) ? terrariumParam : null;
}

export function getAnimalTerrariums() {
  return appState.terrariumsRegistry.filter(t => t && t.role !== 'reference');
}

export function getNeutralTerrarium() {
  return {
    id: appState.activeTerrarium || appState.defaultTerrarium || 'unconfigured',
    name: 'Active Enclosure',
    theme: 'tropical',
    has_sensors: false,
    has_camera: false
  };
}

export function apiPathForTerrarium(input, terrariumId = appState.activeTerrarium) {
  if (
    typeof input !== 'string' ||
    !input.startsWith('/api/') ||
    input.startsWith('/api/terrariums') ||
    input.startsWith('/api/backup/') ||
    input.split(/[?#]/)[0] === '/api/overview' ||
    !terrariumId ||
    /[?&]terrarium=/.test(input)
  ) {
    return input;
  }
  const separator = input.includes('?') ? '&' : '?';
  return `${input}${separator}terrarium=${encodeURIComponent(terrariumId)}`;
}

export async function fetchTerrariums({ selectDefault = false, verifyRestore = false } = {}) {
  invalidateEvidenceViews(activeCtx, { keepDrafts: true, preserveOverviewReading: verifyRestore });
  const sequence = appState.registryRequestSequence = (appState.registryRequestSequence || 0) + 1;
  const readinessGeneration = appState.registryReadinessGeneration = (appState.registryReadinessGeneration || 0) + 1;
  const epoch = appState.evidenceEpoch;
  const demo = appState.demoModeActive;
  const demoId = appState.demoTerrariumId;
  const requestedScope = demo ? (demoId ? `demo:${demoId}` : null) : 'real';
  appState.registryReadinessKnown = false;
  appState.registryNeedsSetup = null;
  appState.registryReadinessScope = null;
  settleChecklist(activeCtx);
  const current = () => sequence === appState.registryRequestSequence && epoch === appState.evidenceEpoch
    && readinessGeneration === appState.registryReadinessGeneration
    && demo === appState.demoModeActive && demoId === appState.demoTerrariumId;
  const requestedTerrarium = appState.demoModeActive && appState.demoTerrariumId
    ? appState.demoTerrariumId
    : selectDefault ? null : getTerrariumIdFromUrl() || appState.activeTerrarium || appState.defaultTerrarium;
  try {
    const resp = verifyRestore ? await fetch('/api/terrariums', { cache: 'no-store', redirect: 'error' }) : await fetch('/api/terrariums');
    if (!resp.ok) {
      let message = 'Failed to load terrarium registry';
      try {
        const errorData = await resp.json();
        if (typeof errorData?.error === 'string') message = errorData.error;
      } catch {
        // Keep the stable client-facing message when the error body is not JSON.
      }
      throw new Error(message);
    }
    const data = await resp.json();
    if (!current()) return { stale: true, needsSetup: false };
    validateRegistryRead(data, demo);
    if (demo && (!demoId || data.needs_setup || data.terrariums.length !== 1 || data.terrariums[0].id !== demoId || data.terrariums[0].role === 'reference')) {
      throw new Error('The Demo enclosure could not be verified. Reload to check the workspace.');
    }
    appState.registryRefreshRequired = false;
    // Registry reads are the authoritative refresh boundary used after restore and other fleet
    // changes. A restore can replace config for inactive enclosures too, so no per-enclosure
    // snapshot survives a successful registry refresh.
    appState.configCacheByTerrarium.clear();
    // Fresh instance: no terrariums configured yet -> trigger first-run onboarding.
    if (data.needs_setup === true || (data.needs_setup === undefined && data.terrariums.length === 0)) {
        appState.terrariumsRegistry = [];
        appState.defaultTerrarium = null;
        appState.activeTerrarium = null;
        populateSwitcher(null);
        publishRegistryReadiness(readinessGeneration, data.needs_setup, requestedScope);
        return { needsSetup: true };
    }
    appState.terrariumsRegistry = data.terrariums;
    appState.defaultTerrarium = registryDefault(data);
    appState.activeTerrarium = requestedTerrarium || appState.defaultTerrarium;
    populateSwitcher(appState.activeTerrarium);
    publishRegistryReadiness(readinessGeneration, data.needs_setup, requestedScope);
    return { needsSetup: false };
  } catch (err) {
    if (!current()) return { stale: true, needsSetup: false };
    console.error('Failed to fetch terrariums registry:', err);
    throw err;
  }
}

function publishRegistryReadiness(generation, needsSetup, scope) {
  if (generation !== appState.registryReadinessGeneration) return;
  appState.registryReadinessKnown = typeof needsSetup === 'boolean';
  appState.registryNeedsSetup = appState.registryReadinessKnown ? needsSetup : null;
  appState.registryReadinessScope = appState.registryReadinessKnown ? scope : null;
  settleChecklist(activeCtx);
}

function invalidateRegistryReadiness() {
  appState.registryReadinessGeneration = (appState.registryReadinessGeneration || 0) + 1;
  appState.registryReadinessKnown = false;
  appState.registryNeedsSetup = null;
  appState.registryReadinessScope = null;
  appState.checklistGeneration = (appState.checklistGeneration || 0) + 1;
  appState.checklistRenderedContext = null;
  settleChecklist(activeCtx);
}

export function populateSwitcher(defaultT) {
  const switcher = document.getElementById('terrarium-switcher');
  const trigger = document.getElementById('terrarium-picker-trigger');
  const list = document.getElementById('terrarium-picker-list');
  if (!switcher && !list) return;
  if (switcher) switcher.innerHTML = '';
  if (list) list.innerHTML = '';
  // Reference (ambient) zones are sensor-only — never shown in the animal terrarium switcher.
  const allAnimalTerrariums = getAnimalTerrariums();
  // The registry is already scoped by the server to the trusted workspace.
  const animalTerrariums = allAnimalTerrariums;
  const activeId = animalTerrariums.some(t => t.id === defaultT) ? defaultT : (animalTerrariums[0]?.id || '');
  animalTerrariums.forEach(t => {
    if (switcher) {
      const opt = document.createElement('option');
      opt.value = t.id;
      opt.textContent = t.name;
      switcher.appendChild(opt);
    }
    if (list) {
      const option = document.createElement('button');
      option.type = 'button';
      option.className = 'terrarium-picker-option';
      option.id = `terrarium-picker-option-${t.id}`;
      option.dataset.terrariumId = t.id;
      option.setAttribute('role', 'option');
      option.setAttribute('aria-selected', t.id === activeId ? 'true' : 'false');
      option.tabIndex = t.id === activeId ? 0 : -1;

      const icon = document.createElement('span');
      icon.className = 'terrarium-picker-option-icon';
      icon.textContent = getTerrariumEmoji(t);

      const copy = document.createElement('span');
      copy.className = 'terrarium-picker-option-copy';
      const name = document.createElement('span');
      name.className = 'terrarium-picker-option-name';
      name.textContent = t.name || t.id;
      const meta = document.createElement('span');
      meta.className = 'terrarium-picker-option-meta';
      meta.textContent = terrariumPickerMeta(t);
      copy.append(name, meta);

      option.append(icon, copy);
      option.addEventListener('click', () => switchActiveTerrarium(t.id));
      list.appendChild(option);
    }
  });
  if (switcher) switcher.value = activeId;
  const singleAnimal = animalTerrariums.length <= 1;
  if (switcher) {
    switcher.disabled = singleAnimal;
    switcher.setAttribute('aria-hidden', 'true');
  }
  if (trigger) {
    trigger.disabled = singleAnimal;
    trigger.setAttribute('aria-disabled', singleAnimal ? 'true' : 'false');
    trigger.setAttribute('aria-expanded', 'false');
  }
  updateTerrariumPickerTrigger(activeId);
  const shell = (switcher || trigger)?.closest('.terrarium-switcher-shell');
  if (shell) shell.classList.toggle('no-switch', singleAnimal);
  const label = document.querySelector('.terrarium-switcher-label');
  if (label) label.classList.toggle('no-switch', singleAnimal);
  closeTerrariumPicker({ focusTrigger: false });
}

function terrariumPickerMeta(t = {}) {
  const parts = [];
  if (t.resident) parts.push(t.resident);
  if (t.species) parts.push(t.species);
  return parts.join(' · ') || t.habitat_type || t.type || TERRARIUM_HABITAT_DESCRIPTORS[t.theme] || 'bioactive enclosure';
}

function terrariumPickerElements() {
  return {
    trigger: document.getElementById('terrarium-picker-trigger'),
    panel: document.getElementById('terrarium-picker-panel'),
    list: document.getElementById('terrarium-picker-list'),
    switcher: document.getElementById('terrarium-switcher')
  };
}

function terrariumPickerOptions() {
  const { list } = terrariumPickerElements();
  return list ? Array.from(list.querySelectorAll('.terrarium-picker-option')) : [];
}

function updateTerrariumPickerTrigger(activeId = appState.activeTerrarium) {
  const current = appState.terrariumsRegistry.find(t => t.id === activeId) || getActiveTerrarium();
  if (!current) return;
  for (const option of terrariumPickerOptions()) {
    const selected = option.dataset.terrariumId === current.id;
    option.classList.toggle('active', selected);
    option.setAttribute('aria-selected', selected ? 'true' : 'false');
    option.tabIndex = selected ? 0 : -1;
  }
}

export function openTerrariumPicker() {
  const { trigger, panel } = terrariumPickerElements();
  if (!trigger || !panel || trigger.disabled) return;
  const doc = panel.ownerDocument;
  const win = doc.defaultView;
  pickerReturnPosition = { left: win.scrollX, top: win.scrollY };
  panel.hidden = false;
  syncHeaderGeometry(doc);
  trigger.setAttribute('aria-expanded', 'true');
  const activeOption = terrariumPickerOptions().find(option => option.dataset.terrariumId === appState.activeTerrarium) || terrariumPickerOptions()[0];
  if (activeOption) {
    activeOption.focus({ preventScroll: true });
    scrollPickerOption(activeOption);
  }
}

export function closeTerrariumPicker({ focusTrigger = true } = {}) {
  const { trigger, panel } = terrariumPickerElements();
  if (!panel) return;
  const doc = panel.ownerDocument;
  const header = doc.querySelector('.app-header');
  const reflow = header?.classList.contains('picker-reflow');
  panel.hidden = true;
  syncHeaderGeometry(doc);
  if (trigger) {
    trigger.setAttribute('aria-expanded', 'false');
    if (focusTrigger) {
      trigger.focus({ preventScroll: true });
      // Explicit focus-return closes restore the viewport from which a constrained header opened.
      // Outside-click closes keep the user's current scroll instead.
      if (reflow && pickerReturnPosition && doc.defaultView.scrollY !== pickerReturnPosition.top) {
        doc.defaultView.scrollTo({ ...pickerReturnPosition, behavior: 'instant' });
      }
    }
  }
  pickerReturnPosition = null;
}

export function toggleTerrariumPicker() {
  const { panel } = terrariumPickerElements();
  if (panel && !panel.hidden) closeTerrariumPicker();
  else openTerrariumPicker();
}

export function focusTerrariumPickerOption(direction) {
  const options = terrariumPickerOptions();
  if (!options.length) return;
  const currentIndex = Math.max(0, options.indexOf(document.activeElement));
  let nextIndex = currentIndex;
  if (direction === 'first') nextIndex = 0;
  else if (direction === 'last') nextIndex = options.length - 1;
  else nextIndex = (currentIndex + direction + options.length) % options.length;
  options.forEach(option => { option.tabIndex = -1; });
  options[nextIndex].tabIndex = 0;
  options[nextIndex].focus({ preventScroll: true });
  const panel = options[nextIndex].ownerDocument.getElementById('terrarium-picker-panel');
  const frame = panel.getBoundingClientRect();
  if (frame.top < 0 || frame.bottom > panel.ownerDocument.defaultView.innerHeight) panel.scrollIntoView({ block: 'nearest' });
  scrollPickerOption(options[nextIndex]);
}

function scrollPickerOption(option) {
  const panel = option.ownerDocument.getElementById('terrarium-picker-panel');
  const box = option.getBoundingClientRect();
  const frame = panel.getBoundingClientRect();
  const style = option.ownerDocument.defaultView.getComputedStyle(panel);
  const inset = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.borderTopWidth) || 0);
  // An oversized row starts at its name, never jumps straight to its clipped suffix.
  if (box.height > frame.height - 2 * inset || box.top < frame.top + inset) panel.scrollTop += box.top - frame.top - inset;
  else if (box.bottom > frame.bottom - inset) panel.scrollTop += box.bottom - frame.bottom + inset;
}

export async function switchActiveTerrarium(nextTerrarium, { now = Date.now, syncUrl = true } = {}) {
  const { switcher } = terrariumPickerElements();
  if (!nextTerrarium || appState.demoTransition) return false;
  if (appState.demoModeActive && !getAnimalTerrariums().some(t => t.id === nextTerrarium)) {
    if (switcher) switcher.value = appState.demoTerrariumId || appState.activeTerrarium;
    updateTerrariumPickerTrigger(appState.demoTerrariumId || appState.activeTerrarium);
    closeTerrariumPicker();
    return false;
  }
  if (nextTerrarium === appState.activeTerrarium) {
    closeTerrariumPicker();
    updateTerrariumPickerTrigger(appState.activeTerrarium);
    return true;
  }
  if (nextTerrarium !== appState.activeTerrarium) {
    const previous = appState.activeTerrarium;
    const epoch = appState.evidenceEpoch;
    const discard = !recordEditorBlocksNavigation(activeCtx) && await confirmDiscardSettingsChanges({ reason: 'switch terrariums' });
    if (!discard || previous !== appState.activeTerrarium || epoch !== appState.evidenceEpoch) {
      if (switcher) switcher.value = appState.activeTerrarium;
      updateTerrariumPickerTrigger(appState.activeTerrarium);
      closeTerrariumPicker();
      return false;
    }
  }
  if (hasPendingSettingsWrite(appState.activeTerrarium)) {
    // A successful config save may finish after this enclosure becomes inactive, where its response
    // cannot update currentConfig. Drop the pre-save snapshot so switching back must read the saved
    // server value instead of masking it for the remainder of the TTL.
    appState.configCacheByTerrarium.delete(appState.activeTerrarium);
  } else {
    syncCurrentConfigCache(appState.activeTerrarium);
  }
  activateTerrarium(nextTerrarium, { now, syncUrl, allowCached: true });
  return true;
}

function activateTerrarium(nextTerrarium, { now = Date.now, syncUrl = true, allowCached = false } = {}) {
  const { switcher } = terrariumPickerElements();
  invalidateEvidenceViews(activeCtx, { keepDrafts: true });
  // Switching the active enclosure is an explicit context change: tear down live camera feeds.
  call('stopLiveCameraFeeds');
  appState.activeTerrarium = nextTerrarium;
  if (switcher) switcher.value = appState.activeTerrarium;
  updateTerrariumPickerTrigger(appState.activeTerrarium);
  closeTerrariumPicker();
  invalidateSettingsForms({ resetOverviewReading: true });
  if (syncUrl) syncStateToUrl(appState.selectedDate, getActiveTabId(), appState.activeTerrarium);
  applyTerrariumSettings();
  fetchConfig({ allowCached, now });
  fetchData();
  if (getActiveTabId() === 'tab-overview') call('loadOnboardingChecklist');
  if (getActiveTabId() === 'tab-trends') loadTrends();
  if (getActiveTabId() === 'tab-reports') call('enterReports');
  if (getActiveTabId() === 'tab-settings') {
    if (!appState.demoModeActive) call('loadSetupValidation');
    loadBaseline();
    loadSensorAssignment();
    call('loadOverviewReading');
    checkRenderStatus();
    call('loadCameraLiveConfig');
    call('loadLiveMonitorModeSetting');
  }
}

export function replaceRemovedSelection() {
  appState.configCacheByTerrarium.delete(appState.activeTerrarium);
  invalidateRegistryReadiness();
  populateSwitcher(appState.defaultTerrarium);
  activateTerrarium(appState.defaultTerrarium);
}

let removalReview;

function updateTerrariumRemovalControls() {
  const removePanel = document.getElementById('terrarium-remove-panel');
  const removeButton = document.getElementById('btn-remove-terrarium');
  if (!removePanel || !removeButton) return;
  const current = getActiveTerrarium();
  const preserve = document.getElementById('preserve-terrarium-data');
  if (removePanel.dataset.terrarium !== current.id) {
    removalReview?.abort();
    if (preserve) preserve.checked = true;
    removePanel.dataset.terrarium = current.id;
  }
  const canRemove = getAnimalTerrariums().length > 1;
  removePanel.hidden = !canRemove;
  removeButton.disabled = !canRemove;
  removeButton.textContent = preserve?.checked === false
    ? `Delete saved data for ${current.name || current.id} and remove from list` : 'Remove from list';
}

export function getActiveTerrarium() {
  return appState.terrariumsRegistry.find(t => t.id === appState.activeTerrarium) ||
    getNeutralTerrarium();
}

export function getTerrariumEmoji(t = getActiveTerrarium()) {
  if (t.icon) return t.icon;
  return TERRARIUM_THEME_EMOJIS[t.theme] || '🏡';
}

export function getTerrariumName() {
  return getActiveTerrarium().name || 'Active Enclosure';
}

export function getResidentName() {
  return getActiveTerrarium().resident || 'Resident';
}

export function getSpeciesName() {
  return getActiveTerrarium().species || 'resident species';
}

export function getSightingLabel(confirmed = false) {
  return `${getTerrariumEmoji()} ${getResidentName()} Sighted${confirmed ? ' ✅' : ''}`;
}

export function capabilityEmptyState(kind) {
  const name = escapeHtml(getTerrariumName());
  if (kind === 'camera') {
    return `
      <div class="capability-empty-state">
        <strong>Camera not configured for ${name} yet.</strong>
        <p>Observation timelines, uploads, sightings, and timelapse tools will become available after this enclosure has a camera/source configured in the registry.</p>
      </div>
    `;
  }
  if (kind === 'sensors') {
    return `
      <div class="capability-empty-state">
        <strong>Sensor history unavailable for ${name}.</strong>
        <p>Trend charts will appear after this enclosure has a sensor source configured and synced.</p>
      </div>
    `;
  }
  return `
    <div class="capability-empty-state">
      <strong>This capability is not configured for ${name}.</strong>
    </div>
  `;
}

function capabilityDescribedByTokens(value) {
  return String(value || '').split(/\s+/).filter(Boolean);
}

// Point a control at the visible capability reason through aria-describedby. The original attribute
// is captured once and restored exactly, so pre-existing tokens (and the attribute's presence)
// survive disable/enable cycles and a changed reason rebuilds from that same base. Single owner
// assumption: nothing else appends tokens to these controls while they are disabled (form
// validation skips and clears disabled fields), so the snapshot cannot drop a foreign token.
function syncCapabilityDescription(el, targetId) {
  if (targetId) {
    if (!el.dataset.capabilityDescribedbyId) {
      el.dataset.capabilityOriginalDescribedby = el.getAttribute('aria-describedby') || '';
      el.dataset.capabilityHadDescribedby = el.hasAttribute('aria-describedby') ? '1' : '0';
    }
    const tokens = capabilityDescribedByTokens(el.dataset.capabilityOriginalDescribedby);
    if (!tokens.includes(targetId)) tokens.push(targetId);
    el.setAttribute('aria-describedby', tokens.join(' '));
    el.dataset.capabilityDescribedbyId = targetId;
    return;
  }
  if (!el.dataset.capabilityDescribedbyId) return;
  if (el.dataset.capabilityHadDescribedby === '1') {
    el.setAttribute('aria-describedby', el.dataset.capabilityOriginalDescribedby || '');
  } else {
    el.removeAttribute('aria-describedby');
  }
  delete el.dataset.capabilityDescribedbyId;
  delete el.dataset.capabilityOriginalDescribedby;
  delete el.dataset.capabilityHadDescribedby;
}

export function setControlCapability(el, enabled, _disabledMessage, disableNative = true, describedById = '') {
  if (!el) return;
  const capabilityDisabled = !enabled && disableNative;
  el.classList.toggle('capability-disabled', capabilityDisabled);
  syncCapabilityDescription(el, capabilityDisabled ? describedById : '');
  if (disableNative) {
    el.setAttribute('aria-disabled', enabled ? 'false' : 'true');
  } else {
    el.removeAttribute('aria-disabled');
  }
  if (disableNative && 'disabled' in el) {
    el.disabled = !enabled;
  }
  if (el.tagName === 'A') {
    if (!enabled && disableNative) {
      if (el.hasAttribute('href')) {
        el.dataset.capabilityHref = el.getAttribute('href');
        el.removeAttribute('href');
      }
      if (el.hasAttribute('tabindex') && !el.dataset.capabilityTabindex) {
        el.dataset.capabilityTabindex = el.getAttribute('tabindex');
      }
      el.setAttribute('tabindex', '-1');
    } else {
      if (el.dataset.capabilityHref) {
        el.setAttribute('href', el.dataset.capabilityHref);
        delete el.dataset.capabilityHref;
      }
      if (el.dataset.capabilityTabindex) {
        el.setAttribute('tabindex', el.dataset.capabilityTabindex);
        delete el.dataset.capabilityTabindex;
      } else if (el.getAttribute('tabindex') === '-1') {
        el.removeAttribute('tabindex');
      }
    }
  }
}

export function applyTerrariumSettings() {
  syncRemovalHold();
  const currentT = getActiveTerrarium();
  if (!currentT) return;
  const emoji = getTerrariumEmoji(currentT);
  const name = currentT.name || currentT.id;
  const hasCamera = currentT.has_camera !== false;
  const hasCameraHistorySource = hasCamera || !!currentT.camera_prefix;
  appState.activeTerrariumTheme = TERRARIUM_THEMES.has(currentT.theme) ? currentT.theme : 'tropical';

  // Toggle CSS theme classes (supports any registered theme)
  TERRARIUM_THEMES.forEach(themeName => document.body.classList.remove(`theme-${themeName}`));
  document.body.classList.add(`theme-${appState.activeTerrariumTheme}`);

  // Update sidebar branding dynamically if elements exist
  const headerTitle = document.getElementById('terrarium-logo-name');
  if (headerTitle) {
    headerTitle.textContent = name;
  }
  updateTerrariumRemovalControls();

  // Update logo emoji in header
  const logoEmoji = document.querySelector('.logo-emoji');
  if (logoEmoji) {
    logoEmoji.textContent = emoji;
  }
  updateTerrariumPickerTrigger(currentT.id);

  // Live stream / camera actions
  const uploadDropzone = document.getElementById('timeline-upload-dropzone');
  const cameraMessage = `Camera not configured for ${name} yet.`;
  setControlCapability(uploadDropzone, true, cameraMessage);

  // Camera-only settings stay visible as explanatory empty states when unavailable.
  setSettingsCapabilityEmpty('timelapse-settings-section', hasCameraHistorySource, {
    title: 'Camera not configured',
    message: currentT.camera_prefix
      ? `Live camera is disabled for ${name}, but saved camera files matching “${currentT.camera_prefix}” can still be reviewed.`
      : cameraMessage
  });

  // Update dynamic download link before capability toggling so disabled anchors
  // do not regain live hrefs after being marked unavailable.
  const linkFfmpegList = document.getElementById('link-ffmpeg-list');
  if (linkFfmpegList) {
    if (hasCameraHistorySource) delete linkFfmpegList.dataset.capabilityHref;
    const mode = document.getElementById('timelapse-mode')?.value || 'daily-best';
    const crossfadeEl = document.getElementById('timelapse-crossfade');
    const xfade = crossfadeEl ? crossfadeEl.checked : (mode === 'daily-best');
    linkFfmpegList.href = `/api/timelapse-candidates/ffmpeg-list?terrarium=${encodeURIComponent(appState.activeTerrarium)}&mode=${encodeURIComponent(mode)}&crossfade=${xfade ? 'true' : 'false'}`;
  }

  // Timelapse rendering controls/sub-pane in Settings
  const timelapseControls = document.getElementById('timelapse-controls-container');
  if (timelapseControls) {
    const capabilityStatus = resolveTimelapseRenderStatus();
    const capabilityMessageId = capabilityStatus?.id || '';
    timelapseControls.classList.toggle('capability-disabled', !hasCameraHistorySource);
    timelapseControls.querySelectorAll('button, select, input, a')
      .forEach(el => setControlCapability(el, hasCameraHistorySource, cameraMessage, true, capabilityMessageId));
    if (!hasCameraHistorySource && capabilityStatus) {
      capabilityStatus.hidden = false;
      capabilityStatus.style.color = 'var(--text-secondary)';
      capabilityStatus.textContent = cameraMessage;
    } else if (hasCameraHistorySource && capabilityStatus?.textContent?.includes('Camera not configured')) {
      capabilityStatus.hidden = true;
      capabilityStatus.textContent = '';
    }
  }

  const settingsTitle = document.getElementById('baseline-settings-title');
  if (settingsTitle) settingsTitle.innerHTML = `<span class="icon ph ph-gear-six" aria-hidden="true"></span> ${escapeHtml(name)} Care &amp; Setup`;
  const resNameInput = document.getElementById('res-name');
  const resSpeciesInput = document.getElementById('res-species');
  if (resNameInput) resNameInput.placeholder = `e.g. ${getResidentName()}`;
  if (resSpeciesInput) resSpeciesInput.placeholder = `e.g. ${getSpeciesName()}`;
  populateBrandingForm(currentT);
  if (appState.baselineFormTerrarium === currentT.id) updateBaselineFormSaveAvailability();

  document.title = `${name} — Gaia Terrarium Tracker`;
}

function syncRemovalHold() {
  const panel = document.querySelector('#tab-settings .settings-container');
  if (!panel) return;
  if (appState.pendingTerrariumRemovals?.has(appState.activeTerrarium)) {
    if (!panel.inert) { panel.dataset.removalHold = 'true'; panel.inert = true; }
  } else if (panel.dataset.removalHold) {
    delete panel.dataset.removalHold;
    panel.inert = false;
  }
}

export async function removeActiveTerrarium() {
  if (removalReview || recordEditorBlocksNavigation(activeCtx)) return;
  updateTerrariumRemovalControls();
  const currentT = getActiveTerrarium();
  const preserve = document.getElementById('preserve-terrarium-data');
  const preserveData = preserve?.checked !== false;
  if (preserve) preserve.checked = true;
  updateTerrariumRemovalControls();
  if (!currentT.id || currentT.id !== appState.activeTerrarium || (currentT.role !== 'reference' && getAnimalTerrariums().length <= 1)) {
    showToast('At least one terrarium must remain configured.', 'error');
    return;
  }
  if (hasPendingSettingsWrite(currentT.id)) {
    showToast(`Settings are still saving for ${currentT.name || currentT.id}. Wait for the save to finish before removing it.`, 'error');
    return;
  }

  const review = new AbortController();
  removalReview = review;
  const { sameActor, ready, publish } = captureRegistryWrite(appState, replaceRemovedSelection);
  const target = `${currentT.name || currentT.id} (${currentT.id})`;
  let discardNotes;
  const isCurrent = () => !review.signal.aborted && sameActor() && currentT === getActiveTerrarium() && !hasPendingSettingsWrite(currentT.id);
  try {
    const confirmed = await showConfirmDialog({
      title: preserveData ? `Remove ${currentT.name || currentT.id}?` : 'Delete saved data and remove from list?',
      message: (preserveData ? `Remove ${target} from the switcher? Its saved data will stay on disk. Generated videos are kept too.`
        : `Remove ${target} from the switcher and permanently delete its notes, photos, reports, settings and generated videos? Original camera frames stay unchanged.`)
        + ' This will disconnect the live camera and clear its saved credentials.',
      icon: '🗑️', signal: review.signal, scrollable: true, actionReview: true, reviewLabel: 'Enclosure removal',
      confirmLabel: preserveData ? 'Remove from list' : 'Delete data and remove',
      cancelLabel: 'Cancel', variant: preserveData ? 'primary' : 'danger'
    });
    if (!confirmed || !isCurrent()) return;
    appState.caretakerResidentEditor?.stash();
    discardNotes = prepareNoteDiscard(appState, currentT.id);
    if (discardNotes) {
      const discard = await showConfirmDialog({
        title: 'Discard unfinished day notes?',
        message: `Removing ${target} will discard its unsaved day notes and exact retry information. An unconfirmed note may already be saved.`,
        confirmLabel: 'Discard notes and remove', cancelLabel: 'Keep notes', variant: 'danger', signal: review.signal
      });
      if (!discard || !isCurrent()) return;
    }
    if (anySettingsFormDirty() && !await confirmDiscardSettingsChanges({ reason: 'remove a terrarium', resetOnConfirm: false })) return;
    if (!isCurrent() || !ready(activeCtx)) return;
  } finally {
    removalReview = null;
  }

  const btnRemove = document.getElementById('btn-remove-terrarium');
  if (btnRemove) {
    btnRemove.disabled = true;
    btnRemove.textContent = 'Removing...';
  }

  beginSettingsWrite(currentT.id);
  const removing = appState.pendingTerrariumRemovals ||= new Set();
  removing.add(currentT.id);
  syncRemovalHold();
  try {
    const resp = await fetch(`/api/terrariums/${encodeURIComponent(currentT.id)}`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ preserveData })
    });

    if (!resp.ok) {
      const errData = await resp.json().catch(() => ({}));
      throw new Error(errData.error || 'Failed to remove terrarium');
    }

    const data = await resp.json();
    if (!sameActor()) return;
    if (data?.removed !== currentT.id || data.preservedData !== preserveData || !Array.isArray(data.terrariums)
      || data.terrariums.some(t => !t?.id || t.id === currentT.id)
      || !data.terrariums.some(t => t.role !== 'reference' && (data.default_terrarium === null || t.id === data.default_terrarium))) {
      throw new Error('Removal could not be verified. Reload the enclosure list before retrying.');
    }
    const incomplete = [data.dataCleanupPending && 'saved data', data.videoCleanupPending && 'generated videos'].filter(Boolean);
    const pending = data.cameraCleanupPending === true || incomplete.length > 0;
    const files = incomplete.length ? `Check storage. Manual cleanup is needed for ${incomplete.join(' and ')}.`
      : `Saved data and generated videos were ${preserveData ? 'kept' : 'deleted'}.`;
    const outcome = `Removed ${target} from the switcher. ${files}`
      + (data.cameraCleanupPending ? ' Live camera disconnected. Credential cleanup is pending. Check camera storage.' : ' Live camera settings were cleared.');
    appState.configCacheByTerrarium.delete(currentT.id);
    // The exact removal receipt settles the reviewed drafts even when a
    // competing registry update requires a separate refresh that may fail.
    discardNotes?.();
    const publication = await publish(data, outcome);
    if (!sameActor()) return;
    if (publication && !publication.removedSelection) {
      invalidateRegistryReadiness();
      populateSwitcher(appState.activeTerrarium);
    }
    // The validated receipt confirms this removal even if a newer list is still loading.
    showToast(outcome, pending ? 'warning' : 'success');
  } catch (err) {
    if (sameActor()) showToast(err.message, 'error');
  } finally {
    removing.delete(currentT.id);
    syncRemovalHold();
    finishSettingsWrite(currentT.id);
    if (preserve) preserve.checked = true;
    updateTerrariumRemovalControls();
  }
}

export async function fetchConfig({ allowCached = false, now = Date.now, verifyRestore = false } = {}) {
  const ctx = captureSettingsContext(['terrarium']);
  const terrariumId = ctx.terrarium;
  if (hasPendingSettingsWrite(terrariumId)) return;
  if (currentRole() === 'keeper') {
    updateBaselineFormSaveAvailability();
    return;
  }
  if (appState.currentConfigTerrarium === terrariumId && isSettingsFormDirty('systemEngine')) return;
  let settledResolve;
  let configSettled = false;
  const settleConfig = value => {
    if (configSettled) return;
    configSettled = true;
    settledResolve?.(value);
  };
  const settledPromise = new Promise(resolve => { settledResolve = resolve; });
  appState.configSettledPromise = settledPromise;
  const loadGeneration = ++appState.configLoadGeneration;
  const loadIsCurrent = () => loadGeneration === appState.configLoadGeneration && settingsContextIsCurrent(ctx);
  const previousTemperatureUnit = temperatureUnit();
  if (loadIsCurrent()) {
    appState.currentConfig = null;
    appState.currentConfigTerrarium = null;
    settingsReadStatus('config');
    setConfigFormStatus('');
    setConfigFormSaveReady(false);
    updateBaselineFormSaveAvailability();
  }
  const runFetch = async () => {
    try {
      const nowMs = Number(now());
      let config = allowCached && !verifyRestore ? cachedConfigForTerrarium(terrariumId, nowMs) : null;
      if (!config) {
        const url = apiPathForTerrarium('/api/config', terrariumId);
        const resp = verifyRestore ? await fetch(url, { cache: 'no-store', redirect: 'error' }) : await fetch(url);
        if (!resp.ok) {
          throw new Error('Failed to fetch configuration settings');
        }
        config = await resp.json();
        if (!config || typeof config !== 'object' || Array.isArray(config)) {
          throw new Error('Configuration settings response is invalid');
        }
        if (!loadIsCurrent()) return;
        if (hasPendingSettingsWrite(terrariumId)) return;
        cacheConfig(terrariumId, config, Number(now()));
      }
      if (!loadIsCurrent()) return;
      if (hasPendingSettingsWrite(terrariumId)) return;
      appState.currentConfig = cloneConfig(config);
      appState.currentConfigTerrarium = terrariumId;
      settleConfig(appState.currentConfig);
      if (document.getElementById('temperature-unit')) {
        document.getElementById('temperature-unit').value = appState.currentConfig.temperatureUnit || 'c';
      }
      updateTargetTemperatureControls();
      const nextTemperatureUnit = temperatureUnit();
      const baselineDirty = isSettingsFormDirty('enclosureBaseline');
      const shouldRefreshBaselineTargets = shouldRefreshBaselineTargetsAfterConfigSave({
        baseline: appState.currentBaseline,
        baselineTerrarium: appState.baselineFormTerrarium,
        saveTerrarium: terrariumId,
        activeTabId: getActiveTabId(),
        baselineDirty
      });
      if (shouldRefreshBaselineTargets) {
        populateEnvironmentTargetFields(appState.currentBaseline.environment_targets || {});
        // Re-displaying the (unchanged) saved targets in a different unit is
        // programmatic, not a user edit, so the baseline form's dirty
        // baseline is refreshed here too.
        markSettingsFormClean('enclosureBaseline');
        refreshUnitSensitiveBaselineDisplays(terrariumId);
      } else if (appState.baselineFormTerrarium === terrariumId && baselineDirty) {
        if (previousTemperatureUnit !== nextTemperatureUnit) {
          convertTargetTemperatureInputsUnit(previousTemperatureUnit, nextTemperatureUnit);
        }
      } else {
        refreshUnitSensitiveBaselineDisplays(terrariumId);
      }
      if (!loadIsCurrent()) return;
      markSettingsFormClean('systemEngine');
      setConfigFormStatus('');
      updateConfigFormSaveAvailability();
      updateBaselineFormSaveAvailability();
    } catch (err) {
      settleConfig(null);
      if (!loadIsCurrent()) return;
      appState.currentConfig = null;
      appState.currentConfigTerrarium = null;
      updateConfigFormSaveAvailability();
      updateBaselineFormSaveAvailability();
      // This load runs in the background on every visit, so report the failure on the form
      // itself. A toast is gone before the keeper can read it and offers nothing to act on.
      setConfigFormStatus(`Temperature unit could not be loaded: ${err.message || 'unknown error'}.`);
      settingsReadStatus('config', 'Temperature unit unavailable. Retry before editing enclosure settings.');
      const configFormButton = document.getElementById('config-form')?.querySelector('button[type="submit"]');
      if (configFormButton) configFormButton.textContent = 'Temperature unit unavailable';
    } finally {
      // Stale contexts and pending writes can return before publishing a config. Always settle
      // this request's unit/config boundary so Trends requests cannot wait forever.
      settleConfig(null);
      if (appState.configLoadGeneration === loadGeneration && appState.configInFlightTerrarium === terrariumId) {
        appState.configInFlightPromise = null;
        appState.configInFlightTerrarium = null;
        if (appState.configSettledPromise === settledPromise) appState.configSettledPromise = null;
      }
    }
  };
  appState.configInFlightTerrarium = terrariumId;
  const inFlight = runFetch();
  // A cache hit completes synchronously and has already released its slot.
  if (appState.configSettledPromise === settledPromise) appState.configInFlightPromise = inFlight;
  return inFlight;
}

// Measure the name trigger in header coordinates: sticky scrolling moves both together.
// Constrained headers scroll normally, without moving the anchored panel below later content.
function syncHeaderGeometry(doc) {
  const header = doc.querySelector('.app-header');
  if (!header) return;
  const win = doc.defaultView;
  const style = win.getComputedStyle(header);
  const box = header.getBoundingClientRect();
  const context = [...header.querySelectorAll('.logo-container, .header-status')];
  const height = context.length ? Math.max(...context.map(el => el.getBoundingClientRect().bottom)) - box.top
    + parseFloat(style.paddingBottom) + parseFloat(style.borderBottomWidth) : box.height;
  header.classList.toggle('header-scrolls', height > win.innerHeight / 2);
  const panel = doc.getElementById('terrarium-picker-panel');
  const shell = header.querySelector('.terrarium-switcher-shell');
  const column = header.querySelector('.logo-container');
  if (shell && column) {
    // Enlarge only the hit surface; the visible name/emoji/caret keep their intrinsic axis.
    shell.style.setProperty('--picker-trigger-min-width', `${Math.min(column.getBoundingClientRect().width,
      parseFloat(style.getPropertyValue('--dropdown-panel-width')) || 0)}px`);
    shell.style.setProperty('--picker-label-width', `${shell.getBoundingClientRect().width}px`);
  }
  const trigger = doc.getElementById('terrarium-picker-trigger')?.getBoundingClientRect() || box;
  const triggerBottom = trigger.bottom - box.top;
  if (panel) {
    panel.style.setProperty('--picker-trigger-bottom', `${triggerBottom}px`);
    panel.style.setProperty('--picker-trigger-width', `${trigger.width}px`);
  }
  const option = panel?.querySelector('.terrarium-picker-option-name');
  const optionStyle = option ? win.getComputedStyle(option) : null;
  const panelStyle = panel ? win.getComputedStyle(panel) : null;
  const inset = 2 * ((parseFloat(panelStyle?.paddingTop) || 0) + (parseFloat(panelStyle?.borderTopWidth) || 0));
  const gap = 2 * (parseFloat(style.rowGap) || 0);
  // Oversized names scroll inside a frame that always fits a line and a touch target.
  const minimum = Math.max(parseFloat(style.getPropertyValue('--touch-target-min')) || 0,
    parseFloat(optionStyle?.lineHeight) || 1.5 * (parseFloat(optionStyle?.fontSize) || 0)) + inset;
  const required = minimum + gap;
  if (panel && !panel.hidden && panel.style.getPropertyValue('--picker-option-height') !== `${minimum}px`) {
    panel.style.setProperty('--picker-option-height', `${minimum}px`);
  }
  header.classList.toggle('picker-reflow', !!panel && !panel.hidden && (height > win.innerHeight / 2
    || style.getPropertyValue('--header-position').trim() === 'static' || win.innerHeight - triggerBottom < required));
  const value = `${height}px`;
  if (doc.documentElement.style.getPropertyValue('--app-header-height') !== value) {
    doc.documentElement.style.setProperty('--app-header-height', value);
  }
}

export function bindTerrariumManagerControls(ctx, ports = {}, { signal } = {}) {
  if (signal?.aborted) return;
  if (ctx) init(ctx);
  const options = signal ? { signal } : undefined;
  const doc = ctx?.deps?.document || (typeof document !== 'undefined' ? document : null);
  if (!doc) return;

  const header = doc.querySelector('.app-header');
  if (header) {
    const win = doc.defaultView;
    const sync = () => syncHeaderGeometry(doc);
    const observer = typeof win.ResizeObserver === 'function' ? new win.ResizeObserver(sync) : null;
    // Copy can rewrap inside an unchanged logo row; observe its intrinsic boxes too.
    for (const element of [header, ...header.querySelectorAll('.header-enclosure-row, .terrarium-switcher-shell')]) observer?.observe(element);
    signal?.addEventListener('abort', () => observer?.disconnect(), { once: true });
    win.addEventListener('resize', sync, options);
    sync();
  }

  const switcher = doc.getElementById('terrarium-switcher');
  if (switcher) {
    switcher.addEventListener('change', async (e) => {
      await switchActiveTerrarium(e.target.value);
    }, options);
  }

  const pickerTrigger = doc.getElementById('terrarium-picker-trigger');
  const pickerPanel = doc.getElementById('terrarium-picker-panel');
  if (pickerTrigger && pickerPanel) {
    pickerTrigger.addEventListener('click', toggleTerrariumPicker, options);
    pickerTrigger.addEventListener('keydown', e => {
      if (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        openTerrariumPicker();
      }
    }, options);

    pickerPanel.addEventListener('keydown', e => {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeTerrariumPicker();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        focusTerrariumPickerOption(1);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        focusTerrariumPickerOption(-1);
      } else if (e.key === 'Home') {
        e.preventDefault();
        focusTerrariumPickerOption('first');
      } else if (e.key === 'End') {
        e.preventDefault();
        focusTerrariumPickerOption('last');
      } else if (e.key === 'Tab') {
        // Move the native tab starting point back to the opener before hiding its option.
        // Forward Tab then reaches date/next shell control; backward Tab returns to the opener.
        if (e.shiftKey) e.preventDefault();
        closeTerrariumPicker();
      }
    }, options);

    doc.addEventListener('click', e => {
      if (pickerPanel.hidden) return;
      const shell = pickerTrigger.closest('.terrarium-switcher-shell');
      if (!pickerPanel.contains(e.target) && !shell?.contains(e.target)) closeTerrariumPicker({ focusTrigger: false });
    }, options);
  }

  const btnRemoveTerrarium = doc.getElementById('btn-remove-terrarium');
  if (btnRemoveTerrarium) {
    const preserve = doc.getElementById('preserve-terrarium-data');
    preserve?.addEventListener('change', updateTerrariumRemovalControls, options);
    const resetRemoval = () => {
      removalReview?.abort();
      if (preserve) preserve.checked = true;
      updateTerrariumRemovalControls();
    };
    onSettingsSectionExit('manage-terrariums-section', resetRemoval, signal);
    signal?.addEventListener('abort', resetRemoval, { once: true });
    doc.defaultView?.addEventListener('pagehide', resetRemoval, options);
    doc.defaultView?.addEventListener('pageshow', resetRemoval, options);
    btnRemoveTerrarium.addEventListener('click', removeActiveTerrarium, options);
  }
}
