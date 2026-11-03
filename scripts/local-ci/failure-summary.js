'use strict';

const { ALL_STAGE_COMMANDS, commandIdentity } = require('./command-manifest');
const { safeRelative } = require('./diagnostic-report');

const STATUSES = new Set(['pass', 'fail', 'error', 'warn', 'skipped-by-fail-fast']);
const SIGNALS = new Set(['SIGABRT', 'SIGBUS', 'SIGFPE', 'SIGHUP', 'SIGILL', 'SIGINT', 'SIGKILL', 'SIGPIPE', 'SIGQUIT', 'SIGSEGV', 'SIGTERM']);

function commandTable(commands, trustedCommands = ALL_STAGE_COMMANDS) {
  const table = new Map(trustedCommands.map(command => [command.id, command]));
  if (!Array.isArray(commands) || commands.length > trustedCommands.length) throw new Error('Invalid failure command selection.');
  const selected = [];
  for (const id of commands) {
    if (typeof id !== 'string' || !table.has(id) || selected.some(command => command.id === id)) throw new Error('Untrusted failure command selection.');
    selected.push(table.get(id));
  }
  return selected;
}

function resultFor(command, result) {
  if (!result) return { id: command.id, command: commandIdentity(command), cmd: command.run.cmd, argv: [...command.run.args],
    stage: command.stage, status: 'not-started', exitCode: null, signal: null, durationMs: null };
  if (result.id !== command.id || !STATUSES.has(result.status)) throw new Error('Invalid diagnostic command result.');
  const exitCode = Number.isSafeInteger(result.exitCode) && result.exitCode >= 0 && result.exitCode <= 255 ? result.exitCode : null;
  const signal = SIGNALS.has(result.signal) ? result.signal : null;
  const durationMs = Number.isFinite(result.durationMs) && result.durationMs >= 0 && result.durationMs <= 86400000 ? result.durationMs : null;
  return { id: command.id, command: commandIdentity(command), cmd: command.run.cmd, argv: [...command.run.args],
    stage: command.stage, status: result.status, exitCode, signal, durationMs };
}

function safeDiagnosticPayload(value) {
  if (!value) return null;
  if (value.version !== 1 || !['failed', 'not-started', 'infrastructure-unknown'].includes(value.outcome) ||
      !Array.isArray(value.failedFiles) || value.failedFiles.length > 100 || !Array.isArray(value.testCases) || value.testCases.length > 500) {
    throw new Error('Invalid diagnostic test report.');
  }
  const failedFiles = value.failedFiles.filter(file => typeof file === 'string' && /^[A-Za-z0-9_./-]{1,512}$/.test(file) &&
    !file.startsWith('/') && !file.split('/').some(part => part === '..' || part === '.git'));
  const testCases = value.testCases.map(test => {
    if (typeof test?.testId !== 'string' || !/^jest:[a-f0-9]{64}$/.test(test.testId) ||
        !['passed', 'failed', 'skipped', 'pending', 'todo', 'unknown'].includes(test.status)) throw new Error('Invalid pseudonymous test identity.');
    return { testId: test.testId, status: test.status };
  });
  const repro = value.repro;
  if (repro) {
    if (repro.cmd !== 'node' || !Array.isArray(repro.args) || repro.args.length !== 2 || repro.args[0] !== '-e' ||
        repro.args.some(arg => typeof arg !== 'string' || arg.length > 65536 || arg.includes('\0'))) throw new Error('Invalid diagnostic repro command.');
    const match = /^require\('\.\/scripts\/local-ci\/node-tests'\)\.runInstrumentedDiagnostic\(\{rootDir:process\.cwd\(\),files:(\[[\s\S]*\])\}\)\.then\(r=>\{process\.exitCode=r\.exitCode\},\(\)=>\{process\.exitCode=2\}\)$/.exec(repro.args[1]);
    if (!match) throw new Error('Invalid diagnostic repro command.');
    let files;
    try { files = JSON.parse(match[1]); } catch (_) { throw new Error('Invalid diagnostic repro files.'); }
    if (!Array.isArray(files) || !files.length || files.length > 200 || files.some(file => !safeRelative(file) || !file.endsWith('.test.js'))) {
      throw new Error('Invalid diagnostic repro files.');
    }
  }
  const truncation = value.truncation || { observedCases: testCases.length, omittedCases: 0, omittedFailedFiles: 0 };
  if (Object.keys(truncation).sort().join(',') !== 'observedCases,omittedCases,omittedFailedFiles' ||
      Object.values(truncation).some(count => !Number.isSafeInteger(count) || count < 0) ||
      truncation.observedCases !== testCases.length + truncation.omittedCases) throw new Error('Invalid diagnostic truncation counts.');
  return {
    version: 1,
    outcome: value.outcome,
    exitCode: Number.isSafeInteger(value.exitCode) && value.exitCode >= 0 && value.exitCode <= 255 ? value.exitCode : null,
    signal: SIGNALS.has(value.signal) ? value.signal : null,
    failedFiles,
    testCases,
    truncation: { ...truncation },
    ...(repro ? { repro: { cmd: 'node', args: [...repro.args] } } : {})
  };
}

function createFailureSummary({ runId, candidate, commands, trustedCommands = ALL_STAGE_COMMANDS, results = [], cleanupUnknown = false, artifacts = [], outcome, diagnosticReport } = {}) {
  if (typeof runId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(runId) || !candidate ||
      !/^[a-f0-9]{64}$/.test(candidate.fingerprint || '') || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(candidate.candidateTree || '')) {
    throw new Error('Invalid diagnostic run identity.');
  }
  if (!Array.isArray(results) || results.length > ALL_STAGE_COMMANDS.length) throw new Error('Invalid diagnostic results.');
  if (!Array.isArray(artifacts) || artifacts.length > 16 || artifacts.some(id => typeof id !== 'string' || !/^[a-z0-9-]{1,64}$/.test(id))) {
    throw new Error('Invalid diagnostic artifacts.');
  }
  const byId = new Map();
  for (const result of results) {
    if (!result || typeof result.id !== 'string' || byId.has(result.id)) throw new Error('Duplicate diagnostic result.');
    byId.set(result.id, result);
  }
  const rows = commandTable(commands, trustedCommands).map(command => resultFor(command, byId.get(command.id)));
  if ([...byId.keys()].some(id => !rows.some(row => row.id === id))) throw new Error('Unexpected diagnostic result.');
  const failed = rows.filter(row => row.status === 'fail' || row.status === 'error');
  const notStarted = rows.filter(row => row.status === 'not-started');
  const summaryOutcome = ['passed', 'failed', 'not-started', 'infrastructure-unknown', 'retention-unknown'].includes(outcome)
    ? outcome
    : failed.length ? 'failed' : notStarted.length ? 'not-started' : 'infrastructure-unknown';
  return {
    version: 1,
    runId,
    candidate: { fingerprint: candidate.fingerprint, candidateTree: candidate.candidateTree },
    outcome: summaryOutcome,
    failedCount: failed.length,
    notStartedCount: notStarted.length,
    commands: rows,
    failed: failed.map(({ id, command, status, exitCode, signal, durationMs }) => ({ id, command, status, exitCode, signal, durationMs })),
    notStarted: notStarted.map(({ id }) => id),
    artifactIds: artifacts,
    cleanupCertain: cleanupUnknown !== true,
    ...(diagnosticReport ? { diagnostic: safeDiagnosticPayload(diagnosticReport) } : {})
  };
}

module.exports = { createFailureSummary, commandTable, safeDiagnosticPayload };
