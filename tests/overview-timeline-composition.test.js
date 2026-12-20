'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const request = require('supertest');
const { EventEmitter } = require('events');
const { mountOverviewTimelineRoutes } = require('../lib/route-wiring/overview-timeline-routes');
const { createRuntimeLifecycle } = require('../lib/runtime-lifecycle');

describe('overview/timeline composition failure and lifecycle boundaries', () => {
  let root, deps, group, app, registrations, raw, io;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'overview-composition-'));
    for (const name of ['notes', 'demo', 'camera', 'public', 'scratch', 'staging']) fs.mkdirSync(path.join(root, name));
    for (const name of ['photos', 'observations']) fs.mkdirSync(path.join(root, 'notes', name));
    io = Object.create(fs);
    raw = { terrariums: [{ id: 'arbitrary', name: 'Named', has_sensors: false, has_camera: false }] };
    deps = { core: { fs: io, path, crypto, os: { tmpdir: () => path.join(root, 'scratch') } },
      paths: { NOTES_DIR: path.join(root, 'notes'), DEMO_NOTES_DIR: path.join(root, 'demo'),
        TIMELAPSE_DIR: path.join(root, 'camera'), PUBLIC_DIR: path.join(root, 'public'), STAGING_DIR: path.join(root, 'staging') },
      constants: {}, restoreBlocked: () => false, auth: { localAuthEnabled: () => false },
      registry: { loadRegistry: () => raw, isReferenceZone: row => row.role === 'reference',
        getTerrariumPaths: id => ({ terrariumId: id, terrarium: raw.terrariums.find(row => row.id === id),
          photosDir: path.join(root, 'notes/photos'), observationsDir: path.join(root, 'notes/observations'), baselineJsonFile: path.join(root, 'notes/baseline.json') }) },
      infrastructure: {}, services: { sensorsService: { fetchLatest: jest.fn() }, careService: { sanitizeEnvironmentTargets: jest.fn(value => value) } } };
    deps.persistentRoots = Object.values(deps.paths);
    registrations = [];
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await group?.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  function mount() {
    group = mountOverviewTimelineRoutes(deps, registration => registrations.push(registration));
    app = express(); registrations.forEach(registration => registration(app));
    return group;
  }
  function middleware(req, status) {
    let handler;
    registrations[0]({ use(fn) { if (!handler) handler = fn; } });
    const res = new EventEmitter(); res.statusCode = status;
    const next = jest.fn(); handler(req, res, next); expect(next).toHaveBeenCalledTimes(1); res.emit('finish');
  }
  test('cache creation failure keeps originals available and read models explicitly unavailable', async () => {
    io.mkdtempSync = () => { throw new Error('no cache space'); };
    mount();
    const scope = group.scopes.request({ query: { terrarium: 'arbitrary' } });
    const original = path.join(root, 'notes/photos/original.jpg'); fs.writeFileSync(original, 'original bytes');
    const stat = fs.statSync(original), identity = Object.fromEntries(['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'].map(key => [key, stat[key]]));
    const ref = group.references.issue(scope, { kind: 'upload', relativePath: 'original.jpg', identity });
    expect((await request(app).get(ref.original_url)).text || (await request(app).get(ref.original_url)).body.toString()).toBe('original bytes');
    expect((await request(app).get(ref.thumbnail_url)).status).toBe(503);
    expect((await request(app).get('/api/timeline?terrarium=arbitrary')).status).toBe(503);
    expect((await group.timeline.invalidate(scope)).status).toBe(503);
    expect((await group.close()).status).toBe(200);
  });
  test('overlapping persistent cache location is not used for metadata', async () => {
    deps.core.os.tmpdir = () => deps.paths.NOTES_DIR;
    mount();
    expect((await request(app).get('/api/timeline?terrarium=arbitrary')).status).toBe(503);
    expect(group.cacheRoot).toBeUndefined();
    expect((await group.close()).status).toBe(200);
  });
  test.each([false, true])('runtime owns read consumers and propagates close 503 (foreign=%s)', async foreign => {
    const runtimeLifecycle = createRuntimeLifecycle(); deps.runtimeLifecycle = runtimeLifecycle;
    raw.terrariums[0].has_sensors = true;
    let resolve;
    deps.services.sensorsService.fetchLatest.mockImplementation(() => new Promise(yes => { resolve = yes; }));
    mount();
    const scope = group.scopes.request({ query: { terrarium: 'arbitrary' } });
    const read = group.overview.list(scope);
    await new Promise(yes => setImmediate(yes));
    const shutdown = runtimeLifecycle.shutdown('test');
    expect(fs.existsSync(group.cacheRoot)).toBe(true);
    if (foreign) fs.writeFileSync(path.join(group.cacheRoot, 'thumbnails/foreign'), 'preserve');
    resolve(null); await read;
    expect((await shutdown).status).toBe(foreign ? 'failed' : 'drained');
    expect(fs.existsSync(group.cacheRoot)).toBe(foreign);
  });
  test('overview response timeout does not release its still-pending sensor reader', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] });
    const runtimeLifecycle = createRuntimeLifecycle(); deps.runtimeLifecycle = runtimeLifecycle;
    raw.terrariums[0].has_sensors = true;
    let resolve;
    deps.services.sensorsService.fetchLatest.mockImplementation(() => new Promise(yes => { resolve = yes; }));
    try {
      mount();
      const read = group.overview.list(group.scopes.request({ query: { terrarium: 'arbitrary' } }));
      await new Promise(yes => setImmediate(yes));
      let settled = false;
      const shutdown = runtimeLifecycle.shutdown('test').then(result => { settled = true; return result; });
      await jest.advanceTimersByTimeAsync(5001);
      expect((await read).status).toBe(200);
      expect(settled).toBe(false); expect(fs.existsSync(group.cacheRoot)).toBe(true);
      resolve(null);
      expect((await shutdown).status).toBe('drained');
    } finally { jest.useRealTimers(); }
  });
  test('post-commit middleware invalidates exact successful writes, not failures or previews', () => {
    mount(); const revoke = jest.spyOn(group.scopes, 'revokeAll'), logout = jest.spyOn(group.scopes, 'logout');
    for (const status of [199, 400]) middleware({ path: '/api/demo/reset', method: 'POST' }, status);
    for (const method of ['GET', 'HEAD']) middleware({ path: '/api/terrariums', method }, 200);
    middleware({ path: '/api/backup/restore/dry-run', method: 'POST' }, 200);
    expect(revoke).not.toHaveBeenCalled();
    for (const url of ['/api/terrariums', '/api/demo/reset', '/api/backup/restore/apply', '/api/backup/restore/jobs/job/apply']) middleware({ path: url, method: 'POST' }, 200);
    expect(revoke).toHaveBeenCalledTimes(2); // Restore invalidation belongs to its mutation boundary, not HTTP completion.
    middleware({ path: '/api/auth/logout', method: 'POST' }, 200); expect(logout).toHaveBeenCalledTimes(1);
    middleware({ path: '/api/upload', method: 'POST', query: { terrarium: 'unknown' } }, 200);
    middleware({ path: '/api/resident-notes', method: 'POST', query: { terrarium: 'unknown' } }, 200);
  });
  test.each(['residents', 'residents/fern/archive', 'residents/fern/reactivate', 'residents/succession',
    'residents/fern/care-profile', 'care-profiles/fern'])('resident mutation %s refreshes only its own Timeline after success', suffix => {
    mount();
    const resolve = jest.spyOn(group.scopes, 'request');
    const req = { path: `/api/${suffix}`, method: suffix.includes('care-profile') ? 'DELETE' : 'POST', query: { terrarium: 'arbitrary' } };
    middleware(req, 409);
    middleware({ ...req, method: 'GET' }, 200);
    expect(resolve).not.toHaveBeenCalled();
    middleware(req, 200);
    expect(resolve).toHaveBeenCalledWith(req);
  });
  test('close rejects foreign cache entries and unsafe files, then only removes owned files', async () => {
    mount(); const directory = path.join(group.cacheRoot, 'thumbnails');
    const foreign = path.join(directory, 'foreign'); fs.writeFileSync(foreign, 'keep');
    expect((await group.close()).status).toBe(503); expect(fs.readFileSync(foreign, 'utf8')).toBe('keep'); fs.unlinkSync(foreign);
    const file = path.join(directory, `camera-upload-jpeg-thumb-v1-pillow1230-${'a'.repeat(64)}-${'b'.repeat(64)}.jpg`);
    fs.writeFileSync(file, 'fixture', { mode: 0o600 });
    fs.chmodSync(file, 0o644); expect((await group.close()).status).toBe(503);
    fs.chmodSync(file, 0o600); expect((await group.close()).status).toBe(200); expect(fs.existsSync(group.cacheRoot)).toBe(false);
    expect((await group.close()).status).toBe(200);
  });
  test('close refuses cache inode replacement without deleting foreign content', async () => {
    mount(); const cache = group.cacheRoot;
    const moved = `${cache}-saved`; fs.renameSync(cache, moved); fs.mkdirSync(cache); fs.writeFileSync(path.join(cache, 'foreign'), 'keep');
    expect((await group.close()).status).toBe(503); expect(fs.readFileSync(path.join(cache, 'foreign'), 'utf8')).toBe('keep');
    fs.rmSync(cache, { recursive: true }); fs.renameSync(moved, cache);
  });
  test('close rechecks root identity even after index cleanup already completed', async () => {
    mount(); const cache = group.cacheRoot;
    const foreign = path.join(cache, 'thumbnails/foreign'); fs.writeFileSync(foreign, 'keep');
    expect((await group.close()).status).toBe(503);
    const moved = `${cache}-saved`; fs.renameSync(cache, moved); fs.mkdirSync(cache);
    fs.writeFileSync(path.join(cache, 'sentinel'), 'do not delete');
    expect((await group.close()).status).toBe(503);
    expect(fs.readFileSync(path.join(cache, 'sentinel'), 'utf8')).toBe('do not delete');
    fs.rmSync(cache, { recursive: true }); fs.renameSync(moved, cache); fs.unlinkSync(foreign);
  });
  test('per-owner camera source failure is unavailable while other-owner frames are excluded', async () => {
    raw.terrariums[0].has_camera = true; raw.terrariums[0].camera_prefix = 'camera-a';
    raw.terrariums.push({ id: 'other', name: 'Other', camera_prefix: 'camera-b', has_camera: true, has_sensors: false });
    const directory = path.join(root, 'camera/2026/09/07'); fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, 'camera-a_20260907120000.jpg'), 'owned');
    fs.writeFileSync(path.join(directory, 'camera-b_20260907120000.jpg'), 'other');
    const open = io.openSync;
    io.openSync = (file, ...args) => {
      if (String(file).endsWith('camera-a_20260907120000.jpg')) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      return open(file, ...args);
    };
    mount();
    const scope = group.scopes.request({ query: { terrarium: 'arbitrary' } });
    let result;
    for (let attempt = 0; attempt < 50; attempt++) {
      result = await group.timeline.list(scope, { start: '2026-09-07', types: 'camera' });
      if (result.status !== 202) break;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    expect(result.status).toBe(200); expect(result.body.sources.camera.status).toBe('unavailable');
    expect(result.body.items).toEqual([]);
    io.openSync = open;
    const other = group.scopes.request({ query: { terrarium: 'other' } });
    for (let attempt = 0; attempt < 50; attempt++) {
      result = await group.timeline.list(other, { start: '2026-09-07', types: 'camera' });
      if (result.status !== 202) break;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    expect(result.body.items).toHaveLength(1);
  });
  test('demo camera-read failure does not fall back to real registry or hide available peer channels', async () => {
    deps.auth.localAuthEnabled = () => true;
    deps.infrastructure = { deriveWorkspaceKey: id => id,
      sessionWorkspaceStatus: () => ({ provisioned: true, generation: 'demo-generation', workspaceRoot: path.join(root, 'demo') }),
      demoWorkspacePaths: (workspaceRoot, id) => ({ terrariumDir: path.join(workspaceRoot, id), baselineJsonFile: path.join(workspaceRoot, id, 'baseline.json'),
        observationsDir: path.join(workspaceRoot, id, 'observations'), sensorsDir: path.join(workspaceRoot, id, 'sensors') }) };
    fs.writeFileSync(path.join(root, 'demo/terrariums.json'), JSON.stringify({ terrariums: [{ id: 'workspace-only', name: 'Demo', has_sensors: false, has_camera: true }] }));
    // A regular file where the observation directory should be is structural corruption.
    fs.mkdirSync(path.join(root, 'demo/workspace-only')); fs.writeFileSync(path.join(root, 'demo/workspace-only/observations'), 'not a directory');
    mount(); const scope = group.scopes.request({ auth: { session: { id: 'session' } } }, true);
    const result = await group.overview.list(scope);
    expect(result.status).toBe(200); expect(result.body.scope).toBe('demo');
    expect(result.body.items[0].camera.status).toBe('unavailable'); expect(result.body.items[0].targets.status).toBe('missing');
    expect(deps.services.sensorsService.fetchLatest).not.toHaveBeenCalled();
  });
  test('targets use saved canonical fields and configured absence is not a profile fallback', async () => {
    mount();
    fs.writeFileSync(path.join(root, 'notes/baseline.json'), '{}');
    expect((await request(app).get('/api/overview')).status).toBe(200);
    expect(deps.services.careService.sanitizeEnvironmentTargets).toHaveBeenCalledWith({});
    raw.terrariums.push({ id: 'reference', name: 'Reference', role: 'reference' });
    expect((await request(app).get('/api/overview')).body.items).toHaveLength(1);
  });
  test('composed thumbnail adapter aborts active and pre-aborted requests and refuses work after close', async () => {
    let media, release, observedSignal;
    const realRouter = require('../routes/media-thumbnails');
    jest.doMock('../routes/media-thumbnails', () => ({ createMediaThumbnailsRouter(options) {
      media = options; return realRouter.createMediaThumbnailsRouter(options);
    } }));
    jest.doMock('../lib/services/media-thumbnails', () => ({ createMediaThumbnails: () => ({ getThumbnail: args => {
      observedSignal = args.signal;
      return new Promise(resolve => { release = () => { args.source.close(); resolve({ state: 'rejected' }); }; });
    } }) }));
    let factory;
    try { jest.isolateModules(() => { factory = require('../lib/route-wiring/overview-timeline-routes').mountOverviewTimelineRoutes; }); }
    finally { jest.dontMock('../routes/media-thumbnails'); jest.dontMock('../lib/services/media-thumbnails'); }
    group = factory(deps, registration => registrations.push(registration));
    app = express(); registrations.forEach(registration => registration(app));
    const source = { close: jest.fn() }, controller = new AbortController();
    const first = media.thumbnails.getThumbnail({ source, signal: controller.signal });
    controller.abort(); expect(observedSignal.aborted).toBe(true); release(); await first;
    const second = media.thumbnails.getThumbnail({ source, signal: controller.signal });
    expect(observedSignal.aborted).toBe(true); release(); await second;
    const third = media.thumbnails.getThumbnail({ source });
    group.scopes.request({}, true); // Register a generation for revocation.
    const closing = group.close(); expect(observedSignal.aborted).toBe(true); release(); await third; await closing;
    expect(await media.thumbnails.getThumbnail({ source })).toEqual({ state: 'failed' });
    expect(source.close).toHaveBeenCalledTimes(4);
  });
  test('source-reader completion revalidates generation even when called by a normalized index', async () => {
    let readers;
    const realIndex = require('../lib/timeline-index');
    jest.doMock('../lib/timeline-index', () => ({ createTimelineIndex(options) {
      readers = options.sourceReaders; return realIndex.createTimelineIndex(options);
    } }));
    let factory;
    try { jest.isolateModules(() => { factory = require('../lib/route-wiring/overview-timeline-routes').mountOverviewTimelineRoutes; }); }
    finally { jest.dontMock('../lib/timeline-index'); }
    group = factory(deps, registration => registrations.push(registration));
    const scope = group.scopes.request({ query: { terrarium: 'arbitrary' } });
    fs.writeFileSync(path.join(root, 'notes/observations/2026-09-07-observations.jsonl'), JSON.stringify({ type: 'caretaker_note', note: 'saved', timestamp: '2026-09-07T12:00:00Z' }));
    const reader = readers.note({ key: scope.key, generation: scope.generation, terrariumId: scope.id }, { query: { start: '2026-09-07', end: '2026-09-07' } });
    expect((await reader.next()).value.note).toBe('saved');
    raw.terrariums[0].name = 'Changed';
    await expect(reader.next()).rejects.toThrow(/Scope changed/);
  });
  test('resident_reference is refused when the protected media adapter is absent', () => {
    mount();
    const scope = group.scopes.request({ query: { terrarium: 'arbitrary' } });
    expect(() => group.references.issue(scope, { kind: 'resident_reference',
      relativePath: 'residents/fern/profile.jpg',
      identity: { dev: 1, ino: 2, size: 4, mtimeMs: 3, ctimeMs: 3 } }))
      .toThrow(expect.objectContaining({ code: 'MEDIA_NOT_FOUND' }));
  });
  test('resident_reference is issued only through the protected media adapter and rejects mismatches', () => {
    const mediaService = { referenceFor: jest.fn() };
    deps.protectedResidentProfileGroup = { mediaService };
    const notesDir = deps.paths.NOTES_DIR;
    const relativePath = 'residents/fern/profile.jpg';
    const file = path.join(notesDir, ...relativePath.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, Buffer.from([0xff, 0xd8, 0xff, 1]));
    mount();
    const scope = group.scopes.request({ query: { terrarium: 'arbitrary' } });
    const opened = group.originals.open({ root: notesDir, relativePath, lazy: true });
    const identity = opened.identity; opened.close();
    const reference = { kind: 'resident_reference', relativePath, identity };
    mediaService.referenceFor.mockReturnValue({ root: notesDir, relativePath, identity });
    const issued = group.references.issue(scope, reference);
    expect(issued.thumbnail_url).toContain('/api/media/');
    expect(mediaService.referenceFor).toHaveBeenCalledWith({ terrariumId: 'arbitrary', residentId: 'fern', slot: 'profile' });
    // Non-canonical shapes never reach the adapter.
    mediaService.referenceFor.mockClear();
    for (const bad of ['residents/fern/../profile.jpg', 'residents/fern/profile.png', 'elsewhere/profile.jpg',
      '/residents/fern/profile.jpg', 'residents//fern/profile.jpg']) {
      expect(() => group.references.issue(scope, { ...reference, relativePath: bad })).toThrow();
    }
    expect(mediaService.referenceFor).not.toHaveBeenCalled();
    mediaService.referenceFor.mockReturnValue({ root: notesDir, relativePath: 'residents/moss/profile.jpg', identity });
    expect(() => group.references.issue(scope, reference)).toThrow(expect.objectContaining({ code: 'MEDIA_CHANGED' }));
    mediaService.referenceFor.mockReturnValue(null);
    expect(() => group.references.issue(scope, reference)).toThrow(expect.objectContaining({ code: 'MEDIA_NOT_FOUND' }));
  });
  test('projects has_live_camera boolean in overview route wiring without failing on errors or leaking config', async () => {
    raw.terrariums = [
      { id: 'cam-live', name: 'Live Cam', has_sensors: false, has_camera: false },
      { id: 'cam-plain', name: 'Plain Cam', has_sensors: false, has_camera: true },
      { id: 'cam-error', name: 'Error Cam', has_sensors: false, has_camera: false }
    ];
    deps.cameras = {
      cameraLiveConfigExists: jest.fn(id => {
        if (id === 'cam-live') return true;
        if (id === 'cam-error') throw new Error('Unreadable credential store');
        return false;
      })
    };
    mount();
    const res = await request(app).get('/api/overview');
    expect(res.status).toBe(200);
    const liveItem = res.body.items.find(item => item.terrarium.id === 'cam-live');
    const plainItem = res.body.items.find(item => item.terrarium.id === 'cam-plain');
    const errorItem = res.body.items.find(item => item.terrarium.id === 'cam-error');

    expect(liveItem.terrarium.has_live_camera).toBe(true);
    expect(plainItem.terrarium.has_live_camera).toBe(false);
    expect(errorItem.terrarium.has_live_camera).toBe(false);

    expect(JSON.stringify(res.body)).not.toContain('Unreadable credential store');
    expect(Object.keys(liveItem.terrarium).sort()).toEqual(['has_live_camera', 'icon', 'id', 'name', 'theme']);
  });
  test('demo scope always projects has_live_camera false', async () => {
    deps.auth.localAuthEnabled = () => true;
    deps.infrastructure = {
      deriveWorkspaceKey: id => id,
      sessionWorkspaceStatus: () => ({ provisioned: true, generation: 'demo-gen', workspaceRoot: path.join(root, 'demo') }),
      demoWorkspacePaths: (workspaceRoot, id) => ({
        terrariumDir: path.join(workspaceRoot, id),
        baselineJsonFile: path.join(workspaceRoot, id, 'baseline.json'),
        observationsDir: path.join(workspaceRoot, id, 'observations'),
        sensorsDir: path.join(workspaceRoot, id, 'sensors')
      })
    };
    fs.writeFileSync(path.join(root, 'demo/terrariums.json'), JSON.stringify({
      terrariums: [{ id: 'demo-cam', name: 'Demo Cam', has_sensors: false, has_camera: false }]
    }));
    fs.mkdirSync(path.join(root, 'demo/demo-cam/observations'), { recursive: true });
    deps.cameras = {
      cameraLiveConfigExists: jest.fn(() => true)
    };
    mount();
    const scope = group.scopes.request({ auth: { session: { id: 'session' } } }, true);
    const result = await group.overview.list(scope);
    expect(result.status).toBe(200);
    expect(result.body.scope).toBe('demo');
    expect(result.body.items[0].terrarium.has_live_camera).toBe(false);
    expect(deps.cameras.cameraLiveConfigExists).not.toHaveBeenCalled();
  });
  test('supports top-level cameraLiveConfigExists checker fallback in deps', async () => {
    raw.terrariums = [{ id: 'top-level-live', name: 'Top Level', has_sensors: false, has_camera: false }];
    deps.cameraLiveConfigExists = jest.fn(id => id === 'top-level-live');
    mount();
    const res = await request(app).get('/api/overview');
    expect(res.status).toBe(200);
    expect(res.body.items[0].terrarium.has_live_camera).toBe(true);
  });
  test('supports deps.cameras.authDir fallback using file store', async () => {
    const authDir = path.join(root, 'auth');
    fs.mkdirSync(path.join(authDir, 'camera-credentials'), { recursive: true, mode: 0o700 });
    const credFile = path.join(authDir, 'camera-credentials', 'store-live.json');
    fs.writeFileSync(credFile, JSON.stringify({ host: '192.168.1.1', username: 'u', password: 'p' }), { mode: 0o600 });
    raw.terrariums = [{ id: 'store-live', name: 'Store Live', has_sensors: false, has_camera: false }];
    deps.cameras = { authDir };
    mount();
    const res = await request(app).get('/api/overview');
    expect(res.status).toBe(200);
    expect(res.body.items[0].terrarium.has_live_camera).toBe(true);
  });
  test('resolveResidents validates lifecycleService presence and valid authority residents array', async () => {
    let capturedSources;
    const realSources = require('../lib/timeline-sources');
    jest.doMock('../lib/timeline-sources', () => ({
      createTimelineSources: options => {
        capturedSources = options;
        return realSources.createTimelineSources(options);
      }
    }));
    let factory;
    try {
      jest.isolateModules(() => {
        factory = require('../lib/route-wiring/overview-timeline-routes').mountOverviewTimelineRoutes;
      });
    } finally {
      jest.dontMock('../lib/timeline-sources');
    }
    // 1. lifecycleService is undefined in deps.services
    deps.services.lifecycleService = undefined;
    factory(deps, () => {});
    const scope = { key: 'test', generation: 1, terrariumId: 'arbitrary' };
    expect(() => capturedSources.resolveResidents(scope)).toThrow('Lifecycle service unavailable');

    // 2. lifecycleService returns invalid authority (missing residents array)
    deps.services.lifecycleService = { load: jest.fn(() => ({})) };
    const mounted2 = factory(deps, () => {});
    const scope2 = mounted2.scopes.request({ query: { terrarium: 'arbitrary' } });
    expect(() => capturedSources.resolveResidents(scope2)).toThrow('Resident authority unavailable');

    // 3. lifecycleService returns valid authority
    deps.services.lifecycleService = {
      load: jest.fn(() => ({
        residents: [
          { id: 'r1', name: 'Resident 1', active: true },
          { id: 'r2', name: null, active: false }
        ]
      }))
    };
    const mounted3 = factory(deps, () => {});
    const scope3 = mounted3.scopes.request({ query: { terrarium: 'arbitrary' } });
    const lookup = capturedSources.resolveResidents(scope3);
    expect(lookup('r1')).toEqual({ id: 'r1', name: 'Resident 1', archived: false });
    expect(lookup('r2')).toEqual({ id: 'r2', name: null, archived: true });
    expect(lookup('unknown')).toEqual({ id: 'unknown', name: null, archived: false });
    expect(lookup(null)).toEqual({ id: null, name: null, archived: false });
  });
});
