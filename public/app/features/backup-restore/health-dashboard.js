import { requirePorts } from '../../core/ports.js';
import { createBackupOwnerAccess } from './owner-access.js';
import { validateBackupHealthPayload } from './health-contract.js';
import { renderBackupHealthDashboard } from './health-view.js';

const bindings = new WeakMap();

function isAbortError(error) {
  return error?.name === 'AbortError' || error?.code === 'ABORT_ERR';
}

function safeFetchError(response, data) {
  if (response.status === 401 || response.status === 403) {
    return Object.assign(
      new Error('Your Owner session or permission changed. Sign in as Owner and reload this page.'),
      { safeCopy: true, status: response.status }
    );
  }
  const code = typeof data?.code === 'string' && /^[A-Z0-9_]{1,80}$/.test(data.code) ? data.code : '';
  return Object.assign(
    new Error(code === 'EXPERIMENTAL_FEATURE_DISABLED'
      ? 'Backup health and storage are hidden while Backup & Restore experimental features are off.'
      : 'Backup health and storage could not be loaded. Retry to check current status.'),
    { safeCopy: true, status: response.status, code }
  );
}

async function readJson(response) {
  try { return await response.json(); }
  catch (_) { return {}; }
}

function formatUpdatedStatus(iso) {
  if (!iso) return 'Backup health and storage loaded.';
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return 'Backup health and storage loaded.';
  const formatted = new Date(parsed).toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, ' UTC');
  return `Snapshot updated ${formatted}.`;
}

function withPreservedCameraEvidence(health, previousObserved) {
  const cam = health.camera_repository;
  return Object.freeze({
    ...health,
    camera_repository: Object.freeze({
      ...cam,
      state: 'unavailable',
      observed: null,
      previous_observed: previousObserved
    })
  });
}

function captureObservedEvidence(health, fallback) {
  const cam = health?.camera_repository;
  if (cam?.observed) {
    return Object.freeze({
      ...cam.observed,
      checked_at: cam.checked_at || health.generated_at || null
    });
  }
  return cam?.previous_observed || fallback || null;
}

function captureContentInteraction(doc, container) {
  const openDisclosures = new Set();
  for (const details of container.querySelectorAll('details[data-health-disclosure]')) {
    if (details.open && details.dataset.healthDisclosure) {
      openDisclosures.add(details.dataset.healthDisclosure);
    }
  }
  const active = doc.activeElement;
  let focusTarget = null;
  if (active && container.contains(active)) {
    if (active.id) {
      focusTarget = { kind: 'id', value: active.id };
    } else if (active.tagName?.toLowerCase() === 'summary') {
      const key = active.closest('details[data-health-disclosure]')?.dataset.healthDisclosure;
      if (key) focusTarget = { kind: 'summary', value: key };
    }
  }
  return { openDisclosures, focusTarget };
}

function restoreContentInteraction(doc, container, interaction) {
  if (!interaction) return;
  for (const details of container.querySelectorAll('details[data-health-disclosure]')) {
    if (interaction.openDisclosures.has(details.dataset.healthDisclosure)) {
      details.open = true;
    }
  }
  const active = doc.activeElement;
  const focusDropped = !active || active === doc.body || active === doc.documentElement;
  if (!focusDropped || !interaction.focusTarget) return;
  if (interaction.focusTarget.kind === 'id') {
    const match = doc.getElementById(interaction.focusTarget.value);
    if (match && container.contains(match) && !match.disabled) match.focus();
  } else if (interaction.focusTarget.kind === 'summary') {
    for (const details of container.querySelectorAll('details[data-health-disclosure]')) {
      if (details.dataset.healthDisclosure === interaction.focusTarget.value) {
        const summary = details.querySelector('summary');
        summary?.focus();
        break;
      }
    }
  }
}

export function createBackupHealthController(ctx, capabilities = {}) {
  const required = requirePorts('backup-health', capabilities, ['fetch', 'currentRole', 'isExperimentalEnabled']);
  const ports = Object.freeze({
    ...required,
    document: capabilities.document || globalThis.document,
    window: capabilities.window || globalThis.window,
    getKeyStatusSnapshot: typeof capabilities.getKeyStatusSnapshot === 'function'
      ? capabilities.getKeyStatusSnapshot
      : null
  });
  const d = ports.document;
  const el = {
    root: d.getElementById('backup-health'),
    refresh: d.getElementById('backup-health-refresh'),
    status: d.getElementById('backup-health-status'),
    retry: d.getElementById('backup-health-retry'),
    content: d.getElementById('backup-health-content')
  };
  if (!el.root) return null;

  const access = createBackupOwnerAccess(ctx, ports, el.root);
  const model = {
    generation: 0,
    requestRevision: 0,
    freshness: 'idle',
    health: null,
    lastObservedCamera: null,
    keySnapshot: null,
    cameraChecking: false,
    notice: '',
    noticeTone: 'info',
    healthController: null,
    cameraController: null,
    surfaceActive: false,
    disposed: false
  };
  let scopeIdentity = '';

  const allowed = () => !model.disposed && access.allowed() && ports.isExperimentalEnabled() === true;
  const current = generation => !model.disposed && generation === model.generation
    && allowed() && scopeIdentity === access.identity() && model.surfaceActive;

  function abortRequests() {
    model.healthController?.abort();
    model.cameraController?.abort();
    model.healthController = null;
    model.cameraController = null;
  }

  function statusMessage() {
    if (!allowed()) return 'Backup health and storage are available to an authenticated Owner when Data & Support is open.';
    if (model.freshness === 'loading') return 'Loading backup health and storage…';
    if (model.cameraChecking) return 'Checking camera repository… Other backup health details stay visible.';
    if (model.notice) return model.notice;
    if (model.freshness === 'fresh' && model.health) return formatUpdatedStatus(model.health.generated_at);
    return 'Backup health and storage will load when Data & Support is active.';
  }

  function render({ restoreCameraButtonFocus = false, restoreRefreshFocus = false } = {}) {
    const permitted = allowed();
    if (el.root.hidden === permitted) el.root.hidden = !permitted;
    el.root.setAttribute('aria-busy', String(model.freshness === 'loading' || model.cameraChecking));
    if (el.refresh) el.refresh.disabled = !permitted || !model.surfaceActive || model.freshness === 'loading';
    if (el.status) {
      el.status.textContent = statusMessage();
      el.status.dataset.tone = model.freshness === 'unavailable' ? 'warning' : model.noticeTone;
    }
    if (el.retry) {
      const showRetry = permitted && model.surfaceActive && model.freshness === 'unavailable';
      if (el.retry.hidden === showRetry) el.retry.hidden = !showRetry;
      el.retry.disabled = !showRetry;
    }
    if (!el.content) return;
    const interaction = captureContentInteraction(d, el.content);
    if (!permitted || !model.surfaceActive || !model.health) {
      el.content.replaceChildren();
    } else {
      renderBackupHealthDashboard(d, el.content, model.health, {
        keySnapshot: model.keySnapshot,
        cameraChecking: model.cameraChecking,
        refreshing: model.freshness === 'loading'
      });
    }
    const active = d.activeElement;
    const focusDropped = !active || active === d.body || active === d.documentElement;
    if (restoreRefreshFocus && focusDropped && el.refresh && !el.refresh.disabled) {
      el.refresh.focus();
    } else if (restoreCameraButtonFocus && focusDropped) {
      const btn = d.getElementById('backup-health-camera-refresh');
      if (btn && !btn.disabled) btn.focus();
    }
    if (permitted && model.surfaceActive && model.health) {
      restoreContentInteraction(d, el.content, interaction);
    }
  }

  function reset() {
    model.generation += 1;
    model.requestRevision += 1;
    abortRequests();
    model.freshness = 'idle';
    model.health = null;
    model.lastObservedCamera = null;
    model.cameraChecking = false;
    model.notice = '';
    model.noticeTone = 'info';
    model.surfaceActive = false;
    scopeIdentity = access.identity();
    render();
  }

  function syncKeyStatus(snapshot) {
    if (model.disposed) return;
    model.keySnapshot = snapshot !== undefined
      ? snapshot
      : (ports.getKeyStatusSnapshot ? ports.getKeyStatusSnapshot() : null);
    if (allowed() && model.surfaceActive && model.health) render();
  }

  async function refresh() {
    if (!allowed() || !model.surfaceActive) return null;
    const hadRefreshFocus = Boolean(el.refresh && d.activeElement === el.refresh);
    model.healthController?.abort();
    model.cameraController?.abort();
    model.cameraController = null;
    model.cameraChecking = false;
    const controller = new AbortController();
    model.healthController = controller;
    const generation = model.generation;
    const revision = ++model.requestRevision;
    model.freshness = 'loading';
    model.notice = '';
    model.noticeTone = 'info';
    render();
    try {
      const response = await ports.fetch('/api/backup/export/options?include_health=1', {
        cache: 'no-store',
        signal: controller.signal
      });
      const data = await readJson(response);
      if (!current(generation) || revision !== model.requestRevision) return null;
      if (!response.ok) throw safeFetchError(response, data);
      const validated = validateBackupHealthPayload(data);
      if (!current(generation) || revision !== model.requestRevision) return null;
      model.health = validated;
      model.lastObservedCamera = captureObservedEvidence(validated, model.lastObservedCamera);
      model.freshness = 'fresh';
      model.notice = '';
      model.noticeTone = 'info';
      render({ restoreRefreshFocus: hadRefreshFocus });
      return validated;
    } catch (error) {
      if (isAbortError(error) || !current(generation) || revision !== model.requestRevision) return null;
      model.health = null;
      model.freshness = 'unavailable';
      model.notice = error?.safeCopy === true
        ? error.message
        : 'Backup health and storage could not be loaded. Retry to check current status.';
      model.noticeTone = 'warning';
      render({ restoreRefreshFocus: hadRefreshFocus });
      return null;
    } finally {
      if (model.healthController === controller) model.healthController = null;
    }
  }

  async function refreshCameraRepository() {
    if (!allowed() || !model.surfaceActive || !model.health || model.cameraChecking || model.freshness === 'loading') return null;
    const cam = model.health.camera_repository;
    if (!cam.configured || cam.state === 'disabled_restored_mode' || cam.state === 'invalid_configuration') {
      return null;
    }
    const hadCameraButtonFocus = d.activeElement?.id === 'backup-health-camera-refresh';
    const previousEvidence = captureObservedEvidence(model.health, model.lastObservedCamera);
    model.healthController?.abort();
    model.healthController = null;
    model.cameraController?.abort();
    const controller = new AbortController();
    model.cameraController = controller;
    const generation = model.generation;
    const revision = ++model.requestRevision;
    model.cameraChecking = true;
    model.notice = '';
    model.noticeTone = 'info';
    render();
    try {
      const response = await ports.fetch('/api/backup/export/options?include_health=1&include_camera_status=1', {
        cache: 'no-store',
        signal: controller.signal
      });
      const data = await readJson(response);
      if (!current(generation) || revision !== model.requestRevision) return null;
      if (!response.ok) throw safeFetchError(response, data);
      let validated = validateBackupHealthPayload(data);
      if (!current(generation) || revision !== model.requestRevision) return null;
      if (validated.camera_repository.observed) {
        model.lastObservedCamera = captureObservedEvidence(validated, model.lastObservedCamera);
      } else if (!validated.camera_repository.previous_observed && previousEvidence) {
        validated = withPreservedCameraEvidence(validated, previousEvidence);
      }
      model.health = validated;
      model.freshness = 'fresh';
      model.cameraChecking = false;
      model.notice = validated.camera_repository.observed
        ? formatUpdatedStatus(validated.camera_repository.checked_at || validated.generated_at)
        : (previousEvidence
          ? 'Camera repository check returned no new observation. Showing older recorded evidence below.'
          : formatUpdatedStatus(validated.generated_at));
      model.noticeTone = validated.camera_repository.state === 'unavailable' ? 'warning' : 'info';
      render({ restoreCameraButtonFocus: hadCameraButtonFocus });
      return validated;
    } catch (error) {
      if (isAbortError(error) || !current(generation) || revision !== model.requestRevision) return null;
      model.cameraChecking = false;
      model.health = withPreservedCameraEvidence(model.health, previousEvidence);
      model.notice = previousEvidence
        ? 'Camera repository check failed. Showing older recorded evidence below; retry when repository storage is reachable.'
        : 'Camera repository check failed. Other backup health details stay visible; retry when repository storage is reachable.';
      model.noticeTone = 'warning';
      render({ restoreCameraButtonFocus: hadCameraButtonFocus });
      return null;
    } finally {
      if (model.cameraController === controller) model.cameraController = null;
    }
  }

  function sync() {
    if (model.disposed) return;
    const nextIdentity = access.identity();
    if (scopeIdentity && nextIdentity !== scopeIdentity) reset();
    scopeIdentity = nextIdentity;
    const permitted = allowed();
    if (el.root.hidden === permitted) el.root.hidden = !permitted;
    const active = permitted && access.active();
    if (model.surfaceActive && !active) {
      reset();
      return;
    }
    if (!active) {
      model.surfaceActive = false;
      render();
      return;
    }
    model.surfaceActive = true;
    if (ports.getKeyStatusSnapshot) model.keySnapshot = ports.getKeyStatusSnapshot();
    render();
    if (model.freshness === 'idle') void refresh();
  }

  function bind({ signal } = {}) {
    if (signal?.aborted) return () => {};
    bindings.get(el.root)?.();
    const local = new AbortController();
    const options = { signal: local.signal };
    el.refresh?.addEventListener('click', () => void refresh(), options);
    el.retry?.addEventListener('click', () => void refresh(), options);
    el.content?.addEventListener('click', event => {
      if (event.target?.closest?.('#backup-health-camera-refresh')) {
        void refreshCameraRepository();
      }
    }, options);
    access.bind(sync, reset, options);
    const dispose = () => {
      if (model.disposed) return;
      model.disposed = true;
      local.abort();
      reset();
      bindings.delete(el.root);
    };
    bindings.set(el.root, dispose);
    signal?.addEventListener('abort', dispose, { once: true });
    if (signal?.aborted) dispose();
    else sync();
    return dispose;
  }

  return Object.freeze({
    bind,
    sync,
    syncKeyStatus,
    refresh,
    refreshCameraRepository,
    reset
  });
}
