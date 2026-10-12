'use strict';

const { createGenericValidationError } = require('./errors');
const { verifyRecomputableContentHash } = require('./evidence');
const { INCLUDED_TABLES } = require('./source-spec');

function checkTableContentHashes(db, tableName) {
  if (!INCLUDED_TABLES.includes(tableName)) {
    throw createGenericValidationError({
      check: 'unknown_table',
      table: tableName,
      message: `Cannot stream content hashes for unincluded table: ${tableName}`
    });
  }

  if (tableName === 'sensor_events') {
    const stmt = db.prepare(
      'SELECT e.*, g.range_end AS gap_range_end, g.reason AS gap_reason ' +
      'FROM sensor_events e ' +
      'LEFT JOIN sensor_gap_markers g ' +
      '  ON g.producer_id = e.producer_id ' +
      ' AND g.generation_id = e.generation_id ' +
      ' AND g.sequence = e.sequence ' +
      'ORDER BY e.event_rowid ASC'
    ).safeIntegers(true);

    let gapEventsCount = 0;
    for (const row of stmt.iterate()) {
      const isGap = row.event_type === 'gap_marker';
      const hasGapInfo = row.gap_range_end !== null && row.gap_range_end !== undefined;

      if (isGap && !hasGapInfo) {
        throw createGenericValidationError({
          check: 'gap_marker_integrity',
          table: 'sensor_events',
          message: 'Gap marker event without matching sensor_gap_markers row',
          ids: { rowid: row.event_rowid, producerId: row.producer_id, generationId: row.generation_id }
        });
      }

      if (!isGap && hasGapInfo) {
        throw createGenericValidationError({
          check: 'gap_marker_integrity',
          table: 'sensor_events',
          message: 'Non-gap event has unexpected sensor_gap_markers row',
          ids: { rowid: row.event_rowid, producerId: row.producer_id, generationId: row.generation_id }
        });
      }

      if (isGap) {
        gapEventsCount += 1;
      }

      const res = verifyRecomputableContentHash('sensor_events', row, {
        gap_range_end: row.gap_range_end,
        gap_reason: row.gap_reason
      });

      if (!res.valid) {
        throw createGenericValidationError({
          check: 'content_hash',
          table: 'sensor_events',
          message: res.reason,
          ids: { rowid: row.event_rowid }
        });
      }
    }

    const gapMarkersTotal = db.prepare('SELECT COUNT(*) as cnt FROM sensor_gap_markers').safeIntegers(true).get().cnt;
    if (Number(gapMarkersTotal) !== gapEventsCount) {
      throw createGenericValidationError({
        check: 'gap_marker_integrity',
        table: 'sensor_gap_markers',
        message: 'Gap marker row count does not match sensor_events gap marker count'
      });
    }
    return;
  }

  // All other tables
  const stmt = db.prepare(`SELECT * FROM ${tableName} ORDER BY rowid ASC`).safeIntegers(true);
  for (const row of stmt.iterate()) {
    const res = verifyRecomputableContentHash(tableName, row);
    if (!res.valid) {
      throw createGenericValidationError({
        check: 'content_hash',
        table: tableName,
        message: res.reason
      });
    }
  }
}

function streamAllIncludedTablesContentHashes(db) {
  for (const tableName of INCLUDED_TABLES) {
    checkTableContentHashes(db, tableName);
  }
}

module.exports = {
  checkTableContentHashes,
  streamAllIncludedTablesContentHashes
};
