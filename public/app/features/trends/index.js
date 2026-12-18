/* v8 ignore start -- Trends tab orchestration extracted from public/app.js; covered by smoke/visual and app integration tests. */
import { bind as bindTrendControls, attachSeriesControls } from './chart-controls.js';
import { chartPalette, cssChartColor } from './chart-style.js';
import { classifyResidentContext } from '../../domain/resident-context.js';
import {
  bindTrendExport,
  captureTrendRequestToken,
  enterTrendsLoading,
  isTokenCurrent,
  settleTrendsTimeout,
  showModuleLoadError
} from './chart-state.js';

const TRENDS_LOAD_TIMEOUT_MS = 30000;

// The authority transport & sequencing orchestration and chart renderers are only ever reached
// from the async load paths below, which already await network responses. Importing them dynamically keeps
// them out of the main app chunk without changing when anything renders.
const importAuthorityTransport = () => import('./authority-transport.js');
const importSensorCharts = () => import('./sensor-charts.js');

async function renderSensorTrendCharts(...args) {
  return (await importSensorCharts()).renderSensorTrendCharts(...args);
}

function init(ctx) {
  return ctx;
}

function bind(ctx) {
  bindTrendControls(ctx);
  bindTrendExport(ctx);
}

function updateSensorTrendsVisibility(ctx) {
  const doc = ctx?.deps?.document ?? (typeof document !== 'undefined' ? document : null);
  const card = doc?.getElementById('sensor-trends-card');
  if (!card) return false;
  card.hidden = false;
  return true;
}

function unwrapBaselineResponse(payload, fallback = null) {
  const classified = classifyResidentContext(payload);
  return classified ? classified.data : (payload ?? fallback);
}

async function loadTrends(ctx, options = {}) {
  const token = options?.token || captureTrendRequestToken(ctx);
  if (!options?.token) enterTrendsLoading(ctx, token);

  const timeoutMs = ctx?.deps?.trendsLoadTimeoutMs ?? TRENDS_LOAD_TIMEOUT_MS;
  const scheduleTimer = ctx?.deps?.setTimeout ?? setTimeout;
  const cancelTimer = ctx?.deps?.clearTimeout ?? clearTimeout;
  let timerId = null;

  const clearTimer = () => {
    if (timerId !== null) {
      cancelTimer(timerId);
      if (ctx?.state?._trendsLoadTimer === timerId) {
        ctx.state._trendsLoadTimer = null;
      }
      timerId = null;
    }
  };

  token.signal?.addEventListener?.('abort', clearTimer, { once: true });

  timerId = scheduleTimer(() => {
    if (ctx?.state?._trendsLoadTimer === timerId) {
      ctx.state._trendsLoadTimer = null;
    }
    timerId = null;
    if (!isTokenCurrent(ctx, token)) return;
    settleTrendsTimeout(ctx, token);
  }, timeoutMs);
  if (ctx?.state) {
    ctx.state._trendsLoadTimer = timerId;
  }

  let transport;
  try {
    const loadAuthorityTransport = ctx?.deps?.importAuthorityTransport || importAuthorityTransport;
    transport = await loadAuthorityTransport();
  } catch (err) {
    clearTimer();
    if (!isTokenCurrent(ctx, token)) return;
    showModuleLoadError(ctx, token, err);
    return;
  }

  if (!isTokenCurrent(ctx, token)) {
    clearTimer();
    return;
  }

  try {
    return await transport.loadTrends(ctx, { token });
  } finally {
    clearTimer();
  }
}

export {
  init,
  bind,
  loadTrends,
  updateSensorTrendsVisibility,
  renderSensorTrendCharts,
  unwrapBaselineResponse,
  attachSeriesControls,
  cssChartColor,
  chartPalette,
  TRENDS_LOAD_TIMEOUT_MS
};
