import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import markup from '../../public/html/08-tab-trends.html?raw';
import { createInitialAppState } from '../../public/app/app-state.js';
import { bindTrendExport, captureTrendRequestToken, enterTrendsLoading, revealDomainPopulated,
  setDomainError, setDomainUnavailable } from '../../public/app/features/trends/chart-state.js';
import { downloadTrends } from '../../public/app/features/trends/export.js';

let ctx, button, select, status, click, objectUrl, revoke;
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};
const response = (overrides = {}) => ({ ok: true, blob: vi.fn(async () => new Blob(['fixture'])),
  headers: new Headers({ 'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': 'attachment; filename="gaia-sensor-trends-tank-1d-2026-06-20.csv"' }), ...overrides });

function publish(overrides = {}, populatedKeys = ['sensorTemp']) {
  const token = Object.freeze({ ...captureTrendRequestToken(ctx), windowId: 'primary' });
  enterTrendsLoading(ctx, token);
  expect(button.disabled).toBe(true);
  ctx.state.currentTrendWindow = { id: 'primary', anchor_at: token.asOf, range: token.range, selected_date: token.date, ...overrides };
  revealDomainPopulated(ctx, token, 'sensor', { populatedKeys, partialKeys: populatedKeys });
  return token;
}

beforeEach(() => {
  vi.useFakeTimers();
  document.body.innerHTML = markup;
  button = document.getElementById('trend-download');
  select = document.getElementById('trend-export-format');
  status = document.getElementById('trend-export-status');
  click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  objectUrl = vi.fn(() => 'blob:fixture');
  revoke = vi.fn();
  ctx = { state: { ...createInitialAppState(), activeTerrarium: 'tank', selectedDate: '2026-06-20', activeTrendComparison: 'previous_week' },
    deps: { document, window: { URL: { createObjectURL: objectUrl, revokeObjectURL: revoke }, setTimeout },
      getActiveTabId: () => 'tab-trends', importTrendExport: vi.fn(async () => ({ downloadTrends })),
      fetch: vi.fn(async () => response()) } };
  bindTrendExport(ctx);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

it('uses the published anchor and one explicit scope after time advances, without comparison or a second generation', async () => {
  const token = publish();
  expect(ctx.deps.importTrendExport).not.toHaveBeenCalled();
  vi.advanceTimersByTime(90000);
  await button.onclick();
  const [url, options] = ctx.deps.fetch.mock.calls[0];
  expect(new URL(url, 'http://localhost').pathname).toBe('/api/sensor-trends/export');
  expect([...new URL(url, 'http://localhost').searchParams]).toEqual([['terrarium', 'tank'], ['format', 'csv'],
    ['range', '1d'], ['date', '2026-06-20'], ['as_of', token.asOf]]);
  expect(options.signal).toBe(token.signal);
  expect(ctx.state.trendsFetchGeneration).toBe(token.generation);
  expect(click.mock.instances[0].download).toBe('gaia-sensor-trends-tank-1d-2026-06-20.csv');
  expect(document.querySelector('a[download]')).toBeNull();
  expect(status.textContent).toBe('Download started.');
  expect(document.getElementById('trends-workspace-status').textContent).toBe(status.textContent);
  vi.runAllTimers();
  expect(revoke).toHaveBeenCalledWith('blob:fixture');
});

it('keeps empty, mismatched, failed and unsupported views disabled', () => {
  publish({}, []);
  expect(status.textContent).toMatch(/No readings/);
  publish({ anchor_at: 'other' });
  expect(button.disabled).toBe(true);
  const token = publish();
  setDomainError(ctx, token, 'sensor');
  expect(select.disabled).toBe(true);
  ctx.state.activeTrendRange = '2y';
  setDomainUnavailable(ctx, captureTrendRequestToken(ctx), 'sensor');
  expect(status.textContent).toContain('1y');
  expect(button.disabled).toBe(true);
});

it('isolates import errors and allows retry with a safe fallback filename for JSON', async () => {
  publish();
  select.value = 'json';
  ctx.deps.importTrendExport.mockRejectedValueOnce(new Error('PRIVATE'));
  await button.onclick();
  expect(status.textContent).toBe('Download failed. Try again.');
  expect(select.disabled).toBe(false);
  ctx.deps.fetch.mockResolvedValueOnce(response({ headers: new Headers({ 'Content-Type': 'application/json',
    'Content-Disposition': 'attachment; filename="../../other.exe"' }) }));
  await button.onclick();
  expect(click.mock.instances[0].download).toBe('gaia-sensor-trends.json');
});

it.each([{ ok: false }, { redirected: true }, { headers: new Headers({ 'Content-Type': 'text/html' }) },
  { headers: new Headers({ 'Content-Type': 'text/csv' }) }])('rejects invalid responses %j', async overrides => {
  publish();
  const cancel = vi.fn();
  ctx.deps.fetch.mockResolvedValueOnce(response({ body: { cancel }, ...overrides }));
  await button.onclick();
  expect(cancel).toHaveBeenCalledOnce();
  expect(click).not.toHaveBeenCalled();
  expect(button.disabled).toBe(false);
  expect(status.textContent).toContain('Try again');
});

it('suppresses duplicate activation and an import completing after a workspace change', async () => {
  publish();
  const gate = deferred();
  ctx.deps.importTrendExport.mockReturnValue(gate.promise);
  const first = button.onclick();
  await button.onclick();
  expect(ctx.deps.importTrendExport).toHaveBeenCalledOnce();
  ctx.state.demoModeActive = true;
  gate.resolve({ downloadTrends });
  await first;
  expect(ctx.deps.fetch).not.toHaveBeenCalled();
  expect(button.disabled).toBe(true);
});

it('an aborted fetch cannot replace a newly published generation with its error', async () => {
  const previous = publish();
  const gate = deferred();
  const cancel = vi.fn();
  ctx.deps.fetch.mockReturnValue(gate.promise);
  const job = button.onclick();
  await Promise.resolve();
  expect(ctx.deps.fetch).toHaveBeenCalledOnce();
  ctx.state.activeTerrarium = 'another';
  const current = publish();
  expect(previous.signal.aborted).toBe(true);
  gate.resolve(response({ body: { cancel } }));
  await job;
  expect(ctx.state.trendExportSnapshot).toBe(current);
  expect(status.textContent).toBe('');
  expect(button.disabled).toBe(false);
  expect(cancel).toHaveBeenCalledOnce();
});

it.each([{ activeTrendRange: '7d' }, { selectedDate: '2026-05-20' }, { activeTerrarium: 'other' },
  { evidenceEpoch: 23 }, { auth: { userId: 'new-user' } }, { activeTrendComparison: 'none' }])(
  'discards a body read after context change %j', async change => {
    publish();
    const gate = deferred();
    const started = deferred();
    ctx.deps.fetch.mockResolvedValueOnce(response({ blob: () => { started.resolve(); return gate.promise; } }));
    const job = button.onclick();
    await started.promise;
    Object.assign(ctx.state, change);
    gate.resolve(new Blob(['fixture']));
    await job;
    expect(objectUrl).not.toHaveBeenCalled();
    expect(click).not.toHaveBeenCalled();
  });
