'use strict';

const express = require('express');
const request = require('supertest');
const { createRuntimeHandlers } = require('../lib/runtime-handlers');
const { createRuntimeLifecycle } = require('../lib/runtime-lifecycle');

function setup() {
  const lifecycle = createRuntimeLifecycle();
  return { lifecycle, ...createRuntimeHandlers({ runtimeLifecycle: lifecycle }) };
}
function barrier() {
  let release;
  const promise = new Promise(resolve => { release = resolve; });
  return { promise, release };
}

test('explicit wrapper validates functions and preserves handler/error arity', () => {
  const wrappers = setup();
  expect(() => wrappers.handler('bad', null)).toThrow(TypeError);
  expect(wrappers.handler('regular', () => {}).length).toBe(3);
  expect(wrappers.errorHandler('error', () => {}).length).toBe(4);
});

test('sync return and receiver are retained; repeated next forwards only once', async () => {
  const { handler, lifecycle } = setup(), receiver = {}, next = jest.fn();
  const fn = handler('sync', function(req, res, pass) {
    expect(this).toBe(receiver); expect(req).toBe('request'); expect(res).toBe('response');
    pass('route'); pass(new Error('duplicate')); return 3;
  });
  await fn.call(receiver, 'request', 'response', next);
  expect(next.mock.calls).toEqual([['route']]);
  expect((await lifecycle.shutdown('SIGTERM')).status).toBe('drained');
});

test.each(['throw', 'reject'])('%s routes an error exactly once through real Express error middleware', async mode => {
  const { handler, errorMiddleware, errorHandler, lifecycle } = setup();
  const app = express(), seen = [];
  app.get('/read', handler('read', () => {
    if (mode === 'throw') throw new Error(mode);
    return Promise.reject(new Error(mode));
  }));
  app.use(errorMiddleware('translate', (error, req, res, next) => {
    seen.push(error.message); next(error); next(error);
  }));
  app.use(errorHandler('reply', async (error, req, res) => {
    await Promise.resolve(); res.status(500).json({ error: error.message });
  }));
  expect((await request(app).get('/read')).body).toEqual({ error: mode });
  expect(seen).toEqual([mode]);
  expect((await lifecycle.shutdown('SIGTERM')).status).toBe('drained');
});

test('callback middleware restores live owner context before next after shutdown', async () => {
  const { lifecycle, middleware, handler } = setup();
  let callback;
  const child = barrier(), close = jest.fn();
  lifecycle.registerResource('resource', close);
  const final = handler('handler', async () => { await child.promise; });
  const next = jest.fn(() => final({}, {}, jest.fn()));
  const pending = middleware('callback', (req, res, pass) => { callback = pass; })({}, {}, next);
  const outcome = lifecycle.shutdown('SIGTERM');
  callback(); callback(); await pending;
  expect(next).toHaveBeenCalledTimes(1);
  expect(close).not.toHaveBeenCalled();
  child.release();
  expect((await outcome).status).toBe('drained');
});

test('returned middleware promise remains owned beyond next and may defer descendants', async () => {
  const { lifecycle, middleware } = setup(), work = barrier(), child = barrier();
  const close = jest.fn(); let dispatch, deferred;
  lifecycle.registerResource('resource', close);
  const operation = middleware('async-callback', async (req, res, next) => {
    next(); await work.promise;
    deferred = lifecycle.defer('descendant', fn => { dispatch = fn; }, () => child.promise);
  })({}, {}, jest.fn());
  const outcome = lifecycle.shutdown('SIGTERM');
  expect(close).not.toHaveBeenCalled();
  work.release(); await operation;
  dispatch(); expect(close).not.toHaveBeenCalled(); child.release(); await deferred;
  expect((await outcome).status).toBe('drained');
});

test('async callback middleware can settle without next; callback error middleware may complete later', async () => {
  const { lifecycle, middleware, errorMiddleware } = setup();
  await middleware('promise', async () => {})({}, {}, jest.fn());
  let next;
  const error = new Error('original'), forward = jest.fn();
  const pending = errorMiddleware('callback-error', (received, req, res, pass) => {
    expect(received).toBe(error); next = pass;
  })(error, {}, {}, forward);
  const outcome = lifecycle.shutdown('SIGTERM');
  next(error); await pending;
  expect(forward).toHaveBeenCalledWith(error);
  expect((await outcome).status).toBe('drained');
});

test.each(['throw', 'reject'])('failure after next (%s) does not invoke next twice or report graceful success', async mode => {
  const { lifecycle, middleware } = setup(), next = jest.fn();
  await middleware('broken', (req, res, pass) => {
    pass();
    if (mode === 'throw') throw new Error('late');
    return Promise.reject(new Error('late'));
  })({}, {}, next);
  expect(next).toHaveBeenCalledTimes(1);
  expect(await lifecycle.shutdown('SIGTERM')).toMatchObject({ status: 'failed', failures: ['broken:after-next'] });
});

test('throwing downstream next is a lifecycle failure without recursive forwarding', async () => {
  const { lifecycle, handler } = setup(), next = jest.fn(() => { throw new Error('downstream'); });
  await handler('upstream', (req, res, pass) => pass())({}, {}, next);
  expect(next).toHaveBeenCalledTimes(1);
  expect(await lifecycle.shutdown('SIGTERM')).toMatchObject({ status: 'failed', failures: ['upstream:next-threw'] });
});

test('unowned late invocation routes admission rejection without invoking the handler', async () => {
  const { lifecycle, handler } = setup(), fn = jest.fn(), next = jest.fn();
  await lifecycle.shutdown('SIGTERM');
  await handler('late', fn)({}, {}, next);
  expect(fn).not.toHaveBeenCalled();
  expect(next).toHaveBeenCalledWith(expect.objectContaining({ code: 'RUNTIME_SHUTTING_DOWN' }));
});

test('opaque callbacks remain pending after transport events instead of claiming settlement', async () => {
  jest.useFakeTimers();
  try {
    const { EventEmitter } = require('events');
    const lifecycle = createRuntimeLifecycle({ timeoutMs: 100, cancelReserveMs: 20 });
    const { middleware } = createRuntimeHandlers({ runtimeLifecycle: lifecycle });
    const res = new EventEmitter();
    void middleware('opaque-domain-ownership-required', () => {})({}, res, jest.fn());
    res.emit('finish'); res.emit('close');
    const outcome = lifecycle.shutdown('SIGTERM');
    await jest.advanceTimersByTimeAsync(100);
    expect(await outcome).toMatchObject({ status: 'timed_out', pending: ['opaque-domain-ownership-required'] });
  } finally { jest.useRealTimers(); }
});
