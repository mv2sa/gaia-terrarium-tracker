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
  const canvas = card.querySelector('canvas');
  canvas?.removeAttribute('aria-label');
  canvas?.removeAttribute('aria-describedby');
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

function stableTrendControl(doc) {
  return doc?.querySelector('[data-trend-range][aria-pressed="true"]') ||
    doc?.querySelector('.chart-range-chip[aria-pressed="true"]') || doc?.getElementById('trend-comparison-select');
}

function restoreStableTrendFocus(doc) {
  return focusWithoutScroll(stableTrendControl(doc));
}

function rememberTrendActionFocus(ctx, token, doc) {
  const active = doc?.activeElement;
  if (!active?.matches?.('button[data-action="retry-trends"], button[data-action="reload-app"]')) return;
  ctx.state._trendFocusRestore = { generation: token.generation };
}

function focusWithoutScroll(target) {
  if (!target || typeof target.focus !== 'function') return false;
  try { target.focus({ preventScroll: true }); } catch (_) { target.focus(); }
  return true;
}

function restoreTrendActionFocus(ctx, token, { action = false } = {}) {
  const pending = ctx.state._trendFocusRestore;
  if (!pending || pending.generation !== token.generation) return;
  const doc = getDoc(ctx);
  const active = doc?.activeElement;
  if (active && active !== doc.body && active !== doc.documentElement) {
    ctx.state._trendFocusRestore = null;
    return;
  }
  const target = action
    ? doc?.querySelector('#sensor-trends-state button[data-action]')
    : stableTrendControl(doc);
  if (focusWithoutScroll(target)) ctx.state._trendFocusRestore = null;
}

function setExportState(ctx, snapshot, message = '') {
  const doc = getDoc(ctx);
  const button = doc?.getElementById('trend-download');
  const format = doc?.getElementById('trend-export-format');
  const status = doc?.getElementById('trend-export-status');
  ctx.state.trendExportSnapshot = snapshot;
  ctx.state.trendExportPending = null;
  if (!button || !format || !status) return;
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

function retireResult(ctx, meta = '', { refreshing = false } = {}) {
  ctx.state.currentTrendBuckets = [];
  ctx.state.currentTrendWindow = null;
  ctx.state.currentEnvironmentEvents = null;
  if (!refreshing && ctx.state.trendCharts) destroyTrendCharts(ctx, SENSOR_CHART_KEYS);
  const doc = getDoc(ctx);
  const metadata = doc?.getElementById('sensor-trends-meta');
  if (metadata) metadata.textContent = meta;
  for (const id of ['sensor-trends-state', 'sensor-insights-grid']) {
    const el = doc?.getElementById(id);
    if (el) el.textContent = '';
  }
}

function leaveTrends(ctx) {
  ctx.state.trendsFetchGeneration = (ctx.state.trendsFetchGeneration || 0) + 1;
  ctx.state.trendsAbortController?.abort();
  ctx.state.trendsAbortController = null;
  ctx.state._trendFocusRestore = null;
  setExportState(ctx, null);
  retireResult(ctx);
  const doc = getDoc(ctx);
  const status = getWorkspaceStatus(doc);
  if (status) status.textContent = '';
  getDomainElement(doc, 'sensor')?.setAttribute('aria-busy', 'false');
  for (const key of SENSOR_CHART_KEYS) {
    const card = getChartCard(doc, key);
    clearTerminalChartSlots(card);
    setCardStateLayer(card, 'unavailable', '');
    card?.querySelector('canvas')?.setAttribute('aria-hidden', 'true');
  }
}

function enterTrendsLoading(ctx, token) {
  setExportState(ctx, null);
  const doc = getDoc(ctx);
  if (!doc) return;
  rememberTrendActionFocus(ctx, token, doc);

  const hasCommittedSensor = SENSOR_CHART_KEYS.some(k => Boolean(ctx.state.trendCharts?.[k]));
  retireResult(ctx, '', { refreshing: true });
  const sensorState = hasCommittedSensor ? 'refreshing' : 'loading';
  const actionWord = (state) => state === 'loading' ? 'Loading' : 'Refreshing';

  const sensorDomain = getDomainElement(doc, 'sensor');
  if (sensorDomain) {
    sensorDomain.setAttribute('aria-busy', 'true');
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

function showRecovery(ctx, title, detail, action) {
  const state = getDoc(ctx)?.getElementById('sensor-trends-state');
  if (!state) return;
  const reload = action === 'reload';
  const notice = state.ownerDocument.createElement('div');
  notice.className = 'chart-state-card sensor-trends-note';
  notice.innerHTML = `
    <strong>${escapeHtml(title)}</strong> ${escapeHtml(detail)}
    <button type="button" class="btn secondary small" data-action="${reload ? 'reload-app' : 'retry-trends'}">↻ ${reload ? 'Reload app' : 'Retry'}</button>`;
  state.appendChild(notice);
  wireActionButtons(notice, ctx, action);
}

function setDomainError(ctx, token, domain, { title = 'Chart unavailable', detail = 'Failed to load data.', action = 'retry' } = {}) {
  if (!isTokenCurrent(ctx, token)) return;
  retireResult(ctx, 'Unavailable');
  setExportState(ctx, null, 'Download unavailable.');
  const doc = getDoc(ctx);
  if (!doc) return;

  const domainEl = getDomainElement(doc, domain);
  if (domainEl) domainEl.setAttribute('aria-busy', 'false');

  const keys = SENSOR_CHART_KEYS;
  showRecovery(ctx, title, detail, action);
  let restoreStableFocus = false;

  for (const key of keys) {
    const card = getChartCard(doc, key);
    if (card) {
      const bodyHtml = `<strong class="chart-plot-state-title">${escapeHtml(CHART_TITLES[key])} unavailable</strong>`;
      setCardStateLayer(card, 'error', bodyHtml);
      const canvas = card.querySelector('canvas');
      if (canvas) canvas.setAttribute('aria-hidden', 'true');
      restoreStableFocus = clearTerminalChartSlots(card) || restoreStableFocus;
    }
  }

  restoreTrendActionFocus(ctx, token, { action: true });
  if (restoreStableFocus) restoreStableTrendFocus(doc);

  announceWorkspaceStatus(doc, `${title} ${detail}`);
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

  restoreTrendActionFocus(ctx, token);
  if (restoreStableFocus) restoreStableTrendFocus(doc);

  const announcement = 'Sensor telemetry empty: no sensor data in range.';
  announceWorkspaceStatus(doc, announcement);
}

function setDomainUnavailable(ctx, token, domain, { title = 'Telemetry unavailable', detail = '' } = {}) {
  if (!isTokenCurrent(ctx, token)) return;
  retireResult(ctx);
  setExportState(ctx, null, token.range === '2y' ? 'Choose 1y or less to download.' : 'Download unavailable.');
  const doc = getDoc(ctx);
  if (!doc) return;

  const domainEl = getDomainElement(doc, domain);
  if (domainEl) domainEl.setAttribute('aria-busy', 'false');
  const state = doc.getElementById('sensor-trends-state');
  if (state) state.innerHTML = `<div class="chart-state-card sensor-trends-note"><strong>${escapeHtml(title)}</strong> ${escapeHtml(detail)}</div>`;

  const keys = SENSOR_CHART_KEYS;
  let restoreStableFocus = false;
  for (const key of keys) {
    const card = getChartCard(doc, key);
    if (card) {
      const bodyHtml = `<strong class="chart-plot-state-title">${escapeHtml(CHART_TITLES[key])} unavailable</strong>`;
      setCardStateLayer(card, 'unavailable', bodyHtml);
      const canvas = card.querySelector('canvas');
      if (canvas) canvas.setAttribute('aria-hidden', 'true');
      restoreStableFocus = clearTerminalChartSlots(card) || restoreStableFocus;
    }
  }

  restoreTrendActionFocus(ctx, token);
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

function showModuleLoadError(ctx, token) {
  if (!isTokenCurrent(ctx, token)) return;
  setDomainError(ctx, token, 'sensor', {
    title: 'Sensor telemetry unavailable',
    detail: 'Chart module failed to load. Please reload the app.',
    action: 'reload'
  });
}

function settleTrendsTimeout(ctx, token) {
  if (!isTokenCurrent(ctx, token)) return;
  const doc = getDoc(ctx);
  const grid = doc?.getElementById('sensor-trends-grid');
  if (grid) grid.hidden = false;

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

  restoreTrendActionFocus(ctx, token);

  if (announcement) {
    announceWorkspaceStatus(doc, announcement);
  }
}

export {
  leaveTrends,
  showRecovery,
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
  showModuleLoadError,
  settleTrendsTimeout,
  registerTrendDraftBatch,
  releaseTrendDraftBatch,
  pendingTrendDraftCharts,
  revealDomainPopulated
};
