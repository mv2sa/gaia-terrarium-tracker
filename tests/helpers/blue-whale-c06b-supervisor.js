'use strict';

const { C05ProbeError, privateDirectory } = require('./blue-whale-c05a-policy');
const { BUDGETS, runWorker, preflight, readOwnedGroup, settleOwnedGroup } = require('./blue-whale-c05b');
const { caseBudget, phaseBudgetPolicy } = require('./blue-whale-c06b-profile-budgets');

const CASE_ID = 'entries-5000';
const WORKER_SENTINEL = require.resolve('./blue-whale-c05b-worker');
const SAFE_CODE = /^(?:C05|C06B)_[A-Z0-9_]+$/;

function safeFailureCode(code) { return typeof code === 'string' && SAFE_CODE.test(code) ? code : 'C05_WORKER_REJECTED'; }

function inspectMessage(message, id) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return null;
  let serialized;
  try { serialized = JSON.stringify(message); }
  catch (_) { return null; }
  if (typeof serialized !== 'string' || Buffer.byteLength(serialized, 'utf8') > BUDGETS.ipcBytes ||
      message.id !== id || typeof message.passed !== 'boolean') return null;
  if (message.passed && message.milestone !== 'C06-b') return null;
  return { message, serialized };
}

function workerFailure(message) {
  const error = new C05ProbeError(safeFailureCode(message?.code));
  if (message && message.measurements && typeof message.measurements === 'object') {
    error.measurements = message.measurements;
  }
  return error;
}

function runEntries5000(options) {
  const {
    artifactRoot, workspace, spawnImpl, killGroup = process.kill,
    groupProbe = readOwnedGroup, groupPause, groupNow,
    supervisedNow = process.hrtime.bigint,
    setTimeoutFn = setTimeout, clearTimeoutFn = clearTimeout
  } = options;
  if (typeof spawnImpl !== 'function') return Promise.reject(new C05ProbeError('C05_PROFILE_BLOCKED'));
  preflight(workspace);
  privateDirectory(artifactRoot);

  const caseLimitMs = caseBudget(CASE_ID);
  const started = supervisedNow();
  const args = ['-c', 'ulimit -n 64 || exit $?; exec "$@"', 'c05b-worker', process.execPath,
    '--max-old-space-size=128', WORKER_SENTINEL, CASE_ID, artifactRoot, workspace];
  const env = { PATH: '/usr/bin:/bin', HOME: workspace, TMPDIR: workspace, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', TZ: 'Etc/UTC' };
  let child;
  try {
    child = spawnImpl('/bin/bash', args, {
      cwd: workspace,
      env,
      shell: false,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc']
    });
  } catch (_) {
    return Promise.reject(new C05ProbeError('C05_PROFILE_BLOCKED'));
  }

  return new Promise((resolve, reject) => {
    let primary;
    let result;
    let messageCount = 0;
    let leaderClosed = false;
    let settling = false;
    let finished = false;
    let timer;

    function stop(code) {
      if (finished) return;
      if (!primary) primary = new C05ProbeError(code);
      if (!settling) {
        try { if (Number.isSafeInteger(child.pid) && child.pid > 0) killGroup(-child.pid, 'SIGKILL'); } catch (_) {}
      }
      void settle();
    }

    async function settle() {
      if (settling || finished) return;
      settling = true;
      try { clearTimeoutFn(timer); } catch (_) {}
      let groupQuiescent = false;
      let hadLiveConsumers = false;
      try {
        if (!Number.isSafeInteger(child.pid) || child.pid <= 0) throw new Error('missing child pid');
        const group = await settleOwnedGroup(child.pid, { groupProbe, killGroup, groupPause, now: groupNow });
        groupQuiescent = true;
        hadLiveConsumers = group.hadLiveConsumers;
        if (hadLiveConsumers && !primary) {
          primary = new C05ProbeError('C05_GROUP_SURVIVOR');
          primary.orphanedConsumersTerminated = true;
        } else if (hadLiveConsumers) primary.orphanedConsumersTerminated = true;
      } catch (_) {
        if (!primary) primary = new C05ProbeError('C05_GROUP_UNCONFIRMED');
        primary.groupQuiescent = false;
        primary.effectiveCaseLimitMs = caseLimitMs;
        finished = true;
        reject(primary);
        return;
      }

      if (!leaderClosed) {
        if (!primary) primary = new C05ProbeError('C05_GROUP_UNCONFIRMED');
        primary.groupQuiescent = false;
        primary.effectiveCaseLimitMs = caseLimitMs;
        finished = true;
        reject(primary);
        return;
      }

      const supervisedElapsedMs = Number(supervisedNow() - started) / 1e6;
      if (supervisedElapsedMs > caseLimitMs) {
        const exceeded = new C05ProbeError('C05_RESOURCE_BUDGET');
        exceeded.originalCode = primary?.code;
        exceeded.orphanedConsumersTerminated = hadLiveConsumers;
        exceeded.measurements = { phase: {
          name: 'owned-group-supervision',
          elapsedMs: supervisedElapsedMs,
          limitMs: caseLimitMs,
          budgetMs: caseLimitMs,
          operationOutcome: primary?.code || 'completed',
          outcome: 'C05_RESOURCE_BUDGET'
        } };
        primary = exceeded;
      }

      if (!result || result.passed !== true) {
        if (!primary) primary = workerFailure(result);
      }
      finished = true;
      if (primary) {
        primary.groupQuiescent = groupQuiescent;
        primary.supervisedElapsedMs = supervisedElapsedMs;
        primary.effectiveCaseLimitMs = caseLimitMs;
        reject(primary);
        return;
      }
      resolve({ ...result, ownedGroupQuiescent: true, supervisedElapsedMs, effectiveCaseLimitMs: caseLimitMs,
        supervisionPolicyRevision: phaseBudgetPolicy().ownerPolicyRevision });
    }

    child.stdout?.on('data', () => stop('C05_UNEXPECTED_WORKER_OUTPUT'));
    child.stderr?.on('data', () => stop('C05_UNEXPECTED_WORKER_OUTPUT'));
    child.on('message', message => {
      if (finished) return;
      messageCount++;
      const inspected = inspectMessage(message, CASE_ID);
      if (messageCount !== 1 || !inspected) {
        stop('C05_INVALID_EVIDENCE');
        return;
      }
      result = inspected.message;
    });
    child.once('error', () => stop('C05_PROFILE_BLOCKED'));
    child.once('close', (code, signal) => {
      if (finished) return;
      leaderClosed = true;
      if ((code !== 0 || signal || !result || result.passed !== true) && !primary) {
        primary = workerFailure(result);
      }
      void settle();
    });
    try { timer = setTimeoutFn(() => stop('C05_CASE_TIMEOUT'), caseLimitMs); }
    catch (_) { stop('C05_PROFILE_BLOCKED'); }
  });
}

function runC06bWorker(options = {}) {
  if (options.id !== CASE_ID) return runWorker(options);
  return runEntries5000(options);
}

module.exports = { runC06bWorker };
