'use strict';

const fs = require('fs');
const path = require('path');
const { QualificationMeter } = require('./qualification-meter');
const {
  createBareCostFixture,
  createCoupledCostFixture,
  computePublicSeedDigest
} = require('./pilot-cost-fixtures');
const { canonicalJson } = require('./pilot-file-journal');
const { withObservationLock } = require('../../../lib/observation-lock');
const { getOrInitObservationState } = require('./pilot-file-obs');
const { parsePilotPublicationsLogStrict } = require('./pilot-file-journal');
const { assertStrictAncestors } = require('./pilot-file-security');

const WORKER_KIND_PILOT_COST = 'pilot-component-cost';
const WORKER_WINDOWS = Object.freeze(['warmup', 'delta', 'idle', 'both', 'all']);

// Output directories must be caller-owned, symlink-free and exactly 0700 before
// any source write. The worker never adopts a prior run's evidence.
function ensurePrivateOutputDirectory(dir) {
  const abs = assertStrictAncestors(dir);
  if (!fs.existsSync(abs)) fs.mkdirSync(abs, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(abs);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`UNSAFE_OUTPUT_DIRECTORY: ${abs} must be a concrete directory`);
  }
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
    throw new Error(`UNSAFE_OUTPUT_DIRECTORY: ${abs} must be owned by the caller`);
  }
  if ((st.mode & 0o777) !== 0o700) {
    throw new Error(`UNSAFE_OUTPUT_DIRECTORY: ${abs} must be exact 0700`);
  }
  return abs;
}

function assertFreshWorkerOutput(outputPath) {
  assertStrictAncestors(outputPath);
  if (fs.existsSync(outputPath)) {
    const err = new Error(`STALE_OUTPUT_REJECTED: refusing to overwrite existing worker output ${outputPath}`);
    err.code = 'STALE_OUTPUT_REJECTED';
    throw err;
  }
}

function writeWorkerOutputExclusive(outputPath, payload) {
  const dir = ensurePrivateOutputDirectory(path.dirname(outputPath));
  const target = path.join(dir, path.basename(outputPath));
  fs.writeFileSync(target, JSON.stringify(payload, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  return target;
}

function assertValidWorkerConfig(config) {
  if (!config || typeof config !== 'object') {
    throw new TypeError('config object is required');
  }
  if (config.kind !== WORKER_KIND_PILOT_COST) {
    const err = new Error(`UNKNOWN_WORKER_KIND: Expected '${WORKER_KIND_PILOT_COST}', got '${config.kind}'`);
    err.code = 'UNKNOWN_WORKER_KIND';
    throw err;
  }
  if (!['bare', 'coupled'].includes(config.variant)) {
    throw new TypeError(`Invalid variant '${config.variant}': must be 'bare' or 'coupled'`);
  }
  if (config.scale !== undefined && (!Number.isSafeInteger(config.scale) || config.scale <= 0 || config.scale > 2048)) {
    throw new TypeError('Unsupported research scale');
  }
  const condition = config.condition !== undefined ? config.condition : config.processCondition;
  if (condition !== undefined && !['fresh', 'reused'].includes(condition)) throw new TypeError('Invalid process condition');
  if (config.window !== undefined && !WORKER_WINDOWS.includes(config.window)) throw new TypeError('Invalid worker window');
  if (config.traceMode !== undefined && !['classic', 'default', 'untraced'].includes(config.traceMode)) throw new TypeError('Invalid worker trace mode');
  for (const field of ['deltaStep', 'warmupStep']) {
    if (config[field] !== undefined && (!Number.isSafeInteger(config[field]) || config[field] <= 0)) {
      throw new TypeError(`Invalid ${field}: must be a positive integer`);
    }
  }
  if (config.terrariumId !== undefined && (typeof config.terrariumId !== 'string' || config.terrariumId.length === 0)) {
    throw new TypeError('Invalid terrariumId');
  }
}

function deriveWorkerSourceRoles(fixture) {
  const roots = fixture?.roots || {};
  return {
    sourceBoundaries: ['N', 'T', 'R'].map(r => roots[r]).filter(Boolean),
    witnessBoundaries: fixture?.journalRoot ? [fixture.journalRoot] : [],
    sharedAuthorityDbBoundaries: fixture?.dbPath ? [fixture.dbPath, `${fixture.dbPath}-wal`] : [],
    coordinationShm: fixture?.dbPath ? [`${fixture.dbPath}-shm`] : [],
    stagingBoundaries: []
  };
}

function resolveFixtureForWorker(config, resolvedOutput, dependencies) {
  if (dependencies?.fixture) return dependencies.fixture;

  const fixtureRoot = config.fixtureRoot || path.join(resolvedOutput, `fixture-${config.variant}`);
  const scale = Number.isSafeInteger(config.scale) && config.scale > 0 ? config.scale : 16;
  const terrariumId = config.terrariumId || 'forest-1';

  if (config.variant === 'bare') {
    return createBareCostFixture({ scratchRoot: fixtureRoot, scale, terrariumId, openExisting: true });
  }
  return createCoupledCostFixture({ scratchRoot: fixtureRoot, scale, terrariumId, openExisting: true });
}

async function executeStartupHealthPhase(meter, fixture, alreadyStarted = false) {
  if (!alreadyStarted) meter.startPhase('startup-openhealth', { category: 'startup-openhealth' });
  const dbHealth = fixture.db.pragma('quick_check', { simple: true });
  if (dbHealth !== 'ok') {
    throw new Error(`Database openhealth quick_check failed: ${dbHealth}`);
  }
  if (fixture.cohort) {
    const dir = path.join(fixture.roots.N, fixture.terrariumId, 'observations');
    const fileName = '2026-10-01-observations.jsonl';
    const publicationsMap = parsePilotPublicationsLogStrict(path.join(fixture.journalRoot, 'publications/publications.jsonl')).publicationsMap;
    await withObservationLock(dir, fileName, () => getOrInitObservationState({ fullPath: path.join(dir, fileName),
      relPath: `${fixture.terrariumId}/observations/${fileName}`, stateDir: path.join(fixture.journalRoot, 'state'),
      jsonlStates: new Map(), costs: fixture.cohort.costs, publicationsMap }));
  }
  meter.endPhase('startup-openhealth', { logicalBytes: 0, metadata: { dbHealth,
    includesFullStateDigestAndTrustedFileSeed: true, sourceSeedBytes: fixture.cohort?.costs.sourceSeed.bytes ?? null } });
}

// Preparation is metered in its own phase before any write. It performs the native
// profile lookup and builds the immutable public-request descriptor but mutates nothing.
async function prepareWorkloadPhase(meter, fixture, { step, warmup }) {
  const phase = warmup ? 'warmup-preparation' : 'workload-preparation';
  meter.startPhase(phase, { category: phase });
  const prepared = await fixture.prepareWorkload(step);
  meter.endPhase(phase, {
    logicalBytes: 0,
    metadata: {
      deltaStep: step,
      warmup,
      includesNativeProfileLookup: true,
      publicIntentDigest: prepared.publicIntentDigest,
      publicIntentBytes: prepared.publicIntentBytes
    }
  });
  return prepared;
}

// The write phase executes only the prepared workload. Native ingest ACK scanning stays
// inside the real ingest call, so it is included in this window, not claimed separate.
async function executePreparedWorkloadPhase(meter, fixture, { variant, step, warmup, prepared }) {
  const writePhase = warmup
    ? 'warmup-native-write'
    : (variant === 'bare' ? 'bare_native_write' : 'coupled_native_write');
  meter.startPhase(writePhase, { category: writePhase });

  const writeRes = await fixture.executePreparedWorkload(prepared);

  const logicalBytes = writeRes.publicIntentBytes;
  if (!Number.isSafeInteger(logicalBytes) || logicalBytes < 0) throw new Error('Missing measured public workload bytes');
  meter.endPhase(writePhase, {
    logicalBytes,
    metadata: {
      ...writeRes,
      deltaStep: step,
      warmup,
      includesNativeIngestAckScan: true,
      acknowledgementScanSeparate: false
    }
  });

  return { writeRes, logicalBytes, step };
}

async function executeNativeWritePhase(meter, fixture, { variant, step, warmup }) {
  const prepared = await prepareWorkloadPhase(meter, fixture, { step, warmup });
  return executePreparedWorkloadPhase(meter, fixture, { variant, step, warmup, prepared });
}

function executeWitnessReadPhase(meter, fixture, prevCursors, { phase = 'witness-read', warmup = false } = {}) {
  meter.startPhase(phase, { category: phase });

  let witnessBytes = 0;
  let dbCount = 0;
  let fileCount = 0;

  if (fixture.ledger && prevCursors.db) {
    const currDbCursor = fixture.ledger.cursor();
    const dbTxs = fixture.ledger.readRange({ after: prevCursors.db, through: currDbCursor });
    dbCount = dbTxs.length;
    for (const tx of dbTxs) {
      witnessBytes += Buffer.byteLength(canonicalJson(tx), 'utf8');
    }
  }

  if (fixture.cohort && prevCursors.file) {
    const currFileCursor = fixture.cohort.cursor();
    const filePubs = fixture.cohort.readRange({ after: prevCursors.file, through: currFileCursor });
    fileCount = filePubs.length;
    for (const pub of filePubs) {
      witnessBytes += Buffer.byteLength(canonicalJson(pub), 'utf8');
    }
  }

  meter.endPhase(phase, {
    logicalBytes: witnessBytes,
    metadata: { dbRecordsCount: dbCount, fileRecordsCount: fileCount, warmup }
  });

  return { witnessBytes, dbCount, fileCount };
}

function executeIdleWindowPhase(meter, fixture) {
  meter.startPhase('idle-window', { category: 'idle-window' });
  // Zero operations, no busy-spin, assert cursor unchanged
  const dbCursor1 = fixture.ledger?.cursor ? fixture.ledger.cursor() : null;
  const fileCursor1 = fixture.cohort?.cursor ? fixture.cohort.cursor() : null;
  const dbCursor2 = fixture.ledger?.cursor ? fixture.ledger.cursor() : null;
  const fileCursor2 = fixture.cohort?.cursor ? fixture.cohort.cursor() : null;

  if (dbCursor1 && dbCursor2 && dbCursor1.sequence !== dbCursor2.sequence) {
    throw new Error('Database cursor changed during idle window');
  }
  if (fileCursor1 && fileCursor2 && fileCursor1.sequence !== fileCursor2.sequence) {
    throw new Error('File cursor changed during idle window');
  }

  meter.endPhase('idle-window', { logicalBytes: 0, metadata: { deltaOperations: 0 } });
}

function selectWorkerPhases(config) {
  const windowMode = config.window || 'all';
  return {
    // Warm-up runs for the explicit warm-up window, or when a combined window is
    // explicitly asked to warm. A bare 'all'/'both' without the flag stays legacy.
    runsWarmup: windowMode === 'warmup' || ((windowMode === 'both' || windowMode === 'all') && config.warmup === true),
    runsMeasured: windowMode === 'delta' || windowMode === 'both' || windowMode === 'all',
    runsIdle: windowMode === 'idle' || windowMode === 'both' || windowMode === 'all'
  };
}

function captureCursors(fixture) {
  return {
    db: fixture.ledger && typeof fixture.ledger.cursor === 'function' ? fixture.ledger.cursor() : null,
    file: fixture.cohort && typeof fixture.cohort.cursor === 'function' ? fixture.cohort.cursor() : null
  };
}

// Full-state oracle hashing is metered in its own phase so no historical read hides
// inside a writer or idle bucket. The digest value is the actual source state at the
// named boundary.
function meteredFullStateDigest(meter, fixture, phase, metadata = {}) {
  meter.startPhase(phase, { category: phase });
  const digest = computePublicSeedDigest(fixture);
  meter.endPhase(phase, { logicalBytes: 0, metadata: { fullStateOracleReads: true, ...metadata } });
  return digest;
}

async function executeWorkerPhases(meter, fixture, config) {
  const { runsWarmup, runsMeasured, runsIdle } = selectWorkerPhases(config);
  const variant = config.variant;

  const originalSeed = fixture.publicSeedDigest;
  const beforeWarmup = meteredFullStateDigest(meter, fixture, 'initial-state-digest', { boundary: 'open' });
  const preWarmupCursors = captureCursors(fixture);

  let logicalBytes = 0;
  let witnessBytes = 0;
  let writeRes = null;
  let warmupRes = null;
  let postWarmupDigest = null;
  let measuredDigest = null;
  let idleBefore = null;
  let idleAfter = null;
  let warmupWitness = null;
  let measuredWitness = null;

  if (runsWarmup) {
    const warm = await executeNativeWritePhase(meter, fixture, { variant, step: config.warmupStep || 1, warmup: true });
    warmupRes = warm.writeRes;
    if (variant === 'coupled') {
      warmupWitness = executeWitnessReadPhase(meter, fixture, preWarmupCursors, { phase: 'warmup-witness-read', warmup: true });
    }
    postWarmupDigest = meteredFullStateDigest(meter, fixture, 'warmup-state-digest', { boundary: 'post-warmup' });
  }

  // The measured witness read covers only the measured (second) range: cursors are
  // captured after warm-up so step1 evidence is never folded into the measured delta.
  const measuredCursors = captureCursors(fixture);

  if (runsMeasured) {
    const writeResult = await executeNativeWritePhase(meter, fixture, { variant, step: config.deltaStep || 1, warmup: false });
    logicalBytes = writeResult.logicalBytes;
    writeRes = writeResult.writeRes;
    if (variant === 'coupled') {
      measuredWitness = executeWitnessReadPhase(meter, fixture, measuredCursors, { phase: 'witness-read', warmup: false });
      witnessBytes = measuredWitness.witnessBytes;
    }
    measuredDigest = meteredFullStateDigest(meter, fixture, 'full-state-comparison', { boundary: 'post-measured' });
  }

  if (runsIdle) {
    // The measured idle boundary begins at the post-write state (reused), the
    // post-warm-up state, or the open state. idleBefore is that boundary digest;
    // idleAfter is a separately metered read after the zero-operation idle window.
    idleBefore = measuredDigest ?? postWarmupDigest ?? beforeWarmup;
    executeIdleWindowPhase(meter, fixture);
    idleAfter = meteredFullStateDigest(meter, fixture, 'idle-state-digest', { boundary: 'post-idle' });
  }

  const poststate = measuredDigest ?? postWarmupDigest ?? idleAfter ?? beforeWarmup;
  // writeInputDigest is the source-state digest the measured write starts from (the
  // post-warm-up state, or the open state when there is no warm-up). workloadDigest is
  // the measured public-request intent digest.
  const measuredInputDigest = runsMeasured ? (postWarmupDigest ?? beforeWarmup) : null;

  return {
    logicalBytes,
    witnessBytes,
    writeRes,
    warmupRes,
    originalSeed,
    beforeWarmup,
    postWarmup: postWarmupDigest,
    writeInputDigest: measuredInputDigest,
    poststate,
    workloadDigest: writeRes?.publicIntentDigest ?? warmupRes?.publicIntentDigest ?? null,
    afterStateDigest: poststate,
    beforeStateDigest: beforeWarmup,
    measuredDigest,
    idleBefore,
    idleAfter,
    idleDigest: idleAfter,
    idleUnchanged: runsIdle ? idleAfter === idleBefore : null,
    warmupWitness,
    measuredWitness
  };
}

function nativeOperationCounts(res) {
  if (!res) return null;
  return {
    dbEventsAdded: res.dbEventsAdded,
    purposeUpdated: res.purposeUpdated,
    fileAppended: res.fileAppended,
    profilePut: res.profilePut
  };
}

function buildWorkerRecords(writeRes, warmupRes, logicalBytes, witnessBytes) {
  const ops = res => res ? res.dbEventsAdded + res.purposeUpdated + res.fileAppended + res.profilePut : 0;
  return {
    deltaOperations: ops(writeRes),
    dbEventsAdded: writeRes?.dbEventsAdded || 0,
    purposeUpdated: writeRes?.purposeUpdated || 0,
    fileAppended: writeRes?.fileAppended || 0,
    profilePut: writeRes?.profilePut || 0,
    publicIntentDigest: writeRes?.publicIntentDigest || null,
    publicIntentBytes: logicalBytes,
    logicalBytesMeaning: 'canonical public intent encoding, not physical or database write bytes',
    witnessBytesRead: witnessBytes,
    warmupApplied: Boolean(warmupRes),
    warmupOperations: ops(warmupRes),
    warmup: nativeOperationCounts(warmupRes),
    measured: nativeOperationCounts(writeRes)
  };
}

async function runPilotCostWorker({
  config,
  meter: injectedMeter,
  outputRoot,
  dependencies = {}
} = {}) {
  assertValidWorkerConfig(config);

  const resolvedOutput = path.resolve(outputRoot || config.outputRoot || config.scratchDir || process.cwd());
  ensurePrivateOutputDirectory(resolvedOutput);

  const outputPath = path.resolve(config.outputPath || path.join(resolvedOutput, 'worker-output.json'));
  // Fail closed on stale evidence before opening the fixture or mutating any source.
  assertFreshWorkerOutput(outputPath);

  const markerDir = config.markerDir || path.join(resolvedOutput, 'markers');
  ensurePrivateOutputDirectory(markerDir);

  const meter = injectedMeter || new QualificationMeter({
    markerDir,
    sourceBoundaries: config.sourceBoundaries || [],
    witnessBoundaries: config.witnessBoundaries || [],
    stagingBoundaries: config.stagingBoundaries || [],
    sharedAuthorityDbBoundaries: config.sharedAuthorityDbBoundaries || [],
    traceMode: config.traceMode === 'classic' ? 'classic' : 'default'
  });

  meter.startPhase('startup-openhealth', { category: 'startup-openhealth' });
  const fixture = resolveFixtureForWorker(config, resolvedOutput, dependencies);
  const startHrtime = process.hrtime.bigint();

  let fixtureClosed = false;
  let fixtureCloseAttempted = false;
  let closeMeasured = false;
  const keepOpen = Boolean(dependencies?.keepOpen);

  try {
    await executeStartupHealthPhase(meter, fixture, true);
    const phasesResult = await executeWorkerPhases(meter, fixture, config);

    // Ensure real close happens once BEFORE successful final snapshot/output and close is observed/metered.
    // Existing injected dependencies.keepOpen seam must remain usable but clearly nonqualifying/close not measured (no fake completed close).
    if (!keepOpen) {
      if (typeof fixture?.close !== 'function') {
        throw new TypeError('Callable fixture.close method is required for worker qualification');
      }

      meter.startPhase('close-checkpoint', { category: 'close-checkpoint' });
      closeMeasured = true;
      fixtureCloseAttempted = true;
      let closeError = null;
      let closeFailed = false;
      try {
        fixture.close();
        if (fixture?.db && fixture.db.open !== false) {
          throw new Error('Fixture database remained open after close: db.open must be false');
        }
        fixtureClosed = true;
      } catch (err) {
        closeFailed = true;
        closeError = err;
      } finally {
        meter.endPhase('close-checkpoint', {
          logicalBytes: 0,
          metadata: { fixtureClosed, includesFixtureClose: true }
        });
      }
      if (closeFailed) {
        throw closeError;
      }
    }

    const durationMs = Number(process.hrtime.bigint() - startHrtime) / 1e6;

    const snapshot = typeof meter.getSnapshot === 'function' ? meter.getSnapshot() : { phases: meter.phaseRecords };
    const phases = snapshot.phases || meter.phaseRecords;

    const workerResult = {
      kind: WORKER_KIND_PILOT_COST,
      status: 'COMPLETE',
      variant: config.variant,
      scale: config.scale || 16,
      processCondition: config.processCondition || config.condition || 'fresh',
      condition: config.condition || config.processCondition || 'fresh',
      window: config.window || 'all',
      deltaStep: config.deltaStep || 1,
      warmupStep: config.warmupStep || 1,
      terrariumId: fixture.terrariumId,
      traceMode: config.traceMode || 'untraced',
      durationMs,
      pid: process.pid,
      cpuUsage: process.cpuUsage(),
      resourceUsage: process.resourceUsage ? process.resourceUsage() : null,
      phases,
      markerOutput: { name: path.basename(markerDir), phaseCount: phases.length },
      sourceRoles: deriveWorkerSourceRoles(fixture),
      stateEvidence: {
        originalSeed: phasesResult.originalSeed,
        beforeWarmup: phasesResult.beforeWarmup,
        postWarmup: phasesResult.postWarmup,
        writeInputDigest: phasesResult.writeInputDigest,
        poststate: phasesResult.poststate,
        workloadDigest: phasesResult.workloadDigest,
        // Actual full-state digests at the measured idle boundary. idleBefore is the
        // state the idle window starts from (post-write for reused); idleAfter is a
        // separately metered read after the zero-operation idle window.
        idleBefore: phasesResult.idleBefore,
        idleAfter: phasesResult.idleAfter,
        // Backward-compatible aliases consumed by the paired runner.
        before: phasesResult.beforeStateDigest,
        after: phasesResult.afterStateDigest,
        idleUnchanged: phasesResult.idleUnchanged
      },
      fixtureDetails: {
        dbPath: fixture.dbPath,
        roots: fixture.roots,
        journalRoot: fixture.journalRoot || null,
        terrariumId: fixture.terrariumId,
        publicSeedDigest: fixture.publicSeedDigest
      },
      records: buildWorkerRecords(phasesResult.writeRes, phasesResult.warmupRes, phasesResult.logicalBytes, phasesResult.witnessBytes),
      lifecycle: {
        fixtureClosed,
        closeMeasured,
        keepOpen,
        qualifying: fixtureClosed && closeMeasured && !keepOpen
      },
      timestamp: new Date().toISOString()
    };

    writeWorkerOutputExclusive(outputPath, workerResult);

    return workerResult;
  } finally {
    if (meter?.activePhase) {
      try {
        meter.endPhase(meter.activePhase.name, { metadata: { interrupted: true } });
      } catch (_) {}
    }
    if (!keepOpen && !fixtureCloseAttempted) {
      fixtureCloseAttempted = true;
      if (typeof fixture?.close === 'function') {
        try {
          fixture.close();
        } catch (_) {
          // preserve original error context if there was an earlier error
        }
      }
      if (fixture?.db && fixture.db.open !== false) {
        try {
          fixture.db.close();
        } catch (_) {}
      }
    }
  }
}

if (require.main === module) {
  const configPath = process.argv[2];
  const outRoot = process.argv[3];
  if (configPath && fs.existsSync(configPath)) {
    const raw = fs.readFileSync(configPath, 'utf8');
    const cfg = JSON.parse(raw);
    runPilotCostWorker({ config: cfg, outputRoot: outRoot }).catch(err => {
      console.error(err);
      process.exit(1);
    });
  } else {
    console.error('Cost worker configuration file is required.');
    process.exitCode = 1;
  }
}

module.exports = {
  WORKER_KIND_PILOT_COST,
  WORKER_WINDOWS,
  assertValidWorkerConfig,
  ensurePrivateOutputDirectory,
  assertFreshWorkerOutput,
  writeWorkerOutputExclusive,
  resolveFixtureForWorker,
  executeStartupHealthPhase,
  prepareWorkloadPhase,
  executePreparedWorkloadPhase,
  executeNativeWritePhase,
  executeWitnessReadPhase,
  executeIdleWindowPhase,
  selectWorkerPhases,
  executeWorkerPhases,
  buildWorkerRecords,
  runPilotCostWorker
};
