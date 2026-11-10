'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { parseTestReport } = require('../scripts/detect-flaky-tests');

describe('runner report inventory identities', () => {
  let root;
  beforeEach(() => { root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'flake-report-inventory-'))); });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  function writeReport(value) {
    const report = path.join(root, 'report.json');
    fs.writeFileSync(report, JSON.stringify(value), { mode: 0o600 });
    return report;
  }

  test('complete Jest report preserves all 211 cases and duplicate titles get non-comparable occurrence identities', () => {
    const assertions = Array.from({ length: 211 }, (_, index) => ({
      fullName: index < 2 ? 'same title' : `case ${index}`,
      status: 'passed',
      duration: 1
    }));
    const report = writeReport({ numTotalTests: 211, testResults: [{ name: 'tests/cohort.test.js', assertionResults: assertions }] });
    const parsed = parseTestReport(report, 'jest', ['tests/cohort.test.js'], { root });
    expect(parsed.error).toBeNull();
    expect(parsed.testCases).toHaveLength(211);
    const duplicate = parsed.testCases.slice(0, 2);
    expect(duplicate.map(test => test.testId)).toEqual(['tests/cohort.test.js::same title', 'tests/cohort.test.js::same title']);
    expect(new Set(duplicate.map(test => test.occurrenceId)).size).toBe(2);
    expect(duplicate.every(test => test.incompleteIdentity && test.identityReason === 'DUPLICATE_CASE_IDENTITY')).toBe(true);
    expect(parseTestReport(report, 'jest', ['tests/cohort.test.js'], { root, requireComplete: true }).error)
      .toBe('INCOMPLETE_CASE_INVENTORY');
  });

  test.each([
    ['missing selected file', { numTotalTests: 1, testResults: [] }, 'MISSING_REPORT_FILE'],
    ['extra source file', { numTotalTests: 1, testResults: [{ name: 'tests/extra.test.js', assertionResults: [{ fullName: 'extra', status: 'passed' }] }] }, 'UNEXPECTED_REPORT_FILE'],
    ['malformed case row', { numTotalTests: 1, testResults: [{ name: 'tests/cohort.test.js', assertionResults: [null] }] }, 'INVALID_REPORT_SCHEMA'],
    ['skipped case', { numTotalTests: 1, testResults: [{ name: 'tests/cohort.test.js', assertionResults: [{ fullName: 'skip', status: 'pending' }] }] }, 'INCOMPLETE_CASE_INVENTORY'],
    ['unknown status', { numTotalTests: 1, testResults: [{ name: 'tests/cohort.test.js', assertionResults: [{ fullName: 'unknown', status: 'mystery' }] }] }, 'INCOMPLETE_CASE_INVENTORY']
  ])('%s is rejected for strict cohort inventory', (_label, payload, expected) => {
    const report = writeReport(payload);
    expect(parseTestReport(report, 'jest', ['tests/cohort.test.js'], { root, requireComplete: true }).error).toBe(expected);
  });

  test('source identities outside the candidate root are rejected', () => {
    const report = writeReport({ numTotalTests: 1, testResults: [{ name: path.join(os.tmpdir(), 'outside.test.js'),
      assertionResults: [{ fullName: 'outside', status: 'passed' }] }] });
    expect(parseTestReport(report, 'jest', ['tests/cohort.test.js'], { root, requireComplete: true }).error)
      .toBe('OUTSIDE_REPORT_ROOT');
  });

  test('Playwright retry results retain one logical identity and duplicate declarations are non-comparable', () => {
    const report = writeReport({ suites: [{ title: 'root', suites: [{ title: 'group', specs: [{ file: 'tests/cohort.spec.js', title: 'case', tests: [
      { title: 'same', projectName: 'chromium', results: [{ status: 'failed' }, { status: 'passed' }] },
      { title: 'same', projectName: 'chromium', results: [{ status: 'passed' }] }
    ] }] }] }] });
    const parsed = parseTestReport(report, 'playwright', ['tests/cohort.spec.js'], { root });
    expect(parsed.error).toBeNull();
    expect(parsed.testCases).toHaveLength(3);
    expect(parsed.testCases[0].testId).toBe(parsed.testCases[1].testId);
    expect(parsed.testCases[0].occurrenceId).not.toBe(parsed.testCases[2].occurrenceId);
    expect(parsed.testCases.every(test => test.incompleteIdentity === true)).toBe(true);
  });
});
