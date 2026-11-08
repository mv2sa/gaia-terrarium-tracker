'use strict';

const fs = require('fs');
const path = require('path');
const { createZipStream } = require('./archive-helper');
const exportJobs = require('./backup-export-jobs');
const { writeZipEntriesToFile, combineExportFailures } = exportJobs;
const {
  BACKUP_V2_LIMIT_EXCEEDED,
  resolveQuotaLimits,
  makeQuotaError,
  assertArchiveWithinUploadLimit
} = require('./backup-selective-quota');
const { checkPhaseCapacity } = require('./backup-capacity-preflight');
const {
  BACKUP_MANIFEST_ENTRY,
  BACKUP_V2_MANIFEST_INVALID,
  waitForNextTurn,
  throwCombinedExportFailure,
  terrariumConfigChanged,
  captureExactRegistryParse,
  walkSelectiveFiles,
  preflightCheckQuotas,
  stageRegistryFile,
  stageRemainingFiles,
  finalizePlanFiles,
  stagePlanFiles,
  finalizeManifestDataset,
  stageSelectiveBackupDataset
} = require('./backup-selective-dataset');
const { stageBaselineAndCareFiles } = require('./backup-selective-baseline-capture');

async function finalizeAndWriteArchive({
  dataset,
  plan,
  stagedMap,
  archiveEntries,
  runningTotalBytes,
  runningCategoryTotals,
  runningTerrariumTotals,
  generatedAt,
  entryDate,
  canonicalSelection,
  reportProgress,
  tmpPath,
  destPath,
  quotaLimits = resolveQuotaLimits(),
  options = {}
}) {
  const effectiveDataset = dataset || finalizeManifestDataset({
    plan,
    stagedMap,
    archiveEntries,
    runningTotalBytes,
    runningCategoryTotals,
    runningTerrariumTotals,
    generatedAt,
    entryDate,
    canonicalSelection,
    quotaLimits,
    options
  });

  const archiveStagingDir = path.dirname(tmpPath);
  const archiveAssessment = checkPhaseCapacity({
    phase: 'archive',
    targetPath: archiveStagingDir,
    provenMinimumBytes: 1,
    estimateBytes: null,
    fs: options.fs || fs,
    path: options.path || path,
    clock: options.clock,
    effectiveUid: options.effectiveUid
  });

  const manifestFiles = effectiveDataset.manifest.files;
  reportProgress({
    phase: 'archiving',
    filesProcessed: manifestFiles.length,
    filesTotal: manifestFiles.length,
    bytesProcessed: effectiveDataset.manifestBytes,
    bytesTotal: effectiveDataset.manifestBytes,
    currentItem: BACKUP_MANIFEST_ENTRY,
    excludedRoots: plan.excludedRoots,
    preflight: archiveAssessment
  });
  await waitForNextTurn();

  const validateArchive = written => assertArchiveWithinUploadLimit({
    writtenSize: written.size,
    runningTotalBytes: effectiveDataset.runningTotalBytes,
    categoryTotals: effectiveDataset.runningCategoryTotals,
    terrariumTotals: effectiveDataset.runningTerrariumTotals,
    canonicalSelection: effectiveDataset.canonicalSelection,
    uploadLimitBytes: quotaLimits.maxArchiveBytes
  });
  const encrypted = options.encrypted;
  const written = await writeZipEntriesToFile({
    createZipStream: encrypted ? entries => encrypted.createStream(entries,
      { signal: options.signal, scratchDir: effectiveDataset.scratchDir, manifest: effectiveDataset.manifest }) : createZipStream,
    entries: effectiveDataset.entries,
    tmpPath,
    destPath,
    signal: options.signal,
    maxBytes: encrypted ? quotaLimits.maxArchiveBytes : undefined,
    exclusivePublication: Boolean(encrypted),
    beforePublish: encrypted ? async bytes => {
      validateArchive(bytes); await effectiveDataset.cleanup(); options.onDatasetCleaned();
    } : undefined
  });

  try {
    if (!encrypted) validateArchive(written);
  } catch (capErr) {
    let capCleanupErr = null;
    try {
      exportJobs.unlinkExportJobFile(destPath);
    } catch (unlinkErr) {
      capCleanupErr = unlinkErr;
    }
    throw combineExportFailures(capErr, capCleanupErr);
  }

  return {
    path: destPath,
    size: written.size,
    sha256: written.sha256,
    manifest: effectiveDataset.manifest,
    preflight: archiveAssessment
  };
}

async function createSelectiveBackupArchiveToFile({
  notesDir,
  registry,
  generatedAt = new Date().toISOString(),
  onProgress,
  tmpPath,
  destPath,
  scratchDir,
  selection,
  ports = {},
  encrypted,
  signal
} = {}) {
  if (!ports || typeof ports.snapshotBaselineFiles !== 'function') {
    throw new TypeError('createSelectiveBackupArchiveToFile requires ports.snapshotBaselineFiles function');
  }

  const reportProgress = typeof onProgress === 'function' ? onProgress : () => {};
  const entryDate = new Date(generatedAt);
  if (Number.isNaN(entryDate.getTime())) {
    throw new Error(`Invalid backup export generatedAt value: ${JSON.stringify(generatedAt)} is not a valid date.`);
  }

  let didThrow = false;
  let primaryError = null;
  let dataset = null;
  let datasetCleaned = false;
  let result = null;

  try {
    dataset = await stageSelectiveBackupDataset({
      notesDir,
      registry,
      selection,
      scratchDir,
      ports,
      onProgress: reportProgress,
      generatedAt
    });

    const quotaLimits = resolveQuotaLimits(ports);
    result = await finalizeAndWriteArchive({
      dataset,
      plan: dataset.plan,
      canonicalSelection: dataset.canonicalSelection,
      reportProgress,
      tmpPath,
      destPath,
      quotaLimits,
      options: {
        sensorAuthorityArchiveEnabled: Boolean(ports.sensorAuthorityArchiveEnabled),
        fs: ports.fs,
        path: ports.path,
        clock: ports.clock,
        effectiveUid: ports.effectiveUid,
        encrypted, signal, onDatasetCleaned: () => { datasetCleaned = true; }
      }
    });
  } catch (err) {
    didThrow = true;
    primaryError = err;
  } finally {
    let datasetCleanupFailed = false;
    let datasetCleanupErr = null;
    if (primaryError?.resourceUnsettled) {
      if (!datasetCleaned) primaryError.backupExportOwnedScratchDir = scratchDir;
    } else if (dataset && typeof dataset.cleanup === 'function') {
      try {
        await dataset.cleanup();
      } catch (err) {
        datasetCleanupFailed = true;
        datasetCleanupErr = err;
      }
    }

    // The ZIP writer owns its exclusive-create descriptor and removes only its own
    // partial file. A pathname supplied here is not proof that this call created it.
    if (didThrow || datasetCleanupFailed) {
      throwCombinedExportFailure(primaryError, datasetCleanupFailed ? datasetCleanupErr : null, scratchDir);
    }
  }

  return result;
}

module.exports = {
  BACKUP_V2_LIMIT_EXCEEDED,
  BACKUP_V2_MANIFEST_INVALID,
  walkSelectiveFiles,
  preflightCheckQuotas,
  makeQuotaError,
  assertArchiveWithinUploadLimit,
  terrariumConfigChanged,
  captureExactRegistryParse,
  stageRegistryFile,
  stageBaselineAndCareFiles,
  stageRemainingFiles,
  finalizePlanFiles,
  finalizeAndWriteArchive,
  stagePlanFiles,
  createSelectiveBackupArchiveToFile,
  stageSelectiveBackupDataset
};
