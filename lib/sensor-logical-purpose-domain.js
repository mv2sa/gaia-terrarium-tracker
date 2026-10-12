'use strict';

const crypto = require('crypto');
const canonical = require('./sensor-assignment-canonical');
const { sha256, canonicalBytes } = require('./sensor-logical-series-canonical');
const { canonicalPurposeRequest } = require('./sensor-authority-schema-v10');

function domainError(code, message, status) {
  return Object.assign(new Error(message), { code, status, retryable: false });
}

function createSensorLogicalPurposeDomain({
  database,
  now = Date.now,
  randomUUID = crypto.randomUUID
} = {}) {
  if (!database || typeof database.prepare !== 'function' || typeof database.transaction !== 'function') {
    throw new TypeError('A sensor authority database is required.');
  }

  const transact = callback => database.transaction(callback).immediate();
  const fail = (code, message, status) => { throw domainError(code, message, status); };

  function updatePurpose(input) {
    const normalized = canonicalPurposeRequest(input);
    const { operation_id, series_id, base_purpose_version, purpose } = normalized.value;

    return transact(() => {
      const existingReq = database.prepare(`
        SELECT operation_id, series_id, request_sha256, result, purpose, purpose_version
        FROM sensor_logical_purpose_requests
        WHERE operation_id=?
      `).get(operation_id);

      if (existingReq) {
        if (existingReq.request_sha256 === normalized.sha256 && existingReq.series_id === series_id) {
          return {
            contract_version: 'sensor-logical-purpose-update-result-v1',
            operation_id: existingReq.operation_id,
            series_id: existingReq.series_id,
            purpose: existingReq.purpose,
            purpose_version: existingReq.purpose_version,
            result: existingReq.result,
            replayed: true
          };
        }
        fail('SENSOR_LOGICAL_PURPOSE_CONFLICT', 'Operation id was already used with conflicting request content.', 409);
      }

      const series = database.prepare(`
        SELECT series_id, terrarium_id, recorded_label, name, purpose, name_version, status, created_at_ms, updated_at_ms, purpose_version
        FROM sensor_logical_series
        WHERE series_id=?
      `).get(series_id);

      if (!series) fail('SENSOR_LOGICAL_SERIES_NOT_FOUND', 'Logical series not found.', 404);
      if (series.status === 'staged') fail('SENSOR_LOGICAL_SERIES_STAGED', 'Staged series cannot have purpose updated.', 409);
      if (series.purpose_version !== base_purpose_version) fail('SENSOR_LOGICAL_PURPOSE_STALE_VERSION', 'Series purpose version has changed.', 409);

      const createdAt = now();

      if (series.purpose === purpose) {
        database.prepare(`
          INSERT INTO sensor_logical_purpose_requests (
            operation_id, series_id, base_purpose_version, purpose, request_blob, request_sha256, result, purpose_version, created_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          operation_id,
          series_id,
          base_purpose_version,
          series.purpose,
          normalized.bytes,
          normalized.sha256,
          'no_change',
          series.purpose_version,
          createdAt
        );

        return {
          contract_version: 'sensor-logical-purpose-update-result-v1',
          operation_id,
          series_id,
          purpose: series.purpose,
          purpose_version: series.purpose_version,
          result: 'no_change',
          replayed: false
        };
      }

      const nextVersion = series.purpose_version + 1;
      const rawEventId = randomUUID();
      const eventId = canonical.normalizeId(rawEventId, 'event_id');

      const eventPayload = {
        event_id: eventId,
        operation_id,
        series_id,
        prior_purpose: series.purpose,
        new_purpose: purpose,
        prior_version: series.purpose_version,
        new_version: nextVersion,
        request_sha256: normalized.sha256,
        created_at_ms: createdAt
      };
      const entryHash = sha256(canonicalBytes(eventPayload));

      database.prepare(`
        INSERT INTO sensor_logical_purpose_requests (
          operation_id, series_id, base_purpose_version, purpose, request_blob, request_sha256, result, purpose_version, created_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        operation_id,
        series_id,
        base_purpose_version,
        purpose,
        normalized.bytes,
        normalized.sha256,
        'updated',
        nextVersion,
        createdAt
      );

      database.prepare(`
        INSERT INTO sensor_logical_purpose_events (
          event_id, operation_id, series_id, prior_purpose, new_purpose, prior_version, new_version, request_sha256, created_at_ms, entry_sha256
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        eventId,
        operation_id,
        series_id,
        series.purpose,
        purpose,
        series.purpose_version,
        nextVersion,
        normalized.sha256,
        createdAt,
        entryHash
      );

      database.prepare(`
        UPDATE sensor_logical_series
        SET purpose = ?, purpose_version = ?, updated_at_ms = ?
        WHERE series_id = ?
      `).run(
        purpose,
        nextVersion,
        createdAt,
        series_id
      );

      return {
        contract_version: 'sensor-logical-purpose-update-result-v1',
        operation_id,
        series_id,
        purpose,
        purpose_version: nextVersion,
        result: 'updated',
        replayed: false
      };
    });
  }

  return Object.freeze({
    updatePurpose
  });
}

module.exports = {
  createSensorLogicalPurposeDomain
};
