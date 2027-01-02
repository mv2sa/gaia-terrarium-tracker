import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { createInitialAppState } from '../../public/app/app-state.js';
import { ensureTerrariumConfig, loadTrends, renderSensorError, trendRequestContextIsCurrent, updateSensorTrendsVisibility, windowsMatch } from '../../public/app/features/trends/authority-transport.js';
import { captureTrendRequestToken } from '../../public/app/features/trends/chart-state.js';
const windowData = { id: 'w', mode: 'rolling_24h', timezone: 'UTC', start_at: '2026-06-18T12:00:00Z', end_at: '2026-06-19T12:00:00Z', anchor_at: '2026-06-19T12:00:00Z' };
let ctx, render;
beforeEach(() => {
  document.body.innerHTML = '<p id="trends-workspace-status"></p><section id="sensor-trends-card"><span id="sensor-trends-meta"></span><div id="sensor-trends-state"></div><div id="sensor-trends-grid"><article class="trend-chart-card" data-chart-key="sensorTemp"><div class="chart-wrapper"><canvas></canvas><div data-chart-state-layer></div></div></article></div></section>';
  render = vi.fn();
  ctx = { state: { ...createInitialAppState(), activeTerrarium: 'custom', selectedDate: '2026-06-19', currentConfig: { temperatureUnit: 'c' }, currentConfigTerrarium: 'custom' }, deps: { document, importSensorCharts: async () => ({ renderSensorTrendCharts: render }) }, actions: { showToast: vi.fn() } };
  vi.stubGlobal('fetch', vi.fn(async url => ({ ok: true, json: async () => url.includes('/api/sensor-trends') ? { contract_version: 'sensor-telemetry-v2', window: windowData, buckets: [] } : url.includes('/api/environment-events') ? { window: windowData, events: [] } : {} })));
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
it('validates generation, abort, range and comparison identities', () => {
  const valid = { trendRange: '1d', trendComparison: 'none', generation: 0 };
  expect(trendRequestContextIsCurrent(ctx, null)).toBe(false);
  expect(trendRequestContextIsCurrent(ctx, valid)).toBe(true);
  for (const change of [{ generation: 99 }, { trendRange: '7d' }, { trendComparison: 'previous_day' }, { signal: { aborted: true } }]) expect(trendRequestContextIsCurrent(ctx, { ...valid, ...change })).toBe(false);
});
it('rejects mismatched comparison mode/timezone and handles absent sensor cards', () => {
  const comparison = { ...windowData, id: 'c' };
  for (const key of ['mode', 'timezone']) expect(windowsMatch({ ...windowData, comparison }, { ...windowData, comparison: { ...comparison, [key]: 'other' } })).toBe(false);
  expect(updateSensorTrendsVisibility(ctx)).toBe(true);
  document.getElementById('sensor-trends-card').remove();
  expect(updateSensorTrendsVisibility(ctx)).toBe(false);
});
it('uses cached config and waits for an existing matching in-flight request', async () => {
  expect(await ensureTerrariumConfig(ctx, { terrarium: 'custom' })).toEqual({ temperatureUnit: 'c' });
  ctx.state.currentConfig = null;
  let resolve;
  ctx.state.configInFlightTerrarium = 'custom';
  ctx.state.configInFlightPromise = new Promise(done => { resolve = done; });
  const pending = ensureTerrariumConfig(ctx, { terrarium: 'custom' });
  ctx.state.currentConfig = { temperatureUnit: 'f' }; resolve();
  expect(await pending).toEqual({ temperatureUnit: 'f' });
});
it('starts a config fetch when needed and never accepts another enclosure’s config', async () => {
  ctx.state.currentConfig = null;
  ctx.deps.fetchConfig = vi.fn(async () => { ctx.state.currentConfig = { temperatureUnit: 'c' }; });
  expect(await ensureTerrariumConfig(ctx, { terrarium: 'custom' })).toEqual({ temperatureUnit: 'c' });
  expect(ctx.deps.fetchConfig).toHaveBeenCalledWith({ allowCached: true });
  ctx.state.currentConfigTerrarium = 'other';
  ctx.deps.fetchConfig.mockRejectedValue(new Error('offline'));
  await expect(ensureTerrariumConfig(ctx, { terrarium: 'custom' })).rejects.toThrow('unavailable');
});
it.each(['http', 'network', 'json', 'mismatch'])('discloses unavailable environmental timing (%s) without losing telemetry', async failure => {
  const original = fetch.getMockImplementation();
  fetch.mockImplementation(async url => {
    if (!url.includes('/api/environment-events')) return original(url);
    if (failure === 'network') throw new Error('offline');
    return { ok: failure !== 'http', json: async () => { if (failure === 'json') throw new Error('invalid'); return { window: { ...windowData, id: 'other' } }; } };
  });
  await loadTrends(ctx);
  expect(render).toHaveBeenCalled();
  expect(ctx.state.currentEnvironmentEvents.unavailable).toBe(true);
});
it.each(['http', 'json', 'unavailable', 'ambiguous'])('does not publish stale targets when baseline authority is %s', async failure => {
  const original = fetch.getMockImplementation();
  fetch.mockImplementation(async url => {
    if (!url.includes('/api/baseline')) return original(url);
    return { ok: failure !== 'http', json: async () => { if (failure === 'json') throw new Error('invalid'); return { outcome: failure, data: null }; } };
  });
  await loadTrends(ctx);
  expect(render).toHaveBeenCalled();
  expect(render.mock.calls[0][4].token.baselineAvailable).toBe(false);
});
it.each([['array', []], ['string', 'unknown'], ['missing data', { outcome: 'active' }],
  ['unknown outcome', { outcome: 'unknown', data: {} }], ['empty active', { outcome: 'active', data: null }], ['redirect', {}]])(
  'does not accept an unverified baseline: %s', async (fault, payload) => {
    const original = fetch.getMockImplementation();
    fetch.mockImplementation(url => url.includes('/api/baseline')
      ? Promise.resolve({ ok: true, redirected: fault === 'redirect', json: async () => payload }) : original(url));
    expect(await loadTrends(ctx)).not.toBe(true);
    expect(render.mock.calls[0][4].token.baselineAvailable).toBe(false);
  });
it('handles invalid JSON authority and a throwing renderer with persistent error states', async () => {
  fetch.mockResolvedValueOnce({ ok: true, json: async () => { throw new Error('invalid JSON'); } });
  await loadTrends(ctx);
  const state = document.getElementById('sensor-trends-state');
  expect(state.textContent).toContain('Check your connection and retry');
  expect(state.querySelectorAll('[data-action="retry-trends"]')).toHaveLength(1);
  expect(document.body.textContent).not.toContain('invalid JSON');
  render.mockRejectedValue(new Error('render failure'));
  await loadTrends(ctx);
  expect(state.textContent).toContain('Charts could not be displayed');
  expect(state.querySelectorAll('[data-action="reload-app"]')).toHaveLength(1);
  expect(state.querySelector('[data-action="retry-trends"]')).toBeNull();
  expect(document.body.textContent).not.toContain('render failure');
});
it('ignores stale errors and clears old timing details when the current reading fails', () => {
  renderSensorError(ctx, 'stale');
  expect(document.body.textContent).not.toContain('stale');
  const token = captureTrendRequestToken(ctx);
  ctx.state.currentEnvironmentEvents = { unavailable: true, error: 'Timing unavailable' };
  renderSensorError(ctx, 'Current failure', token);
  expect(document.getElementById('sensor-trends-state').textContent).toContain('Check your connection and retry');
  expect(document.body.textContent).not.toMatch(/Current failure|Timing unavailable/);
  expect(ctx.state.currentEnvironmentEvents).toBeNull();
  expect(ctx.actions.showToast).not.toHaveBeenCalled();
});
it('shows config failure before any telemetry request and treats malformed HTTP bodies safely', async () => {
  ctx.state.currentConfig = null;
  await loadTrends(ctx);
  expect(document.body.textContent).toContain('configuration is unavailable');
  expect(fetch).not.toHaveBeenCalled();
  ctx.state.currentConfig = {};
  fetch.mockResolvedValueOnce({ ok: false, json: async () => { throw new Error('not JSON'); } });
  await loadTrends(ctx);
  expect(document.getElementById('sensor-trends-state').textContent).toContain('Check your connection and retry');
  expect(document.body.textContent).not.toContain('not JSON');
});
it('settles a fetch-started config promise and survives baseline network failure', async () => {
  ctx.state.currentConfig = null;
  ctx.deps.fetchConfig = () => {
    ctx.state.configInFlightTerrarium = 'custom';
    ctx.state.configSettledPromise = Promise.resolve().then(() => { ctx.state.currentConfig = { temperatureUnit: 'c' }; return ctx.state.currentConfig; });
    return ctx.state.configSettledPromise;
  };
  expect(await ensureTerrariumConfig(ctx, { terrarium: 'custom' })).toEqual({ temperatureUnit: 'c' });
  const original = fetch.getMockImplementation();
  fetch.mockImplementation(url => { if (url.includes('/api/baseline')) return Promise.reject(new Error('offline')); return original(url); });
  await loadTrends(ctx);
  expect(render).toHaveBeenCalled();
  expect(render.mock.calls[0][4].token.baselineAvailable).toBe(false);
});
