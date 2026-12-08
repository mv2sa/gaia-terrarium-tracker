'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const {
  JOURNAL_FILE,
  JOURNAL_TEMP,
  JOURNAL_VERSION,
  MAX_HISTORY_RUNS,
  createEmptyTrack1,
  createEmptyTrack2,
  createBackupScheduleJournal
} = require('../lib/backup-schedule-journal');

const CYCLE_1 = '11111111-1111-4111-8111-111111111111';
const ATTEMPT_1 = '22222222-2222-4222-8222-222222222222';
const CYCLE_2 = '33333333-3333-4333-8333-333333333333';
const ATTEMPT_2 = '44444444-4444-4444-8444-444444444444';
const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const RUN_HEX = 'c'.repeat(32);

function makeVerifiedTrack1(attemptId = ATTEMPT_1) {
  return {
    ...createEmptyTrack1(attemptId),
    status: 'verified',
    phase: 'verified',
    destinationId: 'nas-main',
    archiveLeaf: `scheduled-backup-${attemptId}.zip`,
    receiptLeaf: `scheduled-backup-${attemptId}.receipt.json`,
    sha256: SHA_A,
    bytes: 4096,
    generatedAt: '2026-12-07T02:00:00.000Z',
    sensorSnapshotTime: '2026-12-07T02:00:05.000Z',
    verifiedAt: '2026-12-07T02:02:00.000Z',
    riskCondition: 'different-filesystem-unverified',
    independence: 'unverified',
    errorCode: null
  };
}

function makeVerifiedTrack2() {
  return {
    ...createEmptyTrack2(),
    status: 'verified',
    runId: RUN_HEX,
    mode: 'incremental',
    files: 120,
    bytes: 1048576,
    transferredFiles: 2,
    transferredBytes: 8192,
    reusedFiles: 118,
    manifestSha256: SHA_B,
    inventoryIso: '2026-12-07T02:03:00.000Z',
    publishedSeq: 5,
    errorCode: null
  };
}

describe('backup-schedule-journal', () => {
  let root;
  let stateDir;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c10-journal-'));
    fs.chmodSync(root, 0o700);
    stateDir = path.join(root, 'backup-scheduler-state');
  });

  afterEach(() => {
    if (root && fs.existsSync(root)) {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('validates constructor and helper inputs', () => {
    expect(() => createBackupScheduleJournal({ stateDir: 'relative/path' })).toThrow(
      expect.objectContaining({ code: 'BACKUP_SCHEDULE_JOURNAL_INVALID' })
    );
    expect(() => createEmptyTrack1('not-a-uuid')).toThrow(
      expect.objectContaining({ code: 'BACKUP_SCHEDULE_JOURNAL_INVALID' })
    );
    const t1 = createEmptyTrack1(ATTEMPT_1);
    expect(t1.status).toBe('pending');
    expect(t1.independence).toBe('unverified');
    expect(createEmptyTrack2().status).toBe('pending');
  });

  test('initializes clean 0700 stateDir, runs full verified cycle, and reloads cleanly across restart', () => {
    let clock = 1796608800000;
    const journal = createBackupScheduleJournal({ stateDir, nowFn: () => clock });
    expect(journal.snapshot()).toBeNull();
    expect(journal.status().loaded).toBe(false);

    const initial = journal.load();
    expect(initial.version).toBe(JOURNAL_VERSION);
    expect(initial.latestVerifiedCycle).toBeNull();
    expect(fs.statSync(stateDir).mode & 0o777).toBe(0o700);

    const lock = journal.acquireLock({ cycleId: CYCLE_1, attemptId: ATTEMPT_1, nowMs: clock });
    expect(() => journal.acquireLock({ cycleId: CYCLE_2, attemptId: ATTEMPT_2, nowMs: clock })).toThrow(
      expect.objectContaining({ code: 'BACKUP_SCHEDULE_LOCK_HELD' })
    );

    journal.beginCycle({ cycleId: CYCLE_1, attemptId: ATTEMPT_1, scheduleDay: '2026-12-07', trigger: 'scheduled', startedAt: clock });
    expect(() => journal.beginCycle({ cycleId: CYCLE_2, attemptId: ATTEMPT_2, scheduleDay: '2026-12-07', trigger: 'retry' })).toThrow(
      expect.objectContaining({ code: 'BACKUP_SCHEDULE_LOCK_HELD' })
    );

    clock += 1000;
    journal.updateActiveCycle({
      phase: 'track1_publish',
      updatedAt: clock,
      track1: { status: 'running', phase: 'publication-intent', destinationId: 'nas-main' }
    });
    expect(journal.snapshot().activeCycle.phase).toBe('track1_publish');

    // Refuses partial-category verification
    expect(() => journal.completeCycleVerified({
      cutoff: '2026-12-07T02:00:00.000Z',
      track1Cutoff: '2026-12-07T02:00:00.000Z',
      track2Cutoff: '2026-12-07T02:03:00.000Z',
      trackSkewSeconds: 180,
      completedAt: clock + 5000,
      track1: makeVerifiedTrack1(),
      track2: createEmptyTrack2()
    })).toThrow(expect.objectContaining({ code: 'BACKUP_SCHEDULE_CATEGORY_INCOMPLETE' }));

    clock += 5000;
    const t1 = makeVerifiedTrack1();
    const t2 = makeVerifiedTrack2();
    journal.updateActiveCycle({ phase: 'committing', updatedAt: clock, track1: t1, track2: t2 });
    const completed = journal.completeCycleVerified({
      cutoff: '2026-12-07T02:00:00.000Z',
      track1Cutoff: '2026-12-07T02:00:00.000Z',
      track2Cutoff: '2026-12-07T02:03:00.000Z',
      trackSkewSeconds: 180,
      completedAt: clock,
      track1: t1,
      track2: t2
    });
    expect(completed.activeCycle).toBeNull();
    expect(completed.latestVerifiedCycle.scheduleDay).toBe('2026-12-07');
    expect(completed.runs).toHaveLength(1);
    expect(journal.releaseLock(lock)).toBe(true);
    expect(journal.releaseLock(lock)).toBe(false);

    // Reload in fresh instance
    const reloaded = createBackupScheduleJournal({ stateDir, nowFn: () => clock + 1000 });
    const loadedState = reloaded.load();
    expect(loadedState.latestVerifiedCycle.cycleId).toBe(CYCLE_1);
    expect(loadedState.latestVerifiedCycle.encryption).toBe('plain');
    expect(reloaded.reconcileStartup({ nowMs: clock + 2000 })).toEqual({
      reconciled: false, interruptedAttemptId: null, lockHeldByOther: false, blocked: false
    });
  });

  test('failActiveCycle preserves latestVerifiedCycle and updates retryState / reconciliationLatched', () => {
    let clock = 1796608800000;
    const journal = createBackupScheduleJournal({ stateDir, nowFn: () => clock });
    journal.load();

    // First verified cycle
    journal.beginCycle({ cycleId: CYCLE_1, attemptId: ATTEMPT_1, scheduleDay: '2026-12-06', trigger: 'scheduled', startedAt: clock });
    const v1 = makeVerifiedTrack1(ATTEMPT_1);
    const v2 = makeVerifiedTrack2();
    journal.updateActiveCycle({ phase: 'committing', updatedAt: clock + 1500, track1: v1, track2: v2 });
    journal.completeCycleVerified({
      cutoff: '2026-12-06T02:00:00.000Z',
      track1Cutoff: '2026-12-06T02:00:00.000Z',
      track2Cutoff: '2026-12-06T02:01:00.000Z',
      trackSkewSeconds: 60,
      completedAt: clock + 2000,
      track1: v1,
      track2: v2
    });

    // Second cycle fails after Track 1 verified, Track 2 failed
    clock += 86400000;
    journal.beginCycle({ cycleId: CYCLE_2, attemptId: ATTEMPT_2, scheduleDay: '2026-12-07', trigger: 'scheduled', startedAt: clock });
    const failed = journal.failActiveCycle({
      status: 'failed',
      endedAt: clock + 3000,
      errorCode: 'INCOMPLETE_PUBLICATION',
      track1: makeVerifiedTrack1(ATTEMPT_2),
      track2: { ...createEmptyTrack2(), status: 'failed', errorCode: 'INCOMPLETE_PUBLICATION' },
      retryState: {
        scheduleDay: '2026-12-07', attemptsForDay: 1, nextRetryAt: null,
        terminalForDay: true, lastErrorCode: 'INCOMPLETE_PUBLICATION', updatedAt: clock + 3000
      },
      reconciliationLatched: {
        scheduleDay: '2026-12-07', attemptId: ATTEMPT_2, code: 'INCOMPLETE_PUBLICATION', latchedAt: clock + 3000
      }
    });

    // Prior verified point survives!
    expect(failed.latestVerifiedCycle.scheduleDay).toBe('2026-12-06');
    expect(failed.runs[0].status).toBe('failed');
    expect(failed.runs[0].track1.status).toBe('verified');
    expect(failed.runs[0].track2.status).toBe('failed');
    expect(failed.reconciliationLatched.code).toBe('INCOMPLETE_PUBLICATION');

    // Clear latch & set restore fence
    journal.clearReconciliationLatch();
    expect(journal.snapshot().reconciliationLatched).toBeNull();
    // Idempotent second clear
    journal.clearReconciliationLatch();
    journal.recordRetryOrLatch({ retryState: null });
    expect(journal.snapshot().retryState).toBeNull();
    journal.setRestoreFenced(true);
    expect(journal.status().restoreFenced).toBe(true);
  });

  test('reconcileStartup enforces kernel flock across real processes and recovers immediately after SIGKILL', async () => {
    const clock = 1796608800000;
    const j1 = createBackupScheduleJournal({ stateDir, nowFn: () => clock });
    j1.load();
    j1.beginCycle({ cycleId: CYCLE_1, attemptId: ATTEMPT_1, scheduleDay: '2026-12-07', trigger: 'startup_catchup', startedAt: clock });
    j1.updateActiveCycle({
      phase: 'track2_camera',
      updatedAt: clock + 500,
      track1: makeVerifiedTrack1(ATTEMPT_1),
      track2: { status: 'running' }
    });

    // Spawn a real separate Node process holding the kernel flock on stateDir
    const holderScript = `
      const { createBackupScheduleJournal } = require(${JSON.stringify(path.resolve(__dirname, '../lib/backup-schedule-journal'))});
      const j = createBackupScheduleJournal({ stateDir: ${JSON.stringify(stateDir)} });
      j.load();
      j.acquireLock({ cycleId: ${JSON.stringify(CYCLE_1)}, attemptId: ${JSON.stringify(ATTEMPT_1)}, nowMs: ${clock} });
      process.stdout.write('LOCKED\\n');
      setInterval(() => {}, 10000);
    `;
    const child = spawn(process.execPath, ['-e', holderScript], { stdio: ['ignore', 'pipe', 'pipe'] });
    try {
      await new Promise((resolve, reject) => {
        let out = '';
        child.stdout.on('data', chunk => {
          out += chunk.toString('utf8');
          if (out.includes('LOCKED')) resolve();
        });
        child.once('exit', code => reject(new Error(`Holder exited early: ${code}`)));
      });

      // While live child holds kernel flock, another process MUST see lockHeldByOther and NEVER interrupt activeCycle!
      const jContender = createBackupScheduleJournal({ stateDir, nowFn: () => clock + 5000 });
      jContender.load();
      expect(jContender.reconcileStartup({ nowMs: clock + 5000 })).toEqual({
        reconciled: false, interruptedAttemptId: null, lockHeldByOther: true, blocked: false
      });
      expect(() => jContender.acquireLock({ cycleId: CYCLE_2, attemptId: ATTEMPT_2, nowMs: clock + 5000 }))
        .toThrow(expect.objectContaining({ code: 'BACKUP_SCHEDULE_LOCK_HELD' }));
      expect(jContender.snapshot().activeCycle.attemptId).toBe(ATTEMPT_1);

      // SIGKILL the holder: Linux kernel atomically releases flock with zero stale lock files!
      const exited = new Promise(resolve => child.once('exit', resolve));
      child.kill('SIGKILL');
      await exited;

      const jRecovered = createBackupScheduleJournal({ stateDir, nowFn: () => clock + 6000 });
      jRecovered.load();
      expect(jRecovered.reconcileStartup({ nowMs: clock + 6000 })).toEqual({
        reconciled: true, interruptedAttemptId: ATTEMPT_1, lockHeldByOther: false, blocked: false
      });
      expect(jRecovered.snapshot().activeCycle).toBeNull();
      expect(jRecovered.snapshot().runs[0].status).toBe('interrupted');
      expect(jRecovered.snapshot().runs[0].track1.status).toBe('verified');
      expect(jRecovered.snapshot().runs[0].track2.status).toBe('interrupted');
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
  }, 15000);

  test('fails closed on stray temp file, corrupt journal, and wrong journal mode', () => {
    const j = createBackupScheduleJournal({ stateDir });
    j.load();
    j.setRestoreFenced(false);

    // Stray temp file fails closed
    fs.writeFileSync(path.join(stateDir, JOURNAL_TEMP), '{}', { mode: 0o600 });
    const jTemp = createBackupScheduleJournal({ stateDir });
    expect(() => jTemp.load()).toThrow(expect.objectContaining({ code: 'BACKUP_SCHEDULE_JOURNAL_UNAVAILABLE' }));
    expect(jTemp.status().blocked).toBe(true);
    fs.unlinkSync(path.join(stateDir, JOURNAL_TEMP));

    // Wrong mode on journal fails closed
    fs.chmodSync(path.join(stateDir, JOURNAL_FILE), 0o644);
    const jMode = createBackupScheduleJournal({ stateDir });
    expect(() => jMode.load()).toThrow(expect.objectContaining({ code: 'BACKUP_SCHEDULE_JOURNAL_UNAVAILABLE' }));
    fs.chmodSync(path.join(stateDir, JOURNAL_FILE), 0o600);

    // Corrupt JSON fails closed without deleting file
    fs.writeFileSync(path.join(stateDir, JOURNAL_FILE), '{"corrupt":true}\n', { mode: 0o600 });
    const jCorrupt = createBackupScheduleJournal({ stateDir });
    expect(() => jCorrupt.load()).toThrow(expect.objectContaining({ code: 'BACKUP_SCHEDULE_JOURNAL_UNAVAILABLE' }));
    expect(fs.existsSync(path.join(stateDir, JOURNAL_FILE))).toBe(true);
  });

  test('bounds runs history to MAX_HISTORY_RUNS and rejects invalid mutations', () => {
    let clock = 1796608800000;
    const journal = createBackupScheduleJournal({ stateDir, nowFn: () => clock });
    journal.load();

    expect(() => journal.updateActiveCycle({ phase: 'track1_export' })).toThrow(
      expect.objectContaining({ code: 'BACKUP_SCHEDULE_JOURNAL_INVALID' })
    );
    expect(() => journal.completeCycleVerified({ track1: makeVerifiedTrack1(), track2: makeVerifiedTrack2() })).toThrow(
      expect.objectContaining({ code: 'BACKUP_SCHEDULE_JOURNAL_INVALID' })
    );
    expect(() => journal.failActiveCycle({ status: 'failed' })).toThrow(
      expect.objectContaining({ code: 'BACKUP_SCHEDULE_JOURNAL_INVALID' })
    );

    for (let i = 0; i < MAX_HISTORY_RUNS + 3; i += 1) {
      clock += 1000;
      journal.beginCycle({ cycleId: CYCLE_1, attemptId: ATTEMPT_1, scheduleDay: '2026-12-07', trigger: 'retry', startedAt: clock });
      journal.failActiveCycle({ status: 'cancelled', endedAt: clock + 100, errorCode: 'BACKUP_DELIVERY_CANCELLED' });
    }
    expect(journal.snapshot().runs).toHaveLength(MAX_HISTORY_RUNS);

    journal.beginCycle({ cycleId: CYCLE_1, attemptId: ATTEMPT_1, scheduleDay: '2026-12-07', trigger: 'retry', startedAt: clock + 2000 });
    expect(() => journal.failActiveCycle({ status: 'bogus' })).toThrow(
      expect.objectContaining({ code: 'BACKUP_SCHEDULE_JOURNAL_INVALID' })
    );
    expect(() => journal.releaseLock(null)).toThrow(
      expect.objectContaining({ code: 'BACKUP_SCHEDULE_LOCK_UNCERTAIN' })
    );
  });

  test('kernel flock prevents in-process re-acquisition and releases cleanly on close', () => {
    const j1 = createBackupScheduleJournal({ stateDir });
    const j2 = createBackupScheduleJournal({ stateDir });
    j1.load();
    j2.load();
    const lock = j1.acquireLock({ cycleId: CYCLE_1, attemptId: ATTEMPT_1, nowMs: 1 });
    expect(() => j1.acquireLock({ cycleId: CYCLE_2, attemptId: ATTEMPT_2, nowMs: 2 })).toThrow(
      expect.objectContaining({ code: 'BACKUP_SCHEDULE_LOCK_HELD' })
    );
    expect(j2.reconcileStartup().lockHeldByOther).toBe(true);
    expect(j1.releaseLock(lock)).toBe(true);
    expect(j1.releaseLock(lock)).toBe(false);
    expect(j2.reconcileStartup()).toEqual({ reconciled: false, interruptedAttemptId: null,
      lockHeldByOther: false, blocked: false });
  });

  test('interrupts running track one on startup', () => {
    const j = createBackupScheduleJournal({ stateDir });
    j.load();
    j.beginCycle({ cycleId: CYCLE_1, attemptId: ATTEMPT_1, scheduleDay: '2026-12-07',
      trigger: 'scheduled', startedAt: 1 });
    j.updateActiveCycle({ updatedAt: 2, track1: { status: 'running', phase: 'exporting' } });
    expect(j.reconcileStartup({ nowMs: 3 }).interruptedAttemptId).toBe(ATTEMPT_1);
    expect(j.snapshot().runs[0].track1).toMatchObject({ status: 'interrupted', phase: 'interrupted',
      errorCode: 'BACKUP_SCHEDULE_INTERRUPTED_RESTART' });
  });

  test('rejects malformed persisted schema and noncanonical representations', () => {
    const j = createBackupScheduleJournal({ stateDir });
    j.load();
    j.beginCycle({ cycleId: CYCLE_1, attemptId: ATTEMPT_1, scheduleDay: '2026-12-07',
      trigger: 'scheduled', startedAt: 1 });
    const active = j.snapshot().activeCycle;
    const t1 = makeVerifiedTrack1();
    const t2 = makeVerifiedTrack2();
    j.updateActiveCycle({ phase: 'committing', updatedAt: 2, track1: t1, track2: t2 });
    j.completeCycleVerified({ cutoff: '2026-12-07T02:00:00.000Z', track1Cutoff: '2026-12-07T02:00:00.000Z',
      track2Cutoff: '2026-12-07T02:00:00.000Z', trackSkewSeconds: 0, completedAt: 2,
      track1: t1, track2: t2 });
    const base = JSON.parse(JSON.stringify(j.snapshot()));
    const verified = base.latestVerifiedCycle;
    const variants = [
      { ...base, activeCycle: {} },
      { ...base, activeCycle: { ...active, track1: { ...active.track1, independence: 'verified' } } },
      { ...base, activeCycle: { ...active, track2: { ...active.track2, errorCode: 'bad code' } } },
      { ...base, latestVerifiedCycle: {} },
      { ...base, latestVerifiedCycle: { ...verified, track1: createEmptyTrack1(ATTEMPT_1) } },
      { ...base, latestVerifiedCycle: { ...verified, track1: makeVerifiedTrack1(ATTEMPT_2) } },
      { ...base, latestVerifiedCycle: { ...verified, track2: createEmptyTrack2() } },
      { ...base, retryState: {} }, { ...base, reconciliationLatched: {} },
      { ...base, runs: [{}] }, { ...base, rootIdentity: { ...base.rootIdentity, ino: base.rootIdentity.ino + 1 } }
    ];
    const file = path.join(stateDir, JOURNAL_FILE);
    for (const value of variants) {
      fs.writeFileSync(file, `${JSON.stringify(value)}\n`);
      expect(() => createBackupScheduleJournal({ stateDir }).load()).toThrow(
        expect.objectContaining({ code: 'BACKUP_SCHEDULE_JOURNAL_UNAVAILABLE' }));
    }
    for (const text of [JSON.stringify(base, null, 2), '', '{', 'x'.repeat(4 * 1024 * 1024 + 1)]) {
      fs.writeFileSync(file, text);
      expect(() => createBackupScheduleJournal({ stateDir }).load()).toThrow(
        expect.objectContaining({ code: 'BACKUP_SCHEDULE_JOURNAL_UNAVAILABLE' }));
    }
  });

  test.each(['short-read', 'stat-mismatch', 'lstat-error'])('fails closed on journal %s', fault => {
    const j = createBackupScheduleJournal({ stateDir });
    j.load();
    j.setRestoreFenced(false);
    let fileFd;
    const fake = { ...fs,
      openSync: (...args) => {
        const fd = fs.openSync(...args);
        if (String(args[0]).endsWith(JOURNAL_FILE)) fileFd = fd;
        return fd;
      },
      readSync: (...args) => fault === 'short-read' && args[0] === fileFd ? 0 : fs.readSync(...args),
      fstatSync: (...args) => {
        const stat = fs.fstatSync(...args);
        if (fault === 'stat-mismatch' && args[0] === fileFd) stat.ino += 1;
        return stat;
      },
      lstatSync: (...args) => {
        if (fault === 'lstat-error' && String(args[0]).endsWith(JOURNAL_FILE)) {
          throw Object.assign(new Error('denied'), { code: 'EACCES' });
        }
        return fs.lstatSync(...args);
      }
    };
    expect(() => createBackupScheduleJournal({ stateDir, fs: fake }).load()).toThrow(
      expect.objectContaining({ code: 'BACKUP_SCHEDULE_JOURNAL_UNAVAILABLE' }));
  });

  test.each(['write', 'fsync', 'rename', 'root-mismatch'])('blocks on persistence %s failure', fault => {
    let tempFd;
    let fail = false;
    const fake = { ...fs,
      openSync: (...args) => {
        const fd = fs.openSync(...args);
        if (String(args[0]).endsWith(JOURNAL_TEMP)) tempFd = fd;
        return fd;
      },
      writeSync: (...args) => {
        if (fail && fault === 'write' && args[0] === tempFd) throw new Error('write');
        return fs.writeSync(...args);
      },
      fsyncSync: fd => {
        if (fail && fault === 'fsync' && fd === tempFd) throw new Error('fsync');
        return fs.fsyncSync(fd);
      },
      renameSync: (...args) => {
        if (fail && fault === 'rename') throw new Error('rename');
        return fs.renameSync(...args);
      }
    };
    const j = createBackupScheduleJournal({ stateDir, fs: fake });
    j.load();
    if (fault === 'root-mismatch') {
      fs.renameSync(stateDir, `${stateDir}-old`);
      fs.mkdirSync(stateDir, { mode: 0o700 });
    }
    fail = true;
    expect(() => j.setRestoreFenced(true)).toThrow(expect.objectContaining({ code: 'BACKUP_SCHEDULE_JOURNAL_UNAVAILABLE' }));
    expect(j.status().blocked).toBe(true);
    expect(() => j.setRestoreFenced(false)).toThrow(expect.objectContaining({ code: 'BACKUP_SCHEDULE_JOURNAL_UNAVAILABLE' }));
    expect(fs.existsSync(path.join(stateDir, JOURNAL_TEMP))).toBe(false);
  });

  test('rejects invalid persistence and operations before load', () => {
    const j = createBackupScheduleJournal({ stateDir });
    expect(() => j.setRestoreFenced(true)).toThrow(expect.objectContaining({ code: 'BACKUP_SCHEDULE_JOURNAL_UNAVAILABLE' }));
    expect(() => j.releaseLock({ fd: 99 })).toThrow(expect.objectContaining({ code: 'BACKUP_SCHEDULE_JOURNAL_UNAVAILABLE' }));
    j.load();
    expect(() => j.reconcileUnderLock()).toThrow(expect.objectContaining({ code: 'BACKUP_SCHEDULE_LOCK_UNCERTAIN' }));
    expect(() => j.recordRetryOrLatch({ retryState: {} })).toThrow(
      expect.objectContaining({ code: 'BACKUP_SCHEDULE_JOURNAL_INVALID' }));
    expect(j.status().blocked).toBe(false);
    expect(() => j.acquireLock({ cycleId: 'bad', attemptId: ATTEMPT_1 })).toThrow(
      expect.objectContaining({ code: 'BACKUP_SCHEDULE_JOURNAL_INVALID' }));
  });

  test.each(['flock-error', 'flock-signal', 'flock-status2', 'release-close'])(
    'handles kernel flock %s faults', fault => {
      const spawnSync = fault === 'flock-error' ? () => ({ error: new Error('enoent') })
        : fault === 'flock-signal' ? () => ({ signal: 'SIGKILL' })
          : fault === 'flock-status2' ? () => ({ status: 2 }) : undefined;
      let closeLockFail = false;
      let lockedFd;
      const fakeFs = fault === 'release-close' ? {
        ...fs,
        closeSync: fd => {
          fs.closeSync(fd);
          if (closeLockFail && fd === lockedFd) throw new Error('close failed');
        }
      } : fs;
      const j = createBackupScheduleJournal({ stateDir, fs: fakeFs, ...(spawnSync ? { spawnSync } : {}) });
      j.load();
      if (fault === 'release-close') {
        const handle = j.acquireLock({ cycleId: CYCLE_1, attemptId: ATTEMPT_1, nowMs: 1 });
        lockedFd = handle.fd;
        closeLockFail = true;
        expect(() => j.releaseLock(handle)).toThrow(expect.objectContaining({ code: 'BACKUP_SCHEDULE_LOCK_UNCERTAIN' }));
      } else {
        expect(() => j.acquireLock({ cycleId: CYCLE_1, attemptId: ATTEMPT_1, nowMs: 1 }))
          .toThrow(expect.objectContaining({ code: 'BACKUP_SCHEDULE_LOCK_UNCERTAIN' }));
      }
    }
  );

  test('covers default arguments and rejects invalid run tracks', () => {
    expect(() => createBackupScheduleJournal()).toThrow();
    const j = createBackupScheduleJournal({ stateDir });
    j.load();
    j.recordRetryOrLatch();
    j.recordRetryOrLatch({ reconciliationLatched: null });
    j.beginCycle({ cycleId: CYCLE_1, attemptId: ATTEMPT_1, scheduleDay: '2026-12-07',
      trigger: 'scheduled', startedAt: 1 });
    j.updateActiveCycle();
    j.updateActiveCycle({ track2: { status: 'running' } });
    expect(() => j.failActiveCycle()).not.toThrow();
    const file = path.join(stateDir, JOURNAL_FILE);
    const value = JSON.parse(fs.readFileSync(file));
    value.runs[0].track1 = {};
    fs.writeFileSync(file, `${JSON.stringify(value)}\n`);
    expect(() => createBackupScheduleJournal({ stateDir }).load()).toThrow();
  });

  test.each(['zero-write', 'temp-lstat', 'final-stat'])('rejects %s filesystem fault', fault => {
    const seed = createBackupScheduleJournal({ stateDir });
    seed.load();
    seed.setRestoreFenced(false);
    let enabled = false;
    let journalFd;
    let journalStats = 0;
    const fake = { ...fs,
      openSync: (...args) => {
        const fd = fs.openSync(...args);
        if (String(args[0]).endsWith(JOURNAL_FILE)) journalFd = fd;
        return fd;
      },
      writeSync: (...args) => enabled && fault === 'zero-write' ? 0 : fs.writeSync(...args),
      lstatSync: (...args) => {
        if (enabled && fault === 'temp-lstat' && String(args[0]).endsWith(JOURNAL_TEMP)) {
          throw Object.assign(new Error('denied'), { code: 'EACCES' });
        }
        return fs.lstatSync(...args);
      },
      fstatSync: (...args) => {
        const stat = fs.fstatSync(...args);
        if (enabled && fault === 'final-stat' && args[0] === journalFd && ++journalStats === 2) stat.ino++;
        return stat;
      }
    };
    const j = createBackupScheduleJournal({ stateDir, fs: fake });
    if (fault === 'zero-write') j.load();
    enabled = true;
    expect(() => fault === 'zero-write' ? j.setRestoreFenced(true) : j.load()).toThrow(
      expect.objectContaining({ code: 'BACKUP_SCHEDULE_JOURNAL_UNAVAILABLE' }));
  });

  test('rejects replaced root for lock and reload operations, and detects stray temp or corrupt file on reload', () => {
    const j = createBackupScheduleJournal({ stateDir });
    j.load();
    // Corrupt file detected on reload
    fs.writeFileSync(path.join(stateDir, JOURNAL_FILE), '{"corrupt":true}\n', { mode: 0o600 });
    expect(() => j.reload()).toThrow(expect.objectContaining({ code: 'BACKUP_SCHEDULE_JOURNAL_UNAVAILABLE' }));
    fs.unlinkSync(path.join(stateDir, JOURNAL_FILE));

    const j2 = createBackupScheduleJournal({ stateDir });
    j2.load();
    fs.writeFileSync(path.join(stateDir, JOURNAL_TEMP), '{}', { mode: 0o600 });
    expect(() => j2.reload()).toThrow(expect.objectContaining({ code: 'BACKUP_SCHEDULE_JOURNAL_UNAVAILABLE' }));
    fs.unlinkSync(path.join(stateDir, JOURNAL_TEMP));

    const j3 = createBackupScheduleJournal({ stateDir });
    j3.load();
    fs.renameSync(stateDir, `${stateDir}-old`);
    fs.mkdirSync(stateDir, { mode: 0o700 });
    expect(() => j3.reload()).toThrow(expect.objectContaining({ code: 'BACKUP_SCHEDULE_JOURNAL_UNAVAILABLE' }));

    const j4 = createBackupScheduleJournal({ stateDir: `${stateDir}-old` });
    j4.load();
    fs.renameSync(`${stateDir}-old`, `${stateDir}-moved`);
    fs.mkdirSync(`${stateDir}-old`, { mode: 0o700 });
    expect(() => j4.acquireLock({ cycleId: CYCLE_1, attemptId: ATTEMPT_1 })).toThrow(
      expect.objectContaining({ code: 'BACKUP_SCHEDULE_JOURNAL_UNAVAILABLE' }));
    expect(() => j4.reconcileStartup()).toThrow(
      expect.objectContaining({ code: 'BACKUP_SCHEDULE_JOURNAL_UNAVAILABLE' }));
  });

  test('charges retry attempts across repeated crashes, reloads peer updates, and rejects mismatched Track 1 verification evidence', () => {
    let clock = 1796608800000;
    for (let crash = 1; crash <= 3; crash += 1) {
      const worker = createBackupScheduleJournal({ stateDir, nowFn: () => clock });
      worker.load();
      const attempt = `22222222-2222-4222-8222-22222222222${crash}`;
      const lock = worker.acquireLock({ cycleId: CYCLE_1, attemptId: attempt, nowMs: clock });
      worker.beginCycle({ cycleId: CYCLE_1, attemptId: attempt, scheduleDay: '2026-12-07', trigger: 'scheduled', startedAt: clock });
      // Kernel closes lock fd when worker crashes
      worker.releaseLock(lock);
      clock += 1000;
      const boot = createBackupScheduleJournal({ stateDir, nowFn: () => clock });
      boot.load();
      const rec = boot.reconcileStartup({ nowMs: clock });
      expect(rec.interruptedAttemptId).toBe(attempt);
      expect(boot.snapshot().retryState.attemptsForDay).toBe(crash);
      expect(boot.snapshot().retryState.terminalForDay).toBe(crash === 3);
    }

    const peerA = createBackupScheduleJournal({ stateDir, nowFn: () => clock });
    const peerB = createBackupScheduleJournal({ stateDir, nowFn: () => clock });
    peerA.load();
    peerB.load();
    peerA.setRestoreFenced(true);
    expect(peerB.snapshot().restoreFenced).toBe(false);
    expect(peerB.reload().restoreFenced).toBe(true);
    peerA.setRestoreFenced(false);
    peerB.reload();

    peerB.beginCycle({ cycleId: CYCLE_1, attemptId: ATTEMPT_1, scheduleDay: '2026-12-08', trigger: 'scheduled', startedAt: clock });
    peerB.updateActiveCycle({ phase: 'committing', track1: makeVerifiedTrack1(ATTEMPT_1), track2: makeVerifiedTrack2() });
    expect(() => peerB.completeCycleVerified({
      cutoff: '2026-12-08T02:00:00.000Z',
      track1Cutoff: '2026-12-08T02:00:00.000Z',
      track2Cutoff: '2026-12-08T02:01:00.000Z',
      trackSkewSeconds: 60,
      completedAt: clock + 1000,
      track1: makeVerifiedTrack1(ATTEMPT_2),
      track2: makeVerifiedTrack2()
    })).toThrow(expect.objectContaining({ code: 'BACKUP_SCHEDULE_ATTEMPT_MISMATCH' }));
    // Track 2 runId mismatch is also rejected
    expect(() => peerB.completeCycleVerified({
      cutoff: '2026-12-08T02:00:00.000Z',
      track1Cutoff: '2026-12-08T02:00:00.000Z',
      track2Cutoff: '2026-12-08T02:01:00.000Z',
      trackSkewSeconds: 60,
      completedAt: clock + 1000,
      track1: makeVerifiedTrack1(ATTEMPT_1),
      track2: { ...makeVerifiedTrack2(), runId: 'd'.repeat(32) }
    })).toThrow(expect.objectContaining({ code: 'BACKUP_SCHEDULE_ATTEMPT_MISMATCH' }));
    peerB.failActiveCycle({ status: 'cancelled', endedAt: clock + 1100, errorCode: 'BACKUP_DELIVERY_CANCELLED' });

    // Crash at publication-intent latches BACKUP_DELIVERY_COMPLETION_UNCERTAIN across days
    const pubCrash = createBackupScheduleJournal({ stateDir, nowFn: () => clock + 2000 });
    pubCrash.load();
    const pubLock = pubCrash.acquireLock({ cycleId: CYCLE_2, attemptId: ATTEMPT_2, nowMs: clock + 2000 });
    pubCrash.beginCycle({ cycleId: CYCLE_2, attemptId: ATTEMPT_2, scheduleDay: '2026-12-09', trigger: 'scheduled', startedAt: clock + 2000 });
    pubCrash.updateActiveCycle({ phase: 'track1_publish', track1: { status: 'running', phase: 'publication-intent', destinationId: 'nas-main' } });
    pubCrash.releaseLock(pubLock);
    const afterPubCrash = createBackupScheduleJournal({ stateDir, nowFn: () => clock + 3000 });
    afterPubCrash.load();
    expect(afterPubCrash.reconcileStartup({ nowMs: clock + 3000 })).toMatchObject({ reconciled: true, interruptedAttemptId: ATTEMPT_2 });
    expect(afterPubCrash.snapshot().reconciliationLatched).toMatchObject({ code: 'BACKUP_DELIVERY_COMPLETION_UNCERTAIN', attemptId: ATTEMPT_2 });
    expect(afterPubCrash.snapshot().retryState.terminalForDay).toBe(true);

    // Live peer holding kernel flock is never interrupted by concurrent reconcileStartup
    const peerLive = createBackupScheduleJournal({ stateDir, nowFn: () => clock + 4000 });
    peerLive.load();
    const peerLock = peerLive.acquireLock({ cycleId: CYCLE_1, attemptId: ATTEMPT_1, nowMs: clock + 4000 });
    try {
      peerLive.beginCycle({ cycleId: CYCLE_1, attemptId: ATTEMPT_1, scheduleDay: '2026-12-10', trigger: 'scheduled', startedAt: clock + 4000 });
      const racer = createBackupScheduleJournal({ stateDir, nowFn: () => clock + 4000 });
      racer.load();
      expect(racer.reconcileStartup({ nowMs: clock + 4000 })).toEqual({
        reconciled: false, interruptedAttemptId: null, lockHeldByOther: true, blocked: false
      });
      expect(peerLive.reload().activeCycle.attemptId).toBe(ATTEMPT_1);

      // Second restore after first writer crashed before fsync on EEXIST MUST fsync existing marker + dir (and fail closed if fsync fails!)
      let markerFsyncFails = true;
      const eexistFsyncFs = {
        ...fs,
        fsyncSync: fd => {
          if (markerFsyncFails) throw Object.assign(new Error('fsync failed'), { code: 'EIO' });
          return fs.fsyncSync(fd);
        }
      };
      fs.writeFileSync(path.join(stateDir, '.backup-schedule.restore-fenced'), '{"version":1}\n', { mode: 0o600 });
      const eexistJournal = createBackupScheduleJournal({ stateDir, fs: eexistFsyncFs });
      eexistJournal.load();
      expect(() => eexistJournal.writeRestoreFenceMarker(clock + 4200)).toThrow(
        expect.objectContaining({ code: 'BACKUP_SCHEDULE_JOURNAL_UNAVAILABLE' })
      );
      markerFsyncFails = false;
      const eexistJournalOk = createBackupScheduleJournal({ stateDir, fs: eexistFsyncFs });
      eexistJournalOk.load();
      expect(eexistJournalOk.writeRestoreFenceMarker(clock + 4200)).toBe(true);
      fs.unlinkSync(path.join(stateDir, '.backup-schedule.restore-fenced'));

      // Lock-free restore fence marker is immediately visible even while peer holds kernel flock
      expect(racer.inspectRestoreFenceMarker()).toBe(false);
      racer.writeRestoreFenceMarker(clock + 4500);
      expect(racer.writeRestoreFenceMarker(clock + 4500)).toBe(true);
      expect(peerLive.inspectRestoreFenceMarker()).toBe(true);
      expect(peerLive.status().restoreFenced).toBe(true);
    } finally {
      peerLive.releaseLock(peerLock);
    }

    // Marker inspect/write fail closed on non-ENOENT I/O errors
    const errFs = {
      ...fs,
      lstatSync: (...args) => {
        if (String(args[0]).endsWith('.backup-schedule.restore-fenced')) throw Object.assign(new Error('io'), { code: 'EACCES' });
        return fs.lstatSync(...args);
      },
      openSync: (...args) => {
        if (String(args[0]).endsWith('.backup-schedule.restore-fenced')) throw Object.assign(new Error('io'), { code: 'EACCES' });
        return fs.openSync(...args);
      }
    };
    const errJournal = createBackupScheduleJournal({ stateDir, fs: errFs });
    errJournal.load();
    expect(errJournal.inspectRestoreFenceMarker()).toBe(true);
    expect(errJournal.status().blocked).toBe(true);
    const errJournal2 = createBackupScheduleJournal({ stateDir, fs: errFs });
    errJournal2.load();
    expect(() => errJournal2.writeRestoreFenceMarker(100)).toThrow(expect.objectContaining({ code: 'BACKUP_SCHEDULE_JOURNAL_UNAVAILABLE' }));
    const closeErrFs = { ...fs, writeSync: () => { throw new Error('disk'); } };
    const errJournal3 = createBackupScheduleJournal({ stateDir, fs: closeErrFs });
    errJournal3.load();
    fs.unlinkSync(path.join(stateDir, '.backup-schedule.restore-fenced'));
    expect(() => errJournal3.writeRestoreFenceMarker(100)).toThrow(expect.objectContaining({ code: 'BACKUP_SCHEDULE_JOURNAL_UNAVAILABLE' }));
    const openErrFs = { ...fs, openSync: (...args) => { if (args[0] === '/') throw new Error('open'); return fs.openSync(...args); } };
    const errJournal4 = createBackupScheduleJournal({ stateDir });
    errJournal4.load();
    fs.renameSync(stateDir, `${stateDir}-gone`);
    expect(errJournal4.inspectRestoreFenceMarker()).toBe(true);
    fs.renameSync(`${stateDir}-gone`, stateDir);
    expect(openErrFs).toBeDefined();
  });
});
