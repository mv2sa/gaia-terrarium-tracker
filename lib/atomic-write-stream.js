'use strict';

const crypto = require('crypto');
const path = require('path');
const { Readable } = require('stream');
const { finished } = require('stream/promises');

const MAX_FILE_BYTES = 50 * 1024 * 1024;
const CHUNK_BYTES = 65536;
const SETTLE_TIMEOUT_MS = 1000;
const ERROR_MESSAGES = Object.freeze({
  RESTORE_DATASET_IO_FAILED: 'Restore dataset I/O operation failed.',
  RESTORE_DISK_FULL: 'Restore dataset storage disk is full.',
  RESTORE_CANCELLED: 'Restore dataset operation was cancelled.',
  RESTORE_BASELINE_LOCK_LOST: 'Restore baseline lock ownership was lost.',
  RESTORE_ARCHIVE_INVALID: 'Restore archive is invalid.',
  RESTORE_DATASET_UNSETTLED: 'Restore dataset has unsettled active operations.',
  RESTORE_DATASET_CLEANUP_FAILED: 'Restore dataset cleanup failed.'
});
const SAFE_CODES = new Set(Object.keys(ERROR_MESSAGES));
const CLEANUP_OUTCOMES = new WeakMap();

function safeError(code) {
  const error = new Error(ERROR_MESSAGES[code]);
  error.code = code;
  return error;
}

function safeCode(error, fallback = 'RESTORE_DATASET_IO_FAILED') {
  if (error?.code === 'ENOSPC') return 'RESTORE_DISK_FULL';
  if (error?.name === 'AbortError' || error?.code === 'RESTORE_CANCELLED') return 'RESTORE_CANCELLED';
  return SAFE_CODES.has(error?.code) ? error.code : fallback;
}

function attachCleanup(error, outcome) {
  const safe = safeError(safeCode(error));
  CLEANUP_OUTCOMES.set(safe, Object.freeze({
    quiescent: Boolean(outcome.quiescent),
    cleanupComplete: Boolean(outcome.cleanupComplete),
    retainedPaths: Object.freeze([...outcome.retainedPaths]),
    published: Boolean(outcome.published)
  }));
  return safe;
}

function getAtomicStreamCleanup(error) {
  return error && (typeof error === 'object' || typeof error === 'function')
    ? CLEANUP_OUTCOMES.get(error)
    : undefined;
}

function validateTargetPath(file) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || path.resolve(file) !== file ||
      file.includes('\0') || path.basename(file) === '' || path.basename(file) === '.' || path.basename(file) === '..') {
    throw safeError('RESTORE_DATASET_IO_FAILED');
  }
  return { directory: path.dirname(file), basename: path.basename(file) };
}

function validateExpectedSize(expectedSize, expectedSha256, mode) {
  if (!Number.isSafeInteger(expectedSize) || expectedSize < 0 ||
      typeof expectedSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(expectedSha256) ||
      !Number.isInteger(mode) || mode < 0 || mode > 0o600 || (mode & ~0o600) !== 0) {
    throw safeError('RESTORE_ARCHIVE_INVALID');
  }
  if (expectedSize > MAX_FILE_BYTES) throw safeError('RESTORE_ARCHIVE_INVALID');
}

function sameIdentity(stat, identity) {
  return Boolean(stat && identity && stat.dev === identity.dev && stat.ino === identity.ino);
}

function assertDirectoryStat(stat) {
  if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) throw safeError('RESTORE_DATASET_IO_FAILED');
}

function inspectDirectory(fsImpl, directory) {
  const parsed = path.parse(directory);
  let current = parsed.root;
  let stat = fsImpl.lstatSync(current);
  assertDirectoryStat(stat);
  if (fsImpl.realpathSync(current) !== current) throw safeError('RESTORE_DATASET_IO_FAILED');
  for (const component of directory.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, component);
    stat = fsImpl.lstatSync(current);
    assertDirectoryStat(stat);
    if (fsImpl.realpathSync(current) !== current) throw safeError('RESTORE_DATASET_IO_FAILED');
  }
  return stat;
}

function parentDescriptorPath(fd, basename) {
  return path.join('/proc/self/fd', String(fd), basename);
}

function observeReadable(readable) {
  const completion = finished(readable, { cleanup: true });
  completion.catch(() => {});
  let resolveClosed;
  const closed = new Promise(resolve => { resolveClosed = resolve; });
  if (readable.closed) resolveClosed();
  else readable.once('close', resolveClosed);
  const settled = Promise.all([
    completion.then(() => undefined, () => undefined),
    closed
  ]).then(() => undefined);
  return { readable, completion, closed, settled };
}

function destroyReadable(observation) {
  const { readable } = observation;
  if (!readable.destroyed) {
    try { readable.destroy(safeError('RESTORE_CANCELLED')); } catch (_) {}
  }
}

async function waitForSettlement(promises, timeoutMs = SETTLE_TIMEOUT_MS) {
  let timer;
  const completed = Promise.allSettled(promises).then(() => true);
  const timedOut = new Promise(resolve => { timer = setTimeout(() => resolve(false), timeoutMs); });
  try { return await Promise.race([completed, timedOut]); }
  finally { clearTimeout(timer); }
}

function projectStreamChunk(chunk) {
  if (Buffer.isBuffer(chunk)) return chunk;
  if (chunk instanceof Uint8Array) return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  throw safeError('RESTORE_ARCHIVE_INVALID');
}

async function copyStream(readable, observation, fd, fsImpl, expectedSize, expectedSha256, signal, state) {
  const hash = crypto.createHash('sha256');
  let size = 0;
  for await (const chunk of readable) {
    if (state.revoked || signal?.aborted) throw safeError('RESTORE_CANCELLED');
    const bytes = projectStreamChunk(chunk);
    if (size + bytes.length > MAX_FILE_BYTES) throw safeError('RESTORE_ARCHIVE_INVALID');
    if (size + bytes.length > expectedSize) throw safeError('RESTORE_ARCHIVE_INVALID');
    for (let offset = 0; offset < bytes.length;) {
      if (state.revoked || signal?.aborted) throw safeError('RESTORE_CANCELLED');
      const wanted = Math.min(CHUNK_BYTES, bytes.length - offset);
      const written = fsImpl.writeSync(fd, bytes, offset, wanted, size + offset);
      if (!Number.isInteger(written) || written <= 0 || written > wanted) {
        throw safeError('RESTORE_DATASET_IO_FAILED');
      }
      offset += written;
    }
    hash.update(bytes);
    size += bytes.length;
  }
  await observation.completion;
  await observation.closed;
  if (size !== expectedSize || hash.digest('hex') !== expectedSha256) {
    throw safeError('RESTORE_ARCHIVE_INVALID');
  }
  return { size, sha256: expectedSha256 };
}

function createAbortGuard(signal, observation, state) {
  let resolveAbort;
  const aborted = new Promise(resolve => { resolveAbort = resolve; });
  const onAbort = () => {
    state.revoked = true;
    destroyReadable(observation);
    resolveAbort(safeError('RESTORE_CANCELLED'));
  };
  if (signal !== undefined && signal !== null) {
    if (typeof signal !== 'object' || typeof signal.aborted !== 'boolean' ||
        typeof signal.addEventListener !== 'function' || typeof signal.removeEventListener !== 'function') {
      throw safeError('RESTORE_DATASET_IO_FAILED');
    }
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  }
  return {
    aborted,
    remove() {
      if (signal && typeof signal.removeEventListener === 'function') {
        try { signal.removeEventListener('abort', onAbort); } catch (_) {}
      }
    }
  };
}

function assertParentIdentity(fsImpl, directory, parentFd, identity) {
  const pathStat = inspectDirectory(fsImpl, directory);
  const descriptorStat = fsImpl.fstatSync(parentFd);
  if (!sameIdentity(pathStat, identity) || !sameIdentity(descriptorStat, identity)) {
    throw safeError('RESTORE_DATASET_IO_FAILED');
  }
}

function verifyTempStat(fsImpl, tempPath, identity, expectedSize, mode, snapshot) {
  const stat = fsImpl.lstatSync(tempPath);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 ||
      (typeof process.getuid === 'function' && stat.uid !== process.getuid()) ||
      !sameIdentity(stat, identity) || stat.size !== expectedSize || (stat.mode & 0o777) !== mode ||
      stat.mtimeMs !== snapshot.mtimeMs || stat.ctimeMs !== snapshot.ctimeMs) {
    throw safeError('RESTORE_DATASET_IO_FAILED');
  }
}

function unlinkOwnedTemp(fsImpl, tempPath, identity, directoryStable) {
  if (!identity || !directoryStable) return false;
  try {
    const stat = fsImpl.lstatSync(tempPath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || !sameIdentity(stat, identity) ||
        (typeof process.getuid === 'function' && stat.uid !== process.getuid())) return false;
    fsImpl.unlinkSync(tempPath);
    return true;
  } catch (error) {
    return error.code === 'ENOENT';
  }
}

function detectPublishedAfterRenameError(fsImpl, targetPath, tempPath, identity, expectedSize) {
  try {
    const target = fsImpl.lstatSync(targetPath);
    if (!target.isFile() || target.isSymbolicLink() || target.size !== expectedSize || !sameIdentity(target, identity)) return false;
    try { fsImpl.lstatSync(tempPath); return false; }
    catch (error) { return error.code === 'ENOENT'; }
  } catch (_) { return false; }
}

function createAtomicStreamState() {
  return {
    parentFd: null,
    tempFd: null,
    parentIdentity: null,
    tempIdentity: null,
    tempPath: null,
    tempName: null,
    tempOwned: false,
    tempFdCloseUnknown: false,
    parentFdCloseUnknown: false,
    published: false,
    revoked: false,
    durabilityFailure: false,
    observation: null,
    abortGuard: null,
    copying: null,
    expectedSize: undefined,
    expectedSha256: undefined,
    validateBeforeCommit: undefined,
    assertBeforeCommit: undefined,
    mode: 0o600,
    signal: undefined,
    directory: undefined,
    basename: undefined,
    outputCloseKnown: true,
    parentCloseKnown: true
  };
}

function validateAtomicStreamDependencies(fsImpl) {
  if (!fsImpl || !fsImpl.constants || typeof fsImpl.openSync !== 'function' ||
      typeof fsImpl.closeSync !== 'function' || typeof fsImpl.writeSync !== 'function' ||
      typeof fsImpl.fsyncSync !== 'function' || typeof fsImpl.fstatSync !== 'function' ||
      typeof fsImpl.lstatSync !== 'function' || typeof fsImpl.realpathSync !== 'function' ||
      typeof fsImpl.renameSync !== 'function' || typeof fsImpl.unlinkSync !== 'function' ||
      typeof fsImpl.fchmodSync !== 'function') {
    throw safeError('RESTORE_DATASET_IO_FAILED');
  }
  const requiredFlags = ['O_RDONLY', 'O_DIRECTORY', 'O_NOFOLLOW', 'O_CREAT', 'O_EXCL', 'O_WRONLY'];
  if (requiredFlags.some(flag => !Number.isInteger(fsImpl.constants[flag])) ||
      fsImpl.constants.O_DIRECTORY <= 0 || fsImpl.constants.O_NOFOLLOW <= 0) {
    throw safeError('RESTORE_DATASET_IO_FAILED');
  }
}

function openAtomicStreamTemp(fsImpl, state) {
  const expectedParent = inspectDirectory(fsImpl, state.directory);
  const parentFlags = fsImpl.constants.O_RDONLY | fsImpl.constants.O_DIRECTORY | fsImpl.constants.O_NOFOLLOW;
  state.parentFd = fsImpl.openSync(state.directory, parentFlags);
  const openedParent = fsImpl.fstatSync(state.parentFd);
  state.parentIdentity = { dev: openedParent.dev, ino: openedParent.ino };
  if (!openedParent.isDirectory() || openedParent.isSymbolicLink() ||
      !sameIdentity(openedParent, expectedParent)) throw safeError('RESTORE_DATASET_IO_FAILED');
  assertParentIdentity(fsImpl, state.directory, state.parentFd, state.parentIdentity);

  state.tempName = `.atomic-${crypto.randomBytes(16).toString('hex')}.tmp`;
  state.tempPath = path.join(state.directory, state.tempName);
  const anchoredTemp = parentDescriptorPath(state.parentFd, state.tempName);
  const tempFlags = fsImpl.constants.O_CREAT | fsImpl.constants.O_EXCL |
    fsImpl.constants.O_WRONLY | fsImpl.constants.O_NOFOLLOW;
  state.tempFd = fsImpl.openSync(anchoredTemp, tempFlags, 0o600);
  state.tempOwned = true;
  const initialTemp = fsImpl.fstatSync(state.tempFd);
  state.tempIdentity = { dev: initialTemp.dev, ino: initialTemp.ino };
  if (!initialTemp.isFile() || initialTemp.isSymbolicLink() || initialTemp.nlink !== 1 ||
      (typeof process.getuid === 'function' && initialTemp.uid !== process.getuid()) ||
      (initialTemp.mode & 0o077) !== 0) throw safeError('RESTORE_DATASET_IO_FAILED');
}

function prepareAtomicStream(fsImpl, file, readable, options, state) {
  state.observation = observeReadable(readable);
  const target = validateTargetPath(file);
  state.directory = target.directory;
  state.basename = target.basename;
  const { expectedSize, expectedSha256, validateBeforeCommit, assertBeforeCommit, mode = 0o600, signal } = options || {};
  validateExpectedSize(expectedSize, expectedSha256, mode);
  if (validateBeforeCommit !== undefined && typeof validateBeforeCommit !== 'function') {
    throw safeError('RESTORE_DATASET_IO_FAILED');
  }
  if (assertBeforeCommit !== undefined && typeof assertBeforeCommit !== 'function') {
    throw safeError('RESTORE_DATASET_IO_FAILED');
  }
  validateAtomicStreamDependencies(fsImpl);
  state.expectedSize = expectedSize;
  state.expectedSha256 = expectedSha256;
  state.validateBeforeCommit = validateBeforeCommit;
  state.assertBeforeCommit = assertBeforeCommit;
  state.mode = mode;
  state.signal = signal;
  state.abortGuard = createAbortGuard(signal, state.observation, state);
  if (state.revoked) throw safeError('RESTORE_CANCELLED');
  openAtomicStreamTemp(fsImpl, state);
}

async function copyAndCommitAtomicStream(fsImpl, readable, state) {
  state.copying = copyStream(readable, state.observation, state.tempFd, fsImpl,
    state.expectedSize, state.expectedSha256, state.signal, state);
  state.copying.catch(() => {});
  const result = await Promise.race([
    state.copying.then(value => ({ kind: 'result', value }), error => ({ kind: 'error', error })),
    state.abortGuard.aborted.then(error => ({ kind: 'error', error }))
  ]);
  if (result.kind === 'error') throw result.error;
  if (state.revoked || state.signal?.aborted) throw safeError('RESTORE_CANCELLED');

  fsImpl.fchmodSync(state.tempFd, state.mode);
  fsImpl.fsyncSync(state.tempFd);
  const finalFdStat = fsImpl.fstatSync(state.tempFd);
  if (!finalFdStat.isFile() || !sameIdentity(finalFdStat, state.tempIdentity) ||
      finalFdStat.size !== state.expectedSize || (finalFdStat.mode & 0o777) !== state.mode) {
    throw safeError('RESTORE_DATASET_IO_FAILED');
  }
  const closingTemp = state.tempFd;
  state.tempFd = null;
  try { fsImpl.closeSync(closingTemp); }
  catch (error) { state.tempFdCloseUnknown = true; state.outputCloseKnown = false; throw error; }
  const anchoredTemp = parentDescriptorPath(state.parentFd, state.tempName);
  verifyTempStat(fsImpl, anchoredTemp, state.tempIdentity, state.expectedSize, state.mode, finalFdStat);
  assertParentIdentity(fsImpl, state.directory, state.parentFd, state.parentIdentity);
  await validateCommit(fsImpl, state, anchoredTemp, finalFdStat);
}

async function validateCommit(fsImpl, state, anchoredTemp, finalFdStat) {
  if (state.validateBeforeCommit) {
    const validating = Promise.resolve().then(() => state.validateBeforeCommit());
    validating.catch(() => {});
    const decision = await Promise.race([
      validating.then(value => ({ kind: 'result', value }), error => ({ kind: 'error', error })),
      state.abortGuard.aborted.then(error => ({ kind: 'error', error }))
    ]);
    if (decision.kind === 'error') throw decision.error;
    if (decision.value === false) throw safeError('RESTORE_DATASET_IO_FAILED');
  }
  if (state.revoked || state.signal?.aborted) throw safeError('RESTORE_CANCELLED');
  assertParentIdentity(fsImpl, state.directory, state.parentFd, state.parentIdentity);
  verifyTempStat(fsImpl, anchoredTemp, state.tempIdentity, state.expectedSize, state.mode, finalFdStat);
  const anchoredTarget = parentDescriptorPath(state.parentFd, state.basename);
  if (state.assertBeforeCommit) {
    const result = state.assertBeforeCommit();
    if (result !== undefined) {
      Promise.resolve(result).catch(() => {});
      throw safeError('RESTORE_DATASET_IO_FAILED');
    }
  }
  // Keep the last validation and rename in the same synchronous continuation;
  // extracting this helper must not introduce another await before publication.
  publishAtomicStream(fsImpl, state, anchoredTemp, anchoredTarget);
}

function publishAtomicStream(fsImpl, state, anchoredTemp, anchoredTarget) {
  try {
    fsImpl.renameSync(anchoredTemp, anchoredTarget);
    state.published = true;
    state.tempOwned = false;
  } catch (error) {
    state.published = detectPublishedAfterRenameError(fsImpl, anchoredTarget, anchoredTemp,
      state.tempIdentity, state.expectedSize);
    if (state.published) {
      state.tempOwned = false;
      state.durabilityFailure = true;
    }
    throw error;
  }
  try { fsImpl.fsyncSync(state.parentFd); }
  catch (error) { state.durabilityFailure = true; throw error; }
  const closingParent = state.parentFd;
  state.parentFd = null;
  try { fsImpl.closeSync(closingParent); }
  catch (error) { state.parentFdCloseUnknown = true; state.parentCloseKnown = false; throw error; }
}

async function settleFailedAtomicStream(fsImpl, file, readable, state) {
  if (state.observation) destroyReadable(state.observation);
  else {
    // Observation itself failed: attempt cancellation, but do not certify
    // settlement of a source whose close could not be observed.
    try { readable.destroy(safeError('RESTORE_CANCELLED')); } catch (_) {}
    state.outputCloseKnown = false;
  }
  const [sourceSettled, tasksSettled] = state.observation
    ? await Promise.all([
      waitForSettlement([state.observation.settled]),
      waitForSettlement([state.copying, state.observation.settled].filter(Boolean))
    ])
    : [true, true];
  if (state.tempFd !== null) {
    const closing = state.tempFd;
    state.tempFd = null;
    try { fsImpl.closeSync(closing); }
    catch (_) { state.tempFdCloseUnknown = true; state.outputCloseKnown = false; }
  }
  if (!sourceSettled || !tasksSettled) state.outputCloseKnown = false;

  let parentStable = false;
  if (state.parentFd !== null && state.parentIdentity) {
    try {
      assertParentIdentity(fsImpl, path.dirname(file), state.parentFd, state.parentIdentity);
      parentStable = true;
    } catch (_) {}
  }
  if (!state.published && state.tempOwned && state.outputCloseKnown && sourceSettled && parentStable &&
      !state.tempFdCloseUnknown) {
    if (unlinkOwnedTemp(fsImpl, parentDescriptorPath(state.parentFd, state.tempName),
      state.tempIdentity, parentStable)) state.tempOwned = false;
  }
  closeAtomicParent(fsImpl, state);
  const retainedPaths = state.tempOwned && state.tempPath ? [state.tempPath] : [];
  const quiescent = sourceSettled && state.outputCloseKnown && state.parentCloseKnown &&
    !state.tempFdCloseUnknown && !state.parentFdCloseUnknown;
  return {
    quiescent,
    cleanupComplete: quiescent && retainedPaths.length === 0 && !state.durabilityFailure,
    retainedPaths,
    published: state.published
  };
}

function closeAtomicParent(fsImpl, state) {
  if (state.parentFd === null) return;
  const closingParent = state.parentFd;
  state.parentFd = null;
  try { fsImpl.closeSync(closingParent); }
  catch (_) { state.parentFdCloseUnknown = true; state.parentCloseKnown = false; }
}

async function writeFileAtomicFromStream(fsImpl, file, readable, options = {}) {
  const state = createAtomicStreamState();
  if (!(readable instanceof Readable)) {
    if (typeof readable?.destroy === 'function') {
      try { readable.destroy(); } catch (_) {}
    }
    throw attachCleanup(safeError('RESTORE_DATASET_IO_FAILED'), {
      quiescent: true, cleanupComplete: true, retainedPaths: [], published: false
    });
  }
  try {
    prepareAtomicStream(fsImpl, file, readable, options, state);
    await copyAndCommitAtomicStream(fsImpl, readable, state);
    return undefined;
  } catch (error) {
    state.revoked = true;
    const outcome = await settleFailedAtomicStream(fsImpl, file, readable, state);
    throw attachCleanup(error, outcome);
  } finally {
    state.abortGuard?.remove();
  }
}

module.exports = { writeFileAtomicFromStream, getAtomicStreamCleanup };
