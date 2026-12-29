import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { loadTrends, windowsMatch, ensureTerrariumConfig, unwrapBaselineResponse, trendRequestContextIsCurrent } from '../../public/app/features/trends/authority-transport.js';
import { createInitialAppState } from '../../public/app/app-state.js';

const windowData = { id: 'custom-window', start_at: '2026-09-05T12:00:00Z', end_at: '2026-09-06T12:00:00Z', anchor_at: '2026-09-06T12:00:00Z', mode: 'rolling_24h', timezone: 'UTC' };
const payload = () => ({ contract_version: 'sensor-telemetry-v2', window: windowData, buckets: [] });
let ctx;
let render;
beforeEach(() => {
  document.body.innerHTML = `<p id="trends-workspace-status"></p><section id="sensor-trends-card"><span id="sensor-trends-meta"></span><div id="sensor-trends-state"></div><div id="sensor-trends-grid">${['sensorTemp', 'sensorHumidity', 'sensorGradient', 'sensorDelta'].map(key => `<article class="trend-chart-card" data-chart-key="${key}"><div class="chart-wrapper"><canvas></canvas><div data-chart-state-layer></div></div><div data-chart-slot="notes"></div></article>`).join('')}</div></section>`;
  render = vi.fn();
  ctx = { state: { ...createInitialAppState(), activeTerrarium: 'custom', selectedDate: '2026-09-06', currentConfig: { temperatureUnit: 'c' }, currentConfigTerrarium: 'custom' }, deps: { document, importSensorCharts: async () => ({ renderSensorTrendCharts: render }) }, actions: { showToast: vi.fn() } };
  vi.stubGlobal('fetch', vi.fn(async url => ({ ok: true, json: async () => url.startsWith('/api/sensor-trends') ? payload() : url.startsWith('/api/environment-events') ? { window: windowData, events: [] } : {} })));
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

it('uses sensor authority and forwards its anchor to timing without inference requests', async () => {
  expect(await loadTrends(ctx)).toBe(true);
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([
    expect.stringMatching(/^\/api\/sensor-trends\?format=v2&terrarium=custom&range=1d&date=2026-09-06&as_of=/),
    '/api/environment-events?format=v2&terrarium=custom&as_of=2026-09-06T12%3A00%3A00Z&range=1d&date=2026-09-06', '/api/baseline?terrarium=custom'
  ]);
  expect(render).toHaveBeenCalledTimes(1);
  expect(ctx.state.currentTrendWindow).toEqual(windowData);
});
it('captures one request instant before config settles and keeps the returned non-hour window authoritative', async () => {
  vi.useFakeTimers();
  const requestedAt = '2026-09-06T14:37:42.123Z';
  vi.setSystemTime(new Date(requestedAt));
  const authorityWindow = {
    ...windowData, id: 'opaque-server-window',
    start_at: '2026-09-05T14:37:40.000Z', end_at: '2026-09-06T14:37:40.000Z',
    anchor_at: '2026-09-06T14:37:40.000Z'
  };
  const buckets = [{ starts_at: authorityWindow.start_at, local_time: '14:37', window_offset_ms: 0 }];
  fetch.mockImplementation(async url => ({ ok: true, json: async () => url.startsWith('/api/sensor-trends')
    ? { ...payload(), window: authorityWindow, buckets }
    : url.startsWith('/api/environment-events') ? { window: authorityWindow, events: [] } : {} }));
  ctx.state.currentConfig = null;
  let settleConfig;
  ctx.deps.fetchConfig = () => new Promise(resolve => { settleConfig = () => {
    ctx.state.currentConfig = { temperatureUnit: 'c' };
    resolve();
  }; });

  const pending = loadTrends(ctx);
  expect(fetch).not.toHaveBeenCalled();
  vi.setSystemTime(new Date('2026-09-06T14:42:42.123Z'));
  settleConfig();
  await pending;

  const [sensorUrl, timingUrl] = fetch.mock.calls.map(([url]) => new URL(url, 'https://test.invalid'));
  expect(Object.fromEntries(sensorUrl.searchParams)).toEqual({
    format: 'v2', terrarium: 'custom', range: '1d', date: '2026-09-06', as_of: requestedAt
  });
  expect(timingUrl.searchParams.get('as_of')).toBe(authorityWindow.anchor_at);
  expect(timingUrl.searchParams.get('date')).toBe('2026-09-06');
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(ctx.state.currentTrendWindow).toBe(authorityWindow);
  expect(ctx.state.currentTrendBuckets).toBe(buckets);
  expect(render.mock.calls[0][1].window).toBe(authorityWindow);
  expect(render.mock.calls[0][4].token.asOf).toBe(requestedAt);
});
it('waits for matching unit configuration before requesting sensor data', async () => {
  ctx.state.currentConfig = null;
  ctx.state.currentConfigTerrarium = null;
  let resolve;
  ctx.deps.fetchConfig = () => new Promise(done => { resolve = () => { ctx.state.currentConfig = { temperatureUnit: 'f' }; ctx.state.currentConfigTerrarium = 'custom'; done(); }; });
  const pending = loadTrends(ctx);
  expect(fetch).not.toHaveBeenCalled();
  resolve();
  await pending;
  expect(render.mock.calls[0][4].config.temperatureUnit).toBe('f');
});
it('does not request unsupported two-year sensor history', async () => {
  ctx.state.activeTrendRange = '2y';
  await loadTrends(ctx);
  expect(fetch).not.toHaveBeenCalled();
  expect(document.body.textContent).toContain('limited to 1 year');
});
it.each([{ contract_version: 'old', window: windowData }, { contract_version: 'sensor-telemetry-v2', window: {} }, null])('fails closed on malformed sensor authority', async bad => {
  fetch.mockResolvedValue({ ok: true, json: async () => bad });
  await loadTrends(ctx);
  expect(render).not.toHaveBeenCalled();
  expect(document.querySelector('[data-chart-state-layer]').dataset.chartState).toBe('error');
});
it('shows retryable sensor errors for HTTP and network failures', async () => {
  fetch.mockResolvedValueOnce({ ok: false, json: async () => ({ error: 'Sensor unavailable' }) });
  expect(await loadTrends(ctx)).not.toBe(true);
  const recovery = document.getElementById('sensor-trends-state');
  expect(recovery.textContent).toContain('Check your connection and retry');
  expect(document.body.textContent).not.toContain('Sensor unavailable');
  fetch.mockRejectedValueOnce(new Error('Network unavailable'));
  await loadTrends(ctx);
  expect(recovery.querySelectorAll('[data-action="retry-trends"]')).toHaveLength(1);
  expect(document.body.textContent).not.toContain('Network unavailable');
  expect(document.querySelectorAll('[data-chart-state="error"]')).toHaveLength(4);
  expect(ctx.actions.showToast).not.toHaveBeenCalled();
});
it('rejects stale results after enclosure changes and newer generations', async () => {
  let resolve;
  fetch.mockReturnValueOnce(new Promise(done => { resolve = done; }));
  const pending = loadTrends(ctx);
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  ctx.state.activeTerrarium = 'other';
  resolve({ ok: true, json: async () => payload() });
  await pending;
  expect(render).not.toHaveBeenCalled();
  const request = { trendRange: '1d', trendComparison: 'none', generation: ctx.state.trendsFetchGeneration };
  expect(trendRequestContextIsCurrent(ctx, request)).toBe(true);
  expect(trendRequestContextIsCurrent(ctx, { ...request, generation: -1 })).toBe(false);
  expect(trendRequestContextIsCurrent(ctx, { ...request, signal: { aborted: true } })).toBe(false);
});
it('keeps telemetry available when timing has a mismatched window', async () => {
  fetch.mockImplementation(async url => {
    if (url.startsWith('/api/environment-events')) return { ok: true, json: async () => ({ window: { ...windowData, id: 'wrong' } }) };
    return { ok: true, json: async () => url.startsWith('/api/sensor-trends') ? payload() : {} };
  });
  expect(await loadTrends(ctx)).toBe(false);
  expect(render).toHaveBeenCalled();
  expect(ctx.state.currentEnvironmentEvents.unavailable).toBe(true);
});
it('retains the selected period when comparison is missing and checks window identity', async () => {
  ctx.state.activeTrendComparison = 'previous_week';
  fetch.mockResolvedValueOnce({ ok: true, json: async () => payload() });
  await loadTrends(ctx);
  expect(render).toHaveBeenCalledOnce();
  expect(render.mock.calls[0][1]).toEqual({ ...payload(), comparison: null });
  expect(render.mock.calls[0][3]).toBeNull();
  expect(fetch.mock.calls[0][0]).toContain('comparison=previous_week');
  const comparison = { ...windowData, id: 'previous-window' };
  expect(windowsMatch({ ...windowData, comparison }, { ...windowData, comparison })).toBe(true);
  expect(windowsMatch({ ...windowData, comparison }, windowData)).toBe(false);
  for (const key of ['id', 'start_at', 'end_at', 'anchor_at', 'mode', 'timezone']) expect(windowsMatch(windowData, { ...windowData, [key]: 'different' })).toBe(false);
  expect(windowsMatch(null, windowData)).toBe(false);
});
it('surfaces lazy renderer errors without publishing stale charts', async () => {
  ctx.deps.importSensorCharts = async () => { throw new Error('Chunk unavailable'); };
  await loadTrends(ctx);
  expect(document.body.textContent).toContain('Module failed to load');
  expect(render).not.toHaveBeenCalled();
});
it('rejects unavailable or wrong-enclosure config and preserves baseline unwrapping', async () => {
  ctx.state.currentConfigTerrarium = 'other';
  await expect(ensureTerrariumConfig(ctx, { terrarium: 'custom' })).rejects.toThrow('configuration is unavailable');
  expect(unwrapBaselineResponse({ environment_targets: {} })).toEqual({ environment_targets: {} });
});
