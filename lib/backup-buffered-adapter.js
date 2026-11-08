'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { MAX_BACKUP_UPLOAD_BYTES } = require('./backup-upload-limit');
const { combineExportFailures, assertExportStagingDirSafe, BackupExportStagingPathError } = require('./backup-export-jobs');

// Compatibility API only: the file-backed V2 engine is the sole archive writer.
async function createBufferedBackupArchive(options, createArchiveToFile) {
  if (options.encryption !== undefined) {
    throw Object.assign(new Error('Encrypted export requires the file-backed API.'), { code: 'BACKUP_ENCRYPTION_FILE_BACKED_ONLY' });
  }
  const notesDir = options.notesDir;
  const parent = os.tmpdir();
  if (typeof notesDir !== 'string' || !notesDir.trim() || !path.isAbsolute(parent)) {
    throw new BackupExportStagingPathError('A source notes directory and absolute temporary parent are required.');
  }
  // Do not allocate, chmod, or adopt the configured parent until both lexical and
  // realpath source containment have been checked. Unsafe TMPDIR never falls back.
  assertExportStagingDirSafe(parent, notesDir);
  if (!fs.statSync(parent).isDirectory()) {
    throw new BackupExportStagingPathError('Buffered backup temporary parent must be a directory.');
  }
  const root = fs.mkdtempSync(path.join(parent, 'gaia-buffered-backup-'));
  let result, primaryError, cleanupError;
  try {
    // Recheck after exclusive allocation, before the engine can write any data.
    assertExportStagingDirSafe(root, notesDir);
    const archive = await createArchiveToFile({
      ...options,
      tmpPath: path.join(root, 'archive.zip.tmp'),
      destPath: path.join(root, 'archive.zip'),
      scratchDir: path.join(root, 'capture')
    });
    const fd = fs.openSync(archive.path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_BACKUP_UPLOAD_BYTES) {
        throw Object.assign(new Error('Buffered backup archive is unsafe or exceeds its size limit.'), { code: 'BACKUP_EXPORT_SOURCE_UNSAFE' });
      }
      const buffer = fs.readFileSync(fd);
      result = { buffer, sha256: archive.sha256, manifest: archive.manifest, size: buffer.length, preflight: archive.preflight };
    } finally { fs.closeSync(fd); }
  } catch (error) { primaryError = error; }
  try { fs.rmSync(root, { recursive: true }); } catch (error) { cleanupError = error; }
  if (primaryError || cleanupError) {
    const failure = combineExportFailures(primaryError, cleanupError);
    if (cleanupError) failure.backupExportOwnedScratchDir = root;
    throw failure;
  }
  return result;
}

module.exports = { createBufferedBackupArchive };
