'use strict';

const express = require('express');
const request = require('supertest');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { EventEmitter } = require('events');
const { createHash } = require('crypto');
const { createMediaOriginals } = require('../lib/media-originals');
const { createMediaReferences } = require('../lib/media-references');
const { sendMediaOriginal } = require('../lib/media-http');
const { createMediaThumbnailsRouter } = require('../routes/media-thumbnails');

const jpeg = Buffer.from([255, 216, 255, 192, 0, 8, 8, 0, 40, 0, 80, 1, 255, 217]);

describe('opaque scoped thumbnail/original router', () => {
  let root, references, thumbnails, scope, app, issued, deps, context;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'media-route-'));
    fs.writeFileSync(path.join(root, 'private.jpg'), jpeg);
    const originals = createMediaOriginals({ fs, path });
    const source = originals.open({ root, relativePath: 'private.jpg', lazy: true });
    source.close();
    scope = { key: 'private-scope', generation: 1, id: 'arbitrary-enclosure' };
    context = { ...scope, uploadRoot: root, demo: false };
    references = createMediaReferences({ fs, path, originals, resolveScope: () => context,
      resolveCamera: () => null, resolveDemoAsset: () => null, resolveResidentReference: () => null,
      validateScope: () => true, now: Date.now });
    issued = references.issue(scope, { kind: 'upload', relativePath: 'private.jpg', identity: source.identity });
    thumbnails = { getThumbnail: jest.fn(async ({ source }) => {
      expect(source.verify(source.identity)).toBe(true);
      return { state: 'created', bytes: jpeg };
    }) };
    deps = { express, references, thumbnails, resolveScope: () => scope, sendMediaOriginal };
    app = express(); app.use(createMediaThumbnailsRouter(deps));
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  test('serves thumbnail bytes, not result path, with explicit scope and defaults', async () => {
    thumbnails.getThumbnail.mockResolvedValue({ state: 'hit', bytes: jpeg, path: '/private/never-open' });
    const response = await request(app).get(issued.thumbnail_url).expect(200);
    expect(response.body).toEqual(jpeg);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['content-type']).toContain('image/jpeg');
    expect(thumbnails.getThumbnail.mock.calls[0][0]).toMatchObject({ sourceKind: 'upload', variant: 'timeline',
      scopeKey: JSON.stringify([scope.key, scope.generation, scope.id]) });
    await request(app).get(`${issued.thumbnail_url}&variant=overview`).expect(200);
    expect(thumbnails.getThumbnail.mock.calls[1][0].variant).toBe('overview');
  });

  test('original shared helper retains hash, HEAD, range, conditionals and no-store', async () => {
    const original = await request(app).get(issued.original_url).expect(200);
    expect(original.body).toEqual(jpeg);
    expect(original.headers['cache-control']).toBe('no-store');
    const head = await request(app).head(issued.original_url).expect(200);
    expect(head.headers['content-length']).toBe(String(jpeg.length));
    expect(head.body).toEqual({});
    const range = await request(app).get(issued.original_url).set('Range', 'bytes=2-5').expect(206);
    expect(range.body).toEqual(jpeg.subarray(2, 6));
    await request(app).get(issued.original_url).set('If-None-Match', original.headers.etag).expect(304);
    await request(app).get(issued.original_url).set('Range', 'bytes=999-').expect(416);
    expect(createHash('sha256').update(fs.readFileSync(path.join(root, 'private.jpg'))).digest('hex'))
      .toBe(createHash('sha256').update(jpeg).digest('hex'));
    expect(thumbnails.getThumbnail).not.toHaveBeenCalled();
  });

  test.each(['thumbnail', 'original'])('%s rejects missing, duplicated and mismatched explicit scope', async endpoint => {
    const base = `/api/media/${issued.id}/${endpoint}`;
    for (const query of ['', '?terrarium=other', '?terrarium=', '?terrarium=a&terrarium=b']) {
      const response = await request(app).get(base + query).expect(400);
      expect(JSON.stringify(response.body)).not.toContain(root);
      expect(response.headers['cache-control']).toBe('no-store');
    }
  });

  test('invalid variants never acquire a source; unknown and revoked tokens fail closed', async () => {
    for (const variant of ['original', 'overview&variant=timeline']) {
      await request(app).get(`${issued.thumbnail_url}&variant=${variant}`).expect(400);
    }
    await request(app).get('/api/media/unknown/thumbnail?terrarium=arbitrary-enclosure').expect(404);
    references.invalidateScope(scope);
    await request(app).get(issued.original_url).expect(404);
  });

  test('same-name replacement is 409, not different original bytes; generation reset is 404', async () => {
    fs.writeFileSync(path.join(root, 'next.jpg'), 'private-replacement');
    fs.renameSync(path.join(root, 'next.jpg'), path.join(root, 'private.jpg'));
    await request(app).get(issued.original_url).expect(409);
    await request(app).get(issued.thumbnail_url).expect(409);
    context = { ...context, generation: 2 };
    await request(app).get(issued.original_url).expect(404);
  });

  test.each([['busy', 503], ['timeout', 504], ['rejected', 422], ['missing', 404], ['failed', 503], ['unexpected', 503]])(
    '%s maps to %i without private details', async (state, status) => {
      thumbnails.getThumbnail.mockResolvedValue({ state, path: root, error: 'private' });
      const response = await request(app).get(issued.thumbnail_url).expect(status);
      expect(response.body).toEqual({ error: 'Media unavailable.', available: false });
      expect(response.headers['retry-after']).toBe(state === 'busy' ? '1' : undefined);
    });

  test.each([undefined, 'jpeg', Buffer.alloc(2 * 1024 * 1024 + 1), Buffer.from('corrupt')])(
    'invalid worker output is unavailable %#', async bytes => {
      thumbnails.getThumbnail.mockResolvedValue({ state: 'created', bytes });
      await request(app).get(issued.thumbnail_url).expect(503);
    });

  test('unexpected source failure is generic and missing filesystem files are 404', async () => {
    thumbnails.getThumbnail.mockRejectedValue(new Error(root));
    await request(app).get(issued.thumbnail_url).expect(503);
    fs.unlinkSync(path.join(root, 'private.jpg'));
    await request(app).get(issued.original_url).expect(404);
  });

  function handler(endpoint, overrides = {}) {
    const routes = {};
    createMediaThumbnailsRouter({ ...deps, ...overrides,
      express: { Router: () => ({ get: (url, callback) => { routes[url] = callback; } }) } });
    return routes[`/api/media/:id/${endpoint}`];
  }
  function exchange() {
    const req = Object.assign(new EventEmitter(), { query: { terrarium: scope.id }, params: { id: issued.id } });
    const res = Object.assign(new EventEmitter(), { setHeader: jest.fn(), removeHeader: jest.fn(),
      status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis(), type: jest.fn().mockReturnThis(),
      send: jest.fn().mockReturnThis(), destroy: jest.fn() });
    return { req, res };
  }
  function fakeSource(extra = {}) {
    return { scopeKey: 'key', sourceKind: 'upload', identity: {}, close: jest.fn(), verify: () => true, ...extra };
  }

  test.each(['aborted', 'close'])('disconnect %s aborts service and closes source without sending', async event => {
    const { req, res } = exchange();
    const source = fakeSource();
    const run = handler('thumbnail', { references: { open: () => source }, thumbnails: {
      getThumbnail: ({ signal }) => new Promise(resolve => signal.addEventListener('abort', () => resolve({ state: 'rejected' }))),
    } });
    const pending = run(req, res);
    (event === 'aborted' ? req : res).emit(event);
    await pending;
    expect(source.close).toHaveBeenCalledTimes(1);
    expect(res.send).not.toHaveBeenCalled();
    expect(res.json).not.toHaveBeenCalled();
    expect(req.listenerCount('aborted')).toBe(0);
    expect(res.listenerCount('close')).toBe(0);
  });

  test('headers-sent and destroyed failures avoid extra writes; close exceptions are handled', async () => {
    for (const flags of [{ headersSent: true }, { destroyed: true }, {}]) {
      const { req, res } = exchange(); Object.assign(res, flags);
      const source = fakeSource({ close() { throw new Error('private'); } });
      await handler('thumbnail', { references: { open: () => source }, thumbnails: {
        getThumbnail: async () => { throw new Error('private'); },
      } })(req, res);
      if (flags.headersSent) expect(res.destroy).toHaveBeenCalled();
      else if (flags.destroyed) expect(res.json).not.toHaveBeenCalled();
      else expect(res.status).toHaveBeenCalledWith(503);
    }
  });

  test('original verify false, sender failure and cleanup failure remain generic', () => {
    for (const mode of ['verify', 'sender', 'close']) {
      const { req, res } = exchange();
      const source = fakeSource({ verify: () => mode !== 'verify',
        close: () => { if (mode === 'close') throw new Error('private'); } });
      handler('original', { references: { open: () => source },
        sendMediaOriginal() { throw new Error('private'); } })(req, res);
      expect(res.status).toHaveBeenCalledWith(mode === 'verify' ? 409 : 503);
    }
  });

  test('missing resolved scope and constructor dependencies fail closed', async () => {
    const { req, res } = exchange();
    await handler('thumbnail', { resolveScope: () => null })(req, res);
    expect(res.status).toHaveBeenCalledWith(400);
    for (const key of ['express', 'references', 'thumbnails', 'resolveScope', 'sendMediaOriginal']) {
      expect(() => createMediaThumbnailsRouter({ ...deps, [key]: undefined })).toThrow('Trusted');
    }
  });

  test('manifest-only demo originals preserve HEAD/range semantics without opening a real source', async () => {
    const originals = { open: jest.fn(() => { throw new Error('No real fallback'); }) };
    const sha256 = createHash('sha256').update(jpeg).digest('hex');
    references = createMediaReferences({ fs, path, originals,
      resolveScope: () => ({ ...scope, demo: true }), resolveCamera: () => null,
      resolveDemoAsset: () => ({ buffer: jpeg, sha256, mtimeMs: 0 }), resolveResidentReference: () => null,
      validateScope: () => true, now: Date.now });
    const demo = references.issue(scope, { kind: 'demo_asset', relativePath: 'manifest-asset',
      identity: { sha256, mtimeMs: 0, size: jpeg.length } });
    app = express(); app.use(createMediaThumbnailsRouter({ ...deps, references }));
    const full = await request(app).get(demo.original_url).expect(200);
    expect(full.body).toEqual(jpeg);
    expect(full.headers['cache-control']).toBe('no-store');
    const range = await request(app).get(demo.original_url).set('Range', 'bytes=1-3').expect(206);
    expect(range.body).toEqual(jpeg.subarray(1, 4));
    await request(app).head(demo.original_url).expect(200);
    await request(app).get(demo.original_url).set('If-None-Match', full.headers.etag).expect(304);
    await request(app).get(demo.thumbnail_url).expect(200);
    expect(originals.open).not.toHaveBeenCalled();
  });

  test('original HEAD has no thumbnail input cap', async () => {
    const source = fakeSource({ size: 75 * 1024 * 1024,
      identity: { dev: 1, ino: 2, size: 75 * 1024 * 1024, mtimeMs: 1000, ctimeMs: 1000 } });
    app = express();
    app.use(createMediaThumbnailsRouter({ ...deps, references: { open: () => source } }));
    const head = await request(app).head(issued.original_url).expect(200);
    expect(head.headers['content-length']).toBe(String(75 * 1024 * 1024));
    expect(thumbnails.getThumbnail).not.toHaveBeenCalled();
    expect(source.close).toHaveBeenCalled();
  });

  test('resident_reference serves original and thumbnail bytes, with range, conditional and 409 on change', async () => {
    const residentsDir = path.join(root, 'residents', 'fern');
    fs.mkdirSync(residentsDir, { recursive: true });
    fs.writeFileSync(path.join(residentsDir, 'profile.jpg'), jpeg);
    const originals = createMediaOriginals({ fs, path });
    const pinned = originals.open({ root, relativePath: 'residents/fern/profile.jpg', lazy: true });
    const identity = pinned.identity; pinned.close();
    let resident = { root, relativePath: 'residents/fern/profile.jpg', identity };
    const local = createMediaReferences({ fs, path, originals,
      resolveScope: () => ({ ...scope, uploadRoot: root, demo: false }),
      resolveCamera: () => null, resolveDemoAsset: () => null,
      resolveResidentReference: () => resident, validateScope: () => true, now: Date.now });
    const reference = local.issue(scope, { kind: 'resident_reference', relativePath: 'residents/fern/profile.jpg', identity });
    const localThumbs = { getThumbnail: jest.fn(async ({ source }) => {
      expect(source.verify(source.identity)).toBe(true);
      return { state: 'created', bytes: jpeg };
    }) };
    const localApp = express();
    localApp.use(createMediaThumbnailsRouter({ ...deps, references: local, thumbnails: localThumbs }));
    const thumbnail = await request(localApp).get(reference.thumbnail_url).expect(200);
    expect(thumbnail.body).toEqual(jpeg);
    expect(thumbnail.headers['cache-control']).toBe('no-store');
    const original = await request(localApp).get(reference.original_url).expect(200);
    expect(original.body).toEqual(jpeg);
    const range = await request(localApp).get(reference.original_url).set('Range', 'bytes=1-3').expect(206);
    expect(range.body).toEqual(jpeg.subarray(1, 4));
    await request(localApp).get(reference.original_url).set('If-None-Match', original.headers.etag).expect(304);
    expect((await request(localApp).get(reference.thumbnail_url.replace('terrarium=arbitrary-enclosure', 'terrarium=other'))).status).toBe(400);
    // Same-name replacement fails closed with MEDIA_CHANGED.
    fs.writeFileSync(path.join(residentsDir, 'next.jpg'), Buffer.from('replacement'));
    fs.renameSync(path.join(residentsDir, 'next.jpg'), path.join(residentsDir, 'profile.jpg'));
    await request(localApp).get(reference.original_url).expect(409);
    await request(localApp).get(reference.thumbnail_url).expect(409);
    resident = null;
    await request(localApp).get(reference.original_url).expect(409);
  });
});
