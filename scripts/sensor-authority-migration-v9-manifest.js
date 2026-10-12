'use strict';

const {
  MAX_SERIES_COUNT,
  MAX_NAME_RESERVATIONS_COUNT,
  MAX_MEMBERSHIPS_COUNT,
  logicalSeriesSeedWithinBounds,
  deterministicSeriesId
} = require('../lib/sensor-logical-series-canonical');
const { rowsEvidence } = require('../lib/sqlite-typed-evidence');

function computeRowRoot(rows) {
  return rowsEvidence(rows).root;
}

function deriveExpectedV9SeedManifest(db, createError) {
  const scopes = db.prepare(`
    SELECT DISTINCT terrarium_id, label FROM sensor_producers WHERE label != 'heater'
    UNION SELECT DISTINCT terrarium_id, label FROM sensor_generations WHERE label != 'heater'
    UNION SELECT DISTINCT terrarium_id, label FROM sensor_config_revisions WHERE label != 'heater'
    UNION SELECT DISTINCT terrarium_id, label FROM sensor_calibration_revisions WHERE label != 'heater'
    UNION SELECT DISTINCT terrarium_id, label FROM sensor_events WHERE label != 'heater'
    ORDER BY terrarium_id, label
    LIMIT ${MAX_SERIES_COUNT + 1}
  `).all();
  const membershipCount = db.prepare("SELECT COUNT(*) count FROM sensor_producers WHERE label != 'heater'").get().count;
  if (!logicalSeriesSeedWithinBounds(scopes.length, membershipCount)) {
    throw createError('SENSOR_AUTHORITY_SEED_LIMIT_EXCEEDED', 'Logical seed exceeds supported bounds.');
  }

  const seriesRows = [];
  const reservationRows = [];
  const membershipRows = [];

  for (const scope of scopes) {
    const terrariumId = scope.terrarium_id;
    const label = scope.label;
    const seriesId = deterministicSeriesId(terrariumId, label);

    const producers = db.prepare('SELECT producer_id, created_at_ms FROM sensor_producers WHERE terrarium_id=? AND label=? ORDER BY created_at_ms, producer_id').all(terrariumId, label);
    const activeGen = db.prepare("SELECT 1 FROM sensor_generations WHERE terrarium_id=? AND label=? AND state='active' AND purpose='capture'").get(terrariumId, label);

    let status = 'detached';
    if (activeGen) {
      status = 'active';
    } else if (producers.length > 0) {
      status = 'retired';
    }

    const earliestProducerTime = producers.length > 0 ? producers[0].created_at_ms : 0;
    const createdAt = earliestProducerTime;

    seriesRows.push({
      series_id: seriesId,
      terrarium_id: terrariumId,
      recorded_label: label,
      name: label,
      purpose: label,
      name_version: 1,
      status,
      created_at_ms: createdAt,
      updated_at_ms: createdAt
    });

    reservationRows.push({
      terrarium_id: terrariumId,
      name: label,
      series_id: seriesId,
      reserved_at_ms: createdAt
    });

    for (const p of producers) {
      membershipRows.push({
        series_id: seriesId,
        producer_id: p.producer_id,
        terrarium_id: terrariumId,
        recorded_label: label,
        reason: 'v9_seed',
        linked_at_ms: p.created_at_ms
      });
    }
  }

  const byteCompare = (left, right) => Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'));
  seriesRows.sort((a, b) => byteCompare(a.series_id, b.series_id));
  reservationRows.sort((a, b) => byteCompare(a.terrarium_id, b.terrarium_id) || byteCompare(a.name, b.name));
  membershipRows.sort((a, b) => byteCompare(a.series_id, b.series_id) || byteCompare(a.producer_id, b.producer_id));

  return {
    series: seriesRows,
    reservations: reservationRows,
    memberships: membershipRows
  };
}

function readV9SeedManifest(db, createError) {
  const counts = {
    series: db.prepare('SELECT COUNT(*) count FROM sensor_logical_series').get().count,
    reservations: db.prepare('SELECT COUNT(*) count FROM sensor_logical_name_reservations').get().count,
    memberships: db.prepare('SELECT COUNT(*) count FROM sensor_logical_memberships').get().count
  };
  if (counts.series > MAX_SERIES_COUNT || counts.reservations > MAX_NAME_RESERVATIONS_COUNT || counts.memberships > MAX_MEMBERSHIPS_COUNT) {
    throw createError('SENSOR_AUTHORITY_SEED_LIMIT_EXCEEDED', 'V9 logical seed evidence exceeds supported bounds.');
  }
  return {
    series: db.prepare('SELECT series_id, terrarium_id, recorded_label, name, purpose, name_version, status, created_at_ms, updated_at_ms FROM sensor_logical_series ORDER BY series_id').all(),
    reservations: db.prepare('SELECT terrarium_id, name, series_id, reserved_at_ms FROM sensor_logical_name_reservations ORDER BY terrarium_id, name').all(),
    memberships: db.prepare('SELECT series_id, producer_id, terrarium_id, recorded_label, reason, linked_at_ms FROM sensor_logical_memberships ORDER BY series_id, producer_id').all()
  };
}

function seedManifestEvidence(manifest) {
  return {
    series_count: manifest.series.length,
    series_root: computeRowRoot(manifest.series),
    reservations_count: manifest.reservations.length,
    reservations_root: computeRowRoot(manifest.reservations),
    memberships_count: manifest.memberships.length,
    memberships_root: computeRowRoot(manifest.memberships)
  };
}

function loadExpectedSeedManifest(backupFile, DatabaseImpl, createError) {
  const db = new DatabaseImpl(backupFile, { readonly: true, fileMustExist: true });
  try { return deriveExpectedV9SeedManifest(db, createError); } finally { db.close(); }
}

module.exports = {
  deriveExpectedV9SeedManifest,
  readV9SeedManifest,
  seedManifestEvidence,
  loadExpectedSeedManifest
};
