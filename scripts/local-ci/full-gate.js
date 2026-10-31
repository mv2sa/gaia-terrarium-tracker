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

// Public hook/CLI seam. No env flag or receipt path override. Injected callbacks
// exist for tests; normal callers supply only cwd and force.
async function ensureFullGate({ cwd = process.cwd(), force = false, env = process.env,
  capture = captureCandidate, snapshot = createCandidateSnapshot, storeFactory = receiptStore,
  run = runFullCandidate, now = Date.now, getBootId = bootId,
  commands, inspector = createCandidateInspector, scratchParent, evidenceFactory = gateEvidence, signal: externalSignal } = {}) {
  let store, unlock, disposable, candidate, evidence, evidencePath, results = [], executionStarted = false;
  let nativeIdentityComplete = false, drift = [], receiptDrift = [];
  const runId = crypto.randomUUID();
  const controller = new AbortController();
  const interrupt = () => { controller.abort(); if (store) store.invalidate(); };
  const startedAt = now();
  try {
    cwd = fs.realpathSync(cwd);
    store = storeFactory(cwd);
    unlock = store.lock();
    process.on('SIGINT', interrupt); process.on('SIGTERM', interrupt);
    externalSignal?.addEventListener('abort', interrupt, { once: true });
    if (externalSignal?.aborted) interrupt();
    if (force) store.invalidate();
    candidate = capture({ cwd, env });
    const boot = getBootId();
    if (controller.signal.aborted) throw new Error('Full gate interrupted.');
    // Read the manifest in a fresh snapshot process, not from origin require.cache.
    // Tests can inject an exact command list with a fake runner; normal callers cannot
    // select policy through CLI flags or environment variables.
    if (!commands) {
      disposable = inspector({ cwd, candidate, scratchParent });
      disposable.verify();
      commands = (await runSnapshotProcess({ cwd: disposable.cwd, origin: cwd, candidate,
        signal: controller.signal, mode: 'inspect' })).commands;
      disposable.verify();
      disposable.cleanup(); disposable = null;
    }
    const previous = store.read();
    if (!force && reusableReceipt(previous, candidate, { now: startedAt, boot, commands })) {
      const verified = capture({ cwd, env });
      if (!compareCandidate(candidate, verified)) {
        drift = candidateDrift(candidate, verified);
        throw new Error(`Candidate changed during receipt verification. Changed components: ${drift.join(', ')}.`);
      }
      if (disposable) { disposable.cleanup(); disposable = null; }
      return { success: true, reused: true, candidateTree: candidate.candidateTree, fingerprint: candidate.fingerprint,
        sourceDigest: candidate.sourceDigest, runId: previous.runId, verifiedCandidate: verified };
    }
    if (previous) receiptDrift = candidateDrift(previous, candidate);
    store.invalidate();
    evidence = evidenceFactory(cwd);
    if (!disposable) disposable = snapshot({ cwd, candidate, scratchParent });
    disposable.verify();
    executionStarted = true;
    results = await run({ cwd: disposable.cwd, origin: cwd, candidate, signal: controller.signal, commands });
    // Case-level diagnostics are comparable only after the executed snapshot's
    // source/toolset boundary is reverified, including ordinary test failures.
    disposable.verify();
    nativeIdentityComplete = !results.some(result => result.signal || result.status === 'error');
    // Synchronous stage execution can defer JS signal callbacks. Drain pending
    // signals before considering publication, never use an environment bypass.
    await new Promise(resolve => setImmediate(resolve));
    if (controller.signal.aborted || now() < startedAt || getBootId() !== boot) throw new Error('Full gate interrupted or clock changed.');
    const passList = results.map(result => ({ id: result.id, status: result.status }));
    if (results.some(result => result.signal) || JSON.stringify(passList) !== JSON.stringify(commands.map(id => ({ id, status: 'pass' })))) {
      throw new Error('Full gate requires every exact command, including visuals, to pass.');
    }
    // End checks detect persistent changes, not deliberate mutate-and-restore
    // inside a command. This is local assurance, not hostile-code containment.
    nativeIdentityComplete = false;
    disposable.verify();
    nativeIdentityComplete = true;
    evidencePath = evidence.preserve({ snapshot: disposable.cwd, runId, candidate, startedAt, endedAt: now(), status: 'passed', results, nativeIdentityComplete });
    disposable.cleanup(); disposable = null;
    const verified = capture({ cwd, env });
    if (!compareCandidate(candidate, verified)) {
      drift = candidateDrift(candidate, verified);
      throw new Error(`Candidate inputs changed during the full gate. Changed components: ${drift.join(', ')}.`);
    }
    const endedAt = now();
    if (controller.signal.aborted || endedAt < startedAt || endedAt - startedAt > 86400000) throw new Error('Full gate interrupted or clock changed.');
    const { fingerprint, candidateTree, sourceDigest, policyDigest, dependencyDigest, toolchainDigest, environmentDigest, comparisonBase } = candidate;
    store.publish({ version: 1, status: 'passed', runId, fingerprint, candidateTree, sourceDigest, policyDigest,
      dependencyDigest, toolchainDigest, environmentDigest, comparisonBase, startedAt, endedAt, bootId: boot, commands: passList });
    return { success: true, reused: false, candidateTree, fingerprint, sourceDigest, runId, evidencePath, verifiedCandidate: verified, receiptDrift };
  } catch (error) {
    if (store && unlock) store.invalidate();
    if (evidence) {
      const details = { runId, candidate, startedAt, endedAt: now(), status: 'failed', results,
        nativeIdentityComplete: nativeIdentityComplete && !controller.signal.aborted };
      try { evidencePath = evidence.preserve({ ...details, snapshot: executionStarted ? disposable?.cwd : undefined }); }
      catch (_) {
        error = new Error(`${error.message} Gate evidence retention failed.`);
        try { evidencePath = evidence.preserve({ ...details, results: [], retentionFailed: true }); } catch (_) { /* Storage itself may be unavailable. */ }
      }
    }
    if (disposable) {
      try { disposable.cleanup(); } catch (cleanupError) {
        error = new Error(`Full gate failed and owned snapshot cleanup failed: ${cleanupError.message}`);
      }
      disposable = null;
    }
    return { success: false, reused: false, error: error.message, drift, receiptDrift, ...(evidencePath ? { runId, evidencePath } : {}) };
  } finally {
    try { if (disposable) disposable.cleanup(); } finally {
      process.removeListener('SIGINT', interrupt); process.removeListener('SIGTERM', interrupt);
      externalSignal?.removeEventListener('abort', interrupt);
      if (unlock) unlock();
    }
  }
}

module.exports = { ensureFullGate, runFullCandidate };
