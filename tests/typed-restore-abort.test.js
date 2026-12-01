'use strict';

const { abortTypedRestore } = require('../lib/restore-job/typed-abort');
const { registryPlanSha256 } = require('../lib/restore-job/registry-publication-proof');

const clone = value => JSON.parse(JSON.stringify(value));
const hash = char => char.repeat(64);

function fixture(planned = false) {
  const token = 'a'.repeat(48);
  const registry = { terrariums: [{ id: 'one', role: 'resident' }], default_terrarium: 'one' };
  const job = { id: '12345678-1234-4123-8123-123456789abc', sha256: hash('b'), mode: 'additive',
    status: 'interrupted', filesWritten: [], registryRestoreAuth: { version: 1, lockToken: token, mode: 'additive' } };
  let intent = hash('d');
  if (planned) {
    job.registryPlan = { repairIds: ['one'], expected: { one: registry.terrariums[0] },
      target: { one: { id: 'one', role: 'resident', name: 'new' } },
      targetRegistry: { terrariums: [{ id: 'one', role: 'resident', name: 'new' }] },
      topLevel: { default_terrarium: { exists: true, value: 'one' },
        target: { default_terrarium: { exists: true, value: 'one' } } }, publication: { completed: false } };
    job.registryRestoreState = { planSha256: registryPlanSha256(job.registryPlan) };
    job.restoredEpochs = { one: hash('e') };
    job.baselineJsonSnapshots = { 'notes/one/enclosure_baseline.json': { exists: true, sha256: hash('f') } };
    job.filesWritten = ['notes/one/observations/log.jsonl'];
    job.dlaCheckpoint = { phase: 'published' };
    job.registryChange = { created: [], updated: ['one'], registry: clone(registry) };
  }
  let durable = clone(job), lock = { jobId: job.id, token }, pending = null;
  const binding = planned ? { jobId: job.id, archiveSha256: job.sha256, mode: job.mode,
    lockToken: token, planSha256: job.registryRestoreState.planSha256 } : null;
  const recovery = {
    probe: () => ({ jobId: job.id, lockToken: token, job: clone(durable), binding, pending, receipt: null,
      registrySnapshot: { registry: clone(registry), sha256: hash('c') }, abort: durable.registryRestoreAbort || null }),
    verifyAbortTerminal: (record, actual) => actual.token === token && record.status === 'aborted' &&
      record.registryRestoreAbort.cleanupCompleted === true && JSON.stringify(record) === JSON.stringify(durable)
  };
  const engine = { withRegistryRestoreAbortLocks: async (options, callback) => {
    expect(options.baselineSnapshots.one.sha256).toBe(hash('f'));
    const inspect = () => [{ terrariumId: 'one', intentSha256: intent }];
    return callback({ assertBaselineLocksOwned: () => {}, inspect, abandon: (roster, verify) => {
      for (const item of roster) { verify(item.terrariumId, item.intentSha256, binding); intent = null; }
    } });
  } };
  const releaseLock = jest.fn(actual => { expect(actual.token).toBe(token); lock = null; });
  const deps = { recovery, engine, readLock: () => lock, persistJob: value => { durable = clone(value); },
    releaseLock, getRegistryTerrariums: value => value.terrariums };
  return { job, deps, releaseLock, registry, durable: () => clone(durable), setPending: value => { pending = value; },
    foreign: () => { lock = { jobId: job.id, token: 'f'.repeat(48) }; }, removeIntent: () => { intent = null; } };
}

test('untouched typed job checkpoints abort before exact release', async () => {
  const f = fixture();
  await abortTypedRestore(f.job, f.deps);
  expect(f.job.registryRestoreAbort).toEqual({ version: 1, planSha256: null, registrySha256: hash('c'),
    repairIntents: [], cleanupCompleted: true });
  expect(f.releaseLock).toHaveBeenCalledTimes(1);
});

test('planned abort preserves committed ordinary and DLA prefixes', async () => {
  const f = fixture(true);
  await abortTypedRestore(f.job, f.deps);
  expect(f.job.filesWritten).toEqual(['notes/one/observations/log.jsonl']);
  expect(f.job.dlaCheckpoint).toEqual({ phase: 'published' });
  expect(f.job.registryChange).toEqual({ created: [], updated: ['one'], registry: f.registry });
  expect(f.job.registryRestoreAbort.repairIntents).toEqual([{ terrariumId: 'one', intentSha256: hash('d') }]);
  expect(f.releaseLock).toHaveBeenCalledTimes(1);
});

test.each(['pending', 'foreign', 'changed', 'published', 'unknown-state'])('refuses %s evidence without release', async kind => {
  const f = fixture(true);
  if (kind === 'pending') f.setPending({});
  if (kind === 'foreign') f.foreign();
  if (kind === 'changed') f.registry.terrariums[0].name = 'new';
  if (kind === 'published') {
    f.job.registryPlan.publication.completed = true;
    f.deps.persistJob(f.job);
  }
  if (kind === 'unknown-state') f.job.registryRestoreState.unknown = true;
  await expect(abortTypedRestore(f.job, f.deps)).rejects.toThrow();
  expect(f.releaseLock).not.toHaveBeenCalled();
});

test('resumes only a previously authorized missing intent', async () => {
  const f = fixture(true);
  const original = f.deps.engine.withRegistryRestoreAbortLocks;
  f.deps.engine.withRegistryRestoreAbortLocks = (options, callback) => original(options, locks => callback({
    ...locks, abandon: () => { throw new Error('simulated interruption'); }
  }));
  await expect(abortTypedRestore(f.job, f.deps)).rejects.toThrow('simulated interruption');
  expect(f.durable().status).toBe('aborting');
  f.job.status = 'interrupted';
  f.job.error = { code: 'SYNTHETIC_RESTART' };
  f.removeIntent();
  f.deps.engine.withRegistryRestoreAbortLocks = original;
  await abortTypedRestore(f.job, f.deps);
  expect(f.job.status).toBe('aborted');
  expect(f.durable().error).toBeUndefined();
  expect(f.releaseLock).toHaveBeenCalledTimes(1);
});

test('settles a durably aborted job after restart without persisting synthetic error', async () => {
  const f = fixture(true);
  f.releaseLock.mockImplementationOnce(() => { throw new Error('release interrupted'); });
  await expect(abortTypedRestore(f.job, f.deps)).rejects.toThrow('release interrupted');
  expect(f.durable().status).toBe('aborted');
  f.job.status = 'interrupted';
  f.job.error = { code: 'SYNTHETIC_RESTART' };
  await abortTypedRestore(f.job, f.deps);
  expect(f.job.status).toBe('aborted');
  expect(f.durable().error).toBeUndefined();
  expect(f.releaseLock).toHaveBeenCalledTimes(2);
});
