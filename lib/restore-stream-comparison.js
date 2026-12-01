'use strict';

const crypto = require('crypto');
const { datasetFailure } = require('./restore-encrypted-dataset-io');

const CHUNK_BYTES = 65536;
const trustedOutcomes = new WeakMap();

function safeError(error) {
  if (error?.code === 'RESTORE_CANCELLED') return datasetFailure('RESTORE_CANCELLED');
  if (error?.code === 'RESTORE_DATASET_UNSETTLED') return datasetFailure('RESTORE_DATASET_UNSETTLED');
  return datasetFailure('RESTORE_DATASET_IO_FAILED');
}

function snapshot(stat) {
  return {
    dev: stat.dev,
    ino: stat.ino,
    nlink: stat.nlink,
    uid: stat.uid,
    mode: stat.mode,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs
  };
}

function matchesSnapshot(stat, expected) {
  return stat.dev === expected.dev && stat.ino === expected.ino && stat.nlink === expected.nlink &&
    stat.uid === expected.uid && stat.mode === expected.mode && stat.size === expected.size &&
    stat.mtimeMs === expected.mtimeMs && stat.ctimeMs === expected.ctimeMs;
}

function readDigest(fs, fd, size) {
  const hash = crypto.createHash('sha256');
  const chunk = Buffer.alloc(CHUNK_BYTES);
  let totalRead = 0;
  while (totalRead < size) {
    const wanted = Math.min(chunk.length, size - totalRead);
    const count = fs.readSync(fd, chunk, 0, wanted, totalRead);
    if (!Number.isInteger(count) || count <= 0 || count > wanted) {
      throw datasetFailure('RESTORE_DATASET_IO_FAILED');
    }
    hash.update(chunk.subarray(0, count));
    totalRead += count;
  }
  return hash.digest('hex');
}

function getRestoreStreamComparisonCleanup(error) {
  return error && (typeof error === 'object' || typeof error === 'function')
    ? trustedOutcomes.get(error)
    : undefined;
}

function attachOutcome(error, { quiescent, cleanupComplete }) {
  const safe = safeError(error);
  trustedOutcomes.set(safe, Object.freeze({ quiescent, cleanupComplete, published: false, retainedPaths: Object.freeze([]) }));
  return safe;
}

async function comparePreparedEntryToTarget({ fs, targetPath, preparedEntry, allowObservationAppend = false }) {
  let fd;
  let result = false;
  let failure = null;
  let cleanupComplete = true;
  try {
    const noFollow = fs.constants?.O_NOFOLLOW;
    if (!Number.isInteger(noFollow) || noFollow === 0) throw datasetFailure('RESTORE_DATASET_IO_FAILED');
    try {
      fd = fs.openSync(targetPath, fs.constants.O_RDONLY | noFollow | (fs.constants.O_NONBLOCK || 0));
    } catch (error) {
      if (error?.code === 'ENOENT') {
        fd = undefined;
      } else {
        throw error;
      }
    }
    if (fd !== undefined) {
      const initialStat = fs.fstatSync(fd);
      const prefix = allowObservationAppend && Number.isSafeInteger(preparedEntry.size) &&
        preparedEntry.size > 0 && initialStat.size > preparedEntry.size;
      if (initialStat.isFile() && !initialStat.isSymbolicLink() && (initialStat.size === preparedEntry.size || prefix)) {
        const initialSnapshot = snapshot(initialStat);
        const targetDigest = readDigest(fs, fd, prefix ? preparedEntry.size : initialStat.size);

        const readable = await preparedEntry.openReadStream();
        const entryHash = crypto.createHash('sha256');
        let entryBytes = 0;
        let lastByte;
        for await (const chunk of readable) {
          if (!Buffer.isBuffer(chunk) && !(chunk instanceof Uint8Array)) throw datasetFailure('RESTORE_DATASET_IO_FAILED');
          entryHash.update(chunk);
          entryBytes += chunk.length;
          if (chunk.length) lastByte = chunk[chunk.length - 1];
        }
        const entryDigest = entryHash.digest('hex');
        if (entryBytes !== preparedEntry.size || entryDigest !== preparedEntry.sha256) {
          throw datasetFailure('RESTORE_DATASET_IO_FAILED');
        }
        let separated = !prefix || lastByte === 0x0a;
        if (!separated) {
          const boundary = Buffer.alloc(1);
          if (fs.readSync(fd, boundary, 0, 1, preparedEntry.size) !== 1) throw datasetFailure('RESTORE_DATASET_IO_FAILED');
          separated = boundary[0] === 0x0a;
        }

        const finalStat = fs.fstatSync(fd);
        let pathStat;
        try { pathStat = fs.lstatSync(targetPath); }
        catch (error) {
          if (error?.code !== 'ENOENT') throw error;
        }
        if (pathStat && pathStat.isFile() && !pathStat.isSymbolicLink() &&
            matchesSnapshot(finalStat, initialSnapshot) &&
            pathStat.dev === initialSnapshot.dev && pathStat.ino === initialSnapshot.ino) {
          result = targetDigest === entryDigest && separated;
        }
      }
    }
  } catch (error) {
    failure = error;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); }
      catch (_) { cleanupComplete = false; }
    }
  }

  if (failure || !cleanupComplete) {
    const outcomeError = failure || datasetFailure('RESTORE_DATASET_UNSETTLED');
    throw attachOutcome(outcomeError, { quiescent: cleanupComplete, cleanupComplete });
  }
  return result;
}

module.exports = { comparePreparedEntryToTarget, getRestoreStreamComparisonCleanup };
