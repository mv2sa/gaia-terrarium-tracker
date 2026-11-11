'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createBaselineService } = require('../lib/services/baseline');
const { createRegistryService } = require('../lib/services/registry');
const { createResidentsService } = require('../lib/services/residents');
const { createTerrariumsService } = require('../lib/services/terrariums');
const { createEvergreenRollbackGuard } = require('../lib/evergreen-rollback-guard');
const { evergreenCutover } = require('../lib/evergreen-cutover');
const { contextEpoch } = require('../lib/occupancy-authority');
const { withFileMutationLock, withFileMutationLockSync } = require('../lib/fs-mutation-lock');
const { createResidentsTestEnv } = require('./helpers/uploads-residents-test-helpers');
const residentsEnv = createResidentsTestEnv('ev-01a2');

test('production runtime constants remain default-on while Jest legacy harness opts out', () => {
  const { createRuntimeConstants } = require('../lib/server-wiring/runtime-constants');
  expect(createRuntimeConstants({ rootDir: path.resolve(__dirname, '..'), env: { NOTES_DIR: '/fake/notes' } }).EVERGREEN_CUTOVER.enabled).toBe(true);
  expect(process.env.EVERGREEN_CUTOVER).toBe('0');
});

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ev-01a2-coverage-'));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

function authority() {
  const value = {
    schema_version: 1, primary_resident_id: 'r1',
    resident: { id: 'r1', name: 'R1', species: 'Species', active: true },
    residents: [{ id: 'r1', name: 'R1', species: 'Species', active: true }],
    periods: [{ resident_id: 'r1', start_at: '2026-01-01T00:00:00.000Z', end_at: null, primary: true }],
    installation_timezone: 'UTC', provenance: { source: 'test' }
  };
  value.context_epoch = contextEpoch(value);
  return value;
}

function baselineDeps(overrides = {}) {
  return {
    fs, getTerrariumPaths: id => ({ terrariumId: id, terrarium: { id, name: 'Tank' }, baselineJsonFile: path.join(root, id, 'enclosure_baseline.json'), baselineFile: path.join(root, id, 'enclosure_baseline.txt') }),
    defaultGeneralInstructions: '', normalizeBaselineResidents: x => x,
    normalizeBaselineEnclosure: x => x || {}, normalizeCareProfile: x => ({ id: x.id || 'p', ...x }),
    normalizeCareReconciliationAcceptances: x => Array.isArray(x) ? x : [], pruneCareReconciliationAcceptances: x => x,
    buildCareReconciliation: () => null, careProfileForSpecies: () => null, slugifyResidentId: x => x,
    sanitizeEnvironmentTargets: x => x, formatDisplayRangeForParameter: () => '', formatScheduleEntry: () => '', cameraLocationLabel: x => x,
    persistBaseline: jest.fn(), ...overrides
  };
}

test('baseline authority reads, merges, and rejects topology conflicts', () => {
  const file = path.join(root, 'r1', 'enclosure_baseline.json'); fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(authority()));
  const service = createBaselineService(baselineDeps({ now: () => new Date('2026-08-01T00:00:00Z') }));
  expect(service.readAuthority({ baselineJsonFile: file }, fs).primary_resident_id).toBe('r1');
  expect(service.authorityRead({ baselineJsonFile: file }, fs).context.resident_id).toBe('r1');
  expect(service.mergeAuthority({ baselineJsonFile: file }, fs, { resident: { name: 'Updated' }, enclosure: { door: 'front' } }).authority.residents[0].name).toBe('Updated');
  expect(() => service.mergeAuthority({ baselineJsonFile: file }, fs, { primary_resident_id: null })).toThrow(expect.objectContaining({ code: 'BASELINE_TOPOLOGY_CONFLICT' }));
  expect(() => service.readAuthority({ baselineJsonFile: path.join(root, 'missing') }, fs)).toThrow(expect.objectContaining({ code: 'RESIDENT_CONTEXT_UNAVAILABLE' }));
  const defaults = createBaselineService(baselineDeps());
  expect(defaults.residentContextEnabled).toBe(false);
  expect(() => defaults.authorityRead({ baselineJsonFile: file }, fs)).not.toThrow();
  expect(defaults.mergeAuthority({ baselineJsonFile: file }, fs, { residents: [{ id: 'r1', name: 'Changed', active: true }] }).authority.residents[0].name).toBe('Changed');
  expect(() => defaults.mergeAuthority({ baselineJsonFile: file }, fs, { residents: [{ id: 'other', active: true }] })).toThrow(expect.objectContaining({ code: 'BASELINE_TOPOLOGY_CONFLICT' }));
  const unavailable = { ...authority(), periods: [{ resident_id: 'r1', start_at: '2026-01-01T00:00:00.000Z', end_at: '2026-02-01T00:00:00.000Z', primary: true }] };
  unavailable.context_epoch = contextEpoch(unavailable); fs.writeFileSync(file, JSON.stringify(unavailable));
  expect(() => service.authorityRead({ baselineJsonFile: file }, fs)).toThrow(expect.objectContaining({ code: 'RESIDENT_CONTEXT_UNAVAILABLE' }));

  const ambiguous = authority();
  ambiguous.residents.push({ id: 'r2', active: true });
  ambiguous.periods.push({ resident_id: 'r2', start_at: '2026-01-01T00:00:00.000Z', end_at: null });
  delete ambiguous.periods[0].primary; ambiguous.context_epoch = contextEpoch(ambiguous);
  fs.writeFileSync(file, JSON.stringify(ambiguous));
  expect(() => service.authorityRead({ baselineJsonFile: file }, fs)).toThrow(expect.objectContaining({ code: 'RESIDENT_CONTEXT_AMBIGUOUS' }));

  fs.writeFileSync(file, JSON.stringify(authority()));
  for (const residents of [null, [], [{ id: 'other', active: true }], [{ id: 'r1', active: false }]]) {
    expect(() => service.mergeAuthority({ baselineJsonFile: file }, fs, { residents })).toThrow(expect.objectContaining({ code: 'BASELINE_TOPOLOGY_CONFLICT' }));
  }
  expect(() => service.mergeAuthority({ baselineJsonFile: file }, fs, { resident: { id: 'r1' }, periods: [] })).toThrow(expect.objectContaining({ code: 'BASELINE_TOPOLOGY_CONFLICT' }));
  const invalidNow = createBaselineService(baselineDeps({ now: () => new Date('invalid') }));
  expect(() => invalidNow.authorityRead({ baselineJsonFile: file }, fs)).toThrow(expect.objectContaining({ code: 'RESIDENT_CONTEXT_UNAVAILABLE' }));

  fs.writeFileSync(file, JSON.stringify(authority()));
  const sameProtected = service.mergeAuthority({ baselineJsonFile: file }, fs, { schema_version: 1, primary_resident_id: 'r1', resident: null, custom: true });
  expect(sameProtected.authority.custom).toBe(true);
  expect(service.mergeAuthority({ baselineJsonFile: file }, fs, { resident: { active: 'bad' } }).authority.residents[0].active).toBe(true);
  expect(service.generateBaselineMarkdown(authority())).toContain('Primary resident');
  const empty = authority(); empty.primary_resident_id = null; empty.resident = null; empty.residents[0].active = false; empty.periods = []; empty.context_epoch = contextEpoch(empty);
  expect(service.generateBaselineMarkdown(empty, {}, { authority: true })).not.toContain('Primary resident');
  fs.writeFileSync(file, JSON.stringify(empty));
  expect(service.authorityRead({ baselineJsonFile: file }, fs)).toMatchObject({ outcome: 'not_applicable', data: { resident: null, primary_resident_id: null }, context: { context_epoch: expect.any(String) } });
  fs.writeFileSync(file, JSON.stringify(authority()));
  expect(service.mergeAuthority({ baselineJsonFile: file }, fs, undefined).authority.primary_resident_id).toBe('r1');
  const badMerge = authority(); badMerge.residents[0].active = 'bad'; badMerge.context_epoch = contextEpoch(badMerge); fs.writeFileSync(file, JSON.stringify(authority()));
  expect(() => service.mergeAuthority({ baselineJsonFile: file }, fs, { residents: badMerge.residents })).toThrow(expect.objectContaining({ code: 'BASELINE_TOPOLOGY_CONFLICT' }));
  service.writeBaselineFiles('legacy', { resident: { id: 'x' }, residents: [{ id: 'x' }], primary_resident_id: 'x' });
  service.writeBaselineFiles('authority-write', authority(), { authority: true });
});

test('baseline repair fence can be disabled and registry pending aliases project safely', async () => {
  const baseline = createBaselineService(baselineDeps({ assertRepairClear: null }));
  await expect(baseline.assertRepairClear({})).resolves.toBeUndefined();
  baseline.setRepairFence(() => { throw new Error('pending'); });
  await expect(baseline.assertRepairClear({})).rejects.toThrow('pending');

  const registryFile = path.join(root, 'pending-registry.json');
  fs.writeFileSync(registryFile, JSON.stringify({ terrariums: [{ id: 'one', resident: 'R', species: 'S' }, null] }));
  const pending = createRegistryService({
    fs, path, notesDir: root, publicDir: root, registryFile,
    terrariumIdPattern: /^[a-z][a-z0-9-]*$/, writeFileAtomic: jest.fn(),
    isRepairPending: id => id === 'one', pendingRepairProjection: item => ({ id: item.id, pending: true })
  });
  expect(pending.loadRegistry().terrariums[0]).toEqual({ id: 'one', pending: true });
  pending.setLifecycleRepairPending(() => { throw new Error('probe'); });
  expect(pending.loadRegistry().terrariums[0]).toEqual({ id: 'one', pending: true });
  fs.writeFileSync(registryFile, 'null');
  expect(pending.loadRegistry()).toBeNull();
});

test('evergreen cutover validates values and rollback guard checks every authority state', () => {
  expect(evergreenCutover()).toMatchObject({ enabled: true, identity_shadow_runtime: true });
  expect(evergreenCutover(true).enabled).toBe(true);
  expect(() => evergreenCutover('bad')).toThrow(expect.objectContaining({ code: 'EVERGREEN_CUTOVER_INVALID' }));
  const registry = { terrariums: [{ id: 'ref', role: 'reference' }, { id: 'missing' }, { id: 'legacy' }, { id: 'bad' }] };
  const files = { legacy: JSON.stringify({}), bad: '{broken' };
  const guard = createEvergreenRollbackGuard({
    loadRegistry: () => registry,
    getTerrariumPaths: id => ({ baselineJsonFile: id }),
    fs: { lstatSync: () => ({ isSymbolicLink: () => false, isFile: () => true }), realpathSync: file => file, readFileSync: file => { if (file === 'missing') throw Object.assign(new Error('missing'), { code: 'ENOENT' }); return files[file]; } }
  });
  expect(() => guard.assertNoVersionedAuthority()).toThrow(expect.objectContaining({ code: 'EVERGREEN_ROLLBACK_AUTHORITY_UNAVAILABLE' }));
  files.bad = JSON.stringify(authority());
  expect(() => guard.assertNoVersionedAuthority()).toThrow(expect.objectContaining({ code: 'EVERGREEN_ROLLBACK_FORBIDDEN' }));
  expect(createEvergreenRollbackGuard({ loadRegistry: () => ({ terrariums: [] }), getTerrariumPaths: () => ({}), fs }).assertNoVersionedAuthority()).toEqual({ checked: 0 });
});

test('registry durable mutation handles publish success and rollback failure', async () => {
  const registryFile = path.join(root, 'registry.json'); fs.writeFileSync(registryFile, JSON.stringify({ terrariums: [] }));
  const durableWrite = jest.fn((_fs, file, data) => fs.writeFileSync(file, data));
  const service = createRegistryService({ fs, path, notesDir: root, publicDir: root, registryFile, terrariumIdPattern: /^[a-z][a-z0-9-]*$/, writeFileAtomic: jest.fn(), writeFileAtomicDurable: durableWrite, fsyncDirectory: jest.fn(), withFileMutationLock: async (_p, fn) => fn(), withFileMutationLockSync: (_p, fn) => fn() });
  await expect(service.mutateRegistryDurably(async current => ({ registry: { ...current, terrariums: [{ id: 'one' }] }, publish: jest.fn() }))).resolves.toMatchObject({ terrariums: [{ id: 'one' }] });
  const before = fs.readFileSync(registryFile, 'utf8');
  await expect(service.mutateRegistryDurably(async current => ({ registry: { ...current, terrariums: [] }, publish: () => { throw new Error('publish'); } }))).rejects.toThrow('publish');
  expect(fs.readFileSync(registryFile, 'utf8')).toBe(before);
  const sync = createRegistryService({ fs, path, notesDir: root, publicDir: root, registryFile, terrariumIdPattern: /^[a-z][a-z0-9-]*$/, writeFileAtomic: jest.fn(), writeFileAtomicDurable: durableWrite, fsyncDirectory: jest.fn(), withFileMutationLockSync: (_p, fn) => fn() });
  expect(() => sync.saveRegistry({ terrariums: [{ id: 'one' }] }, { expectedBytes: 'stale' })).toThrow(expect.objectContaining({ code: 'REGISTRY_CAS_MISMATCH' }));
  expect(() => sync.saveRegistry({ terrariums: [{ id: 'one' }] })).toThrow(expect.objectContaining({ code: 'REGISTRY_CAS_MISMATCH' }));
  expect(() => sync.mutateRegistryDurablySync(() => ({ registry: { terrariums: [] }, publish: () => { throw new Error('sync publish'); } }))).toThrow('sync publish');
  await expect(service.mutateRegistryDurably(async () => null)).rejects.toThrow('Invalid registry mutation result');
  expect(() => sync.mutateRegistryDurablySync(() => null)).toThrow('Invalid registry mutation result');
  expect(() => sync.saveRegistry({ terrariums: [] }, { expectedBytes: 'wrong' })).toThrow(expect.objectContaining({ retryable: true }));

  const absentFile = path.join(root, 'registry-absent.json');
  const absent = createRegistryService({ fs, path, notesDir: root, publicDir: root, registryFile: absentFile, terrariumIdPattern: /^[a-z][a-z0-9-]*$/, writeFileAtomic: jest.fn(), writeFileAtomicDurable: durableWrite, fsyncDirectory: jest.fn(), withFileMutationLock: async (_p, fn) => fn(), withFileMutationLockSync: (_p, fn) => fn() });
  await expect(absent.mutateRegistryDurably(async () => ({ registry: { terrariums: [{ id: 'x' }] }, publish: () => { throw new Error('new publish'); } }))).rejects.toThrow('new publish');
  expect(fs.existsSync(absentFile)).toBe(false);
  expect(() => absent.mutateRegistryDurablySync(() => ({ registry: { terrariums: [{ id: 'x' }] }, publish: () => { throw new Error('new sync'); } }))).toThrow('new sync');
  expect(fs.existsSync(absentFile)).toBe(false);
  expect(() => sync.mutateRegistryDurablySync(() => ({ registry: { terrariums: [] }, publish: (_r, publishManifest) => publishManifest(null) }))).toThrow('Invalid registry manifest target');

  const ioError = Object.assign(new Error('read denied'), { code: 'EACCES' });
  const readBrokenFs = { ...fs, readFileSync: file => { if (file === registryFile) throw ioError; return fs.readFileSync(file); } };
  const readBroken = createRegistryService({ fs: readBrokenFs, path, notesDir: root, publicDir: root, registryFile, terrariumIdPattern: /^[a-z][a-z0-9-]*$/, writeFileAtomic: jest.fn(), withFileMutationLockSync: (_p, fn) => fn() });
  expect(() => readBroken.saveRegistry({ terrariums: [] })).toThrow('read denied');

  const enoent = Object.assign(new Error('missing'), { code: 'ENOENT' });
  const absentReadFs = { ...fs, readFileSync: file => { if (file === absentFile) throw enoent; return fs.readFileSync(file); } };
  const absentRead = createRegistryService({ fs: absentReadFs, path, notesDir: root, publicDir: root, registryFile: absentFile, terrariumIdPattern: /^[a-z][a-z0-9-]*$/, writeFileAtomic: jest.fn(), writeFileAtomicDurable: durableWrite, fsyncDirectory: jest.fn(), withFileMutationLock: async (_p, fn) => fn(), withFileMutationLockSync: (_p, fn) => fn() });
  await expect(absentRead.mutateRegistryDurably(async () => ({ terrariums: [] }))).resolves.toEqual({ terrariums: [] });

  const nonEnoentFs = { ...fs, readFileSync: file => { if (file === absentFile) throw Object.assign(new Error('io'), { code: 'EIO' }); return fs.readFileSync(file); } };
  const nonEnoent = createRegistryService({ fs: nonEnoentFs, path, notesDir: root, publicDir: root, registryFile: absentFile, terrariumIdPattern: /^[a-z][a-z0-9-]*$/, writeFileAtomic: jest.fn(), withFileMutationLock: async (_p, fn) => fn(), withFileMutationLockSync: (_p, fn) => fn() });
  await expect(nonEnoent.mutateRegistryDurably(async current => current)).rejects.toThrow('io');

  const publishFail = createRegistryService({ fs, path, notesDir: root, publicDir: root, registryFile, terrariumIdPattern: /^[a-z][a-z0-9-]*$/, writeFileAtomic: jest.fn(), writeFileAtomicDurable: durableWrite, fsyncDirectory: jest.fn(), withFileMutationLock: async (_p, fn) => fn(), withFileMutationLockSync: (_p, fn) => fn() });
  const beforePublish = fs.readFileSync(registryFile, 'utf8');
  await expect(publishFail.mutateRegistryDurably(async current => ({ registry: { ...current, terrariums: [] }, publish: () => { throw new Error('async manifest'); } }))).rejects.toThrow('async manifest');
  expect(fs.readFileSync(registryFile, 'utf8')).toBe(beforePublish);
  expect(() => publishFail.mutateRegistryDurablySync(current => ({ registry: { ...current, terrariums: [] }, publish: () => { throw new Error('sync manifest existing'); } }))).toThrow('sync manifest existing');
  expect(fs.readFileSync(registryFile, 'utf8')).toBe(beforePublish);

  const readErrorExisting = Object.assign(new Error('read existing failed'), { code: 'EIO' });
  const existingReadFs = { ...fs, readFileSync: file => { if (file === registryFile) throw readErrorExisting; return fs.readFileSync(file); } };
  const existingRead = createRegistryService({ fs: existingReadFs, path, notesDir: root, publicDir: root, registryFile, terrariumIdPattern: /^[a-z][a-z0-9-]*$/, writeFileAtomic: jest.fn(), withFileMutationLock: async (_p, fn) => fn(), withFileMutationLockSync: (_p, fn) => fn() });
  await expect(existingRead.mutateRegistryDurably(async current => current)).rejects.toThrow('read existing failed');

  const invalidManifest = createRegistryService({ fs, path, notesDir: root, publicDir: root, registryFile, terrariumIdPattern: /^[a-z][a-z0-9-]*$/, writeFileAtomic: jest.fn(), writeFileAtomicDurable: durableWrite, fsyncDirectory: jest.fn(), withFileMutationLockSync: (_p, fn) => fn() });
  expect(() => invalidManifest.mutateRegistryDurablySync(current => ({ registry: current, publish: (_r, publishManifest) => publishManifest({ id: '../bad' }) }))).toThrow('Invalid registry manifest target');
  expect(() => invalidManifest.mutateRegistryDurablySync(current => ({ registry: current, publish: (_r, publishManifest) => publishManifest({}) }))).toThrow('Invalid registry manifest target');
  expect(() => invalidManifest.mutateRegistryDurablySync(current => ({ registry: current, publish: (_r, publishManifest) => publishManifest({ id: 'valid', name: 'Valid' }) }))).not.toThrow();
  expect(invalidManifest.mutateRegistryDurablySync(() => ({ terrariums: [] }))).toEqual({ terrariums: [] });
  expect(() => invalidManifest.mutateRegistryDurablySync(() => null)).toThrow('Invalid registry mutation result');
  expect(invalidManifest.ensureReferenceZone()).toBe(true);
  expect(invalidManifest.ensureReferenceZone()).toBe(false);
  expect(invalidManifest.sensorMapTargetsReference({ probes: [{ terrarium: 'room' }] })).toBe(false);
  expect(() => invalidManifest.syncRegistryPrimaryResident('missing', { name: 'Nobody' })).not.toThrow();
  expect(() => sync.mutateRegistryDurablySync(() => ({ registry: { terrariums: [] }, publish: (_r, publishManifest) => publishManifest({ id: 'one', name: 'One' }) }))).not.toThrow();
  const malformedCurrent = fs.readFileSync(registryFile, 'utf8'); fs.writeFileSync(registryFile, '{bad');
  expect(() => sync.saveRegistry({ terrariums: [] })).toThrow(expect.objectContaining({ code: 'REGISTRY_CAS_MISMATCH' }));
  fs.writeFileSync(registryFile, malformedCurrent);
  expect(() => sync.saveRegistry({ terrariums: [{ id: 'new' }] })).toThrow(expect.objectContaining({ code: 'REGISTRY_CAS_MISMATCH' }));
});

test('registry CAS and locked recovery public paths are callable', () => {
  const registryFile = path.join(root, 'cas-public.json');
  fs.writeFileSync(registryFile, JSON.stringify({ terrariums: [] }));
  const service = createRegistryService({
    fs, path, notesDir: root, publicDir: root, registryFile,
    terrariumIdPattern: /^[a-z][a-z0-9-]*$/,
    writeFileAtomic: jest.fn(), writeFileAtomicDurable: (_fs, file, data) => fs.writeFileSync(file, data),
    fsyncDirectory: jest.fn(), withFileMutationLockSync: (_lock, fn) => fn()
  });
  expect(service.recoverPendingPublication()).toBe(false);
  expect(() => service.saveRegistry({ terrariums: [] })).toThrow(expect.objectContaining({ code: 'REGISTRY_CAS_MISMATCH' }));
  expect(() => service.saveRegistry({ terrariums: [] }, { expectedBytes: 'wrong' }))
    .toThrow(expect.objectContaining({ code: 'REGISTRY_CAS_MISMATCH', retryable: true }));
});

test('registry repair probe accepts a non-function and returns the safe default', () => {
  const registryFile = path.join(root, 'non-function-probe.json');
  fs.writeFileSync(registryFile, JSON.stringify({ terrariums: [{ id: 'one' }] }));
  const service = createRegistryService({ fs, path, notesDir: root, publicDir: root, registryFile,
    terrariumIdPattern: /^[a-z][a-z0-9-]*$/, writeFileAtomic: jest.fn(), isRepairPending: 'not-a-function' });
  service.setLifecycleRepairPending(null);
  expect(service.loadRegistry().terrariums).toEqual([{ id: 'one' }]);
});

test('registry legacy resident sync publishes the changed terrarium manifest', () => {
  const registryFile = path.join(root, 'legacy-sync-registry.json');
  fs.writeFileSync(registryFile, JSON.stringify({ default_terrarium: 'one', terrariums: [{ id: 'one', name: 'One' }] }));
  const durableWrite = (_fs, file, data) => fs.writeFileSync(file, data);
  const service = createRegistryService({
    fs, path, notesDir: root, publicDir: root, registryFile,
    terrariumIdPattern: /^[a-z][a-z0-9-]*$/,
    writeFileAtomic: jest.fn(), writeFileAtomicDurable: durableWrite,
    fsyncDirectory: jest.fn(), withFileMutationLockSync: (_lock, fn) => fn()
  });

  service.syncRegistryPrimaryResident('one', { name: 'Keeper', species: 'frog' });

  expect(JSON.parse(fs.readFileSync(registryFile, 'utf8')).terrariums[0])
    .toMatchObject({ id: 'one', resident: 'Keeper', species: 'frog' });
  expect(JSON.parse(fs.readFileSync(path.join(root, 'one', 'terrarium.json'), 'utf8')))
    .toMatchObject({ id: 'one', resident: 'Keeper', species: 'frog' });
  expect(() => service.syncRegistryPrimaryResident('one', null)).not.toThrow();
  expect(() => service.syncRegistryPrimaryResident('one', { name: 'Again' })).not.toThrow();

});

test('reference zone creation is idempotent and rejects invalid published manifests', () => {
  const registryFile = path.join(root, 'reference-registry.json');
  fs.writeFileSync(registryFile, JSON.stringify({ terrariums: [] }));
  const service = createRegistryService({
    fs, path, notesDir: root, publicDir: root, registryFile,
    terrariumIdPattern: /^[a-z][a-z0-9-]*$/, referenceZoneId: 'ambient',
    writeFileAtomic: jest.fn(), writeFileAtomicDurable: (_fs, file, data) => fs.writeFileSync(file, data),
    fsyncDirectory: jest.fn(), withFileMutationLockSync: (_lock, fn) => fn()
  });

  expect(service.ensureReferenceZone()).toBe(true);
  expect(service.ensureReferenceZone()).toBe(false);
  expect(() => service.mutateRegistryDurablySync(() => ({
    registry: { terrariums: [{ id: 'ambient' }] },
    publish: (_registry, publishManifest) => publishManifest({ id: '../invalid' })
  }))).toThrow('Invalid registry manifest target');
});

test('resident authority photo mutations use injected nullable contract', async () => {
  const tp = residentsEnv.tPaths(); fs.mkdirSync(path.dirname(tp.baselineJsonFile), { recursive: true });
  const value = authority(); value.residents[0].photo = 'residents/r1/profile.jpg'; value.residents[0].reference_photo_quality = { profile: { overall: 1 } }; value.residents[0].reference_photo_scores = { profile: { overall: 1 } };
  value.context_epoch = contextEpoch(value);
  fs.writeFileSync(tp.baselineJsonFile, JSON.stringify(value));
  const service = createResidentsService({ ...residentsEnv.residentsDeps(), evergreenCutover: { nullable_wire_contract: true } });
  await expect(service.clearBaselineResidentPhotoReference(tp, 'r1', 'profile')).resolves.toBe(true);
  await expect(service.clearBaselineResidentPhotoQuality(tp, 'r1', 'profile')).resolves.toBe(true);
  const photo = path.join(tp.notesDir, 'residents', 'r1', 'profile.jpg');
  fs.mkdirSync(path.dirname(photo), { recursive: true }); fs.writeFileSync(photo, Buffer.from([255, 216, 255]));
  const next = JSON.parse(fs.readFileSync(tp.baselineJsonFile)); next.residents[0].photo = 'residents/r1/profile.jpg'; next.context_epoch = contextEpoch(next); fs.writeFileSync(tp.baselineJsonFile, JSON.stringify(next));
  const fingerprint = service.residentPhotoFingerprint(photo);
  expect(fingerprint).toContain(':');

  const malformed = authority(); malformed.context_epoch = '0'.repeat(64); malformed.residents[0].reference_photo_quality = { profile: { overall: 1 } };
  fs.writeFileSync(tp.baselineJsonFile, JSON.stringify(malformed));
  await expect(service.clearBaselineResidentPhotoQuality(tp, 'r1', 'profile')).rejects.toMatchObject({ code: 'RESIDENT_CONTEXT_UNAVAILABLE' });

  const invalidNext = authority(); invalidNext.residents[0].reference_photo_quality = { profile: { overall: 1 } }; invalidNext.context_epoch = contextEpoch(invalidNext); fs.writeFileSync(tp.baselineJsonFile, JSON.stringify(invalidNext));
  const malformedService = createResidentsService({ ...residentsEnv.residentsDeps(), evergreenCutover: { nullable_wire_contract: true }, writeBaselineFiles: jest.fn() });
  await expect(malformedService.clearBaselineResidentPhotoQuality(tp, 'missing', 'profile')).resolves.toBe(false);

  const projected = authority(); projected.residents[0].reference_photo_quality = { profile: { overall: 1 } }; projected.residents[0].reference_photo_scores = { profile: { overall: 1 } }; projected.context_epoch = contextEpoch(projected); fs.writeFileSync(tp.baselineJsonFile, JSON.stringify(projected));
  const mismatched = createResidentsService({ ...residentsEnv.residentsDeps(), evergreenCutover: { nullable_wire_contract: true }, normalizeBaselineResidents: () => ({ resident: { id: 'r1' }, residents: [{ id: 'r1', reference_photo_quality: { profile: { overall: 1 } }, reference_photo_scores: { profile: { overall: 1 } } }] }) });
  await expect(mismatched.clearBaselineResidentPhotoQuality(tp, 'r1', 'profile')).resolves.toBe(true);
  const side = authority(); side.residents[0].reference_photos = { side: 'residents/r1/side.jpg' }; side.context_epoch = contextEpoch(side); fs.writeFileSync(tp.baselineJsonFile, JSON.stringify(side));
  await expect(service.clearBaselineResidentPhotoReference(tp, 'r1', 'side')).resolves.toBe(true);
  const noPriorScore = authority(); noPriorScore.residents[0].photo = 'residents/r1/profile.jpg'; noPriorScore.context_epoch = contextEpoch(noPriorScore); fs.writeFileSync(tp.baselineJsonFile, JSON.stringify(noPriorScore));
  await expect(service.clearBaselineResidentPhotoQuality(tp, 'r1', 'profile')).resolves.toBe(false);
  const absentResident = authority(); absentResident.residents[0].reference_photo_quality = { profile: { overall: 1 } }; absentResident.residents[0].reference_photo_scores = { profile: { overall: 1 } }; absentResident.context_epoch = contextEpoch(absentResident); fs.writeFileSync(tp.baselineJsonFile, JSON.stringify(absentResident));
  await expect(service.clearBaselineResidentPhotoReference(tp, 'missing', 'profile')).resolves.toBe(false);
});

test('resident photo mutation public APIs cover absent, unchanged, and non-authority paths', async () => {
  const tp = residentsEnv.tPaths();
  const service = createResidentsService({ ...residentsEnv.residentsDeps(), evergreenCutover: undefined });
  expect(service.clearBaselineResidentPhotoReference(tp, 'missing', 'profile')).toBe(false);
  expect(service.clearBaselineResidentPhotoQuality(tp, 'missing', 'profile')).toBe(false);
});

test('generic mutation lock supports async and sync injected ownership', async () => {
  const asyncDir = path.join(root, 'async.lock');
  await expect(withFileMutationLock(asyncDir, async () => 'locked', { token: 'async-token', ownerPayload: { pid: 1 } })).resolves.toBe('locked');
  const syncDir = path.join(root, 'sync.lock');
  expect(withFileMutationLockSync(syncDir, () => 'locked', { token: 'sync-token' })).toBe('locked');
});

test('terrarium residentless and durable publication paths use injected dependencies', async () => {
  let registry = { default_terrarium: null, terrariums: [] };
  const base = {
    fs, path, notesDir: root, loadRegistry: jest.fn(() => registry), saveRegistry: jest.fn(next => { registry = next; }),
    getRegistryTerrariums: value => value.terrariums || [], isReferenceZone: () => false,
    findPreservedTerrariumByName: () => null, slugifyTerrariumId: value => String(value).toLowerCase().replace(/[^a-z0-9]+/g, '-'),
    isReservedOperationalRootName: () => false, reservedTerrariumIds: new Set(), referenceRole: 'reference',
    terrariumDataExistsOnDisk: () => false, readTerrariumManifest: () => null, singleEmojiPattern: /^.$/u,
    terrariumThemes: new Set(['tropical']), terrariumThemeError: 'bad theme', getTerrariumPaths: id => ({ baselineJsonFile: path.join(root, id, 'baseline.json') }),
    buildSeedBaseline: () => ({}), writeBaselineFiles: jest.fn(), writeTerrariumManifest: jest.fn(),
    getTerrariumTimelapseOutputDir: id => path.join(root, 'time', id), renderStates: new Map(), logger: { error: jest.fn() },
    cameraConfigurationValidation: () => null, mutateRegistryDurablySync: current => { registry = current({ terrariums: [] }).registry; return registry; }
  };
  const durable = jest.fn(async () => registry);
  const publish = { emptyAuthority: () => ({}), publish: durable };
  const residentless = createTerrariumsService({ ...base, evergreenCutover: { residentless_creation: true }, residentlessPublication: publish, mutateRegistryDurably: jest.fn() });
  expect((await residentless.createTerrarium({ name: 'Empty Tank', occupancy: 'residentless' })).status).toBe(201);
  expect(durable).toHaveBeenCalled();
  expect(await residentless.createTerrarium({ name: 'Bad Empty', occupancy: 'residentless', species: 'frog' })).toMatchObject({ status: 400 });
  const unavailable = createTerrariumsService({ ...base, evergreenCutover: { residentless_creation: true } });
  expect(await unavailable.createTerrarium({ name: 'No Publisher', occupancy: 'residentless' })).toMatchObject({ status: 500 });
  const noMutator = createTerrariumsService({ ...base, evergreenCutover: { residentless_creation: true }, residentlessPublication: publish });
  expect(await noMutator.createTerrarium({ name: 'No Mutator', occupancy: 'residentless' })).toMatchObject({ status: 500 });

  const conflictBase = { ...base, mutateRegistryDurablySync: mutator => mutator({ default_terrarium: 'existing', terrariums: [{ id: 'existing', has_camera: true }] }).registry };
  const conflicting = createTerrariumsService(conflictBase);
  expect(await conflicting.createTerrarium({ id: 'existing', name: 'Other', species: 'frog' })).toMatchObject({ status: 409 });

  const cameraConflict = createTerrariumsService({ ...base, mutateRegistryDurablySync: mutator => mutator({ default_terrarium: 'old', terrariums: [{ id: 'old', has_camera: true }] }).registry });
  expect(await cameraConflict.createTerrarium({ name: 'Camera', species: 'frog', hasCamera: true })).toMatchObject({ status: 500 });
});

test('terrarium locked derivations cover concurrent create, update, and delete states', async () => {
  let registry = { default_terrarium: 'one', terrariums: [{ id: 'one', name: 'One', theme: 'tropical', aliases: ['keep'] }, { id: 'two', name: 'Two', theme: 'tropical' }] };
  const base = {
    fs, path, notesDir: root, loadRegistry: () => registry, saveRegistry: jest.fn(), getRegistryTerrariums: value => value.terrariums || [],
    isReferenceZone: item => (typeof item === 'string' ? item === 'room' : item?.role === 'reference'), findPreservedTerrariumByName: () => null,
    slugifyTerrariumId: value => String(value).toLowerCase().replace(/[^a-z0-9]+/g, '-'), isReservedOperationalRootName: () => false,
    reservedTerrariumIds: new Set(), referenceRole: 'reference', terrariumDataExistsOnDisk: () => false, readTerrariumManifest: () => null,
    singleEmojiPattern: /^.$/u, terrariumThemes: new Set(['tropical', 'savannah']), terrariumThemeError: 'bad',
    getTerrariumPaths: id => ({ baselineJsonFile: path.join(root, id, 'baseline.json') }), buildSeedBaseline: () => ({}), writeBaselineFiles: jest.fn(),
    writeTerrariumManifest: jest.fn(), getTerrariumTimelapseOutputDir: id => path.join(root, 'time', id), renderStates: new Map(), logger: { error: jest.fn() },
    mutateRegistryDurablySync: mutator => { const outcome = mutator(registry); registry = outcome.registry || outcome; outcome.publish?.(registry, () => {}); return registry; }
  };
  const service = createTerrariumsService(base);
  expect((await service.createTerrarium({ name: 'Three', species: 'frog' })).status).toBe(201);
  expect((await service.createTerrarium({ name: 'Three', species: 'frog' })).status).toBe(409);
  expect(service.updateTerrarium('one', { name: 'Renamed', icon: '', cameraPrefix: '', theme: 'savannah', hasCamera: true, hasSensors: true }).body.terrariums[0]).toMatchObject({ name: 'Renamed', aliases: ['keep'], theme: 'savannah' });
  expect(service.deleteTerrarium('two', { preserveData: false }).body.removed).toBe('two');

  const vanished = createTerrariumsService({ ...base, loadRegistry: () => ({ default_terrarium: 'one', terrariums: [{ id: 'one', name: 'One', theme: 'tropical' }] }), mutateRegistryDurablySync: mutator => mutator({ default_terrarium: null, terrariums: [] }) });
  expect(vanished.updateTerrarium('one', { name: 'Gone' })).toMatchObject({ status: 409, body: { retryable: true } });
  expect(vanished.deleteTerrarium('one')).toMatchObject({ status: 400 });

  const restored = createTerrariumsService({ ...base, evergreenCutover: { residentless_creation: true }, findPreservedTerrariumByName: () => ({ id: 'restored', name: 'Restored', resident: 'Old' }), terrariumDataExistsOnDisk: () => true });
  expect(await restored.createTerrarium({ name: 'Restored', occupancy: 'residentless' })).toMatchObject({ status: 409 });
  const iconPublisher = { emptyAuthority: () => ({}), publish: jest.fn(async () => {}) };
  const residentlessIcon = createTerrariumsService({ ...base, evergreenCutover: { residentless_creation: true }, residentlessPublication: iconPublisher, mutateRegistryDurably: jest.fn() });
  expect((await residentlessIcon.createTerrarium({ name: 'Icon Empty', occupancy: 'residentless', icon: '🌱' })).status).toBe(201);

  const referenceDelete = createTerrariumsService({ ...base, loadRegistry: () => ({ default_terrarium: 'room', terrariums: [{ id: 'room', name: 'Room', role: 'reference' }] }), isReferenceZone: value => (typeof value === 'string' ? value === 'room' : value?.role === 'reference'), mutateRegistryDurablySync: mutator => mutator({ default_terrarium: 'room', terrariums: [{ id: 'room', name: 'Room', role: 'reference' }] }) });
  expect(referenceDelete.deleteTerrarium('room')).toMatchObject({ body: { default_terrarium: null } });
  const malformedCurrentDelete = createTerrariumsService({ ...base, loadRegistry: () => ({ default_terrarium: 'one', terrariums: [{ id: 'one' }, { id: 'two' }] }), mutateRegistryDurablySync: mutator => mutator({ default_terrarium: 'one', terrariums: 'bad' }) });
  expect(malformedCurrentDelete.deleteTerrarium('two')).toMatchObject({ status: 409 });

  const updateCameraConflict = createTerrariumsService({ ...base, getRegistryTerrariums: value => value.terrariums || [], mutateRegistryDurablySync: mutator => mutator({ default_terrarium: 'one', terrariums: [{ id: 'one', name: 'One', theme: 'tropical', has_camera: true, camera_prefix: 'one' }, { id: 'two', name: 'Two', theme: 'tropical', has_camera: true, camera_prefix: 'dup' }] }) });
  expect(updateCameraConflict.updateTerrarium('one', { name: 'One', cameraPrefix: 'dup' })).toMatchObject({ status: 500 });

  const deleteVanished = createTerrariumsService({ ...base, mutateRegistryDurablySync: mutator => mutator({ default_terrarium: 'one', terrariums: [{ id: 'one', name: 'One' }] }) });
  expect(deleteVanished.deleteTerrarium('two')).toMatchObject({ status: 404 });

  const concurrentlyVanished = createTerrariumsService({ ...base, loadRegistry: () => ({ default_terrarium: 'one', terrariums: [{ id: 'one', name: 'One' }, { id: 'two', name: 'Two' }] }), mutateRegistryDurablySync: mutator => mutator({ default_terrarium: 'one', terrariums: [{ id: 'one', name: 'One' }] }) });
  expect(concurrentlyVanished.deleteTerrarium('two')).toMatchObject({ status: 409, body: { retryable: true } });

  const becameFinal = createTerrariumsService({ ...base, loadRegistry: () => ({ default_terrarium: 'one', terrariums: [{ id: 'one', name: 'One' }, { id: 'two', name: 'Two' }] }), mutateRegistryDurablySync: mutator => mutator({ default_terrarium: 'two', terrariums: [{ id: 'two', name: 'Two' }] }) });
  expect(becameFinal.deleteTerrarium('two')).toMatchObject({ status: 409, body: { retryable: true } });

  const malformedRegistry = createTerrariumsService({ ...base, loadRegistry: () => ({ default_terrarium: null, terrariums: 'bad' }), getRegistryTerrariums: () => [], mutateRegistryDurablySync: mutator => (mutator({ default_terrarium: null, terrariums: [] }).registry || {}) });
  expect(await malformedRegistry.createTerrarium({ name: 'Malformed', species: 'frog' })).toMatchObject({ status: 201 });

  const missingMutator = createTerrariumsService({ ...base, mutateRegistryDurablySync: undefined });
  expect(missingMutator.updateTerrarium('one', { name: 'No Mutator' })).toMatchObject({ status: 500 });
  const missingDeleteMutator = createTerrariumsService({ ...base, loadRegistry: () => ({ default_terrarium: 'one', terrariums: [{ id: 'one', name: 'One' }, { id: 'two', name: 'Two' }] }), mutateRegistryDurablySync: undefined });
  expect(missingDeleteMutator.deleteTerrarium('two')).toMatchObject({ status: 500 });
});
