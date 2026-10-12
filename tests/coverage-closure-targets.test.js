'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createEvergreenRollbackGuard } = require('../lib/evergreen-rollback-guard');
const lock = require('../lib/fs-mutation-lock');
const ownerFile = dir => path.join(dir, 'owner.json');
const { createResidentContextReader, residentContextError } = require('../lib/resident-context-read');
const { createBaselineActivationService } = require('../lib/baseline-activation');
const { buildDemoFixtures } = require('../lib/demo-fixtures');
const { demoWorkspacePaths } = require('../lib/demo-workspace');
const { materializeArcadiaScenario } = require('../lib/arcadia/materialize-workspace');
const { contextEpoch } = require('../lib/occupancy-authority');

describe('evergreen rollback guard coverage', () => {
  test('checks empty, reference, legacy, missing, unreadable, and versioned entries', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rollback-guard-'));
    const file = id => path.join(root, `${id}.json`);
    const validAuthority = { schema_version: 1, primary_resident_id: 'r1', residents: [{ id: 'r1', active: true }], periods: [{ resident_id: 'r1', start_at: '2026-01-01T00:00:00.000Z', end_at: null, primary: true }], installation_timezone: 'UTC', provenance: { source: 'test' } };
    validAuthority.context_epoch = contextEpoch(validAuthority);
    fs.writeFileSync(file('legacy'), JSON.stringify({ schema_version: 0 }));
    const paths = id => ({ baselineJsonFile: file(id) });
    const guard = createEvergreenRollbackGuard({ fs, loadRegistry: () => ({ terrariums: [
      { id: 'reference', role: 'reference' }, { id: 'legacy' }, { id: 'missing' }
    ] }), getTerrariumPaths: paths });
    // Missing paths exercise the ENOENT branch without requiring a placeholder file.
    expect(guard.assertNoVersionedAuthority()).toEqual({ checked: 2 });
    fs.writeFileSync(file('legacy'), JSON.stringify(validAuthority));
    expect(() => guard.assertNoVersionedAuthority()).toThrow(/forbidden/);
    fs.writeFileSync(file('legacy'), '{bad');
    expect(() => guard.assertNoVersionedAuthority()).toThrow(/Cannot verify rollback safety/);
    const unavailable = createEvergreenRollbackGuard({ fs, loadRegistry: () => { throw new Error('no registry'); }, getTerrariumPaths: paths });
    expect(() => unavailable.assertNoVersionedAuthority()).toThrow(/strict registry/);
    expect(createEvergreenRollbackGuard({ fs, loadRegistry: () => ({ terrariums: [] }), getTerrariumPaths: paths }).assertNoVersionedAuthority()).toEqual({ checked: 0 });
    fs.rmSync(root, { recursive: true, force: true });
  });
});

describe('filesystem mutation lock closure', () => {
  let root;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-closure-')); });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  test('covers helpers, release races, fallback removal, and owner write failure', async () => {
    const dir = path.join(root, 'x.lock');
    const racedFs = { ...fs, renameSync: () => { throw new Error('race'); } };
    await expect(lock.withFileMutationLock(dir, async () => 'held', { fsImpl: racedFs })).resolves.toBe('held');
    expect(fs.existsSync(dir)).toBe(true); // failed release does not delete an unverified contender
    fs.rmSync(dir, { recursive: true });
    await lock.withFileMutationLock(dir, async () => {
      expect(lock.ownerInfo(dir).token).toEqual(expect.any(String));
    });
    expect(fs.existsSync(dir)).toBe(false);
    const legacyDir = path.join(root, 'legacy.lock');
    const legacyFs = { ...fs, rmSync: undefined };
    await lock.withFileMutationLock(legacyDir, async () => 'legacy', { fsImpl: legacyFs });
    expect(fs.existsSync(legacyDir)).toBe(false);
    const badFs = { ...fs, writeFileSync: () => { throw new Error('disk full'); } };
    await expect(lock.withFileMutationLock(path.join(root, 'bad.lock'), async () => {}, { fsImpl: badFs })).rejects.toThrow('disk full');
  });

  test('reclaims legacy stale locks, handles tombstone races, and supports sync API', async () => {
    const dir = path.join(root, 'stale.lock'); fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, 'owner.json'), 'not-json');
    const old = new Date(0); fs.utimesSync(dir, old, old);
    await expect(lock.withFileMutationLock(dir, async () => 'ok', { nowMs: () => 100000, staleMs: 1 })).resolves.toBe('ok');
    const syncDir = path.join(root, 'sync.lock');
    expect(lock.withFileMutationLockSync(syncDir, () => 42, { token: 'sync' })).toBe(42);
    expect(fs.existsSync(syncDir)).toBe(false);
    const busyDir = path.join(root, 'busy-sync.lock'); fs.mkdirSync(busyDir);
    expect(() => lock.withFileMutationLockSync(busyDir, () => {}, { timeoutMs: 1 })).toThrow(/Filesystem mutation lock/);
  });

  test('release never removes a successor and restores a raced tombstone through the public lock API', async () => {
    const dir = path.join(root, 'release-successor.lock');
    await lock.withFileMutationLock(dir, async () => {
      fs.writeFileSync(ownerFile(dir), JSON.stringify({ token: 'successor' }));
    });
    expect(lock.ownerInfo(dir).token).toBe('successor');
    fs.rmSync(dir, { recursive: true });
    const racingFs = { ...fs, renameSync(from, to) {
      fs.renameSync(from, to);
      if (from === dir) fs.writeFileSync(ownerFile(to), JSON.stringify({ token: 'new-owner' }));
    } };
    await lock.withFileMutationLock(dir, async () => 'completed', { fsImpl: racingFs });
    expect(lock.ownerInfo(dir).token).toBe('new-owner');
    expect(fs.readdirSync(root)).toEqual(['release-successor.lock']);
  });

  test('covers stale-lock stat, tombstone restore, contender, and sync non-EEXIST failures', async () => {
    const vanishedDir = path.join(root, 'vanished.lock'); fs.mkdirSync(vanishedDir);
    const vanishedFs = { ...fs, statSync: () => { throw Object.assign(new Error('gone'), { code: 'ENOENT' }); } };
    await expect(lock.withFileMutationLock(vanishedDir, async () => {}, { fsImpl: vanishedFs })).rejects.toMatchObject({ code: 'FILE_LOCK_BUSY' });

    const tombDir = path.join(root, 'tomb.lock'); fs.mkdirSync(tombDir); fs.writeFileSync(path.join(tombDir, 'owner.json'), JSON.stringify({ token: 'old', leaseUntil: new Date(0).toISOString() }));
    const raceFs = { ...fs }; let renamed = false;
    raceFs.renameSync = (from, to) => { fs.renameSync(from, to); renamed = true; if (from === tombDir) fs.mkdirSync(tombDir); };
    await expect(lock.withFileMutationLock(tombDir, async () => {}, { fsImpl: raceFs, nowMs: () => 1000, staleMs: 1 })).rejects.toMatchObject({ code: 'FILE_LOCK_BUSY' });
    expect(renamed).toBe(true);

    const badSync = { ...fs, mkdirSync: (...args) => { if (String(args[0]).endsWith('sync-fail.lock')) throw Object.assign(new Error('mkdir denied'), { code: 'EACCES' }); return fs.mkdirSync(...args); } };
    expect(() => lock.withFileMutationLockSync(path.join(root, 'sync-fail.lock'), () => {}, { fsImpl: badSync })).toThrow('mkdir denied');
  });

  test('covers sync defaults, explicit stale timeout, and environments without Atomics.wait', () => {
    const defaultDir = path.join(root, 'sync-default.lock');
    expect(lock.withFileMutationLockSync(defaultDir, () => 'default')).toBe('default');

    const staleDir = path.join(root, 'sync-stale-option.lock');
    expect(lock.withFileMutationLockSync(staleDir, () => 'custom', { staleMs: 1000 })).toBe('custom');

    const retryDir = path.join(root, 'sync-no-atomics.lock');
    let lockAttempts = 0;
    const retryFs = { ...fs, mkdirSync(target, options) {
      if (target === retryDir && lockAttempts++ === 0) throw Object.assign(new Error('held'), { code: 'EEXIST' });
      return fs.mkdirSync(target, options);
    } };
    const wait = Atomics.wait;
    Atomics.wait = undefined;
    try {
      expect(lock.withFileMutationLockSync(retryDir, () => 'retried', { fsImpl: retryFs, timeoutMs: 1000 })).toBe('retried');
    } finally {
      Atomics.wait = wait;
    }
  });

  test('startup recovery reclaims a dead owner, refuses a live owner, and fails closed on malformed ownership', () => {
    const dir = path.join(root, 'startup-recovery.lock');
    fs.mkdirSync(dir); fs.writeFileSync(ownerFile(dir), JSON.stringify({
      pid: 99999, start_ticks: 'dead', token: 'old', leaseUntil: new Date(0).toISOString()
    }));
    expect(lock.withFileMutationLockSync(dir, () => 'reclaimed', {
      startupRecovery: true, nowMs: () => 1000, isOwnerAlive: () => false
    })).toBe('reclaimed');

    const live = path.join(root, 'startup-live.lock');
    fs.mkdirSync(live); fs.writeFileSync(ownerFile(live), JSON.stringify({
      pid: 1, start_ticks: 'ticks', token: 'live', leaseUntil: new Date(0).toISOString()
    }));
    expect(() => lock.withFileMutationLockSync(live, () => {}, {
      startupRecovery: true, isOwnerAlive: () => true
    })).toThrow(/Filesystem mutation lock/);

    const malformed = path.join(root, 'startup-malformed.lock');
    fs.mkdirSync(malformed); fs.writeFileSync(ownerFile(malformed), '{bad');
    expect(() => lock.withFileMutationLockSync(malformed, () => {}, { startupRecovery: true, isOwnerAlive: () => false })).toThrow(/Filesystem mutation lock/);
  });

  test('startup recovery refuses a token/owner race after tombstoning', () => {
    const dir = path.join(root, 'startup-race.lock');
    fs.mkdirSync(dir); fs.writeFileSync(ownerFile(dir), JSON.stringify({
      pid: 9, start_ticks: 'ticks', token: 'old', leaseUntil: new Date(0).toISOString()
    }));
    const raceFs = { ...fs, renameSync(from, to) {
      fs.renameSync(from, to);
      if (from === dir) fs.writeFileSync(ownerFile(to), JSON.stringify({
        pid: 9, start_ticks: 'ticks', token: 'new', leaseUntil: new Date(0).toISOString()
      }));
    } };
    expect(() => lock.withFileMutationLockSync(dir, () => {}, { startupRecovery: true, fsImpl: raceFs, nowMs: () => 1000, isOwnerAlive: () => false })).toThrow(/Filesystem mutation lock/);
    expect(fs.existsSync(dir)).toBe(true);
  });

  test('covers startup recovery defaults, unknown liveness, invalid leases, and canonical contender preservation', () => {
    const invalid = path.join(root, 'invalid-lease.lock'); fs.mkdirSync(invalid);
    fs.writeFileSync(ownerFile(invalid), JSON.stringify({ pid: 1, start_ticks: 'x', token: 'x', leaseUntil: 'bad' }));
    expect(() => lock.withFileMutationLockSync(invalid, () => {}, { startupRecovery: true })).toThrow(/Filesystem mutation lock/);

    const future = path.join(root, 'future-unknown.lock'); fs.mkdirSync(future);
    fs.writeFileSync(ownerFile(future), JSON.stringify({ pid: 1, start_ticks: 'x', token: 'x', leaseUntil: new Date(Date.now() + 60000).toISOString() }));
    expect(() => lock.withFileMutationLockSync(future, () => {}, { startupRecovery: true, nowMs: () => Date.now() })).toThrow(/Filesystem mutation lock/);

    const occupied = path.join(root, 'occupied-canonical.lock'); fs.mkdirSync(occupied);
    fs.writeFileSync(ownerFile(occupied), JSON.stringify({ pid: 1, start_ticks: 'x', token: 'x', leaseUntil: new Date(0).toISOString() }));
    const occupiedFs = { ...fs, renameSync(from, to) {
      fs.renameSync(from, to);
      if (from === occupied) {
        fs.mkdirSync(occupied);
        fs.writeFileSync(ownerFile(to), JSON.stringify({ pid: 1, start_ticks: 'x', token: 'other', leaseUntil: new Date(0).toISOString() }));
      }
    } };
    expect(() => lock.withFileMutationLockSync(occupied, () => {}, { startupRecovery: true, fsImpl: occupiedFs, nowMs: () => 1000, isOwnerAlive: () => false })).toThrow(/Filesystem mutation lock/);

    const busy = path.join(root, 'startup-busy.lock'); fs.mkdirSync(busy);
    fs.writeFileSync(ownerFile(busy), JSON.stringify({ pid: 1, start_ticks: 'x', token: 'x', leaseUntil: 'bad' }));
    expect(() => lock.withFileMutationLockSync(busy, () => {}, { startupRecovery: true })).toThrow(/Filesystem mutation lock/);
  });

  test('startup recovery handles rename failure, owner death despite renewed lease, and Atomics waiting', () => {
    const renameFailure = path.join(root, 'startup-rename-failure.lock'); fs.mkdirSync(renameFailure);
    fs.writeFileSync(ownerFile(renameFailure), JSON.stringify({ pid: 2, start_ticks: 'x', token: 'x', leaseUntil: new Date(0).toISOString() }));
    expect(() => lock.withFileMutationLockSync(renameFailure, () => {}, { startupRecovery: true, fsImpl: { ...fs, renameSync: () => { throw new Error('race'); } }, nowMs: () => 1000, isOwnerAlive: () => false })).toThrow(/Filesystem mutation lock/);

    const renewed = path.join(root, 'startup-renewed-dead.lock'); fs.mkdirSync(renewed);
    fs.writeFileSync(ownerFile(renewed), JSON.stringify({ pid: 3, start_ticks: 'x', token: 'x', leaseUntil: new Date(0).toISOString() }));
    const renewedFs = { ...fs, renameSync(from, to) {
      fs.renameSync(from, to);
      if (from === renewed) fs.writeFileSync(ownerFile(to), JSON.stringify({ pid: 3, start_ticks: 'x', token: 'x', leaseUntil: new Date(60_000).toISOString() }));
    } };
    expect(lock.withFileMutationLockSync(renewed, () => 'reclaimed', { startupRecovery: true, fsImpl: renewedFs, nowMs: () => 1000, isOwnerAlive: () => false })).toBe('reclaimed');

    const retryDir = path.join(root, 'sync-atomics-wait.lock');
    let attempts = 0;
    const retryFs = { ...fs, mkdirSync(target, options) {
      if (target === retryDir && attempts++ === 0) throw Object.assign(new Error('held'), { code: 'EEXIST' });
      return fs.mkdirSync(target, options);
    } };
    expect(lock.withFileMutationLockSync(retryDir, () => 'waited', { fsImpl: retryFs, timeoutMs: 1000 })).toBe('waited');
  });
});

describe('resident context projection closure', () => {
  const project = createResidentContextReader().project;
  test('projects invalid, active, metadata, provenance, and bounded reasons', () => {
    expect(project()).toEqual({ outcome: 'unavailable', reason: 'invalid_context' });
    expect(project({ outcome: 'active', reason: 'x'.repeat(200), context_epoch: 'e', resident_id: 42,
      resident: { id: 'r', name: 'R', species: 'fern', ignored: 'x' },
      provenance: { source: 's', boundary: 'b', migration_instant: 'm', ignored: 'x' } })).toEqual({
      outcome: 'active', reason: 'x'.repeat(120), context_epoch: 'e', resident_id: '42',
      resident: { id: 'r', name: 'R', species: 'fern' }, provenance: { source: 's', boundary: 'b', migration_instant: 'm' }
    });
    expect(project({ outcome: 'active', resident: { id: null, name: null, species: null }, provenance: {} })).toEqual({ outcome: 'active', resident: {} });
    expect(project({ outcome: 'not_applicable', reason: 'reason' })).toEqual({ outcome: 'not_applicable', reason: 'reason' });
    expect(project({ outcome: 'unavailable', reason: 3, provenance: { ignored: true } })).toEqual({ outcome: 'unavailable' });
    expect(project({ outcome: 'active', resident: 'not-an-object' })).toEqual({ outcome: 'active' });
    expect(residentContextError({ outcome: 'ambiguous', reason: '' }).body.reason).toBe('overlapping_occupancy');
  });
});

describe('baseline and Arcadia closure', () => {
  test('rejects unsupported legacy shape and wraps migration failures', async () => {
    const service = createBaselineActivationService({
      capabilities: { baseline_migration: true }, fs: { readFileSync: () => Buffer.from('{}') },
      loadRegistry: () => ({ terrariums: [{ id: 'a' }] }), getTerrariumPaths: () => ({ baselineJsonFile: '/notes/a/baseline.json' }),
      notesDir: '/notes', generateBaselineMarkdown: () => '', persistBaseline: () => {}, mutateRegistryDurably: async () => {}
    });
    await expect(service.activate()).rejects.toMatchObject({ code: 'BASELINE_UNSUPPORTED' });
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'activation-closure-'));
    fs.mkdirSync(path.join(root, 'a'));
    fs.writeFileSync(path.join(root, 'a', 'baseline.json'), JSON.stringify({ resident: { id: 'r' } }));
    const failing = createBaselineActivationService({
      capabilities: { baseline_migration: true }, fs,
      loadRegistry: () => ({ terrariums: [{ id: 'a' }] }), getTerrariumPaths: () => ({ baselineJsonFile: path.join(root, 'a', 'baseline.json') }),
      notesDir: root, persistBaseline: () => { throw new Error('migrate failed'); }, mutateRegistryDurably: async () => {}
    });
    await expect(failing.activate()).rejects.toMatchObject({ code: 'BASELINE_ACTIVATION_FAILED' });
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('maps activation manifest publication failures through the typed wrapper', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'activation-publish-'));
    const file = path.join(root, 'a', 'baseline.json'); fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ resident: { id: 'r' } }));
    const service = createBaselineActivationService({
      capabilities: { baseline_migration: true }, fs, notesDir: root,
      loadRegistry: () => ({ terrariums: [{ id: 'a' }] }), getTerrariumPaths: () => ({ terrariumId: 'a', baselineJsonFile: file }),
      persistBaseline: () => {}, generateBaselineMarkdown: () => '',
      mutateRegistryDurably: async mutator => { const result = await mutator({ terrariums: [{ id: 'a' }] }); result.publish(result.registry, () => { throw new Error('manifest failed'); }); }
    });
    await expect(service.activate()).rejects.toMatchObject({ code: 'BASELINE_ACTIVATION_FAILED' });
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('covers non-zoned evidence and invalid generated authority', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'arcadia-closure-'));
    const scenario = buildDemoFixtures({ anchorDate: '2026-03-15' });
    scenario.baseline = { residents: [{ id: 'bad', active: 'yes' }], primary_resident_id: 'bad' };
    expect(() => materializeArcadiaScenario(demoWorkspacePaths(root), scenario)).toThrow(/invalid/);
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('covers Arcadia materialization write failures and default high-resolution window', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'arcadia-write-fail-'));
    const scenario = buildDemoFixtures({ anchorDate: '2026-03-15' });
    delete scenario.meta.options.highResolutionDays;
    const original = fs.writeFileSync;
    fs.writeFileSync = () => { throw new Error('write failed'); };
    try { expect(() => materializeArcadiaScenario(demoWorkspacePaths(root), scenario)).toThrow('write failed'); }
    finally { fs.writeFileSync = original; fs.rmSync(root, { recursive: true, force: true }); }
  });
});
