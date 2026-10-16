'use strict';

const fs = require('fs');
const path = require('path');
const { isPathInside } = require('../../../lib/auth-data-protection');

const CHUNK_SIZE = 64 * 1024;

function measureTreeLogicalBytes(dir) {
  if (!fs.existsSync(dir)) return 0;
  let total = 0;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      total += measureTreeLogicalBytes(full);
    } else if (entry.isFile()) {
      try {
        total += fs.statSync(full).size;
      } catch (_) {}
    }
  }
  return total;
}

// Centralized safe source read: regular file, lstat, O_NOFOLLOW open, root containment,
// stat + fstat identity (TOCTOU guard), preflight limits before read, chunked read bounds,
// and RAW input bytes charged.
function safeSourceRead({
  srcPath,
  relPath,
  containingRoot,
  limits,
  state,
  signal,
  startTime
}) {
  if (signal?.aborted) {
    throw Object.assign(new Error('Capture aborted by signal'), {
      code: 'BACKUP_V2_ABORTED',
      category: 'abort'
    });
  }

  if (Date.now() - startTime > limits.maxTimeMs) {
    throw Object.assign(new Error(`Capture execution timed out after ${Date.now() - startTime}ms`), {
      code: 'BACKUP_V2_TIMEOUT',
      category: 'timeout'
    });
  }

  // 1. Initial lstat check
  const lstat = fs.lstatSync(srcPath);
  if (lstat.isSymbolicLink()) {
    throw Object.assign(new Error(`Symbolic links are forbidden in backup source: ${srcPath}`), {
      code: 'BACKUP_V2_SECURITY_VIOLATION',
      category: 'symlink'
    });
  }
  if (!lstat.isFile()) {
    throw Object.assign(new Error(`Non-regular file in backup source: ${srcPath}`), {
      code: 'BACKUP_V2_SECURITY_VIOLATION',
      category: 'non_regular'
    });
  }

  // 2. Realpath root containment check
  const realSource = fs.realpathSync(srcPath);
  if (containingRoot && !isPathInside(containingRoot, realSource)) {
    throw Object.assign(new Error(`Path escapes root containment: ${srcPath} -> ${realSource}`), {
      code: 'BACKUP_V2_SECURITY_VIOLATION',
      category: 'path_traversal'
    });
  }

  // 3. Size check BEFORE opening/reading
  if (lstat.size > limits.maxFileBytes) {
    throw Object.assign(new Error(`File size quota exceeded for ${relPath}: ${lstat.size} > max ${limits.maxFileBytes}`), {
      code: 'BACKUP_V2_LIMIT_EXCEEDED',
      category: 'quota'
    });
  }
  if (state.inputReadBytes + lstat.size > limits.maxTotalBytes) {
    throw Object.assign(new Error(`Total input bytes quota exceeded for ${relPath}: ${state.inputReadBytes + lstat.size} > max ${limits.maxTotalBytes}`), {
      code: 'BACKUP_V2_LIMIT_EXCEEDED',
      category: 'quota'
    });
  }

  // 4. Open with O_NOFOLLOW to avoid symlink races
  let fd;
  try {
    fd = fs.openSync(srcPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch (err) {
    if (err.code === 'ELOOP') {
      throw Object.assign(new Error(`Symbolic link detected via O_NOFOLLOW: ${srcPath}`), {
        code: 'BACKUP_V2_SECURITY_VIOLATION',
        category: 'symlink'
      });
    }
    throw err;
  }

  try {
    const fstat = fs.fstatSync(fd);
    if (!fstat.isFile()) {
      throw Object.assign(new Error(`Non-regular file descriptor: ${srcPath}`), {
        code: 'BACKUP_V2_SECURITY_VIOLATION',
        category: 'non_regular'
      });
    }

    // TOCTOU guard: compare device and inode
    if (fstat.dev !== lstat.dev || fstat.ino !== lstat.ino) {
      throw Object.assign(new Error(`File changed or replaced while opening: ${srcPath}`), {
        code: 'BACKUP_V2_SECURITY_VIOLATION',
        category: 'toctou_violation'
      });
    }

    if (fstat.size > limits.maxFileBytes) {
      throw Object.assign(new Error(`File size quota exceeded for ${relPath}: ${fstat.size} > max ${limits.maxFileBytes}`), {
        code: 'BACKUP_V2_LIMIT_EXCEEDED',
        category: 'quota'
      });
    }

    // 5. Read in bounded chunks
    const chunks = [];
    let bytesReadTotal = 0;
    const chunkBuf = Buffer.alloc(CHUNK_SIZE);

    while (true) {
      if (signal?.aborted) {
        throw Object.assign(new Error('Capture aborted by signal'), {
          code: 'BACKUP_V2_ABORTED',
          category: 'abort'
        });
      }
      if (Date.now() - startTime > limits.maxTimeMs) {
        throw Object.assign(new Error(`Capture execution timed out after ${Date.now() - startTime}ms`), {
          code: 'BACKUP_V2_TIMEOUT',
          category: 'timeout'
        });
      }

      const n = fs.readSync(fd, chunkBuf, 0, CHUNK_SIZE, null);
      if (n === 0) break;
      bytesReadTotal += n;

      if (bytesReadTotal > limits.maxFileBytes) {
        throw Object.assign(new Error(`File grew past limit while reading: ${srcPath}`), {
          code: 'BACKUP_V2_LIMIT_EXCEEDED',
          category: 'quota'
        });
      }
      if (state.inputReadBytes + bytesReadTotal > limits.maxTotalBytes) {
        throw Object.assign(new Error(`Total bytes quota exceeded during read: ${srcPath}`), {
          code: 'BACKUP_V2_LIMIT_EXCEEDED',
          category: 'quota'
        });
      }

      chunks.push(Buffer.from(chunkBuf.subarray(0, n)));
    }

    const fileBytes = Buffer.concat(chunks);
    state.inputReadBytes += fileBytes.length;
    return fileBytes;
  } finally {
    fs.closeSync(fd);
  }
}

module.exports = {
  safeSourceRead,
  measureTreeLogicalBytes,
  CHUNK_SIZE
};
