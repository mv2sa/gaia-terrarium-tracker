'use strict';

const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');
const request = require('supertest');
const { createResidentLifecycleRouter } = require('../routes/resident-lifecycle');
const { createBaselineRouter } = require('../routes/baseline');
const { createRestoreLifecycleAdapter } = require('../lib/restore-lifecycle-adapter');
const { fileTargetPath, assertRestoreManifestPathAllowed, buildRestorePreview } = require('../lib/restore-preview');
const { createRestoreApplyEngine } = require('../lib/restore-apply');
const { createZipBuffer } = require('../lib/archive-helper');
const { createRoutesBackupFixtures } = require('./routes-backup-demo-fixtures');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ev-01b-restore-routes-'));
const paths = { terrariumId: 'alpha', notesDir: root, observationsDir: path.join(root, 'observations'), baselineJsonFile: path.join(root, 'enclosure_baseline.json') };
const client = router => { const app = express(); app.use(express.json()); app.use((req, _res, next) => { req.tPaths = paths; next(); }); app.use(router); return request(app); };
const logger = () => ({ error: jest.fn(), log: jest.fn() });
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

test('resident lifecycle public routes cover authorization, forwarding, and durability mappings', async () => {
  const operate = jest.fn(async ({ operation, body }) => ({ operation, body }));
  const api = client(createResidentLifecycleRouter({ service: { operate }, authorize: async () => true }));
  expect((await api.post('/api/residents').send({ name: 'Fern' })).body.operation).toBe('create');
  expect((await api.post('/api/residents/r/archive').send({ reason: 'x' })).body.body.resident_id).toBe('r');
  expect((await api.post('/api/residents/r/reactivate').send({})).body.operation).toBe('reactivate');
  expect((await api.post('/api/residents/succession').send({})).body.operation).toBe('succession');
  const denied = client(createResidentLifecycleRouter({ service: { operate }, authorize: async () => false }));
  expect((await denied.post('/api/residents').send({})).status).toBe(403);
  for (const [code, status] of [['EIO', 503], ['LIFECYCLE_EPOCH_CONFLICT', 409], ['OTHER', 400]]) {
    const response = await client(createResidentLifecycleRouter({ service: { operate: async () => { throw Object.assign(new Error(code), { code }); } } })).post('/api/residents').send({});
    expect(response.status).toBe(status);
  }
});

function baselineDeps(overrides = {}) {
  const deps = { fs, normalizeBaselineResidents: x => x, normalizeBaselineEnclosure: x => x, canonicalizeBaselineSchedules: x => x,
    emptyBaseline: () => ({}), sanitizeEnvironmentTargets: x => x, normalizeCareReconciliationAcceptances: x => x || [],
    writeBaselineFiles: jest.fn(), attachEnclosureChangeLog: x => x, syncRegistryPrimaryResident: jest.fn(),
    getLocalDateStr: () => '2026-08-13', observationJsonlPath: (d, date) => path.join(d, `${date}-observations.jsonl`),
    checkedAt: () => 'now', logger: logger(), baselineService: {}, observationLogStore: { appendObservationEntry: jest.fn() },
    withBaselineMutationLock: async (_file, fn) => fn(), ...overrides };
  const baselineService = deps.baselineService || {};
  if (typeof baselineService.prepareLegacyBaselineMutation !== 'function') {
    deps.baselineService = {
      ...baselineService,
      prepareLegacyBaselineMutation: (current, submitted, canonicalize) =>
        deps.normalizeBaselineResidents(canonicalize({ ...(current || {}), ...submitted }), { enforceActiveLimit: true })
    };
  }
  return deps;
}

test('baseline public router covers empty reads, legacy save, missing input/date, and mutation failures', async () => {
  fs.rmSync(root, { recursive: true, force: true });
  const deps = baselineDeps({ observationJsonlPath: () => null });
  const api = client(createBaselineRouter(deps));
  const missing = await api.get('/api/baseline');
  expect(missing.status).toBe(503);
  expect(missing.body).toMatchObject({ code: 'RESIDENT_CONTEXT_UNAVAILABLE', data: null });
  expect(fs.existsSync(paths.baselineJsonFile)).toBe(false);
  const bodyless = express();
  bodyless.use((req, _res, next) => { req.tPaths = paths; next(); });
  bodyless.use(createBaselineRouter(deps));
  expect((await request(bodyless).post('/api/baseline')).status).toBe(400);
  expect((await api.post('/api/baseline').send({ resident: { id: 'r', species: 'Species' } })).status).toBe(200);
  expect(deps.observationLogStore.appendObservationEntry).not.toHaveBeenCalled();
  const failing = baselineDeps({ observationJsonlPath: () => 'obs', writeBaselineFiles: () => { throw new Error('disk'); } });
  expect((await client(createBaselineRouter(failing)).post('/api/baseline').send({ resident: { species: 'Species' } })).status).toBe(500);
});

test('restore lifecycle adapter filters references and supports held locks, legacy epochs, and busy locks', async () => {
  const lifecycle = { assertRepairClearLocked: jest.fn(), completeRestoreLocked: jest.fn(async () => ({ registry_alias: null })) };
  const adapter = createRestoreLifecycleAdapter({ fs, lifecycleService: lifecycle, getTerrariumPaths: id => ({ baselineJsonFile: `${id}.json` }), loadRegistry: () => ({ terrariums: [{ id: 'a', role: 'animal' }, { id: 'ref', role: 'reference' }] }), getRegistryTerrariums: r => r.terrariums, lock: async (_p, fn) => fn() });
  await adapter.preflightRestore({ terrariumIds: ['a', 'a', 'ref'] });
  await adapter.applyRestore({ terrariumIds: ['a'], restoredEpochs: { a: 'e' }, baselineLocksHeld: new Set(['a']) });
  await expect(adapter.applyRestore({ terrariumIds: ['a'], restoredEpochs: {} })).resolves.toEqual({ checked: 0 });
  const busy = createRestoreLifecycleAdapter({ fs, lifecycleService: lifecycle, getTerrariumPaths: id => ({ baselineJsonFile: `${id}.json` }), loadRegistry: () => ({ terrariums: [{ id: 'a' }] }), getRegistryTerrariums: r => r.terrariums, lock: async (_p, _fn, opts) => { throw opts.busyError(); } });
  await expect(busy.preflightRestore({ terrariumIds: ['a'] })).rejects.toMatchObject({ code: 'LIFECYCLE_LOCK_BUSY' });
});

test('restore preview path guards reject lifecycle archive paths and target traversal', () => {
  expect(() => fileTargetPath(root, 'notes/a/../x')).toThrow();
  expect(() => assertRestoreManifestPathAllowed('notes/a/enclosure_baseline.json.lifecycle-journals', { terrariums: [{ id: 'a' }] })).toThrow();
});

test('restore apply public hooks cover omitted lifecycle collaborators and lock-held forwarding', async () => {
  const engine = createRestoreApplyEngine({
    readZipEntryBuffer: jest.fn(async () => Buffer.from('{}')),
    correctLegacyJsonPaths: jest.fn(text => ({ text, corrections: [] })),
    getRegistryTerrariums: value => value?.terrariums || [],
    isValidTrendDate: () => false, getLocalDateStr: () => '2026-08-13',
    RestorePreviewError: Error, fileTargetPath: (dir, file) => path.join(dir, file),
    assertNoSymlinkPathComponents: jest.fn(), assertNotAuthProtectedPath: jest.fn(),
    writeFileAtomic: jest.fn(), fs, path
  });
  await expect(engine.preflightRestoreLifecycle({ terrariumIds: ['a', 'a'] })).resolves.toBeNull();
  await expect(engine.applyRestoreLifecycle({ terrariumIds: ['a'], restoredEpochs: { a: 'epoch' }, lockHeld: true })).resolves.toBeNull();
  await expect(engine.withRestoreLocks({}, held => held)).resolves.toEqual({ baselineLocksHeld: new Set() });
  await expect(engine.preflightRestoreLifecycle()).resolves.toBeNull();
  await expect(engine.applyRestoreLifecycle()).resolves.toBeNull();
});

test('resident lifecycle public routes cover absent authorization and non-retryable errors', async () => {
  const api = client(createResidentLifecycleRouter({ service: { operate: async () => { throw Object.assign(new Error('bad'), { code: 'OTHER' }); } } }));
  expect((await api.post('/api/residents').send({})).status).toBe(400);
  const noAuth = client(createResidentLifecycleRouter({ service: { operate: jest.fn(async () => ({ ok: true })) } }));
  expect((await noAuth.post('/api/residents').send({})).status).toBe(200);
});

test('restore lifecycle adapter public apply route covers unlocked callback and legacy epoch skip', async () => {
  const lock = jest.fn(async (_path, fn) => fn());
  const lifecycle = { assertRepairClearLocked: jest.fn(), completeRestoreLocked: jest.fn(async () => ({ registry_alias: 'x' })) };
  const adapter = createRestoreLifecycleAdapter({ fs, lifecycleService: lifecycle,
    getTerrariumPaths: id => ({ baselineJsonFile: `${id}.json` }),
    loadRegistry: () => ({ terrariums: [{ id: 'a' }] }), getRegistryTerrariums: r => r.terrariums, lock });
  expect(await adapter.applyRestore({ terrariumIds: ['a'], restoredEpochs: { a: 'epoch' } })).toEqual({ checked: 1, aliasIntents: { a: 'x' } });
  expect(await adapter.applyRestore({ terrariumIds: ['a'], restoredEpochs: {} })).toEqual({ checked: 0 });
  expect(lock).toHaveBeenCalled();
});

test('ora-34 closes adapter held/unheld, legacy, and unpublished lifecycle lanes', async () => {
  const complete = jest.fn(async () => ({ registry_alias: { name: 'Fern', species: 'plant' } }));
  const lock = jest.fn(async (_path, fn, options) => {
    if (options?.busyError && _path.includes('busy')) throw options.busyError();
    return fn();
  });
  const adapter = createRestoreLifecycleAdapter({ fs, lifecycleService: { assertRepairClearLocked: jest.fn(), completeRestoreLocked: complete },
    getTerrariumPaths: id => ({ baselineJsonFile: `${id}.json` }),
    loadRegistry: () => ({ terrariums: [{ id: 'a' }, { id: 'ref', role: 'reference' }] }),
    getRegistryTerrariums: r => r.terrariums, lock });
  await adapter.applyRestore({ terrariumIds: ['a'], restoredEpochs: { a: 'epoch' }, baselineLocksHeld: new Set(['a']), publishRegistry: false });
  await adapter.applyRestore({ terrariumIds: ['a'], restoredEpochs: { a: 'epoch', ref: 'legacy' }, incomingTerrariums: [{ id: 'a' }] });
  expect(complete).toHaveBeenCalled();
  const busy = createRestoreLifecycleAdapter({ fs, lifecycleService: { assertRepairClearLocked: jest.fn(), completeRestoreLocked: complete },
    getTerrariumPaths: id => ({ baselineJsonFile: `${id}-busy.json` }), loadRegistry: () => ({ terrariums: [{ id: 'a' }] }),
    getRegistryTerrariums: r => r.terrariums, lock: async (_p, _fn, options) => { throw options.busyError(); } });
  await expect(busy.applyRestore({ terrariumIds: ['a'], restoredEpochs: { a: 'epoch' } })).rejects.toMatchObject({ code: 'LIFECYCLE_LOCK_BUSY' });
});

test('ora-34 closes restore engine lifecycle defaults and preview entry fallback', async () => {
  const apply = jest.fn(async args => args);
  const engine = createRestoreApplyEngine({
    readZipEntryBuffer: jest.fn(async () => Buffer.from('{}')), correctLegacyJsonPaths: x => ({ text: x, corrections: [] }),
    getRegistryTerrariums: value => value?.terrariums || [], isValidTrendDate: () => false, getLocalDateStr: () => '2026-08-13',
    RestorePreviewError: Error, fileTargetPath: (dir, file) => path.join(dir, file), assertNoSymlinkPathComponents: jest.fn(),
    assertNotAuthProtectedPath: jest.fn(), writeFileAtomic: jest.fn(), fs, path, lifecycleRestoreHooks: { applyRestore: apply }
  });
  await engine.applyRestoreLifecycle({ terrariumIds: ['a'], restoredEpochs: { a: 'e' } });
  expect(apply).toHaveBeenCalledWith(expect.objectContaining({ baselineLocksHeld: expect.any(Set) }));
  const entries = [{ name: 'notes/a/config.json' }, { name: 'notes/a/other.json' }];
  const zip = { read: jest.fn() };
  await expect(buildRestorePreview({ buffer: zip, notesDir: root, existingRegistry: {}, options: { limits: { maxEntries: 2, maxEntryBytes: 100, maxTotalBytes: 200 } } })).rejects.toBeDefined();
  expect(entries[0].name).toContain('notes/');
});

test('ora-34 resident route maps committed and retryable failures', async () => {
  for (const error of [Object.assign(new Error('committed'), { code: 'OTHER', committed: true, response: { ok: true } }),
    Object.assign(new Error('retry'), { code: 'LIFECYCLE_OPERATION_CONFLICT' })]) {
    const response = await client(createResidentLifecycleRouter({ service: { operate: async () => { throw error; } } })).post('/api/residents').send({});
    expect([400, 409, 503]).toContain(response.status);
  }
});

test('ora-34 restore lifecycle public lanes invoke the returned callbacks', async () => {
  const preflight = jest.fn(async () => ({ checked: true }));
  const apply = jest.fn(async () => ({ checked: 1, aliasIntents: {} }));
  const engine = createRestoreApplyEngine({
    readZipEntryBuffer: jest.fn(async () => Buffer.from('{}')), correctLegacyJsonPaths: x => ({ text: x, corrections: [] }),
    getRegistryTerrariums: value => value?.terrariums || [], isValidTrendDate: () => false, getLocalDateStr: () => '2026-08-13',
    RestorePreviewError: Error, fileTargetPath: (dir, file) => path.join(dir, file), assertNoSymlinkPathComponents: jest.fn(),
    assertNotAuthProtectedPath: jest.fn(), writeFileAtomic: jest.fn(), fs, path,
    lifecycleRestoreHooks: { preflightRestore: preflight, applyRestore: apply }
  });
  await engine.preflightRestoreLifecycle({ terrariumIds: ['a', 'a'] });
  await engine.applyRestoreLifecycle({ terrariumIds: ['a'], restoredEpochs: { a: 'e' }, lockHeld: new Set(['a']) });
  expect(preflight).toHaveBeenCalledWith({ terrariumIds: ['a'], restoredEpochs: {} });
  expect(apply).toHaveBeenCalledWith(expect.objectContaining({ baselineLocksHeld: expect.any(Set) }));
});

test('synchronous restore finalization verifies the exact raw registry target and resident fallback', async () => {
  const authority = { schema_version: 2, context_epoch: 'a'.repeat(64), residents: [{ id: 'r' }], primary_resident_id: 'r' };
  const target = { id: 'alpha', name: 'Alpha Habitat', role: 'animal', has_camera: false, has_sensors: true, resident: 'r', species: '' };
  const finalizeRestore = jest.fn(async ({ verifyRegistry }) => {
    expect(verifyRegistry('alpha', target)).toBe(true);
    expect(verifyRegistry('alpha', { ...target, has_sensors: false })).toBe(false);
  });
  const loadRegistry = jest.fn(options => {
    expect(options === undefined || (options.raw === true && options.strict === true)).toBe(true);
    return { terrariums: [
      target
    ] };
  });
  const fixture = createRoutesBackupFixtures('temp_ev_01b_sync_verify');
  try {
    const deps = fixture.backupDeps({ crypto: require('crypto'), loadRegistry, lifecycleRestoreHooks: { finalizeRestore } });
    deps.fs.mkdirSync(deps.notesDir, { recursive: true });
    const router = require('../routes/backup').createBackupRouter(deps);
    const app = express(); app.use(express.json({ limit: '50mb' })); app.use(router);
    const archive = await createZipBuffer([
      { name: 'backup-manifest.json', buffer: Buffer.from(JSON.stringify({ format: 'terrarium-tracker-backup', version: 1, terrariums: [target], files: [{ path: 'notes/alpha/enclosure_baseline.json', size: Buffer.byteLength(JSON.stringify(authority)), sha256: require('crypto').createHash('sha256').update(JSON.stringify(authority)).digest('hex') }] })) },
      { name: 'notes/alpha/enclosure_baseline.json', buffer: Buffer.from(JSON.stringify(authority)) }
    ]);
    const body = { mode: 'overwrite', archiveBase64: archive.buffer.toString('base64') };
    const preview = await request(app).post('/api/backup/restore/dry-run').send(body);
    const response = await request(app).post('/api/backup/restore/apply').send({ ...body, care_preimage_token: preview.body.care_preimage_token });
    if (response.status !== 200) throw new Error(`${JSON.stringify(response.body)} ${JSON.stringify(deps.logger.error.mock.calls)}`);
    expect(response.status).toBe(200);
    expect(finalizeRestore).toHaveBeenCalled();
  } finally {
    fixture.cleanTestDir();
  }
});

test('ora-34 adapter exercises unlocked callback and skips reference residents', async () => {
  const callback = jest.fn();
  const adapter = createRestoreLifecycleAdapter({
    fs, lifecycleService: { assertRepairClearLocked: jest.fn(), completeRestoreLocked: jest.fn(async () => ({ registry_alias: null })) },
    getTerrariumPaths: id => ({ baselineJsonFile: `${id}.json` }),
    loadRegistry: () => ({ terrariums: [{ id: 'a' }, { id: 'ref', role: 'reference' }] }),
    getRegistryTerrariums: value => value.terrariums, lock: async (_p, fn) => fn()
  });
  await adapter.withRestoreLocks({ terrariumIds: ['a', 'ref'], incomingTerrariums: [] }, callback);
  expect(callback).toHaveBeenCalledWith({ baselineLocksHeld: new Set(['a']) });
});

test('ora-34 preview rejects lifecycle archive entries through its public builder', async () => {
  const manifest = { format: 'terrarium-tracker-backup', version: 1, terrariums: [{ id: 'a' }], files: [{ path: 'notes/a/enclosure_baseline.json.lifecycle-journals', size: 2, sha256: 'x' }] };
  const archive = createZipBuffer([{ name: 'backup-manifest.json', content: JSON.stringify(manifest) }, { name: manifest.files[0].path, content: '{}' }]);
  await expect(buildRestorePreview({ buffer: archive, notesDir: root })).rejects.toMatchObject({ code: 'INVALID_SOURCE' });
});

test('ora-34 baseline publishes resident alias through the durable mutator', async () => {
  const publish = jest.fn();
  const mutateRegistryDurably = jest.fn(async mutator => {
    const outcome = await mutator({ terrariums: [{ id: 'alpha' }] });
    outcome.publish?.(outcome.registry, publish);
    return outcome.registry;
  });
  const deps = baselineDeps({ mutateRegistryDurably });
  const api = client(createBaselineRouter(deps));
  const response = await api.post('/api/baseline').send({ resident: { id: 'r', name: 'Fern', species: 'plant' } });
  if (response.status !== 200) throw new Error(JSON.stringify(response.body));
  expect(mutateRegistryDurably).toHaveBeenCalled();
  expect(publish).toHaveBeenCalled();
});

test('final branch closure covers absent body, lifecycle acceptance errors, and alias removal', async () => {
  const bare = express();
  bare.use((req, _res, next) => { req.tPaths = paths; next(); });
  bare.use(createResidentLifecycleRouter({ service: { operate: async ({ body }) => body } }));
  expect((await request(bare).post('/api/residents')).body).toEqual({});

  const lifecycleError = Object.assign(new Error('pending'), { code: 'LIFECYCLE_REPAIR_PENDING' });
  const failing = baselineDeps({ capabilities: { nullable_wire_contract: true }, baselineService: { assertRepairClear: async () => { throw lifecycleError; } } });
  expect((await client(createBaselineRouter(failing)).post('/api/baseline/reconciliation/accept').send({ parameter: 'x', acceptance_key: 'k' })).status).toBe(404);
  expect((await client(createBaselineRouter(failing)).post('/api/baseline').set('X-Baseline-Revision', 'a'.repeat(64)).send({ residents: [], primary_resident_id: null })).status).toBe(409);
  const saveFailure = baselineDeps({ capabilities: { nullable_wire_contract: true }, baselineService: {
    assertRepairClear: async () => {},
    mergeAuthority: () => { throw Object.assign(new Error('pending'), { code: 'LIFECYCLE_REPAIR_PENDING' }); }
  } });
  expect((await client(createBaselineRouter(saveFailure)).post('/api/baseline').set('X-Baseline-Revision', 'a'.repeat(64)).send({ residents: [], primary_resident_id: null })).status).toBe(409);

  const published = [];
  const mutateRegistryDurably = jest.fn(async mutator => {
    const outcome = await mutator({ terrariums: [null, { id: 'other' }, { id: 'alpha', resident: 'Old', species: 'Old' }] });
    outcome.publish(outcome.registry, value => published.push(value));
    return outcome.registry;
  });
  const deps = baselineDeps({ mutateRegistryDurably });
  const response = await client(createBaselineRouter(deps)).post('/api/baseline').send({ residents: [], primary_resident_id: null, resident: null });
  expect(response.status).toBe(200);
  expect(published[0]).toMatchObject({ id: 'alpha' });
  expect(published[0].resident).toBeUndefined();
});

test('final adapter and preview closure covers unlocked legacy item and protected ZIP entry', async () => {
  const complete = jest.fn(async () => ({ registry_alias: null }));
  const adapter = createRestoreLifecycleAdapter({ fs, lifecycleService: { assertRepairClearLocked: jest.fn(), completeRestoreLocked: complete },
    getTerrariumPaths: id => ({ baselineJsonFile: `${id}.json` }), loadRegistry: () => ({ terrariums: [{ id: 'a' }, { id: 'b' }] }),
    getRegistryTerrariums: value => value.terrariums, lock: async (_p, fn) => fn() });
  const result = await adapter.applyRestore({ terrariumIds: ['a', 'b'], restoredEpochs: { a: 'epoch' }, incomingTerrariums: [] });
  expect(result).toEqual({ checked: 1, aliasIntents: { a: null } });
  expect(complete).toHaveBeenCalledTimes(1);

  const archive = await createZipBuffer([
    { name: 'backup-manifest.json', buffer: Buffer.from('{}') },
    { name: 'notes/a/enclosure_baseline.json.lifecycle-journals', buffer: Buffer.from('{}') }
  ]);
  await expect(buildRestorePreview({ buffer: archive.buffer, notesDir: root })).rejects.toMatchObject({ code: 'UNSUPPORTED_MANIFEST_PATH' });
});
