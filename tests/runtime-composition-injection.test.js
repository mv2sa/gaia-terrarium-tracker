'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const request = require('supertest');
const { createRuntimeRouteDeps } = require('../lib/server-wiring/runtime-route-deps');
const { createRuntimeLifecycle } = require('../lib/runtime-lifecycle');
const { createRuntimeHandlers } = require('../lib/runtime-handlers');
const { injectRuntimeHandlers } = require('../lib/runtime-router');
const { createCaretakerNoteRouter } = require('../routes/caretaker-note');
const { createStaticRouter, sendAppShellFile } = require('../routes/static');
const { createArchiveRouter } = require('../routes/archive');
const { createSensorTrendsRouter } = require('../routes/sensor-trends');

const routesDir = path.join(__dirname, '../routes');
const routeFiles = fs.readdirSync(routesDir).filter(file => file.endsWith('.js'));

test('route sources receive runtime capabilities and never import their implementation', () => {
  for (const file of routeFiles) {
    const source = fs.readFileSync(path.join(routesDir, file), 'utf8');
    expect(source).not.toMatch(/require\(['"][^'"]*runtime[^'"]*['"]\)/);
    expect(source).toContain('createRouter');
  }
});

test.each([false, true])('arbitrary standalone factory receives optional router constructor injected=%s', async injected => {
  const runtime = createRuntimeRouteDeps(), createRouter = jest.fn(runtime.createRouter);
  const app = express(), lifecycle = createRuntimeLifecycle();
  app.use(injectRuntimeHandlers(createRuntimeHandlers({ runtimeLifecycle: lifecycle })));
  app.use((req, res, next) => { req.tPaths = { terrariumId: 'arbitrary' }; next(); });
  app.use(createCaretakerNoteRouter({ ...(injected ? { createRouter } : {}), service: {
    getNote: scope => ({ body: { terrarium: scope.terrariumId } })
  } }));
  expect((await request(app).get('/api/caretaker-note')).body).toEqual({ terrarium: 'arbitrary' });
  expect(createRouter).toHaveBeenCalledTimes(injected ? 1 : 0);
  expect((await lifecycle.shutdown('test')).status).toBe('drained');
});

test('injected arbitrary factory retains its complete write after disconnect and fencing', async () => {
  const { EventEmitter } = require('events');
  const lifecycle = createRuntimeLifecycle(), req = { method: 'POST', url: '/api/caretaker-note', body: {}, tPaths: {} };
  const res = new EventEmitter(); res.json = jest.fn();
  injectRuntimeHandlers(createRuntimeHandlers({ runtimeLifecycle: lifecycle }))(req, res, () => {});
  let release;
  const router = createCaretakerNoteRouter({ ...createRuntimeRouteDeps(), service: {
    saveNote: () => new Promise(resolve => { release = () => resolve({ body: { ok: true } }); })
  } });
  router(req, res, jest.fn());
  const closed = jest.fn(); lifecycle.registerResource('provider', closed);
  res.emit('close'); const stop = lifecycle.shutdown('test');
  await new Promise(resolve => setImmediate(resolve)); expect(closed).not.toHaveBeenCalled();
  release(); expect((await stop).status).toBe('drained');
  expect(res.json).toHaveBeenCalledWith({ ok: true }); expect(closed).toHaveBeenCalledTimes(1);
});

test('stream and static route factories delegate to composition-supplied completion adapters', async () => {
  const deps = createRuntimeRouteDeps(), app = express();
  const sendFile = jest.fn((res, file) => { res.json({ file }); return Promise.resolve(); });
  const pipeStream = jest.fn((source, res) => { res.end('archive'); return Promise.resolve(); });
  const source = { once: jest.fn(), destroy: jest.fn() };
  app.use((req, res, next) => { req.tPaths = { terrariumId: 'arbitrary', notesDir: '/notes' }; next(); });
  app.use(createArchiveRouter({ ...deps, pipeStream, archiveService: {
    openDownload: () => ({ status: 200, item: { filename: 'original.txt' }, stream: source })
  } }));
  const createStatic = jest.fn(() => (req, res, next) => next());
  app.use(createStaticRouter({ ...deps, sendFile, createStatic, publicDir: '/public',
    setAppShellNoCacheHeaders: jest.fn(), service: { timelapseVideoPath: () => '/video.mp4' } }));
  expect((await request(app).get('/api/archive/download')).body.toString()).toBe('archive');
  expect((await request(app).get('/timelapse.mp4')).body.file).toBe('/video.mp4');
  expect((await request(app).get('/style-guide')).body.file).toBe('/public/style-guide.html');
  expect((await request(app).get('/app')).body.file).toBe('/public/index.html');
  expect((await request(app).get('/')).body.file).toBe('/public/index.html');
  expect(sendFile).toHaveBeenCalledTimes(4); expect(pipeStream).toHaveBeenCalledTimes(1);
  expect(createStatic).toHaveBeenCalledWith({ root: '/public', setHeaders: expect.any(Function) });
});

test('standalone static routes retain Express file and shell defaults', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'static-injection-'));
  try {
    fs.writeFileSync(path.join(root, 'index.html'), 'shell');
    fs.writeFileSync(path.join(root, 'style-guide.html'), 'guide');
    const app = express();
    app.use((req, res, next) => { req.tPaths = { terrariumId: 'arbitrary' }; next(); });
    app.use(createStaticRouter({ publicDir: root, setAppShellNoCacheHeaders: () => {},
      service: { timelapseVideoPath: () => path.join(root, 'index.html') } }));
    expect((await request(app).get('/timelapse.mp4')).text).toBe('shell');
    expect((await request(app).get('/style-guide')).text).toBe('guide');
    expect((await request(app).get('/missing')).text).toBe('shell');
    const res = { sendFile: jest.fn() }, headers = jest.fn();
    sendAppShellFile(res, '/shell', headers);
    expect(res.sendFile).toHaveBeenCalledWith('shell', { root: '/' }); expect(headers).toHaveBeenCalledWith(res, '/shell');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('standalone legacy trend fanout without its completion dependency fails before starting readers', async () => {
  const read = jest.fn(), app = express();
  app.use((req, res, next) => { req.tPaths = { terrarium: { id: 'arbitrary' } }; next(); });
  app.use(createSensorTrendsRouter({ normalizeRange: () => '1d', rangeDays: () => 1,
    isReferenceZone: () => false, readSensorCacheRangeForTerrariumId: () => ({ available: false }),
    formatLocalDateTime: date => date.toISOString(), fetchPiHistoryRange: read, logger: { error: jest.fn() } }));
  const result = await request(app).get('/api/sensor-trends');
  expect(result.status).toBe(500);
  expect(result.body.error).toBe('Sensor trend fanout completion dependency required');
  expect(read).not.toHaveBeenCalled();
});

test.each([false, true])('actual server composition injects every mounted route factory, override=%s', async override => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-injection-'));
  const env = { ...process.env }, seen = new Set(), expected = new Set();
  let app;
  try {
    for (const dir of ['notes/arbitrary', 'public', 'timelapse']) fs.mkdirSync(path.join(root, dir), { recursive: true });
    fs.writeFileSync(path.join(root, 'notes/terrariums.json'), JSON.stringify({ default_terrarium: 'arbitrary',
      terrariums: [{ id: 'arbitrary', name: 'Synthetic', theme: 'tropical', has_sensors: false, has_camera: false }] }));
    Object.assign(process.env, { NOTES_DIR: path.join(root, 'notes'), PUBLIC_DIR: path.join(root, 'public'),
      TIMELAPSE_DIR: path.join(root, 'timelapse'), DEMO_NOTES_DIR: path.join(root, 'demo'),
      SENSOR_AUTHORITY_DIR: path.join(root, 'sensors'), RESIDENT_PROFILE_AUTHORITY_DIR: path.join(root, 'profiles'),
      TERRARIUM_HELPERS_ONLY: '1', LOCAL_AUTH_ENABLED: '0', AUTH_V2_ENABLED: '1',
      AUTH_V2_PASSKEY_SIGNIN: '1', AUTH_V2_PASSKEY_REGISTRATION: '1', PI_API_URL: 'http://127.0.0.1:1' });
    jest.resetModules();
    for (const file of routeFiles) {
      const modulePath = path.join(routesDir, file);
      const actual = jest.requireActual(modulePath);
      const wrapped = { ...actual };
      for (const [name, factory] of Object.entries(actual)) {
        if (!/^create.*Router$/.test(name)) continue;
        expected.add(`${file}:${name}`);
        wrapped[name] = deps => {
          expect(typeof deps.createRouter).toBe('function');
          if (file === 'residents.js') expect(typeof deps.runtimeCallback).toBe('function');
          if (file === 'archive.js') expect(typeof deps.pipeStream).toBe('function');
          if (file === 'static.js') expect(typeof deps.createStatic).toBe('function');
          if (['static.js', 'images.js'].includes(file)) expect(typeof deps.sendFile).toBe('function');
          if (file === 'sensor-trends.js') expect(typeof deps.waitForAllStarted).toBe('function');
          const createRouter = jest.fn(deps.createRouter);
          const result = factory({ ...deps, createRouter });
          expect(createRouter).toHaveBeenCalledTimes(1);
          seen.add(`${file}:${name}`);
          return result;
        };
      }
      jest.doMock(modulePath, () => wrapped);
    }
    if (override) {
      const builder = jest.requireActual('../lib/server-wiring/route-wiring-deps');
      const capabilities = jest.requireActual('../lib/server-wiring/runtime-route-deps').createRuntimeRouteDeps();
      jest.doMock('../lib/server-wiring/route-wiring-deps', () => ({
        buildRouteWiringDeps: deps => ({ ...builder.buildRouteWiringDeps(deps), routeRuntime: capabilities })
      }));
    }
    app = require('../server');
    expect([...seen].sort()).toEqual([...expected].sort());
    expect(seen.size).toBeGreaterThan(30);
    expect((await request(app).get('/api/version')).status).toBe(200);
    expect((await app.__runtimeContext.lifecycle.shutdown('test')).status).toBe('drained');
  } finally {
    if (app) await app.__runtimeContext.lifecycle.shutdown('cleanup');
    for (const file of routeFiles) jest.dontMock(path.join(routesDir, file));
    jest.dontMock('../lib/server-wiring/route-wiring-deps');
    process.env = env;
    fs.rmSync(root, { recursive: true, force: true });
    jest.resetModules();
  }
});
