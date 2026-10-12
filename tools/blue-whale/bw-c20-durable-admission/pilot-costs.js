'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const {
  assertMatchedSeeds,
  prepareCostSeedData,
  createBareCostFixture,
  createCoupledCostFixture
} = require('./pilot-cost-fixtures');
const { captureSourceProvenance } = require('./qualification-source-provenance');
const { canonicalJson, sha256Hex } = require('./contracts');
const { deepCloneAndFreeze } = require('./pilot-component-cut');
const {
  runTracedCostWorker,
  deriveCostRoles,
  TRACE_MODE_CLASSIC,
  captureCostCalibration,
  assertCalibrationProvenance
} = require('./pilot-cost-trace');
const {
  CANONICAL_REPO_ROOT,
  assertNoStaleWorkerEvidence,
  captureGitIdentity
} = require('./pilot-cost-guards');

const DEFAULT_SCALES = Object.freeze([128, 512, 2048]);
const DEFAULT_PROCESS_CONDITIONS = Object.freeze(['fresh', 'reused']);
const MAX_SCALE = 2048;
const NATIVE_WORKER_RESULTS = new WeakMap();

function sealWorkerResult(result, provenance) {
  const sealed = deepCloneAndFreeze(result);
  NATIVE_WORKER_RESULTS.set(sealed, deepCloneAndFreeze({ ...provenance,
    snapshotDigest: sha256Hex(canonicalJson(sealed)) }));
  return sealed;
}

function allocateEvidenceDirectory(directory, label) {
  const { privateDirectory } = require('./pilot-file-security');
  const root = privateDirectory(directory, true);
  if (fs.readdirSync(root).length !== 0) throw new Error(`STALE_EVIDENCE_REJECTED: ${label} must be empty`);
  return root;
}

function buildDispatchProvenance({ config, outputRoot, traceMode, pid }) {
  return Object.freeze({
    kind: config.kind,
    variant: config.variant,
    window: config.window || 'all',
    deltaStep: config.deltaStep || 1,
    warmupStep: config.warmupStep || 1,
    scale: config.scale,
    condition: config.condition,
    terrariumId: config.terrariumId,
    traceMode: traceMode || 'untraced',
    fixtureRoot: config.fixtureRoot ? path.resolve(config.fixtureRoot) : null,
    outputRoot: path.resolve(outputRoot),
    pid
  });
}

function assertWorkerResultMatchesConfig(result, config) {
  const mismatch = result.kind !== config.kind || result.variant !== config.variant ||
    result.scale !== config.scale || result.window !== (config.window || 'all') ||
    result.deltaStep !== (config.deltaStep || 1) || result.condition !== config.condition ||
    result.terrariumId !== config.terrariumId ||
    !Number.isSafeInteger(result.pid) || result.pid <= 0 || result.status !== 'COMPLETE';
  if (mismatch) {
    throw new Error('Native cost worker output does not match the dispatched configuration');
  }
}

// First-party spawn retains native WeakMap identity. The optional classic trace
// path runs the same worker under the shared outer tracer; it never routes
// through an arbitrary injected callback that could mint a fake positive.
async function spawnChildWorker({ config, outputRoot, traceMode = null, calibration = null, runId = null, cellId = null } = {}) {
  const workerScript = path.resolve(__dirname, 'pilot-cost-worker.js');
  assertNoStaleWorkerEvidence(outputRoot, 'worker outputRoot');
  allocateEvidenceDirectory(outputRoot, 'worker outputRoot');
  const configPath = path.join(outputRoot, 'worker-config.json');
  const effectiveConfig = { ...config, traceMode: traceMode || 'untraced' };
  fs.writeFileSync(configPath, JSON.stringify(effectiveConfig, null, 2), { mode: 0o600, flag: 'wx' });

  if (traceMode === TRACE_MODE_CLASSIC) {
    const traced = await runTracedCostWorker({
      config,
      outputRoot,
      configPath,
      workerScript,
      codeRoot: CANONICAL_REPO_ROOT,
      calibration,
      runId,
      cellId
    });
    const result = traced.workerOutput;
    assertWorkerResultMatchesConfig(result, config);
    result.traceMeasurement = Object.freeze({
      measurementStatus: traced.measurement.measurementStatus,
      normalizedTraceStatus: traced.measurement.normalizedTraceStatus,
      partitionStatus: traced.measurement.partitionStatus,
      analyzerSourceDigest: traced.measurement.analyzerSourceDigest
    });
    return sealWorkerResult(result, {
      ...buildDispatchProvenance({ config, outputRoot, traceMode, pid: result.pid }),
      traced: true,
      measurementStatus: traced.measurement.measurementStatus,
      artifacts: traced.measurement.artifacts,
      analyzerSourceDigest: traced.measurement.analyzerSourceDigest,
      calibration: traced.measurement.calibration,
      measurementEnvelope: traced.measurement,
      processEnvelope: { pid: result.pid, scope: 'Whole spawned worker; non-additive across windows', metrics: traced.timeMetrics },
      configDigest: sha256Hex(fs.readFileSync(configPath)),
      roles: deriveCostRoles(result.fixtureDetails, { outputRoot })
    });
  }

  execFileSync(process.execPath, [workerScript, configPath, outputRoot], {
    encoding: 'utf8',
    timeout: 60000,
    env: { ...process.env, NODE_ENV: 'test' }
  });

  const outputPath = path.join(outputRoot, 'worker-output.json');
  if (!fs.existsSync(outputPath)) {
    throw new Error(`Worker output file missing at ${outputPath}`);
  }
  const result = JSON.parse(fs.readFileSync(outputPath, 'utf8'));
  assertWorkerResultMatchesConfig(result, config);
  return sealWorkerResult(result, {
    ...buildDispatchProvenance({ config, outputRoot, traceMode, pid: result.pid }),
    traced: false,
    configDigest: sha256Hex(fs.readFileSync(configPath)),
    outputDigest: sha256Hex(fs.readFileSync(outputPath))
  });
}

// Numeric syscall bytes are only exposed when the phase AND the overall spawned trace
// are COMPLETE. Logical/CPU counters are preserved independently. A trace that ran but
// did not complete is INCOMPLETE; only an absent trace is NOT_MEASURED.
function resolveSyscallStatus(workerResult, writePhase) {
  const phaseStatus = writePhase?.syscall?.status || 'NOT_MEASURED';
  const traceAttempted = workerResult.traceMode === TRACE_MODE_CLASSIC ||
    (writePhase?.syscall && phaseStatus !== 'NOT_MEASURED');
  if (!traceAttempted) return 'NOT_MEASURED';
  const overallStatus = NATIVE_WORKER_RESULTS.get(workerResult)?.measurementStatus || null;
  return (phaseStatus === 'COMPLETE' && overallStatus === 'COMPLETE') ? 'COMPLETE' : 'INCOMPLETE';
}

function extractVariantMetrics(workerResult, targetWritePhase) {
  const phases = workerResult.phases || {};
  const phaseList = Array.isArray(phases) ? phases : Object.values(phases);

  const writePhase = phaseList.find(p => p.phase === targetWritePhase);
  const startupPhase = phaseList.find(p => p.phase === 'startup-openhealth');
  const witnessPhase = phaseList.find(p => p.phase === 'witness-read');
  const idlePhase = phaseList.find(p => p.phase === 'idle-window');

  const syscallStatus = resolveSyscallStatus(workerResult, writePhase);
  const syscallComplete = syscallStatus === 'COMPLETE';
  const syscallNum = value => (syscallComplete && Number.isFinite(value) ? value : null);

  const writeMetrics = {
    wallDurationMs: writePhase?.durationMs ?? null,
    userCpuMs: writePhase?.cpu?.userMs ?? null,
    systemCpuMs: writePhase?.cpu?.systemMs ?? null,
    rootCpuMs: (Number.isFinite(writePhase?.cpu?.userMs) && Number.isFinite(writePhase?.cpu?.systemMs))
      ? writePhase.cpu.userMs + writePhase.cpu.systemMs
      : null,
    logicalBytes: writePhase?.logical?.bytes ?? null,
    logicalHashedBytes: writePhase?.logical?.hashedBytes ?? null,
    syscallSourceReadsBytes: syscallNum(writePhase?.syscall?.sourceReadsBytes),
    syscallWitnessReadsBytes: syscallNum(writePhase?.syscall?.witnessReadsBytes),
    syscallSourceWritesBytes: syscallNum(writePhase?.syscall?.buckets?.source?.writeBytes),
    syscallWitnessWritesBytes: syscallNum(writePhase?.syscall?.buckets?.witness?.writeBytes),
    syscallSharedAuthorityDbReadsBytes: syscallNum(writePhase?.syscall?.sharedAuthorityDbReadsBytes),
    syscallSharedAuthorityDbWritesBytes: syscallNum(writePhase?.syscall?.buckets?.sharedAuthorityDb?.writeBytes),
    syscallStagingWritesBytes: syscallNum(writePhase?.syscall?.stagingWritesBytes),
    syscallStatus
  };

  return {
    variant: workerResult.variant,
    pid: workerResult.pid,
    cumulativeMaxRssKb: typeof workerResult.resourceUsage?.maxRSS === 'number'
      ? workerResult.resourceUsage.maxRSS
      : 'NOT_MEASURED',
    writeWindow: writeMetrics,
    startupHealth: {
      durationMs: startupPhase?.durationMs ?? null,
      rootCpuMs: (Number.isFinite(startupPhase?.cpu?.userMs) && Number.isFinite(startupPhase?.cpu?.systemMs))
        ? startupPhase.cpu.userMs + startupPhase.cpu.systemMs
        : null
    },
    witnessRead: witnessPhase ? {
      durationMs: witnessPhase.durationMs,
      logicalBytes: witnessPhase.logical?.bytes ?? null
    } : null,
    idleWindow: {
      durationMs: idlePhase?.durationMs ?? null,
      logicalBytes: idlePhase?.logical?.bytes ?? null
    },
    records: workerResult.records || null
  };
}

function computeSignedDelta(bareMetrics, coupledMetrics) {
  const b = bareMetrics.writeWindow;
  const c = coupledMetrics.writeWindow;

  const observed = value => Number.isFinite(value) && value >= 0;
  const signed = (cv, bv) => (observed(cv) && observed(bv) ? cv - bv : null);
  const signedIo = (cv, bv) => b.syscallStatus === 'COMPLETE' && c.syscallStatus === 'COMPLETE' ? signed(cv, bv) : null;

  return {
    wallDurationMs: signed(c.wallDurationMs, b.wallDurationMs),
    rootCpuMs: signed(c.rootCpuMs, b.rootCpuMs),
    userCpuMs: signed(c.userCpuMs, b.userCpuMs),
    systemCpuMs: signed(c.systemCpuMs, b.systemCpuMs),
    logicalBytes: signed(c.logicalBytes, b.logicalBytes),
    logicalHashedBytes: signed(c.logicalHashedBytes, b.logicalHashedBytes),
    // Syscall role bytes stay NULL unless both sides are completed, numeric, finite observed values.
    sourceReadsBytes: signedIo(c.syscallSourceReadsBytes, b.syscallSourceReadsBytes),
    sourceWritesBytes: signedIo(c.syscallSourceWritesBytes, b.syscallSourceWritesBytes),
    witnessReadsBytes: signedIo(c.syscallWitnessReadsBytes, b.syscallWitnessReadsBytes),
    witnessWritesBytes: signedIo(c.syscallWitnessWritesBytes, b.syscallWitnessWritesBytes),
    sharedAuthorityDbReadsBytes: signedIo(c.syscallSharedAuthorityDbReadsBytes, b.syscallSharedAuthorityDbReadsBytes),
    sharedAuthorityDbWritesBytes: signedIo(c.syscallSharedAuthorityDbWritesBytes, b.syscallSharedAuthorityDbWritesBytes),
    stagingWritesBytes: signedIo(c.syscallStagingWritesBytes, b.syscallStagingWritesBytes),
    clamped: false,
    memoryObservation: {
      bareCumulativeMaxRssKb: bareMetrics.cumulativeMaxRssKb,
      coupledCumulativeMaxRssKb: coupledMetrics.cumulativeMaxRssKb,
      note: 'Cumulative maxRSS reported per Linux kernel rusage contract; no allocation subtraction or artificial delta'
    }
  };
}

function isQualifyingWorker(result, { traceMode }) {
  const prov = NATIVE_WORKER_RESULTS.get(result);
  if (!prov) return false;
  if (prov.snapshotDigest !== sha256Hex(canonicalJson(result))) return false;
  const fields = ['kind', 'variant', 'scale', 'window', 'deltaStep', 'condition', 'terrariumId', 'pid'];
  if (fields.some(field => prov[field] !== result[field])) return false;
  if (prov.traceMode !== (traceMode || 'untraced')) return false;
  if (traceMode === TRACE_MODE_CLASSIC && prov.measurementStatus !== 'COMPLETE') return false;
  return true;
}

function workerConfig({ variant, scale, condition, window, outDir, fixtureRoot, terrariumId, warmup = false }) {
  return {
    kind: 'pilot-component-cost',
    variant,
    scale,
    condition,
    processCondition: condition,
    window,
    warmup,
    warmupStep: 1,
    deltaStep: 2,
    scratchDir: outDir,
    fixtureRoot,
    terrariumId
  };
}

async function runFreshStream({ variant, cellRoot, fixtureRoot, scale, terrariumId, runWorkerFn, dependencies, traceMode, calibration, runId, cellId }) {
  const streamRoot = path.join(cellRoot, 'workers', variant);
  allocateEvidenceDirectory(streamRoot, 'streamRoot');
  const pass = opts => runWorkerFn({ ...opts, traceMode, calibration, runId, cellId });

  const warmupOutDir = path.join(streamRoot, 'fresh-warmup');
  const warmupResult = await pass({
    config: workerConfig({ variant, scale, condition: 'fresh', window: 'warmup', outDir: warmupOutDir, fixtureRoot, terrariumId }),
    outputRoot: warmupOutDir,
    dependencies
  });

  const deltaOutDir = path.join(streamRoot, 'fresh-delta');
  const deltaResult = await pass({
    config: workerConfig({ variant, scale, condition: 'fresh', window: 'delta', outDir: deltaOutDir, fixtureRoot, terrariumId }),
    outputRoot: deltaOutDir,
    dependencies
  });

  const idleOutDir = path.join(streamRoot, 'fresh-idle');
  const idleResult = await pass({
    config: workerConfig({ variant, scale, condition: 'fresh', window: 'idle', outDir: idleOutDir, fixtureRoot, terrariumId }),
    outputRoot: idleOutDir,
    dependencies
  });

  const pids = [warmupResult.pid, deltaResult.pid, idleResult.pid];
  const distinct = pids.every(p => Number.isSafeInteger(p) && p > 0) && new Set(pids).size === 3;
  if (!distinct && !dependencies.mock) {
    throw new Error(`Fresh process condition invariant violated: warmup/delta/idle PIDs ${pids.join(',')} are not distinct`);
  }

  return {
    lifecycle: { condition: 'fresh', warmupPid: warmupResult.pid, deltaPid: deltaResult.pid, idlePid: idleResult.pid, distinctPids: distinct },
    warmupResult,
    writeResult: deltaResult,
    idleResult
  };
}

async function runReusedStream({ variant, cellRoot, fixtureRoot, scale, terrariumId, runWorkerFn, dependencies, traceMode, calibration, runId, cellId }) {
  const streamRoot = path.join(cellRoot, 'workers', variant);
  allocateEvidenceDirectory(streamRoot, 'streamRoot');
  const reusedOutDir = path.join(streamRoot, 'reused');
  const bothResult = await runWorkerFn({
    config: workerConfig({ variant, scale, condition: 'reused', window: 'both', outDir: reusedOutDir, fixtureRoot, terrariumId, warmup: true }),
    outputRoot: reusedOutDir,
    dependencies,
    traceMode,
    calibration,
    runId,
    cellId
  });
  const pid = bothResult.pid;
  return {
    lifecycle: { condition: 'reused', warmupPid: pid, deltaPid: pid, idlePid: pid, samePid: true },
    warmupResult: bothResult,
    writeResult: bothResult,
    idleResult: bothResult
  };
}

async function executeVariantStream(options) {
  if (options.condition === 'fresh') return runFreshStream(options);
  if (options.condition === 'reused') return runReusedStream(options);
  throw new TypeError('Explicit fresh or reused process condition required');
}

function prepareCellFixtures({ cellRoot, scale, terrariumId, dependencies }) {
  if (dependencies.mockFixtures) {
    return {
      bareFixtureRoot: path.join(cellRoot, 'bare'),
      coupledFixtureRoot: path.join(cellRoot, 'coupled'),
      publicSeedDigest: dependencies.mockSeedDigest || '0'.repeat(64)
    };
  }
  const seedData = prepareCostSeedData({ scratchRoot: cellRoot, scale, terrariumId });
  const bareFixtureRoot = path.join(cellRoot, 'bare');
  const coupledFixtureRoot = path.join(cellRoot, 'coupled');
  const bareProbe = createBareCostFixture({ scratchRoot: bareFixtureRoot, scale, terrariumId, openExisting: true });
  const coupledProbe = createCoupledCostFixture({ scratchRoot: coupledFixtureRoot, scale, terrariumId, epoch: seedData.epoch, openExisting: true });
  assertMatchedSeeds(bareProbe, coupledProbe);
  const publicSeedDigest = bareProbe.publicSeedDigest;
  bareProbe.close();
  coupledProbe.close();
  return { bareFixtureRoot, coupledFixtureRoot, publicSeedDigest };
}

async function resolveCellCalibration({ runInstrumentedWorker, traceMode, dependencies, calibration, cellRoot, runId, cellId }) {
  if (runInstrumentedWorker || traceMode !== TRACE_MODE_CLASSIC || dependencies.mock) return null;
  if (calibration) {
    assertCalibrationProvenance(calibration, { runId, cellId });
    return calibration;
  }
  return captureCostCalibration({ scratchRoot: cellRoot, runId, cellId });
}

function buildCellEvidence({ bareStream, coupledStream, condition, publicSeedDigest, traceMode }) {
  const bareAfter = bareStream.writeResult.stateEvidence?.after;
  const coupledAfter = coupledStream.writeResult.stateEvidence?.after;
  const beforeWrite = stream => condition === 'fresh' ? stream.writeResult.stateEvidence?.originalSeed
    : stream.writeResult.stateEvidence?.postWarmup;
  const stateMatches = bareStream.warmupResult?.stateEvidence?.beforeWarmup === publicSeedDigest &&
    coupledStream.warmupResult?.stateEvidence?.beforeWarmup === publicSeedDigest &&
    bareStream.warmupResult?.stateEvidence?.postWarmup === beforeWrite(bareStream) &&
    coupledStream.warmupResult?.stateEvidence?.postWarmup === beforeWrite(coupledStream) &&
    beforeWrite(bareStream) === beforeWrite(coupledStream) &&
    bareAfter === coupledAfter &&
    bareStream.writeResult.stateEvidence?.workloadDigest === coupledStream.writeResult.stateEvidence?.workloadDigest;
  const continuity = [bareStream, coupledStream].every(s => s.idleResult.stateEvidence?.idleUnchanged === true &&
    s.idleResult.stateEvidence?.idleBefore === s.writeResult.stateEvidence?.poststate &&
    s.idleResult.stateEvidence?.idleAfter === s.idleResult.stateEvidence?.idleBefore);
  return { stateMatches, continuity, traceMode };
}

function buildTraceArtifacts(stream) {
  const evidence = result => {
    const prov = getNativeWorkerProvenance(result);
    return { pid: result.pid, status: prov ? 'REGISTERED' : 'UNREGISTERED',
      measurement: prov?.measurementEnvelope ?? null, process: prov?.processEnvelope ?? null,
      sharedEnvelopeId: prov?.configDigest ?? null };
  };
  return { warmup: evidence(stream.warmupResult), write: evidence(stream.writeResult), idle: evidence(stream.idleResult),
    reusedProcessEnvelopesNonAdditive: stream.lifecycle.condition === 'reused' };
}

async function executePairedCell({
  scale,
  condition,
  scratchRoot,
  terrariumId = 'forest-1',
  runInstrumentedWorker = null,
  dependencies = {},
  traceMode = null,
  calibration = null,
  runId = null
}) {
  const cellId = `${scale}-${condition}`;
  const cellRoot = path.join(scratchRoot, 'cells', cellId);
  allocateEvidenceDirectory(cellRoot, 'cellRoot');

  const setupStartHr = process.hrtime.bigint();
  const setupStartCpu = process.cpuUsage();
  const { bareFixtureRoot, coupledFixtureRoot, publicSeedDigest } = prepareCellFixtures({ cellRoot, scale, terrariumId, dependencies });
  const setupCpu = process.cpuUsage(setupStartCpu);
  const parentSetup = {
    wallMs: Number(process.hrtime.bigint() - setupStartHr) / 1e6,
    userCpuMs: setupCpu.user / 1000,
    systemCpuMs: setupCpu.system / 1000,
    logical: { seedAndFixturePreparation: true, includesFullSourceOracleDigest: true },
    syscall: 'UNKNOWN',
    note: 'Parent-side seed/setup construction and source oracle are LOGICAL counters; parent is not root-traced so syscall bytes are UNKNOWN, never zero'
  };

  const cellCalibration = await resolveCellCalibration({ runInstrumentedWorker, traceMode, dependencies, calibration, cellRoot, runId, cellId });

  const runWorkerFn = runInstrumentedWorker
    ? (opts) => runInstrumentedWorker({ config: opts.config, scratchRoot: opts.outputRoot, dependencies: opts.dependencies })
    : (opts) => spawnChildWorker({
      config: opts.config,
      outputRoot: opts.outputRoot,
      traceMode: opts.traceMode,
      calibration: cellCalibration,
      runId,
      cellId
    });

  const streamOpts = { cellRoot, scale, condition, terrariumId, runWorkerFn, dependencies, traceMode, calibration: cellCalibration, runId, cellId };
  const bareStream = await executeVariantStream({ ...streamOpts, variant: 'bare', fixtureRoot: bareFixtureRoot });
  const coupledStream = await executeVariantStream({ ...streamOpts, variant: 'coupled', fixtureRoot: coupledFixtureRoot });

  const bareMetrics = extractVariantMetrics(bareStream.writeResult, 'bare_native_write');
  const coupledMetrics = extractVariantMetrics(coupledStream.writeResult, 'coupled_native_write');
  for (const [metrics, stream] of [[bareMetrics, bareStream], [coupledMetrics, coupledStream]]) {
    metrics.idleWindow = { ...extractVariantMetrics(stream.idleResult, 'idle-window').writeWindow, pid: stream.idleResult.pid };
    metrics.warmupWindow = { ...extractVariantMetrics(stream.warmupResult, 'warmup-native-write').writeWindow, pid: stream.warmupResult.pid };
  }
  const signedDelta = computeSignedDelta(bareMetrics, coupledMetrics);
  const { stateMatches, continuity } = buildCellEvidence({ bareStream, coupledStream, condition, publicSeedDigest, traceMode });

  const results = [bareStream.warmupResult, bareStream.writeResult, bareStream.idleResult,
    coupledStream.warmupResult, coupledStream.writeResult, coupledStream.idleResult];
  const registered = results.every(result => isQualifyingWorker(result, { traceMode }));
  const isQualifying = Boolean(
    !runInstrumentedWorker && !dependencies.mock && !dependencies.mockFixtures && stateMatches && continuity &&
    registered && publicSeedDigest &&
    bareMetrics.writeWindow.wallDurationMs !== null && coupledMetrics.writeWindow.wallDurationMs !== null
  );
  if (!isQualifying) {
    for (const field of ['sourceReadsBytes', 'sourceWritesBytes', 'witnessReadsBytes', 'witnessWritesBytes',
      'sharedAuthorityDbReadsBytes', 'sharedAuthorityDbWritesBytes', 'stagingWritesBytes']) signedDelta[field] = null;
  }

  const ioQualification = (bareMetrics.writeWindow.syscallStatus === 'COMPLETE' &&
    coupledMetrics.writeWindow.syscallStatus === 'COMPLETE' && isQualifying) ? 'CLASSIC_TRACED_COMPLETE'
    : traceMode === TRACE_MODE_CLASSIC ? 'INCOMPLETE' : 'NOT_MEASURED';

  return {
    cellId,
    scale,
    processCondition: condition,
    status: isQualifying ? 'OBSERVED_MATCHED_WRITE_PAIR' : 'NONQUALIFYING',
    ioQualification,
    traceMode: traceMode || 'untraced',
    publicSeedDigest,
    parentSetup,
    writerWorkflow: {
      toolSideWorkloadPreparation: true,
      maxSequenceAdvancePerDelta: 32,
      acknowledgementScanSeparate: false,
      acknowledgementScanIncludedInNativeWrite: true,
      measuredWriteIsSecondDelta: true,
      warmupChargedSeparately: true,
      note: 'Native ingest includes its ACK-history scan; writer-window costs include that scan. Setup and warm-up are separately disclosed.'
    },
    lifecycleEvidence: { bare: bareStream.lifecycle, coupled: coupledStream.lifecycle },
    traceArtifacts: { bare: buildTraceArtifacts(bareStream), coupled: buildTraceArtifacts(coupledStream) },
    bare: bareMetrics,
    coupled: coupledMetrics,
    signedDelta
  };
}

function validateGrid({ scales, processConditions }) {
  if (!Array.isArray(scales) || scales.length === 0) throw new TypeError('scales must be a non-empty array');
  if (new Set(scales).size !== scales.length) throw new TypeError('scales must be unique');
  for (const scale of scales) {
    if (!Number.isSafeInteger(scale) || scale <= 0 || scale > MAX_SCALE) {
      throw new TypeError(`Scale must be a positive integer <= ${MAX_SCALE}, got ${scale}`);
    }
  }
  if (!Array.isArray(processConditions) || processConditions.length === 0) throw new TypeError('processConditions must be a non-empty array');
  if (new Set(processConditions).size !== processConditions.length) throw new TypeError('processConditions must be unique');
  for (const condition of processConditions) {
    if (!['fresh', 'reused'].includes(condition)) throw new TypeError(`Invalid processCondition: ${condition}`);
  }
}

async function runPairedPilotCosts({
  scratchRoot,
  scales = DEFAULT_SCALES,
  processConditions = DEFAULT_PROCESS_CONDITIONS,
  terrariumId = 'forest-1',
  runInstrumentedWorker = null,
  dependencies = {},
  traceMode = null
} = {}) {
  if (!scratchRoot || typeof scratchRoot !== 'string') {
    throw new TypeError('scratchRoot non-empty string path is required');
  }
  validateGrid({ scales, processConditions });

  const resolvedScratch = path.resolve(scratchRoot);
  allocateEvidenceDirectory(resolvedScratch, 'scratchRoot');

  // Canonical repository-root HEAD is required. A missing pre-HEAD fails closed, and a
  // missing post-HEAD rejects rather than falling back to a pre-run value.
  const preIdentity = captureGitIdentity();
  const preProvenance = captureSourceProvenance();
  const preProvFile = path.join(resolvedScratch, '.pre-run-provenance.json');
  fs.writeFileSync(preProvFile, JSON.stringify(preProvenance, null, 2) + '\n', { mode: 0o600, flag: 'wx' });

  const runId = `run-${preIdentity.commit.slice(0, 12)}-${Date.now()}`;
  const cells = [];
  for (const scale of scales) {
    for (const condition of processConditions) {
      cells.push(await executePairedCell({
        scale,
        condition,
        scratchRoot: resolvedScratch,
        terrariumId,
        runInstrumentedWorker,
        dependencies,
        traceMode,
        runId
      }));
    }
  }

  const postProvenance = captureSourceProvenance();
  const postIdentity = captureGitIdentity();
  fs.writeFileSync(path.join(resolvedScratch, '.post-run-provenance.json'), JSON.stringify(postProvenance, null, 2) + '\n', { mode: 0o600, flag: 'wx' });

  // Source drift ALWAYS fails curation, including mock-flag runs.
  const codeUnchanged = preProvenance.sourceDigest === postProvenance.sourceDigest && preIdentity.commit === postIdentity.commit;
  if (!codeUnchanged) {
    throw new Error('PROVENANCE_DRIFT_DETECTED: Source code modified during frozen cost run');
  }

  const receipt = {
    kind: 'bw-c20-pilot-paired-cost-receipt',
    version: 1,
    generatedAt: new Date().toISOString(),
    runId,
    scales,
    processConditions,
    cellsCount: cells.length,
    cells,
    sourceProvenance: {
      head: preIdentity,
      postHead: postIdentity,
      sourceDigest: postProvenance.sourceDigest,
      algorithm: postProvenance.algorithm,
      fileCount: postProvenance.fileCount,
      codeUnchanged,
      authoritativeIdentity: preIdentity.dirty ? 'CODE_TREE_DIGEST' : 'HEAD_AND_CODE_TREE'
    },
    candidateEngines: {
      restic: { retained: true, performanceRanking: 'NOT_RANKED' },
      borg: { retained: true, performanceRanking: 'NOT_RANKED' }
    },
    limitations: {
      defaultRuntimeIo: 'NOT_MEASURED',
      physicalSourceIo: 'NOT_MEASURED',
      namespaceChildCPURSS: 'NOT_MEASURED',
      wholeWorkflow: 'INCOMPLETE',
      hardwareIsolatedPages: 'NOT_MEASURED',
      nodeExecutionMeterLimitation: 'JS_ONLY_NOT_SQLITE_HMAC_COMPLETE',
      childCpuRss: 'NOT_MEASURED',
      engineExecSubtrees: 'EXCLUDED',
      sourcePhysicalIo: 'EXCLUDED',
      parentSetupSyscall: 'UNKNOWN'
    },
    summary: {
      totalCells: cells.length,
      qualifyingCells: 0,
      observedMatchedWritePairs: cells.filter(c => c.status === 'OBSERVED_MATCHED_WRITE_PAIR').length,
      qualificationScope: 'Local matched write-window observations only; syscall I/O is not qualified by this receipt',
      scalesEvaluated: scales,
      processConditionsEvaluated: processConditions
    }
  };

  const receiptPath = path.join(resolvedScratch, 'paired-cost-receipt.json');
  fs.writeFileSync(receiptPath, JSON.stringify(receipt, null, 2) + '\n', { mode: 0o600, flag: 'wx' });

  return receipt;
}

function getNativeWorkerProvenance(result) {
  return NATIVE_WORKER_RESULTS.get(result) || null;
}

module.exports = {
  DEFAULT_SCALES,
  DEFAULT_PROCESS_CONDITIONS,
  MAX_SCALE,
  spawnChildWorker,
  extractVariantMetrics,
  computeSignedDelta,
  executeVariantStream,
  executePairedCell,
  validateGrid,
  runPairedPilotCosts,
  getNativeWorkerProvenance
};
