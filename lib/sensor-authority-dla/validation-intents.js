'use strict';

const { createGenericValidationError } = require('./errors');
const {
  canonicalLogicalAssignment,
  canonicalLogicalReassignment,
  canonicalLogicalMoveDestination,
  sha256
} = require('../sensor-logical-series-canonical');
const { canonicalImportApplicationResult } = require('../sensor-authority-schema-v10');

const INTENT_PARSERS = Object.freeze({
  'sensor-logical-assignment-v1': canonicalLogicalAssignment,
  'sensor-logical-reassignment-v1': canonicalLogicalReassignment,
  'sensor-logical-move-destination-v1': canonicalLogicalMoveDestination
});

function checkLogicalIntents(db) {
  const stmt = db.prepare(
    'SELECT operation_id, contract_version, intent_blob, intent_hash, series_id, created_at_ms ' +
    'FROM sensor_logical_intents'
  ).safeIntegers(true);

  const seriesCheckStmt = db.prepare(
    'SELECT 1 FROM sensor_logical_series WHERE series_id=?'
  );

  const opCheckStmt = db.prepare(
    'SELECT phase FROM sensor_assignment_operations WHERE operation_id=?'
  );

  for (const row of stmt.iterate()) {
    if (!Buffer.isBuffer(row.intent_blob) || typeof row.intent_hash !== 'string') {
      throw createGenericValidationError({
        check: 'intent_blob_format',
        table: 'sensor_logical_intents',
        message: 'Invalid sensor_logical_intents BLOB or hash format',
        ids: { operationId: row.operation_id }
      });
    }

    const computedRawHash = sha256(row.intent_blob);
    if (computedRawHash !== row.intent_hash) {
      throw createGenericValidationError({
        check: 'intent_blob_hash',
        table: 'sensor_logical_intents',
        message: 'Invalid sensor_logical_intents BLOB hash',
        ids: { operationId: row.operation_id }
      });
    }

    let decoded;
    try {
      decoded = JSON.parse(row.intent_blob.toString('utf8'));
    } catch (_) {
      throw createGenericValidationError({
        check: 'intent_blob_json',
        table: 'sensor_logical_intents',
        message: 'Intent blob is not valid JSON',
        ids: { operationId: row.operation_id }
      });
    }

    const parse = INTENT_PARSERS[row.contract_version];
    if (!parse) {
      throw createGenericValidationError({
        check: 'intent_contract_version',
        table: 'sensor_logical_intents',
        message: 'Unknown intent contract_version',
        ids: { operationId: row.operation_id }
      });
    }

    let canonicalDoc;
    try {
      canonicalDoc = parse(decoded, { allowWhitespaceOnly: true });
    } catch (_) {
      throw createGenericValidationError({
        check: 'intent_canonical',
        table: 'sensor_logical_intents',
        message: 'Intent blob is not canonical',
        ids: { operationId: row.operation_id }
      });
    }

    if (!canonicalDoc.bytes.equals(row.intent_blob)) {
      throw createGenericValidationError({
        check: 'intent_canonical_bytes',
        table: 'sensor_logical_intents',
        message: 'Intent blob bytes mismatch canonical format',
        ids: { operationId: row.operation_id }
      });
    }

    if (canonicalDoc.value.series_id !== row.series_id) {
      throw createGenericValidationError({
        check: 'intent_series_id',
        table: 'sensor_logical_intents',
        message: 'Intent series_id mismatch',
        ids: { operationId: row.operation_id }
      });
    }

    // Check operation
    const op = opCheckStmt.get(row.operation_id);
    if (op && op.phase === 'committed') {
      const seriesExists = seriesCheckStmt.get(row.series_id);
      if (!seriesExists) {
        throw createGenericValidationError({
          check: 'intent_missing_series',
          table: 'sensor_logical_intents',
          message: 'Committed intent references missing logical series',
          ids: { operationId: row.operation_id, seriesId: row.series_id }
        });
      }
    }
  }
}

function checkImportApplications(db) {
  const stmt = db.prepare(
    'SELECT operation_id, document_sha256, archive_version, result_blob, result_hash, applied_at_ms ' +
    'FROM sensor_logical_import_applications'
  ).safeIntegers(true);

  for (const row of stmt.iterate()) {
    if (!Buffer.isBuffer(row.result_blob) || typeof row.result_hash !== 'string') {
      throw createGenericValidationError({
        check: 'import_application_blob_format',
        table: 'sensor_logical_import_applications',
        message: 'Invalid import application result_blob format',
        ids: { operationId: row.operation_id }
      });
    }

    const computed = sha256(row.result_blob);
    if (computed !== row.result_hash) {
      throw createGenericValidationError({
        check: 'import_application_blob_hash',
        table: 'sensor_logical_import_applications',
        message: 'Invalid import application result_blob hash',
        ids: { operationId: row.operation_id }
      });
    }

    let decoded;
    try {
      decoded = JSON.parse(row.result_blob.toString('utf8'));
    } catch (_) {
      throw createGenericValidationError({
        check: 'import_application_json',
        table: 'sensor_logical_import_applications',
        message: 'Import application result_blob is not valid JSON',
        ids: { operationId: row.operation_id }
      });
    }

    let canonicalDoc;
    try {
      canonicalDoc = canonicalImportApplicationResult(decoded);
    } catch (_) {
      throw createGenericValidationError({
        check: 'import_application_canonical',
        table: 'sensor_logical_import_applications',
        message: 'Import application result is not canonical',
        ids: { operationId: row.operation_id }
      });
    }

    if (!canonicalDoc.bytes.equals(row.result_blob)) {
      throw createGenericValidationError({
        check: 'import_application_canonical_bytes',
        table: 'sensor_logical_import_applications',
        message: 'Import application result bytes mismatch canonical format',
        ids: { operationId: row.operation_id }
      });
    }

    if (canonicalDoc.value.operation_id !== row.operation_id) {
      throw createGenericValidationError({
        check: 'import_application_fields_mismatch',
        table: 'sensor_logical_import_applications',
        message: 'Import application operation_id mismatch',
        ids: { operationId: row.operation_id }
      });
    }
    if (canonicalDoc.value.document_sha256 !== row.document_sha256) {
      throw createGenericValidationError({
        check: 'import_application_fields_mismatch',
        table: 'sensor_logical_import_applications',
        message: 'Import application document_sha256 mismatch',
        ids: { operationId: row.operation_id }
      });
    }
    if (canonicalDoc.value.archive_version !== Number(row.archive_version)) {
      throw createGenericValidationError({
        check: 'import_application_fields_mismatch',
        table: 'sensor_logical_import_applications',
        message: 'Import application archive_version mismatch',
        ids: { operationId: row.operation_id }
      });
    }
    if (canonicalDoc.value.applied_at_ms !== Number(row.applied_at_ms)) {
      throw createGenericValidationError({
        check: 'import_application_fields_mismatch',
        table: 'sensor_logical_import_applications',
        message: 'Import application applied_at_ms mismatch',
        ids: { operationId: row.operation_id }
      });
    }
  }
}

module.exports = {
  checkLogicalIntents,
  checkImportApplications
};
