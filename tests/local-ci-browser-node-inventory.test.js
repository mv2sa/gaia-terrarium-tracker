'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { parseTestReport } = require('../scripts/detect-flaky-tests');
const { BROWSER_NODE_DIAGNOSTIC_MODE, BROWSER_NODE_FILES, MAX_BROWSER_NODE_CASES,
  SELECTED_NODE_INVENTORY_MODE, MAX_SELECTED_NODE_CASES, PREFLIGHT_RESULT_BYTES, computeSelectedSourceIdentity } = require('../scripts/local-ci/diagnostic-report');
const { DIAGNOSTIC_MODES, DIAGNOSTIC_MODE_FILES } = require('../scripts/local-ci/native-qualification-profile');
const { safeTestReport, diagnosticReproduction, boundReport, testDigest, BROWSER_NODE_REPORT_BYTES } = require('../scripts/local-ci/diagnostic-report');
const { safeDiagnosticPayload, createFailureSummary } = require('../scripts/local-ci/failure-summary');
const { createDiagnosticEvidence, MAX_RECORD_BYTES, MAX_BROWSER_NODE_RECORD_BYTES,
  MAX_TOTAL_BYTES } = require('../scripts/local-ci/diagnostic-evidence');
const { loadRegistry, validateComparisonExecutions } = require('../scripts/local-ci/visual-comparison-results');
const { selectProfile, describeProfile, buildBrowserCohortReport } = require('../scripts/local-ci/delivery-ready-profile');
const { PREFLIGHT_TEST_FILES, PROFILE_COMMAND } = require('../scripts/local-ci/delivery-preflight-profile');
const { safeResult } = require('../scripts/delivery/cli-results');
const { operation } = require('../scripts/delivery/cli-process');
const { runCandidateDiagnostic } = require('../scripts/local-ci/delivery-preflight');
const browserCohort = require('../scripts/local-ci/browser-cohort');

const candidate = { fingerprint: 'a'.repeat(64), candidateTree: 'b'.repeat(40), comparisonBase: 'c'.repeat(40) };
const SOURCE = "test.each(Array.from({ length: 40 }, (_, index) => index))('PRIVATE_CASE_SENTINEL', () => {});\n";
const EACH_LOCATION_COLUMN = SOURCE.indexOf("('PRIVATE_CASE_SENTINEL'") + 1;
const execution = { coverageProvider: 'babel', maxWorkers: 4, observedWorkers: null, seed: 42,
  eligibleSources: 757, coverageEntries: 757, inventorySha256: 'd'.repeat(64) };

let root;
let reportPath;

function makeReport({ countPerFile = 2, status = 'passed', durationMs = 86400000, modify } = {}) {
  const testResults = BROWSER_NODE_FILES.map((file, fileIndex) => {
    const suitePath = path.join(root, file);
    const count = typeof countPerFile === 'function' ? countPerFile(fileIndex) : countPerFile;
    const assertionResults = Array.from({ length: count }, (_, caseIndex) => ({ fullName: 'PRIVATE_CASE_SENTINEL',
      status: typeof status === 'function' ? status(fileIndex, caseIndex) : status,
      duration: typeof durationMs === 'function' ? durationMs(fileIndex, caseIndex) : durationMs,
      location: { line: 1, column: EACH_LOCATION_COLUMN } }));
    return { name: suitePath, assertionResults };
  });
  const report = { numTotalTests: testResults.reduce((sum, suite) => sum + suite.assertionResults.length, 0), testResults };
  modify?.(report);
  fs.writeFileSync(reportPath, JSON.stringify(report));
  return report;
}

function sourceIdentity(files = BROWSER_NODE_FILES) {
  const result = computeSelectedSourceIdentity(root, files);
  if (result.error) throw new Error(result.error);
  return result.sourceIdentity;
}

function parseNamed(identity = sourceIdentity()) {
  return parseTestReport(reportPath, 'jest', BROWSER_NODE_FILES, { root, requireComplete: true,
    inventoryMode: BROWSER_NODE_DIAGNOSTIC_MODE, sourceIdentity: identity });
}

function parseSelected(files = PREFLIGHT_TEST_FILES, identity = sourceIdentity(files)) {
  return parseTestReport(reportPath, 'jest', files, { root, requireComplete: true,
    inventoryMode: SELECTED_NODE_INVENTORY_MODE, sourceIdentity: identity });
}

function safeSelectedReport(parsed, files = PREFLIGHT_TEST_FILES, { outcome = 'passed', exitCode = 0, failureCategory } = {}) {
  return safeTestReport({ parsed, files, outcome, exitCode, signal: null,
    repro: diagnosticReproduction(files, undefined, SELECTED_NODE_INVENTORY_MODE),
    sourceIdentity: sourceIdentity(files), sourceStable: true, diagnosticMode: SELECTED_NODE_INVENTORY_MODE,
    inventoryMode: SELECTED_NODE_INVENTORY_MODE, execution, failureCategory });
}

function safeBrowserReport(parsed, { outcome = 'passed', exitCode = 0, failureCategory } = {}) {
  return safeTestReport({ parsed, files: BROWSER_NODE_FILES, outcome, exitCode, signal: null,
    repro: diagnosticReproduction(BROWSER_NODE_FILES, BROWSER_NODE_DIAGNOSTIC_MODE),
    sourceIdentity: sourceIdentity(), sourceStable: true, diagnosticMode: BROWSER_NODE_DIAGNOSTIC_MODE,
    inventoryMode: BROWSER_NODE_DIAGNOSTIC_MODE, execution, failureCategory });
}

function browserFailureSummary(runId, diagnostic, profile) {
  const failedCommand = profile.trustedCommands.find(command => command.id === 'delivery-ready-node');
  if (!failedCommand) throw new Error('Registered node diagnostic command missing.');
  return createFailureSummary({ runId, candidate,
    commands: profile.selectedCommandIds, trustedCommands: profile.trustedCommands,
    results: profile.trustedCommands.map(command => ({ id: command.id,
      status: command.id === failedCommand.id ? 'fail' : 'pass',
      exitCode: command.id === failedCommand.id ? 1 : 0, signal: null, durationMs: 1 })),
    outcome: 'failed', diagnosticReport: diagnostic });
}

function directoryBytes(directory) {
  return fs.readdirSync(directory).reduce((sum, name) => sum + fs.lstatSync(path.join(directory, name)).size, 0);
}

function populateBrowserVisualEvidence(profile) {
  const registry = loadRegistry();
  const indexByCase = new Map(registry.map((item, index) => [item.caseId, index]));
  const rootScratch = path.join(root, '.local-ci-tmp');
  const visualDirectory = path.join(rootScratch, 'visual-comparisons');
  fs.mkdirSync(visualDirectory, { recursive: true, mode: 0o700 });
  fs.chmodSync(rootScratch, 0o700);
  fs.chmodSync(visualDirectory, 0o700);

  for (const command of profile.trustedCommands.filter(item => item.stage === 'visual')) {
    const executions = registry.filter(item => item.commandId === command.id).flatMap(item => {
      const count = indexByCase.get(item.caseId) < 35 ? 6 : 5;
      return Array.from({ length: count }, (_, comparison) => ({
        version: 1, caseId: item.caseId, snapshotName: `visual-${comparison}.png`, project: 'chromium',
        testId: crypto.createHash('sha256').update(`${item.caseId}:${comparison}`).digest('hex').slice(0, 16),
        status: 'passed', soft: false
      }));
    });
    const validated = validateComparisonExecutions({ commandId: command.id, executions, registry,
      requireComplete: true, mode: 'visual' });
    const report = { authority: false, version: 1, commandId: command.id, role: 'visual-full',
      completeInventory: validated.summary.completeInventory, ok: validated.ok,
      timestamp: '2026-01-01T00:00:00.000Z', summary: validated.summary, executions };
    fs.writeFileSync(path.join(visualDirectory, `${command.id}.json`), JSON.stringify(report), { mode: 0o600 });
  }

  const cases = browserCohort.FILES.flatMap(file => Array.from({ length: browserCohort.FILE_CASES[file] }, (_, index) => ({
    testId: `playwright:${crypto.createHash('sha256').update(`${file}:${index}`).digest('hex')}`,
    file, line: index + 1, column: 1, status: 'passed', durationMs: 1
  })));
  const browserReport = { version: 1, cohort: 'browser', candidateTree: candidate.candidateTree, authority: false,
    fullRun: false, receiptPublished: false, outcome: 'passed', completeInventory: true,
    source: { identity: 'b'.repeat(64), stable: true },
    policy: { workers: 4, actualWorkers: 2, retries: 0, repeatEach: 1, timeoutMs: 45000, projectId: '' }, cases,
    reportRefs: ['list.json', 'run.json'].map(name => ({ role: 'playwright-json', name,
      sha256: 'c'.repeat(64), retained: false })) };
  fs.writeFileSync(path.join(root, browserCohort.REPORT), JSON.stringify(browserReport), { mode: 0o600 });
  return buildBrowserCohortReport({ cwd: root, profile, candidateTree: candidate.candidateTree });
}

async function admittedConsumer(registerConsumer) {
  const child = require('child_process').spawn(process.execPath, ['-e', 'process.stdin.resume()'],
    { stdio: ['pipe', 'ignore', 'ignore'] });
  await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('spawn', resolve);
  });
  const release = registerConsumer({ pid: child.pid });
  const closed = new Promise(resolve => child.once('close', resolve));
  child.stdin.end();
  await closed;
  release();
}

describe('registered browser-node inventory', () => {
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-node-inventory-'));
    fs.chmodSync(root, 0o700);
    require('child_process').execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' });
    for (const file of BROWSER_NODE_FILES) {
      const target = path.join(root, file);
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      fs.writeFileSync(target, SOURCE);
    }
    reportPath = path.join(root, 'jest-report.json');
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  test('registers only the exact sorted browser cohort beside the unchanged three native modes', () => {
    expect(DIAGNOSTIC_MODES).toEqual(['diagnostic-native-closeout-v2', 'diagnostic-native-cohort-v1',
      'diagnostic-native-companions-v1']);
    expect(DIAGNOSTIC_MODE_FILES[BROWSER_NODE_DIAGNOSTIC_MODE]).toEqual(BROWSER_NODE_FILES);
    expect(Object.isFrozen(DIAGNOSTIC_MODE_FILES[BROWSER_NODE_DIAGNOSTIC_MODE])).toBe(true);
    expect(BROWSER_NODE_FILES).toEqual([...BROWSER_NODE_FILES].sort());
  });

  test('permits real repeated .each declaration locations while preserving legacy flake incomparability', () => {
    makeReport();
    const named = parseNamed();
    expect(named.error).toBeNull();
    expect(named.testCases).toHaveLength(BROWSER_NODE_FILES.length * 2);
    expect(new Set(named.testCases.map(test => test.inventoryId)).size).toBe(named.testCases.length);
    expect(named.testCases.every(test => test.inventoryValid && test.incompleteIdentity &&
      test.identityReason === 'DUPLICATE_CASE_IDENTITY')).toBe(true);
    expect(named.testCases.every(test => test.nativeLocation)).toBe(true);

    const legacy = parseTestReport(reportPath, 'jest', BROWSER_NODE_FILES, { root });
    expect(legacy.error).toBeNull();
    expect(legacy.testCases.every(test => test.incompleteIdentity &&
      test.identityReason === 'DUPLICATE_CASE_IDENTITY' && /#occurrence:\d+$/.test(test.occurrenceId))).toBe(true);
    expect(parseTestReport(reportPath, 'jest', BROWSER_NODE_FILES, { root, requireComplete: true }).error)
      .toBe('INCOMPLETE_CASE_INVENTORY');

    makeReport({ durationMs: (_fileIndex, caseIndex) => caseIndex === 0 ? 0 : 86400000 });
    const durationReport = safeDiagnosticPayload(safeBrowserReport(parseNamed()));
    expect(durationReport.testCases.some(test => test.durationMs === 0)).toBe(true);
    expect(durationReport.testCases.some(test => test.durationMs === 86400000)).toBe(true);
  });

  test('ordinary selected inventory accounts for duplicate occurrences without making them flake-comparable', () => {
    makeReport({ countPerFile: index => index < 7 ? 36 : 35 });
    const selected = parseSelected();
    expect(selected.error).toBeNull();
    expect(selected.testCases).toHaveLength(812);
    expect(selected.testCases.every(test => test.inventoryValid && test.incompleteIdentity && test.nativeLocation)).toBe(true);
    expect(new Set(selected.testCases.map(test => test.inventoryId)).size).toBe(812);

    const legacy = parseTestReport(reportPath, 'jest', PREFLIGHT_TEST_FILES, { root, requireComplete: true });
    expect(legacy.error).toBe('INCOMPLETE_CASE_INVENTORY');
    expect(legacy.testCases.every(test => test.incompleteIdentity && test.identityReason === 'DUPLICATE_CASE_IDENTITY')).toBe(true);

    const report = safeSelectedReport(selected);
    expect(report).toMatchObject({ outcome: 'passed', caseInventory: {
      mode: SELECTED_NODE_INVENTORY_MODE, complete: true, unassignedCases: 0
    } });
    expect(report.testCases).toHaveLength(812);
    expect(new Set(report.testCases.map(test => test.testId)).size).toBe(812);
    expect(report.testCases[0].durationMs).toBe(86400000);
    expect(safeDiagnosticPayload(report).caseInventory.files.map(item => item.file)).toEqual([...PREFLIGHT_TEST_FILES].sort());

    makeReport({ countPerFile: 1 });
    const unique = safeSelectedReport(parseSelected());
    const uniqueAgain = safeSelectedReport(parseSelected());
    expect(unique.testCases[0].testId).toBe(uniqueAgain.testCases[0].testId);
    expect(SELECTED_NODE_INVENTORY_MODE).not.toBe(BROWSER_NODE_DIAGNOSTIC_MODE);
    expect(MAX_SELECTED_NODE_CASES).toBe(MAX_BROWSER_NODE_CASES);
  });

  test('ordinary selected failures retain the complete source-bound 813-case inventory and durations through evidence projections', () => {
    const nativeReport = makeReport({
      countPerFile: index => index < 8 ? 36 : 35,
      status: (fileIndex, caseIndex) => (fileIndex + caseIndex) % 2 === 0 ? 'failed' : 'passed',
      durationMs: (fileIndex, caseIndex) => (fileIndex + caseIndex) % 2 === 0 ? 86400000 : 0
    });
    expect(nativeReport.numTotalTests).toBe(813);
    const parsed = parseSelected();
    expect(parsed.error).toBeNull();
    expect(parsed.testCases).toHaveLength(nativeReport.numTotalTests);
    expect(parsed.testCases.every(test => test.inventoryValid && test.incompleteIdentity && test.nativeLocation)).toBe(true);

    const report = safeSelectedReport(parsed, PREFLIGHT_TEST_FILES, {
      outcome: 'failed', exitCode: 1, failureCategory: 'child-failed'
    });
    expect(report).toMatchObject({ outcome: 'failed', failureCategory: 'child-failed',
      truncation: { observedCases: 813, omittedCases: 0, omittedFailedFiles: 0 },
      caseInventory: { mode: SELECTED_NODE_INVENTORY_MODE, complete: true, unassignedCases: 0 } });
    expect(report.testCases).toHaveLength(813);
    expect(new Set(report.testCases.map(test => test.testId)).size).toBe(813);
    expect(report.testCases.filter(test => test.status === 'failed')).toHaveLength(parsed.testCases.filter(test => test.status === 'failed').length);
    expect(report.testCases.every(test => [0, 86400000].includes(test.durationMs))).toBe(true);
    expect(report.testCases.map(({ status, durationMs }) => ({ status, durationMs })))
      .toEqual(parsed.testCases.map(({ status, durationMs }) => ({ status, durationMs })));
    expect(report.caseInventory.files).toEqual(PREFLIGHT_TEST_FILES.map(file => ({
      file, observedCases: BROWSER_NODE_FILES.indexOf(file) < 8 ? 36 : 35
    })).sort((left, right) => left.file.localeCompare(right.file)));
    expect(safeDiagnosticPayload(report)).toEqual(report);

    const summary = createFailureSummary({ runId: 'selected-failure-813', candidate,
      commands: [PROFILE_COMMAND.id], trustedCommands: [PROFILE_COMMAND],
      results: [{ id: PROFILE_COMMAND.id, status: 'fail', exitCode: 1, signal: null, durationMs: 1 }],
      outcome: 'failed', diagnosticReport: report });
    const evidence = createDiagnosticEvidence({ directory: path.join(root, 'selected-private-evidence') });
    evidence.publish(summary);
    const privateReport = evidence.read().current.diagnostic;
    expect(privateReport).toEqual(report);
    expect(privateReport.testCases).toHaveLength(813);
    expect(privateReport.truncation).toMatchObject({ observedCases: 813, omittedCases: 0 });

    const publicResult = safeResult({ success: false, fullRun: false, receiptPublished: false, authority: false,
      selectedCoverageOnly: true, fullGateRequired: true, mode: 'preflight', error: 'DIAGNOSTIC_CHECKS_FAILED',
      timings: [], failureSummary: summary }, 'preflight');
    expect(publicResult.ok).toBe(false);
    expect(publicResult.failureSummary.diagnostic).toEqual(report);
    expect(publicResult.failureSummary.diagnostic.testCases).toHaveLength(813);
    expect(publicResult.failureSummary.diagnostic.testCases.map(test => test.durationMs))
      .toEqual(report.testCases.map(test => test.durationMs));
    expect(Buffer.byteLength(JSON.stringify(publicResult))).toBeLessThanOrEqual(PREFLIGHT_RESULT_BYTES);
  });

  test.each([
    ['missing location', test => { delete test.location; }],
    ['out-of-source location', test => { test.location = { line: 1000, column: 1 }; }],
    ['non-declaration location', test => { test.location = { line: 1, column: 2 }; }]
  ])('refuses %s without weakening legacy parsing', (_label, change) => {
    makeReport({ modify: report => change(report.testResults[0].assertionResults[0]) });
    const parsed = parseNamed();
    expect(parsed.error).toBe('NATIVE_INVENTORY_INVALID');
    expect(parsed.testCases.some(test => test.inventoryValid === false)).toBe(true);
  });

  test('refuses reordered selections, source drift, count/file mismatches, skipped and unknown cases', () => {
    makeReport();
    const digest = sourceIdentity();
    expect(parseTestReport(reportPath, 'jest', [...BROWSER_NODE_FILES].reverse(), { root,
      inventoryMode: BROWSER_NODE_DIAGNOSTIC_MODE, sourceIdentity: digest }).error)
      .toBe('NATIVE_INVENTORY_SELECTION_INVALID');

    fs.writeFileSync(path.join(root, BROWSER_NODE_FILES[0]), `${SOURCE}// drift\n`);
    expect(parseNamed(digest).error).toBe('NATIVE_INVENTORY_SOURCE_DRIFT');
    const drift = safeBrowserReport(parseNamed(digest), { outcome: 'infrastructure-unknown', exitCode: null,
      failureCategory: 'source-drift' });
    expect(safeDiagnosticPayload(drift).failureCategory).toBe('source-drift');
    fs.writeFileSync(path.join(root, BROWSER_NODE_FILES[0]), SOURCE);

    makeReport({ modify: report => { report.numTotalTests++; } });
    expect(parseNamed().error).toBe('REPORT_TEST_COUNT_MISMATCH');
    makeReport({ modify: report => { report.testResults.pop(); report.numTotalTests -= 2; } });
    expect(parseNamed().error).toBe('MISSING_REPORT_FILE');
    makeReport({ modify: report => { report.testResults.push({ name: path.join(root, 'unexpected.test.js'), assertionResults: [] }); } });
    expect(parseNamed().error).toBe('UNEXPECTED_REPORT_FILE');
    makeReport({ modify: report => { report.testResults[0].assertionResults[0].status = 'skipped'; } });
    expect(parseNamed().error).toBe('INCOMPLETE_CASE_INVENTORY');
    makeReport({ modify: report => { report.testResults[0].assertionResults[0].status = 'unknown-status'; } });
    expect(parseNamed().error).toBe('INCOMPLETE_CASE_INVENTORY');
  });

  test('retains the complete 812-case pass and failed inventories with report-local IDs', () => {
    makeReport({ countPerFile: index => index < 7 ? 36 : 35 });
    const report = parseNamed();
    expect(report.error).toBeNull();
    expect(report.testCases).toHaveLength(812);
    const passed = safeBrowserReport(report);
    expect(passed.outcome).toBe('passed');
    expect(passed.caseInventory).toMatchObject({ mode: BROWSER_NODE_DIAGNOSTIC_MODE, complete: true, unassignedCases: 0 });
    expect(passed.testCases).toHaveLength(812);
    expect(new Set(passed.testCases.map(test => test.testId)).size).toBe(812);
    expect(passed.testCases[0].durationMs).toBe(86400000);
    expect(passed.testCases.some(test => test.testId.includes('PRIVATE_CASE_SENTINEL'))).toBe(false);
    const secondPass = safeBrowserReport(report);
    expect(secondPass.testCases[0].testId).not.toBe(passed.testCases[0].testId);

    const failed = safeBrowserReport({ ...report, testCases: report.testCases.map(test => ({ ...test, status: 'failed' })) },
      { outcome: 'failed', exitCode: 1, failureCategory: 'child-failed' });
    expect(failed.outcome).toBe('failed');
    expect(failed.failedFiles).toEqual(BROWSER_NODE_FILES);
    expect(failed.testCases).toHaveLength(812);
    expect(safeDiagnosticPayload(failed).testCases).toHaveLength(812);

    const bytes = Buffer.byteLength(JSON.stringify(passed));
    const profile = selectProfile({ cwd: root, candidate, cohort: 'browser', gitImpl: () => 'M\0public/index.css\0' });
    const failedCommand = profile.trustedCommands.find(command => command.id === 'delivery-ready-node');
    expect(failedCommand).toBeDefined();
    const fullSummary = createFailureSummary({ runId: 'browser-node-measurement', candidate,
      commands: profile.selectedCommandIds, trustedCommands: profile.trustedCommands,
      results: profile.trustedCommands.map(command => ({ id: command.id,
        status: command.id === failedCommand.id ? 'fail' : 'pass',
        exitCode: command.id === failedCommand.id ? 1 : 0, signal: null, durationMs: 1 })),
      outcome: 'failed', diagnosticReport: failed });
    const privateSummaryBytes = Buffer.byteLength(JSON.stringify(fullSummary));
    console.info('[browser-node-serializer-bytes]', JSON.stringify({ pass812: bytes,
      fail812: Buffer.byteLength(JSON.stringify(failed)), privateFailureSummary: privateSummaryBytes }));
    expect(bytes).toBeGreaterThan(64 * 1024);
    expect(bytes).toBeLessThan(BROWSER_NODE_REPORT_BYTES);
    expect(privateSummaryBytes).toBeLessThan(128 * 1024);

    makeReport({ countPerFile: index => index < 15 ? 36 : 35 });
    const expanded = parseNamed();
    expect(expanded.error).toBeNull();
    expect(safeBrowserReport(expanded).testCases).toHaveLength(820);
    expect(safeBrowserReport({ ...expanded, testCases: expanded.testCases.map(test => ({ ...test, status: 'failed' })) },
      { outcome: 'failed', exitCode: 1, failureCategory: 'child-failed' }).testCases).toHaveLength(820);
  });

  test('retains durations and bounds the complete 900-case report/private envelope', () => {
    makeReport({ countPerFile: index => index < 3 ? 40 : 39, durationMs: 86400000 });
    const parsed = parseNamed();
    expect(parsed.error).toBeNull();
    expect(parsed.testCases).toHaveLength(900);
    const passed = safeBrowserReport(parsed);
    expect(passed.outcome).toBe('passed');
    expect(passed.testCases).toHaveLength(900);
    expect(passed.testCases.every(test => test.durationMs === 86400000)).toBe(true);
    expect(safeDiagnosticPayload(passed).testCases[0].durationMs).toBe(86400000);

    const exactReportBytes = Buffer.byteLength(JSON.stringify(passed));
    expect(boundReport(passed, exactReportBytes)).toBe(passed);
    expect(() => boundReport(passed, exactReportBytes - 1)).toThrow('Diagnostic report budget exceeded.');
    expect(BROWSER_NODE_REPORT_BYTES).toBe(128 * 1024);
    expect(MAX_BROWSER_NODE_CASES).toBe(900);
    expect(MAX_BROWSER_NODE_RECORD_BYTES).toBe(144 * 1024);

    const forged901 = { ...passed,
      testCases: [...passed.testCases, { testId: testDigest('browser-node-forged-901'), status: 'passed', durationMs: 86400000 }],
      truncation: { ...passed.truncation, observedCases: 901 },
      caseInventory: { ...passed.caseInventory, files: passed.caseInventory.files.map((item, index) =>
        index === 0 ? { ...item, observedCases: item.observedCases + 1 } : item) } };
    expect(Buffer.byteLength(JSON.stringify(forged901))).toBeLessThan(BROWSER_NODE_REPORT_BYTES);
    expect(() => safeDiagnosticPayload(forged901)).toThrow('Named diagnostic case limit exceeded.');

    const overflow = { ...passed, outcome: 'infrastructure-unknown', failureCategory: 'report-budget',
      truncation: { observedCases: 901, omittedCases: 1, omittedFailedFiles: 0 },
      caseInventory: { ...forged901.caseInventory, complete: false } };
    expect(safeDiagnosticPayload(overflow)).toMatchObject({ outcome: 'infrastructure-unknown',
      failureCategory: 'report-budget', truncation: { observedCases: 901, omittedCases: 1 },
      caseInventory: { complete: false } });

    makeReport({ countPerFile: 40, durationMs: 86400000 });
    const overCap = parseNamed();
    expect(overCap.error).toBe('BROWSER_NODE_CASE_LIMIT');
    expect(overCap.observedCases).toBe(920);
    const incomplete = safeBrowserReport(overCap, { outcome: 'infrastructure-unknown', exitCode: null,
      failureCategory: 'report-budget' });
    expect(incomplete).toMatchObject({ outcome: 'infrastructure-unknown', failureCategory: 'report-budget',
      caseInventory: { complete: false }, truncation: { observedCases: 920, omittedCases: 920 } });
    expect(safeDiagnosticPayload(incomplete).caseInventory.complete).toBe(false);
    expect(() => safeDiagnosticPayload({ ...incomplete, failureCategory: 'PRIVATE_ERROR_SENTINEL' })).toThrow();

    const failed = safeBrowserReport({ ...parsed,
      testCases: parsed.testCases.map(test => ({ ...test, status: 'failed' })) },
    { outcome: 'failed', exitCode: 1, failureCategory: 'child-failed' });
    const profile = selectProfile({ cwd: root, candidate, cohort: 'browser', gitImpl: () => 'M\0public/index.css\0' });
    const summary = browserFailureSummary('browser-node-900-failure', failed, profile);
    const summaryBytes = Buffer.byteLength(JSON.stringify(summary));
    console.info('[browser-node-900-envelope-bytes]', JSON.stringify({ pass900: exactReportBytes,
      fail900: Buffer.byteLength(JSON.stringify(failed)), privateFailureSummary900: summaryBytes }));
    expect(summaryBytes).toBeGreaterThan(128 * 1024);
    expect(summaryBytes).toBeLessThan(MAX_BROWSER_NODE_RECORD_BYTES);
  });

  test('round-trips full private failure evidence and projects browser mode once across ready IPC', async () => {
    makeReport({ countPerFile: index => index < 3 ? 40 : 39, status: 'failed', durationMs: 86400000 });
    const parsed = parseNamed();
    const failed = safeBrowserReport(parsed, { outcome: 'failed', exitCode: 1, failureCategory: 'child-failed' });
    const evidenceDirectory = path.join(root, 'private-evidence');
    const evidence = createDiagnosticEvidence({ directory: evidenceDirectory });
    const profile = selectProfile({ cwd: root, candidate, cohort: 'browser', gitImpl: () => 'M\0public/index.css\0' });
    const summary = browserFailureSummary('browser-node-evidence', failed, profile);
    const privateBytes = Buffer.byteLength(JSON.stringify(summary));
    console.info('[browser-node-evidence-900-bytes]', JSON.stringify({ summary: privateBytes,
      recordLimit: MAX_BROWSER_NODE_RECORD_BYTES }));
    expect(privateBytes).toBeGreaterThan(128 * 1024);
    expect(privateBytes).toBeLessThan(MAX_BROWSER_NODE_RECORD_BYTES);
    expect(MAX_RECORD_BYTES).toBe(128 * 1024);
    expect(MAX_TOTAL_BYTES).toBe(512 * 1024 + 1024);
    evidence.publish(summary);
    expect(evidence.read().current.diagnostic.testCases).toHaveLength(900);
    expect(evidence.read().current.diagnostic.failureCategory).toBe('child-failed');
    expect(evidence.read().current.diagnostic.testCases[0].durationMs).toBe(86400000);

    const oversizedUnregisteredCommands = Array.from({ length: 24 }, (_, index) => ({
      id: `unregistered-command-${index}`, stage: 'node', run: { cmd: 'node', args: ['x'.repeat(3000)] }
    }));
    const unregisteredSummary = createFailureSummary({ runId: 'unregistered-record-boundary', candidate,
      commands: oversizedUnregisteredCommands.map(command => command.id),
      trustedCommands: oversizedUnregisteredCommands, outcome: 'not-started' });
    expect(Buffer.byteLength(JSON.stringify(unregisteredSummary))).toBeGreaterThan(MAX_RECORD_BYTES);
    expect(() => evidence.publish(unregisteredSummary)).toThrow('Diagnostic evidence exceeds record budget.');

    makeReport({ countPerFile: index => index < 3 ? 40 : 39, durationMs: 86400000 });
    const passing = safeBrowserReport(parseNamed());
    expect(passing.testCases).toHaveLength(900);
    const cohortProfile = selectProfile({ cwd: root, candidate, cohort: 'browser',
      gitImpl: () => 'M\0public/index.css\0' });
    const cohortReport = populateBrowserVisualEvidence(cohortProfile);
    const visualRegistry = loadRegistry();
    expect(visualRegistry).toHaveLength(53);
    expect(visualRegistry).toContainEqual(expect.objectContaining({
      caseId: 'visual:style-guide:backup-destinations', commandId: 'test-visual'
    }));
    expect(visualRegistry).toContainEqual(expect.objectContaining({
      caseId: 'visual:style-guide:backup-health', commandId: 'test-visual'
    }));
    expect(visualRegistry).toContainEqual(expect.objectContaining({
      caseId: 'visual:style-guide:keeper-care',
      specFile: 'tests/visual/keeper-ai-care-profiles.spec.js',
      commandId: 'test-visual'
    }));
    expect(cohortReport.completeInventory).toBe(true);
    expect(cohortReport.browser.cases).toHaveLength(6);
    expect(cohortReport.reports).toHaveLength(4);
    expect(new Set(cohortReport.reports.flatMap(item => item.caseIds)).size).toBe(53);
    // The synthetic writer emits 6 comparisons for the first 35 cases and 5 for the remaining 18.
    expect(cohortReport.reports.reduce((sum, item) => sum + item.caseInventory.length, 0)).toBe(300);
    expect(cohortReport.reports.reduce((sum, item) => sum + item.summary.totalExecutions, 0)).toBe(300);
    const result = await runCandidateDiagnostic({ cwd: root, mode: 'ready', cohort: 'browser', capture: () => candidate,
      gitImpl: () => 'M\0public/index.css\0', evidenceFactory: () => ({ publish: () => ({ sha256: 'e'.repeat(64) }) }),
      resourceObservers: {
        capacity: () => ({ disk: { freeBytes: 16 * 1024 ** 3 }, inodes: { freeInodes: 100000 } }),
        storage: () => ({ status: 'available', performanceClass: 'solid-state' }),
        quota: () => ({ visibility: 'mount-options', status: 'within-limit' }),
        admission: () => ({ status: 'clear' }), processObserver: () => ({ status: 'clear' })
      }, acquireLease: () => () => {}, snapshot: () => ({ cwd: root, verify() {}, cleanup() {} }),
      run: async ({ registerConsumer, profile: currentProfile }) => {
        await admittedConsumer(registerConsumer);
        return { commands: currentProfile.expectedCommands,
          results: currentProfile.trustedCommands.map(item => ({ id: item.id, status: 'pass', exitCode: 0, signal: null, durationMs: 1 })),
          profile: describeProfile(currentProfile, false), diagnosticReport: passing,
          cohortReport };
      } });
    expect(result.success).toBe(false);
    expect(result.failureSummary).not.toHaveProperty('diagnostic');
    expect(result.diagnosticReport.testCases).toHaveLength(900);
    expect(result.diagnosticReport.testCases[0].durationMs).toBe(86400000);
    expect(result.diagnosticReport.caseInventory.mode).toBe(BROWSER_NODE_DIAGNOSTIC_MODE);
    const publicInput = { ...result, ok: result.success };
    const frameBytes = Buffer.byteLength(JSON.stringify(publicInput));
    expect(frameBytes).toBeLessThan(256 * 1024);
    const child = new EventEmitter();
    child.send = jest.fn();
    const pending = operation('ready', { cwd: root }, undefined, {
      fork: () => child,
      createSupervision: async () => ({ control: { socket: '/private/socket', token: 'a'.repeat(64) },
        terminate: async () => ({ cleanup: 'confirmed' }), close: async () => {} })
    });
    await Promise.resolve();
    const requestId = child.send.mock.calls[0][0].requestId;
    child.emit('message', { version: 1, requestId, type: 'ready' });
    child.emit('message', { version: 1, requestId, type: 'result', value: publicInput });
    child.emit('close', 1, null);
    const transported = await pending;
    const projected = safeResult(transported, 'delivery ready');
    expect(projected.diagnosticReport.caseInventory.mode).toBe(BROWSER_NODE_DIAGNOSTIC_MODE);
    expect(projected.diagnosticReport.testCases).toHaveLength(900);
    expect(projected.diagnosticReport.testCases[0].durationMs).toBe(86400000);
    const bytes = Buffer.byteLength(JSON.stringify(projected));
    console.info('[browser-node-ready-ipc-bytes]', JSON.stringify({ frame: frameBytes, result: bytes,
      canonicalVisualCohort: Buffer.byteLength(JSON.stringify(projected.cohortReport)),
      browserCases: projected.cohortReport.browser.cases.length,
      visualCases: projected.cohortReport.reports.reduce((sum, item) => sum + item.caseInventory.length, 0),
      visualComparisons: projected.cohortReport.reports.reduce((sum, item) => sum + item.summary.totalExecutions, 0) }));
    expect(bytes).toBeLessThan(256 * 1024);
    expect(JSON.stringify(projected).match(/"repro":/g)).toHaveLength(1);

    const forged901 = { ...result.diagnosticReport,
      testCases: [...result.diagnosticReport.testCases, { testId: testDigest('browser-node-public-901'),
        status: 'passed', durationMs: 86400000 }],
      truncation: { ...result.diagnosticReport.truncation, observedCases: 901 },
      caseInventory: { ...result.diagnosticReport.caseInventory,
        files: result.diagnosticReport.caseInventory.files.map((item, index) => index === 0
          ? { ...item, observedCases: item.observedCases + 1 } : item) } };
    expect(Buffer.byteLength(JSON.stringify(forged901))).toBeLessThan(BROWSER_NODE_REPORT_BYTES);
    const refused901 = safeResult({ ...publicInput, diagnosticReport: forged901 }, 'delivery ready');
    expect(refused901.ok).toBe(false);
    expect(refused901).not.toHaveProperty('diagnosticReport');

    const honestOverflow = { ...result.diagnosticReport, outcome: 'infrastructure-unknown', failureCategory: 'report-budget',
      truncation: { observedCases: 901, omittedCases: 1, omittedFailedFiles: 0 },
      caseInventory: { ...forged901.caseInventory, complete: false } };
    const acceptedOverflow = safeResult({ ...publicInput, diagnosticReport: honestOverflow }, 'delivery ready');
    expect(acceptedOverflow.diagnosticReport).toMatchObject({ outcome: 'infrastructure-unknown',
      failureCategory: 'report-budget', truncation: { observedCases: 901, omittedCases: 1 },
      caseInventory: { complete: false } });

    const badFiles = { ...publicInput, profile: { ...result.profile,
      selectedTestFiles: [...result.profile.selectedTestFiles].reverse() } };
    const refusedFiles = safeResult(badFiles, 'delivery ready');
    expect(refusedFiles.ok).toBe(false);
    expect(refusedFiles).not.toHaveProperty('diagnosticReport');
    const missingMode = { ...publicInput, diagnosticReport: { ...result.diagnosticReport,
      caseInventory: { ...result.diagnosticReport.caseInventory, mode: undefined } } };
    const refusedMode = safeResult(missingMode, 'delivery ready');
    expect(refusedMode.ok).toBe(false);
    expect(refusedMode).not.toHaveProperty('diagnosticReport');
  });

  test('rotates large records within the aggregate budget and retains pending/current generations on interruption', () => {
    makeReport({ countPerFile: index => index < 3 ? 40 : 39, status: 'failed', durationMs: 86400000 });
    const failed = safeBrowserReport(parseNamed(), { outcome: 'failed', exitCode: 1, failureCategory: 'child-failed' });
    const profile = selectProfile({ cwd: root, candidate, cohort: 'browser', gitImpl: () => 'M\0public/index.css\0' });
    const summaries = Array.from({ length: 5 }, (_, index) => browserFailureSummary(`browser-rotation-${index + 1}`, failed, profile));

    const normalDirectory = path.join(root, 'normal-rotation');
    const normal = createDiagnosticEvidence({ directory: normalDirectory });
    for (const summary of summaries.slice(0, 4)) {
      normal.publish(summary);
      expect(directoryBytes(normalDirectory)).toBeLessThanOrEqual(MAX_TOTAL_BYTES);
    }
    expect(fs.readdirSync(normalDirectory).sort()).toEqual(['current.json', 'failure-a.json', 'failure-b.json', 'failure-c.json']);
    expect(normal.read()).toEqual({ current: summaries[3], previous: summaries[2] });
    expect(directoryBytes(normalDirectory)).toBeLessThanOrEqual(MAX_TOTAL_BYTES);

    const interruptedDirectory = path.join(root, 'interrupted-rotation');
    const interrupted = createDiagnosticEvidence({ directory: interruptedDirectory });
    for (const summary of summaries.slice(0, 3)) interrupted.publish(summary);
    const pointerPath = path.join(interruptedDirectory, 'current.json');
    const pointerBefore = fs.readFileSync(pointerPath);
    const pointerState = JSON.parse(pointerBefore.toString('utf8'));
    const currentPath = path.join(interruptedDirectory, pointerState.current);
    const previousPath = path.join(interruptedDirectory, pointerState.previous);
    const currentBefore = fs.readFileSync(currentPath);
    const previousBefore = fs.readFileSync(previousPath);
    const staleSlot = ['failure-a.json', 'failure-b.json', 'failure-c.json']
      .find(name => name !== pointerState.current && name !== pointerState.previous);
    const stalePath = path.join(interruptedDirectory, staleSlot);
    const pendingPath = path.join(interruptedDirectory, 'pending.json');
    const interruptedFs = new Proxy(fs, {
      get(target, property) {
        if (property === 'renameSync') return (source, destination) => {
          if (source === pendingPath && destination === stalePath) throw new Error('injected pre-rename interruption');
          return fs.renameSync(source, destination);
        };
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      }
    });
    const interruptedWriter = createDiagnosticEvidence({ directory: interruptedDirectory, fsImpl: interruptedFs, createIfMissing: false });
    expect(() => interruptedWriter.publish(summaries[3])).toThrow('injected pre-rename interruption');
    expect(fs.existsSync(pendingPath)).toBe(true);
    expect(directoryBytes(interruptedDirectory)).toBeLessThanOrEqual(MAX_TOTAL_BYTES);
    expect(fs.readFileSync(pointerPath)).toEqual(pointerBefore);
    expect(fs.readFileSync(currentPath)).toEqual(currentBefore);
    expect(fs.readFileSync(previousPath)).toEqual(previousBefore);
    expect(interrupted.read()).toEqual({ current: summaries[2], previous: summaries[1] });
    expect(() => interrupted.publish(summaries[4])).toThrow(/pending slot requires inspection/);
    expect(fs.existsSync(pendingPath)).toBe(true);
    expect(interrupted.read()).toEqual({ current: summaries[2], previous: summaries[1] });

    const substitutedDirectory = path.join(root, 'substituted-rotation');
    const substituted = createDiagnosticEvidence({ directory: substitutedDirectory });
    for (const summary of summaries.slice(0, 3)) substituted.publish(summary);
    const substitutedPointerPath = path.join(substitutedDirectory, 'current.json');
    const substitutedPointer = fs.readFileSync(substitutedPointerPath);
    const selected = JSON.parse(substitutedPointer.toString('utf8'));
    const selectedPaths = [selected.current, selected.previous].map(name => path.join(substitutedDirectory, name));
    const selectedBytes = selectedPaths.map(file => fs.readFileSync(file));
    const replacedSlot = ['failure-a.json', 'failure-b.json', 'failure-c.json']
      .find(name => name !== selected.current && name !== selected.previous);
    const replacedPath = path.join(substitutedDirectory, replacedSlot);
    const foreignPath = path.join(root, 'foreign-evidence.json');
    const foreignBytes = Buffer.from('foreign bytes must remain intact');
    fs.writeFileSync(foreignPath, foreignBytes, { mode: 0o600 });
    let replacedSlotStats = 0;
    const substitutingFs = new Proxy(fs, {
      get(target, property) {
        if (property === 'lstatSync') return (file, ...args) => {
          if (file === replacedPath && ++replacedSlotStats === 7) {
            fs.unlinkSync(replacedPath);
            fs.symlinkSync(foreignPath, replacedPath);
          }
          return fs.lstatSync(file, ...args);
        };
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      }
    });
    const substitutingWriter = createDiagnosticEvidence({ directory: substitutedDirectory,
      fsImpl: substitutingFs, createIfMissing: false });
    expect(() => substitutingWriter.publish(summaries[3])).toThrow(/rotation slot changed/);
    expect(replacedSlotStats).toBe(7);
    expect(fs.lstatSync(replacedPath).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(foreignPath)).toEqual(foreignBytes);
    expect(fs.readFileSync(substitutedPointerPath)).toEqual(substitutedPointer);
    expect(selectedPaths.map(file => fs.readFileSync(file))).toEqual(selectedBytes);
    expect(fs.existsSync(path.join(substitutedDirectory, 'pending.json'))).toBe(false);
  });
});
