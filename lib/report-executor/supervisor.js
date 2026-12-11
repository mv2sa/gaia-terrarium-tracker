'use strict';

const childProcess = require('child_process');
const nodeFs = require('fs');
const nodePath = require('path');
const nodeCrypto = require('crypto');
const nodeOs = require('os');
const { parseIpcMessage, serializeIpcMessage, sanitizeErrorCode, sanitizeErrorMessage } = require('./ipc');
const { createReportFailureTracker, notifyReportFailure } = require('../report-failure-diagnostic');
const { performance } = require('perf_hooks');
const { redactDiagnosticsLog } = require('../diagnostics-redaction');
const { createJobSpool, cleanupJobSpool } = require('./spool');
const { createWeeklySpool } = require('./weekly-spool');
const { readVerifiedCompactProjection, createCompactProjectionDescriptorOwner } = require('../report-latest-projection');

const { openPreparedWire } = require('../report-artifact-io');

const WALL_BUDGET_MS = 20 * 60 * 1000; // 20 minutes
const GRACE_PERIOD_MS = 5000; // 5 seconds between SIGTERM and SIGKILL
// Dense annual calibration: 1,342,171,088 peak live heap bytes. Round 25%
// headroom up to 64 MiB. Peak RSS-minus-live-heap rounds to 640 MiB.
const DEFAULT_HEAP_MB = 1664;
const EXTERNAL_HEADROOM_MB = 640;
const EXIT_SIGNALS = new Set(['SIGTERM', 'SIGKILL', 'SIGABRT', 'SIGSEGV', 'SIGINT', 'SIGBUS', 'SIGPIPE', 'SIGHUP', 'SIGQUIT', 'SIGILL', 'SIGFPE']);

function diagnosticIdentity(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value) ? value : null;
}

function diagnosticFingerprint(value) {
  const identity = diagnosticIdentity(value);
  return identity === null ? null : nodeCrypto.createHash('sha256').update(identity).digest('hex').slice(0, 24);
}

const ALLOWED_ENV_VARS = new Set([
  'PATH',
  'NODE_ENV',
  'TZ',
  'TIMELAPSE_HOST_DIR',
  'LANG',
  'LC_ALL',
  'TMPDIR',
  'TEMP',
  'TMP'
]);

function buildSanitizedEnv(baseEnv = process.env) {
  const sanitized = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (ALLOWED_ENV_VARS.has(key) && typeof value === 'string') {
      sanitized[key] = value;
    }
  }
  return sanitized;
}

function createReportSupervisor({
  fs = nodeFs,
  path = nodePath,
  crypto = nodeCrypto,
  spoolRoot,
  workerModulePath,
  capabilities = {},
  isReferenceZone = terrarium => terrarium.role === 'reference' || terrarium.id === capabilities.referenceZoneId,
  runtimeLifecycle = null,
  fork = childProcess.fork,
  wallBudgetMs = WALL_BUDGET_MS,
  gracePeriodMs = GRACE_PERIOD_MS,
  maxGenerationWorkers = 1,
  maxDecodeWorkers = 2,
  heapMb = DEFAULT_HEAP_MB,
  availableMemory = () => process.availableMemory(),
  logger = console,
  monotonicNow = () => performance.now()
}) {
  if (!Number.isSafeInteger(heapMb) || heapMb <= 0) throw new RangeError('Invalid report heap budget.');
  const effectiveSpoolRoot = spoolRoot || path.join(nodeOs.tmpdir(), `gaia-report-spool-${process.pid}`);
  const weeklySpool = createWeeklySpool({ fs, path, tmpdir: nodeOs.tmpdir(), spoolRoot, notesDir: capabilities.notesDir });
  fs.mkdirSync(effectiveSpoolRoot, { recursive: true, mode: 0o700 });
  const rootStat = fs.lstatSync(effectiveSpoolRoot);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || rootStat.uid !== process.getuid() ||
      (rootStat.mode & 0o077) !== 0 || fs.realpathSync(effectiveSpoolRoot) !== effectiveSpoolRoot) {
    throw Object.assign(new Error('Report spool root is unsafe.'), { code: 'REPORT_SAVE_FAILED' });
  }

  const workerEntry = workerModulePath || path.resolve(__dirname, '../server-wiring/report-worker-entry.js');
  const scopeGenerationLocks = new Set();
  const activeJobs = new Map(); // jobId -> jobState
  const activeProjectionReads = new Set();
  const inFlightMetadata = new Map(); // scopeId -> Promise
  const inFlightDecodes = new Map(); // scopeId -> Promise
  const decodeQueue = [];
  let runningDecodes = 0;
  let isStopping = false;
  let reservedMemory = 0;
  const memoryPerChild = (heapMb + EXTERNAL_HEADROOM_MB) * 1024 * 1024;
  let capacityChange = Promise.withResolvers();

  function notifyCapacityChange() {
    const waiting = capacityChange;
    capacityChange = Promise.withResolvers();
    waiting.resolve();
  }

  function hasWorkerMemory() {
    return availableMemory() >= reservedMemory + memoryPerChild;
  }

  function releaseMemory(job) {
    reservedMemory -= memoryPerChild;
    job.memoryReserved = false;
    notifyCapacityChange();
  }

  function releaseDecodePermit(job) {
    if (!job.decodePermitHeld) return;
    job.decodePermitHeld = false;
    runningDecodes = Math.max(0, runningDecodes - 1);
    pumpDecodeQueue();
  }

  function killProcessTree(child, signal) {
    try {
      child.kill(signal);
    } catch (_) {}
  }

  function terminateChildWithGrace(child, onSettled) {
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      if (typeof onSettled === 'function') onSettled();
      return;
    }
    let killTimer = null;
    const finish = () => {
      clearTimeout(killTimer);
      if (typeof onSettled === 'function') onSettled();
    };
    child.once('exit', finish);
    killTimer = setTimeout(() => {
      // The exit listener clears this timer. No polling or early settlement.
      killProcessTree(child, 'SIGKILL');
    }, gracePeriodMs);
    killTimer.unref?.();
    killProcessTree(child, 'SIGTERM');
  }

  function clearQueuedDeadline(job) {
    if (job.queuedTimer) clearTimeout(job.queuedTimer);
    job.queuedTimer = null;
  }

  function releaseAbortListener(job) {
    if (job.signal && job.abortListener) job.signal.removeEventListener('abort', job.abortListener);
    job.abortListener = null;
  }

  function enqueueDecodeTask(job, signal) {
    const rejectAbort = () => Object.assign(new Error('Report projection was cancelled.'), { code: 'REPORT_GENERATION_FAILED' });
    if (isStopping) {
      job.settleError(Object.assign(new Error('Report supervisor is stopping'), { code: 'REPORT_RESTORE_BLOCKED' }));
      return;
    }
    if (signal?.aborted) {
      job.settleError(rejectAbort());
      return;
    }
    job.signal = signal || null;
    if (signal) {
      job.abortListener = () => {
        const queuedAt = decodeQueue.indexOf(job);
        if (queuedAt !== -1) {
          decodeQueue.splice(queuedAt, 1);
          clearQueuedDeadline(job);
          releaseAbortListener(job);
          job.settleError(rejectAbort());
        } else if (job.child && !job.childExited) {
          job.receivedError = rejectAbort();
          terminateChildWithGrace(job.child);
        }
      };
      signal.addEventListener('abort', job.abortListener, { once: true });
    }
    job.queuedTimer = setTimeout(() => {
      const queuedAt = decodeQueue.indexOf(job);
      if (queuedAt === -1) return;
      decodeQueue.splice(queuedAt, 1);
      clearQueuedDeadline(job);
      releaseAbortListener(job);
      job.settleError(Object.assign(new Error('Report operation timed out while queued.'), { code: 'REPORT_TIMEOUT' }));
    }, wallBudgetMs);
    job.queuedTimer.unref?.();
    decodeQueue.push(job);
    pumpDecodeQueue();
  }

  function pumpDecodeQueue() {
    if (isStopping) return;
    while (runningDecodes < maxDecodeWorkers && decodeQueue.length > 0) {
      const task = decodeQueue.shift();
      clearQueuedDeadline(task);
      runningDecodes++;
      task.decodePermitHeld = true;
      spawnAndExecuteChild(task).finally(() => {
        if (!task.retainDecodePermitUntilConsumed) releaseDecodePermit(task);
        pumpDecodeQueue();
      });
    }
  }

  function spawnAndExecuteChild(jobState) {
    return new Promise((resolve) => {
      if (!hasWorkerMemory()) {
        jobState.settleError(Object.assign(new Error('Report memory capacity is temporarily unavailable.'), { code: 'REPORT_GENERATION_BUSY', status: 503 }));
        resolve();
        return;
      }
      reservedMemory += memoryPerChild;
      jobState.memoryReserved = true;
      const { jobId, command, payload, onProgress } = jobState;
      let spoolInfo;
      try {
        spoolInfo = command === 'weekly' || (command === 'decode' && payload.revision)
          ? weeklySpool.allocate(jobId)
          : createJobSpool({ spoolRoot: effectiveSpoolRoot, jobId, fs, path });
      } catch (spoolErr) {
        releaseMemory(jobState);
        jobState.settleError(Object.assign(new Error('Failed to create spool job directory'), { code: 'REPORT_SAVE_FAILED', cause: spoolErr }));
        resolve();
        return;
      }

      const { jobDir, dev, ino } = spoolInfo;
      const cleanup = () => {
        if (!spoolInfo.release) return cleanupJobSpool({ jobDir, expectedDev: dev, expectedIno: ino, fs, path });
        try { spoolInfo.release(); } catch (_) { logger.error('Weekly worker staging cleanup deferred.'); }
      };
      jobState.jobDir = jobDir;
      jobState.spoolDev = dev;
      jobState.spoolIno = ino;
      payload.spoolDir = jobDir;

      let child;
      try {
        child = fork(workerEntry, [], {
          execArgv: [`--max-old-space-size=${heapMb}`],
          env: buildSanitizedEnv(capabilities.env || {}),
          stdio: ['ignore', 'ignore', 'ignore', 'ipc', ...(spoolInfo.fd === undefined ? [] : [spoolInfo.fd])]
        });
      } catch (forkErr) {
        releaseMemory(jobState);
        cleanup();
        jobState.settleError(Object.assign(new Error('Failed to spawn worker process'), { code: 'REPORT_GENERATION_FAILED', cause: forkErr }));
        resolve();
        return;
      }

      jobState.child = child;
      jobState.workerPid = Number.isSafeInteger(child.pid) && child.pid > 0 ? child.pid : null;
      activeJobs.set(jobId, jobState);

      const wallTimer = setTimeout(() => {
        jobState.receivedError = Object.assign(new Error('Report operation timed out'), { code: 'REPORT_TIMEOUT' });
        terminateChildWithGrace(child);
      }, wallBudgetMs);
      wallTimer.unref?.();

      child.on('message', (rawMsg) => {
        let msg;
        try {
          msg = parseIpcMessage(rawMsg);
        } catch (_) {
          jobState.receivedError = Object.assign(new Error('Malformed IPC message'), { code: 'IPC_PROTOCOL_ERROR' });
          terminateChildWithGrace(child);
          return;
        }

        if (msg.jobId !== jobId || typeof msg.seq !== 'number' || msg.seq <= jobState.lastSeq) {
          jobState.receivedError = Object.assign(new Error('Invalid IPC sequence or jobId'), { code: 'IPC_PROTOCOL_ERROR' });
          terminateChildWithGrace(child);
          return;
        }
        jobState.lastSeq = msg.seq;

        if (msg.type === 'progress' && typeof onProgress === 'function') {
          try {
            onProgress(msg.entry);
          } catch (_) {}
        } else if (msg.type === 'complete') {
          if (!msg.manifest || typeof msg.manifest !== 'object' || msg.manifest.scopeId !== payload.scope.id) {
            jobState.receivedError = Object.assign(new Error('Manifest scope mismatch'), { code: 'IPC_PROTOCOL_ERROR' });
            terminateChildWithGrace(child);
            return;
          }
          if (payload.reportId && msg.manifest.reportId !== payload.reportId) {
            jobState.receivedError = Object.assign(new Error('Manifest reportId mismatch'), { code: 'IPC_PROTOCOL_ERROR' });
            terminateChildWithGrace(child);
            return;
          }
          jobState.receivedManifest = msg.manifest;
        } else if (msg.type === 'error') {
          const code = sanitizeErrorCode(msg.error?.code);
          if (msg.error?.diagnostic !== undefined) jobState.failure?.accept(msg.error.diagnostic);
          jobState.receivedError = Object.assign(new Error(sanitizeErrorMessage(undefined, code)), {
            code
          });
        }
      });

      const finishChild = (code, signal) => {
        if (jobState.childExited) return;
        clearTimeout(wallTimer);
        jobState.childExited = true;
        releaseAbortListener(jobState);
        jobState.exitCode = Number.isSafeInteger(code) && code >= 0 && code <= 255 ? code : null;
        jobState.exitSignal = EXIT_SIGNALS.has(signal) ? signal : null;
        releaseMemory(jobState);

        const checkAndCleanupSpool = () => {
          if (jobState.childExited && jobState.activeLeases <= 0) {
            cleanup();
            activeJobs.delete(jobId);
          }
        };
        jobState.checkAndCleanupSpool = checkAndCleanupSpool;

        if (code === 0 && jobState.receivedManifest && !jobState.receivedError) {
          jobState.settleSuccess(jobState.receivedManifest);
          checkAndCleanupSpool();
        } else {
          const err = jobState.receivedError || Object.assign(
            new Error(`Worker process exited prematurely (${signal || code})`),
            { code: 'REPORT_PROCESS_CRASHED' }
          );
          jobState.settleError(err);
          checkAndCleanupSpool();
        }
        resolve();
      };
      child.once('exit', finishChild);
      child.once('close', finishChild);
      child.once('error', error => {
        jobState.receivedError = Object.assign(new Error('Worker process failed.'), {
          code: 'REPORT_GENERATION_FAILED', cause: error
        });
        terminateChildWithGrace(child);
      });

      try {
        child.send(serializeIpcMessage({
          type: 'job',
          seq: 1,
          jobId,
          command,
          payload
        }));
      } catch (sendErr) {
        clearTimeout(wallTimer);
        jobState.receivedError = Object.assign(new Error('Failed sending job to worker process'), { code: 'REPORT_GENERATION_FAILED', cause: sendErr });
        terminateChildWithGrace(child);
      }
    });
  }

  async function generateLatestReport({ scope, reportId, query, onProgress, command = 'generate', asOfMs, saturday, now = Date.now }) {
    if (!scope || !scope.id) {
      throw Object.assign(new Error('Explicit report scope is required'), { code: 'REPORT_SCOPE_REQUIRED' });
    }
    // A weekly sweep can wait for a report child to release its slot or memory.
    // With no reservation to release, surface a real system memory shortage.
    while (command === 'weekly' && !isStopping &&
        ((scopeGenerationLocks.size && (scopeGenerationLocks.has(scope.id) || scopeGenerationLocks.size >= maxGenerationWorkers)) ||
         (reservedMemory > 0 && !hasWorkerMemory()))) {
      await capacityChange.promise;
    }
    if (isStopping) {
      throw Object.assign(new Error('Report supervisor is stopping'), { code: 'REPORT_RESTORE_BLOCKED' });
    }
    if (scopeGenerationLocks.has(scope.id)) {
      throw Object.assign(new Error('A report is already being generated for this scope.'), { code: 'REPORT_GENERATION_IN_PROGRESS', status: 409 });
    }
    if (scopeGenerationLocks.size >= maxGenerationWorkers) {
      throw Object.assign(new Error('Report generation is busy.'), { code: 'REPORT_GENERATION_BUSY', status: 503 });
    }

    asOfMs ??= now();
    if (command === 'weekly' && saturday) reportId = `weekly-${scope.kind}-${saturday}-${asOfMs}`;
    const jobId = `job-${Date.now()}-${crypto.randomBytes(8).toString('hex')}`;
    let resolveJob, rejectJob;
    const completionPromise = new Promise((res, rej) => {
      resolveJob = res;
      rejectJob = rej;
    });

    const jobState = {
      jobId,
      command,
      payload: {
        scope,
        reportId: reportId || null,
        asOfMs,
        query: query || {},
        capabilities: {
          ...capabilities,
          env: buildSanitizedEnv(capabilities.env || {})
        }
      },
      onProgress,
      lastSeq: 0,
      activeLeases: 1,
      wireHandles: new Set(),
      receivedManifest: null,
      receivedError: null,
      childExited: false,
      failure: createReportFailureTracker(),
      startedMonotonic: monotonicNow(),
      workerPid: null,
      exitCode: null,
      exitSignal: null,
      settleSuccess: (manifest) => resolveJob(manifest),
      settleError: (err) => {
        jobState.activeLeases = 0;
        if (typeof jobState.checkAndCleanupSpool === 'function') jobState.checkAndCleanupSpool();
        rejectJob(err);
      }
    };

    const runner = async () => {
      jobState.failure.mark('worker_execution');
      spawnAndExecuteChild(jobState);
      try {
        const manifest = await completionPromise;
        const wireHandle = await openPreparedWire({
          spoolDir: jobState.jobDir,
          manifest,
          expect: { scopeId: scope.id, reportId },
          onClose: async () => {
            jobState.wireHandles.delete(wireHandle);
            jobState.activeLeases--;
            jobState.checkAndCleanupSpool();
          },
          fs,
          path
        });
        jobState.wireHandles.add(wireHandle);

        return {
          manifest,
          spoolDir: jobState.jobDir,
          wireHandle,
          releaseLease: () => wireHandle.close()
        };
      } catch (err) {
        jobState.activeLeases = 0;
        if (typeof jobState.checkAndCleanupSpool === 'function') {
          jobState.checkAndCleanupSpool();
        }
        const elapsed = monotonicNow() - jobState.startedMonotonic;
        const record = {
          scope_id: diagnosticIdentity(scope.id), report_id: diagnosticIdentity(reportId), job_id: jobId,
          scope_fingerprint: diagnosticFingerprint(scope.id), report_fingerprint: diagnosticFingerprint(reportId),
          job_fingerprint: diagnosticFingerprint(jobId),
          worker_pid: jobState.workerPid, exit_code: jobState.exitCode, exit_signal: jobState.exitSignal,
          elapsed_ms: Number.isFinite(elapsed) ? Math.max(0, Math.round(elapsed)) : null,
          diagnostic: jobState.failure.capture(err)
        };
        notifyReportFailure(message => logger.error(message), redactDiagnosticsLog('[reports] generation-failure ' + JSON.stringify(record)));
        throw err;
      }
    };

    scopeGenerationLocks.add(scope.id);
    try {
      return await (runtimeLifecycle && typeof runtimeLifecycle.run === 'function'
        ? runtimeLifecycle.run('report-generation', runner)
        : runner());
    } finally {
      scopeGenerationLocks.delete(scope.id);
      notifyCapacityChange();
    }
  }

  async function decodeLatestReport({ scope, revision }) {
    if (!scope || !scope.id) {
      throw Object.assign(new Error('Explicit report scope is required'), { code: 'REPORT_SCOPE_REQUIRED' });
    }
    if (isStopping) {
      throw Object.assign(new Error('Report supervisor is stopping'), { code: 'REPORT_RESTORE_BLOCKED' });
    }

    const decodeKey = JSON.stringify([scope.id, revision ?? null]);
    if (inFlightDecodes.has(decodeKey)) {
      const sharedJob = inFlightDecodes.get(decodeKey);
      const manifest = await sharedJob.manifestPromise;
      if (manifest.status === 'absent') {
        return {
          contract_version: 'keeper-report-latest-v1',
          scope: { id: scope.id, kind: scope.kind },
          status: 'absent',
          saved_at: null,
          report: null
        };
      }
      sharedJob.jobState.activeLeases++;
      let wireHandle;
      try { wireHandle = await openPreparedWire({
        spoolDir: sharedJob.jobState.jobDir,
        manifest,
        expect: { scopeId: scope.id },
        onClose: async () => {
          sharedJob.jobState.wireHandles.delete(wireHandle);
          sharedJob.jobState.activeLeases--;
          sharedJob.jobState.checkAndCleanupSpool();
        },
        fs,
        path
      }); } catch (error) {
        sharedJob.jobState.activeLeases--;
        sharedJob.jobState.checkAndCleanupSpool();
        throw error;
      }
      sharedJob.jobState.wireHandles.add(wireHandle);

      return {
        manifest,
        spoolDir: sharedJob.jobState.jobDir,
        wireHandle,
        releaseLease: () => wireHandle.close()
      };
    }

    if (decodeQueue.length >= 8) {
      throw Object.assign(new Error('Decode capacity exceeded'), { code: 'REPORT_GENERATION_BUSY', status: 503 });
    }

    const jobId = `job-${Date.now()}-${crypto.randomBytes(8).toString('hex')}`;
    let resolveJob, rejectJob;
    const manifestPromise = new Promise((res, rej) => {
      resolveJob = res;
      rejectJob = rej;
    });

    const jobState = {
      jobId,
      command: 'decode',
      payload: {
        scope, revision,
        capabilities: {
          ...capabilities,
          env: buildSanitizedEnv(capabilities.env || {})
        }
      },
      lastSeq: 0,
      activeLeases: 1,
      wireHandles: new Set(),
      receivedManifest: null,
      receivedError: null,
      childExited: false,
      settleSuccess: (manifest) => resolveJob(manifest),
      settleError: (err) => {
        jobState.activeLeases = 0;
        if (typeof jobState.checkAndCleanupSpool === 'function') jobState.checkAndCleanupSpool();
        rejectJob(err);
      }
    };

    enqueueDecodeTask(jobState);

    const sharedJob = {
      jobState,
      manifestPromise
    };
    inFlightDecodes.set(decodeKey, sharedJob);

    try {
      const manifest = await manifestPromise;
      if (manifest.status === 'absent') {
        jobState.activeLeases = 0;
        jobState.checkAndCleanupSpool();
        return {
          contract_version: 'keeper-report-latest-v1',
          scope: { id: scope.id, kind: scope.kind },
          status: 'absent',
          saved_at: null,
          report: null
        };
      }

      const wireHandle = await openPreparedWire({
        spoolDir: jobState.jobDir,
        manifest,
        expect: { scopeId: scope.id },
        onClose: async () => {
          jobState.wireHandles.delete(wireHandle);
          jobState.activeLeases--;
          jobState.checkAndCleanupSpool();
        },
        fs,
        path
      });
      jobState.wireHandles.add(wireHandle);

      return {
        manifest,
        spoolDir: jobState.jobDir,
        wireHandle,
        releaseLease: () => wireHandle.close()
      };
    } catch (err) {
      jobState.activeLeases = Math.max(0, jobState.activeLeases - 1);
      if (typeof jobState.checkAndCleanupSpool === 'function') jobState.checkAndCleanupSpool();
      throw err;
    } finally {
      inFlightDecodes.delete(decodeKey);
    }
  }

  async function projectLatestReport({ scope, revision, includeNotes = false, model, signal }) {
    if (!scope || !scope.id) throw Object.assign(new Error('Explicit report scope is required'), { code: 'REPORT_SCOPE_REQUIRED' });
    if (isStopping) throw Object.assign(new Error('Report supervisor is stopping'), { code: 'REPORT_RESTORE_BLOCKED' });
    if (decodeQueue.length >= 8) throw Object.assign(new Error('Decode capacity exceeded'), { code: 'REPORT_GENERATION_BUSY', status: 503 });

    const jobId = `job-${Date.now()}-${crypto.randomBytes(8).toString('hex')}`;
    let resolveJob;
    let rejectJob;
    const completionPromise = new Promise((resolve, reject) => { resolveJob = resolve; rejectJob = reject; });
    const jobState = {
      jobId,
      command: 'project-latest',
      retainDecodePermitUntilConsumed: true,
      payload: {
        scope,
        ...(revision ? { revision } : {}),
        includeNotes,
        model,
        capabilities: { ...capabilities, env: buildSanitizedEnv(capabilities.env || {}) }
      },
      lastSeq: 0,
      activeLeases: 1,
      wireHandles: new Set(),
      receivedManifest: null,
      receivedError: null,
      childExited: false,
      parentDescriptorOwner: createCompactProjectionDescriptorOwner(),
      parentReadCleanupPending: false,
      shutdownCleanupAttempted: false,
      settleSuccess: resolveJob,
      settleError: error => {
        jobState.activeLeases = 0;
        if (typeof jobState.checkAndCleanupSpool === 'function') jobState.checkAndCleanupSpool();
        rejectJob(error);
      }
    };
    enqueueDecodeTask(jobState, signal);

    const run = async () => {
      try {
        const manifest = await completionPromise;
        if (signal?.aborted) throw Object.assign(new Error('Report projection was cancelled.'), { code: 'REPORT_GENERATION_FAILED' });
        if (manifest.status === 'absent') {
          return { status: 'absent', scope: { id: scope.id, kind: scope.kind }, saved_at: null };
        }
        const projection = await readVerifiedCompactProjection({
          fs, path, spoolDir: jobState.jobDir, manifest, expect: { scopeId: scope.id, ...(revision ? { reportId: revision } : {}) },
          expectedSpoolIdentity: { dev: jobState.spoolDev, ino: jobState.spoolIno },
          descriptorOwner: jobState.parentDescriptorOwner
        });
        if (signal?.aborted) throw Object.assign(new Error('Report projection was cancelled.'), { code: 'REPORT_GENERATION_FAILED' });
        return {
          status: 'saved', scope: { id: scope.id, kind: scope.kind }, saved_at: manifest.savedAt,
          report_id: manifest.reportId, projection
        };
      } catch (error) {
        if (jobState.parentDescriptorOwner.hasOpenDescriptors()) {
          jobState.parentReadCleanupPending = true;
          jobState.parentReadError = error;
        } else {
          jobState.activeLeases = 0;
          if (typeof jobState.checkAndCleanupSpool === 'function') jobState.checkAndCleanupSpool();
        }
        throw error;
      } finally {
        releaseAbortListener(jobState);
        if (!jobState.parentDescriptorOwner.hasOpenDescriptors()) {
          jobState.parentReadCleanupPending = false;
          if (jobState.activeLeases > 0) jobState.activeLeases--;
          if (typeof jobState.checkAndCleanupSpool === 'function') jobState.checkAndCleanupSpool();
          releaseDecodePermit(jobState);
        } else {
          jobState.parentReadCleanupPending = true;
        }
      }
    };
    const operation = runtimeLifecycle && typeof runtimeLifecycle.run === 'function'
      ? runtimeLifecycle.run('report-decode', run)
      : run();
    activeProjectionReads.add(operation);
    operation.then(() => activeProjectionReads.delete(operation), () => activeProjectionReads.delete(operation));
    return operation;
  }

  async function inspectLatestMetadata({ scope }) {
    if (!scope || !scope.id) {
      throw Object.assign(new Error('Explicit report scope is required'), { code: 'REPORT_SCOPE_REQUIRED' });
    }
    if (isStopping) {
      throw Object.assign(new Error('Report supervisor is stopping'), { code: 'REPORT_RESTORE_BLOCKED' });
    }

    if (inFlightMetadata.has(scope.id)) {
      return inFlightMetadata.get(scope.id);
    }
    if (decodeQueue.length >= 8) {
      throw Object.assign(new Error('Decode capacity exceeded'), { code: 'REPORT_GENERATION_BUSY', status: 503 });
    }

    const jobId = `job-${Date.now()}-${crypto.randomBytes(8).toString('hex')}`;
    let resolveJob, rejectJob;
    const metadataPromise = new Promise((res, rej) => {
      resolveJob = res;
      rejectJob = rej;
    });

    const jobState = {
      jobId,
      command: 'inspect-metadata',
      payload: {
        scope,
        capabilities: {
          ...capabilities,
          env: buildSanitizedEnv(capabilities.env || {})
        }
      },
      lastSeq: 0,
      activeLeases: 0,
      wireHandles: new Set(),
      receivedManifest: null,
      receivedError: null,
      childExited: false,
      settleSuccess: (meta) => resolveJob(meta),
      settleError: (err) => rejectJob(err)
    };

    decodeQueue.push(jobState);
    pumpDecodeQueue();

    inFlightMetadata.set(scope.id, metadataPromise);
    try {
      const meta = await metadataPromise;
      return {
        scopeId: scope.id,
        reportId: meta.reportId,
        status: meta.status,
        savedAt: meta.savedAt
      };
    } finally {
      inFlightMetadata.delete(scope.id);
    }
  }

  async function buildReport({ tPaths, query, onProgress, context = false }) {
    const scope = {
      id: tPaths.terrarium.id,
      name: tPaths.terrarium.name,
      kind: isReferenceZone(tPaths.terrarium) ? 'reference' : 'enclosure'
    };
    const reportId = query?.reportId || query?.report_id || `rep-build-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    return generateLatestReport({ scope, reportId, query, onProgress, command: context ? 'context' : 'build' });
  }

  async function stop() {
    isStopping = true;
    notifyCapacityChange();
    for (const task of decodeQueue) {
      clearQueuedDeadline(task);
      releaseAbortListener(task);
      task.settleError(Object.assign(new Error('Report supervisor stopped'), { code: 'REPORT_RESTORE_BLOCKED' }));
    }
    decodeQueue.length = 0;

    const terminations = [];
    for (const job of activeJobs.values()) {
      for (const wire of job.wireHandles) terminations.push(wire.close());
      terminations.push(new Promise((resolve) => {
        terminateChildWithGrace(job.child, () => {
          job.checkAndCleanupSpool();
          resolve();
        });
      }));
    }
    await Promise.allSettled([...terminations, ...activeProjectionReads]);

    const cleanupFailures = [];
    for (const job of [...activeJobs.values()]) {
      const owner = job.parentDescriptorOwner;
      if (!job.parentReadCleanupPending) continue;
      if (owner?.hasOpenDescriptors() && job.shutdownCleanupAttempted) {
        cleanupFailures.push(Object.assign(new Error('Projection descriptor cleanup remains unconfirmed.'), { code: 'REPORT_STREAM_FAILED' }));
        continue;
      }
      if (owner?.hasOpenDescriptors()) {
        job.shutdownCleanupAttempted = true;
        const closeErrors = await owner.closeAllOnce();
        if (owner.hasOpenDescriptors()) {
          cleanupFailures.push(closeErrors[0] || Object.assign(new Error('Projection descriptor cleanup remains unconfirmed.'), { code: 'REPORT_STREAM_FAILED' }));
          continue;
        }
      }
      job.parentReadCleanupPending = false;
      if (job.activeLeases > 0) job.activeLeases--;
      job.checkAndCleanupSpool?.();
      releaseDecodePermit(job);
    }
    if (cleanupFailures.length) {
      throw Object.assign(new Error('Report projection descriptor cleanup is unconfirmed.'), {
        code: 'REPORT_STREAM_FAILED', cause: cleanupFailures[0]
      });
    }
  }

  if (runtimeLifecycle) {
    runtimeLifecycle.registerProducer('report-executor-supervisor', stop);
    runtimeLifecycle.registerCancellation('report-executor-supervisor', () => {
        for (const job of activeJobs.values()) {
          terminateChildWithGrace(job.child);
        }
    });
    runtimeLifecycle.registerResource('report-executor-supervisor', stop);
  }

  return {
    generateLatestReport,
    reapWeeklySpools: weeklySpool.sweep,
    decodeLatestReport,
    projectLatestReport,
    inspectLatestMetadata,
    buildReport,
    stop,
    _activeJobs: activeJobs,
    _scopeGenerationLocks: scopeGenerationLocks
  };
}

module.exports = {
  createReportSupervisor,
  buildSanitizedEnv
};
