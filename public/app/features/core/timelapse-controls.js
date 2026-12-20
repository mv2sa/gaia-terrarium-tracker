import { appState as defaultAppState } from '../../app-state.js';
import { requirePorts } from '../../core/ports.js';
import { registerUnloadGuard } from '../../core/unload-guard.js';
import { applyFieldValidity } from '../../core/form-validation.js';
import { prepareFieldDraftCommit } from '../../core/field-drafts.js';
import { bindTimelapseStabilizationPreference, syncTimelapseStabilizationPreference } from './timelapse-stabilization-controls.js';
import { setTimelapsePlayerVisible } from './timelapse-player.js';
import { initTimelapseStorageRecovery, clearTimelapseStorageRecovery, showTimelapseStorageRecovery } from './timelapse-storage-recovery.js';
import { bindTimelapseQualityCache, syncTimelapseQualityCache } from './timelapse-quality-cache.js';

const REQUIRED_PORTS = [
  'apiPathForTerrarium',
  'getActiveTerrarium',
  'getTerrariumName',
  'showToast',
  'showConfirmDialog',
  'checkRenderStatus',
  'reloadTimelapsePlayer'
];

const FILTER_CONTROLS = [
  { toggle: 'timelapse-dark-enabled', slider: 'timelapse-dark-threshold' },
  { toggle: 'timelapse-blur-enabled', slider: 'timelapse-blur-threshold' },
  { toggle: 'timelapse-condensation-enabled', slider: 'timelapse-condensation-threshold' }
];

const RENDER_INPUT_IDS = [
  'timelapse-mode',
  'timelapse-output',
  'timelapse-downscale-hd',
  'timelapse-crossfade',
  'timelapse-stabilize',
  'timelapse-dark-enabled',
  'timelapse-blur-enabled',
  'timelapse-condensation-enabled',
  'timelapse-dark-threshold',
  'timelapse-blur-threshold',
  'timelapse-condensation-threshold',
  'timelapse-start-date',
  'timelapse-end-date',
  'timelapse-start-time',
  'timelapse-end-time'
];

const MEDIA_ERR_ABORTED = 1;

function selectionOptions() {
  const value = id => document.getElementById(id)?.value;
  const enabled = id => document.getElementById(id)?.checked !== false;
  const slider = (id, fallback) => {
    const n = Number(value(id));
    return Number.isFinite(n) ? n : fallback;
  };
  const range = {};
  for (const [key, id] of [['startDate', 'timelapse-start-date'], ['endDate', 'timelapse-end-date'],
    ['startTime', 'timelapse-start-time'], ['endTime', 'timelapse-end-time']]) {
    if (value(id)) range[key] = value(id);
  }
  return {
    mode: value('timelapse-mode') || 'daily-best',
    crossfade: Boolean(document.getElementById('timelapse-crossfade')?.checked),
    darkEnabled: enabled('timelapse-dark-enabled'),
    blurEnabled: enabled('timelapse-blur-enabled'),
    fogEnabled: enabled('timelapse-condensation-enabled'),
    blurThreshold: slider('timelapse-blur-threshold', 35),
    darkThreshold: slider('timelapse-dark-threshold', 35),
    condensationThreshold: slider('timelapse-condensation-threshold', 25),
    ...range
  };
}

let currentUnloadGuard = null;

function validateRange({ report = false, serverField } = {}) {
  let first;
  for (const unit of ['date', 'time']) {
    const start = document.getElementById(`timelapse-start-${unit}`);
    const end = document.getElementById(`timelapse-end-${unit}`);
    const reversed = start?.value && end?.value && start.value > end.value;
    for (const field of [start, end]) {
      if (!field) continue;
      const key = `${field === start ? 'start' : 'end'}${unit === 'date' ? 'Date' : 'Time'}`;
      const invalid = serverField === key || field.validity?.badInput || (unit === 'date' && field.value && !/^\d{4}-\d{2}-\d{2}$/.test(field.value));
      const message = invalid ? `Enter a valid ${unit}.` : reversed ? `Start ${unit} must be on or before the end ${unit}.` : '';
      if (report || field.hasAttribute('aria-invalid')) applyFieldValidity(field, message);
      if (message && !first) first = { field, message };
    }
  }
  if (first && report) {
    const range = first.field.closest('details');
    if (range) range.open = true;
    first.field.focus();
  }
  return first?.message;
}

export function syncTimelapseFfmpegLink(services, state = defaultAppState) {
  const link = document.getElementById('link-ffmpeg-list');
  if (!link) return;
  link.href = services.apiPathForTerrarium(`/api/timelapse-candidates/ffmpeg-list?${new URLSearchParams(selectionOptions())}`, state?.activeTerrarium);
}

export function isTimelapseControlsLocked(state = defaultAppState) {
  return Boolean(state?.timelapseControlsLocked);
}

export function setTimelapseControlsLocked(locked, state = defaultAppState) {
  const isLocked = Boolean(locked);
  const wasLocked = isTimelapseControlsLocked(state);
  if (state) {
    state.timelapseControlsLocked = isLocked;
  }
  const panel = document.getElementById('timelapse-controls-container');
  if (panel) {
    if (isLocked) panel.setAttribute('aria-busy', 'true');
    else panel.removeAttribute('aria-busy');
  }
  for (const id of RENDER_INPUT_IDS) {
    const el = document.getElementById(id);
    if (!el) continue;
    el.disabled = isLocked;
    if (isLocked) el.setAttribute('aria-disabled', 'true');
    else el.removeAttribute('aria-disabled');
  }
  syncFilterControls(state);
  syncTimelapseQualityCache(state);
  if (wasLocked && !isLocked) syncTimelapseStabilizationPreference(state, { force: true });
}

export function syncFilterControls(state = defaultAppState) {
  const controls = document.getElementById('timelapse-threshold-controls');
  const note = document.getElementById('timelapse-auto-quality-note');
  const showControls = (document.getElementById('timelapse-mode')?.value || 'daily-best') === 'all';
  if (controls) controls.hidden = !showControls;
  if (note) note.hidden = showControls;
  const locked = isTimelapseControlsLocked(state);
  for (const { toggle, slider } of FILTER_CONTROLS) {
    const sliderEl = document.getElementById(slider);
    if (!sliderEl) continue;
    const disabled = locked || !document.getElementById(toggle)?.checked;
    sliderEl.disabled = disabled;
    if (disabled) sliderEl.setAttribute('aria-disabled', 'true');
    else sliderEl.removeAttribute('aria-disabled');
  }
}

export function bindTimelapseControls(ctx, ports, { signal } = {}) {
  const services = requirePorts('timelapse-controls', ports, REQUIRED_PORTS);
  if (signal?.aborted) return;

  let pageTearingDown = false;
  let isCurrentBinding = true;
  let renderRequest = 0;

  const listenerOptions = signal ? { signal } : undefined;
  bindTimelapseStabilizationPreference(ctx?.state, { signal });
  bindTimelapseQualityCache(ctx?.state || defaultAppState, services, { signal });

  const guardFn = () => isCurrentBinding && Boolean(ctx?.state?.timelapseRendering);
  currentUnloadGuard = guardFn;
  registerUnloadGuard('timelapse-render', guardFn);
  const isCurrentScope = terrarium => isCurrentBinding && currentUnloadGuard === guardFn
    && ctx?.state?.activeTerrarium === terrarium;

  initTimelapseStorageRecovery(ctx?.state || defaultAppState);

  if (signal) {
    signal.addEventListener('abort', () => {
      isCurrentBinding = false;
      pageTearingDown = false;
      if (ctx?.state) ctx.state.timelapseControlsLocked = false;
      if (currentUnloadGuard === guardFn) {
        clearTimelapseStorageRecovery(ctx?.state || defaultAppState);
        setTimelapseControlsLocked(false, ctx?.state);
        currentUnloadGuard = null;
        registerUnloadGuard('timelapse-render', () => false);
      }
    }, { once: true });
  }

  const btnGenerateTimelapse = document.getElementById('btn-generate-timelapse');
  if (btnGenerateTimelapse) {
    btnGenerateTimelapse.addEventListener('click', async () => {
      if (!isCurrentScope(ctx?.state?.activeTerrarium)) return;
      clearTimelapseStorageRecovery(ctx?.state || defaultAppState, { retire: false });
      syncTimelapseStabilizationPreference(ctx?.state);
      const currentT = services.getActiveTerrarium();
      if (currentT?.has_camera === false && !currentT?.camera_prefix) {
        services.showToast(`Camera not configured for ${services.getTerrariumName()} yet.`, 'error');
        btnGenerateTimelapse.disabled = true;
        btnGenerateTimelapse.innerHTML = '<span class="icon ph ph-film-slate" aria-hidden="true"></span> Generate Timelapse Video';
        return;
      }
      const rangeError = validateRange({ report: true });
      if (rangeError) {
        services.showToast(rangeError, 'error');
        return;
      }
      const selection = selectionOptions();
      const currentActiveTerrarium = ctx?.state?.activeTerrarium;
      const request = ++renderRequest;
      const commitDraft = prepareFieldDraftCommit(document.getElementById('timelapse-controls-container'), { owner: 'timelapse' });
      if (ctx?.state) ctx.state.timelapseRenderRevision = (ctx.state.timelapseRenderRevision || 0) + 1;
      try {
        btnGenerateTimelapse.disabled = true;
        setTimelapseControlsLocked(true, ctx?.state);
        btnGenerateTimelapse.innerHTML = '<span class="icon ph ph-film-slate" aria-hidden="true"></span> Starting Render...';

        const renderStatusEl = document.getElementById('timelapse-render-status');
        if (renderStatusEl) {
          renderStatusEl.hidden = false;
          renderStatusEl.style.color = 'var(--text-secondary)';
          renderStatusEl.textContent = 'Contacting render server...';
        }

        const res = await fetch(services.apiPathForTerrarium('/api/timelapse/render', currentActiveTerrarium), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ...selection,
            output: document.getElementById('timelapse-output')?.value,
            downscaleHd: Boolean(document.getElementById('timelapse-downscale-hd')?.checked),
            stabilize: document.getElementById('timelapse-stabilize')?.checked !== false
          })
        });
        const data = await res.json();
        if (!isCurrentScope(currentActiveTerrarium) || request !== renderRequest) return;

        if (res.ok) {
          setTimelapsePlayerVisible(false);
          const videoSelect = document.getElementById('timelapse-video-select');
          if (videoSelect) videoSelect.value = '';
          commitDraft();
          services.showToast('Timelapse generation started!', 'info');
          services.checkRenderStatus();
        } else {
          const message = data.storage
            ? showTimelapseStorageRecovery(data.storage, ctx?.state || defaultAppState) || 'Timelapse storage could not be assessed. Ask the server operator to check storage.'
            : data.message || 'Failed to start rendering';
          services.showToast(message, 'error');
          if (renderStatusEl) {
            renderStatusEl.hidden = false;
            renderStatusEl.style.color = data.storage ? 'var(--accent-warning)' : 'var(--accent-danger)';
            renderStatusEl.textContent = message;
          }
          btnGenerateTimelapse.disabled = false;
          setTimelapseControlsLocked(false, ctx?.state);
          if (data.code === 'TIMELAPSE_RANGE_INVALID') validateRange({ report: true, serverField: data.field });
          if (data.code === 'TIMELAPSE_BUSY') services.checkRenderStatus();
          btnGenerateTimelapse.innerHTML = '<span class="icon ph ph-film-slate" aria-hidden="true"></span> Generate Timelapse Video';
        }
      } catch (err) {
        if (!isCurrentScope(currentActiveTerrarium) || request !== renderRequest) return;
        console.error('Failed to trigger render:', err);
        services.showToast('Error starting timelapse render', 'error');
        const renderStatusEl = document.getElementById('timelapse-render-status');
        if (renderStatusEl) {
          renderStatusEl.hidden = false;
          renderStatusEl.style.color = 'var(--accent-danger)';
          renderStatusEl.textContent = 'Error starting timelapse render.';
        }
        btnGenerateTimelapse.disabled = false;
        setTimelapseControlsLocked(false, ctx?.state);
        btnGenerateTimelapse.innerHTML = '<span class="icon ph ph-film-slate" aria-hidden="true"></span> Generate Timelapse Video';
      }
    }, listenerOptions);
  }

  const darkSlider = document.getElementById('timelapse-dark-threshold');
  const darkVal = document.getElementById('timelapse-dark-value');
  if (darkSlider && darkVal) {
    darkSlider.addEventListener('input', () => { darkVal.textContent = darkSlider.value; }, listenerOptions);
  }

  const blurSlider = document.getElementById('timelapse-blur-threshold');
  const blurVal = document.getElementById('timelapse-blur-value');
  if (blurSlider && blurVal) {
    blurSlider.addEventListener('input', () => { blurVal.textContent = blurSlider.value; }, listenerOptions);
  }

  const condensationSlider = document.getElementById('timelapse-condensation-threshold');
  const condensationVal = document.getElementById('timelapse-condensation-value');
  if (condensationSlider && condensationVal) {
    condensationSlider.addEventListener('input', () => { condensationVal.textContent = condensationSlider.value; }, listenerOptions);
  }

  const timelapseModeSelect = document.getElementById('timelapse-mode');
  function updateFfmpegLink() {
    syncTimelapseFfmpegLink(services, ctx?.state);
  }

  if (timelapseModeSelect) {
    timelapseModeSelect.addEventListener('change', () => {
      syncFilterControls(ctx?.state);
    }, listenerOptions);
  }

  for (const id of RENDER_INPUT_IDS) {
    const el = document.getElementById(id);
    const handleEdit = () => {
      if (!isCurrentScope(ctx?.state?.activeTerrarium)) return;
      clearTimelapseStorageRecovery(ctx?.state || defaultAppState);
      if (ctx?.state) {
        ctx.state.timelapseEditedScope = ctx.state.activeTerrarium;
        ctx.state.timelapseInputRevision = (ctx.state.timelapseInputRevision || 0) + 1;
      }
      if (id.endsWith('-date') || id.endsWith('-time')) validateRange();
      updateFfmpegLink();
    };
    el?.addEventListener('input', handleEdit, listenerOptions);
    el?.addEventListener('change', handleEdit, listenerOptions);
  }
  // Refresh at activation too: status polls and enclosure switches can update controls without events.
  document.getElementById('link-ffmpeg-list')?.addEventListener('click', updateFfmpegLink, listenerOptions);
  updateFfmpegLink();

  FILTER_CONTROLS.forEach(({ toggle }) => {
    document.getElementById(toggle)?.addEventListener('change', () => syncFilterControls(ctx?.state), listenerOptions);
  });
  syncFilterControls(ctx?.state);

  const btnCancelTimelapse = document.getElementById('btn-cancel-timelapse');
  if (btnCancelTimelapse) {
    btnCancelTimelapse.disabled = false;
    btnCancelTimelapse.addEventListener('click', async () => {
      if (!isCurrentScope(ctx?.state?.activeTerrarium)) return;
      const currentActiveTerrarium = ctx?.state?.activeTerrarium;
      const renderId = ctx?.state?.timelapseRenderId;
      const confirmed = await services.showConfirmDialog({
        title: 'Cancel generation?', scrollable: true, reviewLabel: 'Video cancellation',
        message: `Cancel timelapse generation for ${services.getTerrariumName()}? The partial video will be discarded.`,
        confirmLabel: 'Cancel generation',
        cancelLabel: 'Keep generating',
        variant: 'danger',
        icon: '⏹️'
      });
      if (!confirmed || !isCurrentScope(currentActiveTerrarium) || renderId !== ctx?.state?.timelapseRenderId) return;
      clearTimelapseStorageRecovery(ctx?.state || defaultAppState);
      // Supersede a delayed start response so cancellation cannot produce a later success toast.
      ++renderRequest;
      if (ctx?.state) ctx.state.timelapseRenderRevision = (ctx.state.timelapseRenderRevision || 0) + 1;
      try {
        btnCancelTimelapse.disabled = true;
        const res = await fetch(services.apiPathForTerrarium('/api/timelapse/cancel', currentActiveTerrarium), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ renderId })
        });
        const data = await res.json();
        if (!isCurrentScope(currentActiveTerrarium)) return;
        if (res.ok) {
          services.showToast(data.message || 'Cancellation requested. Checking progress…', 'info');
          if (typeof services.checkRenderStatus === 'function') {
            await services.checkRenderStatus();
          }
        } else {
          services.showToast(data.message || 'Failed to cancel timelapse.', 'error');
          await services.checkRenderStatus();
        }
      } catch (err) {
        if (!isCurrentScope(currentActiveTerrarium)) return;
        console.error('Failed to cancel timelapse:', err);
        services.showToast('Error cancelling timelapse.', 'error');
        await services.checkRenderStatus();
      } finally {
        // Release this button even when the response belongs to an old enclosure/binding.
        if (!isCurrentScope(currentActiveTerrarium) || !ctx?.state?.timelapseFinishing) btnCancelTimelapse.disabled = false;
      }
    }, listenerOptions);
  }

  const btnReloadTimelapse = document.getElementById('btn-reload-timelapse');
  if (btnReloadTimelapse) {
    btnReloadTimelapse.addEventListener('click', () => {
      services.reloadTimelapsePlayer();
      services.showToast('Timelapse player reloaded.', 'info');
    }, listenerOptions);
  }

  const timelapsePlayer = document.getElementById('timelapse-player');
  function syncSpeed() {
    document.querySelectorAll('.timelapse-speed-btn').forEach(btn => {
      const pressed = Number(btn.dataset.speed) === timelapsePlayer?.playbackRate;
      btn.classList.toggle('active', pressed);
      btn.setAttribute('aria-pressed', String(pressed));
    });
  }
  document.querySelectorAll('.timelapse-speed-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const speed = Number(btn.dataset.speed || 1);
      const player = document.getElementById('timelapse-player');
      if (player && Number.isFinite(speed) && speed > 0) {
        player.playbackRate = speed;
      }
      syncSpeed();
    }, listenerOptions);
  });

  if (timelapsePlayer) {
    syncSpeed();
    timelapsePlayer.addEventListener('ratechange', syncSpeed, listenerOptions);
    timelapsePlayer.addEventListener('loadedmetadata', syncSpeed, listenerOptions);
    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', () => { pageTearingDown = true; clearTimelapseStorageRecovery(ctx?.state || defaultAppState); }, listenerOptions);
      window.addEventListener('pageshow', () => { pageTearingDown = false; }, listenerOptions);
    }
    timelapsePlayer.addEventListener('error', () => {
      const errorCode = timelapsePlayer.error?.code;
      if (pageTearingDown || errorCode === MEDIA_ERR_ABORTED) return;
      const message = errorCode
        ? `Video playback failed in this browser (media error ${errorCode}). Try Open or Download.`
        : 'Video playback failed in this browser. Try Open or Download.';
      const renderStatusEl = document.getElementById('timelapse-render-status');
      if (renderStatusEl) {
        renderStatusEl.hidden = false;
        renderStatusEl.style.color = 'var(--accent-danger)';
        renderStatusEl.textContent = message;
      }
      services.showToast(message, 'error');
    }, listenerOptions);
  }
}
