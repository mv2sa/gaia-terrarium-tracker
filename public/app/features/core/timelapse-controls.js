import { appState as defaultAppState } from '../../app-state.js';
import { requirePorts } from '../../core/ports.js';
import { exposedLiveRegion, showScopedToast, showStatusToast } from '../../core/ui-primitives.js';
import { whenShellVisible } from '../../core/loading-splash.js';
import { registerUnloadGuard } from '../../core/unload-guard.js';
import { applyFieldValidity } from '../../core/form-validation.js';
import { captureRecordActor, recordWriteReady } from '../evidence/record-actor.js';
import { onSettingsSectionExit } from '../settings/state.js';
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
let cancelPendingFailure;
let playbackFailure;

function publishPlaybackFailure(player, message, toast) {
  const local = document.getElementById('timelapse-playback-status');
  if (local) local.hidden = false;
  const exposed = exposedLiveRegion(local);
  if (playbackFailure?.player === player && playbackFailure.source === player.src &&
      playbackFailure.local === local && playbackFailure.message === message &&
      playbackFailure.exposed === exposed && (!exposed || local.textContent === message)) return;
  playbackFailure?.dismiss?.();
  const failure = { player, source: player.src, local, message, exposed };
  playbackFailure = failure;
  if (exposed || local?.matches('[role="status"]')) {
    local.style.color = 'var(--accent-danger)';
    local.textContent = message;
    if (exposed) return;
  }
  // An unavailable live region must not swallow the failure. Own only this
  // fallback, so replacing the clip never removes an unrelated warning.
  const fallback = local?.matches('[role="status"]') ? 'Check video playback in Timelapse & Capture.' : message;
  const dismiss = showScopedToast(toast, fallback, 'error', () => playbackFailure === failure);
  if (typeof dismiss === 'function') failure.dismiss = dismiss;
}

// Keep playback mounted even when Generate is busy or the player is changing sources.
export function clearPlaybackStatus() {
  cancelPendingFailure?.();
  cancelPendingFailure = null;
  playbackFailure?.dismiss?.();
  playbackFailure = null;
  const status = document.getElementById('timelapse-playback-status');
  if (status) {
    status.textContent = '';
    status.hidden = false;
  }
}

function reportMediaError(toast, status, message, { warning = false, summary = message } = {}) {
  showStatusToast(toast, status, summary, 'error', () => {
    if (!status) return;
    status.hidden = false;
    status.style.color = warning ? 'var(--accent-warning)' : 'var(--accent-danger)';
    status.textContent = message;
  });
}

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

const RANGE_NOTICE = 'Check the highlighted range fields.';

function validateRange({ report = false, serverField, edited, blur = false } = {}) {
  let first;
  for (const unit of ['date', 'time']) {
    if (edited && !edited.endsWith(`-${unit}`)) continue;
    const start = document.getElementById(`timelapse-start-${unit}`);
    const end = document.getElementById(`timelapse-end-${unit}`);
    const reversed = serverField === (unit === 'date' ? 'dateOrder' : 'minuteOrder') ||
      (start?.value && end?.value && start.value > end.value);
    for (const field of [start, end]) {
      if (!field) continue;
      const key = `${field === start ? 'start' : 'end'}${unit === 'date' ? 'Date' : 'Time'}`;
      const invalid = serverField === key || field.validity?.badInput || (unit === 'date' && field.value && !/^\d{4}-\d{2}-\d{2}$/.test(field.value));
      const message = invalid ? `Enter a valid ${unit}.` : reversed && field === start ? `Start ${unit} must be on or before the end ${unit}.` : '';
      if (report || blur || field.hasAttribute('aria-invalid')) applyFieldValidity(field, message);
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

export function canCancelRender(state) {
  return typeof state?.timelapseRenderId === 'string' && Boolean(state.timelapseRenderId.trim()) &&
    !state.timelapseFinishing && state.timelapseCancelling !== state.timelapseRenderId;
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
  let cancelReview;
  const retireCancel = () => cancelReview?.abort();
  onSettingsSectionExit('timelapse-settings-section', retireCancel, signal);

  const listenerOptions = signal ? { signal } : undefined;
  bindTimelapseStabilizationPreference(ctx?.state, { signal });
  bindTimelapseQualityCache(ctx?.state || defaultAppState, services, { signal, ctx });

  const guardFn = () => isCurrentBinding && Boolean(ctx?.state?.timelapseRendering);
  currentUnloadGuard = guardFn;
  registerUnloadGuard('timelapse-render', guardFn);
  const isCurrentScope = terrarium => isCurrentBinding && currentUnloadGuard === guardFn
    && ctx?.state?.activeTerrarium === terrarium;

  initTimelapseStorageRecovery(ctx?.state || defaultAppState);

  if (signal) {
    signal.addEventListener('abort', () => {
      isCurrentBinding = false;
      retireCancel();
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
        services.showToast(RANGE_NOTICE, 'error');
        return;
      }
      const selection = selectionOptions();
      const sameActor = captureRecordActor(ctx);
      if (!sameActor() || !recordWriteReady(ctx)) return;
      clearTimelapseStorageRecovery(ctx.state, { retire: false });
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
        if (!sameActor() || !isCurrentScope(currentActiveTerrarium) || request !== renderRequest) return;

        if (res.ok) {
          clearPlaybackStatus();
          setTimelapsePlayerVisible(false);
          const videoSelect = document.getElementById('timelapse-video-select');
          if (videoSelect) videoSelect.value = '';
          commitDraft();
          services.showToast('Timelapse generation started!', 'info');
          services.checkRenderStatus();
        } else {
          const rangeInvalid = data.code === 'TIMELAPSE_RANGE_INVALID';
          btnGenerateTimelapse.disabled = false;
          setTimelapseControlsLocked(false, ctx?.state);
          const fieldError = rangeInvalid && validateRange({ report: true, serverField: data.field });
          const message = fieldError ? RANGE_NOTICE : data.storage
            ? showTimelapseStorageRecovery(data.storage, ctx?.state || defaultAppState) || 'Timelapse storage could not be assessed. Ask the server operator to check storage.'
            : data.message || 'Failed to start rendering';
          reportMediaError(services.showToast, renderStatusEl, message, { warning: data.storage });
          if (data.code === 'TIMELAPSE_BUSY') services.checkRenderStatus();
          btnGenerateTimelapse.innerHTML = '<span class="icon ph ph-film-slate" aria-hidden="true"></span> Generate Timelapse Video';
        }
      } catch (err) {
        if (!sameActor() || !isCurrentScope(currentActiveTerrarium) || request !== renderRequest) return;
        console.error('Failed to trigger render:', err);
        reportMediaError(services.showToast, document.getElementById('timelapse-render-status'),
          'Error starting timelapse render.', { summary: 'Error starting timelapse render' });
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
    const rangeField = id.endsWith('-date') || id.endsWith('-time');
    const handleEdit = () => {
      if (!isCurrentScope(ctx?.state?.activeTerrarium)) return;
      clearTimelapseStorageRecovery(ctx?.state || defaultAppState, { keepCleanup: true });
      if (ctx?.state) {
        ctx.state.timelapseEditedScope = ctx.state.activeTerrarium;
        ctx.state.timelapseInputRevision = (ctx.state.timelapseInputRevision || 0) + 1;
      }
      if (rangeField) validateRange({ edited: id });
      updateFfmpegLink();
    };
    el?.addEventListener('input', handleEdit, listenerOptions);
    el?.addEventListener('change', handleEdit, listenerOptions);
    if (rangeField) el?.addEventListener('blur', () => validateRange({ edited: id, blur: true }), listenerOptions);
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
    btnCancelTimelapse.disabled = !canCancelRender(ctx?.state);
    btnCancelTimelapse.addEventListener('click', async () => {
      if (!isCurrentScope(ctx?.state?.activeTerrarium) || !canCancelRender(ctx?.state) || cancelReview) return;
      const currentActiveTerrarium = ctx?.state?.activeTerrarium;
      const renderId = ctx?.state?.timelapseRenderId;
      const sameActor = captureRecordActor(ctx);
      const review = new AbortController();
      cancelReview = review;
      const current = () => !review.signal.aborted && sameActor() && isCurrentScope(currentActiveTerrarium) && renderId === ctx.state.timelapseRenderId;
      let confirmed;
      try {
        confirmed = await services.showConfirmDialog({
          title: 'Cancel generation?', scrollable: true, actionReview: true, reviewLabel: 'Video cancellation', signal: review.signal,
          message: `Cancel timelapse generation for ${services.getTerrariumName()}? The partial video will be discarded.`,
          confirmLabel: 'Cancel generation', cancelLabel: 'Keep generating', variant: 'danger', icon: '⏹️'
        });
      } catch { return; }
      finally { cancelReview = null; }
      if (!confirmed || !current() || !canCancelRender(ctx.state) || !recordWriteReady(ctx)) return;
      clearTimelapseStorageRecovery(ctx.state, { retire: false });
      // Supersede a delayed start response so cancellation cannot produce a later success toast.
      ++renderRequest;
      if (ctx?.state) ctx.state.timelapseRenderRevision = (ctx.state.timelapseRenderRevision || 0) + 1;
      try {
        ctx.state.timelapseCancelling = renderId;
        btnCancelTimelapse.disabled = true;
        const res = await fetch(services.apiPathForTerrarium('/api/timelapse/cancel', currentActiveTerrarium), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ renderId })
        });
        const data = await res.json();
        if (!current()) return;
        if (res.ok) services.showToast(data.message || 'Cancellation requested. Checking progress…', 'info');
        else services.showToast(data.message || 'Failed to cancel timelapse.', 'error');
        await services.checkRenderStatus();
      } catch (err) {
        if (!current()) return;
        console.error('Failed to cancel timelapse:', err);
        services.showToast('Error cancelling timelapse.', 'error');
        await services.checkRenderStatus();
      } finally {
        if (ctx.state.timelapseCancelling === renderId) ctx.state.timelapseCancelling = null;
        if (isCurrentBinding && currentUnloadGuard === guardFn) btnCancelTimelapse.disabled = !canCancelRender(ctx.state);
      }
    }, listenerOptions);
  }

  const btnReloadTimelapse = document.getElementById('btn-reload-timelapse');
  if (btnReloadTimelapse) {
    btnReloadTimelapse.addEventListener('click', () => {
      clearPlaybackStatus();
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
    timelapsePlayer.addEventListener('loadedmetadata', clearPlaybackStatus, listenerOptions);
    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', () => { pageTearingDown = true; retireCancel(); clearTimelapseStorageRecovery(ctx?.state || defaultAppState); }, listenerOptions);
      window.addEventListener('pageshow', () => { pageTearingDown = false; }, listenerOptions);
    }
    timelapsePlayer.addEventListener('error', () => {
      const errorCode = timelapsePlayer.error?.code;
      if (pageTearingDown || errorCode === MEDIA_ERR_ABORTED || !timelapsePlayer.getAttribute('src')) return;
      const detail = errorCode ? ` (media error ${errorCode})` : '';
      const message = `Video playback failed in this browser${detail}. Try Open or Download for this video.`;
      const source = timelapsePlayer.src;
      const terrarium = ctx.state.activeTerrarium;
      const sameActor = captureRecordActor(ctx);
      cancelPendingFailure?.();
      cancelPendingFailure = whenShellVisible(() => {
        cancelPendingFailure = null;
        if (pageTearingDown || !isCurrentScope(terrarium) || !sameActor() || source !== timelapsePlayer.src ||
            timelapsePlayer !== document.getElementById('timelapse-player')) return;
        publishPlaybackFailure(timelapsePlayer, message, services.showToast);
      });
    }, listenerOptions);
  }
}
