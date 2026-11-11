'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn: defaultSpawn } = require('node:child_process');
const { performance } = require('node:perf_hooks');
const { PROJECT_ROOT, SAFE_FAILURE_CODES, fixedError, validateRunRoot } = require('./blue-whale-c20-fa-policy');

const WORKER_PATH = require.resolve('./blue-whale-c20-fa-worker');
const FB_WORKER_PATH = require.resolve('./blue-whale-c20-fb-worker');
const FIXED_WORKER_PATHS = new Set([WORKER_PATH, FB_WORKER_PATH]);
const PROFILE_TOTAL_BUDGET_MS = 900000;
const GROUP_SETTLE_BUDGET_MS = 5000;
const CHILD_CLOSE_BUDGET_MS = 2000;
const GROUP_TERM_GRACE_MS = 1000;
const MAX_WORKER_OUTPUT_BYTES = 1024 * 1024;
const MAX_WORKER_STDERR_BYTES = 4096;
const RSS_SAMPLE_INTERVAL_MS = 40;
const FORBIDDEN_FRAME_KEYS = /(?:error|message|environment|env|password|secret|rawContents|absolutePath)/i;
const PRIVATE_CANARY_TEXT = /FA_TEST_[A-Z0-9_]*(?:CANARY|NEVER_EXPORT)/i;

function safeRelativePath(value) {
  if (typeof value !== 'string' || value.length === 0 || path.isAbsolute(value) || value.includes('\\') ||
      value.includes('\0') || value.split('/').some(part => part === '' || part === '.' || part === '..')) return false;
  return true;
}

function validateSafeValue(value, key = '', depth = 0) {
  if (depth > 12) return false;
  if (value === null || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER;
  if (typeof value === 'string') {
    if (value.length > 2000 || /[\x00-\x1f\x7f]/.test(value)) return false;
    if (key === 'relativePath') return safeRelativePath(value);
    if (key === 'failureCode' || key === 'errorCode' || key === 'stageFailureCode') return SAFE_FAILURE_CODES.has(value);
    return !PRIVATE_CANARY_TEXT.test(value) && !/(?:^|[\s=:])\/(?:home|tmp|root|var|mnt|opt|usr|etc|proc|run|data)\//i.test(value) &&
      !path.isAbsolute(value) && !/^[A-Za-z]:[\\/]/.test(value) && !value.startsWith('\\\\');
  }
  if (Array.isArray(value)) return value.length <= 4096 && value.every(item => validateSafeValue(item, key, depth + 1));
  if (!value || Object.getPrototypeOf(value) !== Object.prototype) return false;
  for (const [nestedKey, nested] of Object.entries(value)) {
    const safeCodeField = ['failureCode', 'errorCode', 'stageFailureCode'].includes(nestedKey);
    const safeAttestation = nestedKey === 'secretCanariesExcluded' && typeof nested === 'boolean';
    if (!/^[A-Za-z][A-Za-z0-9]*$/.test(nestedKey) ||
        (FORBIDDEN_FRAME_KEYS.test(nestedKey) && !safeCodeField && !safeAttestation) ||
        !validateSafeValue(nested, nestedKey, depth + 1)) return false;
  }
  return true;
}

function validateSourceGraph(graph) {
  const declaredKeys = ['schemaVersion', 'complete', 'verifiedForExecution', 'entries', 'sha256',
    'entryCount', 'preMeasurementSha256', 'postMeasurementSha256', 'lazyInputs', 'lazyInputCount',
    'lazyInputSha256', 'moduleLoadHashingOverheadMs', 'moduleLoadBound', 'failureCode'];
  if (!graph || Object.getPrototypeOf(graph) !== Object.prototype ||
      Object.keys(graph).sort().join(',') !== declaredKeys.sort().join(',') ||
      graph.schemaVersion !== 1 || typeof graph.complete !== 'boolean' || typeof graph.verifiedForExecution !== 'boolean' ||
      !Array.isArray(graph.entries) || !Array.isArray(graph.lazyInputs) || graph.entries.length > 4096 ||
      graph.lazyInputs.length > 4096 || graph.entryCount !== graph.entries.length ||
      graph.lazyInputCount !== graph.lazyInputs.length ||
      (graph.sha256 !== null && !/^[0-9a-f]{64}$/.test(graph.sha256)) ||
      (graph.preMeasurementSha256 !== null && !/^[0-9a-f]{64}$/.test(graph.preMeasurementSha256)) ||
      (graph.postMeasurementSha256 !== null && !/^[0-9a-f]{64}$/.test(graph.postMeasurementSha256)) ||
      !/^[0-9a-f]{64}$/.test(graph.lazyInputSha256) ||
      (graph.moduleLoadHashingOverheadMs !== null && (!Number.isFinite(graph.moduleLoadHashingOverheadMs) || graph.moduleLoadHashingOverheadMs < 0)) ||
      (graph.failureCode !== null && (!SAFE_FAILURE_CODES.has(graph.failureCode) || typeof graph.failureCode !== 'string')) ||
      (graph.moduleLoadBound !== null && (!graph.moduleLoadBound || Object.getPrototypeOf(graph.moduleLoadBound) !== Object.prototype ||
        Object.keys(graph.moduleLoadBound).sort().join(',') !== 'maxBytes,maxEntries,maxLoads' ||
        !Number.isSafeInteger(graph.moduleLoadBound.maxBytes) || !Number.isSafeInteger(graph.moduleLoadBound.maxEntries) ||
        !Number.isSafeInteger(graph.moduleLoadBound.maxLoads)))) return false;
  return [...graph.entries, ...graph.lazyInputs].every(entry => entry && Object.getPrototypeOf(entry) === Object.prototype &&
    Object.keys(entry).sort().join(',') === 'relativePath,sha256,sizeBytes' && safeRelativePath(entry.relativePath) &&
    /^[0-9a-f]{64}$/.test(entry.sha256) && Number.isSafeInteger(entry.sizeBytes) && entry.sizeBytes >= 0);
}

function validateFrame(frame) {
  if (!frame || Object.getPrototypeOf(frame) !== Object.prototype ||
      Object.keys(frame).sort().join(',') !== 'cleanupSettled,engine,execution,failureCode,ok,result,runtime,sourceGraph,type,version' ||
      frame.type !== 'result' || frame.version !== 1 || typeof frame.ok !== 'boolean' ||
      typeof frame.cleanupSettled !== 'boolean' ||
      (frame.failureCode !== null && (!SAFE_FAILURE_CODES.has(frame.failureCode) || typeof frame.failureCode !== 'string')) ||
      (frame.ok && (frame.failureCode !== null || frame.cleanupSettled !== true)) ||
      (!frame.ok && frame.failureCode === null) ||
      !validateSourceGraph(frame.sourceGraph) || !validateSafeValue(frame.runtime) ||
      !validateSafeValue(frame.engine) || !validateSafeValue(frame.execution) ||
      !validateSafeValue(frame.result)) throw fixedError('C20_FA_WORKER_PROTOCOL_INVALID');
  return frame;
}

function readProcStat(pid) {
  let raw;
  try { raw = fs.readFileSync(`/proc/${pid}/stat`, 'utf8'); }
  catch (_) { return null; }
  const end = raw.lastIndexOf(')');
  if (end < 0) return null;
  const fields = raw.slice(end + 2).trim().split(/\s+/);
  if (fields.length < 20 || !/^\d+$/.test(fields[2]) || !/^\d+$/.test(fields[3]) || !/^\d+$/.test(fields[19])) return null;
  return { processGroup: Number(fields[2]), session: Number(fields[3]), startTicks: fields[19] };
}

function readLeaderIdentity(pid) {
  let bootId;
  try { bootId = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(); }
  catch (_) { throw fixedError('C20_FA_OWNED_GROUP_UNSETTLED'); }
  const stat = readProcStat(pid);
  if (!Number.isSafeInteger(pid) || pid <= 0 || !/^[0-9a-f-]{36}$/.test(bootId) ||
      !stat || stat.processGroup !== pid || stat.session !== pid) throw fixedError('C20_FA_OWNED_GROUP_UNSETTLED');
  return Object.freeze({ pid, bootId, startTicks: stat.startTicks, session: pid });
}

function listOwnedGroup(identity) {
  let entries;
  try { entries = fs.readdirSync('/proc'); }
  catch (_) { throw fixedError('C20_FA_OWNED_GROUP_UNSETTLED'); }
  const members = [];
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const stat = readProcStat(Number(name));
    if (stat?.processGroup === identity.pid && stat.session === identity.session) {
      if (Number(name) === identity.pid && stat.startTicks !== identity.startTicks) {
        throw fixedError('C20_FA_OWNED_GROUP_UNSETTLED');
      }
      members.push(Number(name));
    }
  }
  return members;
}

function readRssBytes(pid) {
  let status;
  try { status = fs.readFileSync(`/proc/${pid}/status`, 'utf8'); }
  catch (_) { return null; }
  const match = /^VmRSS:\s+(\d+)\s+kB$/m.exec(status);
  return match ? Number(match[1]) * 1024 : null;
}

function waitForGroupEmpty(identity, timeoutMs, dependencies = {}) {
  return new Promise(resolve => {
    const listGroup = dependencies.listOwnedGroup || listOwnedGroup;
    const now = dependencies.now || (() => performance.now());
    const setIntervalFn = dependencies.setIntervalFn || setInterval;
    const clearIntervalFn = dependencies.clearIntervalFn || clearInterval;
    const started = now();
    const finish = value => { clearIntervalFn(interval); resolve(value); };
    const probe = () => {
      let members;
      try { members = listGroup(identity); }
      catch (_) { finish(false); return; }
      if (members.length === 0) { finish(true); return; }
      if (now() - started >= timeoutMs) finish(false);
    };
    const interval = setIntervalFn(probe, dependencies.intervalMs || 25);
    probe();
  });
}

function signalOwnedGroup(identity, signal) {
  try {
    const current = readProcStat(identity.pid);
    if (current && current.processGroup === identity.pid && current.session === identity.session &&
        current.startTicks === identity.startTicks) {
      process.kill(-identity.pid, signal);
      return true;
    }
    const members = listOwnedGroup(identity);
    if (members.length === 0) return true;
    process.kill(-identity.pid, signal);
    return true;
  } catch (_) { return false; }
}

async function settleOwnedGroup(identity, dependencies = {}) {
  const listGroup = dependencies.listOwnedGroup || listOwnedGroup;
  const signalGroup = dependencies.signalOwnedGroup || signalOwnedGroup;
  const waitGroup = dependencies.waitForGroupEmpty || waitForGroupEmpty;
  let members;
  try { members = listGroup(identity); }
  catch (_) { return { quiescent: false, hadSurvivors: true }; }
  if (members.length === 0) return { quiescent: true, hadSurvivors: false };
  const hadSurvivors = true;
  if (!signalGroup(identity, 'SIGTERM')) return { quiescent: false, hadSurvivors };
  if (await waitGroup(identity, dependencies.termGraceMs || GROUP_TERM_GRACE_MS)) return { quiescent: true, hadSurvivors };
  if (!signalGroup(identity, 'SIGKILL')) return { quiescent: false, hadSurvivors };
  return { quiescent: await waitGroup(identity, dependencies.groupSettleBudgetMs || GROUP_SETTLE_BUDGET_MS), hadSurvivors };
}

function parseWorkerOutput(chunks, totalBytes) {
  if (totalBytes > MAX_WORKER_OUTPUT_BYTES) throw fixedError('C20_FA_WORKER_PROTOCOL_INVALID');
  const output = Buffer.concat(chunks).toString('utf8');
  if (!output.endsWith('\n') || output.slice(0, -1).includes('\n')) throw fixedError('C20_FA_WORKER_PROTOCOL_INVALID');
  let parsed;
  try { parsed = JSON.parse(output.slice(0, -1)); }
  catch (_) { throw fixedError('C20_FA_WORKER_PROTOCOL_INVALID'); }
  return validateFrame(parsed);
}

function makeChildEnvironment({ fixtureRoot, runRoot, engineDir, nodePath }) {
  validateRunRoot(runRoot, fixtureRoot);
  const env = { PATH: '/usr/bin:/bin', HOME: runRoot, TMPDIR: runRoot, LANG: 'C', LC_ALL: 'C',
    TZ: 'Etc/UTC', NODE_ENV: 'test', C20_FA_FIXTURE_ROOT: fixtureRoot,
    C20_FA_RUN_ROOT: runRoot, C20_FA_ENGINE_DIR: engineDir };
  if (nodePath) env.NODE_PATH = nodePath;
  return env;
}

function validateWorkerPath(candidate = WORKER_PATH) {
  if (typeof candidate !== 'string' || !path.isAbsolute(candidate) || path.resolve(candidate) !== candidate ||
      !FIXED_WORKER_PATHS.has(candidate) || fs.realpathSync(candidate) !== candidate) {
    throw fixedError('C20_FA_WORKER_SPAWN_FAILED');
  }
  return candidate;
}

function runSupervisedWorker(options = {}) {
  const { fixtureRoot, runRoot, engineDir, nodePath, spawnImpl = defaultSpawn,
    totalBudgetMs = PROFILE_TOTAL_BUDGET_MS, supervisorDependencies = {}, workerPath = WORKER_PATH } = options;
  if (typeof spawnImpl !== 'function' || !Number.isSafeInteger(totalBudgetMs) ||
      totalBudgetMs <= 120000 || totalBudgetMs > 1800000) return Promise.reject(fixedError('C20_FA_WORKER_SPAWN_FAILED'));
  let executablePath;
  try { executablePath = validateWorkerPath(workerPath); }
  catch (_) { return Promise.reject(fixedError('C20_FA_WORKER_SPAWN_FAILED')); }
  const env = makeChildEnvironment({ fixtureRoot, runRoot, engineDir, nodePath });
  let child;
  try {
    child = spawnImpl(process.execPath, [executablePath], {
      cwd: PROJECT_ROOT, env, detached: true, shell: false, windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });
  } catch (_) { return Promise.reject(fixedError('C20_FA_WORKER_SPAWN_FAILED')); }
  return superviseChild(child, { totalBudgetMs, dependencies: supervisorDependencies });
}

function childDependencies(overrides = {}) {
  return {
    readLeaderIdentity,
    readRssBytes,
    listOwnedGroup,
    signalOwnedGroup,
    waitForGroupEmpty,
    setTimeoutFn: setTimeout,
    clearTimeoutFn: clearTimeout,
    setIntervalFn: setInterval,
    clearIntervalFn: clearInterval,
    childCloseBudgetMs: CHILD_CLOSE_BUDGET_MS,
    groupTermGraceMs: GROUP_TERM_GRACE_MS,
    groupSettleBudgetMs: GROUP_SETTLE_BUDGET_MS,
    ...overrides
  };
}

function waitForChildClose(child, currentRecord, timeoutMs, dependencies) {
  if (currentRecord) return Promise.resolve(currentRecord);
  return new Promise(resolve => {
    let done = false;
    const finish = record => {
      if (done) return;
      done = true;
      dependencies.clearTimeoutFn(timer);
      child.removeListener('close', onClose);
      resolve(record);
    };
    const onClose = (code, signal) => finish({ code, signal });
    child.once('close', onClose);
    const timer = dependencies.setTimeoutFn(() => finish(null), timeoutMs);
    timer?.unref?.();
  });
}

function destroyChildPipes(child) {
  for (const stream of [child.stdout, child.stderr]) {
    try { stream?.destroy(); } catch (_) {}
  }
}

function parseFrameOrNull(outputChunks, outputBytes) {
  if (outputBytes < 1 || outputBytes > MAX_WORKER_OUTPUT_BYTES) return null;
  try { return parseWorkerOutput(outputChunks, outputBytes); }
  catch (_) { return null; }
}

function superviseChild(child, { totalBudgetMs, dependencies: overrides = {} }) {
  const deps = childDependencies(overrides);
  return new Promise(resolve => {
    const startedAt = performance.now();
    let identity = null;
    let primaryCode = null;
    let childClose = null;
    let outputBytes = 0;
    let stderrBytes = 0;
    let outputChunks = [];
    let sampleCount = 0;
    let sampledPeakRssBytes = null;
    let settlementStarted = false;
    let stopStarted = false;
    let complete = false;
    let sampleTimer;
    let deadlineTimer;
    let spawnObserved = false;

    function sample() {
      if (!identity) return;
      const current = deps.readRssBytes(identity.pid);
      if (current !== null && Number.isSafeInteger(current)) {
        sampledPeakRssBytes = sampledPeakRssBytes === null ? current : Math.max(sampledPeakRssBytes, current);
        sampleCount++;
      }
    }

    function clearMonitors() {
      deps.clearTimeoutFn(deadlineTimer);
      deps.clearIntervalFn(sampleTimer);
      deadlineTimer = null;
      sampleTimer = null;
    }

    function removeChildListeners() {
      child.removeListener('spawn', onSpawn);
      child.removeListener('error', onChildError);
      child.removeListener('close', onClose);
      child.stdout?.removeListener('data', onStdout);
      child.stderr?.removeListener('data', onStderr);
      child.stdout?.removeListener('error', onStreamError);
      child.stderr?.removeListener('error', onStreamError);
    }

    function parseEvidence() {
      const frame = parseFrameOrNull(outputChunks, outputBytes);
      outputChunks = [];
      return frame;
    }

    function finish(result) {
      if (complete) return;
      complete = true;
      clearMonitors();
      removeChildListeners();
      resolve(Object.freeze(result));
    }

    function stop(code) {
      primaryCode = primaryCode || code;
      if (stopStarted || complete) return;
      stopStarted = true;
      clearMonitors();
      void settleAfterStop();
    }

    function onSpawn() {
      spawnObserved = true;
      try {
        identity = deps.readLeaderIdentity(child.pid);
        sample();
        sampleTimer = deps.setIntervalFn(sample, RSS_SAMPLE_INTERVAL_MS);
        sampleTimer?.unref?.();
      } catch (_) { stop('C20_FA_OWNED_GROUP_UNSETTLED'); }
    }

    function onStdout(chunk) {
      if (stopStarted || complete) return;
      outputBytes += chunk.length;
      if (outputBytes > MAX_WORKER_OUTPUT_BYTES) {
        outputChunks = [];
        stop('C20_FA_WORKER_PROTOCOL_INVALID');
        return;
      }
      outputChunks.push(Buffer.from(chunk));
    }

    function onStderr(chunk) {
      if (stopStarted || complete) return;
      stderrBytes = Math.min(MAX_WORKER_STDERR_BYTES + 1, stderrBytes + chunk.length);
      if (stderrBytes > MAX_WORKER_STDERR_BYTES) stop('C20_FA_WORKER_PROTOCOL_INVALID');
    }

    function onStreamError() { stop('C20_FA_WORKER_PROTOCOL_INVALID'); }
    function onChildError() { stop('C20_FA_WORKER_SPAWN_FAILED'); }

    function onClose(code, signal) {
      childClose = { code, signal };
      sample();
      if (stopStarted) return;
      void finishSettlement();
    }

    async function settleAfterStop() {
      let groupQuiescent = false;
      let hadSurvivors = false;
      try {
        if (identity) {
          try { hadSurvivors = deps.listOwnedGroup(identity).some(pid => pid !== identity.pid); }
          catch (_) { groupQuiescent = false; }
          if (deps.signalOwnedGroup(identity, 'SIGTERM')) {
            groupQuiescent = await deps.waitForGroupEmpty(identity, deps.groupTermGraceMs);
            if (!groupQuiescent && deps.signalOwnedGroup(identity, 'SIGKILL')) {
              groupQuiescent = await deps.waitForGroupEmpty(identity, deps.groupSettleBudgetMs);
            }
          }
        } else {
          try { child.kill('SIGTERM'); } catch (_) {}
        }
        if (!childClose) childClose = await waitForChildClose(child, childClose, deps.childCloseBudgetMs, deps);
        if (!childClose) {
          if (identity) {
            if (deps.signalOwnedGroup(identity, 'SIGKILL')) {
              const killedGroupEmpty = await deps.waitForGroupEmpty(identity, deps.groupSettleBudgetMs);
              groupQuiescent = groupQuiescent || killedGroupEmpty;
            }
          } else {
            try { child.kill('SIGKILL'); } catch (_) {}
          }
          childClose = await waitForChildClose(child, childClose, deps.childCloseBudgetMs, deps);
        }
      } catch (_) {
        groupQuiescent = false;
        childClose = childClose || null;
      } finally {
        if (!childClose) {
          destroyChildPipes(child);
          try { child.unref?.(); } catch (_) {}
        }
      }
      const frame = parseEvidence();
      finish({
        started: spawnObserved,
        ok: false,
        failureCode: primaryCode || 'C20_FA_WORKER_FAILED',
        frame,
        childExitCode: childClose?.code ?? null,
        childSignal: childClose?.signal || null,
        childCloseObserved: Boolean(childClose),
        ownedProcessGroupVerified: Boolean(identity),
        ownedProcessGroupQuiescent: Boolean(identity && groupQuiescent),
        hadOwnedGroupSurvivors: hadSurvivors,
        cleanupSettled: false,
        supervisorSampledWorkerPeakRssBytes: sampledPeakRssBytes,
        supervisorRssSampleCount: sampleCount,
        workerWallMs: Math.round((performance.now() - startedAt) * 1000) / 1000,
        workerRssScope: 'supervised Node worker PID only; excludes Restic and all descendants'
      });
    }

    async function finishSettlement() {
      if (settlementStarted || stopStarted || complete) return;
      settlementStarted = true;
      clearMonitors();
      let group = { quiescent: false, hadSurvivors: true };
      if (identity) {
        try {
          group = await settleOwnedGroup(identity, {
            listOwnedGroup: deps.listOwnedGroup, signalOwnedGroup: deps.signalOwnedGroup,
            waitForGroupEmpty: deps.waitForGroupEmpty,
            termGraceMs: deps.groupTermGraceMs, groupSettleBudgetMs: deps.groupSettleBudgetMs
          });
        } catch (_) { group = { quiescent: false, hadSurvivors: true }; }
      }
      const frame = parseEvidence();
      if (!frame) primaryCode = primaryCode || 'C20_FA_WORKER_PROTOCOL_INVALID';
      if (stderrBytes > 0) primaryCode = primaryCode || 'C20_FA_WORKER_PROTOCOL_INVALID';
      if (!group.quiescent) primaryCode = primaryCode || 'C20_FA_OWNED_GROUP_UNSETTLED';
      if (group.hadSurvivors) primaryCode = primaryCode || 'C20_FA_WORKER_UNSETTLED';
      if (!childClose || childClose.signal !== null || !frame || childClose.code !== (frame.ok ? 0 : 1)) {
        primaryCode = primaryCode || 'C20_FA_WORKER_FAILED';
      }
      const settled = group.quiescent && !group.hadSurvivors && frame?.cleanupSettled === true;
      const success = !primaryCode && childClose.code === 0 && frame?.ok === true &&
        frame.failureCode === null && settled;
      finish({
        started: spawnObserved,
        ok: success,
        failureCode: primaryCode || frame?.failureCode || null,
        frame,
        childExitCode: childClose?.code ?? null,
        childSignal: childClose?.signal || null,
        childCloseObserved: Boolean(childClose),
        ownedProcessGroupVerified: Boolean(identity),
        ownedProcessGroupQuiescent: Boolean(identity && group.quiescent),
        hadOwnedGroupSurvivors: group.hadSurvivors,
        cleanupSettled: settled,
        supervisorSampledWorkerPeakRssBytes: sampledPeakRssBytes,
        supervisorRssSampleCount: sampleCount,
        workerWallMs: Math.round((performance.now() - startedAt) * 1000) / 1000,
        workerRssScope: 'supervised Node worker PID only; excludes Restic and all descendants'
      });
    }

    child.once('spawn', onSpawn);
    child.stdout.on('data', onStdout);
    child.stderr.on('data', onStderr);
    child.stdout.once('error', onStreamError);
    child.stderr.once('error', onStreamError);
    child.once('error', onChildError);
    child.once('close', onClose);
    deadlineTimer = deps.setTimeoutFn(() => stop('C20_FA_WORKER_TIMEOUT'), totalBudgetMs);
    deadlineTimer.unref?.();
  });
}

module.exports = Object.freeze({ WORKER_PATH, FB_WORKER_PATH, PROFILE_TOTAL_BUDGET_MS, GROUP_SETTLE_BUDGET_MS,
  CHILD_CLOSE_BUDGET_MS, GROUP_TERM_GRACE_MS,
  MAX_WORKER_OUTPUT_BYTES, safeRelativePath, validateSafeValue, validateSourceGraph, validateFrame,
  readProcStat, readLeaderIdentity, listOwnedGroup, waitForGroupEmpty, settleOwnedGroup, parseWorkerOutput,
  makeChildEnvironment, validateWorkerPath, runSupervisedWorker, superviseChild, waitForChildClose, childDependencies });
