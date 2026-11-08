'use strict';

const crypto = require('crypto');
const { Readable } = require('stream');

const CHUNK_BYTES = 65536;

function safeStreamError(error, datasetError) {
  return datasetError(error?.code === 'RESTORE_CANCELLED'
    ? 'RESTORE_CANCELLED'
    : error?.code === 'RESTORE_DATASET_UNSETTLED'
      ? 'RESTORE_DATASET_UNSETTLED'
      : 'RESTORE_DATASET_IO_FAILED');
}

function validateSignal(signal, datasetError) {
  if (signal === undefined || signal === null) return;
  if (typeof signal !== 'object' || typeof signal.aborted !== 'boolean' ||
      typeof signal.addEventListener !== 'function' || typeof signal.removeEventListener !== 'function') {
    throw datasetError('RESTORE_DATASET_IO_FAILED');
  }
  if (signal.aborted) throw datasetError('RESTORE_CANCELLED');
}

function stableStatMatches(first, second) {
  return first.dev === second.dev && first.ino === second.ino && first.nlink === second.nlink &&
    first.uid === second.uid && first.mode === second.mode && first.size === second.size &&
    first.mtimeMs === second.mtimeMs && first.ctimeMs === second.ctimeMs;
}

function closeDescriptorSafely(fd, closeDescriptor, datasetError, recordUnsettledDescriptor) {
  try {
    closeDescriptor(fd);
    return null;
  } catch (_) {
    recordUnsettledDescriptor();
    return datasetError('RESTORE_DATASET_UNSETTLED');
  }
}

function verifyBeforeEmission({ fd, record, fsImpl, assertOwnedFileStat, datasetError }) {
  const initialStat = fsImpl.fstatSync(fd);
  assertOwnedFileStat(initialStat, record);
  const hash = crypto.createHash('sha256');
  const chunk = Buffer.alloc(CHUNK_BYTES);
  let totalRead = 0;
  while (totalRead < record.size) {
    const wanted = Math.min(chunk.length, record.size - totalRead);
    const count = fsImpl.readSync(fd, chunk, 0, wanted, totalRead);
    if (!Number.isInteger(count) || count <= 0 || count > wanted) {
      throw datasetError('RESTORE_DATASET_IO_FAILED');
    }
    hash.update(chunk.subarray(0, count));
    totalRead += count;
  }
  const afterStat = fsImpl.fstatSync(fd);
  assertOwnedFileStat(afterStat, record);
  if (!stableStatMatches(initialStat, afterStat) || hash.digest('hex') !== record.sha256) {
    throw datasetError('RESTORE_DATASET_IO_FAILED');
  }
}

function createPreparedReadStream({
  name,
  record,
  fsImpl,
  signal: callSignal,
  storeSignal,
  isClosed,
  assertSubrootValid,
  closeDescriptor,
  assertOwnedFileStat,
  datasetError,
  onReaderRegistered,
  onReaderDeregistered,
  recordUnsettledDescriptor
}) {
  validateSignal(callSignal, datasetError);
  validateSignal(storeSignal, datasetError);
  if (isClosed()) throw datasetError('RESTORE_DATASET_IO_FAILED');
  assertSubrootValid();
  if (!record) throw datasetError('RESTORE_DATASET_IO_FAILED');

  const noFollow = fsImpl.constants?.O_NOFOLLOW;
  if (!Number.isInteger(noFollow) || noFollow === 0) throw datasetError('RESTORE_DATASET_IO_FAILED');
  const flags = fsImpl.constants.O_RDONLY | noFollow;
  let fd;
  try {
    fd = fsImpl.openSync(record.filePath, flags);
  } catch (_) {
    throw datasetError('RESTORE_DATASET_IO_FAILED');
  }

  try {
    verifyBeforeEmission({ fd, record, fsImpl, assertOwnedFileStat, datasetError });
  } catch (error) {
    const safeError = safeStreamError(error, datasetError);
    closeDescriptorSafely(fd, closeDescriptor, datasetError, recordUnsettledDescriptor);
    throw safeError;
  }

  let resolveDone;
  const done = new Promise(resolve => { resolveDone = resolve; });
  const reader = {
    name,
    fd,
    readable: null,
    done,
    cancel(error) {
      if (reader.readable && !reader.readable.destroyed) {
        reader.readable.destroy(error || datasetError('RESTORE_CANCELLED'));
      }
    }
  };
  onReaderRegistered(reader);

  let bytesReadTotal = 0;
  const hash = crypto.createHash('sha256');
  let closeError = null;

  function cleanup() {
    if (callSignal) {
      try { callSignal.removeEventListener('abort', onCallAbort); }
      catch (_) { recordUnsettledDescriptor(); closeError = datasetError('RESTORE_DATASET_UNSETTLED'); }
    }
    if (storeSignal) {
      try { storeSignal.removeEventListener('abort', onStoreAbort); }
      catch (_) { recordUnsettledDescriptor(); closeError = datasetError('RESTORE_DATASET_UNSETTLED'); }
    }
    const descriptorError = closeDescriptorSafely(fd, closeDescriptor, datasetError, recordUnsettledDescriptor);
    if (descriptorError) closeError = descriptorError;
    return closeError;
  }

  const onCallAbort = () => reader.cancel(datasetError('RESTORE_CANCELLED'));
  const onStoreAbort = () => reader.cancel(datasetError('RESTORE_CANCELLED'));
  const readable = new Readable({
    read() {
      if (callSignal?.aborted || storeSignal?.aborted) {
        this.destroy(datasetError('RESTORE_CANCELLED'));
        return;
      }
      if (isClosed()) {
        this.destroy(datasetError('RESTORE_DATASET_IO_FAILED'));
        return;
      }
      if (bytesReadTotal === record.size) {
        if (hash.digest('hex') !== record.sha256) {
          this.destroy(datasetError('RESTORE_DATASET_IO_FAILED'));
          return;
        }
        try {
          const postStat = fsImpl.fstatSync(fd);
          assertOwnedFileStat(postStat, record);
        } catch (_) {
          this.destroy(datasetError('RESTORE_DATASET_IO_FAILED'));
          return;
        }
        this.push(null);
        return;
      }
      const wanted = Math.min(CHUNK_BYTES, record.size - bytesReadTotal);
      const chunk = Buffer.alloc(wanted);
      let count;
      try {
        count = fsImpl.readSync(fd, chunk, 0, wanted, bytesReadTotal);
      } catch (_) {
        this.destroy(datasetError('RESTORE_DATASET_IO_FAILED'));
        return;
      }
      if (!Number.isInteger(count) || count <= 0 || count > wanted) {
        this.destroy(datasetError('RESTORE_DATASET_IO_FAILED'));
        return;
      }
      bytesReadTotal += count;
      const bytes = count === wanted ? chunk : chunk.subarray(0, count);
      hash.update(bytes);
      this.push(bytes);
    },
    destroy(error, callback) {
      const closeFailure = cleanup();
      const sourceError = error ? safeStreamError(error, datasetError) : null;
      callback(sourceError || closeFailure);
    }
  });
  reader.readable = readable;
  readable.on('error', () => {});
  readable.once('close', () => {
    onReaderDeregistered(reader);
    resolveDone();
  });

  try {
    if (callSignal) callSignal.addEventListener('abort', onCallAbort, { once: true });
    if (storeSignal) storeSignal.addEventListener('abort', onStoreAbort, { once: true });
  } catch (_) {
    readable.destroy(datasetError('RESTORE_DATASET_IO_FAILED'));
    throw datasetError('RESTORE_DATASET_IO_FAILED');
  }
  // AbortSignal may have fired between initial validation and listener installation.
  if (callSignal?.aborted || storeSignal?.aborted) reader.cancel(datasetError('RESTORE_CANCELLED'));

  return readable;
}

module.exports = { createPreparedReadStream };
