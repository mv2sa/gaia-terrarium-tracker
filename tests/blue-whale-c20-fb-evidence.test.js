'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { CASE_IDS, REFUSALS, validateScenarioEvidence } = require('./helpers/blue-whale-c20-fb-evidence');

function digest(char) { return char.repeat(64); }

function point(char) {
  return { pointIdSha256: digest(char), appNativeIdSha256: digest(String.fromCharCode(char.charCodeAt(0) + 1)),
    mediaNativeIdSha256: digest(String.fromCharCode(char.charCodeAt(0) + 2)),
    manifestSha256: digest(String.fromCharCode(char.charCodeAt(0) + 3)),
    sourceCutoff: '2026-10-16T12:00:00.000Z', compatibilityStrategy: 'B' };
}

function restoration(caseId) {
  return { caseId, outcome: 'complete-independent-readback', completedJobReadBack: true,
    pointDescriptorBound: true, ordinaryFiles: { files: 8, bytes: 2048 },
    logicalNotes: { documents: 3, authorityFieldsMatched: true },
    profileFiles: { files: 2, bytes: 512 }, mediaFiles: { files: 3, bytes: 1200 },
    authority: { tableCount: 41, rowCount: 40 },
    continuity: { authorityDocumentValid: true, stableReaderMatched: true, events: 1 }, exclusionsVerified: true };
}

function completeEvidence() {
  const descriptors = { A: point('a'), B: point('5') };
  const cases = CASE_IDS.map(caseId => ({ caseId, outcome: 'pending' }));
  const set = (id, value) => Object.assign(cases[CASE_IDS.indexOf(id)], value);
  set('capture-A', { outcome: 'complete-pair-published', point: descriptors.A, independentExpectationSha256: digest('1') });
  set('capture-B', { outcome: 'complete-pair-published', point: descriptors.B, independentExpectationSha256: digest('2') });
  for (const id of ['reconstruct-A-after-B', 'reconstruct-B', 'reconstruct-A-after-faults']) Object.assign(
    cases[CASE_IDS.indexOf(id)], restoration(id));
  for (const [id, [refusalCode, boundary]] of Object.entries(REFUSALS)) set(id,
    { outcome: 'refused-as-required', refusalCode, boundary, boundaryReached: true });
  set('failed-capture-readback', { outcome: 'incomplete-no-point',
    refusalCode: 'C20_FB_READBACK_FAILURE_REFUSED', boundary: 'native-capture-readback',
    boundaryReached: true, noCompletePointReturned: true, originalPointRetained: true });
  set('failed-reconstruction', { outcome: 'incomplete-no-completed-job',
    refusalCode: 'C20_FB_RECONSTRUCTION_FAILURE_REFUSED', boundary: 'native-restore-extraction',
    boundaryReached: true, noCompletedJob: true });
  return { status: 'complete', caseCount: CASE_IDS.length, cases, pointDescriptors: descriptors,
    independentExpectations: { A: digest('1'), B: digest('2') },
    temporalSeparation: { sourceChangedOnlyBetweenCuts: true, ordinaryMediaAndAuthorityChanged: true,
      originalADescriptorImmutableAfterB: true, AReconstructedAfterFaults: true },
    sourceAndSentinelProtected: true, sourceAccessGuard: { guardedOperations: 16, sourceAccessAttempts: 0 } };
}

function profileDecisionFixture(scenario) {
  const cleanup = jest.fn();
  const publish = jest.fn(() => ({ fileName: 'generated-fb-report.json' }));
  const graph = { complete: true, verifiedForExecution: true };
  const supervisor = { started: true, ok: true, cleanupSettled: true,
    ownedProcessGroupQuiescent: true, frame: { ok: true, result: scenario, execution: {} } };
  const policy = require('./helpers/blue-whale-c20-fa-policy');
  const dependencies = {
    './blue-whale-c20-fa-policy': { ...policy,
      validateFixtureRoot: value => ({ path: value }), validateNodePath: () => {},
      createRunRoot: () => ({ path: '/private/generated-fb/run', runToken: 'generated-fb-token' }),
      removeOwnedRunRoot: cleanup, validateEngineDirectory: () => ({}),
      collectSourceGraph: () => graph, runtimeMetadata: () => ({}) },
    './blue-whale-c20-fa-supervisor': { PROFILE_TOTAL_BUDGET_MS: 900000,
      FB_WORKER_PATH: '/private/generated-fb-worker.js', runSupervisedWorker: async () => supervisor },
    './blue-whale-c20-fa-report': { publishReportSibling: publish },
    './blue-whale-c20-fb-worker': { FB_EXECUTION_FILES: [] },
    './blue-whale-c20-fb-evidence': { validateScenarioEvidence },
    './blue-whale-c20-fa-profile': { runtimeBindingMatches: () => true,
      workerEngineBindingMatches: () => true, postExecutionSourceEvidence: () => graph }
  };
  const controlledRequire = name => {
    if (!Object.hasOwn(dependencies, name)) throw new Error('Unexpected profile dependency');
    return dependencies[name];
  };
  controlledRequire.resolve = name => {
    if (name === 'better-sqlite3') return require.resolve('better-sqlite3');
    throw new Error('Unexpected profile dependency resolution');
  };
  const entry = require.resolve('./helpers/blue-whale-c20-fb-profile');
  const moduleObject = { exports: {} };
  vm.runInNewContext(fs.readFileSync(entry, 'utf8'), {
    require: controlledRequire, module: moduleObject, exports: moduleObject.exports,
    process, Buffer
  }, { filename: path.basename(entry) });
  const run = () => moduleObject.exports.runProfile({ args: ['--fixture-root', '/private/generated-fb'],
    env: { BW_C20_TEST_ENGINE_DIR: '/private/generated-engine' },
    stdout: { write() {} }, stderr: { write() {} } });
  return { run, cleanup, publish };
}

test('only the exact complete Fb matrix with independent positive proof can qualify', () => {
  expect(validateScenarioEvidence(completeEvidence())).toBe(true);
});

test('CLI retains the run root and exits nonzero when an ok worker omits required case evidence', async () => {
  const runner = profileDecisionFixture({ status: 'complete', caseCount: 15, cases: [] });
  await expect(runner.run()).resolves.toBe(1);
  expect(runner.cleanup).not.toHaveBeenCalled();
  expect(runner.publish).toHaveBeenCalledWith('/private/generated-fb', expect.objectContaining({
    outcome: 'failed-or-incomplete', failureCode: 'C20_FB_SCENARIO_EVIDENCE_INVALID',
    runRoot: expect.objectContaining({ retained: true })
  }), undefined, 'C20-Fb');
});

test('CLI permits cleanup and zero exit for the complete independently validated scenario', async () => {
  const runner = profileDecisionFixture(completeEvidence());
  await expect(runner.run()).resolves.toBe(0);
  expect(runner.cleanup).toHaveBeenCalledTimes(1);
  expect(runner.publish).toHaveBeenCalledWith('/private/generated-fb', expect.objectContaining({
    outcome: 'generated-retained-point-qualified', failureCode: null,
    runRoot: expect.objectContaining({ retained: false })
  }), undefined, 'C20-Fb');
});

test.each([
  ['empty', value => { value.cases = []; }],
  ['missing', value => { value.cases.pop(); value.caseCount -= 1; }],
  ['duplicate', value => { value.cases[4].caseId = value.cases[3].caseId; }],
  ['wrong positive outcome', value => { value.cases[2].outcome = 'refused-as-required'; }],
  ['wrong refusal outcome', value => { value.cases[4].outcome = 'complete-independent-readback'; }],
  ['missing source guard evidence', value => { value.sourceAccessGuard.sourceAccessAttempts = 1; }]
])('incomplete or contradictory Fb evidence cannot qualify (%s)', (_label, mutate) => {
  const value = completeEvidence();
  mutate(value);
  expect(validateScenarioEvidence(value)).toBe(false);
});
