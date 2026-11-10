'use strict';

const fsDefault = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');

const TRACKED_PHASES = new Set([
  'source-cut-acquired', 'validating-source-roots', 'creating-private-authority-snapshot',
  'staging-selective-dataset', 'scanning', 'hashing', 'materializing-app-dataset',
  'staging-resident-profiles', 'staging-keeper-continuity', 'staging-raw-media',
  'lease-released-storage-begin', 'backup-app', 'backup-media', 'verify-repos',
  'inspect-preflight', 'readback-verification', 'capture-complete'
]);

const SOURCE_SNAPSHOT_ROLES = new Set(['authority-read-snapshot', 'logical-authority-export-snapshot']);

function fixedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

function byteLength(value, encoding = 'utf8') {
  if (Buffer.isBuffer(value)) return value.length;
  if (typeof value === 'string') return Buffer.byteLength(value, encoding);
  if (ArrayBuffer.isView(value)) return value.byteLength;
  if (value instanceof ArrayBuffer) return value.byteLength;
  return 0;
}

function normalizedRoot(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value)) throw fixedError('C20_FA_MEASUREMENT_SCOPE_INVALID');
  return path.resolve(value);
}

function contains(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function createLogicalIoMeter({ fsImpl = fsDefault, sourceRoots, scratchRoot } = {}) {
  if (!Array.isArray(sourceRoots) || sourceRoots.length !== 4) throw fixedError('C20_FA_MEASUREMENT_SCOPE_INVALID');
  const roots = sourceRoots.map(normalizedRoot);
  const scratch = normalizedRoot(scratchRoot);
  const fdScopes = new Map();
  const originals = new Map();
  const counts = { sourceReadBytes: 0, scratchReadBytes: 0, sourceWriteBytes: 0, scratchWriteBytes: 0 };
  const kinds = { syncReads: 0, syncWrites: 0, readStreams: 0, writeStreams: 0 };
  let scopedReadOperations = 0;
  let scopedWriteOperations = 0;
  let installed = false;
  let coverageComplete = true;
  let sampler = null;
  let scratchSamples = 0;
  let scratchPeakBytes = null;
  let scratchSampleFailure = false;
  const privateSnapshots = new Map();

  function scopeFor(target, fd = undefined) {
    if (typeof target === 'number') return fdScopes.get(target) || null;
    let candidate = target;
    if (Buffer.isBuffer(candidate)) candidate = candidate.toString();
    if (candidate instanceof URL) candidate = candidate.pathname;
    if (typeof candidate !== 'string' || !candidate) return fd === undefined ? null : fdScopes.get(fd) || null;
    const resolved = path.resolve(candidate);
    if (roots.some(root => contains(root, resolved))) return 'source';
    if (contains(scratch, resolved)) return 'scratch';
    return null;
  }

  function countRead(scope, bytes, stream = false) {
    if (!scope || !Number.isSafeInteger(bytes) || bytes < 0) return;
    counts[scope === 'source' ? 'sourceReadBytes' : 'scratchReadBytes'] += bytes;
    if (stream) kinds.readStreams++;
    else kinds.syncReads++;
  }

  function countWrite(scope, bytes, stream = false) {
    if (!scope || !Number.isSafeInteger(bytes) || bytes < 0) return;
    counts[scope === 'source' ? 'sourceWriteBytes' : 'scratchWriteBytes'] += bytes;
    if (stream) kinds.writeStreams++;
    else kinds.syncWrites++;
  }

  function streamScope(streamPath, options) {
    const fd = typeof options?.fd === 'number' ? options.fd : typeof streamPath === 'number' ? streamPath : undefined;
    return scopeFor(streamPath, fd);
  }

  function wrapReadStream(original, args) {
    const stream = Reflect.apply(original, fsImpl, args);
    const scope = streamScope(args[0], args[1]);
    if (!scope) return stream;
    if (typeof stream.push !== 'function') {
      coverageComplete = false;
      return stream;
    }
    const push = stream.push;
    stream.push = function countedPush(chunk, ...rest) {
      if (chunk !== null && chunk !== undefined) countRead(scope, byteLength(chunk), true);
      return Reflect.apply(push, this, [chunk, ...rest]);
    };
    return stream;
  }

  function wrapWriteStream(original, args) {
    const stream = Reflect.apply(original, fsImpl, args);
    const scope = streamScope(args[0], args[1]);
    if (!scope) return stream;
    for (const method of ['_write', '_writev']) {
      if (typeof stream[method] !== 'function') {
        if (method === '_write') coverageComplete = false;
        continue;
      }
      const write = stream[method];
      stream[method] = function countedWrite(value, encoding, callback) {
        const bytes = method === '_writev'
          ? value.reduce((sum, item) => sum + byteLength(item.chunk, item.encoding), 0)
          : byteLength(value, encoding);
        countWrite(scope, bytes, true);
        return Reflect.apply(write, this, [value, encoding, callback]);
      };
    }
    return stream;
  }

  function patch(name, factory) {
    const original = fsImpl[name];
    if (typeof original !== 'function') {
      coverageComplete = false;
      return;
    }
    originals.set(name, original);
    fsImpl[name] = factory(original);
    if (fsImpl[name] === original) coverageComplete = false;
  }

  function install() {
    if (installed) throw fixedError('C20_FA_MEASUREMENT_SCOPE_ACTIVE');
    installed = true;
    // This child worker is serial and dedicated; each patched Node fs method delegates unchanged,
    // then restores the original method after capture cleanup settles.
    patch('openSync', original => function countedOpenSync(target, ...args) {
      const fd = Reflect.apply(original, fsImpl, [target, ...args]);
      const scope = scopeFor(target);
      if (scope) fdScopes.set(fd, scope);
      return fd;
    });
    patch('closeSync', original => function countedCloseSync(fd, ...args) {
      const result = Reflect.apply(original, fsImpl, [fd, ...args]);
      fdScopes.delete(fd);
      return result;
    });
    patch('readSync', original => function countedReadSync(fd, ...args) {
      const result = Reflect.apply(original, fsImpl, [fd, ...args]);
      const scope = fdScopes.get(fd);
      if (scope) scopedReadOperations++;
      countRead(scope, result);
      return result;
    });
    patch('writeSync', original => function countedWriteSync(fd, ...args) {
      const result = Reflect.apply(original, fsImpl, [fd, ...args]);
      const scope = fdScopes.get(fd);
      if (scope) scopedWriteOperations++;
      countWrite(scope, result);
      return result;
    });
    patch('readFileSync', original => function countedReadFileSync(target, ...args) {
      const operationsBefore = scopedReadOperations;
      const result = Reflect.apply(original, fsImpl, [target, ...args]);
      const length = typeof result === 'string' ? Buffer.byteLength(result, args[0]?.encoding || args[0] || 'utf8') : byteLength(result);
      if (scopedReadOperations === operationsBefore) countRead(scopeFor(target), length);
      return result;
    });
    patch('writeFileSync', original => function countedWriteFileSync(target, data, ...args) {
      const operationsBefore = scopedWriteOperations;
      const result = Reflect.apply(original, fsImpl, [target, data, ...args]);
      const options = args[0];
      const encoding = typeof options === 'string' ? options : options?.encoding || 'utf8';
      if (scopedWriteOperations === operationsBefore) countWrite(scopeFor(target), byteLength(data, encoding));
      return result;
    });
    patch('appendFileSync', original => function countedAppendFileSync(target, data, ...args) {
      const operationsBefore = scopedWriteOperations;
      const result = Reflect.apply(original, fsImpl, [target, data, ...args]);
      const options = args[0];
      const encoding = typeof options === 'string' ? options : options?.encoding || 'utf8';
      if (scopedWriteOperations === operationsBefore) countWrite(scopeFor(target), byteLength(data, encoding));
      return result;
    });
    patch('copyFileSync', original => function countedCopyFileSync(source, destination, ...args) {
      let size = null;
      try { size = Reflect.apply(originalStat, fsImpl, [source]).size; } catch (_) { coverageComplete = false; }
      const result = Reflect.apply(original, fsImpl, [source, destination, ...args]);
      if (Number.isSafeInteger(size) && size >= 0) {
        countRead(scopeFor(source), size);
        countWrite(scopeFor(destination), size);
      }
      return result;
    });
    patch('createReadStream', original => function countedCreateReadStream(...args) {
      return wrapReadStream(original, args);
    });
    patch('createWriteStream', original => function countedCreateWriteStream(...args) {
      return wrapWriteStream(original, args);
    });
    patch('statSync', original => function delegatedStatSync(...args) {
      return Reflect.apply(original, fsImpl, args);
    });
  }

  const originalStat = fsImpl.statSync;

  function restore() {
    if (!installed) return true;
    const entries = Array.from(originals.entries()).reverse();
    let restored = true;
    for (const [name, original] of entries) {
      try { fsImpl[name] = original; } catch (_) { restored = false; }
      if (fsImpl[name] !== original) restored = false;
    }
    originals.clear();
    fdScopes.clear();
    installed = false;
    if (!restored) {
      coverageComplete = false;
      throw fixedError('C20_FA_MEASUREMENT_SCOPE_RESTORE_FAILED');
    }
    return true;
  }

  function scanScratchBytes() {
    let total = 0;
    const stack = [scratch];
    while (stack.length) {
      const directory = stack.pop();
      const entries = fsImpl.readdirSync(directory, { withFileTypes: true });
      for (const entry of entries) {
        const fullPath = path.join(directory, entry.name);
        const stat = fsImpl.lstatSync(fullPath);
        if (stat.isSymbolicLink()) throw fixedError('C20_FA_SCRATCH_SAMPLE_UNSAFE');
        if (stat.isDirectory()) stack.push(fullPath);
        else if (stat.isFile()) {
          if (!Number.isSafeInteger(stat.size) || stat.size < 0 || !Number.isSafeInteger(total + stat.size)) {
            throw fixedError('C20_FA_SCRATCH_SAMPLE_INVALID');
          }
          total += stat.size;
        } else throw fixedError('C20_FA_SCRATCH_SAMPLE_INVALID');
      }
    }
    return total;
  }

  function sampleScratch() {
    try {
      const current = scanScratchBytes();
      scratchPeakBytes = scratchPeakBytes === null ? current : Math.max(scratchPeakBytes, current);
      scratchSamples++;
      return current;
    } catch (_) {
      scratchSampleFailure = true;
      return null;
    }
  }

  function startScratchSampler(intervalMs = 50) {
    if (sampler) throw fixedError('C20_FA_SCRATCH_SAMPLE_ACTIVE');
    if (!Number.isSafeInteger(intervalMs) || intervalMs < 10 || intervalMs > 1000) {
      throw fixedError('C20_FA_SCRATCH_SAMPLE_INTERVAL_INVALID');
    }
    sampleScratch();
    sampler = setInterval(sampleScratch, intervalMs);
    sampler.unref?.();
    return stopScratchSampler;
  }

  function stopScratchSampler() {
    if (sampler) clearInterval(sampler);
    sampler = null;
    sampleScratch();
    return scratchSnapshot();
  }

  function scratchSnapshot() {
    return {
      sampledRegularFileSizeHighwaterBytes: scratchSampleFailure ? null : scratchPeakBytes,
      samples: scratchSamples,
      exact: false,
      method: 'worker event-loop recursive stat sampling; can miss synchronous/transient peaks; excludes physical blocks and page cache'
    };
  }

  function recordPrivateSnapshot(role, filePath, durationMs, elapsedScope) {
    if (!SOURCE_SNAPSHOT_ROLES.has(role) || typeof filePath !== 'string' || !path.isAbsolute(filePath)) {
      throw fixedError('C20_FA_PRIVATE_SNAPSHOT_MEASUREMENT_INVALID');
    }
    if (typeof elapsedScope !== 'string' || !elapsedScope || elapsedScope.includes('/') || elapsedScope.includes('\\')) {
      throw fixedError('C20_FA_PRIVATE_SNAPSHOT_MEASUREMENT_INVALID');
    }
    const stat = fsImpl.lstatSync(filePath);
    const realPath = fsImpl.realpathSync(filePath);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1 || realPath !== filePath ||
        !contains(scratch, realPath) || !Number.isSafeInteger(stat.size) || stat.size < 1 ||
        !Number.isFinite(durationMs) || durationMs < 0 || privateSnapshots.has(role)) {
      throw fixedError('C20_FA_PRIVATE_SNAPSHOT_MEASUREMENT_INVALID');
    }
    privateSnapshots.set(role, { bytes: stat.size, elapsedMs: roundMs(durationMs), elapsedScope });
  }

  function privateSnapshotSummary() {
    const complete = SOURCE_SNAPSHOT_ROLES.size === privateSnapshots.size &&
      Array.from(SOURCE_SNAPSHOT_ROLES).every(role => privateSnapshots.has(role));
    if (!complete) return { complete: false, copies: Array.from(privateSnapshots.entries()).map(([role, entry]) => ({ role, ...entry })), totalBytes: null };
    const copies = Array.from(SOURCE_SNAPSHOT_ROLES).map(role => ({ role, ...privateSnapshots.get(role) }));
    return { complete: true, copies, totalBytes: copies.reduce((sum, entry) => sum + entry.bytes, 0) };
  }

  function snapshot() {
    return {
      logicalFileContentReads: { sourceBytes: counts.sourceReadBytes, ownedScratchBytes: counts.scratchReadBytes },
      logicalFileContentWrites: { sourceBytes: counts.sourceWriteBytes, ownedScratchBytes: counts.scratchWriteBytes },
      observedApiCalls: { synchronousReads: kinds.syncReads, synchronousWrites: kinds.syncWrites,
        readStreamChunks: kinds.readStreams, writeStreamChunks: kinds.writeStreams },
      apiCoverage: { synchronousFileApis: coverageComplete, nodeReadWriteStreams: coverageComplete,
        fsPromises: false, nativeSqliteIo: false, childProcessIo: false },
      physicalIoBytes: null,
      syscallCount: null,
      scratchHighwater: scratchSnapshot(),
      privateSqliteSnapshots: privateSnapshotSummary(),
      complete: installed === false && coverageComplete && !scratchSampleFailure,
      completeForWholeCaptureProcessing: false,
      scope: 'scoped JavaScript filesystem content calls under source N/R/T/A and owned scratch; exclusions are explicitly listed in apiCoverage'
    };
  }

  return Object.freeze({ install, restore, startScratchSampler, stopScratchSampler,
    sampleScratch, recordPrivateSnapshot, privateSnapshotSummary, snapshot });
}

function roundMs(value) {
  return Math.round(value * 1000) / 1000;
}

function createReservationMeter(realReserve) {
  if (typeof realReserve !== 'function') throw fixedError('C20_FA_RESERVATION_PORT_INVALID');
  let requestedBytes = 0;
  let currentBytes = 0;
  let peakBytes = 0;
  let calls = 0;
  let successfulCalls = 0;
  let rejectedBytes = 0;
  let complete = true;

  function reserve(bytes) {
    if (!Number.isSafeInteger(bytes) || bytes < 0) {
      complete = false;
      throw fixedError('C20_FA_RESERVATION_MEASUREMENT_INVALID');
    }
    calls++;
    requestedBytes += bytes;
    let release;
    try { release = realReserve(bytes); }
    catch (error) { rejectedBytes += bytes; throw error; }
    if (typeof release !== 'function') {
      complete = false;
      throw fixedError('C20_FA_RESERVATION_PORT_INVALID');
    }
    currentBytes += bytes;
    successfulCalls++;
    peakBytes = Math.max(peakBytes, currentBytes);
    let released = false;
    return () => {
      if (released) return;
      release();
      currentBytes -= bytes;
      released = true;
    };
  }

  function reset() {
    currentBytes = 0;
  }

  function snapshot({ requireNoOutstanding = false } = {}) {
    return {
      logicalReservationPeakBytes: successfulCalls > 0 ? peakBytes : null,
      cumulativeLogicalReservationRequestsBytes: calls > 0 ? requestedBytes : null,
      rejectedLogicalReservationBytes: rejectedBytes,
      outstandingAtStageReturnLogicalReservationBytes: currentBytes,
      reservationCalls: calls,
      scope: 'delegated reserveTempBytes accounting; logical reservations only, not filesystem allocation or physical scratch',
      complete: complete && (!requireNoOutstanding || currentBytes === 0)
    };
  }

  return Object.freeze({ reserve, reset, snapshot });
}

function createCaptureTimingMeter() {
  const phases = new Map();
  let lastPhase = null;
  let sourceCutStartedAt = null;
  let sourceStageElapsedMs = null;
  let cutCallbackElapsedMs = null;
  let cutPortElapsedMs = null;
  let cutEntered = false;
  let cutReleased = false;
  let captureStartedAt = null;
  let captureElapsedMs = null;
  let storageReleasedAt = null;
  let captureFinishedAt = null;
  let launchFenceCode = null;
  let selectiveStageStartedAt = null;
  let selectiveStageElapsedMs = null;

  function addPhase(phase, elapsed) {
    if (!Number.isFinite(elapsed) || elapsed < 0) return;
    phases.set(phase, (phases.get(phase) || 0) + elapsed);
  }

  function progress(event) {
    const now = performance.now();
    if (lastPhase) addPhase(lastPhase.phase, now - lastPhase.at);
    const phase = typeof event?.phase === 'string' && TRACKED_PHASES.has(event.phase) ? event.phase : null;
    lastPhase = phase ? { phase, at: now } : null;
    if (phase === 'source-cut-acquired') sourceCutStartedAt = now;
    if (phase === 'staging-selective-dataset') selectiveStageStartedAt = now;
    if (phase === 'materializing-app-dataset' && selectiveStageStartedAt !== null) {
      selectiveStageElapsedMs = roundMs(now - selectiveStageStartedAt);
    }
    if (phase === 'lease-released-storage-begin') {
      storageReleasedAt = now;
      if (sourceCutStartedAt !== null) sourceStageElapsedMs = roundMs(now - sourceCutStartedAt);
    }
    if (phase === 'capture-complete') captureFinishedAt = now;
  }

  function startCapture() { captureStartedAt = performance.now(); }

  function finishCapture() {
    const now = performance.now();
    if (lastPhase) addPhase(lastPhase.phase, now - lastPhase.at);
    lastPhase = null;
    if (captureStartedAt !== null) captureElapsedMs = roundMs(now - captureStartedAt);
    return now;
  }

  function wrapSourceCut(realCut, { attemptLaunch = null } = {}) {
    if (typeof realCut !== 'function') throw fixedError('C20_FA_SOURCE_CUT_PORT_INVALID');
    return function measuredSourceCut(options, operation) {
      const started = performance.now();
      return Promise.resolve(realCut(options, async context => {
        cutEntered = true;
        const callbackStarted = performance.now();
        try {
          if (typeof attemptLaunch === 'function') launchFenceCode = await attemptLaunch();
          return await operation(context);
        } finally { cutCallbackElapsedMs = roundMs(performance.now() - callbackStarted); }
      })).finally(() => {
        cutPortElapsedMs = roundMs(performance.now() - started);
        cutReleased = true;
      });
    };
  }

  function markCutEntered() { cutEntered = true; }

  function snapshot() {
    const pick = phase => phases.has(phase) ? roundMs(phases.get(phase)) : null;
    return {
      captureWallMs: captureElapsedMs,
      coherentSourceCutPortWallMs: cutPortElapsedMs,
      exclusiveCutCallbackMs: cutCallbackElapsedMs,
      sourceCutAndStagingPhaseMs: sourceStageElapsedMs,
      postCutRepositoryWorkMs: storageReleasedAt !== null && captureFinishedAt !== null
        ? roundMs(captureFinishedAt - storageReleasedAt) : null,
      phaseElapsedMs: {
        privateAuthoritySnapshotSetup: pick('creating-private-authority-snapshot'),
        selectiveAndLogicalAuthorityStaging: selectiveStageElapsedMs,
        applicationMaterialization: pick('materializing-app-dataset'),
        residentProfiles: pick('staging-resident-profiles'),
        keeperContinuity: pick('staging-keeper-continuity'),
        rawMedia: pick('staging-raw-media'),
        applicationRepositoryBackup: pick('backup-app'),
        mediaRepositoryBackup: pick('backup-media'),
        structuralRepositoryVerification: pick('verify-repos'),
        nativeSnapshotInspection: pick('inspect-preflight'),
        independentNativeReadback: pick('readback-verification')
      },
      sourceCutEntered: cutEntered,
      sourceCutCallSettled: cutReleased,
      launchFenceCode,
      scope: 'selective staging spans progress subphases; source-cut timing includes acquisition/release and the separately reported test-only verifier overlay'
    };
  }

  return Object.freeze({ progress, startCapture, finishCapture, wrapSourceCut, markCutEntered, snapshot });
}

function decisiveTimingObserved(timing) {
  if (!timing?.phaseElapsedMs) return false;
  const required = [timing.captureWallMs, timing.coherentSourceCutPortWallMs,
    timing.exclusiveCutCallbackMs, timing.sourceCutAndStagingPhaseMs,
    timing.postCutRepositoryWorkMs, timing.phaseElapsedMs.privateAuthoritySnapshotSetup,
    timing.phaseElapsedMs.selectiveAndLogicalAuthorityStaging,
    timing.phaseElapsedMs.structuralRepositoryVerification,
    timing.phaseElapsedMs.nativeSnapshotInspection,
    timing.phaseElapsedMs.independentNativeReadback];
  return timing.sourceCutEntered === true && timing.sourceCutCallSettled === true &&
    required.every(value => Number.isFinite(value) && value >= 0);
}

module.exports = Object.freeze({ TRACKED_PHASES, createLogicalIoMeter, createReservationMeter,
  createCaptureTimingMeter, decisiveTimingObserved, byteLength, roundMs });
