'use strict';

const crypto = require('crypto');
const canonical = require('./sensor-assignment-canonical');
const {
  canonicalRenameRequest,
  normalizeSeriesId,
  sha256,
  canonicalBytes
} = require('./sensor-logical-series-canonical');

function domainError(code, message, status, retryable = false) {
  return Object.assign(new Error(message), { code, status, retryable });
}

function createSensorLogicalSeriesDomain({
  database,
  now = Date.now,
  randomUUID = crypto.randomUUID
}) {
  if (!database || typeof database.prepare !== 'function' || typeof database.transaction !== 'function') {
    throw new TypeError('A sensor authority database is required.');
  }

  const transact = callback => database.transaction(callback).immediate();
  const fail = (code, message, status) => { throw domainError(code, message, status); };

  function listLogicalSeries() {
    const rows = database.prepare(`
      SELECT series_id, terrarium_id, recorded_label, name, purpose, name_version, status
      FROM sensor_logical_series
      ORDER BY terrarium_id, name, series_id
    `).all();
    return {
      contract_version: 'sensor-logical-series-browser-v1',
      series: rows
    };
  }

  function getLogicalSeries(seriesId) {
    const row = database.prepare(`
      SELECT series_id, terrarium_id, recorded_label, name, purpose, name_version, status, created_at_ms, updated_at_ms
      FROM sensor_logical_series
      WHERE series_id=?
    `).get(normalizeSeriesId(seriesId));
    return row || null;
  }

  function renameLogicalSeries(input) {
    const normalized = canonicalRenameRequest(input);
    const { operation_id, series_id, base_name_version, name } = normalized.value;

    return transact(() => {
      // Check replay by operation_id in rename requests ledger
      const existingReq = database.prepare(`
        SELECT operation_id, series_id, request_sha256, result, name, name_version
        FROM sensor_logical_rename_requests
        WHERE operation_id=?
      `).get(operation_id);

      if (existingReq) {
        if (existingReq.request_sha256 === normalized.sha256 && existingReq.series_id === series_id) {
          const series = database.prepare('SELECT purpose FROM sensor_logical_series WHERE series_id=?').get(series_id);
          const result = existingReq.result === 'renamed' ? 'replay' : existingReq.result;
          return {
            operation_id,
            series_id,
            name: existingReq.name,
            purpose: series.purpose,
            name_version: existingReq.name_version,
            result
          };
        }
        fail('SENSOR_LOGICAL_RENAME_CONFLICT', 'Operation id was already used for different content.', 409);
      }

      const series = database.prepare(`
        SELECT series_id, terrarium_id, recorded_label, name, purpose, name_version, status
        FROM sensor_logical_series
        WHERE series_id=?
      `).get(series_id);

      if (!series) fail('SENSOR_LOGICAL_SERIES_NOT_FOUND', 'Logical series not found.', 404);
      if (series.status === 'staged') fail('SENSOR_LOGICAL_SERIES_STAGED', 'Staged series cannot be renamed.', 409);
      if (series.name_version !== base_name_version) fail('SENSOR_LOGICAL_STALE_VERSION', 'Series name version has changed.', 409);

      if (series.name === name) {
        const createdAt = now();
        database.prepare('INSERT INTO sensor_logical_rename_requests VALUES (?,?,?,?,?,?,?)').run(
          operation_id, series_id, normalized.sha256, 'no_change', series.name, series.name_version, createdAt
        );
        return {
          operation_id,
          series_id,
          name: series.name,
          purpose: series.purpose,
          name_version: series.name_version,
          result: 'no_change'
        };
      }

      // Check if name is already reserved in this terrarium
      const reservation = database.prepare(`
        SELECT series_id FROM sensor_logical_name_reservations WHERE terrarium_id=? AND name=?
      `).get(series.terrarium_id, name);

      if (reservation && reservation.series_id !== series.series_id) {
        fail('SENSOR_LOGICAL_NAME_RESERVED', 'The requested name is already reserved in this terrarium.', 409);
      }

      const createdAt = now();
      const nextVersion = series.name_version + 1;
      const eventId = canonical.normalizeId(randomUUID(), 'event_id');

      const eventPayload = {
        event_id: eventId,
        operation_id,
        series_id,
        prior_name: series.name,
        new_name: name,
        prior_version: series.name_version,
        new_version: nextVersion,
        request_sha256: normalized.sha256,
        created_at_ms: createdAt
      };
      const entryHash = sha256(canonicalBytes(eventPayload));

      if (!reservation) {
        database.prepare('INSERT INTO sensor_logical_name_reservations VALUES (?,?,?,?)').run(series.terrarium_id, name, series_id, createdAt);
      }
      database.prepare('UPDATE sensor_logical_series SET name=?, name_version=?, updated_at_ms=? WHERE series_id=?').run(name, nextVersion, createdAt, series_id);
      database.prepare('INSERT INTO sensor_logical_name_events VALUES (?,?,?,?,?,?,?,?,?,?)').run(
        eventId, operation_id, series_id, series.name, name, series.name_version, nextVersion, normalized.sha256, createdAt, entryHash
      );
      database.prepare('INSERT INTO sensor_logical_rename_requests VALUES (?,?,?,?,?,?,?)').run(
        operation_id, series_id, normalized.sha256, 'renamed', name, nextVersion, createdAt
      );

      return {
        operation_id,
        series_id,
        name,
        purpose: series.purpose,
        name_version: nextVersion,
        result: 'renamed'
      };
    });
  }

  return Object.freeze({
    listLogicalSeries,
    getLogicalSeries,
    renameLogicalSeries
  });
}

module.exports = {
  createSensorLogicalSeriesDomain
};
