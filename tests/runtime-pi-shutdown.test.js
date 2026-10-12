'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createRuntimeLifecycle } = require('../lib/runtime-lifecycle');
const { createPiClient } = require('../lib/pi-fetch');

const gate = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const tick = () => new Promise(resolve => setImmediate(resolve));
const response = body => ({ ok: true, json: () => body });
const lifecycle = () => createRuntimeLifecycle({ timeoutMs: 100, cancelReserveMs: 40 });

test('non-ok body disposal retains the controller and provider until cancel settles', async () => {
  const runtimeLifecycle = lifecycle(), disposal = gate(), close = jest.fn(), external = new AbortController();
  const remove = jest.spyOn(external.signal, 'removeEventListener');
  runtimeLifecycle.registerResource('provider', close);
  const cancel = jest.fn(() => disposal.promise), json = jest.fn(); let signal;
  const client = createPiClient({ runtimeLifecycle, fetchImpl: async (url, init) => {
    signal = init.signal; return { ok: false, status: 502, body: { cancel }, json };
  } });
  const work = client.getJson('/error', { init: { signal: external.signal } }).catch(error => error);
  await tick(); expect(cancel).toHaveBeenCalledTimes(1);
  const stop = runtimeLifecycle.shutdown('test');
  await new Promise(resolve => setTimeout(resolve, 65));
  expect(signal.aborted).toBe(true); expect(close).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled(); expect(json).not.toHaveBeenCalled();
  disposal.resolve();
  expect(await work).toMatchObject({ code: 'PI_BAD_STATUS', status: 502 });
  expect((await stop).status).toBe('drained');
  expect(close).toHaveBeenCalledTimes(1); expect(remove).toHaveBeenCalledTimes(1);
});

test('non-ok uncooperative cancel stays owned beyond caller timeout through shutdown deadline', async () => {
  const runtimeLifecycle = lifecycle(), disposal = gate(), close = jest.fn();
  runtimeLifecycle.registerResource('provider', close);
  const client = createPiClient({ runtimeLifecycle, fetchImpl: async () => ({ ok: false, status: 502,
    body: { cancel: () => disposal.promise } }) });
  await expect(client.getJson('/error', { timeoutMs: 5 })).rejects.toMatchObject({ code: 'PI_TIMEOUT' });
  expect(await runtimeLifecycle.shutdown('test')).toMatchObject({ status: 'timed_out', pending: ['pi-transport'] });
  expect(close).not.toHaveBeenCalled(); disposal.resolve(); await tick();
});

test.each([false, true])('non-ok disposal rejection is observed and makes cleanup unsuccessful, afterTimeout=%s', async afterTimeout => {
  const runtimeLifecycle = lifecycle(), disposal = gate();
  const client = createPiClient({ runtimeLifecycle, fetchImpl: async () => ({ ok: false, status: 502,
    body: { cancel: () => disposal.promise } }) });
  const observed = client.getJson('/error', { timeoutMs: afterTimeout ? 5 : 0 }).catch(error => error);
  if (afterTimeout) expect(await observed).toMatchObject({ code: 'PI_TIMEOUT' });
  const stop = runtimeLifecycle.shutdown('test');
  disposal.reject(new Error('private upstream response'));
  if (!afterTimeout) expect(await observed).toMatchObject({ code: 'PI_BODY_DISPOSAL_FAILED', status: 502,
    message: 'Pi response body disposal failed.' });
  expect(await stop).toMatchObject({ status: 'failed', failures: ['pi-body-disposal'], pending: [] });
});

test('real fetch cancels an unfinished HTTP error body and closes the disposable peer connection', async () => {
  const http = require('http');
  const runtimeLifecycle = createRuntimeLifecycle({ timeoutMs: 3000, cancelReserveMs: 500 });
  const peerClosed = gate(), sockets = new Set(), socketClosures = [];
  const server = http.createServer((req, res) => {
    res.writeHead(502, { 'content-type': 'text/plain' });
    res.write('synthetic unfinished error');
    res.once('close', peerClosed.resolve);
  });
  server.on('connection', socket => {
    sockets.add(socket);
    socketClosures.push(new Promise(resolve => socket.once('close', () => { sockets.delete(socket); resolve(); })));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let deadline;
  try {
    const client = createPiClient({ runtimeLifecycle, baseUrl: `http://127.0.0.1:${server.address().port}` });
    await expect(client.getJson('/error', { timeoutMs: 1000 })).rejects.toMatchObject({ code: 'PI_BAD_STATUS', status: 502 });
    await Promise.race([peerClosed.promise, new Promise((resolve, reject) => {
      deadline = setTimeout(() => reject(new Error('Disposable peer did not observe body close')), 1500);
    })]);
    expect((await runtimeLifecycle.shutdown('test')).status).toBe('drained');
  } finally {
    clearTimeout(deadline);
    const closed = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    await closed;
    await Promise.all(socketClosures);
    expect(sockets.size).toBe(0);
  }
});

test.each(['body', 'fetch', 'late-json-error'])('caller timeout retains actual %s settlement after fencing', async phase => {
  const runtimeLifecycle = lifecycle(), pending = gate(), close = jest.fn();
  runtimeLifecycle.registerResource('provider', close);
  const client = createPiClient({ runtimeLifecycle, fetchImpl: () => phase === 'fetch'
    ? pending.promise : Promise.resolve(response(pending.promise)) });
  await expect(client.getJson('/latest', { timeoutMs: 5 })).rejects.toMatchObject({ code: 'PI_TIMEOUT' });
  const done = jest.fn(), stop = runtimeLifecycle.shutdown('SIGTERM').then(done);
  await tick(); expect(done).not.toHaveBeenCalled(); expect(close).not.toHaveBeenCalled();
  await expect(client.getJson('/new')).rejects.toMatchObject({ code: 'RUNTIME_SHUTTING_DOWN' });
  if (phase === 'fetch') pending.resolve(response(Promise.resolve({ ok: true })));
  else if (phase === 'late-json-error') pending.reject(new SyntaxError('late private body'));
  else pending.resolve({ ok: true });
  await stop;
  expect(done.mock.calls[0][0]).toMatchObject({ status: 'drained', pending: [] });
  expect(close).toHaveBeenCalledTimes(1);
});

test('uncooperative body reaches the unchanged shutdown deadline, never closes provider beneath it', async () => {
  const runtimeLifecycle = lifecycle(), body = gate(), close = jest.fn();
  runtimeLifecycle.registerResource('provider', close);
  const client = createPiClient({ runtimeLifecycle, fetchImpl: async () => response(body.promise) });
  await expect(client.getJson('/latest', { timeoutMs: 5 })).rejects.toMatchObject({ code: 'PI_TIMEOUT' });
  const stop = runtimeLifecycle.shutdown('SIGTERM');
  expect(runtimeLifecycle.shutdown('SIGINT')).toBe(stop);
  expect(await stop).toMatchObject({ status: 'timed_out', signal: 'SIGTERM', pending: ['pi-transport'] });
  expect(close).not.toHaveBeenCalled();
  body.resolve({}); await tick();
});

test.each(['external', 'already-aborted', 'timeout', 'shutdown'])('combined transport signal handles %s and removes caller listeners on settlement', async reason => {
  const runtimeLifecycle = lifecycle(), external = new AbortController(), body = gate();
  const add = jest.spyOn(external.signal, 'addEventListener'), remove = jest.spyOn(external.signal, 'removeEventListener');
  if (reason === 'already-aborted') external.abort('caller');
  let signal;
  const client = createPiClient({ runtimeLifecycle, fetchImpl: async (url, init) => {
    signal = init.signal; return response(body.promise);
  } });
  const work = client.getJson('/latest', { init: { signal: external.signal }, timeoutMs: reason === 'timeout' ? 5 : 0 });
  const observed = work.catch(error => error);
  let stop;
  if (reason === 'external') external.abort('caller');
  if (reason === 'timeout') expect(await observed).toMatchObject({ code: 'PI_TIMEOUT' });
  if (reason === 'shutdown') {
    stop = runtimeLifecycle.shutdown('SIGTERM');
    await new Promise(resolve => setTimeout(resolve, 65));
  }
  expect(signal).not.toBe(external.signal);
  expect(signal.aborted).toBe(true);
  expect(external.signal.aborted).toBe(['external', 'already-aborted'].includes(reason));
  if (external.signal.aborted) expect(signal.reason).toBe('caller');
  expect(add).toHaveBeenCalledTimes(1); expect(remove).not.toHaveBeenCalled();
  body.resolve({ ok: true }); await observed; await tick();
  expect(remove).toHaveBeenCalledWith('abort', add.mock.calls[0][1]);
  expect((await (stop || runtimeLifecycle.shutdown('test'))).status).toBe('drained');
});

test.each(['no-timeout', 'fixture', 'fixture-fallthrough', 'no-abort-controller'])('owns %s work and accepted continuations', async mode => {
  const runtimeLifecycle = lifecycle(), pending = gate(), later = gate(), close = jest.fn();
  runtimeLifecycle.registerResource('provider', close);
  const original = global.AbortController;
  if (mode === 'no-abort-controller') global.AbortController = undefined;
  try {
    const options = { runtimeLifecycle, fetchImpl: async () => response(later.promise) };
    if (mode.startsWith('fixture')) options.fixtureResolver = async () => {
      await pending.promise;
      if (mode === 'fixture') return runtimeLifecycle.run('fixture-continuation', () => later.promise);
      return undefined;
    };
    const client = createPiClient(options);
    const work = client.getJson('/latest');
    const stop = runtimeLifecycle.shutdown('test');
    pending.resolve(); await tick(); expect(close).not.toHaveBeenCalled();
    later.resolve({ ok: true }); expect(await work).toEqual({ ok: true });
    expect((await stop).status).toBe('drained'); expect(close).toHaveBeenCalledTimes(1);
  } finally { global.AbortController = original; }
});

test('synchronous fetch errors release ownership without poisoning later shutdown', async () => {
  const runtimeLifecycle = lifecycle();
  const client = createPiClient({ runtimeLifecycle, fetchImpl: () => { throw new Error('fetch failed'); } });
  await expect(client.getJson('/latest')).rejects.toThrow('fetch failed');
  expect((await runtimeLifecycle.shutdown('test')).status).toBe('drained');
});

test('actual production root injects its shared lifecycle into the shared Pi client', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'production-pi-ownership-'));
  const env = { ...process.env }, fetch = global.fetch, body = gate();
  let app;
  try {
    for (const dir of ['notes', 'public', 'timelapse']) fs.mkdirSync(path.join(root, dir));
    Object.assign(process.env, { TERRARIUM_HELPERS_ONLY: '1', LOCAL_AUTH_ENABLED: '0', AUTH_V2_ENABLED: '0',
      NOTES_DIR: path.join(root, 'notes'), PUBLIC_DIR: path.join(root, 'public'), TIMELAPSE_DIR: path.join(root, 'timelapse'),
      DEMO_NOTES_DIR: path.join(root, 'demo'), SENSOR_AUTHORITY_DIR: path.join(root, 'sensors'),
      RESIDENT_PROFILE_AUTHORITY_DIR: path.join(root, 'profiles'), PI_API_URL: 'http://synthetic.invalid' });
    global.fetch = jest.fn(async () => response(body.promise));
    jest.resetModules(); app = require('../server');
    const runtime = app.__runtimeContext;
    await expect(runtime.services.piClient.getJson('/api/sensors/latest', { timeoutMs: 5 })).rejects.toMatchObject({ code: 'PI_TIMEOUT' });
    expect(global.fetch).toHaveBeenCalledWith('http://synthetic.invalid/api/sensors/latest', expect.objectContaining({ signal: expect.anything() }));
    const closed = jest.fn(); runtime.lifecycle.registerResource('proof-provider', closed);
    const stop = runtime.lifecycle.shutdown('test');
    await tick(); expect(closed).not.toHaveBeenCalled();
    body.resolve({ probes: {} });
    expect((await stop).status).toBe('drained'); expect(closed).toHaveBeenCalledTimes(1);
  } finally {
    body.resolve({});
    if (app) await app.__runtimeContext.lifecycle.shutdown('cleanup');
    global.fetch = fetch; process.env = env; jest.resetModules();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
