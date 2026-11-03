'use strict';

const crypto = require('crypto');
const path = require('path');

const MAX_CASES = 500;
const MAX_FILES = 100;
const STATUS = new Set(['passed', 'failed', 'skipped', 'pending', 'todo', 'unknown']);

function safeRelative(value) {
  if (typeof value !== 'string' || value.length > 512 || path.isAbsolute(value) || value.includes('\\') ||
      value.split('/').some(part => !part || part === '.' || part === '..' || part === '.git') ||
      !/^[A-Za-z0-9_./-]+$/.test(value)) return null;
  return value;
}

function testDigest(value) {
  return `jest:${crypto.createHash('sha256').update(String(value)).digest('hex')}`;
}

function diagnosticReproduction(files) {
  if (!Array.isArray(files) || !files.length || files.length > 200 ||
      files.some(file => !safeRelative(file) || !file.endsWith('.test.js'))) throw new Error('Invalid diagnostic repro.');
  const entry = "require('./scripts/local-ci/node-tests').runInstrumentedDiagnostic({rootDir:process.cwd(),files:" +
    JSON.stringify(files) + '}).then(r=>{process.exitCode=r.exitCode},()=>{process.exitCode=2})';
  if (entry.length > 65536) throw new Error('Invalid diagnostic repro.');
  return { cmd: 'node', args: ['-e', entry] };
}

function boundReport(report) {
  while (Buffer.byteLength(JSON.stringify(report)) > 96 * 1024) {
    if (report.testCases.length) { report.testCases.pop(); report.truncation.omittedCases++; }
    else if (report.failedFiles.length) { report.failedFiles.pop(); report.truncation.omittedFailedFiles++; }
    else throw new Error('Diagnostic report budget exceeded.');
  }
  return report;
}

function safeTestReport({ parsed, files, outcome, exitCode, signal, repro }) {
  if (!['failed', 'not-started', 'infrastructure-unknown'].includes(outcome)) throw new Error('Invalid diagnostic outcome.');
  const expected = new Set(files.map(safeRelative).filter(Boolean));
  const cases = Array.isArray(parsed?.testCases) ? parsed.testCases : [];
  const priority = [], others = [];
  const failedFiles = new Set();
  for (const test of cases) {
    const rawId = typeof test?.testId === 'string' ? test.testId : '';
    const file = safeRelative(rawId.split('::', 1)[0]);
    const status = STATUS.has(test?.status) ? test.status : 'unknown';
    if (file && expected.has(file) && status === 'failed') failedFiles.add(file);
    const destination = status === 'failed' || status === 'unknown' ? priority : others;
    if (destination.length < MAX_CASES) destination.push({ testId: testDigest(rawId), status });
  }
  const testCases = priority.concat(others).slice(0, MAX_CASES);
  const normalizedSignal = ['SIGABRT', 'SIGBUS', 'SIGFPE', 'SIGHUP', 'SIGILL', 'SIGINT', 'SIGKILL', 'SIGPIPE', 'SIGQUIT', 'SIGSEGV', 'SIGTERM'].includes(signal) ? signal : null;
  const normalizedExit = Number.isSafeInteger(exitCode) && exitCode >= 0 && exitCode <= 255 ? exitCode : null;
  const safeOutcome = outcome === 'not-started' ? 'not-started'
    : parsed?.error || parsed?.infrastructureFailure || cases.length === 0 ? 'infrastructure-unknown' : outcome;
  const trustedRepro = diagnosticReproduction(files);
  if (!repro || JSON.stringify(repro) !== JSON.stringify(trustedRepro)) throw new Error('Invalid diagnostic repro.');
  return boundReport({
    version: 1,
    outcome: safeOutcome,
    exitCode: normalizedExit,
    signal: normalizedSignal,
    failedFiles: [...failedFiles].sort().slice(0, MAX_FILES),
    testCases,
    truncation: { observedCases: cases.length, omittedCases: cases.length - testCases.length,
      omittedFailedFiles: Math.max(0, failedFiles.size - MAX_FILES) },
    repro: trustedRepro
  });
}

module.exports = { safeRelative, safeTestReport, testDigest, diagnosticReproduction };
