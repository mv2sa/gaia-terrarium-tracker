'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readScheduleJournalReadOnly } = require('../lib/backup-health-schedule-readonly');
const { createBackupScheduleJournal, createEmptyTrack1, createEmptyTrack2,
  JOURNAL_FILE, JOURNAL_TEMP, RESTORE_FENCE_FILE } = require('../lib/backup-schedule-journal');
const { createBackupSchedulerService } = require('../lib/services/backup-scheduler');

let root, stateDir;
beforeEach(() => { root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'health-schedule-')); stateDir = path.join(root, 'state'); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function service(extra = {}) {
  const raw = { version: 1, hour: 2, minute: 0, timezone: 'Etc/UTC', destinationId: 'main',
    encryptionMode: 'plain', scriptMode: 'module', camera: { dest: path.join(root, 'camera'), sourceMode: 'local' } };
  return createBackupSchedulerService({ notesDir: path.join(root, 'notes'), timelapseDir: path.join(root, 'frames'),
    repoRoot: '/repo', env: { BACKUP_SCHEDULE_ENABLED: '1', BACKUP_SCHEDULE_JSON: JSON.stringify(raw),
      BACKUP_SCHEDULE_STATE_DIR: stateDir }, nowFn: () => Date.parse('2026-12-07T03:00:00Z'),
    preflightFn: async () => { throw Object.assign(new Error('failed'), { code: 'TEMPORARY_ERROR' }); },
    logger: { error: () => {} }, ...extra });
}

test('missing state and disabled or invalid configuration do not initialize', () => {
  const flock = jest.fn();
  expect(service({ spawnSync: flock }).inspectStatus()).toMatchObject({ state: 'unprotected', history_visibility: 'inspected' });
  expect(fs.existsSync(stateDir)).toBe(false);
  expect(flock).not.toHaveBeenCalled();
  expect(service({ env: {} }).inspectStatus()).toMatchObject({ state: 'disabled', history_visibility: 'not_inspected_when_disabled' });
  expect(service({ env: { BACKUP_SCHEDULE_ENABLED: '1' } }).inspectStatus()).toMatchObject({ state: 'invalid-configuration', history_visibility: 'not_inspected_config_invalid' });
  expect(service({ restoredInstallation: true }).inspectStatus()).toMatchObject({ state: 'disabled', restore_fenced: true });
});

test('stale active cycle is inspected without reconciliation', () => {
  const journal = createBackupScheduleJournal({ stateDir });
  journal.load();
  journal.beginCycle({ cycleId: '11111111-1111-4111-8111-111111111111',
    attemptId: '22222222-2222-4222-8222-222222222222', scheduleDay: '2026-12-07', trigger: 'scheduled', startedAt: 1 });
  const before = fs.readFileSync(path.join(stateDir, JOURNAL_FILE));
  expect(service().inspectStatus()).toMatchObject({ state: 'reconciliation-required',
    code: 'BACKUP_SCHEDULE_ACTIVE_CYCLE_UNRECONCILED', due_day: '2026-12-07', active_run: { in_process: false } });
  expect(fs.readFileSync(path.join(stateDir, JOURNAL_FILE))).toEqual(before);
});

test('temporary journal does not poison subsequent scheduler execution', async () => {
  fs.mkdirSync(stateDir, { mode: 0o700 });
  fs.writeFileSync(path.join(stateDir, JOURNAL_TEMP), '');
  const scheduler = service();
  expect(scheduler.inspectStatus()).toMatchObject({ state: 'journal-unavailable', code: 'BACKUP_SCHEDULE_JOURNAL_TEMP_PRESENT' });
  fs.unlinkSync(path.join(stateDir, JOURNAL_TEMP));
  expect(await scheduler.runCycleIfDue()).toMatchObject({ outcome: 'failed', code: 'TEMPORARY_ERROR' });
});

test('blocked live journal remains unavailable even after disk is repaired', () => {
  const scheduler = service();
  scheduler.getStatus();
  fs.writeFileSync(path.join(stateDir, JOURNAL_TEMP), '');
  scheduler.getStatus();
  fs.unlinkSync(path.join(stateDir, JOURNAL_TEMP));
  expect(scheduler.inspectStatus()).toMatchObject({ state: 'journal-unavailable',
    code: 'BACKUP_SCHEDULE_JOURNAL_UNAVAILABLE', history_visibility: 'unavailable',
    due_day: null, missed_run_pending: false });
});

test('reader reports marker, invalid journal and private directory failures', () => {
  fs.mkdirSync(stateDir, { mode: 0o700 });
  fs.writeFileSync(path.join(stateDir, RESTORE_FENCE_FILE), '');
  expect(readScheduleJournalReadOnly({ stateDir })).toMatchObject({ ok: true, restoreFenceMarker: true });
  fs.writeFileSync(path.join(stateDir, JOURNAL_FILE), '{}\n', { mode: 0o600 });
  expect(readScheduleJournalReadOnly({ stateDir })).toMatchObject({ ok: false, restoreFenceMarker: true });
  fs.chmodSync(stateDir, 0o755);
  expect(readScheduleJournalReadOnly({ stateDir })).toMatchObject({ ok: false, reason: 'BACKUP_SCHEDULE_JOURNAL_UNAVAILABLE' });
});

test('verified and failed cycles project wire timestamps, evidence and retry state', async () => {
  let now = Date.parse('2026-12-07T03:00:00Z');
  const iso = new Date(now - 10000).toISOString();
  const scheduler = service({ nowFn: () => now, preflightFn: async () => ({ destination: { id: 'main' } }),
    executeCycleFn: async opts => {
      const track1 = { ...createEmptyTrack1(opts.attemptId), status: 'verified', phase: 'verified',
        destinationId: 'main', archiveLeaf: 'archive.zip', receiptLeaf: 'receipt.json', sha256: 'a'.repeat(64),
        bytes: 10, generatedAt: iso, verifiedAt: iso, riskCondition: 'unknown' };
      const track2 = { ...createEmptyTrack2(), status: 'verified', runId: 'b'.repeat(32), mode: 'full',
        files: 1, bytes: 2, transferredFiles: 1, transferredBytes: 2, reusedFiles: 0,
        manifestSha256: 'c'.repeat(64), inventoryIso: iso, publishedSeq: 1 };
      opts.onProgress({ phase: 'committing', track1, track2 });
      return { cutoff: iso, track1Cutoff: iso, track2Cutoff: iso, trackSkewSeconds: 0, completedAt: now, track1, track2 };
    } });
  expect((await scheduler.runCycleIfDue()).outcome).toBe('verified');
  expect(scheduler.inspectStatus()).toMatchObject({ state: 'ready', rpo_age_seconds: 10, missed_run_pending: false,
    latest_verified_cycle: { started_at: new Date(now).toISOString(), completed_at: new Date(now).toISOString(),
      track1: { destination_id: 'main', archive_bytes: '10' },
      track2: { point_logical_bytes: '2', transferred_bytes: '2' } },
    last_attempt: { started_at: new Date(now).toISOString(), ended_at: new Date(now).toISOString() } });
  now += 86400000;
  expect(scheduler.inspectStatus()).toMatchObject({ missed_run_pending: true, rpo_age_seconds: 86410 });
  const fail = service({ nowFn: () => now, preflightFn: async () => { throw Object.assign(new Error(), { code: 'INTEGRITY' }); } });
  expect((await fail.runCycleIfDue()).outcome).toBe('failed');
  expect(fail.inspectStatus()).toMatchObject({ state: 'reconciliation-required',
    retry_state: { schedule_day: '2026-12-08', terminal_for_day: true, next_retry_at: null,
      updated_at: new Date(now).toISOString() }, reconciliation_latched: { code: 'INTEGRITY', latched_at: new Date(now).toISOString() } });
});

test('active memory snapshot and restore fence', async () => {
  let release;
  const scheduler = service({ preflightFn: async () => ({ destination: { id: 'main' } }),
    executeCycleFn: () => new Promise((resolve, reject) => { release = reject; }) });
  const task = scheduler.runCycleIfDue();
  await Promise.resolve();
  expect(scheduler.inspectStatus()).toMatchObject({ state: 'running', active_run: { in_process: true,
    started_at: '2026-12-07T03:00:00.000Z' } });
  release(Object.assign(new Error(), { code: 'INTEGRITY' }));
  await task;
  scheduler.notifyRestoreMutation();
  expect(scheduler.inspectStatus()).toMatchObject({ state: 'restore-fenced', missed_run_pending: false });
});

test('reader detects identity mismatch, noncanonical bytes, probe and close failures', () => {
  const journal = createBackupScheduleJournal({ stateDir });
  journal.load();
  journal.setRestoreFenced(false);
  const file = path.join(stateDir, JOURNAL_FILE);
  const canonical = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, `${canonical} `);
  expect(readScheduleJournalReadOnly({ stateDir }).ok).toBe(false);
  const parsed = JSON.parse(canonical);
  parsed.rootIdentity.ino++;
  fs.writeFileSync(file, `${JSON.stringify(parsed)}\n`);
  expect(readScheduleJournalReadOnly({ stateDir }).ok).toBe(false);
  const throwing = { ...fs, lstatSync: target => {
    if (String(target).endsWith(RESTORE_FENCE_FILE)) throw Object.assign(new Error(), { code: 'EACCES' });
    return fs.lstatSync(target);
  } };
  expect(readScheduleJournalReadOnly({ stateDir, fs: throwing })).toMatchObject({ ok: false, restoreFenceMarker: false });
  let closes = 0;
  const closeFail = { ...fs, closeSync: fd => { fs.closeSync(fd); if (++closes === 6) throw new Error(); } };
  expect(readScheduleJournalReadOnly({ stateDir, fs: closeFail }).ok).toBe(false);
});

test('reader handles failed probes and close failures without writes', () => {
  const denied = Object.assign(new Error(), { code: 'EACCES' });
  expect(readScheduleJournalReadOnly({ stateDir, fs: { ...fs, openSync: () => { throw denied; },
    lstatSync: () => { throw denied; } } })).toMatchObject({ ok: false, stateDirExists: true });
  fs.mkdirSync(stateDir, { mode: 0o700 });
  let rootFd;
  const wrapped = { ...fs,
    openSync: (...args) => { const fd = fs.openSync(...args); rootFd = fd; return fd; },
    closeSync: fd => { fs.closeSync(fd); if (fd === rootFd) throw denied; } };
  expect(readScheduleJournalReadOnly({ stateDir, fs: wrapped })).toMatchObject({ ok: false });
  for (const leaf of [JOURNAL_TEMP, JOURNAL_FILE]) {
    const fake = { ...fs, lstatSync: target => {
      if (String(target).endsWith(leaf)) throw denied;
      return fs.lstatSync(target);
    } };
    expect(readScheduleJournalReadOnly({ stateDir, fs: fake })).toMatchObject({ ok: false });
  }
});

test('terminal and retryable failures are projected separately from latches', async () => {
  let code = 'TEMPORARY_ERROR';
  const scheduler = service({ preflightFn: async () => { throw Object.assign(new Error(), { code }); } });
  await scheduler.runCycleIfDue();
  expect(scheduler.inspectStatus()).toMatchObject({ state: 'unprotected',
    retry_state: { terminal_for_day: false, next_retry_at: '2026-12-07T03:05:00.000Z' } });
  code = 'SENSOR_AUTHORITY_UNAVAILABLE';
  await scheduler.runCycleIfDue({ trigger: 'manual_test' });
  expect(scheduler.inspectStatus()).toMatchObject({ state: 'failed',
    retry_state: { terminal_for_day: true }, reconciliation_latched: null });
  expect(service({ env: {}, isRestoreBlocked: () => true }).inspectStatus()).toMatchObject({ restore_fenced: false });
});

test('disabled, invalid and restored inspection never probes restore lock', () => {
  const isRestoreBlocked = jest.fn(() => { throw new Error('disk fault'); });
  expect(service({ env: {}, isRestoreBlocked }).inspectStatus()).toMatchObject({ state: 'disabled', restore_fenced: false });
  expect(service({ env: { BACKUP_SCHEDULE_ENABLED: '1' }, isRestoreBlocked }).inspectStatus())
    .toMatchObject({ state: 'invalid-configuration', restore_fenced: false });
  expect(service({ restoredInstallation: true, isRestoreBlocked }).inspectStatus())
    .toMatchObject({ state: 'disabled', restore_fenced: true });
  expect(isRestoreBlocked).not.toHaveBeenCalled();
});
