'use strict';

const path = require('node:path');
const { spawn: spawnDefault } = require('node:child_process');
const { performance } = require('node:perf_hooks');
const {
  createJsonLineReader, createChildMonitor, settleOwnedChild
} = require('./backup-key-lifecycle-store-concurrency');
const { COMMANDS, BARRIERS } = require('./backup-key-lifecycle-worker');
const { fixedError, validateNativeBinding, validatePrivateDirectory } =
  require('./backup-key-lifecycle-integration-fixtures');

const MAX_CHILD_MS = 30000;
const MAX_OUTPUT_BYTES = 8192;
const MAX_LINE_BYTES = 4096;
const MAX_STDERR_BYTES = 4096;
const PROJECT_ROOT = path.resolve(__dirname, '../..');
const WORKER_PATH = require.resolve('./backup-key-lifecycle-worker');
const CODE_PREFIX = /^C07[BC]_[A-Z0-9_]+$|^C07C_PROFILE_[A-Z0-9_]+$/;
const SAFE_STRING_VALUES = new Set([...COMMANDS, ...BARRIERS, 'barrier', 'result', 'true', 'false', 'done', 'pending', 'published',
  'acknowledged', 'active', 'decrypt-only', 'retired', 'INTENT', 'EXPORT_BOUND', 'HOLD', 'DONE',
  'CLEAN_FAILURE', 'CREATE_CANDIDATE', 'EXPORT_RECOVERY', 'ACK_EXPORT', 'ACTIVATE_CANDIDATE',
  'REPORT_LOST', 'LEASE_ENCRYPT', 'LEASE_DECRYPT']);
const SAFE_FIELD_NAMES = new Set(['version', 'type', 'name', 'command', 'ok', 'code', 'result', 'status',
  'providerCalls', 'providerSuccesses', 'closeSucceeded', 'receipt', 'archive', 'archiveCheck',
  'noConsumerValue', 'consumerCalls', 'modelRevision', 'storeRevision', 'runtimeEnabled', 'roles',
  'exportStatuses', 'recoveryRequired', 'pending', 'phase', 'exactCode', 'changedRequestCode',
  'duplicateKeyCode', 'expectedExactCode', 'heldLeasePhase', 'sameKeyCode', 'differentKeyCode',
  'providerBorrowCalls', 'wasAlreadyDone', 'expectedCode', 'hasIdentity', 'hasBinding', 'size',
  'create', 'describe', 'publish', 'borrow', 'archiveSize', 'sha256', 'plaintextSha256',
  'verified', 'actualKeyBytesAbsent', 'publicInventoryCanariesPresent',
  'privateInventoryExcluded', 'protectedKeyCount', 'recoveryArtifactCount', 'lifecycleDatabasePresent',
  'quarantineEmpty', 'registrySha256', 'lossCode', 'activationCode']);

function safeFrameObject(value, depth = 0) {
  if (depth > 8) throw fixedError('C07C_PROFILE_FRAME_INVALID');
  if (value === null || typeof value === 'boolean' || typeof value === 'number') return;
  if (typeof value === 'string') {
    if (!SAFE_STRING_VALUES.has(value) && !CODE_PREFIX.test(value) && !/^[0-9a-f]{64}$/.test(value)) {
      throw fixedError('C07C_PROFILE_FRAME_INVALID');
    }
    return;
  }
  if (Array.isArray(value)) {
    if (value.length > 64) throw fixedError('C07C_PROFILE_FRAME_INVALID');
    value.forEach(item => safeFrameObject(item, depth + 1));
    return;
  }
  if (typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) {
    throw fixedError('C07C_PROFILE_FRAME_INVALID');
  }
  for (const [key, nested] of Object.entries(value)) {
    if (!SAFE_FIELD_NAMES.has(key)) throw fixedError('C07C_PROFILE_FRAME_INVALID');
    safeFrameObject(nested, depth + 1);
  }
}

function validateFrame(value, command) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype || value.version !== 1 ||
      (value.type !== 'barrier' && value.type !== 'result')) throw fixedError('C07C_PROFILE_FRAME_INVALID');
  if (value.type === 'barrier') {
    if (Object.keys(value).sort().join(',') !== 'name,providerCalls,providerSuccesses,type,version' ||
        !BARRIERS.has(value.name)) {
      throw fixedError('C07C_PROFILE_FRAME_INVALID');
    }
    safeFrameObject(value);
  } else {
    if (value.command !== command || Object.keys(value).sort().join(',') !==
        'closeSucceeded,code,command,ok,providerCalls,providerSuccesses,result,status,type,version' ||
        typeof value.ok !== 'boolean' || typeof value.closeSucceeded !== 'boolean' ||
        (value.code !== null && !CODE_PREFIX.test(value.code))) throw fixedError('C07C_PROFILE_FRAME_INVALID');
    safeFrameObject(value);
  }
  return value;
}

function validateCaseRoot(fixtureRoot, caseRoot) {
  const parent = validatePrivateDirectory(fixtureRoot);
  const child = validatePrivateDirectory(caseRoot);
  if (path.dirname(child) !== parent ||
      (!path.basename(child).startsWith('case-') && !path.basename(child).startsWith('c07c-'))) {
    throw fixedError('C07C_PROFILE_ROOT_INVALID');
  }
  return { fixtureRoot: parent, caseRoot: child };
}

function childEnvironment({ fixtureRoot, caseRoot, nativeBinding, barriers = [] }) {
  const paths = validateCaseRoot(fixtureRoot, caseRoot);
  const binding = validateNativeBinding(nativeBinding, { optional: true });
  if (!Array.isArray(barriers) || barriers.length > 4 || barriers.some(name => !BARRIERS.has(name))) {
    throw fixedError('C07C_PROFILE_BARRIER_INVALID');
  }
  const env = { PATH: process.env.PATH || '/usr/bin:/bin', C07C_FIXTURE_ROOT: paths.fixtureRoot,
    C07C_CASE_ROOT: paths.caseRoot };
  if (binding) env.C07C_NATIVE_BINDING = binding;
  if (barriers.length) env.C07C_BARRIERS = barriers.join(',');
  return env;
}

function launchOwnedWorker(command, options) {
  if (!COMMANDS.has(command)) throw fixedError('C07C_PROFILE_COMMAND_INVALID');
  const env = childEnvironment(options);
  const spawnImpl = options.spawnImpl || spawnDefault;
  let child;
  try {
    child = spawnImpl(process.execPath, [WORKER_PATH, command], {
      cwd: PROJECT_ROOT, env, stdio: ['pipe', 'pipe', 'pipe'], shell: false, windowsHide: true
    });
  } catch { throw fixedError('C07C_PROFILE_SPAWN_FAILED'); }
  const reader = createJsonLineReader(child.stdout, { maxOutputBytes: MAX_OUTPUT_BYTES,
    maxLineBytes: MAX_LINE_BYTES, maxQueuedBytes: MAX_OUTPUT_BYTES, maxQueuedMessages: 4 });
  const monitor = createChildMonitor(child);
  let stderrBytes = 0;
  const onStderr = chunk => { stderrBytes = Math.min(MAX_STDERR_BYTES + 1, stderrBytes + chunk.length); };
  child.stderr.on('data', onStderr);
  return { command, child, reader, monitor, startedAt: performance.now(), stderrBytes: () => stderrBytes,
    onStderr, disposed: false };
}

function remainingMs(worker, options = {}) {
  const ownDeadline = worker.startedAt + (options.childTimeoutMs || MAX_CHILD_MS);
  const deadline = options.overallDeadline === undefined ? ownDeadline : Math.min(ownDeadline, options.overallDeadline);
  const remaining = Math.floor(deadline - performance.now());
  if (remaining < 1) throw fixedError(options.overallDeadline !== undefined && deadline === options.overallDeadline
    ? 'C07C_PROFILE_TOTAL_TIMEOUT' : 'C07C_PROFILE_CHILD_TIMEOUT');
  return remaining;
}

async function nextFrame(worker, options = {}) {
  let frame;
  try {
    frame = await readWorkerMessage(worker, remainingMs(worker, options));
  } catch (error) {
    if (error?.code === 'C07C_OUTPUT_TIMEOUT') {
      throw fixedError(options.overallDeadline !== undefined &&
        options.overallDeadline <= worker.startedAt + (options.childTimeoutMs || MAX_CHILD_MS)
        ? 'C07C_PROFILE_TOTAL_TIMEOUT' : 'C07C_PROFILE_CHILD_TIMEOUT');
    }
    throw fixedError(error?.code || 'C07C_PROFILE_CHILD_PROTOCOL');
  }
  return validateFrame(frame, worker.command);
}

async function readWorkerMessage(worker, timeoutMs) {
  const pending = worker.reader.next({ timeoutMs }).then(value => ({ kind: 'message', value }),
    error => ({ kind: 'read-error', error }));
  const completion = worker.monitor.completion.then(value => ({ kind: 'completion', value }));
  const winner = await Promise.race([pending, completion]);
  if (winner.kind === 'message') return winner.value;
  if (winner.kind === 'read-error') throw fixedError(winner.error?.code || 'C07C_PROFILE_OUTPUT_INVALID');
  if (winner.value.kind === 'error') throw fixedError(winner.value.error?.code || 'C07C_PROFILE_CHILD_ERROR');
  const finalRead = await pending;
  if (finalRead.kind === 'message') return finalRead.value;
  throw fixedError(finalRead.error?.code || 'C07C_PROFILE_CHILD_EARLY_CLOSE');
}

function barrierDeadlineCode(worker, options) {
  const ownDeadline = worker.startedAt + (options.childTimeoutMs || MAX_CHILD_MS);
  return options.overallDeadline !== undefined && options.overallDeadline <= ownDeadline
    ? 'C07C_PROFILE_TOTAL_TIMEOUT' : 'C07C_PROFILE_CHILD_TIMEOUT';
}

async function awaitBarrierCallback(worker, callback, name, options) {
  const timeoutMs = remainingMs(worker, options);
  let timer;
  const timedOut = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(fixedError(barrierDeadlineCode(worker, options))), timeoutMs);
  });
  try {
    const operation = Promise.resolve().then(() => callback(name, worker));
    return await Promise.race([operation, timedOut]);
  } finally { clearTimeout(timer); }
}

async function assertNoTrailingOutput(worker) {
  try {
    await worker.reader.next({ timeoutMs: 1 });
    throw fixedError('C07C_PROFILE_EXTRA_OUTPUT');
  } catch (error) {
    if (error?.code === 'C07C_OUTPUT_EOF' && worker.reader.isClosed) return;
    throw fixedError(error?.code === 'C07C_PROFILE_EXTRA_OUTPUT'
      ? 'C07C_PROFILE_EXTRA_OUTPUT' : 'C07C_PROFILE_TRAILING_OUTPUT_INVALID');
  }
}

function validateExit(frame, close) {
  const expectedCode = frame.ok ? 0 : 1;
  if (!close || close.signal !== null || close.code !== expectedCode ||
      (frame.ok && (frame.code !== null || !frame.closeSucceeded)) ||
      (!frame.ok && (frame.code === null || frame.closeSucceeded !== true))) {
    throw fixedError('C07C_PROFILE_EXIT_MISMATCH');
  }
}

async function awaitFinalFrame(worker, frame, options = {}) {
  if (frame.type !== 'result') throw fixedError('C07C_PROFILE_TERMINAL_FRAME_REQUIRED');
  const close = await awaitWorkerClose(worker, remainingMs(worker, options));
  await assertNoTrailingOutput(worker);
  validateExit(frame, close);
  if (worker.stderrBytes() !== 0) throw fixedError('C07C_PROFILE_CHILD_OUTPUT_INVALID');
  disposeWorker(worker);
  return Object.freeze({ kind: 'completed', command: worker.command, frame, elapsedMs:
    Math.round(performance.now() - worker.startedAt), close });
}

function writeRelease(worker) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(fixedError('C07C_PROFILE_RELEASE_TIMEOUT')), 1000);
    try {
      worker.child.stdin.write('continue\n', 'utf8', error => {
        clearTimeout(timer);
        if (error) reject(fixedError('C07C_PROFILE_RELEASE_FAILED'));
        else resolve();
      });
    } catch {
      clearTimeout(timer);
      reject(fixedError('C07C_PROFILE_RELEASE_FAILED'));
    }
  });
}

function disposeWorker(worker) {
  if (worker.disposed) return;
  worker.disposed = true;
  worker.reader.dispose();
  worker.monitor.dispose();
  worker.child.stderr.removeListener('data', worker.onStderr);
}

async function awaitWorkerClose(worker, timeoutMs = 5000) {
  let record;
  try { record = await worker.monitor.waitForClose({ timeoutMs }); }
  catch { throw fixedError('C07C_PROFILE_CHILD_UNSETTLED'); }
  if (!record || !worker.monitor.isClosed) throw fixedError('C07C_PROFILE_CHILD_UNSETTLED');
  return record;
}

async function killOwnedWorker(worker) {
  if (worker.monitor.isClosed) return awaitWorkerClose(worker);
  if (!worker.monitor.terminate('SIGKILL')) throw fixedError('C07C_PROFILE_KILL_FAILED');
  const record = await awaitWorkerClose(worker);
  if (record.signal !== 'SIGKILL') throw fixedError('C07C_PROFILE_EXIT_MISMATCH');
  return record;
}

async function releaseOwnedWorker(worker, settlementOptions = {}) {
  try { return await settleOwnedChild(worker.monitor, { releaseInput: () => {}, ...settlementOptions }); }
  catch { throw fixedError('C07C_PROFILE_CHILD_UNSETTLED'); }
  finally { if (worker.monitor.isClosed) disposeWorker(worker); }
}

async function runOwnedWorker(command, options = {}) {
  const worker = launchOwnedWorker(command, options);
  const barriers = [];
  try {
    for (;;) {
      const frame = await nextFrame(worker, options);
      if (frame.type === 'barrier') {
        barriers.push(frame.name);
        if (typeof options.onBarrier !== 'function') throw fixedError('C07C_PROFILE_UNEXPECTED_BARRIER');
        const action = await awaitBarrierCallback(worker, options.onBarrier, frame.name, options);
        if (action === 'kill') {
          const close = await killOwnedWorker(worker);
          await assertNoTrailingOutput(worker);
          if (worker.stderrBytes() > MAX_STDERR_BYTES) throw fixedError('C07C_PROFILE_STDERR_LIMIT');
          disposeWorker(worker);
          return Object.freeze({ kind: 'crashed', command, barrier: frame.name, barrierFrame: frame, barriers,
            elapsedMs: Math.round(performance.now() - worker.startedAt), close });
        }
        if (action !== 'continue') throw fixedError('C07C_PROFILE_BARRIER_DECISION_INVALID');
        await writeRelease(worker);
        continue;
      }
      const completed = await awaitFinalFrame(worker, frame, options);
      return Object.freeze({ ...completed, barriers });
    }
  } catch (error) {
    if (!worker.monitor.isClosed) await releaseOwnedWorker(worker, options.settlementOptions);
    else disposeWorker(worker);
    throw fixedError(error?.code || 'C07C_PROFILE_WORKER_FAILED');
  }
}

module.exports = Object.freeze({ MAX_CHILD_MS, MAX_OUTPUT_BYTES, MAX_LINE_BYTES, WORKER_PATH, PROJECT_ROOT,
  validateFrame, validateCaseRoot, childEnvironment, launchOwnedWorker, nextFrame, writeRelease,
  awaitWorkerClose, awaitFinalFrame, killOwnedWorker, releaseOwnedWorker, disposeWorker, runOwnedWorker });
