'use strict';

const fs = require('node:fs');
const { spawn: defaultSpawn } = require('node:child_process');
const { performance } = require('node:perf_hooks');
const Database = require('better-sqlite3');
const { fixedError, safeFailureCode, sha256 } = require('./blue-whale-c20-fa-policy');
const {
  createLogicalIoMeter, createReservationMeter, createCaptureTimingMeter, decisiveTimingObserved
} = require('./blue-whale-c20-fa-meter');
const { sanitizeNumericBoolean } = require('./blue-whale-c20-fa-report');
const { verifyFaStagedDataset } = require('./blue-whale-c20-fa-fixture');
const { restrictResticSnapshotPublication } = require('./blue-whale-c20-fa-storage-fault');
const { createBackupRecoveryService } = require('../../lib/services/backup-recovery');
const { stageApplicationRecoveryDataset } = require('../../lib/backup-recovery/capture');
const { createResticRepository } = require('../../lib/backup-engine-restic');
const { createSensorAuthorityService } = require('../../lib/services/sensor-authority');
const { createKeeperContinuityService } = require('../../lib/services/keeper-continuity');
const { withCoherentSourceCut } = require('../../lib/source-lease');
const { openSensorAuthorityStoreSnapshotReadOnlyV10 } = require('../../lib/sensor-authority-store-v10');
const { stageSelectiveBackupDataset } = require('../../lib/backup-selective-dataset');

function safeError(code) {
  return fixedError(code);
}

function pointSummary(point) {
  if (!point || !point.nativeIds || !/^[0-9a-f]{64}$/.test(point.nativeIds.app) ||
      !/^[0-9a-f]{64}$/.test(point.nativeIds.media) || !/^[0-9a-f]{64}$/.test(point.manifestSha256) ||
      typeof point.pointId !== 'string' || typeof point.sourceCutoff !== 'string' ||
      point.compatibility?.strategy !== 'B') throw safeError('C20_FA_POINT_INVALID');
  return Object.freeze({ pointIdSha256: sha256(Buffer.from(point.pointId)),
    appNativeIdSha256: sha256(Buffer.from(point.nativeIds.app)),
    mediaNativeIdSha256: sha256(Buffer.from(point.nativeIds.media)),
    manifestSha256: point.manifestSha256, sourceCutoff: point.sourceCutoff,
    strategyB: true });
}

function recordPrivateSnapshot(meter, role, database, startedAt) {
  const elapsed = performance.now() - startedAt;
  if (!database || typeof database.name !== 'string') throw safeError('C20_FA_MEASUREMENT_SCOPE_INCOMPLETE');
  const elapsedScope = role === 'authority-read-snapshot'
    ? 'primary V10 SQLite Backup API call wall time'
    : 'G2 logical export snapshot callback including drain and verification';
  meter.recordPrivateSnapshot(role, database.name, elapsed, elapsedScope);
  return database;
}

function makeCapturePorts(options, meter) {
  const ports = { ...(options.ports || {}) };
  const priorOpen = ports.openSensorAuthorityStoreSnapshotReadOnlyV10;
  if (priorOpen && priorOpen !== openSensorAuthorityStoreSnapshotReadOnlyV10) {
    throw safeError('C20_FA_MEASUREMENT_SCOPE_INCOMPLETE');
  }
  ports.openSensorAuthorityStoreSnapshotReadOnlyV10 = async snapshotOptions => {
    const started = performance.now();
    const database = await openSensorAuthorityStoreSnapshotReadOnlyV10(snapshotOptions);
    return recordPrivateSnapshot(meter, 'authority-read-snapshot', database, started);
  };
  const priorSelective = ports.stageSelectiveBackupDataset;
  if (priorSelective && priorSelective !== stageSelectiveBackupDataset) {
    throw safeError('C20_FA_MEASUREMENT_SCOPE_INCOMPLETE');
  }
  ports.stageSelectiveBackupDataset = async datasetOptions => {
    const selectivePorts = { ...(datasetOptions.ports || {}) };
    const originalSnapshot = selectivePorts.snapshotLogicalAuthorityForExport;
    if (typeof originalSnapshot !== 'function') throw safeError('C20_FA_MEASUREMENT_SCOPE_INCOMPLETE');
    selectivePorts.snapshotLogicalAuthorityForExport = async snapshotOptions => {
      const started = performance.now();
      const database = await originalSnapshot(snapshotOptions);
      return recordPrivateSnapshot(meter, 'logical-authority-export-snapshot', database, started);
    };
    return stageSelectiveBackupDataset({ ...datasetOptions, ports: selectivePorts });
  };
  return ports;
}

function ensureSuccessfulStageMeasurements(meter, reservations, stagedSummary) {
  const io = meter.snapshot();
  const snapshots = io.privateSqliteSnapshots;
  if (!reservations?.complete || !stagedSummary || Object.keys(stagedSummary).length === 0 ||
      !snapshots.complete || !io.apiCoverage.nodeReadWriteStreams ||
      io.logicalFileContentReads.sourceBytes < 1 || io.logicalFileContentWrites.ownedScratchBytes < 1) {
    throw safeError('C20_FA_MEASUREMENT_SCOPE_INCOMPLETE');
  }
}

function createServiceForCapture(fixture, engine, meter, timing, settings, state, execution) {
  if (execution) execution.captureServiceCreated = true;

  function observedSpawn(binary, args, options) {
    if (binary === engine.binaryPath) {
      const command = Array.isArray(args) ? args[0] : 'unknown';
      state.resticCommands[command] = (state.resticCommands[command] || 0) + 1;
      if (command === 'forget' || command === 'prune') state.autoGcCommands++;
      if (execution) execution.resticCommandCount++;
    }
    return defaultSpawn(binary, args, options);
  }

  function createMeasuredResticRepository(options) {
    const repository = options.repositoryDir === fixture.appRepoDir ? 'app'
      : options.repositoryDir === fixture.mediaRepoDir ? 'media' : null;
    if (!repository) throw safeError('C20_FA_MEASUREMENT_SCOPE_INCOMPLETE');
    if (execution) execution.resticRepositoriesCreated++;
    const actual = createResticRepository(options);
    return { ...actual, backup: async backupOptions => {
      const result = await actual.backup(backupOptions);
      const summary = result?.summary || {};
      const bytes = summary.total_bytes_processed;
      const files = summary.total_files_processed;
      state.resticBackupMetrics.push({ repository,
        totalBytesProcessed: Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : null,
        totalFilesProcessed: Number.isSafeInteger(files) && files >= 0 ? files : null,
        dataAddedBytes: Number.isSafeInteger(summary.data_added) && summary.data_added >= 0 ? summary.data_added : null,
        dataAddedPackedBytes: Number.isSafeInteger(summary.data_added_packed) && summary.data_added_packed >= 0
          ? summary.data_added_packed : null,
        filesNew: Number.isSafeInteger(summary.files_new) && summary.files_new >= 0 ? summary.files_new : null,
        filesChanged: Number.isSafeInteger(summary.files_changed) && summary.files_changed >= 0 ? summary.files_changed : null,
        filesUnmodified: Number.isSafeInteger(summary.files_unmodified) && summary.files_unmodified >= 0
          ? summary.files_unmodified : null });
      return result;
    } };
  }

  async function stageDelegate(options) {
    if (execution) execution.realStageInvocations++;
    const reservations = createReservationMeter(options.reserveTempBytes);
    try {
      const ports = makeCapturePorts(options, meter);
      const actualStageStarted = performance.now();
      const stageResult = await stageApplicationRecoveryDataset({
        ...options,
        reserveTempBytes: reservations.reserve,
        onProgress: event => {
          if (settings.abortAtPhase === event?.phase && !settings.abortTriggered) {
            settings.abortTriggered = true;
            settings.abortController.abort();
          }
          meter.sampleScratch();
          if (typeof options.onProgress === 'function') options.onProgress(event);
        },
        ports
      });
      state.realDatasetStageMs = Math.round((performance.now() - actualStageStarted) * 1000) / 1000;
      if (settings.verifyStagedDataset !== false) {
        const verificationStarted = performance.now();
        const beforeVerification = meter.snapshot();
        try {
          const summary = verifyFaStagedDataset(fixture, { appDir: options.appStagingDir,
            mediaDir: options.mediaStagingDir, sourceCutoff: options.sourceCutoff });
          state.stagedDatasetSummary = sanitizeNumericBoolean(summary);
        } catch (_) { throw safeError('C20_FA_STAGED_DATASET_INVALID'); }
        const afterVerification = meter.snapshot();
        state.qualificationVerifier = {
          elapsedMs: Math.round((performance.now() - verificationStarted) * 1000) / 1000,
          addedOwnedScratchReadBytes: afterVerification.logicalFileContentReads.ownedScratchBytes -
            beforeVerification.logicalFileContentReads.ownedScratchBytes,
          scope: 'test-only staged-data verifier runs under the real source cut and is separately disclosed'
        };
      }
      if (settings.requireCompleteMeasurements) ensureSuccessfulStageMeasurements(meter,
        reservations.snapshot(), state.stagedDatasetSummary);
      return stageResult;
    } catch (error) {
      state.stageFailureCode = safeFailureCode(error);
      throw error;
    } finally { state.reservationSnapshot = reservations.snapshot(); }
  }

  function onProgress(event) {
    timing.progress(event);
    if (event?.phase === 'source-cut-acquired' && execution) execution.coherentSourceCutAcquired = true;
    if (settings.storageFailure && event?.phase === 'backup-media') {
      if (timing.snapshot().sourceCutCallSettled !== true) throw safeError('C20_FA_STORAGE_FAULT_UNOBSERVED');
      try {
        state.storageFaultRestore = restrictResticSnapshotPublication(fixture.mediaRepoDir, { fsImpl: fs });
        state.storageFaultApplied = true;
      } catch (_) { throw safeError('C20_FA_STORAGE_FAULT_UNOBSERVED'); }
    }
  }

  const attemptLaunch = settings.launchFence ? () => settings.refuseNamedLaunch(fixture.session) : null;
  const measuredSourceCut = timing.wrapSourceCut(withCoherentSourceCut, { attemptLaunch });
  const sourceCutPort = (options, operation) => {
    if (execution) execution.coherentSourceCutAttempts++;
    return measuredSourceCut(options, operation);
  };
  const capture = createBackupRecoveryService({
    fs, Database, createResticRepository: createMeasuredResticRepository,
    createSensorAuthorityService, createKeeperContinuityService,
    withCoherentSourceCut: sourceCutPort,
    stageApplicationRecoveryDataset: stageDelegate, spawn: observedSpawn
  }).capture;
  return captureOptions => capture({ ...captureOptions, onProgress });
}

function makeRepos(fixture, binaryPath) {
  return { binaryPath, appRepoDir: fixture.appRepoDir, mediaRepoDir: fixture.mediaRepoDir,
    passwordFile: fixture.passwordFile, scratchDir: fixture.scratchDir };
}

function sumResticMetric(metrics, key) {
  if (metrics.length !== 2 || metrics.some(entry => entry[key] === null)) return null;
  return metrics.reduce((sum, entry) => sum + entry[key], 0);
}

async function captureOnce(fixture, engine, settings = {}, execution = null, reservationHooks = {}) {
  const meter = createLogicalIoMeter({ sourceRoots: ['N', 'R', 'T', 'A'].map(name => fixture.roots[name]),
    scratchRoot: fixture.scratchDir });
  const timing = createCaptureTimingMeter();
  const state = { reservationSnapshot: null, operationReservationSnapshot: null, stagedDatasetSummary: null,
    stageFailureCode: null, realDatasetStageMs: null, qualificationVerifier: null,
    storageFaultApplied: false, autoGcCommands: 0, resticCommands: {}, resticBackupMetrics: [] };
  let mediaModeRestored = false;
  let point = null;
  let errorCode = null;
  let measurementFailure = null;
  let captureOperationSettled = false;
  reservationHooks.begin?.(state);
  try {
    meter.install();
    meter.startScratchSampler();
    timing.startCapture();
    if (execution) execution.captureInvocations++;
    const capture = createServiceForCapture(fixture, engine, meter, timing, settings, state, execution);
    point = await capture({ session: fixture.session, paths: fixture.roots,
      repos: makeRepos(fixture, engine.binaryPath), limits: settings.limits || {},
      signal: settings.signal || settings.abortController?.signal });
    captureOperationSettled = true;
    pointSummary(point);
    if (execution) execution.captureReturns++;
  } catch (error) {
    errorCode = safeFailureCode(error);
    captureOperationSettled = true;
    point = null;
  } finally {
    timing.finishCapture();
    if (state.storageFaultApplied) {
      try {
        const restored = state.storageFaultRestore?.restore({ operationSettled: captureOperationSettled });
        mediaModeRestored = restored?.restored === true && restored.leaf === 'snapshots';
      }
      catch (_) { measurementFailure = 'C20_FA_STORAGE_FAULT_UNOBSERVED'; }
    }
    try { meter.stopScratchSampler(); } catch (_) { measurementFailure = measurementFailure || 'C20_FA_MEASUREMENT_SCOPE_INCOMPLETE'; }
    try { meter.restore(); } catch (_) { measurementFailure = measurementFailure || 'C20_FA_MEASUREMENT_SCOPE_INCOMPLETE'; }
    reservationHooks.end?.();
  }
  if (measurementFailure) errorCode = errorCode || measurementFailure;
  const measurements = {
    timing: timing.snapshot(),
    reservations: { wholeCapture: state.operationReservationSnapshot,
      sourceStage: state.reservationSnapshot },
    logicalIo: meter.snapshot(),
    stagedDatasetSummary: state.stagedDatasetSummary,
    actualStageElapsedMs: state.realDatasetStageMs,
    qualificationVerifier: state.qualificationVerifier,
    stageFailureCode: state.stageFailureCode,
    resticBackupMetrics: state.resticBackupMetrics,
    repositoryGrowthAndReuse: {
      dataAddedBytes: sumResticMetric(state.resticBackupMetrics, 'dataAddedBytes'),
      dataAddedPackedBytes: sumResticMetric(state.resticBackupMetrics, 'dataAddedPackedBytes'),
      filesNew: sumResticMetric(state.resticBackupMetrics, 'filesNew'),
      filesChanged: sumResticMetric(state.resticBackupMetrics, 'filesChanged'),
      filesUnmodified: sumResticMetric(state.resticBackupMetrics, 'filesUnmodified'),
      scope: 'Restic summary values for the two real backup invocations; null when a pair is incomplete'
    },
    resticBackupLogicalBytesProcessed: state.resticBackupMetrics.length === 2 &&
      state.resticBackupMetrics.every(entry => entry.totalBytesProcessed !== null)
      ? state.resticBackupMetrics.reduce((sum, entry) => sum + entry.totalBytesProcessed, 0) : null,
    resticBackupLogicalFilesProcessed: state.resticBackupMetrics.length === 2 &&
      state.resticBackupMetrics.every(entry => entry.totalFilesProcessed !== null)
      ? state.resticBackupMetrics.reduce((sum, entry) => sum + entry.totalFilesProcessed, 0) : null,
    resticCommandCounts: state.resticCommands,
    autoGcCommandsIssued: state.autoGcCommands,
    storageFaultApplied: state.storageFaultApplied,
    mediaRepositoryModeRestored: state.storageFaultApplied ? mediaModeRestored : null
  };
  if (point && settings.requireCompleteMeasurements && (!measurements.logicalIo.complete ||
      !measurements.reservations?.wholeCapture?.complete || !measurements.reservations?.sourceStage?.complete ||
      measurements.reservations.wholeCapture.logicalReservationPeakBytes === null ||
      !measurements.logicalIo.privateSqliteSnapshots.complete ||
      measurements.resticBackupLogicalBytesProcessed === null ||
      measurements.resticBackupLogicalFilesProcessed === null ||
      measurements.logicalIo.scratchHighwater.sampledRegularFileSizeHighwaterBytes === null ||
      !decisiveTimingObserved(measurements.timing) ||
      !Number.isFinite(measurements.actualStageElapsedMs) ||
      !Number.isFinite(measurements.qualificationVerifier?.elapsedMs))) {
    errorCode = 'C20_FA_MEASUREMENT_SCOPE_INCOMPLETE';
    point = null;
  }
  return { point, errorCode, measurements };
}

module.exports = Object.freeze({ pointSummary, captureOnce });
