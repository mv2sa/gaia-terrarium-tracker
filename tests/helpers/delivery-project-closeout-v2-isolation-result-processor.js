'use strict';

const TEST_STATUSES = new Set(['passed', 'failed', 'pending', 'todo']);
const isRecord = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const nonnegative = value => Number.isSafeInteger(value) && value >= 0;

function safeTestResult(test) {
  if (!isRecord(test) || typeof test.fullName !== 'string' || test.fullName.length > 1024 ||
      !TEST_STATUSES.has(test.status) || !nonnegative(test.invocations)) {
    throw new Error('Owned Jest processor received an invalid test-result shape.');
  }
  return { fullName: test.fullName, status: test.status, invocations: test.invocations,
    ...(nonnegative(test.duration) ? { duration: test.duration } : {}) };
}

function safeFileResult(file) {
  if (!isRecord(file) || typeof file.testFilePath !== 'string' || !Array.isArray(file.testResults) ||
      !nonnegative(file.numFailingTests) || !nonnegative(file.numPassingTests) ||
      !nonnegative(file.numPendingTests)) throw new Error('Owned Jest processor received an invalid file-result shape.');
  const { start, end, runtime } = file.perfStats || {};
  const perfStats = [start, end, runtime].every(Number.isFinite) ? { start, end, runtime } : { start: 0, end: 0, runtime: 0 };
  return { testFilePath: file.testFilePath, testResults: file.testResults.map(safeTestResult),
    numFailingTests: file.numFailingTests, numPassingTests: file.numPassingTests,
    numPendingTests: file.numPendingTests, perfStats };
}

function processResults(results) {
  const counts = ['numFailedTestSuites', 'numFailedTests', 'numPassedTestSuites', 'numPassedTests',
    'numPendingTestSuites', 'numPendingTests', 'numRuntimeErrorTestSuites', 'numTodoTests',
    'numTotalTestSuites', 'numTotalTests'];
  if (!isRecord(results) || typeof results.success !== 'boolean' || !Array.isArray(results.testResults) ||
      counts.some(name => !nonnegative(results[name]))) throw new Error('Owned Jest processor received an invalid aggregate shape.');
  const output = { success: results.success };
  for (const name of counts) output[name] = results[name];
  output.testResults = results.testResults.map(safeFileResult);
  return output;
}

module.exports = processResults;
