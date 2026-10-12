'use strict';

const express = require('express');
const request = require('supertest');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { Readable, PassThrough } = require('stream');
const { EventEmitter } = require('events');
const { createArchiveRouter } = require('../routes/archive');

describe('historical archive HTTP API', () => {
  let notesDir, deps, app;
  const terrarium = 'custom-disabled-camera';
  const filename = '2026-01-02-observations.jsonl';
  const original = Buffer.concat([Buffer.from('{"sighting_tier":"candidate"}\r\n\r\nmalformed\n'), Buffer.from([0xff])]);
  beforeEach(() => {
    notesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-route-'));
    fs.mkdirSync(path.join(notesDir, terrarium, 'observations'), { recursive: true });
    fs.writeFileSync(path.join(notesDir, terrarium, 'observations', filename), original);
    deps = { fs, path, notesDir, loadRegistry: () => ({ terrariums: [{ id: terrarium, has_camera: false }] }) };
    app = express();
    app.use(createArchiveRouter(deps));
  });
  afterEach(() => fs.rmSync(notesDir, { recursive: true, force: true }));
  const binary = (res, callback) => {
    const chunks = [];
    res.on('data', chunk => chunks.push(chunk));
    res.on('end', () => callback(null, Buffer.concat(chunks)));
  };

  test('frozen listing shape, original byte attachment and privacy headers', async () => {
    const page = await request(app).get('/api/archive').query({ terrarium }).expect(200);
    expect(Object.keys(page.body).sort()).toEqual(['items', 'next_cursor']);
    expect(Object.keys(page.body.items[0]).sort()).toEqual(['filename', 'id', 'kind', 'size_bytes']);
    const result = await request(app).get('/api/archive/download').query({ terrarium, id: page.body.items[0].id })
      .buffer(true).parse(binary).expect(200);
    expect(result.body).toEqual(original);
    expect(result.headers['content-disposition']).toBe(`attachment; filename="${filename}"`);
    expect(result.headers['content-type']).toBe('application/octet-stream');
    for (const response of [page, result]) {
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.headers['x-content-type-options']).toBe('nosniff');
    }
  });
  test.each([
    [{}, 400], [{ terrarium: 'unknown' }, 404], [{ terrarium: 'demo-any' }, 404],
    [{ terrarium, limit: '101' }, 400], [{ terrarium, cursor: '../../secret' }, 400],
    [{ terrarium: ['one', 'two'] }, 400]
  ])('listing rejects invalid or unsafe query %p', async (query, status) => {
    const response = await request(app).get('/api/archive').query(query).expect(status);
    expect(response.body.error).toBe('Historical archive unavailable.');
    expect(response.text).not.toContain(notesDir);
  });
  test('download rejects missing id, path ids, absent explicit enclosure and unknown catalogue ids', async () => {
    for (const query of [{ terrarium }, { terrarium, id: '../secret' }, { id: 'a'.repeat(64) }]) {
      await request(app).get('/api/archive/download').query(query).expect(400);
    }
    await request(app).get('/api/archive/download').query({ terrarium, id: 'a'.repeat(64) }).expect(404);
  });
  test.each([terrarium, 'demo-fern'])('active demo scope rejects explicit id %s without filesystem access', async explicitId => {
    const scoped = express();
    const loadRegistry = jest.fn();
    const openSync = jest.fn();
    scoped.use((req, res, next) => { req.tPaths = { demo: true, terrariumId: explicitId }; next(); });
    scoped.use(createArchiveRouter({ ...deps, loadRegistry, fs: { ...fs, openSync } }));
    // Client fields cannot override the middleware-owned tPaths object.
    const query = { terrarium: explicitId, 'tPaths[demo]': 'false', demo: 'false' };
    await request(scoped).get('/api/archive').query(query).expect(403);
    await request(scoped).get('/api/archive/download').query({ ...query, id: 'a'.repeat(64) }).expect(403);
    expect(loadRegistry).not.toHaveBeenCalled();
    expect(openSync).not.toHaveBeenCalled();
  });
  test('real registered demo-prefixed enclosure lists and downloads legacy daily originals', async () => {
    const realId = 'demo-fern';
    const legacyFilename = '2026-01-02-report.json';
    fs.mkdirSync(path.join(notesDir, realId, 'observations'), { recursive: true });
    fs.writeFileSync(path.join(notesDir, realId, 'observations', legacyFilename), original);
    const scoped = express();
    scoped.use((req, res, next) => { req.tPaths = { terrariumId: realId, demo: false }; next(); });
    scoped.use(createArchiveRouter({ ...deps, loadRegistry: () => ({ terrariums: [{ id: realId, has_camera: false }] }) }));
    const page = await request(scoped).get('/api/archive').query({ terrarium: realId }).expect(200);
    expect(page.body.items).toEqual([{ id: expect.any(String), kind: 'report', filename: legacyFilename, size_bytes: original.length }]);
    const result = await request(scoped).get('/api/archive/download').query({ terrarium: realId, id: page.body.items[0].id })
      .buffer(true).parse(binary).expect(200);
    expect(result.body).toEqual(original);
    expect(result.headers['content-disposition']).toBe(`attachment; filename="${legacyFilename}"`);
  });
  test('central auth handoff: preceding gate blocks both endpoints before service calls', async () => {
    const archiveService = { listArchive: jest.fn(() => ({ status: 200, body: { items: [], next_cursor: null } })), openDownload: jest.fn() };
    const gated = express();
    gated.use((req, res, next) => {
      if (req.get('x-test-role') !== 'owner') return res.sendStatus(403);
      next();
    });
    gated.use(createArchiveRouter({ archiveService }));
    for (const endpoint of ['/api/archive', '/api/archive/download']) {
      for (const role of ['keeper', 'demo', 'unauthenticated']) await request(gated).get(endpoint).set('x-test-role', role).expect(403);
    }
    expect(archiveService.listArchive).not.toHaveBeenCalled();
    expect(archiveService.openDownload).not.toHaveBeenCalled();
    await request(gated).get('/api/archive').set('x-test-role', 'owner').expect(200);
    expect(archiveService.listArchive).toHaveBeenCalledTimes(1);
  });
  test('unexpected service exceptions and filesystem permissions use generic unavailable response', async () => {
    const broken = express();
    broken.use(createArchiveRouter({ archiveService: { listArchive: () => { throw new Error('/private/path'); } } }));
    const response = await request(broken).get('/api/archive').expect(503);
    expect(response.body).toEqual({ error: 'Historical archive unavailable.', code: 'ARCHIVE_UNAVAILABLE' });
    const unreadable = express();
    unreadable.use(createArchiveRouter({ ...deps, fs: { ...fs, openSync: () => { throw Object.assign(new Error('/secret'), { code: 'EACCES' }); } } }));
    await request(unreadable).get('/api/archive').query({ terrarium }).expect(503);
  });
  test('stream error before headers returns generic JSON and clears attachment', async () => {
    const broken = express();
    broken.use(createArchiveRouter({ archiveService: {
      openDownload: () => ({ status: 200, item: { filename }, stream: new Readable({ read() { this.destroy(new Error('/private/path')); } }) })
    } }));
    const response = await request(broken).get('/api/archive/download').expect(503);
    expect(response.headers['content-disposition']).toBeUndefined();
    expect(response.body.code).toBe('ARCHIVE_UNAVAILABLE');
  });
  test('same-inode truncation before the first read returns 503 instead of a successful empty attachment', async () => {
    const page = await request(app).get('/api/archive').query({ terrarium });
    const broken = express();
    broken.use(createArchiveRouter({ ...deps, fs: { ...fs, createReadStream: (file, options) => {
      fs.truncateSync(path.join(notesDir, terrarium, 'observations', filename), 0);
      return fs.createReadStream(file, options);
    } } }));
    const response = await request(broken).get('/api/archive/download').query({ terrarium, id: page.body.items[0].id }).expect(503);
    expect(response.body.code).toBe('ARCHIVE_UNAVAILABLE');
    expect(response.headers['content-disposition']).toBeUndefined();
  });
  test('same-inode truncation after delivered bytes aborts rather than completing the response', async () => {
    const { createArchiveService } = require('../lib/services/archive');
    const initialService = createArchiveService(deps);
    const id = initialService.listArchive({ terrarium }).body.items[0].id;
    let rawSource;
    const service = createArchiveService({ ...deps, fs: { ...fs, createReadStream: (file, options) => {
      rawSource = fs.createReadStream(file, { ...options, highWaterMark: 3 });
      return rawSource;
    } } });
    const result = service.openDownload({ terrarium, id });
    const { res, invoke } = streamHarness(result.stream);
    const received = [];
    // Consume the real service stream through the registered HTTP handler, while
    // deterministically modelling committed headers after the first delivered chunk.
    result.stream.pipe = () => {
      result.stream.on('data', chunk => {
        received.push(chunk);
        res.headersSent = true;
        fs.truncateSync(path.join(notesDir, terrarium, 'observations', filename), 0);
      });
    };
    const closed = new Promise(resolve => result.stream.once('close', resolve));
    invoke();
    await closed;
    const bytes = Buffer.concat(received);
    expect(bytes.length).toBeGreaterThan(0);
    expect(bytes.length).toBeLessThan(result.item.size_bytes);
    expect(res.destroy).toHaveBeenCalled();
    expect(res.json).not.toHaveBeenCalled();
    expect(result.stream.readableEnded).toBe(false);
    expect(rawSource.closed).toBe(true);
  });

  // Drive the registered public Express handler with controlled streams to exercise
  // connection teardown deterministically, without timing-dependent TCP abort tests.
  function streamHarness(source) {
    const router = createArchiveRouter({ archiveService: {
      openDownload: () => ({ status: 200, item: { filename }, stream: source })
    } });
    const res = new EventEmitter();
    Object.assign(res, { headersSent: false, destroyed: false, writableEnded: false,
      set: jest.fn(), removeHeader: jest.fn(), status: jest.fn(() => res), json: jest.fn(() => { res.writableEnded = true; }),
      destroy: jest.fn(() => { res.destroyed = true; res.emit('close'); }) });
    const handler = router.stack.find(layer => layer.route.path === '/api/archive/download').route.stack[0].handle;
    return { res, invoke: () => handler({ query: { terrarium }, tPaths: { terrariumId: terrarium } }, res) };
  }
  test('errors after headers abort response and destroy source', () => {
    const source = new PassThrough();
    source.pipe = jest.fn();
    const { res, invoke } = streamHarness(source);
    invoke();
    res.headersSent = true;
    source.emit('error', new Error('private'));
    expect(res.destroy).toHaveBeenCalled();
    expect(source.destroyed).toBe(true);
    expect(res.json).not.toHaveBeenCalled();
  });
  test.each([false, true])('synchronous pipe failure cleans up with headersSent=%s', headersSent => {
    const source = new PassThrough();
    const { res, invoke } = streamHarness(source);
    source.pipe = () => { res.headersSent = headersSent; throw new Error('private'); };
    invoke();
    expect(source.destroyed).toBe(true);
    if (headersSent) expect(res.destroy).toHaveBeenCalled();
    else expect(res.status).toHaveBeenCalledWith(503);
  });
  test('client disconnect destroys source; premature source close is reported; normal end is not an error', async () => {
    const source = new PassThrough();
    source.pipe = jest.fn();
    const client = streamHarness(source);
    client.invoke();
    client.res.destroy();
    expect(source.destroyed).toBe(true);

    const premature = new PassThrough();
    premature.pipe = jest.fn();
    const broken = streamHarness(premature);
    broken.invoke();
    premature.emit('close');
    expect(broken.res.status).toHaveBeenCalledWith(503);
    premature.emit('close');

    const completed = Readable.from(['complete']);
    completed.pipe = jest.fn();
    const normal = streamHarness(completed);
    normal.invoke();
    for await (const chunk of completed) expect(chunk).toBe('complete');
    completed.emit('close');
    expect(normal.res.status).not.toHaveBeenCalled();
  });
});
