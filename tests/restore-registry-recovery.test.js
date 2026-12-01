'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { createRegistryRestoreRecovery, registryRestoreReceiptSha256, registryRestoreJobMatches, registryMatchesUnchangedPlan } = require('../lib/restore-job/registry-recovery');
const { registryPlanSha256, registryRepairSetSha256 } = require('../lib/restore-job/registry-publication-proof');

const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const jobId = '12345678-1234-4123-8123-123456789abc';
let root, stage, notes, job, lock, participant, pending, current, recovery, readRegistrySnapshot, readRegistryPublicationState;
function write(name, value) { fs.writeFileSync(path.join(stage, name), JSON.stringify(value), { mode: 0o600 }); }
function save() { write('restore.lock', lock); write(`restore-job-${jobId}.json`, job); }

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'registry-recovery-'));
  stage = path.join(root, 'stage'); notes = path.join(root, 'notes');
  fs.mkdirSync(stage, { mode: 0o700 }); fs.mkdirSync(notes);
  lock = { jobId, pid: 100, token: 'b'.repeat(48), startedAt: 1 };
  const plan = { repairIds: ['tank'], expected: { tank: null }, target: { tank: { id: 'tank' } },
    targetRegistry: { terrariums: [{ id: 'tank' }] }, publication: { completed: false },
    topLevel: { default_terrarium: { exists: false }, target: { default_terrarium: { exists: false } } } };
  const intents = [{ terrariumId: 'tank', intentSha256: 'd'.repeat(64) }];
  const before = { terrariums: [] }, after = { terrariums: [{ id: 'tank' }] };
  participant = { jobId, archiveSha256: 'a'.repeat(64), mode: 'additive', lockToken: lock.token,
    planSha256: registryPlanSha256(plan), repairSha256: registryRepairSetSha256(intents),
    preimageSha256: digest(JSON.stringify(before)), targetSha256: digest(JSON.stringify(after)) };
  job = { id: jobId, sha256: participant.archiveSha256, mode: 'additive', registryPlan: plan, restoredEpochs: { tank: 'e'.repeat(64) },
    registryRestoreAuth: { version: 1, lockToken: lock.token, mode: 'additive' },
    registryRestoreState: { planSha256: participant.planSha256, repairIntents: intents,
      repairSha256: participant.repairSha256, participant } };
  pending = null; current = participant.preimageSha256;
  readRegistrySnapshot = jest.fn(() => ({ registry: current === participant.targetSha256 ? after : before, sha256: current }));
  readRegistryPublicationState = jest.fn(() => pending === null ? null : pending === 'generic' ? { kind: 'generic' } : { kind: 'restore', participant: pending });
  recovery = createRegistryRestoreRecovery({ stagingDir: stage, notesDir: notes, fsImpl: fs,
    readRegistryPublicationState, readRegistrySnapshot });
  save();
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

test('joins persisted authority before WAL and pending preimage or target without writing', () => {
  expect(recovery.verifyAuthority(participant)).toBe(true);
  expect(recovery.probe().registryState).toBeNull();
  pending = { ...participant };
  const before = fs.readdirSync(stage).sort();
  expect(recovery.probe()).toMatchObject({ jobId, lockToken: lock.token, repairIds: ['tank'], pending, registryState: 'preimage' });
  current = participant.targetSha256;
  expect(recovery.probe().pending).toEqual(participant);
  expect(recovery.probe().registryState).toBe('target');
  expect(fs.readdirSync(stage).sort()).toEqual(before);
  current = digest('third');
  expect(() => recovery.probe()).toThrow(expect.objectContaining({ code: 'RESTORE_REGISTRY_PROOF_REQUIRED' }));
});

test('sealed receipt joins target only and terminal proof requires durable cleanup and matching lock', () => {
  recovery.sealReceipt(participant);
  current = participant.targetSha256;
  expect(recovery.readReceipt(jobId)).toEqual(participant);
  expect(recovery.probe().receipt).toEqual(participant);
  expect(recovery.probe().registryState).toBe('target');
  job.status = 'applied'; job.appliedAt = 1; job.result = { success: true, job_id: jobId };
  job.registryRestoreState.cleanupAuthorization = { receiptSha256: registryRestoreReceiptSha256(participant), repairSha256: participant.repairSha256 };
  job.registryRestoreState.cleanupCompleted = true;
  save();
  expect(recovery.verifyTerminal(job, lock)).toBe(true);
  expect(recovery.verifyTerminal(job, { ...lock, token: 'c'.repeat(48) })).toBe(false);
  pending = participant;
  expect(recovery.verifyTerminal(job, lock)).toBe(false);
  pending = null; current = participant.preimageSha256;
  expect(recovery.verifyTerminal(job, lock)).toBe(false);
});

test.each(['lockToken', 'archiveSha256', 'mode', 'planSha256'])('rejects wrong same-job %s', field => {
  const other = { ...participant, [field]: field === 'mode' ? 'overwrite' : field === 'lockToken' ? 'f'.repeat(48) : 'f'.repeat(64) };
  expect(recovery.verifyAuthority(other)).toBe(false);
  pending = other;
  expect(() => recovery.probe()).toThrow();
});

test('legacy absence and missing fresh stage do not create directories or replay', () => {
  delete job.registryRestoreAuth; delete job.registryRestoreState;
  save();
  expect(recovery.probe()).toBeNull();
  fs.rmSync(stage, { recursive: true });
  expect(recovery.probe()).toBeNull();
  expect(fs.existsSync(stage)).toBe(false);
  pending = participant;
  expect(() => recovery.probe()).toThrow();
});

test('rejects typed state without auth, unsafe roots and malformed phase', () => {
  delete job.registryRestoreAuth; save();
  expect(() => recovery.probe()).toThrow();
  const unsafe = createRegistryRestoreRecovery({ stagingDir: root, notesDir: notes, readRegistryPublicationState, readRegistrySnapshot });
  expect(() => unsafe.assertEnrollmentReady()).toThrow();
  job.registryRestoreAuth = { version: 1, lockToken: lock.token, mode: 'additive' };
  delete job.registryRestoreState.repairIntents; save();
  expect(() => recovery.probe()).toThrow();
});

test('empty roster is valid without baselines, but cannot omit a required lifecycle intent', () => {
  job.restoredEpochs = {};
  job.registryRestoreState.repairIntents = [];
  job.registryRestoreState.repairSha256 = registryRepairSetSha256([]);
  job.registryRestoreState.participant.repairSha256 = job.registryRestoreState.repairSha256;
  save();
  expect(recovery.probe()).toMatchObject({ repairIds: ['tank'], registryState: null });
  job.restoredEpochs.tank = 'e'.repeat(64); save();
  expect(() => recovery.probe()).toThrow(expect.objectContaining({ code: 'RESTORE_REGISTRY_PROOF_REQUIRED' }));
  delete job.restoredEpochs; save();
  expect(() => recovery.probe()).toThrow();
});

test('reference targets are in full scope but have no lifecycle intent', () => {
  job.registryPlan.target.tank.role = 'reference';
  job.registryPlan.targetRegistry.terrariums[0].role = 'reference';
  job.registryRestoreState.planSha256 = registryPlanSha256(job.registryPlan);
  job.registryRestoreState.repairIntents = [];
  job.registryRestoreState.repairSha256 = registryRepairSetSha256([]);
  job.registryRestoreState.participant.planSha256 = job.registryRestoreState.planSha256;
  job.registryRestoreState.participant.repairSha256 = job.registryRestoreState.repairSha256;
  save();
  expect(recovery.probe()).toMatchObject({ repairIds: ['tank'] });
});

test('untouched pre-plan authority permits no durable domain progress', () => {
  delete job.registryPlan; delete job.registryRestoreState; delete job.restoredEpochs;
  job.filesWritten = [];
  save();
  expect(recovery.probe()).toMatchObject({ binding: null, registryState: null });
  for (const [key, value] of [['filesWritten', ['notes/tank/config.json']], ['dlaCheckpoint', { phase: 'published' }],
    ['dlaPublished', true], ['registryPublication', {}], ['restoredEpochs', { tank: 'e'.repeat(64) }]]) {
    const previous = job[key];
    job[key] = value; save();
    expect(() => recovery.probe()).toThrow();
    if (previous === undefined) delete job[key]; else job[key] = previous;
  }
});

test('missing and present malformed lock or job files are distinct', () => {
  fs.unlinkSync(path.join(stage, 'restore.lock'));
  expect(recovery.probe()).toBeNull();
  for (const bad of [null, false, 0, '', [], {}]) {
    write('restore.lock', bad);
    expect(() => recovery.probe()).toThrow();
  }
  write('restore.lock', lock);
  for (const bad of [null, false, 0, '', []]) {
    write(`restore-job-${jobId}.json`, bad);
    expect(() => recovery.probe()).toThrow();
  }
  fs.unlinkSync(path.join(stage, `restore-job-${jobId}.json`));
  expect(() => recovery.probe()).toThrow();
});

test('plan-only phase cannot claim a file or registry publication prefix without roster', () => {
  delete job.registryRestoreState.repairIntents;
  delete job.registryRestoreState.repairSha256;
  delete job.registryRestoreState.participant;
  save();
  expect(recovery.probe().binding).not.toBeNull();
  job.filesWritten = ['notes/tank/config.json']; save();
  expect(() => recovery.probe()).toThrow();
  job.filesWritten = [];
  job.registryPlan.publication.completed = true; save();
  expect(() => recovery.probe()).toThrow();
});

test('job comparison uses durable JSON projections and rejects changed safety fields', () => {
  job.registryPlan.topLevel.default_terrarium.value = undefined;
  job.preview = { optional: undefined };
  job.status = 'applying';
  save();
  const proof = recovery.probe();
  const live = { ...job, status: 'interrupted' };
  expect(registryRestoreJobMatches(proof, live, 'additive')).toBe(true);
  for (const key of ['id', 'sha256', 'mode', 'registryRestoreAuth', 'registryPlan', 'registryRestoreState',
    'restoredEpochs', 'registryRestoreWritePaths', 'filesWritten', 'dlaCheckpoint', 'dlaPublished', 'recoveryId',
    'sensorAuthorityResult', 'registryChange', 'registryPublication', 'lifecycleCheckpoint']) {
    expect(registryRestoreJobMatches(proof, { ...live, [key]: 'changed' }, 'additive')).toBe(false);
  }
  expect(registryRestoreJobMatches(proof, live, 'overwrite')).toBe(false);
  expect(registryRestoreJobMatches({ ...proof, lockToken: 'f'.repeat(48) }, live, 'additive')).toBe(false);
  expect(registryRestoreJobMatches({ ...proof, binding: null }, live, 'additive')).toBe(false);
  expect(registryRestoreJobMatches(null, live, 'additive')).toBe(false);
});

test('terminal comparison accepts only full durable JSON-equivalent record and exact lock', () => {
  recovery.sealReceipt(participant);
  current = participant.targetSha256;
  job.status = 'applied'; job.appliedAt = 1; job.result = { success: true, job_id: jobId };
  job.preview = { optional: undefined };
  job.registryPlan.topLevel.default_terrarium.value = undefined;
  job.registryRestoreState.cleanupAuthorization = { receiptSha256: registryRestoreReceiptSha256(participant), repairSha256: participant.repairSha256 };
  job.registryRestoreState.cleanupCompleted = true;
  save();
  expect(recovery.verifyTerminal(job, lock)).toBe(true);
  expect(recovery.verifyTerminal({ ...job, preview: { optional: 'changed' } }, lock)).toBe(false);
  expect(recovery.verifyTerminal(job, { ...lock, startedAt: 2 })).toBe(false);
});

test('one snapshot per active probe binds registry shape to evidenced hash, not a planned participant', () => {
  readRegistrySnapshot.mockClear();
  let proof = recovery.probe();
  expect(readRegistrySnapshot).toHaveBeenCalledTimes(1);
  expect(proof.registryState).toBeNull();
  expect(proof.registrySnapshot).toEqual({ registry: { terrariums: [] }, sha256: participant.preimageSha256 });
  pending = participant; current = participant.targetSha256;
  readRegistrySnapshot.mockClear();
  proof = recovery.probe();
  expect(readRegistrySnapshot).toHaveBeenCalledTimes(1);
  expect(proof.registryState).toBe('target');
  expect(proof.registrySnapshot.registry.terrariums).toEqual([{ id: 'tank' }]);
  delete job.registryRestoreAuth; delete job.registryRestoreState; pending = null; save();
  readRegistrySnapshot.mockClear();
  expect(recovery.probe()).toBeNull();
  expect(readRegistrySnapshot).not.toHaveBeenCalled();
});

test('null preimage is recognized only with actual WAL and malformed snapshots fail closed', () => {
  participant.preimageSha256 = null;
  save();
  current = null; pending = participant;
  expect(recovery.probe().registryState).toBe('preimage');
  readRegistrySnapshot.mockReturnValue(Promise.resolve({ registry: { terrariums: [] }, sha256: null }));
  expect(() => recovery.probe()).toThrow();
  readRegistrySnapshot.mockReturnValue({ registry: null, sha256: null });
  expect(() => recovery.probe()).toThrow();
});

function unchangedFixture(registry = { terrariums: [{ id: 'tank' }] }, sha256 = digest(JSON.stringify(registry))) {
  job.registryPlan.expected.tank = { id: 'tank' };
  job.registryPlan.topLevel.default_terrarium = { exists: false, value: undefined };
  job.registryPlan.topLevel.target.default_terrarium = { exists: false };
  job.registryRestoreState.planSha256 = registryPlanSha256(job.registryPlan);
  delete job.registryRestoreState.participant;
  job.registryRestoreState.unchangedRegistrySha256 = sha256;
  job.registryRestoreWritePaths = ['notes/tank/config.json'];
  job.filesWritten = ['notes/tank/config.json'];
  job.recoveryId = 'f'.repeat(32);
  job.dlaPublished = true;
  job.dlaCheckpoint = { phase: 'published', recoveryId: job.recoveryId, dlaRoot: 'a'.repeat(64), counts: { rows: 1 }, publishedAt: 1 };
  job.sensorAuthorityResult = { status: 'dormant', recovery_id: job.recoveryId, dla_root: 'a'.repeat(64), counts: { rows: 1 } };
  readRegistrySnapshot.mockReturnValue({ registry, sha256 });
  save();
}

test('unchanged scope admits durable cleanup and terminal proof without receipt or WAL', () => {
  unchangedFixture();
  expect(recovery.probe()).toMatchObject({ registryState: 'unchanged', pending: null, receipt: null });
  expect(registryRestoreJobMatches(recovery.probe(), job, 'additive')).toBe(true);
  expect(recovery.verifyAuthority(participant)).toBe(false);
  job.registryRestoreState.cleanupAuthorization = { unchangedRegistrySha256: job.registryRestoreState.unchangedRegistrySha256, repairSha256: job.registryRestoreState.repairSha256 };
  job.registryRestoreState.cleanupCompleted = true;
  job.status = 'applied'; job.appliedAt = 1; job.result = { success: true, job_id: jobId };
  save();
  expect(recovery.verifyTerminal(job, lock)).toBe(true);
  expect(recovery.verifyTerminal(job, { ...lock, token: 'c'.repeat(48) })).toBe(false);
  expect(recovery.readReceipt(jobId)).toBeNull();
});

test('unchanged plan compares scoped entries and normalized default descriptors without aliases', () => {
  unchangedFixture();
  const plan = job.registryPlan, registry = { terrariums: [{ id: 'tank' }, { id: 'other' }] };
  expect(registryMatchesUnchangedPlan(plan, registry)).toBe(true);
  expect(registryMatchesUnchangedPlan(plan, { terrariums: [{ id: 'tank', name: 'changed' }] })).toBe(false);
  expect(registryMatchesUnchangedPlan(plan, { terrariums: [{ id: 'other', aliases: ['tank'] }] })).toBe(false);
  expect(registryMatchesUnchangedPlan(plan, { terrariums: [{ id: 'tank' }], default_terrarium: null })).toBe(false);
  plan.topLevel.default_terrarium = { exists: true, value: null };
  plan.topLevel.target.default_terrarium = { exists: true, value: null };
  expect(registryMatchesUnchangedPlan(plan, { terrariums: [{ id: 'tank' }], default_terrarium: null })).toBe(true);
  plan.topLevel.default_terrarium = { exists: false, value: null };
  expect(registryMatchesUnchangedPlan(plan, registry)).toBe(false);
});

test('unchanged absent registry hash is distinct from omitted or malformed absence', () => {
  const registry = { default_terrarium: null, terrariums: [] };
  unchangedFixture(registry, null);
  job.registryPlan.repairIds = []; job.registryPlan.expected = {}; job.registryPlan.target = {};
  job.registryPlan.targetRegistry.terrariums = [];
  job.registryPlan.topLevel.default_terrarium = { exists: true, value: null };
  job.registryPlan.topLevel.target.default_terrarium = { exists: true, value: null };
  job.restoredEpochs = {};
  job.registryRestoreState.repairIntents = [];
  job.registryRestoreState.repairSha256 = registryRepairSetSha256([]);
  job.registryRestoreState.planSha256 = registryPlanSha256(job.registryPlan);
  save();
  expect(recovery.probe().registryState).toBe('unchanged');
  delete job.registryRestoreState.unchangedRegistrySha256; save();
  expect(recovery.probe().registryState).toBeNull();
  job.registryRestoreState.unchangedRegistrySha256 = false; save();
  expect(() => recovery.probe()).toThrow();
});

test.each(['hash', 'scope', 'default', 'prefix', 'dla', 'participant', 'wal', 'receipt', 'foreign'])('unchanged outcome rejects %s conflict', type => {
  unchangedFixture();
  if (type === 'hash') readRegistrySnapshot.mockReturnValue({ registry: { terrariums: [{ id: 'tank' }] }, sha256: digest('third') });
  if (type === 'scope') readRegistrySnapshot.mockReturnValue({ registry: { terrariums: [{ id: 'tank', name: 'third' }] }, sha256: job.registryRestoreState.unchangedRegistrySha256 });
  if (type === 'default') readRegistrySnapshot.mockReturnValue({ registry: { terrariums: [{ id: 'tank' }], default_terrarium: null }, sha256: job.registryRestoreState.unchangedRegistrySha256 });
  if (type === 'prefix') job.filesWritten = [];
  if (type === 'dla') job.sensorAuthorityResult.status = 'active';
  if (type === 'participant') job.registryRestoreState.participant = participant;
  if (type === 'wal') pending = participant;
  if (type === 'receipt') recovery.sealReceipt(participant);
  if (type === 'foreign') lock.token = 'c'.repeat(48);
  save();
  expect(() => recovery.probe()).toThrow();
});

function plannedAbort() {
  delete job.registryRestoreState.participant;
  job.status = 'aborting';
  job.baselineJsonSnapshots = { 'notes/tank/enclosure_baseline.json': { exists: false, sha256: null } };
  job.registryRestoreAbort = { version: 1, planSha256: job.registryRestoreState.planSha256,
    registrySha256: current, repairIntents: [...job.registryRestoreState.repairIntents] };
  save();
}

test('pristine abort binds raw snapshot and only completed durable aborted record can settle exact lock', () => {
  delete job.registryPlan; delete job.registryRestoreState; delete job.restoredEpochs;
  job.status = 'aborting';
  job.registryRestoreAbort = { version: 1, planSha256: null, registrySha256: current, repairIntents: [] };
  save();
  expect(recovery.probe().abort).toEqual(job.registryRestoreAbort);
  expect(recovery.verifyAbortTerminal(job, lock)).toBe(false);
  job.status = 'aborted'; job.registryRestoreAbort.cleanupCompleted = true; save();
  expect(recovery.verifyAbortTerminal(job, lock)).toBe(true);
  expect(recovery.verifyAbortTerminal({ ...job, status: 'aborting' }, lock)).toBe(false);
  expect(recovery.verifyAbortTerminal(job, { ...lock, token: 'c'.repeat(48) })).toBe(false);
  expect(recovery.verifyAbortTerminal(job, { ...lock, startedAt: 2 })).toBe(false);
  expect(recovery.verifyTerminal(job, lock)).toBe(false);
});

test('planned abort binds original roster, baseline snapshot and registry preimage', () => {
  plannedAbort();
  const proof = recovery.probe();
  expect(proof.abort).toEqual(job.registryRestoreAbort);
  expect(registryRestoreJobMatches(proof, job, 'additive')).toBe(true);
  expect(registryRestoreJobMatches(proof, { ...job, baselineJsonSnapshots: {} }, 'additive')).toBe(false);
  expect(registryRestoreJobMatches(proof, { ...job, registryRestoreAbort: null }, 'additive')).toBe(false);
  expect(recovery.verifyAuthority(participant)).toBe(false);
  job.status = 'aborted'; job.registryRestoreAbort.cleanupCompleted = true; save();
  expect(recovery.verifyAbortTerminal(job, lock)).toBe(true);
});

test('pre-roster partial prepare binds null only as inspected absence and keeps caller responsible for inspection', () => {
  plannedAbort();
  delete job.registryRestoreState.repairIntents;
  delete job.registryRestoreState.repairSha256;
  job.registryRestoreAbort.repairIntents[0].intentSha256 = null;
  save();
  expect(recovery.probe().abort.repairIntents[0].intentSha256).toBeNull();
});

test.each(['null', 'extra', 'hash', 'plan', 'target', 'snapshot', 'roster', 'participant', 'wal', 'receipt', 'unchanged', 'publication', 'cleanup', 'foreign', 'status'])('abort refuses %s conflict', kind => {
  plannedAbort();
  if (kind === 'null') job.registryRestoreAbort = null;
  if (kind === 'extra') job.registryRestoreAbort.extra = true;
  if (kind === 'hash') job.registryRestoreAbort.registrySha256 = digest('third');
  if (kind === 'plan') job.registryRestoreAbort.planSha256 = 'f'.repeat(64);
  if (kind === 'target') readRegistrySnapshot.mockReturnValue({ registry: { terrariums: [{ id: 'tank' }] }, sha256: current });
  if (kind === 'snapshot') job.baselineJsonSnapshots['notes/tank/enclosure_baseline.json'] = { exists: false, sha256: 'a'.repeat(64) };
  if (kind === 'roster') job.registryRestoreAbort.repairIntents[0] = { terrariumId: 'tank', intentSha256: null };
  if (kind === 'participant') job.registryRestoreState.participant = participant;
  if (kind === 'wal') pending = participant;
  if (kind === 'receipt') recovery.sealReceipt(participant);
  if (kind === 'unchanged') job.registryRestoreState.unchangedRegistrySha256 = current;
  if (kind === 'publication') job.registryPublication = { completed: true };
  if (kind === 'cleanup') job.registryRestoreState.cleanupAuthorization = {};
  if (kind === 'foreign') lock.token = 'c'.repeat(48);
  if (kind === 'status') job.status = 'aborted';
  save();
  expect(() => recovery.probe()).toThrow();
  expect(recovery.verifyAbortTerminal(job, lock)).toBe(false);
});

function completedAppliedMutation() {
  recovery.sealReceipt(participant);
  job.recoveryId = 'f'.repeat(32);
  job.dlaPublished = true;
  job.dlaCheckpoint = { phase: 'published', recoveryId: job.recoveryId, dlaRoot: 'a'.repeat(64), counts: { rows: 1 }, publishedAt: 1 };
  job.sensorAuthorityResult = { status: 'dormant', recovery_id: job.recoveryId, dla_root: 'a'.repeat(64), counts: { rows: 1 } };
  job.registryRestoreWritePaths = ['notes/tank/config.json']; job.filesWritten = [...job.registryRestoreWritePaths];
  job.registryRestoreState.cleanupAuthorization = { receiptSha256: registryRestoreReceiptSha256(participant), repairSha256: participant.repairSha256 };
  job.registryRestoreState.cleanupCompleted = true;
  job.status = 'applied'; job.appliedAt = 1; job.result = { success: true, job_id: jobId };
  save();
}

test('settled mutation requires absent lock and real matching receipt, not current registry bytes', () => {
  completedAppliedMutation();
  expect(recovery.verifySettledTerminal(job)).toBe(false);
  fs.unlinkSync(path.join(stage, 'restore.lock'));
  readRegistrySnapshot.mockImplementation(() => { throw new Error('retirement must not inspect registry'); });
  expect(recovery.verifySettledTerminal(job)).toBe(true);
  expect(recovery.verifySettledTerminal({ ...job, id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' })).toBe(false);
  expect(recovery.verifySettledTerminal({ ...job, filesWritten: [] })).toBe(false);
  pending = participant;
  expect(recovery.verifySettledTerminal(job)).toBe(false);
  pending = null;
  write('restore.lock', null);
  expect(recovery.verifySettledTerminal(job)).toBe(false);
  write('restore.lock', { jobId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', token: 'e'.repeat(48) });
  expect(recovery.verifySettledTerminal(job)).toBe(false);
  fs.unlinkSync(path.join(stage, 'restore.lock'));
  fs.unlinkSync(path.join(stage, `restore-job-${jobId}.registry-receipt.json`));
  expect(recovery.verifySettledTerminal(job)).toBe(false);
  recovery.sealReceipt({ ...participant, archiveSha256: 'f'.repeat(64) });
  expect(recovery.verifySettledTerminal(job)).toBe(false);
});

test('settled unchanged outcome and aborted outcome need complete durable distinct phases', () => {
  unchangedFixture();
  job.registryRestoreState.cleanupAuthorization = { unchangedRegistrySha256: job.registryRestoreState.unchangedRegistrySha256, repairSha256: job.registryRestoreState.repairSha256 };
  job.registryRestoreState.cleanupCompleted = true;
  job.status = 'applied'; job.appliedAt = 1; job.result = { success: true, job_id: jobId }; save();
  fs.unlinkSync(path.join(stage, 'restore.lock'));
  readRegistrySnapshot.mockImplementation(() => { throw new Error('registry changed after unlock'); });
  expect(recovery.verifySettledTerminal(job)).toBe(true);
  job.registryRestoreState.cleanupCompleted = false; save();
  expect(recovery.verifySettledTerminal(job)).toBe(false);
  job.registryRestoreState.cleanupCompleted = true; save();
  recovery.sealReceipt(participant);
  expect(recovery.verifySettledTerminal(job)).toBe(false);
  fs.unlinkSync(path.join(stage, `restore-job-${jobId}.registry-receipt.json`));
  readRegistrySnapshot.mockReset();
  delete job.registryRestoreState.unchangedRegistrySha256;
  delete job.registryRestoreState.cleanupAuthorization;
  delete job.registryRestoreState.cleanupCompleted;
  delete job.result; delete job.appliedAt;
  plannedAbort();
  job.status = 'aborted'; job.registryRestoreAbort.cleanupCompleted = true; save();
  fs.unlinkSync(path.join(stage, 'restore.lock'));
  readRegistrySnapshot.mockImplementation(() => { throw new Error('baseline and registry may change'); });
  expect(recovery.verifySettledTerminal(job)).toBe(true);
  job.status = 'aborting'; delete job.registryRestoreAbort.cleanupCompleted; save();
  fs.unlinkSync(path.join(stage, 'restore.lock'));
  expect(recovery.verifySettledTerminal(job)).toBe(false);
});

test('settled pristine abort refuses any remaining lock or typed receipt', () => {
  delete job.registryPlan; delete job.registryRestoreState; delete job.restoredEpochs;
  job.status = 'aborted';
  job.registryRestoreAbort = { version: 1, planSha256: null, registrySha256: current, repairIntents: [], cleanupCompleted: true };
  save();
  expect(recovery.verifySettledTerminal(job)).toBe(false);
  fs.unlinkSync(path.join(stage, 'restore.lock'));
  expect(recovery.verifySettledTerminal(job)).toBe(true);
  recovery.sealReceipt(participant);
  expect(recovery.verifySettledTerminal(job)).toBe(false);
});

test('generic publication stays untouched for legacy startup but blocks new typed enrollment', () => {
  delete job.registryRestoreAuth; delete job.registryRestoreState; save();
  pending = 'generic';
  const before = fs.readdirSync(stage).sort();
  readRegistryPublicationState.mockClear();
  expect(recovery.probe()).toBeNull();
  expect(readRegistryPublicationState).toHaveBeenCalledTimes(1);
  expect(() => recovery.assertEnrollmentReady()).toThrow(expect.objectContaining({ code: 'RESTORE_REGISTRY_PROOF_REQUIRED' }));
  expect(fs.readdirSync(stage).sort()).toEqual(before);
  fs.unlinkSync(path.join(stage, 'restore.lock'));
  expect(recovery.probe()).toBeNull();
  pending = null;
  expect(recovery.assertEnrollmentReady()).toBeUndefined();
});

test('generic WAL refuses both active typed apply and abort without replay', () => {
  const before = fs.readFileSync(path.join(stage, `restore-job-${jobId}.json`), 'utf8');
  pending = 'generic';
  readRegistryPublicationState.mockClear();
  expect(() => recovery.probe()).toThrow(expect.objectContaining({ code: 'RESTORE_REGISTRY_PROOF_REQUIRED' }));
  expect(readRegistryPublicationState).toHaveBeenCalledTimes(1);
  expect(recovery.verifyAuthority(participant)).toBe(false);
  expect(fs.readFileSync(path.join(stage, `restore-job-${jobId}.json`), 'utf8')).toBe(before);
  pending = null; plannedAbort(); pending = 'generic';
  expect(() => recovery.probe()).toThrow(expect.objectContaining({ code: 'RESTORE_REGISTRY_PROOF_REQUIRED' }));
  expect(recovery.verifyAbortTerminal(job, lock)).toBe(false);
});

test('retirement refuses generic WAL before or after stable staging observation', () => {
  completedAppliedMutation();
  fs.unlinkSync(path.join(stage, 'restore.lock'));
  pending = 'generic';
  expect(recovery.verifySettledTerminal(job)).toBe(false);
  readRegistryPublicationState.mockReset()
    .mockReturnValueOnce(null)
    .mockReturnValueOnce({ kind: 'generic' });
  expect(recovery.verifySettledTerminal(job)).toBe(false);
  expect(readRegistryPublicationState).toHaveBeenCalledTimes(2);
});

test.each([undefined, false, {}, { kind: 'generic', participant: null }, { kind: 'restore' }, { kind: 'other' }])('malformed publication observation %p fails closed', observation => {
  readRegistryPublicationState.mockReturnValue(observation);
  expect(() => recovery.probe()).toThrow(expect.objectContaining({ code: 'RESTORE_REGISTRY_PROOF_REQUIRED' }));
  expect(() => recovery.assertEnrollmentReady()).toThrow(expect.objectContaining({ code: 'RESTORE_REGISTRY_PROOF_REQUIRED' }));
  expect(recovery.verifySettledTerminal(job)).toBe(false);
});

test.each(['lexical', 'resolved'])('ordinary staging under %s protected root remains readable, typed operations fail closed', overlap => {
  const protectedRoot = overlap === 'lexical' ? root : path.join(root, 'protected-alias');
  if (overlap === 'resolved') fs.symlinkSync(root, protectedRoot, 'dir');
  const guarded = createRegistryRestoreRecovery({ stagingDir: stage, notesDir: notes, protectedRoots: [protectedRoot],
    readRegistryPublicationState, readRegistrySnapshot });
  delete job.registryRestoreAuth; delete job.registryRestoreState; save();
  const before = fs.readFileSync(path.join(stage, `restore-job-${jobId}.json`), 'utf8');
  for (const observation of [null, 'generic']) {
    pending = observation;
    expect(guarded.probe()).toBeNull();
  }
  pending = null;
  expect(guarded.readReceipt(jobId)).toBeNull();
  expect(() => guarded.assertEnrollmentReady()).toThrow(expect.objectContaining({ code: 'RESTORE_REGISTRY_PROOF_REQUIRED' }));
  expect(() => guarded.sealReceipt(participant)).toThrow();
  expect(fs.readFileSync(path.join(stage, `restore-job-${jobId}.json`), 'utf8')).toBe(before);
  job.registryRestoreAuth = { version: 1, lockToken: lock.token, mode: 'additive' }; save();
  expect(() => guarded.probe()).toThrow();
  pending = participant;
  expect(() => guarded.probe()).toThrow();
  fs.unlinkSync(path.join(stage, 'restore.lock'));
  expect(() => guarded.probe()).toThrow();
  expect(guarded.verifySettledTerminal(job)).toBe(false);
  write(`restore-job-${jobId}.registry-receipt.json`, participant);
  expect(() => guarded.readReceipt(jobId)).toThrow();
  expect(fs.existsSync(path.join(stage, `restore-job-${jobId}.registry-receipt.json`))).toBe(true);
});

test('ordinary overlap never hides malformed or unreadable authority evidence', () => {
  const guarded = createRegistryRestoreRecovery({ stagingDir: stage, notesDir: notes, protectedRoots: [root],
    readRegistryPublicationState, readRegistrySnapshot });
  delete job.registryRestoreAuth; delete job.registryRestoreState; save();
  readRegistryPublicationState.mockImplementation(() => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); });
  expect(() => guarded.probe()).toThrow(expect.objectContaining({ code: 'RESTORE_REGISTRY_PROOF_REQUIRED' }));
  readRegistryPublicationState.mockReturnValue(null);
  write('restore.lock', null);
  expect(() => guarded.probe()).toThrow();
  write('restore.lock', lock);
  job.id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'; save();
  expect(() => guarded.probe()).toThrow();
  expect(fs.existsSync(path.join(stage, 'restore.lock'))).toBe(true);
});
