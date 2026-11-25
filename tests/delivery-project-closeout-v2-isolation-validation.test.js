'use strict';

const path = require('path');
const isolation = require('./helpers/delivery-project-closeout-v2-isolation');
const { runStage, safeFailureEvidence } = require('./helpers/delivery-project-closeout-v2-isolation-validation');

const scenarioId = 'public-cli-hook';
const sourcePath = path.join(path.resolve(__dirname, '..'), isolation.SOURCE_RELATIVE);

function jestSummary(status = 'passed') {
  return { success: true, numPassedTests: status === 'passed' ? 1 : 0,
    numFailedTests: status === 'failed' ? 1 : 0, numPendingTests: 0, numRuntimeErrorTestSuites: 0,
    testResults: [{ name: sourcePath, assertionResults: [{
      fullName: isolation.SCENARIOS[scenarioId].fullName, status, invocations: status === 'passed' ? 1 : 0
    }] }] };
}

function failureState(events) {
  return { scenarioId, closeSeen: false, cleanup: 'confirmed', watchdogFired: false, hardExpired: false,
    bodyComplete: false, scenarioComplete: false, completion: { body: null, scenario: null },
    phases: [], masks: [], groups: new Map(), witness: { append: event => events.push(event) } };
}

function qualifiedResultState(events, stdout) {
  return { ...failureState(events), closeSeen: true, bodyComplete: true, scenarioComplete: true,
    completion: { body: { loadedCount: 0, loadedSha256: '-'}, scenario: {} }, closeAtMs: 1,
    closeInfo: { code: 0, signal: null }, admission: { sourcePath }, stdout };
}

function classificationOf(action) {
  try { action(); } catch (error) { return error.validationClassification; }
  return null;
}

describe('owned-result validation diagnostics', () => {
  test('distinguishes bounded framing and summary failures with fixed classifications', () => {
    const valid = JSON.stringify(jestSummary());
    const cases = [
      [Buffer.from([0xff]), 'invalid-utf8'],
      ['{broken', 'invalid-json'],
      [`${valid} trailing-frame`, 'trailing-data'],
      [`banner\n${valid}`, 'invalid-json'],
      [`\u001b[32m${valid}\u001b[0m`, 'invalid-json'],
      [Buffer.alloc(isolation.MAX_JEST_OUTPUT_BYTES + 1), 'oversize']
    ];
    for (const [output, expected] of cases) {
      expect(classificationOf(() => isolation.parseJestOutput(output, scenarioId, sourcePath))).toBe(expected);
    }

    expect(classificationOf(() => isolation.summarizeJestReport(null, scenarioId, sourcePath)))
      .toBe('malformed-summary');
    const wrongFile = jestSummary();
    wrongFile.testResults[0].name = `${sourcePath}.other`;
    expect(classificationOf(() => isolation.summarizeJestReport(wrongFile, scenarioId, sourcePath)))
      .toBe('file-identity');
    const raw = jestSummary();
    raw.testResults[0].assertionResults[0].actual = 'RAW_RESULT_SENTINEL';
    expect(classificationOf(() => isolation.summarizeJestReport(raw, scenarioId, sourcePath)))
      .toBe('raw-fields');
    expect(classificationOf(() => isolation.summarizeJestReport(jestSummary('failed'), scenarioId, sourcePath)))
      .toBe('exact-case');
  });

  test('records only fixed stage data and rethrows the original failure unchanged', async () => {
    const settlementEvents = [];
    const settlement = failureState(settlementEvents);
    await expect(isolation.validateOwnedResultForTest(settlement, {}, { hardExpired: () => false }))
      .rejects.toThrow('Owned child settlement or exit did not qualify.');
    expect(isolation.safeEvidenceForTest(settlement).validationFailure)
      .toEqual({ stage: 'settlement', classification: 'settlement' });

    const decodeEvents = [], decode = qualifiedResultState(decodeEvents, Buffer.from([0xff]));
    await expect(isolation.validateOwnedResultForTest(decode, {}, { hardExpired: () => false }))
      .rejects.toThrow('Owned child Jest output is not valid UTF-8.');
    expect(isolation.safeEvidenceForTest(decode).validationFailure)
      .toEqual({ stage: 'json-decode', classification: 'invalid-utf8' });
    const summaryEvents = [], summary = qualifiedResultState(summaryEvents, JSON.stringify(jestSummary('failed')));
    await expect(isolation.validateOwnedResultForTest(summary, {}, { hardExpired: () => false }))
      .rejects.toThrow('Owned child did not execute exactly one passing selected case.');
    expect(isolation.safeEvidenceForTest(summary).validationFailure)
      .toEqual({ stage: 'summary-validation', classification: 'exact-case' });

    const sentinel = 'RAW_RESULT_SENTINEL:/private/source.js:animal-payload';
    const events = [], state = failureState(events), original = new Error(sentinel);
    original.validationClassification = sentinel;
    let caught;
    try { runStage(state, 'map-read', 'map-read', () => { throw original; }); }
    catch (error) { caught = error; }

    expect(caught).toBe(original);
    expect(isolation.safeEvidenceForTest(state).validationFailure)
      .toEqual({ stage: 'map-read', classification: 'map-read' });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: 'validation-failure', stage: 'map-read', classification: 'map-read' });
    const persisted = JSON.stringify({ evidence: isolation.safeEvidenceForTest(state), events });
    expect(persisted).not.toContain(sentinel);
    expect(persisted).not.toMatch(/"(?:message|stack|stdout|output|error|data)"\s*:/iu);
  });

  test('startup failure cannot qualify even with otherwise successful settlement and completion', async () => {
    const events = [], state = qualifiedResultState(events, JSON.stringify(jestSummary()));
    state.startupDiagnostic = { pid: 1234, scenarioId, phase: 'childstartup', stage: 'connect', category: 'unknown' };
    await expect(isolation.validateOwnedResultForTest(state, {}, { hardExpired: () => false }))
      .rejects.toThrow('Owned child settlement or exit did not qualify.');
    expect(state.validationFailure).toEqual({ stage: 'settlement', classification: 'settlement' });
  });

  test('preparation failure metadata is restricted to registered fixed stages', () => {
    const canary = 'PRIVATE_PREPARATION_CANARY:/private/source/path';
    const state = { validationFailure: { stage: 'prepare-jest-config', classification: 'preparation',
      message: canary, stack: canary, cause: canary } };
    expect(safeFailureEvidence(state)).toEqual({ validationFailure: {
      stage: 'prepare-jest-config', classification: 'preparation'
    } });
    expect(JSON.stringify(safeFailureEvidence(state))).not.toContain(canary);

    state.validationFailure = { stage: 'prepare-arbitrary-value', classification: 'preparation', message: canary };
    expect(safeFailureEvidence(state)).toEqual({});
    expect(() => runStage(state, 'prepare-arbitrary-value', 'preparation', () => undefined))
      .toThrow('Owned validation stage is invalid.');
    expect(safeFailureEvidence(state)).toEqual({});
  });

  test('reads changing synchronous preparation classification metadata once', () => {
    const canary = 'PRIVATE_PREPARATION_CANARY:/private/source/path';
    const events = [], state = failureState(events), original = new Error('private failure');
    let reads = 0, caught;
    Object.defineProperty(original, 'validationClassification', {
      get() { reads++; return reads === 1 ? 'preparation' : canary; }
    });

    try { runStage(state, 'prepare-source', 'preparation', () => { throw original; }); }
    catch (error) { caught = error; }

    expect(reads).toBe(1);
    expect(caught).toBe(original);
    expect(safeFailureEvidence(state)).toEqual({ validationFailure: {
      stage: 'prepare-source', classification: 'preparation'
    } });
    expect(events).toEqual([expect.objectContaining({ kind: 'validation-failure',
      stage: 'prepare-source', classification: 'preparation' })]);
    expect(JSON.stringify({ evidence: safeFailureEvidence(state), events })).not.toContain(canary);
  });

  test('reads changing awaited asynchronous preparation classification metadata once', async () => {
    const canary = 'PRIVATE_PREPARATION_CANARY:/private/source/path';
    const events = [], state = failureState(events), original = new Error('private failure');
    let reads = 0;
    Object.defineProperty(original, 'validationClassification', {
      get() { reads++; return reads === 1 ? 'preparation' : canary; }
    });

    let caught;
    try {
      await runStage(state, 'prepare-jest-config', 'preparation', async () => { throw original; });
    } catch (error) { caught = error; }

    expect(reads).toBe(1);
    expect(caught).toBe(original);
    expect(safeFailureEvidence(state)).toEqual({ validationFailure: {
      stage: 'prepare-jest-config', classification: 'preparation'
    } });
    expect(events).toEqual([expect.objectContaining({ kind: 'validation-failure',
      stage: 'prepare-jest-config', classification: 'preparation' })]);
    expect(JSON.stringify({ evidence: safeFailureEvidence(state), events })).not.toContain(canary);
  });

  test('falls back to the fixed preparation classification when metadata access throws', async () => {
    const events = [], state = failureState(events), original = new Error('private failure');
    let reads = 0, caught;
    Object.defineProperty(original, 'validationClassification', {
      get() { reads++; throw new Error('metadata getter failure'); }
    });

    try {
      await runStage(state, 'prepare-coverage-provider', 'preparation', async () => { throw original; });
    } catch (error) { caught = error; }

    expect(reads).toBe(1);
    expect(caught).toBe(original);
    expect(safeFailureEvidence(state)).toEqual({ validationFailure: {
      stage: 'prepare-coverage-provider', classification: 'preparation'
    } });
    expect(events).toEqual([expect.objectContaining({ kind: 'validation-failure',
      stage: 'prepare-coverage-provider', classification: 'preparation' })]);
  });
});
