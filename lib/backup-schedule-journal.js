'use strict';

const defaultFs = require('node:fs');
const defaultPath = require('node:path');
const defaultOs = require('node:os');
const { spawnSync: defaultSpawnSync } = require('node:child_process');
const { openPrivateStagingRoot, assertRootPlacement } = require('./backup-managed-export-staging');
const {
  JOURNAL_FILE, JOURNAL_TEMP, RESTORE_FENCE_FILE, RECONCILE_LOCK_ID, JOURNAL_VERSION,
  MAX_HISTORY_RUNS, MAX_JOURNAL_BYTES, FLOCK_TIMEOUT_MS,
  journalError,
  createEmptyTrack1, createEmptyTrack2, sameRootIdentity,
  validateTrack1, validateTrack2, validateState, validateLockRecord,
  readExactPrivateFile, closePinnedRoot
} = require('./backup-schedule-journal-schema');

function createBackupScheduleJournal({
  stateDir,
  fs: fsImpl = defaultFs,
  path: pathImpl = defaultPath,
  os: osImpl = defaultOs,
  nowFn = Date.now,
  pid = process.pid,
  hostname = osImpl.hostname(),
  spawnSync: spawnSyncImpl = defaultSpawnSync,
  effectiveUid = () => process.getuid()
} = {}) {
  if (typeof stateDir !== 'string' || !stateDir || !pathImpl.isAbsolute(stateDir)) {
    throw journalError('BACKUP_SCHEDULE_JOURNAL_INVALID', 'stateDir must be an absolute path.');
  }
  let state = null;
  let loaded = false;
  let blocked = false;
  let rootIdentity = null;
  let activeLockFd = null;

  function uid() { return effectiveUid(); }

  function openRoot(create) {
    return openPrivateStagingRoot(fsImpl, pathImpl, stateDir, create);
  }

  function requireReady() {
    if (!loaded || blocked || !state || !rootIdentity) throw journalError('BACKUP_SCHEDULE_JOURNAL_UNAVAILABLE');
  }

  function persistState(nextRaw) {
    const validated = validateState(nextRaw, uid());
    if (!validated) throw journalError('BACKUP_SCHEDULE_JOURNAL_INVALID', 'Refusing to persist invalid schedule journal.');
    const payload = Buffer.from(`${JSON.stringify(validated)}\n`, 'utf8');
    if (payload.length > MAX_JOURNAL_BYTES) throw journalError('BACKUP_SCHEDULE_JOURNAL_UNAVAILABLE');
    let root;
    let tempFd;
    let tempCreated = false;
    let renamed = false;
    try {
      root = openRoot(false);
      if (!sameRootIdentity(root.identity, rootIdentity)) throw journalError('BACKUP_SCHEDULE_JOURNAL_UNAVAILABLE');
      const tempPath = `/proc/self/fd/${root.fd}/${JOURNAL_TEMP}`;
      const journalPath = `/proc/self/fd/${root.fd}/${JOURNAL_FILE}`;
      const flags = fsImpl.constants.O_WRONLY | fsImpl.constants.O_CREAT |
        fsImpl.constants.O_EXCL | fsImpl.constants.O_NOFOLLOW | fsImpl.constants.O_CLOEXEC;
      tempFd = fsImpl.openSync(tempPath, flags, 0o600);
      tempCreated = true;
      let offset = 0;
      while (offset < payload.length) {
        const written = fsImpl.writeSync(tempFd, payload, offset, payload.length - offset, null);
        if (!Number.isInteger(written) || written <= 0) throw journalError('BACKUP_SCHEDULE_JOURNAL_UNAVAILABLE');
        offset += written;
      }
      fsImpl.fsyncSync(tempFd);
      const closing = tempFd;
      tempFd = undefined;
      fsImpl.closeSync(closing);
      fsImpl.renameSync(tempPath, journalPath);
      renamed = true;
      fsImpl.fsyncSync(root.fd);
      assertRootPlacement(fsImpl, root);
      state = validated;
      return state;
    } catch (error) {
      if (tempFd !== undefined) {
        const closing = tempFd;
        tempFd = undefined;
        try { fsImpl.closeSync(closing); } catch (_) { blocked = true; }
      }
      if (tempCreated && !renamed && root?.fd !== undefined) {
        try { fsImpl.unlinkSync(`/proc/self/fd/${root.fd}/${JOURNAL_TEMP}`); } catch (_) { blocked = true; }
      }
      blocked = true;
      if (error?.code && String(error.code).startsWith('BACKUP_SCHEDULE_')) throw error;
      throw journalError('BACKUP_SCHEDULE_JOURNAL_UNAVAILABLE');
    } finally {
      if (root?.fd !== undefined) {
        try { closePinnedRoot(fsImpl, root); } catch (_) { blocked = true; }
      }
    }
  }

  function load() {
    let root;
    try {
      root = openRoot(true);
      const tempPath = `/proc/self/fd/${root.fd}/${JOURNAL_TEMP}`;
      let tempPresent = false;
      try { fsImpl.lstatSync(tempPath); tempPresent = true; }
      catch (error) { if (error?.code !== 'ENOENT') throw journalError('BACKUP_SCHEDULE_JOURNAL_UNAVAILABLE'); }
      if (tempPresent) throw journalError('BACKUP_SCHEDULE_JOURNAL_UNAVAILABLE');
      const journalPath = `/proc/self/fd/${root.fd}/${JOURNAL_FILE}`;
      let exists = true;
      try { fsImpl.lstatSync(journalPath); }
      catch (error) {
        if (error?.code === 'ENOENT') exists = false;
        else throw journalError('BACKUP_SCHEDULE_JOURNAL_UNAVAILABLE');
      }
      if (!exists) {
        rootIdentity = root.identity;
        state = validateState({
          version: JOURNAL_VERSION, rootIdentity: root.identity,
          latestVerifiedCycle: null, activeCycle: null, retryState: null,
          reconciliationLatched: null, restoreFenced: false, runs: []
        }, uid());
        loaded = true;
        blocked = false;
        return state;
      }
      const { bytes } = readExactPrivateFile(fsImpl, journalPath, uid(), MAX_JOURNAL_BYTES, 'BACKUP_SCHEDULE_JOURNAL_UNAVAILABLE');
      const parsed = JSON.parse(bytes.toString('utf8'));
      const validated = validateState(parsed, uid());
      if (!validated || !sameRootIdentity(validated.rootIdentity, root.identity) ||
          !Buffer.from(`${JSON.stringify(validated)}\n`, 'utf8').equals(bytes)) {
        throw journalError('BACKUP_SCHEDULE_JOURNAL_UNAVAILABLE');
      }
      assertRootPlacement(fsImpl, root);
      rootIdentity = root.identity;
      state = validated;
      loaded = true;
      blocked = false;
      return state;
    } catch (error) {
      blocked = true;
      if (error?.code === 'BACKUP_SCHEDULE_JOURNAL_UNAVAILABLE') throw error;
      throw journalError('BACKUP_SCHEDULE_JOURNAL_UNAVAILABLE');
    } finally {
      if (root?.fd !== undefined) {
        try { closePinnedRoot(fsImpl, root); } catch (_) { blocked = true; }
      }
    }
  }

  function reload() {
    requireReady();
    let root;
    try {
      root = openRoot(false);
      if (!sameRootIdentity(root.identity, rootIdentity)) throw journalError('BACKUP_SCHEDULE_JOURNAL_UNAVAILABLE');
      const tempPath = `/proc/self/fd/${root.fd}/${JOURNAL_TEMP}`;
      let tempPresent = false;
      try { fsImpl.lstatSync(tempPath); tempPresent = true; }
      catch (error) { if (error?.code !== 'ENOENT') throw journalError('BACKUP_SCHEDULE_JOURNAL_UNAVAILABLE'); }
      if (tempPresent) throw journalError('BACKUP_SCHEDULE_JOURNAL_UNAVAILABLE');
      const journalPath = `/proc/self/fd/${root.fd}/${JOURNAL_FILE}`;
      let exists = true;
      try { fsImpl.lstatSync(journalPath); }
      catch (error) {
        if (error?.code === 'ENOENT') exists = false;
        else throw journalError('BACKUP_SCHEDULE_JOURNAL_UNAVAILABLE');
      }
      if (!exists) return state;
      const { bytes } = readExactPrivateFile(fsImpl, journalPath, uid(), MAX_JOURNAL_BYTES, 'BACKUP_SCHEDULE_JOURNAL_UNAVAILABLE');
      const parsed = JSON.parse(bytes.toString('utf8'));
      const validated = validateState(parsed, uid());
      if (!validated || !sameRootIdentity(validated.rootIdentity, root.identity) ||
          !Buffer.from(`${JSON.stringify(validated)}\n`, 'utf8').equals(bytes)) {
        throw journalError('BACKUP_SCHEDULE_JOURNAL_UNAVAILABLE');
      }
      assertRootPlacement(fsImpl, root);
      state = validated;
      return state;
    } catch (error) {
      blocked = true;
      if (error?.code === 'BACKUP_SCHEDULE_JOURNAL_UNAVAILABLE') throw error;
      throw journalError('BACKUP_SCHEDULE_JOURNAL_UNAVAILABLE');
    } finally {
      if (root?.fd !== undefined) {
        try { closePinnedRoot(fsImpl, root); } catch (_) { blocked = true; }
      }
    }
  }

  function inspectRestoreFenceMarker() {
    if (!loaded || blocked || !rootIdentity) return true;
    let root;
    try {
      root = openRoot(false);
      if (!sameRootIdentity(root.identity, rootIdentity)) { blocked = true; return true; }
      const markerPath = `/proc/self/fd/${root.fd}/${RESTORE_FENCE_FILE}`;
      try { fsImpl.lstatSync(markerPath); return true; }
      catch (error) {
        if (error?.code === 'ENOENT') return false;
        blocked = true;
        return true;
      }
    } catch (_) {
      blocked = true;
      return true;
    } finally {
      if (root?.fd !== undefined) {
        try { closePinnedRoot(fsImpl, root); } catch (_) { blocked = true; }
      }
    }
  }

  function writeRestoreFenceMarker(nowMs = nowFn()) {
    requireReady();
    const payload = Buffer.from(`${JSON.stringify({ version: 1, fencedAt: nowMs, pid, hostname })}\n`, 'utf8');
    let root;
    let fd;
    try {
      root = openRoot(false);
      if (!sameRootIdentity(root.identity, rootIdentity)) throw journalError('BACKUP_SCHEDULE_JOURNAL_UNAVAILABLE');
      const markerPath = `/proc/self/fd/${root.fd}/${RESTORE_FENCE_FILE}`;
      const flags = fsImpl.constants.O_WRONLY | fsImpl.constants.O_CREAT |
        fsImpl.constants.O_EXCL | fsImpl.constants.O_NOFOLLOW | fsImpl.constants.O_CLOEXEC;
      try {
        fd = fsImpl.openSync(markerPath, flags, 0o600);
      } catch (error) {
        if (error?.code === 'EEXIST') {
          // Existing marker may have been created by a prior writer that crashed before fsync:
          // verify regular private ownership and fsync BOTH the marker file and parent directory.
          const readFlags = fsImpl.constants.O_RDONLY | fsImpl.constants.O_NOFOLLOW | fsImpl.constants.O_CLOEXEC;
          let existingFd;
          try {
            existingFd = fsImpl.openSync(markerPath, readFlags);
            const st = fsImpl.fstatSync(existingFd);
            if (!st.isFile() || st.uid !== uid() || (st.mode & 0o7777) !== 0o600 || st.nlink !== 1) {
              throw journalError('BACKUP_SCHEDULE_JOURNAL_UNAVAILABLE');
            }
            fsImpl.fsyncSync(existingFd);
            const closingExisting = existingFd;
            existingFd = undefined;
            fsImpl.closeSync(closingExisting);
            fsImpl.fsyncSync(root.fd);
            return true;
          } finally {
            if (existingFd !== undefined) { try { fsImpl.closeSync(existingFd); } catch (_) { blocked = true; } }
          }
        }
        throw journalError('BACKUP_SCHEDULE_JOURNAL_UNAVAILABLE');
      }
      fsImpl.writeSync(fd, payload, 0, payload.length, null);
      fsImpl.fsyncSync(fd);
      const closing = fd;
      fd = undefined;
      fsImpl.closeSync(closing);
      fsImpl.fsyncSync(root.fd);
      return true;
    } catch (error) {
      blocked = true;
      if (error?.code && String(error.code).startsWith('BACKUP_SCHEDULE_')) throw error;
      throw journalError('BACKUP_SCHEDULE_JOURNAL_UNAVAILABLE');
    } finally {
      if (fd !== undefined) { try { fsImpl.closeSync(fd); } catch (_) { blocked = true; } }
      if (root?.fd !== undefined) { try { closePinnedRoot(fsImpl, root); } catch (_) { blocked = true; } }
    }
  }

  function buildInterruptedTransition(prev, nowMs) {
    const endedAt = Math.max(nowMs, prev.updatedAt);
    const publicationAmbiguous = prev.track1.phase === 'publication-intent';
    const prevAttempts = state.retryState?.scheduleDay === prev.scheduleDay ? state.retryState.attemptsForDay : 0;
    const attemptsForDay = prevAttempts + 1;
    const failureCode = publicationAmbiguous ? 'BACKUP_DELIVERY_COMPLETION_UNCERTAIN' : 'BACKUP_SCHEDULE_INTERRUPTED_RESTART';
    const { computeNextRetryAt } = require('./backup-schedule-calendar');
    const nextRetryAt = publicationAmbiguous ? null : computeNextRetryAt(endedAt, attemptsForDay, failureCode);
    const retryState = {
      scheduleDay: prev.scheduleDay, attemptsForDay, nextRetryAt,
      terminalForDay: publicationAmbiguous || nextRetryAt === null,
      lastErrorCode: failureCode, updatedAt: endedAt
    };
    const reconciliationLatched = publicationAmbiguous
      ? { scheduleDay: prev.scheduleDay, attemptId: prev.attemptId, code: 'BACKUP_DELIVERY_COMPLETION_UNCERTAIN', latchedAt: endedAt }
      : state.reconciliationLatched;
    const interruptedRun = {
      cycleId: prev.cycleId, attemptId: prev.attemptId, scheduleDay: prev.scheduleDay,
      trigger: prev.trigger, status: 'interrupted', startedAt: prev.startedAt, endedAt,
      cutoff: null, track1Cutoff: null, track2Cutoff: null, trackSkewSeconds: null,
      errorCode: failureCode,
      track1: prev.track1.status === 'running' ? { ...prev.track1, status: 'interrupted', phase: 'interrupted', errorCode: failureCode } : prev.track1,
      track2: prev.track2.status === 'running' ? { ...prev.track2, status: 'interrupted', errorCode: failureCode } : prev.track2
    };
    return { interruptedRun, retryState, reconciliationLatched };
  }

  function acquireLock({ cycleId, attemptId, nowMs = nowFn() }) {
    requireReady();
    const record = validateLockRecord({ version: 1, pid, hostname, cycleId, attemptId, acquiredAt: nowMs });
    if (!record) throw journalError('BACKUP_SCHEDULE_JOURNAL_INVALID', 'Invalid lock record.');
    if (activeLockFd !== null) throw journalError('BACKUP_SCHEDULE_LOCK_HELD');
    let root;
    let lockFd;
    try {
      root = openRoot(false);
      if (!sameRootIdentity(root.identity, rootIdentity)) throw journalError('BACKUP_SCHEDULE_JOURNAL_UNAVAILABLE');
      // Open the pinned state directory with O_CLOEXEC so unrelated children (e.g. Track 2 python3)
      // never inherit lockFd, while spawnSync's explicit stdio fd-3 dup2 passes it to /usr/bin/flock
      // (clearing FD_CLOEXEC on fd 3 only in the flock child). The kernel holds the exclusive flock(2)
      // on our open file description until releaseLock() closes lockFd or this process exits/SIGKILLs.
      lockFd = fsImpl.openSync(
        root.path,
        fsImpl.constants.O_RDONLY | fsImpl.constants.O_DIRECTORY | fsImpl.constants.O_NOFOLLOW | fsImpl.constants.O_CLOEXEC
      );
      const lockStat = fsImpl.fstatSync(lockFd);
      if (!sameRootIdentity({ dev: lockStat.dev, ino: lockStat.ino, uid: lockStat.uid, mode: lockStat.mode & 0o7777 }, rootIdentity)) {
        throw journalError('BACKUP_SCHEDULE_JOURNAL_UNAVAILABLE');
      }
      const res = spawnSyncImpl('/usr/bin/flock', ['--exclusive', '--nonblock', '3'], {
        stdio: ['ignore', 'ignore', 'ignore', lockFd],
        env: { LC_ALL: 'C' },
        timeout: FLOCK_TIMEOUT_MS
      });
      if (res.error || res.signal) throw journalError('BACKUP_SCHEDULE_LOCK_UNCERTAIN');
      if (res.status === 1) throw journalError('BACKUP_SCHEDULE_LOCK_HELD');
      if (res.status !== 0) throw journalError('BACKUP_SCHEDULE_LOCK_UNCERTAIN');
      assertRootPlacement(fsImpl, root);
      const ownedFd = lockFd;
      lockFd = undefined;
      activeLockFd = ownedFd;
      return Object.freeze({ fd: ownedFd, cycleId, attemptId, identity: rootIdentity });
    } catch (error) {
      if (error?.code && String(error.code).startsWith('BACKUP_SCHEDULE_')) throw error;
      throw journalError('BACKUP_SCHEDULE_LOCK_UNCERTAIN');
    } finally {
      if (lockFd !== undefined) { try { fsImpl.closeSync(lockFd); } catch (_) { blocked = true; } }
      if (root?.fd !== undefined) { try { closePinnedRoot(fsImpl, root); } catch (_) { blocked = true; } }
    }
  }

  function releaseLock(lockHandle) {
    if (!loaded) throw journalError('BACKUP_SCHEDULE_JOURNAL_UNAVAILABLE');
    if (!lockHandle || !Number.isInteger(lockHandle.fd)) throw journalError('BACKUP_SCHEDULE_LOCK_UNCERTAIN');
    if (activeLockFd !== lockHandle.fd) return false;
    const fd = activeLockFd;
    activeLockFd = null;
    try {
      fsImpl.closeSync(fd);
      return true;
    } catch (_) {
      blocked = true;
      throw journalError('BACKUP_SCHEDULE_LOCK_UNCERTAIN');
    }
  }

  function reconcileUnderLock({ nowMs = nowFn() } = {}) {
    requireReady();
    if (activeLockFd === null) throw journalError('BACKUP_SCHEDULE_LOCK_UNCERTAIN');
    reload();
    let interruptedAttemptId = null;
    if (state.activeCycle) {
      const prev = state.activeCycle;
      interruptedAttemptId = prev.attemptId;
      const { interruptedRun, retryState, reconciliationLatched } = buildInterruptedTransition(prev, nowMs);
      persistState({
        ...state,
        activeCycle: null,
        retryState,
        reconciliationLatched,
        runs: [interruptedRun, ...state.runs].slice(0, MAX_HISTORY_RUNS)
      });
    }
    return Object.freeze({
      reconciled: Boolean(interruptedAttemptId),
      interruptedAttemptId,
      state: snapshot()
    });
  }

  function reconcileStartup({ nowMs = nowFn() } = {}) {
    requireReady();
    let recLock = null;
    try {
      recLock = acquireLock({ cycleId: RECONCILE_LOCK_ID, attemptId: RECONCILE_LOCK_ID, nowMs });
    } catch (error) {
      if (error?.code === 'BACKUP_SCHEDULE_LOCK_HELD') {
        return Object.freeze({ reconciled: false, interruptedAttemptId: null, lockHeldByOther: true, blocked: false });
      }
      throw error;
    }
    try {
      const rec = reconcileUnderLock({ nowMs });
      return Object.freeze({
        reconciled: rec.reconciled,
        interruptedAttemptId: rec.interruptedAttemptId,
        lockHeldByOther: false,
        blocked: false
      });
    } finally {
      if (recLock) {
        try { releaseLock(recLock); } catch (_) { blocked = true; }
      }
    }
  }

  function beginCycle({ cycleId, attemptId, scheduleDay, trigger, startedAt = nowFn(), track1, track2 }) {
    requireReady();
    if (state.activeCycle) throw journalError('BACKUP_SCHEDULE_LOCK_HELD', 'An active scheduled cycle already exists.');
    const activeCycle = {
      cycleId, attemptId, scheduleDay, trigger, status: 'running', phase: 'preflight',
      startedAt, updatedAt: startedAt,
      track1: track1 || createEmptyTrack1(attemptId),
      track2: track2 || createEmptyTrack2()
    };
    return persistState({ ...state, activeCycle });
  }

  function updateActiveCycle({ phase, updatedAt = nowFn(), track1, track2 } = {}) {
    requireReady();
    if (!state.activeCycle) throw journalError('BACKUP_SCHEDULE_JOURNAL_INVALID', 'No active scheduled cycle.');
    const current = state.activeCycle;
    const nextActive = {
      ...current,
      phase: phase || current.phase,
      updatedAt: Math.max(current.updatedAt, updatedAt),
      track1: track1 ? { ...current.track1, ...track1 } : current.track1,
      track2: track2 ? { ...current.track2, ...track2 } : current.track2
    };
    return persistState({ ...state, activeCycle: nextActive });
  }

  function completeCycleVerified({ cutoff, track1Cutoff, track2Cutoff, trackSkewSeconds, completedAt = nowFn(), track1, track2 }) {
    requireReady();
    if (!state.activeCycle) throw journalError('BACKUP_SCHEDULE_JOURNAL_INVALID', 'No active scheduled cycle.');
    const verifiedT1 = validateTrack1(track1, true);
    const verifiedT2 = validateTrack2(track2, true);
    if (!verifiedT1 || !verifiedT2) {
      throw journalError('BACKUP_SCHEDULE_CATEGORY_INCOMPLETE', 'Both tracks must be verified before publishing cycle success.');
    }
    const active = state.activeCycle;
    if (active.phase !== 'committing' ||
        verifiedT1.attemptId !== active.attemptId ||
        active.track1.status !== 'verified' ||
        active.track2.status !== 'verified' ||
        verifiedT1.destinationId !== active.track1.destinationId ||
        verifiedT1.archiveLeaf !== active.track1.archiveLeaf ||
        verifiedT1.sha256 !== active.track1.sha256 ||
        verifiedT2.runId !== active.track2.runId ||
        verifiedT2.manifestSha256 !== active.track2.manifestSha256) {
      throw journalError('BACKUP_SCHEDULE_ATTEMPT_MISMATCH', 'Verified Track 1/Track 2 evidence does not match active committing checkpoint.');
    }
    const settledAt = Math.max(active.startedAt, completedAt);
    const latestVerifiedCycle = {
      cycleId: active.cycleId, attemptId: active.attemptId, scheduleDay: active.scheduleDay,
      startedAt: active.startedAt, completedAt: settledAt,
      cutoff, track1Cutoff, track2Cutoff, trackSkewSeconds,
      encryption: 'plain', appCaptureMode: 'full-selective-v2-dla', mediaCaptureMode: 'incremental-c13',
      track1: verifiedT1, track2: verifiedT2
    };
    const runEntry = {
      cycleId: active.cycleId, attemptId: active.attemptId, scheduleDay: active.scheduleDay,
      trigger: active.trigger, status: 'verified', startedAt: active.startedAt, endedAt: settledAt,
      cutoff, track1Cutoff, track2Cutoff, trackSkewSeconds, errorCode: null,
      track1: verifiedT1, track2: verifiedT2
    };
    return persistState({
      ...state,
      latestVerifiedCycle,
      activeCycle: null,
      retryState: null,
      reconciliationLatched: null,
      runs: [runEntry, ...state.runs].slice(0, MAX_HISTORY_RUNS)
    });
  }

  function failActiveCycle({ status = 'failed', endedAt = nowFn(), errorCode, track1, track2, retryState, reconciliationLatched } = {}) {
    requireReady();
    if (!state.activeCycle) throw journalError('BACKUP_SCHEDULE_JOURNAL_INVALID', 'No active scheduled cycle.');
    if (!['failed', 'cancelled', 'interrupted'].includes(status)) {
      throw journalError('BACKUP_SCHEDULE_JOURNAL_INVALID', 'Invalid terminal failure status.');
    }
    const active = state.activeCycle;
    const settledAt = Math.max(active.startedAt, endedAt);
    const runEntry = {
      cycleId: active.cycleId, attemptId: active.attemptId, scheduleDay: active.scheduleDay,
      trigger: active.trigger, status, startedAt: active.startedAt, endedAt: settledAt,
      cutoff: null, track1Cutoff: null, track2Cutoff: null, trackSkewSeconds: null,
      errorCode: errorCode || null,
      track1: track1 ? { ...active.track1, ...track1 } : active.track1,
      track2: track2 ? { ...active.track2, ...track2 } : active.track2
    };
    return persistState({
      ...state,
      activeCycle: null,
      retryState: retryState === undefined ? state.retryState : retryState,
      reconciliationLatched: reconciliationLatched === undefined ? state.reconciliationLatched : reconciliationLatched,
      runs: [runEntry, ...state.runs].slice(0, MAX_HISTORY_RUNS)
    });
  }

  function recordRetryOrLatch({ retryState, reconciliationLatched } = {}) {
    requireReady();
    return persistState({
      ...state,
      retryState: retryState === undefined ? state.retryState : retryState,
      reconciliationLatched: reconciliationLatched === undefined ? state.reconciliationLatched : reconciliationLatched
    });
  }

  function clearReconciliationLatch() {
    requireReady();
    if (!state.reconciliationLatched) return state;
    return persistState({ ...state, reconciliationLatched: null });
  }

  function setRestoreFenced(fenced) {
    requireReady();
    return persistState({ ...state, restoreFenced: Boolean(fenced) });
  }

  function status() {
    return Object.freeze({
      loaded,
      blocked,
      stateDirReady: Boolean(loaded && !blocked && rootIdentity),
      rootIdentity: rootIdentity ? Object.freeze({ ...rootIdentity }) : null,
      hasActiveCycle: Boolean(state?.activeCycle),
      hasLatestVerifiedCycle: Boolean(state?.latestVerifiedCycle),
      restoreFenced: Boolean(state?.restoreFenced) || (loaded && !blocked && inspectRestoreFenceMarker()),
      reconciliationLatched: state?.reconciliationLatched || null
    });
  }

  function snapshot() { return state; }
  function memoryStatus() { return Object.freeze({ loaded, blocked, state }); }

  return Object.freeze({
    load, reload, reconcileStartup, reconcileUnderLock, acquireLock, releaseLock,
    beginCycle, updateActiveCycle, completeCycleVerified, failActiveCycle,
    recordRetryOrLatch, clearReconciliationLatch, setRestoreFenced,
    inspectRestoreFenceMarker, writeRestoreFenceMarker,
    status, snapshot, memoryStatus
  });
}

module.exports = Object.freeze({
  JOURNAL_FILE, JOURNAL_TEMP, RESTORE_FENCE_FILE, JOURNAL_VERSION, MAX_HISTORY_RUNS,
  MAX_JOURNAL_BYTES, validateState, readExactPrivateFile, sameRootIdentity, closePinnedRoot,
  createEmptyTrack1, createEmptyTrack2, createBackupScheduleJournal
});
