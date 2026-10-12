'use strict';

const {
  EXPORT_OWNER,
  EXPORT_TYPE,
  EXPORT_SCOPE
} = require('./sensor-logical-authority-export-canonical');
const { openSensorAuthorityStoreSnapshotReadOnlyV10 } = require('./sensor-authority-store-v10');
const {
  prepareSensorAuthorityExportSnapshot,
  waitForSensorAuthorityExportDrain,
  verifyAndReleaseSensorAuthorityExportSnapshot
} = require('./sensor-logical-authority-export-snapshot');

function exportError(code, message, status, retryable = false) {
  return Object.assign(new Error(message), {
    code,
    status,
    statusCode: status,
    retryable
  });
}

function createSensorLogicalAuthorityExportMaintenance({
  config,
  service,
  Database,
  fs,
  now = () => Date.now(),
  wait = ms => new Promise(resolve => setTimeout(resolve, ms)),
  drainBudgetMs = 15000,
  pollIntervalMs = 50,
  notesDir,
  authDir,
  mediaDir
}) {
  async function snapshotLogicalAuthorityForExport({
    operationId,
    jobId,
    snapshotParent,
    backupProgress,
    wait: waitOverride,
    drainBudgetMs: drainBudgetOverride,
    pollIntervalMs: pollIntervalOverride,
    mediaDir: mediaDirOverride
  } = {}) {
    const { timeout, pollInterval, waitFn, canonicalMeta, resolvedMediaDir } = prepareSensorAuthorityExportSnapshot({
      config,
      fs,
      notesDir,
      authDir,
      mediaDir,
      wait,
      drainBudgetMs,
      pollIntervalMs
    }, {
      operationId,
      jobId,
      snapshotParent,
      wait: waitOverride,
      drainBudgetMs: drainBudgetOverride,
      pollIntervalMs: pollIntervalOverride,
      mediaDir: mediaDirOverride
    }, exportError);
    const metadataText = canonicalMeta.text;
    const normOpId = canonicalMeta.value.operation_id;
    let lockCreated = false;
    let startedAtMs = null;
    let snapshotDb = null;

    try {
      const beginResult = service.beginMaintenance({
        operationId: normOpId,
        owner: EXPORT_OWNER,
        type: EXPORT_TYPE,
        scope: EXPORT_SCOPE,
        recoveryMetadata: metadataText,
        includeStartIdentity: true
      });
      lockCreated = true;

      if (!beginResult || !Number.isSafeInteger(beginResult.startedAtMs) || beginResult.startedAtMs < 0) {
        throw exportError('SENSOR_LOGICAL_EXPORT_RELEASE_FAILED', 'Failed to capture coordinator start identity.', 503);
      }
      startedAtMs = beginResult.startedAtMs;

      await waitForSensorAuthorityExportDrain({
        service,
        operationId: normOpId,
        now,
        waitFn,
        timeout,
        pollInterval,
        makeError: exportError
      });

      snapshotDb = await openSensorAuthorityStoreSnapshotReadOnlyV10({
        dbPath: config.dbPath,
        Database,
        fs,
        snapshotParent,
        backupProgress,
        notesDir,
        authDir,
        mediaDir: resolvedMediaDir
      });

      verifyAndReleaseSensorAuthorityExportSnapshot({
        snapshotDb,
        service,
        operationId: normOpId,
        startedAtMs,
        metadataText,
        makeError: exportError
      });
      lockCreated = false;

      return snapshotDb;
    } catch (error) {
      let closeCleanupError = null;
      if (snapshotDb) {
        try {
          snapshotDb.close();
        } catch (closeErr) {
          closeCleanupError = closeErr;
        }
        snapshotDb = null;
      }
      if (lockCreated && startedAtMs !== null) {
        try {
          const coordinatorDb = service.open();
          const cleanupResult = coordinatorDb.prepare(`
            DELETE FROM sensor_writer_coordinator
            WHERE singleton=1 AND operation_id=? AND owner=? AND type=? AND scope=?
              AND (phase='draining' OR phase='held') AND started_at_ms=? AND recovery_metadata=?
          `).run(normOpId, EXPORT_OWNER, EXPORT_TYPE, EXPORT_SCOPE, startedAtMs, metadataText);
          if (cleanupResult.changes !== 1) {
            throw exportError('SENSOR_LOGICAL_EXPORT_RELEASE_FAILED', 'Export coordinator cleanup ownership changed.', 503);
          }
        } catch (cleanupError) {
          const failure = exportError('SENSOR_LOGICAL_EXPORT_RELEASE_FAILED', 'Export coordinator release requires recovery.', 503);
          failure.cause = error;
          failure.cleanupCause = cleanupError;
          if (closeCleanupError) failure.closeCause = closeCleanupError;
          throw failure;
        }
      }
      if (closeCleanupError) {
        const failure = exportError('SENSOR_LOGICAL_EXPORT_RELEASE_FAILED', 'Export snapshot cleanup failed.', 503);
        failure.cause = error;
        failure.cleanupCause = closeCleanupError;
        throw failure;
      }
      throw error;
    }
  }

  return Object.freeze({
    snapshotLogicalAuthorityForExport
  });
}

function snapshotLogicalAuthorityForExport(options) {
  return createSensorLogicalAuthorityExportMaintenance(options).snapshotLogicalAuthorityForExport(options);
}

module.exports = {
  createSensorLogicalAuthorityExportMaintenance,
  snapshotLogicalAuthorityForExport
};
