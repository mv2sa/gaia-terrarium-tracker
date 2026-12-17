'use strict';

const {
  MAX_FRAMES,
  ABSOLUTE_TIMEOUT_MS,
  STALL_TIMEOUT_MS,
  MIN_RETAINED_AREA,
  RETAINED_AREA_TOLERANCE,
  MAX_RECORD_BYTES,
  MAX_OUTPUT_BYTES,
  MAX_STDERR_BYTES,
  computeRetainedArea,
  mapPublicReason,
  createIsolationError,
  createSpaceError
} = require('./timelapse-stabilization-protocol');

const {
  verifyAndPinStagedSource,
  createEncodingPhotosVerifier,
  closePinnedFds
} = require('./timelapse-stabilization-files');

const { runStabilizationJob } = require('./timelapse-stabilization-job');
const { sanitizeStorageDiagnostic, createStorageError } = require('./timelapse-storage-budget');

function createSourceVerifier(stagedLease, verifiedFrames, { fs, path, currentUid, dirIdentity }) {
  return createEncodingPhotosVerifier(
    stagedLease.photos,
    stagedLease.directory,
    verifiedFrames,
    { fs, path, currentUid, isPng: false, expectedDirIdentity: dirIdentity }
  );
}

function buildBypassResult(stagedLease, verifiedFrames, reason, deps, { emptyEncoding = false } = {}) {
  return {
    encodingPhotos: emptyEncoding ? [] : stagedLease.photos,
    stabilization: {
      status: 'bypassed',
      reason,
      alignedFrames: 0,
      retainedArea: 1.0
    },
    verifyEncodingPhotos: emptyEncoding
      ? async () => {}
      : createSourceVerifier(stagedLease, verifiedFrames, deps)
  };
}

function buildAlignedResult({ state, stagedLease, verifiedFrames, dirIdentity, fs, path, currentUid }) {
  return {
    encodingPhotos: state.outputs.map(o => o.path),
    stabilization: {
      status: 'aligned',
      reason: null,
      alignedFrames: state.completeReceived.alignedFrames,
      retainedArea: state.retainedArea
    },
    verifyEncodingPhotos: async () => {
      const sourceVerifier = createSourceVerifier(stagedLease, verifiedFrames, { fs, path, currentUid, dirIdentity });
      await sourceVerifier();

      const derivedVerifier = createEncodingPhotosVerifier(
        state.outputs.map(o => o.path),
        state.derivedLease.directory,
        state.outputs,
        { fs, path, currentUid, isPng: true, expectedDirIdentity: state.derivedDirIdentity }
      );
      await derivedVerifier();
    }
  };
}

function cleanupDerived(lease) {
  if (lease) {
    try { lease.cleanup(); } catch (_) {}
  }
}

function cleanupDerivedOrThrow(lease) {
  if (lease) {
    try {
      lease.cleanup();
    } catch (_err) {
      throw Object.assign(createSpaceError('Timelapse derived scratch cleanup failed.'), {
        storage: sanitizeStorageDiagnostic(_err.storage) ||
          createStorageError({ target: 'scratch', stage: 'cleanup', reason: 'cleanup_pending' }).storage
      });
    }
  }
}

// The worker's self-reported area is never trusted: derive the real crop from the accepted output
// rasters and the admitted source, reject a short crop or a claim that disagrees with the raster.
function verifyRetainedArea(state) {
  try {
    const area = computeRetainedArea(
      state.outputs.map(o => ({ width: o.width, height: o.height })),
      state.admittedDims
    );
    if (area < MIN_RETAINED_AREA) {
      state.unsafeError = createIsolationError('Retained area below minimum.');
    } else if (Math.abs(area - state.completeReceived.retainedArea) > RETAINED_AREA_TOLERANCE) {
      state.unsafeError = createIsolationError('Worker retained area mismatch.');
    } else {
      state.retainedArea = area;
    }
  } catch (areaErr) {
    state.unsafeError = createIsolationError(areaErr.message);
  }
}

function finalizeStabilization({ state, stagedLease, verifiedFrames, dirIdentity, signal, fs, path, currentUid }) {
  if (signal?.aborted) {
    cleanupDerived(state.derivedLease);
    throw new Error('Timelapse stabilization aborted.');
  }

  if (
    !state.unsafeError &&
    state.completeReceived &&
    state.completeReceived.status === 'aligned' &&
    state.completeReceived.alignedFrames > 0 &&
    !state.fallbackReason
  ) {
    verifyRetainedArea(state);
  }

  if (state.unsafeError) {
    cleanupDerived(state.derivedLease);
    throw state.unsafeError;
  }

  const deps = { fs, path, currentUid, dirIdentity };

  if (state.completeReceived && state.completeReceived.status === 'aligned' && !state.fallbackReason) {
    if (state.completeReceived.alignedFrames === 0) {
      cleanupDerivedOrThrow(state.derivedLease);
      return {
        encodingPhotos: stagedLease.photos,
        stabilization: {
          status: 'aligned',
          reason: null,
          alignedFrames: 0,
          retainedArea: 1.0
        },
        verifyEncodingPhotos: createSourceVerifier(stagedLease, verifiedFrames, deps)
      };
    }

    return buildAlignedResult({ state, stagedLease, verifiedFrames, dirIdentity, fs, path, currentUid });
  }

  if (state.completeReceived && state.completeReceived.status === 'bypassed') {
    state.fallbackReason = state.fallbackReason || state.completeReceived.reason;
  } else if (state.grantDenied && !state.completeReceived) {
    state.fallbackReason = state.fallbackReason || 'budget_exceeded';
  } else {
    state.fallbackReason = state.fallbackReason || 'worker_failed';
  }

  cleanupDerivedOrThrow(state.derivedLease);

  return buildBypassResult(stagedLease, verifiedFrames, mapPublicReason(state.fallbackReason), deps);
}

async function executeStabilization({
  stagedLease,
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
  if (signal?.aborted) {
    throw new Error('Timelapse stabilization aborted.');
  }

  if (!Array.isArray(stagedLease?.photos) || stagedLease.photos.length === 0) {
    return buildBypassResult(stagedLease, [], 'unsupported_frames', { fs, path, currentUid }, { emptyEncoding: true });
  }

  const { pinnedFds, verifiedFrames, dirIdentity } = await verifyAndPinStagedSource(stagedLease, { fs, path, currentUid });

  try {
    if (verifiedFrames.length > MAX_FRAMES) {
      return buildBypassResult(stagedLease, verifiedFrames, 'unsupported_frames', { fs, path, currentUid, dirIdentity });
    }

    const { state, workerUnavailable } = await runStabilizationJob({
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
    });

    if (workerUnavailable) {
      return buildBypassResult(stagedLease, verifiedFrames, 'worker_unavailable', { fs, path, currentUid, dirIdentity });
    }

    return finalizeStabilization({ state, stagedLease, verifiedFrames, dirIdentity, signal, fs, path, currentUid });
  } finally {
    closePinnedFds(pinnedFds, fs);
  }
}

function createTimelapseStabilizationRunner({
  fs = require('fs'),
  path = require('path'),
  spawn = require('child_process').spawn,
  rootDir = process.cwd(),
  setTimeout: schedule = setTimeout,
  clearTimeout: cancel = clearTimeout,
  runtimeLifecycle,
  currentUid = (typeof process.getuid === 'function' ? process.getuid() : null),
  absoluteTimeoutMs = ABSOLUTE_TIMEOUT_MS,
  stallTimeoutMs = STALL_TIMEOUT_MS,
  maxRecordBytes = MAX_RECORD_BYTES,
  maxStdoutBytes = MAX_OUTPUT_BYTES,
  maxStderrBytes = MAX_STDERR_BYTES
} = {}) {
  let active = false;
  const activeControllers = new Set();

  runtimeLifecycle?.registerCancellation('timelapse-stabilization', () => {
    for (const controller of activeControllers) {
      controller.abort();
    }
  });

  async function stabilizeStagedFrames(stagedLease, { signal, onProgress } = {}) {
    if (signal?.aborted) {
      throw new Error('Timelapse stabilization aborted.');
    }

    if (active) {
      const { verifiedFrames, pinnedFds, dirIdentity } = await verifyAndPinStagedSource(stagedLease, { fs, path, currentUid });
      closePinnedFds(pinnedFds, fs);
      return {
        encodingPhotos: stagedLease.photos,
        stabilization: {
          status: 'bypassed',
          reason: 'runner_busy',
          alignedFrames: 0,
          retainedArea: 1.0
        },
        verifyEncodingPhotos: createSourceVerifier(stagedLease, verifiedFrames, { fs, path, currentUid, dirIdentity })
      };
    }

    active = true;
    const internalAbort = new AbortController();
    activeControllers.add(internalAbort);

    const onCallerAbort = () => internalAbort.abort();
    signal?.addEventListener('abort', onCallerAbort, { once: true });

    try {
      return await executeStabilization({
        stagedLease,
        signal: internalAbort.signal,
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
      });
    } finally {
      active = false;
      activeControllers.delete(internalAbort);
      signal?.removeEventListener('abort', onCallerAbort);
    }
  }

  return { stabilizeStagedFrames };
}

module.exports = {
  createTimelapseStabilizationRunner,
  verifyAndPinStagedSource,
  createEncodingPhotosVerifier,
  executeStabilization
};
