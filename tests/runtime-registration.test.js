'use strict';

const { EventEmitter } = require('node:events');
const express = require('express');
const request = require('supertest');
const { createRuntimeLifecycle } = require('../lib/runtime-lifecycle');
const { createRuntimeHandlers } = require('../lib/runtime-handlers');
const { createRuntimeRouter, injectRuntimeHandlers, runtimeCallback } = require('../lib/runtime-router');
const { createRuntimeProcess, resolveListenTarget } = require('../lib/runtime-process');
const { pipeRuntimeStream, sendRuntimeFile } = require('../lib/runtime-streams');
const { createRuntimeStatic } = require('../lib/runtime-static');
const { createAuthRuntimeOwnership } = require('../lib/auth-v2/runtime-ownership');

const tick = () => new Promise(resolve => setImmediate(resolve));
const response = () => {
  const res = new EventEmitter();
  for (const method of ['status', 'end', 'destroy', 'redirect']) res[method] = jest.fn(() => res);
  return res;
};

test.each([undefined, ''])('no explicit bind host (%p) preserves Node’s default listener', bindHost => {
  expect(resolveListenTarget({ port: '3003', bindHost })).toBe('3003');
});

test.each(['127.0.0.1', '::1'])('uses the explicit IP address %s for a normal runtime', bindHost => {
  expect(resolveListenTarget({ port: '3003', bindHost })).toEqual({ port: '3003', host: bindHost });
});

test.each(['localhost', 'https://127.0.0.1:3003', ' '])('refuses invalid bind address %p', bindHost => {
  expect(() => resolveListenTarget({ port: '3003', bindHost })).toThrow(
    expect.objectContaining({ code: 'BIND_HOST_INVALID' })
  );
});

test('restored runtime takes precedence over an explicit bind address', () => {
  expect(resolveListenTarget({ port: '3003', bindHost: '0.0.0.0', restored: true }))
    .toEqual({ port: '3003', host: '127.0.0.1' });
});

test('process binding defaults use the real process without forcing exit', async () => {
  const before = new Map(['SIGTERM', 'SIGINT'].map(signal => [signal, process.listeners(signal)]));
  const log = jest.spyOn(console, 'log').mockImplementation(() => {});
  try {
    const owner = createRuntimeProcess({ runtimeLifecycle: createRuntimeLifecycle() });
    expect((await owner.stop('test')).status).toBe('drained');
  } finally {
    for (const [signal, previous] of before) for (const listener of process.listeners(signal)) {
      if (!previous.includes(listener)) process.removeListener(signal, listener);
    }
    log.mockRestore();
  }
});

test('production shutdown budget fits supervisor grace without changing runtime identity or MTU', () => {
  const fs = require('fs'), path = require('path');
  const compose = fs.readFileSync(path.join(__dirname, '../docker-compose.yml'), 'utf8');
  const dockerfile = fs.readFileSync(path.join(__dirname, '../Dockerfile'), 'utf8');
  expect(compose).toContain('stop_grace_period: 35s');
  expect(compose).toMatch(/com\.docker\.network\.driver\.mtu:.*1280/);
  expect(dockerfile).toContain('STOPSIGNAL SIGTERM');
  expect(dockerfile).toContain('USER 10001:10001');
  expect(dockerfile).toContain('CMD ["node", "server.js"]');
  const timers = [];
  const runtime = createRuntimeLifecycle({ now: () => 0,
    setTimeoutFn: (fn, ms) => { timers.push(ms); return 0; }, clearTimeoutFn: () => {} });
  runtime.shutdown('test'); runtime.shutdown('again');
  expect(timers).toEqual([25000, 20000]);
});

test('registration adapter retains real async handlers, nested routers and error arity', async () => {
  const lifecycle = createRuntimeLifecycle();
  const app = express();
  app.use(injectRuntimeHandlers(createRuntimeHandlers({ runtimeLifecycle: lifecycle })));
  const mount = createRuntimeRouter(app), router = createRuntimeRouter(express.Router());
  router.get('/error', [(req, res, next) => next(new Error('test'))]);
  router.use((error, req, res, next) => res.status(422).end());
  mount.use(router);
  expect(await request(app).get('/error').then(res => res.status)).toBe(422);
  expect((await lifecycle.shutdown('test')).status).toBe('drained');
});

test('non-lifecycle registrations preserve handler and error results', () => {
  const raw = { get: jest.fn(), use: jest.fn() };
  const router = createRuntimeRouter(raw), handler = jest.fn(() => 4), error = jest.fn(() => 5);
  router.get('/x', handler); router.use(function failure(err, req, res, next) { return error(err, req, res, next); });
  expect(raw.get.mock.calls[0][1]({}, {}, null)).toBe(4);
  expect(raw.use.mock.calls[0][0]('bad', {}, {}, null)).toBe(5);
});

test('explicit terminal cleanup follows the handler promise, not arity or response events', async () => {
  const lifecycle = createRuntimeLifecycle(), handlers = createRuntimeHandlers({ runtimeLifecycle: lifecycle });
  const raw = { post: jest.fn() }, req = { cleanupTempUpload: jest.fn() }, res = response();
  injectRuntimeHandlers(handlers)(req, res, () => {});
  let release;
  createRuntimeRouter(raw).post('/upload', async (request, response) => {
    try { await new Promise(resolve => { release = resolve; }); }
    finally { request.cleanupTempUpload(); }
  });
  const work = raw.post.mock.calls[0][1](req, res, jest.fn());
  res.emit('close'); const stopped = lifecycle.shutdown('test');
  expect(req.cleanupTempUpload).not.toHaveBeenCalled();
  release(); await work; expect(req.cleanupTempUpload).toHaveBeenCalledTimes(1);
  expect((await stopped).status).toBe('drained');
});

test.each(['drained', 'failed', 'timed_out'])('process binding truthfully handles %s with one deadline', async status => {
  const lifecycle = createRuntimeLifecycle({ timeoutMs: 50, cancelReserveMs: 20 });
  const target = new EventEmitter(); target.exit = jest.fn();
  const logger = { log: jest.fn() };
  const owner = createRuntimeProcess({ runtimeLifecycle: lifecycle, processTarget: target, logger });
  const server = new EventEmitter(); server.closeIdleConnections = jest.fn();
  let closed;
  server.close = callback => { closed = callback; };
  const app = { listen: jest.fn(() => server) };
  owner.listen(app, 0, jest.fn());
  const socket = new EventEmitter(); socket.destroy = jest.fn(() => socket.emit('close'));
  server.emit('connection', socket);
  target.emit('SIGTERM'); target.emit('SIGINT');
  expect(owner.listen(app, 0)).toBeUndefined();
  expect(app.listen).toHaveBeenCalledTimes(1);
  if (status !== 'timed_out') closed(status === 'failed' ? new Error('private') : undefined);
  const result = await owner.stop('again');
  expect(result.status).toBe(status);
  expect(result.signal).toBe('SIGTERM');
  expect(logger.log).toHaveBeenCalledWith(`[runtime] shutdown ${status}`);
  if (status === 'timed_out') { expect(target.exit).toHaveBeenCalledWith(1); expect(socket.destroy).toHaveBeenCalledTimes(1); }
  else if (status === 'failed') expect(target.exit).toHaveBeenCalledWith(1);
  else expect(target.exit).not.toHaveBeenCalled();
  expect(target.exitCode).toBe(status === 'drained' ? undefined : 1);
});

test('startup and asynchronous listen failures close without opening another listener', async () => {
  for (const scenario of ['startup', 'listen']) {
    const lifecycle = createRuntimeLifecycle(), target = new EventEmitter(), logger = { log: jest.fn() };
    target.exit = jest.fn();
    const owner = createRuntimeProcess({ runtimeLifecycle: lifecycle, processTarget: target, logger });
    if (scenario === 'startup') await owner.start(() => { throw new Error('private'); });
    else {
      const server = new EventEmitter(); server.closeIdleConnections = jest.fn(); server.close = cb => cb();
      owner.listen({ listen: () => server }, 0); server.emit('error', new Error('private'));
    }
    expect((await owner.stop('test')).status).toBe('failed');
    expect(target.exitCode).toBe(1);
  }
});

test('listener errors log sanitized initialization diagnostic without exposing private details', async () => {
  for (const [error, expectedCategory, expectedCode] of [
    [Object.assign(new Error('address in use /secret/path:3000'), { code: 'EADDRINUSE' }), 'address-in-use', 'EADDRINUSE'],
    [Object.assign(new Error('permission denied /private/cert.pem'), { code: 'EACCES' }), 'permission', 'EACCES'],
    [new Error('unspecified internal error'), 'unknown', 'UNKNOWN'],
    [null, 'unknown', 'UNKNOWN'],
    [undefined, 'unknown', 'UNKNOWN']
  ]) {
    const lifecycle = createRuntimeLifecycle(), target = new EventEmitter(), logger = { log: jest.fn() };
    target.exit = jest.fn();
    const owner = createRuntimeProcess({ runtimeLifecycle: lifecycle, processTarget: target, logger });
    const server = new EventEmitter();
    server.closeIdleConnections = jest.fn();
    server.close = cb => cb();
    owner.listen({ listen: () => server }, 0);
    server.emit('error', error);

    const expectedLine = `[runtime] initialization-failure ${JSON.stringify({ phase: 'http-listen', category: expectedCategory, code: expectedCode })}`;
    expect(logger.log).toHaveBeenCalledWith(expectedLine);
    const loggedMessages = logger.log.mock.calls.map(c => c[0]);
    for (const msg of loggedMessages) {
      expect(msg).not.toContain('/secret/path');
      expect(msg).not.toContain('/private/cert.pem');
      expect(msg).not.toContain('permission denied');
      expect(msg).not.toContain('unspecified internal error');
    }
    expect((await owner.stop('test')).status).toBe('failed');
    expect(target.exitCode).toBe(1);
  }
});

test('synchronous listen throw logs initialization failure and propagates failure without swallowing', async () => {
  const lifecycle = createRuntimeLifecycle(), target = new EventEmitter(), logger = { log: jest.fn() };
  target.exit = jest.fn();
  const owner = createRuntimeProcess({ runtimeLifecycle: lifecycle, processTarget: target, logger });
  const syncError = Object.assign(new Error('private sync listen failure: /secret/bind'), { code: 'EADDRINUSE' });
  const throwingApp = {
    listen: () => {
      throw syncError;
    }
  };
  expect(() => owner.listen(throwingApp, 0)).toThrow(syncError);
  expect(logger.log).toHaveBeenCalledWith(
    '[runtime] initialization-failure {"phase":"http-listen","category":"address-in-use","code":"EADDRINUSE"}'
  );
  for (const call of logger.log.mock.calls) {
    expect(call[0]).not.toContain('/secret/bind');
    expect(call[0]).not.toContain('private sync listen failure');
  }
  const shutdown = await owner.stop('test');
  expect(shutdown.status).toBe('failed');
  expect(shutdown.failures).toEqual(['http-listen']);
  expect(target.exitCode).toBe(1);
});

test('synchronous listen throw inside startup propagates failure and preserves single http-listen diagnostic', async () => {
  const lifecycle = createRuntimeLifecycle(), target = new EventEmitter(), logger = { log: jest.fn() };
  target.exit = jest.fn();
  const owner = createRuntimeProcess({ runtimeLifecycle: lifecycle, processTarget: target, logger });
  const syncError = Object.assign(new Error('private sync listen inside start'), { code: 'EADDRINUSE' });
  const throwingApp = {
    listen: () => {
      throw syncError;
    }
  };
  await owner.start(async () => {
    owner.listen(throwingApp, 0);
  });
  const diagnosticCalls = logger.log.mock.calls.filter(c => typeof c[0] === 'string' && c[0].startsWith('[runtime] initialization-failure'));
  expect(diagnosticCalls).toHaveLength(1);
  expect(diagnosticCalls[0][0]).toBe(
    '[runtime] initialization-failure {"phase":"http-listen","category":"address-in-use","code":"EADDRINUSE"}'
  );
  for (const call of logger.log.mock.calls) {
    expect(call[0]).not.toContain('private sync listen inside start');
  }
  const shutdown = await owner.stop('test');
  expect(shutdown.status).toBe('failed');
  expect(shutdown.failures).toEqual(['http-listen']);
  expect(target.exitCode).toBe(1);
});

test('single diagnostic emitted across repeated failure calls', async () => {
  const lifecycle = createRuntimeLifecycle(), target = new EventEmitter(), logger = { log: jest.fn() };
  target.exit = jest.fn();
  const owner = createRuntimeProcess({ runtimeLifecycle: lifecycle, processTarget: target, logger });
  const server = new EventEmitter();
  server.closeIdleConnections = jest.fn();
  server.close = cb => cb();
  owner.listen({ listen: () => server }, 0);
  server.emit('error', Object.assign(new Error('first private error'), { code: 'EADDRINUSE' }));
  server.emit('error', Object.assign(new Error('second private error'), { code: 'EACCES' }));
  owner.reportInitializationFailure('http-listen', Object.assign(new Error('third private error'), { code: 'EMFILE' }));

  const diagnosticCalls = logger.log.mock.calls.filter(c => typeof c[0] === 'string' && c[0].startsWith('[runtime] initialization-failure'));
  expect(diagnosticCalls).toHaveLength(1);
  expect(diagnosticCalls[0][0]).toBe(
    '[runtime] initialization-failure {"phase":"http-listen","category":"address-in-use","code":"EADDRINUSE"}'
  );
  for (const call of logger.log.mock.calls) {
    expect(call[0]).not.toContain('private error');
  }
  const shutdown = await owner.stop('test');
  expect(shutdown.failures).toEqual(['http-listen']);
});

test('Express 5 listen callback forwards bind errors to initialization failure without invoking ready', async () => {
  const lifecycle = createRuntimeLifecycle(), target = new EventEmitter(), logger = { log: jest.fn() };
  target.exit = jest.fn();
  const owner = createRuntimeProcess({ runtimeLifecycle: lifecycle, processTarget: target, logger });
  const server = new EventEmitter();
  server.closeIdleConnections = jest.fn();
  server.close = cb => cb();
  const ready = jest.fn();
  let listenCb;
  owner.listen({ listen: (_port, cb) => { listenCb = cb; return server; } }, 0, ready);
  listenCb(Object.assign(new Error('port busy /secret/bind'), { code: 'EADDRINUSE' }));

  expect(ready).not.toHaveBeenCalled();
  expect(logger.log).toHaveBeenCalledWith(
    '[runtime] initialization-failure {"phase":"http-listen","category":"address-in-use","code":"EADDRINUSE"}'
  );
  const shutdown = await owner.stop('test');
  expect(shutdown.status).toBe('failed');
  expect(target.exitCode).toBe(1);
});

test('Express 5 listen callback invokes ready on clean bind and tolerates omitted ready callback', () => {
  const lifecycle = createRuntimeLifecycle(), target = new EventEmitter(), logger = { log: jest.fn() };
  const owner = createRuntimeProcess({ runtimeLifecycle: lifecycle, processTarget: target, logger });
  const server = new EventEmitter();
  server.closeIdleConnections = jest.fn();
  server.close = cb => cb();
  const ready = jest.fn();
  let listenCb;
  owner.listen({ listen: (_port, cb) => { listenCb = cb; return server; } }, 0, ready);
  listenCb();
  expect(ready).toHaveBeenCalledTimes(1);

  const ownerNoReady = createRuntimeProcess({ runtimeLifecycle: createRuntimeLifecycle(), processTarget: new EventEmitter(), logger });
  let noReadyCb;
  ownerNoReady.listen({ listen: (_port, cb) => { noReadyCb = cb; return server; } }, 0);
  expect(() => noReadyCb()).not.toThrow();
});

test('real Express 5 EADDRINUSE listen failure emits one diagnostic and skips ready', async () => {
  const express = require('express');
  const net = require('node:net');
  const blocker = net.createServer();
  await new Promise(resolve => blocker.listen(0, '127.0.0.1', resolve));
  const { port } = blocker.address();
  const lifecycle = createRuntimeLifecycle(), target = new EventEmitter(), logger = { log: jest.fn() };
  target.exit = jest.fn();
  const owner = createRuntimeProcess({ runtimeLifecycle: lifecycle, processTarget: target, logger });
  const ready = jest.fn();
  try {
    const app = express();
    owner.listen(app, { port, host: '127.0.0.1' }, ready);
    await new Promise(resolve => {
      const check = () => {
        if (logger.log.mock.calls.some(c => typeof c[0] === 'string' && c[0].includes('EADDRINUSE'))) return resolve();
        setImmediate(check);
      };
      check();
    });
    expect(ready).not.toHaveBeenCalled();
    const diagCalls = logger.log.mock.calls.filter(c => typeof c[0] === 'string' && c[0].startsWith('[runtime] initialization-failure'));
    expect(diagCalls).toHaveLength(1);
    expect(diagCalls[0][0]).toBe('[runtime] initialization-failure {"phase":"http-listen","category":"address-in-use","code":"EADDRINUSE"}');
    const shutdown = await owner.stop('test');
    expect(shutdown.status).toBe('failed');
    expect(target.exitCode).toBe(1);
  } finally {
    await new Promise(resolve => blocker.close(resolve));
  }
});

test('real Express 5 sendRuntimeFile serves files under dot-prefixed ancestor directories while denying dotfiles', async () => {
  const express = require('express');
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const request = require('supertest');
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'send-runtime-file-'));
  const dotParent = path.join(base, '.dot-ancestor');
  fs.mkdirSync(dotParent, { recursive: true });
  const allowedFile = path.join(dotParent, 'clip.txt');
  const hiddenFile = path.join(dotParent, '.secret');
  fs.writeFileSync(allowedFile, 'ok-body', 'utf8');
  fs.writeFileSync(hiddenFile, 'hidden-secret', 'utf8');
  try {
    const app = express();
    app.get('/ok', (_req, res) => sendRuntimeFile(res, allowedFile));
    app.get('/hidden', (_req, res) => sendRuntimeFile(res, hiddenFile));
    const okRes = await request(app).get('/ok');
    expect(okRes.status).toBe(200);
    expect(okRes.text).toBe('ok-body');
    const hiddenRes = await request(app).get('/hidden');
    expect(hiddenRes.status).toBe(404);
    expect(hiddenRes.text).not.toContain('hidden-secret');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('source ownership survives disconnect and pipe errors until actual close', async () => {
  for (const scenario of ['normal', 'error', 'throw', 'disconnect']) {
    const source = new EventEmitter(), res = response(), onError = jest.fn();
    source.destroy = jest.fn(); source.pipe = jest.fn(() => { if (scenario === 'throw') throw new Error('pipe'); });
    const done = jest.fn(); const work = pipeRuntimeStream(source, res, onError).then(done);
    if (scenario === 'error') source.emit('error', new Error('read'));
    if (scenario === 'disconnect') res.emit('close');
    await tick(); expect(done).not.toHaveBeenCalled(); source.emit('close'); await work;
    expect(onError).toHaveBeenCalledTimes(scenario === 'throw' ? 1 : 0);
  }
});

test.each([null, { statusCode: 404 }, {}, { headersSent: true }, { destroyed: true }])('sendFile waits for completion %j', async options => {
  const res = response(); let callback; let receivedArgs;
  res.sendFile = (file, opts, cb) => { receivedArgs = [file, opts]; callback = cb; };
  const done = jest.fn(), work = sendRuntimeFile(res, '/synthetic').then(done);
  await tick(); expect(done).not.toHaveBeenCalled();
  expect(receivedArgs).toEqual(['synthetic', { root: '/' }]);
  Object.assign(res, options); callback(options); await work;
});

test('static adapter owns callback and preserves routing/error cases', async () => {
  const setHeaders = jest.fn(), serve = createRuntimeStatic({ root: '/public', setHeaders });
  for (const [method, pathname, error, headersSent, destroyed] of [
    ['POST', '/', null], ['GET', '/%FF', null], ['GET', '/', null], ['HEAD', '/a.js', { statusCode: 404 }],
    ['GET', '/dir', { code: 'EISDIR' }], ['GET', '/a', { statusCode: 500 }],
    ['GET', '/a', { statusCode: 404 }, true], ['GET', '/a', { statusCode: 404 }, false, true]
  ]) {
    const req = { method, path: pathname, originalUrl: pathname + '?v=1' }, res = response(), next = jest.fn();
    Object.assign(res, { headersSent, destroyed });
    res.sendFile = jest.fn((file, options, cb) => cb(error));
    await serve(req, res, next);
    if (method === 'POST' || pathname === '/%FF') expect(next).toHaveBeenCalledWith();
    else expect(res.sendFile).toHaveBeenCalled();
  }
});

test('injected auth ownership preserves synchronous APIs and synchronous throws', async () => {
  const runtimeLifecycle = createRuntimeLifecycle();
  const owner = createAuthRuntimeOwnership({ runtimeLifecycle, label: 'sync-auth' });
  expect(owner.run(() => ({ status: 200 }))).toEqual({ status: 200 });
  expect(() => owner.run(() => { throw new Error('sync'); })).toThrow('sync');
  expect((await runtimeLifecycle.shutdown('test')).status).toBe('drained');
});

test.each([false, true])('explicit callback registration retains foreign next and descendants (error=%s)', async errorMode => {
  const runtimeLifecycle = createRuntimeLifecycle(), handlers = createRuntimeHandlers({ runtimeLifecycle });
  const raw = { use: jest.fn() }, router = createRuntimeRouter(raw), req = {}, res = response();
  injectRuntimeHandlers(handlers)(req, res, () => {});
  let callback, release;
  const capture = next => { callback = next; };
  router.use(runtimeCallback(errorMode
    ? function failure(error, request, response, next) { capture(next); }
    : function middleware(request, response, next) { capture(next); }));
  const next = jest.fn(() => runtimeLifecycle.run('descendant', () => new Promise(resolve => { release = resolve; })));
  const wrapped = raw.use.mock.calls[0][0];
  const work = errorMode ? wrapped(new Error('test'), req, res, next) : wrapped(req, res, next);
  const done = jest.fn(), stopped = runtimeLifecycle.shutdown('test').then(done);
  res.emit('close'); await tick(); expect(done).not.toHaveBeenCalled();
  callback(); callback(); expect(next).toHaveBeenCalledTimes(1);
  await work; await tick(); expect(done).not.toHaveBeenCalled();
  release(); await stopped; expect(done.mock.calls[0][0].status).toBe('drained');
});

test('opaque callback without completion times out, but terminal synchronous handlers settle', async () => {
  const lifecycle = createRuntimeLifecycle({ timeoutMs: 30, cancelReserveMs: 10 });
  const raw = { get: jest.fn() }, router = createRuntimeRouter(raw), req = {}, res = response();
  injectRuntimeHandlers(createRuntimeHandlers({ runtimeLifecycle: lifecycle }))(req, res, () => {});
  router.get('/sync', (request, response, next) => response.end());
  await raw.get.mock.calls[0][1](req, res, jest.fn());
  router.get('/opaque', runtimeCallback((request, response) => { response.end(); }));
  raw.get.mock.calls[1][1](req, res, jest.fn());
  res.emit('close');
  expect((await lifecycle.shutdown('test')).status).toBe('timed_out');
  expect(() => runtimeCallback(null)).toThrow('Callback middleware required');
});

test('callback descriptors preserve non-lifecycle callback and error invocation', () => {
  const raw = { use: jest.fn() }, router = createRuntimeRouter(raw), next = jest.fn();
  router.use(runtimeCallback((req, res, next) => next()));
  raw.use.mock.calls[0][0]({}, {}, next);
  router.use(runtimeCallback(function failure(error, req, res, next) { next(error); }));
  raw.use.mock.calls[1][0]('error', {}, {}, next);
  expect(next.mock.calls).toEqual([[], ['error']]);
});

test('callback descriptor retains a returned promise beyond next and keeps the original receiver', async () => {
  const lifecycle = createRuntimeLifecycle(), raw = { use: jest.fn() }, req = {}, res = response();
  injectRuntimeHandlers(createRuntimeHandlers({ runtimeLifecycle: lifecycle }))(req, res, () => {});
  const receiver = { marker: true }; let release;
  createRuntimeRouter(raw).use(runtimeCallback(function middleware(request, response, next) {
    expect(this).toBe(receiver); next();
    return new Promise(resolve => { release = resolve; });
  }));
  const next = jest.fn(), work = raw.use.mock.calls[0][0].call(receiver, req, res, next);
  const done = jest.fn(), stopped = lifecycle.shutdown('test').then(done);
  await tick(); expect(next).toHaveBeenCalledTimes(1); expect(done).not.toHaveBeenCalled();
  release(); await work; await stopped;
  expect(done.mock.calls[0][0].status).toBe('drained');
});
