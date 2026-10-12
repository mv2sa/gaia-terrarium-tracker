/* v8 ignore start -- Trends tab orchestration extracted from public/app.js; covered by smoke/visual and app integration tests. */
import { bind as bindTrendControls, attachSeriesControls } from './chart-controls.js';
import { chartPalette, cssChartColor } from './chart-style.js';
import { classifyResidentContext } from '../../domain/resident-context.js';
import {
  captureTrendRequestToken,
  enterTrendsLoading,
  showModuleLoadError
} from './chart-state.js';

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

async function loadTrends(ctx) {
  const token = captureTrendRequestToken(ctx);
  enterTrendsLoading(ctx, token);

  let transport;
  try {
    const loadAuthorityTransport = ctx?.deps?.importAuthorityTransport || importAuthorityTransport;
    transport = await loadAuthorityTransport();
  } catch (err) {
    showModuleLoadError(ctx, token, err);
    return;
  }
  return transport.loadTrends(ctx, { token });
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
  chartPalette
};
