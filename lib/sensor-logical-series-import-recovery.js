'use strict';

const { validateV10, canonicalImportApplicationResult } = require('./sensor-authority-schema-v10');
const { canonicalImportRecoveryMetadata } = require('./sensor-logical-series-v2-canonical');

const OWNER = 'v10-logical-series-companion-import';

function recoveryError(message) {
  return Object.assign(new Error(message), {
    code: 'SENSOR_LOGICAL_IMPORT_RECOVERY_BLOCKED',
    status: 503,
    retryable: false
  });
}

function block(message) {
  throw recoveryError(message);
}

function exactProof(row, metadata) {
  const proof = canonicalImportApplicationResult(JSON.parse(row.result_blob.toString('utf8')));
  const expected = {
    operation_id: metadata.operation_id,
    document_sha256: metadata.document_sha256,
    archive_version: metadata.archive_version,
    applied_at_ms: row.applied_at_ms
  };
  if (proof.value.operation_id !== expected.operation_id ||
      proof.value.document_sha256 !== expected.document_sha256 ||
      proof.value.archive_version !== expected.archive_version ||
      proof.value.applied_at_ms !== expected.applied_at_ms ||
      row.operation_id !== expected.operation_id ||
      row.document_sha256 !== expected.document_sha256 ||
      row.archive_version !== expected.archive_version) {
    block('Import application proof does not match coordinator metadata.');
  }
  return proof.value;
}

function createSensorLogicalSeriesImportRecovery({ database, step = () => {} } = {}) {
  if (!database || typeof database.prepare !== 'function' || typeof database.transaction !== 'function') {
    throw new TypeError('A sensor authority database is required.');
  }
  const transact = callback => database.transaction(callback).immediate();

  function releaseExact(lock) {
    step('v2-import-recovery-before-delete', database);
    const result = database.prepare(`
      DELETE FROM sensor_writer_coordinator
      WHERE singleton=1 AND operation_id=? AND owner=? AND type=? AND scope=? AND phase=?
        AND recovery_metadata=?
    `).run(lock.operation_id, lock.owner, lock.type, lock.scope, lock.phase, lock.recovery_metadata);
    if (result.changes !== 1) block('Import coordinator changed during recovery release.');
    step('v2-import-recovery-after-delete', database);
  }

  function recoverHeldImport() {
    const outcome = transact(() => {
      const lock = database.prepare('SELECT * FROM sensor_writer_coordinator WHERE singleton=1').get();
      if (!lock) {
        return Object.freeze({ status: 'no_coordinator', released: false, committed: null });
      }
      if (lock.owner !== OWNER || lock.type !== 'import' || lock.scope !== 'all' || lock.phase !== 'held') {
        block('Coordinator is not an exact held companion import.');
      }

      let metadata;
      try {
        const parsed = JSON.parse(lock.recovery_metadata);
        const canonical = canonicalImportRecoveryMetadata(parsed);
        if (canonical.bytes.toString('utf8') !== lock.recovery_metadata) {
          block('Import coordinator metadata is not canonical.');
        }
        metadata = canonical.value;
      } catch (error) {
        if (error && error.code === 'SENSOR_LOGICAL_IMPORT_RECOVERY_BLOCKED') throw error;
        block('Import coordinator metadata is invalid.');
      }
      if (metadata.operation_id !== lock.operation_id) {
        block('Import coordinator identity does not match its metadata.');
      }

      try {
        validateV10(database);
      } catch (_) {
        block('V10 authority validation failed during import recovery.');
      }

      const proofs = database.prepare(`
        SELECT document_sha256,operation_id,archive_version,result_blob,result_hash,applied_at_ms
        FROM sensor_logical_import_applications
        WHERE document_sha256=? OR operation_id=?
        ORDER BY document_sha256,operation_id
      `).all(metadata.document_sha256, metadata.operation_id);
      if (proofs.length > 1) block('Conflicting import application proofs exist.');

      if (proofs.length === 0) {
        releaseExact(lock);
        return Object.freeze({
          status: 'released_rolled_back',
          operation_id: metadata.operation_id,
          document_sha256: metadata.document_sha256,
          archive_version: metadata.archive_version,
          released: true,
          committed: false
        });
      }

      const result = exactProof(proofs[0], metadata);
      releaseExact(lock);
      return Object.freeze({
        status: 'released_committed',
        operation_id: metadata.operation_id,
        document_sha256: metadata.document_sha256,
        archive_version: metadata.archive_version,
        result: result.result,
        series_added: result.series_added,
        name_events_added: result.name_events_added,
        rename_requests_added: result.rename_requests_added,
        purpose_events_added: result.purpose_events_added,
        purpose_requests_added: result.purpose_requests_added,
        reservations_added: result.reservations_added,
        memberships_added: result.memberships_added,
        detached_memberships: result.detached_memberships,
        released: true,
        committed: true
      });
    });
    step('v2-import-recovery-after-commit', database);
    return outcome;
  }

  return Object.freeze({ recoverHeldImport });
}

module.exports = {
  OWNER,
  createSensorLogicalSeriesImportRecovery
};
