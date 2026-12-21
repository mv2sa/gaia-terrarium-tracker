import { captureRecordActor, recordWriteReady } from '../evidence/record-actor.js';

const CLEAR_PATH = '/api/timelapse/quality-cache';
const CLEAR_FAILED = 'The quality cache could not be cleared. Try again.';

let currentBinding = null;
const pendingScopes = new Set();

function cameraScope(state) {
  const { activeTerrarium, terrariumsRegistry, demoModeActive, auth } = state;
  if (!activeTerrarium || demoModeActive || auth?.role === 'demo') return null;
  const entry = terrariumsRegistry?.find(item => item.id === activeTerrarium);
  if (!entry || entry.demo || (entry.has_camera === false && !entry.camera_prefix)) return null;
  return entry;
}

function renderInProgress(state) {
  return state.timelapseControlsLocked || state.timelapseRendering;
}

async function clearQualityCache(services, id) {
  const response = await fetch(services.apiPathForTerrarium(CLEAR_PATH, id), { method: 'DELETE' });
  if (response.status === 409) return 'Photo quality is in use. Wait for the current timelapse or file-list request to finish, then try again.';
  if (response.status === 503) return 'The quality cache is temporarily unavailable. Try again later.';
  if (response.status !== 200) return CLEAR_FAILED;
  const count = (await response.json())?.clearedCount;
  if (!Number.isSafeInteger(count) || count < 0) return CLEAR_FAILED;
  if (count === 0) return 'The quality cache was already empty.';
  return `Cleared ${count.toLocaleString()} saved photo quality ${count === 1 ? 'check' : 'checks'}.`;
}

export function syncTimelapseQualityCache(state) {
  if (currentBinding?.state === state) currentBinding.sync();
}

export function bindTimelapseQualityCache(state, services, { signal, ctx = { state } } = {}) {
  currentBinding?.retire();
  const panel = document.getElementById('timelapse-quality-cache');
  const button = document.getElementById('btn-clear-timelapse-quality-cache');
  const status = document.getElementById('timelapse-quality-cache-status');
  if (!panel || !button || !status) return;

  let displayedScope;
  let displayedEpoch;
  const binding = { state, sync, retire };
  const isBound = () => currentBinding === binding && panel.isConnected;
  currentBinding = binding;
  sync();
  button.addEventListener('click', onClick, { signal });
  signal?.addEventListener('abort', retire, { once: true });

  function retire() {
    if (currentBinding !== binding) return;
    currentBinding = null;
    button.removeEventListener('click', onClick);
    panel.hidden = true;
    status.textContent = '';
  }

  function sync() {
    if (!isBound()) return null;
    const scope = cameraScope(state);
    if (displayedScope !== scope?.id || displayedEpoch !== state.evidenceEpoch) {
      displayedScope = scope?.id;
      displayedEpoch = state.evidenceEpoch;
      status.textContent = '';
    }
    panel.hidden = !scope;
    // Keep the trigger focusable while confirming, so the shared dialog can restore focus.
    button.setAttribute('aria-disabled', String(!scope || Boolean(renderInProgress(state)) || pendingScopes.has(scope.id)));
    return scope;
  }

  async function onClick() {
    const scope = sync();
    if (!scope || button.disabled || button.getAttribute('aria-disabled') === 'true') return;
    const { id, name } = scope;
    const epoch = state.evidenceEpoch;
    const sameActor = captureRecordActor(ctx);
    const isCurrent = () => isBound() && sameActor() && epoch === state.evidenceEpoch && cameraScope(state)?.id === id;

    pendingScopes.add(id);
    sync();
    try {
      const confirmed = await services.showConfirmDialog({
        title: `Clear quality cache for ${name || id}?`,
        confirmLabel: 'Clear quality cache',
        cancelLabel: 'Cancel',
        variant: 'danger',
        icon: 'database'
      });
      if (!confirmed || !isCurrent() || renderInProgress(state) || !recordWriteReady(ctx)) return;
      status.textContent = 'Clearing saved photo quality checks…';
      const message = await clearQualityCache(services, id);
      if (isCurrent()) status.textContent = message;
    } catch {
      if (isCurrent()) status.textContent = CLEAR_FAILED;
    } finally {
      pendingScopes.delete(id);
      currentBinding?.sync();
    }
  }
}
