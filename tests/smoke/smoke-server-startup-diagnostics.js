'use strict';

const net = require('node:net');
const os = require('node:os');
const {
  INITIALIZATION_FAILURE_PREFIX,
  parseInitializationDiagnostic
} = require('../../lib/runtime-initialization-diagnostic');

const INITIALIZATION_DIAGNOSTIC_PREFIX = INITIALIZATION_FAILURE_PREFIX;
const parseInitializationDiagnosticLine = parseInitializationDiagnostic;
const MAX_ATTEMPTS = 3;
const SAFE_OUTCOMES = new Set(['timeout', 'port-collision', 'exited-prematurely', 'setup-failed']);
const SAFE_SIGNALS = new Set(Object.keys(os.constants.signals));
const STARTUP_ATTEMPT_METADATA = new WeakMap();

class SafeDiagnosticCollector {
  constructor({ maxDiagnostics = 10, maxLineLength = 1024 } = {}) {
    this.maxDiagnostics = Number.isInteger(maxDiagnostics) ? Math.max(0, Math.min(10, maxDiagnostics)) : 10;
    this.maxLineLength = Number.isInteger(maxLineLength) ? Math.max(1, Math.min(1024, maxLineLength)) : 1024;
    this.stdoutBuffer = '';
    this.stderrBuffer = '';
    this.discarding = { stdout: false, stderr: false };
    this.diagnostics = [];
  }

  feedStdout(chunk) {
    this.stdoutBuffer = this._feedStream(this.stdoutBuffer, chunk, 'stdout');
  }

  feedStderr(chunk) {
    this.stderrBuffer = this._feedStream(this.stderrBuffer, chunk, 'stderr');
  }

  _feedStream(buffer, chunk, stream) {
    if (chunk === null || chunk === undefined) return buffer;
    let text = typeof chunk === 'string' ? chunk : String(chunk);
    if (this.discarding[stream]) {
      const newline = text.indexOf('\n');
      if (newline === -1) return '';
      this.discarding[stream] = false;
      text = text.slice(newline + 1);
    }

    const combined = buffer + text;
    let start = 0;
    let newline;
    while ((newline = combined.indexOf('\n', start)) !== -1) {
      const line = combined.slice(start, newline);
      if (line.length <= this.maxLineLength) this._processLine(line);
      start = newline + 1;
    }

    const remainder = combined.slice(start);
    if (remainder.length > this.maxLineLength) {
      this.discarding[stream] = true;
      return '';
    }
    return remainder;
  }

  flush() {
    for (const stream of ['stdout', 'stderr']) {
      const property = stream === 'stdout' ? 'stdoutBuffer' : 'stderrBuffer';
      if (!this.discarding[stream] && this[property]) this._processLine(this[property]);
      this[property] = '';
      this.discarding[stream] = false;
    }
  }

  _processLine(line) {
    if (!line) return;
    const normalizedLine = line.endsWith('\r') ? line.slice(0, -1) : line;
    const diagnostic = parseInitializationDiagnosticLine(normalizedLine);
    if (diagnostic && this.diagnostics.length < this.maxDiagnostics) this.diagnostics.push(diagnostic);
  }

  getDiagnostics() {
    return this.diagnostics.map(diagnostic => ({ ...diagnostic }));
  }
}

function normalizeDiagnostics(values, limit = 5) {
  if (!Array.isArray(values)) return [];
  const diagnostics = [];
  const maxRecords = Number.isInteger(limit) ? Math.max(0, Math.min(10, limit)) : 5;
  const maxCandidates = maxRecords * 4;
  for (let index = 0; index < values.length && index < maxCandidates && diagnostics.length < maxRecords; index += 1) {
    const candidate = values[index];
    if (!candidate || typeof candidate !== 'object') continue;
    let phase;
    let category;
    let code;
    try {
      ({ phase, category, code } = candidate);
    } catch {
      continue;
    }
    if (typeof phase !== 'string' || typeof category !== 'string' || typeof code !== 'string') continue;
    const line = `${INITIALIZATION_FAILURE_PREFIX}${JSON.stringify({ phase, category, code })}`;
    const diagnostic = parseInitializationDiagnostic(line);
    if (diagnostic) diagnostics.push(diagnostic);
  }
  return diagnostics;
}

function safeAttempt(value, fallback = 1) {
  return Number.isInteger(value) && value >= 1 && value <= MAX_ATTEMPTS ? value : fallback;
}

function safeExitCode(value) {
  return Number.isInteger(value) && value >= 0 && value <= 255 ? value : null;
}

function safeSignalCode(value) {
  return typeof value === 'string' && SAFE_SIGNALS.has(value) ? value : null;
}

function createStartupAttemptError({
  attempt = 1,
  outcome = 'exited-prematurely',
  isCollision = false,
  exitCode = null,
  signalCode = null,
  diagnostics = []
}) {
  const safeAttemptNumber = safeAttempt(attempt);
  const safeIsCollision = isCollision === true;
  const safeOutcome = safeIsCollision ? 'port-collision' : SAFE_OUTCOMES.has(outcome) ? outcome : 'exited-prematurely';
  const safeCode = safeExitCode(exitCode);
  const safeSignal = safeSignalCode(signalCode);
  const boundedDiagnostics = normalizeDiagnostics(diagnostics);
  const exitText = safeCode === null ? 'none' : safeCode;
  const signalText = safeSignal === null ? 'none' : safeSignal;
  const summary = safeOutcome === 'timeout'
    ? `Worker server timed out (attempt ${safeAttemptNumber}, exitCode: ${exitText}, signal: ${signalText}).`
    : `Worker server exited prematurely (attempt ${safeAttemptNumber}, exitCode: ${exitText}, signal: ${signalText}${safeIsCollision ? ', EADDRINUSE port collision' : ''}).`;
  const message = `${summary} Safe diagnostics: ${JSON.stringify(boundedDiagnostics)}`.slice(0, 1024);
  const error = new Error(message);
  error.attempt = safeAttemptNumber;
  error.outcome = safeOutcome;
  error.exitCode = safeCode;
  error.signalCode = safeSignal;
  error.diagnostics = boundedDiagnostics;
  if (safeIsCollision) error.code = 'EADDRINUSE';
  STARTUP_ATTEMPT_METADATA.set(error, {
    attempt: safeAttemptNumber,
    outcome: safeOutcome,
    isCollision: safeIsCollision,
    exitCode: safeCode,
    signalCode: safeSignal,
    diagnostics: boundedDiagnostics
  });
  return error;
}

function getStartupAttemptMetadata(error) {
  if (!error || (typeof error !== 'object' && typeof error !== 'function')) return null;
  const metadata = STARTUP_ATTEMPT_METADATA.get(error);
  return metadata ? { ...metadata, diagnostics: metadata.diagnostics.map(diagnostic => ({ ...diagnostic })) } : null;
}

function normalizeAttemptSummary(summary, index) {
  if (!summary || typeof summary !== 'object') return null;
  let attempt;
  let outcome;
  let exitCode;
  let signalCode;
  let diagnostics;
  try {
    ({ attempt, outcome, exitCode, signalCode, diagnostics } = summary);
  } catch {
    return null;
  }
  const fallbackAttempt = Math.min(index + 1, MAX_ATTEMPTS);
  return {
    attempt: safeAttempt(attempt, fallbackAttempt),
    outcome: SAFE_OUTCOMES.has(outcome) ? outcome : 'setup-failed',
    exitCode: safeExitCode(exitCode),
    signalCode: safeSignalCode(signalCode),
    diagnostics: normalizeDiagnostics(diagnostics, 3)
  };
}

function formatAttemptSummary(summary) {
  const diagText = summary.diagnostics.length ? ` diagnostics=${JSON.stringify(summary.diagnostics)}` : '';
  return `attempt ${summary.attempt}: outcome=${summary.outcome}, exitCode=${summary.exitCode ?? 'none'}, signal=${summary.signalCode ?? 'none'}${diagText}`;
}

function formatCompositeStartupError({
  attemptCount,
  maxAttempts,
  budgetExhausted = false,
  totalBudgetMs,
  attemptSummaries = []
}) {
  const safeMaxAttempts = Number.isInteger(maxAttempts) && maxAttempts >= 1 && maxAttempts <= MAX_ATTEMPTS ? maxAttempts : MAX_ATTEMPTS;
  const safeSummaries = Array.isArray(attemptSummaries)
    ? attemptSummaries.slice(0, MAX_ATTEMPTS).map(normalizeAttemptSummary).filter(Boolean)
    : [];
  const safeAttemptCount = Number.isInteger(attemptCount) && attemptCount >= 0 && attemptCount <= safeMaxAttempts
    ? attemptCount
    : safeSummaries.length;
  const safeBudget = Number.isInteger(totalBudgetMs) && totalBudgetMs > 0 && totalBudgetMs <= 60000 ? totalBudgetMs : 25000;
  const formattedAttempts = safeSummaries.map(formatAttemptSummary).join('; ');
  let message;
  if (budgetExhausted === true) {
    message = `Worker server startup failed: boot budget of ${safeBudget}ms exhausted before ready (${safeAttemptCount}/${safeMaxAttempts} attempts)`;
  } else {
    message = `Worker server startup failed after ${safeAttemptCount} attempts`;
  }
  if (formattedAttempts) message += ` (${formattedAttempts})`;
  message += '.';

  const error = new Error(message.slice(0, 1024));
  const lastSummary = safeSummaries[safeSummaries.length - 1];
  error.attemptCount = safeAttemptCount;
  error.attemptSummaries = safeSummaries;
  error.diagnostics = lastSummary ? lastSummary.diagnostics.map(diagnostic => ({ ...diagnostic })) : [];
  error.exitCode = lastSummary?.exitCode ?? null;
  error.signalCode = lastSummary?.signalCode ?? null;
  return error;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(err => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

function checkPortOccupied(port) {
  return new Promise(resolve => {
    const num = Number(port);
    if (!Number.isInteger(num) || num < 1 || num > 65535) return resolve(false);
    const server = net.createServer();
    server.once('error', error => resolve(error.code === 'EADDRINUSE'));
    server.listen(num, '127.0.0.1', () => server.close(() => resolve(false)));
  });
}

module.exports = {
  INITIALIZATION_FAILURE_PREFIX,
  INITIALIZATION_DIAGNOSTIC_PREFIX,
  parseInitializationDiagnostic,
  parseInitializationDiagnosticLine,
  SafeDiagnosticCollector,
  createStartupAttemptError,
  getStartupAttemptMetadata,
  formatCompositeStartupError,
  getFreePort,
  checkPortOccupied
};
