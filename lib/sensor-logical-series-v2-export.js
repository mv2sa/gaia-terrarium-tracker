'use strict';

const { canonicalCompanionArchiveV2 } = require('./sensor-logical-series-v2-canonical');
const { validateV10 } = require('./sensor-authority-schema-v10');

function utf8Compare(a, b) {
  return Buffer.compare(Buffer.from(String(a), 'utf8'), Buffer.from(String(b), 'utf8'));
}

function exportLogicalSeriesMetadataV2({
  database,
  assertV10Schema,
  transact,
  fail,
  sha256,
  canonicalBytes,
  now
}) {
  assertV10Schema();
  return transact(() => {
    validateV10(database, () => fail('SENSOR_LOGICAL_EXPORT_INVALID', 'Database validation failed before export.', 500));

    const seriesRows = database.prepare(`
      SELECT series_id, terrarium_id, recorded_label, name, purpose, name_version, purpose_version, status, created_at_ms
      FROM sensor_logical_series
      WHERE status IN ('active', 'retired', 'detached')
      ORDER BY series_id
    `).all();

    const series = seriesRows.map(row => {
      const payload = {
        series_id: row.series_id,
        terrarium_id: row.terrarium_id,
        recorded_label: row.recorded_label,
        name: row.name,
        purpose: row.purpose,
        name_version: row.name_version,
        purpose_version: row.purpose_version,
        status: row.status,
        created_at_ms: row.created_at_ms
      };
      const entry_sha256 = sha256(canonicalBytes(payload));
      return { ...payload, entry_sha256 };
    }).sort((a, b) => utf8Compare(a.series_id, b.series_id));

    const exportedSeriesIds = new Set(series.map(row => row.series_id));

    const eventRows = database.prepare(`
      SELECT event_id, operation_id, series_id, prior_name, new_name, prior_version, new_version, request_sha256, created_at_ms
      FROM sensor_logical_name_events
      ORDER BY series_id, new_version, event_id
    `).all();

    const name_events = eventRows.filter(row => exportedSeriesIds.has(row.series_id)).map(row => {
      const payload = {
        event_id: row.event_id,
        operation_id: row.operation_id,
        series_id: row.series_id,
        prior_name: row.prior_name,
        new_name: row.new_name,
        prior_version: row.prior_version,
        new_version: row.new_version,
        request_sha256: row.request_sha256,
        created_at_ms: row.created_at_ms
      };
      const entry_sha256 = sha256(canonicalBytes(payload));
      return { ...payload, entry_sha256 };
    });

    const renameRows = database.prepare(`
      SELECT operation_id, series_id, request_sha256, result, name, name_version, created_at_ms
      FROM sensor_logical_rename_requests
      ORDER BY operation_id
    `).all();

    const rename_requests = renameRows.filter(row => exportedSeriesIds.has(row.series_id)).map(row => {
      const payload = {
        operation_id: row.operation_id,
        series_id: row.series_id,
        request_sha256: row.request_sha256,
        result: row.result,
        name: row.name,
        name_version: row.name_version,
        created_at_ms: row.created_at_ms
      };
      const entry_sha256 = sha256(canonicalBytes(payload));
      return { ...payload, entry_sha256 };
    });

    const purposeEventRows = database.prepare(`
      SELECT event_id, operation_id, series_id, prior_purpose, new_purpose, prior_version, new_version, request_sha256, created_at_ms
      FROM sensor_logical_purpose_events
      ORDER BY series_id, new_version, event_id
    `).all();

    const purpose_events = purposeEventRows.filter(row => exportedSeriesIds.has(row.series_id)).map(row => {
      const payload = {
        event_id: row.event_id,
        operation_id: row.operation_id,
        series_id: row.series_id,
        prior_purpose: row.prior_purpose,
        new_purpose: row.new_purpose,
        prior_version: row.prior_version,
        new_version: row.new_version,
        request_sha256: row.request_sha256,
        created_at_ms: row.created_at_ms
      };
      const entry_sha256 = sha256(canonicalBytes(payload));
      return { ...payload, entry_sha256 };
    });

    const purposeRequestRows = database.prepare(`
      SELECT operation_id, series_id, base_purpose_version, purpose, request_sha256, result, purpose_version, created_at_ms
      FROM sensor_logical_purpose_requests
      ORDER BY operation_id
    `).all();

    const purpose_requests = purposeRequestRows.filter(row => exportedSeriesIds.has(row.series_id)).map(row => {
      const payload = {
        operation_id: row.operation_id,
        series_id: row.series_id,
        base_purpose_version: row.base_purpose_version,
        purpose: row.purpose,
        request_sha256: row.request_sha256,
        result: row.result,
        purpose_version: row.purpose_version,
        created_at_ms: row.created_at_ms
      };
      const entry_sha256 = sha256(canonicalBytes(payload));
      return { ...payload, entry_sha256 };
    });

    const resRows = database.prepare(`
      SELECT terrarium_id, name, series_id, reserved_at_ms
      FROM sensor_logical_name_reservations
      ORDER BY terrarium_id, name
    `).all();

    const name_reservations = resRows.filter(row => exportedSeriesIds.has(row.series_id)).map(row => {
      const payload = {
        terrarium_id: row.terrarium_id,
        name: row.name,
        series_id: row.series_id,
        reserved_at_ms: row.reserved_at_ms
      };
      const entry_sha256 = sha256(canonicalBytes(payload));
      return { ...payload, entry_sha256 };
    }).sort((a, b) => utf8Compare(a.terrarium_id, b.terrarium_id) || utf8Compare(a.name, b.name));

    const memRows = database.prepare(`
      SELECT m.series_id, m.producer_id, m.terrarium_id, m.recorded_label, m.reason, m.linked_at_ms
      FROM sensor_logical_memberships m
      WHERE m.series_id IN (SELECT series_id FROM sensor_logical_series WHERE status IN ('active', 'retired', 'detached'))
        AND (m.reason <> 'assignment'
          OR NOT EXISTS(SELECT 1 FROM sensor_assignment_entries e WHERE e.new_producer_id = m.producer_id)
          OR EXISTS(SELECT 1 FROM sensor_assignment_entries e JOIN sensor_assignment_operations o USING(operation_id)
            WHERE e.new_producer_id = m.producer_id AND o.phase = 'committed'))
      ORDER BY m.series_id, m.producer_id
    `).all();

    const memberships = memRows.map(row => {
      const payload = {
        series_id: row.series_id,
        producer_id: row.producer_id,
        terrarium_id: row.terrarium_id,
        recorded_label: row.recorded_label,
        reason: row.reason,
        linked_at_ms: row.linked_at_ms
      };
      const entry_sha256 = sha256(canonicalBytes(payload));
      return { ...payload, entry_sha256 };
    }).sort((a, b) => utf8Compare(a.series_id, b.series_id) || utf8Compare(a.producer_id, b.producer_id));

    const docPayload = {
      format: 'gaia-sensor-logical-series',
      version: 2,
      generated_at: new Date(now()).toISOString(),
      source_schema: 10,
      series,
      name_events,
      rename_requests,
      purpose_events,
      purpose_requests,
      name_reservations,
      memberships
    };

    const docSha = sha256(canonicalBytes(docPayload));
    const canonical = canonicalCompanionArchiveV2({ ...docPayload, document_sha256: docSha });
    return canonical.value;
  });
}

module.exports = {
  exportLogicalSeriesMetadataV2
};
