'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn: defaultSpawn, spawnSync } = require('node:child_process');
const { once, on } = require('node:events');
const { performance } = require('node:perf_hooks');
const Database = require('better-sqlite3');
const {
  fixedError, safeFailureCode, sha256, validateRunRoot, validateEngineDirectory,
  collectSourceGraph, resolveNativeSqliteBinding, verifySourceGraphClosure, runtimeMetadata
} = require('./blue-whale-c20-fa-policy');
const { createReservationMeter } = require('./blue-whale-c20-fa-meter');
const { createFaFixture, snapshotFaSources, closeFaFixture } = require('./blue-whale-c20-fa-fixture');
const resourcesModule = require('../../lib/backup-recovery/resources');
const realCreateOperationContext = resourcesModule.createOperationContext;
let activeOperationReservation = null;
let operationContextMeasurementInstalled = false;
let captureHelper = null;

function installOperationContextMeasurement() {
  if (operationContextMeasurementInstalled) return;
  // Worker-only probe: preserve the real operation factory and wrap only its existing reservation port.
  resourcesModule.createOperationContext = function measuredOperationContext(options) {
    const context = realCreateOperationContext(options);
    if (!activeOperationReservation) return context;
    const meter = createReservationMeter(context.reserveTempBytes);
    context.reserveTempBytes = meter.reserve;
    const cleanup = context.cleanup;
    context.cleanup = function measuredCleanup(...args) {
      let completed = false;
      try {
        const result = Reflect.apply(cleanup, context, args);
        completed = true;
        return result;
      } finally {
        if (completed) meter.reset();
        activeOperationReservation.operationReservationSnapshot = meter.snapshot({ requireNoOutstanding: true });
      }
    };
    return context;
  };
  operationContextMeasurementInstalled = true;
}

function loadCaptureHelper() {
  if (!captureHelper) {
    installOperationContextMeasurement();
    captureHelper = require('./blue-whale-c20-fa-capture');
  }
  return captureHelper;
}

function pointSummary(point) { return loadCaptureHelper().pointSummary(point); }
function captureOnce(...args) { return loadCaptureHelper().captureOnce(...args); }

const { holdWriterSourceLease, withCoherentSourceCut } = require('../../lib/source-lease');
const { createResticRepository } = require('../../lib/backup-engine-restic');

const WORKER_PATH = require.resolve('./blue-whale-c20-fa-worker');
const WRITER_NAME = 'server';
const WRITER_READY_TIMEOUT_MS = 5000;
const WRITER_SETTLE_TIMEOUT_MS = 3000;
const SOURCE_CUT_MS = 120000;
const RESTIC_DIRECT_TIMEOUT_MS = 20000;

const PRELOAD_DEPENDENCIES = Object.freeze([
  () => require('../../lib/backup-recovery/capture-values'),
  () => require('../../lib/backup-recovery/descriptor'),
  () => require('../../lib/backup-recovery/resources'),
  () => require('../../lib/backup-recovery/capture-phases'),
  () => require('../../lib/backup-selective-baseline-capture'),
  () => require('../../lib/backup-observation-snapshot'),
  () => require('../../lib/backup-sensor-authority-export'),
  () => require('../../lib/sensor-logical-authority-export-maintenance'),
  () => require('../../lib/sensor-logical-authority-export-snapshot'),
  () => require('../../lib/sensor-authority-dla/source-spec'),
  () => require('../../lib/sensor-authority-dla/codec'),
  () => require('../../lib/sensor-authority-dla/export'),
  () => require('../../scripts/sensor-authority-v10-offline-migration'),
  () => require('./backup-recovery-installation'),
  () => require('./blue-whale-c20-fa-fixture-authority'),
  () => require('./blue-whale-c20-fa-fixture-verify')
]);

const activeFixtures = [];
const activeWriters = new Set();
const childCloseRecords = new WeakMap();
let fixtureAllocationUncertain = false;
let activeExecution = null;

function preloadMeasurementDependencies() {
  try {
    loadCaptureHelper();
    PRELOAD_DEPENDENCIES.forEach(load => load());
    if (require('better-sqlite3') !== Database) throw safeError('C20_FA_DEPENDENCY_INVALID');
    const smokeDb = new Database(':memory:');
    smokeDb.close();
    const nativeSqliteBinding = resolveNativeSqliteBinding();
    const graph = collectSourceGraph();
    return { moduleCount: graph.entryCount, sha256: graph.sha256, nativeSqliteBinding };
  } catch (_) { throw safeError('C20_FA_DEPENDENCY_INVALID'); }
}

function safeError(code) {
  return fixedError(code);
}

function stableValue(value) {
  if (Buffer.isBuffer(value)) return { bytes: value.length, sha256: sha256(value) };
  if (ArrayBuffer.isView(value)) return { bytes: value.byteLength,
    sha256: sha256(Buffer.from(value.buffer, value.byteOffset, value.byteLength)) };
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === 'object') {
    const result = {};
    for (const key of Object.keys(value).sort()) result[key] = stableValue(value[key]);
    return result;
  }
  if (typeof value === 'bigint') return value.toString();
  if (value === undefined) return null;
  if (typeof value === 'number' && !Number.isFinite(value)) throw safeError('C20_FA_SOURCE_CHANGED');
  return value;
}

function sourceDigest(fixture) {
  let summary;
  try { summary = snapshotFaSources(fixture); }
  catch (_) { throw safeError('C20_FA_SOURCE_CHANGED'); }
  return sha256(Buffer.from(JSON.stringify(stableValue(summary))));
}

function fileDigest(filePath) {
  try { return sha256(fs.readFileSync(filePath)); }
  catch (_) { throw safeError('C20_FA_SENTINEL_CHANGED'); }
}

function createForeignSentinel(fixture) {
  const sourceWorkspace = path.dirname(fixture.roots.N);
  const sentinelPath = path.join(sourceWorkspace, 'foreign-sentinel.c20fa');
  try {
    fs.writeFileSync(sentinelPath, 'C20-Fa foreign sentinel; preserve bytes\n', { flag: 'wx', mode: 0o600 });
  } catch (_) { throw safeError('C20_FA_SENTINEL_CHANGED'); }
  return Object.freeze({ path: sentinelPath, sha256: fileDigest(sentinelPath) });
}

function assertSentinel(sentinel) {
  if (!sentinel || fileDigest(sentinel.path) !== sentinel.sha256) throw safeError('C20_FA_SENTINEL_CHANGED');
  return true;
}

async function captureOnceWithWorkerState(fixture, engine, settings = {}) {
  return captureOnce(fixture, engine, { ...settings, refuseNamedLaunch }, activeExecution, {
    begin: state => { activeOperationReservation = state; },
    end: () => { activeOperationReservation = null; }
  });
}

function digestCheckedCapture(fixture, sentinel, caseId, result) {
  const after = sourceDigest(fixture);
  const sentinelUnchanged = sentinel ? assertSentinel(sentinel) : true;
  if (!result.sourceBeforeSha256 || result.sourceBeforeSha256 !== after) throw safeError('C20_FA_SOURCE_CHANGED');
  return { caseId, errorCode: result.errorCode, pointReturned: Boolean(result.point),
    point: result.point ? pointSummary(result.point) : null,
    sourceBeforeSha256: result.sourceBeforeSha256, sourceAfterSha256: after,
    sourceUnchanged: true, foreignSentinelUnchanged: sentinelUnchanged,
    measurements: result.measurements };
}

async function checkedCapture(fixture, sentinel, engine, caseId, settings) {
  const before = sourceDigest(fixture);
  let result;
  try { result = await captureOnceWithWorkerState(fixture, engine, settings); }
  catch (error) {
    const after = sourceDigest(fixture);
    if (before !== after) throw safeError('C20_FA_SOURCE_CHANGED');
    if (sentinel) assertSentinel(sentinel);
    throw error;
  }
  const checked = digestCheckedCapture(fixture, sentinel, caseId, { ...result, sourceBeforeSha256: before });
  if (result.point) Object.defineProperty(checked, 'pointRecord', { value: result.point, enumerable: false });
  return checked;
}

function trackChildClose(child) {
  if (childCloseRecords.has(child)) return;
  child.once('close', (code, signal) => childCloseRecords.set(child, { code, signal }));
}

function waitChildClose(child, timeoutMs) {
  if (childCloseRecords.has(child)) return Promise.resolve(childCloseRecords.get(child));
  return once(child, 'close', { signal: AbortSignal.timeout(timeoutMs) })
    .then(([code, signal]) => childCloseRecords.get(child) || { code, signal })
    .catch(() => { throw safeError('C20_FA_WRITER_UNSETTLED'); });
}

async function waitWriterReady(child) {
  const deadline = AbortSignal.timeout(WRITER_READY_TIMEOUT_MS);
  const lifecycle = new AbortController();
  const signal = AbortSignal.any([deadline, lifecycle.signal]);
  const data = on(child.stdout, 'data', { signal, close: ['end', 'close'],
    highWaterMark: 1, lowWaterMark: 1 })[Symbol.asyncIterator]();
  const closed = once(child, 'close', { signal }).then(() => ({ kind: 'close' }),
    error => ({ kind: 'aborted', error }));
  const failed = once(child, 'error', { signal }).then(([error]) => ({ kind: 'error', error }),
    error => ({ kind: 'aborted', error }));
  let output = '';
  try {
    for (;;) {
      const next = data.next().then(step => ({ kind: step.done ? 'end' : 'data', args: step.value }),
        error => ({ kind: 'aborted', error }));
      const event = await Promise.race([next, closed, failed]);
      if (event.kind !== 'data') throw safeError('C20_FA_WRITER_PROTOCOL_INVALID');
      output += event.args[0].toString('utf8');
      if (Buffer.byteLength(output, 'utf8') > 256) throw safeError('C20_FA_WRITER_PROTOCOL_INVALID');
      const newline = output.indexOf('\n');
      if (newline < 0) continue;
      if (newline !== output.length - 1) throw safeError('C20_FA_WRITER_PROTOCOL_INVALID');
      const match = /^READY (\{[^\n]*\})\n$/.exec(output);
      let readiness = null;
      try { readiness = match ? JSON.parse(match[1]) : null; } catch (_) {}
      if (!readiness || Object.keys(readiness).sort().join(',') !==
          'keepAliveReferenced,sharedLeaseHeld,sigintHandlers,sigtermHandlers' ||
          readiness.keepAliveReferenced !== true || readiness.sharedLeaseHeld !== true ||
          !Number.isSafeInteger(readiness.sigtermHandlers) || readiness.sigtermHandlers < 1 ||
          !Number.isSafeInteger(readiness.sigintHandlers) || readiness.sigintHandlers < 1) {
        throw safeError('C20_FA_WRITER_PROTOCOL_INVALID');
      }
      if (deadline.aborted) throw safeError('C20_FA_WRITER_PROTOCOL_INVALID');
      return readiness;
    }
  } catch (_) {
    throw safeError('C20_FA_WRITER_PROTOCOL_INVALID');
  } finally {
    lifecycle.abort();
    try { await data.return?.(); } catch (_) {}
  }
}

async function settleNamedWriter(child) {
  if (!child) return false;
  try {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    const result = await waitChildClose(child, WRITER_SETTLE_TIMEOUT_MS);
    return result.code === 0 && result.signal === null;
  } catch (_) {
    try { child.kill('SIGKILL'); } catch (_) { return false; }
    try { await waitChildClose(child, WRITER_SETTLE_TIMEOUT_MS); }
    catch (_) { return false; }
    return false;
  }
}

async function launchLiveWriter(fixture) {
  let child;
  try {
    child = fixture.session.launchWriter(WRITER_NAME, [WORKER_PATH, '--hold-source-writer'],
      { stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (_) { throw safeError('C20_FA_WRITER_PROTOCOL_INVALID'); }
  trackChildClose(child);
  activeWriters.add(child);
  let readiness;
  try { readiness = await waitWriterReady(child); }
  catch (error) {
    if (!await settleNamedWriter(child)) throw safeError('C20_FA_WRITER_UNSETTLED');
    activeWriters.delete(child);
    throw error;
  }
  return Object.freeze({ child, readiness });
}

async function refuseNamedLaunch(session) {
  let child;
  try {
    child = session.launchWriter(WRITER_NAME, [WORKER_PATH, '--writer-probe'],
      { stdio: ['ignore', 'ignore', 'ignore'] });
  } catch (error) {
    if (safeFailureCode(error) === 'SOURCE_LEASE_BUSY') return 'SOURCE_LEASE_BUSY';
    throw safeError('C20_FA_WRITER_PROTOCOL_INVALID');
  }
  trackChildClose(child);
  const settled = await settleNamedWriter(child);
  if (!settled) throw safeError('C20_FA_WRITER_UNSETTLED');
  throw safeError('C20_FA_WRITER_PROTOCOL_INVALID');
}

function makeFixture(runRoot, workload) {
  const directory = path.join(runRoot, workload);
  let fixture;
  fixtureAllocationUncertain = true;
  try { fixture = createFaFixture(directory, { workload }); }
  catch (_) { throw safeError('C20_FA_WORKER_FAILED'); }
  if (!fixture || !fixture.roots || !fixture.session || !fixture.workspace ||
      typeof fixture.appRepoDir !== 'string' || typeof fixture.mediaRepoDir !== 'string' ||
      typeof fixture.passwordFile !== 'string' || typeof fixture.scratchDir !== 'string') {
    throw safeError('C20_FA_WORKER_FAILED');
  }
  activeFixtures.push(fixture);
  fixtureAllocationUncertain = false;
  if (activeExecution) activeExecution.fixturesCreated++;
  return fixture;
}

function assertExpectedFailure(result, code) {
  if (!result || result.errorCode !== code || result.pointReturned) throw safeError('C20_FA_EXPECTED_FAILURE_MISSING');
  return true;
}

function assertPositive(result) {
  if (!result || result.errorCode || !result.pointReturned || !result.sourceUnchanged ||
      !result.foreignSentinelUnchanged || !result.measurements?.stagedDatasetSummary ||
      result.measurements?.autoGcCommandsIssued !== 0) throw safeError('C20_FA_POINT_INVALID');
  return true;
}

function makeDirectRepo(fixture, engine, repositoryDir) {
  try {
    return createResticRepository({ binaryPath: engine.binaryPath, repositoryDir,
      passwordFile: fixture.passwordFile, scratchDir: fixture.scratchDir, fs, spawn: defaultSpawn });
  } catch (_) { throw safeError('C20_FA_REPOSITORY_VERIFY_FAILED'); }
}

function listSnapshotIds(fixture, engine, repositoryDir) {
  const args = ['snapshots', '--json', '--repo', repositoryDir, '--password-file', fixture.passwordFile];
  const result = spawnSync(engine.binaryPath, args, {
    cwd: fixture.scratchDir,
    env: { PATH: '/usr/bin:/bin', HOME: path.join(fixture.scratchDir, 'home'),
      TMPDIR: path.join(fixture.scratchDir, 'tmp'), RESTIC_CACHE_DIR: path.join(fixture.scratchDir, 'cache'),
      LANG: 'C', LC_ALL: 'C', TZ: 'Etc/UTC' },
    encoding: 'utf8', timeout: RESTIC_DIRECT_TIMEOUT_MS, maxBuffer: 2 * 1024 * 1024,
    windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']
  });
  if (result.error || result.status !== 0 || result.signal || typeof result.stdout !== 'string') {
    throw safeError('C20_FA_REPOSITORY_VERIFY_FAILED');
  }
  let snapshots;
  try { snapshots = JSON.parse(result.stdout); }
  catch (_) { throw safeError('C20_FA_REPOSITORY_VERIFY_FAILED'); }
  if (!Array.isArray(snapshots) || snapshots.some(item => !item || !/^[0-9a-f]{64}$/.test(item.id))) {
    throw safeError('C20_FA_REPOSITORY_VERIFY_FAILED');
  }
  return snapshots.map(item => item.id).sort();
}

async function preservedPointStatus(fixture, engine, point) {
  const appRepo = makeDirectRepo(fixture, engine, fixture.appRepoDir);
  const mediaRepo = makeDirectRepo(fixture, engine, fixture.mediaRepoDir);
  try {
    const app = await appRepo.inspectSnapshot({ nativeId: point.nativeIds.app });
    const media = await mediaRepo.inspectSnapshot({ nativeId: point.nativeIds.media });
    const manifest = await appRepo.readAppManifest({ nativeId: point.nativeIds.app, maxBytes: 50 * 1024 * 1024 });
    if (!Array.isArray(app.tags) || app.tags.length === 0 || !Array.isArray(media.tags) || media.tags.length === 0 ||
        sha256(manifest) !== point.manifestSha256) throw safeError('C20_FA_PRIOR_POINT_NOT_PRESERVED');
    return { appNativeSnapshotReadable: true, mediaNativeSnapshotReadable: true, manifestBindingValid: true };
  } catch (_) { throw safeError('C20_FA_PRIOR_POINT_NOT_PRESERVED'); }
}

async function createBaselinePoint(fixture, sentinel, engine, matrixEvidence = null) {
  const liveWriter = await launchLiveWriter(fixture);
  if (activeExecution) activeExecution.namedWriterLaunches++;
  let busy;
  let writerSettlementMs = null;
  try {
    busy = await checkedCapture(fixture, sentinel, engine, 'live-writer-busy', { verifyStagedDataset: false });
    if (matrixEvidence) matrixEvidence.liveWriterBusy = busy;
    assertExpectedFailure(busy, 'SOURCE_LEASE_BUSY');
  } finally {
    const settlementStartedAt = performance.now();
    if (!await settleNamedWriter(liveWriter.child)) throw safeError('C20_FA_WRITER_UNSETTLED');
    writerSettlementMs = Math.round((performance.now() - settlementStartedAt) * 1000) / 1000;
    activeWriters.delete(liveWriter.child);
    if (activeExecution) activeExecution.namedWriterSettlements++;
  }
  if (matrixEvidence) {
    matrixEvidence.writerReadiness = liveWriter.readiness;
    matrixEvidence.writerSettlementMs = writerSettlementMs;
  }
  const capture = await checkedCapture(fixture, sentinel, engine, 'baseline32-capture', {
    launchFence: true, requireCompleteMeasurements: true
  });
  if (matrixEvidence) matrixEvidence.baselineCapture = capture;
  assertPositive(capture);
  if (capture.measurements.timing.launchFenceCode !== 'SOURCE_LEASE_BUSY') throw safeError('C20_FA_WRITER_PROTOCOL_INVALID');
  return { busy, capture, point: capture.pointRecord };
}

async function reacquireAfterCancellation(fixture) {
  try {
    const value = await withCoherentSourceCut({ session: fixture.session, limits: { maxDurationMs: SOURCE_CUT_MS } },
      async ({ sourcePaths, cutoff }) => Boolean(sourcePaths.N && Number.isSafeInteger(cutoff)));
    if (value !== true) throw safeError('C20_FA_SOURCE_REACQUISITION_FAILED');
    return true;
  } catch (_) { throw safeError('C20_FA_SOURCE_REACQUISITION_FAILED'); }
}

async function runCancellation(fixture, sentinel, engine, baselineCounts, evidence = null) {
  const controller = new AbortController();
  const result = await checkedCapture(fixture, sentinel, engine, 'cancel-during-source-staging', {
    abortAtPhase: 'staging-selective-dataset', abortController: controller, verifyStagedDataset: false
  });
  if (evidence) evidence.cancellation = result;
  assertExpectedFailure(result, 'OPERATION_ABORTED');
  if (!result.measurements.timing.sourceCutCallSettled || !await reacquireAfterCancellation(fixture)) {
    throw safeError('C20_FA_SOURCE_REACQUISITION_FAILED');
  }
  const counts = await snapshotCounts(fixture, engine);
  if (counts.app.length !== baselineCounts.app.length || counts.media.length !== baselineCounts.media.length) {
    throw safeError('C20_FA_SNAPSHOT_DELTA_INVALID');
  }
  return { ...result, sourceReacquiredAfterCancellation: true, priorPointSnapshotCountsUnchanged: true,
    appSnapshotCountBefore: baselineCounts.app.length, appSnapshotCountAfter: counts.app.length,
    mediaSnapshotCountBefore: baselineCounts.media.length, mediaSnapshotCountAfter: counts.media.length };
}

async function snapshotCounts(fixture, engine) {
  return { app: listSnapshotIds(fixture, engine, fixture.appRepoDir),
    media: listSnapshotIds(fixture, engine, fixture.mediaRepoDir) };
}

async function runLowScratchRefusal(fixture, sentinel, engine, baselineCounts, evidence = null) {
  const result = await checkedCapture(fixture, sentinel, engine, 'low-scratch-quota', {
    limits: { maxScratchBytes: 1 }, verifyStagedDataset: false
  });
  if (evidence) evidence.lowScratch = result;
  assertExpectedFailure(result, 'SCRATCH_LIMIT_EXCEEDED');
  const counts = await snapshotCounts(fixture, engine);
  if (counts.app.length !== baselineCounts.app.length || counts.media.length !== baselineCounts.media.length) {
    throw safeError('C20_FA_SNAPSHOT_DELTA_INVALID');
  }
  return { ...result, priorPointSnapshotCountsUnchanged: true,
    appSnapshotCountBefore: baselineCounts.app.length, appSnapshotCountAfter: counts.app.length,
    mediaSnapshotCountBefore: baselineCounts.media.length, mediaSnapshotCountAfter: counts.media.length };
}

async function runStorageFailure(fixture, sentinel, engine, point, baselineCounts, evidence = null) {
  const result = await checkedCapture(fixture, sentinel, engine, 'repository-write-failure-after-cut', {
    storageFailure: true, requireCompleteMeasurements: true
  });
  if (evidence) evidence.storageFailure = result;
  if (!['ERR_RESTIC_EXIT_NONZERO', 'ERR_RESTIC_REPO_LOCKED'].includes(result.errorCode) || result.pointReturned ||
      result.measurements.storageFaultApplied !== true || result.measurements.mediaRepositoryModeRestored !== true ||
      result.measurements.timing.sourceCutCallSettled !== true) throw safeError('C20_FA_STORAGE_FAULT_UNOBSERVED');
  const preserved = await preservedPointStatus(fixture, engine, point);
  const counts = await snapshotCounts(fixture, engine);
  const appDelta = counts.app.length - baselineCounts.app.length;
  const mediaDelta = counts.media.length - baselineCounts.media.length;
  if (appDelta !== 1 || mediaDelta !== 0) throw safeError('C20_FA_SNAPSHOT_DELTA_INVALID');
  return { ...result, priorPointPreserved: preserved, partialNativeSnapshot: true,
    completePointReturned: false, appSnapshotCountBefore: baselineCounts.app.length,
    appSnapshotCountAfter: counts.app.length, appSnapshotDelta: appDelta,
    mediaSnapshotCountBefore: baselineCounts.media.length, mediaSnapshotCountAfter: counts.media.length,
    mediaSnapshotDelta: mediaDelta, autoGcCommandsIssued: result.measurements.autoGcCommandsIssued };
}

async function runLargerCapture(fixture, engine, evidence = null) {
  if (evidence) evidence.largerWorkload = { workload: 'larger4096', fixtureWorkloadLabel: fixture.workload, capture: null };
  const sentinel = createForeignSentinel(fixture);
  const capture = await checkedCapture(fixture, sentinel, engine, 'larger4096-capture', {
    requireCompleteMeasurements: true
  });
  if (evidence) evidence.largerWorkload.capture = capture;
  assertPositive(capture);
  const result = { workload: 'larger4096', fixtureWorkloadLabel: fixture.workload, capture };
  if (evidence) evidence.largerWorkload = result;
  return result;
}

async function runBaselineFaultMatrix(fixture, engine, evidence = null) {
  const matrix = { workload: 'baseline32', fixtureWorkloadLabel: fixture.workload,
    liveWriterBusy: null, baselineCapture: null, cancellation: null, lowScratch: null,
    storageFailure: null, writerSettlementMs: null };
  if (evidence) evidence.baselineFaultMatrix = matrix;
  const sentinel = createForeignSentinel(fixture);
  matrix.fixtureWorkloadLabel = fixture.workload;
  const baseline = await createBaselinePoint(fixture, sentinel, engine, matrix);
  const point = baseline.point;
  const baselineCounts = await snapshotCounts(fixture, engine);
  if (baselineCounts.app.length !== 1 || baselineCounts.media.length !== 1) throw safeError('C20_FA_SNAPSHOT_DELTA_INVALID');
  const cancellation = await runCancellation(fixture, sentinel, engine, baselineCounts, matrix);
  matrix.cancellation = cancellation;
  const lowScratch = await runLowScratchRefusal(fixture, sentinel, engine, baselineCounts, matrix);
  matrix.lowScratch = lowScratch;
  const storageFailure = await runStorageFailure(fixture, sentinel, engine, point, baselineCounts, matrix);
  matrix.storageFailure = storageFailure;
  matrix.newWriterLaunchFence = { code: matrix.baselineCapture.measurements.timing.launchFenceCode,
    refusedDuringOwnedCut: baseline.capture.measurements.timing.launchFenceCode === 'SOURCE_LEASE_BUSY' };
  matrix.baselineNativeSnapshotCounts = { app: baselineCounts.app.length, media: baselineCounts.media.length };
  return matrix;
}

function aggregateAutoGcCommands(result) {
  const matrix = result?.baselineFaultMatrix || {};
  const larger = result?.largerWorkload || {};
  const cases = [matrix.liveWriterBusy, matrix.baselineCapture, matrix.cancellation,
    matrix.lowScratch, matrix.storageFailure, larger.capture];
  const observed = cases.filter(item => Number.isSafeInteger(item?.measurements?.autoGcCommandsIssued) &&
    item.measurements.autoGcCommandsIssued >= 0);
  const observedTotal = observed.length
    ? observed.reduce((total, item) => total + item.measurements.autoGcCommandsIssued, 0) : null;
  return Object.freeze({ total: observed.length === cases.length ? observedTotal : null,
    observedTotal, observedCount: observed.length, expectedCount: cases.length,
    complete: observed.length === cases.length });
}

async function runQualification(runRoot, engine, evidence = {}, workerInputs = {}) {
  validateRunRoot(runRoot, process.env.C20_FA_FIXTURE_ROOT);
  evidence.status = 'running';
  evidence.baselineFaultMatrix = null;
  evidence.largerWorkload = null;
  evidence.autoGcCommandsIssued = null;
  evidence.autoGcObserved = null;
  evidence.autoGcObservation = null;
  try {
    const baselineFixture = makeFixture(runRoot, 'baseline');
    const largerFixture = makeFixture(runRoot, 'larger');
    const preload = preloadMeasurementDependencies();
    workerInputs.preload = { moduleCount: preload.moduleCount, graphSha256: preload.sha256,
      nativeSqliteBinding: { label: preload.nativeSqliteBinding.label,
        relativePath: preload.nativeSqliteBinding.relativePath,
        sha256: preload.nativeSqliteBinding.sha256, sizeBytes: preload.nativeSqliteBinding.sizeBytes } };
    workerInputs.sourceGraphBefore = collectSourceGraph();
    if (workerInputs.sourceGraphBefore.sha256 !== preload.sha256) throw safeError('C20_FA_SOURCE_GRAPH_INVALID');
    workerInputs.measurementClosureFrozen = true;
    await runBaselineFaultMatrix(baselineFixture, engine, evidence);
    await runLargerCapture(largerFixture, engine, evidence);
    const autoGc = aggregateAutoGcCommands(evidence);
    evidence.autoGcCommandsIssued = autoGc.total;
    evidence.autoGcObserved = autoGc.observedTotal;
    evidence.autoGcObservation = autoGc;
    if (!autoGc.complete) throw safeError('C20_FA_MEASUREMENT_SCOPE_INCOMPLETE');
    if (autoGc.total !== 0) throw safeError('C20_FA_SNAPSHOT_DELTA_INVALID');
    evidence.status = 'complete';
    return evidence;
  } catch (error) {
    const autoGc = aggregateAutoGcCommands(evidence);
    evidence.autoGcCommandsIssued = autoGc.total;
    evidence.autoGcObserved = autoGc.observedTotal;
    evidence.autoGcObservation = autoGc;
    evidence.status = 'failed-or-incomplete';
    throw error;
  }
}

async function closeOwnedResources() {
  let settled = !fixtureAllocationUncertain;
  for (const child of Array.from(activeWriters).reverse()) {
    if (!await settleNamedWriter(child)) settled = false;
    else activeWriters.delete(child);
  }
  for (const fixture of activeFixtures.splice(0).reverse()) {
    try { if (await closeFaFixture(fixture) !== true) settled = false; }
    catch (_) { settled = false; }
  }
  return settled && activeWriters.size === 0;
}

function peakWorkerRssBytes() {
  try {
    const usage = process.resourceUsage();
    if (!usage || !Number.isFinite(usage.maxRSS) || usage.maxRSS <= 0) return null;
    return Math.round(usage.maxRSS * 1024);
  } catch (_) { return null; }
}

async function holdWriterMode() {
  const sessionPath = process.env.GAIA_CAPTURE_SESSION;
  const inheritedFd = Number(process.env.GAIA_SOURCE_LEASE_FD);
  let lease;
  try { lease = holdWriterSourceLease({ sessionPath, inheritedFd }); }
  catch (_) { throw safeError('C20_FA_WRITER_PROTOCOL_INVALID'); }
  const keepAlive = setInterval(() => {}, 1000);
  let released = false;
  let releaseWait;
  const releasedPromise = new Promise(resolve => { releaseWait = resolve; });
  const finish = () => {
    process.removeListener('SIGINT', finish);
    process.removeListener('SIGTERM', finish);
    clearInterval(keepAlive);
    if (!released) {
      released = true;
      try { lease.close(); } catch (_) { process.exitCode = 1; }
    }
    releaseWait();
  };
  process.once('SIGTERM', finish);
  process.once('SIGINT', finish);
  const readiness = {
    sigtermHandlers: process.listenerCount('SIGTERM'),
    sigintHandlers: process.listenerCount('SIGINT'),
    keepAliveReferenced: keepAlive.hasRef(),
    sharedLeaseHeld: !released && typeof lease.close === 'function'
  };
  if (readiness.sigtermHandlers < 1 || readiness.sigintHandlers < 1 ||
      !readiness.keepAliveReferenced || !readiness.sharedLeaseHeld) {
    finish();
    throw safeError('C20_FA_WRITER_PROTOCOL_INVALID');
  }
  process.stdout.write(`READY ${JSON.stringify(readiness)}\n`);
  await releasedPromise;
}

function emptyWorkerResult(code) {
  return { type: 'result', version: 1, ok: false, cleanupSettled: true,
    failureCode: safeFailureCode({ code }), result: { status: 'failed' },
    execution: emptyExecutionFlags(), engine: { before: null, after: null, stable: false },
    runtime: { before: safeRuntimeMetadata(), after: null, stable: false }, sourceGraph: safeSourceGraph() };
}

function safeRuntimeMetadata() {
  try { return runtimeMetadata({ nodePath: process.env.NODE_PATH }); }
  catch (_) { return { platform: process.platform, architecture: process.arch,
    nodeVersion: process.version, nodeModuleAbi: process.versions.modules, opensslVersion: process.versions.openssl,
    nodeExecutableSha256: null, nodeExecutableLabel: 'process.execPath (path omitted)', packageLockSha256: null,
    nodePathInputCount: null, nodePathInputsSha256: null, nativeSqliteBinding: null }; }
}

function safeSourceGraph() {
  try { return collectSourceGraph(); }
  catch (_) {
    const empty = [];
    return { schemaVersion: 1, complete: false, verifiedForExecution: false,
      entries: [], sha256: null, entryCount: 0, preMeasurementSha256: null,
      postMeasurementSha256: null, lazyInputs: empty, lazyInputCount: 0,
      lazyInputSha256: sha256(Buffer.from(JSON.stringify(empty))),
      moduleLoadHashingOverheadMs: null, moduleLoadBound: null, failureCode: 'C20_FA_SOURCE_GRAPH_INVALID' };
  }
}

function emptyExecutionFlags() {
  return { profileWorkerStarted: false, engineIdentityValidated: false,
    sourceGraphFrozenBeforeMeasurement: false, sourceGraphVerifiedAfterMeasurement: false,
    captureServiceCreated: false, captureInvocations: 0, captureReturns: 0,
    coherentSourceCutAttempts: 0, coherentSourceCutAcquired: false, realStageInvocations: 0,
    resticRepositoriesCreated: 0, resticCommandCount: 0, namedWriterLaunches: 0,
    namedWriterSettlements: 0, fixturesCreated: 0, preloadedDependencyCount: null,
    preloadedDependencyGraphSha256: null, nativeSqliteBinding: null };
}

function engineSummary(engine) {
  if (!engine) return null;
  return { pathLabel: engine.pathLabel, version: engine.version, sha256: engine.binarySha256,
    sizeBytes: engine.sizeBytes, mode: engine.mode };
}

function runtimeBindingMatches(before, after) {
  if (!before || !after) return false;
  return ['platform', 'architecture', 'nodeVersion', 'nodeModuleAbi', 'opensslVersion',
    'nodeExecutableSha256', 'packageLockSha256', 'nodePathInputCount', 'nodePathInputsSha256']
    .every(key => before[key] === after[key]) &&
    JSON.stringify(before.nativeSqliteBinding) === JSON.stringify(after.nativeSqliteBinding);
}

function engineBindingMatches(before, after) {
  if (!before || !after) return false;
  return before.binarySha256 === after.binarySha256 && before.version === after.version &&
    before.sizeBytes === after.sizeBytes && before.mode === after.mode;
}

async function runWorker() {
  const execution = emptyExecutionFlags();
  execution.profileWorkerStarted = true;
  const result = { status: 'preflight', baselineFaultMatrix: null, largerWorkload: null,
    autoGcCommandsIssued: null };
  let failureCode = null;
  let cleanupSettled = false;
  let engineBefore = null;
  let engineAfter = null;
  let runtimeBefore = null;
  let runtimeAfter = null;
  const workerInputs = {};
  let sourceGraph = null;
  activeExecution = execution;
  try {
    if (process.platform !== 'linux' || process.argv.length !== 2) throw safeError('C20_FA_LINUX_REQUIRED');
    const fixtureRoot = process.env.C20_FA_FIXTURE_ROOT;
    const runRoot = process.env.C20_FA_RUN_ROOT;
    validateRunRoot(runRoot, fixtureRoot);
    engineBefore = validateEngineDirectory(process.env.C20_FA_ENGINE_DIR);
    execution.engineIdentityValidated = true;
    runtimeBefore = runtimeMetadata({ nodePath: process.env.NODE_PATH });
    await runQualification(runRoot, engineBefore, result, workerInputs);
  } catch (error) {
    failureCode = safeFailureCode(error);
    if (result.status === 'preflight') result.status = 'failed-or-incomplete';
  } finally {
    cleanupSettled = await closeOwnedResources();
    const graphBefore = workerInputs.sourceGraphBefore || null;
    let graphAfter = null;
    if (graphBefore) {
      try { graphAfter = collectSourceGraph(); }
      catch (_) { failureCode = failureCode || 'C20_FA_SOURCE_GRAPH_INVALID'; }
      sourceGraph = verifySourceGraphClosure(graphBefore, graphAfter);
      execution.sourceGraphFrozenBeforeMeasurement = workerInputs.measurementClosureFrozen === true;
      execution.sourceGraphVerifiedAfterMeasurement = sourceGraph.verifiedForExecution === true;
      if (!execution.sourceGraphVerifiedAfterMeasurement) failureCode = failureCode || 'C20_FA_SOURCE_GRAPH_INVALID';
      execution.preloadedDependencyCount = workerInputs.preload?.moduleCount ?? null;
      execution.preloadedDependencyGraphSha256 = workerInputs.preload?.graphSha256 ?? null;
      execution.nativeSqliteBinding = workerInputs.preload?.nativeSqliteBinding ?? null;
    } else {
      sourceGraph = safeSourceGraph();
      execution.sourceGraphFrozenBeforeMeasurement = false;
      execution.sourceGraphVerifiedAfterMeasurement = false;
      failureCode = failureCode || 'C20_FA_SOURCE_GRAPH_INVALID';
    }
    if (runtimeBefore) {
      try { runtimeAfter = runtimeMetadata({ nodePath: process.env.NODE_PATH }); }
      catch (_) { failureCode = failureCode || 'C20_FA_SOURCE_GRAPH_INVALID'; }
      if (!runtimeBindingMatches(runtimeBefore, runtimeAfter)) failureCode = failureCode || 'C20_FA_RUNTIME_INPUT_CHANGED';
    }
    if (engineBefore) {
      try { engineAfter = validateEngineDirectory(process.env.C20_FA_ENGINE_DIR); }
      catch (_) { failureCode = failureCode || 'C20_FA_ENGINE_IDENTITY_CHANGED'; }
      if (!engineBindingMatches(engineBefore, engineAfter)) failureCode = failureCode || 'C20_FA_ENGINE_IDENTITY_CHANGED';
    }
    activeExecution = null;
  }

  if (!cleanupSettled) failureCode = failureCode || 'C20_FA_FIXTURE_CLOSE_FAILED';
  const workerPeakRssBytes = peakWorkerRssBytes();
  if (workerPeakRssBytes === null) failureCode = failureCode || 'C20_FA_MEASUREMENT_SCOPE_INCOMPLETE';
  result.workerPeakRssBytes = workerPeakRssBytes;
  result.workerPeakRssScope = 'Node worker process lifetime high-water only; excludes Restic and descendants';
  result.execution = execution;
  if (failureCode) result.status = result.status === 'complete' ? 'post-execution-failure' : 'failed-or-incomplete';
  const runtime = { before: runtimeBefore || safeRuntimeMetadata(), after: runtimeAfter,
    stable: runtimeBindingMatches(runtimeBefore, runtimeAfter) };
  const engine = { before: engineSummary(engineBefore), after: engineSummary(engineAfter),
    stable: engineBindingMatches(engineBefore, engineAfter) };
  const frame = {
    type: 'result', version: 1, ok: !failureCode && result.status === 'complete', cleanupSettled,
    failureCode: failureCode || null, result, execution, engine, runtime, sourceGraph
  };
  process.stdout.write(`${JSON.stringify(frame)}\n`);
  process.exitCode = frame.ok ? 0 : 1;
}

async function main() {
  if (process.argv[2] === '--hold-source-writer') return holdWriterMode();
  if (process.argv[2] === '--writer-probe' && process.argv.length === 3) return undefined;
  return runWorker();
}

if (require.main === module) {
  main().catch(error => {
    const frame = emptyWorkerResult(safeFailureCode(error));
    process.stdout.write(`${JSON.stringify(frame)}\n`);
    process.exitCode = 1;
  });
}

module.exports = Object.freeze({ WORKER_PATH, stableValue, sourceDigest, fileDigest, createForeignSentinel,
  pointSummary, captureOnceWithWorkerState, checkedCapture, waitWriterReady,
  settleNamedWriter, launchLiveWriter, refuseNamedLaunch, makeFixture, assertExpectedFailure,
  listSnapshotIds, preservedPointStatus, runCancellation, runLowScratchRefusal, runStorageFailure,
  runBaselineFaultMatrix, runLargerCapture, runQualification, aggregateAutoGcCommands, closeOwnedResources,
  peakWorkerRssBytes, main });
