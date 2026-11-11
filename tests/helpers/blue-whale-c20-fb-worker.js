'use strict';

const { validateEngineDirectory, collectSourceGraph, verifySourceGraphClosure,
  runtimeMetadata, safeFailureCode, sha256, validateRunRoot } = require('./blue-whale-c20-fa-policy');
const { runtimeBindingMatches, workerEngineBindingMatches } = require('./blue-whale-c20-fa-profile');
const { closeScenarioFixture, runMutationCli, runScenario, partialScenarioResult } = require('./blue-whale-c20-fb-scenario');
const { validateScenarioEvidence } = require('./blue-whale-c20-fb-evidence');
const Database = require('better-sqlite3');

const FB_EXECUTION_FILES = Object.freeze([
  'package.json',
  'package-lock.json',
  'tests/profiles/blue-whale-c20-fb.profile.js',
  'tests/helpers/blue-whale-c20-fb-profile.js',
  'tests/helpers/blue-whale-c20-fb-worker.js',
  'tests/helpers/blue-whale-c20-fb-scenario.js',
  'tests/helpers/blue-whale-c20-fb-fixture.js',
  'tests/helpers/blue-whale-c20-fb-recovery.js',
  'tests/helpers/blue-whale-c20-fb-faults.js',
  'tests/helpers/blue-whale-c20-fb-evidence.js',
  'tests/helpers/blue-whale-c20-fa-policy.js',
  'tests/helpers/blue-whale-c20-fa-supervisor.js',
  'tests/helpers/blue-whale-c20-fa-profile.js',
  'tests/helpers/blue-whale-c20-fa-report.js',
  'tests/helpers/blue-whale-c20-fa-fixture.js',
  'tests/helpers/blue-whale-c20-fa-fixture-authority.js',
  'tests/helpers/blue-whale-c20-fa-fixture-verify.js',
  'tests/helpers/backup-recovery-installation.js',
  'lib/services/backup-recovery.js',
  'lib/backup-recovery/capture.js',
  'lib/backup-recovery/materialize.js',
  'lib/backup-recovery/completed-job.js',
  'lib/backup-recovery/descriptor.js',
  'lib/backup-recovery/resources.js',
  'lib/backup-engine-restic.js',
  'lib/backup-engine-restic-inspection.js',
  'lib/source-lease.js',
  'scripts/blue-whale-apply-context.js',
  'lib/services/sensor-authority.js',
  'lib/services/keeper-continuity.js'
]);

function safeError(code) { return Object.assign(new Error(code), { code }); }

function preloadExecutionDependencies() {
  try {
    require('../../lib/backup-recovery/capture');
    require('../../lib/backup-recovery/materialize');
    require('../../lib/backup-recovery/completed-job');
    require('../../lib/backup-recovery/descriptor');
    require('../../lib/backup-recovery/resources');
    require('../../lib/backup-engine-restic-inspection');
    require('../../lib/sensor-authority-dla');
    require('../../lib/sensor-authority-dla/source-spec');
    require('../../lib/sensor-authority-dla/codec');
    require('../../lib/sensor-authority-canonical');
    require('../../lib/keeper-continuity-schema');
    require('../../lib/app-data-format-marker-core');
    require('../../lib/trend-window');
    require('../../scripts/blue-whale-apply-context');
    const smokeDb = new Database(':memory:');
    smokeDb.close();
  } catch (_) { throw safeError('C20_FB_DEPENDENCY_INVALID'); }
  return collectSourceGraph({ explicitPaths: FB_EXECUTION_FILES });
}

function emptyGraph() {
  const entries = [];
  return { schemaVersion: 1, complete: false, verifiedForExecution: false, entries,
    sha256: null, entryCount: 0, preMeasurementSha256: null, postMeasurementSha256: null,
    lazyInputs: [], lazyInputCount: 0,
    lazyInputSha256: sha256(Buffer.from(JSON.stringify(entries))), moduleLoadHashingOverheadMs: null,
    moduleLoadBound: null, failureCode: 'C20_FB_SOURCE_GRAPH_INVALID' };
}

function normalizeFailure(error) {
  const code = safeFailureCode(error);
  return code.startsWith('C20_FB_') ? code : 'C20_FB_WORKER_FAILED';
}

function emptyExecution() {
  return { profileWorkerStarted: true, engineIdentityValidated: false,
    sourceGraphFrozenBeforeMeasurement: false, sourceGraphVerifiedAfterMeasurement: false,
    captureServiceCreated: false, captureInvocations: 0, captureReturns: 0,
    coherentSourceCutAttempts: 0, coherentSourceCutAcquired: false, realStageInvocations: 0,
    resticRepositoriesCreated: 0, namedWriterLaunches: 0, namedWriterSettlements: 0,
    fixturesCreated: 0, nativeReconstructionCases: 0, independentReadbackCases: 0 };
}

function runtimeStable(before, after) {
  return Boolean(before && after && runtimeBindingMatches(before, {
    stable: JSON.stringify(before) === JSON.stringify(after), before, after }));
}

async function runWorker() {
  const execution = emptyExecution();
  let graphBefore = null, graphAfter = null, sourceGraph = emptyGraph();
  let engineBefore = null, engineAfter = null, runtimeBefore = null, runtimeAfter = null;
  let scenario = null, failureCode = null, cleanupSettled = false, preloadedGraph = null;
  try {
    if (process.platform !== 'linux' || process.argv.length !== 2) throw safeError('C20_FB_PROFILE_USAGE_INVALID');
    preloadedGraph = preloadExecutionDependencies();
    validateRunRoot(process.env.C20_FA_RUN_ROOT, process.env.C20_FA_FIXTURE_ROOT);
    engineBefore = validateEngineDirectory(process.env.C20_FA_ENGINE_DIR);
    runtimeBefore = runtimeMetadata({ nodePath: process.env.NODE_PATH });
    execution.engineIdentityValidated = true;
    graphBefore = collectSourceGraph({ explicitPaths: FB_EXECUTION_FILES });
    if (preloadedGraph.sha256 !== graphBefore.sha256) throw safeError('C20_FB_SOURCE_GRAPH_INVALID');
    execution.sourceGraphFrozenBeforeMeasurement = true;
    const runRoot = process.env.C20_FA_RUN_ROOT;
    const engine = engineBefore;
    scenario = await runScenario(runRoot, engine, execution);
    if (!validateScenarioEvidence(scenario)) throw safeError('C20_FB_SCENARIO_EVIDENCE_INVALID');
    execution.nativeReconstructionCases = scenario.caseCount;
    execution.independentReadbackCases = scenario.cases.filter(item => item.completedJobReadBack === true).length;
  } catch (error) {
    failureCode = normalizeFailure(error);
    scenario = partialScenarioResult();
    execution.nativeReconstructionCases = scenario?.caseCount || 0;
    execution.independentReadbackCases = scenario?.cases?.filter(item => item.completedJobReadBack === true).length || 0;
  }
  finally {
    cleanupSettled = await closeScenarioFixture();
    if (!cleanupSettled) failureCode = failureCode || 'C20_FB_FIXTURE_CLOSE_FAILED';
    if (graphBefore) {
      try { graphAfter = collectSourceGraph({ explicitPaths: FB_EXECUTION_FILES }); }
      catch (_) { failureCode = failureCode || 'C20_FB_SOURCE_GRAPH_INVALID'; }
      sourceGraph = graphAfter ? verifySourceGraphClosure(graphBefore, graphAfter) : emptyGraph();
      execution.sourceGraphVerifiedAfterMeasurement = sourceGraph.verifiedForExecution === true;
      if (!execution.sourceGraphVerifiedAfterMeasurement) failureCode = failureCode || 'C20_FB_SOURCE_GRAPH_INVALID';
    }
    if (runtimeBefore) {
      try { runtimeAfter = runtimeMetadata({ nodePath: process.env.NODE_PATH }); }
      catch (_) { failureCode = failureCode || 'C20_FB_RUNTIME_INPUT_CHANGED'; }
      if (!runtimeStable(runtimeBefore, runtimeAfter)) failureCode = failureCode || 'C20_FB_RUNTIME_INPUT_CHANGED';
    }
    if (engineBefore) {
      try { engineAfter = validateEngineDirectory(process.env.C20_FA_ENGINE_DIR); }
      catch (_) { failureCode = failureCode || 'C20_FB_ENGINE_IDENTITY_CHANGED'; }
      if (!workerEngineBindingMatches(engineBefore, engineAfter ? {
        stable: engineBefore.binarySha256 === engineAfter.binarySha256 && engineBefore.version === engineAfter.version,
        before: { sha256: engineBefore.binarySha256, version: engineBefore.version },
        after: { sha256: engineAfter.binarySha256, version: engineAfter.version }
      } : null)) failureCode = failureCode || 'C20_FB_ENGINE_IDENTITY_CHANGED';
    }
  }
  const frame = { type: 'result', version: 1, ok: !failureCode && scenario?.status === 'complete' &&
    validateScenarioEvidence(scenario) && cleanupSettled,
    cleanupSettled, failureCode: failureCode || null,
    result: scenario || { status: 'failed-or-incomplete', caseCount: 0, cases: [] }, execution,
    runtime: { before: runtimeBefore, after: runtimeAfter, stable: runtimeStable(runtimeBefore, runtimeAfter) },
    engine: { before: engineBefore ? { pathLabel: engineBefore.pathLabel, version: engineBefore.version,
      sha256: engineBefore.binarySha256, sizeBytes: engineBefore.sizeBytes, mode: engineBefore.mode } : null,
    after: engineAfter ? { pathLabel: engineAfter.pathLabel, version: engineAfter.version,
      sha256: engineAfter.binarySha256, sizeBytes: engineAfter.sizeBytes, mode: engineAfter.mode } : null,
    stable: Boolean(engineBefore && engineAfter && engineBefore.binarySha256 === engineAfter.binarySha256 &&
      engineBefore.version === engineAfter.version && engineBefore.sizeBytes === engineAfter.sizeBytes && engineBefore.mode === engineAfter.mode) },
    sourceGraph };
  process.stdout.write(`${JSON.stringify(frame)}\n`);
  process.exitCode = frame.ok ? 0 : 1;
}

async function main() {
  if (process.argv[2] === '--mutate-fixture') {
    process.exitCode = runMutationCli(process.argv.slice(3));
    return;
  }
  await runWorker();
}

if (require.main === module) main().catch(() => {
  const frame = { type: 'result', version: 1, ok: false, cleanupSettled: false,
    failureCode: 'C20_FB_WORKER_FAILED', result: { status: 'failed-or-incomplete', caseCount: 0, cases: [] },
    execution: emptyExecution(), runtime: { before: null, after: null, stable: false },
    engine: { before: null, after: null, stable: false }, sourceGraph: emptyGraph() };
  process.stdout.write(`${JSON.stringify(frame)}\n`);
  process.exitCode = 1;
});

module.exports = Object.freeze({ FB_EXECUTION_FILES, preloadExecutionDependencies, emptyGraph,
  normalizeFailure, emptyExecution, runtimeStable, runWorker, main });
