'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const { createRealV10Database } = require('../../../tests/helpers/dla-fixture');
const { insertSecretCanaries } = require('../bw-c20-synthetic-evaluation/fixtures');
const { hashSensorPayload } = require('../../../lib/sensor-authority-canonical');
const { validateV10 } = require('../../../lib/sensor-authority-schema-v10');
const { validateSourceInventory } = require('../../../lib/sensor-authority-dla/source-spec');
const { createSensorLogicalPurposeDomain } = require('../../../lib/sensor-logical-purpose-domain');
const { createSensorLogicalSeriesDomain } = require('../../../lib/sensor-logical-series-domain');
const { createDbRecorder } = require('./db-recorder');

const BASE_ROWID = 9007199254740992n; // 2^53

function sha256Hex(data) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function countAllRows(db) {
  const tables = db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_bw_%' ORDER BY name"
  ).all().map(r => r.name);

  let total = 0;
  for (const t of tables) {
    const count = db.prepare(`SELECT count(*) as c FROM ${t}`).get().c;
    total += count;
  }
  return total;
}

function validateCompleteSeed(db) {
  const integrity = db.pragma('integrity_check', { simple: true });
  if (integrity !== 'ok') {
    const err = new Error(`SQLite integrity check failed: ${integrity}`);
    err.code = 'INTEGRITY_CHECK_FAILED';
    throw err;
  }

  const fkViolations = db.pragma('foreign_key_check');
  if (fkViolations.length > 0) {
    const err = new Error(`Foreign key check failed with ${fkViolations.length} violations`);
    err.code = 'FOREIGN_KEY_VIOLATIONS';
    throw err;
  }

  validateV10(db);
  validateSourceInventory(db);
}

function seedEvents(db, scale = 16) {
  const node = 'node-a';
  const producer = 'producer-a';
  const terrarium = 'terra';
  const label = 'temp';

  const insEv = db.prepare(`
    INSERT INTO sensor_events (
      rowid, producer_id, generation_id, sequence, payload_hash, event_type,
      terrarium_id, label, config_revision_id, calibration_revision_id,
      observed_at_utc, original_timestamp, source_timezone, received_at_utc,
      raw_value, raw_unit, calibrated_value, calibrated_unit, heater_state, heater_reason
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const baseTime = Date.parse('2026-10-01T00:00:00.000Z');
  for (let seq = 1; seq <= scale; seq += 1) {
    const timeIso = new Date(baseTime + seq * 60000).toISOString();
    const rawVal = 24.0 + (seq % 40) * 0.1;
    const rawUnit = 'C';

    const payloadObj = {
      producer_id: producer,
      generation_id: 'generation-a',
      sequence: seq,
      event_type: 'reading',
      terrarium_id: terrarium,
      label,
      config_revision_id: 'config-a',
      calibration_revision_id: 'calibration-a',
      observed_at_utc: timeIso,
      original_timestamp: timeIso,
      source_timezone: 'UTC',
      raw_value: rawVal,
      raw_unit: rawUnit,
      calibrated_value: rawVal,
      calibrated_unit: rawUnit,
      heater_state: null,
      heater_reason: null
    };

    const payloadHash = hashSensorPayload(payloadObj);
    const eventRowid = BASE_ROWID + 1000n + BigInt(seq * 2);

    insEv.run(
      eventRowid,
      producer,
      'generation-a',
      seq,
      payloadHash,
      'reading',
      terrarium,
      label,
      'config-a',
      'calibration-a',
      timeIso,
      timeIso,
      'UTC',
      timeIso,
      rawVal,
      rawUnit,
      rawVal,
      rawUnit,
      null,
      null
    );
  }

  // Seed one gap event and marker
  const gapSeq = scale + 1;
  const gapTime = new Date(baseTime + gapSeq * 60000).toISOString();
  const gapPayloadObj = {
    producer_id: producer,
    generation_id: 'generation-a',
    sequence: gapSeq,
    event_type: 'gap_marker',
    terrarium_id: terrarium,
    label,
    config_revision_id: 'config-a',
    calibration_revision_id: 'calibration-a',
    observed_at_utc: gapTime,
    original_timestamp: gapTime,
    source_timezone: 'UTC',
    raw_value: null,
    raw_unit: null,
    calibrated_value: null,
    calibrated_unit: null,
    heater_state: null,
    heater_reason: null
  };
  const gapPayloadHash = hashSensorPayload(gapPayloadObj);
  insEv.run(
    BASE_ROWID + 1000n + BigInt(gapSeq * 2),
    producer,
    'generation-a',
    gapSeq,
    gapPayloadHash,
    'gap_marker',
    terrarium,
    label,
    'config-a',
    'calibration-a',
    gapTime,
    gapTime,
    'UTC',
    gapTime,
    null,
    null,
    null,
    null,
    null,
    null
  );
  db.prepare('INSERT INTO sensor_gap_markers VALUES (?, ?, ?, ?, ?)').run(
    producer, 'generation-a', gapSeq, gapSeq + 2, 'sensor_offline'
  );

  // Staged ack
  db.prepare('INSERT INTO sensor_staged_acknowledgments VALUES (?,?,?,?,?,?,?,?,?)').run(
    producer, 'generation-a', node, terrarium, label, 1, 'config-a', 'calibration-a', 1
  );
}

function createDbFixture({ scratchRoot, scale = 16, fault = () => {} }) {
  if (!scratchRoot || typeof scratchRoot !== 'string') {
    throw new TypeError('scratchRoot is required');
  }

  const resolvedRoot = path.resolve(scratchRoot);
  fs.mkdirSync(resolvedRoot, { mode: 0o700, recursive: true });
  const dbPath = path.join(resolvedRoot, 'sensor-authority.db');

  // 1. Build and seed real V10 database in memory
  const memDb = createRealV10Database();
  memDb.pragma('mmap_size = 0');

  seedEvents(memDb, scale);
  insertSecretCanaries(memDb);

  // 2. Full native integrity, foreign key, and DLA source closure validation AFTER complete seed
  validateCompleteSeed(memDb);
  const seedRows = countAllRows(memDb);

  // 3. Serialize and write to disk
  fs.writeFileSync(dbPath, memDb.serialize(), { mode: 0o600 });
  memDb.close();

  // 4. Open on-disk database with required pragmas
  let db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = FULL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');

  // Verify on-disk seed integrity before recorder installation
  validateCompleteSeed(db);

  const incarnation = crypto.randomUUID();
  const writers = ['sensor-authority', 'assignment-domain', 'test-writer'];
  let recorder = createDbRecorder({ db, incarnation, writers, install: true, fault });

  let deltaCounter = 0;

  function applyDelta(step = 1, options = {}) {
    deltaCounter += 1;
    const writerId = options.writerId || 'sensor-authority';
    const transactionId = options.transactionId || `tx-${step}-${deltaCounter}-${Date.now()}`;
    const requestDigest = options.requestDigest || sha256Hex(`req-${transactionId}`);

    if (typeof options.customTx === 'function') {
      return recorder.transact({ transactionId, writerId, requestDigest, lease: options.lease }, options.customTx);
    }

    if (step === 1) {
      return recorder.transact({ transactionId, writerId, requestDigest, lease: options.lease }, txDb => {
        // Derive sequence numbers and rowids safely based on current seed maximums
        const maxSeq = txDb.prepare('SELECT COALESCE(MAX(sequence), 0) AS m FROM sensor_events').get().m;
        const baseSeq = maxSeq + 10;
        const priorMaxRowid = BigInt(txDb.prepare('SELECT COALESCE(MAX(rowid), 0) AS m FROM sensor_events').get().m);

        const insEv = txDb.prepare(`
          INSERT INTO sensor_events (
            rowid, producer_id, generation_id, sequence, payload_hash, event_type,
            terrarium_id, label, config_revision_id, calibration_revision_id,
            observed_at_utc, original_timestamp, source_timezone, received_at_utc,
            raw_value, raw_unit, calibrated_value, calibrated_unit, heater_state, heater_reason
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);

        const producer = 'producer-a';
        const terrarium = 'terra';
        const label = 'temp';
        const nowIso = new Date().toISOString();

        // 16 late arrivals: older observed timestamps, rowids below priorMaxRowid (but > 2^53)
        for (let i = 1; i <= 16; i += 1) {
          const s = baseSeq + i;
          const timeIso = new Date(Date.parse('2026-10-01T00:00:00.000Z') + i * 30000).toISOString();
          const rawVal = 23.5 + i * 0.05;
          const payloadObj = {
            producer_id: producer,
            generation_id: 'generation-a',
            sequence: s,
            event_type: 'reading',
            terrarium_id: terrarium,
            label,
            config_revision_id: 'config-a',
            calibration_revision_id: 'calibration-a',
            observed_at_utc: timeIso,
            original_timestamp: timeIso,
            source_timezone: 'UTC',
            raw_value: rawVal,
            raw_unit: 'C',
            calibrated_value: rawVal,
            calibrated_unit: 'C',
            heater_state: null,
            heater_reason: null
          };
          const pHash = hashSensorPayload(payloadObj);
          const lateRowid = BASE_ROWID + 500n + BigInt(i * 2);

          insEv.run(
            lateRowid,
            producer,
            'generation-a',
            s,
            pHash,
            'reading',
            terrarium,
            label,
            'config-a',
            'calibration-a',
            timeIso,
            timeIso,
            'UTC',
            nowIso,
            rawVal,
            'C',
            rawVal,
            'C',
            null,
            null
          );
        }

        // 16 later regular events: higher rowids above priorMaxRowid
        for (let i = 17; i <= 32; i += 1) {
          const s = baseSeq + i;
          const rawVal = 25.0 + i * 0.05;
          const payloadObj = {
            producer_id: producer,
            generation_id: 'generation-a',
            sequence: s,
            event_type: 'reading',
            terrarium_id: terrarium,
            label,
            config_revision_id: 'config-a',
            calibration_revision_id: 'calibration-a',
            observed_at_utc: nowIso,
            original_timestamp: nowIso,
            source_timezone: 'UTC',
            raw_value: rawVal,
            raw_unit: 'C',
            calibrated_value: rawVal,
            calibrated_unit: 'C',
            heater_state: null,
            heater_reason: null
          };
          const pHash = hashSensorPayload(payloadObj);
          const laterRowid = priorMaxRowid + 1000n + BigInt(i * 2);

          insEv.run(
            laterRowid,
            producer,
            'generation-a',
            s,
            pHash,
            'reading',
            terrarium,
            label,
            'config-a',
            'calibration-a',
            nowIso,
            nowIso,
            'UTC',
            nowIso,
            rawVal,
            'C',
            rawVal,
            'C',
            null,
            null
          );
        }

        // Real purpose update via logical purpose domain
        const purposeDomain = createSensorLogicalPurposeDomain({ database: txDb });
        const series = txDb.prepare('SELECT series_id, purpose_version FROM sensor_logical_series LIMIT 1').get();
        if (series) {
          purposeDomain.updatePurpose({
            contract_version: 'sensor-logical-purpose-update-v1',
            operation_id: crypto.randomUUID(),
            series_id: series.series_id,
            base_purpose_version: series.purpose_version,
            purpose: `ambient_climate_delta_${deltaCounter}`
          });
        }

        // Touch dropped table (payload-free marker)
        txDb.prepare('INSERT INTO sensor_credential_nonces VALUES (?, ?, ?)').run(
          'cred-canary-1', `nonce-delta-${deltaCounter}`, Date.now() + 60000
        );

        return { step: 1, eventsAdded: 32 };
      });
    }

    if (step === 2) {
      return recorder.transact({ transactionId, writerId, requestDigest, lease: options.lease }, txDb => {
        // Real series rename via logical series domain
        const seriesDomain = createSensorLogicalSeriesDomain({ database: txDb });
        const series = txDb.prepare('SELECT series_id, name_version FROM sensor_logical_series LIMIT 1').get();
        if (series) {
          seriesDomain.renameLogicalSeries({
            operation_id: crypto.randomUUID(),
            series_id: series.series_id,
            base_name_version: series.name_version,
            name: `Primary Temperature ${deltaCounter}`
          });
        }

        // Insert 16 more sensor events
        const maxSeq = txDb.prepare('SELECT COALESCE(MAX(sequence), 0) AS m FROM sensor_events').get().m;
        const baseSeq = maxSeq + 10;
        const priorMaxRowid = BigInt(txDb.prepare('SELECT COALESCE(MAX(rowid), 0) AS m FROM sensor_events').get().m);

        const insEv = txDb.prepare(`
          INSERT INTO sensor_events (
            rowid, producer_id, generation_id, sequence, payload_hash, event_type,
            terrarium_id, label, config_revision_id, calibration_revision_id,
            observed_at_utc, original_timestamp, source_timezone, received_at_utc,
            raw_value, raw_unit, calibrated_value, calibrated_unit, heater_state, heater_reason
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);

        const producer = 'producer-a';
        const terrarium = 'terra';
        const label = 'temp';
        const nowIso = new Date().toISOString();

        for (let i = 1; i <= 16; i += 1) {
          const s = baseSeq + i;
          const rawVal = 26.0 + i * 0.05;
          const payloadObj = {
            producer_id: producer,
            generation_id: 'generation-a',
            sequence: s,
            event_type: 'reading',
            terrarium_id: terrarium,
            label,
            config_revision_id: 'config-a',
            calibration_revision_id: 'calibration-a',
            observed_at_utc: nowIso,
            original_timestamp: nowIso,
            source_timezone: 'UTC',
            raw_value: rawVal,
            raw_unit: 'C',
            calibrated_value: rawVal,
            calibrated_unit: 'C',
            heater_state: null,
            heater_reason: null
          };
          const pHash = hashSensorPayload(payloadObj);
          const laterRowid = priorMaxRowid + 1000n + BigInt(i * 2);

          insEv.run(
            laterRowid,
            producer,
            'generation-a',
            s,
            pHash,
            'reading',
            terrarium,
            label,
            'config-a',
            'calibration-a',
            nowIso,
            nowIso,
            'UTC',
            nowIso,
            rawVal,
            'C',
            rawVal,
            'C',
            null,
            null
          );
        }

        // Touch dropped table
        txDb.prepare('INSERT INTO sensor_credential_nonces VALUES (?, ?, ?)').run(
          'cred-canary-1', `nonce-step2-${deltaCounter}`, Date.now() + 60000
        );

        return { step: 2, eventsAdded: 16 };
      });
    }

    throw new Error(`Unsupported delta step: ${step}`);
  }

  function reopen({ fault: reopenFault = () => {} } = {}) {
    db.close();
    db = new Database(dbPath);
    db.pragma('foreign_keys = ON');
    db.pragma('busy_timeout = 5000');
    recorder = createDbRecorder({ db, incarnation, writers, install: false, fault: reopenFault });
    return { db, recorder };
  }

  function close() {
    try {
      db.close();
    } catch (_) {}
  }

  return {
    get db() { return db; },
    get recorder() { return recorder; },
    dbPath,
    incarnation,
    seedRows,
    applyDelta,
    reopen,
    close
  };
}

module.exports = {
  createDbFixture,
  validateCompleteSeed,
  BASE_ROWID,
  sha256Hex
};
