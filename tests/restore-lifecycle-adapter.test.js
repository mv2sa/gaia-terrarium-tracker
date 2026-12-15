'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createRestoreLifecycleAdapter } = require('../lib/restore-lifecycle-adapter');
const { withFileMutationLock } = require('../lib/fs-mutation-lock');

const roots = [];
afterAll(() => { roots.splice(0).forEach(root => fs.rmSync(root, { recursive: true, force: true })); });

function fixture(registry = { terrariums: [{ id: 'alpha', role: 'animal' }, { id: 'ref', role: 'reference' }] }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'restore-lifecycle-')); roots.push(root);
  const registryFile = path.join(root, 'terrariums.json'); fs.writeFileSync(registryFile, JSON.stringify(registry));
  const paths = id => ({ baselineJsonFile: path.join(root, id, 'enclosure_baseline.json'), baselineFile: path.join(root, id, 'enclosure_baseline.txt') });
  return { root, paths, load: () => JSON.parse(fs.readFileSync(registryFile, 'utf8')), registryFile };
}
function make(f, extra = {}) {
  const lifecycleService = extra.lifecycleService || {
    assertRepairClearLocked: jest.fn(),
    completeRestoreLocked: jest.fn(async (tPaths, epoch, options) => {
      const authority = JSON.parse(fs.readFileSync(tPaths.baselineJsonFile, 'utf8'));
      if (authority.context_epoch !== epoch) throw Object.assign(new Error('epoch mismatch'), { code: 'LIFECYCLE_EPOCH_CONFLICT' });
      const markdown = `# ${authority.residents?.[0]?.name || 'empty'}\n`;
      fs.writeFileSync(tPaths.baselineFile, markdown);
      if (options.repairRegistry) {
        const registry = f.load();
        const primary = authority.residents?.find(item => item.id === authority.primary_resident_id);
        registry.terrariums = registry.terrariums.map(item => {
          if (item.id !== tPaths.baselineJsonFile.split(path.sep).at(-2)) return item;
          const next = { ...item };
          if (primary) { next.resident = primary.name; next.species = primary.species; }
          else { delete next.resident; delete next.species; }
          return next;
        });
        fs.writeFileSync(f.registryFile, JSON.stringify(registry));
      }
      const primary = authority.residents?.find(item => item.id === authority.primary_resident_id);
      return { restored: true, registry_alias: primary ? { name: primary.name, species: primary.species } : null };
    })
  };
  return createRestoreLifecycleAdapter({
    fs, getTerrariumPaths: f.paths, loadRegistry: ({ strict }) => { expect(strict).toBe(true); return f.load(); },
    getRegistryTerrariums: registry => registry.terrariums || [], lifecycleService,
    mutateRegistryDurably: async fn => { const next = fn(f.load()); fs.writeFileSync(f.registryFile, JSON.stringify(next.registry)); },
    generateBaselineMarkdown: authority => `# ${authority.residents?.[0]?.name || 'empty'}\n`, ...extra, lifecycleService
  });
}
function writeAuthority(f, id = 'alpha', epoch = 'epoch-new') {
  const p = f.paths(id); fs.mkdirSync(path.dirname(p.baselineJsonFile), { recursive: true });
  fs.writeFileSync(p.baselineJsonFile, JSON.stringify({ residents: [{ id: 'r1', name: 'Fern', species: 'gecko' }], primary_resident_id: 'r1', context_epoch: epoch }));
  return p;
}

function repairBoundaryFixture({ guardRefuses = false } = {}) {
  const f = fixture();
  const events = [];
  const note = f.paths('alpha').baselineFile;
  const baseline = f.paths('alpha').baselineJsonFile;
  const journal = path.join(path.dirname(note), 'synthetic-repair-journal.json');
  const lockPath = `${f.paths('alpha').baselineJsonFile}.mutation-lock`;
  fs.mkdirSync(path.dirname(note), { recursive: true });
  fs.writeFileSync(note, 'original synthetic note\n');
  fs.writeFileSync(baseline, '{"context_epoch":"synthetic-original"}\n');
  fs.writeFileSync(journal, 'original synthetic journal\n');
  const repair = jest.fn(async () => {
    expect(fs.existsSync(lockPath)).toBe(true);
    events.push('repair');
    fs.writeFileSync(note, 'repaired synthetic note\n');
    fs.writeFileSync(baseline, '{"context_epoch":"synthetic-repaired"}\n');
    fs.writeFileSync(journal, 'repaired synthetic journal\n');
  });
  const guard = jest.fn(async () => {
    expect(fs.existsSync(lockPath)).toBe(true);
    events.push('guard');
    if (guardRefuses) throw Object.assign(new Error('synthetic guard refusal'), { code: 'SYNTHETIC_GUARD' });
  });
  const adapter = make(f, {
    lifecycleService: { assertRepairClearLocked: repair },
    lock: (file, callback, options) => withFileMutationLock(file, async () => {
      events.push('lock');
      return callback();
    }, options),
    assertSmartPlugRestoreAllowed: guard
  });
  const bytes = () => [fs.readFileSync(note), fs.readFileSync(baseline), fs.readFileSync(journal)];
  return { adapter, events, repair, guard, bytes, lockPath };
}

test('legacy apply guard refuses under lock before pending repair can change bytes', async () => {
  const { adapter, events, repair, guard, bytes } = repairBoundaryFixture({ guardRefuses: true });
  const before = bytes();
  const callback = jest.fn();
  const prepare = jest.fn(async () => { events.push('prepare'); });
  await expect(adapter.withOrderedRestoreApplyLocks({ terrariumIds: ['alpha'] }, callback, prepare))
    .rejects.toMatchObject({ code: 'SYNTHETIC_GUARD' });
  expect(bytes()).toEqual(before);
  expect(events).toEqual(['lock', 'guard']);
  expect(guard).toHaveBeenCalledTimes(1);
  expect(prepare).not.toHaveBeenCalled();
  expect(repair).not.toHaveBeenCalled();
  expect(callback).not.toHaveBeenCalled();
});

test('legacy apply guard precedes repair and callback, while preflight skips the guard', async () => {
  const { adapter, events, repair, guard } = repairBoundaryFixture();
  const callback = jest.fn(() => { events.push('callback'); });
  const prepare = jest.fn(async () => { events.push('prepare'); });
  await adapter.withOrderedRestoreApplyLocks({ terrariumIds: ['alpha'] }, callback, prepare);
  expect(events).toEqual(['lock', 'guard', 'prepare', 'repair', 'callback']);
  events.length = 0;
  guard.mockClear();
  repair.mockClear();
  await adapter.preflightRestore({ terrariumIds: ['alpha'] });
  expect(events).toEqual(['lock', 'repair']);
  expect(guard).not.toHaveBeenCalled();
  expect(repair).toHaveBeenCalledTimes(1);
});

test('guard refusal precedes the DLA step and leaves pending repair bytes unchanged', async () => {
  const { adapter, events, repair, guard, bytes } = repairBoundaryFixture({ guardRefuses: true });
  const before = bytes();
  const step = jest.fn();
  const callback = jest.fn();
  await expect(adapter.withOrderedRestoreApplyLocks({ terrariumIds: ['alpha'], requireBaselineLeaseFence: true }, callback, step))
    .rejects.toMatchObject({ code: 'SYNTHETIC_GUARD' });
  expect(events).toEqual(['lock', 'guard']);
  expect(guard).toHaveBeenCalledTimes(1);
  expect(step).not.toHaveBeenCalled();
  expect(repair).not.toHaveBeenCalled();
  expect(callback).not.toHaveBeenCalled();
  expect(bytes()).toEqual(before);
});

test('a rejected DLA step leaves pending repair bytes untouched and skips downstream work', async () => {
  const { adapter, events, repair, bytes } = repairBoundaryFixture();
  const before = bytes();
  const step = jest.fn(async () => {
    events.push('step');
    throw Object.assign(new Error('synthetic DLA failure'), { code: 'SYNTHETIC_DLA' });
  });
  const callback = jest.fn();
  await expect(adapter.withOrderedRestoreApplyLocks({ terrariumIds: ['alpha'], requireBaselineLeaseFence: true }, callback, step))
    .rejects.toMatchObject({ code: 'SYNTHETIC_DLA' });
  expect(events).toEqual(['lock', 'guard', 'step']);
  expect(step).toHaveBeenCalledTimes(1);
  expect(repair).not.toHaveBeenCalled();
  expect(callback).not.toHaveBeenCalled();
  expect(bytes()).toEqual(before);
});

test('guarded apply awaits the DLA step before repair and callback under the same lock', async () => {
  const { adapter, events, repair, lockPath } = repairBoundaryFixture();
  let release;
  let entered;
  const started = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const step = jest.fn(async () => {
    expect(fs.existsSync(lockPath)).toBe(true);
    events.push('step-start');
    entered();
    await gate;
    events.push('step-end');
  });
  const callback = jest.fn(async ({ baselineLocksHeld, assertBaselineLocksOwned }) => {
    expect(baselineLocksHeld.has('alpha')).toBe(true);
    expect(assertBaselineLocksOwned()).toBeUndefined();
    expect(fs.existsSync(lockPath)).toBe(true);
    events.push('callback');
  });
  const result = adapter.withOrderedRestoreApplyLocks({ terrariumIds: ['alpha'], requireBaselineLeaseFence: true }, callback, step);
  try {
    await started;
    expect(events).toEqual(['lock', 'guard', 'step-start']);
    expect(repair).not.toHaveBeenCalled();
    expect(callback).not.toHaveBeenCalled();
  } finally {
    release();
  }
  await result;
  expect(events).toEqual(['lock', 'guard', 'step-start', 'step-end', 'repair', 'callback']);
  expect(step).toHaveBeenCalledTimes(1);
  expect(repair).toHaveBeenCalledTimes(1);
  expect(callback).toHaveBeenCalledTimes(1);
  expect(fs.existsSync(lockPath)).toBe(false);
});

test.each(['expired', 'missing', 'malformed'])('DLA fence rejects %s owner before repair and callback', async condition => {
  const f = fixture();
  let clock = 1700000000000;
  const repair = jest.fn();
  const callback = jest.fn();
  const adapter = make(f, { nowMs: () => clock, lifecycleService: { assertRepairClearLocked: repair } });
  let entered;
  let release;
  const started = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const result = adapter.withOrderedRestoreApplyLocks(
    { terrariumIds: ['alpha'], requireBaselineLeaseFence: true }, callback,
    async () => { entered(); await gate; }
  );
  const rejected = expect(result).rejects.toMatchObject({ code: 'RESTORE_BASELINE_LOCK_LOST' });
  await started;
  const ownerFile = `${f.paths('alpha').baselineJsonFile}.mutation-lock/owner.json`;
  const owner = JSON.parse(fs.readFileSync(ownerFile, 'utf8'));
  if (condition === 'expired') clock = Date.parse(owner.leaseUntil);
  else if (condition === 'missing') fs.unlinkSync(ownerFile);
  else fs.writeFileSync(ownerFile, '{bad');
  release();
  await rejected;
  expect(repair).not.toHaveBeenCalled();
  expect(callback).not.toHaveBeenCalled();
});

test('a successor to one of two expired baseline locks survives original cleanup', async () => {
  const f = fixture({ terrariums: [{ id: 'alpha' }, { id: 'beta' }] });
  let clock = 1700000000000;
  const repair = jest.fn();
  const callback = jest.fn();
  const adapter = make(f, { nowMs: () => clock, lifecycleService: { assertRepairClearLocked: repair } });
  let entered;
  let release;
  const started = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const original = adapter.withOrderedRestoreApplyLocks(
    { terrariumIds: ['beta', 'alpha'], requireBaselineLeaseFence: true }, callback,
    async () => { entered(); await gate; }
  );
  const rejected = expect(original).rejects.toMatchObject({ code: 'RESTORE_BASELINE_LOCK_LOST' });
  await started;
  const lockDir = `${f.paths('beta').baselineJsonFile}.mutation-lock`;
  const ownerFile = path.join(lockDir, 'owner.json');
  clock = Date.parse(JSON.parse(fs.readFileSync(ownerFile, 'utf8')).leaseUntil);
  let successorEntered;
  let releaseSuccessor;
  const successorStarted = new Promise(resolve => { successorEntered = resolve; });
  const successorGate = new Promise(resolve => { releaseSuccessor = resolve; });
  const successor = withFileMutationLock(lockDir, async () => {
    successorEntered();
    await successorGate;
  }, { nowMs: () => clock });
  try {
    await successorStarted;
    const successorOwner = fs.readFileSync(ownerFile, 'utf8');
    release();
    await rejected;
    expect(fs.readFileSync(ownerFile, 'utf8')).toBe(successorOwner);
    expect(repair).not.toHaveBeenCalled();
    expect(callback).not.toHaveBeenCalled();
  } finally {
    release();
    releaseSuccessor();
    await successor;
  }
});

test('preflight deduplicates IDs, skips references, locks before asserting, and reports checked input', async () => {
  const f = fixture(); const order = []; const lifecycle = { assertRepairClearLocked: jest.fn(() => order.push('assert')) };
  const adapter = make(f, { lifecycleService: lifecycle, lock: async (_file, cb) => { order.push('lock'); return cb(); } });
  await expect(adapter.preflightRestore({ terrariumIds: ['alpha', 'alpha', 'ref', 'missing'] })).resolves.toEqual({ checked: 4 });
  expect(order).toEqual(['lock', 'assert']); expect(lifecycle.assertRepairClearLocked).toHaveBeenCalledTimes(1);
});

test.each([
  ['busy lock', async f => { const e = Object.assign(new Error('busy'), { code: 'LIFECYCLE_LOCK_BUSY' }); return make(f, { lock: async () => { throw e; } }); }, 'LIFECYCLE_LOCK_BUSY'],
  ['pending repair', async f => make(f, { lifecycleService: { assertRepairClearLocked: () => { throw Object.assign(new Error('pending'), { code: 'LIFECYCLE_REPAIR_PENDING' }); } } }), 'LIFECYCLE_REPAIR_PENDING']
])('%s is surfaced without writes', async (_name, build, code) => {
  const f = fixture(); const adapter = await build(f); await expect(adapter.preflightRestore({ terrariumIds: ['alpha'] })).rejects.toMatchObject({ code });
  expect(fs.existsSync(f.paths('alpha').baselineJsonFile)).toBe(false);
});

test('apply delegates strict replay and journal supersession to the coordinator while holding the lock', async () => {
  const f = fixture(); writeAuthority(f); const order = [];
  const lifecycleService = {
    assertRepairClearLocked: jest.fn(() => order.push('assert')),
    completeRestoreLocked: jest.fn(async (_paths, epoch) => { order.push(`complete:${epoch}`); return { registry_alias: null }; })
  };
  const adapter = make(f, { lifecycleService, lock: async (_file, callback) => { order.push('lock'); const result = await callback(); order.push('unlock'); return result; } });
  await adapter.applyRestore({ terrariumIds: ['alpha'], restoredEpochs: { alpha: 'epoch-new' } });
  expect(order).toEqual(['lock', 'assert', 'complete:epoch-new', 'unlock']);
});

test('apply returns alias intents for the single later registry transaction and does not publish directly', async () => {
  const f = fixture(); writeAuthority(f);
  const adapter = make(f); const result = await adapter.applyRestore({ terrariumIds: ['alpha'], restoredEpochs: { alpha: 'epoch-new' } });
  expect(fs.readFileSync(f.paths('alpha').baselineFile, 'utf8')).toBe('# Fern\n');
  expect(result.aliasIntents).toEqual({ alpha: { name: 'Fern', species: 'gecko' } });
  expect(f.load().terrariums[0]).toEqual({ id: 'alpha', role: 'animal' });
  const missing = fixture({ terrariums: [] }); writeAuthority(missing);
  const missingResult = await make(missing).applyRestore({ terrariumIds: ['alpha'], incomingTerrariums: [{ id: 'alpha', role: 'animal' }], restoredEpochs: { alpha: 'epoch-new' } });
  expect(missingResult.aliasIntents).toEqual({ alpha: { name: 'Fern', species: 'gecko' } });
  expect(missing.load().terrariums).toEqual([]);
});

test('apply has no epoch work for legacy restores and surfaces coordinator failures', async () => {
  const f = fixture(); const adapter = make(f); await expect(adapter.applyRestore({ terrariumIds: ['alpha'], restoredEpochs: {} })).resolves.toEqual({ checked: 0 });
  writeAuthority(f);
  const corrupt = make(f, { lifecycleService: { assertRepairClearLocked: jest.fn(), completeRestoreLocked: jest.fn(async () => { throw Object.assign(new Error('corrupt'), { code: 'LIFECYCLE_DURABLE_STATE_CORRUPT' }); }) } });
  await expect(corrupt.applyRestore({ terrariumIds: ['alpha'], restoredEpochs: { alpha: 'epoch-new' } })).rejects.toMatchObject({ code: 'LIFECYCLE_DURABLE_STATE_CORRUPT' });
  expect(() => f.paths('../escape')).not.toThrow();
});

function adapterPlanCase({ current, expected, target, targetRegistry = undefined }) {
  const f = fixture(current);
  const prepare = jest.fn();
  const adapter = make(f, { lifecycleService: { assertRepairClearLocked: jest.fn(), prepareRestoreRepairLocked: prepare } });
  const descriptor = registry => Object.prototype.hasOwnProperty.call(registry, 'default_terrarium')
    ? { exists: true, value: registry.default_terrarium } : { exists: false };
  const plan = { repairIds: ['alpha'], expected: { alpha: expected }, target: { alpha: target }, publication: { completed: false },
    topLevel: { default_terrarium: descriptor(current), target: { default_terrarium: descriptor(targetRegistry || {}) } } };
  if (targetRegistry !== undefined) plan.targetRegistry = targetRegistry;
  return { adapter, f, prepare, plan };
}

test('adapter rejects expected-absent registry creation already present before lifecycle journaling', async () => {
  const target = { id: 'alpha', role: 'animal' };
  const { adapter, prepare, plan } = adapterPlanCase({ current: { terrariums: [target] }, expected: null, target, targetRegistry: { terrariums: [target] } });
  await expect(adapter.prepareRestore({ terrariumIds: ['alpha'], restoredEpochs: { alpha: 'epoch-new' }, incomingTerrariums: [{ id: 'alpha' }], preparedPlan: { entries: { 'notes/alpha/enclosure_baseline.json': { buffer: Buffer.from(JSON.stringify({ residents: [], primary_resident_id: null })) } } }, registryPlan: plan })).rejects.toMatchObject({ code: 'REGISTRY_CAS_MISMATCH' });
  expect(prepare).not.toHaveBeenCalled();
});

test('adapter rejects non-alias metadata drift in an existing registry preimage before journaling', async () => {
  const expected = { id: 'alpha', role: 'animal', name: 'Expected' };
  const current = { ...expected, name: 'Concurrent' };
  const target = { ...expected, resident: 'Fern', species: 'gecko' };
  const { adapter, prepare, plan } = adapterPlanCase({ current: { terrariums: [current] }, expected, target, targetRegistry: { terrariums: [target] } });
  await expect(adapter.prepareRestore({ terrariumIds: ['alpha'], restoredEpochs: { alpha: 'epoch-new' }, incomingTerrariums: [{ id: 'alpha' }], preparedPlan: { entries: { 'notes/alpha/enclosure_baseline.json': { buffer: Buffer.from(JSON.stringify({ residents: [], primary_resident_id: null })) } } }, registryPlan: plan })).rejects.toMatchObject({ code: 'REGISTRY_CAS_MISMATCH' });
  expect(prepare).not.toHaveBeenCalled();
});

test('adapter rejects a registry plan without targetRegistry instead of synthesizing one', async () => {
  const target = { id: 'alpha', role: 'animal' };
  const { adapter, prepare, plan } = adapterPlanCase({ current: { terrariums: [] }, expected: null, target });
  await expect(adapter.prepareRestore({ terrariumIds: ['alpha'], restoredEpochs: { alpha: 'epoch-new' }, incomingTerrariums: [{ id: 'alpha' }], preparedPlan: { entries: { 'notes/alpha/enclosure_baseline.json': { buffer: Buffer.from(JSON.stringify({ residents: [], primary_resident_id: null })) } } }, registryPlan: plan })).rejects.toMatchObject({ code: 'LIFECYCLE_REPAIR_PENDING' });
  expect(prepare).not.toHaveBeenCalled();
});

test('adapter rejects a target entry that differs from targetRegistry beyond aliases', async () => {
  const expected = { id: 'alpha', role: 'animal' };
  const target = { id: 'alpha', role: 'animal', name: 'Target' };
  const mismatchedTargetRegistry = { terrariums: [{ id: 'alpha', role: 'animal', name: 'Different' }] };
  const { adapter, prepare, plan } = adapterPlanCase({ current: { terrariums: [expected] }, expected, target, targetRegistry: mismatchedTargetRegistry });
  await expect(adapter.prepareRestore({ terrariumIds: ['alpha'], restoredEpochs: { alpha: 'epoch-new' }, incomingTerrariums: [{ id: 'alpha' }], preparedPlan: { entries: { 'notes/alpha/enclosure_baseline.json': { buffer: Buffer.from(JSON.stringify({ residents: [], primary_resident_id: null })) } } }, registryPlan: plan })).rejects.toMatchObject({ code: 'LIFECYCLE_REPAIR_PENDING' });
  expect(prepare).not.toHaveBeenCalled();
});

test('adapter rejects live default drift before lifecycle journaling', async () => {
  const expected = { id: 'alpha', role: 'animal' };
  const target = { ...expected, resident: 'Fern', species: 'plant' };
  const { adapter, prepare, plan } = adapterPlanCase({
    current: { default_terrarium: 'concurrent', terrariums: [expected] },
    expected,
    target,
    targetRegistry: { default_terrarium: 'alpha', terrariums: [target] }
  });
  plan.topLevel.default_terrarium = { exists: true, value: 'expected' };
  await expect(adapter.prepareRestore({
    terrariumIds: ['alpha'], restoredEpochs: { alpha: 'epoch-new' }, incomingTerrariums: [{ id: 'alpha' }],
    preparedPlan: { entries: { 'notes/alpha/enclosure_baseline.json': { buffer: Buffer.from(JSON.stringify({ residents: [], primary_resident_id: null })) } } },
    registryPlan: plan
  })).rejects.toMatchObject({ code: 'REGISTRY_CAS_MISMATCH' });
  expect(prepare).not.toHaveBeenCalled();
});

test('adapter accepts an exact live default before lifecycle journaling', async () => {
  const expected = { id: 'alpha', role: 'animal' };
  const target = { ...expected, resident: 'Fern', species: 'plant' };
  const { adapter, prepare, plan } = adapterPlanCase({
    current: { default_terrarium: 'alpha', terrariums: [expected] },
    expected,
    target,
    targetRegistry: { default_terrarium: 'alpha', terrariums: [target] }
  });
  await expect(adapter.prepareRestore({
    terrariumIds: ['alpha'], restoredEpochs: { alpha: 'epoch-new' }, incomingTerrariums: [{ id: 'alpha' }],
    preparedPlan: { entries: { 'notes/alpha/enclosure_baseline.json': { buffer: Buffer.from(JSON.stringify({ residents: [], primary_resident_id: null })) } } },
    registryPlan: plan
  })).resolves.toEqual({ prepared: true });
  expect(prepare).toHaveBeenCalled();
});

test('typed restore reclaims dead-owner baseline mutation locks and fails closed on live or unverifiable owners', async () => {
  const { processStartTicks } = require('../lib/fs-mutation-lock');
  const f = fixture();
  const lockDir = `${f.paths('alpha').baselineJsonFile}.mutation-lock`;
  const binding = {
    jobId: '11111111-1111-4111-8111-111111111111',
    archiveSha256: 'a'.repeat(64),
    mode: 'additive',
    lockToken: 'b'.repeat(48),
    planSha256: 'c'.repeat(64)
  };
  const plantOwner = owner => {
    fs.rmSync(lockDir, { recursive: true, force: true });
    fs.mkdirSync(lockDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify({
      token: 'dead-token-1234',
      createdAt: new Date().toISOString(),
      leaseUntil: new Date(Date.now() + 600000).toISOString(),
      ...owner
    }), { mode: 0o600 });
  };

  // Live current-process owner must fail closed with LIFECYCLE_LOCK_BUSY
  const liveTicks = processStartTicks(process.pid, fs);
  plantOwner({ pid: process.pid, start_ticks: liveTicks });
  const liveAdapter = make(f);
  await expect(liveAdapter.withOrderedRestoreApplyLocks({
    terrariumIds: ['alpha'],
    registryRestoreBinding: binding
  }, () => 'ok', async () => {})).rejects.toMatchObject({ code: 'LIFECYCLE_LOCK_BUSY' });

  // Dead owner via mismatched start_ticks (PID reuse) is reclaimed cleanly
  plantOwner({ pid: process.pid, start_ticks: `${liveTicks}9` });
  await expect(liveAdapter.withOrderedRestoreApplyLocks({
    terrariumIds: ['alpha'],
    registryRestoreBinding: binding
  }, () => 'reclaimed-ticks', async () => {})).resolves.toBe('reclaimed-ticks');
  expect(fs.existsSync(lockDir)).toBe(false);

  // Dead owner via ENOENT on /proc/<pid>/stat + ESRCH on process.kill(pid, 0) is reclaimed cleanly
  const killSpy = jest.spyOn(process, 'kill').mockImplementation(() => {
    throw Object.assign(new Error('No such process'), { code: 'ESRCH' });
  });
  try {
    plantOwner({ pid: 99999999, start_ticks: '12345' });
    await expect(liveAdapter.withOrderedRestoreApplyLocks({
      terrariumIds: ['alpha'],
      registryRestoreBinding: binding
    }, () => 'reclaimed-dead-pid', async () => {})).resolves.toBe('reclaimed-dead-pid');
  } finally {
    killSpy.mockRestore();
  }

  // Fail-closed cases: invalid owner fields, malformed /proc stat, EACCES on /proc, missing /proc/self/stat, non-ESRCH kill, and live kill
  const cases = [
    { owner: { pid: 0, start_ticks: '123' }, readProc: () => '' },
    { owner: { pid: 4242, start_ticks: 'not-num' }, readProc: () => '' },
    { owner: { pid: 4242, start_ticks: '123' }, readProc: () => '4242 no-paren-stat' },
    { owner: { pid: 4242, start_ticks: '123' }, readProc: () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); } },
    { owner: { pid: 4242, start_ticks: '123' }, readProc: p => { throw Object.assign(new Error(p), { code: 'ENOENT' }); } },
    { owner: { pid: 4242, start_ticks: '123' }, readProc: p => (p === '/proc/self/stat' ? '1 (node) S ' + '0 '.repeat(25) : (() => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); })()), killErr: Object.assign(new Error('perm'), { code: 'EPERM' }) },
    { owner: { pid: 4242, start_ticks: '123' }, readProc: p => (p === '/proc/self/stat' ? '1 (node) S ' + '0 '.repeat(25) : (() => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); })()), killOk: true }
  ];
  for (const item of cases) {
    plantOwner(item.owner);
    const wrappedFs = Object.create(fs, {
      readFileSync: {
        value(target, ...rest) {
          if (typeof target === 'string' && target.startsWith('/proc/')) return item.readProc(target);
          return fs.readFileSync(target, ...rest);
        }
      }
    });
    const spy = jest.spyOn(process, 'kill').mockImplementation(() => {
      if (item.killErr) throw item.killErr;
      return true;
    });
    try {
      const guardAdapter = make(f, { fs: wrappedFs });
      await expect(guardAdapter.withOrderedRestoreApplyLocks({
        terrariumIds: ['alpha'],
        registryRestoreBinding: binding
      }, () => 'nope', async () => {})).rejects.toMatchObject({ code: 'LIFECYCLE_LOCK_BUSY' });
    } finally {
      spy.mockRestore();
    }
  }
  fs.rmSync(lockDir, { recursive: true, force: true });
});
