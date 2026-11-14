'use strict';

// Focused unit coverage for the Project Blue Whale BW-01 staging module's path/filesystem
// helpers: error classification, staging-directory resolution/override/safety, per-job scratch
// directory creation, orphan sweeping (including a missing directory), and the best-effort
// unlink/removeScratchDir helpers' ENOENT-vs-real-error split. Complements
// tests/backup-export-jobs-streams.test.js (stream/write helpers), the router-level tests
// (tests/routes-backup-demo.test.js), and the end-to-end job-lifecycle tests
// (tests/server/backup-restore-demo.test.js).

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  BackupExportDiskFullError,
  BackupExportStagingPathError,
  isBackupExportDiskFullError,
  combineExportFailures,
  assertExportStagingDirSafe,
  resolveExportStagingDir,
  ensureExportStagingDir,
  ensureExportScratchDir,
  sweepExportStagingDir,
  exportJobFilePaths,
  unlinkExportJobFile,
  removeScratchDir
} = require('../lib/backup-export-jobs');

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-export-jobs-staging-'));

function freshDir(name) {
  const dir = path.join(testRoot, name);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

afterAll(() => {
  fs.rmSync(testRoot, { recursive: true, force: true });
});

describe('isBackupExportDiskFullError / BackupExportDiskFullError', () => {
  test('recognizes its own error class and raw ENOSPC codes, rejects everything else', () => {
    expect(isBackupExportDiskFullError(new BackupExportDiskFullError('full'))).toBe(true);
    const enospc = new Error('no space');
    enospc.code = 'ENOSPC';
    expect(isBackupExportDiskFullError(enospc)).toBe(true);
    expect(isBackupExportDiskFullError(new Error('other'))).toBe(false);
    expect(isBackupExportDiskFullError(null)).toBe(false);
    expect(isBackupExportDiskFullError(undefined)).toBe(false);
  });

  test('constructs with the expected name, code, and message', () => {
    const err = new BackupExportDiskFullError('disk is full');
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe('BackupExportDiskFullError');
    expect(err.code).toBe('BACKUP_EXPORT_DISK_FULL');
    expect(err.message).toBe('disk is full');
  });
});

describe('BackupExportStagingPathError', () => {
  test('constructs with the expected name, code, and message', () => {
    const err = new BackupExportStagingPathError('unsafe staging path');
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe('BackupExportStagingPathError');
    expect(err.code).toBe('BACKUP_EXPORT_STAGING_UNSAFE');
    expect(err.message).toBe('unsafe staging path');
  });
});

describe('assertExportStagingDirSafe', () => {
  test('rejects a staging directory lexically equal to notesDir', () => {
    const notesDir = path.join(testRoot, 'lexical-equal', 'notes');
    expect(() => assertExportStagingDirSafe(notesDir, notesDir)).toThrow(BackupExportStagingPathError);
  });

  test('rejects a staging directory lexically nested inside notesDir', () => {
    const notesDir = path.join(testRoot, 'lexical-nested', 'notes');
    const staging = path.join(notesDir, 'backup-export-staging');
    expect(() => assertExportStagingDirSafe(staging, notesDir)).toThrow(BackupExportStagingPathError);
    try {
      assertExportStagingDirSafe(staging, notesDir);
    } catch (err) {
      expect(err.code).toBe('BACKUP_EXPORT_STAGING_UNSAFE');
    }
  });

  test('allows a sibling staging directory that never overlaps notesDir', () => {
    const notesDir = path.join(testRoot, 'lexical-safe', 'notes');
    const staging = path.join(testRoot, 'lexical-safe', 'backup-export-staging');
    expect(() => assertExportStagingDirSafe(staging, notesDir)).not.toThrow();
  });

  test('skips the realpath/symlink check entirely when either path does not yet exist on disk', () => {
    const notesDir = path.join(testRoot, 'realpath-skip', 'notes');
    const staging = path.join(testRoot, 'realpath-skip', 'backup-export-staging');
    // Neither directory has been created yet -- only the lexical check can run, and it passes.
    expect(() => assertExportStagingDirSafe(staging, notesDir)).not.toThrow();
  });

  test('rejects a staging directory that only resolves inside notesDir via a symlink', () => {
    const notesDir = freshDir('realpath-notes');
    const insideNotes = path.join(notesDir, 'nested-target');
    fs.mkdirSync(insideNotes, { recursive: true });
    const stagingLink = path.join(testRoot, 'realpath-staging-link');
    fs.rmSync(stagingLink, { force: true });
    fs.symlinkSync(insideNotes, stagingLink, 'dir');
    try {
      // Lexically, stagingLink is not inside notesDir at all -- only realpath resolution reveals
      // the symlink actually points inside it. An explicit BACKUP_EXPORT_STAGING_DIR override
      // pointed at this same symlink path must be rejected exactly the same way.
      expect(() => assertExportStagingDirSafe(stagingLink, notesDir)).toThrow(BackupExportStagingPathError);
    } finally {
      fs.rmSync(stagingLink, { force: true });
    }
  });

  test('allows a symlinked staging directory whose real target is genuinely outside notesDir', () => {
    const notesDir = freshDir('realpath-safe-notes');
    const realTarget = freshDir('realpath-safe-target');
    const stagingLink = path.join(testRoot, 'realpath-safe-staging-link');
    fs.rmSync(stagingLink, { force: true });
    fs.symlinkSync(realTarget, stagingLink, 'dir');
    try {
      expect(() => assertExportStagingDirSafe(stagingLink, notesDir)).not.toThrow();
    } finally {
      fs.rmSync(stagingLink, { force: true });
    }
  });

  test('rejects a staging directory literally named "..evil" directly inside notesDir', () => {
    // Regression for a path.relative()-based containment bug: a genuine child path segment that
    // merely *starts with* two literal dots (e.g. a directory literally named "..evil") also
    // produces a path.relative() result starting with "..", even though it denotes a normal
    // child, not a parent-traversal. The old, buggy check (`relative.startsWith('..')`) would
    // have misclassified this genuinely-inside-notesDir path as "outside" and let it through.
    const notesDir = path.join(testRoot, 'dotdot-child', 'notes');
    const staging = path.join(notesDir, '..evil');
    expect(() => assertExportStagingDirSafe(staging, notesDir)).toThrow(BackupExportStagingPathError);
  });

  test('allows a sibling staging directory whose own name happens to start with two literal dots', () => {
    // The corrected containment check must not overcorrect into rejecting a genuine sibling
    // merely because its own name starts with dots -- path.relative() here produces
    // "../..sibling", which does start with ".." followed by a path separator, and must still be
    // treated as outside notesDir.
    const notesDir = path.join(testRoot, 'dotdot-sibling', 'notes');
    const staging = path.join(testRoot, 'dotdot-sibling', '..sibling-staging');
    expect(() => assertExportStagingDirSafe(staging, notesDir)).not.toThrow();
  });
});

describe('combineExportFailures', () => {
  test('returns null when neither a primary nor a secondary failure occurred', () => {
    expect(combineExportFailures(null, null)).toBeNull();
  });

  test('returns the primary error unchanged when there is no secondary failure', () => {
    const primary = new Error('staging failed');
    expect(combineExportFailures(primary, null)).toBe(primary);
  });

  test('classifies an ENOSPC-coded primary error as disk-full even with no secondary failure', () => {
    const enospc = new Error('no space left on device');
    enospc.code = 'ENOSPC';
    const result = combineExportFailures(enospc, null);
    expect(result).toBeInstanceOf(BackupExportDiskFullError);
    expect(isBackupExportDiskFullError(result)).toBe(true);
  });

  test('returns the secondary error unchanged when there is no primary failure', () => {
    const secondary = new Error('cleanup failed');
    expect(combineExportFailures(null, secondary)).toBe(secondary);
  });

  test('combines two generic failures into an AggregateError carrying both, with the primary as cause', () => {
    const primary = new Error('write failed');
    const secondary = new Error('cleanup also failed');
    const combined = combineExportFailures(primary, secondary);
    expect(combined).toBeInstanceOf(AggregateError);
    expect(combined.errors).toEqual([primary, secondary]);
    expect(combined.cause).toBe(primary);
    expect(combined.code).toBe('BACKUP_EXPORT_FAILED');
  });

  test('combines a disk-full primary with a cleanup failure, keeping disk-full classification on the aggregate', () => {
    const enospc = new Error('no space left on device');
    enospc.code = 'ENOSPC';
    const secondary = new Error('cleanup also failed');
    const combined = combineExportFailures(enospc, secondary);
    expect(combined).toBeInstanceOf(AggregateError);
    expect(combined.code).toBe('BACKUP_EXPORT_DISK_FULL');
    expect(isBackupExportDiskFullError(combined)).toBe(true);
    expect(combined.cause).toBeInstanceOf(BackupExportDiskFullError);
    expect(combined.errors[1]).toBe(secondary);
  });
});

describe('resolveExportStagingDir', () => {
  test('defaults to a sibling directory of notesDir', () => {
    const notesDir = path.join(testRoot, 'notes');
    expect(resolveExportStagingDir({ env: {}, notesDir })).toBe(path.join(testRoot, 'backup-export-staging'));
  });

  test('prefers a configured BACKUP_EXPORT_STAGING_DIR override', () => {
    const notesDir = path.join(testRoot, 'notes');
    const override = path.join(testRoot, 'custom-staging');
    expect(resolveExportStagingDir({ env: { BACKUP_EXPORT_STAGING_DIR: override }, notesDir })).toBe(override);
  });

  test('ignores a blank/whitespace-only override and falls back to the default', () => {
    const notesDir = path.join(testRoot, 'notes');
    expect(resolveExportStagingDir({ env: { BACKUP_EXPORT_STAGING_DIR: '   ' }, notesDir }))
      .toBe(path.join(testRoot, 'backup-export-staging'));
  });

  test('defaults env to an empty object when omitted entirely', () => {
    const notesDir = path.join(testRoot, 'notes');
    expect(resolveExportStagingDir({ notesDir })).toBe(path.join(testRoot, 'backup-export-staging'));
  });

  test('defaults the whole options object when called with no arguments', () => {
    // notesDir ends up undefined in this case; only the argument-destructuring default itself
    // (not a realistic call the router ever makes) is under test here.
    expect(() => resolveExportStagingDir()).toThrow();
  });
});

describe('ensureExportStagingDir', () => {
  test('creates the directory (recursively), returns it, and enforces mode 0700', () => {
    const dir = path.join(testRoot, 'ensure-me', 'nested');
    fs.rmSync(path.join(testRoot, 'ensure-me'), { recursive: true, force: true });
    expect(ensureExportStagingDir(dir)).toBe(dir);
    expect(fs.statSync(dir).isDirectory()).toBe(true);
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
  });

  test('chmods an already-existing directory to 0700, since mkdirSync only applies mode to a new directory', () => {
    const dir = freshDir('ensure-existing');
    fs.chmodSync(dir, 0o777);
    expect(fs.statSync(dir).mode & 0o777).toBe(0o777);
    ensureExportStagingDir(dir);
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
  });
});

describe('ensureExportScratchDir', () => {
  test('creates a brand-new scratch directory (inside an already-existing parent), returns it, and enforces mode 0700', () => {
    const parent = freshDir('ensure-scratch');
    const dir = path.join(parent, 'backup-export-job-1.d');
    expect(ensureExportScratchDir(dir)).toBe(dir);
    expect(fs.statSync(dir).isDirectory()).toBe(true);
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
  });

  test('rejects (does not adopt/chmod) an already-existing scratch directory rather than reusing an attacker-controlled location', () => {
    const dir = freshDir('ensure-scratch-existing');
    fs.chmodSync(dir, 0o777);
    expect(() => ensureExportScratchDir(dir)).toThrow();
    try {
      ensureExportScratchDir(dir);
    } catch (err) {
      expect(err.code).toBe('EEXIST');
    }
    // The pre-existing directory (and its mode) is left completely untouched.
    expect(fs.statSync(dir).mode & 0o777).toBe(0o777);
  });

  test('rejects a scratch directory path that is already occupied by a symlink', () => {
    const parent = freshDir('ensure-scratch-symlink-parent');
    const realTarget = freshDir('ensure-scratch-symlink-target');
    const link = path.join(parent, 'backup-export-job-2.d');
    fs.symlinkSync(realTarget, link, 'dir');
    try {
      expect(() => ensureExportScratchDir(link)).toThrow();
      try {
        ensureExportScratchDir(link);
      } catch (err) {
        expect(err.code).toBe('EEXIST');
      }
      // The pre-existing symlink itself is left untouched: it must not be adopted, followed, or
      // replaced.
      expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    } finally {
      fs.rmSync(link, { force: true });
    }
  });
});

describe('exportJobFilePaths', () => {
  test('derives tmp, ready, and scratch-dir paths from the staging dir and job id', () => {
    const paths = exportJobFilePaths('/staging', 'job-123');
    expect(paths).toEqual({
      tmpPath: path.join('/staging', 'backup-export-job-123.zip.tmp'),
      readyPath: path.join('/staging', 'backup-export-job-123.zip'),
      scratchDir: path.join('/staging', 'backup-export-job-123.d')
    });
  });
});

describe('sweepExportStagingDir', () => {
  test('returns an empty list when the staging directory does not exist yet', () => {
    const missing = path.join(testRoot, 'never-created');
    expect(sweepExportStagingDir(missing)).toEqual([]);
  });

  test('removes only files matching the export naming convention, leaving others untouched', () => {
    const dir = freshDir('sweep');
    fs.writeFileSync(path.join(dir, 'backup-export-a.zip'), 'a');
    fs.writeFileSync(path.join(dir, 'backup-export-b.zip.tmp'), 'b');
    fs.writeFileSync(path.join(dir, 'unrelated.txt'), 'keep');
    const removed = sweepExportStagingDir(dir);
    expect(removed.sort()).toEqual(['backup-export-a.zip', 'backup-export-b.zip.tmp']);
    expect(fs.readdirSync(dir)).toEqual(['unrelated.txt']);
  });

  test('recursively removes orphaned per-job scratch directories left behind by a crash/restart', () => {
    const dir = freshDir('sweep-scratch');
    const scratchDir = path.join(dir, 'backup-export-orphan-job.d');
    fs.mkdirSync(scratchDir, { recursive: true });
    fs.writeFileSync(path.join(scratchDir, '000001.part'), 'leftover-bytes');
    fs.writeFileSync(path.join(dir, 'unrelated.txt'), 'keep');
    const removed = sweepExportStagingDir(dir);
    expect(removed).toEqual(['backup-export-orphan-job.d']);
    expect(fs.existsSync(scratchDir)).toBe(false);
    expect(fs.readdirSync(dir)).toEqual(['unrelated.txt']);
  });

  test('the legacy startup sweep keeps its original all-orphan cleanup behavior without C09 holds', () => {
    const dir = freshDir('sweep-no-c09-holds');
    const legacy = path.join(dir, 'backup-export-legacy.zip');
    const legacyTemp = path.join(dir, 'backup-export-legacy.zip.tmp');
    const legacyScratch = path.join(dir, 'backup-export-legacy.d');
    const unrelated = path.join(dir, 'unrelated.txt');
    fs.writeFileSync(legacy, 'generated legacy archive');
    fs.writeFileSync(legacyTemp, 'generated legacy temp');
    fs.mkdirSync(legacyScratch);
    fs.writeFileSync(path.join(legacyScratch, 'owned.part'), 'generated scratch');
    fs.writeFileSync(unrelated, 'keep');

    expect(sweepExportStagingDir(dir).sort()).toEqual([
      'backup-export-legacy.d', 'backup-export-legacy.zip', 'backup-export-legacy.zip.tmp'
    ]);
    expect(fs.existsSync(legacy)).toBe(false);
    expect(fs.existsSync(legacyTemp)).toBe(false);
    expect(fs.existsSync(legacyScratch)).toBe(false);
    expect(fs.readFileSync(unrelated, 'utf8')).toBe('keep');
  });

  test('does not report a matched scratch-dir name as removed if it was already gone by removal time', () => {
    const dir = freshDir('sweep-scratch-race');
    const readdirSpy = jest.spyOn(fs, 'readdirSync').mockImplementation(() => ['backup-export-ghost.d']);
    try {
      expect(sweepExportStagingDir(dir)).toEqual([]);
    } finally {
      readdirSpy.mockRestore();
    }
  });

  test('does not report a matched name as removed if it was already gone by unlink time', () => {
    const dir = freshDir('sweep-race');
    // Listed by readdir but deleted (e.g. by a concurrent sweep) before this sweep's unlink runs.
    const readdirSpy = jest.spyOn(fs, 'readdirSync').mockImplementation(() => ['backup-export-ghost.zip']);
    try {
      expect(sweepExportStagingDir(dir)).toEqual([]);
    } finally {
      readdirSpy.mockRestore();
    }
  });

  test('propagates non-ENOENT errors from reading the staging directory', () => {
    const readdirSpy = jest.spyOn(fs, 'readdirSync').mockImplementation(() => {
      const err = new Error('permission denied');
      err.code = 'EACCES';
      throw err;
    });
    try {
      expect(() => sweepExportStagingDir(path.join(testRoot, 'unreadable'))).toThrow('permission denied');
    } finally {
      readdirSpy.mockRestore();
    }
  });
});

describe('unlinkExportJobFile', () => {
  test('returns false for a falsy path without touching the filesystem', () => {
    expect(unlinkExportJobFile(null)).toBe(false);
    expect(unlinkExportJobFile(undefined)).toBe(false);
    expect(unlinkExportJobFile('')).toBe(false);
  });

  test('removes an existing file and reports success', () => {
    const dir = freshDir('unlink-existing');
    const filePath = path.join(dir, 'backup-export-x.zip');
    fs.writeFileSync(filePath, 'x');
    expect(unlinkExportJobFile(filePath)).toBe(true);
    expect(fs.existsSync(filePath)).toBe(false);
  });

  test('treats a missing file as a no-op rather than an error', () => {
    const dir = freshDir('unlink-missing');
    expect(unlinkExportJobFile(path.join(dir, 'does-not-exist.zip'))).toBe(false);
  });

  test('rethrows non-ENOENT unlink failures', () => {
    const unlinkSpy = jest.spyOn(fs, 'unlinkSync').mockImplementation(() => {
      const err = new Error('permission denied');
      err.code = 'EACCES';
      throw err;
    });
    try {
      expect(() => unlinkExportJobFile('/some/path.zip')).toThrow('permission denied');
    } finally {
      unlinkSpy.mockRestore();
    }
  });
});

describe('removeScratchDir', () => {
  test('returns false for a falsy path without touching the filesystem', () => {
    expect(removeScratchDir(null)).toBe(false);
    expect(removeScratchDir(undefined)).toBe(false);
    expect(removeScratchDir('')).toBe(false);
  });

  test('recursively removes an existing scratch directory and reports success', () => {
    const dir = freshDir('remove-scratch-existing');
    const scratchDir = path.join(dir, 'backup-export-x.d');
    fs.mkdirSync(scratchDir, { recursive: true });
    fs.writeFileSync(path.join(scratchDir, '000001.part'), 'bytes');
    expect(removeScratchDir(scratchDir)).toBe(true);
    expect(fs.existsSync(scratchDir)).toBe(false);
  });

  test('treats a missing scratch directory as a no-op rather than an error', () => {
    const dir = freshDir('remove-scratch-missing');
    expect(removeScratchDir(path.join(dir, 'does-not-exist.d'))).toBe(false);
  });

  test('rethrows non-ENOENT rmSync failures', () => {
    const rmSpy = jest.spyOn(fs, 'rmSync').mockImplementation(() => {
      const err = new Error('permission denied');
      err.code = 'EACCES';
      throw err;
    });
    try {
      expect(() => removeScratchDir('/some/scratch.d')).toThrow('permission denied');
    } finally {
      rmSpy.mockRestore();
    }
  });
});
