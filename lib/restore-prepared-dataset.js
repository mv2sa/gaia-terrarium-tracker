'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { assertSafeEntryName } = require('./archive-helper');
const {
  waitForPreparedOperations,
  createPreparedStreamWriter
} = require('./restore-prepared-stream');
const { createPreparedReadStream } = require('./restore-prepared-read-stream');

const MAX_TOTAL_ENTRIES = 5000;
const MAX_FILE_BYTES = 50 * 1024 * 1024;
const MAX_TOTAL_BYTES = 512 * 1024 * 1024;
const CHUNK_BYTES = 65536;

const ERROR_MESSAGES = Object.freeze({
  RESTORE_PASSPHRASE_REQUIRED: 'Restore passphrase is required.',
  RESTORE_PASSPHRASE_INVALID: 'Restore passphrase is invalid.',
  RESTORE_AUTHENTICATION_FAILED: 'Restore authentication failed.',
  RESTORE_ENCRYPTION_UNSUPPORTED: 'Restore encryption format is unsupported.',
  RESTORE_ARCHIVE_INVALID: 'Restore archive is invalid.',
  RESTORE_LIMIT_EXCEEDED: 'Restore dataset limits exceeded.',
  RESTORE_CANCELLED: 'Restore dataset operation was cancelled.',
  RESTORE_DISK_FULL: 'Restore dataset storage disk is full.',
  RESTORE_DATASET_IO_FAILED: 'Restore dataset I/O operation failed.',
  RESTORE_DATASET_UNSETTLED: 'Restore dataset has unsettled active operations.',
  RESTORE_DATASET_CLEANUP_FAILED: 'Restore dataset cleanup failed.'
});

function datasetError(code) {
  const message = ERROR_MESSAGES[code];
  const err = new Error(message);
  err.code = code;
  return err;
}

function projectIoError(err, explicitCleanup = null) {
  let code = 'RESTORE_DATASET_IO_FAILED';
  if (err && typeof err.code === 'string') {
    if (err.code === 'ENOSPC') {
      code = 'RESTORE_DISK_FULL';
    } else if (err.name === 'AbortError' || err.code === 'RESTORE_CANCELLED') {
      code = 'RESTORE_CANCELLED';
    } else if (Object.prototype.hasOwnProperty.call(ERROR_MESSAGES, err.code)) {
      code = err.code;
    }
  }
  const safe = datasetError(code);
  if (explicitCleanup) {
    safe.cleanup = {
      quiescent: Boolean(explicitCleanup.quiescent),
      cleanupComplete: Boolean(explicitCleanup.cleanupComplete),
      retainedPaths: [...explicitCleanup.retainedPaths]
    };
  }
  return safe;
}

function assertSignalNotAborted(signal) {
  if (signal === undefined || signal === null) return;
  if (typeof signal !== 'object' || typeof signal.aborted !== 'boolean') {
    throw datasetError('RESTORE_DATASET_IO_FAILED');
  }
  if (signal.aborted) {
    throw datasetError('RESTORE_CANCELLED');
  }
}

function resolveLimits(limits) {
  if (limits === undefined || limits === null) {
    return {
      maxEntries: MAX_TOTAL_ENTRIES,
      maxFileBytes: MAX_FILE_BYTES,
      maxTotalBytes: MAX_TOTAL_BYTES
    };
  }
  if (typeof limits !== 'object' || Array.isArray(limits)) {
    throw datasetError('RESTORE_LIMIT_EXCEEDED');
  }
  let maxEntries = MAX_TOTAL_ENTRIES;
  if (limits.maxEntries !== undefined) {
    if (!Number.isSafeInteger(limits.maxEntries) || limits.maxEntries < 0) {
      throw datasetError('RESTORE_LIMIT_EXCEEDED');
    }
    maxEntries = Math.min(MAX_TOTAL_ENTRIES, limits.maxEntries);
  }
  let maxFileBytes = MAX_FILE_BYTES;
  const fileBytesInput = limits.maxFileBytes !== undefined ? limits.maxFileBytes : limits.maxEntryBytes;
  if (fileBytesInput !== undefined) {
    if (!Number.isSafeInteger(fileBytesInput) || fileBytesInput < 0) {
      throw datasetError('RESTORE_LIMIT_EXCEEDED');
    }
    maxFileBytes = Math.min(MAX_FILE_BYTES, fileBytesInput);
  }
  let maxTotalBytes = MAX_TOTAL_BYTES;
  if (limits.maxTotalBytes !== undefined) {
    if (!Number.isSafeInteger(limits.maxTotalBytes) || limits.maxTotalBytes < 0) {
      throw datasetError('RESTORE_LIMIT_EXCEEDED');
    }
    maxTotalBytes = Math.min(MAX_TOTAL_BYTES, limits.maxTotalBytes);
  }
  return { maxEntries, maxFileBytes, maxTotalBytes };
}

function checkSafeEntryName(name) {
  if (typeof name !== 'string' || name.length === 0) {
    throw datasetError('RESTORE_DATASET_IO_FAILED');
  }
  try {
    return assertSafeEntryName(name);
  } catch (_) {
    throw datasetError('RESTORE_DATASET_IO_FAILED');
  }
}

function assertSafeScratchParent(scratchParent, fsImpl) {
  if (typeof scratchParent !== 'string' || scratchParent.length === 0) {
    throw datasetError('RESTORE_DATASET_IO_FAILED');
  }
  if (!path.isAbsolute(scratchParent) || path.resolve(scratchParent) !== scratchParent) {
    throw datasetError('RESTORE_DATASET_IO_FAILED');
  }
  let stat;
  try {
    stat = fsImpl.lstatSync(scratchParent);
  } catch (_) {
    throw datasetError('RESTORE_DATASET_IO_FAILED');
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw datasetError('RESTORE_DATASET_IO_FAILED');
  }
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
    throw datasetError('RESTORE_DATASET_IO_FAILED');
  }
  if ((stat.mode & 0o077) !== 0) {
    throw datasetError('RESTORE_DATASET_IO_FAILED');
  }
  let real;
  try {
    real = fsImpl.realpathSync(scratchParent);
  } catch (_) {
    throw datasetError('RESTORE_DATASET_IO_FAILED');
  }
  if (real !== scratchParent) {
    throw datasetError('RESTORE_DATASET_IO_FAILED');
  }
}

function createPreparedEntry(name, size, sha256, readBufferFn, openReadStreamFn) {
  const entry = {
    name,
    size,
    sha256
  };
  Object.defineProperty(entry, 'buffer', {
    enumerable: false,
    configurable: true,
    get() {
      return readBufferFn(name);
    }
  });
  Object.defineProperty(entry, 'openReadStream', {
    enumerable: false,
    configurable: true,
    writable: true,
    value: options => openReadStreamFn(name, options)
  });
  return entry;
}

function assertOwnedFileStat(stat, record) {
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 ||
      (typeof process.getuid === 'function' && stat.uid !== process.getuid()) ||
      (stat.mode & 0o077) !== 0 ||
      stat.dev !== record.dev || stat.ino !== record.ino ||
      stat.size !== record.size) {
    throw datasetError('RESTORE_DATASET_IO_FAILED');
  }
}

function writeBufferInChunks(fsImpl, fd, buf) {
  let bytesWritten = 0;
  while (bytesWritten < buf.length) {
    const chunkLength = Math.min(CHUNK_BYTES, buf.length - bytesWritten);
    const written = fsImpl.writeSync(fd, buf, bytesWritten, chunkLength, bytesWritten);
    if (typeof written !== 'number' || written <= 0) {
      throw datasetError('RESTORE_DATASET_IO_FAILED');
    }
    bytesWritten += written;
  }
}

function readBufferInChunks(fsImpl, fd, expectedSize) {
  const buf = Buffer.alloc(expectedSize);
  let bytesRead = 0;
  while (bytesRead < expectedSize) {
    const chunkLength = Math.min(CHUNK_BYTES, expectedSize - bytesRead);
    const count = fsImpl.readSync(fd, buf, bytesRead, chunkLength, bytesRead);
    if (typeof count !== 'number' || count <= 0) {
      throw datasetError('RESTORE_DATASET_IO_FAILED');
    }
    bytesRead += count;
  }
  return buf;
}

function cleanupFailedAllocation(fsImpl, filePath, capturedIdentity, closeSucceeded) {
  if (!closeSucceeded) {
    return {
      quiescent: false,
      cleanupComplete: false,
      retainedPaths: [filePath]
    };
  }
  if (!capturedIdentity) return { quiescent: true, cleanupComplete: false, retainedPaths: [filePath] };
  try {
    const current = fsImpl.lstatSync(filePath);
    if (current.isFile() && !current.isSymbolicLink() &&
        current.dev === capturedIdentity.dev && current.ino === capturedIdentity.ino &&
        (typeof process.getuid !== 'function' || current.uid === process.getuid())) {
      fsImpl.unlinkSync(filePath);
      return null;
    }
  } catch (error) { if (error.code === 'ENOENT') return null; }
  return {
    quiescent: true,
    cleanupComplete: false,
    retainedPaths: [filePath]
  };
}

async function createPreparedRestoreDataset({ scratchParent, signal, limits, fsImpl = fs } = {}) {
  let subrootPath = null;
  let subrootDev = null;
  let subrootIno = null;
  let subrootCreated = false;

  function assertSubrootValid() {
    let stat;
    try {
      stat = fsImpl.lstatSync(subrootPath);
    } catch (_) {
      throw datasetError('RESTORE_DATASET_IO_FAILED');
    }
    if (!stat.isDirectory() || stat.isSymbolicLink() ||
        (typeof process.getuid === 'function' && stat.uid !== process.getuid()) ||
        (stat.mode & 0o077) !== 0 ||
        stat.dev !== subrootDev || stat.ino !== subrootIno) {
      throw datasetError('RESTORE_DATASET_IO_FAILED');
    }
    let real;
    try {
      real = fsImpl.realpathSync(subrootPath);
    } catch (_) {
      throw datasetError('RESTORE_DATASET_IO_FAILED');
    }
    if (real !== subrootPath) {
      throw datasetError('RESTORE_DATASET_IO_FAILED');
    }
  }

  try {
    assertSignalNotAborted(signal);
    assertSafeScratchParent(scratchParent, fsImpl);
    const resolvedLimits = resolveLimits(limits);

    const randomSuffix = crypto.randomBytes(16).toString('hex');
    subrootPath = path.join(scratchParent, `prepared-${randomSuffix}`);

    fsImpl.mkdirSync(subrootPath, { mode: 0o700 });
    subrootCreated = true;
    const initialSubrootStat = fsImpl.lstatSync(subrootPath);
    subrootDev = initialSubrootStat.dev;
    subrootIno = initialSubrootStat.ino;

    const subrootStat = fsImpl.lstatSync(subrootPath);
    if (!subrootStat.isDirectory() || subrootStat.isSymbolicLink() ||
        subrootStat.dev !== subrootDev || subrootStat.ino !== subrootIno ||
        (typeof process.getuid === 'function' && subrootStat.uid !== process.getuid()) ||
        (subrootStat.mode & 0o077) !== 0) {
      throw datasetError('RESTORE_DATASET_IO_FAILED');
    }
    const realSubroot = fsImpl.realpathSync(subrootPath);
    if (realSubroot !== subrootPath) {
      throw datasetError('RESTORE_DATASET_IO_FAILED');
    }
    assertSignalNotAborted(signal);

    const entries = new Map();
    const ownedFiles = new Map();
    let currentTotalBytes = 0;
    let fileCounter = 0;
      let activeWriters = 0;
      let activeReaders = 0;
      const activeIngestions = new Set();
      const activeReaderHandles = new Set();
      let operationsClosePromise = null;
      let isClosed = false;
    let closedOutcome = null;
    let unsettledDescriptors = false;

    function onReaderRegistered(reader) {
      activeReaderHandles.add(reader);
      const rec = entries.get(reader.name);
      rec.activeAsyncReaders = (rec.activeAsyncReaders || 0) + 1;
    }

    function onReaderDeregistered(reader) {
      activeReaderHandles.delete(reader);
      const rec = entries.get(reader.name);
      rec.activeAsyncReaders--;
    }

    async function openReadStream(rawName, { signal: callSignal } = {}) {
      const name = checkSafeEntryName(rawName);
      const record = entries.get(name);
      return createPreparedReadStream({
        name,
        record,
        fsImpl,
        signal: callSignal,
        storeSignal: signal,
        isClosed: () => isClosed,
        assertSubrootValid,
        closeDescriptor,
        assertOwnedFileStat,
        datasetError,
        onReaderRegistered,
        onReaderDeregistered,
        recordUnsettledDescriptor: () => { unsettledDescriptors = true; }
      });
    }

    function closeDescriptor(fd) {
      try { fsImpl.closeSync(fd); }
      catch (_) { unsettledDescriptors = true; throw datasetError('RESTORE_DATASET_UNSETTLED'); }
    }

    function failedAllocation(file, identity, closeSucceeded) {
      if (!ownedFiles.has(file)) return null;
      try {
        assertSubrootValid();
        const outcome = cleanupFailedAllocation(fsImpl, file, identity, closeSucceeded);
        if (!outcome) ownedFiles.delete(file);
        return outcome;
      } catch (_) {
        return { quiescent: !unsettledDescriptors, cleanupComplete: false, retainedPaths: [file] };
      }
    }

    function readBuffer(rawName) {
      assertSignalNotAborted(signal);
      if (isClosed) {
        throw datasetError('RESTORE_DATASET_IO_FAILED');
      }
      assertSubrootValid();
      const name = checkSafeEntryName(rawName);
      const record = entries.get(name);
      if (!record) {
        throw datasetError('RESTORE_DATASET_IO_FAILED');
      }

      activeReaders++;
      let fd = null;
      let closeErr = null;
      let caughtErr = null;
      try {
        const flags = fsImpl.constants.O_RDONLY | fsImpl.constants.O_NOFOLLOW;
        fd = fsImpl.openSync(record.filePath, flags);
        const stat = fsImpl.fstatSync(fd);
        assertOwnedFileStat(stat, record);

        const buf = readBufferInChunks(fsImpl, fd, record.size);

        const digest = crypto.createHash('sha256').update(buf).digest('hex');
        if (digest !== record.sha256) {
          throw datasetError('RESTORE_DATASET_IO_FAILED');
        }

        return buf;
      } catch (err) {
        caughtErr = projectIoError(err);
      } finally {
        if (fd !== null) {
          try {
            closeDescriptor(fd);
          } catch (cErr) {
            closeErr = cErr;
          }
        }
        activeReaders--;
        if (closeErr) {
          const closeCleanup = { quiescent: false, cleanupComplete: false, retainedPaths: [record.filePath] };
          caughtErr = caughtErr
            ? projectIoError(caughtErr, closeCleanup)
            : projectIoError(closeErr, closeCleanup);
        }
        if (caughtErr) {
          throw caughtErr;
        }
      }
    }

    function assertNoConcurrentMutation() {
      if (activeWriters > 0 || activeIngestions.size > 0) {
        throw datasetError('RESTORE_DATASET_IO_FAILED');
      }
    }

    const putStream = createPreparedStreamWriter({
      fsImpl,
      path,
      signal,
      isClosed: () => isClosed,
      hasConcurrentMutation: () => activeWriters > 0 || activeIngestions.size > 0,
      reserveWriter: () => { activeWriters++; },
      releaseWriter: () => { activeWriters--; },
      activeIngestions,
      assertSignalNotAborted,
      assertSubrootValid,
      checkSafeEntryName,
      entries,
      limits: resolvedLimits,
      currentTotalBytes: () => currentTotalBytes,
      addTotalBytes: size => { currentTotalBytes += size; },
      nextFilePath: () => path.join(subrootPath, `${String(++fileCounter).padStart(8, '0')}.bin`),
      ownedFiles,
      closeDescriptor,
      assertOwnedFileStat,
      datasetError,
      projectIoError,
      failedAllocation,
      createEntry: (n, sz, h, rb) => createPreparedEntry(n, sz, h, rb, openReadStream),
      readBuffer
    });

    function get(rawName) {
      if (isClosed) {
        throw datasetError('RESTORE_DATASET_IO_FAILED');
      }
      assertSubrootValid();
      const name = checkSafeEntryName(rawName);
      const record = entries.get(name);
      if (!record) {
        throw datasetError('RESTORE_DATASET_IO_FAILED');
      }
      return record.entry;
    }

    async function put(rawName, buffer) {
      assertSignalNotAborted(signal);
      if (isClosed) {
        throw datasetError('RESTORE_DATASET_IO_FAILED');
      }
      assertNoConcurrentMutation();
      assertSubrootValid();
      const name = checkSafeEntryName(rawName);
      if (entries.has(name)) {
        throw datasetError('RESTORE_DATASET_IO_FAILED');
      }
      if (!buffer || (!Buffer.isBuffer(buffer) && !(buffer instanceof Uint8Array))) {
        throw datasetError('RESTORE_DATASET_IO_FAILED');
      }
      const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);

      if (entries.size + 1 > resolvedLimits.maxEntries) {
        throw datasetError('RESTORE_LIMIT_EXCEEDED');
      }
      if (buf.length > resolvedLimits.maxFileBytes) {
        throw datasetError('RESTORE_LIMIT_EXCEEDED');
      }
      if (currentTotalBytes + buf.length > resolvedLimits.maxTotalBytes) {
        throw datasetError('RESTORE_LIMIT_EXCEEDED');
      }

      activeWriters++;
      let filePath = null;
      let fd = null;
      let capturedIdentity = null;
      let closeSucceeded = false;
      try {
        assertSignalNotAborted(signal);
        assertSubrootValid();
        fileCounter++;
        const fileName = `${String(fileCounter).padStart(8, '0')}.bin`;
        filePath = path.join(subrootPath, fileName);

        const openFlags = fsImpl.constants.O_CREAT | fsImpl.constants.O_EXCL | fsImpl.constants.O_WRONLY | fsImpl.constants.O_NOFOLLOW;
        fd = fsImpl.openSync(filePath, openFlags, 0o600);
        ownedFiles.set(filePath, null);
        const initialStat = fsImpl.fstatSync(fd);
        capturedIdentity = { dev: initialStat.dev, ino: initialStat.ino };
        ownedFiles.set(filePath, capturedIdentity);
        if (!initialStat.isFile() || initialStat.nlink !== 1 ||
            (typeof process.getuid === 'function' && initialStat.uid !== process.getuid()) ||
            (initialStat.mode & 0o077) !== 0) {
          throw datasetError('RESTORE_DATASET_IO_FAILED');
        }

        writeBufferInChunks(fsImpl, fd, buf);
        fsImpl.fchmodSync(fd, 0o600);
        const closing = fd; fd = null;
        closeDescriptor(closing);
        closeSucceeded = true;

        assertSubrootValid();

        const stat = fsImpl.lstatSync(filePath);
        assertOwnedFileStat(stat, { dev: capturedIdentity.dev, ino: capturedIdentity.ino, size: buf.length });

        const sha256 = crypto.createHash('sha256').update(buf).digest('hex');

        assertSignalNotAborted(signal);
        if (isClosed) {
          throw datasetError('RESTORE_DATASET_IO_FAILED');
        }

        const record = {
          filePath,
          dev: stat.dev,
          ino: stat.ino,
          size: buf.length,
          sha256
        };
        ownedFiles.set(filePath, { dev: stat.dev, ino: stat.ino });
        currentTotalBytes += buf.length;

        const entry = createPreparedEntry(name, buf.length, sha256, readBuffer, openReadStream);
        record.entry = entry;
        entries.set(name, record);

        return entry;
      } catch (err) {
        if (fd !== null) {
          const closing = fd; fd = null;
          try {
            closeDescriptor(closing);
            closeSucceeded = true;
          } catch (_) {}
        }
        const failureCleanup = failedAllocation(filePath, capturedIdentity, closeSucceeded);
        throw projectIoError(err, failureCleanup);
      } finally {
        activeWriters--;
      }
    }

    async function replace(rawName, buffer) {
      assertSignalNotAborted(signal);
      if (isClosed) {
        throw datasetError('RESTORE_DATASET_IO_FAILED');
      }
      assertNoConcurrentMutation();
      assertSubrootValid();
      const name = checkSafeEntryName(rawName);
      const existing = entries.get(name);
      if (!existing) {
        throw datasetError('RESTORE_DATASET_IO_FAILED');
      }
      if (existing.activeAsyncReaders > 0) {
        throw datasetError('RESTORE_DATASET_IO_FAILED');
      }
      if (!buffer || (!Buffer.isBuffer(buffer) && !(buffer instanceof Uint8Array))) {
        throw datasetError('RESTORE_DATASET_IO_FAILED');
      }
      const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);

      if (buf.length > resolvedLimits.maxFileBytes) {
        throw datasetError('RESTORE_LIMIT_EXCEEDED');
      }
      const newTotalBytes = currentTotalBytes - existing.size + buf.length;
      if (newTotalBytes > resolvedLimits.maxTotalBytes) {
        throw datasetError('RESTORE_LIMIT_EXCEEDED');
      }

      const oldFilePath = existing.filePath;

      activeWriters++;
      let tempPath = null;
      let fd = null;
      let capturedIdentity = null;
      let closeSucceeded = false;
      try {
        assertSignalNotAborted(signal);
        assertSubrootValid();
        const oldStat = fsImpl.lstatSync(oldFilePath);
        assertOwnedFileStat(oldStat, existing);
        fileCounter++;
        const tempFileName = `${String(fileCounter).padStart(8, '0')}.bin`;
        tempPath = path.join(subrootPath, tempFileName);

        const openFlags = fsImpl.constants.O_CREAT | fsImpl.constants.O_EXCL | fsImpl.constants.O_WRONLY | fsImpl.constants.O_NOFOLLOW;
        fd = fsImpl.openSync(tempPath, openFlags, 0o600);
        ownedFiles.set(tempPath, null);
        const initialStat = fsImpl.fstatSync(fd);
        capturedIdentity = { dev: initialStat.dev, ino: initialStat.ino };
        ownedFiles.set(tempPath, capturedIdentity);
        if (!initialStat.isFile() || initialStat.nlink !== 1 ||
            (typeof process.getuid === 'function' && initialStat.uid !== process.getuid()) ||
            (initialStat.mode & 0o077) !== 0) {
          throw datasetError('RESTORE_DATASET_IO_FAILED');
        }

        writeBufferInChunks(fsImpl, fd, buf);
        fsImpl.fchmodSync(fd, 0o600);
        const closing = fd; fd = null;
        closeDescriptor(closing);
        closeSucceeded = true;

        assertSubrootValid();

        const tempStat = fsImpl.lstatSync(tempPath);
        assertOwnedFileStat(tempStat, { dev: capturedIdentity.dev, ino: capturedIdentity.ino, size: buf.length });

        const sha256 = crypto.createHash('sha256').update(buf).digest('hex');

        assertSignalNotAborted(signal);
        if (isClosed) {
          throw datasetError('RESTORE_DATASET_IO_FAILED');
        }

        const recheckOld = fsImpl.lstatSync(oldFilePath);
        assertOwnedFileStat(recheckOld, existing);

        fsImpl.renameSync(tempPath, oldFilePath);

        ownedFiles.delete(tempPath);
        ownedFiles.set(oldFilePath, { dev: capturedIdentity.dev, ino: capturedIdentity.ino });
        currentTotalBytes = newTotalBytes;

        const newEntry = createPreparedEntry(name, buf.length, sha256, readBuffer, openReadStream);
        existing.entry = newEntry;
        existing.dev = capturedIdentity.dev;
        existing.ino = capturedIdentity.ino;
        existing.size = buf.length;
        existing.sha256 = sha256;

        return newEntry;
      } catch (err) {
        if (fd !== null) {
          const closing = fd; fd = null;
          try {
            closeDescriptor(closing);
            closeSucceeded = true;
          } catch (_) {}
        }
        const failureCleanup = failedAllocation(tempPath, capturedIdentity, closeSucceeded);
        throw projectIoError(err, failureCleanup);
      } finally {
        activeWriters--;
      }
    }

    function unsettledOutcome() {
      closedOutcome = {
        quiescent: false,
        cleanupComplete: false,
        retainedPaths: [...ownedFiles.keys(), subrootPath]
      };
      return closedOutcome;
    }

    async function cleanupStoreFiles() {
      try {
        assertSubrootValid();
      } catch (_) {
        let absent = false;
        try { fsImpl.lstatSync(subrootPath); } catch (error) { absent = error.code === 'ENOENT'; }
        closedOutcome = {
          quiescent: true,
          cleanupComplete: absent,
          retainedPaths: absent ? [] : [...ownedFiles.keys(), subrootPath]
        };
        return closedOutcome;
      }

      const retainedPaths = [];

      for (const [filePath, owned] of ownedFiles.entries()) {
        try {
          const stat = fsImpl.lstatSync(filePath);
          if (!owned || stat.isSymbolicLink() || (typeof process.getuid === 'function' && stat.uid !== process.getuid()) ||
              stat.dev !== owned.dev || stat.ino !== owned.ino || !stat.isFile()) {
            retainedPaths.push(filePath);
            continue;
          }
          fsImpl.unlinkSync(filePath);
          ownedFiles.delete(filePath);
        } catch (err) {
          if (err && err.code === 'ENOENT') {
            ownedFiles.delete(filePath);
            continue;
          }
          retainedPaths.push(filePath);
        }
      }

      try {
        fsImpl.rmdirSync(subrootPath);
      } catch (err) {
        if (!err || err.code !== 'ENOENT') {
          retainedPaths.push(subrootPath);
        }
      }

      closedOutcome = {
        quiescent: true,
        cleanupComplete: retainedPaths.length === 0,
        retainedPaths
      };

      return closedOutcome;
    }

    async function closeActiveOperations() {
      if (operationsClosePromise) return operationsClosePromise;
      const ingestions = [...activeIngestions];
      for (const ingestion of ingestions) ingestion.cancel();
      const readers = [...activeReaderHandles];
      for (const reader of readers) reader.cancel(datasetError('RESTORE_CANCELLED'));
      const closing = (async () => {
        const operations = [
          ...ingestions.map(ingestion => ingestion.done),
          ...readers.map(reader => reader.done)
        ];
        const settled = await waitForPreparedOperations(operations);
        if (settled) {
          for (const ingestion of ingestions) activeIngestions.delete(ingestion);
          for (const reader of readers) activeReaderHandles.delete(reader);
        }
        if (!settled || activeIngestions.size > 0 || activeReaderHandles.size > 0 || unsettledDescriptors) {
          return unsettledOutcome();
        }
        return cleanupStoreFiles();
      })();
      operationsClosePromise = closing;
      try {
        return await closing;
      } finally {
        operationsClosePromise = null;
      }
    }

    async function close() {
      if (closedOutcome !== null && closedOutcome.cleanupComplete) {
        return closedOutcome;
      }
      isClosed = true;

      if (activeIngestions.size > 0 || activeReaderHandles.size > 0) return closeActiveOperations();
      if (activeWriters > 0 || activeReaders > 0 || unsettledDescriptors) return unsettledOutcome();
      return cleanupStoreFiles();
    }

    return {
      put,
      putStream,
      replace,
      get,
      readBuffer,
      openReadStream,
      close
    };
  } catch (err) {
    let cleaned = false;
    if (subrootCreated && subrootPath && subrootDev !== null && subrootIno !== null) {
      try {
        const stat = fsImpl.lstatSync(subrootPath);
        if (!stat.isSymbolicLink() && stat.isDirectory() &&
            stat.dev === subrootDev && stat.ino === subrootIno &&
            (typeof process.getuid !== 'function' || stat.uid === process.getuid())) {
          fsImpl.rmdirSync(subrootPath);
          cleaned = true;
        }
      } catch (_) {}
    }
    const outcome = {
      quiescent: true,
      cleanupComplete: subrootCreated ? cleaned : true,
      retainedPaths: subrootCreated && !cleaned ? [subrootPath] : []
    };
    throw projectIoError(err, outcome);
  }
}

module.exports = {
  createPreparedRestoreDataset
};
