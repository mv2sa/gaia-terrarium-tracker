'use strict';
const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');
const request = require('supertest');
const { createBaselineRouter } = require('../routes/baseline');
const { contextEpoch } = require('../lib/occupancy-authority');
const { createTerrariumsRouter } = require('../routes/terrariums');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ev-01a2-routes-'));
const tPaths = { terrariumId: 'ev-01a2', notesDir: root,
  observationsDir: path.join(root, 'observations'), baselineJsonFile: path.join(root, 'enclosure_baseline.json') };
function client(router) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.tPaths = tPaths; next(); });
  app.use(router);
  return request(app);
}
function baselineDeps(baselineService = {}, nullable = false) {
  const normalizeBaselineResidents = value => value;
  const canonicalizeBaselineSchedules = value => value;
  const service = typeof baselineService.prepareLegacyBaselineMutation === 'function'
    ? baselineService
    : { ...baselineService, prepareLegacyBaselineMutation: (current, submitted, canonicalize) =>
        normalizeBaselineResidents(canonicalize({ ...(current || {}), ...submitted }), { enforceActiveLimit: true }) };
  return { fs, normalizeBaselineResidents: value => value, normalizeBaselineEnclosure: value => value,
    canonicalizeBaselineSchedules, emptyBaseline: () => ({}), sanitizeEnvironmentTargets: value => value,
    writeBaselineFiles: jest.fn(), attachEnclosureChangeLog: value => value, syncRegistryPrimaryResident: jest.fn(),
    logger: { log: jest.fn(), error: jest.fn() }, baselineService: service, capabilities: { nullable_wire_contract: nullable },
    withBaselineMutationLock: jest.fn(async (_lock, fn) => fn()) };
}
beforeEach(() => fs.rmSync(root, { recursive: true, force: true }));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

test('nullable baseline save publishes active and residentless authority envelopes and aliases', async () => {
  const baseline = { residents: [{ id: 'r', name: 'R' }], primary_resident_id: 'r' };
  const baselineService = {
    authorityRead: jest.fn(() => ({ outcome: 'active', data: baseline })),
    mergeAuthority: jest.fn((_paths, _fs, data) => ({ authority: { ...baseline, ...data }, envelope: { outcome: 'active', data: { ...baseline, ...data } } }))
  };
  const deps = baselineDeps(baselineService, true);
  const app = client(createBaselineRouter(deps));
  expect((await app.get('/api/baseline')).body).toMatchObject({ outcome: 'active' });
  expect((await app.post('/api/baseline').set('X-Baseline-Revision', contextEpoch(baseline)).send({ resident: { id: 'r', name: 'Updated' } })).status).toBe(200);
  expect(deps.writeBaselineFiles).toHaveBeenCalledWith(tPaths, expect.any(Object), { lockHeld: true, authority: true });
  baselineService.mergeAuthority.mockReturnValueOnce({ authority: { primary_resident_id: null, residents: [] }, envelope: { outcome: 'not_applicable', data: {} } });
  expect((await app.post('/api/baseline').set('X-Baseline-Revision', contextEpoch(baseline)).send({ environment_targets: {} })).status).toBe(200);
  expect(deps.syncRegistryPrimaryResident).toHaveBeenLastCalledWith(tPaths, null);
});

test('legacy baseline save preserves provenance only for unchanged resident photos', async () => {
  fs.mkdirSync(root, { recursive: true });
  const previous = { resident: { id: 'r', name: 'Old' }, residents: [{
    id: 'r', name: 'Old', photo: 'profile.jpg', reference_photos: { side: 'side.jpg' },
    reference_photo_scores: {
      profile: { overall: 80, generation_source: 'oracle', oracle_provider: 'provider', safety_outcome: 'pass' },
      side: { overall: 70, generation_source: 'oracle', oracle_provider: 'provider', safety_outcome: 'pass' }
    }
  }] };
  fs.writeFileSync(tPaths.baselineJsonFile, JSON.stringify(previous));
  const saved = { resident: { id: 'r', name: 'New' }, residents: [{
    id: 'r', name: 'New', photo: 'profile.jpg', reference_photos: { side: 'replaced-side.jpg' },
    reference_photo_scores: {
      profile: { overall: 81, generation_source: 'client', oracle_provider: 'forged', safety_outcome: 'bad', cached: true },
      side: { overall: 71, generation_source: 'client', oracle_provider: 'forged' }
    }
  }] };
  const response = await client(createBaselineRouter(baselineDeps())).post('/api/baseline').set('X-Baseline-Revision', contextEpoch(previous)).send(saved);
  expect(response.status).toBe(200);
  expect(response.body.baseline.residents[0].reference_photo_scores.profile)
    .toMatchObject({ overall: 81, generation_source: 'oracle', oracle_provider: 'provider', safety_outcome: 'pass' });
  expect(response.body.baseline.residents[0].reference_photo_scores.side).toEqual({ overall: 71 });
});

test('baseline read and save retain typed authority failures', async () => {
  const service = { authorityRead: jest.fn(), mergeAuthority: jest.fn() };
  const app = client(createBaselineRouter(baselineDeps(service, true)));
  for (const code of ['RESIDENT_CONTEXT_AMBIGUOUS', 'RESIDENT_CONTEXT_UNAVAILABLE']) {
    service.authorityRead.mockImplementationOnce(() => { throw Object.assign(new Error('authority'), { code, reason: 'offline' }); });
    expect((await app.get('/api/baseline')).body).toMatchObject({ code, data: null });
  }
  for (const [code, status] of [['BASELINE_TOPOLOGY_CONFLICT', 409], ['RESIDENT_CONTEXT_AMBIGUOUS', 503], ['RESIDENT_CONTEXT_UNAVAILABLE', 503]]) {
    service.mergeAuthority.mockImplementationOnce(() => { throw Object.assign(new Error('authority'), { code, reason: 'offline' }); });
    expect((await app.post('/api/baseline').set('X-Baseline-Revision', 'a'.repeat(64)).send({ environment_targets: {} })).status).toBe(status);
  }
});

test('enabled baseline save awaits repair fence inside the mutation lock', async () => {
  const events = [];
  const baseline = { residents: [], primary_resident_id: null };
  const deps = baselineDeps({
    assertRepairClear: async () => { events.push('repair-clear'); },
    mergeAuthority: () => { events.push('merge'); return { authority: baseline, envelope: { outcome: 'not_applicable', data: baseline } }; }
  }, true);
  deps.withBaselineMutationLock = async (_lock, fn) => { events.push('lock-enter'); await fn(); events.push('lock-exit'); };
  expect((await client(createBaselineRouter(deps)).post('/api/baseline').set('X-Baseline-Revision', contextEpoch(baseline)).send({ bioactive: false })).status).toBe(200);
  expect(events).toEqual(['lock-enter', 'repair-clear', 'merge', 'lock-exit']);
});

test.each([['LIFECYCLE_REPAIR_PENDING', 409, true], ['LIFECYCLE_LOCK_BUSY', 409, true],
  ['LIFECYCLE_DURABLE_STATE_CORRUPT', 503, undefined], ['LIFECYCLE_AUTHORITY_UNAVAILABLE', 503, undefined]])(
  'baseline repair failure %s maps to %s', async (code, status, retryable) => {
    const deps = baselineDeps({ assertRepairClear: async () => { throw Object.assign(new Error(code), { code }); } }, true);
    const response = await client(createBaselineRouter(deps)).post('/api/baseline').set('X-Baseline-Revision', 'a'.repeat(64)).send({ bioactive: false });
    expect(response.status).toBe(status);
    expect(response.body.code).toBe(code);
    expect(response.body.retryable).toBe(retryable);
  });

test('terrarium Express handlers preserve successful async results, session forwarding and error handoff', async () => {
  const service = { registryPayload: jest.fn(session => ({ body: { session } })),
    createTerrarium: jest.fn(async () => ({ status: 201, body: { created: 'x' } })),
    updateTerrarium: jest.fn(async () => ({ body: { updated: true } })),
    deleteTerrarium: jest.fn(async () => ({ body: { removed: true } })) };
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.auth = { session: { id: 'session-1' } }; next(); });
  app.use(createTerrariumsRouter({ service }));
  app.use((err, _req, res, _next) => res.status(599).json({ message: err.message }));
  expect((await request(app).get('/api/terrariums')).body).toEqual({ session: 'session-1' });
  expect(service.registryPayload).toHaveBeenCalledWith('session-1');
  expect((await request(app).post('/api/terrariums').send({})).status).toBe(201);
  expect((await request(app).patch('/api/terrariums/x').send({})).body.updated).toBe(true);
  expect((await request(app).delete('/api/terrariums/x').send({})).body.removed).toBe(true);
  for (const [method, route, fn] of [['post', '/api/terrariums', 'createTerrarium'], ['patch', '/api/terrariums/x', 'updateTerrarium'], ['delete', '/api/terrariums/x', 'deleteTerrarium']]) {
    service[fn].mockRejectedValueOnce(new Error('failed'));
    expect((await request(app)[method](route).send({})).status).toBe(599);
  }
});
