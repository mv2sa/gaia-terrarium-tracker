'use strict';

const fs = require('fs');
const crypto = require('crypto');
const { captureCandidate, compareCandidate, candidateDrift } = require('./candidate-inputs');
const { createCandidateSnapshot, createCandidateInspector } = require('./candidate-snapshot');
const { receiptStore, reusableReceipt, bootId } = require('./gate-receipt');
const { runSnapshotProcess } = require('./snapshot-process');
const { gateEvidence } = require('./gate-evidence');

async function runFullCandidate(options) {
  const report = await runSnapshotProcess({ ...options, mode: 'run' });
  if (JSON.stringify(report.commands) !== JSON.stringify(options.commands)) throw new Error('Snapshot manifest changed during execution.');
  return report.results;
}

async function inspectSnapshotCommands(ctx, inspector) {
  ctx.disposable = inspector({ cwd: ctx.cwd, candidate: ctx.candidate, scratchParent: ctx.scratchParent });
  ctx.disposable.verify();
  const result = await runSnapshotProcess({
    cwd: ctx.disposable.cwd,
    origin: ctx.cwd,
    candidate: ctx.candidate,
    signal: ctx.controller.signal,
    mode: 'inspect',
    registerConsumer: ctx.store.registerConsumer
  });
  ctx.disposable.verify();
  ctx.disposable.cleanup();
  ctx.disposable = null;
  return result.commands;
}

async function verifyReusableReceipt(ctx) {
  const { previous, candidate, startedAt, boot, commands, cwd, env, capture, revoke, controller, now, getBootId, store, runId, token } = ctx;
  const verified = capture({ cwd, env });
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
    sourceDigest: candidate.sourceDigest, runId: previous.runId, verifiedCandidate: verified };
}

async function executeCandidateRun(ctx) {
  const { previous, candidate, revoke, store, runId, token, cwd, env, scratchParent, snapshot, evidenceFactory, run, controller, commands, now, startedAt, boot, getBootId, capture } = ctx;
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
  if (!ctx.disposable) ctx.disposable = snapshot({ cwd, candidate, scratchParent });
  ctx.disposable.verify();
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
  ctx.results = await run({ cwd: ctx.disposable.cwd, origin: cwd, candidate, signal: controller.signal, commands, registerConsumer: store.registerConsumer });
  ctx.disposable.verify();
  ctx.nativeIdentityComplete = !ctx.results.some(result => result.signal || result.status === 'error');
  await new Promise(resolve => setImmediate(resolve));
  if (controller.signal.aborted || now() < startedAt || getBootId() !== boot) throw new Error('Full gate interrupted or clock changed.');
  const passList = ctx.results.map(result => ({ id: result.id, status: result.status }));
  if (ctx.results.some(result => result.signal) || JSON.stringify(passList) !== JSON.stringify(commands.map(id => ({ id, status: 'pass' })))) {
    throw new Error('Full gate requires every exact command, including visuals, to pass.');
  }
  ctx.nativeIdentityComplete = false;
  ctx.disposable.verify();
  ctx.nativeIdentityComplete = true;
  ctx.evidencePath = ctx.evidence.preserve({ snapshot: ctx.disposable.cwd, runId, candidate, startedAt, endedAt: now(), status: 'passed', results: ctx.results, nativeIdentityComplete: ctx.nativeIdentityComplete });
  ctx.disposable.cleanup(); ctx.disposable = null;
  const verified = capture({ cwd, env });
  if (!compareCandidate(candidate, verified)) {
    ctx.drift = candidateDrift(candidate, verified);
    revoke();
    throw new Error(`Candidate inputs changed during the full gate. Changed components: ${ctx.drift.join(', ')}.`);
  }
  const endedAt = now();
  if (controller.signal.aborted || endedAt < startedAt || endedAt - startedAt > 86400000) throw new Error('Full gate interrupted or clock changed.');
  const { fingerprint, candidateTree, sourceDigest, policyDigest, dependencyDigest, toolchainDigest, environmentDigest, comparisonBase } = candidate;
  store.publish({ version: 1, status: 'passed', runId, fingerprint, candidateTree, sourceDigest, policyDigest,
    dependencyDigest, toolchainDigest, environmentDigest, comparisonBase, startedAt, endedAt, bootId: boot, commands: passList });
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
  return { success: true, reused: false, candidateTree, fingerprint, sourceDigest, runId, evidencePath: ctx.evidencePath, verifiedCandidate: verified, receiptDrift: ctx.receiptDrift };
}

function handleGateFailure(error, ctx) {
  const { runId, candidate, startedAt, now, results, nativeIdentityComplete, controller, executionStarted, disposable, evidence, unlock, force, revocationStarted, receiptDrift, revoke, store } = ctx;
  if (error.code === 'CANDIDATE_SOURCE_DRIFT') ctx.drift = ['source-bytes'];
  let evidencePath = ctx.evidencePath;
  if (evidence) {
    const details = { runId, candidate, startedAt, endedAt: now(), status: 'failed', results,
      nativeIdentityComplete: nativeIdentityComplete && !controller.signal.aborted };
    try { evidencePath = evidence.preserve({ ...details, snapshot: executionStarted ? disposable?.cwd : undefined }); }
    catch (_) {
      error = new Error(`${error.message} Gate evidence retention failed.`);
      try { evidencePath = evidence.preserve({ ...details, results: [], retentionFailed: true }); } catch (_) { /* Storage itself may be unavailable. */ }
    }
  }
  let cleanupState = error.cleanupUnknown ? 'unknown' : 'clean';
  if (ctx.disposable && !error.cleanupUnknown) {
    try {
      ctx.disposable.cleanup();
    } catch (cleanupError) {
      cleanupState = 'unknown';
      error = new Error(`Full gate failed and owned snapshot cleanup failed: ${cleanupError.message}`);
    }
    ctx.disposable = null;
  }
  if (unlock) {
    const preserveHistorical = !executionStarted && !force && !revocationStarted && ctx.drift.length === 0 && receiptDrift.length === 0;
    try {
      if (!preserveHistorical) revoke();
      store.recordRun?.({
        version: 1,
        runId,
        phase: 'terminal',
        status: controller.signal.aborted ? 'aborted' : 'failed',
        startedAt,
        endedAt: now(),
        terminal: true,
        candidate: candidate ? { fingerprint: candidate.fingerprint, candidateTree: candidate.candidateTree } : null,
        cleanupState
      }, unlock.token);
    } catch (_) { cleanupState = 'unknown'; }
  }
  ctx.cleanupUncertain = cleanupState === 'unknown';
  ctx.failedMessage = error.message;
  if (ctx.cleanupUncertain) ctx.disposable = null;
  return { success: false, reused: false, error: error.message, drift: ctx.drift, receiptDrift,
    ...(cleanupState === 'unknown' ? { cleanupUnknown: true } : {}), ...(evidencePath ? { runId, evidencePath } : {}) };
}

// Public hook/CLI seam. No env flag or receipt path override. Injected callbacks
// exist for tests; normal callers supply only cwd and force.
async function ensureFullGate({ cwd = process.cwd(), force = false, env = process.env,
  capture = captureCandidate, snapshot = createCandidateSnapshot, storeFactory = receiptStore,
  run = runFullCandidate, now = Date.now, getBootId = bootId,
  commands, inspector = createCandidateInspector, scratchParent, evidenceFactory = gateEvidence,
  signal: externalSignal, validateCandidate } = {}) {
  const ctx = {
    cwd, force, env, capture, snapshot, run, now, getBootId, scratchParent, evidenceFactory,
    runId: crypto.randomUUID(), startedAt: now(), results: [], drift: [], receiptDrift: [],
    executionStarted: false, nativeIdentityComplete: false, revocationStarted: false,
    cleanupUncertain: false, disposable: null, evidence: null, evidencePath: undefined
  };
  const controller = new AbortController();
  ctx.controller = controller;
  const interrupt = () => { controller.abort(); };
  const revoke = () => { ctx.store.setPhase?.('revoking'); ctx.revocationStarted = true; ctx.store.invalidate(); };
  ctx.revoke = revoke;

  try {
    ctx.cwd = fs.realpathSync(cwd);
    ctx.store = storeFactory(ctx.cwd);
    ctx.unlock = ctx.store.lock();
    ctx.token = ctx.unlock.token;
    ctx.previous = ctx.store.read();
    process.on('SIGINT', interrupt); process.on('SIGTERM', interrupt);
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

    ctx.candidate = capture({ cwd: ctx.cwd, env });
    if (ctx.previous) {
      ctx.receiptDrift = candidateDrift(ctx.previous, ctx.candidate);
      if (ctx.receiptDrift.length) revoke();
    }
    const boot = getBootId();
    ctx.boot = boot;
    if (controller.signal.aborted) throw new Error('Full gate interrupted.');
    if (typeof validateCandidate === 'function') {
      await validateCandidate(ctx.candidate);
    }
    if (controller.signal.aborted) throw new Error('Full gate interrupted.');

    if (!commands) {
      commands = await inspectSnapshotCommands(ctx, inspector);
    }
    ctx.commands = commands;

    if (!force && reusableReceipt(ctx.previous, ctx.candidate, { now: ctx.startedAt, boot, commands })) {
      return await verifyReusableReceipt(ctx);
    }

    return await executeCandidateRun(ctx);
  } catch (error) {
    return handleGateFailure(error, ctx);
  } finally {
    try { if (ctx.disposable) ctx.disposable.cleanup(); } finally {
      process.removeListener('SIGINT', interrupt); process.removeListener('SIGTERM', interrupt);
      externalSignal?.removeEventListener('abort', interrupt);
      if (ctx.unlock) {
        if (ctx.cleanupUncertain) return { success: false, reused: false, error: ctx.failedMessage || 'Full gate cleanup unconfirmed.', cleanupUnknown: true };
        try { ctx.unlock(); }
        catch (_) { return { success: false, reused: false, error: 'Full gate cleanup unconfirmed.', cleanupUnknown: true }; }
      }
    }
  }
}

module.exports = { ensureFullGate, runFullCandidate };
