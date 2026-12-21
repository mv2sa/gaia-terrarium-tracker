'use strict';

const defaultFs = require('node:fs');
const defaultOs = require('node:os');
const defaultPath = require('node:path');
const defaultCrypto = require('node:crypto');
const { spawn: defaultSpawn } = require('node:child_process');
const { parseBackupScheduleConfig } = require('../backup-schedule-config');
const {
  latestDueScheduleDay,
  nextDueScheduleDay,
  computeRpoAgeSeconds,
  classifyFailure,
  computeNextRetryAt,
  CAMERA_RECONCILIATION_CODES
} = require('../backup-schedule-calendar');
const { createBackupScheduleJournal } = require('../backup-schedule-journal');
const { readScheduleJournalReadOnly } = require('../backup-health-schedule-readonly');
const { preflightScheduledCycle, executeScheduledCycle } = require('../backup-schedule-runner');

const TICK_CRON = '* * * * *';
const SPECIALIZED_AUTHORITIES_EXCLUDED = Object.freeze(['protected_resident_profile', 'keeper_continuity']);

function isoOrNull(ms) {
  return typeof ms === 'number' && Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function fenceError() {
  return Object.assign(new Error('Scheduled backups are fenced after restore activity.'), {
    code: 'BACKUP_SCHEDULE_RESTORE_FENCED'
  });
}

function createBackupSchedulerService(deps = {}) {
  const {
    env = {},
    notesDir,
    timelapseDir = null,
    repoRoot,
    installationTimezone = 'Etc/UTC',
    destinationConfig = null,
    excludedRoots = [],
    sensorAuthorityAvailable = false,
    loadRegistry = null,
    createBackupArchiveToFile = null,
    snapshotLogicalAuthorityForExport = null,
    isRestoreBlocked = () => false,
    isManualExportActive = () => false,
    restoredInstallation = false,
    fs: fsImpl = defaultFs,
    path: pathImpl = defaultPath,
    os: osImpl = defaultOs,
    crypto: cryptoImpl = defaultCrypto,
    spawn: spawnImpl = defaultSpawn,
    nowFn = Date.now,
    logger = console,
    effectiveUid = () => process.getuid(),
    readMountInfo = undefined,
    spawnSync: spawnSyncImpl = undefined,
    preflightFn = preflightScheduledCycle,
    executeCycleFn = executeScheduledCycle,
    setTimeoutFn = setTimeout,
    clearTimeoutFn = clearTimeout
  } = deps;

  const destinationSnapshot = () => {
    if (!destinationConfig) return null;
    if (typeof destinationConfig.snapshot === 'function') return destinationConfig.snapshot();
    return destinationConfig;
  };

  const enabledDesc = !restoredInstallation && env && typeof env === 'object'
    ? Object.getOwnPropertyDescriptor(env, 'BACKUP_SCHEDULE_ENABLED')
    : null;
  const shouldProbeDest = Boolean(enabledDesc && Object.hasOwn(enabledDesc, 'value') && enabledDesc.value === '1');

  const parsedConfig = restoredInstallation
    ? Object.freeze({ enabled: false, state: 'disabled', configRevision: null, stateDir: null, schedule: null, code: null })
    : parseBackupScheduleConfig({
      env, notesDir, timelapseDir, installationTimezone,
      destinationConfigSnapshot: shouldProbeDest ? destinationSnapshot() : null,
      excludedRoots, fs: fsImpl, path: pathImpl, crypto: cryptoImpl
    });

  let journal = null;
  let initialized = false;
  let startupLockHeldByOther = false;
  let inMemoryRestoreFenced = Boolean(restoredInstallation);
  let activePromise = null;
  let activeAbortController = null;
  let stopped = false;

  function ensureInitialized() {
    if (initialized) return;
    initialized = true;
    if (!parsedConfig.enabled || parsedConfig.state !== 'available') return;
    journal = createBackupScheduleJournal({
      stateDir: parsedConfig.stateDir,
      fs: fsImpl, path: pathImpl, os: osImpl, nowFn, effectiveUid,
      ...(spawnSyncImpl ? { spawnSync: spawnSyncImpl } : {})
    });
    try {
      journal.load();
      const rec = journal.reconcileStartup({ nowMs: nowFn() });
      startupLockHeldByOther = rec.lockHeldByOther === true;
      if (journal.snapshot()?.restoreFenced) inMemoryRestoreFenced = true;
    } catch (error) {
      logger.error('[backup-scheduler] Failed to initialize durable journal:', error?.code || 'BACKUP_SCHEDULE_JOURNAL_UNAVAILABLE');
    }
  }

  function isFenced() {
    return inMemoryRestoreFenced || Boolean(journal?.snapshot()?.restoreFenced) ||
      Boolean(journal?.status()?.loaded && journal?.inspectRestoreFenceMarker?.()) || Boolean(isRestoreBlocked());
  }

  function checkFence() {
    if (isFenced()) throw fenceError();
  }

  function recordPreflightFailure(dueDay, errorCode, nowMs) {
    const state = journal.snapshot();
    const cls = classifyFailure(errorCode);
    const prevAttempts = state.retryState?.scheduleDay === dueDay ? state.retryState.attemptsForDay : 0;
    const attemptsForDay = prevAttempts + 1;
    const nextRetryAt = computeNextRetryAt(nowMs, attemptsForDay, errorCode);
    const retryState = {
      scheduleDay: dueDay,
      attemptsForDay,
      nextRetryAt,
      terminalForDay: cls.terminalForDay || nextRetryAt === null,
      lastErrorCode: errorCode,
      updatedAt: nowMs
    };
    const reconciliationLatched = cls.requiresReconciliation
      ? { scheduleDay: dueDay, attemptId: null, code: errorCode, latchedAt: nowMs }
      : state.reconciliationLatched;
    journal.recordRetryOrLatch({ retryState, reconciliationLatched });
    return Object.freeze({ outcome: 'failed', scheduleDay: dueDay, code: errorCode, retryState });
  }

  function evaluateDueState(state, dueDay, nowMs, trigger) {
    if (isFenced()) return Object.freeze({ outcome: 'fenced', code: 'BACKUP_SCHEDULE_RESTORE_FENCED' });
    if (state.latestVerifiedCycle && state.latestVerifiedCycle.scheduleDay >= dueDay) {
      return Object.freeze({ outcome: 'noop_already_verified', scheduleDay: dueDay });
    }
    if (state.reconciliationLatched) {
      const isCameraLatch = CAMERA_RECONCILIATION_CODES.has(state.reconciliationLatched.code);
      if (!isCameraLatch) {
        return Object.freeze({ outcome: 'latched', scheduleDay: dueDay, code: state.reconciliationLatched.code });
      }
      if (trigger !== 'manual_test' && state.retryState?.scheduleDay === dueDay && state.retryState.terminalForDay) {
        return Object.freeze({ outcome: 'latched', scheduleDay: dueDay, code: state.reconciliationLatched.code });
      }
    }
    if (state.retryState && state.retryState.scheduleDay === dueDay && trigger !== 'manual_test') {
      if (state.retryState.terminalForDay) {
        return Object.freeze({ outcome: 'skipped_terminal', scheduleDay: dueDay, code: state.retryState.lastErrorCode });
      }
      if (state.retryState.nextRetryAt !== null && nowMs < state.retryState.nextRetryAt) {
        return Object.freeze({ outcome: 'deferred_backoff', scheduleDay: dueDay, nextRetryAt: state.retryState.nextRetryAt });
      }
    }
    return null;
  }

  function recordExecutionFailure(dueDay, attemptId, error) {
    const code = error?.code || 'BACKUP_SCHEDULE_EXECUTION_FAILED';
    const failedAt = nowFn();
    if (!journal.status().blocked && journal.snapshot()?.activeCycle?.attemptId === attemptId) {
      const cls = classifyFailure(code);
      const currentRetry = journal.snapshot().retryState;
      const attemptsForDay = (currentRetry?.scheduleDay === dueDay ? currentRetry.attemptsForDay : 0) + 1;
      const isCancelled = code === 'BACKUP_SCHEDULE_CANCELLED';
      const isBusy = code === 'BACKUP_SCHEDULE_MANUAL_EXPORT_BUSY';
      const nextRetryAt = (isCancelled || isBusy) ? null : computeNextRetryAt(failedAt, attemptsForDay, code);
      const retryState = (isCancelled || isBusy) ? currentRetry : {
        scheduleDay: dueDay, attemptsForDay, nextRetryAt,
        terminalForDay: cls.terminalForDay || nextRetryAt === null,
        lastErrorCode: code, updatedAt: failedAt
      };
      const reconciliationLatched = cls.requiresReconciliation
        ? { scheduleDay: dueDay, attemptId, code, latchedAt: failedAt }
        : journal.snapshot().reconciliationLatched;
      journal.failActiveCycle({
        status: isCancelled ? 'cancelled' : 'failed',
        endedAt: failedAt, errorCode: code,
        track1: error?.track1, track2: error?.track2, retryState, reconciliationLatched
      });
    }
    if (code === 'BACKUP_SCHEDULE_MANUAL_EXPORT_BUSY') {
      return Object.freeze({ outcome: 'deferred', scheduleDay: dueDay, code });
    }
    return Object.freeze({ outcome: code === 'BACKUP_SCHEDULE_CANCELLED' ? 'cancelled' : 'failed', scheduleDay: dueDay, code });
  }

  async function runCycleInternal(trigger) {
    ensureInitialized();
    if (stopped || !parsedConfig.enabled || parsedConfig.state !== 'available') {
      return Object.freeze({ outcome: 'disabled', code: parsedConfig.code || null });
    }
    if (!journal || journal.status().blocked) {
      return Object.freeze({ outcome: 'blocked', code: 'BACKUP_SCHEDULE_JOURNAL_UNAVAILABLE' });
    }
    if (startupLockHeldByOther) {
      const rec = journal.reconcileStartup({ nowMs: nowFn() });
      startupLockHeldByOther = rec.lockHeldByOther === true;
      if (startupLockHeldByOther) return Object.freeze({ outcome: 'deferred', code: 'BACKUP_SCHEDULE_LOCK_HELD' });
    }
    if (isFenced()) return Object.freeze({ outcome: 'fenced', code: 'BACKUP_SCHEDULE_RESTORE_FENCED' });

    const { schedule } = parsedConfig;
    const cycleId = cryptoImpl.randomUUID();
    const attemptId = cryptoImpl.randomUUID();
    let lockHandle = null;
    try {
      lockHandle = journal.acquireLock({ cycleId, attemptId, nowMs: nowFn() });
    } catch (error) {
      if (error?.code === 'BACKUP_SCHEDULE_LOCK_HELD') {
        return Object.freeze({ outcome: 'deferred', code: 'BACKUP_SCHEDULE_LOCK_HELD' });
      }
      throw error;
    }

    const abortController = new AbortController();
    activeAbortController = abortController;
    const nowMs = nowFn();
    const dueDay = latestDueScheduleDay(nowMs, schedule.timezone, schedule.hour, schedule.minute);

    try {
      const { state } = journal.reconcileUnderLock({ nowMs });
      if (state.restoreFenced) inMemoryRestoreFenced = true;
      const skip = evaluateDueState(state, dueDay, nowMs, trigger);
      if (skip) return skip;

      const currentDestSnap = destinationSnapshot();
      const destRoots = Array.isArray(currentDestSnap?.destinations)
        ? currentDestSnap.destinations.map(item => item?.root).filter(Boolean) : [];
      const effectiveExcluded = [
        ...excludedRoots, notesDir, timelapseDir, parsedConfig.stateDir, schedule.camera.dest, ...destRoots
      ].filter(Boolean);
      let preflight;
      try {
        preflight = await preflightFn({
          schedule, destinationConfig: destinationConfig || destinationSnapshot(),
          sensorAuthorityAvailable, isRestoreBlocked,
          isRestoreFenced: () => inMemoryRestoreFenced || Boolean(journal.snapshot()?.restoreFenced),
          isManualExportActive, repoRoot, excludedRoots: effectiveExcluded,
          signal: abortController.signal, fs: fsImpl, path: pathImpl, crypto: cryptoImpl,
          spawn: spawnImpl, effectiveUid
        });
      } catch (error) {
        const code = error?.code || 'BACKUP_SCHEDULE_PREFLIGHT_FAILED';
        if (code === 'BACKUP_SCHEDULE_MANUAL_EXPORT_BUSY' || code === 'BACKUP_SCHEDULE_CANCELLED') {
          return Object.freeze({ outcome: 'deferred', scheduleDay: dueDay, code });
        }
        if (code === 'BACKUP_SCHEDULE_RESTORE_FENCED') {
          return Object.freeze({ outcome: 'fenced', scheduleDay: dueDay, code });
        }
        return recordPreflightFailure(dueDay, code, nowFn());
      }

      if (journal.snapshot().reconciliationLatched &&
          CAMERA_RECONCILIATION_CODES.has(journal.snapshot().reconciliationLatched.code)) {
        journal.clearReconciliationLatch();
      }

      journal.beginCycle({
        cycleId, attemptId, scheduleDay: dueDay,
        trigger: state.retryState?.scheduleDay === dueDay ? 'retry' : trigger,
        startedAt: nowFn()
      });

      const verified = await executeCycleFn({
        archiveCoverage: deps.archiveCoverage,
        schedule, stateDir: parsedConfig.stateDir,
        destination: preflight.destination, configRevision: preflight.configRevision,
        cycleId, attemptId, scheduleDay: dueDay,
        notesDir, repoRoot, excludedRoots: effectiveExcluded,
        loadRegistry, createBackupArchiveToFile, snapshotLogicalAuthorityForExport,
        onProgress: patch => {
          journal.updateActiveCycle({ phase: patch.phase, updatedAt: nowFn(), track1: patch.track1, track2: patch.track2 });
        },
        checkFence, isManualExportActive, signal: abortController.signal,
        fs: fsImpl, path: pathImpl, crypto: cryptoImpl, spawn: spawnImpl,
        nowFn, effectiveUid, readMountInfo, setTimeoutFn, clearTimeoutFn
      });

      checkFence();
      journal.completeCycleVerified(verified);
      return Object.freeze({ outcome: 'verified', scheduleDay: dueDay, cycleId, attemptId, cutoff: verified.cutoff });
    } catch (error) {
      return recordExecutionFailure(dueDay, attemptId, error);
    } finally {
      activeAbortController = null;
      if (lockHandle && journal) {
        try { journal.releaseLock(lockHandle); } catch (_) {}
      }
    }
  }

  function runCycleIfDue({ trigger = 'scheduled' } = {}) {
    if (activePromise) return activePromise;
    const task = runCycleInternal(trigger).finally(() => {
      if (activePromise === task) activePromise = null;
    });
    activePromise = task;
    return task;
  }

  function abortActive() {
    if (activeAbortController && !activeAbortController.signal.aborted) {
      activeAbortController.abort();
    }
  }

  function assertRestoreFenceEstablished() {
    if (!parsedConfig.enabled) return true;
    inMemoryRestoreFenced = true;
    abortActive();
    ensureInitialized();
    if (!journal || !journal.status().stateDirReady || journal.status().blocked) {
      throw Object.assign(new Error('Scheduled backup restore fence could not be persisted.'), {
        code: 'BACKUP_SCHEDULE_RESTORE_FENCE_FAILED', status: 503
      });
    }
    try {
      journal.writeRestoreFenceMarker(nowFn());
    } catch (_) {
      throw Object.assign(new Error('Scheduled backup restore fence could not be persisted.'), {
        code: 'BACKUP_SCHEDULE_RESTORE_FENCE_FAILED', status: 503
      });
    }
    if (activePromise) {
      try { journal.setRestoreFenced(true); } catch (_) {}
      return true;
    }
    let fenceLock = null;
    try {
      fenceLock = journal.acquireLock({
        cycleId: cryptoImpl.randomUUID(), attemptId: cryptoImpl.randomUUID(), nowMs: nowFn()
      });
      journal.reload();
      journal.setRestoreFenced(true);
    } catch (_) {
      // Peer holds the stateDir kernel flock; durable .backup-schedule.restore-fenced marker is already fsynced.
    } finally {
      if (fenceLock && journal) {
        try { journal.releaseLock(fenceLock); } catch (_) {}
      }
    }
    return true;
  }

  function notifyRestoreMutation() {
    inMemoryRestoreFenced = true;
    abortActive();
    if (!parsedConfig.enabled) return;
    assertRestoreFenceEstablished();
  }

  function startSchedule(cron, runtimeLifecycle) {
    ensureInitialized();
    if (restoredInstallation || !parsedConfig.enabled || parsedConfig.state !== 'available') return null;
    if (runtimeLifecycle && !runtimeLifecycle.isAccepting()) return null;
    const invoke = trigger => {
      if (stopped || (runtimeLifecycle && !runtimeLifecycle.isAccepting())) return;
      const run = () => runCycleIfDue({ trigger });
      const promise = runtimeLifecycle ? runtimeLifecycle.run(`backup-scheduler:${trigger}`, run) : run();
      promise.catch(() => logger.error('[backup-scheduler] Scheduled tick failed unexpectedly.'));
    };
    const handle = cron.schedule(TICK_CRON, () => invoke('scheduled'));
    const stopSchedule = () => {
      stopped = true;
      handle.stop();
      abortActive();
    };
    if (runtimeLifecycle) {
      if (typeof runtimeLifecycle.registerProducer === 'function') {
        runtimeLifecycle.registerProducer('backup-scheduler', stopSchedule);
      }
      if (typeof runtimeLifecycle.registerResource === 'function') {
        runtimeLifecycle.registerResource('backup-scheduler', async () => {
          stopSchedule();
          if (activePromise) await activePromise;
        });
      }
    }
    invoke('startup_catchup');
    return Object.freeze({ stop: stopSchedule });
  }

  function getStatus() {
    ensureInitialized();
    if (!parsedConfig.enabled) {
      return Object.freeze({
        schedule_enabled: false,
        state: 'disabled',
        config_revision: null,
        code: null,
        encryption_mode: null,
        cadence: null,
        timezone: null,
        restore_fenced: inMemoryRestoreFenced,
        active_run: null,
        latest_verified_cycle: null,
        rpo_age_seconds: null,
        next_due_day: null,
        missed_run_pending: false,
        retry_state: null,
        reconciliation_latched: null,
        last_attempt: null,
        recent_runs: Object.freeze([]),
        specialized_authorities_excluded: SPECIALIZED_AUTHORITIES_EXCLUDED
      });
    }
    if (parsedConfig.state !== 'available') {
      return Object.freeze({
        schedule_enabled: true,
        state: 'invalid-configuration',
        config_revision: null,
        code: parsedConfig.code,
        encryption_mode: null,
        cadence: null,
        timezone: null,
        restore_fenced: inMemoryRestoreFenced,
        active_run: null,
        latest_verified_cycle: null,
        rpo_age_seconds: null,
        next_due_day: null,
        missed_run_pending: false,
        retry_state: null,
        reconciliation_latched: null,
        last_attempt: null,
        recent_runs: Object.freeze([]),
        specialized_authorities_excluded: SPECIALIZED_AUTHORITIES_EXCLUDED
      });
    }
    const { schedule } = parsedConfig;
    const jStatus = journal?.status();
    if (journal && jStatus?.stateDirReady && !jStatus.blocked && !activePromise) {
      try { journal.reload(); } catch (_) {}
    }
    const freshStatus = journal?.status();
    const state = journal?.snapshot();
    const nowMs = nowFn();
    const dueDay = latestDueScheduleDay(nowMs, schedule.timezone, schedule.hour, schedule.minute);
    const nextDay = nextDueScheduleDay(nowMs, schedule.timezone, schedule.hour, schedule.minute);
    const latest = state?.latestVerifiedCycle || null;
    const rpoAgeSeconds = latest ? computeRpoAgeSeconds(nowMs, latest.cutoff) : null;
    const missedRunPending = !latest || latest.scheduleDay < dueDay;
    let overallState = 'ready';
    if (!freshStatus || freshStatus.blocked) overallState = 'journal-unavailable';
    else if (isFenced()) overallState = 'restore-fenced';
    else if (state.reconciliationLatched) overallState = 'reconciliation-required';
    else if (state.activeCycle) overallState = 'running';
    else if (state.retryState?.scheduleDay === dueDay && state.retryState.terminalForDay) overallState = 'failed';
    else if (!latest) overallState = 'unprotected';

    return Object.freeze({
      schedule_enabled: true,
      state: overallState,
      config_revision: parsedConfig.configRevision,
      code: null,
      encryption_mode: schedule.encryptionMode,
      cadence: Object.freeze({
        kind: 'daily',
        hour: schedule.hour,
        minute: schedule.minute,
        app_phase_timeout_seconds: schedule.appPhaseTimeoutSeconds,
        camera_phase_timeout_seconds: schedule.cameraPhaseTimeoutSeconds
      }),
      timezone: schedule.timezone,
      restore_fenced: isFenced(),
      active_run: state?.activeCycle || null,
      latest_verified_cycle: latest,
      rpo_age_seconds: rpoAgeSeconds,
      next_due_day: nextDay,
      missed_run_pending: missedRunPending,
      retry_state: state?.retryState || null,
      reconciliation_latched: state?.reconciliationLatched || null,
      last_attempt: state?.runs?.[0] || null,
      recent_runs: Object.freeze(state?.runs ? state.runs.slice(0, 14) : []),
      specialized_authorities_excluded: SPECIALIZED_AUTHORITIES_EXCLUDED
    });
  }

  function inspectStatus() {
    const base = {
      schedule_enabled: parsedConfig.enabled,
      state: parsedConfig.enabled ? 'invalid-configuration' : 'disabled',
      history_visibility: parsedConfig.enabled ? 'not_inspected_config_invalid' : 'not_inspected_when_disabled',
      config_revision: null, code: parsedConfig.code || null, encryption_mode: null,
      cadence: null, timezone: null, restore_fenced: inMemoryRestoreFenced ||
        (parsedConfig.enabled && parsedConfig.state === 'available' && Boolean(isRestoreBlocked())),
      active_run: null, latest_verified_cycle: null, rpo_age_seconds: null, due_day: null, next_due_day: null,
      missed_run_pending: false, retry_state: null, reconciliation_latched: null, last_attempt: null,
      recent_runs_count: 0, freshness_policy: 'informational_only_c01_undecided',
      specialized_authorities_excluded: SPECIALIZED_AUTHORITIES_EXCLUDED
    };
    if (!parsedConfig.enabled || parsedConfig.state !== 'available') return Object.freeze(base);
    const mem = journal ? journal.memoryStatus() : null;
    const read = mem?.blocked
      ? { ok: false, state: null, restoreFenceMarker: false, reason: 'BACKUP_SCHEDULE_JOURNAL_UNAVAILABLE' }
      : activePromise && mem?.loaded && mem.state
      ? { ok: true, state: mem.state, restoreFenceMarker: false, reason: null }
      : readScheduleJournalReadOnly({ stateDir: parsedConfig.stateDir, fs: fsImpl, path: pathImpl, effectiveUid });
    const state = read.state;
    const { schedule } = parsedConfig;
    const nowMs = nowFn();
    const dueDay = latestDueScheduleDay(nowMs, schedule.timezone, schedule.hour, schedule.minute);
    const latest = state?.latestVerifiedCycle || null;
    const fenced = base.restore_fenced || read.restoreFenceMarker || Boolean(state?.restoreFenced);
    let overall = 'ready';
    if (!read.ok) overall = 'journal-unavailable';
    else if (fenced) overall = 'restore-fenced';
    else if (state?.reconciliationLatched) overall = 'reconciliation-required';
    else if (state?.activeCycle) overall = activePromise ? 'running' : 'reconciliation-required';
    else if (state?.retryState?.scheduleDay === dueDay && state.retryState.terminalForDay) overall = 'failed';
    else if (!latest) overall = 'unprotected';
    const active = state?.activeCycle;
    const run = state?.runs?.[0];
    return Object.freeze({
      ...base, state: overall, history_visibility: read.ok ? 'inspected' : 'unavailable',
      code: !read.ok ? (read.reason || 'BACKUP_SCHEDULE_JOURNAL_UNAVAILABLE') :
        (overall === 'reconciliation-required' && state?.activeCycle && !activePromise
          ? 'BACKUP_SCHEDULE_ACTIVE_CYCLE_UNRECONCILED' : null),
      config_revision: parsedConfig.configRevision, encryption_mode: schedule.encryptionMode,
      cadence: Object.freeze({ kind: 'daily', hour: schedule.hour, minute: schedule.minute,
        app_phase_timeout_seconds: schedule.appPhaseTimeoutSeconds,
        camera_phase_timeout_seconds: schedule.cameraPhaseTimeoutSeconds }),
      timezone: schedule.timezone, restore_fenced: fenced,
      active_run: active ? Object.freeze({ cycle_id: active.cycleId, schedule_day: active.scheduleDay,
        trigger: active.trigger, status: active.status, phase: active.phase, started_at: isoOrNull(active.startedAt),
        updated_at: isoOrNull(active.updatedAt), in_process: Boolean(activePromise) }) : null,
      latest_verified_cycle: latest ? Object.freeze({
        cycle_id: latest.cycleId, attempt_id: latest.attemptId, schedule_day: latest.scheduleDay,
        started_at: isoOrNull(latest.startedAt), completed_at: isoOrNull(latest.completedAt),
        archive_bytes: String(latest.track1.bytes), point_logical_bytes: String(latest.track2.bytes),
        transferred_bytes: String(latest.track2.transferredBytes),
        specialized_authorities_excluded: SPECIALIZED_AUTHORITIES_EXCLUDED,
        independence: 'unverified', integrity_basis: 'recorded_publication_verification_not_full_media_scrub',
        app_capture_mode: latest.appCaptureMode, media_capture_mode: latest.mediaCaptureMode,
        encryption: latest.encryption, cutoff: latest.cutoff, track1_cutoff: latest.track1Cutoff,
        track2_cutoff: latest.track2Cutoff, track_skew_seconds: latest.trackSkewSeconds,
        track1: Object.freeze({ destination_id: latest.track1.destinationId, archive_bytes: String(latest.track1.bytes),
          generated_at: latest.track1.generatedAt, sensor_snapshot_time: latest.track1.sensorSnapshotTime,
          verified_at: latest.track1.verifiedAt, risk_condition: latest.track1.riskCondition,
          independence: latest.track1.independence }),
        track2: Object.freeze({ run_id: latest.track2.runId, mode: latest.track2.mode, files: latest.track2.files,
          point_logical_bytes: String(latest.track2.bytes), inventory_iso: latest.track2.inventoryIso,
          published_seq: latest.track2.publishedSeq, transferred_files: latest.track2.transferredFiles,
          transferred_bytes: String(latest.track2.transferredBytes), reused_files: latest.track2.reusedFiles })
      }) : null,
      rpo_age_seconds: latest ? computeRpoAgeSeconds(nowMs, latest.cutoff) : null,
      due_day: read.ok && !mem?.blocked ? dueDay : null,
      next_due_day: nextDueScheduleDay(nowMs, schedule.timezone, schedule.hour, schedule.minute),
      missed_run_pending: read.ok && !fenced && (!latest || latest.scheduleDay < dueDay),
      retry_state: state?.retryState ? Object.freeze({ schedule_day: state.retryState.scheduleDay,
        attempts_for_day: state.retryState.attemptsForDay, next_retry_at: isoOrNull(state.retryState.nextRetryAt),
        terminal_for_day: state.retryState.terminalForDay, last_error_code: state.retryState.lastErrorCode,
        updated_at: isoOrNull(state.retryState.updatedAt) }) : null,
      reconciliation_latched: state?.reconciliationLatched ? Object.freeze({
        schedule_day: state.reconciliationLatched.scheduleDay, code: state.reconciliationLatched.code,
        latched_at: isoOrNull(state.reconciliationLatched.latchedAt) }) : null,
      last_attempt: run ? Object.freeze({ cycle_id: run.cycleId, attempt_id: run.attemptId,
        schedule_day: run.scheduleDay, trigger: run.trigger, status: run.status,
        started_at: isoOrNull(run.startedAt), ended_at: isoOrNull(run.endedAt), error_code: run.errorCode,
        track1_status: run.track1.status, track1_error_code: run.track1.errorCode,
        track2_status: run.track2.status, track2_error_code: run.track2.errorCode }) : null,
      recent_runs_count: Array.isArray(state?.runs) ? state.runs.length : 0
    });
  }

  return Object.freeze({
    enabled: parsedConfig.enabled,
    config: parsedConfig,
    runCycleIfDue,
    startSchedule,
    assertRestoreFenceEstablished,
    notifyRestoreMutation,
    getStatus,
    inspectStatus,
    isActive: () => Boolean(activePromise)
  });
}

module.exports = Object.freeze({
  TICK_CRON,
  SPECIALIZED_AUTHORITIES_EXCLUDED,
  createBackupSchedulerService
});
