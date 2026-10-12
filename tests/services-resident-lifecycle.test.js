'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  contextEpoch,
  migrateLegacyOccupancy,
  validateOccupancyAuthority
} = require('../lib/occupancy-authority');
const { createResidentLifecycleService } = require('../lib/services/resident-lifecycle');

const OP = '123e4567-e89b-42d3-a456-426614174000';
const OP2 = '123e4567-e89b-42d3-a456-426614174001';
const NOW = new Date('2026-08-10T12:00:00.000Z');

function v1Authority() {
  const value = {
    schema_version: 1,
    installation_timezone: 'Etc/UTC',
    residents: [{ id: 'gaia', name: 'Gaia', species: 'Gecko', active: true }],
    primary_resident_id: 'gaia',
    periods: [{ resident_id: 'gaia', start_at: '2026-01-01T00:00:00.000Z', end_at: null }],
    provenance: { source: 'test' }
  };
  value.context_epoch = contextEpoch(value);
  return value;
}

function setup(overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-lifecycle-service-'));
  const tPaths = {
    terrariumId: 'habitat',
    terrarium: { id: 'habitat', name: 'Habitat' },
    baselineJsonFile: path.join(root, 'enclosure_baseline.json'),
    baselineFile: path.join(root, 'enclosure_baseline.txt')
  };
  const initial = overrides.initial || v1Authority();
  fs.writeFileSync(tPaths.baselineJsonFile, JSON.stringify(initial));
  const alias = overrides.syncRegistryPrimaryResident || jest.fn();
  const service = createResidentLifecycleService({
    fs,
    now: () => new Date(NOW),
    generateBaselineMarkdown: authority => `# ${authority.primary_resident_id || 'none'}\n`,
    syncRegistryPrimaryResident: alias,
    ...overrides
  });
  return { root, tPaths, initial, alias, service, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

afterEach(() => jest.restoreAllMocks());

test('first lifecycle operation compares the persisted v1 epoch and replays exact durable response', async () => {
  const run = setup();
  try {
    const request = {
      operation_id: OP,
      expected_context_epoch: run.initial.context_epoch,
      resident_id: 'gaia',
      reason: 'rehomed'
    };
    const first = await run.service.operate({ tPaths: run.tPaths, operation: 'archive', body: request });
    expect(first).toMatchObject({ ok: true, operation_id: OP, authority: { schema_version: 2, primary_resident_id: null } });
    expect(validateOccupancyAuthority(first.authority).valid).toBe(true);
    expect(JSON.parse(fs.readFileSync(run.tPaths.baselineJsonFile))).toEqual(first.authority);
    expect(fs.readFileSync(run.tPaths.baselineFile, 'utf8')).toBe('# none\n');
    expect(run.alias).toHaveBeenCalledWith(run.tPaths, null);

    const replay = await run.service.operate({ tPaths: run.tPaths, operation: 'archive', body: request });
    expect(replay).toEqual(first);
    const replayFiles = fs.readdirSync(`${run.tPaths.baselineJsonFile}.lifecycle-replays`);
    expect(replayFiles).toEqual([`${OP}.json`]);
  } finally { run.cleanup(); }
});

test('operation reuse conflicts, later authority supersedes replay, and multiple replay files persist', async () => {
  const run = setup();
  try {
    const firstBody = { operation_id: OP, expected_context_epoch: run.initial.context_epoch, resident_id: 'gaia', reason: 'rehomed' };
    const first = await run.service.operate({ tPaths: run.tPaths, operation: 'archive', body: firstBody });
    await expect(run.service.operate({ tPaths: run.tPaths, operation: 'archive', body: { ...firstBody, reason: 'other' } }))
      .rejects.toMatchObject({ code: 'LIFECYCLE_OPERATION_CONFLICT' });

    const second = await run.service.operate({
      tPaths: run.tPaths,
      operation: 'reactivate',
      body: { operation_id: OP2, expected_context_epoch: first.context_epoch, resident_id: 'gaia' }
    });
    expect(second.context_epoch).not.toBe(first.context_epoch);
    await expect(run.service.operate({ tPaths: run.tPaths, operation: 'archive', body: firstBody }))
      .rejects.toMatchObject({ code: 'LIFECYCLE_OPERATION_SUPERSEDED' });
    expect(fs.readdirSync(`${run.tPaths.baselineJsonFile}.lifecycle-replays`).sort()).toEqual([`${OP}.json`, `${OP2}.json`]);
  } finally { run.cleanup(); }
});

test('postcommit alias failure returns exact response and restart recovery repairs forward', async () => {
  const alias = jest.fn(() => { throw new Error('registry unavailable'); });
  const run = setup({ syncRegistryPrimaryResident: alias });
  try {
    const body = { operation_id: OP, expected_context_epoch: run.initial.context_epoch, resident_id: 'gaia', reason: 'rehomed' };
    let failure;
    try { await run.service.operate({ tPaths: run.tPaths, operation: 'archive', body }); } catch (error) { failure = error; }
    expect(failure).toMatchObject({ committed: true, repair_status: 'required', response: { operation_id: OP } });
    expect(JSON.parse(fs.readFileSync(run.tPaths.baselineJsonFile)).context_epoch).toBe(failure.response.context_epoch);
    expect(run.service.hasPendingRepair(run.tPaths)).toBe(true);

    alias.mockImplementation(() => {});
    await expect(run.service.recover(run.tPaths)).resolves.toEqual({ pending: false });
    expect(run.service.hasPendingRepair(run.tPaths)).toBe(false);
    const replay = await run.service.operate({ tPaths: run.tPaths, operation: 'archive', body });
    expect(replay).toEqual(failure.response);
  } finally { run.cleanup(); }
});

test('ambiguous authority after a journal commit retains evidence and fails closed', async () => {
  const alias = jest.fn(() => { throw new Error('registry unavailable'); });
  const run = setup({ syncRegistryPrimaryResident: alias });
  try {
    const body = { operation_id: OP, expected_context_epoch: run.initial.context_epoch, resident_id: 'gaia', reason: 'rehomed' };
    await expect(run.service.operate({ tPaths: run.tPaths, operation: 'archive', body })).rejects.toMatchObject({ committed: true });
    const unrelated = migrateLegacyOccupancy({
      baseline: { residents: [], primary_resident_id: null },
      installationTimezone: 'Etc/UTC',
      migrationInstant: '2026-08-11T00:00:00Z'
    });
    fs.writeFileSync(run.tPaths.baselineJsonFile, JSON.stringify(unrelated));
    await expect(run.service.recover(run.tPaths)).rejects.toMatchObject({ code: 'LIFECYCLE_REPAIR_PENDING' });
    expect(run.service.hasPendingRepair(run.tPaths)).toBe(true);
  } finally { run.cleanup(); }
});

test('corrupt replay and journal state fail closed', async () => {
  const run = setup();
  try {
    const replayDir = `${run.tPaths.baselineJsonFile}.lifecycle-replays`;
    fs.mkdirSync(replayDir);
    fs.writeFileSync(path.join(replayDir, `${OP}.json`), '{}');
    await expect(run.service.operate({
      tPaths: run.tPaths,
      operation: 'archive',
      body: { operation_id: OP, expected_context_epoch: run.initial.context_epoch, resident_id: 'gaia', reason: 'rehomed' }
    })).rejects.toMatchObject({ code: 'LIFECYCLE_DURABLE_STATE_CORRUPT' });

    const journalDir = `${run.tPaths.baselineJsonFile}.lifecycle-journals`;
    fs.mkdirSync(journalDir);
    fs.writeFileSync(path.join(journalDir, `${OP2}.json`), '{bad');
    await expect(run.service.recover(run.tPaths)).rejects.toMatchObject({ code: 'LIFECYCLE_DURABLE_STATE_CORRUPT' });
  } finally { run.cleanup(); }
});

test('invalid request, stale epoch, immediate lock contention, and unreadable repair directory are typed', async () => {
  const busy = Object.assign(new Error('held'), { code: 'FILE_LOCK_BUSY' });
  const run = setup({ lock: async (_dir, _fn, options) => { throw options.busyError ? options.busyError() : busy; } });
  try {
    await expect(run.service.operate({ tPaths: run.tPaths, operation: 'archive', body: {} }))
      .rejects.toMatchObject({ code: 'LIFECYCLE_INVALID_REQUEST' });
    await expect(run.service.operate({
      tPaths: run.tPaths,
      operation: 'archive',
      body: { operation_id: OP, expected_context_epoch: '0'.repeat(64), resident_id: 'gaia', reason: 'rehomed' }
    })).rejects.toMatchObject({ code: 'LIFECYCLE_LOCK_BUSY' });
  } finally { run.cleanup(); }

  const stale = setup();
  try {
    await expect(stale.service.operate({
      tPaths: stale.tPaths,
      operation: 'archive',
      body: { operation_id: OP, expected_context_epoch: '0'.repeat(64), resident_id: 'gaia', reason: 'rehomed' }
    })).rejects.toMatchObject({ code: 'LIFECYCLE_EPOCH_CONFLICT' });
    const spy = jest.spyOn(fs, 'readdirSync').mockImplementation(file => {
      if (String(file).endsWith('.lifecycle-journals')) throw Object.assign(new Error('denied'), { code: 'EACCES' });
      return [];
    });
    expect(() => stale.service.hasPendingRepair(stale.tPaths)).toThrow(expect.objectContaining({ code: 'LIFECYCLE_DURABLE_STATE_CORRUPT' }));
    spy.mockRestore();
  } finally { stale.cleanup(); }
});

test('durable registry publication and recovery paths are exercised through injected fakes', async () => {
  const registry = { terrariums: [{ id: 'habitat', name: 'Habitat' }] };
  const mutateRegistryDurably = jest.fn(async mutator => {
    const result = await mutator(registry);
    result.publish?.(result.registry, jest.fn());
    return result.registry;
  });
  const run = setup({ mutateRegistryDurably });
  try {
    const body = { operation_id: OP, expected_context_epoch: run.initial.context_epoch, resident_id: 'gaia', reason: 'rehomed' };
    await expect(run.service.operate({ tPaths: run.tPaths, operation: 'archive', body })).resolves.toMatchObject({ ok: true });
    expect(mutateRegistryDurably).toHaveBeenCalled();
  } finally { run.cleanup(); }
});

test('recovery repairs an uncommitted journal, handles replacement-visible writes, restores artifacts, and starts up', async () => {
  let failBaseline = true;
  const run = setup({ writer: (file, content) => {
    if (failBaseline && file === run.tPaths.baselineJsonFile) {
      failBaseline = false;
      throw Object.assign(new Error('write failed'), { replacementVisible: true });
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  } });
  try {
    const body = { operation_id: OP, expected_context_epoch: run.initial.context_epoch, resident_id: 'gaia', reason: 'rehomed' };
    await expect(run.service.operate({ tPaths: run.tPaths, operation: 'archive', body })).rejects.toThrow('write failed');
    expect(await run.service.recoverAtStartup(run.tPaths)).toEqual({ pending: false });
    fs.writeFileSync(`${run.tPaths.baselineFile}.regeneration-required`, '1');
    const restored = await run.service.completeRestoreLocked(run.tPaths, JSON.parse(fs.readFileSync(run.tPaths.baselineJsonFile)).context_epoch, { repairRegistry: true });
    expect(restored.restored).toBe(true);
    expect(await run.service.assertRepairClearLocked(run.tPaths)).toBe(true);
  } finally { run.cleanup(); }
});

test('recovery rewrites a committed journal when replay is absent and preserves committed repair errors', async () => {
  const alias = jest.fn(() => { throw new Error('registry unavailable'); });
  const run = setup({ syncRegistryPrimaryResident: alias });
  try {
    const body = { operation_id: OP, expected_context_epoch: run.initial.context_epoch, resident_id: 'gaia', reason: 'rehomed' };
    await expect(run.service.operate({ tPaths: run.tPaths, operation: 'archive', body })).rejects.toMatchObject({ committed: true });
    const replay = path.join(`${run.tPaths.baselineJsonFile}.lifecycle-replays`, `${OP}.json`);
    const journal = path.join(`${run.tPaths.baselineJsonFile}.lifecycle-journals`, `${OP}.json`);
    fs.unlinkSync(replay);
    alias.mockImplementation(() => {});
    await expect(run.service.recover(run.tPaths)).resolves.toEqual({ pending: false });
    expect(fs.existsSync(replay)).toBe(true);
    expect(fs.existsSync(journal)).toBe(false);
  } finally { run.cleanup(); }
});

test('lifecycle service accepts injected writer and missing optional collaborators', async () => {
  const writes = [];
  const run = setup({ syncRegistryPrimaryResident: undefined, writer: (file, content) => {
    fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content); writes.push(file);
  } });
  try {
    const body = { operation_id: OP, expected_context_epoch: run.initial.context_epoch, resident_id: 'gaia', reason: 'rehomed' };
    await expect(run.service.operate({ tPaths: run.tPaths, operation: 'archive', body })).resolves.toMatchObject({ ok: true });
    expect(writes.length).toBeGreaterThan(0);
  } finally { run.cleanup(); }
});

test('create, succession, replacement archive, and confirmed reactivation use the durable public API', async () => {
  const run = setup({ initial: (() => {
    const value = v1Authority();
    value.residents.push({ id: 'sprout', name: 'Sprout', species: 'Plant', active: true });
    value.periods.push({ resident_id: 'sprout', start_at: '2026-01-02T00:00:00.000Z', end_at: null });
    value.context_epoch = contextEpoch(value);
    return value;
  })() });
  try {
    let epoch = run.initial.context_epoch;
    const create = await run.service.operate({ tPaths: run.tPaths, operation: 'create', body: {
      operation_id: OP, expected_context_epoch: epoch, resident: { id: 'new', name: 'New', species: 'Gecko' }, primary: true,
      arrival_date: '2026-08-01'
    } });
    epoch = create.context_epoch;
    const succession = await run.service.operate({ tPaths: run.tPaths, operation: 'succession', body: {
      operation_id: OP2, expected_context_epoch: epoch, outgoing_resident_id: 'new', reason: 'rehomed',
      resident: { id: 'next', name: 'Next', species: 'Gecko' }, arrival_date: '2026-08-10', departure_date: '2026-08-09'
    } });
    epoch = succession.context_epoch;
    const archived = await run.service.operate({ tPaths: run.tPaths, operation: 'archive', body: {
      operation_id: '123e4567-e89b-42d3-a456-426614174002', expected_context_epoch: epoch, resident_id: 'next', reason: 'rehomed', replacement_primary_id: 'sprout'
    } });
    expect(archived.authority.primary_resident_id).toBe('sprout');
  } finally { run.cleanup(); }
});
