'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createBackupSchedulerService } = require('../lib/services/backup-scheduler');
const { createBackupScheduleJournal, createEmptyTrack1, createEmptyTrack2, JOURNAL_FILE } = require('../lib/backup-schedule-journal');

const ONE_DAY = 86400000;
const initial = Date.parse('2026-12-07T03:00:00Z');
const error = code => Object.assign(new Error(code), { code });
let root;
let clock;

beforeEach(() => { root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'bw-service-')); clock = initial; });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function makeService(overrides = {}) {
  const notesDir = path.join(root, 'notes'), timelapseDir = path.join(root, 'frames');
  const stateDir = path.join(root, 'state');
  const raw = { version: 1, hour: 2, minute: 0, timezone: 'Etc/UTC', destinationId: 'main',
    encryptionMode: 'plain', scriptMode: 'module', camera: { dest: path.join(root, 'camera'), sourceMode: 'local' } };
  const env = { BACKUP_SCHEDULE_ENABLED: '1', BACKUP_SCHEDULE_JSON: JSON.stringify(raw),
    BACKUP_SCHEDULE_STATE_DIR: stateDir };
  const preflightFn = jest.fn(async () => ({ destination: { id: 'main' }, configRevision: 'revision' }));
  const executeCycleFn = jest.fn(async opts => verified(opts));
  const deps = { env, notesDir, timelapseDir, repoRoot: '/repo', nowFn: () => clock,
    preflightFn, executeCycleFn, logger: { error: jest.fn() }, ...overrides };
  return { service: createBackupSchedulerService(deps), preflightFn, executeCycleFn, stateDir, deps };
}

function verified(opts) {
  const iso = new Date(clock - 10000).toISOString();
  const track1 = { ...createEmptyTrack1(opts.attemptId), status: 'verified', phase: 'verified',
    destinationId: 'main', archiveLeaf: 'archive.zip', receiptLeaf: 'receipt.json', sha256: 'a'.repeat(64),
    bytes: 10, generatedAt: iso, verifiedAt: iso, riskCondition: 'unknown' };
  const track2 = { ...createEmptyTrack2(), status: 'verified', runId: 'b'.repeat(32), mode: 'full',
    files: 1, bytes: 1, transferredFiles: 1, transferredBytes: 1, reusedFiles: 0,
    manifestSha256: 'c'.repeat(64), inventoryIso: iso, publishedSeq: 1 };
  opts.onProgress?.({ phase: 'committing', track1, track2 });
  return { cutoff: iso, track1Cutoff: iso, track2Cutoff: iso, trackSkewSeconds: 0, completedAt: clock, track1, track2 };
}

test.each([{}, { BACKUP_SCHEDULE_ENABLED: '0' }])('default-off service creates no journal or cron work', async env => {
  const { service, stateDir } = makeService({ env });
  const cron = { schedule: jest.fn() };
  expect(service.getStatus()).toMatchObject({ schedule_enabled: false, state: 'disabled' });
  expect(service.startSchedule(cron)).toBeNull();
  expect(await service.runCycleIfDue()).toMatchObject({ outcome: 'disabled' });
  expect(cron.schedule).not.toHaveBeenCalled();
  expect(fs.existsSync(stateDir)).toBe(false);
});

test('restored and invalid installations never start', async () => {
  const cron = { schedule: jest.fn() };
  const restored = makeService({ restoredInstallation: true }).service;
  expect(restored.getStatus()).toMatchObject({ state: 'disabled', restore_fenced: true });
  expect(restored.startSchedule(cron)).toBeNull();
  const bad = makeService({ env: { BACKUP_SCHEDULE_ENABLED: '1', BACKUP_SCHEDULE_JSON: '{}' } }).service;
  expect(bad.getStatus().state).toBe('invalid-configuration');
  expect(bad.startSchedule(cron)).toBeNull();
  expect(await bad.runCycleIfDue()).toMatchObject({ outcome: 'disabled' });
  expect(cron.schedule).not.toHaveBeenCalled();
});

test('startup catchup, lifecycle, civil-day idempotency and RPO', async () => {
  const { service, executeCycleFn } = makeService();
  expect(service.getStatus().state).toBe('unprotected');
  let tick, stopProducer, drain;
  const cron = { schedule: jest.fn((expression, callback) => { tick = callback; return { stop: jest.fn() }; }) };
  const lifecycle = { isAccepting: () => true, run: (_name, fn) => fn(),
    registerProducer: (_name, fn) => { stopProducer = fn; }, registerResource: (_name, fn) => { drain = fn; } };
  expect(service.startSchedule(cron, lifecycle)).not.toBeNull();
  expect(cron.schedule.mock.calls[0][0]).toBe('* * * * *');
  await service.runCycleIfDue();
  expect(service.getStatus()).toMatchObject({ state: 'ready', rpo_age_seconds: 10 });
  tick();
  expect(await service.runCycleIfDue()).toMatchObject({ outcome: 'noop_already_verified' });
  expect(executeCycleFn).toHaveBeenCalledTimes(1);
  clock += ONE_DAY;
  expect(await service.runCycleIfDue()).toMatchObject({ outcome: 'verified' });
  expect(executeCycleFn).toHaveBeenCalledTimes(2);
  stopProducer();
  await drain();
});

test('single flight returns the identical promise and aborts on restore', async () => {
  let observed;
  const executeCycleFn = jest.fn(opts => new Promise((resolve, reject) => {
    observed = opts.signal;
    observed.addEventListener('abort', () => reject(error('BACKUP_SCHEDULE_CANCELLED')), { once: true });
  }));
  const { service } = makeService({ executeCycleFn });
  const first = service.runCycleIfDue(), second = service.runCycleIfDue();
  expect(first).toBe(second);
  expect(service.isActive()).toBe(true);
  await Promise.resolve();
  expect(service.getStatus().state).toBe('running');
  service.notifyRestoreMutation();
  expect(observed.aborted).toBe(true);
  expect(await first).toMatchObject({ outcome: 'cancelled' });
  expect(service.getStatus().state).toBe('restore-fenced');
  expect(await service.runCycleIfDue()).toMatchObject({ outcome: 'fenced' });
  expect(executeCycleFn).toHaveBeenCalledTimes(1);
  expect(service.isActive()).toBe(false);
});

test('retry backoff limits failures and manual export busy does not spend attempts', async () => {
  let code = 'BACKUP_SCHEDULE_MANUAL_EXPORT_BUSY';
  const preflightFn = jest.fn(async () => { throw error(code); });
  const { service, executeCycleFn } = makeService({ preflightFn });
  expect(await service.runCycleIfDue()).toMatchObject({ outcome: 'deferred' });
  expect(service.getStatus().retry_state).toBeNull();
  code = 'TEMPORARY_ERROR';
  expect(await service.runCycleIfDue()).toMatchObject({ outcome: 'failed' });
  expect(await service.runCycleIfDue()).toMatchObject({ outcome: 'deferred_backoff' });
  clock += 300000;
  expect(await service.runCycleIfDue()).toMatchObject({ outcome: 'failed' });
  clock += 900000;
  expect(await service.runCycleIfDue()).toMatchObject({ outcome: 'failed' });
  expect(await service.runCycleIfDue()).toMatchObject({ outcome: 'skipped_terminal' });
  expect(service.getStatus().retry_state.attemptsForDay).toBe(3);
  expect(executeCycleFn).not.toHaveBeenCalled();
});

test('reconciliation faults latch, then manual test clears after fresh preflight', async () => {
  let fail = true;
  const preflightFn = jest.fn(async () => {
    if (fail) throw error('INCOMPLETE_PUBLICATION');
    return { destination: { id: 'main' }, configRevision: 'revision' };
  });
  const { service, executeCycleFn } = makeService({ preflightFn });
  expect(await service.runCycleIfDue()).toMatchObject({ outcome: 'failed', code: 'INCOMPLETE_PUBLICATION' });
  expect(service.getStatus().state).toBe('reconciliation-required');
  expect(await service.runCycleIfDue()).toMatchObject({ outcome: 'latched' });
  expect(executeCycleFn).not.toHaveBeenCalled();
  fail = false;
  expect(await service.runCycleIfDue({ trigger: 'manual_test' })).toMatchObject({ outcome: 'verified' });
  expect(service.getStatus().reconciliation_latched).toBeNull();
});

test('partial failure retains previous verified cutoff and RPO continues growing', async () => {
  let fail = false;
  const executeCycleFn = jest.fn(async opts => {
    if (!fail) return verified(opts);
    const tracks = verified(opts);
    throw Object.assign(error('SOURCE_FILES_REMOVED'), { track1: tracks.track1,
      track2: { ...createEmptyTrack2(), status: 'failed', errorCode: 'SOURCE_FILES_REMOVED' } });
  });
  const { service } = makeService({ executeCycleFn });
  expect((await service.runCycleIfDue()).outcome).toBe('verified');
  const prior = service.getStatus().latest_verified_cycle;
  clock += ONE_DAY; fail = true;
  expect(await service.runCycleIfDue()).toMatchObject({ outcome: 'failed', code: 'SOURCE_FILES_REMOVED' });
  expect(service.getStatus()).toMatchObject({ latest_verified_cycle: prior, rpo_age_seconds: 86410 });
  expect((await service.runCycleIfDue()).outcome).toBe('skipped_terminal');
});

test('stranded active journal is interrupted on restart before catchup', async () => {
  const setup = makeService();
  const journal = createBackupScheduleJournal({ stateDir: setup.stateDir, nowFn: () => clock });
  journal.load();
  journal.beginCycle({ cycleId: '11111111-1111-4111-8111-111111111111',
    attemptId: '22222222-2222-4222-8222-222222222222', scheduleDay: '2026-12-07',
    trigger: 'scheduled', startedAt: clock });
  expect(setup.service.getStatus().recent_runs[0].status).toBe('interrupted');
  expect((await setup.service.runCycleIfDue({ trigger: 'startup_catchup' })).outcome).toBe('deferred_backoff');
  clock += 300001;
  expect((await setup.service.runCycleIfDue({ trigger: 'startup_catchup' })).outcome).toBe('verified');
});

test('corrupt journal fails closed and never runs work', async () => {
  const { service, stateDir, executeCycleFn } = makeService();
  fs.mkdirSync(stateDir, { mode: 0o700 });
  fs.writeFileSync(path.join(stateDir, JOURNAL_FILE), 'broken', { mode: 0o600 });
  expect(service.getStatus().state).toBe('journal-unavailable');
  expect(await service.runCycleIfDue()).toMatchObject({ outcome: 'blocked' });
  expect(executeCycleFn).not.toHaveBeenCalled();
});

test('lifecycle stop aborts the active run and resource waits for completion', async () => {
  let stop, drain, signal;
  const lifecycle = { isAccepting: () => true, run: (_name, fn) => fn(),
    registerProducer: (_name, fn) => { stop = fn; }, registerResource: (_name, fn) => { drain = fn; } };
  const executeCycleFn = opts => new Promise((resolve, reject) => {
    signal = opts.signal;
    signal.addEventListener('abort', () => reject(error('BACKUP_SCHEDULE_CANCELLED')));
  });
  const { service } = makeService({ executeCycleFn });
  const handle = { stop: jest.fn() };
  service.startSchedule({ schedule: () => handle }, lifecycle);
  await Promise.resolve();
  const active = service.runCycleIfDue();
  stop();
  expect(signal.aborted).toBe(true);
  await drain();
  expect((await active).outcome).toBe('cancelled');
  expect(handle.stop).toHaveBeenCalled();
  expect((await service.runCycleIfDue()).outcome).toBe('disabled');
});

test('progress persists and restore fence is checked during execution', async () => {
  let blocked = false;
  const executeCycleFn = async opts => {
    opts.onProgress({ phase: 'track1_export', track1: { status: 'running', phase: 'exporting' } });
    blocked = true;
    opts.checkFence();
    return verified(opts);
  };
  const { service } = makeService({ executeCycleFn, isRestoreBlocked: () => blocked });
  expect(await service.runCycleIfDue()).toMatchObject({ outcome: 'failed', code: 'BACKUP_SCHEDULE_RESTORE_FENCED' });
  expect(service.getStatus().state).toBe('restore-fenced');
});

test('preflight fencing, cancellation, retry then success and next-day latch clearance', async () => {
  let code = 'BACKUP_SCHEDULE_RESTORE_FENCED';
  const preflightFn = async opts => {
    opts.isRestoreFenced(); opts.isRestoreBlocked(); opts.isManualExportActive();
    if (code) throw error(code);
    return { destination: { id: 'main' }, configRevision: 'revision' };
  };
  const { service } = makeService({ preflightFn });
  expect((await service.runCycleIfDue()).outcome).toBe('fenced');
  code = 'BACKUP_SCHEDULE_CANCELLED';
  expect((await service.runCycleIfDue()).outcome).toBe('deferred');
  code = 'INCOMPLETE_PUBLICATION';
  expect((await service.runCycleIfDue()).outcome).toBe('failed');
  clock += ONE_DAY; code = null;
  expect((await service.runCycleIfDue()).outcome).toBe('verified');
});

test('destination snapshots and lifecycle refusal are handled without scheduling', () => {
  const raw = { version: 1, hour: 2, minute: 0, destinationId: 'main', encryptionMode: 'plain',
    scriptMode: 'module', camera: { dest: path.join(root, 'camera'), sourceMode: 'local' } };
  const snapshot = { enabled: true, state: 'available', destinations: [{ id: 'main', root: path.join(root, 'dest') }] };
  const env = { BACKUP_SCHEDULE_ENABLED: '1', BACKUP_SCHEDULE_JSON: JSON.stringify(raw),
    BACKUP_SCHEDULE_STATE_DIR: path.join(root, 'state') };
  const setup = makeService({ env, destinationConfig: { snapshot: () => snapshot } });
  expect(setup.service.config.state).toBe('available');
  const cron = { schedule: jest.fn() };
  expect(setup.service.startSchedule(cron, { isAccepting: () => false })).toBeNull();
  expect(cron.schedule).not.toHaveBeenCalled();
  expect(makeService({ env, destinationConfig: snapshot }).service.config.state).toBe('available');
});

test('unexpected lifecycle invocation failures are logged', async () => {
  const { service, deps } = makeService();
  const lifecycle = { isAccepting: () => true, run: () => Promise.reject(new Error('unexpected')) };
  const handle = service.startSchedule({ schedule: () => ({ stop() {} }) }, lifecycle);
  await Promise.resolve();
  expect(deps.logger.error).toHaveBeenCalled();
  handle.stop();
});

test('defers when startup lock is held by a live peer and runs once cleared, or defers on live lock contention', async () => {
  const stateDir = path.join(root, 'state-lock');
  const existing = createBackupScheduleJournal({ stateDir, nowFn: () => clock });
  existing.load();
  const existingLock1 = existing.acquireLock({ cycleId: '11111111-1111-4111-8111-111111111111', attemptId: '22222222-2222-4222-8222-222222222222', nowMs: clock });
  const raw = { version: 1, hour: 2, minute: 0, destinationId: 'main', encryptionMode: 'plain',
    scriptMode: 'module', camera: { dest: path.join(root, 'camera'), sourceMode: 'local' } };
  const env = { BACKUP_SCHEDULE_ENABLED: '1', BACKUP_SCHEDULE_JSON: JSON.stringify(raw), BACKUP_SCHEDULE_STATE_DIR: stateDir };
  const { service } = makeService({ env });
  expect(await service.runCycleIfDue()).toEqual({ outcome: 'deferred', code: 'BACKUP_SCHEDULE_LOCK_HELD' });
  existing.releaseLock(existingLock1);
  expect((await service.runCycleIfDue()).outcome).toBe('verified');

  // Simulate another process acquiring kernel flock AFTER this service already initialized
  clock += ONE_DAY;
  const { service: contending } = makeService({ env });
  expect(contending.getStatus().state).toBe('ready');
  const existingLock2 = existing.acquireLock({ cycleId: '33333333-3333-4333-8333-333333333333', attemptId: '44444444-4444-4444-8444-444444444444', nowMs: clock });
  try {
    expect(await contending.runCycleIfDue()).toMatchObject({ outcome: 'deferred', code: 'BACKUP_SCHEDULE_LOCK_HELD' });
  } finally {
    existing.releaseLock(existingLock2);
  }
});

test('two independent service instances serialize via lock+reload without duplicating a verified day', async () => {
  const stateDir = path.join(root, 'state-peers');
  const raw = { version: 1, hour: 2, minute: 0, destinationId: 'main', encryptionMode: 'plain',
    scriptMode: 'module', camera: { dest: path.join(root, 'camera'), sourceMode: 'local' } };
  const env = { BACKUP_SCHEDULE_ENABLED: '1', BACKUP_SCHEDULE_JSON: JSON.stringify(raw), BACKUP_SCHEDULE_STATE_DIR: stateDir };
  const peerA = makeService({ env });
  const peerB = makeService({ env });
  // Both initialize while journal is empty
  expect(peerA.service.getStatus().state).toBe('unprotected');
  expect(peerB.service.getStatus().state).toBe('unprotected');
  // Peer A runs and verifies today
  expect((await peerA.service.runCycleIfDue()).outcome).toBe('verified');
  // Peer B acquires lock, reloads journal, and sees today already verified (zero duplicate run!)
  expect(await peerB.service.runCycleIfDue()).toEqual({ outcome: 'noop_already_verified', scheduleDay: '2026-12-07' });
  expect(peerB.deps.executeCycleFn).not.toHaveBeenCalled();
});

test('DST fall-back repeated hour preserves both verified day and terminal failed-day retry state', async () => {
  const stateDir = path.join(root, 'state-dst');
  const raw = { version: 1, hour: 1, minute: 30, timezone: 'America/New_York', destinationId: 'main', encryptionMode: 'plain',
    scriptMode: 'module', camera: { dest: path.join(root, 'camera'), sourceMode: 'local' } };
  const env = { BACKUP_SCHEDULE_ENABLED: '1', BACKUP_SCHEDULE_JSON: JSON.stringify(raw), BACKUP_SCHEDULE_STATE_DIR: stateDir };
  // First 01:35 EDT on 2026-11-01 (UTC 05:35)
  clock = Date.parse('2026-11-01T05:35:00.000Z');
  const svc1 = makeService({ env });
  expect(await svc1.service.runCycleIfDue()).toMatchObject({ outcome: 'verified', scheduleDay: '2026-11-01' });
  // Second 01:15 EST on 2026-11-01 (UTC 06:15): dueDay stays 2026-11-01!
  clock = Date.parse('2026-11-01T06:15:00.000Z');
  expect(await svc1.service.runCycleIfDue()).toEqual({ outcome: 'noop_already_verified', scheduleDay: '2026-11-01' });
  expect(svc1.service.getStatus().missed_run_pending).toBe(false);
  const svc2 = makeService({ env });
  expect(await svc2.service.runCycleIfDue({ trigger: 'startup_catchup' })).toEqual({ outcome: 'noop_already_verified', scheduleDay: '2026-11-01' });
  expect(svc2.service.getStatus().latest_verified_cycle.scheduleDay).toBe('2026-11-01');

  // Unprotected + terminal failure on first 01:35 EDT must NOT regress to yesterday or reset budget at second 01:15/01:35 EST
  const failDir = path.join(root, 'state-dst-fail');
  const failEnv = { ...env, BACKUP_SCHEDULE_STATE_DIR: failDir };
  clock = Date.parse('2026-11-01T05:35:00.000Z');
  const failSvc = makeService({ env: failEnv, preflightFn: jest.fn(async () => { throw error('SOURCE_FILES_REMOVED'); }) });
  expect(await failSvc.service.runCycleIfDue()).toMatchObject({ outcome: 'failed', scheduleDay: '2026-11-01', code: 'SOURCE_FILES_REMOVED' });
  clock = Date.parse('2026-11-01T06:15:00.000Z');
  expect(await failSvc.service.runCycleIfDue()).toMatchObject({ outcome: 'skipped_terminal', scheduleDay: '2026-11-01' });
  clock = Date.parse('2026-11-01T06:35:00.000Z');
  expect(await failSvc.service.runCycleIfDue()).toMatchObject({ outcome: 'skipped_terminal', scheduleDay: '2026-11-01' });
  expect(failSvc.deps.preflightFn).toHaveBeenCalledTimes(1);
});

test('notifyRestoreMutation fences an active peer holding the lock via durable marker and persists across restart', async () => {
  const stateDir = path.join(root, 'state-peer-fence');
  const raw = { version: 1, hour: 2, minute: 0, destinationId: 'main', encryptionMode: 'plain',
    scriptMode: 'module', camera: { dest: path.join(root, 'camera'), sourceMode: 'local' } };
  const env = { BACKUP_SCHEDULE_ENABLED: '1', BACKUP_SCHEDULE_JSON: JSON.stringify(raw), BACKUP_SCHEDULE_STATE_DIR: stateDir };
  const peerRestoring = makeService({ env });
  const peerRunning = makeService({
    env,
    executeCycleFn: async opts => {
      // While peerRunning holds the stateDir kernel flock, peerRestoring triggers restore mutation!
      peerRestoring.service.notifyRestoreMutation();
      // Peer's checkFence MUST observe the durable marker immediately and abort before committing!
      opts.checkFence();
      return verified(opts);
    }
  });
  expect(await peerRunning.service.runCycleIfDue()).toMatchObject({ outcome: 'failed', code: 'BACKUP_SCHEDULE_RESTORE_FENCED' });
  // Fresh restart after contended restore STILL sees restore-fenced durably!
  const restarted = makeService({ env });
  expect(restarted.service.getStatus().state).toBe('restore-fenced');
  expect(await restarted.service.runCycleIfDue()).toMatchObject({ outcome: 'fenced', code: 'BACKUP_SCHEDULE_RESTORE_FENCED' });
});

test('Track 1 publication uncertainty stays latched across days even when camera preflight is clean', async () => {
  const stateDir = path.join(root, 'state-t1-latch');
  const raw = { version: 1, hour: 2, minute: 0, destinationId: 'main', encryptionMode: 'plain',
    scriptMode: 'module', camera: { dest: path.join(root, 'camera'), sourceMode: 'local' } };
  const env = { BACKUP_SCHEDULE_ENABLED: '1', BACKUP_SCHEDULE_JSON: JSON.stringify(raw), BACKUP_SCHEDULE_STATE_DIR: stateDir };
  let failTrack1 = true;
  const { service, deps } = makeService({
    env,
    executeCycleFn: jest.fn(async opts => {
      if (failTrack1) throw error('BACKUP_DELIVERY_COMPLETION_UNCERTAIN');
      return verified(opts);
    })
  });
  expect((await service.runCycleIfDue()).outcome).toBe('failed');
  expect(service.getStatus().state).toBe('reconciliation-required');
  // Next day with clean camera preflight must NOT clear a Track 1 uncertainty latch!
  clock += ONE_DAY;
  failTrack1 = false;
  expect(await service.runCycleIfDue()).toMatchObject({ outcome: 'latched', code: 'BACKUP_DELIVERY_COMPLETION_UNCERTAIN' });
  expect(deps.executeCycleFn).toHaveBeenCalledTimes(1);
});

test('notifyRestoreMutation persists durable restore fence even before startSchedule or getStatus', async () => {
  const stateDir = path.join(root, 'state-fence-early');
  const raw = { version: 1, hour: 2, minute: 0, destinationId: 'main', encryptionMode: 'plain',
    scriptMode: 'module', camera: { dest: path.join(root, 'camera'), sourceMode: 'local' } };
  const env = { BACKUP_SCHEDULE_ENABLED: '1', BACKUP_SCHEDULE_JSON: JSON.stringify(raw), BACKUP_SCHEDULE_STATE_DIR: stateDir };
  const svc1 = makeService({ env });
  svc1.service.notifyRestoreMutation();
  // Fresh process after restart still observes durable restore-fenced state
  const svc2 = makeService({ env });
  expect(svc2.service.getStatus().state).toBe('restore-fenced');
  expect(await svc2.service.runCycleIfDue()).toMatchObject({ outcome: 'fenced', code: 'BACKUP_SCHEDULE_RESTORE_FENCED' });
});

test('defers cleanly when manual export starts between preflight and Track 1 without spending retry budget', async () => {
  const stateDir = path.join(root, 'state-busy-late');
  const raw = { version: 1, hour: 2, minute: 0, destinationId: 'main', encryptionMode: 'plain',
    scriptMode: 'module', camera: { dest: path.join(root, 'camera'), sourceMode: 'local' } };
  const env = { BACKUP_SCHEDULE_ENABLED: '1', BACKUP_SCHEDULE_JSON: JSON.stringify(raw), BACKUP_SCHEDULE_STATE_DIR: stateDir };
  const { service } = makeService({
    env,
    executeCycleFn: async () => { throw error('BACKUP_SCHEDULE_MANUAL_EXPORT_BUSY'); }
  });
  expect(await service.runCycleIfDue()).toMatchObject({ outcome: 'deferred', code: 'BACKUP_SCHEDULE_MANUAL_EXPORT_BUSY' });
  expect(service.getStatus().retry_state).toBeNull();

  // Failure writing restore fence marker fails closed (journal blocked)
  const badMarkerDir = path.join(root, 'state-bad-marker');
  const badEnv = { ...env, BACKUP_SCHEDULE_STATE_DIR: badMarkerDir };
  const badFs = {
    ...fs,
    openSync: (...args) => {
      if (String(args[0]).endsWith('.backup-schedule.restore-fenced')) throw Object.assign(new Error('rofs'), { code: 'EROFS' });
      return fs.openSync(...args);
    }
  };
  const badSvc = makeService({ env: badEnv, fs: badFs });
  expect(() => badSvc.service.assertRestoreFenceEstablished()).toThrow(
    expect.objectContaining({ code: 'BACKUP_SCHEDULE_RESTORE_FENCE_FAILED', status: 503 })
  );
  // Second call sees journal already blocked and still refuses with 503
  expect(() => badSvc.service.notifyRestoreMutation()).toThrow(
    expect.objectContaining({ code: 'BACKUP_SCHEDULE_RESTORE_FENCE_FAILED', status: 503 })
  );
  expect(badSvc.service.getStatus().state).toBe('journal-unavailable');
  // Post-link Track 1 timeout (BACKUP_DELIVERY_COMPLETION_UNCERTAIN) latches reconciliation-required and blocks retries
  const postLinkDir = path.join(root, 'state-post-link');
  const postLinkSvc = makeService({
    env: { ...env, BACKUP_SCHEDULE_STATE_DIR: postLinkDir },
    executeCycleFn: jest.fn(async () => { throw error('BACKUP_DELIVERY_COMPLETION_UNCERTAIN'); })
  });
  expect(await postLinkSvc.service.runCycleIfDue()).toMatchObject({ outcome: 'failed', code: 'BACKUP_DELIVERY_COMPLETION_UNCERTAIN' });
  expect(postLinkSvc.service.getStatus().state).toBe('reconciliation-required');
  clock += ONE_DAY;
  expect(await postLinkSvc.service.runCycleIfDue()).toMatchObject({ outcome: 'latched', code: 'BACKUP_DELIVERY_COMPLETION_UNCERTAIN' });
  expect(postLinkSvc.deps.executeCycleFn).toHaveBeenCalledTimes(1);

  // Calling assertRestoreFenceEstablished while an in-process cycle is active aborts it and fences durably
  const inFlightDir = path.join(root, 'state-inflight-fence');
  let releaseInFlight;
  const inFlightSvc = makeService({
    env: { ...env, BACKUP_SCHEDULE_STATE_DIR: inFlightDir },
    executeCycleFn: async opts => {
      await new Promise(resolve => { releaseInFlight = resolve; });
      opts.checkFence();
      return verified(opts);
    }
  });
  const activeRun = inFlightSvc.service.runCycleIfDue();
  await new Promise(resolve => setImmediate(resolve));
  expect(inFlightSvc.service.assertRestoreFenceEstablished()).toBe(true);
  releaseInFlight();
  expect(await activeRun).toMatchObject({ outcome: 'failed', code: 'BACKUP_SCHEDULE_RESTORE_FENCED' });
  // Disabled scheduler always allows restore without creating files
  const disabledSvc = makeService({ env: { BACKUP_SCHEDULE_ENABLED: '0' } });
  expect(disabledSvc.service.assertRestoreFenceEstablished()).toBe(true);

  // Non-LOCK_HELD error on acquireLock propagates out cleanly
  const lockErrDir = path.join(root, 'state-lock-err');
  const lockErrSvc = makeService({
    env: { ...env, BACKUP_SCHEDULE_STATE_DIR: lockErrDir },
    spawnSync: () => ({ error: new Error('flock failed') })
  });
  await expect(lockErrSvc.service.runCycleIfDue()).rejects.toMatchObject({ code: 'BACKUP_SCHEDULE_LOCK_UNCERTAIN' });
});

test('already-initialized peer reconciles stranded publication-intent crash under acquired lock and latches', async () => {
  const stateDir = path.join(root, 'state-peer-handoff');
  const raw = { version: 1, hour: 2, minute: 0, destinationId: 'main', encryptionMode: 'plain',
    scriptMode: 'module', camera: { dest: path.join(root, 'camera'), sourceMode: 'local' } };
  const env = { BACKUP_SCHEDULE_ENABLED: '1', BACKUP_SCHEDULE_JSON: JSON.stringify(raw), BACKUP_SCHEDULE_STATE_DIR: stateDir };

  // Peer B initializes FIRST while stateDir is idle (so startupLockHeldByOther === false!)
  const peerB = makeService({ env });
  expect(peerB.service.getStatus().state).toBe('unprotected');

  // Peer A runs, reaches Track 1 publication-intent, then crashes (kernel releases flock)
  const peerAJournal = createBackupScheduleJournal({ stateDir, nowFn: () => clock });
  peerAJournal.load();
  const lockA = peerAJournal.acquireLock({
    cycleId: '11111111-1111-4111-8111-111111111111',
    attemptId: '22222222-2222-4222-8222-222222222222',
    nowMs: clock
  });
  peerAJournal.beginCycle({
    cycleId: '11111111-1111-4111-8111-111111111111',
    attemptId: '22222222-2222-4222-8222-222222222222',
    scheduleDay: '2026-12-07',
    trigger: 'scheduled',
    startedAt: clock
  });
  peerAJournal.updateActiveCycle({
    phase: 'track1_publish',
    updatedAt: clock + 500,
    track1: { status: 'running', phase: 'publication-intent', destinationId: 'main' }
  });
  // Simulated SIGKILL of peer A releases kernel flock while activeCycle stays stranded
  peerAJournal.releaseLock(lockA);

  // Peer B (already initialized!) acquires flock, reconciles peer A's publication-intent crash,
  // latches BACKUP_DELIVERY_COMPLETION_UNCERTAIN, and NEVER launches a new attempt!
  clock += 1000;
  expect(await peerB.service.runCycleIfDue()).toMatchObject({
    outcome: 'latched',
    code: 'BACKUP_DELIVERY_COMPLETION_UNCERTAIN'
  });
  expect(peerB.deps.executeCycleFn).not.toHaveBeenCalled();
  expect(peerB.service.getStatus().state).toBe('reconciliation-required');
  expect(peerB.service.getStatus().last_attempt.status).toBe('interrupted');
});

test('releases kernel flock unconditionally in finally even when journal becomes blocked mid-cycle or during restore fence', async () => {
  const stateDir = path.join(root, 'state-release-on-blocked');
  const raw = { version: 1, hour: 2, minute: 0, destinationId: 'main', encryptionMode: 'plain',
    scriptMode: 'module', camera: { dest: path.join(root, 'camera'), sourceMode: 'local' } };
  const env = { BACKUP_SCHEDULE_ENABLED: '1', BACKUP_SCHEDULE_JSON: JSON.stringify(raw), BACKUP_SCHEDULE_STATE_DIR: stateDir };

  // 1. Journal I/O failure during runCycleIfDue blocks the journal, yet kernel flock MUST be released!
  let failJournalRename = false;
  const flakyFs = {
    ...fs,
    renameSync: (...args) => {
      if (failJournalRename && String(args[0]).endsWith('.backup-schedule-journal.json.tmp')) {
        throw Object.assign(new Error('disk io error'), { code: 'EIO' });
      }
      return fs.renameSync(...args);
    }
  };
  const svc1 = makeService({ env, fs: flakyFs });
  expect(svc1.service.getStatus().state).toBe('unprotected');
  failJournalRename = true;
  expect(await svc1.service.runCycleIfDue()).toMatchObject({ outcome: 'failed', code: 'BACKUP_SCHEDULE_JOURNAL_UNAVAILABLE' });
  expect(svc1.service.getStatus().state).toBe('journal-unavailable');

  // Another peer can IMMEDIATELY acquire kernel flock (proving svc1 did not leak lockHandle!)
  const peerCheck1 = createBackupScheduleJournal({ stateDir, nowFn: () => clock });
  peerCheck1.load();
  expect(peerCheck1.reconcileStartup({ nowMs: clock }).lockHeldByOther).toBe(false);

  // 2. Journal I/O failure inside assertRestoreFenceEstablished() while holding fenceLock also releases flock!
  const fenceDir = path.join(root, 'state-fence-release-blocked');
  const fenceEnv = { ...env, BACKUP_SCHEDULE_STATE_DIR: fenceDir };
  let failFenceJournalWrite = false;
  const flakyFenceFs = {
    ...fs,
    renameSync: (...args) => {
      if (failFenceJournalWrite && String(args[0]).endsWith('.backup-schedule-journal.json.tmp')) {
        throw Object.assign(new Error('disk io error'), { code: 'EIO' });
      }
      return fs.renameSync(...args);
    }
  };
  const svc2 = makeService({ env: fenceEnv, fs: flakyFenceFs });
  expect(svc2.service.getStatus().state).toBe('unprotected');
  failFenceJournalWrite = true;
  expect(svc2.service.assertRestoreFenceEstablished()).toBe(true);
  expect(svc2.service.getStatus().state).toBe('journal-unavailable');

  const peerCheck2 = createBackupScheduleJournal({ stateDir: fenceDir, nowFn: () => clock });
  peerCheck2.load();
  expect(peerCheck2.reconcileStartup({ nowMs: clock }).lockHeldByOther).toBe(false);
});
