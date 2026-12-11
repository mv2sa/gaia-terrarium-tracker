'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { safeTestReport, diagnosticReproduction, testDigest } = require('../scripts/local-ci/diagnostic-report');
const { safeDiagnosticPayload } = require('../scripts/local-ci/failure-summary');
const { DIAGNOSTIC_MODE_FILES, DIAGNOSTIC_MODE_CRITICAL_POSITIVE } = require('../scripts/local-ci/native-qualification-profile');
const { loadRegistry, validateComparisonExecutions } = require('../scripts/local-ci/visual-comparison-results');
const { selectProfile, buildBrowserCohortReport, validateBrowserCohortReport } = require('../scripts/local-ci/delivery-ready-profile');
const { runNodeTests } = require('../scripts/local-ci/node-tests');
const browserCohort = require('../scripts/local-ci/browser-cohort');

const candidate = { fingerprint: 'a'.repeat(64), candidateTree: 'b'.repeat(40), comparisonBase: 'c'.repeat(40) };
const mode = 'diagnostic-native-cohort-v1';
const nativeFiles = DIAGNOSTIC_MODE_FILES[mode];
const positive = DIAGNOSTIC_MODE_CRITICAL_POSITIVE[mode];

describe('CI-shaped diagnostic cohort evidence', () => {
  let root;
  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'diagnostic-cohort-')));
    fs.chmodSync(root, 0o700);
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  test('native cohort retains a complete 211-case inventory, bounded report reference, and no truncation', () => {
    const sentinel = 'PRIVATE_TEST_TITLE_SENTINEL';
    const cases = Array.from({ length: 211 }, (_, index) => {
      const file = nativeFiles[index % nativeFiles.length];
      const testId = file === positive.file && index === nativeFiles.length - 1
        ? `${file}::${positive.fullName}` : `${file}::${sentinel}_${index}`;
      return { testId, status: index === 210 ? 'failed' : 'passed' };
    });
    if (!cases.some(test => test.testId === `${positive.file}::${positive.fullName}`)) {
      cases[0].testId = `${positive.file}::${positive.fullName}`;
    }
    const repro = diagnosticReproduction(nativeFiles, mode);
    const report = safeTestReport({ parsed: { testCases: cases }, files: nativeFiles, outcome: 'failed',
      exitCode: 1, signal: null, repro, sourceIdentity: 'b'.repeat(64), sourceStable: true,
      nativeMode: mode, criticalPositiveStatus: 'passed' });
    const projected = safeDiagnosticPayload(report);
    expect(report.caseInventory.complete).toBe(true);
    expect(report.caseInventory.files.reduce((sum, item) => sum + item.observedCases, 0)).toBe(211);
    expect(projected.testCases).toHaveLength(211);
    expect(projected.truncation).toEqual({ observedCases: 211, omittedCases: 0, omittedFailedFiles: 0 });
    expect(projected.reportRefs).toEqual([{ role: 'jest-json', name: 'native-jest-report.json', retained: false }]);
    expect(JSON.stringify(projected)).not.toContain(sentinel);
  });

  test('duplicate titles receive distinct occurrence identities but remain non-comparable', () => {
    const file = 'tests/duplicates.test.js';
    const repeated = `${file}::same title`;
    const repro = diagnosticReproduction([file]);
    const report = safeTestReport({ parsed: { testCases: [
      { testId: repeated, occurrenceId: `${repeated}#occurrence:1`, status: 'passed', incompleteIdentity: true },
      { testId: repeated, occurrenceId: `${repeated}#occurrence:2`, status: 'failed', incompleteIdentity: true }
    ] }, files: [file], outcome: 'failed', exitCode: 1, signal: null, repro });
    expect(report.caseInventory.complete).toBe(false);
    expect(new Set(report.testCases.map(test => test.testId)).size).toBe(2);
    expect(report.testCases).toEqual([
      { testId: testDigest(`${repeated}#occurrence:2`), status: 'failed' },
      { testId: testDigest(`${repeated}#occurrence:1`), status: 'passed' }
    ]);
  });

  test('missing exact native critical positive fails closed without retaining its title', () => {
    const cases = nativeFiles.map(file => ({
      testId: `${file}::${file === positive.file ? 'neighbor case' : 'fixture case'}`,
      status: 'passed'
    }));
    const report = safeTestReport({ parsed: { testCases: cases }, files: nativeFiles, outcome: 'passed', exitCode: 0,
      signal: null, repro: diagnosticReproduction(nativeFiles, mode), sourceIdentity: 'c'.repeat(64), sourceStable: true,
      nativeMode: mode, criticalPositiveStatus: 'missing' });
    expect(report.outcome).toBe('infrastructure-unknown');
    expect(report.native).toMatchObject({ mode, criticalPositive: { file: positive.file, status: 'missing' } });
    expect(JSON.stringify(report)).not.toContain(positive.fullName);
    expect(safeDiagnosticPayload(report).caseInventory.complete).toBe(false);
  });

  test('source drift cannot be reported as a successful focused result', () => {
    const file = 'tests/cohort.test.js';
    const report = safeTestReport({ parsed: { testCases: [{ testId: `${file}::passed`, status: 'passed' }] },
      files: [file], outcome: 'passed', exitCode: 0, signal: null, repro: diagnosticReproduction([file]),
      sourceIdentity: 'd'.repeat(64), sourceStable: false });
    expect(report.outcome).toBe('infrastructure-unknown');
    expect(report.source).toEqual({ identity: 'd'.repeat(64), stable: false });
    expect(() => safeDiagnosticPayload({ ...report, outcome: 'passed' })).toThrow();
  });

  test('unknown and malformed selected cases remain visible but make inventory incomplete', () => {
    const file = 'tests/cohort.test.js';
    const report = safeTestReport({ parsed: { testCases: [
      { testId: `${file}::known`, status: 'passed' },
      { testId: '../outside.test.js::unknown', status: 'passed' },
      { status: 'mystery' }
    ] }, files: [file], outcome: 'failed', exitCode: 1, signal: null, repro: diagnosticReproduction([file]) });
    const projected = safeDiagnosticPayload(report);
    expect(projected.caseInventory).toMatchObject({ complete: false, files: [{ file, observedCases: 1 }], unassignedCases: 2 });
    expect(projected.testCases).toHaveLength(3);
    expect(projected.truncation).toMatchObject({ observedCases: 3, omittedCases: 0 });
  });

  function browserProfile() {
    return selectProfile({ cwd: root, candidate, cohort: 'browser', gitImpl: () => 'M\0public/index.css\0' });
  }

  function writeVisualReport(commandId, mutate = report => report) {
    const registry = loadRegistry();
    const executions = registry.filter(item => item.commandId === commandId).map(item => ({
      version: 1, caseId: item.caseId, snapshotName: '', project: 'chromium',
      testId: crypto.createHash('sha256').update(item.caseId).digest('hex').slice(0, 16), status: 'passed', soft: false
    }));
    const validated = validateComparisonExecutions({ commandId, executions, registry, requireComplete: true, mode: 'visual' });
    const report = mutate({ authority: false, version: 1, commandId, role: 'visual-full', completeInventory: validated.summary.completeInventory,
      ok: validated.ok, timestamp: new Date().toISOString(), summary: validated.summary, executions });
    const directory = path.join(root, '.local-ci-tmp/visual-comparisons');
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    fs.chmodSync(directory, 0o700);
    fs.writeFileSync(path.join(directory, `${commandId}.json`), JSON.stringify(report), { mode: 0o600 });
  }

  function populateVisualReports(mutateFor = () => report => report) {
    const profile = browserProfile();
    const cases = browserCohort.FILES.flatMap(file => Array.from({ length: browserCohort.FILE_CASES[file] }, (_, index) => ({
      testId: `playwright:${crypto.createHash('sha256').update(`${file}:${index}`).digest('hex')}`,
      file, line: index + 1, column: 1, status: 'passed', durationMs: 1
    })));
    const directory = path.join(root, '.local-ci-tmp');
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(root, browserCohort.REPORT), JSON.stringify({ version: 1, cohort: 'browser',
      candidateTree: candidate.candidateTree, authority: false, fullRun: false, receiptPublished: false,
      outcome: 'passed', completeInventory: true, source: { identity: 'b'.repeat(64), stable: true }, cases,
      policy: { workers: 4, actualWorkers: 2, retries: 0, repeatEach: 1, timeoutMs: 45000, projectId: '' },
      reportRefs: ['list.json', 'run.json'].map(name => ({ role: 'playwright-json', name, sha256: 'c'.repeat(64), retained: false }))
    }), { mode: 0o600 });
    for (const command of profile.trustedCommands.filter(item => item.stage === 'visual')) {
      writeVisualReport(command.id, mutateFor(command.id));
    }
    return profile;
  }

  test('browser cohort retains all registered visual case executions and validates the actual visual-full role', () => {
    const profile = populateVisualReports();
    const report = buildBrowserCohortReport({ cwd: root, profile, candidateTree: candidate.candidateTree });
    const validated = validateBrowserCohortReport(report, { profile, candidateTree: candidate.candidateTree });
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
    expect(validated).toMatchObject({ version: 1, cohort: 'browser', completeInventory: true, passed: true });
    expect(validated.reports.every(item => item.role === 'visual-full' && item.retained === false)).toBe(true);
    expect(validated.reports.reduce((sum, item) => sum + item.caseInventory.length, 0)).toBe(53);
    expect(validated.reports[0].caseInventory[0]).toMatchObject({ version: 1, status: 'passed', soft: false });
    expect(validated.browser.cases).toHaveLength(6);
    expect(validated.browser.policy).toMatchObject({ workers: 4, actualWorkers: 2, retries: 0, timeoutMs: 45000 });
  });

  test.each([
    ['wrong reporter role', report => ({ ...report, role: 'browser' })],
    ['missing expected case', report => {
      const executions = report.executions.slice(1);
      const validated = validateComparisonExecutions({ commandId: report.commandId, executions, registry: loadRegistry(), requireComplete: true, mode: 'visual' });
      return { ...report, executions, completeInventory: validated.summary.completeInventory, ok: validated.ok, summary: validated.summary };
    }],
    ['extra unknown case', report => ({ ...report, executions: [...report.executions, { ...report.executions[0], caseId: 'unknown-case' }] })],
    ['skipped case', report => ({ ...report, executions: [{ ...report.executions[0], status: 'skipped' }, ...report.executions.slice(1)] })],
    ['malformed case', report => ({ ...report, executions: [{ version: 1, caseId: report.executions[0].caseId }, ...report.executions.slice(1)] })]
  ])('%s visual evidence cannot claim a complete browser cohort', (_label, mutate) => {
    const profile = populateVisualReports(() => mutate);
    const report = buildBrowserCohortReport({ cwd: root, profile, candidateTree: candidate.candidateTree });
    expect(report.completeInventory).toBe(false);
    expect(report.passed).toBe(false);
    expect(validateBrowserCohortReport(report, { profile, candidateTree: candidate.candidateTree })).toMatchObject({
      completeInventory: false, passed: false
    });
  });

  test('source identity mismatch invalidates a browser cohort report', () => {
    const profile = populateVisualReports();
    const report = buildBrowserCohortReport({ cwd: root, profile, candidateTree: candidate.candidateTree });
    expect(validateBrowserCohortReport(report, { profile, candidateTree: 'e'.repeat(40) })).toBeNull();
  });

  test('focused Jest diagnostic stays explicitly non-authorizing and cannot write conventional coverage receipt', () => {
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'focused-cohort-'));
    try {
      for (const directory of ['lib', 'routes', 'scripts']) fs.mkdirSync(path.join(fixture, directory));
      fs.writeFileSync(path.join(fixture, 'server.js'), 'module.exports = 1;');
      const result = runNodeTests({ rootDir: fixture, args: ['-t', 'focused'], spawn: () => ({ status: 0 }), logger: { log() {}, error() {} } });
      expect(result).toMatchObject({ exitCode: 0, fullRun: false, evaluation: { fullRun: false }, cleanup: { removed: true } });
      expect(fs.existsSync(path.join(fixture, 'coverage/node-policy.json'))).toBe(false);
      expect(result).not.toHaveProperty('receiptPublished');
      expect(result).not.toHaveProperty('authority');
    } finally { fs.rmSync(fixture, { recursive: true, force: true }); }
  });
});
