'use strict';

const fs = require('fs');
const path = require('path');
const { performance } = require('perf_hooks');
const { captureCandidate, compareCandidate, git } = require('./candidate-inputs');
const { createCandidateSnapshot, validateScratchParent } = require('./candidate-snapshot');
const { runSnapshotProcess } = require('./snapshot-process');
const { receiptStore } = require('./gate-receipt');
const { PREFLIGHT_COMMANDS, PROFILE_COMMAND } = require('./delivery-preflight-profile');
const { createFailureSummary } = require('./failure-summary');
const { createDiagnosticEvidence } = require('./diagnostic-evidence');
const { selectProfile, describeProfile } = require('./delivery-ready-profile');

function safeRunId() { return `diagnostic-${Date.now().toString(36)}`; }
function evidenceFor(cwd, gitImpl) {
  const gitDir = String(gitImpl(cwd, ['rev-parse', '--absolute-git-dir'])).trim();
  if (!path.isAbsolute(gitDir)) throw new Error('DIAGNOSTIC_EVIDENCE_LOCATION_UNKNOWN');
  return createDiagnosticEvidence({ directory: path.join(gitDir, 'ex02-diagnostic-evidence') });
}
function validReport(report, expectedCommands) {
  if (!report || JSON.stringify(report.commands) !== JSON.stringify(expectedCommands) || !Array.isArray(report.results)) return false;
  const expectedIds = expectedCommands.map(identity => {
    try { return JSON.parse(identity).id; } catch (_) { return null; }
  });
  if (expectedIds.some(id => typeof id !== 'string')) return false;
  const resultIds = report.results.map(result => result?.id);
  if (resultIds.some((id, index) => typeof id !== 'string' || !expectedIds.includes(id) || resultIds.indexOf(id) !== index)) return false;
  const order = resultIds.map(id => expectedIds.indexOf(id));
  if (order.some((index, pos) => pos > 0 && order[pos - 1] >= index)) return false;
  const signals = new Set(['SIGABRT', 'SIGBUS', 'SIGFPE', 'SIGHUP', 'SIGILL', 'SIGINT', 'SIGKILL', 'SIGPIPE', 'SIGQUIT', 'SIGSEGV', 'SIGTERM']);
  if (report.results.some(result => !result || !['pass', 'fail', 'error'].includes(result.status) ||
      result.exitCode !== null && (!Number.isSafeInteger(result.exitCode) || result.exitCode < 0 || result.exitCode > 255) ||
      result.signal !== null && !signals.has(result.signal) ||
      !Number.isFinite(result.durationMs) || result.durationMs < 0 || result.durationMs > 86400000 ||
      result.status === 'pass' && (result.exitCode !== 0 || result.signal !== null))) return false;
  return true;
}

function inspectDiagnosticReport({ report, mode, profile }) {
  const expected = mode === 'preflight' ? PREFLIGHT_COMMANDS : profile.expectedCommands;
  let status = validReport(report, expected) ? 'completed' : 'infrastructure-unknown';
  let failure = status === 'infrastructure-unknown' ? 'DIAGNOSTIC_REPORT_INVALID' : undefined;
  if (status === 'completed' && report.results.some(result => result.status !== 'pass' || result.signal)) {
    status = 'failed'; failure = 'DIAGNOSTIC_CHECKS_FAILED';
  }
  if (status === 'completed' && report.results.length !== expected.length) {
    status = 'infrastructure-unknown'; failure = 'DIAGNOSTIC_RESULTS_INCOMPLETE';
  }
  if (status === 'completed' && mode === 'ready') {
    const expectedProfile = describeProfile(profile, report.profile?.selectedChecksPassed);
    const fields = Object.keys(expectedProfile);
    if (!report.profile || typeof report.profile.selectedChecksPassed !== 'boolean' ||
        JSON.stringify(Object.keys(report.profile).sort()) !== JSON.stringify([...fields].sort()) ||
        fields.some(key => JSON.stringify(report.profile[key]) !== JSON.stringify(expectedProfile[key]))) {
      status = 'infrastructure-unknown'; failure = 'DIAGNOSTIC_REPORT_INVALID';
    } else if (!profile.impactAssessed || report.profile.selectedChecksPassed !== true) {
      status = 'failed'; failure = profile.impactAssessed ? 'DIAGNOSTIC_CHECKS_FAILED' : 'DIAGNOSTIC_IMPACT_UNASSESSED';
    }
  }
  return { status, failure };
}

function makeDiagnosticSummary({ mode, candidate, report, cleanupUnknown, status, runId = safeRunId(), profile } = {}) {
  const trustedCommands = mode === 'preflight' ? [PROFILE_COMMAND] : profile?.trustedCommands || [];
  const commands = trustedCommands.map(command => command.id);
  const results = (report?.results || []).map(result => result.id === PREFLIGHT_COMMANDS[0]
    ? { ...result, id: PROFILE_COMMAND.id } : result);
  return createFailureSummary({ runId, candidate, commands, trustedCommands, results, cleanupUnknown,
    artifacts: report?.diagnosticReport ? ['diagnostic-report-v1'] : [],
    outcome: status === 'completed' ? 'passed' : status, diagnosticReport: report?.diagnosticReport });
}

async function finalizeDiagnosticSnapshot({ mode, disposable, candidate, capture, cwd, env, compare = compareCandidate,
  phase, cleanupUnknown, currentStep, recaptured, initialFailure, initialStatus }) {
  let failure = initialFailure, status = initialStatus || 'completed';
  if (cleanupUnknown) return { disposable, failure, status: 'retention-unknown', cleanupUnknown: true, recaptured };
  if (disposable && !['verify-before', 'verify-after'].includes(currentStep)) {
    try { await phase('verify-after', () => disposable.verify()); }
    catch (_) { failure = mode === 'preflight' ? 'PREFLIGHT_SNAPSHOT_DRIFT' : 'READY_SNAPSHOT_DRIFT'; status = 'failed'; }
  }
  if (candidate && !recaptured) {
    recaptured = true;
    try {
      const observed = await phase('recapture', () => capture({ cwd, env }));
      if (!compare(candidate, observed)) { failure = 'DIAGNOSTIC_ORIGIN_DRIFT'; status = 'failed'; }
    } catch (_) { failure = 'DIAGNOSTIC_ORIGIN_DRIFT'; status = 'failed'; }
  }
  if (disposable) {
    try { await phase('cleanup', () => disposable.cleanup()); disposable = null; }
    catch (_) { failure = 'DIAGNOSTIC_CLEANUP_UNKNOWN'; status = 'retention-unknown'; cleanupUnknown = true; }
  }
  return { disposable, failure, status, cleanupUnknown, recaptured };
}

async function runCandidateDiagnostic({ mode = 'preflight', cwd = process.cwd(), env = process.env, scratchParent, signal,
  capture = captureCandidate, snapshot = createCandidateSnapshot, run = runSnapshotProcess,
  receiptStoreImpl = receiptStore, evidenceFactory = evidenceFor, gitImpl = git,
  now = () => performance.now() } = {}) {
  if (!['preflight', 'ready'].includes(mode)) throw new Error('INVALID_DIAGNOSTIC_MODE');
  let unlock, disposable, candidate, report, failure, profile, cleanupUnknown = false, recaptured = false;
  let consumerRegistered = 0, consumerReleased = 0;
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  const externalSignal = signal;
  signal = controller.signal;
  externalSignal?.addEventListener('abort', interrupt, { once: true });
  process.on('SIGINT', interrupt); process.on('SIGTERM', interrupt);
  if (externalSignal?.aborted) interrupt();
  const timings = [];
  let currentStep = 'setup';
  const check = () => { if (signal?.aborted) throw new Error('DIAGNOSTIC_CANCELLED'); };
  const phase = async (name, callback) => {
    currentStep = name;
    const started = now();
    try { return await callback(); }
    finally { timings.push({ phase: name, durationMs: Math.max(0, now() - started) }); }
  };
  let status = 'not-started';
  try {
    check();
    cwd = fs.realpathSync(cwd);
    if (scratchParent) validateScratchParent(scratchParent, { cwd, requiredBytes: 0 });
    // Exclusion is acquired before source capture. Never reclaim, read, publish,
    // invalidate, or record a receipt through this diagnostic lane.
    unlock = receiptStoreImpl(cwd).lock({ reclaim: false });
    candidate = await phase('capture', () => capture({ cwd, env }));
    if (mode === 'ready') profile = selectProfile({ cwd, candidate, gitImpl });
    check();
    disposable = await phase('snapshot', () => snapshot({ cwd, candidate, scratchParent }));
    await phase('verify-before', () => disposable.verify());
    check();
    const snapshotMode = mode === 'preflight' ? 'delivery-preflight' : 'delivery-ready';
    try {
      const registerConsumer = record => {
        if (typeof unlock.registerConsumer !== 'function') throw Object.assign(new Error('DIAGNOSTIC_CONSUMER_REGISTRATION_UNAVAILABLE'), { cleanupUnknown: true });
        const release = unlock.registerConsumer(record);
        if (typeof release !== 'function') throw Object.assign(new Error('DIAGNOSTIC_CONSUMER_REGISTRATION_INVALID'), { cleanupUnknown: true });
        consumerRegistered++;
        let released = false;
        return () => {
          if (released) return;
          const value = release();
          released = true;
          consumerReleased++;
          return value;
        };
      };
      report = await phase('execute', () => run({ cwd: disposable.cwd, origin: cwd, candidate, signal,
        mode: snapshotMode, registerConsumer, profile }));
      if (run !== runSnapshotProcess && (consumerRegistered === 0 || consumerReleased !== consumerRegistered)) {
        cleanupUnknown = true;
        status = 'retention-unknown';
        failure = 'DIAGNOSTIC_CONSUMER_OWNERSHIP_UNCONFIRMED';
      }
      if (!cleanupUnknown) ({ status, failure } = inspectDiagnosticReport({ report, mode, profile }));
    } catch (error) {
      if (error?.cleanupUnknown === true) {
        cleanupUnknown = true;
        status = 'retention-unknown';
        failure = 'DIAGNOSTIC_CONSUMER_CLEANUP_UNKNOWN';
      } else {
        status = 'failed';
        failure = 'DIAGNOSTIC_EXECUTION_FAILED';
      }
      report = error?.diagnosticReport || null;
      if (run !== runSnapshotProcess && (consumerRegistered === 0 || consumerReleased !== consumerRegistered)) {
        cleanupUnknown = true;
        status = 'retention-unknown';
        failure = 'DIAGNOSTIC_CONSUMER_OWNERSHIP_UNCONFIRMED';
      }
    }
  } catch (error) {
    failure = signal?.aborted ? (mode === 'preflight' ? 'PREFLIGHT_CANCELLED' : 'READY_CANCELLED')
      : ['verify-before', 'verify-after'].includes(currentStep) ? (mode === 'preflight' ? 'PREFLIGHT_SNAPSHOT_DRIFT' : 'READY_SNAPSHOT_DRIFT')
        : currentStep === 'cleanup' ? 'DIAGNOSTIC_CLEANUP_UNKNOWN' : 'DIAGNOSTIC_FAILED';
    cleanupUnknown = error?.cleanupUnknown === true;
    if (cleanupUnknown) status = 'retention-unknown';
    else if (!candidate) status = 'not-started';
    else status = 'infrastructure-unknown';
  }

  const finalized = await finalizeDiagnosticSnapshot({ mode, disposable, candidate, capture, cwd, env, phase,
    cleanupUnknown, currentStep, recaptured, initialFailure: failure, initialStatus: status });
  ({ disposable, failure, cleanupUnknown, status, recaptured } = finalized);
  if (signal.aborted) { failure = mode === 'preflight' ? 'PREFLIGHT_CANCELLED' : 'READY_CANCELLED'; if (!cleanupUnknown) status = 'failed'; }

  let failureSummary = null;
  let evidenceId;
  let evidenceError = false;
  if (candidate) {
    try {
      const summary = makeDiagnosticSummary({ mode, candidate, report, cleanupUnknown, status, profile });
      failureSummary = summary;
      if (status !== 'completed') {
        const evidence = evidenceFactory(cwd, gitImpl);
        evidenceId = evidence.publish(summary)?.sha256;
      }
    } catch (_) { evidenceError = true; }
  }

  // An unconfirmed snapshot consumer must retain its owned lock and metadata.
  if (unlock && !cleanupUnknown) {
    try { unlock(); } catch (_) {
      cleanupUnknown = true; evidenceError = true;
      if (failureSummary && candidate) {
        try {
          failureSummary = makeDiagnosticSummary({ mode, candidate, report, cleanupUnknown: true,
            status: 'retention-unknown', runId: failureSummary.runId, profile });
          evidenceId = evidenceFactory(cwd, gitImpl).publish(failureSummary)?.sha256;
        } catch (_) { /* preserve previous evidence and report uncertainty */ }
      }
    }
  }
  externalSignal?.removeEventListener('abort', interrupt);
  process.removeListener('SIGINT', interrupt); process.removeListener('SIGTERM', interrupt);
  const passed = status === 'completed' && !failure && !evidenceError && !cleanupUnknown && !signal.aborted;
  return {
    success: passed,
    fullRun: false,
    receiptPublished: false,
    authority: false,
    fullGateRequired: true,
    mode,
    selectedCoverageOnly: true,
    ...(signal.aborted ? { error: mode === 'preflight' ? 'PREFLIGHT_CANCELLED' : 'READY_CANCELLED' } : failure ? { error: failure } : {}),
    ...(cleanupUnknown ? { cleanupUnknown: true } : {}),
    ...(evidenceError ? { evidenceState: 'unknown' } : {}),
    ...(evidenceId ? { evidenceId } : {}),
    ...(failureSummary ? { failureSummary } : {}),
    ...(profile ? { profile: describeProfile(profile, profile.impactAssessed && report?.profile?.selectedChecksPassed === true) } : {}),
    timings
  };
}

function runDeliveryPreflight(options = {}) { return runCandidateDiagnostic({ ...options, mode: 'preflight' }); }

module.exports = { runCandidateDiagnostic, runDeliveryPreflight, validReport };
