'use strict';

const { StringDecoder } = require('string_decoder');
const {
  MAX_FRAMES,
  MAX_PIXELS,
  UNSAFE_ERROR_CODES,
  getSafeUnsafeMessage,
  computeWorstPngBytes,
  createIsolationError,
  validateAdmission,
  validateProgress,
  validateOutput,
  validateComplete
} = require('./timelapse-stabilization-protocol');

const {
  openVerifiedDirectory,
  openFileInPinnedDirectory,
  verifyDirectoryLstatIdentity,
  validateOutputFile,
  hashAndVerifyOutput
} = require('./timelapse-stabilization-files');

// One explicit job-state closure holds every mutable protocol field and the ordered message
// handlers. Handlers only ever mutate this state or call the shared terminal transitions, so the
// state machine, callback order, and sticky terminal failure stay identical to the inlined runner.
function createJobState({
  stagedLease,
  verifiedFrames,
  onProgress,
  fs,
  path,
  currentUid,
  schedule,
  cancel,
  stallTimeoutMs,
  notifyComplete
}) {
  const state = {
    child: null,
    closed: false,
    timerStall: null,
    fallbackReason: null,
    unsafeError: null,
    completeReceived: null,
    hasAdmitted: false,
    grantDenied: false,
    hasCompleted: false,
    isTerminal: false,
    admittedDims: null,
    grantByteLimit: 0,
    cumulativeOutputBytes: 0,
    acceptedOutputs: 0,
    firstOutputWidth: 0,
    firstOutputHeight: 0,
    outputs: [],
    derivedLease: null,
    derivedDirFd: null,
    derivedDirIdentity: null,
    retainedArea: 1.0,
    readChain: Promise.resolve()
  };

  function killChild() {
    if (state.child && !state.closed) {
      try { state.child.kill('SIGKILL'); } catch (_) {}
    }
  }

  function failTerminal() {
    state.fallbackReason = state.fallbackReason || 'worker_failed';
    state.isTerminal = true;
    killChild();
  }

  function resetStallTimer() {
    cancel(state.timerStall);
    state.timerStall = schedule(() => {
      state.fallbackReason = state.fallbackReason || 'timed_out';
      state.isTerminal = true;
      killChild();
    }, stallTimeoutMs);
  }

  function sendToChild(message) {
    try {
      state.child.stdin.write(JSON.stringify(message) + '\n');
    } catch (_) {}
  }

  function validateAndPinDerivedDirectory(derivedDirectory) {
    const rel = path.relative(stagedLease.directory, derivedDirectory);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || rel.includes('/../')) {
      throw createIsolationError('Derived directory is outside the staged lease.');
    }
    const dStat = fs.statSync(derivedDirectory);
    if (!dStat.isDirectory() || (dStat.mode & 0o777) !== 0o700) {
      throw createIsolationError('Derived directory permissions unsafe.');
    }
    if (typeof currentUid === 'number' && Number.isSafeInteger(currentUid) && dStat.uid !== currentUid) {
      throw createIsolationError('Derived directory owner mismatch.');
    }
    const { dirFd, dirIdentity } = openVerifiedDirectory(derivedDirectory, {
      fs,
      currentUid,
      expectedIdentity: { dev: dStat.dev, ino: dStat.ino },
      messages: {
        open: 'Derived directory missing or inaccessible.',
        notDir: 'Derived directory permissions unsafe.',
        lstat: 'Derived directory missing or inaccessible.',
        symlink: 'Derived directory symlink or replacement detected.',
        mode: 'Derived directory permissions unsafe.',
        owner: 'Derived directory owner mismatch.'
      }
    });
    state.derivedDirFd = dirFd;
    state.derivedDirIdentity = dirIdentity;
  }

  function handleError(msg) {
    if (UNSAFE_ERROR_CODES.has(msg.code)) {
      state.unsafeError = createIsolationError(getSafeUnsafeMessage(msg.code));
    } else {
      state.fallbackReason = state.fallbackReason || 'worker_failed';
    }
    state.isTerminal = true;
    killChild();
  }

  function handleAdmission(msg) {
    if (state.hasAdmitted || state.grantDenied) {
      failTerminal();
      return;
    }

    if (!validateAdmission(msg, verifiedFrames.length)) {
      failTerminal();
      return;
    }

    state.hasAdmitted = true;
    state.admittedDims = msg.dimensions;
    const worstBytes = computeWorstPngBytes(msg.dimensions);
    state.grantByteLimit = worstBytes;

    let reserveError = null;
    try {
      state.derivedLease = stagedLease.reserveDerivedBytes(worstBytes);
    } catch (err) {
      state.derivedLease = null;
      reserveError = err;
    }

    if (reserveError && reserveError.code === 'TIMELAPSE_STAGING_ISOLATION') {
      state.unsafeError = reserveError;
      state.isTerminal = true;
      killChild();
      return;
    }

    if (!state.derivedLease || typeof state.derivedLease.cleanup !== 'function') {
      state.grantDenied = true;
      sendToChild({ type: 'grant_denied', reason: 'budget_exceeded' });
      return;
    }

    try {
      validateAndPinDerivedDirectory(state.derivedLease.directory);
      sendToChild({
        type: 'grant',
        directory: state.derivedLease.directory,
        byteLimit: worstBytes
      });
      resetStallTimer();
    } catch (dErr) {
      state.unsafeError = dErr;
      state.isTerminal = true;
      killChild();
    }
  }

  function handleProgress(msg) {
    if (state.grantDenied) {
      failTerminal();
      return;
    }
    if (!validateProgress(msg, verifiedFrames.length)) {
      failTerminal();
      return;
    }
    resetStallTimer();
    try {
      onProgress?.({ phase: msg.phase, current: msg.current, total: msg.total });
    } catch (_) {}
  }

  function scheduleOutputVerification({ outputPath, msg, admittedWidth, admittedHeight, grantBytesLeft }) {
    // Open, validate, hash, and close one output descriptor at a time through the pinned
    // derived directory fd so large jobs stay within O(1) open descriptors while remaining
    // anchored against derived-directory symlink replacement between assertSpace() and read.
    state.readChain = state.readChain.then(async () => {
      if (state.unsafeError) return;
      let outFd;
      try {
        verifyDirectoryLstatIdentity(
          state.derivedLease.directory,
          state.derivedDirIdentity,
          fs,
          'Derived directory symlink or replacement detected.'
        );
        outFd = openFileInPinnedDirectory({
          dirFd: state.derivedDirFd,
          directory: state.derivedLease.directory,
          dirIdentity: state.derivedDirIdentity,
          relativeName: msg.relativeName,
          fullPath: outputPath,
          fs,
          missingMessage: 'Output frame missing or inaccessible.',
          symlinkMessage: 'Derived directory symlink or replacement detected.'
        });

        const pre = validateOutputFile({
          outFd,
          expectedSize: msg.size,
          expectedWidth: msg.width,
          expectedHeight: msg.height,
          admittedWidth,
          admittedHeight,
          grantBytesLeft,
          fs,
          currentUid
        });

        await hashAndVerifyOutput({
          outFd,
          expectedHash: msg.sha256,
          statBefore: pre.statBefore,
          fs,
          png: { expectedWidth: msg.width, expectedHeight: msg.height, expectedSize: msg.size }
        });
      } catch (verErr) {
        state.unsafeError = verErr;
        state.isTerminal = true;
        killChild();
      } finally {
        if (outFd !== undefined) {
          try { fs.closeSync(outFd); } catch (_) {}
        }
      }
    });
  }

  function handleOutput(msg) {
    if (state.grantDenied) {
      failTerminal();
      return;
    }
    if (state.acceptedOutputs >= verifiedFrames.length) {
      failTerminal();
      return;
    }
    if (!validateOutput(msg, state.acceptedOutputs)) {
      failTerminal();
      return;
    }

    if (!state.derivedLease) {
      state.unsafeError = createIsolationError('Output received without active grant.');
      state.isTerminal = true;
      killChild();
      return;
    }

    if (state.acceptedOutputs > 0 && (msg.width !== state.firstOutputWidth || msg.height !== state.firstOutputHeight)) {
      state.unsafeError = createIsolationError('Output frame dimensions differ across frames.');
      state.isTerminal = true;
      killChild();
      return;
    }

    try {
      state.derivedLease.assertSpace();
    } catch (spaceErr) {
      if (spaceErr && spaceErr.code === 'TIMELAPSE_STAGING_ISOLATION') {
        state.unsafeError = spaceErr;
      } else {
        state.fallbackReason = state.fallbackReason || 'budget_exceeded';
      }
      state.isTerminal = true;
      killChild();
      return;
    }

    const outputPath = path.join(state.derivedLease.directory, msg.relativeName);
    const admittedWidth = state.admittedDims[msg.index].width;
    const admittedHeight = state.admittedDims[msg.index].height;
    const grantBytesLeft = state.grantByteLimit - state.cumulativeOutputBytes;

    // Structure is accepted synchronously so complete/dimension checks see it; file I/O runs
    // sequentially on readChain and is drained before finalizeStabilization sees state.
    state.cumulativeOutputBytes += msg.size;
    state.outputs.push({
      index: msg.index,
      path: outputPath,
      relativeName: msg.relativeName,
      size: msg.size,
      sha256: msg.sha256,
      width: msg.width,
      height: msg.height
    });
    if (state.acceptedOutputs === 0) {
      state.firstOutputWidth = msg.width;
      state.firstOutputHeight = msg.height;
    }
    state.acceptedOutputs++;
    resetStallTimer();

    scheduleOutputVerification({ outputPath, msg, admittedWidth, admittedHeight, grantBytesLeft });
  }

  function handleComplete(msg) {
    if (!validateComplete(msg)) {
      failTerminal();
      return;
    }

    if (msg.status === 'aligned') {
      if (state.grantDenied) {
        failTerminal();
        return;
      }
      if (msg.alignedFrames === 0) {
        if (state.acceptedOutputs !== 0) {
          failTerminal();
          return;
        }
      } else if (!state.hasAdmitted || msg.alignedFrames !== verifiedFrames.length || state.acceptedOutputs !== verifiedFrames.length) {
        failTerminal();
        return;
      }
    }

    state.hasCompleted = true;
    state.completeReceived = msg;
    notifyComplete();
    resetStallTimer();
  }

  // Protocol records are consumed strictly in order. Every transition is synchronous; only output
  // file I/O is chained on readChain, and it is drained before a result escapes.
  function processMessage(msg) {
    if (!msg || typeof msg !== 'object') {
      failTerminal();
      return;
    }

    if (state.hasCompleted) {
      failTerminal();
      return;
    }

    if (msg.type === 'error') {
      handleError(msg);
      return;
    }
    if (msg.type === 'admission') {
      handleAdmission(msg);
      return;
    }
    if (msg.type === 'progress') {
      handleProgress(msg);
      return;
    }
    if (msg.type === 'output') {
      handleOutput(msg);
      return;
    }
    if (msg.type === 'complete') {
      handleComplete(msg);
      return;
    }

    failTerminal();
  }

  return { state, killChild, failTerminal, resetStallTimer, processMessage };
}

function wireChildEvents(child, { job, schedule, absoluteTimeoutMs, maxStderrBytes, maxStdoutBytes, maxRecordBytes }) {
  const { state } = job;

  child.on('error', () => job.failTerminal());
  child.stdin.on('error', () => job.failTerminal());
  child.stdout.on('error', () => job.failTerminal());
  child.stderr.on('error', () => job.failTerminal());

  let totalStderrBytes = 0;
  child.stderr.on('data', chunk => {
    totalStderrBytes += chunk.length;
    if (totalStderrBytes > maxStderrBytes) {
      job.failTerminal();
    }
  });

  const timerAbsolute = schedule(() => {
    state.fallbackReason = state.fallbackReason || 'timed_out';
    state.isTerminal = true;
    job.killChild();
  }, absoluteTimeoutMs);

  job.resetStallTimer();

  const decoder = new StringDecoder('utf8');
  let stdoutBuffer = '';
  let totalStdoutBytes = 0;

  child.stdout.on('data', chunk => {
    totalStdoutBytes += chunk.length;
    if (totalStdoutBytes > maxStdoutBytes) {
      job.failTerminal();
      return;
    }

    stdoutBuffer += decoder.write(chunk);
    const lines = [];
    let newlineIdx = stdoutBuffer.indexOf('\n');
    while (newlineIdx >= 0) {
      lines.push(stdoutBuffer.slice(0, newlineIdx));
      stdoutBuffer = stdoutBuffer.slice(newlineIdx + 1);
      newlineIdx = stdoutBuffer.indexOf('\n');
    }

    for (const line of lines) {
      if (state.isTerminal || state.fallbackReason || state.unsafeError) {
        break;
      }

      if (Buffer.byteLength(line, 'utf8') > maxRecordBytes) {
        job.failTerminal();
        break;
      }

      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch (_) {
        job.failTerminal();
        break;
      }

      job.processMessage(parsed);
    }
  });

  return timerAbsolute;
}

async function runStabilizationJob({
  stagedLease,
  verifiedFrames,
  signal,
  onProgress,
  fs,
  path,
  spawn,
  rootDir,
  schedule,
  cancel,
  currentUid,
  absoluteTimeoutMs,
  stallTimeoutMs,
  maxRecordBytes,
  maxStdoutBytes,
  maxStderrBytes
}) {
  let resolveTerminated;
  const terminated = new Promise(resolve => {
    resolveTerminated = resolve;
  });
  let resolveComplete;
  const protocolCompletePromise = new Promise(resolve => {
    resolveComplete = resolve;
  });

  const job = createJobState({
    stagedLease,
    verifiedFrames,
    onProgress,
    fs,
    path,
    currentUid,
    schedule,
    cancel,
    stallTimeoutMs,
    notifyComplete: resolveComplete
  });
  const { state } = job;

  const handleAbort = () => job.killChild();
  signal?.addEventListener('abort', handleAbort, { once: true });

  let timerAbsolute = null;
  try {
    let spawnError = null;
    try {
      state.child = spawn('python3', ['-B', '-m', 'vision.timelapse_stabilization_worker'], {
        cwd: rootDir,
        stdio: ['pipe', 'pipe', 'pipe']
      });
    } catch (err) {
      spawnError = err;
    }

    if (spawnError || !state.child || !state.child.stdin) {
      if (state.child) {
        job.killChild();
        state.child.on('close', code => {
          state.closed = true;
          resolveTerminated({ code });
        });
        await terminated;
      }
      return { state, workerUnavailable: true };
    }

    const child = state.child;
    child.on('close', code => {
      state.closed = true;
      resolveTerminated({ code });
    });

    timerAbsolute = wireChildEvents(child, {
      job,
      schedule,
      absoluteTimeoutMs,
      maxStderrBytes,
      maxStdoutBytes,
      maxRecordBytes
    });

    const jobMsg = {
      type: 'job',
      directory: stagedLease.directory,
      frames: verifiedFrames.map(f => ({
        index: f.index,
        relativeName: f.relativeName,
        size: f.size,
        sha256: f.sha256,
        identity: f.identity
      })),
      limits: {
        maxFrames: MAX_FRAMES,
        maxPixels: MAX_PIXELS,
        maxRecordBytes,
        maxOutputBytes: maxStdoutBytes
      }
    };

    try {
      child.stdin.write(JSON.stringify(jobMsg) + '\n');
    } catch (_) {
      job.failTerminal();
    }

    await Promise.race([protocolCompletePromise, terminated]);
    await state.readChain;
    job.killChild();
    await terminated;
    await state.readChain;
  } finally {
    if (state.derivedDirFd !== null) {
      try { fs.closeSync(state.derivedDirFd); } catch (_) {}
      state.derivedDirFd = null;
    }
    cancel(timerAbsolute);
    cancel(state.timerStall);
    signal?.removeEventListener('abort', handleAbort);
  }

  return { state, workerUnavailable: false };
}

module.exports = {
  runStabilizationJob
};
