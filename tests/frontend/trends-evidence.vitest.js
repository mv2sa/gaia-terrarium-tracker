import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createInitialAppState } from '../../public/app/app-state.js';
import { normalizeEnvironmentTargets } from '../../public/app/domain/environment-targets.js';
import { loadTrends } from '../../public/app/features/trends/authority-transport.js';
import { loadTrends as loadWorkspace } from '../../public/app/features/trends/index.js';
import * as state from '../../public/app/features/trends/chart-state.js';
import { prepareSensorChartConfig, renderSensorInsights } from '../../public/app/features/trends/sensor-chart-builders.js';

let ctx;
const buckets = [
  { temp_c: 25.25, humidity_pct: null, temp_gradient_c: 0.2, ambient_temp_delta_c: -0.1 },
  { temp_c: 25, humidity_pct: 0 }, { temp_c: 20, humidity_pct: 45 }, { temp_c: null, humidity_pct: null }
];
const text = () => document.getElementById('sensor-insights-grid').textContent;
const targets = { temperature_day: { min_c: 20, max_c: 25 }, humidity: { min_pct: 0, max_pct: 50 } };
function prepare(environment_targets, unit = 'c') {
  const token = { unit };
  const baseline = { environment_targets };
  const config = prepareSensorChartConfig(ctx, { token, buckets, baseline, baselineAvailable: true, overlayPrefs: { targets: true } });
  renderSensorInsights(ctx, { buckets }, config.targets, [], baseline, { token });
  return config;
}
beforeEach(() => {
  document.body.innerHTML = `<p id="trends-workspace-status"></p><section id="sensor-trends-card">
    <span id="sensor-trends-meta"></span><div id="sensor-trends-state"></div><div id="sensor-insights-grid"></div>
    <article class="trend-chart-card" data-chart-key="sensorTemp">
      <div data-chart-slot="series-controls"></div><canvas></canvas><div data-chart-state-layer></div>
    </article></section>`;
  ctx = {
    state: { ...createInitialAppState(), activeTerrarium: 'fixture', currentConfigTerrarium: 'fixture',
      currentConfig: { temperatureUnit: 'c' }, activeTrendRange: '7d' },
    deps: { document, readThemeColor: (_, fallback) => fallback, temperatureUnit: () => 'f', convertTempC: () => 99 },
    actions: { showToast: vi.fn() }
  };
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

it.each([null, undefined, '', '   ', 'oops', '0x10', [], false, Infinity])('excludes missing or invalid endpoints (%j) from bands and statistics', value => {
  const t = { min_c: value, max_c: 28 };
  const h = { min_pct: 0, max_pct: value };
  const result = prepare({ temperature_day: t, temperature_night: t, temperature_basking: t, humidity: h });
  expect(result.tempTargetBand).toEqual([]);
  expect(result.humidityTargetBand).toEqual([]);
  expect(text()).toContain('No target set');
  expect(text()).not.toMatch(/% .*buckets in range|basking/);
});

it('keeps explicit zeroes, absent legacy bands and cleared modern ranges distinct', () => {
  expect(normalizeEnvironmentTargets().tempDay).toBeNull();
  const zero = prepare({ temperature_day: { min_c: '0', max_c: 0 }, humidity: { min_pct: 0, max_pct: '0' } });
  for (const bands of [zero.tempTargetBand, zero.humidityTargetBand]) expect(bands[0]).toMatchObject({ min: 0, max: 0 });
  expect(prepare({ ...targets, humidity_day: null, humidity_night: { min_pct: null, max_pct: null } }).humidityTargetBand).toEqual([]);
  expect(prepare({ ...targets, humidity_day: { min_pct: 40, max_pct: 55 }, humidity_night: { min_pct: 50, max_pct: 60 } }).humidityTargetBand).toEqual([]);
});

it.each(['c', 'f'])('scores finite means in Celsius before %s presentation and preserves small deltas', unit => {
  const config = prepare(targets, unit);
  expect(config.tempTargetBand[0]).toMatchObject(unit === 'f' ? { min: 68, max: 77 } : { min: 20, max: 25 });
  expect(text()).toContain('67% of 3 temperature buckets in range');
  expect(text()).toContain('100% of 2 humidity buckets in range');
  expect(text()).toContain(unit === 'f' ? '0.36 °F' : '0.2 °C');
  expect(text()).toContain(unit === 'f' ? '-0.18 °F' : '-0.1 °C');
});

it.each(['c', 'f'])('displays cancellation noise as zero while preserving a measured small difference in %s', unit => {
  const delta = (20.1 + 20.3) / 2 - 20.2;
  const humidity = (60.1 + 60.2) / 2 - 60.15;
  const row = { ambient_temp_delta_c: delta, ambient_humidity_delta_pct: -humidity, humidity_spread_pct: 0.00001 };
  renderSensorInsights(ctx, { buckets: [row] }, {}, [], {}, { token: { unit } });
  expect(text()).toContain(`Enclosure 0 °${unit.toUpperCase()} vs room · 0% RH`);
  expect(text()).toContain('0.00001% RH');
  expect(row.ambient_temp_delta_c).toBe(delta);
});

it('does not display a measured nonzero difference as zero', () => {
  renderSensorInsights(ctx, { buckets: [{ temp_gradient_c: 0.002, ambient_temp_delta_c: -0.004 }] }, {}, [], {}, { token: { unit: 'c' } });
  expect(text()).toContain('0.002 °C');
  expect(text()).toContain('-0.004 °C');
});

it('applies distinct night and day targets to the same local buckets as the bands', () => {
  ctx.state.activeTrendRange = '1d';
  const rows = [{ local_time: '03:00', temp_c: 0, humidity_pct: 0 },
    { local_time: '14:00', temp_c: 25.25, humidity_pct: null }];
  const baseline = { environment_targets: { ...targets, temperature_night: { min_c: 0, max_c: 10 },
    humidity_day: { min_pct: 40, max_pct: 55 }, humidity_night: { min_pct: 0, max_pct: 5 } } };
  const config = prepareSensorChartConfig(ctx, { token: { unit: 'f' }, buckets: rows, baseline,
    baselineAvailable: true, overlayPrefs: { targets: true } });
  expect(config.tempTargetBand[0].segments.map(s => s.min)).toEqual([32, 68]);
  expect(config.humidityTargetBand[0].segments.map(s => s.min)).toEqual([0, 40]);
  renderSensorInsights(ctx, { buckets: rows }, config.targets, [], baseline, { token: { unit: 'f' } });
  expect(text()).toContain('50% of 2 temperature buckets in range');
  expect(text()).toContain('100% of 1 humidity bucket in range');
});

it.each([['90d', '2026-03-05', '2026-03-08T08:00:00Z', '2026-03-08'],
  ['1y', '2026-03-05', '2026-04-01T07:00:00Z', '2026-04-01']])('shows both actual boundaries of a clipped %s average', (range, start, ends_at, end) => {
  ctx.state.activeTrendRange = range;
  const rows = [{ local_date: start, starts_at: '2026-03-05T08:00:00Z', ends_at, window_offset_index: 0 }];
  const sensorComparison = { buckets: [{ starts_at: '2026-02-26T08:00:00Z', ends_at: '2026-03-01T08:00:00Z', window_offset_index: 0 }] };
  const { tooltipOptions } = prepareSensorChartConfig(ctx, { buckets: rows, baseline: {},
    overlayPrefs: {}, sensorComparison, window: { range, timezone: 'America/Los_Angeles' } });
  const title = tooltipOptions.callbacks.title([{ dataIndex: 0 }]);
  expect(title).toContain(start);
  expect(title).toContain(end);
  expect(title).toContain('exclusive');
  expect(title).toContain('America/Los_Angeles');
  expect(title).toMatch(/12:00 AM|00:00/);
  expect(title).not.toContain('Comparison');
  const both = tooltipOptions.callbacks.title([{ dataIndex: 0, dataset: { comparison: true } }]);
  expect(both).toContain('Comparison: 2026-02-26');
  expect(both).toContain('2026-03-01');
});

it('keeps the unit snapshot and current evidence when comparison identity fails', async () => {
  const window = { id: 'primary', anchor_at: '2026-06-19T12:00:00Z', comparison: { key: 'previous_week', id: 'expected' } };
  ctx.state.activeTrendComparison = 'previous_week';
  const render = vi.fn();
  ctx.deps.importSensorCharts = async () => ({ renderSensorTrendCharts: render });
  vi.stubGlobal('fetch', vi.fn(async url => {
    ctx.state.currentConfig.temperatureUnit = 'f';
    return { ok: true, json: async () => url.startsWith('/api/sensor-trends')
      ? { contract_version: 'sensor-telemetry-v2', window, buckets, comparison: { window: { id: 'wrong' }, buckets } }
      : { window } };
  }));
  await loadTrends(ctx);
  expect(render).toHaveBeenCalledOnce();
  const [, data, , comparison, { token }] = render.mock.calls[0];
  expect(token.unit).toBe('c');
  expect(data.buckets).toBe(buckets);
  expect(data.comparison).toBeNull();
  expect(comparison).toBeNull();
});

it('cancels a delayed request on exit and retires published metadata, charts and announcements', async () => {
  const chart = { destroy: vi.fn() };
  ctx.state.trendCharts.sensorTemp = chart;
  ctx.state.currentTrendWindow = { id: 'old' };
  document.getElementById('sensor-trends-meta').textContent = 'old';
  let reject;
  vi.stubGlobal('fetch', vi.fn(() => new Promise((_, fail) => { reject = fail; })));
  const pending = loadTrends(ctx);
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
  const { signal } = fetch.mock.calls[0][1];
  state.leaveTrends(ctx);
  expect(signal.aborted).toBe(true);
  reject(new Error('private'));
  await pending;
  expect(chart.destroy).toHaveBeenCalledOnce();
  expect(ctx.state.currentTrendWindow).toBeNull();
  expect(document.getElementById('sensor-trends-meta').textContent).toBe('');
  expect(document.getElementById('trends-workspace-status').textContent).toBe('');
  expect(ctx.actions.showToast).not.toHaveBeenCalled();
});

it.each(['timeout', 'unsupported', 'exit'])('retires stale work on %s without delayed error messages', async mode => {
  vi.useFakeTimers();
  let reject;
  ctx.deps.importAuthorityTransport = () => new Promise((_, fail) => { reject = fail; });
  const request = loadWorkspace(ctx);
  const live = document.getElementById('trends-workspace-status');
  const signal = ctx.state.trendsAbortController.signal;
  if (mode === 'unsupported') {
    ctx.state.activeTrendRange = '2y';
    await loadTrends(ctx);
  }
  expect(live.textContent.includes('limited to 1 year')).toBe(mode === 'unsupported');
  if (mode !== 'timeout') state.leaveTrends(ctx);
  const observer = new MutationObserver(() => {});
  observer.observe(live, { childList: true });
  vi.advanceTimersByTime(31000);
  expect(observer.takeRecords()).toHaveLength(mode === 'timeout' ? 1 : 0);
  observer.disconnect();
  reject(new Error('private diagnostics'));
  await request;
  expect(signal.aborted).toBe(true);
  expect(ctx.state._trendsLoadTimer).toBeNull();
  expect(document.body.textContent).not.toContain('private');
  expect(document.querySelectorAll('[data-action="retry-trends"]')).toHaveLength(mode === 'timeout' ? 1 : 0);
  if (mode === 'timeout') expect(live.textContent).toContain('timed out');
  else expect(live.textContent).toBe('');
});
