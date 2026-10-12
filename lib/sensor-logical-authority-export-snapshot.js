'use strict';

const {
  CONTRACT_VERSION,
  EXPORT_OWNER,
  EXPORT_TYPE,
  EXPORT_SCOPE,
  normalizeUuid,
  canonicalExportRecoveryMetadata
} = require('./sensor-logical-authority-export-canonical');
const { validateSnapshotParent } = require('./sensor-snapshot-paths');

function validateDrainBudgetParams(timeout, pollInterval, waitFn, makeError) {
  if (!Number.isSafeInteger(timeout) || timeout <= 0 || timeout > 300000) {
    throw makeError('SENSOR_LOGICAL_EXPORT_INVALID', 'Invalid drain budget.', 400);
  }
  if (!Number.isSafeInteger(pollInterval) || pollInterval <= 0 || pollInterval > timeout) {
    throw makeError('SENSOR_LOGICAL_EXPORT_INVALID', 'Invalid poll interval.', 400);
  }
  if (typeof waitFn !== 'function') {
    throw makeError('SENSOR_LOGICAL_EXPORT_INVALID', 'Invalid wait implementation.', 400);
  }
}

function prepareSensorAuthorityExportSnapshot(context, request, makeError) {
  const { config, fs, notesDir, authDir, mediaDir, wait, drainBudgetMs, pollIntervalMs } = context;
  const {
    operationId,
    jobId,
    snapshotParent,
    wait: waitOverride,
    drainBudgetMs: drainBudgetOverride,
    pollIntervalMs: pollIntervalOverride,
    mediaDir: mediaDirOverride
  } = request;

  if (!config || !config.enabled) {
    throw makeError('SENSOR_AUTHORITY_DISABLED', 'Sensor authority is disabled.', 503, true);
  }
  if (config.runtimeSchema !== 'v10') {
    throw makeError('SENSOR_LOGICAL_SERIES_V10_REQUIRED', 'Sensor authority V10 schema is required for logical export.', 409);
  }

  const timeout = drainBudgetOverride ?? drainBudgetMs;
  const pollInterval = pollIntervalOverride ?? pollIntervalMs;
  const waitFn = waitOverride ?? wait;
  validateDrainBudgetParams(timeout, pollInterval, waitFn, makeError);

  let canonicalMeta;
  try {
    canonicalMeta = canonicalExportRecoveryMetadata({
      contract_version: CONTRACT_VERSION,
      operation_id: normalizeUuid(operationId, 'operation_id'),
      job_id: normalizeUuid(jobId, 'job_id')
    });
  } catch (err) {
    throw makeError('SENSOR_LOGICAL_EXPORT_INVALID', err.message, 400);
  }

  if (!snapshotParent || typeof snapshotParent !== 'string') {
    throw makeError('SENSOR_LOGICAL_EXPORT_INVALID', 'Snapshot parent path is required.', 400);
  }

  const resolvedMediaDir = mediaDirOverride !== undefined ? mediaDirOverride : mediaDir;
  validateSnapshotParent(snapshotParent, {
    authorityDir: config.authorityDir,
    notesDir,
    authDir,
    mediaDir: resolvedMediaDir
  }, fs);

  return { timeout, pollInterval, waitFn, canonicalMeta, resolvedMediaDir };
}

async function waitForSensorAuthorityExportDrain({
  service,
  operationId,
  now,
  waitFn,
  timeout,
  pollInterval,
  makeError
}) {
  const startTime = now();
  const maxAttempts = Math.ceil(timeout / pollInterval) + 10;
  let attempts = 0;
  let lastObservedNow = startTime;

  while (true) {
    attempts += 1;
    if (attempts > maxAttempts) {
      throw makeError('SENSOR_COORDINATOR_DRAIN_TIMEOUT', 'Accepted sensor authority writes failed to drain within attempt budget.', 503, true);
    }

    try {
      service.holdMaintenance(operationId);
      return;
    } catch (holdErr) {
      if (!holdErr || holdErr.code !== 'SENSOR_COORDINATOR_DRAINING') throw holdErr;

      const currentNow = now();
      if (currentNow < lastObservedNow) {
        lastObservedNow += pollInterval;
      } else {
        lastObservedNow = currentNow;
      }
      const elapsed = Math.max(0, lastObservedNow - startTime);
      if (elapsed >= timeout) {
        throw makeError('SENSOR_COORDINATOR_DRAIN_TIMEOUT', 'Accepted sensor authority writes failed to drain within budget.', 503, true);
      }
      service.heartbeat(operationId);
      const remaining = timeout - elapsed;
      await waitFn(Math.min(pollInterval, remaining));
    }
  }
}

function verifyAndReleaseSensorAuthorityExportSnapshot({
  snapshotDb,
  service,
  operationId,
  startedAtMs,
  metadataText,
  makeError
}) {
  const snapLock = snapshotDb.prepare('SELECT * FROM sensor_writer_coordinator WHERE singleton=1').get();
  if (!snapLock ||
      snapLock.owner !== EXPORT_OWNER ||
      snapLock.operation_id !== operationId ||
      snapLock.type !== EXPORT_TYPE ||
      snapLock.scope !== EXPORT_SCOPE ||
      snapLock.phase !== 'held' ||
      snapLock.started_at_ms !== startedAtMs ||
      snapLock.recovery_metadata !== metadataText) {
    throw makeError('SENSOR_LOGICAL_EXPORT_COORDINATOR_MISMATCH', 'Captured snapshot coordinator row does not match expected held export state.', 500);
  }

  const coordinatorDb = service.open();
  const releaseResult = coordinatorDb.prepare(`
    DELETE FROM sensor_writer_coordinator
    WHERE singleton=1 AND operation_id=? AND owner=? AND type=? AND scope=? AND phase='held'
      AND started_at_ms=? AND recovery_metadata=?
  `).run(operationId, EXPORT_OWNER, EXPORT_TYPE, EXPORT_SCOPE, startedAtMs, metadataText);

  if (releaseResult.changes !== 1) {
    throw makeError('SENSOR_LOGICAL_EXPORT_RELEASE_FAILED', 'Failed to release source coordinator lock; ownership mismatch.', 503);
  }
}

module.exports = {
  prepareSensorAuthorityExportSnapshot,
  waitForSensorAuthorityExportDrain,
  verifyAndReleaseSensorAuthorityExportSnapshot
};
