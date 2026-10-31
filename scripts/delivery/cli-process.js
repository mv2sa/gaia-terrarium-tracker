'use strict';

const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { POLICY, createSupervision } = require('../local-ci/delivery-supervision');
function childEnvironment() { return { PATH: '/usr/bin:/bin', HOME: os.homedir(), LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' }; }
function setup(options) {
  const { spawnSync } = require('child_process');
  const args = ['-c', 'umask 077; exec "$@"', 'delivery-setup', process.execPath,
    path.resolve(__dirname, '../local-ci/toolset-prepare.js')];
  for (const flag of ['node-distribution', 'shellcheck', 'hadolint']) if (options[flag]) args.push(`--${flag}`, options[flag]);
  const result = spawnSync('/bin/sh', args, { cwd: options.cwd, env: childEnvironment(), stdio: 'ignore', shell: false,
    timeout: POLICY.sourceMs, killSignal: 'SIGKILL' });
  return { ok: result.status === 0 && !result.signal && !result.error };
}
async function operation(action, options, method, deps = {}) {
  const fork = deps.fork || require('child_process').fork;
  const requestId = crypto.randomBytes(16).toString('hex');
  const { signal, ...inputs } = options;
  const mutation = action === 'source' && ['push', 'pr', 'merge'].includes(method);
  let child, supervision, boundOperationId;
  try {
    const evidence = mutation ? (deps.createSourceSupervisionEvidence
      || require('./source-supervision-evidence').createSourceSupervisionEvidence)({ cwd: inputs.cwd, requestId }) : undefined;
    if (mutation && (typeof evidence?.onObservation !== 'function' || typeof evidence?.bindOperation !== 'function')) throw new Error('Evidence unavailable.');
    const onObservation = record => {
      const extension = deps.onObservation?.(record);
      if (extension && typeof extension.then === 'function') {
        Promise.resolve(extension).catch(() => {});
        throw new Error('Asynchronous observation extension refused.');
      }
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
  catch (_) { return { ok: false, cleanup: 'unknown' }; }
  return new Promise(resolve => {
    let result, ready = false, poisoned = false, cancelled = false, finished = false, cancellingSeen = false;
    let cleanupPromise, elapsed = -1, closeTimer;
    const budget = deps.runtimeMs || (['validate', 'preflight'].includes(action) ? POLICY.validateMs : POLICY.sourceMs);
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
      try { await supervision.close(); } catch (_) { observed = { cleanup: 'unknown' }; }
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
      const frameLimit = action === 'source' && method === 'status' && value?.type === 'result' ? 256 * 1024 : 65536;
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
        if (mutation && ((value.value.operationId !== undefined && value.value.operationId !== boundOperationId)
            || (value.value.ok && !boundOperationId && !(method === 'pr' && value.value.created === false)))) return invalid();
        result = value.value; return;
      }
      invalid();
    };
    const startupTimer = setTimeout(cancel, deps.startupMs || POLICY.startupMs);
    const runtimeTimer = setTimeout(cancel, budget);
    signal?.addEventListener('abort', cancel, { once: true });
    process.on('SIGINT', cancel); process.on('SIGTERM', cancel);
    try {
      child = fork(path.join(__dirname, 'cli-worker.js'), [], { cwd: inputs.cwd, env: childEnvironment(),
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
function validate(options, deps) { return operation('validate', options, undefined, deps); }
function preflight(options, deps) { return operation('preflight', options, undefined, deps); }
function sourceFactory({ cwd, signal, onObservation, stateDir }, deps = {}) {
  return Object.fromEntries(['inspect', 'push', 'pr', 'merge', 'status', 'reconcile'].map(method => [method, async options => {
    if (['status', 'reconcile'].includes(method)) {
      // Observation must not allocate even ephemeral socket directories. The
      // source implementation retains its bounded async GET-only transport.
      const { createSourceDelivery } = require('./source-operations');
      const result = await createSourceDelivery({ ...deps.sourceDeps, cwd, stateDir, signal })[method](options || {});
      if (Buffer.byteLength(JSON.stringify(result)) > (method === 'status' ? 256 * 1024 : 65536)) throw new Error('Observation response exceeds limit.');
      return result;
    }
    return operation('source', { cwd, signal, ...options, stateDir }, method,
      { ...deps, onObservation: onObservation || deps.onObservation });
  }]));
}
module.exports = { setup, validate, preflight, sourceFactory, operation };
