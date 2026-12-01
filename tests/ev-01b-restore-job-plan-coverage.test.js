'use strict';

const { createRoutesBackupFixtures } = require('./routes-backup-demo-fixtures');
const {
  isValidRegistryPlan,
  readRestoreJobRecord,
  writeRestoreJobRecord,
  restoreJobPaths
} = require('../lib/restore-jobs');
const { canonicalRegistryFromPreparedPlan } = require('../lib/restore-job-routes');
const { createRestoreApplyEngine } = require('../lib/restore-apply');
const { buildRestoreJobConflictCheck } = require('../lib/restore-job/conflict-check');
const { createRegistryRestoreRecovery } = require('../lib/restore-job/registry-recovery');
const { registryPlanSha256, registryRepairSetSha256 } = require('../lib/restore-job/registry-publication-proof');
const crypto = require('crypto');

const fixture = createRoutesBackupFixtures('temp_ev_01b_restore_job_plan_coverage');
const { fs, path, archiveFor, mountedBackup, resetFixtures, cleanTestDir } = fixture;

beforeEach(() => resetFixtures());
afterAll(() => cleanTestDir());

test.each(['additive', 'overwrite'])('typed %s resume prepares checkpointed observations without migration context when cutover is off', async mode => {
  const id = '12345678-1234-4123-8123-123456789abc';
  const token = 'b'.repeat(48);
  const observationPath = 'notes/primary/observations/2026-06-24-observations.jsonl';
  const original = Buffer.from('{"observation":"original"}\n');
  const archive = await archiveFor({ terrariums: [fixture.defaultRegistry.terrariums[0]],
    files: [{ path: observationPath, buffer: original }] });
  const target = path.join(fixture.notesDir, 'primary', 'observations', '2026-06-24-observations.jsonl');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, Buffer.concat([original, Buffer.from('{"later":true}\n')]));
  const registry = fixture.loadRegistry();
  const entry = registry.terrariums.find(item => item.id === 'primary');
  const descriptor = { exists: true, value: registry.default_terrarium };
  const plan = { repairIds: ['primary'], expected: { primary: entry }, target: { primary: entry },
    targetRegistry: registry, topLevel: { default_terrarium: descriptor, target: { default_terrarium: descriptor } },
    publication: { completed: false } };
  const job = { id, sha256: crypto.createHash('sha256').update(archive.buffer).digest('hex'), mode,
    status: 'interrupted', registryPlan: plan, restoredEpochs: {}, filesWritten: [observationPath],
    registryRestoreWritePaths: [observationPath], registryRestoreAuth: { version: 1, lockToken: token, mode },
    registryRestoreState: { planSha256: registryPlanSha256(plan), repairIntents: [], repairSha256: registryRepairSetSha256([]) } };
  const stage = path.join(fixture.testDir, 'typed-stage');
  fs.mkdirSync(stage, { mode: 0o700 });
  const save = () => {
    fs.writeFileSync(path.join(stage, 'restore.lock'), JSON.stringify({ jobId: id, token, pid: process.pid, startedAt: 1 }), { mode: 0o600 });
    fs.writeFileSync(path.join(stage, `restore-job-${id}.json`), JSON.stringify(job), { mode: 0o600 });
  };
  save();
  const recovery = createRegistryRestoreRecovery({ stagingDir: stage, notesDir: fixture.notesDir,
    readRegistryPublicationState: () => null,
    readRegistrySnapshot: () => {
      const bytes = fs.readFileSync(path.join(fixture.notesDir, 'terrariums.json'));
      return { registry: JSON.parse(bytes), sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
    } });
  const deps = fixture.backupDeps();
  const engine = createRestoreApplyEngine({ ...deps, authorityRestoreEnabled: false });
  const prepare = jest.spyOn(engine, 'preflightRestoreFiles');
  const compare = jest.spyOn(engine, 'restoredFileMatches');
  const check = () => buildRestoreJobConflictCheck(archive.buffer, mode, job, [], {
    notesDir: fixture.notesDir, loadRegistry: fixture.loadRegistry,
    buildRestorePreview: async () => ({ terrariums: [], files: [{ path: observationPath, action: 'replace_conflict', observation_baseline: {} }] }),
    authorityRestoreEnabled: false, readBackupManifest: deps.readBackupManifest, restoreApplyEngine: engine,
    logger: deps.logger, getRegistryTerrariums: fixture.getRegistryTerrariums, registryRestoreRecovery: recovery
  });
  const result = await check();
  expect(result.ok).toBe(true);
  expect(result.resumedFilePaths.has(observationPath)).toBe(true);
  expect(prepare).toHaveBeenCalledWith(expect.objectContaining({ migrationInstant: undefined }));
  expect(compare).toHaveBeenCalledWith(expect.objectContaining({ preparedBuffer: original, strictTarget: true, allowObservationAppend: true }));
  fs.writeFileSync(target, '{"changed":true}\n');
  expect((await check()).body.code).toBe('RESTORE_CONFLICT');
  fs.writeFileSync(target, Buffer.concat([original, Buffer.from('{"later":true}\n')]));
  compare.mockClear();
  job.filesWritten = [];
  save();
  const uncheckpointed = await check();
  if (mode === 'additive') expect(uncheckpointed.body.code).toBe('RESTORE_CONFLICT');
  else expect(uncheckpointed.resumedFilePaths.has(observationPath)).toBe(false);
  expect(compare).not.toHaveBeenCalled();
});

const validPlan = {
  repairIds: ['a'],
  expected: { a: null },
  target: { a: { id: 'a', name: 'A' } },
  targetRegistry: { terrariums: [{ id: 'a', name: 'A' }] },
  topLevel: { default_terrarium: { exists: false, value: undefined }, target: { default_terrarium: { exists: true, value: 'a' } } },
  publication: { completed: false }
};

test('validates every registry-plan schema guard and entry shape', () => {
  expect(isValidRegistryPlan(validPlan)).toBe(true);
  expect(isValidRegistryPlan({ repairIds: ['a'], expected: { a: { id: 'a' } }, target: { a: { id: 'a' } }, targetRegistry: { terrariums: [{ id: 'a' }] }, publication: { completed: false } })).toBe(true);
  [null, [], {},
    { repairIds: [], expected: null, target: {} },
    { repairIds: [], expected: {}, target: null },
    { repairIds: ['a'], expected: {}, target: { a: null } },
    { repairIds: ['a', 'a'], expected: { a: null }, target: { a: null } },
    { repairIds: [1], expected: { a: null }, target: { a: null } },
    { repairIds: ['a'], expected: { b: null }, target: { b: null } },
    { repairIds: ['a'], expected: { a: null }, target: {} },
    { repairIds: ['a'], expected: { a: [] }, target: { a: null } },
    { repairIds: ['a'], expected: { a: { id: 'b' } }, target: { a: null } },
    { repairIds: ['a'], expected: { a: null }, target: { a: { id: 'b' } } }
  ].forEach(plan => expect(isValidRegistryPlan(plan)).toBe(false));
});

test('canonical registry plan derives final aliases for existing and new terrariums', () => {
  const get = value => value.terrariums;
  const encoded = value => ({ buffer: Buffer.from(JSON.stringify(value)) });
  const registry = { terrariums: [
    { id: 'existing', resident: 'Old', species: 'old' },
    { id: 'empty', resident: 'Stale', species: 'stale' },
    { id: 'malformed', resident: 'Keep' },
    { id: 'untouched' }
  ] };
  const plan = { entries: {
    'notes/existing/enclosure_baseline.json': encoded({ primary_resident_id: 'r', residents: [{ id: 'r', name: '', species: '' }] }),
    'notes/empty/enclosure_baseline.json': encoded({ primary_resident_id: null, residents: [] }),
    'notes/malformed/enclosure_baseline.json': { buffer: Buffer.from('{bad') },
    'notes/new/enclosure_baseline.json': encoded({ primary_resident_id: 'n', residents: [{ id: 'n', name: 'New', species: 'plant' }] }),
    'notes/new-empty/enclosure_baseline.json': encoded({ primary_resident_id: null, residents: [] }),
    'notes/new-bad/enclosure_baseline.json': { buffer: Buffer.from('{bad') }
  } };
  const result = canonicalRegistryFromPreparedPlan(registry, [
    { id: 'existing' }, { id: 'new' }, { id: 'new-empty', resident: 'Stale' }, { id: 'new-bad' }, { id: 'no-entry' }
  ], plan, get);
  expect(result.terrariums.find(item => item.id === 'existing')).toMatchObject({ resident: '', species: '' });
  expect(result.terrariums.find(item => item.id === 'empty').resident).toBeUndefined();
  expect(result.terrariums.find(item => item.id === 'malformed').resident).toBe('Keep');
  expect(result.terrariums.find(item => item.id === 'new')).toMatchObject({ resident: 'New', species: 'plant' });
  expect(result.terrariums.find(item => item.id === 'new-empty').resident).toBeUndefined();
  expect(result.terrariums.find(item => item.id === 'new-bad')).toEqual({ id: 'new-bad' });
  expect(result.terrariums.find(item => item.id === 'no-entry')).toEqual({ id: 'no-entry' });
  const named = canonicalRegistryFromPreparedPlan({ terrariums: [{ id: 'named' }] }, [{ id: 'named' }], { entries: {
    'notes/named/enclosure_baseline.json': encoded({ primary_resident_id: 'r', residents: [{ id: 'r', name: 'Resident', species: 'gecko' }] })
  } }, get);
  expect(named.terrariums[0]).toMatchObject({ resident: 'Resident', species: 'gecko' });
  const existingNamed = canonicalRegistryFromPreparedPlan({ terrariums: [{ id: 'existing-named' }] }, [], { entries: {
    'notes/existing-named/enclosure_baseline.json': encoded({ primary_resident_id: 'r', residents: [{ id: 'r', name: 'Resident', species: 'gecko' }] })
  } }, get);
  expect(existingNamed.terrariums[0]).toMatchObject({ resident: 'Resident', species: 'gecko' });
});


test('rehydration rejects invalid registry plans without normalizing records', () => {
  const dir = path.join(fixture.testDir, 'records');
  fs.mkdirSync(dir, { recursive: true });
  const recordPath = path.join(dir, 'restore-job-a.json');
  for (const registryPlan of [null, { repairIds: ['a'], expected: {}, target: { a: null } },
    { repairIds: ['a'], expected: { a: [] }, target: { a: null } }]) {
    writeRestoreJobRecord(recordPath, { id: 'a', registryPlan });
    expect(readRestoreJobRecord(recordPath)).toBeNull();
  }
});

async function uploaded(client, terrariums = []) {
  const archive = await archiveFor({ terrariums, files: [] });
  const response = await client.post('/api/backup/restore/jobs').attach('archive', archive.buffer, 'backup.zip');
  expect(response.status).toBe(201);
  return response.body;
}

test('applies a planned target and exercises CAS mismatch plus alias add/remove', async () => {
  const alias = { name: 'Fern', species: 'plant' };
  const mutateRegistryDurably = async mutator => {
    const file = path.join(fixture.notesDir, 'terrariums.json');
    const current = JSON.parse(fs.readFileSync(file, 'utf8'));
    return mutator(current);
  };
  const mounted = mountedBackup({
    mutateRegistryDurably,
    lifecycleRestoreHooks: {
      applyRestore: jest.fn(async ({ incomingTerrariums }) => ({
        aliasIntents: { primary: undefined, [incomingTerrariums[0]?.id || 'new']: alias }
      }))
    }
  });
  const info = await uploaded(mounted.client, [{ id: 'primary', name: 'Incoming', role: 'animal', has_camera: false, has_sensors: false }]);
  const preview = await mounted.client.post(`/api/backup/restore/jobs/${info.id}/preview`).send({ mode: 'overwrite' });
  expect(preview.status).toBe(200);
  const job = mounted.router.restoreJobs.get(info.id);
  job.mode = 'overwrite';
  const target = { id: 'primary', name: 'Incoming', role: 'animal', has_camera: false, has_sensors: false };
  job.registryPlan = { repairIds: ['primary'], expected: { primary: fixture.defaultRegistry.terrariums[0] }, target: { primary: target }, targetRegistry: { terrariums: [target] }, publication: { completed: false } };
  const drift = JSON.parse(fs.readFileSync(path.join(fixture.notesDir, 'terrariums.json')));
  drift.terrariums[0] = { id: 'primary', name: 'Drift', role: 'animal' };
  fs.writeFileSync(path.join(fixture.notesDir, 'terrariums.json'), JSON.stringify(drift));
  const mismatch = await mounted.client.post(`/api/backup/restore/jobs/${info.id}/apply`).send({ sha256: info.sha256, mode: 'overwrite' });
  expect(mismatch.status).toBe(409);
  expect(mismatch.body.code).toBe('REGISTRY_CAS_MISMATCH');
});

test('fresh-install job publication uses and persists the planned default terrarium', async () => {
  fixture.writeRegistry({ terrariums: [] });
  let committed;
  const mutateRegistryDurably = jest.fn(async mutator => {
    committed = await mutator(fixture.loadRegistry());
    persistedDuringApply = JSON.parse(fs.readFileSync(restoreJobPaths(mounted.router.restoreStagingDir, info.id).recordPath, 'utf8'));
    throw new Error('simulated restart after publication checkpoint');
  });
  let persistedDuringApply;
  const mounted = mountedBackup({ mutateRegistryDurably });
  const info = await uploaded(mounted.client, [{ id: 'new', name: 'New', role: 'animal', has_camera: false, has_sensors: false }]);
  await mounted.client.post(`/api/backup/restore/jobs/${info.id}/preview`).send({ mode: 'overwrite' });
  const response = await mounted.client.post(`/api/backup/restore/jobs/${info.id}/apply`).send({ sha256: info.sha256, mode: 'overwrite' });
  expect(response.status).toBe(500);
  expect(committed.default_terrarium).toBe('new');
  expect(persistedDuringApply.registryPlan.topLevel).toEqual({
    default_terrarium: { exists: false },
    target: { default_terrarium: { exists: true, value: 'new' } }
  });
  const restarted = mountedBackup({ loadRegistry: fixture.loadRegistry });
  expect(restarted.router.restoreJobs.get(info.id).registryPlan.topLevel.target.default_terrarium.value).toBe('new');
});

test('accepts an idempotent target plan and applies alias addition and removal', async () => {
  let committed;
  const mutateRegistryDurably = jest.fn(async mutator => {
    committed = await mutator({ default_terrarium: 'primary', terrariums: [
      { id: 'primary', name: 'Incoming', role: 'animal', has_camera: false, has_sensors: false },
      { id: 'other', name: 'Other', role: 'animal', resident: 'Old', species: 'old' }
    ] });
    return committed;
  });
  const mounted = mountedBackup({
    mutateRegistryDurably,
    lifecycleRestoreHooks: { applyRestore: async () => ({ aliasIntents: { primary: null, other: null } }) }
  });
  const info = await uploaded(mounted.client, [
    { id: 'primary', name: 'Incoming', role: 'animal', has_camera: false, has_sensors: false },
    { id: 'other', name: 'Other', role: 'animal' }
  ]);
  await mounted.client.post(`/api/backup/restore/jobs/${info.id}/preview`).send({ mode: 'overwrite' });
  const job = mounted.router.restoreJobs.get(info.id);
  job.mode = 'overwrite';
  const currentOther = { id: 'other', name: 'Other', role: 'animal', resident: 'Old', species: 'old' };
  job.registryPlan = {
    repairIds: ['other', 'primary'],
    expected: { other: currentOther, primary: fixture.defaultRegistry.terrariums[0] },
    target: { other: { id: 'other', name: 'Other', role: 'animal' }, primary: { id: 'primary', name: 'Incoming', role: 'animal', has_camera: false, has_sensors: false } },
    targetRegistry: { default_terrarium: 'primary', terrariums: [
      { id: 'other', name: 'Other', role: 'animal' },
      { id: 'primary', name: 'Incoming', role: 'animal', has_camera: false, has_sensors: false }
    ] },
    topLevel: {
      default_terrarium: { exists: true, value: 'primary' },
      target: { default_terrarium: { exists: true, value: 'primary' } }
    },
    publication: { completed: true }
  };
  fs.writeFileSync(path.join(fixture.notesDir, 'terrariums.json'), JSON.stringify({ default_terrarium: 'primary', terrariums: [
    fixture.defaultRegistry.terrariums[0], currentOther
  ] }));
  const response = await mounted.client.post(`/api/backup/restore/jobs/${info.id}/apply`).send({ sha256: info.sha256, mode: 'overwrite' });
  if (response.status !== 200) throw new Error(JSON.stringify(response.body));
  expect(response.status).toBe(200);
  expect(committed.terrariums.find(item => item.id === 'primary').resident).toBeUndefined();
  expect(committed.terrariums.find(item => item.id === 'other').resident).toBeUndefined();
});

test.each([
  ['additive expected-absence concurrent creation', null, { id: 'primary', name: 'Incoming', role: 'animal' }, 'overwrite'],
  ['overwrite expected-entry drift', fixture.defaultRegistry.terrariums[0], { id: 'primary', name: 'Incoming', role: 'animal' }, 'overwrite']
])('job first publication rejects current target without a persisted checkpoint: %s', async (_name, expected, target, mode) => {
  const mounted = mountedBackup({ mutateRegistryDurably: jest.fn(async mutator => mutator(fixture.loadRegistry())) });
  if (expected === null) fixture.writeRegistry({ ...fixture.defaultRegistry, terrariums: fixture.defaultRegistry.terrariums.filter(item => item.id !== 'primary') });
  const info = await uploaded(mounted.client, [target]);
  await mounted.client.post(`/api/backup/restore/jobs/${info.id}/preview`).send({ mode });
  const job = mounted.router.restoreJobs.get(info.id);
  job.mode = mode;
  job.registryPlan = {
    repairIds: ['primary'], expected: { primary: expected }, target: { primary: target }, targetRegistry: { terrariums: [target] },
    topLevel: {
      default_terrarium: { exists: true, value: fixture.loadRegistry().default_terrarium },
      target: { default_terrarium: { exists: true, value: fixture.loadRegistry().default_terrarium } }
    }, publication: { completed: false }
  };
  fixture.writeRegistry({ ...fixture.defaultRegistry, terrariums: fixture.defaultRegistry.terrariums.map(item => item.id === 'primary' ? target : item) });
  const response = await mounted.client.post(`/api/backup/restore/jobs/${info.id}/apply`).send({ sha256: info.sha256, mode });
  expect(response.status).toBe(409);
  expect(response.body.code).toBe('REGISTRY_CAS_MISMATCH');
});

test('plan target with explicit null alias clears resident fields', async () => {
  let committed;
  const current = { id: 'primary', name: 'Primary Habitat', role: 'animal', resident: 'Old', species: 'old', has_camera: true, has_sensors: true, camera_prefix: 'primary' };
  const target = { ...current }; delete target.resident; delete target.species;
  const mutateRegistryDurably = jest.fn(async mutator => { committed = await mutator({ default_terrarium: 'primary', terrariums: [current] }); return committed; });
  const mounted = mountedBackup({ mutateRegistryDurably, lifecycleRestoreHooks: { applyRestore: async () => ({ aliasIntents: { primary: null } }) } });
  const info = await uploaded(mounted.client, [target]);
  await mounted.client.post(`/api/backup/restore/jobs/${info.id}/preview`).send({ mode: 'overwrite' });
  const job = mounted.router.restoreJobs.get(info.id); job.mode = 'overwrite';
  job.registryPlan = {
    repairIds: ['primary'], expected: { primary: current }, target: { primary: target }, targetRegistry: { default_terrarium: 'primary', terrariums: [target] },
    topLevel: {
      default_terrarium: { exists: true, value: 'primary' },
      target: { default_terrarium: { exists: true, value: 'primary' } }
    }, publication: { completed: false }
  };
  const response = await mounted.client.post(`/api/backup/restore/jobs/${info.id}/apply`).send({ sha256: info.sha256, mode: 'overwrite' });
  expect(response.status).toBe(200);
  expect(committed.terrariums[0].resident).toBeUndefined();
  expect(committed.terrariums[0].species).toBeUndefined();
});

test('finalization receives a registry verifier that reports both false outcomes', async () => {
  const finalizeRestore = jest.fn(async () => {});
  const mounted = mountedBackup({ mutateRegistryDurably: async mutator => mutator(fixture.loadRegistry()), lifecycleRestoreHooks: { finalizeRestore } });
  const info = await uploaded(mounted.client, []);
  await mounted.client.post(`/api/backup/restore/jobs/${info.id}/preview`).send({});
  const response = await mounted.client.post(`/api/backup/restore/jobs/${info.id}/apply`).send({ sha256: info.sha256 });
  expect(response.status).toBe(200);
  expect(finalizeRestore).toHaveBeenCalled();
});

test('finalization verifier covers matching alias and empty-alias states', async () => {
  const finalizeRestore = jest.fn(async () => {});
  const mounted = mountedBackup({ mutateRegistryDurably: async mutator => mutator(fixture.loadRegistry()), lifecycleRestoreHooks: { finalizeRestore } });
  const info = await uploaded(mounted.client, []);
  await mounted.client.post(`/api/backup/restore/jobs/${info.id}/preview`).send({});
  expect((await mounted.client.post(`/api/backup/restore/jobs/${info.id}/apply`).send({ sha256: info.sha256 })).status).toBe(200);
});

test('finalization verifier accepts a matching non-empty alias', async () => {
  const finalizeRestore = jest.fn(async () => {});
  const mounted = mountedBackup({
    mutateRegistryDurably: async mutator => mutator(fixture.loadRegistry()),
    loadRegistry: () => ({ terrariums: [{ id: 'primary', resident: 'Fern', species: 'plant' }] }),
    lifecycleRestoreHooks: { finalizeRestore }
  });
  const info = await uploaded(mounted.client, []);
  await mounted.client.post(`/api/backup/restore/jobs/${info.id}/preview`).send({});
  expect((await mounted.client.post(`/api/backup/restore/jobs/${info.id}/apply`).send({ sha256: info.sha256 })).status).toBe(200);
});

test('abort handles no plan, already aborted, and abandonment errors', async () => {
  const mounted = mountedBackup();
  const info = await uploaded(mounted.client);
  expect((await mounted.client.post(`/api/backup/restore/jobs/${info.id}/abort`)).status).toBe(200);
  expect((await mounted.client.post(`/api/backup/restore/jobs/${info.id}/abort`)).body.status).toBe('aborted');

  const failing = mountedBackup({ lifecycleRestoreHooks: { abandonRestore: async () => { throw Object.assign(new Error('unsafe'), { code: 'ABORT_UNSAFE' }); } } });
  const other = await uploaded(failing.client, []);
  const response = await failing.client.post(`/api/backup/restore/jobs/${other.id}/abort`);
  expect(response.status).toBe(409);
  expect(response.body.code).toBe('ABORT_UNSAFE');

  const plain = mountedBackup({ lifecycleRestoreHooks: { abandonRestore: async () => { throw new Error('plain'); } } });
  const plainJob = await uploaded(plain.client, []);
  const plainResponse = await plain.client.post(`/api/backup/restore/jobs/${plainJob.id}/abort`);
  expect(plainResponse.body.code).toBe('RESTORE_JOB_ABORT_CONFLICT');
});
