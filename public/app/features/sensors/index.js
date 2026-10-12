/* v8 ignore start -- Sensors DOM orchestration seam extracted from public/app.js; covered by smoke and app integration tests. */
import { renderSensorTrendCharts as renderSensorTrendChartsWithContext } from '../trends/index.js';

let activeCtx = null;

export function init(ctx) {
  activeCtx = ctx;
  return ctx;
}

function renderSensorTrendCharts(data, baseline = {}, comparison = null) {
  return renderSensorTrendChartsWithContext(activeCtx, data, baseline, comparison);
}

export { renderSensorTrendCharts };
