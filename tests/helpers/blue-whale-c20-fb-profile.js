'use strict';

const {
  PROJECT_ROOT, RESTIC_PINNED_SHA256, fixedError, safeFailureCode, sha256,
  validateFixtureRoot, createRunRoot, removeOwnedRunRoot, validateEngineDirectory,
  validateNodePath, collectSourceGraph, runtimeMetadata
} = require('./blue-whale-c20-fa-policy');
const { PROFILE_TOTAL_BUDGET_MS, runSupervisedWorker, FB_WORKER_PATH } = require('./blue-whale-c20-fa-supervisor');
const { publishReportSibling } = require('./blue-whale-c20-fa-report');
const { FB_EXECUTION_FILES } = require('./blue-whale-c20-fb-worker');
const { runtimeBindingMatches, workerEngineBindingMatches, postExecutionSourceEvidence } = require('./blue-whale-c20-fa-profile');
const { validateScenarioEvidence } = require('./blue-whale-c20-fb-evidence');

const EXISTING_LIMITS = Object.freeze({ maxPayloadEntries: 5000,
  maxFileBytes: 50 * 1024 * 1024, maxAggregatePayloadBytes: 512 * 1024 * 1024,
  maxPrivateSnapshotBytes: 512 * 1024 * 1024, maxScratchBytes: 2 * 1024 * 1024 * 1024,
  maxOperationMs: 120000 });

function parseArguments(args) {
  if (!Array.isArray(args) || args.length !== 2 || args[0] !== '--fixture-root' ||
      typeof args[1] !== 'string' || !args[1]) throw fixedError('C20_FB_PROFILE_USAGE_INVALID');
  return Object.freeze({ fixtureRoot: args[1] });
}

function minimalRuntime() {
  return { platform: process.platform, architecture: process.arch, nodeVersion: process.version,
    nodeModuleAbi: process.versions.modules, opensslVersion: process.versions.openssl,
    nodeExecutableSha256: null, nodeExecutableLabel: 'process.execPath (path omitted)',
    packageLockSha256: null, nodePathInputCount: null, nodePathInputsSha256: null };
}

function safeProfileFailure(error) {
  const code = safeFailureCode(error);
  if (code.startsWith('C20_FB_')) return code;
  if (code === 'C20_FA_ENGINE_DIR_REQUIRED') return 'C20_FB_ENGINE_DIR_REQUIRED';
  if (code.includes('ENGINE')) return 'C20_FB_ENGINE_DIR_INVALID';
  if (code.includes('NODE_PATH')) return 'C20_FB_NODE_PATH_INVALID';
  if (code.includes('SOURCE_GRAPH')) return 'C20_FB_SOURCE_GRAPH_INVALID';
  return 'C20_FB_WORKER_FAILED';
}

function sourceGraphFallback() {
  try { return { ...collectSourceGraph({ explicitPaths: FB_EXECUTION_FILES }), complete: true }; }
  catch (_) {
    return { schemaVersion: 1, complete: false, verifiedForExecution: false, entries: [],
      sha256: null, entryCount: 0, preMeasurementSha256: null, postMeasurementSha256: null,
      lazyInputs: [], lazyInputCount: 0, lazyInputSha256: sha256(Buffer.from('[]')),
      moduleLoadHashingOverheadMs: null, moduleLoadBound: null, failureCode: 'C20_FB_SOURCE_GRAPH_INVALID' };
  }
}

function buildReport({ failureCode, sourceGraph, runtime, engine, supervisor, runRootRetained, runRootToken }) {
  const frame = supervisor?.frame;
  const execution = frame?.execution || {};
  const scenarioQualified = validateScenarioEvidence(frame?.result);
  return { schemaVersion: 1, milestone: 'C20-Fb', observedAt: new Date().toISOString(),
    authority: false, fullRun: false, receiptPublished: false, productionActivated: false,
    ciAcceptanceClaimed: false,
    outcome: frame?.ok === true && !failureCode && scenarioQualified ? 'generated-retained-point-qualified' : 'failed-or-incomplete',
    failureCode: failureCode || (frame?.ok === true && !scenarioQualified
      ? 'C20_FB_SCENARIO_EVIDENCE_INVALID' : frame?.failureCode) || null,
    qualificationScope: 'Generated multi-terrarium C20-Fb capture A/B and retained-point reconstruction through pinned native Restic.',
    execution: { profileWorkerStarted: supervisor?.started === true,
      parentEngineIdentityValidated: Boolean(engine), workerEngineIdentityValidated: execution.engineIdentityValidated === true,
      sourceGraphFrozenBeforeScenario: execution.sourceGraphFrozenBeforeMeasurement === true,
      sourceGraphVerifiedAfterScenario: execution.sourceGraphVerifiedAfterMeasurement === true,
      fullApplicationRecoveryServiceCreated: execution.captureServiceCreated === true,
      captureInvocations: Number.isSafeInteger(execution.captureInvocations) ? execution.captureInvocations : 0,
      captureReturns: Number.isSafeInteger(execution.captureReturns) ? execution.captureReturns : 0,
      coherentSourceCutAttempts: Number.isSafeInteger(execution.coherentSourceCutAttempts) ? execution.coherentSourceCutAttempts : 0,
      coherentSourceCutAcquired: execution.coherentSourceCutAcquired === true,
      realStageInvocations: Number.isSafeInteger(execution.realStageInvocations) ? execution.realStageInvocations : 0,
      namedWriterLaunches: Number.isSafeInteger(execution.namedWriterLaunches) ? execution.namedWriterLaunches : 0,
      namedWriterSettlements: Number.isSafeInteger(execution.namedWriterSettlements) ? execution.namedWriterSettlements : 0,
      fixtureCount: Number.isSafeInteger(execution.fixturesCreated) ? execution.fixturesCreated : 0,
      nativeReconstructionCases: Number.isSafeInteger(execution.nativeReconstructionCases) ? execution.nativeReconstructionCases : 0,
      independentReadbackCases: Number.isSafeInteger(execution.independentReadbackCases) ? execution.independentReadbackCases : 0,
      nativePointPublicationIsNotProductionAuthority: true },
    runtime,
    tools: { restic: engine ? { pathLabel: engine.pathLabel, version: engine.version,
      sha256: engine.binarySha256, pinnedSha256: RESTIC_PINNED_SHA256,
      sizeBytes: engine.sizeBytes, mode: engine.mode } : null,
    workerResticBinding: frame?.engine || null, workerRuntimeBinding: frame?.runtime || null },
    sourceGraph,
    workerSupervision: supervisor ? { ok: supervisor.ok, failureCode: supervisor.failureCode,
      childExitCode: supervisor.childExitCode, childSignal: supervisor.childSignal,
      childCloseObserved: supervisor.childCloseObserved, ownedProcessGroupVerified: supervisor.ownedProcessGroupVerified,
      ownedProcessGroupQuiescent: supervisor.ownedProcessGroupQuiescent,
      hadOwnedGroupSurvivors: supervisor.hadOwnedGroupSurvivors, cleanupSettled: supervisor.cleanupSettled,
      workerWallMs: supervisor.workerWallMs,
      supervisorSampledWorkerPeakRssBytes: supervisor.supervisorSampledWorkerPeakRssBytes,
      supervisorRssSampleCount: supervisor.supervisorRssSampleCount,
      rssScope: supervisor.workerRssScope } : null,
    result: frame?.result || null,
    runRoot: { retained: runRootRetained, tokenSha256: runRootToken ? sha256(Buffer.from(runRootToken)) : null },
    limits: { existingRecoveryLimits: EXISTING_LIMITS, changed: false,
      authority: false, fullRun: false },
    limitations: ['Generated fixture evidence only; no live data, hardware, deployment, engine adoption, or universal performance claim.',
      'Worker RSS is the supervised Node process only and excludes Restic and descendants.',
      'No full CI acceptance, receipt publication, production activation, scheduling, or retention authority is claimed.'] };
}

function minimalFailureReport(code, runtime, graph, engine) {
  return buildReport({ failureCode: code, runtime, sourceGraph: graph, engine, supervisor: null,
    runRootRetained: false, runRootToken: null });
}

function emit(stream, text) {
  if (stream && typeof stream.write === 'function') stream.write(`${text}\n`);
}

async function runProfile({ args = process.argv.slice(2), env = process.env,
  stdout = process.stdout, stderr = process.stderr } = {}) {
  let fixtureRootInfo = null, runRootInfo = null, engine = null, runtime = minimalRuntime();
  let parentGraph = null, parentGraphAfter = null, supervisor = null, failureCode = null;
  let canWriteReport = false, cleanupAllowed = false, runRootRetained = false, reportInfo = null;
  try {
    const parsed = parseArguments(args);
    fixtureRootInfo = validateFixtureRoot(parsed.fixtureRoot);
    canWriteReport = true;
    if (typeof env.BW_C20_TEST_ENGINE_DIR !== 'string' || !env.BW_C20_TEST_ENGINE_DIR) throw fixedError('C20_FB_ENGINE_DIR_REQUIRED');
    validateNodePath(env.NODE_PATH);
    try { require.resolve('better-sqlite3'); }
    catch (_) { throw fixedError('C20_FB_DEPENDENCY_INVALID'); }
    runtime = runtimeMetadata({ nodePath: env.NODE_PATH });
    engine = validateEngineDirectory(env.BW_C20_TEST_ENGINE_DIR);
    parentGraph = collectSourceGraph({ explicitPaths: FB_EXECUTION_FILES });
    runRootInfo = createRunRoot(fixtureRootInfo.path);
    supervisor = await runSupervisedWorker({ fixtureRoot: fixtureRootInfo.path, runRoot: runRootInfo.path,
      engineDir: env.BW_C20_TEST_ENGINE_DIR, nodePath: env.NODE_PATH,
      totalBudgetMs: PROFILE_TOTAL_BUDGET_MS, workerPath: FB_WORKER_PATH });
    if (!supervisor.ok) failureCode = safeProfileFailure({ code: supervisor.failureCode });
    try { parentGraphAfter = collectSourceGraph({ explicitPaths: FB_EXECUTION_FILES }); }
    catch (_) { failureCode = failureCode || 'C20_FB_SOURCE_GRAPH_INVALID'; }
    const sourceGraph = postExecutionSourceEvidence(parentGraph, supervisor.frame?.sourceGraph, parentGraphAfter);
    if (!sourceGraph.complete || !sourceGraph.verifiedForExecution) failureCode = failureCode || 'C20_FB_SOURCE_GRAPH_INVALID';
    if (!runtimeBindingMatches(runtime, supervisor.frame?.runtime)) failureCode = failureCode || 'C20_FB_RUNTIME_INPUT_CHANGED';
    if (!workerEngineBindingMatches(engine, supervisor.frame?.engine)) failureCode = failureCode || 'C20_FB_ENGINE_IDENTITY_CHANGED';
    if (supervisor.ok && !validateScenarioEvidence(supervisor.frame?.result)) {
      failureCode = failureCode || 'C20_FB_SCENARIO_EVIDENCE_INVALID';
    }
    reportInfo = buildReport({ failureCode, sourceGraph, runtime, engine, supervisor,
      runRootRetained: false, runRootToken: runRootInfo.runToken });
    failureCode = failureCode || reportInfo.failureCode;
    cleanupAllowed = supervisor.ok === true && !failureCode &&
      reportInfo.outcome === 'generated-retained-point-qualified' && supervisor.cleanupSettled === true &&
      supervisor.ownedProcessGroupQuiescent === true;
  } catch (error) {
    failureCode = safeProfileFailure(error);
    const graph = parentGraph || sourceGraphFallback();
    reportInfo = minimalFailureReport(failureCode, runtime, graph, engine);
  }

  if (runRootInfo) {
    if (cleanupAllowed) {
      try { removeOwnedRunRoot(fixtureRootInfo.path, runRootInfo); }
      catch (_) { runRootRetained = true; failureCode = failureCode || 'C20_FB_CLEANUP_FAILED'; }
    } else runRootRetained = true;
    reportInfo.runRoot = { retained: runRootRetained, tokenSha256: sha256(Buffer.from(runRootInfo.runToken)) };
    reportInfo.failureCode = failureCode || reportInfo.failureCode || null;
    if (runRootRetained) reportInfo.outcome = 'failed-or-incomplete';
  }
  if (!canWriteReport || !fixtureRootInfo) {
    emit(stderr, `C20_FB_FAILED ${failureCode || 'C20_FB_PROFILE_USAGE_INVALID'}`);
    return 1;
  }
  try {
    const published = publishReportSibling(fixtureRootInfo.path,
      { ...reportInfo, reportStorage: 'owner-only-exclusive-sibling' }, undefined, 'C20-Fb');
    emit(stdout, `C20_FB_REPORT_WRITTEN ${published.fileName}`);
    return failureCode || reportInfo.failureCode || reportInfo.outcome !== 'generated-retained-point-qualified' ||
      supervisor?.ok !== true ? 1 : 0;
  } catch (_) {
    emit(stderr, 'C20_FB_FAILED C20_FA_REPORT_WRITE_FAILED');
    return 1;
  }
}

async function runProfileCli() {
  const status = await runProfile();
  process.exitCode = status;
}

module.exports = Object.freeze({ PROJECT_ROOT, FB_WORKER_PATH, EXISTING_LIMITS, parseArguments,
  minimalRuntime, safeProfileFailure, sourceGraphFallback, buildReport, runProfile, runProfileCli });
