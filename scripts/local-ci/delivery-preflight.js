'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { performance } = require('perf_hooks');
const { captureCandidate, compareCandidate, git } = require('./candidate-inputs');
const { createCandidateSnapshot, validateScratchParent } = require('./candidate-snapshot');
const { runSnapshotProcess } = require('./snapshot-process');
const { receiptStore } = require('./gate-receipt');
const { PREFLIGHT_COMMANDS, PROFILE_COMMAND, PREFLIGHT_TEST_FILES, SELECTED_NODE_INVENTORY_MODE } = require('./delivery-preflight-profile');
const { createFailureSummary } = require('./failure-summary');
const { createDiagnosticEvidence } = require('./diagnostic-evidence');
const { selectProfile, describeProfile, READY_COHORTS, NATIVE_COHORT_MODE } = require('./delivery-ready-profile');
const { cohortReproduction, diagnosticReproduction } = require('./diagnostic-report');
const { BROWSER_NODE_DIAGNOSTIC_MODE, DIAGNOSTIC_MODE_FILES } = require('./native-qualification-profile');
const BROWSER_NODE_FILES = DIAGNOSTIC_MODE_FILES[BROWSER_NODE_DIAGNOSTIC_MODE];
const { HEADROOM_BYTES, assessResourceReadiness, assertSnapshotReadiness, acquireHeavyRunLease,
  defaultLeasePath, resourcePrerequisiteError, RESOURCE_REFUSAL_ACTIONS } = require('./resource-readiness');

const SELECTION_REFUSALS = new Set(['READY_CANDIDATE_BINDING_INVALID', 'READY_CHANGED_PATH_INVALID',
  'READY_CHANGED_PATH_LIMIT', 'READY_TEST_SELECTION_LIMIT', 'READY_REQUIRED_TEST_MISSING']);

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

function acquireDiagnosticResources({ cwd, scratchParent, resourceObservers, leasePath, acquireLease }) {
  const target = scratchParent || os.tmpdir();
  if (scratchParent) {
    try { validateScratchParent(scratchParent, { cwd, requiredBytes: 0, checkSpace: false }); }
    catch (_) {
      throw resourcePrerequisiteError(null, { category: 'scratch-parent-invalid',
        action: RESOURCE_REFUSAL_ACTIONS['scratch-parent-invalid'] },
      'Snapshot scratch parent is unavailable or unsafe; choose a private external directory. No snapshot was created.');
    }
  }
  const readiness = assessResourceReadiness({ target, requiredBytes: 0, requiredInodes: 1,
    headroomBytes: HEADROOM_BYTES, fsImpl: fs, observers: resourceObservers, leasePath });
  assertSnapshotReadiness(readiness);
  let release;
  try {
    release = acquireLease({ leasePath, admissionObserver: resourceObservers.admission,
      processObserver: resourceObservers.processObserver, target });
  } catch (_) {
    throw resourcePrerequisiteError(readiness, { category: 'heavy-run-admission-changed',
      action: RESOURCE_REFUSAL_ACTIONS['heavy-run-admission-changed'] },
    'Local-CI heavy-run ownership changed before admission; inspect coordination and retry only after it is clear. No snapshot was created.');
  }
  return { readiness, release };
}

function inspectDiagnosticReport({ report, mode, profile, candidate }) {
  const expected = mode === 'preflight' ? PREFLIGHT_COMMANDS : profile.expectedCommands;
  let status = validReport(report, expected) ? 'completed' : 'infrastructure-unknown';
  let failure = status === 'infrastructure-unknown' ? 'DIAGNOSTIC_REPORT_INVALID' : undefined;
  if (status === 'completed' && report.results.some(result => result.status !== 'pass' || result.signal)) {
    status = 'failed'; failure = 'DIAGNOSTIC_CHECKS_FAILED';
  }
  if (status === 'completed' && report.results.length !== expected.length) {
    status = 'infrastructure-unknown'; failure = 'DIAGNOSTIC_RESULTS_INCOMPLETE';
  }
  if (status === 'completed' && mode === 'preflight') {
    let diagnostic;
    try { diagnostic = require('./failure-summary').safeDiagnosticPayload(report.diagnosticReport); }
    catch (_) { diagnostic = null; }
    const expectedRepro = diagnosticReproduction(PREFLIGHT_TEST_FILES, undefined, SELECTED_NODE_INVENTORY_MODE);
    if (!diagnostic || diagnostic.outcome !== 'passed' || diagnostic.source?.stable !== true ||
        diagnostic.caseInventory?.complete !== true || diagnostic.caseInventory.mode !== SELECTED_NODE_INVENTORY_MODE ||
        JSON.stringify(diagnostic.repro) !== JSON.stringify(expectedRepro) ||
        !diagnostic.execution || diagnostic.execution.coverageProvider !== 'babel' || diagnostic.execution.maxWorkers !== 4 ||
        diagnostic.execution.coverageEntries !== diagnostic.execution.eligibleSources) {
      status = 'infrastructure-unknown'; failure = 'DIAGNOSTIC_REPORT_INVALID';
    }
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
    if (status === 'completed') {
      let diagnostic;
      try { diagnostic = require('./failure-summary').safeDiagnosticPayload(report.diagnosticReport); }
      catch (_) { diagnostic = null; }
      if (!diagnostic || diagnostic.outcome !== 'passed' || diagnostic.source?.stable !== true) {
        status = 'infrastructure-unknown'; failure = 'DIAGNOSTIC_REPORT_INVALID';
      } else if (!diagnostic.execution || diagnostic.execution.coverageProvider !== 'babel' ||
          diagnostic.execution.maxWorkers !== 4 || diagnostic.execution.coverageEntries !== diagnostic.execution.eligibleSources) {
        status = 'infrastructure-unknown'; failure = 'DIAGNOSTIC_REPORT_INVALID';
      } else if (profile.cohort === 'browser' &&
          (JSON.stringify(profile.selectedTestFiles) !== JSON.stringify(BROWSER_NODE_FILES) ||
           diagnostic.caseInventory?.mode !== BROWSER_NODE_DIAGNOSTIC_MODE ||
           JSON.stringify(diagnostic.repro) !== JSON.stringify(diagnosticReproduction(BROWSER_NODE_FILES, BROWSER_NODE_DIAGNOSTIC_MODE)))) {
        status = 'infrastructure-unknown'; failure = 'DIAGNOSTIC_REPORT_INVALID';
      } else if (profile.cohort === 'native' && (diagnostic.native?.mode !== 'diagnostic-native-cohort-v1' ||
          diagnostic.native.criticalPositive?.status !== 'passed')) {
        status = 'failed'; failure = 'DIAGNOSTIC_CHECKS_FAILED';
      } else if (profile.cohort === 'browser' && !require('./delivery-ready-profile').validateBrowserCohortReport(
        report.cohortReport, { profile, candidateTree: candidate?.candidateTree })) {
        status = 'infrastructure-unknown'; failure = 'DIAGNOSTIC_REPORT_INVALID';
      } else {
        const expectedNativeMode = profile.cohort === 'native' ? NATIVE_COHORT_MODE
          : profile.cohort === 'browser' ? BROWSER_NODE_DIAGNOSTIC_MODE : undefined;
        const expectedInventoryMode = profile.cohort === undefined ? SELECTED_NODE_INVENTORY_MODE
          : profile.cohort === 'browser' ? BROWSER_NODE_DIAGNOSTIC_MODE : undefined;
        const expectedRepro = diagnosticReproduction(profile.selectedTestFiles, expectedNativeMode,
          expectedInventoryMode === SELECTED_NODE_INVENTORY_MODE ? expectedInventoryMode : undefined);
        if (diagnostic.caseInventory?.mode !== expectedInventoryMode ||
            JSON.stringify(diagnostic.repro) !== JSON.stringify(expectedRepro)) {
          status = 'infrastructure-unknown'; failure = 'DIAGNOSTIC_REPORT_INVALID';
        }
      }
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

function diagnosticResult({ passed, mode, signal, failure, cleanupUnknown, evidenceError, evidenceId,
  failureSummary, profile, report, resourceReadiness, resourceRefusal, timings, candidate }) {
  // Keep the full diagnostic in private failure evidence, but transport it once.
  const publicSummary = mode === 'ready' && report?.diagnosticReport && failureSummary
    ? Object.fromEntries(Object.entries(failureSummary).filter(([key]) => key !== 'diagnostic')) : failureSummary;
  return {
    success: passed,
    ...(candidate?.candidateTree ? { candidateTree: candidate.candidateTree } : {}),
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
    ...(publicSummary ? { failureSummary: publicSummary } : {}),
    ...(profile ? { profile: describeProfile(profile, profile.impactAssessed && report?.profile?.selectedChecksPassed === true) } : {}),
    ...(profile?.cohort ? { reproduction: cohortReproduction(profile.cohort) } : {}),
    ...(mode === 'ready' && report?.diagnosticReport ? { diagnosticReport: report.diagnosticReport } : {}),
    ...(report?.cohortReport ? { cohortReport: report.cohortReport } : {}),
    ...(resourceReadiness ? { resourceReadiness } : {}),
    ...(resourceRefusal ? { resourceRefusal } : {}),
    timings
  };
}

async function runCandidateDiagnostic({ mode = 'preflight', cwd = process.cwd(), env = process.env, scratchParent, signal,
  capture = captureCandidate, snapshot = createCandidateSnapshot, run = runSnapshotProcess,
  receiptStoreImpl = receiptStore, evidenceFactory = evidenceFor, gitImpl = git,
  cohort,
  resourceObservers = {}, leasePath = defaultLeasePath(), acquireLease = acquireHeavyRunLease,
  now = () => performance.now() } = {}) {
  if (!['preflight', 'ready'].includes(mode)) throw new Error('INVALID_DIAGNOSTIC_MODE');
  if (cohort !== undefined && (mode !== 'ready' || !READY_COHORTS.includes(cohort))) throw new Error('READY_COHORT_INVALID');
  let unlock, disposable, candidate, report, failure, profile, cleanupUnknown = false, recaptured = false;
  let releaseHeavyLease, resourceReadiness = null, resourceRefusal = null;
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
    const resources = acquireDiagnosticResources({ cwd, scratchParent, resourceObservers, leasePath, acquireLease });
    resourceReadiness = resources.readiness;
    releaseHeavyLease = resources.release;
    // Exclusion is acquired before source capture. Never reclaim, read, publish,
    // invalidate, or record a receipt through this diagnostic lane.
    unlock = receiptStoreImpl(cwd).lock({ reclaim: false });
    candidate = await phase('capture', () => capture({ cwd, env }));
    if (mode === 'ready') profile = selectProfile({ cwd, candidate, gitImpl, cohort });
    check();
    disposable = await phase('snapshot', () => snapshot({ cwd, candidate, scratchParent, resourceObservers,
      admission: releaseHeavyLease.admission }));
    resourceReadiness = disposable.resourceReadiness || resourceReadiness;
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
        mode: snapshotMode, registerConsumer, profile, cohort: profile?.cohort }));
      if (run !== runSnapshotProcess && (consumerRegistered === 0 || consumerReleased !== consumerRegistered)) {
        cleanupUnknown = true;
        status = 'retention-unknown';
        failure = 'DIAGNOSTIC_CONSUMER_OWNERSHIP_UNCONFIRMED';
      }
      if (!cleanupUnknown) ({ status, failure } = inspectDiagnosticReport({ report, mode, profile, candidate }));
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
    if (error?.resourceReadiness) resourceReadiness = error.resourceReadiness;
    if (error?.resourceRefusal) resourceRefusal = error.resourceRefusal;
    failure = signal?.aborted ? (mode === 'preflight' ? 'PREFLIGHT_CANCELLED' : 'READY_CANCELLED')
      : error?.code === 'DIAGNOSTIC_RESOURCE_PREREQUISITE_FAILED' ? error.code
        : SELECTION_REFUSALS.has(error?.code) ? error.code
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
  if (releaseHeavyLease && !cleanupUnknown) {
    try { releaseHeavyLease(); releaseHeavyLease = null; }
    catch (_) { cleanupUnknown = true; evidenceError = true; failure = 'DIAGNOSTIC_RESOURCE_LEASE_CLEANUP_UNKNOWN'; }
  }
  externalSignal?.removeEventListener('abort', interrupt);
  process.removeListener('SIGINT', interrupt); process.removeListener('SIGTERM', interrupt);
  const passed = status === 'completed' && !failure && !evidenceError && !cleanupUnknown && !signal.aborted;
  return diagnosticResult({ passed, mode, signal, failure, cleanupUnknown, evidenceError, evidenceId,
    failureSummary, profile, report, resourceReadiness, resourceRefusal, timings, candidate });
}

function runDeliveryPreflight(options = {}) { return runCandidateDiagnostic({ ...options, mode: 'preflight' }); }

module.exports = { runCandidateDiagnostic, runDeliveryPreflight, validReport };
