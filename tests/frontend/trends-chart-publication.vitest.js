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
  expect(charts[0].data.datasets[0].data).toEqual([75.2]);
  charts.slice(0, 3).forEach(paint);
  expect(document.getElementById('sensor-trends-card').getAttribute('aria-busy')).toBe('true');
  paint(charts[3]); await pending;
  expect(document.querySelectorAll('[data-chart-state="populated"]')).toHaveLength(4);
  expect(document.getElementById('chart-summary-sensorTemp').textContent).toContain('75.2 °F');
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
it('cleans only the failed chart, waits for its siblings to paint and offers one reload', async () => {
  failAt = 2;
  const pending = start();
  expect(charts).toHaveLength(4);
  expect(charts[1].destroy).toHaveBeenCalledOnce();
  const others = [charts[0], charts[2], charts[3]];
  others.slice(0, 2).forEach(paint);
  expect(document.getElementById('sensor-trends-card').getAttribute('aria-busy')).toBe('true');
  paint(others[2]);
  await pending;
  expect(others.every(chart => !chart.destroyed)).toBe(true);
  expect(document.querySelectorAll('[data-chart-state="populated"]')).toHaveLength(3);
  expect(document.querySelector('[data-chart-key="sensorHumidity"]').dataset.chartOutcome).toBe('unavailable');
  expect(document.getElementById('chart-sensor-humidity').getAttribute('aria-hidden')).toBe('true');
  expect(document.querySelectorAll('#sensor-trends-state [data-action="reload-app"]')).toHaveLength(1);
  expect(document.getElementById('trends-workspace-status').textContent).toContain('partially loaded');
  expect(ctx.state._pendingTrendDrafts).toBeNull();
});
it('keeps missing room reference visible while the three other charts publish', async () => {
  const pending = start(payload({ metadata: { ambient_available: false } }));
  expect(charts).toHaveLength(3); charts.forEach(paint); await pending;
  const card = document.getElementById('sensor-delta-card');
  expect(card.hidden).toBe(false);
  expect(card.dataset.chartOutcome).toBe('unavailable');
  expect(card.textContent).toContain('Room reference unavailable');
});
it('distinguishes a restored room reference from the live enclosure history', async () => {
  const pending = start(payload({ metadata: { source_policy: 'pi_sensor_history', ambient_available: true,
    ambient_source: 'restored_sensor_cache', cache_partial: true, cache_days: 1, cache_expected_days: 4 } }));
  charts.forEach(paint); await pending;
  expect(document.getElementById('sensor-trends-meta').textContent).toContain('live sensor history');
  const notice = document.getElementById('sensor-trends-state').textContent;
  expect(notice).toContain('Room Reference uses restored history.');
  expect(notice).not.toContain('1 of 4');
  expect(document.querySelector('[data-chart-key="sensorTemp"]').dataset.chartOutcome).not.toBe('partial');
});

it.each([true, false])('attributes a restored reference only when a comparison delta is plotted (%s)', async available => {
  ctx.state.activeTrendComparison = 'previous_day';
  const current = payload();
  current.buckets[0].window_offset_ms = 0;
  current.comparison = {
    window: { key: 'previous_day' },
    buckets: [{ window_offset_ms: 0, temp_c: 22, ambient_temp_delta_c: available ? 1 : null }],
    metadata: { source_policy: 'pi_sensor_history', ambient_available: true, ambient_source: 'restored_sensor_cache' }
  };
  const pending = start(current);
  charts.forEach(paint); await pending;
  const note = document.getElementById('sensor-trends-state').textContent;
  expect(note.includes('Comparison Room Reference uses restored history.')).toBe(available);
  expect(note).not.toContain('Comparison unavailable');
  expect(document.getElementById('sensor-trends-meta').textContent).toContain('server authority');
});

it.each(['current', 'prior', 'unavailable'])('isolates %s room coverage from the enclosure and the other period', async mode => {
  ctx.state.activeTrendComparison = 'previous_day';
  const current = payload();
  const room = { source_policy: 'pi_sensor_history', ambient_source: 'restored_sensor_cache', ambient_available: true,
    ambient_cache_partial: true, ambient_cache_days: 1, ambient_cache_expected_days: 7 };
  current.buckets[0].window_offset_ms = 0;
  if (mode === 'current') Object.assign(current.metadata, room);
  current.comparison = { window: { key: 'previous_day' },
    buckets: [{ window_offset_ms: 0, temp_c: 22, ambient_temp_delta_c: 1, ambient_humidity_delta_pct: 2 }],
    metadata: mode === 'prior' ? room : { ambient_available: mode !== 'unavailable' } };
  const pending = start(current);
  charts.forEach(paint); await pending;
  const delta = document.getElementById('sensor-delta-card');
  const note = document.getElementById('sensor-trends-state').textContent;
  const partial = mode !== 'unavailable';
  expect(delta.dataset.chartOutcome).toBe(partial ? 'partial' : 'populated');
  expect(delta.querySelector('[data-chart-slot="notes"]').textContent.includes('1 of 7')).toBe(partial);
  expect(note).toContain(mode === 'current' ? 'Room Reference' : 'Comparison Room Reference');
  expect(note).toContain(partial ? '1 of 7' : 'unavailable');
  expect(charts[3].data.datasets.some(ds => ds.comparison)).toBe(partial);
  expect(charts[0].data.datasets.some(ds => ds.comparison)).toBe(true);
  for (const key of keys.slice(0, 3)) expect(document.querySelector(`[data-chart-key="${key}"]`).dataset.chartOutcome).toBe('populated');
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
