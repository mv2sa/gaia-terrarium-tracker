'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { createEvergreenRollbackGuard } = require('../lib/evergreen-rollback-guard');
const { withFileMutationLock } = require('../lib/fs-mutation-lock');
const { createResidentLifecycleService } = require('../lib/services/resident-lifecycle');
const { createResidentsService } = require('../lib/services/residents');
const { contextEpoch } = require('../lib/occupancy-authority');
const { createResidentsTestEnv } = require('./helpers/uploads-residents-test-helpers');
const env = createResidentsTestEnv('ev-01b');

const OP = '123e4567-e89b-42d3-a456-426614174010';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ev-01b-'));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

function authority() {
  const value = { schema_version: 1, installation_timezone: 'UTC', primary_resident_id: 'r1', resident: { id: 'r1', name: 'R1', species: 'frog', active: true },
    residents: [{ id: 'r1', name: 'R1', species: 'frog', active: true }],
    periods: [{ resident_id: 'r1', start_at: '2026-01-01T00:00:00.000Z', end_at: null, primary: true }],
    provenance: { source: 'test' } };
  value.context_epoch = contextEpoch(value);
  return value;
}

test('rollback guard rejects invalid registry shapes and validates filesystem authority defensively', () => {
  for (const value of [null, [], {}, { terrariums: {} }, { terrariums: [null] },
    { terrariums: [{ id: 'Bad' }] }, { terrariums: [{ id: 'r', role: 'other' }] },
    { terrariums: [{ id: 'r', camera: [] }] }, { terrariums: [{ id: 'r' }, { id: 'r' }] }]) {
    const guard = createEvergreenRollbackGuard({ loadRegistry: () => value, getTerrariumPaths: () => ({}), fs });
    expect(() => guard.assertNoVersionedAuthority()).toThrow(expect.objectContaining({ code: 'EVERGREEN_ROLLBACK_REGISTRY_INVALID' }));
  }
  const file = path.join(root, 'baseline.json'); fs.writeFileSync(file, JSON.stringify({ schema_version: 1 }));
  const base = { loadRegistry: () => ({ terrariums: [{ id: 'r' }] }), getTerrariumPaths: () => ({ baselineJsonFile: file }), fs };
  expect(() => createEvergreenRollbackGuard(base).assertNoVersionedAuthority()).toThrow(expect.objectContaining({ code: 'EVERGREEN_ROLLBACK_AUTHORITY_UNAVAILABLE' }));
  fs.writeFileSync(file, JSON.stringify({ schema_version: 2, residents: [] }));
  expect(() => createEvergreenRollbackGuard(base).assertNoVersionedAuthority()).toThrow(expect.objectContaining({ code: 'EVERGREEN_ROLLBACK_AUTHORITY_UNAVAILABLE' }));
  fs.writeFileSync(file, JSON.stringify(authority()));
  expect(() => createEvergreenRollbackGuard(base).assertNoVersionedAuthority()).toThrow(expect.objectContaining({ code: 'EVERGREEN_ROLLBACK_FORBIDDEN' }));
  expect(() => createEvergreenRollbackGuard({ ...base, loadRegistry: () => { throw Object.assign(new Error(), { code: 'EIO' }); } }).assertNoVersionedAuthority()).toThrow(expect.objectContaining({ code: 'EVERGREEN_ROLLBACK_REGISTRY_UNAVAILABLE' }));
  fs.writeFileSync(file, JSON.stringify({ residents: [] }));
  expect(createEvergreenRollbackGuard(base).assertNoVersionedAuthority()).toEqual({ checked: 1 });
});

test('filesystem lock startup recovery uses injected owner and writer protocol', async () => {
  const dir = path.join(root, 'startup.lock'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'owner.json'), JSON.stringify({ pid: 9, start_ticks: 'tick', token: 'old', leaseUntil: '2020-01-01T00:00:00.000Z' }));
  await expect(withFileMutationLock(dir, () => 'recovered', { fsImpl: fs, token: 'new', nowMs: () => 2000000000000,
    startupRecovery: true, isOwnerAlive: () => false, ownerPayload: { pid: 10, start_ticks: 'newtick' } })).resolves.toBe('recovered');
});

function lifecycleSetup(overrides = {}) {
  const dir = fs.mkdtempSync(path.join(root, 'life-'));
  const p = { terrariumId: 'r', terrarium: { id: 'r' }, baselineJsonFile: path.join(dir, 'baseline.json'), baselineFile: path.join(dir, 'baseline.md') };
  const initial = authority(); fs.writeFileSync(p.baselineJsonFile, JSON.stringify(initial));
  const service = createResidentLifecycleService({ fs, now: () => new Date('2026-08-10T00:00:00.000Z'), generateBaselineMarkdown: () => 'md', ...overrides });
  return { p, initial, service };
}

test('lifecycle public recovery and restore APIs cover missing artifacts and replacement errors', async () => {
  const run = lifecycleSetup();
  expect(run.service.load(run.p)).toEqual(run.initial);
  await expect(run.service.completeRestoreLocked(run.p, '0'.repeat(64))).rejects.toMatchObject({ code: 'LIFECYCLE_EPOCH_CONFLICT' });
  await expect(run.service.completeRestoreLocked(run.p, run.initial.context_epoch)).resolves.toMatchObject({ restored: true });
  expect(await run.service.recoverLocked(run.p)).toEqual({ pending: false });
  const badFs = { ...fs, readdirSync: file => { if (String(file).includes('lifecycle-replays')) throw Object.assign(new Error('no'), { code: 'EACCES' }); return fs.readdirSync(file); } };
  const bad = lifecycleSetup({ fs: badFs });
  await expect(bad.service.completeRestoreLocked(bad.p, bad.initial.context_epoch)).rejects.toMatchObject({ code: 'LIFECYCLE_DURABLE_STATE_CORRUPT' });
});

test('lifecycle mutation publishes derived registry state and exercises journal repair outcomes', async () => {
  const mutate = jest.fn(async callback => {
    const result = await callback({ terrariums: [{ id: 'r', resident: 'old', species: 'old' }] });
    return result.registry;
  });
  const run = lifecycleSetup({ mutateRegistryDurably: mutate, generateBaselineMarkdown: () => Buffer.from('markdown') });
  const body = { operation_id: OP, expected_context_epoch: run.initial.context_epoch, resident_id: 'r1', reason: 'rehomed' };
  const result = await run.service.operate({ tPaths: run.p, operation: 'archive', body });
  expect(result.ok).toBe(true);
  expect(mutate).toHaveBeenCalled();
  const journal = path.join(`${run.p.baselineJsonFile}.lifecycle-journals`, `${OP}.json`);
  fs.mkdirSync(path.dirname(journal), { recursive: true });
  fs.writeFileSync(journal, '{bad');
  await expect(run.service.recover(run.p)).rejects.toMatchObject({ code: 'LIFECYCLE_DURABLE_STATE_CORRUPT' });
});

test('lifecycle publishes active aliases and rejects missing registry targets', async () => {
  const published = [];
  const mutate = jest.fn(async callback => {
    const result = await callback({ terrariums: [{ id: 'r' }] });
    result.publish(result.registry, value => published.push(value));
    return result.registry;
  });
  const run = lifecycleSetup({ mutateRegistryDurably: mutate });
  const result = await run.service.operate({ tPaths: run.p, operation: 'create', body: {
    operation_id: OP, expected_context_epoch: run.initial.context_epoch,
    resident: { id: 'r2', name: 'R2', species: 'frog' }, primary: true
  } });
  expect(result.authority.primary_resident_id).toBe('r2');
  expect(published[0]).toMatchObject({ resident: 'R2', species: 'frog' });

  const missing = lifecycleSetup({ mutateRegistryDurably: async callback => callback({ terrariums: [] }) });
  await expect(missing.service.operate({ tPaths: missing.p, operation: 'archive', body: {
    operation_id: OP, expected_context_epoch: missing.initial.context_epoch, resident_id: 'r1', reason: 'other'
  } })).rejects.toMatchObject({ code: 'LIFECYCLE_REGISTRY_TARGET_MISSING', committed: true });
});

test('lifecycle restore and startup recovery map filesystem failures', async () => {
  for (const suffix of ['lifecycle-journals', 'lifecycle-replays']) {
    const badFs = { ...fs, readdirSync: file => {
      if (String(file).includes(suffix)) throw Object.assign(new Error('denied'), { code: 'EACCES' });
      return fs.readdirSync(file);
    } };
    const run = lifecycleSetup({ fs: badFs });
    await expect(run.service.completeRestoreLocked(run.p, run.initial.context_epoch)).rejects.toMatchObject({ code: 'LIFECYCLE_DURABLE_STATE_CORRUPT' });
  }
  const startup = lifecycleSetup({ lock: async (_dir, fn, options) => {
    expect(options.startupRecovery).toBe(true);
    expect(options.isOwnerAlive({ pid: 99999999, start_ticks: 'none' })).toBeNull();
    return fn();
  } });
  await expect(startup.service.recoverAtStartup(startup.p)).resolves.toEqual({ pending: false });
});

test('recovery marks post-commit derived failures as repair-required', async () => {
  let fail = true;
  const sync = jest.fn(() => { if (fail) throw new Error('registry unavailable'); });
  const run = lifecycleSetup({ syncRegistryPrimaryResident: sync });
  const body = { operation_id: OP, expected_context_epoch: run.initial.context_epoch, resident_id: 'r1', reason: 'other' };
  await expect(run.service.operate({ tPaths: run.p, operation: 'archive', body })).rejects.toMatchObject({ committed: true });
  fail = false;
  const replay = path.join(`${run.p.baselineJsonFile}.lifecycle-replays`, `${OP}.json`);
  fs.writeFileSync(replay, '{}');
  await expect(run.service.recoverLocked(run.p)).rejects.toMatchObject({ code: 'LIFECYCLE_DURABLE_STATE_CORRUPT', committed: true, repair_status: 'required' });
});

test('lock protocol covers busy, stale, startup failure, and synchronous ownership paths', async () => {
  const busyDir = path.join(root, 'busy.lock'); fs.mkdirSync(busyDir, { recursive: true });
  fs.writeFileSync(path.join(busyDir, 'owner.json'), JSON.stringify({ token: 'held', leaseUntil: '2999-01-01T00:00:00.000Z' }));
  await expect(withFileMutationLock(busyDir, () => 'no', { fsImpl: fs, nowMs: () => 0, busyError: () => Object.assign(new Error('busy'), { code: 'BUSY' }) })).rejects.toMatchObject({ code: 'BUSY' });
  const stale = path.join(root, 'stale.lock'); fs.mkdirSync(stale, { recursive: true });
  fs.writeFileSync(path.join(stale, 'owner.json'), JSON.stringify({ token: 'old', leaseUntil: '2000-01-01T00:00:00.000Z' }));
  await expect(withFileMutationLock(stale, () => 'stale-reclaimed', { fsImpl: fs, nowMs: () => 2000000000000, token: 'fresh' })).resolves.toBe('stale-reclaimed');
});

test('resident service public helpers exercise authority and feedback/cache boundaries', async () => {
  const tp = env.tPaths(); fs.mkdirSync(tp.notesDir, { recursive: true });
  const value = authority(); value.residents[0].photo = 'residents/r1/profile.jpg'; value.context_epoch = contextEpoch(value); fs.writeFileSync(tp.baselineJsonFile, JSON.stringify(value));
  const service = createResidentsService(env.residentsDeps({ evergreenCutover: { nullable_wire_contract: true } }));
  expect(service.normalizeResidentPhotoSlot('bad')).toBe('profile');
  expect(service.requestedResidentPhotoSlot({ query: { slot: 'bad' }, body: {} })).toBeNull();
  await expect(service.clearBaselineResidentPhotoReference(tp, 'r1', 'profile')).resolves.toBe(true);
  await expect(service.clearBaselineResidentPhotoQuality(tp, 'r1', 'profile')).resolves.toBe(false);
  expect(service.safeResidentId('../bad')).toBeNull();
  expect(service.residentPhotoRelativePath('r1', 'head')).toBe('residents/r1/head.jpg');
  expect(service.residentPhotoUrl).toBeUndefined();
});

test('rollback guard rejects unsafe baseline path components', () => {
  const file = path.join(root, 'unsafe', 'baseline.json');
  const calls = [];
  const fakeFs = {
    lstatSync: value => {
      calls.push(value);
      if (value === file) return { isFile: () => true, isSymbolicLink: () => false };
      return { isSymbolicLink: () => value.endsWith('link') };
    },
    realpathSync: value => value,
    readFileSync: () => '{}'
  };
  const make = target => createEvergreenRollbackGuard({ fs: fakeFs, loadRegistry: () => ({ terrariums: [{ id: 'r' }] }), getTerrariumPaths: () => ({ baselineJsonFile: target }) });
  expect(() => make(path.join(root, 'link', 'baseline.json')).assertNoVersionedAuthority()).toThrow(expect.objectContaining({ code: 'EVERGREEN_ROLLBACK_AUTHORITY_UNAVAILABLE' }));
  const outside = path.join(root, 'outside.json');
  const outsideFs = { ...fakeFs, realpathSync: value => value === outside ? path.join(root, '..', 'outside.json') : value };
  expect(() => createEvergreenRollbackGuard({ fs: outsideFs, loadRegistry: () => ({ terrariums: [{ id: 'r' }] }), getTerrariumPaths: () => ({ baselineJsonFile: outside }) }).assertNoVersionedAuthority()).toThrow(expect.objectContaining({ code: 'EVERGREEN_ROLLBACK_AUTHORITY_UNAVAILABLE' }));
  expect(calls.length).toBeGreaterThan(0);
});

test('lifecycle validates malformed authority and journal/restore edge states', async () => {
  const malformed = lifecycleSetup();
  fs.writeFileSync(malformed.p.baselineJsonFile, JSON.stringify({ schema_version: 2, context_epoch: 'bad' }));
  expect(() => malformed.service.load(malformed.p)).toThrow(expect.objectContaining({ code: 'LIFECYCLE_AUTHORITY_UNAVAILABLE' }));

  const run = lifecycleSetup();
  const replayDir = `${run.p.baselineJsonFile}.lifecycle-replays`;
  fs.mkdirSync(replayDir, { recursive: true });
  fs.writeFileSync(path.join(replayDir, 'bad.json'), '{}');
  await expect(run.service.completeRestoreLocked(run.p, run.initial.context_epoch)).rejects.toMatchObject({ code: 'LIFECYCLE_DURABLE_STATE_CORRUPT' });

  const journals = `${run.p.baselineJsonFile}.lifecycle-journals`;
  fs.mkdirSync(journals, { recursive: true });
  fs.writeFileSync(path.join(journals, 'bad.json'), '{}');
  await expect(run.service.recoverLocked(run.p)).rejects.toMatchObject({ code: 'LIFECYCLE_DURABLE_STATE_CORRUPT' });
});

test('lock injected failures cover startup busy and release races', async () => {
  const dir = path.join(root, 'startup-busy.lock');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'owner.json'), JSON.stringify({ pid: 1, start_ticks: 'x', token: 'x', leaseUntil: '2000-01-01T00:00:00.000Z' }));
  await expect(withFileMutationLock(dir, () => 'no', { fsImpl: fs, startupRecovery: true, nowMs: () => 2000000000000, isOwnerAlive: () => true })).rejects.toThrow();

  const release = path.join(root, 'release-race.lock');
  const raceFs = { ...fs, renameSync: (from, to) => { fs.renameSync(from, to); if (from === release) fs.mkdirSync(release); } };
  await expect(withFileMutationLock(release, () => 'ok', { fsImpl: raceFs, token: 'mine' })).resolves.toBe('ok');
});

test('rollback guard closes registry and final path durability matrix', () => {
  const missing = createEvergreenRollbackGuard({ fs, loadRegistry: () => { throw Object.assign(new Error(), { code: 'ENOENT' }); }, getTerrariumPaths: () => ({}) });
  expect(missing.assertNoVersionedAuthority()).toEqual({ checked: 0 });
  const reference = createEvergreenRollbackGuard({ fs, loadRegistry: () => ({ terrariums: [{ id: 'r', role: 'reference' }] }), getTerrariumPaths: () => ({}) });
  expect(reference.assertNoVersionedAuthority()).toEqual({ checked: 0 });
  const file = path.join(root, 'matrix', 'baseline.json');
  fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, '{}');
  const make = fake => createEvergreenRollbackGuard({ fs: fake, loadRegistry: () => ({ terrariums: [{ id: 'r' }] }), getTerrariumPaths: () => ({ baselineJsonFile: file }) });
  expect(() => make({ ...fs, lstatSync: () => ({ isFile: () => false, isSymbolicLink: () => false }) }).assertNoVersionedAuthority()).toThrow(expect.objectContaining({ code: 'EVERGREEN_ROLLBACK_AUTHORITY_UNAVAILABLE' }));
  expect(() => make({ ...fs, lstatSync: value => ({ isFile: () => true, isSymbolicLink: () => value === file }) }).assertNoVersionedAuthority()).toThrow(expect.objectContaining({ code: 'EVERGREEN_ROLLBACK_AUTHORITY_UNAVAILABLE' }));
  expect(() => make({ ...fs, realpathSync: value => value === file ? path.join(root, '..', 'escape.json') : value }).assertNoVersionedAuthority()).toThrow(expect.objectContaining({ code: 'EVERGREEN_ROLLBACK_AUTHORITY_UNAVAILABLE' }));
});

test('lifecycle closes authority, journal, replay, and remove IO faults', async () => {
  const absent = lifecycleSetup({ fs: { ...fs, readFileSync: () => { throw Object.assign(new Error(), { code: 'ENOENT' }); } } });
  expect(() => absent.service.load(absent.p)).toThrow(expect.objectContaining({ code: 'LIFECYCLE_AUTHORITY_UNAVAILABLE' }));
  const malformed = lifecycleSetup(); fs.writeFileSync(malformed.p.baselineJsonFile, 'bad');
  expect(() => malformed.service.load(malformed.p)).toThrow(expect.objectContaining({ code: 'LIFECYCLE_AUTHORITY_UNAVAILABLE' }));
  const badRead = lifecycleSetup({ fs: { ...fs, readFileSync: () => { throw Object.assign(new Error(), { code: 'EIO' }); } } });
  expect(() => badRead.service.load(badRead.p)).toThrow(expect.objectContaining({ code: 'LIFECYCLE_AUTHORITY_UNAVAILABLE' }));
  const run = lifecycleSetup();
  await expect(run.service.completeRestoreLocked(run.p, run.initial.context_epoch)).resolves.toMatchObject({ restored: true });
  const removeFs = { ...fs, unlinkSync: () => { throw Object.assign(new Error(), { code: 'EACCES' }); } };
  const removeRun = lifecycleSetup({ fs: removeFs });
  expect(() => removeRun.service.hasPendingRepair(removeRun.p)).not.toThrow();
  const journalDir = `${run.p.baselineJsonFile}.lifecycle-journals`;
  fs.mkdirSync(journalDir, { recursive: true }); fs.writeFileSync(path.join(journalDir, 'bad.json'), '{}');
  await expect(run.service.recoverLocked(run.p)).rejects.toMatchObject({ code: 'LIFECYCLE_DURABLE_STATE_CORRUPT' });
});

test('lifecycle closes committed recovery and restore cleanup branches', async () => {
  let fail = false;
  const writer = (file, value) => { if (fail && file.endsWith('baseline.json')) throw Object.assign(new Error('replace'), { replacementVisible: true }); fs.writeFileSync(file, value); };
  const run = lifecycleSetup({ writer, syncRegistryPrimaryResident: () => { throw new Error('derived'); } });
  const body = { operation_id: OP, expected_context_epoch: run.initial.context_epoch, resident_id: 'r1', reason: 'other' };
  await expect(run.service.operate({ tPaths: run.p, operation: 'archive', body })).rejects.toMatchObject({ committed: true });
  const journal = path.join(`${run.p.baselineJsonFile}.lifecycle-journals`, `${OP}.json`);
  fail = true;
  await expect(run.service.recoverLocked(run.p)).rejects.toMatchObject({ committed: true, repair_status: 'required' });
  fail = false;
  fs.writeFileSync(path.join(`${run.p.lifecycleReplays || run.p.baselineJsonFile}.lifecycle-replays`, `${OP}.json`), '{}');
  await expect(run.service.recoverLocked(run.p)).rejects.toMatchObject({ code: 'LIFECYCLE_DURABLE_STATE_CORRUPT' });
  expect(fs.existsSync(journal)).toBe(true);
});

test('lifecycle startup and registry defaults remain fail closed', async () => {
  const run = lifecycleSetup({ generateBaselineMarkdown: undefined, generateMarkdown: undefined, lock: async (_dir, fn) => fn() });
  await expect(run.service.recover(run.p)).resolves.toEqual({ pending: false });
  const invalid = lifecycleSetup({ mutateRegistryDurably: async callback => callback({ terrariums: [] }) });
  await expect(invalid.service.operate({ tPaths: invalid.p, operation: 'archive', body: { operation_id: OP, expected_context_epoch: invalid.initial.context_epoch, resident_id: 'r1', reason: 'other' } })).rejects.toMatchObject({ code: 'LIFECYCLE_REGISTRY_TARGET_MISSING' });
});

test('ora-34 scenario 5 covers lifecycle defaults, authority migration guards, and recovery enumeration', async () => {
  const run = lifecycleSetup({ generateBaselineMarkdown: undefined, generateMarkdown: undefined, lock: async (_dir, fn) => fn() });
  expect(run.service.load(run.p)).toEqual(run.initial);
  const v1Bad = lifecycleSetup();
  fs.writeFileSync(v1Bad.p.baselineJsonFile, JSON.stringify({ ...v1Bad.initial, schema_version: 1, context_epoch: 'bad' }));
  expect(() => v1Bad.service.load(v1Bad.p)).toThrow(expect.objectContaining({ code: 'LIFECYCLE_AUTHORITY_UNAVAILABLE' }));
  const absent = lifecycleSetup({ fs: { ...fs, readdirSync: file => {
    if (String(file).includes('lifecycle-journals')) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    return fs.readdirSync(file);
  } } });
  await expect(absent.service.recoverLocked(absent.p)).resolves.toEqual({ pending: false });
});

test('ora-34 scenario 6 covers lifecycle journal validation and derived publication edges', async () => {
  const published = [];
  const mutate = jest.fn(async callback => {
    const result = await callback({ terrariums: [{ id: 'r' }, { id: 'other' }] });
    result.publish(result.registry, item => published.push(item));
    return result.registry;
  });
  const run = lifecycleSetup({ mutateRegistryDurably: mutate, generateBaselineMarkdown: () => Buffer.from('md') });
  const body = { operation_id: OP, expected_context_epoch: run.initial.context_epoch, resident: { id: 'r2', name: ' R2 ', species: ' frog ' }, primary: true };
  await expect(run.service.operate({ tPaths: run.p, operation: 'create', body })).resolves.toMatchObject({ ok: true });
  expect(published[0]).toMatchObject({ resident: 'R2', species: 'frog' });
  const bad = lifecycleSetup({ fs: { ...fs, readdirSync: file => {
    if (String(file).includes('lifecycle-journals')) throw Object.assign(new Error('denied'), { code: 'EACCES' });
    return fs.readdirSync(file);
  } } });
  await expect(bad.service.recoverLocked(bad.p)).rejects.toMatchObject({ code: 'LIFECYCLE_DURABLE_STATE_CORRUPT' });
});

test('ora-34 scenario 7 covers committed replacement-visible recovery and replay mismatch', async () => {
  let replace = false;
  const run = lifecycleSetup({ writer: (file, value) => {
    if (replace && file === run.p.baselineJsonFile) throw Object.assign(new Error('visible'), { replacementVisible: true });
    fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, value);
  }, syncRegistryPrimaryResident: () => { throw new Error('derived'); } });
  await expect(run.service.operate({ tPaths: run.p, operation: 'archive', body: { operation_id: OP, expected_context_epoch: run.initial.context_epoch, resident_id: 'r1', reason: 'other' } })).rejects.toMatchObject({ committed: true });
  replace = true;
  await expect(run.service.recoverLocked(run.p)).rejects.toMatchObject({ committed: true, repair_status: 'required' });
});

test('ora-34 scenario 8 covers restore replay cleanup and marker removal failures', async () => {
  const run = lifecycleSetup({ syncRegistryPrimaryResident: () => {} });
  const result = await run.service.operate({ tPaths: run.p, operation: 'archive', body: { operation_id: OP, expected_context_epoch: run.initial.context_epoch, resident_id: 'r1', reason: 'other' } });
  const replay = path.join(`${run.p.baselineJsonFile}.lifecycle-replays`, `${OP}.json`);
  fs.writeFileSync(`${run.p.baselineFile}.regeneration-required`, '1');
  await expect(run.service.completeRestoreLocked(run.p, result.context_epoch)).resolves.toMatchObject({ restored: true });
  expect(fs.existsSync(replay)).toBe(true);
  const bad = lifecycleSetup({ fs: { ...fs, unlinkSync: file => {
    if (String(file).endsWith('.regeneration-required')) throw Object.assign(new Error('denied'), { code: 'EACCES' });
    return fs.unlinkSync(file);
  } } });
  await expect(bad.service.completeRestoreLocked(bad.p, bad.initial.context_epoch)).rejects.toMatchObject({ code: 'EACCES' });
});

test('ora-34 scenario 9 covers lifecycle mutation race and startup owner fallback', async () => {
  const run = lifecycleSetup({ fs: { ...fs, readFileSync: (file, ...args) => {
    if (file === run.p.baselineJsonFile && args[0] === undefined) return Buffer.from('{}');
    return fs.readFileSync(file, ...args);
  } } });
  await expect(run.service.operate({ tPaths: run.p, operation: 'archive', body: { operation_id: OP, expected_context_epoch: run.initial.context_epoch, resident_id: 'r1', reason: 'other' } })).rejects.toBeDefined();
  const startup = lifecycleSetup({ lock: async (_dir, fn, options) => { expect(options.startupRecovery).toBe(true); return fn(); } });
  await expect(startup.service.recoverAtStartup(startup.p)).resolves.toEqual({ pending: false });
});

test('ora-34 scenario 10 covers resident authority/photo fallback branches', async () => {
  const tp = env.tPaths(); fs.mkdirSync(tp.notesDir, { recursive: true });
  const service = createResidentsService(env.residentsDeps());
  expect(service.clearBaselineResidentPhotoReference({ ...tp, baselineJsonFile: path.join(tp.notesDir, 'missing.json') }, 'r1', 'profile')).toBe(false);
  expect(service.clearBaselineResidentPhotoQuality({ ...tp, baselineJsonFile: path.join(tp.notesDir, 'missing-quality.json') }, 'r1', 'profile')).toBe(false);
  fs.writeFileSync(tp.baselineJsonFile, JSON.stringify(authority()));
  expect(service.clearBaselineResidentPhotoReference(tp, 'r1', 'profile')).toBe(false);
});
