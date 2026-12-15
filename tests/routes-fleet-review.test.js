'use strict';

const express = require('express');
const request = require('supertest');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { createFleetReviewRouter } = require('../routes/fleet-review');
const { createFleetReviewService } = require('../lib/services/fleet-review');
const { createSensorsService } = require('../lib/services/sensors');
const { createTimelapseService } = require('../lib/services/timelapse');
const { cameraFreshness } = require('../lib/camera-freshness');
const { createFleetReviewStore } = require('../lib/fleet-review-store');
const { decideApplicationAccess } = require('../lib/application-authorization');
const { isAuthProtectedPath } = require('../lib/auth-data-protection');
const { mountFleetReviewRoutes } = require('../lib/route-wiring/fleet-review-routes');
const { ARCADIA_DEMO_ACTIVE } = require('../lib/middleware/arcadia-scope-policy');
const { createCameraArchiveEnumerator } = require('../lib/camera-archive-enumerator');
const { findLatestImagesAsync } = require('../lib/camera-archive-latest');

function fixture(overrides = {}) {
  let entries = {};
  const store = {
    readState: jest.fn(() => ({ entries })),
    getGeneration: jest.fn(() => 0),
    reconcileConditions: jest.fn(() => ({ applied: true, state: { entries } })),
    reconcileActiveKeys: jest.fn(() => ({ entries })),
    recordReview: jest.fn(({ issueKey, evidenceFingerprint, actor, snapshot, at }) => {
      const entry = { issue_key: issueKey, evidence_fingerprint: evidenceFingerprint, reviewed_by: actor,
        reviewed_at: at, snapshot, cleared_at: null };
      entries = { ...entries, [issueKey]: entry }; return entry;
    })
  };
  const reads = jest.fn(async () => null);
  const service = createFleetReviewService({ store, listTerrariums: () => [{ id: 'one', name: 'One', has_camera: false }],
    readBaseline: () => ({}), readConfig: () => ({}), readSensors: reads,
    readSensorHistory: async () => null, readCameras: async () => ({}), now: () => 1700000000000, ...overrides });
  return { service, reads, store: overrides.store || store };
}

function appFor(service, options = {}) {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.auth = Object.hasOwn(options, 'auth') ? options.auth : { user: { id: 'u', role: 'keeper' }, session: { id: 's' } }; next(); });
  app.use(createFleetReviewRouter({ service, isDemoRequest: () => Boolean(options.demo),
    localAuthEnabled: () => options.enabled !== false, authorizeReviewWrite: req => options.enabled !== false &&
      options.authorized !== false && Boolean(req.auth?.session?.id) &&
      ['keeper', 'owner'].includes(req.auth?.user?.role) && req.auth?.user?.disabled !== true }));
  return app;
}

test('store occurrence conflicts propagate as HTTP 409', async () => {
  const { service, store } = fixture();
  const app = appFor(service);
  const item = (await request(app).get('/api/fleet-review')).body.items[0];
  store.recordReview.mockImplementation(() => { throw Object.assign(new Error('changed'), { code: 'FLEET_REVIEW_CONFLICT' }); });
  const response = await request(app).post('/api/fleet-review/review').send({
    issue_key: item.issue_key, evidence_fingerprint: item.evidence_fingerprint
  });
  expect(response.status).toBe(409);
  expect(response.body.code).toBe('FLEET_REVIEW_CONFLICT');
  expect(store.recordReview).toHaveBeenCalledWith(expect.objectContaining({ requireActiveOccurrence: true }));
});

test('shared camera traversal resolves owners and cooperatively aborts', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-cameras-'));
  try {
    const day = path.join(root, '2026', '01', '02');
    fs.mkdirSync(day, { recursive: true });
    for (const prefix of ['a', 'b']) fs.writeFileSync(path.join(day, `${prefix}_20260102000000.jpg`), '');
    for (let i = 0; i < 150; i++) fs.writeFileSync(path.join(day, `unused-${i}.txt`), '');
    const owners = ['a', 'b', 'missing'].map(id => ({ id, cameraPrefix: id }));
    const archive = createCameraArchiveEnumerator({ fs, path });
    const enumerate = jest.spyOn(archive, 'enumerate');
    let yielded = false;
    setImmediate(() => { yielded = true; });
    const result = await findLatestImagesAsync({ archive, fs, timelapseDir: root, targets: owners, cameraOwners: owners, yieldEvery: 1 });
    expect(yielded).toBe(true);
    expect(enumerate).toHaveBeenCalledTimes(1);
    expect([...result.pathsById.keys()].sort()).toEqual(['a', 'b']);
    expect(result.aborted).toBe(false);
    const controller = new AbortController();
    setImmediate(() => controller.abort());
    const stopped = await findLatestImagesAsync({ archive, fs, timelapseDir: root, targets: owners,
      cameraOwners: owners, signal: controller.signal, yieldEvery: 1 });
    expect(stopped.aborted).toBe(true);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('camera archive handles absent inputs and isolates ambiguous owners', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-latest-'));
  try {
    const day = path.join(root, '2026', '01', '02');
    fs.mkdirSync(day, { recursive: true });
    for (const name of ['good_20260102000001.jpg', 'good_20260102000000.jpg', 'dup_20260102000000.jpg', '.hidden.jpg']) {
      fs.writeFileSync(path.join(day, name), '');
    }
    for (const name of ['good_20260102000001.jpg', 'good_20260102000000.jpg']) {
      fs.utimesSync(path.join(day, name), 1000, 1000);
    }
    const archive = createCameraArchiveEnumerator({ fs, path });
    const owners = [{ id: 'good', cameraPrefix: 'good' }, { id: 'bad', cameraPrefix: 'dup' }, { id: 'bad2', cameraPrefix: 'dup' }];
    const options = { archive, fs, timelapseDir: root, targets: owners, cameraOwners: owners };
    const controller = new AbortController(); controller.abort();
    expect((await findLatestImagesAsync({ ...options, signal: controller.signal })).aborted).toBe(true);
    expect((await findLatestImagesAsync({ ...options, strict: false, timelapseDir: path.join(root, 'missing') })).pathsById.size).toBe(0);
    expect((await findLatestImagesAsync({ ...options, cameraOwners: null })).pathsById.size).toBe(0);
    expect((await findLatestImagesAsync({ ...options, targets: [] })).pathsById.size).toBe(0);
    const result = await findLatestImagesAsync(options);
    expect(result.errorsById.has('bad')).toBe(true);
    expect(result.errorsById.has('bad2')).toBe(true);
    expect(result.pathsById.get('good')).toBe(path.join(day, 'good_20260102000000.jpg'));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('camera archive omits unfinished days on abort while retaining finalized owners', async () => {
  const controller = new AbortController();
  const owners = [{ id: 'a', cameraPrefix: 'a' }, { id: 'b', cameraPrefix: 'b' }];
  const archive = { *enumerate({ eligible }) {
    for (const [id, date] of [['a', '20260102'], ['b', '20260101']]) {
      const entry = { filename: `${id}_${date}000000.jpg`, relativePath: `${date.slice(0, 4)}/${date.slice(4, 6)}/${date.slice(6, 8)}/${id}_${date}000000.jpg` };
      if (eligible(entry)) yield { type: 'file', ...entry, path: id, stat: { mtimeMs: 1 } };
      if (id === 'a') yield { type: 'dayEnd' };
    }
    controller.abort(); yield { type: 'checkpoint' };
  } };
  const result = await findLatestImagesAsync({ archive, fs: { statSync: () => {} }, timelapseDir: 'root',
    targets: owners, cameraOwners: owners, signal: controller.signal });
  expect(result.aborted).toBe(true);
  expect([...result.pathsById.keys()]).toEqual(['a']);
});

test('camera archive accepts a non-strict existing root and undated entry events', async () => {
  const owner = { id: 'a', cameraPrefix: 'a' };
  const archive = { *enumerate({ eligible }) {
    const entry = { filename: 'a_20260101000000.jpg', relativePath: 'a_20260101000000.jpg' };
    if (eligible(entry)) yield { type: 'file', ...entry, path: 'frame', stat: { mtimeMs: 1 } };
    yield { type: 'other' };
  } };
  const result = await findLatestImagesAsync({ archive, fs: { existsSync: () => true }, strict: false,
    timelapseDir: 'root', targets: [owner], cameraOwners: [owner] });
  expect(result.pathsById.get('a')).toBe('frame');
});

test('real store rejects a concurrent occurrence transition during review', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-race-'));
  try {
    const store = createFleetReviewStore({ fs, path, crypto, notesDir: dir });
    const { service } = fixture({ store });
    const app = appFor(service);
    const item = (await request(app).get('/api/fleet-review')).body.items[0];
    const record = store.recordReview;
    store.recordReview = input => {
      store.reconcileConditions({ [input.issueKey]: 'resolved' });
      store.reconcileConditions({ [input.issueKey]: 'active' });
      return record(input);
    };
    const response = await request(app).post('/api/fleet-review/review').send({
      issue_key: item.issue_key, evidence_fingerprint: item.evidence_fingerprint
    });
    expect(response.status).toBe(409);
    expect(response.body.code).toBe('FLEET_REVIEW_CONFLICT');
    expect(store.readState().occurrences[item.issue_key].generation).toBe(2);
    expect(store.readState().entries[item.issue_key]).toBeUndefined();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test.each(['start', 'during'])('restore %s scan bypasses reconciliation and cache', async when => {
  let blocked = false;
  const { service, store, reads } = fixture({ restoreBlocked: () => blocked,
    readSensorHistory: async () => { if (when === 'during') blocked = true; return null; } });
  const app = appFor(service);
  if (when === 'start') await request(app).get('/api/fleet-review');
  store.reconcileConditions.mockClear();
  if (when === 'start') blocked = true;
  const response = await request(app).get('/api/fleet-review');
  expect(response.body).toMatchObject({ read_only: true, degraded: true, degraded_reasons: ['restore_in_progress'] });
  expect(store.reconcileConditions).not.toHaveBeenCalled();
  blocked = false;
  const count = reads.mock.calls.length;
  await request(app).get('/api/fleet-review');
  expect(reads.mock.calls.length).toBe(when === 'during' ? count + 1 : count);
});

test('restore beginning while Buzz is read bypasses a warm cache', async () => {
  let blocked = false, flip = false;
  const { service, store } = fixture({ restoreBlocked: () => blocked,
    readBuzzSnapshot: async () => { if (flip) blocked = true; return null; } });
  await service.getSnapshot();
  store.reconcileConditions.mockClear();
  flip = true;
  expect(await service.getSnapshot()).toMatchObject({ read_only: true, degraded_reasons: ['restore_in_progress'] });
  expect(store.reconcileConditions).not.toHaveBeenCalled();
});

test('real snapshots are cached, reviewed using CAS, and invalidated', async () => {
  const { service, reads } = fixture(), app = appFor(service);
  const [a, b] = await Promise.all([request(app).get('/api/fleet-review'), request(app).get('/api/fleet-review')]);
  expect(a.status).toBe(200); expect(b.status).toBe(200);
  expect(a.headers['cache-control']).toBe('no-store');
  expect(a.body.counts).toMatchObject({ total_active: 1, tier1_active: 1, non_buzz_active: 1 });
  expect(reads).toHaveBeenCalledTimes(1);
  const item = a.body.items[0];
  expect((await request(app).post('/api/fleet-review/review').send({ issue_key: item.issue_key,
    evidence_fingerprint: 'a'.repeat(64) })).status).toBe(409);
  const result = await request(app).post('/api/fleet-review/review').send({ issue_key: item.issue_key,
    evidence_fingerprint: item.evidence_fingerprint });
  expect(result.status).toBe(200);
  expect(result.body.snapshot.reviewed_items).toHaveLength(1);
  expect(result.body.reviewed.reviewed_by).toBe('u');
});

test('demo isolation, invalid requests and write denials', async () => {
  const { service, reads } = fixture();
  const demo = appFor(service, { demo: true });
  expect((await request(demo).get('/api/fleet-review')).body.scope).toBe('demo');
  expect(reads).not.toHaveBeenCalled();
  expect((await request(demo).get('/api/fleet-review?x=1')).status).toBe(400);
  const body = { issue_key: 'buzz:1', evidence_fingerprint: 'a'.repeat(64) };
  expect((await request(demo).post('/api/fleet-review/review').send(body)).status).toBe(403);
  expect((await request(appFor(service, { authorized: false })).post('/api/fleet-review/review').send(body)).status).toBe(403);
  const app = appFor(service);
  expect((await request(app).post('/api/fleet-review/review').send(body)).body.code).toBe('FLEET_REVIEW_USE_BUZZ_ENDPOINT');
  expect((await request(app).post('/api/fleet-review/review').send({ ...body, extra: true })).status).toBe(400);
  expect((await request(app).post('/api/fleet-review/review').send({ ...body, issue_key: 'missing' })).status).toBe(404);
});

test.each(['keeper', 'owner'])('%s authorization and demo restrictions', role => {
  const user = { id: 'u', role, status: 'active' };
  const base = { path: '/api/fleet-review', method: 'GET', localAuthEnabled: true, user };
  expect(decideApplicationAccess(base).allowed).toBe(true);
  expect(decideApplicationAccess({ ...base, path: '/api/fleet-review/review', method: 'POST' }).allowed).toBe(true);
  expect(decideApplicationAccess({ ...base, path: '/api/fleet-review/review', method: 'POST', isDemoScope: true }).allowed).toBe(false);
  expect(decideApplicationAccess({ ...base, user: null }).allowed).toBe(false);
  expect(decideApplicationAccess({ ...base, user: null, isDemoScope: true }).allowed).toBe(true);
  expect(decideApplicationAccess({ ...base, user: null, localAuthEnabled: false }).allowed).toBe(true);
  expect(decideApplicationAccess({ ...base, method: 'HEAD' }).allowed).toBe(true);
  expect(decideApplicationAccess({ ...base, method: 'HEAD', user: null }).allowed).toBe(false);
  expect(decideApplicationAccess({ ...base, method: 'HEAD', user: null, localAuthEnabled: false }).allowed).toBe(true);
});

test('review state is auth protected', () => {
  expect(isAuthProtectedPath('/notes', path.join('/notes', 'auth', 'fleet-review-state.json'))).toBe(true);
});

test('projects real climate, camera, Buzz and reviewed evidence with exact counts', async () => {
  const now = Date.parse('2026-01-02T20:00:00Z');
  const probes = [{ series_id: 'ambient', recorded_label: 'ambient' }];
  const rows = Array.from({ length: 97 }, (_, i) => ({
    timestamp: new Date(now - (96 - i) * 900000).toISOString(),
    readings: { ambient: { temp_c: 30, humidity_pct: 50 } }
  }));
  const episode = (id, reviewedAt) => ({ id, revision: 1, kind: 'probe',
    source: `one / ${id}`, affected: [{ terrarium: 'one', label: id }], grouped: false, openedAt: now - 1000,
    rule: id, recoveredAt: null, retiredAt: null, reviewedAt, reviewedBy: reviewedAt ? 'Pat' : null });
  const { service } = fixture({
    now: () => now,
    listTerrariums: () => [{ id: 'one', name: 'One', has_camera: true }],
    readBaseline: () => ({ schedules: { main_lights: [{ start_time: '08:00', end_time: '20:00' }] },
      environment_targets: { temperature_day: { max_c: 20 } } }),
    readConfig: () => ({}),
    readSensors: async () => ({ timestamp: new Date(now).toISOString(), probe_series: probes }),
    readSensorHistory: async () => ({ probe_series: probes, rows }),
    readCameras: async () => ({ one: { status: 'missing' } }),
    readBuzzSnapshot: () => ({ monitoring: true, coverage: 'available',
      episodes: [episode('active', null), episode('reviewed', now)], mutes: [] })
  });
  const response = await request(appFor(service)).get('/api/fleet-review');
  expect(response.status).toBe(200);
  expect(response.body.items.some(i => i.tier === 2)).toBe(true);
  expect(response.body.items.some(i => i.issue_type === 'camera_missing')).toBe(true);
  expect(response.body.items.some(i => i.issue_key === 'buzz:active')).toBe(true);
  expect(response.body.reviewed_items.some(i => i.issue_key === 'buzz:reviewed')).toBe(true);
  const items = response.body.items;
  expect(response.body.counts).toEqual({
    total_active: items.length, buzz_active: 1, non_buzz_active: items.length - 1,
    tier1_active: items.filter(i => i.tier === 1).length, tier2_active: items.filter(i => i.tier === 2).length,
    reviewed: 1, insufficient_coverage: 0
  });
  expect(response.body.enclosures[0]).toMatchObject({ id: 'one', name: 'One',
    terrarium_id: 'one', enclosure_name: 'One' });
});

test('demo does not access registry, store or Buzz', async () => {
  const fail = jest.fn(() => { throw new Error('real source accessed'); });
  const store = { readState: fail, recordReview: fail, reconcileActiveKeys: fail };
  const { service } = fixture({ store, listTerrariums: fail, readBuzzSnapshot: fail });
  expect(await service.getSnapshot({ demo: true })).toMatchObject({ scope: 'demo', read_only: true });
  expect(fail).not.toHaveBeenCalled();
});

test('cache honors TTL, single-flight, invalidation and Buzz digest', async () => {
  let now = 1700000000000, buzz = null, release;
  const readSensors = jest.fn(() => new Promise(resolve => { release = resolve; }));
  const { service } = fixture({ now: () => now, readSensors, readBuzzSnapshot: () => buzz });
  const first = service.getSnapshot(), second = service.getSnapshot();
  await new Promise(resolve => setImmediate(resolve));
  expect(readSensors).toHaveBeenCalledTimes(1);
  release(null);
  const [a, b] = await Promise.all([first, second]);
  expect(a).toEqual(b);
  await service.getSnapshot();
  expect(readSensors).toHaveBeenCalledTimes(1);
  readSensors.mockResolvedValue(null);
  buzz = { monitoring: true, coverage: 'available', episodes: [], mutes: [], checkedAt: now };
  await service.getSnapshot();
  expect(readSensors).toHaveBeenCalledTimes(2);
  buzz = { ...buzz, domains: { sensors: 'available', historyDelivery: 'available', cameras: 'available' }, assessedCameras: ['one'] };
  await service.getSnapshot();
  expect(readSensors).toHaveBeenCalledTimes(3);
  service.invalidateCache();
  await service.getSnapshot();
  expect(readSensors).toHaveBeenCalledTimes(4);
  now += 60000;
  await service.getSnapshot();
  expect(readSensors).toHaveBeenCalledTimes(5);
  now -= 70000;
  await service.getSnapshot();
  expect(readSensors).toHaveBeenCalledTimes(6);
});

test('review writes invalidate cached snapshots and repeat reviews are idempotent', async () => {
  const { service, reads, store } = fixture();
  const item = (await service.getSnapshot()).items[0];
  const input = { issue_key: item.issue_key, evidence_fingerprint: item.evidence_fingerprint };
  const written = await service.reviewItem(input, 'Keeper');
  expect(written.snapshot.reviewed_items).toHaveLength(1);
  const afterWrite = reads.mock.calls.length;
  await service.getSnapshot();
  expect(reads).toHaveBeenCalledTimes(afterWrite);
  expect((await service.reviewItem(input, 'Keeper')).reviewed).toEqual(written.reviewed);
  expect(store.recordReview).toHaveBeenCalledTimes(1);
  await expect(service.reviewItem({ ...input, evidence_fingerprint: 'a'.repeat(64) }, 'Keeper'))
    .rejects.toMatchObject({ code: 'FLEET_REVIEW_CONFLICT' });
});

test.each(['keeper', 'owner'])('HTTP review succeeds for active %s', async role => {
  const { service } = fixture();
  const app = appFor(service, { auth: { user: { id: 'u', role, display_label: 'Keeper' }, session: { id: 's' } } });
  const item = (await request(app).get('/api/fleet-review')).body.items[0];
  const result = await request(app).post('/api/fleet-review/review')
    .send({ issue_key: item.issue_key, evidence_fingerprint: item.evidence_fingerprint });
  expect(result.status).toBe(200);
  expect(result.body).toMatchObject({ ok: true, reviewed: { reviewed_by: 'Keeper' } });
  expect(result.body.snapshot.reviewed_items).toHaveLength(1);
});

test('bounds concurrency to four enclosures', async () => {
  let active = 0, max = 0, notify;
  const waiting = [], reachedFour = new Promise(resolve => { notify = resolve; });
  const { service } = fixture({
    listTerrariums: () => Array.from({ length: 8 }, (_, i) => ({ id: String(i), has_camera: false })),
    readSensors: async () => {
      active++; max = Math.max(active, max);
      await new Promise(resolve => { waiting.push(resolve); if (waiting.length === 4) notify(); });
      active--; return null;
    }
  });
  const pending = service.getSnapshot();
  await reachedFour;
  expect(max).toBe(4);
  waiting.splice(0).forEach(resolve => resolve());
  await new Promise(resolve => { notify = resolve; });
  waiting.splice(0).forEach(resolve => resolve());
  const result = await pending;
  expect(result.enclosures).toHaveLength(8);
  expect(max).toBe(4);
});

test('per-enclosure timeout aborts history and preserves other results', async () => {
  let signal;
  const { service, store } = fixture({
    limits: { perEnclosureTimeoutMs: 20, totalDeadlineMs: 500 },
    listTerrariums: () => [{ id: 'slow' }, { id: 'fast' }],
    readSensorHistory: (terrarium, window, options) => {
      if (terrarium.id === 'slow') { signal = options.signal; return new Promise(() => {}); }
      return Promise.resolve(null);
    }
  });
  const result = await service.getSnapshot();
  expect(signal.aborted).toBe(true);
  expect(result.enclosures.map(e => e.sensor_status)).toEqual(['timeout', 'available']);
  expect(result.items.some(i => i.terrarium_id === 'fast')).toBe(true);
  expect(store.reconcileActiveKeys).not.toHaveBeenCalled();
});

test('total deadline returns a partial snapshot and aborts pending history', async () => {
  let signal;
  const { service } = fixture({ limits: { perEnclosureTimeoutMs: 500, totalDeadlineMs: 20 },
    readSensorHistory: (t, w, options) => { signal = options.signal; return new Promise(() => {}); } });
  const result = await request(appFor(service)).get('/api/fleet-review');
  expect(result.status).toBe(200);
  expect(result.body).toMatchObject({ degraded: true, degraded_reasons: ['deadline_exceeded'],
    enclosures: [{ sensor_status: 'timeout' }] });
  expect(signal.aborted).toBe(true);
});

test('unreadable review state degrades GET but fails review writes closed', async () => {
  const { service, store } = fixture();
  store.readState.mockImplementation(() => { throw new Error('corrupt'); });
  store.reconcileConditions.mockImplementation(() => { throw new Error('corrupt'); });
  const app = appFor(service);
  const response = await request(app).get('/api/fleet-review');
  expect(response.body).toMatchObject({ read_only: true, review_state_unavailable: true,
    degraded: true, degraded_reasons: ['review_state_unavailable'] });
  expect(response.body.items.length).toBeGreaterThan(0);
  const item = response.body.items[0];
  const post = await request(app).post('/api/fleet-review/review')
    .send({ issue_key: item.issue_key, evidence_fingerprint: item.evidence_fingerprint });
  expect(post.status).toBe(503);
  expect(post.body.code).toBe('FLEET_REVIEW_UNAVAILABLE');
});

test('restore fence rejects review writes', async () => {
  const { service } = fixture({ restoreBlocked: () => true });
  const response = await request(appFor(service)).post('/api/fleet-review/review')
    .send({ issue_key: 'x', evidence_fingerprint: 'a'.repeat(64) });
  expect(response.status).toBe(409);
  expect(response.body.code).toBe('FLEET_REVIEW_RESTORE_ACTIVE');
});

test('restored mode reads retained history for cache-only enclosures', async () => {
  const readSensorHistory = jest.fn(async () => null), readSensors = jest.fn(), readCameras = jest.fn();
  const { service } = fixture({ restoredMode: true, readSensorHistory, readSensors, readCameras,
    listTerrariums: () => [{ id: 'with', has_sensors: true }, { id: 'without', has_sensors: false }] });
  expect(await service.getSnapshot()).toMatchObject({ read_only: true });
  expect(readSensorHistory).toHaveBeenCalledTimes(2);
  expect(readSensorHistory.mock.calls[0][0].id).toBe('with');
  await expect(service.reviewItem({ issue_key: 'x', evidence_fingerprint: 'a'.repeat(64) }, 'Keeper'))
    .rejects.toMatchObject({ code: 'FLEET_REVIEW_FORBIDDEN' });
  expect(readSensors).not.toHaveBeenCalled();
  expect(readCameras).not.toHaveBeenCalled();
});

test('sensor and camera failures degrade to explicit source faults', async () => {
  const { service } = fixture({ listTerrariums: () => [{ id: 'one', has_camera: true }],
    readSensors: () => { throw new Error('Pi down'); },
    readSensorHistory: async () => { throw new Error('history down'); },
    readCameras: async () => { throw new Error('camera down'); } });
  const snapshot = await service.getSnapshot();
  expect(snapshot.enclosures[0].sensor_status).toBe('unavailable');
  expect(snapshot.items.map(i => i.issue_type)).toEqual(expect.arrayContaining(['sensor_source_unavailable', 'camera_unavailable']));
});

test('insufficient history is counted without implying an all-clear', async () => {
  const probes = [{ series_id: 'p', recorded_label: 'p' }];
  const { service } = fixture({ readBaseline: () => ({ environment_targets: { humidity: { max_pct: 70 } } }),
    readSensors: async () => ({ probe_series: probes }), readSensorHistory: async () => ({ probe_series: probes, rows: [] }) });
  const snapshot = await service.getSnapshot();
  expect(snapshot.counts.insufficient_coverage).toBeGreaterThan(0);
});

test.each([true, () => true])('restored mode skips live sensors and cameras', async restoredMode => {
  const readSensors = jest.fn(), readCameras = jest.fn();
  const { service } = fixture({ restoredMode, readSensors, readCameras,
    listTerrariums: () => [{ id: 'one', has_camera: true }] });
  expect(await service.getSnapshot()).toMatchObject({ restored_mode: true, buzz: { basis: 'historical' } });
  expect(readSensors).not.toHaveBeenCalled(); expect(readCameras).not.toHaveBeenCalled();
});

test('auth-disabled reads are read-only and do not reconcile', async () => {
  const { service, store } = fixture();
  const response = await request(appFor(service, { enabled: false })).get('/api/fleet-review');
  expect(response.body.read_only).toBe(true);
  expect(store.readState).toHaveBeenCalled();
  expect(store.reconcileActiveKeys).not.toHaveBeenCalled();
});

test('invalid registry, missing dependencies and unexpected failures are unavailable', async () => {
  expect(() => createFleetReviewService({})).toThrow(TypeError);
  const { service } = fixture({ listTerrariums: () => null });
  expect((await request(appFor(service)).get('/api/fleet-review')).body.code).toBe('FLEET_REVIEW_UNAVAILABLE');
  const broken = appFor({ getSnapshot: async () => { throw new Error('failed'); },
    reviewItem: async () => { throw new Error('failed'); } });
  expect((await request(broken).get('/api/fleet-review')).status).toBe(503);
  expect((await request(broken).post('/api/fleet-review/review')
    .send({ issue_key: 'x', evidence_fingerprint: 'a'.repeat(64) })).status).toBe(503);
});

test.each([
  { demo: true }, { enabled: false }, { auth: null },
  { auth: { user: { id: 'u', role: 'keeper', disabled: true }, session: { id: 's' } } },
  { authorized: false }
])('unauthorized requests cannot observe validation failures: %j', async options => {
  const { service } = fixture();
  const response = await request(appFor(service, options)).post('/api/fleet-review/review?unexpected=1').send({ extra: true });
  expect(response.status).toBe(403);
  expect(response.body.code).toBe('FLEET_REVIEW_FORBIDDEN');
});

test.each([
  {}, { issue_key: 'x' }, { issue_key: 'x', evidence_fingerprint: 'bad' },
  { issue_key: '', evidence_fingerprint: 'a'.repeat(64) },
  { issue_key: 'x'.repeat(257), evidence_fingerprint: 'a'.repeat(64) },
  { issue_key: 'x', evidence_fingerprint: 'a'.repeat(64), extra: true },
  [], 'text'
])('invalid review body is rejected: %j', async body => {
  const { service } = fixture();
  const response = await request(appFor(service)).post('/api/fleet-review/review').send(body);
  expect(response.status).toBe(400);
  expect(response.body.code).toBe('FLEET_REVIEW_INVALID');
});

test('valid review body with query is rejected', async () => {
  const { service } = fixture();
  const response = await request(appFor(service)).post('/api/fleet-review/review?x=1')
    .send({ issue_key: 'x', evidence_fingerprint: 'a'.repeat(64) });
  expect(response.body.code).toBe('FLEET_REVIEW_INVALID');
});

test.each([null, { id: 'u', role: 'keeper', disabled: true }, { id: 'u', role: 'owner', removed: true }])(
  'central policy rejects unauthenticated and revoked users: %j', user => {
    const base = { user, localAuthEnabled: true, isDemoScope: false };
    expect(decideApplicationAccess({ ...base, method: 'GET', path: '/api/fleet-review' }))
      .toMatchObject({ allowed: false, noStore: true, status: 403 });
    expect(decideApplicationAccess({ ...base, method: 'POST', path: '/api/fleet-review/review' }))
      .toMatchObject({ allowed: false, noStore: true, status: 403 });
  });

test('central policy refuses auth-disabled writes', () => {
  expect(decideApplicationAccess({ method: 'POST', path: '/api/fleet-review/review',
    localAuthEnabled: false, user: { id: 'u', role: 'owner' } }).allowed).toBe(false);
});

test('camera ownership rejects ambiguous and missing owners, while preserving the legacy single-camera case', async () => {
  let registry = { terrariums: [
    { id: 'a', camera_prefix: 'same' }, { id: 'b', camera_prefix: 'SAME' },
    { id: 'c' }, { id: 'd', camera_prefix: 'unique' }
  ] };
  let ports;
  const findLatestImage = jest.fn(() => null);
  const deps = {
    core: { fs: {}, path: {}, crypto: {} }, paths: { NOTES_DIR: '/notes' }, constants: {},
    registry: { loadRegistry: () => registry, getRegistryTerrariums: value => value.terrariums,
      isReferenceZone: () => false, getTerrariumPaths: id => ({ baselineJsonFile: id }) },
    services: { sensorsService: {} }, helpers: {}, auth: {}, demoScopeResolver: {},
    timelapse: { findLatestImage },
    createFleetReviewService: input => { ports = input; return {}; },
    createFleetReviewRouter: () => ({})
  };
  mountFleetReviewRoutes(deps, () => {});
  expect(await ports.readCameras(['a', 'b', 'c', 'd', 'missing'])).toEqual({
    a: { status: 'unavailable' }, b: { status: 'unavailable' }, c: { status: 'unavailable' },
    d: { status: 'missing', mtimeMs: null }, missing: { status: 'unavailable' }
  });
  expect(findLatestImage).toHaveBeenCalledTimes(1);
  registry = { terrariums: [{ id: 'legacy' }] };
  expect(await ports.readCameras(['legacy'])).toEqual({ legacy: { status: 'missing', mtimeMs: null } });
  expect(findLatestImage).toHaveBeenLastCalledWith(null, { strict: true, cameraOwners: [{ id: 'legacy', cameraPrefix: null }] });
  registry = { terrariums: [{ id: 'demo-enclosure', camera_prefix: 'actual' }] };
  expect(ports.listTerrariums()[0]).toMatchObject({ id: 'demo-enclosure', has_camera: true });
  expect(ports.registryVersion()).toContain('demo-enclosure');
  expect(await ports.readCameras(['demo-enclosure'])).toEqual({ 'demo-enclosure': { status: 'missing', mtimeMs: null } });
});

test('camera wiring shares one asynchronous lookup and isolates lookup failures', async () => {
  let ports;
  const owners = [{ id: 'a', camera_prefix: 'a' }, { id: 'b', camera_prefix: 'b' }, { id: 'c', camera_prefix: 'c' }];
  const lookup = jest.fn(async () => ({ pathsById: new Map(), errorsById: new Map([['b', new Error('bad')]]), aborted: true }));
  const deps = {
    core: { fs, path, crypto }, paths: { NOTES_DIR: '/notes' }, constants: {},
    registry: { loadRegistry: () => ({ terrariums: owners }), getRegistryTerrariums: value => value.terrariums,
      isReferenceZone: () => false }, services: { sensorsService: {} }, helpers: {}, auth: {}, demoScopeResolver: {},
    timelapse: { findLatestImagesAsync: lookup }, createFleetReviewService: input => { ports = input; return {}; }
  };
  mountFleetReviewRoutes(deps, () => {});
  expect(await ports.readCameras(['a', 'b', 'c'])).toEqual({
    a: { status: 'unavailable' }, b: { status: 'unavailable' }, c: { status: 'unavailable' }
  });
  expect(lookup).toHaveBeenCalledTimes(1);
  expect(lookup.mock.calls[0][0]).toHaveLength(3);
});

test('a cleared review resurfaces, while a reviewed fault remains suppressed', async () => {
  const { service, store } = fixture();
  const item = (await service.getSnapshot()).items[0];
  await service.reviewItem({ issue_key: item.issue_key, evidence_fingerprint: item.evidence_fingerprint }, 'Keeper');
  const entry = store.readState().entries[item.issue_key];
  entry.cleared_at = 1700000000000;
  service.invalidateCache();
  const recurring = (await service.getSnapshot()).items[0];
  expect(recurring).toMatchObject({ resurfaced: true, resurface_reason: 'recurrence', occurrence_generation: 2 });
  expect(recurring.evidence_fingerprint).not.toBe(item.evidence_fingerprint);
  await expect(service.reviewItem({ issue_key: item.issue_key, evidence_fingerprint: item.evidence_fingerprint }, 'Keeper'))
    .rejects.toMatchObject({ code: 'FLEET_REVIEW_CONFLICT' });
});

test('a timed-out enclosure does not prevent healthy condition reconciliation', async () => {
  const { service, store } = fixture({
    limits: { perEnclosureTimeoutMs: 10, totalDeadlineMs: 200 },
    listTerrariums: () => [{ id: 'slow' }, { id: 'fast' }],
    readSensorHistory: row => row.id === 'slow' ? new Promise(() => {}) : Promise.resolve(null)
  });
  const result = await service.getSnapshot();
  expect(result.enclosures.map(row => row.sensor_status)).toEqual(['timeout', 'available']);
  expect(store.reconcileConditions).toHaveBeenCalledWith(expect.objectContaining({}),
    expect.objectContaining({ expectedGeneration: 0 }));
  const states = store.reconcileConditions.mock.calls[0][0];
  expect(Object.keys(states).some(key => key.includes('fast'))).toBe(true);
  expect(Object.keys(states).some(key => key.includes('slow'))).toBe(false);
});

test('Buzz reader faults degrade, and a rejected baseline cannot clear existing reviews', async () => {
  const { service, store } = fixture({
    readBuzzSnapshot: () => { throw new Error('disabled'); },
    readBaseline: () => { throw new Error('baseline unavailable'); }
  });
  const result = await service.getSnapshot();
  expect(result.buzz).toMatchObject({ active: false, coverage: 'unconfigured', basis: 'telemetry_freshness' });
  expect(result.enclosures[0].sensor_status).toBe('timeout');
  expect(store.reconcileActiveKeys).not.toHaveBeenCalled();
});

test('invalidating while an operation is in flight does not repopulate its stale cache', async () => {
  let release;
  const readSensors = jest.fn(() => new Promise(resolve => { release = resolve; }));
  const { service } = fixture({ readSensors });
  const pending = service.getSnapshot();
  await new Promise(resolve => setImmediate(resolve));
  service.invalidateCache();
  release(null);
  await pending;
  readSensors.mockResolvedValue(null);
  await service.getSnapshot();
  expect(readSensors).toHaveBeenCalledTimes(2);
});

function wiringFixture() {
  let ports, routerPorts;
  const registry = { terrariums: [
    { id: 'room', role: 'reference', has_sensors: false, has_camera: false },
    { id: 'one', name: 'One', camera_prefix: 'one' },
    { id: 'manual', has_sensors: false, has_camera: false }
  ] };
  const sensors = { fetchLatest: jest.fn(async () => ({ status: 'available' })) };
  const deps = {
    core: { fs: { readFileSync: jest.fn(() => '{"value":1}') }, path, crypto },
    paths: { NOTES_DIR: '/notes' }, constants: { INSTALLATION_TIMEZONE: 'Etc/UTC' },
    registry: { loadRegistry: jest.fn(() => registry), getRegistryTerrariums: r => r.terrariums,
      isReferenceZone: r => r.role === 'reference', getTerrariumPaths: id => ({ terrariumId: id, baselineJsonFile: id }) },
    services: { sensorsService: sensors },
    helpers: { loadConfig: jest.fn(() => ({ configured: true })) },
    auth: { localAuthEnabled: jest.fn(() => true) },
    demoScopeResolver: { isActiveDemoSession: jest.fn(() => false) },
    timelapse: { findLatestImage: jest.fn(() => null) },
    buzz: { snapshot: jest.fn(() => ({ monitoring: true })) },
    hardwareCardsEnabled: () => true,
    restoredInstallationContext: { enabled: false },
    createFleetReviewService: input => { ports = input; return { name: 'fleet-service' }; },
    createFleetReviewRouter: input => { routerPorts = input; return 'router'; }
  };
  const app = { use: jest.fn() };
  const service = mountFleetReviewRoutes(deps, register => register(app));
  return { deps, ports, routerPorts, sensors, app, service };
}

test('real asynchronous camera traversal respects the fleet deadline', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-deadline-'));
  try {
    const day = path.join(root, '2026', '01', '02');
    fs.mkdirSync(day, { recursive: true });
    for (let i = 0; i < 40; i++) fs.writeFileSync(path.join(day, `frame-${i}.txt`), '');
    const { deps } = wiringFixture();
    let reads = 0;
    const pacedFs = { ...fs, opendirSync: (...args) => {
      const handle = fs.opendirSync(...args);
      return {
        readSync: () => {
          if (++reads === 5) { const until = Date.now() + 5; while (Date.now() < until) {} }
          return handle.readSync();
        },
        closeSync: () => handle.closeSync()
      };
    } };
    deps.core.fs = fs;
    deps.paths.NOTES_DIR = root;
    const realTimelapse = createTimelapseService({ fs: pacedFs, path, timelapseDir: root });
    deps.timelapse = { ...realTimelapse, findLatestImagesAsync: (targets, options) =>
      realTimelapse.findLatestImagesAsync(targets, { ...options, yieldEvery: 1 }) };
    deps.createFleetReviewService = input => createFleetReviewService({ ...input, limits: { totalDeadlineMs: 1 } });
    deps.createFleetReviewRouter = createFleetReviewRouter;
    const app = express();
    app.use((req, res, next) => { req.auth = { user: { role: 'keeper' }, session: { id: 's' } }; next(); });
    mountFleetReviewRoutes(deps, register => register(app));
    const response = await request(app).get('/api/fleet-review');
    expect(response.status).toBe(200);
    expect(response.body.degraded).toBe(true);
    expect(response.body.degraded_reasons).toContain('deadline_exceeded');
    expect(response.body.enclosures.find(row => row.id === 'one').checks.camera.status).toBe('camera_unavailable');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('composition adapters read strict registry, baseline, config, sensors, Buzz and restored context', async () => {
  const { deps, ports, app, service } = wiringFixture();
  expect(service).toEqual({ name: 'fleet-service' });
  expect(app.use).toHaveBeenCalledWith('router');
  expect(ports.listTerrariums()).toEqual([
    expect.objectContaining({ id: 'room', role: 'reference', has_sensors: false, has_camera: false }),
    expect.objectContaining({ id: 'one', has_sensors: true, has_camera: true }),
    expect.objectContaining({ id: 'manual', has_sensors: false, has_camera: false })
  ]);
  expect(deps.registry.loadRegistry).toHaveBeenCalledWith({ strict: true });
  expect(ports.readBaseline('one')).toEqual({ value: 1 });
  deps.core.fs.readFileSync.mockImplementationOnce(() => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); });
  expect(ports.readBaseline('one')).toBeNull();
  deps.core.fs.readFileSync.mockImplementationOnce(() => { throw Object.assign(new Error('disk'), { code: 'EIO' }); });
  expect(() => ports.readBaseline('one')).toThrow('disk');
  expect(ports.readConfig('one')).toEqual({ configured: true });
  expect(deps.helpers.loadConfig).toHaveBeenCalledWith(expect.objectContaining({ terrariumId: 'one' }), { strict: true });
  expect(await ports.readSensors({ id: 'one' })).toEqual({ status: 'available' });
  expect(deps.services.sensorsService.fetchLatest).toHaveBeenCalledWith({ id: 'one' }, { format: 'v2', timeoutMs: 4000 });
  expect(ports.readBuzzSnapshot()).toEqual({ monitoring: true });
  deps.buzz.snapshot.mockImplementationOnce(() => { throw new Error('disabled'); });
  expect(ports.readBuzzSnapshot()).toBeNull();
  expect(ports.restoredMode()).toBe(false);
  deps.restoredInstallationContext.enabled = true;
  expect(ports.restoredMode()).toBe(true);
  deps.restoredInstallationContext = null;
  expect(ports.restoredMode()).toBe(false);
  expect(ports.hardwareCardsEnabled()).toBe(true);
});

test('history adapter uses explicit windows, progress and cancellable yielding', async () => {
  const { ports, sensors } = wiringFixture();
  const window = { start_ms: Date.parse('2026-01-01T00:00:00Z'),
    end_ms: Date.parse('2026-01-03T00:00:00Z'), duration_ms: 172800000 };
  const signal = new AbortController();
  await expect(ports.readSensorHistory({ id: 'one' }, window, { signal: signal.signal }))
    .rejects.toThrow('Sensor history unavailable');
  sensors.loadSensorHistoryWindow = jest.fn(async options => options);
  const result = await ports.readSensorHistory({ id: 'one' }, window, { signal: signal.signal });
  expect(result).toMatchObject({ tPaths: { terrariumId: 'one' }, includeReference: false,
    includeEndBoundary: true, preserveEvidence: true, summary: true,
    window: { civil_start_date: '2026-01-01', civil_end_date: '2026-01-02',
      intersecting_dates: ['2026-01-01', '2026-01-02'], include_end_boundary: false } });
  expect(result.isReferenceZone({ role: 'reference' })).toBe(true);
  expect(result.isReferenceZone({ role: 'animal' })).toBe(false);
  result.onProgress();
  await result.yieldEventLoop();
  signal.abort();
  await expect(result.yieldEventLoop()).rejects.toMatchObject({ code: 'SENSOR_HISTORY_CANCELLED' });
  sensors.trendWindowResolver = { civilDate: jest.fn(() => 'custom-date') };
  sensors.dateLabelsBetween = jest.fn(() => ['custom-date']);
  const customized = await ports.readSensorHistory({ id: 'one' }, window, {});
  expect(customized.window).toMatchObject({ civil_start_date: 'custom-date', civil_end_date: 'custom-date',
    intersecting_dates: ['custom-date'] });
  expect(sensors.dateLabelsBetween).toHaveBeenCalledWith(new Date(window.start_ms), new Date(window.end_ms - 1));
  await customized.yieldEventLoop();
});

test('real canonical history paginator receives the full carry-in window', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-history-'));
  try {
    const now = Date.parse('2026-06-19T12:00:00Z');
    const predecessor = new Date(now - 25 * 3600000).toISOString();
    const file = path.join(root, 'events.jsonl');
    fs.writeFileSync(file, `${JSON.stringify({ rowid: 1, event_type: 'reading', observed_at_utc: predecessor,
      producer_id: 's1', label: 'Canopy', calibrated_value: 24, calibrated_unit: 'C' })}\n`);
    const pageReader = jest.fn(async ({ from, to }) => ({ rows: fs.readFileSync(file, 'utf8').trim().split('\n')
      .map(line => JSON.parse(line)).filter(row => row.observed_at_utc >= from && row.observed_at_utc <= to),
    nextCursor: null }));
    const sensorService = createSensorsService({ fs, path, notesDir: root,
      getLocalDateStr: date => date.toISOString().slice(0, 10),
      terrariumIdPattern: /^[a-z0-9-]+$/, selectedSource: 'server', canonicalPageReader: pageReader,
      logicalSeriesResolver: { resolveDescriptor: () => ({ series_id: 's1', name: 'Canopy' }) } });
    const { deps } = wiringFixture();
    deps.services.sensorsService = sensorService;
    deps.registry.getTerrariumPaths = id => ({ terrariumId: id, terrarium: { id, has_sensors: true } });
    let ports;
    deps.createFleetReviewService = input => { ports = input; return {}; };
    mountFleetReviewRoutes(deps, () => {});
    const start = now - 48 * 3600000;
    const loaded = await ports.readSensorHistory({ id: 'one' },
      { start_ms: start, end_ms: now, duration_ms: now - start }, {});
    expect(pageReader).toHaveBeenCalledWith(expect.objectContaining({
      from: new Date(start).toISOString(), to: new Date(now + 1000).toISOString() }));
    expect(loaded.terrariumHistory.rows).toHaveLength(1);
    expect(loaded.terrariumHistory.rows[0].timestamp).toBe(predecessor);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('production frame lookup honors a real demo-prefixed camera owner', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-camera-'));
  try {
    const dir = path.join(root, '2026', '06', '19');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'demo-forest_20260619113000.jpg'), 'frame');
    const service = createTimelapseService({ fs, path, timelapseDir: root });
    const result = cameraFreshness({ findLatestImage: service.findLatestImage, fs,
      cameraPrefix: 'demo-forest', cameraOwners: [{ id: 'demo-forest', cameraPrefix: 'demo-forest' }],
      now: Date.now(), freshMs: 60000 });
    expect(result.status).toBe('fresh');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('strict path adapters reject removed and mismatched registry scopes', async () => {
  const { deps, ports, sensors } = wiringFixture();
  deps.registry.getTerrariumPaths = () => ({ terrariumId: 'manual' });
  expect(() => ports.readBaseline('one')).toThrow(expect.objectContaining({ code: 'FLEET_REVIEW_SCOPE_CHANGED' }));
  expect(() => ports.readConfig('one')).toThrow(expect.objectContaining({ code: 'FLEET_REVIEW_SCOPE_CHANGED' }));
  sensors.loadSensorHistoryWindow = jest.fn();
  await expect(ports.readSensorHistory({ id: 'one' }, { start_ms: 0, end_ms: 1 }, {}))
    .rejects.toMatchObject({ code: 'FLEET_REVIEW_SCOPE_CHANGED' });
  deps.registry.loadRegistry.mockReturnValue({ terrariums: [] });
  expect(() => ports.readConfig('one')).toThrow(expect.objectContaining({ code: 'FLEET_REVIEW_SCOPE_CHANGED' }));
  expect(sensors.loadSensorHistoryWindow).not.toHaveBeenCalled();
});

test('changed registry scope discards reconciliation and cache publication', async () => {
  let version = 'before', release, entered;
  const started = new Promise(resolve => { entered = resolve; });
  const readSensorHistory = jest.fn(() => new Promise(resolve => { release = resolve; entered(); }));
  const { service, store } = fixture({ registryVersion: () => version, readSensorHistory });
  const pending = service.getSnapshot();
  await started;
  version = 'after';
  release(null);
  const result = await pending;
  expect(result).toMatchObject({ degraded: true, read_only: true, degraded_reasons: ['scope_changed'] });
  expect(store.reconcileConditions).not.toHaveBeenCalled();
  readSensorHistory.mockResolvedValue(null);
  await service.getSnapshot();
  expect(readSensorHistory).toHaveBeenCalledTimes(2);
});

test('scope change from a reader cannot attribute fallback enclosure data', async () => {
  const { service, store } = fixture({ readBaseline: () => {
    throw Object.assign(new Error('changed'), { code: 'FLEET_REVIEW_SCOPE_CHANGED' });
  } });
  const result = await service.getSnapshot();
  expect(result.items).toEqual([]);
  expect(result.degraded_reasons).toContain('scope_changed');
  expect(store.reconcileConditions).not.toHaveBeenCalled();
});

test('restored cache-only history contributes climate evaluation', async () => {
  const now = Date.parse('2026-01-02T20:00:00Z');
  const probe_series = [{ series_id: 'ambient', recorded_label: 'ambient' }];
  const rows = Array.from({ length: 97 }, (_, i) => ({
    timestamp: new Date(now - (96 - i) * 900000).toISOString(),
    readings: { ambient: { temp_c: 30, humidity_pct: 50 } }
  }));
  const { deps, sensors } = wiringFixture();
  sensors.loadSensorHistoryWindow = jest.fn(async () => ({ source: 'restored_sensor_cache', metadata: { available: true },
    terrariumHistory: { contract_version: 'sensor-telemetry-v2', probe_series, rows } }));
  deps.restoredInstallationContext.enabled = true;
  let ports;
  deps.createFleetReviewService = input => { ports = input; return {}; };
  mountFleetReviewRoutes(deps, () => {});
  const readSensors = jest.fn(), readCameras = jest.fn(), readBuzzSnapshot = jest.fn();
  const { service } = fixture({ restoredMode: true, now: () => now, readSensors, readCameras, readBuzzSnapshot,
    listTerrariums: () => [{ id: 'manual', has_sensors: false, has_camera: true }],
    readBaseline: () => ({ schedules: { main_lights: [{ start_time: '08:00', end_time: '20:00' }] },
      environment_targets: { temperature_day: { max_c: 20 } } }),
    readSensorHistory: ports.readSensorHistory });
  const snapshot = await service.getSnapshot();
  expect(snapshot.read_only).toBe(true);
  expect(snapshot.items.some(item => item.tier === 2)).toBe(true);
  expect(sensors.loadSensorHistoryWindow).toHaveBeenCalledTimes(1);
  expect(readSensors).not.toHaveBeenCalled();
  expect(readCameras).not.toHaveBeenCalled();
  expect(readBuzzSnapshot).not.toHaveBeenCalled();
});

test.each([true, false])('review retries rejected reconciliation; eventual success: %s', async succeeds => {
  const { service, store } = fixture();
  const item = (await service.getSnapshot()).items[0];
  store.reconcileConditions.mockImplementationOnce(() => ({ applied: false, state: store.readState() }));
  if (!succeeds) store.reconcileConditions.mockImplementationOnce(() => ({ applied: false, state: store.readState() }));
  const input = { issue_key: item.issue_key, evidence_fingerprint: item.evidence_fingerprint };
  if (succeeds) {
    await expect(service.reviewItem(input, 'Keeper')).resolves.toMatchObject({ ok: true });
    expect(store.recordReview).toHaveBeenCalledTimes(1);
  } else {
    await expect(service.reviewItem(input, 'Keeper')).rejects.toMatchObject({ code: 'FLEET_REVIEW_CONFLICT', status: 409 });
    expect(store.recordReview).not.toHaveBeenCalled();
  }
});

test('Buzz-covered telemetry remains unknown instead of clearing its reviewed occurrence', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-unknown-'));
  try {
    let buzz = null;
    const store = createFleetReviewStore({ fs, path, crypto, notesDir: root });
    const reconcile = jest.spyOn(store, 'reconcileConditions');
    const { service } = fixture({ store, readBuzzSnapshot: () => buzz });
    const item = (await service.getSnapshot()).items.find(row => row.issue_type === 'sensor_source_unavailable');
    await service.reviewItem({ issue_key: item.issue_key, evidence_fingerprint: item.evidence_fingerprint }, 'Keeper');
    buzz = { monitoring: true, coverage: 'available', checkedAt: 1700000000000, episodes: [{ id: 'hub', kind: 'hub',
      source: 'hub', grouped: false, affected: [], recoveredAt: null, retiredAt: null, reviewedAt: null }], mutes: [] };
    await service.getSnapshot({ fresh: true });
    expect(reconcile).toHaveBeenLastCalledWith(expect.objectContaining({ [item.issue_key]: 'unknown' }), expect.any(Object));
    expect(store.readState().entries[item.issue_key].cleared_at).toBeNull();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('removing an all-day humidity target clears a review despite missing lighting, then recurs', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-humidity-'));
  try {
    const now = Date.parse('2026-01-02T20:00:00Z');
    let targeted = true;
    const probes = [{ series_id: 'ambient', recorded_label: 'ambient' }];
    const rows = Array.from({ length: 97 }, (_, i) => ({
      timestamp: new Date(now - (96 - i) * 900000).toISOString(),
      readings: { ambient: { temp_c: 25, humidity_pct: 90 } }
    }));
    const store = createFleetReviewStore({ fs, path, crypto, notesDir: root, now: () => now });
    const { service } = fixture({ store, now: () => now,
      readBaseline: () => ({ environment_targets: targeted ? { humidity: { max_pct: 60 } } : {} }),
      readSensors: async () => ({ timestamp: new Date(now).toISOString(), probe_series: probes }),
      readSensorHistory: async () => ({ probe_series: probes, rows }) });
    const first = (await service.getSnapshot()).items.find(item => item.metric === 'humidity');
    expect(first).toBeDefined();
    await service.reviewItem({ issue_key: first.issue_key, evidence_fingerprint: first.evidence_fingerprint }, 'Keeper');
    targeted = false;
    await service.getSnapshot({ fresh: true });
    expect(store.readState().entries[first.issue_key].cleared_at).not.toBeNull();
    targeted = true;
    const recurring = (await service.getSnapshot({ fresh: true })).items.find(item => item.issue_key === first.issue_key);
    expect(recurring).toMatchObject({ resurfaced: true, resurface_reason: 'recurrence',
      occurrence_generation: first.occurrence_generation + 1 });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('camera recovery reconciles independently of degraded sensor history and tracks recurrence', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-conditions-'));
  try {
    let status = 'stale', now = 1700000000000;
    const store = createFleetReviewStore({ fs, path, crypto, notesDir: root, now: () => now });
    const { service } = fixture({ store, now: () => now,
      listTerrariums: () => [{ id: 'one', has_camera: true }],
      readSensorHistory: async () => { throw new Error('offline'); },
      readCameras: async () => ({ one: { status } }) });
    const first = (await service.getSnapshot({ fresh: true })).items.find(item => item.issue_type === 'camera_stale');
    expect(first).toBeDefined();
    status = 'fresh'; now++;
    await service.getSnapshot({ fresh: true });
    expect(store.readState().occurrences[first.issue_key].active).toBe(false);
    status = 'stale'; now++;
    const next = (await service.getSnapshot({ fresh: true })).items.find(item => item.issue_type === 'camera_stale');
    expect(next.occurrence_generation).toBe(2);
    expect(next.evidence_fingerprint).not.toBe(first.evidence_fingerprint);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('invalidation while a scan is running passes an epoch fence to reconciliation', async () => {
  let release, entered;
  const started = new Promise(resolve => { entered = resolve; });
  const { service, store } = fixture({ readSensorHistory: () => new Promise(resolve => { release = resolve; entered(); }) });
  const pending = service.getSnapshot();
  await started;
  service.invalidateCache();
  release(null);
  await pending;
  const options = store.reconcileConditions.mock.calls[0][1];
  expect(options.currentEpoch()).not.toBe(options.expectedEpoch);
  expect(options.expectedGeneration).toBe(0);
});

test('clean domain disappearance clears a review but stale epoch or generation does not', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-fence-'));
  try {
    const store = createFleetReviewStore({ fs, path, crypto, notesDir: root });
    store.recordReview({ issueKey: 'missing', evidenceFingerprint: 'a'.repeat(64), actor: 'Keeper',
      snapshot: {}, occurrenceGeneration: 1, terrariumId: 'one', domain: 'camera', at: 1 });
    const options = { evaluatedDomainsByTerrarium: { one: ['camera'] }, at: 2,
      expectedGeneration: store.getGeneration(), expectedEpoch: 0, currentEpoch: () => 1 };
    expect(store.reconcileConditions({}, options).applied).toBe(false);
    expect(store.readState().entries.missing.cleared_at).toBeNull();
    expect(store.reconcileConditions({}, { ...options, expectedEpoch: 1, expectedGeneration: -1 }).applied).toBe(false);
    expect(store.readState().entries.missing.cleared_at).toBeNull();
    expect(store.reconcileConditions({}, { ...options, expectedEpoch: 1 }).applied).toBe(true);
    expect(store.readState().entries.missing.cleared_at).toBe(2);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('wired demo and review authorization fail closed across scope and session states', () => {
  const { deps, routerPorts } = wiringFixture();
  const req = { auth: { user: { id: 'keeper', role: 'keeper' }, session: { id: 'session' } } };
  expect(routerPorts.isDemoRequest(req)).toBe(false);
  expect(routerPorts.authorizeReviewWrite(req)).toBe(true);
  expect(routerPorts.isDemoRequest({ ...req, tPaths: { demo: true } })).toBe(true);
  expect(routerPorts.authorizeReviewWrite({ ...req, tPaths: { demo: true } })).toBe(false);
  expect(routerPorts.isDemoRequest({ ...req, [ARCADIA_DEMO_ACTIVE]: true })).toBe(true);
  deps.demoScopeResolver.isActiveDemoSession.mockReturnValue(true);
  expect(routerPorts.isDemoRequest(req)).toBe(true);
  expect(routerPorts.authorizeReviewWrite(req)).toBe(false);
  deps.demoScopeResolver.isActiveDemoSession.mockReturnValue(false);
  expect(routerPorts.authorizeReviewWrite({ auth: { user: req.auth.user } })).toBe(false);
  expect(routerPorts.authorizeReviewWrite({ auth: { session: req.auth.session } })).toBe(false);
  expect(routerPorts.authorizeReviewWrite({ auth: { ...req.auth, user: { ...req.auth.user, disabled: true } } })).toBe(false);
  deps.auth.localAuthEnabled.mockReturnValue(false);
  expect(routerPorts.authorizeReviewWrite(req)).toBe(false);
  deps.auth.localAuthEnabled = undefined;
  expect(routerPorts.authorizeReviewWrite(req)).toBe(false);
});

function directRouter(localAuthEnabled) {
  const handlers = {};
  const service = { getSnapshot: jest.fn(async options => options), reviewItem: jest.fn(async () => ({ ok: true })) };
  createFleetReviewRouter({ service, localAuthEnabled, authorizeReviewWrite: () => true,
    createRouter: () => ({ get: (url, fn) => { handlers.get = fn; }, post: (url, fn) => { handlers.post = fn; } }) });
  const response = { set: jest.fn(), status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
  const req = { query: {}, auth: { user: { id: 'u' } } };
  return { handlers, service, response, req };
}

test.each([true, false])('router accepts boolean auth configuration %s', async enabled => {
  const { handlers, service, response, req } = directRouter(enabled);
  await handlers.get(req, response);
  expect(service.getSnapshot).toHaveBeenCalledWith({ demo: false, readOnly: !enabled });
});

test('router validates plain-object prototype and non-object request bodies', async () => {
  const { handlers, service, response, req } = directRouter(true);
  const fields = { issue_key: 'x', evidence_fingerprint: 'a'.repeat(64) };
  req.body = Object.assign(Object.create(null), fields);
  await handlers.post(req, response);
  expect(service.reviewItem).toHaveBeenCalledWith(req.body, 'u');
  for (const body of [null, 7, 'text', new Date(), { issue_key: 'x', missing: 'y' },
    { evidence_fingerprint: 'a'.repeat(64), missing: 'y' }]) {
    req.body = body;
    await handlers.post(req, response);
    expect(response.json).toHaveBeenLastCalledWith({ code: 'FLEET_REVIEW_INVALID' });
  }
});

test('default service ports create an auth store and tolerate null camera and baseline data', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-review-defaults-'));
  try {
    const service = createFleetReviewService({ fs, path, crypto, notesDir: root,
      listTerrariums: () => [{ id: 'one', has_camera: true }],
      readBaseline: () => null, readConfig: () => null, readSensors: async () => null,
      readSensorHistory: async () => null, readCameras: async () => null });
    const result = await service.getSnapshot();
    expect(result.enclosures[0]).toMatchObject({ name: 'one', enclosure_name: 'one' });
    expect(result.buzz).toMatchObject({ active: false, coverage: 'unconfigured', basis: 'telemetry_freshness' });
    expect(result.items[0].issue_type).toBe('sensor_source_unavailable');
    const reviewed = await service.reviewItem({ issue_key: result.items[0].issue_key,
      evidence_fingerprint: result.items[0].evidence_fingerprint }, 'Keeper');
    expect(reviewed.snapshot.reviewed_items).toHaveLength(1);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('aborted readers reject independently without failing the remaining fleet', async () => {
  let signals;
  const waitForAbort = signal => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
  });
  const { service } = fixture({ limits: { perEnclosureTimeoutMs: 10, totalDeadlineMs: 200 },
    readSensors: () => new Promise((resolve, reject) => {
      signals = { reject };
    }),
    readSensorHistory: (terrarium, window, { signal }) => {
      signal.addEventListener('abort', () => signals.reject(new Error('aborted')), { once: true });
      return waitForAbort(signal);
    } });
  const result = await service.getSnapshot();
  expect(result.enclosures[0].sensor_status).toBe('timeout');
});

test.each([
  [{ monitoring: false }, { active: false, monitoring: false, coverage: 'unconfigured', basis: 'telemetry_freshness' }],
  [{ monitoring: true, coverage: 'unknown' }, { active: false, monitoring: true, coverage: 'unknown', basis: 'telemetry_freshness' }],
  [{ monitoring: true, coverage: 'available', episodes: [], mutes: [] }, { active: true, monitoring: true, coverage: 'available', basis: 'buzz' }]
])('Buzz envelope represents source state %j', async (buzz, expected) => {
  const { service } = fixture({ readBuzzSnapshot: () => buzz });
  expect((await service.getSnapshot()).buzz).toMatchObject(expected);
});

test('unexpected state reader errors degrade snapshots', async () => {
  const { service } = fixture({ store: { readState: () => { throw new Error('state'); },
    reconcileActiveKeys: () => { throw new Error('state'); }, recordReview: () => {} } });
  await expect(service.getSnapshot()).resolves.toMatchObject({ review_state_unavailable: true, read_only: true });
});

test.each([
  null, 7, [], {}, { issue_key: 7, evidence_fingerprint: 'a'.repeat(64) },
  { issue_key: 'x', evidence_fingerprint: null },
  { issue_key: 'x', evidence_fingerprint: 'A'.repeat(64) }
])('service rejects invalid review input %j', async input => {
  const { service } = fixture();
  await expect(service.reviewItem(input, 'Keeper')).rejects.toMatchObject({ code: 'FLEET_REVIEW_INVALID' });
});

test('review persists absent optional evidence fields as empty defaults', async () => {
  let factory;
  jest.isolateModules(() => {
    const actual = jest.requireActual('../lib/fleet-review-rules');
    jest.doMock('../lib/fleet-review-rules', () => ({ ...actual, evaluateEnclosureTriage: async () => ({
      checks: { missing: null }, items: [{ issue_key: 'partial', source: 'ka04', tier: 1, rank_group: '1a',
        severity: 'source_fault', evidence_fingerprint: 'a'.repeat(64) }]
    }) }));
    factory = require('../lib/services/fleet-review').createFleetReviewService;
  });
  jest.dontMock('../lib/fleet-review-rules');
  const recordReview = jest.fn(input => ({ issue_key: input.issueKey }));
  const store = { getGeneration: () => 0, readState: () => ({ entries: {}, occurrences: {} }),
    reconcileConditions: () => ({ applied: true, state: { entries: {}, occurrences: {} } }), recordReview };
  const service = factory({ store, listTerrariums: () => [{ id: 'x' }], readBaseline: () => null,
    readConfig: () => null, readSensors: async () => null, readSensorHistory: async () => null,
    readCameras: async () => null });
  const item = (await service.getSnapshot()).items[0];
  await service.reviewItem({ issue_key: 'partial', evidence_fingerprint: item.evidence_fingerprint }, 'Keeper');
  expect(recordReview).toHaveBeenCalledWith(expect.objectContaining({ snapshot: expect.objectContaining({
    probe_set: [], peak_exceedance: null, out_share_pct: null, metric: null, target_key: null
  }) }));
});

test('reference zones are excluded from fleet evaluation and exposed results', async () => {
  const readSensors = jest.fn(async () => null), readSensorHistory = jest.fn(async () => null);
  const readBaseline = jest.fn(() => ({})), readConfig = jest.fn(() => ({}));
  const readCameras = jest.fn(async () => ({}));
  const { service } = fixture({ listTerrariums: () => [null,
    { id: 'room', role: 'reference', has_camera: true }, { id: 'animal', has_camera: true }],
    readSensors, readSensorHistory, readBaseline, readConfig, readCameras });
  const snapshot = await service.getSnapshot();
  expect(snapshot.enclosures.map(row => row.id)).toEqual(['animal']);
  expect(readSensors.mock.calls.map(([row]) => row.id)).toEqual(['animal']);
  expect(readSensorHistory.mock.calls.map(([row]) => row.id)).toEqual(['animal']);
  expect(readBaseline).toHaveBeenCalledTimes(1);
  expect(readConfig).toHaveBeenCalledTimes(1);
  expect(readCameras).toHaveBeenCalledWith(['animal'], { signal: expect.any(AbortSignal) });
});

test('restored mode ignores Buzz and preserves review state even when mode changes', async () => {
  let restored = false;
  const readBuzzSnapshot = jest.fn(() => ({ monitoring: true, coverage: 'available', mutes: [],
    episodes: [{ id: 'outage', kind: 'probe', source: 'animal / Probe A', grouped: false,
      affected: [{ terrarium: 'animal', label: 'Probe A' }], reviewedAt: null, recoveredAt: null, retiredAt: null }] }));
  const { service, store } = fixture({ restoredMode: () => restored, readBuzzSnapshot });
  expect((await service.getSnapshot()).buzz.active).toBe(true);
  store.reconcileActiveKeys.mockClear();
  restored = true;
  const result = await service.getSnapshot();
  expect(readBuzzSnapshot).toHaveBeenCalledTimes(1);
  expect(result.buzz).toMatchObject({ active: false, monitoring: false, basis: 'historical' });
  expect(result.items.concat(result.reviewed_items).filter(item => item.source === 'buzz')).toHaveLength(0);
  expect(store.reconcileActiveKeys).not.toHaveBeenCalled();
  expect(store.readState).toHaveBeenCalled();
});

test.each([
  ['throwing', async () => { throw new Error('history unavailable'); }],
  ['unavailable envelope', async () => ({ metadata: { available: false } })]
])('%s history preserves review state', async (name, readSensorHistory) => {
  expect(name).toBeTruthy();
  const { service, store } = fixture({ readSensorHistory });
  const result = await service.getSnapshot();
  expect(result.enclosures[0].sensor_status).toBe('unavailable');
  expect(store.reconcileActiveKeys).not.toHaveBeenCalled();
  expect(store.reconcileConditions).toHaveBeenCalledWith(expect.any(Object), expect.objectContaining({
    evaluatedDomainsByTerrarium: expect.objectContaining({ one: expect.not.arrayContaining(['climate']) })
  }));
});

test('cache evicts oldest entries above 32 and expires entries before storing new results', async () => {
  let now = 1700000000000, checkedAt = 0;
  const readSensors = jest.fn(async () => null);
  const { service } = fixture({ now: () => now, readSensors,
    readBuzzSnapshot: () => ({ monitoring: true, coverage: 'available', checkedAt, episodes: [], mutes: [] }) });
  for (checkedAt = 0; checkedAt < 33; checkedAt++) await service.getSnapshot();
  expect(readSensors).toHaveBeenCalledTimes(33);
  checkedAt = 1;
  await service.getSnapshot();
  expect(readSensors).toHaveBeenCalledTimes(33);
  checkedAt = 0;
  await service.getSnapshot();
  expect(readSensors).toHaveBeenCalledTimes(34);
  now += 60000;
  checkedAt = 34;
  await service.getSnapshot();
  now -= 60000;
  checkedAt = 1;
  await service.getSnapshot();
  expect(readSensors).toHaveBeenCalledTimes(36);
});

test('simultaneous reviews share fresh scans without duplicate writes', async () => {
  let release, notify;
  const started = new Promise(resolve => { notify = resolve; });
  const readSensors = jest.fn(async () => null);
  const { service, store } = fixture({ readSensors });
  const item = (await service.getSnapshot()).items[0];
  readSensors.mockImplementationOnce(() => new Promise(resolve => { release = resolve; notify(); }));
  const input = { issue_key: item.issue_key, evidence_fingerprint: item.evidence_fingerprint };
  const first = service.reviewItem(input, 'Keeper'), second = service.reviewItem(input, 'Keeper');
  await started;
  expect(readSensors).toHaveBeenCalledTimes(2);
  release(null);
  const results = await Promise.all([first, second]);
  expect(results.every(result => result.ok)).toBe(true);
  expect(store.recordReview).toHaveBeenCalledTimes(1);
});
