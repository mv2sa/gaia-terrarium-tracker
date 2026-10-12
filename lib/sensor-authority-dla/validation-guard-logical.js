'use strict';

const { canonicalPurposeRequest } = require('../sensor-authority-schema-v10');
const { canonicalBytes, sha256 } = require('../sensor-logical-series-canonical');
const { createGenericValidationError } = require('./errors');

function rejectReplay(table) {
  throw createGenericValidationError({ check: 'logical_replay', table });
}

function checkLogicalReplay(db) {
  for (const [kind, result] of [['name', 'renamed'], ['purpose', 'updated']]) {
    const table = `sensor_logical_${kind}_events`;
    const requests = kind === 'name' ? 'sensor_logical_rename_requests' : 'sensor_logical_purpose_requests';
    const bad = db.prepare(`SELECT 1 FROM ${table} e
      LEFT JOIN sensor_logical_series s ON s.series_id=e.series_id
      LEFT JOIN ${requests} r ON r.operation_id=e.operation_id
      WHERE s.series_id IS NULL OR r.operation_id IS NULL OR r.result<>?
      OR r.series_id IS NOT e.series_id OR r.request_sha256 IS NOT e.request_sha256
      OR r.${kind} IS NOT e.new_${kind} OR r.${kind}_version IS NOT e.new_version
      OR r.created_at_ms IS NOT e.created_at_ms
      OR (e.new_version=s.${kind}_version AND e.new_${kind} IS NOT s.${kind})
      OR (e.prior_version>1 AND NOT EXISTS (SELECT 1 FROM ${table} p
        WHERE p.series_id=e.series_id AND p.new_version=e.prior_version
        AND p.new_${kind}=e.prior_${kind} AND p.created_at_ms<=e.created_at_ms))
      LIMIT 1`).safeIntegers(true).get(result);
    const duplicate = db.prepare(`SELECT 1 FROM ${table} GROUP BY operation_id HAVING COUNT(*)<>1 LIMIT 1`).get();
    if (bad || duplicate) rejectReplay(table);

    // A no-change request refers to the value at its historical base version,
    // not necessarily the series' current value.
    const wrongNoChange = db.prepare(`SELECT 1 FROM ${requests} r WHERE r.result='no_change'
      AND NOT EXISTS (SELECT 1 FROM sensor_logical_series s WHERE s.series_id=r.series_id
        AND ((s.${kind}_version=r.${kind}_version AND s.${kind}=r.${kind})
          OR EXISTS (SELECT 1 FROM ${table} e WHERE e.series_id=r.series_id
            AND ((e.new_version=r.${kind}_version AND e.new_${kind}=r.${kind})
              OR (e.prior_version=r.${kind}_version AND e.prior_${kind}=r.${kind}))))) LIMIT 1`).get();
    if (wrongNoChange) rejectReplay(requests);
  }
  checkRequestBytes(db);
}

function checkRequestBytes(db) {
  for (const row of db.prepare('SELECT * FROM sensor_logical_rename_requests').safeIntegers(true).iterate()) {
    const base = Number(row.name_version) - (row.result === 'renamed' ? 1 : 0);
    const expected = sha256(canonicalBytes({ operation_id: row.operation_id, series_id: row.series_id,
      base_name_version: base, name: row.name }));
    if (expected !== row.request_sha256) rejectReplay('sensor_logical_rename_requests');
  }
  for (const row of db.prepare('SELECT * FROM sensor_logical_purpose_requests').safeIntegers(true).iterate()) {
    let expected;
    try {
      expected = canonicalPurposeRequest({ contract_version: 'sensor-logical-purpose-update-v1',
        operation_id: row.operation_id, series_id: row.series_id,
        base_purpose_version: Number(row.base_purpose_version), purpose: row.purpose }, { allowWhitespaceOnly: true });
    } catch (_) {
      rejectReplay('sensor_logical_purpose_requests');
    }
    if (!expected.bytes.equals(row.request_blob) || expected.sha256 !== row.request_sha256) {
      rejectReplay('sensor_logical_purpose_requests');
    }
  }
}

module.exports = { checkLogicalReplay };
