'use strict';

const fs = require('fs');
const { performance } = require('perf_hooks');
const { captureCandidate, compareCandidate } = require('./candidate-inputs');
const { createCandidateSnapshot, validateScratchParent } = require('./candidate-snapshot');
const { runSnapshotProcess } = require('./snapshot-process');
const { PREFLIGHT_COMMANDS } = require('./delivery-preflight-profile');

// Diagnostic coordinator: deliberately no receipt store, gate evidence or setup API.
async function runDeliveryPreflight({ cwd = process.cwd(), env = process.env, scratchParent, signal,
  capture = captureCandidate, snapshot = createCandidateSnapshot, run = runSnapshotProcess,
  now = () => performance.now() } = {}) {
  let disposable, candidate, report, failure;
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  const externalSignal = signal;
  signal = controller.signal;
  externalSignal?.addEventListener('abort', interrupt, { once: true });
  process.on('SIGINT', interrupt); process.on('SIGTERM', interrupt);
  if (externalSignal?.aborted) interrupt();
  const timings = [];
  const check = () => { if (signal?.aborted) throw new Error('PREFLIGHT_CANCELLED'); };
  const phase = async (name, callback) => {
    const started = now();
    try { return await callback(); }
    finally { timings.push({ phase: name, durationMs: Math.max(0, now() - started) }); }
  };
  try {
    check();
    cwd = fs.realpathSync(cwd);
    if (scratchParent) validateScratchParent(scratchParent, { cwd, requiredBytes: 0 });
    candidate = await phase('capture', () => capture({ cwd, env }));
    check();
    disposable = await phase('snapshot', () => snapshot({ cwd, candidate, scratchParent }));
    await phase('verify-before', () => disposable.verify());
    check();
    report = await phase('execute', () => run({ cwd: disposable.cwd, origin: cwd, candidate, signal,
      mode: 'delivery-preflight' }));
    check();
    if (JSON.stringify(report.commands) !== JSON.stringify(PREFLIGHT_COMMANDS) ||
      JSON.stringify(report.results?.map(({ id, status, signal: stopped }) => ({ id, status, signal: stopped || null }))) !==
      JSON.stringify(PREFLIGHT_COMMANDS.map(id => ({ id, status: 'pass', signal: null })))) {
      throw new Error('PREFLIGHT_DIAGNOSTICS_FAILED');
    }
  } catch (_) { failure = signal?.aborted ? 'PREFLIGHT_CANCELLED' : 'PREFLIGHT_FAILED'; }
  finally {
    if (disposable) {
      try { await phase('verify-after', () => disposable.verify()); }
      catch (_) { failure = 'PREFLIGHT_SNAPSHOT_DRIFT'; }
    }
    if (candidate) {
      try {
        const current = await phase('recapture', () => capture({ cwd, env }));
        if (!compareCandidate(candidate, current)) failure = 'PREFLIGHT_ORIGIN_DRIFT';
      } catch (_) { failure = 'PREFLIGHT_ORIGIN_DRIFT'; }
    }
    if (disposable) {
      try { await phase('cleanup', () => disposable.cleanup()); }
      catch (_) { failure = 'PREFLIGHT_CLEANUP_FAILED'; }
    }
    externalSignal?.removeEventListener('abort', interrupt);
    process.removeListener('SIGINT', interrupt); process.removeListener('SIGTERM', interrupt);
  }
  if (signal?.aborted && !failure) failure = 'PREFLIGHT_CANCELLED';
  return { success: !failure, fullRun: false, receiptPublished: false, authority: false,
    selectedCoverageOnly: true, ...(failure ? { error: failure } : {}), timings };
}

module.exports = { runDeliveryPreflight };
