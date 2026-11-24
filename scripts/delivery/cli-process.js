'use strict';

const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { POLICY, createSupervision, groupAlive } = require('../local-ci/delivery-supervision');
const { PREFLIGHT_RESULT_BYTES } = require('../local-ci/diagnostic-report');
const { NATIVE_LIMIT, JOURNAL_LIMIT, requiredSourceCapacity } = require('./source-capacity-policy');

function sourceRunwayRefusal({ cwd, stateDir, method, requestId, admissionApi, deps }) {
  try {
    const commonDir = admissionApi.sourceSupervisionCommon?.(cwd);
    const native = admissionApi.inspectSourceSupervisionCapacity(cwd, requestId);
    if (!native || native.limit !== NATIVE_LIMIT || !Number.isSafeInteger(native.live) || native.live < 0 || native.live > native.limit ||
        !Number.isSafeInteger(native.pending) || native.pending < 1 || native.pending > native.limit) return 'SOURCE_RUNWAY_INSUFFICIENT';
    // The verified caller's pending marker is one of the slots in the
    // requested runway, not an earlier delivery's commitment.
    const nativeFree = native.limit - native.live - native.pending + 1;
    if (nativeFree < 1) return 'SUPERVISION_CAPACITY_FULL';
    const journalFactory = deps.createSourceJournal || require('./source-journal').createSourceJournal;
    const snapshot = journalFactory({ cwd, stateDir, ...(commonDir ? { commonDir } : {}) }).capacitySnapshot();
    const counts = [snapshot?.operations, snapshot?.pending, snapshot?.observations, snapshot?.recoveryIntents];
    if (snapshot?.limit !== JOURNAL_LIMIT || !counts.every(value => Number.isSafeInteger(value) && value >= 0 && value <= snapshot.limit)) {
      return 'SOURCE_RUNWAY_INSUFFICIENT';
    }
    const journalFree = snapshot.limit - Math.max(snapshot.operations, snapshot.pending);
    const required = requiredSourceCapacity(method);
    return journalFree >= required && nativeFree >= required &&
      (method !== 'recoverPush' || snapshot.recoveryIntents < snapshot.limit) ? null : 'SOURCE_RUNWAY_INSUFFICIENT';
  } catch (_) { return 'SOURCE_RUNWAY_INSUFFICIENT'; }
}

function capacityStatus(cwd, stateDir, deps = {}) {
  try {
    const admissionApi = deps.sourceSupervisionAdmission || require('./source-supervision-admission');
    const native = admissionApi.inspectSourceSupervisionCapacity(cwd);
    const commonDir = admissionApi.sourceSupervisionCommon?.(cwd);
    const journalFactory = deps.createSourceJournal || require('./source-journal').createSourceJournal;
    const snapshot = journalFactory({ cwd, stateDir, ...(commonDir ? { commonDir } : {}) }).capacitySnapshot();
    if (snapshot.limit !== JOURNAL_LIMIT ||
        !Number.isSafeInteger(snapshot.operations) || snapshot.operations < 0 ||
        !Number.isSafeInteger(snapshot.pending) || snapshot.pending < 0 ||
        !Number.isSafeInteger(snapshot.observations) || snapshot.observations < 0 ||
        !Number.isSafeInteger(snapshot.recoveryIntents) || snapshot.recoveryIntents < 0 ||
        native.limit !== NATIVE_LIMIT || !Number.isSafeInteger(native.live) || !Number.isSafeInteger(native.pending)) return { state: 'unknown' };
    return { state: 'known', native: { limit: native.limit, live: native.live, pending: native.pending },
      journal: { limit: snapshot.limit, operations: snapshot.operations, pending: snapshot.pending,
        observations: snapshot.observations, recoveryIntents: snapshot.recoveryIntents } };
  } catch (_) { return { state: 'unknown' }; }
}
function childEnvironment(options = {}) {
  const env = { PATH: '/usr/bin:/bin', HOME: os.homedir(), LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' };
  if (options?.reviewAssertions?.designReviewed === true) {
    env.DESIGN_REVIEWED = '1';
  }
  return env;
}
function unallocatedGroupsAbsent(child, supervision) {
  try {
    const observation = supervision.observation();
    if (observation.type !== 'terminal' || observation.registrationSealed !== true) return false;
    const groups = new Set([child?.pid, ...observation.groups.map(group => group.pgid)]);
    groups.delete(undefined);
    return [...groups].every(pid => !groupAlive(pid));
  } catch (_) { return false; }
}
function setup(options, deps = {}) {
  const { spawnSync } = require('child_process');
  const args = ['-c', 'umask 077; exec "$@"', 'delivery-setup', process.execPath,
    path.resolve(__dirname, '../local-ci/toolset-prepare.js')];
  for (const flag of ['node-distribution', 'shellcheck', 'hadolint']) if (options[flag]) args.push(`--${flag}`, options[flag]);
  const result = (deps.spawnSync || spawnSync)('/bin/sh', args, { cwd: options.cwd, env: childEnvironment(options), stdio: 'ignore', shell: false,
    timeout: POLICY.sourceMs, killSignal: 'SIGKILL' });
  const ok = result.status === 0 && !result.signal && !result.error;
  if (!ok) return { ok: false };
  let hooksReady = 'not-checked';
  let doctorReady = 'not-checked';
  let nextAction;
  try {
    const inspectDoctor = deps.inspectDoctor || require('../local-ci/doctor').inspectDoctor;
    const doctor = inspectDoctor({ cwd: options.cwd });
    if (doctor && typeof doctor === 'object') {
      doctorReady = doctor.success ? 'ready' : 'blocked';
      const hooksCheck = doctor.checks?.find(c => c.id === 'hooks');
      hooksReady = hooksCheck ? (hooksCheck.status === 'ready' ? 'ready' : 'blocked') : 'not-checked';
      if (doctorReady === 'blocked' || hooksReady === 'blocked') {
        nextAction = 'Inspect doctor checks (node scripts/delivery.js doctor); when hooks are blocked, run npm run delivery -- checkout prepare. Prepare the controlled toolset explicitly with node scripts/local-ci/toolset-prepare.js --help.';
      }
    }
  } catch (_) {
    // leave not-checked
  }
  return { ok: true, provisioned: true, hooksReady, doctorReady, ...(nextAction ? { nextAction } : {}) };
}
async function operation(action, options, method, deps = {}) {
  const fork = deps.fork || require('child_process').fork;
  let requestId = crypto.randomBytes(16).toString('hex');
  const { signal, resumeFile, ...inputs } = options;
  if (resumeFile !== undefined && (action !== 'source' || method !== 'push' ||
      inputs.stateDir !== undefined || inputs.afterOperationId !== undefined || signal?.aborted)) {
    return { ok: false, cleanup: 'unstarted' };
  }
  if (inputs.reviewAssertions !== undefined) {
    try {
      const { normalizeReviewAssertions } = require('./review-assertions');
      normalizeReviewAssertions(inputs.reviewAssertions);
    } catch (_) {
      return { ok: false, cleanup: 'unstarted' };
    }
  }
  const mutation = action === 'source' && ['push', 'pr', 'merge', 'recoverPush'].includes(method);
  const admissionApi = mutation ? deps.sourceSupervisionAdmission || require('./source-supervision-admission') : null;
  const runwayRefusal = () => sourceRunwayRefusal({ cwd: inputs.cwd, stateDir: inputs.stateDir, method, requestId, admissionApi, deps });
  let child, supervision, boundOperationId, admission, nativeAttempted = false;
  try {
    if (mutation) {
      if (typeof admissionApi.proposeSourceSupervisionRequestId === 'function') {
        const proposed = admissionApi.proposeSourceSupervisionRequestId(inputs.cwd);
        if (proposed !== null) requestId = proposed;
      }
      admission = admissionApi.acquireSourceSupervisionAdmission(inputs.cwd, 'source', requestId);
      admissionApi.assertSourceSupervisionAdmission(admission, inputs.cwd, 'source');
      const code = runwayRefusal();
      if (code) {
        admission.release();
        admission = null;
        return { ok: false, cleanup: 'unstarted', error: { category: 'local-state', code } };
      }
      if (typeof admissionApi.claimSourceHistoryRequest === 'function') {
        admissionApi.claimSourceHistoryRequest(admission, inputs.cwd);
      }
    }
    const evidence = mutation ? (deps.createSourceSupervisionEvidence
      || require('./source-supervision-evidence').createSourceSupervisionEvidence)({ cwd: inputs.cwd, requestId, method }) : undefined;
    if (mutation && (typeof evidence?.onObservation !== 'function' || typeof evidence?.bindOperation !== 'function')) throw new Error('Evidence unavailable.');
    if (resumeFile !== undefined) {
      try {
        require('./source-push-locator').retainPushLocator({ cwd: inputs.cwd, file: resumeFile,
          requestId, pin: inputs.pin, evidenceId: inputs.adminEvidence, admission,
          commonDir: admissionApi.sourceSupervisionCommon?.(inputs.cwd) });
      } catch (_) {
        admission.release();
        admission = null;
        return { ok: false, cleanup: 'unstarted', error: { category: 'local-state' } };
      }
    }
    const onObservation = record => {
      const extension = deps.onObservation?.(record);
      if (extension && typeof extension.then === 'function') {
        Promise.resolve(extension).catch(() => {});
        throw new Error('Asynchronous observation extension refused.');
      }
      if (admission && record.type === 'registered' && record.sequence === 1) {
        try {
          return admissionApi.registerSourceSupervision(admission, inputs.cwd, () => {
            nativeAttempted = true;
            return evidence.onObservation(record);
          }, () => {
            if (runwayRefusal()) throw new Error('Source supervision runway unavailable.');
          });
        } catch (error) {
          if (admissionApi.sourceRegistrationUnallocated?.(error)) nativeAttempted = false;
          throw error;
        }
      }
      // An unregistered worker has no native record to append to. Do not poison
      // otherwise successful local cleanup by trying to persist an ownerless terminal.
      if (admission && !nativeAttempted && record.type === 'terminal') return undefined;
      return evidence?.onObservation(record);
    };
    const onBindOperation = evidence ? record => {
      if (!/^[a-f0-9]{32}$/.test(record.operationId) || (boundOperationId && boundOperationId !== record.operationId)) throw new Error('Operation binding refused.');
      const returned = evidence.bindOperation(record);
      if (returned && typeof returned.then === 'function') {
        Promise.resolve(returned).catch(() => {});
        throw new Error('Asynchronous operation binding refused.');
      }
      boundOperationId = record.operationId;
    } : undefined;
    supervision = await (deps.createSupervision || createSupervision)({ rootPid: () => child?.pid,
      requestId, onObservation, onBindOperation });
  }
  catch (_) {
    // Nothing reached fork or received the control socket. A failed supervisor
    // setup is not an ambiguous native-record effect.
    if (mutation && !supervision && !nativeAttempted) {
      try { admission?.release(); }
      catch (_) { return { ok: false, cleanup: 'unknown' }; }
      return { ok: false, cleanup: 'unstarted', error: { category: 'local-state', code: 'SUPERVISION_ADMISSION_REFUSED' } };
    }
    return { ok: false, cleanup: 'unknown' };
  }
  return new Promise(resolve => {
    let result, ready = false, poisoned = false, cancelled = false, finished = false, cancellingSeen = false;
    let cleanupPromise, elapsed = -1, closeTimer;
    const budget = deps.runtimeMs || (['validate', 'preflight', 'ready'].includes(action) ? POLICY.validateMs : POLICY.sourceMs);
    const cleanup = () => (cleanupPromise ||= supervision.terminate());
    const cancel = () => {
      if (cancelled || finished) return;
      cancelled = true;
      try { child?.send({ version: 1, requestId, type: 'cancel' }, () => {}); } catch (_) { /* Escalate below. */ }
      cleanup().catch(() => {});
      closeTimer = setTimeout(() => finish(null, null, true), POLICY.termMs + POLICY.killMs + 1000);
    };
    const invalid = () => { poisoned = true; cancel(); };
    const disconnected = () => { if (!result) invalid(); };
    const finish = async (code, endedSignal, missingClose = false) => {
      if (finished) return;
      finished = true;
      clearTimeout(startupTimer); clearTimeout(runtimeTimer); clearTimeout(closeTimer);
      signal?.removeEventListener('abort', cancel);
      process.removeListener('SIGINT', cancel); process.removeListener('SIGTERM', cancel);
      let observed;
      try { observed = await cleanup(); } catch (_) { observed = { cleanup: 'unknown' }; }
      let supervisorClosed = false;
      try { await supervision.close(); supervisorClosed = true; } catch (_) { observed = { cleanup: 'unknown' }; }
      if (admission && !missingClose && supervisorClosed && (observed.cleanup === 'confirmed' ||
        !nativeAttempted && unallocatedGroupsAbsent(child, supervision))) {
        try {
          admissionApi.assertSourceSupervisionAdmission(admission, inputs.cwd, 'source');
          admission.release();
        } catch (_) { observed = { cleanup: 'unknown' }; }
      }
      child?.removeListener('message', message); child?.removeListener('error', invalid); child?.removeListener('close', finish);
      child?.removeListener('disconnect', disconnected);
      const valid = !poisoned && !cancelled && !missingClose && !endedSignal && ready
        && observed.cleanup === 'confirmed' && ((code === 0 && result?.ok === true) || (code === 1 && result?.ok === false));
      const cleanupState = missingClose ? 'unknown' : observed.cleanup;
      resolve(valid ? (boundOperationId ? { ...result, operationId: boundOperationId } : result)
        : { ok: false, cleanup: cleanupState, ...(boundOperationId ? { operationId: boundOperationId,
          outcome: 'unknown', ...(cleanupState === 'unknown' ? { cleanupUncertain: true } : {}) } : {}) });
    };
    const message = value => {
      if (finished || poisoned) return;
        const frameLimit = value?.type === 'result' && action === 'preflight' ? PREFLIGHT_RESULT_BYTES
          : value?.type === 'result' && (action === 'ready' || action === 'source' && method === 'status') ? 256 * 1024 : 65536;
      if (!value || typeof value !== 'object' || value.version !== 1 || value.requestId !== requestId
          || Buffer.byteLength(JSON.stringify(value)) > frameLimit) return invalid();
      const keys = Object.keys(value).sort().join(',');
      if (value.type === 'ready' && keys === 'requestId,type,version' && !ready && !result) {
        ready = true; clearTimeout(startupTimer); return;
      }
      if (!ready) return invalid();
      if (value.type === 'progress' && keys === 'elapsedMs,phase,requestId,type,version' && !result && !cancelled
          && ['preparing', 'running', 'finalizing'].includes(value.phase) && Number.isSafeInteger(value.elapsedMs)
          && value.elapsedMs >= elapsed && value.elapsedMs <= budget) {
        elapsed = value.elapsedMs;
        const progress = { phase: value.phase, elapsedMs: elapsed };
        try {
          if (deps.progress) deps.progress(progress);
          else process.stderr.write(JSON.stringify(progress) + '\n');
        } catch (_) { invalid(); }
        return;
      }
      if (value.type === 'cancelling' && keys === 'requestId,type,version' && cancelled && !cancellingSeen) { cancellingSeen = true; return; }
      if (value.type === 'result' && keys === 'requestId,type,value,version' && !result
          && value.value && typeof value.value === 'object' && typeof value.value.ok === 'boolean') {
        const observedNoop = method === 'push' && value.value.pushed === false && value.value.upToDate === true && value.value.mutated === false;
        if (mutation && ((value.value.operationId !== undefined && value.value.operationId !== boundOperationId)
            || (value.value.ok && !boundOperationId && !(method === 'pr' && value.value.created === false) && !observedNoop))) return invalid();
        result = value.value; return;
      }
      invalid();
    };
    const startupTimer = setTimeout(cancel, deps.startupMs || POLICY.startupMs);
    const runtimeTimer = setTimeout(cancel, budget);
    signal?.addEventListener('abort', cancel, { once: true });
    process.on('SIGINT', cancel); process.on('SIGTERM', cancel);
    try {
      child = fork(path.join(__dirname, 'cli-worker.js'), [], { cwd: inputs.cwd, env: childEnvironment(inputs),
        execArgv: [], detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
      child.on('message', message); child.on('error', invalid); child.on('close', finish);
      child.on('disconnect', disconnected);
      const start = { version: 1, requestId, type: 'start', action, options: inputs, method: method || null, control: supervision.control };
      const startLimit = action === 'source' && method === 'pr' ? 8 * 1024 * 1024 : 65536;
      if (Buffer.byteLength(JSON.stringify(start)) > startLimit) invalid();
      else child.send(start, error => { if (error) invalid(); });
      if (signal?.aborted) cancel();
    } catch (_) { poisoned = true; cancel(); if (!child) finish(null, null, true); }
  });
}
function validate(options, deps) {
  if (options?.scratchParent && !deps?.fork) {
    const { validateScratchParent } = require('../local-ci/candidate-snapshot');
    validateScratchParent(options.scratchParent, { cwd: options.cwd, requiredBytes: 0 });
  }
  return operation('validate', options, undefined, deps);
}
function preflight(options, deps) {
  if (options?.scratchParent && !deps?.fork) {
    const { validateScratchParent } = require('../local-ci/candidate-snapshot');
    validateScratchParent(options.scratchParent, { cwd: options.cwd, requiredBytes: 0 });
  }
  return operation('preflight', options, undefined, deps);
}
function ready(options, deps) {
  return operation('ready', options, undefined, deps);
}
function adminValidate(options, deps) {
  if (options?.scratchParent && !deps?.fork) {
    const { validateScratchParent } = require('../local-ci/candidate-snapshot');
    validateScratchParent(options.scratchParent, { cwd: options.cwd, requiredBytes: 0 });
  }
  return operation('admin', options, 'validate', deps);
}
function sourceFactory({ cwd, signal, onObservation, stateDir, reviewAssertions }, deps = {}) {
  return Object.fromEntries(['inspect', 'push', 'pr', 'merge', 'status', 'reconcile', 'recoveryPlan', 'recoverPush'].map(method => [method, async options => {
    if (['status', 'reconcile', 'recoveryPlan'].includes(method)) {
      // Observation must not allocate even ephemeral socket directories. The
      // source implementation retains its bounded async GET-only transport.
      if (method === 'status' && options?.resumeFile) {
        return require('./source-push-locator').observePushLocator({ cwd, file: options.resumeFile });
      }
      const { createSourceDelivery } = require('./source-operations');
      const result = await createSourceDelivery({ ...deps.sourceDeps, cwd, stateDir, signal, reviewAssertions })[method](options || {});
      if (Buffer.byteLength(JSON.stringify(result)) > (method === 'status' ? 256 * 1024 : 65536)) throw new Error('Observation response exceeds limit.');
      return method === 'status' ? { ...result, capacity: capacityStatus(cwd, stateDir, deps) } : result;
    }
    const operationOptions = method === 'recoverPush'
      ? { cwd, signal, ...options, stateDir, ...(reviewAssertions !== undefined ? { reviewAssertions } : {}) }
      : { cwd, signal, ...options, stateDir, reviewAssertions };
    return operation('source', operationOptions, method,
      { ...deps, onObservation: onObservation || deps.onObservation });
  }]));
}
module.exports = { setup, validate, preflight, ready, adminValidate, sourceFactory, operation, capacityStatus };
