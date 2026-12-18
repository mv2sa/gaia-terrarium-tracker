import { trendOverlayPrefs, destroyTrendCharts } from './chart-controls.js';

const SENSOR_CHART_KEYS = ['sensorTemp', 'sensorHumidity', 'sensorGradient', 'sensorDelta'];

const CANVAS_IDS = {
  sensorTemp: 'chart-sensor-temp',
  sensorHumidity: 'chart-sensor-humidity',
  sensorGradient: 'chart-sensor-gradient',
  sensorDelta: 'chart-sensor-delta'
};

const CHART_TITLES = {
  sensorTemp: 'Temperature',
  sensorHumidity: 'Humidity',
  sensorGradient: 'Gradient & Spread',
  sensorDelta: 'Room Reference Delta'
};

function getDoc(ctx) {
  return ctx?.deps?.document ?? (typeof document !== 'undefined' ? document : null);
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function getWorkspaceStatus(doc) {
  return doc?.getElementById('trends-workspace-status') || doc?.querySelector('[data-trends-workspace-status]');
}

function announceWorkspaceStatus(doc, message) {
  const statusEl = getWorkspaceStatus(doc);
  if (statusEl && message) {
    statusEl.textContent = message;
  }
}

function getDomainElement(doc, domain) {
  if (domain === 'sensor') {
    return doc?.getElementById('sensor-trends-card') || doc?.querySelector('[data-domain="sensor"]');
  }
  return null;
}

function getChartCard(doc, chartKey) {
  const byKey = doc?.querySelector(`.trend-chart-card[data-chart-key="${chartKey}"]`);
  if (byKey) return byKey;
  const canvasId = CANVAS_IDS[chartKey];
  if (canvasId) {
    const canvas = doc?.getElementById(canvasId);
    return canvas?.closest('.trend-chart-card') || null;
  }
  return null;
}

function captureTrendRequestToken(ctx) {
  const generation = (ctx.state.trendsFetchGeneration || 0) + 1;
  ctx.state.trendsFetchGeneration = generation;

  if (ctx.state._trendsLoadTimer) {
    try {
      const cancelTimer = ctx.deps?.clearTimeout ?? clearTimeout;
      cancelTimer(ctx.state._trendsLoadTimer);
    } catch (_) {}
    ctx.state._trendsLoadTimer = null;
  }

  if (ctx.state.trendsAbortController) {
    try { ctx.state.trendsAbortController.abort(); } catch (_) {}
  }
  const abortController = typeof AbortController !== 'undefined' ? new AbortController() : null;
  ctx.state.trendsAbortController = abortController;

  const terrarium = ctx.state.activeTerrarium;
  const configMatches = ctx.state.currentConfigTerrarium === terrarium && ctx.state.currentConfig !== null;
  const unitSettled = configMatches;
  const unit = configMatches ? (ctx.state.currentConfig?.temperatureUnit || 'c') : null;
  const overlayPrefs = Object.freeze(trendOverlayPrefs(ctx));

  return Object.freeze({
    generation,
    abortController,
    signal: abortController?.signal,
    evidenceEpoch: ctx.state.evidenceEpoch || 0,
    demoModeActive: ctx.state.demoModeActive,
    demoTerrariumId: ctx.state.demoTerrariumId,
    userId: ctx.state.auth?.userId,
    role: ctx.state.auth?.role,
    terrarium,
    date: ctx.state.selectedDate,
    asOf: new Date().toISOString(),
    range: ctx.state.activeTrendRange,
    comparison: ctx.state.activeTrendComparison,
    overlayPrefs,
    unitSettled,
    unit,
    configTerrarium: ctx.state.currentConfigTerrarium
  });
}

function isTokenCurrent(ctx, token) {
  if (!token || token.signal?.aborted) return false;
  if (ctx.state.trendsFetchGeneration !== token.generation) return false;
  if (ctx.state.activeTrendRange !== token.range) return false;
  if (ctx.state.activeTrendComparison !== token.comparison) return false;
  if (ctx.state.selectedDate !== token.date) return false;
  if (ctx.state.activeTerrarium !== token.terrarium) return false;

  const reqCurrentFn = ctx.deps?.requestContextIsCurrent;
  if (typeof reqCurrentFn === 'function' && !reqCurrentFn(token)) {
    return false;
  }
  return true;
}

function setCardStateLayer(card, state, htmlContent) {
  if (!card) return;
  card.setAttribute('data-chart-outcome', state);
  let stateLayer = card.querySelector('[data-chart-state-layer]');
  if (!stateLayer) {
    stateLayer = card.querySelector('.chart-plot-state');
  }
  if (!stateLayer) {
    const docObj = card.ownerDocument || document;
    stateLayer = docObj.createElement('div');
    stateLayer.className = 'chart-plot-state';
    stateLayer.setAttribute('data-chart-state-layer', '');
    const wrapper = card.querySelector('.chart-wrapper') || card;
    wrapper.appendChild(stateLayer);
  }
  stateLayer.setAttribute('data-chart-state', state);
  stateLayer.innerHTML = htmlContent;
}

function clearChartSlots(card) {
  if (!card) return;
  const timelineSlot = card.querySelector('[data-chart-slot="timeline"]');
  if (timelineSlot) timelineSlot.innerHTML = '';
  const noteSlot = card.querySelector('[data-chart-slot="notes"]');
  if (noteSlot) {
    noteSlot.innerHTML = '';
    noteSlot.removeAttribute('data-chart-note');
  }
  const summarySlot = card.querySelector('[data-chart-slot="summary"]');
  if (summarySlot) summarySlot.textContent = '';
}

function clearTerminalChartSlots(card) {
  if (!card) return false;
  const active = card.ownerDocument?.activeElement;
  const controls = card.querySelector('[data-chart-slot="series-controls"]') || card.querySelector('.chart-series-slot');
  const focusWasInControls = Boolean(active && (controls?.contains(active) || card.querySelector('.chart-series-controls')?.contains(active)));
  if (controls) controls.innerHTML = '';
  else card.querySelector('.chart-series-controls')?.remove();
  clearChartSlots(card);
  return focusWasInControls;
}

function restoreStableTrendFocus(doc) {
  return focusWithoutScroll(doc?.querySelector('.chart-range-chip[aria-pressed="true"]') || doc?.getElementById('trend-comparison-select'));
}

function rememberTrendActionFocus(ctx, token, doc) {
  const active = doc?.activeElement;
  if (!active?.matches?.('button[data-action="retry-trends"], button[data-action="reload-app"]')) return;
  const chartKey = active.closest?.('.trend-chart-card')?.dataset?.chartKey;
  if (!chartKey) return;
  ctx.state._trendFocusRestore = { generation: token.generation, chartKey };
}

function focusWithoutScroll(target) {
  if (!target || typeof target.focus !== 'function') return false;
  try { target.focus({ preventScroll: true }); } catch (_) { target.focus(); }
  return true;
}

function restoreTrendActionFocus(ctx, token, chartKeys, { action = false } = {}) {
  const pending = ctx.state._trendFocusRestore;
  if (!pending || pending.generation !== token.generation || !chartKeys.includes(pending.chartKey)) return;
  const doc = getDoc(ctx);
  const active = doc?.activeElement;
  if (active && active !== doc.body && active !== doc.documentElement) {
    ctx.state._trendFocusRestore = null;
    return;
  }
  const card = getChartCard(doc, pending.chartKey);
  const target = action
    ? card?.querySelector('button[data-action]')
    : (doc?.querySelector('.chart-range-chip[aria-pressed="true"]') || doc?.getElementById('trend-comparison-select'));
  if (focusWithoutScroll(target)) ctx.state._trendFocusRestore = null;
}

function setExportState(ctx, snapshot, message = '') {
  const doc = getDoc(ctx);
  const button = doc?.getElementById('trend-download');
  const format = doc?.getElementById('trend-export-format');
  const status = doc?.getElementById('trend-export-status');
  if (!button || !format || !status) return;
  ctx.state.trendExportSnapshot = snapshot;
  ctx.state.trendExportPending = null;
  button.disabled = format.disabled = !snapshot;
  button.removeAttribute('aria-busy');
  button.removeAttribute('aria-disabled');
  status.textContent = message;
}

function exportIsCurrent(ctx, token) {
  const state = ctx.state;
  return isTokenCurrent(ctx, token) && token === state.trendExportSnapshot &&
    token.windowId === state.currentTrendWindow?.id && token.evidenceEpoch === (state.evidenceEpoch || 0) &&
    token.demoModeActive === state.demoModeActive && token.demoTerrariumId === state.demoTerrariumId &&
    token.userId === state.auth?.userId && token.role === state.auth?.role && ctx.deps.getActiveTabId() === 'tab-trends';
}

function bindTrendExport(ctx) {
  const doc = getDoc(ctx);
  const button = doc?.getElementById('trend-download');
  if (!button) return;
  button.onclick = async () => {
    const token = ctx.state.trendExportSnapshot;
    if (!exportIsCurrent(ctx, token) || ctx.state.trendExportPending) return;
    const format = doc.getElementById('trend-export-format');
    const chosen = format.value;
    ctx.state.trendExportPending = token;
    format.disabled = true;
    button.setAttribute('aria-busy', 'true');
    button.setAttribute('aria-disabled', 'true');
    const status = doc.getElementById('trend-export-status');
    status.textContent = 'Preparing download…';
    announceWorkspaceStatus(doc, status.textContent);
    const current = () => exportIsCurrent(ctx, token);
    let message;
    try {
      const module = await (ctx.deps.importTrendExport?.() ?? import('./export.js'));
      if (!current()) return;
      await module.downloadTrends(ctx, token, chosen, current);
      message = 'Download started.';
    } catch {
      message = 'Download failed. Try again.';
    } finally {
      if (ctx.state.trendExportPending === token) {
        if (current()) {
          setExportState(ctx, token, message);
          announceWorkspaceStatus(doc, message);
        } else setExportState(ctx, null);
      }
    }
  };
}

function publishTrendExport(ctx, token, populatedKeys) {
  const window = ctx.state.currentTrendWindow;
  if (!populatedKeys.length) return setExportState(ctx, null, 'No readings to download.');
  if (!window || !token.terrarium || window.id !== token.windowId || window.range !== token.range ||
      window.selected_date !== token.date || window.anchor_at !== token.asOf) {
    return setExportState(ctx, null, 'Reload Trends to download this period.');
  }
  setExportState(ctx, token);
}

function enterTrendsLoading(ctx, token) {
  setExportState(ctx, null);
  const doc = getDoc(ctx);
  if (!doc) return;
  rememberTrendActionFocus(ctx, token, doc);

  const hasCommittedSensor = SENSOR_CHART_KEYS.some(k => Boolean(ctx.state.trendCharts?.[k]));
  const sensorState = hasCommittedSensor ? 'refreshing' : 'loading';
  const actionWord = (state) => state === 'loading' ? 'Loading' : 'Refreshing';

  const sensorDomain = getDomainElement(doc, 'sensor');
  if (sensorDomain) {
    sensorDomain.setAttribute('aria-busy', 'true');
    const domainNotes = doc.getElementById('sensor-trends-state') || sensorDomain.querySelector('[data-domain-notes]');
    if (domainNotes) domainNotes.innerHTML = '';
    const domainSummary = doc.getElementById('sensor-insights-grid') || sensorDomain.querySelector('[data-domain-summary]');
    if (domainSummary) domainSummary.innerHTML = '';

    for (const key of SENSOR_CHART_KEYS) {
      const card = getChartCard(doc, key);
      if (card) {
        const title = CHART_TITLES[key] || key;
        const bodyHtml = `<div class="chart-plot-state-body"><span class="chart-state-spinner" aria-hidden="true"></span><span class="chart-plot-state-message">${actionWord(sensorState)} ${escapeHtml(title)}…</span></div>`;
        setCardStateLayer(card, sensorState, bodyHtml);
        const canvas = card.querySelector('canvas');
        if (canvas) canvas.setAttribute('aria-hidden', 'true');
        clearChartSlots(card);
      }
    }
  }

  const announcement = hasCommittedSensor
    ? 'Refreshing sensor trends…'
    : 'Loading sensor trends…';
  announceWorkspaceStatus(doc, announcement);
}

function wireActionButtons(card, ctx, actionType) {
  const btn = card.querySelector('button[data-action]');
  if (!btn) return;
  if (actionType === 'reload') {
    btn.onclick = () => {
      const win = ctx.deps?.window ?? (typeof window !== 'undefined' ? window : null);
      win?.location?.reload();
    };
  } else {
    btn.onclick = () => {
      if (typeof ctx.actions?.loadTrends === 'function') {
        ctx.actions.loadTrends();
      } else if (typeof ctx.deps?.loadTrends === 'function') {
        ctx.deps.loadTrends();
      }
    };
  }
}

function setDomainError(ctx, token, domain, { title = 'Chart unavailable', detail = 'Failed to load data.', action = 'retry' } = {}) {
  if (!isTokenCurrent(ctx, token)) return;
  setExportState(ctx, null, 'Download unavailable.');
  const doc = getDoc(ctx);
  if (!doc) return;

  const domainEl = getDomainElement(doc, domain);
  if (domainEl) domainEl.setAttribute('aria-busy', 'false');

  const keys = SENSOR_CHART_KEYS;
  const btnLabel = action === 'reload' ? '↻ Reload app' : '↻ Retry';
  const actionAttr = action === 'reload' ? 'reload-app' : 'retry-trends';
  let restoreStableFocus = false;

  for (const key of keys) {
    const card = getChartCard(doc, key);
    if (card) {
      const bodyHtml = `<div class="chart-plot-state-body"><strong class="chart-plot-state-title">${escapeHtml(title)}</strong><span class="chart-plot-state-detail">${escapeHtml(detail)}</span><button type="button" class="btn secondary small" data-action="${actionAttr}">${btnLabel}</button></div>`;
      setCardStateLayer(card, 'error', bodyHtml);
      const canvas = card.querySelector('canvas');
      if (canvas) canvas.setAttribute('aria-hidden', 'true');
      wireActionButtons(card, ctx, action);
      restoreStableFocus = clearTerminalChartSlots(card) || restoreStableFocus;
    }
  }

  restoreTrendActionFocus(ctx, token, keys, { action: true });
  if (restoreStableFocus) restoreStableTrendFocus(doc);

  const announcement = `Sensor telemetry error: ${detail}`;
  announceWorkspaceStatus(doc, announcement);
}

function setDomainEmpty(ctx, token, domain, { title = 'No data in this range', detail = 'Choose a wider range or select another date.' } = {}) {
  if (!isTokenCurrent(ctx, token)) return;
  setExportState(ctx, null, 'No readings to download.');
  const doc = getDoc(ctx);
  if (!doc) return;

  const domainEl = getDomainElement(doc, domain);
  if (domainEl) domainEl.setAttribute('aria-busy', 'false');

  const keys = SENSOR_CHART_KEYS;
  let restoreStableFocus = false;
  for (const key of keys) {
    const card = getChartCard(doc, key);
    if (card) {
      const bodyHtml = `<div class="chart-plot-state-body"><strong class="chart-plot-state-title">${escapeHtml(title)}</strong><span class="chart-plot-state-detail">${escapeHtml(detail)}</span></div>`;
      setCardStateLayer(card, 'empty', bodyHtml);
      const canvas = card.querySelector('canvas');
      if (canvas) canvas.setAttribute('aria-hidden', 'true');
      restoreStableFocus = clearTerminalChartSlots(card) || restoreStableFocus;
    }
  }

  restoreTrendActionFocus(ctx, token, keys);
  if (restoreStableFocus) restoreStableTrendFocus(doc);

  const announcement = 'Sensor telemetry empty: no sensor data in range.';
  announceWorkspaceStatus(doc, announcement);
}

function setDomainUnavailable(ctx, token, domain, { title = 'Telemetry unavailable', detail = '' } = {}) {
  if (!isTokenCurrent(ctx, token)) return;
  setExportState(ctx, null, token.range === '2y' ? 'Choose 1y or less to download.' : 'Download unavailable.');
  const doc = getDoc(ctx);
  if (!doc) return;

  const domainEl = getDomainElement(doc, domain);
  if (domainEl) domainEl.setAttribute('aria-busy', 'false');

  const keys = SENSOR_CHART_KEYS;
  let restoreStableFocus = false;
  for (const key of keys) {
    const card = getChartCard(doc, key);
    if (card) {
      const bodyHtml = `<div class="chart-plot-state-body"><strong class="chart-plot-state-title">${escapeHtml(title)}</strong><span class="chart-plot-state-detail">${escapeHtml(detail)}</span></div>`;
      setCardStateLayer(card, 'unavailable', bodyHtml);
      const canvas = card.querySelector('canvas');
      if (canvas) canvas.setAttribute('aria-hidden', 'true');
      restoreStableFocus = clearTerminalChartSlots(card) || restoreStableFocus;
    }
  }

  restoreTrendActionFocus(ctx, token, keys);
  if (restoreStableFocus) restoreStableTrendFocus(doc);

  announceWorkspaceStatus(doc, title);
}

function setCardEmpty(docOrCard, chartKeyOrOptions, maybeOptions) {
  let card;
  let options;
  if (typeof chartKeyOrOptions === 'string') {
    card = getChartCard(docOrCard, chartKeyOrOptions);
    options = maybeOptions || {};
  } else {
    card = docOrCard;
    options = chartKeyOrOptions || {};
  }
  if (!card) return;
  const title = options.title || 'No data in this range';
  const detail = options.detail || 'Choose a wider range or select another date.';
  const bodyHtml = `<div class="chart-plot-state-body"><strong class="chart-plot-state-title">${escapeHtml(title)}</strong><span class="chart-plot-state-detail">${escapeHtml(detail)}</span></div>`;
  setCardStateLayer(card, 'empty', bodyHtml);
  const canvas = card.querySelector('canvas');
  if (canvas) canvas.setAttribute('aria-hidden', 'true');
  const docObj = card.ownerDocument || document;
  if (clearTerminalChartSlots(card)) restoreStableTrendFocus(docObj);
}

function setCardUnavailable(doc, chartKey, { title = 'Unavailable', detail = '' } = {}) {
  const card = getChartCard(doc, chartKey);
  if (!card) return;
  const bodyHtml = `<div class="chart-plot-state-body"><strong class="chart-plot-state-title">${escapeHtml(title)}</strong><span class="chart-plot-state-detail">${escapeHtml(detail)}</span></div>`;
  setCardStateLayer(card, 'unavailable', bodyHtml);
  const canvas = card.querySelector('canvas');
  if (canvas) canvas.setAttribute('aria-hidden', 'true');
  if (clearTerminalChartSlots(card)) restoreStableTrendFocus(doc);
}

function setCardNotes(card, notes = [], type = 'partial') {
  if (!card) return;
  const noteSlot = card.querySelector('[data-chart-slot="notes"]');
  if (!noteSlot) return;
  const filtered = (Array.isArray(notes) ? notes : [notes]).filter(Boolean);
  if (!filtered.length) {
    noteSlot.innerHTML = '';
    noteSlot.removeAttribute('data-chart-note');
    return;
  }
  noteSlot.setAttribute('data-chart-note', type);
  noteSlot.innerHTML = filtered.map(note => {
    if (typeof note === 'object' && note !== null && note.title) {
      return `<div class="chart-state-note"><strong>${escapeHtml(note.title)}.</strong> ${escapeHtml(note.detail || '')}</div>`;
    }
    return `<div class="chart-state-note">${escapeHtml(note)}</div>`;
  }).join('');
}

function createSafeChartRunner(Chart) {
  const attemptedCanvases = new Set();
  const createdCharts = [];

  function destroyRegisteredInstance(canvas) {
    if (!canvas) return;
    try {
      if (typeof Chart?.getChart === 'function') {
        const instance = Chart.getChart(canvas) || (canvas.id ? Chart.getChart(canvas.id) : null);
        instance?.destroy?.();
      }
    } catch (_) {}
  }

  function cleanup() {
    for (const chart of createdCharts) {
      try { chart?.destroy?.(); } catch (_) {}
    }
    createdCharts.length = 0;
    for (const canvas of attemptedCanvases) {
      destroyRegisteredInstance(canvas);
    }
    attemptedCanvases.clear();
  }

  function construct(canvas, config) {
    if (!canvas) {
      cleanup();
      throw new Error('Canvas element is unavailable.');
    }
    let renderCtx = null;
    try {
      renderCtx = typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null;
    } catch (err) {
      cleanup();
      throw new Error(`Failed to acquire 2D rendering context: ${err.message}`);
    }
    if (!renderCtx) {
      cleanup();
      throw new Error('Failed to acquire 2D rendering context.');
    }

    attemptedCanvases.add(canvas);

    let chart = null;
    try {
      chart = new Chart(renderCtx, config);
    } catch (err) {
      cleanup();
      throw err;
    }

    const hasCanvas = chart && (chart.canvas === canvas || chart.canvas != null);
    const hasCtx = chart && (chart.ctx != null || (chart.canvas?.getContext?.('2d') != null));
    const hasDestroy = chart && typeof chart.destroy === 'function';

    if (!chart || !hasCanvas || !hasCtx || !hasDestroy) {
      cleanup();
      throw new Error('Constructed chart did not return a usable canvas and rendering context.');
    }

    createdCharts.push(chart);
    return chart;
  }

  return {
    construct,
    cleanup,
    get charts() {
      return createdCharts;
    }
  };
}

function showModuleLoadError(ctx, token, err) {
  if (!isTokenCurrent(ctx, token)) return;
  setDomainError(ctx, token, 'sensor', {
    title: 'Sensor telemetry unavailable',
    detail: err?.message || 'Module failed to load.',
    action: 'reload'
  });
  const doc = getDoc(ctx);
  announceWorkspaceStatus(doc, 'Application error loading trends modules. Please reload the app.');
}

function settleTrendsTimeout(ctx, token) {
  if (!isTokenCurrent(ctx, token)) return;
  const doc = getDoc(ctx);
  const grid = doc?.getElementById('sensor-trends-grid');
  if (grid) grid.hidden = false;
  const meta = doc?.getElementById('sensor-trends-meta');
  if (meta) meta.textContent = 'Unavailable';

  if (ctx?.state?.trendCharts) {
    destroyTrendCharts(ctx, SENSOR_CHART_KEYS);
  }

  const detail = ctx?.deps?.trendsTimeoutMessage || 'The request timed out. Please retry.';
  setDomainError(ctx, token, 'sensor', {
    title: 'Sensor telemetry unavailable',
    detail,
    action: 'retry'
  });

  try {
    token.abortController?.abort();
  } catch (_) {}
}

function isChartGeometryReady(chart) {
  if (!chart) return false;
  const w = chart.width;
  const h = chart.height;
  if (!(typeof w === 'number' && w > 0 && typeof h === 'number' && h > 0)) return false;
  const area = chart.chartArea;
  if (!area) return false;
  const areaW = typeof area.width === 'number' ? area.width : (area.right - area.left);
  const areaH = typeof area.height === 'number' ? area.height : (area.bottom - area.top);
  return typeof areaW === 'number' && areaW > 0 && typeof areaH === 'number' && areaH > 0;
}

function createChartReadinessPlugin(chartKey, onChartReady) {
  let reported = false;
  return {
    id: `trendReadiness_${chartKey}`,
    afterRender(chart) {
      if (reported) return;
      if (!isChartGeometryReady(chart)) return;
      reported = true;
      onChartReady(chartKey, chart);
    }
  };
}

function registerTrendDraftBatch(ctx, token, domain, drafts) {
  const batchKey = `${token.generation}:${domain}`;
  const batches = ctx.state._pendingTrendDrafts && typeof ctx.state._pendingTrendDrafts === 'object'
    ? ctx.state._pendingTrendDrafts
    : {};
  batches[batchKey] = drafts;
  ctx.state._pendingTrendDrafts = batches;
  return batchKey;
}

function releaseTrendDraftBatch(ctx, batchKey, drafts) {
  const batches = ctx.state._pendingTrendDrafts;
  if (!batches || batches[batchKey] !== drafts) return false;
  delete batches[batchKey];
  if (Object.keys(batches).length === 0) ctx.state._pendingTrendDrafts = null;
  return true;
}

function pendingTrendDraftCharts(ctx) {
  const batches = ctx?.state?._pendingTrendDrafts;
  if (!batches || typeof batches !== 'object') return [];
  return Object.values(batches).flatMap(batch => {
    if (!batch || typeof batch !== 'object') return [];
    if (batch.canvas || typeof batch.resize === 'function') return [batch];
    return Object.values(batch).filter(Boolean);
  });
}

function revealDomainPopulated(ctx, token, domain, { populatedKeys = [], partialKeys = [], emptyKeys = [], unavailableKeys = [], announcement = '' } = {}) {
  if (!isTokenCurrent(ctx, token)) return;
  publishTrendExport(ctx, token, populatedKeys);
  const doc = getDoc(ctx);
  if (!doc) return;

  const domainEl = getDomainElement(doc, domain);
  if (domainEl) domainEl.setAttribute('aria-busy', 'false');

  for (const key of populatedKeys) {
    if (partialKeys.includes(key)) continue;
    const card = getChartCard(doc, key);
    if (card) {
      setCardStateLayer(card, 'populated', '');
      const canvas = card.querySelector('canvas');
      if (canvas) canvas.setAttribute('aria-hidden', 'false');
    }
  }

  for (const key of partialKeys) {
    const card = getChartCard(doc, key);
    if (card) {
      setCardStateLayer(card, 'partial', '');
      const canvas = card.querySelector('canvas');
      if (canvas) canvas.setAttribute('aria-hidden', 'false');
    }
  }

  for (const key of emptyKeys) {
    const card = getChartCard(doc, key);
    if (card) {
      const canvas = card.querySelector('canvas');
      if (canvas) canvas.setAttribute('aria-hidden', 'true');
    }
  }

  for (const key of unavailableKeys) {
    const card = getChartCard(doc, key);
    if (card) {
      const canvas = card.querySelector('canvas');
      if (canvas) canvas.setAttribute('aria-hidden', 'true');
    }
  }

  restoreTrendActionFocus(ctx, token, [...populatedKeys, ...partialKeys, ...emptyKeys, ...unavailableKeys]);

  if (announcement) {
    announceWorkspaceStatus(doc, announcement);
  }
}

export {
  bindTrendExport,
  getChartCard,
  captureTrendRequestToken,
  isTokenCurrent,
  setCardStateLayer,
  clearChartSlots,
  enterTrendsLoading,
  setDomainError,
  setDomainEmpty,
  setDomainUnavailable,
  setCardEmpty,
  setCardUnavailable,
  setCardNotes,
  createSafeChartRunner,
  showModuleLoadError,
  settleTrendsTimeout,
  createChartReadinessPlugin,
  registerTrendDraftBatch,
  releaseTrendDraftBatch,
  pendingTrendDraftCharts,
  revealDomainPopulated
};
