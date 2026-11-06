'use strict';

// File-backed staging helpers for the backup export job queue (Project Blue Whale, BW-01).
//
// Before BW-01, a queued export job assembled the whole ZIP archive in memory
// (`lib/backup-export.js`'s `createBackupArchive()`) and held it on the job record for later
// download. This module gives the job runner (`routes/backup.js`) a bounded-memory alternative:
// a dedicated staging directory outside NOTES_DIR (mode 0700), a private per-job scratch
// directory holding one immutable staged copy of every source file the job archives (so the ZIP
// is always built from bytes this module already hashed, never from a source file that could
// change between hashing and archiving), an atomic temp-file-then-rename writer for the finished
// archive, disk-full detection distinct from other I/O failures, and best-effort cleanup of
// scratch/temp/ready files -- both on a normal TTL sweep and for orphans left behind by a
// crash/restart.
//
// This module never touches NOTES_DIR or any source observation JSONL file; it only manages the
// backup export job's own scratch files, and only ever reads a source file (never writes it).

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { addAbortSignal } = require('stream');
const { finished } = require('stream/promises');

const DEFAULT_STAGING_SUBDIR = 'backup-export-staging';
const STAGED_FILE_PATTERN = /^backup-export-.+\.zip(?:\.tmp)?$/;
const STAGED_SCRATCH_DIR_PATTERN = /^backup-export-.+\.d$/;
const BACKUP_EXPORT_DISK_FULL_CODE = 'BACKUP_EXPORT_DISK_FULL';
const BACKUP_EXPORT_STAGING_UNSAFE_CODE = 'BACKUP_EXPORT_STAGING_UNSAFE';
const STAGING_DIR_MODE = 0o700;
const STAGED_FILE_MODE = 0o600;
const exportCleanupCompletions = new WeakMap();

function getExportCleanupCompletion(error) {
  return error && typeof error === 'object' ? exportCleanupCompletions.get(error) : undefined;
}

class BackupExportDiskFullError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BackupExportDiskFullError';
    this.code = BACKUP_EXPORT_DISK_FULL_CODE;
  }
}

// Thrown when the resolved (default or BACKUP_EXPORT_STAGING_DIR-overridden) staging directory
// is, lexically or via symlink resolution, equal to or inside NOTES_DIR. An explicit override
// must not be able to bypass this: the check always runs on the final resolved path regardless
// of where it came from.
class BackupExportStagingPathError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BackupExportStagingPathError';
    this.code = BACKUP_EXPORT_STAGING_UNSAFE_CODE;
  }
}

function isBackupExportDiskFullError(err) {
  return !!err && (err.code === BACKUP_EXPORT_DISK_FULL_CODE || err.code === 'ENOSPC');
}

// Classifies a failure for disk-full detection, then combines it with an optional cleanup
// failure that occurred while reacting to it (e.g. an unlink/rmdir that itself failed). A lone
// error is returned as-is (classified); two errors are combined into an AggregateError whose own
// `.code`/`.cause` still mirror the classified primary failure, so isBackupExportDiskFullError()
// and callers that only look at `.code` keep working without needing to unwrap `.errors`.
function copyExportOwnership(target, source) {
  for (const key of ['resourceUnsettled', 'publicationPending', 'backupExportOwnedScratchDir', 'backupExportOwnedTempPath', 'backupExportOwnedArchivePath']) {
    if (source && source[key] !== undefined) target[key] = source[key];
  }
  const completion = getExportCleanupCompletion(source);
  if (completion) exportCleanupCompletions.set(target, completion);
  return target;
}

function combineExportFailures(primaryErr, secondaryErr) {
  const classifiedPrimary = primaryErr
    ? (isBackupExportDiskFullError(primaryErr) ? new BackupExportDiskFullError(primaryErr.message) : primaryErr)
    : null;
  if (classifiedPrimary) copyExportOwnership(classifiedPrimary, primaryErr);
  if (!secondaryErr) return classifiedPrimary;
  if (!classifiedPrimary) return secondaryErr;
  const aggregate = new AggregateError(
    [classifiedPrimary, secondaryErr],
    'Backup export failed and a related cleanup step also failed.'
  );
  aggregate.code = classifiedPrimary.code || 'BACKUP_EXPORT_FAILED';
  aggregate.cause = classifiedPrimary;
  return copyExportOwnership(aggregate, classifiedPrimary);
}

// True when `candidatePath` is neither equal to nor nested inside `basePath` (both already
// resolved to absolute paths by the caller). `path.relative()` alone is not a safe containment
// test: a genuine child whose first segment merely *starts with* two literal dots (e.g. a real
// subdirectory named "..evil") also produces a relative string starting with "..", even though
// it is not a parent-traversal. The relative path denotes an ancestor/outside path only when it
// is exactly ".." or begins with ".." followed immediately by a path separator.
function isPathOutside(basePath, candidatePath) {
  const relative = path.relative(basePath, candidatePath);
  return relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
}

// Rejects a staging directory that is, lexically or (once both paths exist) via symlink
// resolution, equal to or inside NOTES_DIR. Called both before creating the staging directory
// (cheap lexical check, so an unsafe directory is never even created) and again after
// (`ensureExportStagingDir`) once both paths exist on disk, to also catch a symlink-based
// bypass that only a realpath resolution would reveal.
function assertExportStagingDirSafe(stagingDir, notesDir) {
  const resolvedStaging = path.resolve(stagingDir);
  const resolvedNotes = path.resolve(notesDir);
  if (!isPathOutside(resolvedNotes, resolvedStaging)) {
    throw new BackupExportStagingPathError(
      `Backup export staging directory "${stagingDir}" must not be NOTES_DIR or a path inside it.`
    );
  }
  if (fs.existsSync(stagingDir) && fs.existsSync(notesDir)) {
    const realStaging = fs.realpathSync(stagingDir);
    const realNotes = fs.realpathSync(notesDir);
    if (!isPathOutside(realNotes, realStaging)) {
      throw new BackupExportStagingPathError(
        `Backup export staging directory "${stagingDir}" resolves (via symlink) to NOTES_DIR or a path inside it.`
      );
    }
  }
}

// Resolves the staging directory for in-progress/ready export archives. Defaults to a sibling of
// NOTES_DIR (never inside it, so staged files can never be walked/archived by a later export) and
// is overridable via BACKUP_EXPORT_STAGING_DIR to support a dedicated bind-mounted volume.
function resolveExportStagingDir({ env = {}, notesDir } = {}) {
  const configured = typeof env.BACKUP_EXPORT_STAGING_DIR === 'string' ? env.BACKUP_EXPORT_STAGING_DIR.trim() : '';
  if (configured) return configured;
  return path.join(path.dirname(notesDir), DEFAULT_STAGING_SUBDIR);
}

// Creates the staging directory (recursively) and enforces its private mode regardless of
// whether it already existed, since mkdirSync's `mode` option only applies to directories it
// actually creates.
function ensureExportStagingDir(stagingDir) {
  fs.mkdirSync(stagingDir, { recursive: true, mode: STAGING_DIR_MODE });
  fs.chmodSync(stagingDir, STAGING_DIR_MODE);
  return stagingDir;
}

// Restart/orphan handling: the in-memory `backupExportJobs` Map is always empty immediately after
// a process (re)start, so any staged file or per-job scratch directory already on disk at that
// point cannot belong to a job this process knows about. Sweep them once at router construction
// time rather than leaving them to accumulate forever. Only ever removes entries matching this
// module's own naming convention.
function sweepExportStagingDir(stagingDir) {
  let entries;
  try {
    entries = fs.readdirSync(stagingDir);
  } catch (err) {
    if (err && err.code === 'ENOENT') return [];
    throw err;
  }
  const removed = [];
  for (const name of entries) {
    if (STAGED_FILE_PATTERN.test(name)) {
      if (unlinkExportJobFile(path.join(stagingDir, name))) removed.push(name);
    } else if (STAGED_SCRATCH_DIR_PATTERN.test(name)) {
      if (removeScratchDir(path.join(stagingDir, name))) removed.push(name);
    }
  }
  return removed;
}

function exportJobFilePaths(stagingDir, jobId) {
  return {
    tmpPath: path.join(stagingDir, `backup-export-${jobId}.zip.tmp`),
    readyPath: path.join(stagingDir, `backup-export-${jobId}.zip`),
    scratchDir: path.join(stagingDir, `backup-export-${jobId}.d`)
  };
}

// Best-effort delete: a missing file is not an error (it may already have been cleaned up by a
// previous TTL sweep or never existed), but any other failure (e.g. a permissions problem) is
// surfaced so it isn't silently swallowed. Returns whether a file was actually removed.
function unlinkExportJobFile(filePath) {
  if (!filePath) return false;
  try {
    fs.unlinkSync(filePath);
    return true;
  } catch (err) {
    if (err && err.code === 'ENOENT') return false;
    throw err;
  }
}

// Best-effort recursive delete of a job's private scratch directory. Mirrors
// unlinkExportJobFile's ENOENT-tolerant, otherwise-rethrow behavior.
function removeScratchDir(scratchDir) {
  if (!scratchDir) return false;
  try {
    fs.rmSync(scratchDir, { recursive: true });
    return true;
  } catch (err) {
    if (err && err.code === 'ENOENT') return false;
    throw err;
  }
}

// Creates a job's private scratch directory. Unlike the staging directory (which is created
// once, ahead of time, and may legitimately already exist across process restarts), the
// staging directory is guaranteed to already exist by the time a job runs, so a per-job scratch
// directory has no legitimate reason to already exist: a job id is only ever used once. The
// non-recursive, non-`force` `mkdirSync` call is therefore inherently exclusive -- it throws
// EEXIST if *any* filesystem entry (regular directory, file, or symlink) already occupies that
// exact path, rather than silently traversing into or adopting a pre-existing/attacker-planted
// entry the way a chmod-and-reuse approach would. The mode is only ever applied to a directory
// this call just created itself, so re-asserting it via chmodSync afterward (to defeat umask
// stripping bits from the requested mode) is safe.
function ensureExportScratchDir(scratchDir) {
  fs.mkdirSync(scratchDir, { mode: STAGING_DIR_MODE });
  fs.chmodSync(scratchDir, STAGING_DIR_MODE);
  return scratchDir;
}

// Streams `source` into a brand-new (`wx`, mode 0600) file at `scratchPath`, hashing its bytes as
// they're written. This is the single point where a source file's (or, for observation JSONL, a
// filtered transform's) bytes are read and committed to disk -- exactly once -- so a later step
// can hash-verify and archive from that immutable scratch copy instead of re-reading a source
// file that could have changed in between (eliminating the hash/archive TOCTOU window). Any
// failure removes the partial scratch file this call itself created; an unlink failure while
// reacting to the original error is combined into the rejection via combineExportFailures()
// rather than masking it. If the exclusive-create failed in the first place (e.g. scratchPath
// was already occupied by another file, directory, or symlink), cleanup never runs at all: this
// call never had ownership of that path, so it is left completely untouched.
//
// `onBytesWritten(bytesWrittenSoFar)` is an optional, additive per-chunk assertion hook. When
// provided, it is called synchronously after each source chunk has been hashed and counted but
// before the chunk reaches disk, so a caller can bound a file that grows while it is being
// staged (rejecting as the bytes arrive rather than after the whole file was written). A throw
// from it is treated exactly like any other staging failure: the partial scratch file this call
// created is removed after the write stream has fully closed, and the thrown error is the
// rejection (combined with any cleanup failure). v1 callers omit it and get identical behavior.
function stageFileToScratch({ source, scratchPath, onBytesWritten, signal }) {
  return new Promise((resolve, reject) => {
    const sourceCompletion = signal ? finished(source, { cleanup: true }) : null;
    if (sourceCompletion) { sourceCompletion.catch(() => {}); addAbortSignal(signal, source); }
    let dest;
    try {
      dest = fs.createWriteStream(scratchPath, { flags: 'wx', mode: STAGED_FILE_MODE });
    } catch (err) {
      if (typeof source.destroy === 'function') source.destroy();
      Promise.resolve(sourceCompletion).catch(() => {}).then(() => reject(combineExportFailures(err, null)));
      return;
    }
    const hash = crypto.createHash('sha256');
    let size = 0;
    let settled = false;
    // `createWriteStream()`'s underlying exclusive-create `open()` is asynchronous. If a failure
    // unlinked scratchPath before that open finished, the still-pending open could create the
    // file *after* the unlink, leaving an orphaned "ghost" file behind. Cleanup is therefore
    // always deferred until `dest` actually emits 'close' (destroying it first to force that),
    // which guarantees the open/close cycle is fully resolved and the on-disk state is final.
    // `fail()` only ever runs before `dest` has closed (the 'close' handler below settles the
    // promise itself the moment it fires), so it can unconditionally destroy and wait.
    let failureErr = null;
    // Tracks whether the exclusive-create open actually completed, i.e. whether this call is the
    // one that truly created (and therefore owns) scratchPath. If the open itself fails -- most
    // commonly EEXIST because some other file, directory, or symlink already occupies
    // scratchPath -- 'open' never fires and this stays false, so cleanup below never attempts to
    // unlink a path this call did not create: a pre-existing entry at scratchPath is left
    // completely untouched.
    let opened = false;

    dest.on('open', () => {
      opened = true;
    });

    function fail(primaryErr) {
      if (settled) return;
      settled = true;
      failureErr = primaryErr;
      // A destination failure does not reliably close the source readable. Destroy it explicitly
      // so a failed stage cannot leave a source file descriptor open until process exit.
      if (typeof source.destroy === 'function') source.destroy();
      dest.destroy();
    }

    source.on('data', chunk => {
      hash.update(chunk);
      size += chunk.length;
      // Optional per-chunk size assertion. v2 selective export injects this so a source
      // that grows past its already-staged budget is rejected as bytes arrive, rather than
      // only after the whole file has been written to scratch. A throw here is routed through
      // fail() like any other staging error, so cleanup/close ownership semantics are
      // identical to a mid-write I/O failure. v1 callers pass no callback and see no change.
      if (typeof onBytesWritten === 'function') {
        try {
          onBytesWritten(size);
        } catch (assertErr) {
          fail(assertErr);
        }
      }
    });
    source.on('error', fail);
    if (sourceCompletion) sourceCompletion.catch(fail);
    dest.on('error', fail);
    dest.on('close', async () => {
      if (sourceCompletion) await sourceCompletion.catch(() => {});
      if (!settled) {
        settled = true;
        resolve({ size, sha256: hash.digest('hex') });
        return;
      }
      let cleanupErr = null;
      if (opened) {
        try {
          unlinkExportJobFile(scratchPath);
        } catch (err) {
          cleanupErr = err;
        }
      }
      reject(combineExportFailures(failureErr, cleanupErr));
    });
    try {
      source.pipe(dest);
    } catch (err) {
      fail(err);
    }
  });
}

// Streams a zip entry list straight to `tmpPath` (`wx`, mode 0600; never buffering the whole
// archive), hashing the bytes as they're written, then atomically renames to `destPath` only
// once the write finished cleanly. Any failure (including a mid-write ENOSPC) removes the temp
// file this call itself created, so a crash never leaves a partial file that looks like a valid
// ready archive; if the exclusive-create failed in the first place (e.g. tmpPath was already
// occupied), cleanup never runs and that pre-existing entry is left untouched. An unlink failure
// while reacting to the original error never masks or hangs the primary rejection: both are
// surfaced together via combineExportFailures().
function writeZipEntriesToFile({ createZipStream, entries, tmpPath, destPath, signal,
  maxBytes, beforePublish, exclusivePublication = false }) {
  return new Promise((resolve, reject) => {
    let archive;
    try {
      archive = createZipStream(entries, { signal });
      if (archive.completion) archive.completion.catch(() => {});
    } catch (err) {
      reject(combineExportFailures(err, null));
      return;
    }
    let output;
    try {
      output = fs.createWriteStream(tmpPath, { flags: 'wx', mode: STAGED_FILE_MODE });
    } catch (err) {
      if (typeof archive.abort === 'function') archive.abort();
      else if (typeof archive.destroy === 'function') archive.destroy();
      Promise.resolve(archive.completion).catch(() => {}).then(() => reject(combineExportFailures(err, null)));
      return;
    }
    const hash = crypto.createHash('sha256');
    let size = 0;
    let settled = false;
    // Same open()/close() ordering hazard as stageFileToScratch(): an unlink issued before the
    // exclusive-create open on tmpPath has actually finished can be followed by that pending
    // open creating tmpPath anyway, leaving a ghost file. Cleanup always waits for `output` to
    // report 'close' (destroying it first if it hasn't already) before touching tmpPath.
    let outputClosed = false;
    let failureErr = null;
    // Same ownership tracking as stageFileToScratch(): cleanup must never unlink tmpPath unless
    // this call's own exclusive-create open on it actually succeeded (see there for why).
    let opened = false;
    let ownedDestination = false, publicationPending = false, cleanupStarted = false, producerStopped = false;
    let cleanupResolve;
    const cleanupCompletion = new Promise(done => { cleanupResolve = done; });
    const abort = () => fail(Object.assign(new Error('Backup export cancelled.'), { code: 'BACKUP_EXPORT_CANCELLED' }));
    const detach = () => signal?.removeEventListener('abort', abort);
    const stopProducer = () => {
      if (producerStopped) return;
      producerStopped = true;
      if (typeof archive.abort === 'function') archive.abort();
      else if (typeof archive.destroy === 'function') archive.destroy();
    };

    output.on('open', () => {
      opened = true;
    });

    function cleanupPublication() {
      let cleanupErr = null;
      if (opened) {
        try {
          unlinkExportJobFile(tmpPath);
          delete failureErr.backupExportOwnedTempPath;
        } catch (err) {
          cleanupErr = err;
          failureErr.backupExportOwnedTempPath = tmpPath;
        }
      }
      if (ownedDestination) {
        try { unlinkExportJobFile(destPath); delete failureErr.backupExportOwnedArchivePath; }
        catch (err) { cleanupErr ||= err; failureErr.backupExportOwnedArchivePath = destPath; }
      }
      cleanupResolve(Object.freeze({ publicationSettled: true, cleanupFailed: Boolean(cleanupErr),
        ownedTempPath: failureErr.backupExportOwnedTempPath || null,
        ownedArchivePath: failureErr.backupExportOwnedArchivePath || null }));
      return cleanupErr;
    }

    async function finishFailure() {
      if (cleanupStarted) return;
      cleanupStarted = true; detach();
      stopProducer();
      if (archive.completion) {
        try { await archive.completion; }
        catch (error) { if (error.resourceUnsettled) failureErr.resourceUnsettled = true; }
      }
      // An in-flight filesystem publication cannot be cancelled. Fail closed
      // without deleting beneath it; its callback cleans only owned artifacts.
      if (publicationPending) {
        failureErr.resourceUnsettled = true;
        failureErr.publicationPending = true;
        if (opened) failureErr.backupExportOwnedTempPath = tmpPath;
        reject(combineExportFailures(failureErr, null)); return;
      }
      const cleanupErr = cleanupPublication();
      reject(combineExportFailures(failureErr, cleanupErr));
    }

    function fail(primaryErr) {
      if (settled) return;
      settled = true;
      failureErr = primaryErr && typeof primaryErr === 'object' ? primaryErr
        : Object.assign(new Error('Backup export failed.'), { code: 'BACKUP_EXPORT_FAILED' });
      exportCleanupCompletions.set(failureErr, cleanupCompletion);
      stopProducer();
      if (outputClosed) {
        finishFailure();
      } else {
        output.destroy();
      }
    }

    archive.on('data', chunk => {
      hash.update(chunk);
      size += chunk.length;
      if (maxBytes !== undefined && size > maxBytes) {
        fail(Object.assign(new Error('Backup archive exceeds its size limit.'), { code: 'BACKUP_V2_LIMIT_EXCEEDED' }));
      }
    });
    archive.on('error', fail);
    output.on('error', fail);
    output.on('close', async () => {
      outputClosed = true;
      if (settled) {
        finishFailure();
        return;
      }
      try {
        if (archive.completion) await archive.completion;
        if (settled) return;
        if (beforePublish) await beforePublish({ size });
        if (settled) return;
        if (signal?.aborted) { abort(); return; }
      } catch (error) { fail(error); return; }
      publicationPending = true;
      const publish = exclusivePublication ? fs.link : fs.rename;
      const onPublished = err => {
        publicationPending = false;
        if (!err) ownedDestination = true;
        if (settled) {
          cleanupPublication();
          return;
        }
        if (err) return fail(err);
        try {
          if (exclusivePublication) unlinkExportJobFile(tmpPath);
          const descriptor = fs.openSync(destPath, 'r');
          try { fs.fsyncSync(descriptor); } finally { fs.closeSync(descriptor); }
          const directory = fs.openSync(path.dirname(destPath), 'r');
          try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
          settled = true;
          detach();
          resolve({ size, sha256: hash.digest('hex') });
        } catch (syncError) {
          fail(syncError);
        }
      };
      try { publish.call(fs, tmpPath, destPath, onPublished); }
      catch (error) { publicationPending = false; fail(error); }
    });
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) { abort(); return; }
    try {
      archive.pipe(output);
    } catch (err) {
      fail(err);
    }
  });
}

function mapArchiveErrorToJobFailure(err, canonicalSelection) {
  const { mapSensorAuthorityExportError } = require('./backup-sensor-authority-export');
  return mapSensorAuthorityExportError(err, canonicalSelection);
}

module.exports = {
  BackupExportDiskFullError,
  BackupExportStagingPathError,
  isBackupExportDiskFullError,
  combineExportFailures,
  assertExportStagingDirSafe,
  resolveExportStagingDir,
  ensureExportStagingDir,
  sweepExportStagingDir,
  exportJobFilePaths,
  unlinkExportJobFile,
  removeScratchDir,
  ensureExportScratchDir,
  stageFileToScratch,
  writeZipEntriesToFile,
  mapArchiveErrorToJobFailure,
  getExportCleanupCompletion
};
