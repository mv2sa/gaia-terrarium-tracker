'use strict';

const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const isolation = require('./helpers/delivery-project-closeout-v2-isolation');
const { runStage, safeFailureEvidence } = require('./helpers/delivery-project-closeout-v2-isolation-validation');
const { waitForChildClose } = require('./helpers/delivery-waits');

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
  test('best-effort diagnostic survives a closed stderr peer', async () => {
    const helper = require.resolve('./helpers/best-effort-ci-diagnostic');
    const child = spawn(process.execPath, ['-e', `
      const { writeBestEffortDiagnostic } = require(process.argv[1]);
      process.on('message', () => {
        writeBestEffortDiagnostic('source-identity-detail: recapture-refused\\n');
        process.send('continued', () => process.disconnect());
      });
      process.send('ready');
    `, helper], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'], env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' } });
    const messages = [];
    const closed = new Promise(resolve => child.once('close', resolve));
    try {
      const observedClose = waitForChildClose(child, { timeoutMs: 3000, message: 'Synthetic diagnostic child did not settle.' });
      const triggerFailure = new Promise((_, reject) => {
        child.on('message', message => {
          messages.push(message);
          if (message === 'ready') {
            child.stderr.once('close', () => child.send('emit', error => {
              if (error) reject(new Error('Synthetic diagnostic trigger was not sent.'));
            }));
            child.stderr.destroy();
          }
        });
      });
      const result = await Promise.race([observedClose, triggerFailure]);
      expect(result).toEqual({ code: 0, signal: null });
      expect(messages).toEqual(['ready', 'continued']);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await closed;
    }
  });

  function syntheticSourceState(events) {
    const sourceRoot = path.join(__dirname, 'synthetic-source');
    const syntheticPath = path.join(sourceRoot, isolation.SOURCE_RELATIVE);
    const bytes = Buffer.from('synthetic source bytes');
    const testSha256 = crypto.createHash('sha256').update(bytes).digest('hex');
    const identity = { candidateTree: 'a'.repeat(40), sourceDigest: 'b'.repeat(64),
      entries: [{ path: isolation.SOURCE_RELATIVE, sha256: testSha256 }] };
    const summary = jestSummary();
    summary.testResults[0].name = syntheticPath;
    const state = qualifiedResultState(events, JSON.stringify(summary));
    Object.assign(state, {
      sourceRoot, source: { sourceIdentity: { candidateTree: identity.candidateTree, sourceDigest: identity.sourceDigest } },
      admission: { sourcePath: syntheticPath, testSha256 }, child: { pid: 1234 },
      masks: [
        { name: 'public-set-077', pid: 1234, oldMask: '022', newMask: '077', monotonicNs: '1' },
        { name: 'public-restore-original', pid: 1234, oldMask: '077', newMask: '022', monotonicNs: '2' }
      ],
      phases: ['childstartup', 'fixture', 'publicvalidation', 'Husky', 'transport-review', 'closing']
        .map((phase, index) => ({ phase, monotonicNs: String(index + 1) })),
      coverageEnabled: false
    });
    const checkPath = value => {
      if (value !== syntheticPath) throw new Error('Unexpected synthetic path.');
    };
    const fsImpl = {
      lstatSync: value => { checkPath(value); return { isFile: () => true, isSymbolicLink: () => false }; },
      realpathSync: value => { checkPath(value); return value; },
      readFileSync: value => { checkPath(value); return bytes; }
    };
    const sourceIdentityImpl = jest.fn(value => {
      expect(value).toBe(sourceRoot);
      return identity;
    });
    return { state, identity, deps: { fsImpl, sourceIdentityImpl } };
  }

  test('stable synthetic identity reaches the result boundary without coverage', async () => {
    const events = [], { state, deps } = syntheticSourceState(events);
    deps.sourceIdentityDiagnosticImpl = jest.fn();
    const result = await isolation.validateOwnedResultForTest(state, deps, { hardExpired: () => false });
    expect(deps.sourceIdentityImpl).toHaveBeenCalledTimes(1);
    expect(deps.sourceIdentityDiagnosticImpl).not.toHaveBeenCalled();
    expect(result).toMatchObject({ report: { status: 'passed' }, coverage: { mergedFiles: 0 } });
    expect(events).toEqual([expect.objectContaining({ kind: 'result-boundary' })]);
    expect(state.validationFailure).toBeUndefined();
  });

  test.each(['candidateTree', 'sourceDigest', 'testSha256', 'recapture refusal'])(
    'synthetic %s fails closed at source identity without coverage success', async member => {
      const events = [], { state, deps } = syntheticSourceState(events);
      const sentinel = 'PRIVATE_RECAPTURE_SENTINEL:/synthetic/private';
      const diagnostic = jest.fn();
      deps.sourceIdentityDiagnosticImpl = diagnostic;
      const coverageCheck = jest.fn();
      state.coverageEnabled = true;
      state.expectedCoverage = { assertCurrent: coverageCheck };
      if (member === 'testSha256') state.admission.testSha256 = 'c'.repeat(64);
      else if (member === 'recapture refusal') deps.sourceIdentityImpl.mockImplementation(() => { throw new Error(sentinel); });
      else state.source.sourceIdentity[member] = 'c'.repeat(member === 'candidateTree' ? 40 : 64);
      await expect(isolation.validateOwnedResultForTest(state, deps, { hardExpired: () => false })).rejects.toThrow();
      expect(deps.sourceIdentityImpl).toHaveBeenCalledTimes(1);
      const labels = { candidateTree: 'tree-mismatch', sourceDigest: 'source-digest-mismatch',
        testSha256: 'test-sha-mismatch', 'recapture refusal': 'recapture-refused' };
      expect(diagnostic).toHaveBeenCalledTimes(1);
      expect(diagnostic).toHaveBeenCalledWith(`source-identity-detail: ${labels[member]}\n`);
      expect(coverageCheck).not.toHaveBeenCalled();
      expect(isolation.safeEvidenceForTest(state).validationFailure)
        .toEqual({ stage: 'source-identity', classification: 'source-identity' });
      expect(events).toEqual([expect.objectContaining({ kind: 'validation-failure',
        stage: 'source-identity', classification: 'source-identity' })]);
      expect(JSON.stringify({ evidence: isolation.safeEvidenceForTest(state), events, diagnostic: diagnostic.mock.calls }))
        .not.toContain(sentinel);
      expect(events.some(event => event.kind === 'coverage-boundary' || event.kind === 'result-boundary')).toBe(false);
    }
  );

  test('a throwing diagnostic cannot replace a recapture refusal or qualify coverage', async () => {
    const events = [], { state, deps } = syntheticSourceState(events);
    const original = new Error('PRIVATE_RECAPTURE_SENTINEL:/synthetic/private');
    deps.sourceIdentityImpl.mockImplementation(() => { throw original; });
    deps.sourceIdentityDiagnosticImpl = jest.fn(() => { throw new Error('PRIVATE_LOGGER_SENTINEL'); });
    const coverageCheck = jest.fn();
    state.coverageEnabled = true;
    state.expectedCoverage = { assertCurrent: coverageCheck };
    await expect(isolation.validateOwnedResultForTest(state, deps, { hardExpired: () => false })).rejects.toBe(original);
    expect(deps.sourceIdentityDiagnosticImpl).toHaveBeenCalledWith('source-identity-detail: recapture-refused\n');
    expect(coverageCheck).not.toHaveBeenCalled();
    expect(isolation.safeEvidenceForTest(state).validationFailure)
      .toEqual({ stage: 'source-identity', classification: 'source-identity' });
    expect(events).toEqual([expect.objectContaining({ kind: 'validation-failure',
      stage: 'source-identity', classification: 'source-identity' })]);
    expect(JSON.stringify({ evidence: isolation.safeEvidenceForTest(state), events })).not.toContain('PRIVATE_');
  });

  test('a throwing diagnostic cannot replace the mismatch error', async () => {
    const events = [], { state, deps } = syntheticSourceState(events);
    state.source.sourceIdentity.candidateTree = 'c'.repeat(40);
    deps.sourceIdentityDiagnosticImpl = jest.fn(() => { throw new Error('PRIVATE_LOGGER_SENTINEL'); });
    await expect(isolation.validateOwnedResultForTest(state, deps, { hardExpired: () => false }))
      .rejects.toThrow('Owned candidate source identity changed.');
    expect(deps.sourceIdentityDiagnosticImpl).toHaveBeenCalledWith('source-identity-detail: tree-mismatch\n');
    expect(isolation.safeEvidenceForTest(state).validationFailure)
      .toEqual({ stage: 'source-identity', classification: 'source-identity' });
    expect(JSON.stringify({ evidence: isolation.safeEvidenceForTest(state), events })).not.toContain('PRIVATE_');
    expect(events.some(event => event.kind === 'coverage-boundary' || event.kind === 'result-boundary')).toBe(false);
  });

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
