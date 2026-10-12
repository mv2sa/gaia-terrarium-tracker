import { appState as defaultAppState } from '../../app-state.js';
import { requirePorts } from '../../core/ports.js';
import { registerUnloadGuard } from '../../core/unload-guard.js';
import { bindTimelapseStabilizationPreference, syncTimelapseStabilizationPreference } from './timelapse-stabilization-controls.js';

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

let currentUnloadGuard = null;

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

  const guardFn = () => isCurrentBinding && Boolean(ctx?.state?.timelapseRendering);
  currentUnloadGuard = guardFn;
  registerUnloadGuard('timelapse-render', guardFn);
  const isCurrentScope = terrarium => isCurrentBinding && currentUnloadGuard === guardFn
    && ctx?.state?.activeTerrarium === terrarium;

  if (signal) {
    signal.addEventListener('abort', () => {
      isCurrentBinding = false;
      pageTearingDown = false;
      if (ctx?.state) ctx.state.timelapseControlsLocked = false;
      if (currentUnloadGuard === guardFn) {
        setTimelapseControlsLocked(false, ctx?.state);
        currentUnloadGuard = null;
        registerUnloadGuard('timelapse-render', () => false);
      }
    }, { once: true });
  }

  const btnGenerateTimelapse = document.getElementById('btn-generate-timelapse');
  if (btnGenerateTimelapse) {
    btnGenerateTimelapse.addEventListener('click', async () => {
      syncTimelapseStabilizationPreference(ctx?.state);
      const currentT = services.getActiveTerrarium();
      if (currentT?.has_camera === false && !currentT?.camera_prefix) {
        services.showToast(`Camera not configured for ${services.getTerrariumName()} yet.`, 'error');
        btnGenerateTimelapse.disabled = true;
        btnGenerateTimelapse.innerHTML = '🎬 Generate Timelapse Video';
        return;
      }
      const startDate = document.getElementById('timelapse-start-date')?.value || '';
      const endDate = document.getElementById('timelapse-end-date')?.value || '';
      const startTime = document.getElementById('timelapse-start-time')?.value || '';
      const endTime = document.getElementById('timelapse-end-time')?.value || '';
      if (startDate && endDate && startDate > endDate) {
        services.showToast('Start date must be on or before the end date.', 'error');
        return;
      }
      if (startTime && endTime && startTime > endTime) {
        services.showToast('Start time must be on or before the end time.', 'error');
        return;
      }
      const currentActiveTerrarium = ctx?.state?.activeTerrarium;
      const request = ++renderRequest;
      if (ctx?.state) ctx.state.timelapseRenderRevision = (ctx.state.timelapseRenderRevision || 0) + 1;
      try {
        btnGenerateTimelapse.disabled = true;
        setTimelapseControlsLocked(true, ctx?.state);
        btnGenerateTimelapse.innerHTML = '🎬 Starting Render...';

        const renderStatusEl = document.getElementById('timelapse-render-status');
        if (renderStatusEl) {
          renderStatusEl.hidden = false;
          renderStatusEl.style.color = 'var(--text-secondary)';
          renderStatusEl.textContent = 'Contacting render server...';
        }

        const parseSlider = (id, def) => {
          const n = Number(document.getElementById(id)?.value);
          return Number.isFinite(n) ? n : def;
        };
        const filterEnabled = id => document.getElementById(id)?.checked !== false;

        const res = await fetch(services.apiPathForTerrarium('/api/timelapse/render', currentActiveTerrarium), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            mode: document.getElementById('timelapse-mode')?.value || 'daily-best',
            output: document.getElementById('timelapse-output')?.value,
            downscaleHd: Boolean(document.getElementById('timelapse-downscale-hd')?.checked),
            darkEnabled: filterEnabled('timelapse-dark-enabled'),
            blurEnabled: filterEnabled('timelapse-blur-enabled'),
            fogEnabled: filterEnabled('timelapse-condensation-enabled'),
            crossfade: Boolean(document.getElementById('timelapse-crossfade')?.checked),
            stabilize: document.getElementById('timelapse-stabilize')?.checked !== false,
            blurThreshold: parseSlider('timelapse-blur-threshold', 35),
            darkThreshold: parseSlider('timelapse-dark-threshold', 35),
            condensationThreshold: parseSlider('timelapse-condensation-threshold', 25),
            ...(startDate && { startDate }),
            ...(endDate && { endDate }),
            ...(startTime && { startTime }),
            ...(endTime && { endTime })
          })
        });
        const data = await res.json();
        if (!isCurrentScope(currentActiveTerrarium) || request !== renderRequest) return;

        if (res.ok) {
          services.showToast('Timelapse generation started!', 'info');
          services.checkRenderStatus();
        } else {
          services.showToast(data.message || 'Failed to start rendering', 'error');
          if (renderStatusEl) {
            renderStatusEl.hidden = false;
            renderStatusEl.style.color = 'var(--accent-danger)';
            renderStatusEl.textContent = data.message || 'Failed to start rendering';
          }
          btnGenerateTimelapse.disabled = false;
          setTimelapseControlsLocked(false, ctx?.state);
          btnGenerateTimelapse.innerHTML = '🎬 Generate Timelapse Video';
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
        btnGenerateTimelapse.innerHTML = '🎬 Generate Timelapse Video';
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
  const crossfadeToggle = document.getElementById('timelapse-crossfade');

  function updateFfmpegLink() {
    const linkFfmpeg = document.getElementById('link-ffmpeg-list');
    if (!linkFfmpeg) return;
    const mode = document.getElementById('timelapse-mode')?.value || 'daily-best';
    const xfadeEl = document.getElementById('timelapse-crossfade');
    const xfade = xfadeEl ? xfadeEl.checked : (mode === 'daily-best');
    const currentActiveTerrarium = ctx?.state?.activeTerrarium;
    linkFfmpeg.href = services.apiPathForTerrarium(
      `/api/timelapse-candidates/ffmpeg-list?mode=${encodeURIComponent(mode)}&crossfade=${xfade ? 'true' : 'false'}`,
      currentActiveTerrarium
    );
  }

  if (timelapseModeSelect) {
    timelapseModeSelect.addEventListener('change', () => {
      updateFfmpegLink();
      syncFilterControls(ctx?.state);
    }, listenerOptions);
  }

  if (crossfadeToggle) {
    crossfadeToggle.addEventListener('change', updateFfmpegLink, listenerOptions);
  }
  updateFfmpegLink();

  FILTER_CONTROLS.forEach(({ toggle }) => {
    document.getElementById(toggle)?.addEventListener('change', () => syncFilterControls(ctx?.state), listenerOptions);
  });
  syncFilterControls(ctx?.state);

  const btnCancelTimelapse = document.getElementById('btn-cancel-timelapse');
  if (btnCancelTimelapse) {
    btnCancelTimelapse.disabled = false;
    btnCancelTimelapse.addEventListener('click', async () => {
      const currentActiveTerrarium = ctx?.state?.activeTerrarium;
      const confirmed = await services.showConfirmDialog({
        title: 'Cancel generation?',
        message: 'Cancel timelapse generation? The partial video will be discarded.',
        confirmLabel: 'Cancel generation',
        cancelLabel: 'Keep generating',
        variant: 'danger',
        icon: '⏹️'
      });
      if (!confirmed || !isCurrentScope(currentActiveTerrarium)) return;
      // Supersede a delayed start response so cancellation cannot produce a later success toast.
      ++renderRequest;
      if (ctx?.state) ctx.state.timelapseRenderRevision = (ctx.state.timelapseRenderRevision || 0) + 1;
      try {
        btnCancelTimelapse.disabled = true;
        const res = await fetch(services.apiPathForTerrarium('/api/timelapse/cancel', currentActiveTerrarium), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' }
        });
        const data = await res.json();
        if (!isCurrentScope(currentActiveTerrarium)) return;
        if (res.ok) {
          services.showToast('Timelapse generation cancelled.', 'info');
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
        btnCancelTimelapse.disabled = false;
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

  document.querySelectorAll('.timelapse-speed-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const speed = Number(btn.dataset.speed || 1);
      const player = document.getElementById('timelapse-player');
      if (player && Number.isFinite(speed) && speed > 0) {
        player.playbackRate = speed;
      }
      document.querySelectorAll('.timelapse-speed-btn').forEach(speedBtn => {
        speedBtn.classList.toggle('active', speedBtn === btn);
      });
    }, listenerOptions);
  });

  const timelapsePlayer = document.getElementById('timelapse-player');
  if (timelapsePlayer) {
    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', () => { pageTearingDown = true; }, listenerOptions);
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
