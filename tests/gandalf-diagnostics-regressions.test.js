'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { computeFingerprints, parseTestReport, detectFlakyTests, parseCliArgs, changedTestFiles } = require('../scripts/detect-flaky-tests');
const { FlakeLedger, findSuspectedFlakes, normalizeOutcome } = require('../scripts/local-ci/flake-ledger');

describe('Gandalf diagnostic evidence counterexamples', () => {
  let root;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'gandalf-evidence-')); });
  afterEach(() => { fs.rmSync(root, { recursive: true }); });

  function report(value) {
    const file = path.join(root, 'report.json');
    fs.writeFileSync(file, JSON.stringify(value));
    return file;
  }

  test.each([undefined, null, '', '   ', 7, {}, 'x'.repeat(4097)])('invalid suite identity %p is never comparable', name => {
    const file = report({ numTotalTests: 1, testResults: [{ name,
      assertionResults: [{ fullName: 'case', status: 'failed' }] }] });
    const result = parseTestReport(file, 'jest', []);
    expect(result.testCases[0]).toMatchObject({ testId: 'invalid-native-case-identity',
      incompleteIdentity: true, identityReason: 'INVALID_CASE_IDENTITY' });
  });

  test.each([undefined, null, '', '   ', 7, {}, 'x'.repeat(4097)])('invalid title identity %p cannot collide with literal undefined title', fullName => {
    const file = report({ numTotalTests: 2, testResults: [{ name: 'tests/case.test.js', assertionResults: [
      { fullName, status: 'failed' }, { fullName: 'undefined', status: 'passed' }
    ] }] });
    const result = parseTestReport(file, 'jest', []);
    expect(result.testCases[0]).toMatchObject({ testId: 'invalid-native-case-identity', incompleteIdentity: true,
      identityReason: 'INVALID_CASE_IDENTITY' });
    expect(result.testCases[1].testId).toBe('tests/case.test.js::undefined');
    expect(result.testCases[1].incompleteIdentity).not.toBe(true);
    expect(result.testCases[0].testId).not.toBe(result.testCases[1].testId);
  });

  test('duplicate identities across normalized suite paths are all incomplete before any bounded slicing', () => {
    const file = report({ numTotalTests: 203, testResults: [
      { name: 'tests/./case.test.js', assertionResults: [{ fullName: 'same', status: 'passed' }] },
      { name: 'tests/case.test.js', assertionResults: [
        ...Array.from({ length: 201 }, (_, index) => ({ fullName: `unique-${index}`, status: 'passed' })),
        { fullName: 'same', status: 'failed' }
      ] }
    ] });
    const parsed = parseTestReport(file, 'jest', []);
    expect(parsed.testCases.filter(test => test.testId === 'tests/case.test.js::same')
      .map(test => test.identityReason)).toEqual(['DUPLICATE_CASE_IDENTITY', 'DUPLICATE_CASE_IDENTITY']);
    expect(parsed.testCases.slice(-200).at(-1).incompleteIdentity).toBe(true);
    const records = parsed.testCases.map(test => normalizeOutcome({ ...test, candidate: 'c', toolset: 't', environment: 'e', seed: 42 }));
    expect(findSuspectedFlakes(records)).toEqual([]);
  });

  test('unknown or malformed native case container fails closed', () => {
    const file = report({ numTotalTests: 1, testResults: [{ name: 'tests/case.test.js', assertionResults: [null] }] });
    expect(parseTestReport(file, 'jest', []).error).toBe('INVALID_REPORT_SCHEMA');
  });

  function baseline() {
    const git = args => execFileSync('git', args, { cwd: root, encoding: 'utf8', env: { ...process.env,
      GIT_AUTHOR_NAME: 'Marcos Santanna', GIT_COMMITTER_NAME: 'Marcos Santanna',
      GIT_AUTHOR_EMAIL: '2573094+mv2sa@users.noreply.github.com',
      GIT_COMMITTER_EMAIL: '2573094+mv2sa@users.noreply.github.com' } });
    git(['init', '-q', '--template=']);
    fs.writeFileSync(path.join(root, 'a.test.js'), 'test("base", () => {});');
    git(['add', '.']); git(['commit', '-qm', 'fixture']);
    git(['update-ref', 'refs/remotes/origin/master', 'HEAD']);
    return git;
  }

  test('default changed-test selection includes staged and untracked tests in deterministic order', () => {
    const git = baseline();
    fs.writeFileSync(path.join(root, 'a.test.js'), 'test("changed", () => {});');
    git(['add', 'a.test.js']);
    fs.writeFileSync(path.join(root, 'z.test.js'), 'test');
    expect(changedTestFiles(root, {})).toEqual(['a.test.js', 'z.test.js']);
    const dry = detectFlakyTests({ root, runs: 3, seed: 42, dryRun: true });
    expect(dry.commands).toHaveLength(3);
    expect(dry.commands[0].args).toContain('z.test.js');
  });

  test('empty or unresolved changed-test base fails closed; explicit files bypass discovery', () => {
    const git = baseline();
    expect(() => changedTestFiles(root, {})).toThrow('NO_CHANGED_TEST_FILES');
    expect(() => changedTestFiles(root, { LOCAL_CI_COMPARISON_BASE: 'missing' })).toThrow('COMPARISON_BASE_UNAVAILABLE');
    git(['update-ref', '-d', 'refs/remotes/origin/master']);
    expect(() => detectFlakyTests({ root, dryRun: true })).toThrow('COMPARISON_BASE_UNAVAILABLE');
    expect(detectFlakyTests({ root, files: ['a.test.js'], dryRun: true }).dryRun).toBe(true);
    fs.writeFileSync(path.join(root, 'a.test.js'), 'changed');
    expect(changedTestFiles(root, { LOCAL_CI_COMPARISON_BASE: 'HEAD' })).toEqual(['a.test.js']);
  });

  test('changed selection rejects mixed runner/config families and oversized selections', () => {
    baseline();
    fs.writeFileSync(path.join(root, 'b.spec.js'), 'test');
    fs.writeFileSync(path.join(root, 'c.test.js'), 'test');
    expect(() => detectFlakyTests({ root, dryRun: true })).toThrow('MISMATCHED_RUNNER_REJECTED');
    fs.unlinkSync(path.join(root, 'c.test.js'));
    fs.mkdirSync(path.join(root, 'tests/smoke'), { recursive: true });
    fs.writeFileSync(path.join(root, 'tests/smoke/c.spec.js'), 'test');
    expect(() => detectFlakyTests({ root, dryRun: true })).toThrow('MIXED_PLAYWRIGHT_FAMILIES_REJECTED');
    for (let i = 0; i < 21; i++) fs.writeFileSync(path.join(root, `${i}.test.js`), 'test');
    expect(() => detectFlakyTests({ root, dryRun: true })).toThrow('TOO_MANY_FILES');
  });

  test('native parser bounds reads and excludes report paths outside snapshot', () => {
    const file = report({ numTotalTests: 1, testResults: [{ name: '/outside/case.test.js',
      assertionResults: [{ fullName: 'case', status: 'passed' }] }] });
    expect(parseTestReport(file, 'jest', [], { root }).error).toBe('OUTSIDE_REPORT_ROOT');
    fs.truncateSync(file, 64 * 1024 * 1024 + 1);
    expect(parseTestReport(file, 'jest', []).error).toBe('UNSAFE_OR_OVERSIZE_REPORT');
    fs.unlinkSync(file); fs.symlinkSync(path.join(root, 'missing'), file);
    expect(parseTestReport(file, 'jest', []).testCases).toEqual([]);
  });

  test('tracked domain bytes change identity even when git status remains modified', () => {
    execFileSync('git', ['init', '-q', '--template='], { cwd: root });
    fs.mkdirSync(path.join(root, 'lib'));
    fs.writeFileSync(path.join(root, 'case.test.js'), 'test');
    const domain = path.join(root, 'lib/domain.js');
    fs.writeFileSync(domain, 'original');
    execFileSync('git', ['add', 'case.test.js', 'lib/domain.js'], { cwd: root });
    fs.writeFileSync(domain, 'first edit');
    const before = computeFingerprints(root, ['case.test.js'], 'jest', { seed: 42, workers: 1 });
    fs.writeFileSync(domain, 'second edit');
    const after = computeFingerprints(root, ['case.test.js'], 'jest', { seed: 42, workers: 1 });
    expect(after.candidateFingerprint).not.toBe(before.candidateFingerprint);
    expect(before.incompleteIdentity).toBe(true); // No committed candidate or installed runner in this fixture.
  });

  test('pending cases are not failures; an all-skipped report is not evidence of execution', () => {
    const file = report({ numTotalTests: 2, testResults: [{ name: '/checkout/tests/case.test.js', assertionResults: [
      { fullName: 'executed', status: 'passed' }, { fullName: 'not run', status: 'pending' }
    ] }] });
    const result = parseTestReport(file, 'jest', ['tests/case.test.js']);
    expect(result.error).toBeNull();
    expect(result.testCases.map(test => test.status)).toEqual(['passed', 'skipped']);
    const skipped = report({ numTotalTests: 1, testResults: [{ assertionResults: [{ title: 'not run', status: 'pending' }] }] });
    expect(parseTestReport(skipped, 'jest', []).error).toBe('ZERO_TESTS_EXECUTED');
  });

  test('Playwright repeated results retain case/project identity rather than making retry IDs', () => {
    const file = report({ suites: [{ title: 'outer', suites: [{ title: 'group', specs: [{ file: 'case.spec.js', title: 'case', tests: [
      { projectName: 'chromium', results: [{ status: 'failed' }, { status: 'passed' }] },
      { projectName: 'webkit', results: [{ status: 'skipped' }] }
    ] }] }] }] });
    const { testCases } = parseTestReport(file, 'playwright', []);
    expect(testCases[0].testId).toBe(testCases[1].testId);
    expect(testCases[2].testId).not.toBe(testCases[1].testId);
    expect(testCases[2].status).toBe('skipped');
  });

  test('ledger refuses a stale read instead of losing another run evidence', () => {
    const a = new FlakeLedger({ directory: root }), b = new FlakeLedger({ directory: root });
    const base = { testId: 'case', candidate: 'c', toolset: 't', environment: 'e', seed: 42 };
    a.recordOutcome({ ...base, status: 'passed' }); a.save(); b.load();
    a.recordOutcome({ ...base, status: 'failed' }); a.save();
    b.recordOutcome({ ...base, status: 'passed' });
    expect(() => b.save()).toThrow('LEDGER_CHANGED_RELOAD_REQUIRED');
    const verify = new FlakeLedger({ directory: root }); verify.load();
    expect(verify.getEntries()).toHaveLength(2);
    expect(verify.getSuspectedFlakes()).toHaveLength(1);
  });

  test('seedless and incomplete identities never create a suspected flake', () => {
    const base = { testId: 'case', candidate: 'c', toolset: 't', environment: 'e' };
    expect(findSuspectedFlakes(['passed', 'failed'].map(status => normalizeOutcome({ ...base, status })))).toEqual([]);
    expect(findSuspectedFlakes(['passed', 'failed'].map(status => normalizeOutcome({ ...base, status, seed: 42, incompleteIdentity: true })))).toEqual([]);
    expect(parseCliArgs(['--seed', '-42', 'case.test.js']).seed).toBe('-42');
  });

  test('an unsafe requested ledger fails instead of silently returning green', () => {
    fs.writeFileSync(path.join(root, 'case.test.js'), 'test');
    const ledger = path.join(root, 'ledger'); fs.mkdirSync(ledger, { mode: 0o755 });
    expect(() => detectFlakyTests({ root, files: ['case.test.js'], runs: 1, ledgerDir: ledger,
      silent: true, spawnImpl: () => ({ status: null, signal: 'SIGTERM' }) })).toThrow('UNSAFE_LEDGER_DIRECTORY');
  });
});
