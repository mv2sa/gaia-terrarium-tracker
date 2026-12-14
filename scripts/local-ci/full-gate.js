'use strict';

const fs = require('fs');
const crypto = require('crypto');
const path = require('path');
const os = require('os');
const { captureCandidate, compareCandidate, candidateDrift, isDesignReviewedOnlyEnvironmentDrift } = require('./candidate-inputs');
const { createCandidateSnapshot, qualifyCandidateSnapshot, candidateRequiredBytes, createCandidateInspector } = require('./candidate-snapshot');
const { receiptStore, readOnlyReceiptStore, reusableReceipt, bootId } = require('./gate-receipt');
const { runSnapshotProcess } = require('./snapshot-process');
const { gateEvidence } = require('./gate-evidence');
const { ALL_STAGE_COMMANDS, commandIdentity } = require('./command-manifest');
const { createFailureSummary } = require('./failure-summary');
const { createDiagnosticEvidence } = require('./diagnostic-evidence');
const { safeRelative } = require('./diagnostic-report');
const { HEADROOM_BYTES, assessResourceReadiness, assertSnapshotReadiness, acquireHeavyRunLease,
  assertHeavyRunAdmission, defaultLeasePath, observeQualificationAdmission, acquireQualificationLease, candidateInodeEstimate } = require('./resource-readiness');
const { readSlot } = require('./ae05/slot-binding');

function designReviewedDriftHint(previous, candidate, receiptDrift) {
  if (receiptDrift.length !== 1 || receiptDrift[0] !== 'environment-policy' ||
      !isDesignReviewedOnlyEnvironmentDrift(previous, candidate)) return null;
  const mismatch = candidate.environment.DESIGN_REVIEWED === '1'
    ? 'The receipt omitted DESIGN_REVIEWED=1, but the current invocation sets it.'
    : 'The receipt recorded DESIGN_REVIEWED=1, but the current invocation omitted it.';
  return `${mismatch} Re-run with matching DESIGN_REVIEWED to reuse the existing receipt without rerunning the gate.`;
}

async function runFullCandidate(options) {
  const report = await runSnapshotProcess({ ...options, mode: 'run' });
  if (JSON.stringify(report.commands) !== JSON.stringify(options.commands)) throw new Error('Snapshot manifest changed during execution.');
  return report.results;
}

async function inspectSnapshotCommands(ctx, inspector) {
  ctx.disposable = inspector({ cwd: ctx.cwd, candidate: ctx.candidate, scratchParent: ctx.scratchParent });
  ctx.disposable.verify();
  if (ctx.slot) await ctx.beforeHeavyWork('inspect');
  if (ctx.controller.signal.aborted) throw new Error('Full gate interrupted.');
  const result = await runSnapshotProcess({
    cwd: ctx.disposable.cwd,
    origin: ctx.cwd,
    candidate: ctx.candidate,
    signal: ctx.controller.signal,
    mode: 'inspect',
    registerConsumer: ctx.store.registerConsumer,
    ...(ctx.slot ? { slotContainment: ctx.slot.containment, beforeHeavyWork: ctx.beforeHeavyWork } : {})
  });
  ctx.disposable.verify();
  ctx.disposable.cleanup();
  ctx.disposable = null;
  return result.commands;
}

function assertGateOwnership(ctx) {
  if (ctx.admission) assertHeavyRunAdmission(ctx.admission);
  else ctx.store.assertOwned?.();
}

function isReceiptTimeEligible(previous, { now, boot }) {
  return Boolean(previous && previous.version === 1 && previous.status === 'passed' &&
    typeof previous.runId === 'string' && previous.runId.length > 0 && previous.bootId === boot &&
    Number.isSafeInteger(now) && now >= 0 && Number.isSafeInteger(previous.startedAt) && previous.startedAt >= 0 &&
    Number.isSafeInteger(previous.endedAt) && previous.endedAt >= 0 && previous.startedAt <= previous.endedAt &&
    previous.endedAt <= now && now - previous.startedAt <= 86400000);
}

function acquireFullGateAdmission(ctx, resourceTarget, leasePath, acquireLease) {
  ctx.resourceReadiness = assessResourceReadiness({ target: resourceTarget, requiredBytes: 0, requiredInodes: 1,
    headroomBytes: HEADROOM_BYTES, fsImpl: fs, observers: ctx.resourceObservers, includeAdmission: true, leasePath });
  assertSnapshotReadiness(ctx.resourceReadiness, { requireAdmission: true, requireSolidState: false });
  ctx.releaseHeavyLease = ctx.slot ? acquireQualificationLease(ctx.qualificationSlot) : acquireLease({ leasePath,
    admissionObserver: ctx.resourceObservers.admission, processObserver: ctx.resourceObservers.processObserver, target: resourceTarget });
  ctx.admission = ctx.releaseHeavyLease?.admission;
  assertHeavyRunAdmission(ctx.admission);
}

function prepareFullGateAdmission(ctx, { force, storeFactory, resourceTarget, leasePath, acquireLease }) {
  let store;
  const peekPrevious = force || ctx.slot ? null
    : storeFactory === receiptStore ? readOnlyReceiptStore(ctx.cwd).read() : (store = storeFactory(ctx.cwd)).read();
  if (force || ctx.slot || !isReceiptTimeEligible(peekPrevious, { now: ctx.startedAt, boot: ctx.boot })) {
    acquireFullGateAdmission(ctx, resourceTarget, leasePath, acquireLease);
  } else {
    ctx.resourceReadiness = assessResourceReadiness({ target: resourceTarget, requiredBytes: 0, requiredInodes: 1,
      headroomBytes: HEADROOM_BYTES, fsImpl: fs, observers: ctx.resourceObservers, includeAdmission: false, leasePath });
    assertSnapshotReadiness(ctx.resourceReadiness, { requireAdmission: false, requireSolidState: false });
  }
  ctx.store = store || storeFactory(ctx.cwd);
}

async function verifyReusableReceipt(ctx) {
  const { previous, candidate, startedAt, boot, commands, cwd, env, capture, revoke, controller, now, getBootId, store, runId, token } = ctx;
  assertGateOwnership(ctx);
  const verified = capture({ cwd, env });
  assertGateOwnership(ctx);
  if (!compareCandidate(candidate, verified)) {
    ctx.drift = candidateDrift(candidate, verified);
    revoke();
    throw new Error(`Candidate changed during receipt verification. Changed components: ${ctx.drift.join(', ')}.`);
  }
  await new Promise(resolve => setImmediate(resolve));
  if (controller.signal.aborted) throw new Error('Full gate interrupted.');
  const verifiedAt = now();
  if (verifiedAt < startedAt || getBootId() !== boot || !reusableReceipt(previous, verified, { now: verifiedAt, boot, commands })) {
    throw new Error('Receipt verification expired or execution context changed.');
  }
  if (ctx.disposable) { ctx.disposable.cleanup(); ctx.disposable = null; }
  store.recordRun?.({
    version: 1,
    runId,
    phase: 'terminal',
    status: 'reused',
    startedAt,
    endedAt: now(),
    terminal: true,
    candidate: { fingerprint: candidate.fingerprint, candidateTree: candidate.candidateTree },
    cleanupState: 'clean'
  }, token);
  return { success: true, reused: true, candidateTree: candidate.candidateTree, fingerprint: candidate.fingerprint,
    sourceDigest: candidate.sourceDigest, runId: previous.runId, verifiedCandidate: verified,
    ...(ctx.resourceReadiness ? { resourceReadiness: ctx.resourceReadiness } : {}) };
}

function qualifyExecutionScratch(ctx) {
  const { cwd, candidate, scratchParent, resourceObservers, admission, snapshot } = ctx;
  try {
    if (snapshot === createCandidateSnapshot) {
      ctx.resourceReadiness = qualifyCandidateSnapshot({ cwd, candidate, scratchParent, resourceObservers, admission }).readiness;
    } else if (candidate?.accounting || Number.isSafeInteger(candidate?.sourceBytes) ||
        candidate?.dependencyRoot || Array.isArray(candidate?.entries)) {
      const requiredBytes = candidateRequiredBytes(cwd, candidate);
      const requiredInodes = Array.isArray(candidate.entries) ? candidateInodeEstimate(candidate).requiredInodes : 1;
      const readinessObservers = admission ? { ...resourceObservers, admission: () => {
        assertHeavyRunAdmission(admission);
        return { status: 'clear', lease: 'owned-by-this-run' };
      } } : resourceObservers;
      ctx.resourceReadiness = assessResourceReadiness({ target: scratchParent || os.tmpdir(), requiredBytes,
        requiredInodes, fsImpl: fs, observers: readinessObservers, includeAdmission: Boolean(admission) });
      assertSnapshotReadiness(ctx.resourceReadiness, { requireAdmission: Boolean(admission) });
    } else {
      assertSnapshotReadiness(ctx.resourceReadiness);
    }
  } catch (error) {
    if (error?.resourceReadiness) ctx.resourceReadiness = error.resourceReadiness;
    throw error;
  }
}

async function executeCandidateRun(ctx) {
  const { previous, candidate, revoke, store, runId, token, cwd, env, scratchParent, snapshot, evidenceFactory, run, controller, commands, now, startedAt, boot, getBootId, capture } = ctx;
  // Receipt verification may use non-SSD OS temporary storage, but a cache miss
  // must qualify the selected execution scratch before revocation, evidence, copy,
  // or any expensive stage can begin.
  qualifyExecutionScratch(ctx);
  if (previous) ctx.receiptDrift = candidateDrift(previous, candidate);
  revoke();
  store.recordRun?.({
    version: 1,
    runId,
    phase: 'revoking',
    status: 'running',
    startedAt,
    endedAt: null,
    terminal: false,
    candidate: { fingerprint: candidate.fingerprint, candidateTree: candidate.candidateTree },
    cleanupState: 'running'
  }, token);
  ctx.evidence = evidenceFactory(cwd);
  if (!ctx.disposable) {
    if (ctx.slot) await ctx.beforeHeavyWork('snapshot');
    if (controller.signal.aborted) throw new Error('Full gate interrupted.');
    ctx.disposable = snapshot({ cwd, candidate, scratchParent, admission: ctx.admission,
      resourceObservers: ctx.resourceObservers });
  }
  ctx.resourceReadiness = ctx.disposable.resourceReadiness || ctx.resourceReadiness;
  ctx.disposable.verify();
  ctx.onResourceReadiness?.(ctx.resourceReadiness);
  store.setPhase?.('running');
  store.recordRun?.({
    version: 1,
    runId,
    phase: 'running',
    status: 'running',
    startedAt,
    endedAt: null,
    terminal: false,
    candidate: { fingerprint: candidate.fingerprint, candidateTree: candidate.candidateTree },
    cleanupState: 'running'
  }, token);
  ctx.executionStarted = true;
  ctx.results = await run({ cwd: ctx.disposable.cwd, origin: cwd, candidate, signal: controller.signal, commands,
    registerConsumer: store.registerConsumer, ...(ctx.slot ? {
      slotPorts: ctx.slot.slotPorts, slotContainment: ctx.slot.containment, beforeHeavyWork: ctx.beforeHeavyWork,
      onExecution: ctx.onExecution,
    } : {}) });
  ctx.disposable.verify();
  try { ctx.recurrence = ctx.readJestEvidence(ctx.disposable.cwd, candidate); }
  catch (_) { ctx.recurrenceWarning = true; }
  ctx.nativeIdentityComplete = !ctx.results.some(result => result.signal || result.status === 'error');
  await new Promise(resolve => setImmediate(resolve));
  if (controller.signal.aborted || now() < startedAt || getBootId() !== boot) throw new Error('Full gate interrupted or clock changed.');
  const passList = ctx.results.map(result => ({ id: result.id, status: result.status }));
  if (ctx.results.some(result => result.signal) || JSON.stringify(passList) !== JSON.stringify(commands.map(id => ({ id, status: 'pass' })))) {
    throw new Error('Full gate requires every exact command, including visuals, to pass.');
  }
  ctx.nativeIdentityComplete = false;
  try { ctx.disposable.verify(); }
  catch (error) { ctx.recurrence = null; throw error; }
  ctx.nativeIdentityComplete = true;
  ctx.evidencePath = ctx.evidence.preserve({ snapshot: ctx.disposable.cwd, runId, candidate, startedAt, endedAt: now(), status: 'passed', results: ctx.results, nativeIdentityComplete: ctx.nativeIdentityComplete });
  ctx.disposable.cleanup(); ctx.disposable = null;
  assertHeavyRunAdmission(ctx.admission);
  const verified = capture({ cwd, env, ...(ctx.qualificationSlot ? { qualificationSlot: ctx.qualificationSlot } : {}) });
  assertHeavyRunAdmission(ctx.admission);
  if (!compareCandidate(candidate, verified)) {
    ctx.drift = candidateDrift(candidate, verified);
    revoke();
    throw new Error(`Candidate inputs changed during the full gate. Changed components: ${ctx.drift.join(', ')}.`);
  }
  const endedAt = now();
  ctx.recurrenceEndedAt = endedAt;
  if (controller.signal.aborted || endedAt < startedAt || endedAt - startedAt > 86400000) throw new Error('Full gate interrupted or clock changed.');
  const { fingerprint, candidateTree, sourceDigest, policyDigest, dependencyDigest, toolchainDigest, environmentDigest, comparisonBase } = candidate;
  store.publish({ version: 1, status: 'passed', runId, fingerprint, candidateTree, sourceDigest, policyDigest,
    dependencyDigest, toolchainDigest, environmentDigest, comparisonBase, startedAt, endedAt, bootId: boot, commands: passList,
    ...(candidate.comparisonBaseBinding ? { comparisonBaseBinding: candidate.comparisonBaseBinding } : {}) });
  store.recordRun?.({
    version: 1,
    runId,
    phase: 'terminal',
    status: 'passed',
    startedAt,
    endedAt,
    terminal: true,
    candidate: { fingerprint, candidateTree },
    cleanupState: 'clean'
  }, token);
  ctx.recurrencePassed = true;
  return { success: true, reused: false, candidateTree, fingerprint, sourceDigest, runId, evidencePath: ctx.evidencePath, verifiedCandidate: verified, receiptDrift: ctx.receiptDrift,
    ...(ctx.resourceReadiness ? { resourceReadiness: ctx.resourceReadiness } : {}) };
}

function recordRecurrence(ctx, recordGateRecurrence) {
  if (!ctx.executionStarted) return;
  try {
    const seen = new Set();
    let nodeExitCode;
    const normalized = ctx.results.flatMap(result => {
      const command = ALL_STAGE_COMMANDS.find(item => commandIdentity(item) === result.id || item.id === result.id);
      if (!command || seen.has(command.id)) return [];
      seen.add(command.id);
      if (command.id === 'test') nodeExitCode = result.exitCode;
      const signal = /^SIG(?:ABRT|BUS|FPE|HUP|ILL|INT|KILL|PIPE|QUIT|SEGV|TERM)$/.test(result.signal || '')
        ? result.signal : null;
      const status = ['pass', 'fail', 'error', 'skipped', 'skipped-by-fail-fast', 'cancelled'].includes(result.status) && (!result.signal || signal)
        ? result.status : 'error';
      return [{ id: command.id, status, signal }];
    });
    const node = normalized.find(result => result.id === 'test');
    const comparable = !ctx.cleanupUncertain && !ctx.controller.signal.aborted && !ctx.drift.length &&
      ['pass', 'fail'].includes(node?.status) && !node.signal;
    const native = comparable && ctx.nativeIdentityComplete && !ctx.recurrencePassed &&
      node.status === 'fail' && nodeExitCode === 1 ? ctx.recurrence?.native : null;
    const recorded = recordGateRecurrence({ cwd: ctx.cwd, runId: ctx.runId, candidate: ctx.candidate,
      startedAt: ctx.startedAt, endedAt: ctx.recurrenceEndedAt ?? ctx.startedAt,
      outcome: ctx.cleanupUncertain || ctx.controller.signal.aborted ? 'aborted'
        : ctx.recurrencePassed ? 'passed' : 'failed',
      commands: normalized, jest: comparable ? ctx.recurrence?.jest ?? null : null,
      ...(native ? { native } : {}) });
    if (recorded === false) ctx.recurrenceWarning = true;
  } catch (_) { ctx.recurrenceWarning = true; }
  if (ctx.recurrenceWarning) {
    try { console.warn('Local CI recurrence diagnostics unavailable.'); } catch (_) { /* Diagnostics are optional. */ }
  }
}

function handleGateFailure(error, ctx) {
  let cleanupUnknown = error.cleanupUnknown === true;
  const { cwd, runId, candidate, startedAt, now, results, nativeIdentityComplete, controller, executionStarted, disposable, evidence, unlock, force, revocationStarted, receiptDrift, revoke, store } = ctx;
  if (error.code === 'CANDIDATE_SOURCE_DRIFT') ctx.drift = ['source-bytes'];
  if ((ctx.recurrence?.jest || ctx.recurrence?.native) && !cleanupUnknown && !ctx.drift.length && !controller.signal.aborted) {
    // The verified snapshot binds its files, but the runner also uses the live prepared
    // toolset. Failed candidates do not reach the normal final identity fence. Recheck
    // only when projected Jest or native evidence exists, under this same admission.
    try {
      assertHeavyRunAdmission(ctx.admission);
      if (!compareCandidate(candidate, ctx.capture({ cwd, env: ctx.env }))) ctx.recurrence = null;
      assertHeavyRunAdmission(ctx.admission);
    } catch (_) { ctx.recurrence = null; }
  }
  let evidencePath = ctx.evidencePath;
  if (evidence && !cleanupUnknown) {
    const details = { runId, candidate, startedAt, endedAt: now(), status: 'failed', results,
      nativeIdentityComplete: nativeIdentityComplete && !controller.signal.aborted };
    ctx.recurrenceEndedAt = details.endedAt;
    try { evidencePath = evidence.preserve({ ...details, snapshot: executionStarted ? disposable?.cwd : undefined }); }
    catch (_) {
      error = Object.assign(new Error(`${error.message} Gate evidence retention failed.`), { cleanupUnknown });
      try { evidencePath = evidence.preserve({ ...details, results: [], retentionFailed: true }); } catch (_) { /* Storage itself may be unavailable. */ }
    }
  }
  let cleanupState = cleanupUnknown ? 'unknown' : 'clean';
  if (cleanupUnknown) cleanupState = 'unknown';
  if (ctx.disposable && !cleanupUnknown) {
    try {
      ctx.disposable.cleanup();
    } catch (_cleanupError) {
      cleanupState = 'unknown';
      cleanupUnknown = true;
      error = Object.assign(new Error('Full gate failed and owned snapshot cleanup failed.'), { cleanupUnknown: true });
    }
    ctx.disposable = null;
  }
  let failureSummary;
  try {
    if (!candidate) throw new Error('Failure summary requires a captured candidate.');
    const trusted = ALL_STAGE_COMMANDS;
    const commandIds = trusted.map(command => command.id);
    const normalizedResults = results.map(result => {
      const command = trusted.find(item => commandIdentity(item) === result.id || item.id === result.id);
      if (!command) throw new Error('Failure result is not in the trusted manifest.');
      return { ...result, id: command.id };
    });
    const summary = createFailureSummary({ runId, candidate,
      commands: commandIds, trustedCommands: trusted, results: normalizedResults, cleanupUnknown,
      artifacts: evidencePath ? ['gate-evidence-v1'] : [], outcome: cleanupUnknown ? 'retention-unknown'
        : results.length ? 'failed' : ctx.executionStarted ? 'infrastructure-unknown' : 'not-started' });
    failureSummary = summary;
    ctx.failureSummary = summary;
    const gitDir = String(require('./candidate-inputs').git(cwd, ['rev-parse', '--absolute-git-dir'])).trim();
    createDiagnosticEvidence({ directory: path.join(gitDir, 'ex02-diagnostic-evidence') }).publish(summary);
  } catch (_) { /* Failure summaries are additive diagnostics, never gate authority. */ }
  const receiptPreserved = Boolean(unlock && !executionStarted && !force && !revocationStarted && ctx.drift.length === 0 && !cleanupUnknown);
  if (unlock) {
    const preserveHistorical = !executionStarted && !force && !revocationStarted && ctx.drift.length === 0;
    try {
      if (!preserveHistorical && !cleanupUnknown) revoke();
      const endedAt = now();
      ctx.recurrenceEndedAt = endedAt;
      store.recordRun?.({
        version: 1,
        runId,
        phase: 'terminal',
        status: controller.signal.aborted ? 'aborted' : 'failed',
        startedAt,
        endedAt,
        terminal: true,
        candidate: candidate ? { fingerprint: candidate.fingerprint, candidateTree: candidate.candidateTree } : null,
        cleanupState: cleanupUnknown ? 'unknown' : cleanupState
      }, unlock.token);
    } catch (_) { cleanupState = 'unknown'; }
  }
  ctx.cleanupUncertain = cleanupState === 'unknown' || cleanupUnknown;
  if (!ctx.cleanupUncertain && receiptPreserved && ctx.designReviewedDriftHint) {
    try { console.warn(ctx.designReviewedDriftHint); } catch (_) { /* Diagnostics are optional. */ }
  }
  ctx.failedMessage = ctx.cleanupUncertain ? 'Full gate cleanup unconfirmed.' : error.message;
  if (ctx.cleanupUncertain) ctx.disposable = null;
  const failedFiles = !ctx.cleanupUncertain && !ctx.drift.length && !controller.signal.aborted && Array.isArray(ctx.recurrence?.jest?.cases)
    ? [...new Set(ctx.recurrence.jest.cases.filter(item => item?.status === 'failed').map(item => safeRelative(item.file))
      .filter(file => file && /^tests\/[A-Za-z0-9_./-]+\.test\.js$/.test(file)))].sort().slice(0, 100) : [];
  const message = ctx.cleanupUncertain ? 'Full gate cleanup unconfirmed.'
    : [error.message, receiptPreserved && ctx.designReviewedDriftHint].filter(Boolean).join(' ');
  return { success: false, reused: false, error: message, drift: ctx.drift, receiptDrift,
    ...(ctx.resourceReadiness ? { resourceReadiness: ctx.resourceReadiness } : {}),
    ...(ctx.cleanupUncertain ? { cleanupUnknown: true } : {}), ...(evidencePath ? { runId, evidencePath } : {}),
    ...(failureSummary ? { failureSummary } : {}), ...(failedFiles.length ? { failedFiles } : {}) };
}

// Public hook/CLI seam. No env flag or receipt path override. Injected callbacks
// exist for tests; normal callers supply only cwd and force.
async function ensureFullGate({ cwd = process.cwd(), force = false, env = process.env,
  capture = captureCandidate, snapshot = createCandidateSnapshot, storeFactory = receiptStore,
  run = runFullCandidate, now = Date.now, getBootId = bootId,
  commands, inspector = createCandidateInspector, scratchParent, evidenceFactory = gateEvidence,
  signal: externalSignal, validateCandidate, resourceObservers = {}, leasePath = defaultLeasePath(),
  acquireLease = acquireHeavyRunLease, onResourceReadiness, qualificationSlot, beforeHeavyWork, onExecution,
  readJestEvidence = (snapshotPath, candidate) => require('./recurrence-jest').readJestEvidence(snapshotPath, candidate),
  recordGateRecurrence = input => require('./gate-recurrence').recordGateRecurrence(input) } = {}) {
  const ctx = {
    cwd, force, env, capture, snapshot, run, now, getBootId, scratchParent, evidenceFactory, resourceObservers, onResourceReadiness,
    runId: crypto.randomUUID(), startedAt: now(), results: [], drift: [], receiptDrift: [],
    executionStarted: false, nativeIdentityComplete: false, revocationStarted: false,
    cleanupUncertain: false, disposable: null, evidence: null, evidencePath: undefined, qualificationSlot, beforeHeavyWork, onExecution,
    resourceReadiness: null, releaseHeavyLease: null, admission: null, readJestEvidence
  };
  const controller = new AbortController();
  ctx.controller = controller;
  const usesHostToolset = capture === captureCandidate && run === runFullCandidate;
  const interrupt = () => { controller.abort(); };
  const revoke = () => { ctx.store.setPhase?.('revoking'); ctx.revocationStarted = true; ctx.store.invalidate(); };
  ctx.revoke = revoke;

  try {
    ctx.cwd = fs.realpathSync(cwd);
    if (qualificationSlot !== undefined) {
      ctx.slot = readSlot(qualificationSlot);
      if (!force || ctx.slot.cwd !== ctx.cwd || ctx.slot.scratchParent !== scratchParent || !usesHostToolset ||
          typeof beforeHeavyWork !== 'function') {
        throw new Error('AE05_SLOT_CANDIDATE_REFUSED');
      }
      ctx.resourceObservers = { admission: () => observeQualificationAdmission(qualificationSlot) };
    }
    if (usesHostToolset) require('./compose-readiness').assertComposeReadiness();
    const resourceTarget = scratchParent || os.tmpdir();
    const boot = getBootId(); ctx.boot = boot;
    prepareFullGateAdmission(ctx, { force, storeFactory, resourceTarget, leasePath, acquireLease });
    ctx.unlock = ctx.store.lock();
    ctx.token = ctx.unlock.token;
    ctx.previous = ctx.store.read();
    if (!ctx.slot) { process.on('SIGINT', interrupt); process.on('SIGTERM', interrupt); }
    externalSignal?.addEventListener('abort', interrupt, { once: true });
    if (externalSignal?.aborted) interrupt();
    if (force) revoke();

    ctx.store.recordRun?.({
      version: 1,
      runId: ctx.runId,
      phase: force ? 'revoking' : 'verifying',
      status: 'running',
      startedAt: ctx.startedAt,
      endedAt: null,
      terminal: false,
      candidate: null,
      cleanupState: 'running'
    }, ctx.token);

    if (!ctx.releaseHeavyLease && !isReceiptTimeEligible(ctx.previous, { now: ctx.startedAt, boot })) {
      acquireFullGateAdmission(ctx, resourceTarget, leasePath, acquireLease);
    }
    assertGateOwnership(ctx);
    ctx.candidate = capture({ cwd: ctx.cwd, env, ...(ctx.slot ? { qualificationSlot } : {}) });
    if (usesHostToolset) {
      try {
        require('../delivery/hook-readiness').checkAncestry(path.dirname(ctx.candidate.execution.node));
      } catch (_) {
        throw new Error('Prepared Node has unsafe directory ancestry for delivery hooks. Run npm run delivery -- doctor and inspect checkout and toolset directory permissions.');
      }
    }
    assertGateOwnership(ctx);
    if (ctx.previous) {
      ctx.receiptDrift = candidateDrift(ctx.previous, ctx.candidate);
      if (!force && isReceiptTimeEligible(ctx.previous, { now: ctx.startedAt, boot })) {
        ctx.designReviewedDriftHint = designReviewedDriftHint(ctx.previous, ctx.candidate, ctx.receiptDrift);
      }
    }
    if (controller.signal.aborted) throw new Error('Full gate interrupted.');
    if (typeof validateCandidate === 'function') {
      await validateCandidate(ctx.candidate);
    }
    if (controller.signal.aborted) throw new Error('Full gate interrupted.');

    if (!ctx.releaseHeavyLease && (!ctx.previous || ctx.receiptDrift.length > 0)) {
      acquireFullGateAdmission(ctx, resourceTarget, leasePath, acquireLease);
    }
    if (!commands) {
      commands = await inspectSnapshotCommands(ctx, inspector);
    }
    ctx.commands = commands;

    if (!force && reusableReceipt(ctx.previous, ctx.candidate, { now: ctx.startedAt, boot, commands })) {
      return await verifyReusableReceipt(ctx);
    }

    if (!ctx.releaseHeavyLease) acquireFullGateAdmission(ctx, resourceTarget, leasePath, acquireLease);
    return await executeCandidateRun(ctx);
  } catch (error) {
    return handleGateFailure(error, ctx);
  } finally {
    if (ctx.disposable && !ctx.cleanupUncertain) {
      try { ctx.disposable.cleanup(); }
      catch (_) { ctx.cleanupUncertain = true; }
      ctx.disposable = null;
    }
    process.removeListener('SIGINT', interrupt); process.removeListener('SIGTERM', interrupt);
    externalSignal?.removeEventListener('abort', interrupt);
    if (!ctx.cleanupUncertain && ctx.unlock) {
      try { ctx.unlock(); ctx.unlock = null; }
      catch (_) { ctx.cleanupUncertain = true; }
    }
    if (!ctx.cleanupUncertain && ctx.releaseHeavyLease) {
      try { ctx.releaseHeavyLease(); ctx.releaseHeavyLease = null; ctx.admission = null; }
      catch (_) { ctx.cleanupUncertain = true; }
    }
    recordRecurrence(ctx, recordGateRecurrence);
    if (ctx.cleanupUncertain) return { success: false, reused: false, error: ctx.failedMessage || 'Full gate cleanup unconfirmed.', cleanupUnknown: true,
      ...(ctx.resourceReadiness ? { resourceReadiness: ctx.resourceReadiness } : {}),
      ...(ctx.failureSummary ? { failureSummary: ctx.failureSummary } : {}) };
  }
}

module.exports = { ensureFullGate, runFullCandidate };
