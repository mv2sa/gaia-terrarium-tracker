'use strict';

const Database = require('better-sqlite3');
const { hashSensorPayload } = require('../../lib/sensor-authority-canonical');
const { deterministicSeriesId } = require('../../lib/sensor-logical-series-canonical');
const { INCLUDED_TABLES, getSourceProjectDescriptors, readSourceRows } = require('../../lib/sensor-authority-dla/source-spec');

const SECOND_TERRARIUM = 'canopy-terrarium-27';
const SECOND_RESIDENT = 'resident-canopy-2';
const SOURCE_CUTOFF = '2026-10-16T12:00:00.000Z';
const SENSOR_CREDENTIAL_CANARY = 'FA_TEST_SENSOR_CREDENTIAL_CANARY_NEVER_EXPORT';

const EVENT_COLUMNS = [
  'producer_id', 'generation_id', 'sequence', 'payload_hash', 'event_type', 'terrarium_id',
  'label', 'config_revision_id', 'calibration_revision_id', 'observed_at_utc',
  'original_timestamp', 'source_timezone', 'received_at_utc', 'raw_value', 'raw_unit',
  'calibrated_value', 'calibrated_unit', 'heater_state', 'heater_reason'
];

function sha256(bytes) {
  return require('crypto').createHash('sha256').update(bytes).digest('hex');
}

function reading({ producerId, generationId, sequence, terrariumId, configRevisionId,
  calibrationRevisionId, startAt, valueOffset }) {
  const observedAt = new Date(startAt + (sequence - 1) * 60_000).toISOString();
  const originalTimestamp = observedAt.slice(0, -5);
  const rawValue = 22.25 + valueOffset + sequence / 100;
  const calibratedValue = rawValue + 0.125;
  const payload = {
    event_type: 'reading', producer_id: producerId, generation_id: generationId, sequence,
    terrarium_id: terrariumId, label: 'temp', config_revision_id: configRevisionId,
    calibration_revision_id: calibrationRevisionId, observed_at_utc: observedAt,
    original_timestamp: originalTimestamp, source_timezone: 'Etc/UTC', raw_value: rawValue,
    raw_unit: 'C', calibrated_value: calibratedValue, calibrated_unit: 'C'
  };
  return {
    ...payload,
    payload_hash: hashSensorPayload(payload),
    received_at_utc: new Date(Date.parse(observedAt) + 1_000).toISOString(),
    heater_state: null,
    heater_reason: null
  };
}

function initialReading() {
  const payload = {
    event_type: 'reading', producer_id: 'p-1', generation_id: 'g-1', sequence: 1,
    terrarium_id: 'terra-1', label: 'temp', config_revision_id: 'c-1',
    calibration_revision_id: 'ca-1', observed_at_utc: SOURCE_CUTOFF,
    original_timestamp: '2026-10-16T12:00:00', source_timezone: 'Etc/UTC', raw_value: 24.5,
    raw_unit: 'C', calibrated_value: 24.5, calibrated_unit: 'C'
  };
  return { ...payload, payload_hash: hashSensorPayload(payload),
    received_at_utc: '2026-10-16T12:00:01.000Z', heater_state: null, heater_reason: null };
}

function addSensorSeries(dbPath, readingsPerTerrarium) {
  const db = new Database(dbPath);
  const expectedReadings = [initialReading()];
  const statements = {
    config: db.prepare('INSERT INTO sensor_config_revisions VALUES (?,?,?,?,?,?)'),
    calibration: db.prepare('INSERT INTO sensor_calibration_revisions VALUES (?,?,?,?,?,?)'),
    producer: db.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)'),
    generation: db.prepare('INSERT INTO sensor_generations VALUES (?,?,?,?,?,?,?,?)'),
    generationRevision: db.prepare('INSERT INTO sensor_generation_revisions VALUES (?,?,?,?,?)'),
    acknowledgment: db.prepare('INSERT INTO sensor_provisioning_acknowledgments VALUES (?,?,?,?,?,?,?,?,?)'),
    series: db.prepare('INSERT INTO sensor_logical_series VALUES (?,?,?,?,?,?,?,?,?,?)'),
    reservation: db.prepare('INSERT INTO sensor_logical_name_reservations VALUES (?,?,?,?)'),
    membership: db.prepare('INSERT INTO sensor_logical_memberships VALUES (?,?,?,?,?,?)'),
    credential: db.prepare('INSERT INTO sensor_node_credentials VALUES (?,?,?,?,?)'),
    event: db.prepare(`INSERT INTO sensor_events (${EVENT_COLUMNS.join(',')}) VALUES (${EVENT_COLUMNS.map(() => '?').join(',')})`)
  };
  const insertReadings = db.transaction(rows => {
    for (const row of rows) statements.event.run(...EVENT_COLUMNS.map(column => row[column]));
  });
  const addedReadings = [];

  try {
    db.pragma('foreign_keys=ON');
    const configPayload = Buffer.from(JSON.stringify({ channel: 0, terrarium: SECOND_TERRARIUM, label: 'temp' }));
    const calibrationPayload = Buffer.from('{"temp_offset_c":0.125,"humidity_offset_pct":0}');
    const configHash = sha256(configPayload);
    const calibrationHash = sha256(calibrationPayload);
    const producerId = 'p-fa-canopy';
    const nodeId = 'node-fa-canopy';
    const generationId = 'g-fa-canopy';
    const configRevisionId = 'c-fa-canopy';
    const calibrationRevisionId = 'ca-fa-canopy';
    const createdAt = 3;
    const seriesId = deterministicSeriesId(SECOND_TERRARIUM, 'temp');

    db.transaction(() => {
      statements.config.run(configRevisionId, SECOND_TERRARIUM, 'temp', configPayload.toString(), configHash, createdAt);
      statements.calibration.run(calibrationRevisionId, SECOND_TERRARIUM, 'temp', calibrationPayload.toString(), calibrationHash, createdAt);
      statements.producer.run(producerId, nodeId, SECOND_TERRARIUM, 'temp', createdAt);
      statements.generation.run(producerId, generationId, SECOND_TERRARIUM, 'temp', 1, 'active', 'capture', createdAt);
      statements.generationRevision.run(producerId, generationId, configRevisionId, calibrationRevisionId, createdAt);
      statements.acknowledgment.run(producerId, generationId, nodeId, SECOND_TERRARIUM, 'temp', 1,
        configRevisionId, calibrationRevisionId, createdAt);
      statements.series.run(seriesId, SECOND_TERRARIUM, 'temp', 'temp', 'temp', 1, 'active', createdAt, createdAt, 1);
      statements.reservation.run(SECOND_TERRARIUM, 'temp', seriesId, createdAt);
      statements.membership.run(seriesId, producerId, SECOND_TERRARIUM, 'temp', 'restore', createdAt);
      statements.credential.run(SENSOR_CREDENTIAL_CANARY, nodeId, 'active', createdAt, null);
    })();

    const firstStart = Date.parse(SOURCE_CUTOFF);
    for (let sequence = 2; sequence <= readingsPerTerrarium; sequence += 1) {
      addedReadings.push(reading({ producerId: 'p-1', generationId: 'g-1', sequence,
        terrariumId: 'terra-1', configRevisionId: 'c-1', calibrationRevisionId: 'ca-1',
        startAt: firstStart, valueOffset: 0 }));
    }
    const secondStart = Date.parse('2026-10-16T13:00:00.000Z');
    const secondReadings = [];
    for (let sequence = 1; sequence <= readingsPerTerrarium; sequence += 1) {
      secondReadings.push(reading({ producerId, generationId, sequence,
        terrariumId: SECOND_TERRARIUM, configRevisionId, calibrationRevisionId,
        startAt: secondStart, valueOffset: 1 }));
    }
    addedReadings.push(...secondReadings);
    insertReadings(addedReadings);
    expectedReadings.push(...addedReadings);
  } finally {
    db.close();
  }

  return {
    readings: expectedReadings,
    identityScopes: [
      { terrariumId: 'terra-1', label: 'temp', producerId: 'p-1', generationId: 'g-1',
        configRevisionId: 'c-1', calibrationRevisionId: 'ca-1' },
      { terrariumId: SECOND_TERRARIUM, label: 'temp', producerId: 'p-fa-canopy',
        generationId: 'g-fa-canopy', configRevisionId: 'c-fa-canopy',
        calibrationRevisionId: 'ca-fa-canopy' }
    ],
    credentialCanary: SENSOR_CREDENTIAL_CANARY
  };
}

function normalizeProjectedValue(value, type) {
  if (value === null) return null;
  if (type === 'TEXT' && Buffer.isBuffer(value)) return new TextDecoder('utf-8', { fatal: true }).decode(value);
  if (type === 'BLOB') return Buffer.from(value);
  return value;
}

function captureAuthorityRows(dbPath) {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  const descriptors = getSourceProjectDescriptors();
  const rows = {};
  try {
    for (const table of INCLUDED_TABLES) {
      const descriptor = descriptors[table];
      rows[table] = Array.from(readSourceRows(db, descriptor), row => Object.fromEntries(
        descriptor.projectedColumns.map(column => [column.name,
          normalizeProjectedValue(row[column.name], column.type)])
      ));
    }
  } finally {
    db.close();
  }
  return rows;
}

module.exports = {
  SECOND_TERRARIUM,
  SECOND_RESIDENT,
  SOURCE_CUTOFF,
  addSensorSeries,
  captureAuthorityRows
};
