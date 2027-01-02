import { escapeHtml, escapeAttr } from '../../domain/html-escape.js';
import { revokePhotoAccess } from '../../core/lightbox-recovery.js';
import { humidityPeriod } from '../../domain/environment-targets.js';
import { appendUnique, beginPage, pageState, pageDeadline } from '../evidence/paging.js';
import { bindEvidenceMedia, factualTime, mediaMarkup, sourceLabel } from '../evidence/media.js';
import { evidenceLoading, evidenceStatus, settleChecklist } from '../evidence/view-state.js';
import { temperature, sensorReadings } from './readings.js';
import { startOverviewLivePoll, stopOverviewLivePoll } from './live-poll.js';
import { cancelOverviewSummaries, deferOverviewSummaries, retryOverviewSummary, markOverviewSummariesRefreshing, settleOverviewSummaryRefresh, hasCommittedOverviewSummary } from './summary-requests.js';
import { captureOverviewCards, overviewContext, restoreOverviewCards } from './render-state.js';
import { settleOverviewPreviews } from '../evidence/preview-loading.js';
import {
  bindLiveCamera,
  liveCameraEnabled,
  overviewLiveControlsMarkup,
  overviewLivePlayMarkup,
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
    // Live → logged can change for one probe while its value and 30-minute freshness stay the same.
    const probes = Array.isArray(s.probes)
      ? s.probes.map(p => `${p.series_id || p.label || ''}:${p.temperature_c}:${p.humidity_pct}:${p.live_basis || ''}:${p.freshness}:${p.metadata_status}`).join(';')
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
    const saved = key.startsWith('humidity_') ? humidityPeriod(values, key) : values[key];
    const range = saved && { min: saved.min ?? saved.min_c ?? saved.min_pct, max: saved.max ?? saved.max_c ?? saved.max_pct };
    if (!range || (!Number.isFinite(range.min) && !Number.isFinite(range.max))) return [];
    const format = value => key.startsWith('temperature') ? temperature(ctx, value) : Number.isFinite(value) ? `${Math.round(value)}%` : 'Not set';
    return `<div><dt>${label}</dt><dd>${e(format(range.min))} – ${e(format(range.max))}</dd></div>`;
  });
  return `<details class="overview-targets" data-overview-detail="targets"><summary>Saved target ranges</summary><p class="evidence-meta">Keeper-saved context, not a welfare assessment. ${e(sourceLabel(targets.status))} · ${e(sourceLabel(targets.source))}</p>${rows.length ? `<dl>${rows.join('')}</dl>` : '<p class="evidence-meta">No saved ranges available.</p>'}</details>`;
}

function sourceReadFailed(item) {
  return [item.sensors, item.camera, item.targets].some(source => ['error', 'unavailable', 'partial'].includes(source?.status));
}

export function overviewCard(ctx, item, timezone) {
  const enclosure = item.terrarium;
  const sensors = item.sensors || {};
  const camera = item.camera || {};
  const title = enclosure.name || enclosure.id;
  const query = new URLSearchParams({ terrarium: enclosure.id, date: ctx.state.selectedDate });
  const reportQuery = new URLSearchParams({ tab: 'tab-reports', terrarium: enclosure.id, date: ctx.state.selectedDate });
  const cameraTime = factualTime(camera.source_time, camera.timestamp_basis, timezone);
  const theme = THEMES.has(enclosure.theme) ? enclosure.theme : 'tropical';
  const failed = sourceReadFailed(item);
  // IR-03 live view is offered only on enclosures with a stored live-camera configuration
  // (`has_live_camera`), never in Demo scope. The registry's FTP `has_camera` flag is a separate
  // file-ingestion capability, so a live-configured enclosure is offered the control even when
  // `has_camera` is false; every card without a stored live config keeps its existing markup.
  const liveEnabled = liveCameraEnabled(ctx, item);
  const readingKey = JSON.stringify([sensors.overview?.mode || 'legacy', sensors.overview?.selected_probe || sensors.probes?.[0]?.recorded_label || sensors.probes?.[0]?.label]);
  return `<article class="glass-card overview-card theme-${theme}" data-enclosure="${escapeAttr(enclosure.id)}" data-reading-key="${escapeAttr(readingKey)}">
    <header class="overview-card-heading"><span class="overview-enclosure-icon" aria-hidden="true">${e(enclosure.icon || '🏡')}</span><div><p class="evidence-eyebrow">Enclosure</p><h3>${e(title)}</h3></div></header>
    <div class="overview-card-body">
    <section class="overview-camera" aria-label="${escapeAttr(title)} camera" tabindex="-1" data-overview-camera><div class="overview-camera-heading"><h4>Camera <span class="evidence-source-state" data-overview-camera-source="${escapeAttr(camera.status || '')}">${e(sourceLabel(camera.status))}</span></h4>${liveEnabled ? overviewLiveControlsMarkup(ctx, item) : ''}</div>
    <div class="overview-camera-media">
      <div class="overview-camera-frame overview-camera-snapshot" data-overview-snapshot-frame>${camera.media ? mediaMarkup(camera.media, `${title} · ${cameraTime}`, `${title} camera preview`, { overview: true, photoEpoch: ctx.state.photoAccessEpoch }) : '<div class="evidence-media evidence-missing">No camera preview available.</div>'}</div>
      ${liveEnabled ? `<div class="overview-camera-frame overview-camera-live" data-overview-live-frame hidden><button type="button" class="evidence-media evidence-image-button" aria-label="${escapeAttr(title)} live camera frame"><img class="overview-live-image" data-overview-live-image alt="${escapeAttr(title)} live camera frame" decoding="async"><span class="evidence-thumbnail-error" hidden>Live frame unavailable · Open photo</span></button></div>` : ''}
      ${liveEnabled ? overviewLivePlayMarkup(ctx, item) : ''}
    </div>
    ${liveEnabled ? overviewLiveStatusMarkup() : ''}
    ${camera.freshness !== 'fresh' ? `<p class="evidence-meta">${e(sourceLabel(camera.freshness))}</p>` : ''}</section>
    <section class="overview-sensors" aria-label="${escapeAttr(title)} sensors"><h4>Sensor readings <span class="evidence-source-state">${e(sourceLabel(sensors.status))}</span></h4>
    ${sensors.overview?.mode === 'mean' ? '' : `<p class="evidence-meta">${e(sourceLabel(sensors.source))} · ${e(factualTime(sensors.checked_at, 'checked', timezone))}</p>`}
    ${sensorReadings(ctx, sensors, timezone)}
    ${['unavailable', 'error', 'partial'].includes(item.targets?.status) ? `<p class="evidence-meta">Saved target ranges ${item.targets.status === 'partial' ? 'partly available' : 'unavailable'}.</p>` : ''}
    ${targetMarkup(ctx, item.targets)}</section></div>
    <footer class="overview-card-links"><a class="btn secondary" href="?${escapeAttr(reportQuery)}" data-scoped-view="tab-reports" data-terrarium="${escapeAttr(enclosure.id)}">Reports<span class="visually-hidden"> for ${e(title)}</span> →</a><a class="btn secondary" href="?tab=tab-timeline&amp;${escapeAttr(query)}" data-scoped-view="tab-timeline" data-terrarium="${escapeAttr(enclosure.id)}">Timeline<span class="visually-hidden"> for ${e(title)}</span> →</a><a class="btn secondary" href="?tab=tab-trends&amp;${escapeAttr(query)}" data-scoped-view="tab-trends" data-terrarium="${escapeAttr(enclosure.id)}">Trends<span class="visually-hidden"> for ${e(title)}</span> →</a>${failed ? `<button type="button" class="btn secondary" data-overview-source-retry aria-label="Retry unavailable sources for ${escapeAttr(title)}">Retry</button>` : ''}</footer></article>`;
}

export function bindOverview(ctx) {
  const root = ctx.deps.document.getElementById('tab-overview');
  if (!root || root.dataset.bound) return;
  root.dataset.bound = 'true';
  bindEvidenceMedia(ctx, root);
  bindLiveCamera(ctx, root);
  if (root.classList.contains('active')) {
    startOverviewLivePoll(ctx);
  }
  root.addEventListener('click', async event => {
    const summaryRetry = event.target.closest('[data-summary-retry]');
    if (summaryRetry) retryOverviewSummary(ctx, summaryRetry);
    if (event.target.closest('[data-overview-refresh], [data-overview-source-retry]')) loadOverview(ctx);
    if (event.target.closest('[data-overview-more]')) loadOverview(ctx, { append: true });
    const weeklyLink = event.target.closest('[data-overview-weekly-reports]');
    if (weeklyLink && !event.defaultPrevented && event.button === 0 && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) {
      event.preventDefault();
      if (await ctx.actions.openReports?.(ctx.state.activeTerrarium) === true) {
        const weeklyPanel = ctx.deps.document.getElementById('reports-weekly-history');
        if (weeklyPanel) { weeklyPanel.open = true; weeklyPanel.querySelector('summary')?.focus(); }
      }
      return;
    }
    const link = event.target.closest('[data-scoped-view]');
    if (!link || event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (link.dataset.scopedView === 'tab-reports') {
      if (await ctx.actions.openReports(link.dataset.terrarium) === true) {
        ctx.deps.document.getElementById('tab-reports-heading')?.focus();
      }
      return;
    }
    if (!await ctx.deps.switchActiveTerrarium(link.dataset.terrarium)) return;
    ctx.deps.switchTab(link.dataset.scopedView);
    ctx.deps.syncStateToUrl(ctx.state.selectedDate, link.dataset.scopedView, link.dataset.terrarium);
    ctx.deps.document.getElementById(`${link.dataset.scopedView}-heading`)?.focus();
  });
}

// Refresh the same depth using a new chain of opaque cursors. Publish only after the
// whole chain succeeds, so a failed later page cannot mix snapshots or lose its cards.
async function readFleet(ctx, page, deadline, depth) {
  const fleet = { items: [], pages: 0 };
  const seen = new Set();
  let cursor = page.append ? page.view.cursor : null;
  do {
    const query = new URLSearchParams({ limit: '24' });
    if (cursor) query.set('cursor', cursor);
    seen.add(cursor);
    const response = await deadline.wait(ctx.deps.fetch(`/api/overview?${query}`, { signal: page.signal }));
    if (deadline.expired() || !page.current()) return null;
    if ([401, 403].includes(response.status)) revokePhotoAccess(ctx);
    if (response.status === 409) throw Object.assign(new Error('This overview has expired. Refresh to check the fleet again.'), { expired: true });
    if (!response.ok) throw new Error('Enclosures could not be checked. Retry to check their sources.');
    const data = await deadline.wait(response.json());
    if (deadline.expired() || !page.current()) return null;
    cursor = data?.next_cursor ?? null;
    if (!Array.isArray(data?.items) || data.items.some(item => !item?.terrarium?.id)
      || (cursor !== null && (typeof cursor !== 'string' || !cursor || seen.has(cursor)))
      || (data.scope === 'demo') !== Boolean(ctx.state.demoModeActive)
      || (fleet.pages && (data.scope !== fleet.scope || data.timezone !== fleet.timezone))) {
      throw new Error('The overview response could not be read. Retry to check again.');
    }
    fleet.scope = data.scope;
    fleet.timezone = data.timezone;
    fleet.items.push(...data.items);
    fleet.pages++;
  } while (cursor && fleet.pages < depth);
  fleet.cursor = cursor;
  return fleet;
}

export async function loadOverview(ctx, { append = false, background = false, verifyRestore = false } = {}) {
  const doc = ctx.deps.document;
  const root = doc.getElementById('overview-grid');
  if (!root || ctx.state.experimentalFeatures?.scopeChanged) return;
  const existing = pageState(ctx, 'overviewView');
  if (background && existing.busy && !ctx.state.overviewSummaryPage?.background) return;
  if (append && (existing.busy || !existing.cursor)) return;
  const context = overviewContext(ctx);
  const retainCards = root.dataset.overviewContext === context && root.dataset.overviewGeneration === String(existing.generation) && !!root.querySelector('[data-enclosure]');
  if (append && !retainCards) return;
  // A same-domain successor takes responsibility for reacquiring pending history. The old page
  // must not briefly present its cancellation as terminal source failure while we repaint.
  if (retainCards && ctx.state.overviewSummaryPage?.current()) ctx.state.overviewSummaryPage.reacquiring = true;
  const depth = retainCards && !append ? existing.loadedPages || 1 : 1;
  const page = beginPage(ctx, 'overviewView', append || retainCards);
  const access = ctx.state.photoAccessEpoch;
  if (retainCards) root.dataset.overviewGeneration = String(page.view.generation);
  page.append = append;
  page.background = background;
  const { view, current } = page;
  ctx.state.overviewSummaryPage = page;
  // beginPage aborts previous work even on append. Resume every unfinished retained card,
  // independently of whether the next fleet page succeeds.
  if (append) deferOverviewSummaries(ctx, page, view.overviewTimezone);
  settleChecklist(ctx);
  const more = doc.querySelector('[data-overview-more]');
  const refresh = doc.querySelector('[data-overview-refresh]');
  if (!background) {
    evidenceStatus(doc, 'overview', 'Loading enclosures…');
  }
  if (more) more.setAttribute('aria-disabled', 'true');
  if (refresh) refresh.setAttribute('aria-disabled', 'true');
  if (!append && !background && !retainCards) {
    // The live-monitor banner belongs to a finished Overview: hide it while the grid is loading,
    // then reveal it from the settled state, so it can never sit above the loading placeholder.
    setOverviewLoaded(false, ctx);
    root.innerHTML = evidenceLoading('Loading enclosures…', { mark: true });
    if (more) more.hidden = true;
  }
  if (!append && retainCards) markOverviewSummariesRefreshing(ctx, root);
  const restoreRetained = () => {
    if (!retainCards) return;
    root.dataset.overviewGeneration = String(view.generation);
    settleOverviewSummaryRefresh(ctx, root);
  };
  const finishLoading = () => {
    if (refresh) refresh.removeAttribute('aria-disabled');
    if (more) more.setAttribute('aria-disabled', String(!view.cursor));
    settleChecklist(ctx);
  };
  function reportFailure(message) {
    if (retainCards && !append) {
      // A failed read cannot establish that a retained probe is still live.
      // Preserve values, timestamps, and any independently running camera.
      for (const label of root.querySelectorAll('[data-previous-reading]')) {
        label.textContent = label.dataset.previousReading;
      }
      view.cursor = null;
      message = 'Overview could not refresh. Showing previous readings. Retry to check for updates.';
    }
    evidenceStatus(doc, 'overview', message, true);
    if (!view.cursor && more) {
      if (doc.activeElement === more) refresh?.focus({ preventScroll: true });
      more.hidden = true;
    }
    if (!append && !retainCards) {
      root.replaceChildren();
      syncLiveCameraCards(ctx);
    }
  }
  // Cursor reads are sequential. Allow five extra seconds per loaded page,
  // with a two-minute upper bound even for a very deep grid.
  const budgetMs = Math.min(120000, 30000 + 5000 * (depth - 1));
  const deadline = pageDeadline(page, root, Date.now(), () => {
    if (!append && !background) {
      stopLiveCameraFeeds();
      setOverviewLoaded(false, ctx);
    }
    restoreRetained();
    reportFailure('Enclosures could not finish loading. Please retry.');
    finishLoading();
  }, budgetMs);
  const hide = () => {
    if (!doc.hidden || !current()) return;
    if (!view.busy) {
      // Deferred summary reads outlive the fleet request and its deadline.
      view.controller.abort();
      settleOverviewSummaryRefresh(ctx, root);
      return;
    }
    if (!background) {
      // A pending Load more owns both the foreground fleet request and the
      // previous cards' deferred summaries. Only the former can finish hidden.
      if (append) cancelOverviewSummaries(ctx, page);
      return;
    }
    view.cancelRequest?.();
    restoreRetained();
    finishLoading();
  };
  doc.addEventListener('visibilitychange', hide, { signal: page.signal });
  try {
    const data = await readFleet(ctx, page, deadline, depth);
    if (!data || !current()) return;
    // Display units are keeper preferences. Wait for an already pending config read,
    // without making a per-enclosure request or changing fleet scope.
    if (ctx.state.configSettledPromise) await deadline.wait(ctx.state.configSettledPromise);
    if (deadline.expired()) return;
    if (!current()) return;
    if (access !== ctx.state.photoAccessEpoch) throw new Error('Photo access changed. Refresh Overview.');
    const next = { items: append ? [...view.items] : [] };
    const added = appendUnique(next, data.items);
    const markup = added.map(item => overviewCard(ctx, item, data.timezone)).join('');
    const retained = !append && retainCards ? captureOverviewCards(root, slot => hasCommittedOverviewSummary(ctx, slot)) : new Map();
    if (!append) root.replaceChildren();
    root.insertAdjacentHTML('beforeend', markup);
    view.items = next.items;
    view.loadedPages = (append ? view.loadedPages || 1 : 0) + data.pages;
    root.dataset.overviewContext = context;
    root.dataset.overviewGeneration = String(view.generation);
    settleOverviewPreviews(root);
    view.overviewTimezone = data.timezone;
    deferOverviewSummaries(ctx, page, data.timezone);
    if (!view.items.length) root.innerHTML = ctx.deps.renderEmptyState({ icon: '🏡', title: 'No enclosures to show', message: 'Add an enclosure in Settings to begin. Reference zones are shown in Trends, not in this overview.' });
    // The grid is now the settled Overview: monitor mode may reveal its banner and start tiles.
    if (!append) setOverviewLoaded(true, ctx);
    // Re-apply any active live views to the freshly rendered cards before paint, so a background
    // refresh cannot leave a detached <img> polling or flash the saved snapshot over a live frame.
    syncLiveCameraCards(ctx);
    restoreOverviewCards(root, retained);
    ctx.deps.applyOverviewWeeklyBadges?.(root);
    if (!append) ctx.deps.syncFleetReviewOverviewCue?.({ refresh: !background });
    // Monitor mode: start any newly rendered eligible tiles (e.g. after Load more).
    scheduleMonitorFromGrid(ctx);
    view.cursor = data.cursor;
    if (more) {
      more.hidden = !view.cursor && doc.activeElement !== more;
      more.textContent = view.cursor ? 'Load more enclosures' : 'All enclosures loaded';
    }

    const sensorSnapshot = computeSensorsSnapshot(view.items);
    if (ctx.state.lastOverviewSensorsSnapshot !== undefined && ctx.state.lastOverviewSensorsSnapshot !== sensorSnapshot) {
      announceOverviewChange(doc);
    }
    ctx.state.lastOverviewSensorsSnapshot = sensorSnapshot;

    if (!background || doc.getElementById('overview-status')?.getAttribute('role') === 'alert') {
      evidenceStatus(doc, 'overview', 'Enclosures loaded.');
    }
    // An unavailable probe selection alone can just mean no readings.
    return !verifyRestore || view.items.every(item => [item.sensors, item.camera, item.targets].every(source =>
      ['available', 'ok', 'empty', 'missing', 'not_configured'].includes(source?.status)) &&
      item.sensors.overview?.error?.code !== 'OVERVIEW_CONFIG_UNAVAILABLE');
  } catch (error) {
    if (!current()) return;
    if (append && error.expired) view.cursor = null;
    if (!append && !background) {
      // Recorded cards can remain useful after a foreground failure, but a failed view must
      // not keep live requests running or let monitor callbacks restart them automatically.
      stopLiveCameraFeeds();
      setOverviewLoaded(false, ctx);
    }
    // An ordinary append failure does not cancel the independently resumed summary jobs/frames.
    if (retainCards && !append) settleOverviewSummaryRefresh(ctx, root);
    reportFailure(error.message);
    if (verifyRestore) return false;
  } finally {
    deadline.finish();
    if (current()) {
      view.busy = false;
      finishLoading();
      hide();
    }
  }
}
