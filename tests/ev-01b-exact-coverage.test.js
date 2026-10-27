'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createRestoreLifecycleAdapter } = require('../lib/restore-lifecycle-adapter');
const { isValidRegistryPlan, sweepRestoreStagingDir } = require('../lib/restore-jobs');
const { createRestoreApplyEngine } = require('../lib/restore-apply');
const { createResidentLifecycleService } = require('../lib/services/resident-lifecycle');
const {
  applyRegistryPlan,
  resumedRegistryConflictMatches,
  registryEntryMatches
} = require('../lib/restore-job-routes');

const epoch = 'a'.repeat(64);
const id = 'a';

function adapter(overrides = {}) {
  const lifecycleService = {
    assertRepairClearLocked: jest.fn(),
    prepareRestoreRepairLocked: jest.fn(),
    abandonRestoreRepairLocked: jest.fn(),
    finalizeRestoreRepairLocked: jest.fn(),
    markRestorePublicationCompletedLocked: jest.fn(),
    completeRestoreLocked: jest.fn(async () => ({ registry_alias: null })),
    ...overrides
  };
  return { lifecycleService, adapter: createRestoreLifecycleAdapter({
    fs, lifecycleService, getTerrariumPaths: value => ({ baselineJsonFile: `${value}.json` }),
    getTerrariumPathsStrict: value => ({ baselineJsonFile: `${value}.json` }),
    loadRegistry: () => ({ terrariums: [{ id }] }), getRegistryTerrariums: value => value.terrariums,
    lock: async (_file, callback) => callback()
  }) };
}

test('orchestrates restore lifecycle preparation, abandonment, and finalization transitions', async () => {
  const { adapter: subject, lifecycleService } = adapter();
  const entry = { buffer: Buffer.from(JSON.stringify({ residents: [{ id: 'r', name: 'R', species: 'frog' }], primary_resident_id: 'r' })) };
  const plan = { entries: { 'notes/a/enclosure_baseline.json': entry } };
  const registryPlan = { expected: { a: { id } }, target: { a: { id } }, targetRegistry: { terrariums: [{ id }] },
    topLevel: { default_terrarium: { exists: false }, target: { default_terrarium: { exists: false } } } };
  await subject.prepareRestore({ terrariumIds: [id], restoredEpochs: { a: epoch }, preparedPlan: plan, registryPlan });
  expect(lifecycleService.prepareRestoreRepairLocked).toHaveBeenCalled();
  await expect(subject.prepareRestore({ terrariumIds: [id], restoredEpochs: { a: epoch }, preparedPlan: { entries: {} }, registryPlan })).rejects.toMatchObject({ code: 'LIFECYCLE_REPAIR_PENDING' });
  await subject.abandonRestore({ terrariumIds: [id], baselineLocksHeld: new Set([id]) });
  await subject.finalizeRestore({ terrariumIds: [id], restoredEpochs: { a: epoch }, baselineLocksHeld: new Set([id]) });
  await subject.markRestorePublicationCompleted({ terrariumIds: [id], baselineLocksHeld: new Set([id]) });
  await expect(subject.applyRestore({ terrariumIds: [id], restoredEpochs: { a: 1 } })).resolves.toEqual({ checked: 0 });
  await expect(subject.finalizeRestore({ terrariumIds: [id], restoredEpochs: { a: epoch }, baselineLocksHeld: new Set([id]) })).resolves.toBeUndefined();
  await subject.finalizeRestore({ terrariumIds: [id], restoredEpochs: { a: epoch }, verifyRegistry: () => false });
  await subject.markRestorePublicationCompleted({ terrariumIds: [id] });
});

test('registry plan validation rejects malformed top-level and target schemas', () => {
  const base = { repairIds: ['a'], expected: { a: null }, target: { a: { id: 'a' } }, targetRegistry: { terrariums: [{ id: 'a' }] }, publication: { completed: false } };
  for (const bad of [{ ...base, publication: null }, { ...base, publication: { completed: 1 } }, { ...base, topLevel: {} }, { ...base, targetRegistry: [] }, { ...base, target: { a: null } }, { ...base, expected: { a: 1 } }, { ...base, repairIds: ['a'], expected: { a: null }, target: { a: { id: 'a' } }, targetRegistry: { terrariums: [] } }]) {
    expect(isValidRegistryPlan(bad)).toBeFalsy();
  }
});

test('restore staging sweep handles missing directory, interrupted incomplete lock, and bad lock', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ev-01b-sweep-'));
  expect(sweepRestoreStagingDir(path.join(root, 'missing')).jobs).toEqual([]);
  fs.writeFileSync(path.join(root, 'restore.lock'), JSON.stringify({ jobId: 'a' }));
  expect(sweepRestoreStagingDir(root).jobs[0]).toMatchObject({ id: 'a', recoveryAbortRequired: true });
  fs.writeFileSync(path.join(root, 'restore.lock'), '{bad');
  expect(sweepRestoreStagingDir(root).jobs).toEqual([]);
  fs.rmSync(root, { recursive: true, force: true });
});

test('executes restore apply lifecycle hooks when present and safely passes when omitted', async () => {
  const base = { readZipEntryBuffer: jest.fn(), correctLegacyJsonPaths: x => ({ text: x, corrections: [] }), getRegistryTerrariums: x => x?.terrariums || [], isValidTrendDate: () => false, getLocalDateStr: () => '2026-01-01', RestorePreviewError: Error, fileTargetPath: path.join, assertNoSymlinkPathComponents: jest.fn(), assertNotAuthProtectedPath: jest.fn(), writeFileAtomic: jest.fn(), fs, path };
  const plain = createRestoreApplyEngine(base);
  await expect(plain.preflightRestoreLifecycle()).resolves.toBeNull();
  const calls = { preflightRestore: jest.fn(), applyRestore: jest.fn(), prepareRestore: jest.fn(), finalizeRestore: jest.fn(), markRestorePublicationCompleted: jest.fn(), abandonRestore: jest.fn(), withRestoreLocks: jest.fn(async (_o, cb) => cb({ baselineLocksHeld: new Set() })) };
  const hooked = createRestoreApplyEngine({ ...base, lifecycleRestoreHooks: calls });
  await hooked.preflightRestoreLifecycle({ terrariumIds: ['a', 'a'] });
  await hooked.applyRestoreLifecycle({ terrariumIds: ['a'], restoredEpochs: { a: epoch } });
  await hooked.prepareRestoreLifecycle();
  await hooked.finalizeRestoreLifecycle();
  await hooked.markRestorePublicationCompleted();
  await hooked.abandonRestoreLifecycle();
  await hooked.withRestoreLocks({}, value => value);
  expect(calls.preflightRestore).toHaveBeenCalledWith({ terrariumIds: ['a'], restoredEpochs: {} });
});

test('resident restore journal enumeration fails closed on permission errors', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ev-01b-life-'));
  const baseline = path.join(root, 'baseline.json');
  const badFs = { ...fs, readdirSync: directory => { if (directory.endsWith('.restore-repair-journals')) throw Object.assign(new Error('denied'), { code: 'EACCES' }); return fs.readdirSync(directory); } };
  const service = createResidentLifecycleService({ fs: badFs });
  expect(() => service.hasPendingRepair({ baselineJsonFile: baseline })).toThrow('Cannot enumerate restore repair journals');
  fs.rmSync(root, { recursive: true, force: true });
});

test('enforces registry plan validation against mismatched target and expected schemas', () => {
  const base = { repairIds: ['a'], expected: { a: { id: 'wrong' } }, target: { a: { id: 'a' } }, targetRegistry: { terrariums: [{ id: 'a' }] }, publication: { completed: false } };
  expect(isValidRegistryPlan(base)).toBe(false);
  expect(isValidRegistryPlan({ ...base, expected: { a: null }, target: { a: { id: 'wrong' } } })).toBe(false);
  expect(isValidRegistryPlan({ ...base, expected: { a: null }, targetRegistry: {} })).toBe(false);
  expect(isValidRegistryPlan({ ...base, expected: { a: null }, targetRegistry: { terrariums: 'bad' } })).toBe(false);
  expect(isValidRegistryPlan({ ...base, expected: { a: null }, target: { a: { id: 'a' } }, targetRegistry: { terrariums: [{ id: 'other' }] } })).toBe(false);
  expect(isValidRegistryPlan({ ...base, expected: { a: null }, target: { a: { id: 'a' } }, targetRegistry: { terrariums: [{ id: 'a' }] }, topLevel: { default_terrarium: { exists: true }, target: { default_terrarium: { exists: true } } } })).toBe(true);
  expect(isValidRegistryPlan({ ...base, expected: { a: null }, target: { a: { id: 'a' } }, targetRegistry: { terrariums: [{ id: 'a' }] } })).toBe(true);
  expect(isValidRegistryPlan({ ...base, repairIds: ['a'], expected: { a: null, b: null } })).toBe(false);
});

test('fails closed on incomplete registry plans during restore preparation', async () => {
  const calls = [];
  const subject = createRestoreLifecycleAdapter({
    fs, lifecycleService: { assertRepairClearLocked: jest.fn(), prepareRestoreRepairLocked: jest.fn(value => calls.push(value)) },
    getTerrariumPaths: value => ({ baselineJsonFile: `${value}.json` }), loadRegistry: () => ({ terrariums: [] }),
    getRegistryTerrariums: value => value?.terrariums || [], lock: async (_file, callback) => callback()
  });
  const entry = { buffer: Buffer.from(JSON.stringify({ residents: [], primary_resident_id: null })) };
  const common = { terrariumIds: ['a'], incomingTerrariums: [{ id: 'a' }], restoredEpochs: { a: epoch }, preparedPlan: { entries: { 'notes/a/enclosure_baseline.json': entry } } };
  await expect(subject.prepareRestore({ ...common, registryPlan: { expected: {}, target: { a: { id: 'a' } }, targetRegistry: { terrariums: [{ id: 'a' }] } } })).rejects.toMatchObject({ code: 'LIFECYCLE_REPAIR_PENDING' });
  await expect(subject.prepareRestore({ ...common, registryPlan: { expected: null, target: { a: null }, targetRegistry: { terrariums: [] } } })).rejects.toMatchObject({ code: 'LIFECYCLE_REPAIR_PENDING' });
  await expect(subject.prepareRestore({ ...common, registryPlan: { expected: { a: null }, target: null, targetRegistry: { terrariums: [] } } })).rejects.toMatchObject({ code: 'LIFECYCLE_REPAIR_PENDING' });
  await expect(subject.prepareRestore({ ...common, registryPlan: { expected: { a: null }, target: {}, targetRegistry: { terrariums: [] } } })).rejects.toMatchObject({ code: 'LIFECYCLE_REPAIR_PENDING' });
  await expect(subject.prepareRestore({ ...common, registryPlan: { expected: { a: null }, target: { a: null } } })).rejects.toMatchObject({ code: 'LIFECYCLE_REPAIR_PENDING' });
  await subject.prepareRestore({ ...common, registryPlan: { expected: { a: null }, target: { a: null }, targetRegistry: { terrariums: [] }, topLevel: { default_terrarium: { exists: false }, target: { default_terrarium: { exists: false } } } } });
  await expect(subject.prepareRestore({ ...common, registryPlan: { expected: { a: null }, target: { a: { id: 'a' } }, targetRegistry: { terrariums: [] } } })).rejects.toMatchObject({ code: 'LIFECYCLE_REPAIR_PENDING' });
  expect(calls).toHaveLength(1);
});

test('resident recovery accepts an already-published target without a registry write', async () => {
  const f = fixtureForRecovery();
  const target = { id: 'alpha' };
  f.service.prepareRestoreRepairLocked(f.p, { targetBytes: f.authority, expectedRegistryEntry: null, targetRegistryEntry: target });
  f.service.markRestorePublicationCompletedLocked(f.p);
  f.service.markRestorePublicationCompletedLocked(f.p);
  const mutate = jest.fn();
  const restarted = createResidentLifecycleService({ fs, loadRegistry: () => ({ terrariums: [target] }), mutateRegistryDurably: mutate });
  await expect(restarted.assertRepairClearLocked(f.p)).resolves.toBe(true);
  expect(mutate).not.toHaveBeenCalled();
});

function fixtureForRecovery() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ev-01b-recovery-'));
  const p = { terrariumId: 'alpha', terrarium: { id: 'alpha' }, baselineJsonFile: path.join(root, 'enclosure_baseline.json') };
  const authority = Buffer.from(JSON.stringify({ schema_version: 2, context_epoch: epoch, residents: [], primary_resident_id: null }));
  fs.writeFileSync(p.baselineJsonFile, authority);
  const service = createResidentLifecycleService({ fs, generateBaselineMarkdown: () => '' });
  return { p, authority, service };
}

const getTerrariums = value => value?.terrariums || [];

function completeRegistryPlan({ published = false, expectedDefault = { exists: true, value: 'old' }, targetDefault = { exists: true, value: 'new' } } = {}) {
  return {
    repairIds: ['a'],
    expected: { a: { id: 'a', name: 'Old' } },
    target: { a: { id: 'a', name: 'New' } },
    targetRegistry: { default_terrarium: targetDefault.value, terrariums: [{ id: 'a', name: 'New' }] },
    topLevel: { default_terrarium: expectedDefault, target: { default_terrarium: targetDefault } },
    publication: { completed: published }
  };
}

test('registry plan CAS covers first publication, durable resume, default removal, and conflicts', () => {
  const current = { default_terrarium: 'old', unrelated: true, terrariums: [{ id: 'a', name: 'Old' }, { id: 'other' }] };
  const first = applyRegistryPlan(current, completeRegistryPlan(), getTerrariums);
  expect(first).toMatchObject({ default_terrarium: 'new', unrelated: true });
  expect(first.terrariums).toEqual(expect.arrayContaining([{ id: 'a', name: 'New' }, { id: 'other' }]));

  const published = completeRegistryPlan({ published: true });
  expect(applyRegistryPlan({ ...current, default_terrarium: 'new', terrariums: [{ id: 'a', name: 'New' }] }, published, getTerrariums).default_terrarium).toBe('new');
  expect(() => applyRegistryPlan({ ...current, terrariums: [{ id: 'a', name: 'Drift' }] }, completeRegistryPlan(), getTerrariums)).toThrow(expect.objectContaining({ code: 'REGISTRY_CAS_MISMATCH' }));
  expect(() => applyRegistryPlan({ ...current, default_terrarium: 'drift' }, completeRegistryPlan(), getTerrariums)).toThrow(expect.objectContaining({ code: 'REGISTRY_CAS_MISMATCH' }));

  const absent = { exists: false, value: undefined };
  const removalPlan = completeRegistryPlan({ expectedDefault: absent, targetDefault: absent });
  const removed = applyRegistryPlan({ terrariums: [{ id: 'a', name: 'Old' }] }, removalPlan, getTerrariums);
  expect(removed).not.toHaveProperty('default_terrarium');
});

test('registry conflict and exact-entry helpers cover missing and matching operands', () => {
  const registry = { terrariums: [{ id: 'a', name: 'A' }] };
  expect(resumedRegistryConflictMatches({ status: 'previewed' }, 'a', registry, getTerrariums)).toBe(false);
  expect(resumedRegistryConflictMatches({ status: 'interrupted' }, 'a', registry, getTerrariums)).toBe(false);
  expect(resumedRegistryConflictMatches({ status: 'interrupted', registryChange: { registry: { terrariums: [] } } }, 'a', registry, getTerrariums)).toBe(false);
  expect(resumedRegistryConflictMatches({ status: 'interrupted', registryChange: { registry } }, 'a', { terrariums: [] }, getTerrariums)).toBe(false);
  expect(resumedRegistryConflictMatches({ status: 'interrupted', registryChange: { registry } }, 'a', registry, getTerrariums)).toBe(true);
  expect(registryEntryMatches(registry, 'a', { id: 'a', name: 'A' }, getTerrariums)).toBe(true);
  expect(registryEntryMatches(registry, 'missing', null, getTerrariums)).toBe(true);
  expect(registryEntryMatches(registry, 'missing', { id: 'missing' }, getTerrariums)).toBe(false);
});
