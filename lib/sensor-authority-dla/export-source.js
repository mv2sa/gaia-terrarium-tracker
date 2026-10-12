'use strict';

const { validateSourceInventory } = require('./source-spec');
const { exportLogicalSeriesMetadataV2 } = require('../sensor-logical-series-v2-export');
const { MAX_DOCUMENT_BYTES } = require('../sensor-logical-series-v2-canonical');
const { canonicalBytes, sha256 } = require('../sensor-logical-series-canonical');
const { parseCanonicalExportRecoveryMetadata, EXPORT_OWNER, EXPORT_TYPE, EXPORT_SCOPE } = require('../sensor-logical-authority-export-canonical');
const { TABLES, requireArchive, exact, integer, archiveError } = require('./archive-contract');
const { validateContext } = require('./archive-manifest');

function sourceContext(database, input) {
  const counts = {};
  for (const table of TABLES) {
    const count = database.prepare(`SELECT COUNT(*) AS count FROM ${table}`).safeIntegers(true).get().count;
    requireArchive(count >= 0n && count <= BigInt(Number.MAX_SAFE_INTEGER), 'counts');
    counts[table] = Number(count);
  }
  const context = { ...input, physical_counts: counts, unresolved: 0 };
  validateContext(context);
  if (input.physical_counts !== undefined) {
    exact(input.physical_counts, TABLES);
    requireArchive(TABLES.every(table => input.physical_counts[table] === counts[table]), 'counts');
  }
  requireArchive(input.unresolved === undefined || input.unresolved === 0, 'counts');
  return { source_fingerprint: context.source_fingerprint, snapshot_time: context.snapshot_time,
    export_operation_id: context.export_operation_id, app_version: context.app_version,
    terrariums: [...context.terrariums], physical_counts: counts, unresolved: 0 };
}

// Exactly one held coordinator row owned by this export operation is mandatory.
// `expected` is the row captured from the same readonly snapshot; a missing row,
// a drifting/foreign/draining row, or a snapshot time before the operation start
// all fail closed.
function validateCoordinator(database, expected, context) {
  const fields = ['singleton', 'operation_id', 'owner', 'type', 'scope', 'phase',
    'started_at_ms', 'heartbeat_at_ms', 'recovery_metadata'];
  exact(expected, fields);
  for (const key of ['singleton', 'started_at_ms', 'heartbeat_at_ms']) {
    requireArchive(integer(expected[key]), 'coordinator');
  }
  requireArchive(expected.singleton === 1, 'coordinator');
  const rows = [...database.prepare(`SELECT ${fields.join(',')} FROM sensor_writer_coordinator`)
    .safeIntegers(true).iterate()];
  requireArchive(rows.length === 1, 'coordinator');
  const row = rows[0];
  requireArchive(row.singleton === 1n && row.owner === EXPORT_OWNER && row.type === EXPORT_TYPE
    && row.scope === EXPORT_SCOPE && row.phase === 'held'
    && row.operation_id === context.export_operation_id, 'coordinator');
  requireArchive(row.started_at_ms === BigInt(expected.started_at_ms)
    && row.heartbeat_at_ms === BigInt(expected.heartbeat_at_ms), 'coordinator');
  requireArchive(fields.filter(key => typeof row[key] === 'string').every(key => row[key] === expected[key]), 'coordinator');
  const metadata = parseCanonicalExportRecoveryMetadata(row.recovery_metadata);
  requireArchive(metadata.value.operation_id === context.export_operation_id, 'coordinator');
  requireArchive(integer(Date.parse(context.snapshot_time), row.started_at_ms), 'coordinator');
}

// The companion is consumed by the existing strict importer, which only accepts
// the exact canonical compact bytes. Any pretty-print, whitespace, key reorder,
// duplicate membership, BOM or generated_at drift is rejected rather than being
// silently normalized into the archive. validateSourceInventory already fully
// validates the snapshot before the exporter runs, so its internal fail callback
// is unreachable through this API.
function validateCompanion(database, bytes, context) {
  requireArchive(Buffer.isBuffer(bytes) && bytes.length > 0 && bytes.length <= MAX_DOCUMENT_BYTES, 'companion');
  const expected = exportLogicalSeriesMetadataV2({ database,
    assertV10Schema: () => validateSourceInventory(database), transact: callback => callback(),
    fail: /* istanbul ignore next -- unreachable: validateSourceInventory already validates the full V10 snapshot before the exporter runs */ () => { throw archiveError('companion'); },
    sha256, canonicalBytes, now: () => Date.parse(context.snapshot_time) });
  requireArchive(bytes.equals(canonicalBytes(expected)), 'companion_snapshot');
  return expected;
}

module.exports = { sourceContext, validateCoordinator, validateCompanion };
