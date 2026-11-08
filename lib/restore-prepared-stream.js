'use strict';

const crypto = require('crypto');
const { Readable } = require('stream');
const { finished } = require('stream/promises');

const STREAM_SETTLE_TIMEOUT_MS = 1000;
const CHUNK_BYTES = 65536;

function observePreparedReadable(readable) {
  const completion = finished(readable, { cleanup: true });
  completion.catch(() => {});
  let resolveClosed;
  const closed = new Promise(resolve => {
    resolveClosed = resolve;
  });
  if (readable.closed) resolveClosed();
  else readable.once('close', resolveClosed);

  const settled = Promise.all([
    completion.then(() => undefined, () => undefined),
    closed
  ]).then(() => undefined);
  return { readable, completion, closed, settled };
}

function cancelPreparedReadable(observation, error) {
  const { readable } = observation;
  if (!readable.destroyed) readable.destroy(error);
}

async function copyPreparedReadableToDescriptor({
  observation,
  fsImpl,
  fd,
  expectedSize,
  expectedSha256,
  maxFileBytes,
  maxTotalBytes,
  currentTotalBytes,
  signal,
  shouldCancel,
  makeError
}) {
  const { readable, completion, closed } = observation;
  const hash = crypto.createHash('sha256');
  let size = 0;
  try {
    for await (const chunk of readable) {
      if (signal?.aborted || shouldCancel()) throw makeError('RESTORE_CANCELLED');
      if (!Buffer.isBuffer(chunk) && !(chunk instanceof Uint8Array)) {
        throw makeError('RESTORE_ARCHIVE_INVALID');
      }
      const bytes = Buffer.isBuffer(chunk)
        ? chunk
        : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      if (size + bytes.length > maxFileBytes || currentTotalBytes + size + bytes.length > maxTotalBytes) {
        throw makeError('RESTORE_LIMIT_EXCEEDED');
      }
      if (size + bytes.length > expectedSize) throw makeError('RESTORE_ARCHIVE_INVALID');

      for (let offset = 0; offset < bytes.length;) {
        if (signal?.aborted || shouldCancel()) throw makeError('RESTORE_CANCELLED');
        const wanted = Math.min(CHUNK_BYTES, bytes.length - offset);
        const written = fsImpl.writeSync(fd, bytes, offset, wanted, size + offset);
        if (!Number.isInteger(written) || written <= 0 || written > wanted) {
          throw makeError('RESTORE_DATASET_IO_FAILED');
        }
        offset += written;
      }
      hash.update(bytes);
      size += bytes.length;
    }

    await completion;
    await closed;
    if (!readable.readableEnded || size !== expectedSize || hash.digest('hex') !== expectedSha256) {
      throw makeError('RESTORE_ARCHIVE_INVALID');
    }
    return { size, sha256: expectedSha256 };
  } catch (error) {
    try { cancelPreparedReadable(observation, makeError('RESTORE_CANCELLED')); } catch (_) {}
    throw error;
  }
}

async function waitForPreparedOperations(operations, timeoutMs = STREAM_SETTLE_TIMEOUT_MS) {
  const pending = operations.filter(Boolean);
  if (pending.length === 0) return true;
  let timer;
  const completed = Promise.allSettled(pending).then(() => true);
  const timedOut = new Promise(resolve => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  try {
    return await Promise.race([completed, timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

function createPreparedStreamWriter({
  fsImpl,
  path,
  signal,
  isClosed,
  hasConcurrentMutation,
  reserveWriter,
  releaseWriter,
  activeIngestions,
  assertSignalNotAborted,
  assertSubrootValid,
  checkSafeEntryName,
  entries,
  limits,
  currentTotalBytes,
  addTotalBytes,
  nextFilePath,
  ownedFiles,
  closeDescriptor,
  assertOwnedFileStat,
  datasetError,
  projectIoError,
  failedAllocation,
  createEntry,
  readBuffer
}) {
  return async function putStream(rawName, readable, options = {}) {
    if (!(readable instanceof Readable)) {
      if (typeof readable?.destroy === 'function') {
        try { readable.destroy(); } catch (_) {}
      }
      throw datasetError('RESTORE_DATASET_IO_FAILED');
    }

    const observation = observePreparedReadable(readable);

    const competingMutation = isClosed() || hasConcurrentMutation();
    const ingestion = {
      observation,
      done: null,
      writerClaimed: !competingMutation,
      cancel() {
        try { cancelPreparedReadable(observation, datasetError('RESTORE_CANCELLED')); } catch (_) {}
      }
    };
    if (ingestion.writerClaimed) reserveWriter();
    activeIngestions.add(ingestion);
    const abort = () => ingestion.cancel();
    signal?.addEventListener('abort', abort, { once: true });
    if (isClosed() || signal?.aborted) ingestion.cancel();

    const run = async () => {
      let filePath = null;
      let fd = null;
      let capturedIdentity = null;
      let closeSucceeded = false;
      try {
        assertSignalNotAborted(signal);
        if (isClosed()) throw datasetError('RESTORE_CANCELLED');
        if (competingMutation) throw datasetError('RESTORE_DATASET_IO_FAILED');
        assertSubrootValid();
        const name = checkSafeEntryName(rawName);
        if (entries.has(name)) throw datasetError('RESTORE_DATASET_IO_FAILED');
        if (!options || typeof options !== 'object' || Array.isArray(options)) {
          throw datasetError('RESTORE_ARCHIVE_INVALID');
        }
        const { expectedSize, expectedSha256 } = options;
        if (!Number.isSafeInteger(expectedSize) || expectedSize < 0 ||
            typeof expectedSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(expectedSha256)) {
          throw datasetError('RESTORE_ARCHIVE_INVALID');
        }
        if (expectedSize > limits.maxFileBytes || entries.size + 1 > limits.maxEntries ||
            currentTotalBytes() + expectedSize > limits.maxTotalBytes) {
          throw datasetError('RESTORE_LIMIT_EXCEEDED');
        }

        assertSignalNotAborted(signal);
        if (isClosed()) throw datasetError('RESTORE_CANCELLED');
        assertSubrootValid();
        filePath = nextFilePath();
        const flags = fsImpl.constants.O_CREAT | fsImpl.constants.O_EXCL |
          fsImpl.constants.O_WRONLY | fsImpl.constants.O_NOFOLLOW;
        fd = fsImpl.openSync(filePath, flags, 0o600);
        ownedFiles.set(filePath, null);
        const initial = fsImpl.fstatSync(fd);
        capturedIdentity = { dev: initial.dev, ino: initial.ino };
        ownedFiles.set(filePath, capturedIdentity);
        if (!initial.isFile() || initial.nlink !== 1 ||
            (typeof process.getuid === 'function' && initial.uid !== process.getuid()) ||
            (initial.mode & 0o077) !== 0) {
          throw datasetError('RESTORE_DATASET_IO_FAILED');
        }

        const digest = await copyPreparedReadableToDescriptor({
          observation,
          fsImpl,
          fd,
          expectedSize,
          expectedSha256,
          maxFileBytes: limits.maxFileBytes,
          maxTotalBytes: limits.maxTotalBytes,
          currentTotalBytes: currentTotalBytes(),
          signal,
          shouldCancel: isClosed,
          makeError: datasetError
        });
        assertSignalNotAborted(signal);
        if (isClosed()) throw datasetError('RESTORE_CANCELLED');

        fsImpl.fchmodSync(fd, 0o600);
        const closing = fd;
        fd = null;
        closeDescriptor(closing);
        closeSucceeded = true;

        assertSubrootValid();
        const stat = fsImpl.lstatSync(filePath);
        assertOwnedFileStat(stat, { dev: capturedIdentity.dev, ino: capturedIdentity.ino, size: digest.size });
        assertSignalNotAborted(signal);
        if (isClosed()) throw datasetError('RESTORE_CANCELLED');

        const record = {
          filePath,
          dev: stat.dev,
          ino: stat.ino,
          size: digest.size,
          sha256: digest.sha256
        };
        ownedFiles.set(filePath, { dev: stat.dev, ino: stat.ino });
        addTotalBytes(digest.size);
        const entry = createEntry(name, digest.size, digest.sha256, readBuffer);
        record.entry = entry;
        entries.set(name, record);
        return entry;
      } catch (error) {
        ingestion.cancel();
        if (fd !== null) {
          const closing = fd;
          fd = null;
          try {
            closeDescriptor(closing);
            closeSucceeded = true;
          } catch (_) {}
        }
        const failureCleanup = failedAllocation(filePath, capturedIdentity, closeSucceeded);
        await observation.settled;
        throw projectIoError(error, failureCleanup);
      } finally {
        if (ingestion.writerClaimed) releaseWriter();
      }
    };

    ingestion.done = Promise.resolve().then(run);
    const settled = () => {
      signal?.removeEventListener('abort', abort);
      activeIngestions.delete(ingestion);
    };
    ingestion.done.then(settled, settled);
    ingestion.done.catch(() => {});
    return ingestion.done;
  };
}

module.exports = {
  observePreparedReadable,
  copyPreparedReadableToDescriptor,
  waitForPreparedOperations,
  createPreparedStreamWriter
};
