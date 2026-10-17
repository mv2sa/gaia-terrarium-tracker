'use strict';

const path = require('path');
const crypto = require('crypto');
const { captureError } = require('./capture-values');
const { openSensorAuthorityStoreSnapshotReadOnlyV10 } = require('../sensor-authority-store-v10');
const { createSensorLogicalAuthorityExportMaintenance } = require('../sensor-logical-authority-export-maintenance');
const { stageSelectiveBackupDataset } = require('../backup-selective-dataset');
const { snapshotBaselineFiles } = require('../backup-export');
const { hashSensorPayload } = require('../sensor-authority-canonical');

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function createPayloadAdmitter({ limits, reserve }) {
  let runningPayloadEntries = 0;
  let runningPayloadBytes = 0;
  const { maxEntries, maxFileBytes, maxTotalBytes } = limits;
  return function admitFile({ size, path: filePath }) {
    if (size > maxFileBytes) throw captureError(`File size ${size} for ${filePath} exceeds limit of ${maxFileBytes}`, 'QUOTA_EXCEEDED');
    if (runningPayloadEntries + 1 > maxEntries) throw captureError(`Total payload entries count ${runningPayloadEntries + 1} exceeds limit of ${maxEntries}`, 'QUOTA_EXCEEDED');
    if (runningPayloadBytes + size > maxTotalBytes) throw captureError(`Total payload bytes ${runningPayloadBytes + size} exceeds limit of ${maxTotalBytes}`, 'QUOTA_EXCEEDED');
    runningPayloadEntries++;
    runningPayloadBytes += size;
    reserve(size);
  };
}

function preflightAuthorityDatabase({ sourcePaths, Database, maxPrivateSnapshotBytes, fsImpl, check }) {
  const dbPath = path.join(sourcePaths.A, 'sensor-authority.sqlite');
  if (!fsImpl.existsSync(dbPath)) {
    throw captureError(`Sensor authority database missing: ${dbPath}`, 'SENSOR_AUTHORITY_DB_MISSING');
  }

  const metaDb = new Database(dbPath, { readonly: true, fileMustExist: true });
  let actualPageSize;
  let initialSnapshotBytes;
  try {
    actualPageSize = Number(metaDb.pragma('page_size', { simple: true }));
    const pCount = Number(metaDb.pragma('page_count', { simple: true }));
    const estimatedDbBytes = actualPageSize * pCount;
    if (!Number.isSafeInteger(actualPageSize) || actualPageSize < 512 || actualPageSize > 65536 ||
        !Number.isSafeInteger(pCount) || pCount < 0 || !Number.isSafeInteger(estimatedDbBytes)) {
      throw captureError('SQLite page metadata is invalid', 'SOURCE_DATABASE_INVALID');
    }
    initialSnapshotBytes = estimatedDbBytes;
    if (estimatedDbBytes > maxPrivateSnapshotBytes) {
      throw captureError(`Private database size ${estimatedDbBytes} exceeds limit of ${maxPrivateSnapshotBytes}`, 'QUOTA_EXCEEDED');
    }
  } finally {
    metaDb.close();
  }
  check();
  return { dbPath, actualPageSize, initialSnapshotBytes };
}

async function stageAuthorityDatasetSnapshot({
  ctx,
  dbPath,
  actualPageSize,
  initialSnapshotBytes,
  scratchDir,
  sourcePaths,
  registry,
  sourceCutoff,
  ports,
  Database,
  fsImpl,
  check,
  reserve,
  maxFileBytes,
  maxTotalBytes,
  maxPrivateSnapshotBytes,
  createSensorAuthorityService,
  onProgress
}) {
  ctx.releaseInitial = reserve(initialSnapshotBytes);
  const v10SnapshotParent = path.join(scratchDir, 'v10-snapshot-parent');
  fsImpl.mkdirSync(v10SnapshotParent, { recursive: true, mode: 0o700 });

  const openSnapshotFn = ports.openSensorAuthorityStoreSnapshotReadOnlyV10 || openSensorAuthorityStoreSnapshotReadOnlyV10;
  ctx.privateSnapshot = await openSnapshotFn({
    dbPath,
    Database,
    fs: fsImpl,
    backupProgress: ({ totalPages, remainingPages }) => {
      check();
      const copiedPages = totalPages - remainingPages;
      const currentBytes = copiedPages * actualPageSize;
      if (currentBytes > maxPrivateSnapshotBytes) {
        throw captureError(`Private database snapshot exceeded quota of ${maxPrivateSnapshotBytes} bytes`, 'QUOTA_EXCEEDED');
      }
    },
    snapshotParent: v10SnapshotParent,
    notesDir: sourcePaths.N,
    authDir: sourcePaths.A,
    mediaDir: sourcePaths.T
  });
  check();

  const privateDbPath = ctx.privateSnapshot.name;
  const config = { enabled: true, runtimeSchema: 'v10', dbPath: privateDbPath };
  ctx.privateSensorService = createSensorAuthorityService({
    config,
    openStore: () => new Database(privateDbPath),
    Database,
    fs: fsImpl,
    now: () => Date.now(),
    hashPayload: hashSensorPayload
  });

  const maintenance = createSensorLogicalAuthorityExportMaintenance({
    config,
    service: ctx.privateSensorService,
    Database,
    fs: fsImpl,
    notesDir: sourcePaths.N,
    authDir: sourcePaths.A,
    mediaDir: sourcePaths.T
  });
  check();

  onProgress({ phase: 'staging-selective-dataset' });
  const datasetScratch = path.join(scratchDir, 'dataset-staging');
  const stageDatasetFn = ports.stageSelectiveBackupDataset || stageSelectiveBackupDataset;
  ctx.releaseDataset = reserve(maxTotalBytes);
  ctx.dataset = await stageDatasetFn({
    notesDir: sourcePaths.N,
    registry,
    selection: {
      format_version: 2,
      terrariums: registry.terrariums.map(t => t.id),
      categories: ['core', 'observations', 'reports', 'uploads', 'sensor_cache', 'sensor_authority']
    },
    scratchDir: datasetScratch,
    ports: {
      snapshotBaselineFiles,
      sensorAuthorityArchiveEnabled: true,
      snapshotLogicalAuthorityForExport: async options => {
        const release = reserve(maxPrivateSnapshotBytes);
        let snapshot;
        try {
          snapshot = await maintenance.snapshotLogicalAuthorityForExport({
            ...options,
            backupProgress: ({ totalPages }) => {
              check();
              if (totalPages * actualPageSize > maxPrivateSnapshotBytes) {
                throw captureError('Export snapshot exceeds its private byte cap', 'QUOTA_EXCEEDED', {
                  category: 'quota', total_bytes: totalPages * actualPageSize
                });
              }
            }
          });
        } catch (error) { release(); throw error; }
        const originalClose = snapshot.close.bind(snapshot);
        snapshot.close = () => { const result = originalClose(); release(); return result; };
        return snapshot;
      },
      Database,
      fs: fsImpl,
      quotaRules: { maxFileBytes, maxTotalBytes },
      check
    },
    onProgress: evt => {
      check();
      onProgress(evt);
    },
    generatedAt: sourceCutoff
  });
  check();
  await ctx.privateSensorService.close();
  ctx.privateSensorService = null;
  await ctx.privateSnapshot.close();
  ctx.privateSnapshot = null;
  ctx.releaseInitial();
  ctx.releaseInitial = null;
}

async function materializeAppStagedEntries({
  dataset,
  appStagingDir,
  sourceCutoff,
  maxFileBytes,
  fsImpl,
  check,
  reserve,
  admitFile,
  copyAndPreserveMtime
}) {
  const notesAndAuthInventory = [];
  let manifestSha256 = null;
  let authorityManifestSha256 = null;

  for (const entry of dataset.entries) {
    check();
    if (entry.name === 'backup-manifest.json') {
      const manifestBuf = Buffer.from(entry.content, 'utf8');
      reserve(manifestBuf.length);
      manifestSha256 = sha256Hex(manifestBuf);
      const dstPath = path.join(appStagingDir, 'backup-manifest.json');
      fsImpl.mkdirSync(path.dirname(dstPath), { recursive: true, mode: 0o700 });
      fsImpl.writeFileSync(dstPath, manifestBuf, { mode: 0o600 });
    } else {
      const stagedStat = fsImpl.lstatSync(entry.filePath);
      admitFile({ size: stagedStat.size, path: entry.name });

      const relDir = path.dirname(entry.name);
      const baseName = path.basename(entry.name);

      const meta = copyAndPreserveMtime({
        sourceRoot: path.dirname(entry.filePath),
        sourcePath: path.basename(entry.filePath),
        destinationRoot: path.join(appStagingDir, relDir),
        destinationPath: baseName,
        maxBytes: maxFileBytes,
        check,
        fsImpl
      });

      if (entry.name === 'sensor-authority/manifest.json') {
        authorityManifestSha256 = meta.sha256;
      }

      const category = entry.name.startsWith('sensor-authority/')
        ? 'sensor_authority'
        : 'notes';

      notesAndAuthInventory.push({
        relativePath: entry.name,
        repo: 'app',
        category,
        size: meta.size,
        sha256: meta.sha256,
        mtime: sourceCutoff
      });
    }
  }

  if (!manifestSha256) {
    throw captureError('backup-manifest.json was not produced by selective staging', 'MANIFEST_MISSING');
  }
  if (!authorityManifestSha256) {
    throw captureError('sensor-authority/manifest.json was not produced by selective staging', 'AUTHORITY_MANIFEST_MISSING');
  }

  const portableManifest = dataset.manifest;
  const manifestPath = path.join(appStagingDir, 'backup-manifest.json');
  const manifestSize = fsImpl.statSync(manifestPath).size;
  check();

  return {
    notesAndAuthInventory,
    manifestSha256,
    authorityManifestSha256,
    portableManifest,
    manifestSize
  };
}

async function stageAndMaterializeAppDataset({
  ctx,
  dbPath,
  actualPageSize,
  initialSnapshotBytes,
  scratchDir,
  sourcePaths,
  registry,
  sourceCutoff,
  ports,
  Database,
  fsImpl,
  check,
  reserve,
  maxFileBytes,
  maxTotalBytes,
  maxPrivateSnapshotBytes,
  createSensorAuthorityService,
  appStagingDir,
  admitFile,
  copyAndPreserveMtime,
  onProgress
}) {
  await stageAuthorityDatasetSnapshot({
    ctx,
    dbPath,
    actualPageSize,
    initialSnapshotBytes,
    scratchDir,
    sourcePaths,
    registry,
    sourceCutoff,
    ports,
    Database,
    fsImpl,
    check,
    reserve,
    maxFileBytes,
    maxTotalBytes,
    maxPrivateSnapshotBytes,
    createSensorAuthorityService,
    onProgress
  });

  onProgress({ phase: 'materializing-app-dataset' });
  const stagedResult = await materializeAppStagedEntries({
    dataset: ctx.dataset,
    appStagingDir,
    sourceCutoff,
    maxFileBytes,
    fsImpl,
    check,
    reserve,
    admitFile,
    copyAndPreserveMtime
  });

  await ctx.dataset.cleanup();
  ctx.dataset = null;
  ctx.releaseDataset();
  ctx.releaseDataset = null;

  return stagedResult;
}

function assembleRecoveryInventory({
  manifestSize,
  manifestSha256,
  sourceCutoff,
  notesAndAuthInventory,
  profileInventory,
  continuityInventory,
  mediaInventory,
  registry,
  portableManifest,
  authorityManifestSha256
}) {
  const manifestEntry = {
    relativePath: 'backup-manifest.json',
    repo: 'app',
    category: 'manifest',
    size: manifestSize,
    sha256: manifestSha256,
    mtime: sourceCutoff
  };

  const inventory = [
    manifestEntry,
    ...notesAndAuthInventory,
    ...profileInventory,
    ...continuityInventory,
    ...mediaInventory
  ];

  const totalBytes = inventory.reduce((sum, item) => sum + item.size, 0);
  const appInventory = inventory.filter(item => item.repo === 'app');
  const mediaInv = inventory.filter(item => item.repo === 'media');

  return {
    registry,
    portableManifest,
    manifestSha256,
    authorityManifestSha256,
    inventory,
    measurements: {
      totalEntries: inventory.length,
      totalBytes,
      appEntries: appInventory.length,
      appBytes: appInventory.reduce((sum, i) => sum + i.size, 0),
      mediaEntries: mediaInv.length,
      mediaBytes: mediaInv.reduce((sum, i) => sum + i.size, 0)
    }
  };
}

async function cleanupCaptureResources(ctx) {
  if (ctx.privateSensorService) {
    try { await ctx.privateSensorService.close(); } catch (err) { ctx.cleanupErrors.push(err); }
    ctx.privateSensorService = null;
  }
  if (ctx.privateSnapshot) {
    try { await ctx.privateSnapshot.close(); } catch (err) { ctx.cleanupErrors.push(err); }
    ctx.privateSnapshot = null;
  }
  if (ctx.dataset) {
    try { await ctx.dataset.cleanup(); } catch (err) { ctx.cleanupErrors.push(err); }
    ctx.dataset = null;
  }
  if (ctx.releaseInitial && !ctx.privateSnapshot) {
    ctx.releaseInitial();
    ctx.releaseInitial = null;
  }
  if (ctx.releaseDataset && !ctx.dataset) {
    ctx.releaseDataset();
    ctx.releaseDataset = null;
  }
}

function finalizeCaptureError(primaryError, cleanupErrors) {
  if (cleanupErrors.length > 0) {
    const agg = new AggregateError([primaryError, ...cleanupErrors], 'Capture failed and cleanup also failed');
    agg.code = (primaryError && typeof primaryError === 'object' && primaryError.code) ? primaryError.code : 'CAPTURE_FAILED';
    throw agg;
  }
  throw primaryError;
}

module.exports = {
  createPayloadAdmitter,
  preflightAuthorityDatabase,
  stageAndMaterializeAppDataset,
  assembleRecoveryInventory,
  cleanupCaptureResources,
  finalizeCaptureError
};
