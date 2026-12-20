'use strict';

const express = require('express');
const request = require('supertest');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { createResidentWeightsRouter } = require('../routes/resident-weights');
const { createResidentWeightsService } = require('../lib/services/resident-weights');
const { mountResidentWeightRoutes } = require('../lib/route-wiring/resident-weight-routes');
const { decide } = require('../lib/authorization');
const { createRuntimeLifecycle } = require('../lib/runtime-lifecycle');
const { createRuntimeHandlers } = require('../lib/runtime-handlers');
const { injectRuntimeHandlers } = require('../lib/runtime-router');
const { createRuntimeRouteDeps } = require('../lib/server-wiring/runtime-route-deps');

const id = '123e4567-e89b-42d3-a456-426614174000';
const factories = { createResidentWeightsService, createResidentWeightsRouter };
test.each([
  ['GET', '/api/resident-weights', 'history'],
  ['POST', '/api/resident-weights', 'record'],
  ['POST', `/api/resident-weights/${id}/corrections`, 'record'],
  ['PUT', '/api/resident-weights/preference', 'preference'],
  ['PUT', '/api/resident-weights/target', 'target'],
  ['GET', '/api/resident-weights/export', 'exportHistory']
])('injected %s %s owns the complete service promise after response close', async (method, url, operation) => {
  const { EventEmitter } = require('events');
  const runtimeLifecycle = createRuntimeLifecycle();
  let release;
  const service = { [operation]: jest.fn(() => new Promise(resolve => { release = resolve; })) };
  const router = createResidentWeightsRouter({ ...createRuntimeRouteDeps(), service });
  const req = { method, url, query: {}, body: {} }, res = new EventEmitter();
  res.set = jest.fn(); res.status = jest.fn(() => res); res.json = jest.fn();
  injectRuntimeHandlers(createRuntimeHandlers({ runtimeLifecycle }))(req, res, () => {});
  router(req, res, jest.fn());
  expect(service[operation]).toHaveBeenCalledTimes(1);
  const closed = jest.fn(); runtimeLifecycle.registerResource('provider', closed);
  res.emit('close'); const stop = runtimeLifecycle.shutdown('test');
  await new Promise(resolve => setImmediate(resolve));
  expect(closed).not.toHaveBeenCalled();
  release(operation === 'exportHistory' ? { format: 'json', body: { records: [] } } : { items: [], record: {} });
  expect((await stop).status).toBe('drained'); expect(closed).toHaveBeenCalledTimes(1);
  expect(res.json).toHaveBeenCalledTimes(1);
});
test('HTTP DTOs, mutation status, no-store, safe downloads and redacted I/O errors', async () => {
  const service = { history: jest.fn(async () => ({ items: [] })), record: jest.fn(async () => ({ record: {}, replayed: false })),
    preference: jest.fn(async () => ({ preferred_unit: 'lb' })),
    target: jest.fn(async () => ({ target: { lower: '40', upper: '50', unit: 'g' }, preferred_unit: 'g', context_epoch: 'epoch' })),
    exportHistory: jest.fn(async () => ({ format: 'csv', body: 'csv\r\n' })) };
  const app = express(); app.use(express.json()); app.use(createResidentWeightsRouter({ service }));
  expect((await request(app).get('/api/resident-weights?terrarium=h&resident_id=r')).headers['cache-control']).toBe('no-store');
  expect((await request(app).post('/api/resident-weights').send({ x: 1 })).status).toBe(201);
  expect(service.record.mock.calls[0][0].body).toEqual({ x: 1 });
  service.record.mockResolvedValueOnce({ replayed: true });
  expect((await request(app).post(`/api/resident-weights/${id}/corrections`).send({})).status).toBe(200);
  expect(service.record.mock.calls[1][0].recordId).toBe(id);
  expect((await request(app).put('/api/resident-weights/preference').send({ unit: 'lb' })).body.preferred_unit).toBe('lb');
  expect((await request(app).put('/api/resident-weights/target').send({ target: { lower: '40', upper: '50', unit: 'g' }, context_epoch: 'epoch' })).body)
    .toEqual({ target: { lower: '40', upper: '50', unit: 'g' }, preferred_unit: 'g', context_epoch: 'epoch' });
  const csv = await request(app).get('/api/resident-weights/export');
  expect(csv.headers['content-disposition']).toBe('attachment; filename="resident-weights.csv"');
  expect(csv.text).toBe('csv\r\n');
  service.exportHistory.mockResolvedValueOnce({ format: 'json', body: { records: [] } });
  expect((await request(app).get('/api/resident-weights/export')).body).toEqual({ records: [] });
  service.history.mockRejectedValueOnce(new Error('/private/path'));
  const error = await request(app).get('/api/resident-weights');
  expect(error.status).toBe(503); expect(error.text).not.toContain('/private/path');
  for (const status of [400, 409, 503]) {
    service.history.mockRejectedValueOnce(Object.assign(new Error('WEIGHT_TEST'), { status, code: 'WEIGHT_TEST' }));
    expect((await request(app).get('/api/resident-weights')).body).toEqual({ code: 'WEIGHT_TEST', error: 'WEIGHT_TEST', retryable: status !== 400 });
  }
});
test.each(['GET /api/resident-weights', 'POST /api/resident-weights', `POST /api/resident-weights/${id}/corrections`,
  'PUT /api/resident-weights/preference', 'PUT /api/resident-weights/target', 'GET /api/resident-weights/export'])('central policy explicitly classifies %s', route => {
  const [method, url] = route.split(' ');
  for (const role of ['owner', 'keeper']) expect(decide({ role, method, path: url }).allowed).toBe(true);
  expect(decide({ role: 'corrupt', method, path: url }).allowed).toBe(false);
  expect(decide({ role: 'demo', method, path: url }).allowed).toBe(false);
  expect(decide({ role: 'keeper', isDemoScope: true, method, path: url }).allowed).toBe(true);
});

const roots = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
function wired() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weight-route-')); roots.push(root);
  const p = { notesDir: path.join(root, 'arbitrary_Name'), terrariumId: 'arbitrary_Name', baselineJsonFile: path.join(root, 'arbitrary_Name/enclosure_baseline.json') };
  fs.mkdirSync(p.notesDir);
  const authority = { residents: [{ id: 'resident' }], context_epoch: 'a'.repeat(64), periods: [{ resident_id: 'resident', start_at: null, end_at: null }], installation_timezone: 'UTC' };
  const user = { role: 'keeper' }, session = { id: 'session' };
  const deps = { core: { fs, path, crypto }, paths: { NOTES_DIR: root }, dateFactory: () => new Date('2026-09-01T00:00:00Z'),
    constants: { INSTALLATION_TIMEZONE: 'UTC' }, auth: { localAuthEnabled: () => true, getLocalAuthService: () => ({ sessionFromRequest: () => ({ user, session }) }) },
    services: { lifecycleService: { load: () => authority, assertRepairClearLocked: async () => {} } },
    registry: { loadRegistry: () => ({ terrariums: [{ id: p.terrariumId }] }) }, restoreBlocked: () => false,
    infrastructure: { assertWorkspaceGeneration: jest.fn(), withWorkspaceLifecycleLock: (_root, work) => work(), directorySizeBytes: () => 0, demoWorkspaceMaxBytes: 100000 } };
  const app = express(); app.use(express.json());
  app.use((req, _res, next) => { req.tPaths = p; req.auth = { user, session: { id: 'session' } }; next(); });
  const service = mountResidentWeightRoutes(deps, register => register(app), factories);
  const url = '/api/resident-weights?terrarium=arbitrary_Name&resident_id=resident';
  const body = { operation_id: id, context_epoch: authority.context_epoch, source_value: '0.000001', source_unit: 'oz', measured_date: '2026-08-01' };
  return { app, deps, p, user, session, service, url, body };
}
test('composition uses auth-derived provenance and supports arbitrary registered names', async () => {
  const s = wired();
  const result = await request(s.app).post(s.url).send(s.body);
  expect(result.status).toBe(201); expect(result.body.record.actor).toEqual({ kind: 'keeper', label: 'Keeper' });
  s.user.role = 'owner'; s.body.operation_id = crypto.randomUUID(); s.body.measured_date = '2026-08-02';
  expect((await request(s.app).post(s.url).send(s.body)).body.record.actor.label).toBe('Owner');
  s.deps.auth.localAuthEnabled = () => false; // factory captured original callback; configure separate service below
  s.user.disabled = true;
  expect((await request(s.app).post(s.url).send(s.body)).status).toBe(403);
});
test('HTTP v2 date-only DTO, daily race, amendment collision, direct lookup and lossless exports', async () => {
  const s = wired();
  const results = await Promise.all([request(s.app).post(s.url).send(s.body),
    request(s.app).post(s.url).send({ ...s.body, operation_id: crypto.randomUUID() })]);
  expect(results.map(result => result.status).sort()).toEqual([201, 409]);
  const original = results.find(result => result.status === 201).body.record;
  expect(original).toMatchObject({ version: 2, measured_date: '2026-08-01', entered_at: '2026-09-01T00:00:00.000Z' });
  for (const field of ['measured_at', 'measured_time', 'timezone']) {
    expect(original).not.toHaveProperty(field);
    const invalid = await request(s.app).post(s.url).send({ ...s.body, [field]: 'old' });
    expect(invalid.status).toBe(400); expect(invalid.body.code).toBe('WEIGHT_INVALID_REQUEST');
  }
  const duplicate = await request(s.app).post(s.url).send({ ...s.body, operation_id: crypto.randomUUID() });
  expect(duplicate.body.code).toBe('WEIGHT_DATE_CONFLICT');
  const correctionUrl = id => s.url.replace('/api/resident-weights?', `/api/resident-weights/${id}/corrections?`);
  const correctedBody = { ...s.body, operation_id: crypto.randomUUID(), measured_date: '2026-08-02' };
  expect((await request(s.app).post(correctionUrl(original.record_id)).send(correctedBody)).status).toBe(201);
  const replacement = { ...s.body, operation_id: crypto.randomUUID() };
  expect((await request(s.app).post(s.url).send(replacement)).status).toBe(201);
  const collision = await request(s.app).post(correctionUrl(correctedBody.operation_id)).send({ ...s.body, operation_id: crypto.randomUUID() });
  expect(collision.status).toBe(409); expect(collision.body.code).toBe('WEIGHT_DATE_CONFLICT');
  const replay = await request(s.app).post(s.url).send({ ...s.body, operation_id: original.record_id });
  expect(replay.status).toBe(200); expect(replay.body.record).toEqual(original);
  const lookup = await request(s.app).get(`${s.url}&measured_date=2026-08-02`);
  expect(lookup.body).toMatchObject({ total: 2, measured_date: '2026-08-02', limit: 1, offset: 0, next_offset: null });
  expect(lookup.body.records).toHaveLength(2); expect(lookup.body.items).toHaveLength(1);
  expect((await request(s.app).get(`${s.url}&measured_date=2026-08-02&limit=1`)).body.code).toBe('WEIGHT_INVALID_PAGE');
  const json = await request(s.app).get(s.url.replace('weights?', 'weights/export?'));
  expect(json.body.version).toBe(2); expect(json.body.records).toHaveLength(3);
  const csv = await request(s.app).get(s.url.replace('weights?', 'weights/export?') + '&format=csv');
  expect(csv.text).toContain('grams,measured_date,entered_at');
  expect(csv.text).not.toMatch(/measured_time|measured_at|timezone/);
});
test.each(['json', 'csv'])('a pinned %s export cannot follow a same-ID replacement under the lock', async format => {
  const s = wired();
  const authority = s.deps.services.lifecycleService.load();
  const url = s.url.replace('weights?', 'weights/export?') + `&format=${format}&context_epoch=${authority.context_epoch}`;
  expect((await request(s.app).get(url)).status).toBe(200);
  s.deps.services.lifecycleService.assertRepairClearLocked = async () => {
    authority.context_epoch = 'b'.repeat(64);
    authority.residents[0].name = 'Replacement';
  };
  const blocked = await request(s.app).get(url);
  expect(blocked.status).toBe(409);
  expect(blocked.body.code).toBe('WEIGHT_EPOCH_CONFLICT');
  expect(blocked.headers['content-disposition']).toBeUndefined();
  expect(blocked.body).not.toHaveProperty('records');
  expect((await request(s.app).get(`${url}&context_epoch=${authority.context_epoch}`)).status).toBe(409);
});
test('wiring rejects unknown, reference and malicious scope without fallback', async () => {
  const s = wired();
  expect((await request(s.app).get(s.url.replace('arbitrary_Name', 'unknown'))).status).toBe(404);
  expect((await request(s.app).get(s.url.replace('arbitrary_Name', '..%2Fescape'))).status).toBe(400);
  s.deps.registry.loadRegistry = () => ({ terrariums: [] });
  expect((await request(s.app).get(s.url)).status).toBe(404);
  s.deps.registry.loadRegistry = () => ({ terrariums: [{ id: s.p.terrariumId, role: 'reference' }] });
  expect((await request(s.app).get(s.url)).status).toBe(404);
  s.deps.registry.loadRegistry = () => ({ terrariums: [{ id: s.p.terrariumId }] });
  s.p.baselineJsonFile += '.wrong';
  expect((await request(s.app).get(s.url)).status).toBe(404);
});
test('demo fences workspace generation, quota and session; never reaches real roots', async () => {
  const s = wired(); s.p.demo = true;
  expect((await request(s.app).get(s.url)).status).toBe(403);
  s.p.workspaceRoot = path.dirname(s.p.notesDir); s.p.workspaceGeneration = 'generation';
  const result = await request(s.app).post(s.url).send(s.body);
  expect(result.status).toBe(201); expect(result.body.record.actor.kind).toBe('demo');
  expect(s.deps.infrastructure.assertWorkspaceGeneration).toHaveBeenCalled();
  s.session.id = 'changed'; expect((await request(s.app).get(s.url)).status).toBe(403);
  s.session.id = 'session'; s.deps.infrastructure.directorySizeBytes = () => 100000;
  expect((await request(s.app).get(s.url)).status).toBe(413);
  s.deps.infrastructure.directorySizeBytes = () => 0;
  s.deps.infrastructure.assertWorkspaceGeneration.mockImplementation(() => { throw new Error('stale'); });
  expect((await request(s.app).get(s.url)).status).toBe(503);
});
test('local-auth-disabled provenance is explicit and demo remains forbidden', async () => {
  const s = wired(); s.deps.auth.localAuthEnabled = () => false;
  const service = mountResidentWeightRoutes(s.deps, () => {}, factories);
  const input = { request: { tPaths: s.p }, query: { terrarium: s.p.terrariumId, resident_id: 'resident' }, body: s.body };
  expect((await service.record(input)).record.actor).toEqual({ kind: 'local', label: 'Local keeper' });
  s.p.demo = true; s.p.workspaceRoot = path.dirname(s.p.notesDir); s.p.workspaceGeneration = 'generation'; input.request.auth = { session: { id: 'session' } };
  await expect(service.history(input)).rejects.toMatchObject({ status: 403 });
});

test('HTTP PUT /api/resident-weights/target handles set, clear, archived 409, epoch 409, errors, and demo scope', async () => {
  const s = wired();
  const authority = s.deps.services.lifecycleService.load();
  authority.residents.push({ id: 'archived', active: false });
  const targetUrl = s.url.replace('/api/resident-weights?', '/api/resident-weights/target?');

  // Set target
  const setRes = await request(s.app)
    .put(targetUrl)
    .send({ target: { lower: '40', upper: '48.5', unit: 'g' }, context_epoch: authority.context_epoch });
  expect(setRes.status).toBe(200);
  expect(setRes.body).toEqual({
    target: { lower: '40', upper: '48.5', unit: 'g' },
    preferred_unit: 'g',
    context_epoch: authority.context_epoch
  });

  // Clear target
  const clearRes = await request(s.app)
    .put(targetUrl)
    .send({ target: null, context_epoch: authority.context_epoch });
  expect(clearRes.status).toBe(200);
  expect(clearRes.body).toEqual({
    target: null,
    preferred_unit: 'g',
    context_epoch: authority.context_epoch
  });

  // Stale epoch -> 409
  const epochRes = await request(s.app)
    .put(targetUrl)
    .send({ target: null, context_epoch: 'stale'.padEnd(64, '0') });
  expect(epochRes.status).toBe(409);
  expect(epochRes.body).toEqual({
    code: 'WEIGHT_EPOCH_CONFLICT',
    error: 'WEIGHT_EPOCH_CONFLICT',
    retryable: true
  });

  // Archived resident -> 409
  const archivedUrl = targetUrl.replace('resident_id=resident', 'resident_id=archived');
  const archivedRes = await request(s.app)
    .put(archivedUrl)
    .send({ target: { lower: '10', upper: '20', unit: 'g' }, context_epoch: authority.context_epoch });
  expect(archivedRes.status).toBe(409);
  expect(archivedRes.body).toEqual({
    code: 'WEIGHT_TARGET_ARCHIVED',
    error: 'WEIGHT_TARGET_ARCHIVED',
    retryable: true
  });

  // Invalid body -> 400
  const invalidRes = await request(s.app)
    .put(targetUrl)
    .send({ target: { lower: '50', upper: '40', unit: 'g' }, context_epoch: authority.context_epoch });
  expect(invalidRes.status).toBe(400);
  expect(invalidRes.body).toEqual({
    code: 'WEIGHT_INVALID_TARGET',
    error: 'WEIGHT_INVALID_TARGET',
    retryable: false
  });

  // Unknown resident -> 404
  const unknownUrl = targetUrl.replace('resident_id=resident', 'resident_id=unknown');
  const unknownRes = await request(s.app)
    .put(unknownUrl)
    .send({ target: null, context_epoch: authority.context_epoch });
  expect(unknownRes.status).toBe(404);
  expect(unknownRes.body.code).toBe('WEIGHT_RESIDENT_NOT_FOUND');

  // Unauthorized user -> 403
  s.user.disabled = true;
  const forbiddenRes = await request(s.app)
    .put(targetUrl)
    .send({ target: null, context_epoch: authority.context_epoch });
  expect(forbiddenRes.status).toBe(403);
  expect(forbiddenRes.body.code).toBe('WEIGHT_FORBIDDEN');
  s.user.disabled = false;

  // Demo scope support
  s.p.demo = true;
  s.p.workspaceRoot = path.dirname(s.p.notesDir);
  s.p.workspaceGeneration = 'generation';
  const demoRes = await request(s.app)
    .put(targetUrl)
    .send({ target: { lower: '1', upper: '2', unit: 'lb' }, context_epoch: authority.context_epoch });
  expect(demoRes.status).toBe(200);
  expect(demoRes.body.target).toEqual({ lower: '1', upper: '2', unit: 'lb' });
});
