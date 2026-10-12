'use strict';

const { validateV10 } = require('./sensor-authority-schema-v10');
const {
  createSensorLogicalSeriesImportRecovery
} = require('./sensor-logical-series-import-recovery');
const {
  CONTRACT_VERSION,
  EXPORT_OWNER,
  EXPORT_TYPE,
  EXPORT_SCOPE,
  parseCanonicalExportRecoveryMetadata
} = require('./sensor-logical-authority-export-canonical');

function recoveryError(message) {
  return Object.assign(new Error(message), {
    code: 'SENSOR_LOGICAL_EXPORT_RECOVERY_BLOCKED',
    status: 503,
    statusCode: 503,
    retryable: false
  });
}

function createSensorLogicalAuthorityExportRecovery({ database, step = () => {} } = {}) {
  if (!database || typeof database.prepare !== 'function' || typeof database.transaction !== 'function') {
    throw new TypeError('A sensor authority database is required.');
  }

  const transact = callback => database.transaction(callback).immediate();

  function recoverExportLock(lock) {
    if (lock.owner !== EXPORT_OWNER) {
      throw recoveryError('Coordinator is not an export coordinator.');
    }
    if (lock.type !== EXPORT_TYPE || lock.scope !== EXPORT_SCOPE) {
      throw recoveryError('Export coordinator type or scope is invalid.');
    }
    if (lock.phase !== 'draining' && lock.phase !== 'held') {
      throw recoveryError(`Export coordinator phase '${lock.phase}' cannot be recovered.`);
    }

    let metadata;
    try {
      if (typeof lock.recovery_metadata !== 'string') {
        throw recoveryError('Export coordinator metadata is missing.');
      }
      const canonical = parseCanonicalExportRecoveryMetadata(lock.recovery_metadata);
      metadata = canonical.value;
    } catch (err) {
      if (err && err.code === 'SENSOR_LOGICAL_EXPORT_RECOVERY_BLOCKED') throw err;
      throw recoveryError(`Export coordinator metadata is invalid: ${err.message}`);
    }

    if (metadata.operation_id !== lock.operation_id) {
      throw recoveryError('Export coordinator identity does not match metadata operation_id.');
    }

    if (!Number.isSafeInteger(lock.started_at_ms) || lock.started_at_ms < 0) {
      throw recoveryError('Export coordinator started_at_ms is invalid.');
    }

    try {
      validateV10(database);
    } catch (_) {
      throw recoveryError('V10 authority validation failed during export recovery.');
    }

    step('export-recovery-before-delete', database);
    const result = database.prepare(`
      DELETE FROM sensor_writer_coordinator
      WHERE singleton=1 AND operation_id=? AND owner=? AND type=? AND scope=? AND phase=?
        AND started_at_ms=? AND recovery_metadata=?
    `).run(lock.operation_id, lock.owner, lock.type, lock.scope, lock.phase, lock.started_at_ms, lock.recovery_metadata);

    if (result.changes !== 1) {
      throw recoveryError('Export coordinator changed during recovery release.');
    }
    step('export-recovery-after-delete', database);

    return Object.freeze({
      status: 'released_export',
      operation_id: metadata.operation_id,
      job_id: metadata.job_id,
      phase: lock.phase,
      released: true
    });
  }

  function recoverStartupCoordinator() {
    const lock = database.prepare('SELECT * FROM sensor_writer_coordinator WHERE singleton=1').get();
    if (!lock) {
      return Object.freeze({ status: 'no_coordinator', released: false, committed: null });
    }

    if (lock.owner === EXPORT_OWNER) {
      return recoverHeldExport();
    }

    return createSensorLogicalSeriesImportRecovery({ database, step }).recoverHeldImport();
  }

  function recoverHeldExport() {
    const outcome = transact(() => {
      const lock = database.prepare('SELECT * FROM sensor_writer_coordinator WHERE singleton=1').get();
      if (!lock) {
        return Object.freeze({ status: 'no_coordinator', released: false, committed: null });
      }
      return recoverExportLock(lock);
    });

    if (outcome && outcome.status === 'released_export') {
      step('export-recovery-after-commit', database);
    }
    return outcome;
  }

  return Object.freeze({
    recoverStartupCoordinator,
    recoverHeldExport
  });
}

function recoverStartupCoordinator(options) {
  return createSensorLogicalAuthorityExportRecovery(options).recoverStartupCoordinator();
}

module.exports = {
  OWNER: EXPORT_OWNER,
  CONTRACT_VERSION,
  createSensorLogicalAuthorityExportRecovery,
  recoverStartupCoordinator
};
