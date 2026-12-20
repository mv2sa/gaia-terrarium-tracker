'use strict';

const { captureSettingsDataSupportBackupStates } = require('./arcadia-browser/ui-review-live-captures');
const { DEFAULT_CAPTURE_BUDGETS } = require('./arcadia-browser/ui-review-wait');

function fixture() {
  const events = [];
  const response = enabled => ({ ok: () => true, json: async () => ({ features: { blue_whale: enabled } }) });
  const request = {
    get: jest.fn(async () => response(false)),
    put: jest.fn(async (_path, { data }) => { events.push(`set ${data.enabled}`); return response(data.enabled); })
  };
  const budgets = { ...DEFAULT_CAPTURE_BUDGETS, apiRequestTimeoutMs: 80, stepSettleTimeoutMs: 10,
    stepTimeouts: { 'settings-data-support-backup-single': 40 } };
  const liveContext = { request };
  const capture = jest.fn(async ({ backupEnabled, trackResource }) => {
    events.push(`capture ${backupEnabled}`);
    trackResource({ close: () => events.push(`close ${backupEnabled}`) });
    return { capture: { backupEnabled }, failures: [] };
  });
  const run = () => captureSettingsDataSupportBackupStates({ liveContext, expect: value => expect(value), budgets }, capture);
  return { events, request, response, capture, run };
}

beforeEach(() => { jest.useFakeTimers(); });
afterEach(() => { jest.useRealTimers(); });

test('slow flag requests and nested page cleanup finish before the next viewport', async () => {
  const { events, request, response, run } = fixture();
  let acknowledge;
  request.put.mockImplementation((_path, { data }) => new Promise(resolve => {
    acknowledge = () => { events.push(`set ${data.enabled}`); resolve(response(data.enabled)); };
  }));
  const both = run().then(async first => { events.push('next'); return [first, await run()]; });
  for (let write = 1; write <= 4; write++) {
    await jest.advanceTimersByTimeAsync(70);
    expect(request.put).toHaveBeenCalledTimes(write);
    acknowledge();
  }
  await jest.runAllTimersAsync();
  expect((await both).map(pair => pair.failures)).toEqual([[], []]);
  const single = ['capture false', 'close false', 'set true', 'capture true', 'close true', 'set false'];
  expect(events).toEqual([...single, 'next', ...single]);
});

test('an expired read cannot start a late flag mutation during the next viewport', async () => {
  const { events, request, response, run } = fixture();
  let finish;
  request.get.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const first = run(); await jest.runAllTimersAsync();
  expect((await first).failures.join(' ')).toContain('deadline');
  expect(events).toEqual(['set false']);
  const second = run(); finish(response(true)); await jest.runAllTimersAsync();
  expect((await second).failures).toEqual([]);
  expect(events.slice(1)).toEqual(['capture false', 'close false', 'set true', 'capture true', 'close true', 'set false']);
});

test('a blocked Backup page closes before the next state; a late page is also closed', async () => {
  const { events, capture, run } = fixture();
  let late;
  capture.mockImplementationOnce(({ trackResource }) => new Promise(resolve => {
    trackResource({ close: () => events.push('stalled closed') });
    late = () => { trackResource({ close: () => events.push('late closed') }); resolve({}); };
  }));
  const result = run();
  await jest.runAllTimersAsync();
  expect((await result).failures[0]).toContain('deadline');
  expect(events).toEqual(['stalled closed', 'set true', 'capture true', 'close true', 'set false']);
  expect(late).toThrow(/expired/); await jest.runAllTimersAsync();
  expect(events.at(-1)).toBe('late closed');
});

test.each([true, false])('a stalled %s flag write stops fixture reuse and cannot start further work when it settles', async enabled => {
  const { request, response, capture, run } = fixture();
  let finish;
  request.put.mockImplementation((_path, { data }) => data.enabled === enabled
    ? new Promise(resolve => { finish = () => resolve(response(enabled)); }) : Promise.resolve(response(data.enabled)));
  const first = run(); await jest.runAllTimersAsync();
  expect((await first).failures.join(' ')).toContain('deadline');
  expect(request.put.mock.calls.map(([, options]) => options.data.enabled)).toEqual([true, false]);
  const second = await run();
  expect(second.failures.join(' ')).toMatch(/unconfirmed/);
  finish(); await jest.runAllTimersAsync();
  expect(request.put).toHaveBeenCalledTimes(2);
  expect(capture).toHaveBeenCalledTimes(enabled ? 1 : 2);
});
