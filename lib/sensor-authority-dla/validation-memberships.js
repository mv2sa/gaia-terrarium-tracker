'use strict';

const { createGenericValidationError } = require('./errors');
const { canonicalMembershipEntry } = require('../sensor-logical-series-v2-canonical');

function rejectMembership(message) {
  throw createGenericValidationError({ check: 'memberships_residue', table: 'sensor_logical_memberships', message });
}

function membershipKey(row) {
  return JSON.stringify([row.series_id, row.producer_id]);
}

function companionIndex(memberships) {
  if (memberships === undefined || memberships === null) {
    rejectMembership('companionMemberships option is mandatory');
  }
  if (typeof memberships !== 'object' || typeof memberships[Symbol.iterator] !== 'function') {
    rejectMembership('companionMemberships must be an iterable collection');
  }
  const index = new Map();
  for (const entry of memberships) {
    let canonical;
    try {
      // The existing V2 parser owns exact keys, types, identifiers, safe time,
      // reason enumeration and the canonical hash of all six retained fields.
      canonical = canonicalMembershipEntry(entry);
    } catch (_) {
      rejectMembership('Companion membership must be a complete canonical object');
    }
    if (Object.keys(canonical).some(field => canonical[field] !== entry[field])) {
      rejectMembership('Companion membership fields must already be canonical');
    }
    const key = membershipKey(canonical);
    if (index.has(key)) rejectMembership('Duplicate companion membership');
    index.set(key, canonical);
  }
  return index;
}

function checkMembershipsResidue(db, companionMemberships) {
  const companion = companionIndex(companionMemberships);
  const rows = db.prepare(`SELECT m.series_id, m.producer_id, m.terrarium_id,
      m.recorded_label, m.reason, m.linked_at_ms,
      s.status IN ('active','retired','detached') AS retained_series,
      EXISTS(SELECT 1 FROM sensor_assignment_entries e WHERE e.new_producer_id=m.producer_id) AS has_entries,
      EXISTS(SELECT 1 FROM sensor_assignment_entries e LEFT JOIN sensor_assignment_operations o USING(operation_id)
        WHERE e.new_producer_id=m.producer_id AND o.phase IS NOT 'cancelled') AS not_cancelled,
      (s.status IN ('active','retired','detached') AND (m.reason<>'assignment'
        OR NOT EXISTS(SELECT 1 FROM sensor_assignment_entries e WHERE e.new_producer_id=m.producer_id)
        OR EXISTS(SELECT 1 FROM sensor_assignment_entries e JOIN sensor_assignment_operations o USING(operation_id)
          WHERE e.new_producer_id=m.producer_id AND o.phase='committed'))) AS exported
    FROM sensor_logical_memberships m LEFT JOIN sensor_logical_series s USING(series_id)`)
    .safeIntegers(true);

  for (const row of rows.iterate()) {
    const key = membershipKey(row);
    const entry = companion.get(key);
    if (row.exported) {
      if (!entry) rejectMembership('Companion membership does not match the exporter projection');
      const fields = ['series_id', 'producer_id', 'terrarium_id', 'recorded_label', 'reason'];
      if (fields.some(field => row[field] !== entry[field]) || row.linked_at_ms !== BigInt(entry.linked_at_ms)) {
        rejectMembership('Companion membership retained fields differ from the raw row');
      }
      companion.delete(key);
    } else {
      if (entry) rejectMembership('Companion contains a membership excluded by the exporter');
      if (!row.retained_series || row.reason !== 'assignment' || !row.has_entries || row.not_cancelled) {
        rejectMembership('Unexplained membership residue: only all-cancelled assignment entries may be omitted');
      }
    }
  }
  if (companion.size) rejectMembership('Companion membership does not exist in sensor_logical_memberships');
}

module.exports = { checkMembershipsResidue };
