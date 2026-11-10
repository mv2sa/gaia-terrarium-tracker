'use strict';

const {
  PROJECT_ROOT, RESTIC_PINNED_SHA256, fixedError, safeFailureCode, sha256,
  validateFixtureRoot, createRunRoot, removeOwnedRunRoot, validateEngineDirectory,
  validateNodePath, collectSourceGraph, runtimeMetadata
} = require('./blue-whale-c20-fa-policy');
const { PROFILE_TOTAL_BUDGET_MS, runSupervisedWorker } = require('./blue-whale-c20-fa-supervisor');
const { publishReportSibling } = require('./blue-whale-c20-fa-report');

const EXISTING_LIMITS = Object.freeze({ maxPayloadEntries: 5000,
  maxFileBytes: 50 * 1024 * 1024, maxAggregatePayloadBytes: 512 * 1024 * 1024,
  maxPrivateSnapshotBytes: 512 * 1024 * 1024, maxScratchBytes: 2 * 1024 * 1024 * 1024,
  maxOperationMs: 120000 });

function parseArguments(args) {
  if (!Array.isArray(args) || args.length !== 2 || args[0] !== '--fixture-root' ||
      typeof args[1] !== 'string' || !args[1]) throw fixedError('C20_FA_USAGE_INVALID');
  return Object.freeze({ fixtureRoot: args[1] });
}

function sourceGraphFallback() {
  try { return { ...collectSourceGraph(), complete: true }; }
  catch (_) {
    const empty = [];
    return { schemaVersion: 1, complete: false, verifiedForExecution: false,
      entries: [], sha256: null, entryCount: 0, preMeasurementSha256: null,
      postMeasurementSha256: null, lazyInputs: empty, lazyInputCount: 0,
      lazyInputSha256: sha256(Buffer.from(JSON.stringify(empty))),
      moduleLoadHashingOverheadMs: null, moduleLoadBound: null, failureCode: 'C20_FA_SOURCE_GRAPH_INVALID' };
  }
}

function mergeSourceGraphs(...graphs) {
  const entries = new Map();
  const lazyEntries = new Map();
  let executionGraph = null;
  for (const graph of graphs) {
    if (!graph || !Array.isArray(graph.entries)) continue;
    for (const entry of graph.entries) {
      const current = entries.get(entry.relativePath);
      if (current && current.sha256 !== entry.sha256) throw fixedError('C20_FA_SOURCE_GRAPH_INVALID');
      entries.set(entry.relativePath, entry);
    }
    for (const entry of graph.lazyInputs || []) {
      const current = lazyEntries.get(entry.relativePath);
      if (current && current.sha256 !== entry.sha256) throw fixedError('C20_FA_SOURCE_GRAPH_INVALID');
      lazyEntries.set(entry.relativePath, entry);
    }
    if (graph.verifiedForExecution === true) executionGraph = graph;
  }
  const sorted = Array.from(entries.values()).sort((left, right) => left.relativePath.localeCompare(right.relativePath));
  const lazyInputs = Array.from(lazyEntries.values()).sort((left, right) => left.relativePath.localeCompare(right.relativePath));
  return { schemaVersion: 1, entries: sorted, sha256: sha256(Buffer.from(JSON.stringify(sorted))),
    entryCount: sorted.length, complete: sorted.length > 0, verifiedForExecution: Boolean(executionGraph),
    preMeasurementSha256: executionGraph?.preMeasurementSha256 || null,
    postMeasurementSha256: executionGraph?.postMeasurementSha256 || null,
    lazyInputs, lazyInputCount: lazyInputs.length,
    lazyInputSha256: sha256(Buffer.from(JSON.stringify(lazyInputs))),
    moduleLoadHashingOverheadMs: executionGraph?.moduleLoadHashingOverheadMs ?? null,
    moduleLoadBound: executionGraph?.moduleLoadBound || null,
    failureCode: executionGraph?.failureCode || null };
}

function compareSourceGraphSnapshots(before, after) {
  if (!before?.complete || !after?.complete || before.sha256 !== after.sha256) {
    throw fixedError('C20_FA_SOURCE_GRAPH_INVALID');
  }
}

function baseReport({ failureCode, sourceGraph, runtime, engine, supervisor, runRootRetained, runRootToken }) {
  const frame = supervisor?.frame;
  const execution = frame?.execution || {};
  return {
    schemaVersion: 1,
    milestone: 'C20-Fa',
    observedAt: new Date().toISOString(),
    authority: false,
    fullRun: false,
    receiptPublished: false,
    productionActivated: false,
    ciAcceptanceClaimed: false,
    outcome: frame?.ok === true && !failureCode ? 'bounded-measurement-observation' : 'failed-or-incomplete',
    failureCode: failureCode || frame?.failureCode || null,
    qualificationScope: 'Linux generated baseline32 and larger4096 workloads through real Gaia capture with pinned native Restic',
    execution: {
      profileWorkerStarted: supervisor?.started === true,
      parentEngineIdentityValidated: Boolean(engine),
      workerEngineIdentityValidated: execution.engineIdentityValidated === true,
      sourceGraphFrozenBeforeMeasurement: execution.sourceGraphFrozenBeforeMeasurement === true,
      sourceGraphVerifiedAfterMeasurement: execution.sourceGraphVerifiedAfterMeasurement === true,
      fullApplicationRecoveryServiceCreated: execution.captureServiceCreated === true,
      captureInvocations: Number.isSafeInteger(execution.captureInvocations) ? execution.captureInvocations : 0,
      coherentSourceCutAttempts: Number.isSafeInteger(execution.coherentSourceCutAttempts) ? execution.coherentSourceCutAttempts : 0,
      coherentSourceCutAcquired: execution.coherentSourceCutAcquired === true,
      realStageApplicationRecoveryDatasetInvocations: Number.isSafeInteger(execution.realStageInvocations)
        ? execution.realStageInvocations : 0,
      resticRepositoriesCreated: Number.isSafeInteger(execution.resticRepositoriesCreated) ? execution.resticRepositoriesCreated : 0,
      nativeResticCommandsObserved: Number.isSafeInteger(execution.resticCommandCount) ? execution.resticCommandCount : 0,
      namedWriterLaunches: Number.isSafeInteger(execution.namedWriterLaunches) ? execution.namedWriterLaunches : 0,
      namedWriterSettlements: Number.isSafeInteger(execution.namedWriterSettlements) ? execution.namedWriterSettlements : 0,
      fixturesCreated: Number.isSafeInteger(execution.fixturesCreated) ? execution.fixturesCreated : 0,
      nativeCaptureSuccessIsNotProductionAuthority: true
    },
    runtime,
    tools: {
      restic: engine ? { pathLabel: engine.pathLabel, version: engine.version,
        sha256: engine.binarySha256, pinnedSha256: RESTIC_PINNED_SHA256,
        sizeBytes: engine.sizeBytes, mode: engine.mode } : null,
      workerResticBinding: frame?.engine || null,
      workerRuntimeBinding: frame?.runtime || null
    },
    sourceGraph,
    workerSupervision: supervisor ? {
      ok: supervisor.ok,
      failureCode: supervisor.failureCode,
      childExitCode: supervisor.childExitCode,
      childSignal: supervisor.childSignal,
      childCloseObserved: supervisor.childCloseObserved,
      ownedProcessGroupVerified: supervisor.ownedProcessGroupVerified,
      ownedProcessGroupQuiescent: supervisor.ownedProcessGroupQuiescent,
      hadOwnedGroupSurvivors: supervisor.hadOwnedGroupSurvivors,
      cleanupSettled: supervisor.cleanupSettled,
      workerWallMs: supervisor.workerWallMs,
      supervisorSampledWorkerPeakRssBytes: supervisor.supervisorSampledWorkerPeakRssBytes,
      supervisorRssSampleCount: supervisor.supervisorRssSampleCount,
      rssScope: supervisor.workerRssScope
    } : null,
    result: frame?.result || null,
    runRoot: { retained: runRootRetained, tokenSha256: runRootToken ? sha256(Buffer.from(runRootToken)) : null },
    limits: { existingRecoveryLimits: EXISTING_LIMITS, changed: false,
      ownerApprovedDeploymentEnvelope: false, universalHardwareClaim: false },
    limitations: [
      'Worker peak RSS covers the supervised Node worker only and excludes Restic and all descendants.',
      'Scratch highwater is sampled regular-file length, not allocated blocks or an exact transient peak.',
      'Physical syscall and device I/O bytes are unmeasured and remain null.',
      'Native SQLite I/O and Restic check/readback child I/O are not counted by JavaScript filesystem wrappers; successful Restic backup summaries are separately reported as engine logical processing bytes.',
      'Measurements are generated-fixture evidence only; no Raspberry Pi or universal performance claim.',
      'No production engine adoption, activation, receipt publication, scheduling, retention, or CI acceptance is claimed.'
    ]
  };
}

function minimalRuntime() {
  return { platform: process.platform, architecture: process.arch, nodeVersion: process.version,
    nodeModuleAbi: process.versions.modules, opensslVersion: process.versions.openssl,
    nodeExecutableSha256: null, nodeExecutableLabel: 'process.execPath (path omitted)',
    packageLockSha256: null, nodePathInputCount: null, nodePathInputsSha256: null };
}

function ensureRequiredDependencies() {
  try { require.resolve('better-sqlite3'); }
  catch (_) { throw fixedError('C20_FA_NODE_PATH_INVALID'); }
}

function emit(stream, text) {
  if (!stream || typeof stream.write !== 'function') return;
  stream.write(`${text}\n`);
}

function makePreflightFailureReport({ code, runtime, sourceGraph, engine }) {
  return baseReport({ failureCode: code, runtime, sourceGraph, engine: engine || null, supervisor: null,
    runRootRetained: false, runRootToken: null });
}

function runtimeBindingMatches(parentRuntime, workerRuntime) {
  const before = workerRuntime?.before;
  const after = workerRuntime?.after;
  return workerRuntime?.stable === true && before && after &&
    before.nodeVersion === parentRuntime.nodeVersion && after.nodeVersion === parentRuntime.nodeVersion &&
    before.nodeExecutableSha256 === parentRuntime.nodeExecutableSha256 &&
    after.nodeExecutableSha256 === parentRuntime.nodeExecutableSha256 &&
    before.packageLockSha256 === parentRuntime.packageLockSha256 &&
    after.packageLockSha256 === parentRuntime.packageLockSha256;
}

function workerEngineBindingMatches(parentEngine, workerEngine) {
  return Boolean(parentEngine && workerEngine?.stable === true &&
    workerEngine.before?.sha256 === parentEngine.binarySha256 &&
    workerEngine.after?.sha256 === parentEngine.binarySha256 &&
    workerEngine.before?.version === parentEngine.version && workerEngine.after?.version === parentEngine.version);
}

function postExecutionSourceEvidence(parentBefore, workerGraph, parentAfter) {
  try {
    compareSourceGraphSnapshots(parentBefore, parentAfter);
    if (!workerGraph?.complete || !workerGraph.verifiedForExecution) throw fixedError('C20_FA_SOURCE_GRAPH_INVALID');
    return mergeSourceGraphs(parentBefore, parentAfter, workerGraph);
  } catch (_) {
    return { complete: false, verifiedForExecution: false,
      preExecution: parentBefore || null, workerReported: workerGraph || null,
      postExecution: parentAfter || null, failureCode: 'C20_FA_SOURCE_GRAPH_INVALID' };
  }
}

async function runProfile({ args = process.argv.slice(2), env = process.env,
  stdout = process.stdout, stderr = process.stderr } = {}) {
  let fixtureRootInfo = null;
  let runRootInfo = null;
  let engine = null;
  let runtime = minimalRuntime();
  let parentGraph = null;
  let parentGraphAfter = null;
  let supervisor = null;
  let failureCode = null;
  let runRootRetained = false;
  let runRootCleanupAllowed = false;
  let executionAttempted = false;
  let reportInfo = null;
  let canWriteReport = false;

  try {
    const parsed = parseArguments(args);
    fixtureRootInfo = validateFixtureRoot(parsed.fixtureRoot);
    canWriteReport = true;
    if (typeof env.BW_C20_TEST_ENGINE_DIR !== 'string' || !env.BW_C20_TEST_ENGINE_DIR) {
      throw fixedError('C20_FA_ENGINE_DIR_REQUIRED');
    }
    validateNodePath(env.NODE_PATH);
    ensureRequiredDependencies();
    runtime = runtimeMetadata({ nodePath: env.NODE_PATH });
    engine = validateEngineDirectory(env.BW_C20_TEST_ENGINE_DIR);
    parentGraph = collectSourceGraph();
    runRootInfo = createRunRoot(fixtureRootInfo.path);
    executionAttempted = true;
    supervisor = await runSupervisedWorker({ fixtureRoot: fixtureRootInfo.path,
      runRoot: runRootInfo.path, engineDir: env.BW_C20_TEST_ENGINE_DIR, nodePath: env.NODE_PATH,
      totalBudgetMs: PROFILE_TOTAL_BUDGET_MS });
    if (!supervisor.ok) failureCode = supervisor.failureCode || 'C20_FA_WORKER_FAILED';
    try { parentGraphAfter = collectSourceGraph(); }
    catch (_) { failureCode = failureCode || 'C20_FA_SOURCE_GRAPH_INVALID'; }
    const workerGraph = supervisor.frame?.sourceGraph;
    const sourceGraph = postExecutionSourceEvidence(parentGraph, workerGraph, parentGraphAfter);
    if (!sourceGraph.complete || !sourceGraph.verifiedForExecution) failureCode = failureCode || 'C20_FA_SOURCE_GRAPH_INVALID';
    const workerRuntime = supervisor.frame?.runtime;
    if (!runtimeBindingMatches(runtime, workerRuntime)) failureCode = failureCode || 'C20_FA_RUNTIME_INPUT_CHANGED';
    if (!workerEngineBindingMatches(engine, supervisor.frame?.engine)) failureCode = failureCode || 'C20_FA_ENGINE_IDENTITY_CHANGED';
    runRootCleanupAllowed = supervisor.ok === true && !failureCode && supervisor.cleanupSettled === true &&
      supervisor.ownedProcessGroupQuiescent === true;
    reportInfo = baseReport({ failureCode, runtime, sourceGraph, engine, supervisor,
      runRootRetained: false, runRootToken: runRootInfo.runToken });
  } catch (error) {
    failureCode = safeFailureCode(error);
    if (executionAttempted || supervisor || runRootInfo) {
      let afterGraph = parentGraphAfter;
      if (!afterGraph) {
        try { afterGraph = collectSourceGraph(); }
        catch (_) { afterGraph = null; }
      }
      const sourceGraph = postExecutionSourceEvidence(parentGraph, supervisor?.frame?.sourceGraph, afterGraph);
      reportInfo = baseReport({ failureCode, runtime, sourceGraph, engine, supervisor,
        runRootRetained: Boolean(runRootInfo), runRootToken: runRootInfo?.runToken || null });
    } else {
      const sourceGraph = parentGraph || sourceGraphFallback();
      reportInfo = makePreflightFailureReport({ code: failureCode, runtime, sourceGraph, engine });
    }
  }

  if (runRootInfo) {
    if (runRootCleanupAllowed) {
      try { removeOwnedRunRoot(fixtureRootInfo.path, runRootInfo); }
      catch (_) { runRootRetained = true; failureCode = failureCode || 'C20_FA_CLEANUP_FAILED'; }
    } else runRootRetained = true;
    reportInfo.runRoot = { retained: runRootRetained,
      tokenSha256: sha256(Buffer.from(runRootInfo.runToken)) };
    reportInfo.failureCode = failureCode || reportInfo.failureCode || null;
    if (runRootRetained) reportInfo.outcome = 'failed-or-incomplete';
  }

  if (!canWriteReport || !fixtureRootInfo) {
    emit(stderr, `C20_FA_FAILED ${failureCode || 'C20_FA_FIXTURE_ROOT_INVALID'}`);
    return 1;
  }

  try {
    reportInfo = { ...reportInfo, reportStorage: 'owner-only-exclusive-sibling' };
    const published = publishReportSibling(fixtureRootInfo.path, reportInfo);
    emit(stdout, `C20_FA_REPORT_WRITTEN ${published.fileName}`);
    return failureCode || supervisor?.ok !== true ? 1 : 0;
  } catch (_) {
    emit(stderr, 'C20_FA_FAILED C20_FA_REPORT_WRITE_FAILED');
    return 1;
  }
}

async function runProfileCli() {
  const status = await runProfile();
  process.exitCode = status;
}

module.exports = Object.freeze({ PROJECT_ROOT, EXISTING_LIMITS, parseArguments, sourceGraphFallback,
  mergeSourceGraphs, compareSourceGraphSnapshots, baseReport, minimalRuntime, ensureRequiredDependencies,
  runtimeBindingMatches, workerEngineBindingMatches, postExecutionSourceEvidence, runProfile, runProfileCli });
