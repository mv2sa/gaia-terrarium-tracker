'use strict';

const { EventEmitter } = require('node:events');
const path = require('node:path');
const { createRuntimeLifecycle } = require('../lib/runtime-lifecycle');
const { createRuntimeHandlers } = require('../lib/runtime-handlers');
const { injectRuntimeHandlers } = require('../lib/runtime-router');
const { waitForAllStarted } = require('../lib/runtime-fanout');
const { createRuntimeRouteDeps } = require('../lib/server-wiring/runtime-route-deps');
const { createMediaSensorsGroup } = require('../lib/server-wiring/media-sensors-group');
const { createSensorTrendsRouter } = require('../routes/sensor-trends');
const { createTrendWindowResolver } = require('../lib/trend-window');

function latch() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const turn = () => new Promise(resolve => setImmediate(resolve));
const failure = name => Object.assign(new Error(`${name} history failed`), { code: `SENSOR_${name.toUpperCase()}_FAILED` });

// Real route registration, service factory and history readers; only external
// I/O is injected. Response events deliberately do not stand in for completion.
function fixture(mode, read) {
  const runtimeLifecycle = createRuntimeLifecycle({ timeoutMs: 2000, cancelReserveMs: 200 });
  const close = jest.fn();
  runtimeLifecycle.registerResource('sensor-provider', close);
  const { sensorsService } = createMediaSensorsGroup({
    runtimeLifecycle, fs: { existsSync: () => false }, path, notesDir: '/synthetic-notes',
    terrariumIdPattern: /^[a-z-]+$/, sensorHistorySource: mode.endsWith('server') ? 'server' : 'pi',
    piClient: { getJson: url => read(new URL(url, 'http://fixture.invalid').searchParams.get('terrarium'), runtimeLifecycle) },
    sensorAuthority: { listEvents: async ({ terrariumId }) => ({ rows: await read(terrariumId, runtimeLifecycle), nextCursor: null }) },
    getSensorTerrariumParam: terrarium => terrarium.id,
    getLocalDateStr: date => date.toISOString().slice(0, 10),
    trendWindowResolver: createTrendWindowResolver({ timezone: 'Etc/UTC' })
  });
  const logger = { error: jest.fn() };
  const router = createSensorTrendsRouter({
    ...createRuntimeRouteDeps(),
    sensorsService, ...sensorsService, sensorHistorySource: sensorsService.historySource,
    normalizeRange: () => '1d', rangeDays: () => 1, isValidTrendDate: () => true,
    referenceZoneId: 'ambient', isReferenceZone: terrarium => terrarium.id === 'ambient',
    formatLocalDateTime: date => date.toISOString(),
    aggregateSensorTrends: () => ({ buckets: [] }),
    piOfflinePayload: () => ({ code: 'PI_OFFLINE', error: 'Pi sensors offline' }), logger
  });
  const req = { method: 'GET', url: '/api/sensor-trends', originalUrl: '/api/sensor-trends',
    query: { range: '1d', date: '2026-06-19', start: '2026-06-19', end: '2026-06-19',
      as_of: '2026-06-20T00:00:00Z', ...(mode.startsWith('v2') ? { format: 'v2' } : {}) },
    tPaths: { terrariumId: 'enclosure', terrarium: { id: 'enclosure', has_sensors: true } } };
  const res = new EventEmitter();
  res.statusCode = 200;
  res.status = jest.fn(code => { res.statusCode = code; return res; });
  res.json = jest.fn(body => { res.body = body; return res; });
  const handlers = createRuntimeHandlers({ runtimeLifecycle });
  let work;
  injectRuntimeHandlers({ handler: (label, fn) => {
    const handler = handlers.handler(label, fn);
    return (...args) => { work = handler(...args); return work; };
  } })(req, res, () => {});
  const next = jest.fn();
  router(req, res, next);
  return { runtimeLifecycle, close, res, logger, next, work };
}

describe.each(['legacy-pi', 'v2-pi', 'v2-server'])('%s history fanout shutdown', mode => {
  test.each(['finish', 'close'])('primary failure retains ambient and its late continuation after response %s', async event => {
    const primary = latch(), ambient = latch(), continuation = latch();
    const primaryError = failure('primary'), calls = [], late = jest.fn();
    const f = fixture(mode, async (id, runtime) => {
      calls.push(id);
      if (id === 'enclosure') return primary.promise;
      await ambient.promise;
      return runtime.run('ambient-late-continuation', async () => { late(); await continuation.promise; return []; });
    });
    await turn(); expect(calls).toEqual(['enclosure', 'ambient']);
    primary.reject(primaryError); await turn();
    expect(f.res.json).not.toHaveBeenCalled();
    f.res.emit(event);
    const stopped = jest.fn(), stop = f.runtimeLifecycle.shutdown('test').then(result => { stopped(result); return result; });
    await turn(); expect(f.close).not.toHaveBeenCalled(); expect(stopped).not.toHaveBeenCalled();
    ambient.resolve(); await turn();
    expect(late).toHaveBeenCalledTimes(1);
    expect(f.close).not.toHaveBeenCalled(); expect(stopped).not.toHaveBeenCalled();
    expect(f.res.json).not.toHaveBeenCalled();
    continuation.resolve(); await f.work;
    expect(f.res.statusCode).toBe(503);
    expect(f.res.body.code).toBe(mode === 'legacy-pi' ? 'PI_OFFLINE' : primaryError.code);
    expect(f.logger.error.mock.calls.flat()).toContainEqual(mode === 'legacy-pi' ? primaryError.message : expect.objectContaining({ code: primaryError.code, message: primaryError.message }));
    expect(f.next).not.toHaveBeenCalled();
    expect(await stop).toMatchObject({ status: 'drained', pending: [] });
    expect(f.close).toHaveBeenCalledTimes(1);
  });

  test.each(['primary', 'ambient'])('all-fail with %s rejecting first still waits and preserves primary API error', async first => {
    const gates = { primary: latch(), ambient: latch() }, primaryError = failure('primary');
    const f = fixture(mode, id => gates[id === 'enclosure' ? 'primary' : 'ambient'].promise);
    await turn();
    gates[first].reject(first === 'primary' ? primaryError : failure('ambient'));
    await turn();
    f.res.emit('close');
    const stop = f.runtimeLifecycle.shutdown('test');
    await turn(); expect(f.close).not.toHaveBeenCalled(); expect(f.res.json).not.toHaveBeenCalled();
    const last = first === 'primary' ? 'ambient' : 'primary';
    gates[last].reject(last === 'primary' ? primaryError : failure('ambient'));
    await f.work;
    expect(f.res.statusCode).toBe(503);
    expect(f.res.body.code).toBe(mode === 'legacy-pi' ? 'PI_OFFLINE' : primaryError.code);
    expect((await stop).status).toBe('drained'); expect(f.close).toHaveBeenCalledTimes(1);
  });

  test('ambient-only failure remains optional after primary success', async () => {
    const f = fixture(mode, async id => { if (id === 'ambient') throw failure('ambient'); return []; });
    await f.work;
    expect(f.res.statusCode).toBe(200);
    expect(f.res.body).toHaveProperty('buckets');
    expect((await f.runtimeLifecycle.shutdown('test')).status).toBe('drained');
  });
});

test('legacy canonical history starts ambient only after primary succeeds and retains that continuation', async () => {
  const primary = latch(), ambient = latch(), calls = [];
  const f = fixture('legacy-server', id => { calls.push(id); return id === 'enclosure' ? primary.promise : ambient.promise; });
  await turn(); expect(calls).toEqual(['enclosure']);
  const stop = f.runtimeLifecycle.shutdown('test');
  primary.resolve([]); await turn(); expect(calls).toEqual(['enclosure', 'ambient']);
  f.res.emit('close'); await turn(); expect(f.close).not.toHaveBeenCalled();
  ambient.resolve([]); await f.work;
  expect(f.res.statusCode).toBe(200); expect((await stop).status).toBe('drained');
});

describe('wait-all-started rejection contract', () => {
  test.each([0, 1])('preserves original first rejection identity at index %s, not input order', async first => {
    const gates = [latch(), latch()], errors = [failure('one'), failure('two')], settled = jest.fn();
    const work = waitForAllStarted(gates.map(gate => () => gate.promise)).catch(error => { settled(error); return error; });
    gates[first].reject(errors[first]); await turn(); expect(settled).not.toHaveBeenCalled();
    gates[1 - first].reject(errors[1 - first]);
    expect(await work).toBe(errors[first]);
  });

  test('synchronous dispatch failure cannot orphan another started sibling', async () => {
    const gate = latch(), error = failure('sync'), started = jest.fn(), settled = jest.fn();
    const work = waitForAllStarted([() => { throw error; }, () => { started(); return gate.promise; }]).catch(settled);
    await turn(); expect(started).toHaveBeenCalledTimes(1); expect(settled).not.toHaveBeenCalled();
    gate.resolve(); await work; expect(settled).toHaveBeenCalledWith(error);
  });

  test('successful siblings preserve input order and accept plain values', async () => {
    expect(await waitForAllStarted([() => Promise.resolve('first'), () => 'second'])).toEqual(['first', 'second']);
    expect(await waitForAllStarted([])).toEqual([]);
  });
});
