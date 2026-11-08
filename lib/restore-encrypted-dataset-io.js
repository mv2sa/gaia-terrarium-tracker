'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Readable } = require('stream');

const CHUNK_BYTES = 65536;
const CEILINGS = Object.freeze({ maxEntries: 5000, maxEntryBytes: 50 * 1024 * 1024,
  maxTotalBytes: 512 * 1024 * 1024, maxCipherBytes: 512 * 1024 * 1024 });
const CODES = new Set(['RESTORE_PASSPHRASE_REQUIRED', 'RESTORE_PASSPHRASE_INVALID',
  'RESTORE_AUTHENTICATION_FAILED', 'RESTORE_ENCRYPTION_UNSUPPORTED', 'RESTORE_ARCHIVE_INVALID',
  'RESTORE_LIMIT_EXCEEDED', 'RESTORE_CANCELLED', 'RESTORE_DISK_FULL', 'RESTORE_DATASET_IO_FAILED',
  'RESTORE_DATASET_UNSETTLED', 'RESTORE_DATASET_CLEANUP_FAILED']);
const cleanupEvidence = new WeakMap();

function datasetFailure(code) {
  return Object.assign(new Error(`Encrypted restore could not complete (${code}).`), { code });
}

function projectDatasetFailure(error) {
  const code = error?.code === 'ENOSPC' ? 'RESTORE_DISK_FULL'
    : CODES.has(error?.code) ? error.code : 'RESTORE_DATASET_IO_FAILED';
  const safe = datasetFailure(code), cleanup = error && cleanupEvidence.get(error);
  if (cleanup) { safe.cleanup = cleanup; cleanupEvidence.set(safe, cleanup); }
  return safe;
}

function attachDatasetCleanup(error, outcome) {
  const safe = projectDatasetFailure(error);
  safe.cleanup = Object.freeze({ ...outcome, retainedPaths: Object.freeze([...outcome.retainedPaths]) });
  cleanupEvidence.set(safe, safe.cleanup);
  return safe;
}

function checkDatasetSignal(signal) {
  if (signal !== undefined && (!signal || typeof signal.aborted !== 'boolean' ||
      typeof signal.addEventListener !== 'function' || typeof signal.removeEventListener !== 'function')) {
    throw datasetFailure('RESTORE_ARCHIVE_INVALID');
  }
  if (signal?.aborted) throw datasetFailure('RESTORE_CANCELLED');
}

function datasetLimits(limits = {}) {
  const result = { ...CEILINGS };
  for (const [key, ceiling] of Object.entries(CEILINGS)) {
    if (limits[key] === undefined) continue;
    if (!Number.isSafeInteger(limits[key]) || limits[key] < 0 || limits[key] > ceiling) {
      throw datasetFailure('RESTORE_LIMIT_EXCEEDED');
    }
    result[key] = limits[key];
  }
  return result;
}

function sameFile(left, right) {
  return ['dev', 'ino', 'size', 'nlink', 'uid', 'mtimeMs', 'ctimeMs'].every(key => left[key] === right[key]);
}

function snapshotFileStat(stat) {
  return {
    dev: stat.dev,
    ino: stat.ino,
    size: stat.size,
    nlink: stat.nlink,
    uid: stat.uid,
    mode: stat.mode,
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs
  };
}

function privateDirectory(file, fsImpl = fs) {
  const stat = fsImpl.lstatSync(file);
  if (typeof file !== 'string' || !path.isAbsolute(file) || path.resolve(file) !== file ||
      !stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid() ||
      (stat.mode & 0o077) !== 0 || fsImpl.realpathSync(file) !== file) throw datasetFailure('RESTORE_DATASET_IO_FAILED');
  return stat;
}

function hashDescriptor(fd, size, fsImpl, signal) {
  const hash = crypto.createHash('sha256');
  const bytes = Buffer.alloc(Math.min(CHUNK_BYTES, size));
  for (let offset = 0; offset < size;) {
    checkDatasetSignal(signal);
    const wanted = Math.min(bytes.length, size - offset);
    const count = fsImpl.readSync(fd, bytes, 0, wanted, offset);
    if (count !== wanted) throw datasetFailure('RESTORE_ARCHIVE_INVALID');
    hash.update(bytes.subarray(0, count)); offset += count;
  }
  return hash.digest('hex');
}

function createQuarantine(scratchParent, fsImpl = fs) {
  privateDirectory(scratchParent, fsImpl);
  const root = fsImpl.mkdtempSync(path.join(scratchParent, 'encrypted-restore-'));
  let rootStat;
  try { rootStat = fsImpl.lstatSync(root); }
  catch (error) {
    // mkdtemp already creates a private directory. If its first identity probe
    // fails, retain that allocation rather than chmod/delete an unproven path.
    throw attachDatasetCleanup(error, { quiescent: true, cleanupComplete: false, retainedPaths: [root] });
  }
  const files = new Map(), active = new Set();
  let closed = false, unsettled = false, closePromise, flushPromise;
  const assertRoot = () => {
    const stat = privateDirectory(root, fsImpl);
    if (stat.dev !== rootStat.dev || stat.ino !== rootStat.ino) throw datasetFailure('RESTORE_DATASET_IO_FAILED');
  };
  const assertOpen = () => {
    if (closed) throw datasetFailure('RESTORE_DATASET_IO_FAILED');
    assertRoot();
  };
  function closeFd(fd) {
    try { fsImpl.closeSync(fd); }
    catch (_) { unsettled = true; throw datasetFailure('RESTORE_DATASET_UNSETTLED'); }
  }
  function createFile() {
    assertOpen();
    const file = path.join(root, String(files.size).padStart(6, '0'));
    const fd = fsImpl.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL |
      fs.constants.O_NOFOLLOW, 0o600);
    const item = { file, stat: null, sha256: null, size: 0 };
    files.set(file, item);
    try { item.stat = snapshotFileStat(fsImpl.fstatSync(fd)); }
    catch (error) { closeFd(fd); throw error; }
    return { item, fd };
  }
  function capture(item, fd, size, sha256) {
    const stat = fsImpl.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size !== size || stat.ino !== item.stat.ino ||
        stat.dev !== item.stat.dev) throw datasetFailure('RESTORE_DATASET_IO_FAILED');
    item.stat = snapshotFileStat(stat); item.size = size; item.sha256 = sha256;
  }
  function assertFlushActive(signal) {
    checkDatasetSignal(signal);
    if (closed) throw datasetFailure('RESTORE_CANCELLED');
    assertRoot();
  }
  function assertFlushFileStat(item, stat) {
    if (!stat.isFile() || stat.isSymbolicLink() || !sameFile(stat, item.stat) ||
        stat.size !== item.size || (stat.mode & 0o777) !== (item.stat.mode & 0o777)) {
      throw datasetFailure('RESTORE_DATASET_IO_FAILED');
    }
  }
  function flushAll(signal) {
    if (flushPromise) return flushPromise;
    try { assertFlushActive(signal); }
    catch (error) { return Promise.reject(error); }

    let resolveFlush, rejectFlush;
    flushPromise = new Promise((resolve, reject) => {
      resolveFlush = resolve;
      rejectFlush = reject;
    });
    flushPromise.catch(() => {});

    const flush = async () => {
      let completed = 0;
      for (const item of files.values()) {
        assertFlushActive(signal);
        let fd;
        let failure;
        try {
          const pathStat = fsImpl.lstatSync(item.file);
          assertFlushFileStat(item, pathStat);
          fd = fsImpl.openSync(item.file, fsImpl.constants.O_RDONLY | fsImpl.constants.O_NOFOLLOW);
          const initial = fsImpl.fstatSync(fd);
          assertFlushFileStat(item, initial);
          if (hashDescriptor(fd, item.size, fsImpl, signal) !== item.sha256) {
            throw datasetFailure('RESTORE_DATASET_IO_FAILED');
          }
          const beforeSync = fsImpl.fstatSync(fd);
          assertFlushFileStat(item, beforeSync);
          assertFlushActive(signal);
          fsImpl.fsyncSync(fd);
          const afterSync = fsImpl.fstatSync(fd);
          assertFlushFileStat(item, afterSync);
          const afterPathStat = fsImpl.lstatSync(item.file);
          assertFlushFileStat(item, afterPathStat);
          // All snapshots match the same captured identity, size and timestamps;
          // pairwise equality is already implied by these ownership checks.
        } catch (error) {
          failure = projectDatasetFailure(error);
        }
        if (fd !== undefined) {
          try { closeFd(fd); }
          catch (error) { failure ||= error; }
        }
        if (failure) throw failure;

        assertFlushActive(signal);
        completed++;
        if (completed < files.size) await new Promise(resolve => setImmediate(resolve));
      }
    };

    flush().then(resolveFlush, rejectFlush);
    return flushPromise;
  }
  function openFile(item) {
    assertOpen();
    const fd = fsImpl.openSync(item.file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const stat = fsImpl.fstatSync(fd);
      if (!stat.isFile() || !sameFile(stat, item.stat)) throw datasetFailure('RESTORE_DATASET_IO_FAILED');
      return fd;
    } catch (error) { closeFd(fd); throw error; }
  }
  function readBuffer(item, signal) {
    checkDatasetSignal(signal);
    const fd = openFile(item);
    let failure;
    try {
      const bytes = Buffer.alloc(item.size);
      for (let offset = 0; offset < bytes.length;) {
        checkDatasetSignal(signal);
        const wanted = Math.min(CHUNK_BYTES, bytes.length - offset);
        const count = fsImpl.readSync(fd, bytes, offset, wanted, offset);
        if (count !== wanted) throw datasetFailure('RESTORE_DATASET_IO_FAILED');
        offset += count;
      }
      if (!sameFile(fsImpl.fstatSync(fd), item.stat) ||
          crypto.createHash('sha256').update(bytes).digest('hex') !== item.sha256) throw datasetFailure('RESTORE_DATASET_IO_FAILED');
      return bytes;
    } catch (error) { failure = projectDatasetFailure(error); throw failure; }
    finally {
      try { closeFd(fd); }
      catch (error) { throw attachDatasetCleanup(failure || error, { quiescent: false, cleanupComplete: false, retainedPaths: [root] }); }
    }
  }
  function openStream(item, signal) {
    checkDatasetSignal(signal);
    const fd = openFile(item), hash = crypto.createHash('sha256');
    try {
      if (hashDescriptor(fd, item.size, fsImpl, signal) !== item.sha256 || !sameFile(fsImpl.fstatSync(fd), item.stat)) {
        throw datasetFailure('RESTORE_DATASET_IO_FAILED');
      }
    } catch (error) {
      try { closeFd(fd); }
      catch (_) { throw attachDatasetCleanup(error, { quiescent: false, cleanupComplete: false, retainedPaths: [root] }); }
      throw error;
    }
    let offset = 0;
    const stream = new Readable({ highWaterMark: CHUNK_BYTES,
      read() {
        try {
          checkDatasetSignal(signal);
          if (offset === item.size) {
            if (!sameFile(fsImpl.fstatSync(fd), item.stat) || hash.digest('hex') !== item.sha256) {
              throw datasetFailure('RESTORE_DATASET_IO_FAILED');
            }
            this.push(null); return;
          }
          const bytes = Buffer.alloc(Math.min(CHUNK_BYTES, item.size - offset));
          const count = fsImpl.readSync(fd, bytes, 0, bytes.length, offset);
          if (count !== bytes.length) throw datasetFailure('RESTORE_DATASET_IO_FAILED');
          offset += count; hash.update(bytes); this.push(bytes);
        } catch (error) { this.destroy(projectDatasetFailure(error)); }
      },
      destroy(error, callback) {
        signal?.removeEventListener('abort', abort);
        try { closeFd(fd); } catch (failure) { error ||= failure; }
        callback(error ? projectDatasetFailure(error) : null);
      }
    });
    const abort = () => stream.destroy(datasetFailure('RESTORE_CANCELLED'));
    const done = new Promise(resolve => stream.once('close', resolve));
    const record = { stream, done }; active.add(record);
    done.then(() => active.delete(record));
    stream.on('error', () => {});
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    return stream;
  }
  function close() {
    if (closePromise) return closePromise;
    closed = true;
    closePromise = (async () => {
      if (flushPromise) {
        try { await flushPromise; } catch (_) {}
      }
      for (const record of active) record.stream.destroy(datasetFailure('RESTORE_CANCELLED'));
      await Promise.all([...active].map(record => record.done));
      if (unsettled) return Object.freeze({ quiescent: false, cleanupComplete: false, retainedPaths: Object.freeze([root]) });
      const retained = [];
      try { assertRoot(); }
      catch (_) { return Object.freeze({ quiescent: true, cleanupComplete: false, retainedPaths: Object.freeze([root]) }); }
      for (const item of files.values()) {
        try {
          const stat = fsImpl.lstatSync(item.file);
          if (!item.stat || stat.dev !== item.stat.dev || stat.ino !== item.stat.ino || stat.isSymbolicLink()) {
            throw datasetFailure('RESTORE_DATASET_CLEANUP_FAILED');
          }
          fsImpl.unlinkSync(item.file);
        } catch (error) { if (error.code !== 'ENOENT') retained.push(item.file); }
      }
      try { fsImpl.rmdirSync(root); }
      catch (error) { if (error.code !== 'ENOENT') retained.push(root); }
      return Object.freeze({ quiescent: true, cleanupComplete: retained.length === 0, retainedPaths: Object.freeze(retained) });
    })();
    closePromise.then(outcome => { if (outcome.quiescent && !outcome.cleanupComplete) closePromise = undefined; });
    return closePromise;
  }
  return { root, createFile, capture, closeFd, readBuffer, openStream, flushAll, close };
}

module.exports = { CHUNK_BYTES, datasetFailure, projectDatasetFailure, checkDatasetSignal,
  datasetLimits, sameFile, privateDirectory, hashDescriptor, createQuarantine, attachDatasetCleanup };
