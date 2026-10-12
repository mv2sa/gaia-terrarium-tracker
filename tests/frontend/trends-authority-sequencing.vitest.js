import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { createInitialAppState } from '../../public/app/app-state.js';
import { loadTrends } from '../../public/app/features/trends/authority-transport.js';
let ctx, render;
const windowData = { id: 'w', mode: 'rolling_24h', timezone: 'UTC', start_at: '2026-06-18T12:00:00Z', end_at: '2026-06-19T12:00:00Z', anchor_at: '2026-06-19T12:00:00Z' };
const response = (window = windowData) => ({ ok: true, json: async () => ({ contract_version: 'sensor-telemetry-v2', window, buckets: [] }) });
beforeEach(() => {
  document.body.innerHTML = '<section id="sensor-trends-card"><div id="sensor-trends-state"></div></section>';
  render = vi.fn();
  ctx = { state: { ...createInitialAppState(), activeTerrarium: 'custom', selectedDate: '2026-06-19', currentConfig: {}, currentConfigTerrarium: 'custom' }, deps: { document, importSensorCharts: async () => ({ renderSensorTrendCharts: render }) }, actions: { showToast: vi.fn() } };
  vi.stubGlobal('fetch', vi.fn(async url => url.includes('/api/sensor-trends') ? response() : ({ ok: true, json: async () => url.includes('environment-events') ? { window: windowData, events: [] } : {} })));
});
afterEach(() => vi.unstubAllGlobals());
it('ignores delayed authority JSON when a newer same-context request succeeds', async () => {
  let resolve;
  fetch.mockResolvedValueOnce({ ok: true, json: () => new Promise(done => { resolve = done; }) });
  const old = loadTrends(ctx);
  await vi.waitFor(() => expect(resolve).toBeTypeOf('function'));
  await loadTrends(ctx);
  resolve({ contract_version: 'sensor-telemetry-v2', window: { ...windowData, id: 'stale' }, buckets: [] });
  await old;
  expect(render).toHaveBeenCalledTimes(1);
  expect(ctx.state.currentTrendWindow.id).toBe('w');
});
it('keeps stale lazy renderer imports inert after a newer generation', async () => {
  let resolve;
  ctx.deps.importSensorCharts = vi.fn().mockReturnValueOnce(new Promise(done => { resolve = done; })).mockResolvedValue({ renderSensorTrendCharts: render });
  const old = loadTrends(ctx);
  await vi.waitFor(() => expect(ctx.deps.importSensorCharts).toHaveBeenCalledTimes(1));
  await loadTrends(ctx);
  resolve({ renderSensorTrendCharts: render });
  await old;
  expect(render).toHaveBeenCalledTimes(1);
});
it('does not publish an aborted generation or toast its error', async () => {
  let reject;
  fetch.mockReturnValueOnce(new Promise((_, fail) => { reject = fail; }));
  const old = loadTrends(ctx);
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  await loadTrends(ctx);
  reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
  await old;
  expect(render).toHaveBeenCalledTimes(1);
  expect(ctx.actions.showToast).not.toHaveBeenCalled();
});
it('keeps explicit scope on dependent requests even if the active enclosure changes', async () => {
  const original = fetch.getMockImplementation();
  fetch.mockImplementation(async url => {
    if (url.includes('/api/environment-events')) ctx.state.activeTerrarium = 'other';
    return original(url);
  });
  await loadTrends(ctx);
  expect(fetch.mock.calls.every(([url]) => url.includes('terrarium=custom'))).toBe(true);
  expect(render).not.toHaveBeenCalled();
});
