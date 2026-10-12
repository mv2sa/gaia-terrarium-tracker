'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { exportDla } = require('./sensor-authority-dla');
const { exportLogicalSeriesMetadataV2 } = require('./sensor-logical-series-v2-export');
const { canonicalBytes, sha256 } = require('./sensor-logical-series-canonical');
const {
  MAX_TOTAL_ENTRIES,
  MAX_FILE_BYTES,
  MAX_TOTAL_BYTES
} = require('./backup-manifest-v2-validation');
const { MAX_BACKUP_UPLOAD_BYTES } = require('./backup-upload-limit');
const { makeQuotaError } = require('./backup-selective-quota');

const STAGING_DIR_MODE = 0o700;

function mapSensorAuthorityExportError(err, canonicalSelection) {
  if (!err) {
    return Object.assign(new Error('Sensor authority export failed.'), {
      code: 'BACKUP_EXPORT_FAILED'
    });
  }

  if (err.category === 'quota' || err.code === 'BACKUP_V2_LIMIT_EXCEEDED') {
    return makeQuotaError('total_bytes', {
      total_bytes: Number.isSafeInteger(err.total_bytes) ? err.total_bytes : 0,
      category_totals: { sensor_authority: Number.isSafeInteger(err.total_bytes) ? err.total_bytes : 0 }
    }, canonicalSelection);
  }

  if (err.code === 'SENSOR_COORDINATOR_DRAIN_TIMEOUT') {
    return Object.assign(new Error('Sensor authority writes failed to drain within budget.'), {
      code: 'SENSOR_COORDINATOR_DRAIN_TIMEOUT',
      status: 503,
      statusCode: 503,
      retryable: true
    });
  }

  if (err.code === 'SENSOR_LOGICAL_EXPORT_COORDINATOR_MISMATCH') {
    return Object.assign(new Error('Captured sensor authority coordinator row mismatch.'), {
      code: 'SENSOR_LOGICAL_EXPORT_COORDINATOR_MISMATCH',
      status: 500,
      statusCode: 500
    });
  }

  if (err.code === 'SENSOR_LOGICAL_EXPORT_RELEASE_FAILED') {
    return Object.assign(new Error('Failed to release sensor authority coordinator lock.'), {
      code: 'SENSOR_LOGICAL_EXPORT_RELEASE_FAILED',
      status: 503,
      statusCode: 503
    });
  }

  if (err.code === 'SENSOR_AUTHORITY_DISABLED') {
    return Object.assign(new Error('Sensor authority is disabled.'), {
      code: 'SENSOR_AUTHORITY_DISABLED',
      status: 503,
      statusCode: 503
    });
  }

  if (err.category === 'source_state') {
    return Object.assign(new Error('Sensor authority state changed during export.'), {
      code: 'BACKUP_SOURCE_CHANGED',
      status: 409,
      statusCode: 409
    });
  }

  if (err.category === 'storage' || (err.code && ['ENOSPC', 'EACCES', 'EROFS', 'EDQUOT'].includes(err.code))) {
    return Object.assign(new Error('Sensor authority export storage failure.'), {
      code: 'BACKUP_EXPORT_STORAGE_FAILED',
      status: 500,
      statusCode: 500
    });
  }

  return Object.assign(new Error('Sensor authority export failed.'), {
    code: 'BACKUP_EXPORT_FAILED',
    status: 500,
    statusCode: 500
  });
}

function resolveDlaLimits(ports = {}) {
  const rules = ports.quotaRules || {};
  return {
    maxEntries: MAX_TOTAL_ENTRIES,
    maxEntryBytes: Number.isInteger(rules.maxFileBytes) && rules.maxFileBytes > 0
      ? rules.maxFileBytes
      : MAX_FILE_BYTES,
    maxTotalBytes: Number.isInteger(rules.maxTotalBytes) && rules.maxTotalBytes > 0
      ? rules.maxTotalBytes
      : MAX_TOTAL_BYTES,
    maxUploadBytes: Number.isInteger(rules.maxArchiveBytes) && rules.maxArchiveBytes > 0
      ? rules.maxArchiveBytes
      : MAX_BACKUP_UPLOAD_BYTES
  };
}

function buildExportContext({ operationId, startedAtMs, registry }) {
  const registered = Array.isArray(registry?.terrariums) ? registry.terrariums : [];
  const terrariumIds = registered
    .map(t => t && t.id)
    .filter(id => typeof id === 'string' && id.trim());
  const sortedTerrariums = [...new Set(terrariumIds)].sort();

  const pkg = require('../package.json');
  const appVersion = pkg.version;

  const snapshotTime = new Date(Number(startedAtMs)).toISOString();
  const fingerprintHash = crypto.createHash('sha256');
  fingerprintHash.update(`gaia-sensor-authority-export:${operationId}:${startedAtMs}`);
  const sourceFingerprint = fingerprintHash.digest('hex');

  return {
    source_fingerprint: sourceFingerprint,
    snapshot_time: snapshotTime,
    export_operation_id: operationId,
    app_version: appVersion,
    terrariums: sortedTerrariums
  };
}

async function stageSensorAuthorityExport({
  scratchDir,
  canonicalSelection,
  registry,
  ports = {},
  onProgress = () => {}
}) {
  if (!canonicalSelection?.categories?.includes('sensor_authority')) {
    return null;
  }

  const snapshotFn = ports.snapshotLogicalAuthorityForExport ||
    ports.sensorAuthorityMaintenance?.snapshotLogicalAuthorityForExport;

  if (typeof snapshotFn !== 'function') {
    throw Object.assign(new Error('Snapshot function for sensor authority export is unavailable.'), {
      code: 'SENSOR_AUTHORITY_SNAPSHOT_UNAVAILABLE',
      status: 503,
      statusCode: 503
    });
  }

  const snapshotParent = path.join(scratchDir, 'sensor-authority-snapshot');
  const authorityStagingDir = path.join(scratchDir, 'sensor-authority-stage');

  fs.mkdirSync(snapshotParent, { mode: STAGING_DIR_MODE });
  fs.chmodSync(snapshotParent, STAGING_DIR_MODE);

  fs.mkdirSync(authorityStagingDir, { mode: STAGING_DIR_MODE });
  fs.chmodSync(authorityStagingDir, STAGING_DIR_MODE);

  const operationId = crypto.randomUUID();
  const jobId = crypto.randomUUID();

  let snapshotDb = null;
  try {
    snapshotDb = await snapshotFn({
      operationId,
      jobId,
      snapshotParent,
      drainBudgetMs: ports.drainBudgetMs,
      pollIntervalMs: ports.pollIntervalMs,
      wait: ports.wait
    });

    const expectedCoordinator = snapshotDb.prepare(
      'SELECT singleton, operation_id, owner, type, scope, phase, started_at_ms, heartbeat_at_ms, recovery_metadata FROM sensor_writer_coordinator WHERE singleton=1'
    ).get();

    if (!expectedCoordinator) {
      throw Object.assign(new Error('Held coordinator row not found in snapshot.'), {
        code: 'SENSOR_LOGICAL_EXPORT_COORDINATOR_MISMATCH'
      });
    }

    const context = buildExportContext({
      operationId,
      startedAtMs: expectedCoordinator.started_at_ms,
      registry
    });

    const companionObj = exportLogicalSeriesMetadataV2({
      database: snapshotDb,
      assertV10Schema: () => {},
      transact: cb => cb(),
      fail: /* istanbul ignore next -- defensive: schema already verified */ (code, msg) => {
        throw Object.assign(new Error(msg), { code });
      },
      sha256,
      canonicalBytes,
      now: () => Date.parse(context.snapshot_time)
    });
    const companionBytes = canonicalBytes(companionObj);

    const limits = resolveDlaLimits(ports);
    const exportFn = ports.exportDla || exportDla;

    const { sensorAuthority, stagedFiles } = exportFn({
      database: snapshotDb,
      outputDir: authorityStagingDir,
      context,
      companionBytes,
      expectedCoordinator,
      limits,
      fs: ports.fs || fs,
      Database: ports.Database || snapshotDb.constructor
    });

    snapshotDb.close();
    snapshotDb = null;

    const archiveEntries = stagedFiles.map(file => ({
      name: file.path,
      filePath: file.filePath,
      size: file.size,
      sha256: file.sha256
    }));

    const totalBytes = stagedFiles.reduce((acc, f) => acc + f.size, 0);
    const entryCount = stagedFiles.length;

    onProgress({
      phase: 'authority_staged',
      filesProcessed: entryCount,
      filesTotal: entryCount,
      bytesProcessed: totalBytes,
      bytesTotal: totalBytes,
      currentItem: 'sensor-authority'
    });

    return {
      sensorAuthority,
      stagedFiles,
      archiveEntries,
      totalBytes,
      entryCount
    };
  } catch (err) {
    if (snapshotDb && typeof snapshotDb.close === 'function') {
      try {
        snapshotDb.close();
      } catch (_) {}
      snapshotDb = null;
    }
    throw mapSensorAuthorityExportError(err, canonicalSelection);
  }
}

module.exports = {
  mapSensorAuthorityExportError,
  resolveDlaLimits,
  buildExportContext,
  stageSensorAuthorityExport
};
