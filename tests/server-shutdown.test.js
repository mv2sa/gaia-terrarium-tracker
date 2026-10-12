'use strict';

const { createRuntimeLifecycle } = require('../lib/runtime-lifecycle');
const { createApp } = require('../lib/create-app');
const { createRuntimeContext } = require('../lib/runtime-context');
const request = require('supertest');

function barrier() {
  let release;
  const promise = new Promise(resolve => { release = resolve; });
  return { promise, release };
}

const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

afterEach(() => jest.useRealTimers());

test.each([
  { timeoutMs: 0 }, { timeoutMs: Infinity }, { cancelReserveMs: -1 },
  { cancelReserveMs: Infinity }, { timeoutMs: 5, cancelReserveMs: 5 }
])('invalid shutdown budgets reject: %j', options => {
  expect(() => createRuntimeLifecycle(options)).toThrow(RangeError);
});

test('idle shutdown has one absolute deadline and synchronous admission fence', async () => {
  const lifecycle = createRuntimeLifecycle({ now: () => 100 });
  const next = jest.fn(), res = { setHeader: jest.fn(), status: jest.fn().mockReturnThis(), json: jest.fn() };
  expect(lifecycle.isAccepting()).toBe(true);
  lifecycle.admission({}, res, next);
  expect(next).toHaveBeenCalledTimes(1);
  const result = lifecycle.shutdown('SIGTERM');
  expect(lifecycle.shutdown('SIGINT')).toBe(result);
  expect(lifecycle.isAccepting()).toBe(false);
  lifecycle.admission({}, res, next);
  expect(next).toHaveBeenCalledTimes(1);
  expect(res.setHeader.mock.calls).toEqual([['Connection', 'close'], ['Cache-Control', 'no-store']]);
  expect(res.status).toHaveBeenCalledWith(503);
  expect(res.json).toHaveBeenCalledWith({ code: 'RUNTIME_SHUTTING_DOWN' });
  expect(() => lifecycle.run('late', () => {})).toThrow('Runtime is shutting down');
  expect(await result).toEqual({ status: 'drained', signal: 'SIGTERM', deadline: 25100, pending: [], failures: [] });
  expect(() => lifecycle.registerResource('late', () => {})).toThrow('Runtime is shutting down');
});

test('admission fences both authority planes before CORS and malformed-body parsing', async () => {
  const lifecycle = createRuntimeLifecycle(), machine = jest.fn(), preparser = jest.fn();
  const runtime = createRuntimeContext({ lifecycle, publicDir: __dirname,
    middleware: { localAuth: {}, terrariumScoping: {}, arcadiaScopePolicy: {}, authorization: {} },
    mountMachineRoutes: app => app.use('/api/node', machine),
    mountAuthV2PreParser: app => app.use(preparser)
  });
  const app = createApp(runtime);
  await lifecycle.shutdown('SIGTERM');
  for (const url of ['/api/node/v1/sensor-batches', '/api/backup/restore/apply']) {
    const response = await request(app).post(url).set('Content-Type', 'application/json').send('{');
    expect(response.status).toBe(503);
    expect(response.body).toEqual({ code: 'RUNTIME_SHUTTING_DOWN' });
    expect(response.headers['access-control-allow-origin']).toBeUndefined();
  }
  expect(machine).not.toHaveBeenCalled();
  expect(preparser).not.toHaveBeenCalled();
});

test('actual settlement and descendants survive response-independent parent completion', async () => {
  const lifecycle = createRuntimeLifecycle(), parent = barrier(), descendant = barrier();
  let dispatch, child;
  const close = jest.fn();
  lifecycle.registerResource('database', close);
  const operation = lifecycle.run('mutation', async () => {
    await parent.promise;
    child = lifecycle.defer('publication', fn => { dispatch = fn; }, () => descendant.promise);
  });
  const result = lifecycle.shutdown('SIGTERM');
  expect(() => lifecycle.defer('unrelated', setImmediate, () => {})).toThrow('Runtime is shutting down');
  parent.release(); await operation; await flush();
  expect(close).not.toHaveBeenCalled();
  dispatch(); await flush();
  expect(close).not.toHaveBeenCalled();
  descendant.release(); await child;
  expect((await result).status).toBe('drained');
  expect(close).toHaveBeenCalledTimes(1);
});

test('deferred dispatch and sync/async operation failures release their ownership', async () => {
  const lifecycle = createRuntimeLifecycle();
  await expect(lifecycle.run('sync', () => { throw new Error('sync'); })).rejects.toThrow('sync');
  await expect(lifecycle.run('async', async () => { throw new Error('async'); })).rejects.toThrow('async');
  await expect(lifecycle.defer('dispatch', () => { throw new Error('dispatch'); }, () => {})).rejects.toThrow('dispatch');
  const result = lifecycle.defer('value', fn => fn(), () => 42);
  expect(await result).toBe(42);
  expect((await lifecycle.shutdown('SIGTERM')).pending).toEqual([]);
});

test('expired async context cannot admit detached work during drain', async () => {
  const lifecycle = createRuntimeLifecycle(), busy = barrier();
  let attempt;
  await lifecycle.run('parent', () => {
    // Capture the context without retaining ownership of this detached callback.
    const { AsyncResource } = require('node:async_hooks');
    const context = new AsyncResource('test');
    attempt = () => context.runInAsyncScope(() => lifecycle.run('detached', () => {}));
  });
  const operation = lifecycle.run('busy', () => busy.promise);
  const result = lifecycle.shutdown('SIGTERM');
  expect(attempt).toThrow('Runtime is shutting down');
  busy.release(); await operation; await result;
});

test('startup registers resources and late producers during drain; each stop runs once', async () => {
  const lifecycle = createRuntimeLifecycle(), startup = barrier(), stopped = barrier();
  const nested = jest.fn(), late = jest.fn(() => stopped.promise), close = jest.fn();
  lifecycle.registerProducer('first', () => lifecycle.registerProducer('nested', nested));
  const operation = lifecycle.run('startup', () => startup.promise);
  const result = lifecycle.shutdown('SIGTERM');
  lifecycle.registerProducer('late', late);
  lifecycle.registerResource('initialized', close);
  lifecycle.registerCancellation('not-needed', jest.fn());
  startup.release(); await operation; await flush();
  expect(close).not.toHaveBeenCalled();
  stopped.release();
  expect((await result).status).toBe('drained');
  expect(late).toHaveBeenCalledTimes(1);
  expect(nested).toHaveBeenCalledTimes(1);
  expect(close).toHaveBeenCalledTimes(1);
});

test('cancellation reserve retains cleanup and late cancellation hooks', async () => {
  jest.useFakeTimers();
  const lifecycle = createRuntimeLifecycle({ timeoutMs: 100, cancelReserveMs: 20, now: () => 10 });
  const work = barrier(), cleanup = barrier(), close = jest.fn(), nested = jest.fn(), late = jest.fn();
  const operation = lifecycle.run('disposable', () => work.promise);
  lifecycle.registerResource('cache', close);
  lifecycle.registerCancellation('cancel', () => {
    lifecycle.registerCancellation('nested', nested);
    work.release(); return cleanup.promise;
  });
  const result = lifecycle.shutdown('SIGTERM');
  await jest.advanceTimersByTimeAsync(79);
  expect(nested).not.toHaveBeenCalled();
  await jest.advanceTimersByTimeAsync(1);
  await operation;
  lifecycle.registerCancellation('late', late);
  await flush();
  expect(nested).toHaveBeenCalledTimes(1);
  expect(late).toHaveBeenCalledTimes(1);
  expect(close).not.toHaveBeenCalled();
  cleanup.release();
  expect(await result).toMatchObject({ status: 'drained', deadline: 110 });
  expect(close).toHaveBeenCalledTimes(1);
  expect(jest.getTimerCount()).toBe(0);
});

test('independent cleanup continues after throws and status failures; no false success', async () => {
  const lifecycle = createRuntimeLifecycle();
  const close = jest.fn(() => ({ status: 200 }));
  lifecycle.registerProducer('producer', () => { throw new Error('stop failed'); });
  lifecycle.registerResource('sqlite', () => ({ status: 503 }));
  lifecycle.registerResource('transport', async () => { throw new Error('close failed'); });
  lifecycle.registerResource('other', close);
  const result = await lifecycle.shutdown('SIGTERM');
  expect(result.status).toBe('failed');
  expect(result.failures.sort()).toEqual(['producer', 'sqlite', 'transport']);
  expect(close).toHaveBeenCalledTimes(1);
});

test('timeout does not close resources under durable consumers or restart on signals', async () => {
  jest.useFakeTimers();
  const lifecycle = createRuntimeLifecycle({ timeoutMs: 100, cancelReserveMs: 0 });
  const busy = barrier(), close = jest.fn();
  lifecycle.registerResource('database', close);
  const operation = lifecycle.run('durable-write', () => busy.promise);
  const result = lifecycle.shutdown('SIGTERM');
  await jest.advanceTimersByTimeAsync(90);
  expect(lifecycle.shutdown('SIGINT')).toBe(result);
  await jest.advanceTimersByTimeAsync(10);
  expect(await result).toMatchObject({ status: 'timed_out', pending: ['durable-write'] });
  expect(close).not.toHaveBeenCalled();
  busy.release(); await operation; await flush();
  expect(close).not.toHaveBeenCalled();
  expect(jest.getTimerCount()).toBe(0);
});

test('deadline bounds stuck resource close and late completion cannot overwrite timeout', async () => {
  jest.useFakeTimers();
  const lifecycle = createRuntimeLifecycle({ timeoutMs: 100, cancelReserveMs: 20 });
  const busy = barrier();
  lifecycle.registerResource('close', () => busy.promise);
  const result = lifecycle.shutdown('SIGTERM');
  await flush();
  await jest.advanceTimersByTimeAsync(100);
  expect(await result).toMatchObject({ status: 'timed_out', pending: ['close'] });
  busy.release(); await flush();
  expect(await lifecycle.shutdown('SIGINT')).toMatchObject({ status: 'timed_out' });
});

test('resource closure is sequential, dependency ordered, and skips unsafe providers after failure', async () => {
  const lifecycle = createRuntimeLifecycle(), barrierClose = barrier(), order = [];
  lifecycle.registerResource('provider', () => { order.push('provider'); }, { after: ['consumer'] });
  lifecycle.registerResource('consumer', async () => { order.push('consumer'); await barrierClose.promise; });
  lifecycle.registerResource('failed', () => ({ status: 503 }));
  lifecycle.registerResource('unsafe-provider', () => { throw new Error('must not run'); }, { after: ['failed'] });
  lifecycle.registerResource('independent', () => { order.push('independent'); });
  const result = lifecycle.shutdown('SIGTERM');
  await flush(); expect(order).toEqual(['consumer']);
  barrierClose.release();
  expect(await result).toMatchObject({ status: 'failed', failures: ['failed', 'unsafe-provider'] });
  expect(order).toEqual(['consumer', 'provider', 'independent']);
});

test('unknown dependencies and cycles fail closed after independent cleanup', async () => {
  const lifecycle = createRuntimeLifecycle(), close = jest.fn(), independent = jest.fn();
  lifecycle.registerResource('unknown', close, { after: ['missing'] });
  lifecycle.registerResource('cycle-a', close, { after: ['cycle-b'] });
  lifecycle.registerResource('cycle-b', close, { after: ['cycle-a'] });
  lifecycle.registerResource('independent', independent);
  expect(() => lifecycle.registerResource('independent', close)).toThrow('Duplicate lifecycle hook');
  expect(await lifecycle.shutdown('SIGTERM')).toMatchObject({ status: 'failed', failures: ['unknown', 'cycle-a', 'cycle-b'] });
  expect(close).not.toHaveBeenCalled(); expect(independent).toHaveBeenCalledTimes(1);
});

test('deferred callback is single-use and dispatch throw cannot release an already-started operation', async () => {
  const lifecycle = createRuntimeLifecycle(), busy = barrier(), fn = jest.fn(() => busy.promise);
  let callback;
  const operation = lifecycle.defer('job', dispatch => {
    callback = dispatch; dispatch(); dispatch(); throw new Error('dispatch after launch');
  }, fn);
  const close = jest.fn(); lifecycle.registerResource('resource', close);
  const outcome = lifecycle.shutdown('SIGTERM');
  await flush(); expect(close).not.toHaveBeenCalled();
  busy.release(); await operation; await outcome; callback();
  expect(fn).toHaveBeenCalledTimes(1);
  expect(await outcome).toMatchObject({ status: 'failed', failures: ['job:dispatch'] });
});

test('failed dispatch and timed out queued dispatch never launch subsequently', async () => {
  jest.useFakeTimers();
  const lifecycle = createRuntimeLifecycle({ timeoutMs: 100, cancelReserveMs: 20 });
  const fn = jest.fn(); let failed, timedOut;
  await expect(lifecycle.defer('failed', dispatch => { failed = dispatch; throw new Error('dispatch'); }, fn)).rejects.toThrow('dispatch');
  failed();
  void lifecycle.defer('queued', dispatch => { timedOut = dispatch; }, fn);
  const outcome = lifecycle.shutdown('SIGTERM');
  await jest.advanceTimersByTimeAsync(100); await outcome; timedOut();
  expect(fn).not.toHaveBeenCalled();
});
