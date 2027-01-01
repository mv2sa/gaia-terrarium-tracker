/* v8 ignore start -- Settings DOM/state orchestration extracted from public/app.js; covered by smoke/visual and app integration tests. */
import { appState } from '../../app-state.js';
import { holdEditor } from './editor-hold.js';
import * as dirtyTracking from '../../domain/dirty-tracking.js';
import { setupEnclosureSave, setEnclosureSaveLabel } from '../../../components.js';
import * as tabUrlState from '../core/tab-url-state.js';
import { currentRole } from '../auth/role.js';
import { isSemanticTextControl, trimAsciiWhitespace } from '../../core/form-validation.js';
import { blockingReasons, recordLastBlock } from '../../core/unload-guard.js';
import { hasUnsavedDrafts } from '../../core/field-drafts.js';
import {
  BASELINE_SETTINGS_SUBPAGE_IDS,
  SETTINGS_DIRTY_CONTAINER_IDS,
  SETTINGS_SUBPAGE_ALIASES,
  SETTINGS_SUBPAGES,
  baselineSaveLabelForSubPage,
  isSettingsSubPageVisible,
  visibleSettingsSubPageIds
} from './constants.js';

let activeCtx = null;

// Oracle ora-20 (2b/2c): a per-key override for the generic structural DOM-snapshot dirty check
// below. `public/app/features/settings/sensors.js` registers one for `sensorAssignment` because
// its V8 Phase E editor's own node <select> lives INSIDE the same tracked container as the
// editable probe rows — a plain structural field-value diff would treat the Owner merely picking
// a different node (or the container being entirely replaced by the review/cross-node/stale-CAS
// markup, which has a completely different field set) as a false-positive "unsaved change" even
// when the actual probe draft has zero net edits. A registered provider returns a semantically
// meaningful, JSON-comparable value instead of a raw DOM field enumeration; returning `undefined`
// defers to the ordinary structural snapshot (used by the legacy V7 scan-driven flow, whose rows
// really are plain, stable form fields the structural comparison already handles correctly).
const dirtySnapshotProviders = {};

export function registerDirtySnapshotProvider(key, providerFn) {
  dirtySnapshotProviders[key] = typeof providerFn === 'function' ? providerFn : null;
}

const baselineLocks = new WeakMap();
const sectionSnapshots = new WeakMap();
// Profile actions and the shared editor must use the same saved snapshot.
export const loadedBaselineForms = new WeakMap();

function baselineUpdatePending() {
  return baselineLocks.has(settingsDirtyContainer('enclosureBaseline')) && hasPendingSettingsWrite();
}

// Profile actions and the shared Settings save can both replace this editor. Lock the
// subtree, including newly rendered controls, without changing any field's disabled state.
export function lockBaselineForm(form) {
  const locks = baselineLocks.get(form) || new Set();
  const release = holdEditor(form);
  locks.add(release);
  baselineLocks.set(form, locks);
  updateSettingsDirtyIndicator();
  return () => {
    if (!locks.delete(release)) return;
    release();
    if (!locks.size) {
      baselineLocks.delete(form);
      updateSettingsDirtyIndicator();
    }
  };
}

const settingsInvalidationHooks = new Set();

export function registerSettingsInvalidationHook(hookFn) {
  if (typeof hookFn === 'function') settingsInvalidationHooks.add(hookFn);
}

const settingsSectionExpandHooks = new Set();

export function registerSettingsSectionExpandHook(hookFn) {
  if (typeof hookFn === 'function') settingsSectionExpandHooks.add(hookFn);
}

const settingsVisibilityHooks = new Set();

export function registerSettingsVisibilityHook(hookFn) {
  if (typeof hookFn === 'function') settingsVisibilityHooks.add(hookFn);
}

export function onSettingsSectionExit(sectionId, leave, signal) {
  if (signal?.aborted) return;
  const page = settingsSubPageIdForSection(sectionId);
  const hook = event => {
    if (event.type === 'tab-hidden' || (event.type === 'subpage-change' && event.subPageId !== page) ||
        (event.type === 'section-collapse' && event.section.id === sectionId)) leave();
  };
  registerSettingsVisibilityHook(hook);
  signal?.addEventListener('abort', () => settingsVisibilityHooks.delete(hook), { once: true });
}

export function notifySettingsTabHidden() {
  settingsVisibilityHooks.forEach(hook => hook({ type: 'tab-hidden' }));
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

export function init(ctx) {
  rosterRetry?.cancel();
  retryFocus?.abort();
  activeCtx = ctx;
  call('resetLiveMonitorModeSetting');
  appState.settingsDirtyTrackers = dirtyTracking.createDirtyTrackerRegistry(Object.keys(SETTINGS_DIRTY_CONTAINER_IDS));
  return ctx;
}

function settingsDirtyContainer(key) {
  const id = SETTINGS_DIRTY_CONTAINER_IDS[key];
  return id ? document.getElementById(id) : null;
}

function semanticFieldValue(el) {
  if (el.id.startsWith('target-temp-')) {
    const loaded = loadedBaselineForms.get(el.form);
    if (loaded?.temperatureValue) return loaded.temperatureValue(el);
  }
  if (el.type === 'checkbox' || el.type === 'radio') {
    return !!el.checked;
  }
  const val = el.value ?? '';
  if (typeof val === 'string' && isSemanticTextControl(el)) {
    return trimAsciiWhitespace(val);
  }
  return val;
}

export function snapshotFormFields(container) {
  if (!container) return [];
  return Array.from(container.querySelectorAll('input, select, textarea'))
    .filter(el => el.dataset?.dirtyIgnore !== 'true')
    .map(el => {
      if (el.type === 'checkbox' || el.type === 'radio') {
        return { tag: el.tagName.toLowerCase(), type: el.type, key: el.id || el.name || '', checked: !!el.checked };
      }
      // A chosen End can match the displayed end of an elapsed cycle but behave differently.
      return { tag: el.tagName.toLowerCase(), type: el.type || '', key: el.id || el.name || '', value: semanticFieldValue(el),
        ...(el.classList.contains('input-start') ? { scheduleOrigin: el.closest('tr')?.dataset.scheduleOrigin || null } : {}),
        ...(el.dataset.manualEnd ? { manualEnd: true } : {}) };
    });
}

// The current comparable snapshot for `key`: a registered provider's value when it returns
// anything other than `undefined`, otherwise the ordinary structural DOM-field enumeration.
function currentDirtySnapshot(key) {
  const provider = dirtySnapshotProviders[key];
  if (provider) {
    const value = provider();
    if (value !== undefined) return value;
  }
  return snapshotFormFields(settingsDirtyContainer(key));
}

export function markSettingsFormClean(key) {
  const tracker = appState.settingsDirtyTrackers?.[key];
  if (!tracker) return;
  if (!dirtySnapshotProviders[key] && !settingsDirtyContainer(key)) return;
  tracker.markClean(currentDirtySnapshot(key));
  if (key === 'enclosureBaseline') {
    for (const panel of baselinePanels()) sectionSnapshots.set(panel, snapshotFormFields(panel));
  }
  updateSettingsDirtyIndicator();
}

function baselinePanels() {
  return document.querySelectorAll('#baseline-form > .settings-subpage-panel');
}

const saveSections = {
  'residents-care': ['residents', 'primary_resident_id', 'care_profiles', 'care_sheet', 'care_reconciliation_acceptances'],
  'environmental-setup': ['enclosure', 'environment_targets', 'baskingProbes', 'schedules', 'hardware'],
  'bioactive-inventory': ['bioactive', 'soil', 'cleanup_crew', 'plants']
};

function editedSections() {
  const form = settingsDirtyContainer('enclosureBaseline');
  const loaded = loadedBaselineForms.get(form);
  if (loaded?.changes && loaded.terrarium === appState.baselineFormTerrarium) {
    const patch = loaded.changes();
    // Preserve attribution for incomplete rows that validation will stop before
    // submission. Complete rows use the same identity-aware projection as Save.
    const incomplete = [...form.querySelectorAll('.schedule-table input[required]')].some(field => !field.value.trim());
    return SETTINGS_SUBPAGES.filter(page => saveSections[page.id]?.some(key => Object.hasOwn(patch, key)) ||
      (page.id === 'environmental-setup' && incomplete)).map(page => page.label);
  }
  return Array.from(baselinePanels()).filter(panel => sectionSnapshots.has(panel) &&
    !dirtyTracking.snapshotsEqual(snapshotFormFields(panel), sectionSnapshots.get(panel)))
    .map(panel => SETTINGS_SUBPAGES.find(page => settingsSubPagePanelId(page.id, 'baseline') === panel.id)?.label)
    .filter(Boolean);
}

export function isSettingsFormDirty(key) {
  const tracker = appState.settingsDirtyTrackers?.[key];
  if (!tracker) return false;
  if (!dirtySnapshotProviders[key] && !settingsDirtyContainer(key)) return false;
  return tracker.isDirty(currentDirtySnapshot(key));
}

export function getCleanSettingsSnapshot(key) {
  return appState.settingsDirtyTrackers?.[key]?.cleanBaseline?.() ?? null;
}


function timelapseDraft() {
  return hasUnsavedDrafts({ owner: 'timelapse' });
}

export function anySettingsFormDirty() {
  return Object.keys(SETTINGS_DIRTY_CONTAINER_IDS).some(isSettingsFormDirty) || timelapseDraft();
}

function resetAllSettingsDirtyTrackers(preserve = []) {
  resetSettingsDirtyTrackers(Object.keys(appState.settingsDirtyTrackers || {}).filter(key => !preserve.includes(key)));
}

export function resetSettingsDirtyTrackers(keys = Object.keys(SETTINGS_DIRTY_CONTAINER_IDS)) {
  if (keys.includes('liveMonitorMode')) call('resetLiveMonitorModeSetting');
  keys.forEach(key => appState.settingsDirtyTrackers?.[key]?.reset());
  updateSettingsDirtyIndicator();
}

export function dirtySettingsLabels(keys = Object.keys(SETTINGS_DIRTY_CONTAINER_IDS)) {
  const labels = {
    dashboardConfig: 'Dashboard Configuration',
    systemEngine: 'Temperature unit',
    liveMonitorMode: 'Live monitor mode',
    overviewReading: 'Overview reading display',
    enclosureBaseline: 'Enclosure Baseline Settings',
    sensorAssignment: 'Sensor Assignment',
    liveCamera: 'Live camera'
  };
  return keys.filter(key => labels[key] && isSettingsFormDirty(key)).map(key =>
    key === 'enclosureBaseline' ? editedSections().join(', ') || labels[key] : labels[key]);
}

export function settingsBlockDetails(keys = Object.keys(SETTINGS_DIRTY_CONTAINER_IDS)) {
  const names = keys.filter(isSettingsFormDirty);
  const sensor = names.includes('sensorAssignment');
  return { owner: sensor ? 'sensors' : 'settings', reason: 'unsaved-changes',
    fieldRole: sensor ? 'probe' : 'settings-form', lifecycle: 'edit', names };
}

// A notification may finish its account check after the keeper answers the
// prompt. Compare the actual drafts, including row operations without input events.
export function deferredDiscard(state = appState, keys = Object.keys(SETTINGS_DIRTY_CONTAINER_IDS)) {
  const generation = state.settingsFormGeneration;
  const drafts = () => [state.timelapseInputRevision ?? 0, timelapseDraft(),
    keys.filter(isSettingsFormDirty).map(key => [key, currentDirtySnapshot(key)])];
  const shown = dirtyTracking.canonicalize(drafts());
  return () => generation === state.settingsFormGeneration && !hasPendingSettingsWrite()
    && !settingsDirtyContainer('dashboardConfig')?.dataset.saving && dirtyTracking.snapshotsEqual(shown, drafts());
}

export async function confirmDiscardSettingsChanges({ reason = 'leave Settings', dirtyKeys = null, resetOnConfirm = true, deferReset, keepTimelapse = false, signal } = {}) {
  const explicit = Array.isArray(dirtyKeys) && dirtyKeys.length;
  const keys = explicit ? dirtyKeys : Object.keys(SETTINGS_DIRTY_CONTAINER_IDS).filter(key =>
    !(key === 'dashboardConfig' && settingsDirtyContainer(key)?.dataset.saving));
  if (!explicit && blockingReasons().some(name => ['legacy-profile', 'resident-weights', 'resident-notes', 'resident-lifecycle'].includes(name))) {
    call('showToast', 'Finish or close the resident editor before leaving.', 'info');
    return false;
  }
  if (keys.includes('enclosureBaseline') && baselineUpdatePending()) {
    call('showToast', 'Wait for the enclosure settings update to finish before leaving.', 'info');
    return false;
  }
  if (!explicit && hasPendingSettingsWrite() && ['systemEngine', 'overviewReading'].some(isSettingsFormDirty)) {
    call('showToast', 'Wait for the display settings save to finish before leaving.', 'info');
    return false;
  }
  const activeDirtyKeys = keys.filter(isSettingsFormDirty);
  // Same-enclosure tab navigation keeps the mounted render controls. A scope
  // change retires them, including an unsaved choice to keep a dated copy.
  const discardRender = !explicit && !keepTimelapse && timelapseDraft();
  const valid = (deferReset || (!resetOnConfirm && !explicit && !keepTimelapse)) && deferredDiscard(appState, explicit ? keys : undefined);
  if (!activeDirtyKeys.length && !discardRender) {
    if (deferReset) deferReset(valid);
    return true;
  }
  if (appState.settingsDiscardConfirmInFlight) return false;

  recordLastBlock({
    ...settingsBlockDetails(keys),
    surface: 'internal-confirm',
    lifecycle: 'confirming'
  });
  const dirtyLabels = dirtySettingsLabels(keys);
  if (discardRender) dirtyLabels.push('Timelapse & Capture');
  const message = dirtyLabels.length
    ? `You have unsaved changes in ${dirtyLabels.join(', ')}. Discard them and ${reason}?`
    : `You have unsaved Settings changes. Discard them and ${reason}?`;
  appState.settingsDiscardConfirmInFlight = true;
  const generation = appState.settingsFormGeneration;
  const source = appState.activeTerrarium;
  try {
    const discard = await call('showConfirmDialog', {
      ...(signal ? { signal } : {}),
      title: 'Discard unsaved Settings changes?',
      message,
      icon: '⚠️',
      confirmLabel: 'Discard changes',
      cancelLabel: 'Stay in Settings',
      variant: 'danger'
    });
    if (generation !== appState.settingsFormGeneration || source !== appState.activeTerrarium) return false;
    const reset = () => {
      if (generation !== appState.settingsFormGeneration || source !== appState.activeTerrarium) return false;
      if (valid && !valid()) return false;
      resetSettingsDirtyTrackers(activeDirtyKeys);
      if (!explicit) {
        // Rebind independent forms on the next visit, even when the enclosure hasn't changed.
        if (activeDirtyKeys.includes('overviewReading')) call('resetOverviewReading', { scopeChanged: true });
        if (activeDirtyKeys.includes('systemEngine')) appState.currentConfigTerrarium = null;
        if (activeDirtyKeys.includes('dashboardConfig')) call('applyTerrariumSettings');
      }
      return true;
    };
    if (discard && !resetOnConfirm && valid && !valid()) return false;
    if (discard && resetOnConfirm) {
      if (deferReset) deferReset(reset);
      else reset();
    }
    return discard;
  } finally {
    appState.settingsDiscardConfirmInFlight = false;
  }
}

function settingsSectionIdsForPage(page) {
  return [...(page.sections || []), ...(page.baselineSections || [])];
}

export function settingsSubPageIdForSection(sectionId) {
  if (!sectionId) return null;
  const page = SETTINGS_SUBPAGES.find(candidate => settingsSectionIdsForPage(candidate).includes(sectionId));
  return page?.id || null;
}

export function isValidSettingsSectionId(sectionId) {
  return !!settingsSubPageIdForSection(sectionId);
}

function ensureVisibleSettingsSubPageId(id) {
  if (isSettingsSubPageVisible(id, currentRole())) return id;
  return visibleSettingsSubPageIds(currentRole())[0]?.id || null;
}

export function resolveSettingsSubPageId(id, sectionId = null) {
  const aliasedId = SETTINGS_SUBPAGE_ALIASES[id] || id;
  const sectionPageId = settingsSubPageIdForSection(sectionId);
  const resolved = sectionPageId || tabUrlState.resolveSettingsSubPageId(aliasedId);
  return ensureVisibleSettingsSubPageId(resolved);
}

export function settingsSubPageById(id) {
  const page = SETTINGS_SUBPAGES.find(page => page.id === id);
  if (page && isSettingsSubPageVisible(page.id, currentRole())) return page;
  return visibleSettingsSubPageIds(currentRole())[0] || SETTINGS_SUBPAGES[0];
}

export function updateSettingsDirtyIndicator() {
  const status = document.getElementById('settings-dirty-status');
  if (!status) return;
  const pending = baselineUpdatePending();
  const keys = Object.keys(SETTINGS_DIRTY_CONTAINER_IDS).filter(key => !pending || key !== 'enclosureBaseline');
  const labels = dirtySettingsLabels(keys);
  // The pause notice may be hidden or detached while the editors remain held.
  const held = keys.some(key => settingsDirtyContainer(key)?.matches('[data-restore-held][inert]'));
  status.hidden = !pending && !labels.length;
  const text = [
    pending && 'Updating enclosure settings…',
    labels.length > 0 && `Unsaved changes in ${labels.join(', ')}.`,
    labels.length > 0 && !held && 'Save before leaving Settings.'
  ].filter(Boolean).join(' ');
  if (status.textContent !== text) status.textContent = text;
  const summary = document.getElementById('baseline-save-summary');
  if (summary) {
    const sections = !pending && isSettingsFormDirty('enclosureBaseline') ? editedSections() : [];
    const description = sections.length ? `Changes: ${sections.join(', ')}` : '';
    if (summary.textContent !== description) summary.textContent = description;
    summary.hidden = !description;
  }
}

export function setConfigFormSaveReady(isReady, label = 'Save Temperature Unit') {
  const form = document.getElementById('config-form');
  if (form) {
    form.querySelectorAll('input, select, textarea, button').forEach(el => {
      if (el.id === 'clock-format' || el.id === 'retry-temperature-unit') return;
      if (el.classList.contains('inactive-system-setting')) {
        el.disabled = true;
        return;
      }
      el.disabled = !isReady;
    });
  }
  const btn = form?.querySelector('button[type="submit"]');
  if (!btn) return;
  btn.disabled = !isReady;
  btn.textContent = isReady ? label : 'Loading Temperature Unit...';
}

export function activeBaselineSaveLabel(subPageId = appState.activeSettingsSubPage) {
  const name = call('getTerrariumName');
  if (name) return `Save changes to ${name}`;
  return baselineSaveLabelForSubPage(subPageId);
}

function baselineLoadingLabel(subPageId = appState.activeSettingsSubPage) {
  return `Loading ${baselineSaveLabelForSubPage(subPageId).replace(/^Save /, '')}...`;
}

let rosterRetry;
let retryFocus;

// A focused fault can move outside the viewport without losing focus. Track
// only this button, and yield to any subsequent navigation or scroll intent.
export function trackRosterRetryFocus(target, current) {
  retryFocus?.abort();
  const controller = new AbortController();
  retryFocus = controller;
  const { signal } = controller;
  const cancel = () => controller.abort();
  const section = appState.activeSettingsSection;
  const viewport = () => `${window.innerWidth}:${window.innerHeight}`;
  let settled = viewport();
  let y = window.scrollY;
  let pending = false;
  function owned() {
    if (signal.aborted || !current() || document.hidden || document.activeElement !== target ||
        !target.isConnected || target.disabled || !target.matches(':focus-visible') ||
        target.closest('[hidden], [inert]') || document.querySelector('#app-loading-splash:not([hidden])') ||
        appState.activeSettingsSubPage !== 'residents-care' || appState.activeSettingsSection !== section) {
      cancel();
      return false;
    }
    // Native focus and the browser clamping a shorter page can also scroll.
    // A move away from the button otherwise retires the pending reveal.
    if (y !== window.scrollY && rosterGeometry(target).delta) {
      const page = document.scrollingElement;
      const clamped = viewport() !== settled && y > window.scrollY && page &&
        window.scrollY + window.innerHeight >= page.scrollHeight;
      if (!clamped) cancel();
    }
    y = window.scrollY;
    return !signal.aborted;
  }
  function finish() {
    settled = viewport();
    y = window.scrollY;
    pending = false;
  }
  onSettingsSectionExit('settings-residents-section', cancel, signal);
  for (const type of ['wheel', 'touchmove', 'pointerdown', 'pagehide', 'blur']) {
    window.addEventListener(type, cancel, { signal, passive: true });
  }
  target.addEventListener('blur', cancel, { signal });
  document.addEventListener('visibilitychange', cancel, { signal });
  window.addEventListener('scroll', owned, { signal });
  window.addEventListener('resize', () => {
    if (pending || viewport() === settled || !owned()) return;
    pending = true;
    settleRosterFocus(target, () => pending && owned(), finish);
  }, { signal });
  // The layout viewport can already have changed when the key arrives,
  // before resize or the next frame. Leave the native activation untouched.
  function reveal(event) {
    if (event.defaultPrevented || event.isComposing) return;
    if (event.key !== 'Enter' && event.key !== ' ') {
      if (['PageUp', 'PageDown', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) cancel();
      return;
    }
    if ((!pending && viewport() === settled) || !owned()) return;
    revealRosterGeometry(rosterGeometry(target));
    // Space activates on release. Keep tracking the reflow until it has
    // actually settled, even if its first frame was already visible.
    y = window.scrollY;
  }
  target.addEventListener('keydown', reveal, { signal });
  target.addEventListener('keyup', event => { if (event.key === ' ') reveal(event); }, { signal });
}

// Only the inline Retry owns this handoff. Keep the live count separate from
// the compact, visible focus target, even when a resident card spans many screens.
function followRosterRetry(status, current) {
  if (!status || status.closest('[hidden], [inert]') || appState.activeSettingsSubPage !== 'residents-care' ||
      document.querySelector('#app-loading-splash:not([hidden])')) return;
  focusSettingsElement(status);
  if (document.activeElement !== status) return;
  const controller = new AbortController();
  const { signal } = controller;
  const cancel = () => {
    controller.abort();
    // A cancelled retry still suppresses the ordinary heading return while
    // loading has focus. Retire it as soon as that handoff is over.
    if (rosterRetry?.finish === finish && document.activeElement !== status) rosterRetry = null;
  };
  const section = appState.activeSettingsSection;
  const owned = () => !signal.aborted && current() && !document.hidden &&
    appState.activeSettingsSubPage === 'residents-care' && appState.activeSettingsSection === section;
  onSettingsSectionExit('settings-residents-section', cancel, signal);
  for (const type of ['wheel', 'touchmove', 'pointerdown', 'keydown', 'pagehide', 'blur']) {
    window.addEventListener(type, cancel, { signal, passive: true });
  }
  document.addEventListener('visibilitychange', cancel, { signal });
  // Hiding the full form can clamp the page. Sample after that layout so
  // its queued scroll event cannot be mistaken for a later user scroll.
  let y = window.scrollY;
  window.addEventListener('scroll', () => { if (window.scrollY !== y) cancel(); }, { signal });
  const leave = () => { if (!status.hidden) cancel(); };
  status.addEventListener('blur', leave, { once: true });
  function finish(form) {
    status.removeEventListener('blur', leave);
    const target = form.querySelector('#resident-roster')?.querySelector('.error-state button, .empty-state h3, .resident-card-title > span');
    if (!owned() || !target || target.closest('[hidden], [inert]') || form.inert ||
        document.querySelector('#app-loading-splash:not([hidden])')) return cancel();
    focusSettingsElement(target);
    y = window.scrollY;
    target.addEventListener('blur', cancel, { signal });
    settleRosterFocus(target, () => owned() && window.scrollY === y && document.activeElement === target, cancel);
  }
  rosterRetry = { status, cancel, finish, scrolled: () => window.scrollY !== y };
}

function rosterGeometry(target) {
  const box = target.getBoundingClientRect();
  const style = getComputedStyle(target);
  // Keep at least the global keyboard inset and respect larger user outlines.
  const ring = Math.max(parseFloat(style.getPropertyValue('--space-1')) || 4,
    parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset) || 0);
  let top = 0;
  for (const bar of document.querySelectorAll('.app-header, .control-panel, #demo-mode-ribbon')) {
    if (!['sticky', 'fixed'].includes(getComputedStyle(bar).position)) continue;
    const rect = bar.getBoundingClientRect();
    if (rect.left < box.right && rect.right > box.left && rect.top < window.innerHeight) top = Math.max(top, rect.bottom);
  }
  const height = window.innerHeight;
  const geometry = [top, height, box.top, box.bottom, ring].join(',');
  if (!box.height || top >= height) return { geometry, delta: 0 };
  const start = box.top - ring - top;
  const end = box.bottom + ring - height;
  // For an oversized result expose its beginning, never skip to its end.
  const delta = start < 0 || box.height + 2 * ring > height - top ? Math.floor(start) : Math.max(0, Math.ceil(end));
  return { geometry, delta };
}

function revealRosterGeometry({ delta }) {
  if (delta) window.scrollBy({ top: delta, behavior: 'instant' });
}

function settleRosterFocus(target, current, finish) {
  let previous;
  let frames = 0;
  function measure() {
    if (!current() || !target.isConnected || target.closest('[hidden], [inert]') ||
        document.querySelector('#app-loading-splash:not([hidden])')) return finish();
    const placement = rosterGeometry(target);
    if (++frames < 12 && placement.geometry !== previous) {
      previous = placement.geometry;
      requestAnimationFrame(measure);
      return;
    }
    revealRosterGeometry(placement);
    finish();
  }
  requestAnimationFrame(measure);
}

// Loading state lives outside the shared editor, so Retry stays keyboard accessible
// even during a failed read of a different enclosure or a text-only restore.
export function settingsReadStatus(source, message = '', retryCurrent) {
  if (source === 'baseline' && !message) {
    retryFocus?.abort();
    rosterRetry?.cancel();
  }
  const status = document.getElementById('baseline-load-status');
  if (status) status.dataset[source] = message;
  if (source === 'config') {
    const retry = document.getElementById('retry-temperature-unit');
    if (retry) retry.hidden = !message;
  }
  syncBaselineVisibility();
  if (retryCurrent) followRosterRetry(status, retryCurrent);
}

function syncBaselineVisibility() {
  const status = document.getElementById('baseline-load-status');
  const form = settingsDirtyContainer('enclosureBaseline');
  if (!status || !form || !document.getElementById('settings-subpage-panels')) return;
  const visible = BASELINE_SETTINGS_SUBPAGE_IDS.has(appState.activeSettingsSubPage);
  const id = appState.activeTerrarium;
  const ready = id && appState.baselineFormTerrarium === id && baselineDisplayReady();
  const markdown = id && form.dataset.markdownOnly === id;
  const notice = document.getElementById('baseline-markdown-notice');
  if (notice) notice.hidden = !visible || !markdown;
  const error = status.dataset.baseline || status.dataset.config;
  const restoreFocus = status.contains(document.activeElement);
  const retry = rosterRetry?.status === status && document.activeElement === status ? rosterRetry : null;
  if (retry?.scrolled()) retry.cancel();
  const wasHidden = form.hidden;
  // The cleared roster contains only the fault and Retry. Keep the rest of
  // the editor, including the previous care profiles, hidden until reloaded.
  const rosterOnly = !ready && appState.activeSettingsSubPage === 'residents-care' &&
    Boolean(status.dataset.baseline && form.querySelector('#resident-roster .error-state'));
  const profiles = document.getElementById('settings-care-profiles-section');
  const cards = document.getElementById('care-profiles');
  const profileRecovery = !ready && !rosterOnly && !error && appState.activeSettingsSubPage === 'residents-care' &&
    cards?.dataset.reloadRequired === 'true' && cards.dataset.terrarium === id && appState.currentBaseline &&
    loadedBaselineForms.get(form)?.terrarium === id && baselineDisplayReady();
  const roster = document.getElementById('settings-residents-section');
  if (roster) roster.hidden = Boolean(profileRecovery);
  const actions = document.getElementById('baseline-save-actions');
  if (profiles) profiles.hidden = rosterOnly;
  if (actions) actions.hidden = !visible || !ready;
  form.hidden = !visible || (!ready && !rosterOnly && !profileRecovery);
  status.hidden = !visible || !!ready || !!markdown || rosterOnly || Boolean(profileRecovery);
  if (!status.hidden) {
    const message = error || `Loading settings for ${call('getTerrariumName')}…`;
    const text = status.querySelector('p');
    if (text.textContent !== message) text.textContent = message;
    status.querySelector('button').hidden = !error;
    if (restoreFocus) focusSettingsElement(status);
  } else if (retry) {
    retry.finish(form);
    if (document.activeElement === status) rosterRetry = null;
  } else if (restoreFocus && visible) {
    focusSettingsElement(rosterOnly ? form.querySelector('#resident-roster .error-state button') : document.getElementById('baseline-settings-title'));
  }
  if (wasHidden && !form.hidden && appState.activeSettingsSubPage === 'environmental-setup') {
    const targets = document.getElementById('settings-environment-targets');
    if (targets && !targets.classList.contains('collapsed')) settingsSectionExpandHooks.forEach(hook => hook(targets));
  }
}

// Keepers can write care and inventory. Their hidden environment panel uses
// the native Celsius conversion and never requires an Owner configuration.
function baselineDisplayReady() {
  return currentRole() === 'keeper' || appState.currentConfigTerrarium === appState.activeTerrarium;
}

export function setBaselineFormSaveReady(isReady, label = activeBaselineSaveLabel()) {
  syncBaselineVisibility();
  const btn = document.getElementById('btn-save-baseline');
  if (!btn) return;
  btn.disabled = !isReady;
  if (!isReady) {
    btn.textContent = baselineLoadingLabel();
    return;
  }
  const cleanLabel = String(label || '').replace(/^💾\s*/, '');
  setEnclosureSaveLabel(btn, cleanLabel);
}

export function invalidateSettingsForms(options = {}) {
  retryFocus?.abort();
  const resetOverviewReading = options?.resetOverviewReading === true;
  call('resetOverviewReading', { scopeChanged: resetOverviewReading });
  call('resetCameraLiveConfig');
  settingsInvalidationHooks.forEach(hook => hook());
  appState.settingsFormGeneration += 1;
  appState.currentConfigTerrarium = null;
  appState.currentConfig = null;
  appState.currentBaseline = null;
  appState.baselineFormTerrarium = null;
  settingsReadStatus('baseline');
  settingsReadStatus('config');
  resetAllSettingsDirtyTrackers((!resetOverviewReading && isSettingsFormDirty('overviewReading')) ? ['overviewReading'] : []);
  setConfigFormSaveReady(false);
  setBaselineFormSaveReady(false);
}

export function activeSettingsFormsAreReady() {
  return !!appState.activeTerrarium &&
    baselineDisplayReady() &&
    appState.baselineFormTerrarium === appState.activeTerrarium &&
    !hasPendingSettingsWrite(appState.activeTerrarium);
}

export function hasPendingSettingsWrite(terrariumId = appState.activeTerrarium) {
  return (appState.pendingSettingsWrites.get(terrariumId) || 0) > 0;
}

export function updateConfigFormSaveAvailability() {
  setConfigFormSaveReady(!!appState.activeTerrarium &&
    appState.currentConfigTerrarium === appState.activeTerrarium &&
    !hasPendingSettingsWrite(appState.activeTerrarium));
}

export function updateBaselineFormSaveAvailability() {
  setBaselineFormSaveReady(activeSettingsFormsAreReady());
}

export function captureSettingsContext(fields = ['terrarium']) {
  return { ...call('captureRequestContext', fields), settingsGeneration: appState.settingsFormGeneration };
}

export function settingsContextIsCurrent(ctx) {
  return call('requestContextIsCurrent', ctx) && ctx?.settingsGeneration === appState.settingsFormGeneration;
}

export function beginSettingsWrite(terrariumId) {
  if (!terrariumId) return;
  appState.settingsFormGeneration += 1;
  appState.pendingSettingsWrites.set(terrariumId, (appState.pendingSettingsWrites.get(terrariumId) || 0) + 1);
  if (terrariumId === appState.activeTerrarium) {
    updateConfigFormSaveAvailability();
    updateBaselineFormSaveAvailability();
  }
}

export function finishSettingsWrite(terrariumId) {
  if (!terrariumId) return;
  const nextCount = (appState.pendingSettingsWrites.get(terrariumId) || 0) - 1;
  if (nextCount > 0) {
    appState.pendingSettingsWrites.set(terrariumId, nextCount);
  } else {
    appState.pendingSettingsWrites.delete(terrariumId);
  }
  if (terrariumId === appState.activeTerrarium) {
    updateConfigFormSaveAvailability();
    updateBaselineFormSaveAvailability();
  }
}

// Resume reads invalidated by a write's generation change without invalidating any saved
// authority or unrelated draft again. Each loader still owns its current-scope publication guard.
export async function resumeMissingSettingsLoads(terrariumId) {
  if (appState.activeTerrarium !== terrariumId || hasPendingSettingsWrite(terrariumId)) return;
  const work = [];
  if (!baselineDisplayReady() && !isSettingsFormDirty('systemEngine')) work.push(call('fetchConfig'));
  if (call('getActiveTabId') === 'tab-settings' && appState.baselineFormTerrarium !== terrariumId && !isSettingsFormDirty('enclosureBaseline')) work.push(call('loadBaseline'));
  await Promise.allSettled(work);
}

// Only mounted Owner controls participate. Overview reading also requires its
// panel to be open; opening it later already starts its own discovery.
async function reloadRestoreSettings() {
  if (currentRole() !== 'owner' || appState.demoModeActive) return true;
  const mounted = id => document.getElementById(id);
  const reading = mounted('overview-reading-form');
  const requests = [
    [mounted('setup-validation-body'), 'loadSetupValidation'],
    [mounted('sensor-assignment-body'), 'loadSensorAssignment'],
    [reading && !reading.closest('[hidden]'), 'loadOverviewReading'],
    [mounted('timelapse-render-status'), 'checkRenderStatus'],
    [mounted('live-camera-section'), 'loadCameraLiveConfig'],
    [mounted('live-monitor-mode-form'), 'loadLiveMonitorModeSetting']
  ];
  const results = await Promise.allSettled(requests.filter(([enabled]) => enabled)
    .map(async ([, name]) => call(name, { verifyRestore: true })));
  return results.every(result => result.status === 'fulfilled' && result.value === true);
}

export async function refreshSettingsFormsForTerrarium(terrariumId, { confirmDirty = true, verifyRestore = false } = {}) {
  if (appState.activeTerrarium !== terrariumId || hasPendingSettingsWrite(terrariumId)) return false;
  if (confirmDirty && anySettingsFormDirty()) {
    const discard = await confirmDiscardSettingsChanges({ reason: 'refresh Settings' });
    if (!discard) return false;
  }
  if (appState.activeTerrarium !== terrariumId) return false;
  if (verifyRestore && (!terrariumId || hasPendingSettingsWrite(terrariumId))) return false;
  invalidateSettingsForms({ resetOverviewReading: verifyRestore });
  // Rebuild the branding snapshot after invalidation, alongside the other restored forms.
  if (verifyRestore) call('applyTerrariumSettings');
  const generation = appState.settingsFormGeneration;
  const current = () => generation === appState.settingsFormGeneration && appState.activeTerrarium === terrariumId;
  let markdownOnly = false;
  const ready = () => activeSettingsFormsAreReady() || (markdownOnly && !hasPendingSettingsWrite(terrariumId) &&
    appState.currentConfigTerrarium === terrariumId && document.getElementById('baseline-form')?.dataset.markdownOnly === terrariumId);
  const config = verifyRestore ? call('fetchConfig', { verifyRestore }) : call('fetchConfig');
  if (verifyRestore) {
    // These loaders can settle normally after a failed or superseded request. Require evidence
    // of the actual form publication, not just completion of the two promises.
    await config;
    if (!current() || appState.currentConfigTerrarium !== terrariumId || !appState.currentConfig) return false;
    const loaded = await call('loadBaseline', { requireRevision: true });
    markdownOnly = loaded === 'markdown-only';
    if (!current() || (!markdownOnly && loaded !== true) || !ready()) return false;
  }
  if (call('getActiveTabId') === 'tab-settings') {
    if (verifyRestore) return await reloadRestoreSettings() && current() && ready();
    call('loadBaseline');
    call('loadSetupValidation');
    call('loadSensorAssignment');
    call('loadOverviewReading');
    call('checkRenderStatus');
    call('loadCameraLiveConfig');
    call('loadLiveMonitorModeSetting');
  }
  return !verifyRestore || (current() && ready());
}

export function settingsFormsNeedReloadForTerrarium(terrariumId) {
  return appState.activeTerrarium === terrariumId &&
    call('getActiveTabId') === 'tab-settings' &&
    (!baselineDisplayReady() || appState.baselineFormTerrarium !== terrariumId);
}

export function shouldRefreshBaselineTargetsAfterConfigSave({
  baseline,
  baselineTerrarium,
  saveTerrarium,
  activeTabId,
  baselineDirty
} = {}) {
  return !!baseline &&
    baselineTerrarium === saveTerrarium &&
    activeTabId === 'tab-settings' &&
    baselineDirty !== true;
}

export function shouldConfirmSensorRescan(sensorAssignmentDirty) {
  return sensorAssignmentDirty === true;
}

function settingsSubPagePanelId(id, kind = 'main') {
  return kind === 'baseline' ? `settings-subpage-${id}-baseline` : `settings-subpage-${id}`;
}

function settingsSubPageButtonId(id) {
  return `settings-subpage-chip-${id}`;
}

export function isSettingsTabVisible(role = currentRole()) {
  return visibleSettingsSubPageIds(role).length > 0;
}

export function applySettingsTabVisibility(role = currentRole()) {
  const settingsTabBtn = document.querySelector('.tab-btn[data-tab="tab-settings"]');
  if (settingsTabBtn) settingsTabBtn.hidden = !isSettingsTabVisible(role);
}

function ensureSettingsSubPagePanel(page, parent, kind = 'main') {
  const existing = document.getElementById(settingsSubPagePanelId(page.id, kind));
  if (existing) return existing;
  const panel = document.createElement('div');
  panel.id = settingsSubPagePanelId(page.id, kind);
  panel.className = 'settings-subpage-panel';
  panel.hidden = true;
  panel.setAttribute('aria-labelledby', settingsSubPageButtonId(page.id));
  if (parent) parent.appendChild(panel);
  return panel;
}

function moveSettingsSection(sectionId, panel) {
  const section = document.getElementById(sectionId);
  if (section && panel && section.parentElement !== panel) panel.appendChild(section);
}

export function setupSettingsSubPages() {
  const settingsContainer = document.querySelector('#tab-settings .settings-container');
  const nav = document.getElementById('settings-subpage-nav');
  applySettingsTabVisibility();
  appState.activeSettingsSubPage = resolveSettingsSubPageId(appState.activeSettingsSubPage);
  if (!settingsContainer || !nav || nav.dataset.hydraReady === 'true') return;
  const role = currentRole();
  const visiblePages = visibleSettingsSubPageIds(role);
  if (visiblePages.length === 0) {
    nav.innerHTML = '';
    nav.dataset.hydraReady = 'true';
    return;
  }
  const shell = document.querySelector('.settings-subpage-shell');
  let pagesRoot = document.getElementById('settings-subpage-panels');
  if (!pagesRoot) {
    pagesRoot = document.createElement('div');
    pagesRoot.id = 'settings-subpage-panels';
    pagesRoot.className = 'settings-subpage-panels';
    if (shell) shell.after(pagesRoot);
    else settingsContainer.prepend(pagesRoot);
  }
  nav.innerHTML = visiblePages.map(page => {
    const controls = [
      page.sections?.length ? settingsSubPagePanelId(page.id) : '',
      page.baselineSections?.length ? settingsSubPagePanelId(page.id, 'baseline') : ''
    ].filter(Boolean).join(' ');
    return `<button type="button" id="${settingsSubPageButtonId(page.id)}" class="settings-subpage-chip" data-settings-sub-page="${page.id}" aria-controls="${controls}" aria-selected="false">${page.label}</button>`;
  }).join('');

  const baselineForm = document.getElementById('baseline-form');
  const status = document.getElementById('baseline-load-status');
  if (status) {
    pagesRoot.appendChild(status);
    status.querySelector('button').addEventListener('click', () => {
      if (status.dataset.baseline) call('loadBaseline');
      if (status.dataset.config) call('fetchConfig');
    });
  }
  document.getElementById('retry-temperature-unit')?.addEventListener('click', () => call('fetchConfig'));
  const baselineActions = baselineForm?.querySelector(':scope > .settings-actions');
  if (baselineActions && baselineActions.id !== 'baseline-save-actions') {
    baselineActions.id = 'baseline-save-actions';
    setupEnclosureSave(baselineActions, document.getElementById('btn-save-baseline'), 'baseline-save-summary');
  }

  SETTINGS_SUBPAGES.forEach(page => {
    const panel = ensureSettingsSubPagePanel(page, pagesRoot);
    (page.sections || []).forEach(sectionId => moveSettingsSection(sectionId, panel));
    if (baselineForm && page.baselineSections?.length) {
      const baselinePanel = ensureSettingsSubPagePanel(page, baselineForm, 'baseline');
      page.baselineSections.forEach(sectionId => moveSettingsSection(sectionId, baselinePanel));
    }
  });
  if (baselineForm && baselineForm.parentElement !== pagesRoot) {
    pagesRoot.appendChild(baselineForm);
  }
  if (baselineActions) {
    baselineForm.appendChild(baselineActions);
  }

  nav.addEventListener('click', event => {
    const button = event.target.closest('[data-settings-sub-page]');
    if (!button) return;
    switchSettingsSubPage(button.dataset.settingsSubPage, { focusPanel: true, syncUrl: true });
  });
  settingsContainer.addEventListener('input', updateSettingsDirtyIndicator);
  settingsContainer.addEventListener('change', updateSettingsDirtyIndicator);
  nav.dataset.hydraReady = 'true';
  updateSettingsDirtyIndicator();
}

export function setSensorAssignmentControlsEnabled(enabled) {
  const body = document.getElementById('sensor-assignment-body');
  const actions = document.getElementById('sensor-assignment-actions');
  [body, actions].forEach(container => {
    container?.querySelectorAll('input, select, textarea, button').forEach(el => {
      if ('disabled' in el) el.disabled = !enabled;
    });
  });
}

export function setDashboardConfigControlsEnabled(enabled) {
  const form = document.getElementById('terrarium-branding-form');
  form?.querySelectorAll('input, select, textarea, button').forEach(el => {
    if ('disabled' in el) el.disabled = !enabled;
  });
}

function setPanelControlsEnabled(panel, enabled) {
  panel?.querySelectorAll('input, select, textarea, button').forEach(el => {
    if (!('disabled' in el)) return;
    const inventoryOff = el.closest('[data-bioactive-inventory]') && document.getElementById('baseline-bioactive')?.checked === false;
    if (!enabled || inventoryOff) {
      if (!el.disabled) {
        el.disabled = true;
        el.dataset.hydraPanelDisabled = 'true';
      }
      return;
    }
    if (el.dataset.hydraPanelDisabled === 'true') {
      el.disabled = false;
      delete el.dataset.hydraPanelDisabled;
    }
  });
}

export function reapplyBaselinePanelControlState() {
  const toggle = document.getElementById('baseline-bioactive');
  if (toggle && toggle.dataset.bioactiveBound !== 'true') {
    toggle.dataset.bioactiveBound = 'true';
    toggle.addEventListener('change', reapplyBaselinePanelControlState);
  }
  document.querySelectorAll('[data-bioactive-inventory]').forEach(section => {
    section.hidden = toggle?.checked === false;
    if (section.hidden && section.contains(document.activeElement)) focusSettingsElement(toggle);
    const panel = section.closest('.settings-subpage-panel');
    setPanelControlsEnabled(section, !panel?.hidden);
  });
  SETTINGS_SUBPAGES.forEach(page => {
    const baselinePanel = document.getElementById(settingsSubPagePanelId(page.id, 'baseline'));
    if (baselinePanel) setPanelControlsEnabled(baselinePanel, page.id === appState.activeSettingsSubPage);
  });
  if (document.getElementById(appState.activeSettingsSection)?.matches('[data-bioactive-inventory][hidden]')) {
    openSettingsSection(appState.activeSettingsSection);
  }
}

export function setSettingsCapabilityEmpty(sectionId, enabled, { title, message }) {
  const section = document.getElementById(sectionId);
  if (!section) return;
  let empty = section.querySelector(':scope > .settings-capability-empty');
  if (enabled) {
    if (empty) empty.remove();
    section.classList.remove('capability-disabled');
    return;
  }
  section.classList.add('capability-disabled');
  if (!empty) {
    empty = document.createElement('div');
    empty.className = 'settings-capability-empty';
    const content = section.querySelector(':scope > .settings-section-content');
    (content || section).appendChild(empty);
  }
  empty.innerHTML = `<strong>${call('escapeHtml', title)}</strong><span>${call('escapeHtml', message)}</span>`;
}

function activeSettingsPanelHeading(panel) {
  if (!panel) return null;
  return panel.querySelector('.settings-section-toggle, h2, h3, h4, [role="heading"]');
}

export function focusSettingsElement(target) {
  if (!target) return;
  if (!['A', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA'].includes(target.tagName) && !target.hasAttribute('tabindex')) {
    target.setAttribute('tabindex', '-1');
  }
  target.focus({ preventScroll: true });
}

function setSettingsSectionExpanded(section, expanded) {
  if (!section) return;
  section.classList.toggle('collapsed', !expanded);
  const button = section.querySelector(':scope > h3 > .settings-section-toggle, :scope > .settings-section-toggle');
  if (button) button.setAttribute('aria-expanded', expanded ? 'true' : 'false');
  const content = section.querySelector(':scope > .settings-section-content');
  if (content) content.hidden = !expanded;
  if (expanded && section.id === 'dashboard-config-section') call('loadOverviewReading');
  if (expanded) settingsSectionExpandHooks.forEach(hook => hook(section));
  else settingsVisibilityHooks.forEach(hook => hook({ type: 'section-collapse', section }));
}

export function openSettingsSection(sectionId, { focus = false } = {}) {
  const section = document.getElementById(sectionId);
  if (!section) return false;
  if (section.matches('[data-bioactive-inventory]') && document.getElementById('baseline-bioactive')?.checked === false) {
    appState.activeSettingsSection = 'settings-bioactive-section';
    if (focus) focusSettingsElement(document.getElementById('baseline-bioactive'));
    return true;
  }
  setSettingsSectionExpanded(section, true);
  if (focus) {
    const target = section.querySelector(':scope > .settings-section-toggle') || section.querySelector('h3, h4, [role="heading"]') || section;
    focusSettingsElement(target);
  }
  return true;
}

export async function switchSettingsSubPage(id, { focusPanel = false, syncUrl = false, replaceUrl = true, skipDirtyConfirm = false } = {}) {
  const nextId = resolveSettingsSubPageId(id);
  if (nextId === appState.activeSettingsSubPage) {
    appState.activeSettingsSection = null;
    activateSettingsSubPage(nextId, { focusPanel, syncUrl, replaceUrl });
    return true;
  }
  // The panels share their mounted editors. Only an actual exit needs discard consent.
  if (!skipDirtyConfirm && appState.settingsDiscardConfirmInFlight) return false;
  activateSettingsSubPage(nextId, { focusPanel, syncUrl, replaceUrl, sectionId: null });
  return true;
}

export function activateSettingsSubPage(id, { focusPanel = false, syncUrl = false, replaceUrl = true, sectionId = appState.activeSettingsSection } = {}) {
  const nextId = resolveSettingsSubPageId(id, sectionId);
  settingsVisibilityHooks.forEach(hook => hook({ type: 'subpage-change', subPageId: nextId }));
  appState.activeSettingsSubPage = nextId;
  appState.activeSettingsSection = isValidSettingsSectionId(sectionId) && settingsSubPageIdForSection(sectionId) === nextId ? sectionId : null;
  const activePage = settingsSubPageById(nextId);
  SETTINGS_SUBPAGES.forEach(page => {
    const isActive = page.id === nextId;
    const button = document.getElementById(settingsSubPageButtonId(page.id));
    const panel = document.getElementById(settingsSubPagePanelId(page.id));
    const baselinePanel = document.getElementById(settingsSubPagePanelId(page.id, 'baseline'));
    if (button) {
      button.classList.toggle('active', isActive);
      button.setAttribute('aria-current', isActive ? 'page' : 'false');
    }
    if (panel) panel.hidden = !isActive;
    if (baselinePanel) {
      baselinePanel.hidden = !isActive;
      setPanelControlsEnabled(baselinePanel, isActive);
    }
  });
  const baselineForm = document.getElementById('baseline-form');
  const baselineActions = document.getElementById('baseline-save-actions');
  const baselineActive = BASELINE_SETTINGS_SUBPAGE_IDS.has(nextId);
  if (baselineForm) baselineForm.hidden = !baselineActive;
  if (baselineActions) baselineActions.hidden = !baselineActive;
  updateBaselineFormSaveAvailability();
  // Resumes/stops the Owner-only change-review validation poll (issue #388): this is the one
  // choke point every Setup & Hardware activation runs through, whether reached by a tab switch,
  // a subpage chip click, a guided URL, or browser back/forward.
  if (nextId === 'timelapse-capture') call('checkRenderStatus');
  if (appState.activeSettingsSection) {
    openSettingsSection(appState.activeSettingsSection, { focus: focusPanel });
  } else {
    const firstId = [...(activePage.sections || []), ...(activePage.baselineSections || [])].find(section => {
      const element = document.getElementById(section);
      return element && !element.hidden;
    });
    if (firstId) openSettingsSection(firstId);
    if (focusPanel) {
    const panel = document.getElementById(settingsSubPagePanelId(nextId));
    const baselinePanel = document.getElementById(settingsSubPagePanelId(nextId, 'baseline'));
    const target = activeSettingsPanelHeading(panel) || activeSettingsPanelHeading(baselinePanel);
    if (target) focusSettingsElement(target);
    }
  }
  if (syncUrl) syncSettingsSubPageToUrl(activePage.id, { replace: replaceUrl });
  if (nextId === 'setup-hardware') call('loadOverviewReading');
  if (nextId === 'environmental-setup') {
    const envTargets = document.getElementById('settings-environment-targets');
    if (envTargets && !envTargets.classList.contains('collapsed') && !envTargets.closest('[hidden]')) {
      settingsSectionExpandHooks.forEach(hook => hook(envTargets));
    }
  }
  if (nextId === 'data-support') call('loadKeeperSettings');
  if (nextId === 'residents-care') call('enterKeeperCare');
  return activePage;
}

function syncSettingsSubPageToUrl(settingsSubPage = appState.activeSettingsSubPage, { replace = true } = {}) {
  if (call('getActiveTabId') !== 'tab-settings') return;
  call('syncStateToUrl', appState.selectedDate, 'tab-settings', appState.activeTerrarium, { settingsSubPage, settingsSection: appState.activeSettingsSection, replace });
}

export function setupSettingsCollapsibles() {
  document.querySelectorAll('.settings-section').forEach((section, index) => {
    if (section.dataset.collapsible === 'false') return;
    if (section.dataset.collapsibleReady === 'true') return;
    section.dataset.collapsibleReady = 'true';
    const heading = section.querySelector(':scope > h3, :scope > h4');
    if (!heading) return;
    const existingContent = Array.from(section.children).filter(child => child !== heading);
    const content = document.createElement('div');
    content.className = 'settings-section-content';
    existingContent.forEach(child => content.appendChild(child));
    section.appendChild(content);
    const sectionId = section.id || `settings-section-${index + 1}`;
    section.id = sectionId;
    const headingNodes = Array.from(heading.childNodes);
    heading.textContent = '';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'settings-section-toggle';
    button.setAttribute('aria-expanded', 'false');
    button.setAttribute('aria-controls', `${sectionId}-content`);
    const title = document.createElement('span');
    title.className = 'settings-section-title';
    headingNodes.forEach(node => title.appendChild(node));
    const icon = document.createElement('span');
    icon.className = 'settings-section-caret icon ph ph-caret-down';
    icon.setAttribute('aria-hidden', 'true');
    button.append(title, icon);
    heading.appendChild(button);
    content.id = `${sectionId}-content`;
    const page = SETTINGS_SUBPAGES.find(page => [...(page.sections || []), ...(page.baselineSections || [])].includes(sectionId));
    const first = [...(page?.sections || []), ...(page?.baselineSections || [])][0];
    setSettingsSectionExpanded(section, section.dataset.defaultExpanded === 'true' || sectionId === first || sectionId === appState.activeSettingsSection);
    button.addEventListener('click', () => setSettingsSectionExpanded(section, section.classList.contains('collapsed')));
  });
}
