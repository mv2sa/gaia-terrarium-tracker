'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const reconcile = require('./reconcile');
const { ID, PHASES, SHA40, TERMINAL, CANDIDATE_PIN_KEYS, SOURCE_PIN_KEYS } = require('./state');
const { observeCommittedCandidate, candidateDrift } = require('../candidate-inputs');
const { ensureFullGate } = require('../full-gate');
const { prepareToolset, verifyDistribution, provision } = require('../toolset-prepare');
const { defaultToolRoot, preparedTools, execute: toolsetExecute } = require('../toolset-profile');
const { resolveGateToolset, captureToolset } = require('../toolchain-inputs');
const { readOnlyReceiptStore, reusableReceipt, processAlive, readPrivateJson } = require('../gate-receipt');
const { gateStatus } = require('../gate-status');
const { acquireHeavyRunLease, inspectHeavyRunAdmission, scanHeavyProcesses } = require('../resource-readiness');
const { ALL_STAGE_COMMANDS, commandIdentity } = require('../command-manifest');
const { readChecked } = require('../ae02/profile');

const defaultSleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const DIAGNOSTIC_PHASES = new Set(PHASES);
const DIAGNOSTIC_CLEANUP = new Set(['confirmed', 'not-started', 'reboot-cleared', 'unknown']);
const DIAGNOSTIC_REASONS = new Set(['LIVE_BASE_STALE', 'LIVE_BASE_UNAVAILABLE', 'LOCAL_BASE_MOVED',
  'COORDINATOR_SKEW', 'ADMISSION_UNKNOWN', 'WORKTREE_LOCK_ACTIVE', 'CANDIDATE_DRIFT',
  'TOOLSET_MANIFEST_MISMATCH', 'TOOLSET_RETIRE_REQUIRED', 'TOOLSET_SPEC_MISSING', 'PRE_CLAIM_FAILED',
  'TOOLSET_PREPARE_FAILED', 'ORIGIN_MASTER_FETCHED_MID_RUN', 'RECEIPT_VERIFICATION_FAILED', 'GATE_FAILED',
  'CLEANUP_UNKNOWN', 'RUNTIME_TIMEOUT', 'STOPPED', 'deadline', 'INVALID_TRANSITION', 'SIGNAL_ABORTED',
  'ALREADY_TERMINAL', 'SUBMIT_WAIT_TIMEOUT', 'UNEXPECTED_PHASE', 'CLAIM_SKIPPED']);
const DIAGNOSTIC_DRIFT = new Set(['source-tree', 'source-bytes', 'gate-policy', 'dependencies', 'toolchain',
  'environment-policy', 'comparison-base', 'missing-identity', 'aggregate-identity']);
const DIAGNOSTIC_PREPARE_CODES = new Set(['ENETUNREACH', 'ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED',
  'EAI_AGAIN', 'EHOSTUNREACH', 'EPIPE', 'ENOENT', 'EACCES', 'EPERM', 'EEXIST', 'ENOSPC', 'EROFS',
  'EIO', 'EMFILE', 'ENOMEM', 'ERR_TLS_CERT_ALTNAME_INVALID', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'CERT_HAS_EXPIRED', 'TOOL_UNAVAILABLE', 'NATIVE_REQUIRED_PAYLOAD_CONFLICT', 'ENTRY_LIMIT',
  'BYTE_LIMIT', 'SYMLINK_LIMIT', 'UNSTABLE']);
const DIAGNOSTIC_PREPARE_SIGNALS = new Set(['SIGINT', 'SIGTERM', 'SIGKILL', 'SIGABRT', 'SIGSEGV']);
const DIAGNOSTIC_PREPARE_MESSAGES = new Map([
  ['stop', 'stop'],
  ['digest', 'digest'],
  ['node-digest-mismatch', 'node-digest-mismatch'],
  ['tool-digest-mismatch', 'tool-digest-mismatch'],
  ['Pinned wheel HTTPS request failed', 'wheel-http-failed'],
  ['Wheel request timed out', 'wheel-timeout'],
  ['Wheel size limit', 'wheel-size-limit'],
  ['Pinned Python wheel checksum mismatch', 'wheel-checksum-mismatch'],
  ['Pinned Python wheel integrity failed', 'wheel-integrity-failed'],
  ['Node checksum HTTPS request failed', 'node-checksum-http-failed'],
  ['Checksum request timed out', 'node-checksum-timeout'],
  ['Node distribution checksum mismatch', 'node-checksum-mismatch'],
  ['Toolset already provisioned or incomplete; run explicit --retire before preparing again', 'toolset-already-provisioned'],
  ['Concurrent or interrupted toolset preparation; inspect ownership before recovery', 'toolset-locked'],
  ['Existing full-gate lock blocks toolset lifecycle', 'gate-locked']
]);
const DIAGNOSTIC_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const defaultMonotonic = () => Number(process.hrtime.bigint() / 1000000n);
const makeResult = overrides => ({ outcome: 'unknown', nativeRunId: null, reused: false, cleanup: 'unknown',
  deliveryAuthoritative: false, liveBaseMatchedAtEnd: null, observedRemoteMaster: null,
  toolsetPrepared: false, toolsetPartial: false, drift: [], ...overrides });
const matches = (a, b, keys) => !!a && !!b && keys.every(key => a[key] === b[key]);
const projectPin = value => Object.fromEntries(CANDIDATE_PIN_KEYS.map(key => [key, value[key]]));
const candidate = (req, deps) => (deps.observeCommittedCandidate || observeCommittedCandidate)({
  cwd: req.checkout, env: req.designReviewed ? { DESIGN_REVIEWED: '1' } : {} });
const gate = (req, deps) => (deps.gateStatus || gateStatus)({ cwd: req.checkout });
const admission = deps => (deps.inspectHeavyRunAdmission || inspectHeavyRunAdmission)();
const clear = (g, a) => g?.ownerLiveness === 'none' && g?.cleanupUnknown === false &&
  a?.status === 'clear' && a?.lease === 'none';

async function abortableSleep(ms, signal, sleepImpl) {
  if (signal?.aborted) return;
  let wake;
  const interrupted = new Promise(resolve => { wake = resolve; });
  signal?.addEventListener('abort', wake, { once: true });
  try { await Promise.race([sleepImpl(ms), interrupted]); }
  finally { signal?.removeEventListener('abort', wake); }
}

function extractPrepareCodes(error, depth = 0) {
  if (!error || typeof error !== 'object' || depth > 2) return [];
  const codes = [];
  if (typeof error.code === 'string' && DIAGNOSTIC_PREPARE_CODES.has(error.code)) codes.push(error.code);
  if (Array.isArray(error.errors)) {
    for (const item of error.errors.slice(0, 4)) codes.push(...extractPrepareCodes(item, depth + 1));
  }
  return [...new Set(codes)].slice(0, 4);
}

function prepareFailureDiagnostic(ctx, error) {
  const fields = [`id=${typeof ctx.id === 'string' && ID.test(ctx.id) ? ctx.id : 'unknown'}`];
  const category = typeof error?.message === 'string' && DIAGNOSTIC_PREPARE_MESSAGES.has(error.message)
    ? DIAGNOSTIC_PREPARE_MESSAGES.get(error.message) : 'unknown';
  const codes = extractPrepareCodes(error);
  fields.push(`category=${category}`);
  if (codes.length) fields.push(`code=${codes.join(',')}`);
  if (Number.isSafeInteger(error?.status) && error.status >= 1 && error.status <= 255) {
    fields.push(`exitCode=${error.status}`);
  }
  if (typeof error?.signal === 'string' && DIAGNOSTIC_PREPARE_SIGNALS.has(error.signal)) {
    fields.push(`signal=${error.signal}`);
  }
  ctx.errorLog(`gaia-ci-queue prepare-failed: ${fields.join(' ')}`);
}

function terminalDiagnostic(ctx, phase, reason, result = {}, blocked = false) {
  const fields = [
    `id=${typeof ctx.id === 'string' && ID.test(ctx.id) ? ctx.id : 'unknown'}`,
    `phase=${DIAGNOSTIC_PHASES.has(phase) ? phase : 'unknown'}`,
    `reason=${reason == null ? 'none' : DIAGNOSTIC_REASONS.has(reason) ? reason : 'unknown'}`
  ];
  if (result.cleanup !== undefined) fields.push(`cleanup=${DIAGNOSTIC_CLEANUP.has(result.cleanup) ? result.cleanup : 'unknown'}`);
  if (blocked) fields.push('blocked=true');
  if (typeof result.nativeRunId === 'string' && DIAGNOSTIC_UUID.test(result.nativeRunId)) fields.push(`nativeRunId=${result.nativeRunId}`);
  if (typeof result.observedRemoteMaster === 'string' && SHA40.test(result.observedRemoteMaster)) fields.push(`observedRemoteMaster=${result.observedRemoteMaster.slice(0, 12)}`);
  if (Array.isArray(result.drift)) {
    const drift = [...new Set(result.drift.filter(item => DIAGNOSTIC_DRIFT.has(item)))].slice(0, 16);
    if (drift.length) fields.push(`drift=${drift.join(',')}`);
  }
  ctx.errorLog(`gaia-ci-queue terminal: ${fields.join(' ')}`);
}

function finish(ctx, phase, reason, result, blockQueue = false, worker = null) {
  const normalizedResult = makeResult(result);
  try { ctx.store.finishExecution(ctx.id, { phase, reason, result: normalizedResult, blockQueue, worker,
    ...(worker === null ? { expectedPhase: 'queued' } : {}) }); }
  catch (error) {
    if (worker !== null || error?.code !== 'GAIA_QUEUE_INVALID_TRANSITION') throw error;
    const status = ctx.store.status(ctx.id);
    terminalDiagnostic(ctx, status.requests?.find(request => request.id === ctx.id)?.phase, 'INVALID_TRANSITION');
    return { exitCode: 1, status };
  }
  ctx.emit('terminal', { phase });
  if (phase !== 'completed' || blockQueue) terminalDiagnostic(ctx, phase, reason, normalizedResult, blockQueue);
  return { exitCode: phase === 'completed' && !blockQueue ? 0 : 1, status: ctx.store.status(ctx.id) };
}
function finishCompleted(ctx, result, worker) {
  try { return finish(ctx, 'completed', null, result, false, worker); }
  catch (error) {
    if (error?.code !== 'GAIA_QUEUE_STOP_REQUESTED') throw error;
    return finish(ctx, 'aborted', 'STOPPED', { outcome: 'aborted', nativeRunId: result.nativeRunId || null,
      cleanup: 'confirmed', toolsetPrepared: Boolean(result.toolsetPrepared) }, false, worker);
  }
}
const stopReason = ctx => ctx.monotonic() >= ctx.opDeadlineMono ? 'RUNTIME_TIMEOUT' :
  ctx.signal?.aborted || ctx.store.getRequest(ctx.id).stopRequestedAt !== null ? 'STOPPED' : null;
const stopped = (ctx, prepared = false) => {
  const reason = stopReason(ctx);
  return reason ? finish(ctx, 'aborted', reason, { outcome: 'aborted', cleanup: 'confirmed', toolsetPrepared: prepared }, false, ctx.worker) : null;
};
const remoteMaster = (ctx, req) => (ctx.deps.readRemoteMaster || reconcile.readRemoteMaster)(
  { cwd: req.checkout, serviceCheckout: ctx.profile.serviceCheckout }, ctx.deps);
const toolsMatch = (tools, spec) => {
  const actual = tools && typeof tools === 'object' && !Array.isArray(tools) ? tools : {};
  if (Object.keys(actual).some(name => !['shellcheck', 'hadolint'].includes(name))) return false;
  return ['shellcheck', 'hadolint'].every(name =>
    spec[name] ? actual[name]?.sha256 === spec[name].sha256 : !Object.hasOwn(actual, name));
};

function checkAdmissionReady(deps) {
  const adm = admission(deps);
  if (adm?.status === 'active') return { waitReason: 'ADMISSION_ACTIVE' };
  if (adm?.status !== 'clear' || adm?.lease !== 'none') return { reason: 'ADMISSION_UNKNOWN' };
  return null;
}

function liveContention(req, deps) {
  const adm = checkAdmissionReady(deps);
  if (adm?.waitReason) return adm;
  try { if (gate(req, deps)?.ownerLiveness === 'alive') return { waitReason: 'WORKTREE_LOCK_ALIVE' }; }
  catch (_) { /* fail closed in caller */ }
  return null;
}

async function verifyPreClaim(req, ctx) {
  const { deps, profile, store } = ctx;
  (deps.checkCheckout || reconcile.checkCheckout)({ checkout: req.checkout, commonDir: store.commonDir,
    resolveCommonDir: deps.resolveCommonDir });
  if (!(deps.checkCoordinatorParity || reconcile.checkCoordinatorParity)({ serviceCheckout: profile.serviceCheckout, checkout: req.checkout }).ok) return { reason: 'COORDINATOR_SKEW' };
  if ((deps.readLocalBase || reconcile.readLocalBase)(req.checkout) !== req.expectedBase) return { reason: 'LOCAL_BASE_MOVED' };
  if (req.baseMode === 'live-master') {
    const remote = await remoteMaster(ctx, req);
    if (!remote.ok) return { reason: 'LIVE_BASE_UNAVAILABLE' };
    if (remote.sha !== req.expectedBase) return { reason: 'LIVE_BASE_STALE', remote: remote.sha };
  }
  const admBefore = checkAdmissionReady(deps);
  if (admBefore) return admBefore;
  const beforeGate = gate(req, deps);
  if (beforeGate?.ownerLiveness === 'alive') return { waitReason: 'WORKTREE_LOCK_ALIVE' };
  const pin = req.kind === 'validate' ? candidate(req, deps) :
    (deps.readSourcePin || reconcile.readSourcePin)(req.checkout, req.expectedBase);
  if (!matches(pin, req.kind === 'validate' ? req.candidatePin : req.sourcePin,
    req.kind === 'validate' ? CANDIDATE_PIN_KEYS : SOURCE_PIN_KEYS)) return { reason: 'CANDIDATE_DRIFT' };
  let needsPrepare = false, candidatePin = null;
  if (req.kind !== 'validate') {
    const root = (deps.defaultToolRoot || defaultToolRoot)(req.checkout), ready = fs.existsSync(path.join(root, 'ready.json'));
    if (ready) (deps.resolveGateToolset || resolveGateToolset)({ cwd: req.checkout, readOnly: true });
    if (ready && req.kind === 'prepare-and-validate' && req.toolset) {
      let manifest;
      try { manifest = (deps.readPrivateJson || readPrivateJson)(path.join(root, 'ready.json')); } catch (_) { /* refuse */ }
      if (manifest?.distribution?.sha256 !== req.toolset.nodeDistributionSha256 ||
          !toolsMatch(manifest?.tools, req.toolset)) return liveContention(req, deps) || { reason: 'TOOLSET_MANIFEST_MISMATCH' };
    }
    if (!ready && req.candidatePin !== null) return liveContention(req, deps) || { reason: 'CANDIDATE_DRIFT' };
    if (!ready && ['node', 'prepare.lock'].some(file => fs.existsSync(path.join(root, file)))) {
      return liveContention(req, deps) || { reason: 'TOOLSET_RETIRE_REQUIRED' };
    }
    needsPrepare = req.kind === 'toolset-prepare' || !ready;
    if (needsPrepare && !req.toolset) return { reason: 'TOOLSET_SPEC_MISSING' };
    if (req.kind === 'prepare-and-validate' && !needsPrepare) {
      const full = candidate(req, deps);
      if (!matches(full, req.sourcePin, SOURCE_PIN_KEYS) ||
          (req.candidatePin && !matches(full, req.candidatePin, CANDIDATE_PIN_KEYS))) return { reason: 'CANDIDATE_DRIFT' };
      candidatePin = projectPin(full);
    }
  }
  const admAfter = checkAdmissionReady(deps);
  if (admAfter) return admAfter;
  const gateAfter = gate(req, deps);
  if (gateAfter?.ownerLiveness === 'alive') return { waitReason: 'WORKTREE_LOCK_ALIVE' };
  const lock = (deps.inspectWorktreeLock || reconcile.inspectWorktreeLock)(req.checkout, ctx.worker.bootId, deps);
  const unlocked = gateAfter?.ownerLiveness === 'none' && gateAfter?.cleanupUnknown === false;
  const reclaimable = gateAfter?.ownerLiveness === 'dead' && lock.present && lock.reclaimable === true;
  if (gateAfter?.status === 'refused' || (needsPrepare ? !unlocked || lock.present : !unlocked && !reclaimable)) {
    return liveContention(req, deps) || { reason: 'WORKTREE_LOCK_ACTIVE' };
  }
  return { needsPrepare, beforeGate: gateAfter, candidatePin };
}

async function claim(ctx) {
  const { id, store, signal, monotonic, sleep, holdPollMs, deps } = ctx;
  let holding = false, waiting = false;
  while (!signal?.aborted) {
    const req = store.getRequest(id);
    if (TERMINAL.has(req.phase) || req.boot !== ctx.worker.bootId) return null;
    const view = store.status();
    if (view.blocked) {
      if (!holding) ctx.emit('holding-on-crash-block');
      holding = true;
      if (monotonic() >= req.deadlineMono) return { done: finish(ctx, 'expired', 'deadline', { outcome: 'expired', cleanup: 'not-started' }) };
    } else if (view.active && view.active.id !== id) {
      holding = false;
      const active = store.getRequest(view.active.id);
      if (active.worker && active.worker.bootId === ctx.worker.bootId &&
          !(deps.processAlive || processAlive)({ pid: active.worker.pid, startTicks: active.worker.startTicks })) {
        store.markBlockedOnCrash(active.id, { reason: 'worker-crashed' }); ctx.emit('detected-crashed-worker'); continue;
      }
    } else if (!view.requests.some(r => r.sequence < req.sequence && !TERMINAL.has(r.phase) && monotonic() < r.deadlineMono)) {
      let checked;
      try { checked = await verifyPreClaim(req, ctx); }
      catch (_) { checked = liveContention(req, deps) || { reason: 'PRE_CLAIM_FAILED' }; }
      if (checked.waitReason) {
        if (!waiting) ctx.emit('waiting-for-native-lease');
        waiting = true;
        if (monotonic() >= req.deadlineMono) return { done: finish(ctx, 'expired', 'deadline', { outcome: 'expired', cleanup: 'not-started' }) };
        await abortableSleep(holdPollMs, signal, sleep); continue;
      }
      if (checked.reason) {
        const stale = checked.reason === 'LIVE_BASE_STALE';
        return { done: finish(ctx, stale ? 'stale-base' : 'refused', checked.reason,
          { outcome: stale ? 'stale-base' : 'refused', cleanup: 'not-started', observedRemoteMaster: checked.remote || null }) };
      }
      const result = store.beginExecution(id, { phase: checked.needsPrepare ? 'preparing-toolset' : 'running',
        worker: ctx.worker, candidatePin: checked.candidatePin });
      if (result.ok) { ctx.opDeadlineMono = monotonic() + result.request.runtimeMs; return { req: result.request, ...checked }; }
      if (!['blocked', 'fifo-blocked'].includes(result.status)) return null;
    }
    await abortableSleep(holdPollMs, signal, sleep);
  }
  return null;
}

async function prepare(ctx, req) {
  const { deps, worker } = ctx, root = (deps.defaultToolRoot || defaultToolRoot)(req.checkout);
  let failed = false, releaseFailed = false, release, toolChildRan = false;
  try {
    const hash = deps.hashFile || (file => readChecked(file, 256 * 1024 * 1024, false)), spec = req.toolset;
    if (hash(spec.nodeDistribution) !== spec.nodeDistributionSha256 ||
        [spec.shellcheck, spec.hadolint].some(tool => tool && hash(tool.path) !== tool.sha256)) throw new Error('digest');
    const checkpoint = () => { if (stopReason(ctx)) throw new Error('stop'); };
    const execTool = deps.toolsetExecute || toolsetExecute;
    const toolRun = (command, args, options = {}) => {
      checkpoint();
      const remaining = Math.floor(ctx.opDeadlineMono - ctx.monotonic());
      if (remaining <= 0) throw new Error('stop');
      const timeout = options.timeout ? Math.min(options.timeout, remaining) : remaining;
      toolChildRan = true;
      const out = execTool(command, args, { ...options, timeout, killSignal: 'SIGKILL' });
      checkpoint();
      return out;
    };
    const verify = async (file, opts) => {
      checkpoint();
      const value = await (deps.verifyDistribution || verifyDistribution)(file, opts);
      if (value?.sha256 !== spec.nodeDistributionSha256) throw new Error('node-digest-mismatch');
      checkpoint();
      return value;
    };
    const install = async opts => {
      checkpoint();
      if (!toolsMatch((deps.preparedTools || preparedTools)(opts.root), spec)) throw new Error('tool-digest-mismatch');
      const value = await (deps.provision || provision)(opts);
      checkpoint();
      return value;
    };
    const validate = async opts => {
      checkpoint();
      const value = await (deps.captureToolset || captureToolset)(opts);
      checkpoint();
      return value;
    };
    const baseFs = deps.prepareFs || fs;
    const fsImpl = new Proxy(baseFs, {
      get(target, prop) {
        if (prop === 'renameSync') {
          return (from, to) => {
            if (path.basename(String(to)) === 'ready.json') checkpoint();
            return target.renameSync(from, to);
          };
        }
        const member = target[prop];
        return typeof member === 'function' ? member.bind(target) : member;
      }
    });
    ctx.emit('preparing-toolset');
    checkpoint();
    release = (deps.acquireHeavyRunLease || acquireHeavyRunLease)();
    const mask = deps.umask || process.umask, previous = mask(0o077);
    try {
      checkpoint();
      const prepared = await (deps.prepareToolset || prepareToolset)({ cwd: req.checkout, nodeDistribution: spec.nodeDistribution,
        shellcheck: spec.shellcheck?.path, hadolint: spec.hadolint?.path, fsImpl, run: toolRun, verify, install, validate });
      if (prepared && !toolsMatch(prepared.tools, spec)) throw new Error('tool-digest-mismatch');
    } finally { mask(previous); }
  } catch (error) {
    failed = true;
    prepareFailureDiagnostic(ctx, error);
  }
  finally {
    if (release) {
      let settled = true;
      if (failed || stopReason(ctx)) {
        if (toolChildRan) settled = false;
        else { try { settled = (deps.scanHeavyProcesses || scanHeavyProcesses)()?.status === 'clear'; } catch (_) { settled = false; } }
      }
      if (!settled) releaseFailed = true;
      else { try { release(); } catch (_) { releaseFailed = true; } }
    }
  }
  let cleanupOk = false;
  try { cleanupOk = !releaseFailed && clear(gate(req, deps), admission(deps)); } catch (_) { /* uncertain */ }
  const stop = stopReason(ctx);
  if (failed || stop || !cleanupOk) {
    const partial = !fs.existsSync(path.join(root, 'ready.json')) &&
      ['node', 'prepare.lock'].some(file => fs.existsSync(path.join(root, file)));
    return { done: finish(ctx, stop ? 'aborted' : 'failed', stop || 'TOOLSET_PREPARE_FAILED',
      { outcome: stop ? 'aborted' : 'failed', cleanup: cleanupOk ? 'confirmed' : 'unknown', toolsetPartial: partial }, !cleanupOk, worker) };
  }
  if (req.kind === 'toolset-prepare') return { done: finishCompleted(ctx,
    { outcome: 'passed', cleanup: 'confirmed', toolsetPrepared: true }, worker) };
  try {
    const pin = candidate(req, deps);
    if (!matches(pin, req.sourcePin, SOURCE_PIN_KEYS) ||
        (deps.readLocalBase || reconcile.readLocalBase)(req.checkout) !== req.expectedBase) throw new Error('drift');
    if (req.baseMode === 'live-master') {
      const remote = await remoteMaster(ctx, req);
      const interrupted = stopped(ctx, true);
      if (interrupted) return { done: interrupted };
      if (!remote.ok) return { done: finish(ctx, 'refused', 'LIVE_BASE_UNAVAILABLE', { outcome: 'refused', cleanup: 'confirmed', toolsetPrepared: true }, false, worker) };
      if (remote.sha !== req.expectedBase) return { done: finish(ctx, 'stale-base', 'LIVE_BASE_STALE',
        { outcome: 'stale-base', cleanup: 'confirmed', toolsetPrepared: true, observedRemoteMaster: remote.sha }, false, worker) };
    }
    return { req: ctx.store.updateExecution(ctx.id, { phase: 'running', worker, candidatePin: projectPin(pin) }) };
  } catch (_) {
    return { done: finish(ctx, 'refused', 'CANDIDATE_DRIFT', { outcome: 'refused', cleanup: 'confirmed', toolsetPrepared: true }, false, worker) };
  }
}

function receiptMatches(ctx, req, result, beforeGate, afterGate, receipt) {
  if (!result?.success || !result.runId || (req.force && result.reused !== false)) return false;
  if (result.reused !== true && (result.reused !== false || afterGate?.run?.runId !== result.runId ||
      result.runId === (beforeGate?.run?.runId ?? null) || afterGate.run.status !== 'passed')) return false;
  if (receipt?.runId !== result.runId) return false;
  try {
    const current = candidate(req, ctx.deps);
    return matches(current, req.candidatePin, CANDIDATE_PIN_KEYS) &&
      (ctx.deps.reusableReceipt || reusableReceipt)(receipt, current, { now: ctx.now(), boot: ctx.worker.bootId,
        commands: ctx.deps.commands || ALL_STAGE_COMMANDS.map(commandIdentity) });
  } catch (_) { return false; }
}

async function runGate(ctx, req, beforeGate, toolsetPrepared) {
  const { deps, signal, worker } = ctx, controller = new AbortController();
  let timedOut = false, result, capturedDrift = [];
  const abort = () => controller.abort(), timer = setTimeout(() => { timedOut = true; abort(); },
    Math.max(1, ctx.opDeadlineMono - ctx.monotonic()));
  const poll = setInterval(() => { try { if (stopReason(ctx)) abort(); } catch (_) { abort(); } }, ctx.stopPollMs);
  poll.unref?.();
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  const env = { PATH: '/usr/bin:/bin', HOME: deps.home || os.homedir(), LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8',
    TZ: 'Etc/UTC', ...(deps.baseEnv || {}) };
  delete env.DESIGN_REVIEWED;
  if (req.designReviewed) env.DESIGN_REVIEWED = '1';
  ctx.emit('running-ci-all', { label: req.label, head: req.candidatePin.head.slice(0, 12),
    base: req.expectedBase.slice(0, 12), baseMode: req.baseMode, force: req.force });
  const validateCandidate = captured => {
    if (!matches(captured, req.candidatePin, CANDIDATE_PIN_KEYS)) {
      capturedDrift = candidateDrift(req.candidatePin, captured);
      if (!capturedDrift.length) capturedDrift = ['aggregate-identity'];
      throw new Error(`Candidate pin drift before snapshot: ${capturedDrift.join(', ')}`);
    }
  };
  try { result = await (deps.ensureFullGate || ensureFullGate)({ cwd: req.checkout, scratchParent: ctx.profile.scratchParent,
    force: req.force, env, signal: controller.signal, validateCandidate }); } catch (_) { result = null; }
  finally { clearTimeout(timer); clearInterval(poll); signal?.removeEventListener('abort', abort); }
  let afterGate, receipt, cleanup = false;
  try { afterGate = gate(req, deps); cleanup = result?.cleanupUnknown !== true && clear(afterGate, admission(deps)); }
  catch (_) { /* uncertain */ }
  try { receipt = (deps.readOnlyReceiptStore || readOnlyReceiptStore)(req.checkout).read(); } catch (_) { /* invalid receipt */ }
  if (cleanup && !timedOut && !stopReason(ctx) && !capturedDrift.length && receiptMatches(ctx, req, result, beforeGate, afterGate, receipt)) {
    let matched = null, observed = null;
    if (req.baseMode === 'live-master') {
      let remote;
      try { remote = await remoteMaster(ctx, req); } catch (_) { remote = null; }
      matched = remote?.ok ? remote.sha === req.expectedBase : 'unknown'; observed = remote?.ok ? remote.sha : null;
    }
    let current;
    try { current = candidate(req, deps); } catch (_) { current = null; }
    if (!stopReason(ctx) && matches(current, req.candidatePin, CANDIDATE_PIN_KEYS)) {
      return finishCompleted(ctx, { outcome: 'passed', nativeRunId: result.runId, reused: !!result.reused,
        cleanup: 'confirmed', deliveryAuthoritative: matched === true, liveBaseMatchedAtEnd: matched,
        observedRemoteMaster: observed, toolsetPrepared }, worker);
    }
    if (!matches(current, req.candidatePin, CANDIDATE_PIN_KEYS)) {
      capturedDrift = candidateDrift(req.candidatePin, current);
      if (!capturedDrift.length) capturedDrift = ['aggregate-identity'];
    }
  }
  const drift = [...new Set([...capturedDrift, ...(Array.isArray(result?.drift) ? result.drift : [])])].filter(item =>
    DIAGNOSTIC_DRIFT.has(item)).slice(0, 16);
  const stop = timedOut ? 'RUNTIME_TIMEOUT' : stopReason(ctx);
  const phase = !cleanup ? 'unknown' : stop ? 'aborted' : 'failed';
  const reason = !cleanup ? 'CLEANUP_UNKNOWN' : stop || (drift.includes('comparison-base') ? 'ORIGIN_MASTER_FETCHED_MID_RUN' :
    drift.length ? 'CANDIDATE_DRIFT' : result?.success ? 'RECEIPT_VERIFICATION_FAILED' : 'GATE_FAILED');
  return finish(ctx, phase, reason, { outcome: phase, nativeRunId: result?.runId || null,
    cleanup: cleanup ? 'confirmed' : 'unknown', toolsetPrepared, drift }, !cleanup, worker);
}

async function runWorker({ id, store, profile, signal, log = line => process.stdout.write(`${line}\n`),
  errorLog = line => process.stderr.write(`${line}\n`), sleep = defaultSleep, monotonic = defaultMonotonic,
  now = Date.now, holdPollMs = 2000, submitWaitMs = 45000, stopPollMs = 2000 }, deps = {}) {
  const ctx = { id, store, profile, signal, sleep, monotonic, now, holdPollMs, stopPollMs, deps, errorLog,
    emit: (event, fields = {}) => log(JSON.stringify({ ts: now(), event, id, ...fields })) };
  const earlyExit = (phase, reason) => {
    terminalDiagnostic(ctx, phase, reason);
    return { exitCode: 1, status: store.status(id) };
  };
  const start = monotonic();
  for (;;) {
    const req = store.getRequest(id);
    if (signal?.aborted || TERMINAL.has(req.phase)) return earlyExit(req.phase, signal?.aborted ? 'SIGNAL_ABORTED' : 'ALREADY_TERMINAL');
    if (monotonic() >= req.deadlineMono) return req.phase === 'queued' ?
      finish(ctx, 'expired', 'deadline', { outcome: 'expired', cleanup: 'not-started' }) : earlyExit(req.phase, 'SUBMIT_WAIT_TIMEOUT');
    if (req.phase === 'queued') break;
    if (req.phase !== 'submitting' || monotonic() - start >= submitWaitMs) return earlyExit(req.phase,
      req.phase !== 'submitting' ? 'UNEXPECTED_PHASE' : 'SUBMIT_WAIT_TIMEOUT');
    await abortableSleep(250, signal, sleep);
  }
  ctx.worker = (deps.currentWorkerIdentity || reconcile.currentWorkerIdentity)(deps);
  const claimed = await claim(ctx);
  if (!claimed) return earlyExit(store.getRequest(id).phase, signal?.aborted ? 'SIGNAL_ABORTED' : 'CLAIM_SKIPPED');
  if (claimed.done) return claimed.done;
  let req = claimed.req;
  const interrupted = stopped(ctx);
  if (interrupted) return interrupted;
  if (claimed.needsPrepare) {
    const prepared = await prepare(ctx, req);
    if (prepared.done) return prepared.done;
    req = prepared.req;
  }
  const beforeRun = stopped(ctx, claimed.needsPrepare);
  if (beforeRun) return beforeRun;
  return runGate(ctx, req, claimed.beforeGate, claimed.needsPrepare);
}

module.exports = { ...reconcile, runWorker };
