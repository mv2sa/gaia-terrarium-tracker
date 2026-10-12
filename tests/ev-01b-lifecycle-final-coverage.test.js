'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { contextEpoch } = require('../lib/occupancy-authority');
const { createResidentLifecycleService } = require('../lib/services/resident-lifecycle');
const { createResidentsService } = require('../lib/services/residents');
const { createResidentsTestEnv } = require('./helpers/uploads-residents-test-helpers');
const residentsEnv = createResidentsTestEnv('ev-01b-final-residents');

const OP = '123e4567-e89b-42d3-a456-426614174099';
const OP2 = '123e4567-e89b-42d3-a456-426614174098';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ev-01b-final-'));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

function authority() {
  const value = { schema_version: 1, installation_timezone: 'UTC', primary_resident_id: 'r1',
    resident: { id: 'r1', name: 'R1', species: 'frog', active: true },
    residents: [{ id: 'r1', name: 'R1', species: 'frog', active: true }],
    periods: [{ resident_id: 'r1', start_at: '2026-01-01T00:00:00.000Z', end_at: null, primary: true }],
    provenance: { source: 'test' } };
  value.context_epoch = contextEpoch(value);
  return value;
}

function setup(overrides = {}) {
  const dir = fs.mkdtempSync(path.join(root, 'run-'));
  const p = { terrariumId: 'r', terrarium: { id: 'r' }, baselineJsonFile: path.join(dir, 'baseline.json'), baselineFile: path.join(dir, 'baseline.md') };
  const initial = authority();
  fs.writeFileSync(p.baselineJsonFile, JSON.stringify(initial));
  const service = createResidentLifecycleService({ fs, now: () => new Date('2026-08-10T00:00:00.000Z'),
    generateBaselineMarkdown: () => 'markdown', ...overrides });
  return { p, initial, service };
}

async function retained(overrides = {}) {
  const run = setup({ syncRegistryPrimaryResident: () => { throw new Error('derived'); }, ...overrides });
  await expect(run.service.operate({ tPaths: run.p, operation: 'archive', body: {
    operation_id: OP, expected_context_epoch: run.initial.context_epoch, resident_id: 'r1', reason: 'other'
  } })).rejects.toMatchObject({ committed: true });
  return run;
}

async function retainedAlias() {
  const run = setup({ syncRegistryPrimaryResident: () => { throw new Error('derived'); } });
  await expect(run.service.operate({ tPaths: run.p, operation: 'create', body: {
    operation_id: OP, expected_context_epoch: run.initial.context_epoch,
    resident: { id: 'r2', name: 'R2', species: 'frog' }, primary: true
  } })).rejects.toMatchObject({ committed: true });
  return run;
}

test('retained journal mutations cover validation, pending repair, replay mismatch, and unlink failure', async () => {
  const alias = await retained();
  const journal = path.join(`${alias.p.baselineJsonFile}.lifecycle-journals`, `${OP}.json`);
  const record = JSON.parse(fs.readFileSync(journal));
  record.registry_alias = { bad: true };
  fs.writeFileSync(journal, JSON.stringify(record));
  await expect(alias.service.recoverLocked(alias.p)).rejects.toMatchObject({ code: 'LIFECYCLE_DURABLE_STATE_CORRUPT' });

  const pending = await retained();
  const pendingEpoch = JSON.parse(fs.readFileSync(pending.p.baselineJsonFile)).context_epoch;
  await expect(pending.service.completeRestoreLocked(pending.p, pendingEpoch))
    .rejects.toMatchObject({ code: 'LIFECYCLE_REPAIR_PENDING' });

  const mismatch = await retained();
  const replay = path.join(`${mismatch.p.baselineJsonFile}.lifecycle-replays`, `${OP}.json`);
  const replayRecord = JSON.parse(fs.readFileSync(replay));
  replayRecord.committed_epoch = '0'.repeat(64);
  fs.writeFileSync(replay, JSON.stringify(replayRecord));
  await expect(mismatch.service.recoverLocked(mismatch.p)).rejects.toMatchObject({ code: 'LIFECYCLE_DURABLE_STATE_CORRUPT' });

  const unlink = await retained({ fs: {
    ...fs, unlinkSync: file => { if (String(file).endsWith('.regeneration-required')) throw Object.assign(new Error('denied'), { code: 'EACCES' }); return fs.unlinkSync(file); }
  } });
  fs.writeFileSync(`${unlink.p.baselineFile}.regeneration-required`, '1');
  await expect(unlink.service.recoverLocked(unlink.p)).rejects.toMatchObject({ code: 'EACCES', committed: true });
});

test('recovery writes expected bytes, removes stale replay, and exposes lock liveness callbacks', async () => {
  let replacement = false;
  const run = await retained({ writer: (file, value) => {
    if (replacement && file === run.p.baselineJsonFile) throw Object.assign(new Error('visible'), { replacementVisible: true });
    fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, value);
  } });
  fs.writeFileSync(run.p.baselineJsonFile, Buffer.from(JSON.parse(fs.readFileSync(path.join(`${run.p.baselineJsonFile}.lifecycle-journals`, `${OP}.json`))).expected_bytes, 'base64'));
  replacement = true;
  await expect(run.service.recover(run.p)).rejects.toMatchObject({ committed: true, repair_status: 'required' });

  const clean = setup({ syncRegistryPrimaryResident: () => {} });
  const first = await clean.service.operate({ tPaths: clean.p, operation: 'archive', body: { operation_id: OP, expected_context_epoch: clean.initial.context_epoch, resident_id: 'r1', reason: 'other' } });
  await clean.service.operate({ tPaths: clean.p, operation: 'reactivate', body: { operation_id: OP2, expected_context_epoch: first.context_epoch, resident_id: 'r1' } });
  const currentEpoch = JSON.parse(fs.readFileSync(clean.p.baselineJsonFile)).context_epoch;
  await expect(clean.service.completeRestoreLocked(clean.p, currentEpoch)).resolves.toMatchObject({ restored: true });
  expect(fs.existsSync(path.join(`${clean.p.baselineJsonFile}.lifecycle-replays`, `${OP}.json`))).toBe(false);

  let options;
  const locked = setup({ lock: async (_file, callback, supplied) => { options = supplied; return callback(); } });
  await expect(locked.service.recover(locked.p)).resolves.toEqual({ pending: false });
  await expect(locked.service.recoverAtStartup(locked.p)).resolves.toEqual({ pending: false });
  expect(options.startupRecovery).toBe(true);
  expect([null, false]).toContain(options.isOwnerAlive({ pid: 1, start_ticks: 'x' }));
});

test('public operate rejects a baseline compare-and-swap race', async () => {
  const run = setup();
  let reads = 0;
  const raceFs = { ...fs, readFileSync: (file, ...args) => {
    if (file === run.p.baselineJsonFile && ++reads === 2) return Buffer.from('{}');
    return fs.readFileSync(file, ...args);
  } };
  const raced = createResidentLifecycleService({ fs: raceFs, generateBaselineMarkdown: () => 'markdown', lock: async (_f, callback) => callback() });
  await expect(raced.operate({ tPaths: run.p, operation: 'archive', body: { operation_id: OP, expected_context_epoch: run.initial.context_epoch, resident_id: 'r1', reason: 'other' } }))
    .rejects.toMatchObject({ code: 'LIFECYCLE_EPOCH_CONFLICT' });
});

test('public recovery exposes both ordinary and startup busy errors', async () => {
  const run = setup({ lock: async (_file, _callback, options) => { throw options.busyError(); } });
  await expect(run.service.recover(run.p)).rejects.toMatchObject({ code: 'LIFECYCLE_LOCK_BUSY' });
  await expect(run.service.recoverAtStartup(run.p)).rejects.toMatchObject({ code: 'LIFECYCLE_LOCK_BUSY' });
});

test('recovery propagates journal cleanup and marker unlink errors and detects valid replay mismatch', async () => {
  const cleanup = await retained();
  const cleanupFs = { ...fs, unlinkSync: file => {
    if (String(file).endsWith(`${OP}.json`) && String(file).includes('lifecycle-journals')) throw Object.assign(new Error('cleanup denied'), { code: 'EACCES' });
    return fs.unlinkSync(file);
  } };
  const cleanupService = createResidentLifecycleService({ fs: cleanupFs, now: () => new Date('2026-08-10T00:00:00.000Z'), generateBaselineMarkdown: () => 'markdown', syncRegistryPrimaryResident: () => {} });
  await expect(cleanupService.recoverLocked(cleanup.p)).rejects.toMatchObject({ code: 'EACCES', committed: true });

  const marker = await retained();
  fs.writeFileSync(`${marker.p.baselineFile}.regeneration-required`, '1');
  const markerFs = { ...fs, unlinkSync: file => {
    if (String(file).endsWith('.regeneration-required')) throw Object.assign(new Error('marker denied'), { code: 'EACCES' });
    return fs.unlinkSync(file);
  } };
  const markerService = createResidentLifecycleService({ fs: markerFs, now: () => new Date('2026-08-10T00:00:00.000Z'), generateBaselineMarkdown: () => 'markdown', syncRegistryPrimaryResident: () => {} });
  await expect(markerService.recoverLocked(marker.p)).rejects.toMatchObject({ code: 'EACCES', committed: true });

  const mismatch = await retained();
  const replayPath = path.join(`${mismatch.p.baselineJsonFile}.lifecycle-replays`, `${OP}.json`);
  const validReplay = JSON.parse(fs.readFileSync(replayPath));
  validReplay.request_fingerprint = 'f'.repeat(64);
  fs.writeFileSync(replayPath, JSON.stringify(validReplay));
  await expect(mismatch.service.recoverLocked(mismatch.p)).rejects.toMatchObject({ code: 'LIFECYCLE_DURABLE_STATE_CORRUPT', committed: true });
});

test('restore marker unlink propagates a non-missing filesystem error', async () => {
  const run = setup();
  fs.writeFileSync(`${run.p.baselineFile}.regeneration-required`, '1');
  const badFs = { ...fs, unlinkSync: file => {
    if (String(file).endsWith('.regeneration-required')) throw Object.assign(new Error('denied'), { code: 'EACCES' });
    return fs.unlinkSync(file);
  } };
  const service = createResidentLifecycleService({ fs: badFs, now: () => new Date('2026-08-10T00:00:00.000Z'), generateBaselineMarkdown: () => 'markdown' });
  await expect(service.completeRestoreLocked(run.p, run.initial.context_epoch)).rejects.toMatchObject({ code: 'EACCES' });
});

test('journal recovery removes a regeneration marker and completes derived repair', async () => {
  const run = await retained();
  fs.writeFileSync(`${run.p.baselineFile}.regeneration-required`, '1');
  const repaired = createResidentLifecycleService({ fs, now: () => new Date('2026-08-10T00:00:00.000Z'), generateBaselineMarkdown: () => 'markdown', syncRegistryPrimaryResident: () => {} });
  await expect(repaired.recoverLocked(run.p)).resolves.toEqual({ pending: false });
  expect(fs.existsSync(`${run.p.baselineFile}.regeneration-required`)).toBe(false);
});

test('lifecycle supports authority-only paths without Markdown artifacts', async () => {
  const dir = fs.mkdtempSync(path.join(root, 'authority-only-'));
  const p = { terrarium: { id: 'r' }, baselineJsonFile: path.join(dir, 'baseline.json') };
  const initial = authority();
  fs.writeFileSync(p.baselineJsonFile, JSON.stringify(initial));
  const service = createResidentLifecycleService({ fs, now: () => new Date('2026-08-10T00:00:00.000Z') });
  const result = await service.operate({ tPaths: p, operation: 'archive', body: { operation_id: OP, expected_context_epoch: initial.context_epoch, resident_id: 'r1', reason: 'other' } });
  expect(result.ok).toBe(true);
  await expect(service.completeRestoreLocked(p, result.context_epoch)).resolves.toMatchObject({ restored: true });
});

test('lifecycle uses terrarium-id fallbacks and tolerates ENOENT during journal cleanup', async () => {
  const dir = fs.mkdtempSync(path.join(root, 'id-fallback-'));
  const p = { terrariumId: 'r', baselineJsonFile: path.join(dir, 'baseline.json'), baselineFile: path.join(dir, 'baseline.md') };
  const initial = authority();
  fs.writeFileSync(p.baselineJsonFile, JSON.stringify(initial));
  let cleanup = false;
  const raceFs = { ...fs, unlinkSync: file => {
    if (cleanup && String(file).includes('lifecycle-journals')) throw Object.assign(new Error('gone'), { code: 'ENOENT' });
    return fs.unlinkSync(file);
  } };
  const service = createResidentLifecycleService({ fs: raceFs, now: () => new Date('2026-08-10T00:00:00.000Z'), generateBaselineMarkdown: (_next, terrarium) => `# ${terrarium.id}`, syncRegistryPrimaryResident: () => { throw new Error('derived'); } });
  await expect(service.operate({ tPaths: p, operation: 'archive', body: { operation_id: OP, expected_context_epoch: initial.context_epoch, resident_id: 'r1', reason: 'other' } })).rejects.toMatchObject({ committed: true });
  cleanup = true;
  const repaired = createResidentLifecycleService({ fs: raceFs, generateBaselineMarkdown: (_next, terrarium) => `# ${terrarium.id}`, syncRegistryPrimaryResident: () => {} });
  await expect(repaired.recoverLocked(p)).resolves.toEqual({ pending: false });

  const mutate = jest.fn(async callback => {
    const outcome = await callback({ terrariums: [{ id: 'r' }] });
    outcome.publish(outcome.registry, jest.fn());
    return outcome.registry;
  });
  const active = createResidentLifecycleService({ fs, now: () => new Date('2026-08-10T00:00:00.000Z'), generateBaselineMarkdown: (_next, terrarium) => `# ${terrarium.id}`, mutateRegistryDurably: mutate });
  const nextInitial = JSON.parse(fs.readFileSync(p.baselineJsonFile));
  await expect(active.operate({ tPaths: p, operation: 'reactivate', body: { operation_id: OP2, expected_context_epoch: nextInitial.context_epoch, resident_id: 'r1' } })).resolves.toMatchObject({ ok: true });
});

test('journal validation and registry publication fall back to the terrarium object id', async () => {
  const dir = fs.mkdtempSync(path.join(root, 'object-id-fallback-'));
  const p = { terrarium: { id: 'r' }, baselineJsonFile: path.join(dir, 'baseline.json'), baselineFile: path.join(dir, 'baseline.md') };
  const initial = authority();
  fs.writeFileSync(p.baselineJsonFile, JSON.stringify(initial));
  const retainedService = createResidentLifecycleService({ fs, now: () => new Date('2026-08-10T00:00:00.000Z'), generateBaselineMarkdown: () => 'markdown', syncRegistryPrimaryResident: () => { throw new Error('derived'); } });
  await expect(retainedService.operate({ tPaths: p, operation: 'archive', body: { operation_id: OP, expected_context_epoch: initial.context_epoch, resident_id: 'r1', reason: 'other' } })).rejects.toMatchObject({ committed: true });

  const published = [];
  const repaired = createResidentLifecycleService({ fs, generateBaselineMarkdown: () => 'markdown', mutateRegistryDurably: async callback => {
    const outcome = await callback({ terrariums: [{ id: 'r' }] });
    outcome.publish(outcome.registry, item => published.push(item));
    return outcome.registry;
  } });
  await expect(repaired.recoverLocked(p)).resolves.toEqual({ pending: false });
  expect(published[0].id).toBe('r');
});

test('recovery propagates a non-visible authority rewrite failure without committed metadata', async () => {
  const run = await retained();
  const journal = JSON.parse(fs.readFileSync(path.join(`${run.p.baselineJsonFile}.lifecycle-journals`, `${OP}.json`)));
  fs.writeFileSync(run.p.baselineJsonFile, Buffer.from(journal.expected_bytes, 'base64'));
  const service = createResidentLifecycleService({ fs, writer: () => { throw new Error('rewrite failed'); }, generateBaselineMarkdown: () => 'markdown' });
  await expect(service.recoverLocked(run.p)).rejects.toMatchObject({ message: 'rewrite failed' });
});

test.each([
  ['bad expected bytes', record => { record.expected_bytes = '***'; }],
  ['bad expected hash', record => { record.expected_bytes_hash = '0'.repeat(64); }],
  ['bad canonical hash', record => { record.canonical_json_hash = '0'.repeat(64); }],
  ['bad next schema', record => { record.next_authority.schema_version = 1; }],
  ['missing response', record => { record.response = null; }],
  ['bad captured instant', record => { record.captured_instant = 'bad'; }],
  ['missing markdown', record => { record.markdown = null; }],
  ['null bytes with hash', record => { record.markdown.bytes = null; record.markdown.hash = '0'.repeat(64); }],
  ['bad marker type', record => { record.markdown.marker = 'yes'; }],
  ['escaped target', record => { record.markdown.target = '../escape'; }],
  ['alias mismatch', record => { record.registry_alias = { name: 'Other', species: 'Other' }; }],
  ['wrong target', record => { record.markdown.target = `${record.markdown.target}.other`; }],
  ['null target with marker', record => { record.markdown.target = null; record.markdown.marker = true; }],
  ['null target with bytes', record => { record.markdown.target = null; record.markdown.marker = false; }],
  ['null target with hash', record => { record.markdown.target = null; record.markdown.marker = false; record.markdown.bytes = null; }],
  ['target without marker', record => { record.markdown.marker = false; }],
  ['registry extra key', record => { record.markdown.registry.extra = true; record.registry_alias.extra = true; }],
  ['registry non-string name', record => { record.markdown.registry.name = 3; record.registry_alias.name = 3; }],
  ['registry non-string species', record => { record.markdown.registry.species = 3; record.registry_alias.species = 3; }],
  ['registry padded name', record => { record.markdown.registry.name = ' Padded '; record.registry_alias.name = ' Padded '; }],
  ['registry padded species', record => { record.markdown.registry.species = ' Padded '; record.registry_alias.species = ' Padded '; }]
])('durable journal validator rejects %s', async (_name, mutate) => {
  const needsAlias = _name.startsWith('registry ');
  const run = needsAlias ? await retainedAlias() : await retained();
  const journal = path.join(`${run.p.baselineJsonFile}.lifecycle-journals`, `${OP}.json`);
  const record = JSON.parse(fs.readFileSync(journal));
  mutate(record);
  fs.writeFileSync(journal, JSON.stringify(record));
  await expect(run.service.recoverLocked(run.p)).rejects.toMatchObject({ code: 'LIFECYCLE_DURABLE_STATE_CORRUPT' });
});

test('unchanged reference mutations preserve historical feedback and occupancy bytes', () => {
  const env = residentsEnv;
  const tp = env.tPaths(); fs.mkdirSync(tp.notesDir, { recursive: true });
  const value = authority();
  value.schema_version = 2;
  value.periods[0] = { ...value.periods[0], arrival_date: null, departure_date: null, recognition_namespace: 'namespace-new' };
  delete value.resident;
  value.context_epoch = contextEpoch(value);
  fs.writeFileSync(tp.baselineJsonFile, JSON.stringify(value));
  fs.writeFileSync(path.join(tp.notesDir, 'feedback.jsonl'), `${JSON.stringify({ feedback_type: 'confirm', resident_id: 'r1', context_epoch: value.context_epoch, recognition_namespace: 'namespace-old', image: '/frame.jpg' })}\n`);
  const service = createResidentsService(env.residentsDeps({ evergreenCutover: { resident_context_runtime: true } }));
  const baselineBefore = fs.readFileSync(tp.baselineJsonFile);
  const feedbackBefore = fs.readFileSync(path.join(tp.notesDir, 'feedback.jsonl'));
  expect(service.clearBaselineResidentPhotoReference(tp, 'r1', 'profile')).toBe(false);
  expect(service.clearBaselineResidentPhotoQuality(tp, 'r1', 'profile')).toBe(false);
  expect(fs.readFileSync(tp.baselineJsonFile)).toEqual(baselineBefore);
  expect(fs.readFileSync(path.join(tp.notesDir, 'feedback.jsonl'))).toEqual(feedbackBefore);
});
