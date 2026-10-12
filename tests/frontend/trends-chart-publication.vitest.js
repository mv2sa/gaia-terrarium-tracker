import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { createInitialAppState } from '../../public/app/app-state.js';
import { captureTrendRequestToken, enterTrendsLoading } from '../../public/app/features/trends/chart-state.js';
import { renderSensorTrendCharts } from '../../public/app/features/trends/sensor-charts.js';
const keys = ['sensorTemp', 'sensorHumidity', 'sensorGradient', 'sensorDelta'];
const ids = ['chart-sensor-temp', 'chart-sensor-humidity', 'chart-sensor-gradient', 'chart-sensor-delta'];
const windowData = { id: 'test-window', mode: 'rolling_24h', range: '1d', timezone: 'UTC', start_at: '2026-06-18T12:00:00Z', end_at: '2026-06-19T12:00:00Z', anchor_at: '2026-06-19T12:00:00Z' };
let ctx, charts, paint, failAt;
const payload = (overrides = {}) => ({
  contract_version: 'sensor-telemetry-v2', window: windowData, range: '1d', aggregation: 'hourly averages',
  probe_series: [{ series_id: 'p1', name: 'Warm side' }, { series_id: 'p2', name: 'Cool side' }],
  buckets: [{ key: '2026-06-18T12:00:00Z', local_date: '2026-06-18', local_time: '12:00', temp_c: 24, humidity_pct: 60, temp_gradient_c: 4, humidity_spread_pct: 10, ambient_temp_delta_c: 2, ambient_humidity_delta_pct: 5, probes: { p1: { temp_c: 26, humidity_pct: 55 }, p2: { temp_c: 22, humidity_pct: 65 } } }],
  metadata: { usable_rows: 24, source_policy: 'server_sensor_authority', ambient_available: true }, ...overrides
});
beforeEach(() => {
  document.body.innerHTML = `<button class="chart-range-chip active" aria-pressed="true">24h</button><p id="trends-workspace-status"></p><section id="sensor-trends-card" aria-busy="true"><span id="sensor-trends-meta">Original metadata</span><div id="sensor-trends-state"></div><div id="sensor-trends-grid">${keys.map((key, i) => `<article ${i === 3 ? 'id="sensor-delta-card"' : ''} class="trend-chart-card" data-chart-key="${key}"><p class="chart-card-meta"></p><div data-chart-slot="series-controls"></div><div class="chart-wrapper"><canvas id="${ids[i]}" aria-hidden="true"></canvas><div data-chart-state-layer></div></div><div data-chart-slot="timeline"></div><div data-chart-slot="notes"></div><p id="chart-summary-${key}" data-chart-slot="summary"></p></article>`).join('')}<div id="sensor-insights-grid"></div></div></section>`;
  HTMLCanvasElement.prototype.getContext = function () { return { canvas: this }; };
  charts = []; failAt = null;
  class Chart {
    constructor(context, config) {
      this.ctx = context; this.canvas = context.canvas; this.config = config; this.data = config.data; this.options = config.options;
      this.width = 300; this.height = 150; this.chartArea = { left: 10, top: 10, right: 290, bottom: 140 };
      this.destroy = vi.fn(() => { this.destroyed = true; }); this.update = vi.fn();
      this.isDatasetVisible = () => true; this.setDatasetVisibility = vi.fn();
      charts.push(this);
      if (charts.length === failAt) throw new Error('Chart failed');
    }
    static getChart(canvas) { return charts.find(chart => chart.canvas === canvas && !chart.destroyed); }
  }
  paint = chart => chart.config.plugins.forEach(plugin => plugin.afterRender?.(chart));
  ctx = { state: { ...createInitialAppState(), activeTerrarium: 'custom', selectedDate: '2026-06-19', currentConfig: { temperatureUnit: 'c' }, currentConfigTerrarium: 'custom', currentBaselineAuthorityAvailable: true }, deps: { document, Chart, cssChartColor: (_, fallback) => fallback, readThemeColor: (_, fallback) => fallback }, actions: { showToast: vi.fn() } };
});
afterEach(() => { localStorage.clear(); vi.restoreAllMocks(); });
function start(data = payload(), options = {}) {
  const token = captureTrendRequestToken(ctx);
  enterTrendsLoading(ctx, token);
  return renderSensorTrendCharts(ctx, data, {}, null, { token, ...options });
}
it('publishes only after every required chart paints and preserves immutable Fahrenheit units', async () => {
  ctx.state.currentConfig.temperatureUnit = 'f';
  const pending = start();
  expect(charts).toHaveLength(4);
  expect(Object.values(ctx.state.trendCharts).filter(Boolean)).toHaveLength(0);
  expect(charts[0].data.datasets[0].label).toContain('°F');
  expect(charts[0].data.datasets[0].data).toEqual([75]);
  charts.slice(0, 3).forEach(paint);
  expect(document.getElementById('sensor-trends-card').getAttribute('aria-busy')).toBe('true');
  paint(charts[3]); await pending;
  expect(document.querySelectorAll('[data-chart-state="populated"]')).toHaveLength(4);
  expect(document.getElementById('chart-summary-sensorTemp').textContent).toContain('75 °F');
});
it('lets stale generations destroy only their own unpublished drafts', async () => {
  const old = start(); const oldCharts = [...charts];
  const fresh = start(); const freshCharts = charts.slice(4);
  expect(oldCharts.every(chart => chart.destroyed)).toBe(true);
  oldCharts.forEach(paint);
  expect(Object.values(ctx.state.trendCharts).filter(Boolean)).toHaveLength(0);
  freshCharts.forEach(paint); await Promise.all([old, fresh]);
  expect(freshCharts.every(chart => !chart.destroyed)).toBe(true);
  expect(ctx.state._pendingTrendDrafts).toBeNull();
});
it('cleans failed registered chart instances and exposes reload controls', async () => {
  failAt = 2;
  await start();
  expect(charts.every(chart => chart.destroyed)).toBe(true);
  expect(document.querySelector('[data-chart-state-layer]').dataset.chartState).toBe('error');
  expect(document.body.textContent).toContain('Reload app');
});
it('keeps missing room reference visible while the three other charts publish', async () => {
  const pending = start(payload({ metadata: { ambient_available: false } }));
  expect(charts).toHaveLength(3); charts.forEach(paint); await pending;
  const card = document.getElementById('sensor-delta-card');
  expect(card.hidden).toBe(false);
  expect(card.dataset.chartOutcome).toBe('unavailable');
  expect(card.textContent).toContain('Room reference unavailable');
});
it('discloses partial restored-cache coverage on every affected card', async () => {
  const pending = start(payload({ metadata: { ambient_available: true, cache_partial: true, cache_days: 18, cache_expected_days: 30 } }));
  charts.forEach(paint); await pending;
  for (const key of keys) {
    const card = document.querySelector(`[data-chart-key="${key}"]`);
    expect(card.dataset.chartOutcome).toBe('partial');
    expect(card.querySelector('[data-chart-slot="notes"]').textContent).toContain('18 of 30');
  }
});
it('suppresses unverified targets and related insight claims', async () => {
  ctx.state.currentBaselineAuthorityAvailable = false;
  const pending = start(payload(), { baselineAvailable: false });
  expect(charts[0].options.plugins.telemetryOverlays.targetBands).toEqual([]);
  charts.forEach(paint); await pending;
  expect(document.body.textContent).toContain('Target authority unavailable');
  expect(document.getElementById('sensor-insights-grid').textContent).not.toContain('% temp buckets in range');
});
it('classifies a single-probe temperature-only result without inventing humidity or zero gradients', async () => {
  const pending = start(payload({ probe_series: [{ series_id: 'p1', name: 'Warm' }], buckets: [{ temp_c: 25.5, humidity_pct: null, probes: { p1: { temp_c: 25.5 } } }] }));
  expect(charts).toHaveLength(1); charts.forEach(paint); await pending;
  expect(document.querySelector('[data-chart-key="sensorHumidity"]').dataset.chartOutcome).toBe('empty');
  expect(document.querySelector('[data-chart-key="sensorGradient"]').dataset.chartOutcome).toBe('unavailable');
  expect(document.body.textContent).not.toContain('Max temp gradient 0');
});
it.each(['no_sensors', 'no_data'])('settles empty %s results without creating charts', async reason => {
  await start(payload({ buckets: [], probe_series: [], metadata: { reason, ambient_available: false } }));
  expect(charts).toHaveLength(0);
  expect(document.getElementById('sensor-trends-card').getAttribute('aria-busy')).toBe('false');
  expect(document.querySelector('[data-chart-key="sensorTemp"]').dataset.chartOutcome).toBe('empty');
  expect(document.getElementById('sensor-delta-card').dataset.chartOutcome).toBe('unavailable');
});
