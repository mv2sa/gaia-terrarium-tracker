/* v8 ignore start -- Settings orchestration; covered by focused frontend tests. */
// Project Iris IR-06: the install-wide "Live monitor mode" Owner control in Settings → Setup &
// Hardware (Dashboard Configuration). The setting is read by the Overview (Keeper) to decide
// whether to auto-start live view for every configured camera. Reading is Keeper-allowed; writing
// is Owner-only, and a non-Owner or Demo session never renders or saves the control.
import { appState } from '../../app-state.js';
import { showStatusToast } from '../../core/ui-primitives.js';
import { isSettingsFormDirty, markSettingsFormClean } from './state.js';
import { captureRecordActor, recordWriteReady } from '../evidence/record-actor.js';

let activeCtx = null;
const formStates = new WeakMap();

export function init(ctx) {
  activeCtx = ctx;
  resetLiveMonitorModeSetting();
  return ctx;
}

function dep(name) { return activeCtx?.deps?.[name]; }
function action(name) { return activeCtx?.actions?.[name]; }
function call(name, ...args) {
  const fn = dep(name) || action(name);
  return typeof fn === 'function' ? fn(...args) : undefined;
}

const OWNER_ROLES = new Set(['owner', 'admin']);

function ownerAllowed() {
  const role = call('currentRole');
  return OWNER_ROLES.has(typeof role === 'string' && role ? role : 'owner') && !appState.experimentalFeatures?.scopeChanged;
}

function inDemoScope() {
  return appState.demoModeActive === true;
}

function elements() {
  const doc = activeCtx?.deps?.document || (typeof document !== 'undefined' ? document : null);
  return {
    form: doc?.getElementById('live-monitor-mode-form') || null,
    toggle: doc?.getElementById('live-monitor-mode-toggle') || null,
    status: doc?.getElementById('live-monitor-mode-status') || null
  };
}

function setStatus(message) {
  const { status } = elements();
  if (!status) return;
  status.textContent = message || '';
}

function formState(form) {
  if (!formStates.has(form)) formStates.set(form, { ready: false, saving: false, requestId: 0 });
  return formStates.get(form);
}

function updateAvailability(form, state) {
  const enabled = state.ready && !state.saving && ownerAllowed() && !inDemoScope();
  const toggle = form.querySelector('#live-monitor-mode-toggle');
  const button = form.querySelector('button[type="submit"]');
  if (toggle) toggle.disabled = !enabled;
  if (button) {
    button.disabled = !enabled;
    button.textContent = state.saving ? 'Saving…' : 'Save monitor mode';
  }
}

function requestIsCurrent(ctx, form, state, requestId) {
  return activeCtx === ctx && elements().form === form && state.requestId === requestId &&
    ownerAllowed() && !inDemoScope() && state.sameActor();
}

// Settings owns the snapshot registry. Dropping this form's snapshot must also revoke its
// editing authority; the unchanged DOM is not a new saved baseline, even after confirmed discard.
export function resetLiveMonitorModeSetting({ accessLost = false } = {}) {
  const { form, toggle } = elements();
  if (!form) return;
  const state = formState(form);
  state.requestId += 1;
  state.ready = false;
  state.sameActor = null;
  if (accessLost) {
    form.hidden = true;
    if (toggle) toggle.checked = false;
    markSettingsFormClean('liveMonitorMode');
  }
  updateAvailability(form, state);
  setStatus('Reopen Settings to load live monitor mode before editing.');
}

// Owner-only load: a non-Owner or Demo session never fetches or reveals the control.
export async function loadLiveMonitorModeSetting() {
  const { form, toggle } = elements();
  if (!form || !toggle) return false;
  const state = formState(form);
  if (!ownerAllowed() || inDemoScope()) {
    resetLiveMonitorModeSetting({ accessLost: true });
    return false;
  }
  form.hidden = false;
  // Reopening Settings is also the retry path, but never permission to discard a draft or
  // supersede an in-flight save. The existing Settings owner remains the only dirty authority.
  if (state.saving || isSettingsFormDirty('liveMonitorMode')) {
    updateAvailability(form, state);
    return false;
  }
  const ctx = activeCtx;
  const requestId = ++state.requestId;
  state.sameActor = captureRecordActor(ctx);
  state.ready = false;
  updateAvailability(form, state);
  setStatus('Loading live monitor mode…');
  try {
    const response = await call('fetch', '/api/live-monitor-mode');
    const data = response?.ok ? await response.json() : null;
    if (!requestIsCurrent(ctx, form, state, requestId)) return false;
    if (!response?.ok || typeof data?.enabled !== 'boolean') throw new Error('Live monitor mode could not be loaded.');
    // A draft created since this read began must not be repainted or marked clean.
    if (isSettingsFormDirty('liveMonitorMode')) {
      state.ready = true;
      updateAvailability(form, state);
      setStatus('Unsaved change. Save to apply.');
      return false;
    }
    const enabled = data.enabled;
    toggle.checked = enabled;
    markSettingsFormClean('liveMonitorMode');
    state.ready = true;
    updateAvailability(form, state);
    setStatus(enabled ? 'On. The Overview starts live view for every configured camera.' : '');
    return true;
  } catch {
    if (!requestIsCurrent(ctx, form, state, requestId)) return false;
    setStatus('Live monitor mode could not be loaded. Reopen Settings to retry. Editing is unavailable until it loads.');
    return false;
  }
}

export async function saveLiveMonitorModeSetting(event) {
  event.preventDefault();
  const { form, toggle } = elements();
  if (!form || !toggle || !ownerAllowed() || inDemoScope()) return;
  const state = formState(form);
  if (!state.ready || state.saving || !state.sameActor() || !recordWriteReady(activeCtx)) return;
  const ctx = activeCtx;
  const requestId = ++state.requestId;
  const enabled = toggle.checked === true;
  state.saving = true;
  updateAvailability(form, state);
  try {
    const response = await call('fetch', '/api/live-monitor-mode', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled })
    });
    const data = response?.ok ? await response.json() : null;
    if (!requestIsCurrent(ctx, form, state, requestId)) return;
    if (!response?.ok || typeof data?.enabled !== 'boolean') throw new Error('Live monitor mode could not be saved.');
    const saved = data.enabled;
    toggle.checked = saved;
    markSettingsFormClean('liveMonitorMode');
    showStatusToast(dep('showToast') || action('showToast'), elements().status,
      saved ? 'Live monitor mode on.' : 'Live monitor mode off.', 'success',
      () => setStatus(saved ? 'On. The Overview starts live view for every configured camera.' : ''));
    // Propagate to the Overview without a reload: enabling starts the wall, disabling stops it.
    call('syncLiveMonitorMode', saved);
  } catch (error) {
    if (!requestIsCurrent(ctx, form, state, requestId)) return;
    showStatusToast(dep('showToast') || action('showToast'), elements().status, error.message, 'error', () => setStatus(error.message));
  } finally {
    state.saving = false;
    if (elements().form === form) {
      updateAvailability(form, state);
      // A reset during a write fences its response. Resume the canonical read skipped by the
      // switch/reentry loader only after that write (including its response body) has settled.
      if (!state.ready && !form.hidden && call('getActiveTabId') === 'tab-settings') loadLiveMonitorModeSetting();
    }
  }
}

export function setupLiveMonitorModeControls() {
  const { form, toggle } = elements();
  if (!form) return;
  updateAvailability(form, formState(form));
  if (form.dataset.liveMonitorBound === 'true') return;
  form.dataset.liveMonitorBound = 'true';
  form.addEventListener('submit', saveLiveMonitorModeSetting);
  toggle?.addEventListener('change', () => {
    if (!toggle.disabled) setStatus('Unsaved change. Save to apply.');
  });
}
