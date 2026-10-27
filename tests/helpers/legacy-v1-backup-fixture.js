'use strict';

// Historical writer fixture only. Production writes always use the V2 file-backed engine.
const { createZipBuffer, sha256Hex } = require('../../lib/archive-helper');
const { BACKUP_MANIFEST_ENTRY, walkFiles, snapshotBaselineFiles, backupContentForFile, archiveRelativePath, buildBackupManifest } = require('../../lib/backup-export');
const waitForNextTurn = () => new Promise(resolve => setImmediate(resolve));

async function createLegacyV1BackupFixture({ notesDir, registry, generatedAt = new Date().toISOString(), onProgress } = {}) {
  const reportProgress = typeof onProgress === 'function' ? onProgress : () => {};
  const excludedRoots = [];
  reportProgress({ phase: 'scanning', filesProcessed: 0, filesTotal: 0, bytesProcessed: 0, bytesTotal: 0 });
  await waitForNextTurn();
  const files = await snapshotBaselineFiles(walkFiles(notesDir, { registry, excludedRoots }), notesDir, { buffer: true, registry });
  const bytesTotal = files.reduce((total, file) => total + file.size, 0);
  reportProgress({
    phase: 'hashing',
    filesProcessed: 0,
    filesTotal: files.length,
    bytesProcessed: 0,
    bytesTotal,
    currentItem: null,
    excludedRoots
  });
  await waitForNextTurn();
  let bytesProcessed = 0;
  const hashedFiles = [];
  for (const file of files) {
    const currentItem = archiveRelativePath(file);
    reportProgress({
      phase: 'hashing',
      filesProcessed: hashedFiles.length,
      filesTotal: files.length,
      bytesProcessed,
      bytesTotal,
      currentItem,
      excludedRoots
    });
    await waitForNextTurn();
    const content = backupContentForFile(file);
    if (!content) {
      reportProgress({
        phase: 'hashing',
        filesProcessed: hashedFiles.length + 1,
        filesTotal: files.length,
        bytesProcessed: bytesProcessed + file.size,
        bytesTotal,
        currentItem,
        excludedRoots
      });
      bytesProcessed += file.size;
      await waitForNextTurn();
      continue;
    }
    const hashedFile = { ...file, size: content.length, sha256: sha256Hex(content), buffer: content };
    hashedFiles.push(hashedFile);
    bytesProcessed += file.size;
    reportProgress({
      phase: 'hashing',
      filesProcessed: hashedFiles.length,
      filesTotal: files.length,
      bytesProcessed,
      bytesTotal,
      currentItem,
      excludedRoots
    });
    await waitForNextTurn();
  }
  reportProgress({
    phase: 'archiving',
    filesProcessed: hashedFiles.length,
    filesTotal: hashedFiles.length,
    bytesProcessed,
    bytesTotal,
    currentItem: BACKUP_MANIFEST_ENTRY,
    excludedRoots
  });
  await waitForNextTurn();
  const manifest = buildBackupManifest({ files: hashedFiles, registry, excludedRoots, generatedAt });
  const entries = [
    { name: BACKUP_MANIFEST_ENTRY, content: JSON.stringify(manifest, null, 2) },
    ...hashedFiles.map(file => ({ name: archiveRelativePath(file), buffer: file.buffer }))
  ];
  const archive = await createZipBuffer(entries);
  return { ...archive, manifest };
}

module.exports = { createLegacyV1BackupFixture };
