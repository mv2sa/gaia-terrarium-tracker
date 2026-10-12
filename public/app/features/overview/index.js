import { escapeHtml, escapeAttr } from '../../domain/html-escape.js';
import { appendUnique, beginPage, pageState, pageDeadline } from '../evidence/paging.js';
import { bindEvidenceMedia, factualTime, mediaMarkup, sourceLabel } from '../evidence/media.js';
import { evidenceLoading, evidenceStatus, settleChecklist } from '../evidence/view-state.js';
import { temperature, sensorReadings } from './readings.js';
import { releaseFieldDrafts } from '../../core/idle-return.js';
import {
  fetchAndDownloadDataReport,
  REPORT_SECTION_KEYS,
  loadReportSectionPreferences,
  saveReportSectionPreferences
} from '../diagnostics/index.js';
import { startOverviewLivePoll, stopOverviewLivePoll } from './live-poll.js';
import {
  bindLiveCamera,
  liveCameraEnabled,
  overviewLiveControlsMarkup,
  overviewLiveStatusMarkup,
  scheduleMonitorFromGrid,
  setOverviewLoaded,
  startLiveMonitorMode,
  stopLiveCameraFeeds,
  syncLiveCameraCards,
  syncLiveMonitorMode
} from './live-camera.js';

export {
  startOverviewLivePoll,
  stopOverviewLivePoll,
  stopLiveCameraFeeds,
  startLiveMonitorMode,
  syncLiveMonitorMode
};

function computeSensorsSnapshot(items) {
  if (!Array.isArray(items)) return '';
  return items.map(item => {
    const s = item.sensors || {};
    const probes = Array.isArray(s.probes)
      ? s.probes.map(p => `${p.series_id || p.label || ''}:${p.temperature_c}:${p.humidity_pct}:${p.freshness}:${p.metadata_status}`).join(';')
      : '';
    return `${item.terrarium?.id || ''}:${s.status}:${s.live_basis}:${probes}`;
  }).join('|');
}

function announceOverviewChange(doc) {
  const status = doc?.getElementById?.('overview-status');
  if (status) {
    status.textContent = 'Sensor readings updated.';
  }
}

const THEMES = new Set(['tropical', 'savannah', 'treebark', 'wetlands']);
const e = escapeHtml;

function targetMarkup(ctx, targets = {}) {
  const values = targets.values || {};
  const labels = { temperature_day: 'Day temperature', temperature_night: 'Night temperature', temperature_basking: 'Basking temperature', humidity_day: 'Day humidity', humidity_night: 'Night humidity' };
  const rows = Object.entries(labels).flatMap(([key, label]) => {
    const saved = values[key] || (key === 'humidity_day' ? values.humidity : null);
    const range = saved && { min: saved.min ?? saved.min_c ?? saved.min_pct, max: saved.max ?? saved.max_c ?? saved.max_pct };
    if (!range || (!Number.isFinite(range.min) && !Number.isFinite(range.max))) return [];
    const format = value => key.startsWith('temperature') ? temperature(ctx, value) : Number.isFinite(value) ? `${Math.round(value)}%` : 'Not set';
    return `<div><dt>${label}</dt><dd>${e(format(range.min))} – ${e(format(range.max))}</dd></div>`;
  });
  return `<details class="overview-targets"><summary>Saved target ranges</summary><p class="evidence-meta">Keeper-saved context, not a welfare assessment. ${e(sourceLabel(targets.status))} · ${e(sourceLabel(targets.source))}</p>${rows.length ? `<dl>${rows.join('')}</dl>` : '<p class="evidence-meta">No saved ranges available.</p>'}</details>`;
}

export function overviewCard(ctx, item, timezone) {
  const enclosure = item.terrarium;
  const sensors = item.sensors || {};
  const camera = item.camera || {};
  const title = enclosure.name || enclosure.id;
  const query = new URLSearchParams({ terrarium: enclosure.id, date: ctx.state.selectedDate });
  const cameraTime = factualTime(camera.source_time, camera.timestamp_basis, timezone);
  const theme = THEMES.has(enclosure.theme) ? enclosure.theme : 'tropical';
  const failed = [sensors, camera, item.targets].some(source => ['error', 'unavailable', 'partial'].includes(source?.status));
  // IR-03 live view is offered only on enclosures with a stored live-camera configuration
  // (`has_live_camera`), never in Demo scope. The registry's FTP `has_camera` flag is a separate
  // file-ingestion capability, so a live-configured enclosure is offered the control even when
  // `has_camera` is false; every card without a stored live config keeps its existing markup.
  const liveEnabled = liveCameraEnabled(ctx, item);
  return `<article class="glass-card overview-card theme-${theme}" data-enclosure="${escapeAttr(enclosure.id)}">
    <header class="overview-card-heading"><span class="overview-enclosure-icon" aria-hidden="true">${e(enclosure.icon || '🏡')}</span><div><p class="evidence-eyebrow">Enclosure</p><h3>${e(title)}</h3></div></header>
    <div class="overview-card-body"><section class="overview-sensors" aria-label="${escapeAttr(title)} sensors"><h4>Sensor readings <span class="evidence-source-state">${e(sourceLabel(sensors.status))}</span></h4>
    <p class="evidence-meta">${e(sourceLabel(sensors.source))} · ${e(factualTime(sensors.checked_at, 'checked', timezone))}</p>
    ${sensorReadings(ctx, sensors, timezone)}
    ${targetMarkup(ctx, item.targets)}</section>
    <section class="overview-camera" aria-label="${escapeAttr(title)} camera" data-overview-camera><h4>Camera <span class="evidence-source-state">${e(sourceLabel(camera.status))}</span></h4>
    <div class="overview-camera-media">
      <div class="overview-camera-frame overview-camera-snapshot" data-overview-snapshot-frame>${camera.media ? mediaMarkup(camera.media, `${title} · ${cameraTime}`, `${title} camera preview`) : '<div class="evidence-media evidence-missing">No camera preview available.</div>'}</div>
      ${liveEnabled ? `<div class="overview-camera-frame overview-camera-live" data-overview-live-frame hidden><button type="button" class="evidence-media evidence-image-button" aria-label="${escapeAttr(title)} live camera frame"><img class="overview-live-image" data-overview-live-image alt="${escapeAttr(title)} live camera frame" decoding="async"><span class="evidence-thumbnail-error" hidden>Live frame unavailable · Open photo</span></button></div>` : ''}
    </div>
    ${liveEnabled ? overviewLiveControlsMarkup(ctx, item) : ''}
    ${liveEnabled ? overviewLiveStatusMarkup() : ''}
    ${camera.freshness !== 'fresh' ? `<p class="evidence-meta">${e(sourceLabel(camera.freshness))}</p>` : ''}<details class="photo-details"><summary>Photo details</summary><p class="evidence-meta">${e(cameraTime)} · ${e(sourceLabel(camera.freshness))}</p><p class="evidence-meta">${e(factualTime(camera.checked_at, 'checked', timezone))}</p></details></section></div>
    <footer class="overview-card-links"><a class="btn secondary" href="?tab=tab-timeline&amp;${escapeAttr(query)}" data-scoped-view="tab-timeline" data-terrarium="${escapeAttr(enclosure.id)}">Timeline<span class="visually-hidden"> for ${e(title)}</span> →</a><a class="btn secondary" href="?tab=tab-trends&amp;${escapeAttr(query)}" data-scoped-view="tab-trends" data-terrarium="${escapeAttr(enclosure.id)}">Trends<span class="visually-hidden"> for ${e(title)}</span> →</a><button type="button" class="btn secondary" data-overview-report data-terrarium="${escapeAttr(enclosure.id)}" data-terrarium-name="${escapeAttr(title)}">Data Report<span class="visually-hidden"> for ${e(title)}</span></button>${failed ? `<button type="button" class="btn secondary" data-overview-source-retry aria-label="Retry unavailable sources for ${escapeAttr(title)}">Retry</button>` : ''}</footer></article>`;
}

let currentReportTerrarium = null;
let overviewReportTriggerElement = null;

function openOverviewReportModal(ctx, terrarium) {
  const doc = ctx.deps.document;
  overviewReportTriggerElement = doc.activeElement;
  currentReportTerrarium = terrarium;
  const modal = doc.getElementById('overview-data-report-modal');
  if (!modal) return;
  const title = doc.getElementById('overview-data-report-title');
  if (title) title.textContent = `📋 Data Report Download — ${terrarium.name || terrarium.id}`;

  if (terrarium?.id) {
    const savedPrefs = loadReportSectionPreferences(terrarium.id);
    const lengths = doc.getElementById('chk-overview-report-lengths');
    if (lengths) lengths.checked = savedPrefs?.lengths === undefined ? true : Boolean(savedPrefs.lengths);
    if (savedPrefs && typeof savedPrefs === 'object') {
      for (const key of REPORT_SECTION_KEYS) {
        const checkboxId = `chk-overview-report-${key.replace('_', '-')}`;
        const checkbox = doc.getElementById(checkboxId);
        if (checkbox && savedPrefs[key] !== undefined) {
          checkbox.checked = Boolean(savedPrefs[key]);
        }
      }
    }
  }

  const timeframeSelect = doc.getElementById('overview-report-timeframe');
  const customRange = doc.getElementById('overview-report-custom-range');
  if (timeframeSelect && customRange) {
    customRange.hidden = timeframeSelect.value !== 'custom';
  }

  if (ctx.deps.openModal) ctx.deps.openModal('overview-data-report-modal');
  else if (typeof window !== 'undefined' && typeof window.openModal === 'function') window.openModal('overview-data-report-modal');
  else modal.hidden = false;

  const initialFocus = doc.getElementById('overview-report-timeframe') || doc.getElementById('overview-data-report-close');
  if (initialFocus) initialFocus.focus();
}

function closeOverviewReportModal(ctx) {
  currentReportTerrarium = null;
  const doc = ctx.deps.document;
  const modal = doc.getElementById('overview-data-report-modal');
  if (ctx.deps.closeModal) ctx.deps.closeModal('overview-data-report-modal');
  else if (typeof window !== 'undefined' && typeof window.closeModal === 'function') window.closeModal('overview-data-report-modal');
  else if (modal) modal.hidden = true;

  if (overviewReportTriggerElement && typeof overviewReportTriggerElement.focus === 'function') {
    overviewReportTriggerElement.focus();
  }
  overviewReportTriggerElement = null;
  if (modal) releaseFieldDrafts(modal);
}

function setupOverviewReportModal(ctx) {
  const doc = ctx.deps.document;
  const modal = doc.getElementById('overview-data-report-modal');
  if (!modal || modal.dataset.bound) return;
  modal.dataset.bound = 'true';
  const closeBtn = doc.getElementById('overview-data-report-close');
  const cancelBtn = doc.getElementById('overview-data-report-cancel');
  const downloadBtn = doc.getElementById('btn-download-overview-report');
  closeBtn?.addEventListener('click', () => closeOverviewReportModal(ctx));
  cancelBtn?.addEventListener('click', () => closeOverviewReportModal(ctx));

  modal.addEventListener('click', event => {
    if (event.target === modal) {
      closeOverviewReportModal(ctx);
    }
  });

  modal.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeOverviewReportModal(ctx);
      return;
    }
    if (event.key === 'Tab') {
      const focusable = Array.from(modal.querySelectorAll(
        'button:not([disabled]):not([hidden]), select:not([disabled]):not([hidden]), input:not([disabled]):not([hidden]), [tabindex]:not([tabindex="-1"]):not([hidden])'
      )).filter(el => {
        const style = window.getComputedStyle ? window.getComputedStyle(el) : null;
        return !style || (style.display !== 'none' && style.visibility !== 'hidden');
      });
      if (!focusable.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && doc.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && doc.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }
  });

  const timeframeSelect = doc.getElementById('overview-report-timeframe');
  const customRange = doc.getElementById('overview-report-custom-range');
  if (timeframeSelect && customRange) {
    timeframeSelect.addEventListener('change', () => {
      customRange.hidden = timeframeSelect.value !== 'custom';
    });
  }

  downloadBtn?.addEventListener('click', async () => {
    if (!currentReportTerrarium) return;
    const launchingTerrarium = currentReportTerrarium;
    const timeframeValue = doc.getElementById('overview-report-timeframe')?.value || '30';
    let startDate;
    let endDate;
    let timeframe;

    if (timeframeValue === 'custom') {
      const startInput = doc.getElementById('overview-report-start-date');
      const endInput = doc.getElementById('overview-report-end-date');
      startDate = startInput?.value?.trim();
      endDate = endInput?.value?.trim();
      if (!startDate || !endDate || startDate > endDate) {
        ctx.actions.showToast('Choose a valid start and end date for the report (up to 366 days).', 'error');
        return;
      }
    } else {
      timeframe = timeframeValue;
    }

    const reportOpts = {
      terrariumId: currentReportTerrarium.id,
      terrariumName: currentReportTerrarium.name,
      timeframe,
      startDate,
      endDate,
      button: downloadBtn
    };

    const hasGranularCheckboxes = Boolean(doc.getElementById('chk-overview-report-targets'));
    if (hasGranularCheckboxes) {
      const savedPrefs = {};
      for (const key of REPORT_SECTION_KEYS) {
        const checkboxId = `chk-overview-report-${key.replace('_', '-')}`;
        const checkbox = doc.getElementById(checkboxId);
        if (checkbox) {
          const checked = checkbox.checked;
          reportOpts[key] = checked;
          savedPrefs[key] = checked;
        }
      }
      saveReportSectionPreferences(currentReportTerrarium.id, savedPrefs);
    } else {
      reportOpts.baseline = doc.getElementById('chk-overview-report-baseline')?.checked ?? true;
      reportOpts.logs = doc.getElementById('chk-overview-report-logs')?.checked ?? true;
      reportOpts.telemetry = doc.getElementById('chk-overview-report-telemetry')?.checked ?? true;
    }

    const success = await fetchAndDownloadDataReport(ctx, reportOpts);
    if (success && currentReportTerrarium === launchingTerrarium) closeOverviewReportModal(ctx);
  });
}

export function bindOverview(ctx) {
  const root = ctx.deps.document.getElementById('tab-overview');
  if (!root || root.dataset.bound) return;
  root.dataset.bound = 'true';
  bindEvidenceMedia(ctx, root);
  bindLiveCamera(ctx, root);
  setupOverviewReportModal(ctx);
  if (root.classList.contains('active')) {
    startOverviewLivePoll(ctx);
  }
  root.addEventListener('click', async event => {
    if (event.target.closest('[data-overview-refresh], [data-overview-source-retry]')) loadOverview(ctx);
    if (event.target.closest('[data-overview-more]')) loadOverview(ctx, { append: true });
    const reportBtn = event.target.closest('[data-overview-report]');
    if (reportBtn) {
      event.preventDefault();
      openOverviewReportModal(ctx, {
        id: reportBtn.dataset.terrarium,
        name: reportBtn.dataset.terrariumName
      });
      return;
    }
    const link = event.target.closest('[data-scoped-view]');
    if (!link || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (!await ctx.deps.switchActiveTerrarium(link.dataset.terrarium)) return;
    ctx.deps.switchTab(link.dataset.scopedView);
    ctx.deps.syncStateToUrl(ctx.state.selectedDate, link.dataset.scopedView, link.dataset.terrarium);
    ctx.deps.document.getElementById(`${link.dataset.scopedView}-heading`)?.focus();
  });
}

export async function loadOverview(ctx, { append = false, background = false } = {}) {
  const doc = ctx.deps.document;
  const root = doc.getElementById('overview-grid');
  if (!root) return;
  const existing = pageState(ctx, 'overviewView');
  if (append && (existing.busy || !existing.cursor)) return;
  const page = beginPage(ctx, 'overviewView', append);
  const { view, current, signal } = page;
  settleChecklist(ctx);
  const more = doc.querySelector('[data-overview-more]');
  const refresh = doc.querySelector('[data-overview-refresh]');
  if (!background) {
    evidenceStatus(doc, 'overview', 'Loading enclosures…');
  }
  if (more) more.setAttribute('aria-disabled', 'true');
  if (refresh) refresh.setAttribute('aria-disabled', 'true');
  if (!append && !background) {
    // The live-monitor banner belongs to a finished Overview: hide it while the grid is loading,
    // then reveal it from the settled state, so it can never sit above the loading placeholder.
    setOverviewLoaded(false, ctx);
    root.innerHTML = evidenceLoading('Loading enclosures…', { mark: true });
    if (more) more.hidden = true;
  }
  const query = new URLSearchParams({ limit: '24' });
  if (append) query.set('cursor', view.cursor);
  const deadline = pageDeadline(page, root, Date.now(), () => {
    if (!background) {
      evidenceStatus(doc, 'overview', 'Enclosures could not finish loading. Please retry.', true);
      if (!append) {
        root.replaceChildren();
        syncLiveCameraCards(ctx);
      }
    }
    if (refresh) refresh.removeAttribute('aria-disabled');
    if (more) more.setAttribute('aria-disabled', String(!view.cursor));
    settleChecklist(ctx);
  });
  try {
    const response = await deadline.wait(ctx.deps.fetch(`/api/overview?${query}`, { signal }));
    if (deadline.expired()) return;
    if (!current()) return;
    if (response.status === 409) {
      view.cursor = null;
      if (doc.activeElement === more) { refresh.hidden = false; refresh.focus({ preventScroll: true }); }
      if (more) more.hidden = true;
    }
    if (!response.ok) throw new Error(response.status === 409 ? 'This overview has expired. Refresh to check the fleet again.' : 'Enclosures could not be checked. Retry to check their sources.');
    const data = await deadline.wait(response.json());
    // Display units are keeper preferences. Wait for an already pending config read,
    // without making a per-enclosure request or changing fleet scope.
    if (ctx.state.configSettledPromise) await deadline.wait(ctx.state.configSettledPromise);
    if (deadline.expired()) return;
    if (!current()) return;
    if (!Array.isArray(data.items) || data.items.some(item => !item.terrarium?.id)) throw new Error('The overview response could not be read. Retry to check again.');
    const added = appendUnique(view, data.items);
    if (!append) root.replaceChildren();
    root.insertAdjacentHTML('beforeend', added.map(item => overviewCard(ctx, item, data.timezone)).join(''));
    if (!view.items.length) root.innerHTML = ctx.deps.renderEmptyState({ icon: '🏡', title: 'No enclosures to show', message: 'Add an enclosure in Settings to begin. Reference zones are shown in Trends, not in this overview.' });
    // The grid is now the settled Overview: monitor mode may reveal its banner and start tiles.
    if (!append && !background) setOverviewLoaded(true, ctx);
    // Re-apply any active live views to the freshly rendered cards before paint, so a background
    // refresh cannot leave a detached <img> polling or flash the saved snapshot over a live frame.
    syncLiveCameraCards(ctx);
    // Monitor mode: start any newly rendered eligible tiles (e.g. after Load more).
    scheduleMonitorFromGrid(ctx);
    view.cursor = data.next_cursor || null;
    if (more) {
      more.hidden = !view.cursor && doc.activeElement !== more;
      more.textContent = view.cursor ? 'Load more enclosures' : 'All enclosures loaded';
    }

    const sensorSnapshot = computeSensorsSnapshot(data.items);
    if (ctx.state.lastOverviewSensorsSnapshot !== undefined && ctx.state.lastOverviewSensorsSnapshot !== sensorSnapshot) {
      announceOverviewChange(doc);
    }
    ctx.state.lastOverviewSensorsSnapshot = sensorSnapshot;

    if (!background) {
      evidenceStatus(doc, 'overview', 'Enclosures loaded.');
    }
  } catch (error) {
    if (!current()) return;
    if (!background) {
      evidenceStatus(doc, 'overview', error.message, true);
      if (!append) {
        root.replaceChildren();
        syncLiveCameraCards(ctx);
      }
    }
  } finally {
    deadline.finish();
    if (current()) {
      view.busy = false;
      settleChecklist(ctx);
      if (refresh) refresh.removeAttribute('aria-disabled');
      if (more) more.setAttribute('aria-disabled', String(!view.cursor));
    }
  }
}
