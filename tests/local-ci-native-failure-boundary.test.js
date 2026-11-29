'use strict';

const path = require('path');
const fs = require('fs');
const { closeoutFixtureSourceFiles } = require('./helpers/delivery-project-closeout-v2-source');
const { parseScriptDependencies } = require('../scripts/delivery/project-closeout-dependencies');
const { NATIVE_FILE, nativeCaseName, projectDiagnosticFailureBoundary, parseDiagnosticFailureBoundary } =
  require('../scripts/local-ci/recurrence-jest');
const { safeTestReport, diagnosticReproduction, MAX_REPORT_BYTES } = require('../scripts/local-ci/diagnostic-report');

const root = '/synthetic/checkout', mode = 'diagnostic-native-closeout-v2';
const source = { candidateTree: 'a'.repeat(40), sourceDigest: 'b'.repeat(64), testSha256: 'c'.repeat(64) };
const cases = ['public-cli-hook', 'closeout-reconnect'];

test('closeout fixture source selector admits the profile without loading the diagnostic driver', () => {
  const sourceRoot = path.resolve(__dirname, '..');
  const profile = 'scripts/local-ci/native-qualification-profile.js';
  const files = closeoutFixtureSourceFiles(sourceRoot);
  expect(files.length).toBeGreaterThan(0);
  expect(files).toContain(profile);
  const dependencies = parseScriptDependencies(fs.readFileSync(path.join(sourceRoot, profile), 'utf8'), profile);
  expect(dependencies.map(dependency => dependency.specifier)).not.toContain('./node-tests');
});
const witness = scenario => ({ version: 1, scenarioId: scenario, sourceSha256: source.testSha256,
  sourceIdentity: { candidateTree: source.candidateTree, sourceDigest: source.sourceDigest },
  watchdogFired: false, hardExpired: false, closeSeen: true, bodyComplete: false, scenarioComplete: false,
  exitCode: 1, signal: null, cleanup: 'unknown',
  startupDiagnostic: { pid: 111, scenarioId: scenario, phase: 'childstartup', stage: 'unknown', category: 'unknown' },
  phaseWitness: [{ phase: 'childstartup', monotonicNs: '123' }], maskWrites: [], registeredGroupCount: 0 });
const message = value => `Error: Owned native scenario owned-groups-or-supervisor-unknown; safe isolation witness=${JSON.stringify(value)}\n    at /private/path`;
function raw() {
  return { success: false, wasInterrupted: false, numRuntimeErrorTestSuites: 0, numTotalTests: 2, numFailedTests: 2,
    testResults: [{ name: path.join(root, NATIVE_FILE), status: 'failed', assertionResults: cases.map(scenario => ({
      fullName: nativeCaseName(scenario), status: 'failed', failureMessages: [message(witness(scenario))],
      failureDetails: [{ stack: 'private-sentinel' }]
    })) }] };
}
const project = report => projectDiagnosticFailureBoundary(report, root, source);

function settlementReport(overrides = {}) {
  const report = raw(), primary = witness(cases[0]);
  delete primary.startupDiagnostic;
  Object.assign(primary, { cleanup: 'confirmed', registeredGroupCount: 2,
    validationFailure: { stage: 'settlement', classification: 'settlement' },
    phaseWitness: [{ phase: 'childstartup', monotonicNs: '734582398762' },
      { phase: 'fixture', monotonicNs: '734582398763' }, { phase: 'closing', monotonicNs: '734582398764' }],
    ...overrides });
  report.testResults[0].assertionResults[0].failureMessages[0] = message(primary);
  return report;
}

const recordedBodyFailure = { pid: 963572, scenarioId: cases[0], phase: 'fixture', category: 'assertion' };
const notRecorded = { status: 'not-recorded' };
const defaultFlags = { watchdogFired: false, hardExpired: false };

test.each([
  ['typed body failure', { bodyFailure: recordedBodyFailure, exitCode: 1 },
    { exitClass: 'exit-1', progress: 'body-phase-incomplete',
      bodyFailure: { status: 'reported', phase: 'fixture', category: 'assertion' } }],
  ['body completion without scenario completion', { bodyComplete: true, exitCode: 0 },
    { exitClass: 'zero', progress: 'body-complete-only', bodyFailure: notRecorded }],
  ['scenario completion with abnormal exit', { bodyComplete: true, scenarioComplete: true, exitCode: 42 },
    { exitClass: 'other-nonzero', progress: 'scenario-complete', bodyFailure: notRecorded }]
])('separates %s without changing the original settlement fields', (_name, overrides, detail) => {
  const report = settlementReport(overrides);
  const original = JSON.stringify(report);
  const result = project(report);
  expect(result.cases[0]).toEqual({
    scenario: cases[0], status: 'observed', stage: 'settlement', startup: 'unavailable',
    cleanup: 'confirmed', recordedGroups: 'some-recorded', reason: 'settlement-unknown',
    settlementDetail: { ...detail, fatalCategory: 'not-recorded', terminalDeadlineFlags: defaultFlags }
  });
  expect(JSON.stringify(report)).toBe(original);
  expect(JSON.stringify(result)).not.toMatch(/963572|73458239876|private|aaaa|bbbb|cccc|exitCode|signal|root|monotonicNs/);
  expect(parseDiagnosticFailureBoundary(result)).toEqual(result);
});

test.each([
  ['no CLOSE', { closeSeen: false }, 'unavailable'],
  ['no exit status', { exitCode: null }, 'unavailable'],
  ['unsupported signal', { exitCode: null, signal: 'SIGMADEUP' }, 'unavailable'],
  ['conflicting exit and signal', { exitCode: 1, signal: 'SIGTERM' }, 'unavailable'],
  ['supported signal', { exitCode: null, signal: 'SIGTERM' }, 'signalled']
])('%s yields only its safe exit class and recorded flags', (_name, close, exitClass) => {
  const report = settlementReport({ ...close, watchdogFired: true, hardExpired: true, fatalCategory: 'native-fatal',
    phaseWitness: [{ phase: 'childstartup', monotonicNs: '934712' }] });
  const result = project(report);
  expect(result.cases[0].settlementDetail).toEqual({
    exitClass, progress: 'no-body-phase-recorded', bodyFailure: notRecorded, fatalCategory: 'native-fatal',
    terminalDeadlineFlags: { watchdogFired: true, hardExpired: true }
  });
  expect(JSON.stringify(result)).not.toMatch(/SIGTERM|SIGMADEUP|934712/);
});

test.each([
  ['bad PID', { ...recordedBodyFailure, pid: 1 }],
  ['foreign scenario', { ...recordedBodyFailure, scenarioId: cases[1] }],
  ['bad phase', { ...recordedBodyFailure, phase: 'closing' }],
  ['phase not in witness', { ...recordedBodyFailure, phase: 'transport-review' }],
  ['bad category', { ...recordedBodyFailure, category: 'private' }],
  ['null metadata', null],
  ['extra data', { ...recordedBodyFailure, stack: 'private' }]
])('a settlement validation failure does not bypass independent body metadata checks: %s', (_name, bodyFailure) => {
  const result = project(settlementReport({ bodyFailure }));
  expect(result.cases[0]).toEqual({ scenario: cases[0], status: 'unavailable' });
});

test('parses the old v1 settlement row without detail and canonicalizes new own data', () => {
  const record = project(settlementReport({ bodyFailure: recordedBodyFailure }));
  const { settlementDetail, ...legacy } = record.cases[0];
  expect(settlementDetail).toBeDefined();
  const old = { ...record, cases: [legacy, record.cases[1]] };
  expect(parseDiagnosticFailureBoundary(old)).toEqual(old);

  const shuffled = { terminalDeadlineFlags: { hardExpired: false, watchdogFired: false },
    fatalCategory: 'not-recorded', bodyFailure: { category: 'assertion', phase: 'fixture', status: 'reported' },
    progress: 'body-phase-incomplete', exitClass: 'exit-1' };
  const input = { ...record, cases: [{ ...legacy, settlementDetail: shuffled }, record.cases[1]] };
  const original = JSON.stringify(input);
  expect(JSON.stringify(parseDiagnosticFailureBoundary(input))).toBe(JSON.stringify(record));
  expect(JSON.stringify(input)).toBe(original);
});

test.each([
  ['other stage', row => { row.stage = 'body'; }],
  ['unavailable row', row => { row.status = 'unavailable'; }],
  ['wrong scenario', row => { row.scenario = cases[1]; }],
  ['unknown field', row => { row.settlementDetail.extra = 0; }],
  ['missing detail field', row => { delete row.settlementDetail.progress; }],
  ['unknown exit class', row => { row.settlementDetail.exitClass = 'exit-42'; }],
  ['unknown fatal category', row => { row.settlementDetail.fatalCategory = 'other'; }],
  ['bad terminal flag', row => { row.settlementDetail.terminalDeadlineFlags.hardExpired = 0; }],
  ['mismatched reported progress', row => { row.settlementDetail.progress = 'body-complete-only'; }],
  ['bad body phase', row => { row.settlementDetail.bodyFailure.phase = 'closing'; }],
  ['missing body category', row => { delete row.settlementDetail.bodyFailure.category; }],
  ['unknown body status', row => { row.settlementDetail.bodyFailure.status = 'other'; }]
])('strict settlement reader refuses %s', (_name, modify) => {
  const record = project(settlementReport({ bodyFailure: recordedBodyFailure }));
  modify(record.cases[0]);
  expect(parseDiagnosticFailureBoundary(record)).toBeNull();
});

test.each([
  [row => row, 'settlementDetail'],
  [row => row.settlementDetail, 'exitClass'],
  [row => row.settlementDetail.bodyFailure, 'phase'],
  [row => row.settlementDetail.terminalDeadlineFlags, 'watchdogFired']
])('strict settlement reader rejects accessor %p without invoking it', (target, key) => {
  const record = project(settlementReport({ bodyFailure: recordedBodyFailure }));
  const getter = jest.fn(() => { throw new Error('getter not allowed'); });
  Object.defineProperty(target(record.cases[0]), key, { get: getter });
  expect(parseDiagnosticFailureBoundary(record)).toBeNull();
  expect(getter).not.toHaveBeenCalled();
});

test('projects both source-bound early witnesses without root or settlement inference', () => {
  const projection = project(raw());
  expect(projection).toEqual({ version: 1, authority: false, cases: cases.map(scenario => ({
    scenario, status: 'observed', stage: 'childstartup', startup: 'unattributed', cleanup: 'unknown',
    recordedGroups: 'none-recorded', reason: 'settlement-unknown'
  })) });
  expect(JSON.stringify(projection)).not.toMatch(/111|123|private|aaaa|bbbb|cccc/);
  expect(parseDiagnosticFailureBoundary(projection)).toEqual(projection);
});

test('accepts a bounded Jest header before the unique anchored primary Error line', () => {
  const report = raw(), row = report.testResults[0].assertionResults[0];
  row.failureMessages[0] = `  ● synthetic suite\n\n    ${row.failureMessages[0]}`;
  expect(project(report).cases[0]).toMatchObject({ status: 'observed', stage: 'childstartup' });
  row.failureMessages[0] += `\n${message(witness(cases[0]))}`;
  expect(project(report).cases[0]).toEqual({ scenario: cases[0], status: 'unavailable' });
});

test('projects validated later result and typed body progress separately', () => {
  const report = raw(), rows = report.testResults[0].assertionResults;
  const first = witness(cases[0]);
  delete first.startupDiagnostic;
  first.bodyComplete = true;
  first.scenarioComplete = true;
  first.phaseWitness.push({ phase: 'fixture', monotonicNs: '234' });
  first.validationFailure = { stage: 'summary-validation', classification: 'malformed-summary' };
  rows[0].failureMessages[0] = message(first);
  const second = witness(cases[1]);
  delete second.startupDiagnostic;
  second.bodyFailure = { pid: 111, scenarioId: cases[1], phase: 'fixture', category: 'assertion' };
  second.phaseWitness.push({ phase: 'fixture', monotonicNs: '456' });
  rows[1].failureMessages[0] = message(second);
  const result = project(report);
  expect(result.cases[0].stage).toBe('result');
  expect(result.cases[1]).toMatchObject({ stage: 'body', startup: 'unavailable' });
});

test.each(['wrong source', 'wrong case', 'duplicate key', 'oversize', 'unknown reason', 'bad classification'])(
  '%s yields unavailable for that case', variant => {
    const report = raw(), row = report.testResults[0].assertionResults[0], w = witness(cases[0]);
    if (variant === 'wrong source') w.sourceIdentity.sourceDigest = 'd'.repeat(64);
    if (variant === 'wrong case') w.scenarioId = cases[1];
    if (variant === 'bad classification') w.validationFailure = { stage: 'settlement', classification: 'private' };
    row.failureMessages[0] = message(w);
    if (variant === 'duplicate key') row.failureMessages[0] = row.failureMessages[0].replace('"version":1', '"version":1,"version":1');
    if (variant === 'oversize') row.failureMessages[0] = `${row.failureMessages[0].split('\n')[0]}${'x'.repeat(8192)}`;
    if (variant === 'unknown reason') row.failureMessages[0] = row.failureMessages[0].replace('owned-groups-or-supervisor-unknown', 'private');
    expect(project(report).cases[0]).toEqual({ scenario: cases[0], status: 'unavailable' });
  });

test.each(['wrong suite', 'duplicate suite', 'duplicate case', 'interrupted', 'stale source'])('%s rejects whole projection', variant => {
  const report = raw();
  if (variant === 'wrong suite') report.testResults[0].name += '.other';
  if (variant === 'duplicate suite') report.testResults.push(report.testResults[0]);
  if (variant === 'duplicate case') report.testResults[0].assertionResults[1].fullName = nativeCaseName(cases[0]);
  if (variant === 'interrupted') report.wasInterrupted = true;
  const actualSource = variant === 'stale source' ? { ...source, testSha256: 'd'.repeat(64) } : source;
  const result = projectDiagnosticFailureBoundary(report, root, actualSource);
  if (variant === 'stale source') expect(result.cases.every(item => item.status === 'unavailable')).toBe(true);
  else expect(result).toBeNull();
});

test('strict enum validator rejects hidden extra data and invalid shapes', () => {
  const projection = project(raw());
  expect(parseDiagnosticFailureBoundary({ ...projection, secret: 'private' })).toBeNull();
  expect(parseDiagnosticFailureBoundary({ ...projection, authority: true })).toBeNull();
  expect(parseDiagnosticFailureBoundary({ ...projection, cases: [...projection.cases].reverse() })).toBeNull();
  expect(parseDiagnosticFailureBoundary({ ...projection, cases: [{ ...projection.cases[0], stage: 'private' }, projection.cases[1]] })).toBeNull();
});

test('report projection is optional, non-authorizing, mode-bound and budgeted', () => {
  const parsed = { testCases: cases.map(name => ({ testId: `${NATIVE_FILE}::${nativeCaseName(name)}`, status: 'failed' })) };
  const input = { parsed, files: [NATIVE_FILE], outcome: 'failed', exitCode: 1, signal: null,
    sourceIdentity: 'd'.repeat(64), sourceStable: true, nativeMode: mode, failureCategory: 'child-failed',
    repro: diagnosticReproduction([NATIVE_FILE], mode) };
  const baseline = safeTestReport(input), boundary = project(raw());
  const extended = safeTestReport({ ...input, nativeFailureBoundary: boundary });
  expect(extended).toEqual({ ...baseline, nativeFailureBoundary: boundary });
  expect(Buffer.byteLength(JSON.stringify(extended))).toBeLessThanOrEqual(MAX_REPORT_BYTES);
  expect(safeTestReport({ ...input, nativeFailureBoundary: { ...boundary, authority: true } })).toEqual(baseline);
  expect(safeTestReport({ ...input, sourceStable: false, nativeFailureBoundary: boundary })).not.toHaveProperty('nativeFailureBoundary');
  expect(safeTestReport({ ...input, outcome: 'not-started', nativeFailureBoundary: boundary })).not.toHaveProperty('nativeFailureBoundary');
  expect(safeTestReport({ ...input, nativeMode: undefined, repro: diagnosticReproduction([NATIVE_FILE]),
    nativeFailureBoundary: boundary })).not.toHaveProperty('nativeFailureBoundary');
});

test('optional boundary is dropped when the unchanged report budget has no room', () => {
  const input = { files: [NATIVE_FILE], outcome: 'failed', exitCode: 1, signal: null,
    sourceIdentity: 'd'.repeat(64), sourceStable: true, nativeMode: mode, failureCategory: 'child-failed',
    repro: diagnosticReproduction([NATIVE_FILE], mode) };
  const build = count => safeTestReport({ ...input, parsed: { testCases: Array.from({ length: count },
    (_, index) => ({ testId: `${NATIVE_FILE}::synthetic-${index}`, status: 'failed' })) } });
  let low = 1, high = 2000;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    try { build(mid); low = mid; } catch (_) { high = mid - 1; }
  }
  const parsed = { testCases: Array.from({ length: low },
    (_, index) => ({ testId: `${NATIVE_FILE}::synthetic-${index}`, status: 'failed' })) };
  const baseline = safeTestReport({ ...input, parsed });
  const projected = safeTestReport({ ...input, parsed, nativeFailureBoundary: project(settlementReport()) });
  expect(projected).toEqual(baseline);
  expect(Buffer.byteLength(JSON.stringify(projected))).toBeLessThanOrEqual(MAX_REPORT_BYTES);
});
