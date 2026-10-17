'use strict';

const fs = require('fs');
const path = require('path');
const exportJobs = require('./backup-export-jobs');
const { combineExportFailures } = exportJobs;

function throwCombinedExportFailure(primaryErr, cleanupErr, scratchDir) {
  const combined = combineExportFailures(primaryErr, cleanupErr);
  if (cleanupErr !== null && cleanupErr !== undefined && combined && typeof combined === 'object') {
    combined.backupExportOwnedScratchDir = scratchDir;
  }
  if (primaryErr && typeof primaryErr === 'object') {
    for (const k of ['preflight', 'phase', 'available_bytes', 'required_bytes']) {
      if (primaryErr[k] !== undefined) combined[k] = primaryErr[k];
    }
  }
  if (combined !== null && combined !== undefined) {
    throw combined;
  }
  throw primaryErr;
}

function assertScratchDirectoryIdentity(scratchDir, identity) {
  if (!identity) {
    throw Object.assign(new Error('Scratch directory was never allocated by this job.'), {
      code: 'BACKUP_SCRATCH_UNOWNED'
    });
  }

  const currentParent = path.dirname(scratchDir);
  let resolvedParent;
  try {
    resolvedParent = fs.realpathSync(currentParent);
  } catch (err) {
    if (err && err.code === 'ENOENT') return false;
    throw err;
  }
  if (resolvedParent !== identity.canonicalParent) {
    throw Object.assign(new Error('Scratch parent directory identity mismatch.'), {
      code: 'BACKUP_SCRATCH_IDENTITY_MISMATCH'
    });
  }

  let lstat;
  try {
    lstat = fs.lstatSync(scratchDir, { bigint: true });
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return false;
    }
    throw err;
  }

  if (lstat.isSymbolicLink()) {
    throw Object.assign(new Error('Scratch path was replaced by a symbolic link.'), {
      code: 'BACKUP_SCRATCH_IDENTITY_MISMATCH'
    });
  }

  if (!lstat.isDirectory()) {
    throw Object.assign(new Error('Scratch path was replaced by a non-directory.'), {
      code: 'BACKUP_SCRATCH_IDENTITY_MISMATCH'
    });
  }

  if (BigInt(lstat.dev) !== identity.dev || BigInt(lstat.ino) !== identity.ino) {
    throw Object.assign(new Error('Scratch directory identity (dev/ino) mismatch.'), {
      code: 'BACKUP_SCRATCH_IDENTITY_MISMATCH'
    });
  }

  return true;
}

function cleanupOwnedScratchDir(scratchDir, identity) {
  try {
    const existsAndOwned = assertScratchDirectoryIdentity(scratchDir, identity);
    if (!existsAndOwned) {
      return null;
    }
    exportJobs.removeScratchDir(scratchDir);
    return null;
  } catch (err) {
    return err;
  }
}

function createOwnedScratchCleanup(scratchDir, identity) {
  let cleaned = false;
  return async function cleanup() {
    if (cleaned) return;

    const existsAndOwned = assertScratchDirectoryIdentity(scratchDir, identity);
    if (!existsAndOwned) {
      cleaned = true;
      return;
    }

    exportJobs.removeScratchDir(scratchDir);
    cleaned = true;
  };
}

function cleanupScratchOnFailure(scratchDir, identity, primaryErr) {
  let cleanupFailed = false;
  let cleanupErr = null;
  if (identity) {
    try {
      const existsAndOwned = assertScratchDirectoryIdentity(scratchDir, identity);
      if (existsAndOwned) {
        exportJobs.removeScratchDir(scratchDir);
      }
    } catch (cErr) {
      cleanupFailed = true;
      cleanupErr = cErr;
    }
  }
  if (cleanupFailed) {
    throwCombinedExportFailure(primaryErr, cleanupErr, scratchDir);
  }
  throw primaryErr;
}

module.exports = {
  throwCombinedExportFailure,
  assertScratchDirectoryIdentity,
  cleanupOwnedScratchDir,
  createOwnedScratchCleanup,
  cleanupScratchOnFailure
};
