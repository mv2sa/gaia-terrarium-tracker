'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  calibrateStraceProbe,
  assertFreshCalibration
} = require('./qualification-meter');
const { runQualificationProcess } = require('./qualification-instrumented');
const { analyzeTraceFile } = require('./qualification-trace-stream');
const { bindAnalysisToOutput } = require('./qualification-analysis-result');
const { assertTracedExecSucceeded } = require('./pilot-cost-guards');
const { privateDirectory, privateFile } = require('./pilot-file-security');

const DEFAULT_TIMEOUT_MS = 60000;
const TRACE_MODE_CLASSIC = 'classic';

const REQUIRED_QUALIFYING_FIELDS = Object.freeze(['kind', 'variant', 'scale', 'window', 'condition']);

// The analyzer digest fingerprints analyzer CODE, not the bytes of any single trace.
const ANALYZER_SOURCE_FILES = Object.freeze(['qualification-trace-stream.js', 'qualification-trace.js']);

// Private provenance for calibration. Only a real fresh 42-byte probe can mint an
// entry; an externally supplied plain object is never a member and is rejected.
const CALIBRATION_PROVENANCE = new WeakMap();
let calibrationMintSeq = 0;

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function sha256Text(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

function computeAnalyzerSourceDigest() {
  const hasher = crypto.createHash('sha256');
  for (const name of ANALYZER_SOURCE_FILES) {
    hasher.update(`${name}\0`);
    hasher.update(fs.readFileSync(path.join(__dirname, name)));
    hasher.update('\0');
  }
  return hasher.digest('hex');
}

function mintCalibrationProvenance(probe, { runId = null, cellId = null, scratchRoot } = {}) {
  if (!probe || typeof probe !== 'object') {
    const err = new Error('NONQUALIFYING_METRICS: calibration provenance requires a real probe object');
    err.code = 'NONQUALIFYING_CALIBRATION';
    throw err;
  }
  try {
    assertFreshCalibration(probe);
  } catch (cause) {
    const err = new Error(`NONQUALIFYING_METRICS: ${cause.message}`);
    err.code = 'NONQUALIFYING_CALIBRATION';
    err.calibration = probe;
    throw err;
  }
  if (!probe.traceFile || !fs.existsSync(probe.traceFile)) {
    const err = new Error('NONQUALIFYING_METRICS: calibration probe trace file is missing');
    err.code = 'NONQUALIFYING_CALIBRATION';
    throw err;
  }
  privateFile(probe.traceFile);
  if (probe.traceMode !== TRACE_MODE_CLASSIC) throw new Error('Calibration must observe the declared classic mode');
  const calibration = Object.freeze({ ...probe });
  const token = Object.freeze({
    runId,
    cellId,
    rawTraceHash: sha256File(probe.traceFile),
    measuredReads: probe.measuredReads,
    status: probe.status,
    traceMode: probe.traceMode || null,
    traceFile: probe.traceFile,
    scratchRoot,
    mintSeq: ++calibrationMintSeq
  });
  CALIBRATION_PROVENANCE.set(calibration, token);
  return calibration;
}

async function captureCostCalibration({ scratchRoot, runId = null, cellId = null }) {
  const root = privateDirectory(scratchRoot);
  const probeRoot = path.join(root, `calibration-${crypto.randomBytes(8).toString('hex')}`);
  fs.mkdirSync(probeRoot, { mode: 0o700 });
  const traceDirectory = path.join(probeRoot, 'strace-calibration-probe');
  fs.mkdirSync(traceDirectory, { mode: 0o700 });
  fs.writeFileSync(path.join(traceDirectory, 'probe.trace'), '', { mode: 0o600, flag: 'wx' });
  const probe = await calibrateStraceProbe(probeRoot, { traceMode: TRACE_MODE_CLASSIC });
  return mintCalibrationProvenance(probe, { runId, cellId, scratchRoot: root });
}

function getCalibrationProvenance(calibration) {
  if (!calibration || typeof calibration !== 'object') return null;
  return CALIBRATION_PROVENANCE.get(calibration) || null;
}

function assertCalibrationProvenance(calibration, { runId, cellId } = {}) {
  const token = getCalibrationProvenance(calibration);
  if (!token) {
    const err = new Error('EXTERNAL_CALIBRATION_REJECTED: calibration was not minted by a real fresh 42-byte probe');
    err.code = 'EXTERNAL_CALIBRATION_REJECTED';
    throw err;
  }
  if (token.runId !== (runId ?? null)) {
    throw new Error(`CALIBRATION_RUN_MISMATCH: calibration bound to run ${token.runId}, expected ${runId}`);
  }
  if (token.cellId !== (cellId ?? null)) {
    throw new Error(`CALIBRATION_CELL_MISMATCH: calibration bound to cell ${token.cellId}, expected ${cellId}`);
  }
  privateFile(token.traceFile);
  if (calibration.traceFile !== token.traceFile || token.rawTraceHash !== sha256File(token.traceFile)) {
    throw new Error('CALIBRATION_TRACE_DRIFT: calibration raw trace hash changed since minting');
  }
  return token;
}

function requirePositiveInt(value, label) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    const err = new Error(`Traced cost worker requires positive integer ${label}; got ${value}`);
    err.code = 'INVALID_TRACED_CONFIG';
    throw err;
  }
  return value;
}

function validateTracedWorkerConfig(config) {
  if (!config || typeof config !== 'object') {
    const err = new Error('Traced cost worker config object is required');
    err.code = 'INVALID_TRACED_CONFIG';
    throw err;
  }
  for (const field of REQUIRED_QUALIFYING_FIELDS) {
    if (config[field] === undefined || config[field] === null || config[field] === '') {
      const err = new Error(`Traced cost worker config missing mandatory field '${field}'`);
      err.code = 'INVALID_TRACED_CONFIG';
      throw err;
    }
  }
  if (config.kind !== 'pilot-component-cost') {
    const err = new Error(`UNKNOWN_WORKER_KIND: traced cost worker expected 'pilot-component-cost', got '${config.kind}'`);
    err.code = 'UNKNOWN_WORKER_KIND';
    throw err;
  }
  if (!['bare', 'coupled'].includes(config.variant)) {
    const err = new Error(`Invalid traced cost variant '${config.variant}'`);
    err.code = 'INVALID_TRACED_CONFIG';
    throw err;
  }
  requirePositiveInt(config.scale, 'scale');
  if (!['fresh', 'reused'].includes(config.condition)) {
    const err = new Error(`Invalid traced cost condition '${config.condition}'`);
    err.code = 'INVALID_TRACED_CONFIG';
    throw err;
  }
  if (!['warmup', 'delta', 'idle', 'both', 'all'].includes(config.window)) {
    const err = new Error(`Invalid traced cost window '${config.window}'`);
    err.code = 'INVALID_TRACED_CONFIG';
    throw err;
  }
  if (!config.terrariumId || typeof config.terrariumId !== 'string') {
    const err = new Error('Traced cost worker config requires an explicit terrariumId');
    err.code = 'INVALID_TRACED_CONFIG';
    throw err;
  }
  return true;
}

// Disjoint, known-actual fixture boundaries. Never the whole fixtureRoot, which
// would over-include the witness journal and shared authority DB.
function deriveCostRoles(fixtureDetails, { outputRoot } = {}) {
  const roots = (fixtureDetails && fixtureDetails.roots) || {};
  const sourceBoundaries = ['N', 'T', 'R'].map(r => roots[r]).filter(Boolean);
  const witnessBoundaries = fixtureDetails && fixtureDetails.journalRoot ? [fixtureDetails.journalRoot] : [];
  const dbPath = fixtureDetails && fixtureDetails.dbPath ? fixtureDetails.dbPath : null;
  const sharedAuthorityDbBoundaries = dbPath ? [dbPath, `${dbPath}-wal`] : [];
  const coordinationShm = dbPath ? [`${dbPath}-shm`] : [];
  const metadataBoundaries = outputRoot ? [outputRoot] : [];
  return {
    sourceBoundaries,
    witnessBoundaries,
    stagingBoundaries: [],
    metadataBoundaries,
    sharedAuthorityDbBoundaries,
    coordinationShm
  };
}

function publicArtifact(file) {
  if (!file || !fs.existsSync(file)) return null;
  return { name: path.basename(file), digest: sha256File(file) };
}

function buildTracedMeasurementEnvelope({ analysis, calibration, traced, workerOutput, workerOutputArtifact = null, configArtifact = null }) {
  const traceArtifact = publicArtifact(traced.traceFile);
  const timeArtifact = publicArtifact(traced.timeFile);
  const calibrationArtifact = calibration && calibration.traceFile ? publicArtifact(calibration.traceFile) : null;
  const provenance = getCalibrationProvenance(calibration);
  const analyzerSourceDigest = computeAnalyzerSourceDigest();

  const rawMeasurementDigest = sha256Text(JSON.stringify({
    trace: traceArtifact ? traceArtifact.digest : null,
    time: timeArtifact ? timeArtifact.digest : null,
    calibration: calibrationArtifact ? calibrationArtifact.digest : null,
    workerOutput: workerOutputArtifact ? workerOutputArtifact.digest : null,
    config: configArtifact ? configArtifact.digest : null,
    analyzer: analyzerSourceDigest
  }));

  return {
    kind: 'bw-c20-pilot-cost-trace-envelope',
    version: 1,
    traceMode: TRACE_MODE_CLASSIC,
    workerStatus: workerOutput.status,
    measurementStatus: analysis.measurementStatus,
    normalizedTraceStatus: analysis.normalizedTraceStatus,
    partitionStatus: analysis.partitionStatus,
    calibration: calibration ? {
      ok: calibration.ok === true,
      status: calibration.status || null,
      measuredReads: calibration.measuredReads,
      representativeness: calibration.representativeness || null,
      traceDigest: calibrationArtifact ? calibrationArtifact.digest : null,
      rawTraceHash: provenance ? provenance.rawTraceHash : null,
      cellId: provenance ? provenance.cellId : null,
      runId: provenance ? provenance.runId : null
    } : null,
    artifacts: { trace: traceArtifact, time: timeArtifact, calibration: calibrationArtifact, workerOutput: workerOutputArtifact, config: configArtifact },
    analyzerSourceDigest,
    rawMeasurementDigest,
    limitations: {
      namespaceChildCPURSS: 'NOT_MEASURED',
      defaultRuntimeIo: 'NOT_MEASURED',
      physicalSourceIo: 'EXCLUDED',
      wholeWorkflow: 'INCOMPLETE',
      engineExecSubtrees: 'EXCLUDED',
      sourcePhysicalIo: 'EXCLUDED'
    }
  };
}

async function resolveTracedCalibration({ calibration, runId, cellId, resolvedOutput, traceMode }) {
  if (calibration) {
    assertCalibrationProvenance(calibration, { runId, cellId });
    return calibration;
  }
  return captureCostCalibration({ scratchRoot: resolvedOutput, runId, cellId });
}

async function runTracedCostWorker({
  config,
  outputRoot,
  configPath,
  workerScript,
  codeRoot,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  traceMode = TRACE_MODE_CLASSIC,
  calibration = null,
  runId = null,
  cellId = null
} = {}) {
  if (traceMode !== TRACE_MODE_CLASSIC) {
    const err = new Error(`Only 'classic' traced cost mode is supported; got '${traceMode}'`);
    err.code = 'INVALID_TRACE_MODE';
    throw err;
  }
  validateTracedWorkerConfig(config);

  const resolvedOutput = path.resolve(outputRoot);
  privateDirectory(resolvedOutput);
  if (privateFile(path.join(resolvedOutput, 'worker-output.json'), true)) throw new Error('STALE_WORKER_OUTPUT: refusing existing worker output');
  if (!fs.existsSync(resolvedOutput)) {
    throw new Error(`Traced cost output root does not exist: ${resolvedOutput}`);
  }

  const freshCalibration = await resolveTracedCalibration({ calibration, runId, cellId, resolvedOutput, traceMode });
  const scope = getCalibrationProvenance(freshCalibration);
  const relative = path.relative(scope.scratchRoot, resolvedOutput);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error('CALIBRATION_OUTPUT_SCOPE_MISMATCH');

  const traced = await runQualificationProcess({
    command: process.execPath,
    args: [workerScript, configPath, resolvedOutput],
    cwd: codeRoot,
    scratchDir: resolvedOutput,
    timeoutMs,
    traceMode
  });

  assertTracedExecSucceeded(traced.execResult, 'traced cost worker');
  if (traced.execResult.truncated) throw new Error('TRUNCATED_WORKER_EXECUTION: output cannot qualify');

  const outputPath = path.join(resolvedOutput, 'worker-output.json');
  if (!fs.existsSync(outputPath)) {
    throw new Error(`Traced cost worker output file missing at ${outputPath}`);
  }
  const workerOutputArtifact = publicArtifact(outputPath);
  const workerOutput = JSON.parse(fs.readFileSync(outputPath, 'utf8'));

  const roles = deriveCostRoles(workerOutput.fixtureDetails, { outputRoot: resolvedOutput });
  const analysis = await analyzeTraceFile({
    traceFile: traced.traceFile,
    roles,
    phases: Array.isArray(workerOutput.phases) ? workerOutput.phases : []
  });

  const bound = bindAnalysisToOutput(workerOutput, analysis);
  const measurement = buildTracedMeasurementEnvelope({
    analysis,
    calibration: freshCalibration,
    traced,
    workerOutput,
    workerOutputArtifact,
    configArtifact: publicArtifact(configPath)
  });

  return {
    workerOutput,
    analysis,
    bound,
    measurement,
    calibration: freshCalibration,
    calibrationProvenance: getCalibrationProvenance(freshCalibration),
    workerOutputArtifact,
    traceFile: traced.traceFile,
    timeFile: traced.timeFile,
    timeMetrics: traced.timeMetrics
  };
}

module.exports = {
  DEFAULT_TIMEOUT_MS,
  TRACE_MODE_CLASSIC,
  ANALYZER_SOURCE_FILES,
  deriveCostRoles,
  validateTracedWorkerConfig,
  computeAnalyzerSourceDigest,
  captureCostCalibration,
  getCalibrationProvenance,
  assertCalibrationProvenance,
  buildTracedMeasurementEnvelope,
  runTracedCostWorker,
  assertFreshCalibration,
  sha256File,
  sha256Text
};
