/* v8 ignore start -- Timelapse render-status DOM orchestration extracted from public/app.js; covered by smoke and app integration tests. */
import { appState as defaultAppState } from '../../app-state.js';
import { syncFilterControls, setTimelapseControlsLocked, syncTimelapseFfmpegLink } from './timelapse-controls.js';
import { setTimelapsePlayerVisible, updateTimelapsePlayer } from './timelapse-player.js';
import { buildTimelapseQualityText } from './timelapse.js';
import { requirePorts } from '../../core/ports.js';
import { formatTimelapseStabilization, syncTimelapseStabilizationPreference } from './timelapse-stabilization-controls.js';
import { clearTimelapseStorageRecovery, showTimelapseStorageRecovery } from './timelapse-storage-recovery.js';
import { syncTimelapseQualityCache } from './timelapse-quality-cache.js';

const REQUIRED_PORTS = [
  'apiPathForTerrarium',
  'getActiveTerrarium',
  'getTerrariumName',
  'showToast',
  'showConfirmDialog'
];

let featureCtx = null;
let featurePorts = null;
let btnGenerateTimelapse = null;
let timelapseDownscaleHd = null;
let timelapseCrossfade = null;
let timelapseRenderStatus = null;
let timelapseProgressContainer = null;
let timelapseProgressPct = null;
let timelapseProgressDesc = null;
let timelapseProgressFill = null;
let timelapseProgressElapsed = null;
let timelapseVideoSelect = null;
let btnDeleteTimelapse = null;
let attachedDeleteBtn = null;
let attachedVideoSelect = null;
let attachedTroubleshootBtn = null;
let currentBinding = null;

function formatElapsed(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '0s elapsed';
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s elapsed`;
  const m = Math.floor(s / 60);
  return `${m}m ${s % 60}s elapsed`;
}

function state() {
  return featureCtx?.state || defaultAppState;
}

export function init(ctx, ports, { signal } = {}) {
  const services = requirePorts('render-status', ports, REQUIRED_PORTS);
  if (signal?.aborted) return ctx;
  if (currentBinding) clearTimelapseStorageRecovery(currentBinding.ctx?.state || defaultAppState);
  featureCtx = ctx;
  featurePorts = services;
  const binding = { ctx, services, signal, request: 0, terrarium: null };
  currentBinding = binding;

  if (signal) {
    signal.addEventListener('abort', () => {
      if (currentBinding !== binding) return;
      currentBinding = null;
      clearTimelapseStorageRecovery(ctx?.state || defaultAppState);
      clearTimelapseRenderBlock(ctx?.state || defaultAppState);
      setTimelapseControlsLocked(false, ctx?.state);
      attachedDeleteBtn = null;
      attachedVideoSelect = null;
      attachedTroubleshootBtn = null;
      const tRow = document.getElementById('timelapse-troubleshoot-action');
      if (tRow) tRow.hidden = true;
    }, { once: true });
  }

  btnGenerateTimelapse = document.getElementById('btn-generate-timelapse');
  timelapseDownscaleHd = document.getElementById('timelapse-downscale-hd');
  timelapseCrossfade = document.getElementById('timelapse-crossfade');
  timelapseRenderStatus = document.getElementById('timelapse-render-status');
  timelapseProgressContainer = document.getElementById('timelapse-progress-container');
  timelapseProgressPct = document.getElementById('timelapse-progress-pct');
  timelapseProgressDesc = document.getElementById('timelapse-progress-desc');
  timelapseProgressFill = document.getElementById('timelapse-progress-fill');
  timelapseProgressElapsed = document.getElementById('timelapse-progress-elapsed');
  timelapseVideoSelect = document.getElementById('timelapse-video-select');
  btnDeleteTimelapse = document.getElementById('btn-delete-timelapse');

  const listenerOptions = signal ? { signal } : undefined;

  if (btnDeleteTimelapse && btnDeleteTimelapse !== attachedDeleteBtn) {
    btnDeleteTimelapse.addEventListener('click', async () => {
      const filename = timelapseVideoSelect?.value;
      if (!filename) {
        featurePorts.showToast('Select a specific video from the list to delete.', 'info');
        return;
      }
      const confirmed = await featurePorts.showConfirmDialog({
        title: 'Delete video?',
        message: `Delete generated video ${filename}? Original photos will not be affected.`,
        confirmLabel: 'Delete video',
        cancelLabel: 'Cancel',
        variant: 'danger',
        icon: '🗑️'
      });
      if (!confirmed) return;
      try {
        const appState = state();
        const res = await fetch(featurePorts.apiPathForTerrarium(`/api/timelapse/videos/${encodeURIComponent(filename)}`, appState.activeTerrarium), {
          method: 'DELETE'
        });
        const data = await res.json();
        if (res.ok) {
          featurePorts.showToast('Timelapse video deleted.', 'info');
          await checkRenderStatus();
        } else {
          featurePorts.showToast(data.error || 'Failed to delete video.', 'error');
        }
      } catch (_) {
        featurePorts.showToast('Error deleting timelapse video.', 'error');
      }
    }, listenerOptions);
    attachedDeleteBtn = btnDeleteTimelapse;
  }

  if (timelapseVideoSelect && timelapseVideoSelect !== attachedVideoSelect) {
    timelapseVideoSelect.addEventListener('change', () => {
      clearTimelapseStorageRecovery(state());
      const selectedOption = timelapseVideoSelect.selectedOptions?.[0];
      const selectedFilename = timelapseVideoSelect.value;
      const appState = state();
      if (!selectedFilename) {
        setTimelapsePlayerVisible(false);
        checkRenderStatus();
        return;
      }
      const rawUrl = selectedOption?.dataset?.videoUrl;
      const videoUrl = rawUrl || featurePorts.apiPathForTerrarium(`/timelapse_${selectedFilename.replace(/^timelapse_?/, '')}`, appState.activeTerrarium);
      updateTimelapsePlayer(videoUrl, null);
      const title = document.getElementById('timelapse-player-title');
      if (title) title.textContent = 'Saved Timelapse';
      const meta = document.getElementById('timelapse-player-meta');
      if (meta) meta.textContent = 'Saved video · generation details unavailable.';
      if (timelapseRenderStatus) {
        timelapseRenderStatus.textContent = '';
        timelapseRenderStatus.hidden = true;
      }
      const linkDownload = document.getElementById('link-download-timelapse');
      if (linkDownload) {
        linkDownload.download = selectedFilename;
      }
    }, listenerOptions);
    attachedVideoSelect = timelapseVideoSelect;
  }

  const btnTroubleshoot = document.getElementById('btn-timelapse-troubleshoot');
  if (btnTroubleshoot && btnTroubleshoot !== attachedTroubleshootBtn) {
    btnTroubleshoot.addEventListener('click', () => {
      void featureCtx?.actions?.openDiagnosticTroubleshooter?.({
        subsystem: 'timelapse',
        terrariumId: state().activeTerrarium || null,
        triggerCode: btnTroubleshoot.dataset.triggerCode || null,
        sourceLabel: 'Timelapse error'
      });
    }, listenerOptions);
    attachedTroubleshootBtn = btnTroubleshoot;
  }

  return ctx;
}

function statusScopeIsCurrent(binding, request, terrarium, revision) {
  return currentBinding === binding && !binding.signal?.aborted
    && binding.request === request && binding.ctx.state.activeTerrarium === terrarium
    && (binding.ctx.state.timelapseRenderRevision || 0) === revision;
}

async function fetchSavedVideos(renderStatusTerrarium, binding, request, revision) {
  const select = document.getElementById('timelapse-video-select');
  if (!select) return;
  try {
    const res = await fetch(binding.services.apiPathForTerrarium('/api/timelapse/videos', renderStatusTerrarium));
    if (!res.ok) return;
    const data = await res.json();
    if (!statusScopeIsCurrent(binding, request, renderStatusTerrarium, revision)) return;
    const currentVal = select.value;
    select.innerHTML = '<option value="">Latest timelapse</option>';
    for (const v of (data.videos || [])) {
      const opt = document.createElement('option');
      opt.value = v.filename;
      opt.dataset.videoUrl = v.videoUrl || '';
      const dateLabel = v.filename.replace(/^timelapse_?/, '').replace(/\.mp4$/, '') || 'Default';
      const sizeMB = (v.size / (1024 * 1024)).toFixed(1);
      opt.textContent = `${dateLabel} (${sizeMB} MB)`;
      select.appendChild(opt);
    }
    if (currentVal && [...select.options].some(o => o.value === currentVal)) {
      select.value = currentVal;
    }
  } catch (_) {}
}

function updateRenderingProgressUI(statusData, appState) {
  appState.timelapseRendering = true;
  setTimelapseControlsLocked(true, appState);
  if (btnGenerateTimelapse) {
    btnGenerateTimelapse.disabled = true;
    btnGenerateTimelapse.innerHTML = '<span class="icon ph ph-film-slate" aria-hidden="true"></span> Rendering Video...';
  }
  setTimelapsePlayerVisible(false);

  if (timelapseProgressContainer) {
    timelapseProgressContainer.hidden = false;
    const pct = typeof statusData.pct === 'number' ? Math.min(100, Math.max(0, statusData.pct)) : 10;
    if (timelapseProgressPct) timelapseProgressPct.textContent = `${pct}%`;
    if (timelapseProgressFill) {
      timelapseProgressFill.style.width = `${pct}%`;
      timelapseProgressFill.parentElement?.setAttribute('aria-valuenow', String(pct));
    }
    if (timelapseProgressDesc) {
      timelapseProgressDesc.textContent = statusData.action || (statusData.phase === 'preparing' ? 'Preparing camera frames…' : 'Encoding video with FFmpeg…');
    }
    if (timelapseProgressElapsed && statusData.elapsedMs != null) {
      timelapseProgressElapsed.textContent = formatElapsed(statusData.elapsedMs);
    }
  }

  if (timelapseRenderStatus) {
    if (!timelapseProgressContainer) {
      timelapseRenderStatus.hidden = false;
      timelapseRenderStatus.style.color = 'var(--text-secondary)';
      timelapseRenderStatus.textContent = statusData.action || (statusData.phase === 'preparing' ? 'Preparing camera frames…' : 'Encoding video with FFmpeg…');
    } else {
      timelapseRenderStatus.textContent = '';
      timelapseRenderStatus.hidden = true;
    }
  }
  const tRow = document.getElementById('timelapse-troubleshoot-action');
  if (tRow) tRow.hidden = true;
  if (!appState.checkRenderInterval) {
    appState.checkRenderInterval = setInterval(checkRenderStatus, 2000);
  }
}

function clearTimelapseRenderBlock(appState) {
  // The unload guard and the 2s poll must never outlive our ability to confirm a render. Every
  // path that is not an actively-rendering status releases both.
  appState.timelapseRendering = false;
  if (appState.checkRenderInterval) {
    clearInterval(appState.checkRenderInterval);
    appState.checkRenderInterval = null;
  }
}

function stabilizationResultText(statusData) {
  const result = statusData.stabilization;
  if (statusData.status === 'error' || ['cancelled', 'canceled'].includes(statusData.status)
    || (statusData.status === 'idle' && statusData.action === 'Generation cancelled.')) return '';
  if (statusData.status === 'rendering' && !['pending', 'off'].includes(result?.status)) return '';
  if (statusData.status !== 'rendering' && result?.status === 'pending') return '';
  return formatTimelapseStabilization(result);
}

function isUnpublishedResult(statusData) {
  return ['error', 'rendering', 'cancelled', 'canceled'].includes(statusData.status)
    || statusData.action === 'Generation cancelled.';
}

function updateIdleOrErrorUI(statusData, appState, renderStatusTerrarium, binding, request, revision) {
  clearTimelapseRenderBlock(appState);
  setTimelapseControlsLocked(false, appState);
  if (timelapseProgressContainer) {
    timelapseProgressContainer.hidden = true;
  }
  if (btnGenerateTimelapse) {
    btnGenerateTimelapse.disabled = false;
    btnGenerateTimelapse.innerHTML = '<span class="icon ph ph-film-slate" aria-hidden="true"></span> Generate Timelapse Video';
  }
  if (timelapseRenderStatus) {
    if (statusData.status === 'error') {
      timelapseRenderStatus.hidden = false;
      timelapseRenderStatus.style.color = statusData.storage ? 'var(--accent-warning)' : 'var(--accent-danger)';
      timelapseRenderStatus.textContent = statusData.storage
        ? showTimelapseStorageRecovery(statusData.storage, appState) || 'Timelapse generation stopped. Choose Generate to check server space again.'
        : `Error: ${statusData.error}`;
    } else if (['cancelled', 'canceled'].includes(statusData.status) || statusData.action === 'Generation cancelled.') {
      timelapseRenderStatus.hidden = false;
      timelapseRenderStatus.textContent = 'Generation cancelled. Any previous video is unchanged.';
    } else {
      timelapseRenderStatus.hidden = true;
      timelapseRenderStatus.textContent = '';
    }
  }

  const tRow = document.getElementById('timelapse-troubleshoot-action');
  const tBtn = document.getElementById('btn-timelapse-troubleshoot');
  if (tRow) {
    if (statusData.status === 'error') {
      if (tBtn) {
        tBtn.dataset.triggerCode = statusData.errorCode
          || (statusData.storage?.reason === 'cleanup_pending' ? 'TIMELAPSE_CLEANUP_PENDING'
            : statusData.storage ? 'TIMELAPSE_STAGING_SPACE' : 'TIMELAPSE_RENDER_FAILED');
      }
      tRow.hidden = false;
    } else {
      tRow.hidden = true;
    }
  }
  if (statusData.videoExists) {
    const videoUrl = statusData.videoUrl;
    if (!timelapseVideoSelect?.value) {
      updateTimelapsePlayer(videoUrl, statusData.videoStats, statusData.downscaleHd, statusData.posterUrl,
        isUnpublishedResult(statusData) ? null : statusData.coverage,
        isUnpublishedResult(statusData) ? null : statusData.quality);
    }
    if (statusData.videoStats) {
      const mtime = new Date(statusData.videoStats.mtime).toLocaleDateString();
      const sizeMB = (statusData.videoStats.size / (1024 * 1024)).toFixed(1);
      if (timelapseRenderStatus && !isUnpublishedResult(statusData) && !timelapseVideoSelect?.value) {
        timelapseRenderStatus.hidden = false;
        timelapseRenderStatus.style.color = 'var(--text-secondary)';
        timelapseRenderStatus.textContent = `Last generated: ${mtime} (${sizeMB} MB)`;
      }
    }
    fetchSavedVideos(renderStatusTerrarium, binding, request, revision);
  } else {
    setTimelapsePlayerVisible(false);
  }
}

export async function checkRenderStatus() {
  const binding = currentBinding;
  if (!binding || binding.signal?.aborted) return;
  const appState = binding.ctx?.state || defaultAppState;
  syncTimelapseQualityCache(appState);
  if (!appState.terrariumsRegistry?.length) return;
  const request = ++binding.request;
  const revision = appState.timelapseRenderRevision || 0;
  syncTimelapseStabilizationPreference(appState);
  const renderStatusTerrarium = appState.activeTerrarium;
  if (binding.terrarium !== renderStatusTerrarium) {
    if (binding.terrarium !== null) clearTimelapseStorageRecovery(appState, { retire: false });
    binding.terrarium = renderStatusTerrarium;
    syncTimelapseFfmpegLink(binding.services, appState);
    setTimelapsePlayerVisible(false);
    if (timelapseVideoSelect) timelapseVideoSelect.innerHTML = '<option value="">Latest timelapse</option>';
    if (timelapseRenderStatus) {
      timelapseRenderStatus.hidden = false;
      timelapseRenderStatus.textContent = 'Loading timelapse status…';
    }
    if (timelapseProgressContainer) timelapseProgressContainer.hidden = true;
  }
  const renderStatusTerrariumEntry = binding.services.getActiveTerrarium();
  if (renderStatusTerrariumEntry?.has_camera === false && !renderStatusTerrariumEntry?.camera_prefix) {
    clearTimelapseStorageRecovery(appState);
    clearTimelapseRenderBlock(appState);
    setTimelapseControlsLocked(false, appState);
    if (btnGenerateTimelapse) {
      btnGenerateTimelapse.disabled = true;
      btnGenerateTimelapse.innerHTML = '<span class="icon ph ph-film-slate" aria-hidden="true"></span> Generate Timelapse Video';
    }
    setTimelapsePlayerVisible(false);
    if (timelapseRenderStatus) {
      timelapseRenderStatus.hidden = false;
      timelapseRenderStatus.style.color = 'var(--text-secondary)';
      timelapseRenderStatus.textContent = `Camera not configured for ${featurePorts.getTerrariumName()} yet.`;
    }
    return;
  }
  try {
    const res = await fetch(binding.services.apiPathForTerrarium('/api/timelapse/render-status', renderStatusTerrarium));
    if (!res.ok) throw new Error('Render status could not be loaded.');
    const statusData = await res.json();
    if (!statusScopeIsCurrent(binding, request, renderStatusTerrarium, revision)) return;
    const currentT = binding.services.getActiveTerrarium();
    if (currentT?.has_camera === false && !currentT?.camera_prefix) return;

    if (statusData.status !== 'error' || !statusData.storage) clearTimelapseStorageRecovery(appState, { retire: statusData.status !== 'rendering' });
    // A previous attempt's settings must not overwrite next-render drafts or recovery choices.
    const hydrateControls = statusData.status !== 'error' && appState.timelapseEditedScope !== renderStatusTerrarium;
    if (timelapseDownscaleHd && hydrateControls) {
      timelapseDownscaleHd.checked = Boolean(statusData.downscaleHd);
    }
    const filterSwitches = [
      ['timelapse-dark-enabled', 'darkEnabled'],
      ['timelapse-blur-enabled', 'blurEnabled'],
      ['timelapse-condensation-enabled', 'fogEnabled']
    ];
    for (const [id, key] of filterSwitches) {
      const el = document.getElementById(id);
      if (el && hydrateControls && statusData[key] !== undefined && statusData.mode !== 'daily-best') {
        el.checked = Boolean(statusData[key]);
      }
    }
    // Always resync: this both applies the switches above and guarantees the block stays hidden
    // in Daily Best even while a render status poll is in flight.
    syncFilterControls(appState);
    if (timelapseCrossfade && hydrateControls && statusData.crossfade !== undefined) {
      timelapseCrossfade.checked = Boolean(statusData.crossfade);
    }
    syncTimelapseFfmpegLink(binding.services, appState);

    if (statusData.status === 'rendering') {
      setTimelapseControlsLocked(true, appState);
      updateRenderingProgressUI(statusData, appState);
    } else {
      setTimelapseControlsLocked(false, appState);
      updateIdleOrErrorUI(statusData, appState, renderStatusTerrarium, binding, request, revision);
    }
    const showingSavedVideo = Boolean(timelapseVideoSelect?.value);
    const coverageInPlayer = statusData.videoExists && statusData.coverage && document.getElementById('timelapse-source-coverage');
    if (timelapseRenderStatus && statusData.quality && !showingSavedVideo
      && (statusData.status === 'rendering' || (!statusData.videoExists && !isUnpublishedResult(statusData))
        || (!coverageInPlayer && statusData.coverage && !isUnpublishedResult(statusData)))) {
      timelapseRenderStatus.hidden = false;
      if (statusData.status !== 'error') timelapseRenderStatus.style.color = 'var(--text-secondary)';
      const qualityText = `${statusData.status === 'rendering' ? 'Current render' : 'Last selection'} · ${buildTimelapseQualityText(statusData.quality)}`;
      timelapseRenderStatus.textContent = timelapseRenderStatus.textContent
        ? `${timelapseRenderStatus.textContent} · ${qualityText}`
        : qualityText;
    }
    // The next-render preference is never set from a previous render's result or enabled field.
    const stabilizationText = showingSavedVideo ? '' : stabilizationResultText(statusData);
    if (timelapseRenderStatus && stabilizationText) {
      timelapseRenderStatus.hidden = false;
      timelapseRenderStatus.style.color = 'var(--text-secondary)';
      timelapseRenderStatus.textContent = [timelapseRenderStatus.textContent, stabilizationText].filter(Boolean).join(' · ');
    }
  } catch (err) {
    // Fail open. A render status we cannot confirm must never pin the unload guard or keep a
    // request in flight forever; the render continues server-side and re-syncs on next visit.
    if (!statusScopeIsCurrent(binding, request, renderStatusTerrarium, revision)) return;
    clearTimelapseStorageRecovery(appState);
    setTimelapsePlayerVisible(false);
    clearTimelapseRenderBlock(appState);
    setTimelapseControlsLocked(false, appState);
    if (btnGenerateTimelapse) {
      const currentT = binding.services.getActiveTerrarium();
      btnGenerateTimelapse.disabled = currentT?.has_camera === false && !currentT?.camera_prefix;
      btnGenerateTimelapse.innerHTML = '<span class="icon ph ph-film-slate" aria-hidden="true"></span> Generate Timelapse Video';
    }
    if (timelapseProgressContainer) timelapseProgressContainer.hidden = true;
    if (timelapseRenderStatus) {
      timelapseRenderStatus.hidden = false;
      timelapseRenderStatus.textContent = 'Render status unavailable. Reopen Timelapse & Capture to retry.';
    }
    console.error('Error checking render status:', err);
  }
}
