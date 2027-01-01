/* v8 ignore start -- Timelapse render-status DOM orchestration extracted from public/app.js; covered by smoke and app integration tests. */
import { appState as defaultAppState } from '../../app-state.js';
import { canCancelRender, clearPlaybackStatus, syncFilterControls, setTimelapseControlsLocked, syncTimelapseFfmpegLink } from './timelapse-controls.js';
import { captureRecordActor, recordWriteReady } from '../evidence/record-actor.js';
import { onSettingsSectionExit, registerSettingsInvalidationHook } from '../settings/state.js';
import { clearFieldValidity } from '../../core/form-validation.js';
import { releaseFieldDrafts } from '../../core/idle-return.js';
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

async function deleteSelectedVideo() {
  const binding = currentBinding;
  const selected = timelapseVideoSelect?.selectedOptions[0];
  const filename = selected?.value;
  const terrarium = state().activeTerrarium;
  if (!binding || binding.deleting || !terrarium || (binding.terrarium && binding.terrarium !== terrarium)) return;
  if (!filename) {
    featurePorts.showToast('Select a specific video from the list to delete.', 'info');
    return;
  }
  const review = new AbortController();
  const sameActor = captureRecordActor(binding.ctx);
  const version = selected.dataset.version;
  binding.deleting = review;
  const current = () => currentBinding === binding && !review.signal.aborted && sameActor() && state().activeTerrarium === terrarium;
  try {
    const confirmed = await binding.services.showConfirmDialog({
      title: 'Delete video?', scrollable: true, actionReview: true, reviewLabel: 'Video removal',
      message: `Delete ${filename} from ${binding.services.getTerrariumName()} (${terrarium})? Original photos stay unchanged.`,
      confirmLabel: 'Delete video', cancelLabel: 'Cancel', variant: 'danger', icon: '🗑️', signal: review.signal
    });
    if (!confirmed || !current() || timelapseVideoSelect.value !== filename
      || timelapseVideoSelect.selectedOptions[0]?.dataset.version !== version) return;
    if (!version) {
      binding.services.showToast('Could not verify this video. Refresh the list before deleting.', 'error');
      return;
    }
    if (!recordWriteReady(binding.ctx)) return;
    const res = await fetch(binding.services.apiPathForTerrarium(`/api/timelapse/videos/${encodeURIComponent(filename)}`, terrarium), {
      method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ version })
    });
    const data = await res.json();
    if (!current()) return;
    if (res.ok && data.deleted === true && data.filename === filename) {
      binding.services.showToast('Timelapse video deleted.', 'info');
    } else {
      binding.services.showToast(data.error || 'Deletion could not be verified. Check the video list.', 'error');
    }
    if (res.ok || [404, 409].includes(res.status)) {
      resetVideoSelection();
      await checkRenderStatus();
    }
  } catch {
    if (current()) {
      binding.services.showToast('Deletion could not be verified. Check the video list.', 'error');
      resetVideoSelection();
      await checkRenderStatus();
    }
  } finally {
    if (binding.deleting === review) binding.deleting = null;
  }
}

function retirePlayback() {
  clearPlaybackStatus();
  setTimelapsePlayerVisible(false);
}

function resetVideoSelection() {
  retirePlayback();
  if (timelapseVideoSelect) timelapseVideoSelect.innerHTML = '<option value="">Latest timelapse</option>';
}

export function init(ctx, ports, { signal } = {}) {
  const services = requirePorts('render-status', ports, REQUIRED_PORTS);
  if (signal?.aborted) return ctx;
  currentBinding?.deleting?.abort();
  if (currentBinding) clearTimelapseStorageRecovery(currentBinding.ctx?.state || defaultAppState);
  featureCtx = ctx;
  featurePorts = services;
  const binding = { ctx, services, signal, request: 0, terrarium: null };
  currentBinding = binding;
  registerSettingsInvalidationHook(retireRenderScope);
  const retireDeletion = () => binding.deleting?.abort();
  onSettingsSectionExit('timelapse-settings-section', retireDeletion, signal);
  ctx.deps?.window?.addEventListener('pagehide', retireDeletion, signal ? { signal } : undefined);

  if (signal) {
    signal.addEventListener('abort', () => {
      if (currentBinding !== binding) return;
      binding.deleting?.abort();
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
    btnDeleteTimelapse.addEventListener('click', deleteSelectedVideo, listenerOptions);
    attachedDeleteBtn = btnDeleteTimelapse;
  }

  if (timelapseVideoSelect && timelapseVideoSelect !== attachedVideoSelect) {
    timelapseVideoSelect.addEventListener('change', () => {
      clearTimelapseStorageRecovery(state(), { keepCleanup: true });
      const selectedOption = timelapseVideoSelect.selectedOptions?.[0];
      const selectedFilename = timelapseVideoSelect.value;
      const appState = state();
      if (!selectedFilename) {
        retirePlayback();
        checkRenderStatus();
        return;
      }
      const rawUrl = selectedOption?.dataset?.videoUrl;
      const videoUrl = rawUrl || featurePorts.apiPathForTerrarium(`/timelapse_${selectedFilename.replace(/^timelapse_?/, '')}`, appState.activeTerrarium);
      clearPlaybackStatus();
      if (timelapseRenderStatus && document.getElementById('timelapse-storage-recovery')?.hidden !== false) {
        timelapseRenderStatus.textContent = '';
        timelapseRenderStatus.hidden = true;
      }
      updateTimelapsePlayer(videoUrl, null);
      const title = document.getElementById('timelapse-player-title');
      if (title) title.textContent = 'Saved Timelapse';
      const meta = document.getElementById('timelapse-player-meta');
      if (meta) meta.textContent = 'Saved video · generation details unavailable.';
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
  if (currentBinding !== binding || binding.signal?.aborted || binding.request !== request ||
      binding.ctx.state.activeTerrarium !== terrarium || (binding.ctx.state.timelapseRenderRevision || 0) !== revision) return false;
  if (binding.sameActor() && !binding.ctx.state.demoRecoveryRequired) return true;
  retireRenderScope();
  return false;
}

// The status and saved list can both report an unavailable enclosure. An
// ordinary service outage carries no such decision about the loaded clip.
async function rejectUnavailableVideoScope(res, binding, request, terrarium, revision) {
  const refused = res.status >= 400 && res.status < 500 && ![408, 429].includes(res.status);
  const registryLost = res.status === 503 && (await res.json().catch(() => null))?.code === 'REGISTRY_UNAVAILABLE';
  if ((refused || registryLost) && statusScopeIsCurrent(binding, request, terrarium, revision)) resetVideoSelection();
}

async function fetchSavedVideos(renderStatusTerrarium, binding, request, revision, verifyRestore) {
  const select = document.getElementById('timelapse-video-select');
  if (!select) return true;
  try {
    const res = await fetch(binding.services.apiPathForTerrarium('/api/timelapse/videos', renderStatusTerrarium));
    if (!res.ok) return await rejectUnavailableVideoScope(res, binding, request, renderStatusTerrarium, revision);
    const data = await res.json();
    if (verifyRestore && (res.redirected || !Array.isArray(data?.videos) || !data.videos.every(v => typeof v?.filename === 'string' && v.filename))) return false;
    if (!statusScopeIsCurrent(binding, request, renderStatusTerrarium, revision)) return;
    const previous = select.selectedOptions[0];
    const currentVal = select.value;
    select.innerHTML = '<option value="">Latest timelapse</option>';
    for (const v of (data.videos || [])) {
      const opt = document.createElement('option');
      opt.value = v.filename;
      opt.dataset.videoUrl = v.videoUrl || '';
      opt.dataset.version = v.version || '';
      const dateLabel = v.filename.replace(/^timelapse_?/, '').replace(/\.mp4$/, '') || 'Default';
      const sizeMB = (v.size / (1024 * 1024)).toFixed(1);
      opt.textContent = `${dateLabel} (${sizeMB} MB)`;
      select.appendChild(opt);
    }
    if (currentVal && [...select.options].some(o => o.value === currentVal && o.dataset.version === previous.dataset.version
      && o.dataset.videoUrl === previous.dataset.videoUrl)) {
      select.value = currentVal;
    } else if (currentVal) {
      binding.deleting?.abort();
      retirePlayback();
      void checkRenderStatus();
      return false;
    }
    return true;
  } catch (_) {}
}

function updateRenderingProgressUI(statusData, appState) {
  appState.timelapseRendering = true;
  appState.timelapseRenderId = statusData.renderId;
  appState.timelapseFinishing = ['cancelling', 'cleanup'].includes(statusData.phase);
  const cancel = document.getElementById('btn-cancel-timelapse');
  if (cancel) cancel.disabled = !canCancelRender(appState);
  const live = document.getElementById('timelapse-progress-phase');
  const phase = { preparing: 'Preparing camera frames…', evaluating: 'Evaluating photo quality…', staging: 'Staging camera frames…',
    stabilizing: 'Aligning frames…', cancelling: 'Cancelling generation…', cleanup: 'Finishing cleanup…' }[statusData.phase] || 'Encoding video…';
  if (live && live.textContent !== phase) live.textContent = phase;
  setTimelapseControlsLocked(true, appState);
  if (btnGenerateTimelapse) {
    btnGenerateTimelapse.disabled = true;
    btnGenerateTimelapse.innerHTML = '<span class="icon ph ph-film-slate" aria-hidden="true"></span> Rendering Video...';
  }
  resetVideoSelection();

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
    timelapseRenderStatus.removeAttribute('role');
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
  appState.timelapseRenderId = undefined;
  appState.timelapseFinishing = false;
  const cancel = document.getElementById('btn-cancel-timelapse');
  if (cancel) cancel.disabled = true;
  const live = document.getElementById('timelapse-progress-phase');
  if (live) live.textContent = '';
  if (timelapseRenderStatus?.getAttribute('role') !== 'status') timelapseRenderStatus?.setAttribute('role', 'status');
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

function updateIdleOrErrorUI(statusData, appState, renderStatusTerrarium, binding, request, revision, verifyRestore) {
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
      const published = !isUnpublishedResult(statusData);
      const version = JSON.stringify([videoUrl, statusData.videoStats?.mtime, statusData.videoStats?.size]);
      const refresh = binding.latest === version && binding.latestSource === document.getElementById('timelapse-player')?.src;
      if (!refresh) clearPlaybackStatus();
      binding.latest = version;
      updateTimelapsePlayer(videoUrl, statusData.videoStats, published ? statusData.videoDownscaleHd ?? null : null, published ? statusData.posterUrl : null,
        isUnpublishedResult(statusData) ? null : statusData.coverage,
        isUnpublishedResult(statusData) ? null : statusData.quality, refresh);
      binding.latestSource = document.getElementById('timelapse-player')?.src;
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
    return fetchSavedVideos(renderStatusTerrarium, binding, request, revision, verifyRestore);
  } else {
    resetVideoSelection();
  }
  return true;
}

function retireRenderScope() {
  const binding = currentBinding;
  if (!binding || binding.signal?.aborted) return;
  binding.request++;
  binding.deleting?.abort();
  const appState = binding.ctx.state;
  const panel = document.getElementById('timelapse-controls-container');
  if (panel) {
    releaseFieldDrafts(panel, { owner: 'timelapse' });
    for (const input of panel.querySelectorAll('input:not(#timelapse-stabilize), select')) {
      if (input.tagName === 'SELECT') input.selectedIndex = 0;
      else if (input.type === 'checkbox') input.checked = input.defaultChecked;
      else input.value = input.defaultValue;
      clearFieldValidity(input);
      if (input.type === 'range') {
        const label = document.getElementById(input.id.replace(/-threshold$/, '-value'));
        if (label) label.textContent = input.value;
      }
    }
    syncFilterControls(appState);
  }
  appState.timelapseEditedScope = null;
  clearTimelapseStorageRecovery(appState, { retire: false });
  clearTimelapseRenderBlock(appState);
  resetVideoSelection();
  binding.terrarium = null;
  binding.sameActor = null;
}

function syncRenderScope(binding, appState, terrarium) {
  if (binding.terrarium === terrarium) return;
  binding.deleting?.abort();
  if (binding.terrarium !== null) retireRenderScope();
  binding.terrarium = terrarium;
  binding.sameActor = captureRecordActor(binding.ctx);
  syncTimelapseFfmpegLink(binding.services, appState);
  resetVideoSelection();
  if (timelapseRenderStatus) {
    timelapseRenderStatus.hidden = false;
    timelapseRenderStatus.textContent = 'Loading timelapse status…';
  }
  if (timelapseProgressContainer) timelapseProgressContainer.hidden = true;
}

function renderScopeReady(binding, appState) {
  if (appState.experimentalFeatures?.scopeChanged || appState.demoRecoveryRequired || (binding.sameActor && !binding.sameActor())) {
    retireRenderScope();
    return false;
  }
  if (!appState.terrariumsRegistry?.length || !appState.activeTerrarium) {
    // Missing registry data invalidates media, not unsaved render options.
    binding.request++;
    resetVideoSelection();
    return false;
  }
  return true;
}

export async function checkRenderStatus(options = {}) {
  const binding = currentBinding;
  if (!binding || binding.signal?.aborted) return;
  const appState = binding.ctx?.state || defaultAppState;
  syncTimelapseQualityCache(appState);
  if (!renderScopeReady(binding, appState)) return;
  const revision = appState.timelapseRenderRevision || 0;
  const inputRevision = appState.timelapseInputRevision;
  syncTimelapseStabilizationPreference(appState);
  const renderStatusTerrarium = appState.activeTerrarium;
  syncRenderScope(binding, appState, renderStatusTerrarium);
  const request = ++binding.request;
  const renderStatusTerrariumEntry = binding.services.getActiveTerrarium();
  if (renderStatusTerrariumEntry?.has_camera === false && !renderStatusTerrariumEntry?.camera_prefix) {
    clearTimelapseStorageRecovery(appState);
    clearTimelapseRenderBlock(appState);
    setTimelapseControlsLocked(false, appState);
    if (btnGenerateTimelapse) {
      btnGenerateTimelapse.disabled = true;
      btnGenerateTimelapse.innerHTML = '<span class="icon ph ph-film-slate" aria-hidden="true"></span> Generate Timelapse Video';
    }
    resetVideoSelection();
    if (timelapseRenderStatus) {
      timelapseRenderStatus.hidden = false;
      timelapseRenderStatus.style.color = 'var(--text-secondary)';
      timelapseRenderStatus.textContent = `Camera not configured for ${featurePorts.getTerrariumName()} yet.`;
    }
    return true;
  }
  try {
    const res = await fetch(binding.services.apiPathForTerrarium('/api/timelapse/render-status', renderStatusTerrarium));
    if (!res.ok) {
      await rejectUnavailableVideoScope(res, binding, request, renderStatusTerrarium, revision);
      throw new Error('Render status could not be loaded.');
    }
    const statusData = await res.json();
    if (options?.verifyRestore && (res.redirected || !['idle', 'rendering', 'error'].includes(statusData?.status) ||
        typeof statusData.videoExists !== 'boolean')) return false;
    if (!statusScopeIsCurrent(binding, request, renderStatusTerrarium, revision)) return;
    if (statusData.status === 'error' && statusData.storage && statusData.storage.reason !== 'cleanup_pending' && inputRevision !== appState.timelapseInputRevision
      && !appState.timelapseRendering) return;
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

    let savedVideos = true;
    if (statusData.status === 'rendering') {
      setTimelapseControlsLocked(true, appState);
      updateRenderingProgressUI(statusData, appState);
    } else {
      setTimelapseControlsLocked(false, appState);
      savedVideos = updateIdleOrErrorUI(statusData, appState, renderStatusTerrarium, binding, request, revision, options?.verifyRestore);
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
    if (options?.verifyRestore) return await savedVideos === true && statusScopeIsCurrent(binding, request, renderStatusTerrarium, revision);
  } catch (err) {
    // Fail open. A render status we cannot confirm must never pin the unload guard or keep a
    // request in flight forever; the render continues server-side and re-syncs on next visit.
    if (!statusScopeIsCurrent(binding, request, renderStatusTerrarium, revision)) return;
    clearTimelapseStorageRecovery(appState, { keepCleanup: true });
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
