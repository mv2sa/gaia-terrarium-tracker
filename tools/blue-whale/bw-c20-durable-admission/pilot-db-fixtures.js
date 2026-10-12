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
const {
  RESEARCH_SCHEMA_VERSION,
  installPilotSchema,
  openPilotDatabase
} = require('./pilot-schema');
const { createPilotLedger } = require('./pilot-ledger');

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

function seedReadingEvents(insEv, scale, terrariumId) {
  const producer = 'producer-a';
  const generation = 'generation-a';
  const label = 'temp';
  const baseTime = Date.parse('2026-10-01T00:00:00.000Z');

  for (let seq = 1; seq <= scale; seq += 1) {
    const timeIso = new Date(baseTime + seq * 60000).toISOString();
    const rawVal = 24.0 + (seq % 40) * 0.1;
    const rawUnit = 'C';

    const payloadObj = {
      producer_id: producer,
      generation_id: generation,
      sequence: seq,
      event_type: 'reading',
      terrarium_id: terrariumId,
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
      generation,
      seq,
      payloadHash,
      'reading',
      terrariumId,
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
}

function seedGapAndStagedAck(db, insEv, scale, terrariumId) {
  const node = 'node-a';
  const producer = 'producer-a';
  const generation = 'generation-a';
  const label = 'temp';
  const baseTime = Date.parse('2026-10-01T00:00:00.000Z');

  const gapSeq = scale + 1;
  const gapTime = new Date(baseTime + gapSeq * 60000).toISOString();
  const gapPayloadObj = {
    producer_id: producer,
    generation_id: generation,
    sequence: gapSeq,
    event_type: 'gap_marker',
    terrarium_id: terrariumId,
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
    generation,
    gapSeq,
    gapPayloadHash,
    'gap_marker',
    terrariumId,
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
    producer, generation, gapSeq, gapSeq + 2, 'sensor_offline'
  );

  db.prepare('INSERT INTO sensor_staged_acknowledgments VALUES (?,?,?,?,?,?,?,?,?)').run(
    producer, generation, node, terrariumId, label, 1, 'config-a', 'calibration-a', 1
  );
}

function seedPilotAuthorityEvents(db, scale = 16, terrariumId = 'forest-1') {
  const insEv = db.prepare(`
    INSERT INTO sensor_events (
      rowid, producer_id, generation_id, sequence, payload_hash, event_type,
      terrarium_id, label, config_revision_id, calibration_revision_id,
      observed_at_utc, original_timestamp, source_timezone, received_at_utc,
      raw_value, raw_unit, calibrated_value, calibrated_unit, heater_state, heater_reason
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  seedReadingEvents(insEv, scale, terrariumId);
  seedGapAndStagedAck(db, insEv, scale, terrariumId);
}

function applyDeltaStep1(ledger, deltaCounter, options = {}) {
  const transactionId = options.transactionId || `tx-pilot-delta-step1-${deltaCounter}`;
  const writerId = options.writerId || 'sensor-authority';
  const requestDigest = options.requestDigest || sha256Hex(`req-pilot-delta-step1-${deltaCounter}`);

  return ledger.transact({ transactionId, writerId, requestDigest, lease: options.lease }, txDb => {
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
    const terrarium = options.terrariumId || 'forest-1';
    const label = 'temp';
    const nowIso = new Date().toISOString();

    for (let i = 1; i <= 32; i += 1) {
      const s = baseSeq + i;
      const rawVal = 25.0 + i * 0.1;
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

      const payloadHash = hashSensorPayload(payloadObj);
      const evRowid = priorMaxRowid + 1000n + BigInt(i * 2);

      insEv.run(
        evRowid,
        producer,
        'generation-a',
        s,
        payloadHash,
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

    // Logical purpose update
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

    // Touch dropped table
    txDb.prepare('INSERT INTO sensor_credential_nonces VALUES (?, ?, ?)').run(
      'cred-canary-1', `nonce-delta-${deltaCounter}`, Date.now() + 60000
    );

    return { step: 1, eventsAdded: 32 };
  });
}

function applyDeltaStep2(ledger, deltaCounter, options = {}) {
  const transactionId = options.transactionId || `tx-pilot-delta-step2-${deltaCounter}`;
  const writerId = options.writerId || 'sensor-authority';
  const requestDigest = options.requestDigest || sha256Hex(`req-pilot-delta-step2-${deltaCounter}`);

  return ledger.transact({ transactionId, writerId, requestDigest, lease: options.lease }, txDb => {
    // Logical series rename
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
    const terrarium = options.terrariumId || 'forest-1';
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

      const payloadHash = hashSensorPayload(payloadObj);
      const evRowid = priorMaxRowid + 1000n + BigInt(i * 2);

      insEv.run(
        evRowid,
        producer,
        'generation-a',
        s,
        payloadHash,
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

    return { step: 2, eventsAdded: 16 };
  });
}

function ensureExactFileModes(dbPath) {
  const dir = path.dirname(dbPath);
  try { fs.chmodSync(dir, 0o700); } catch (_) {}
  try { fs.chmodSync(dbPath, 0o600); } catch (_) {}
  for (const suffix of ['-wal', '-shm']) {
    try { fs.chmodSync(`${dbPath}${suffix}`, 0o600); } catch (_) {}
  }
}

function createPilotDbFixture({
  scratchRoot,
  scale = 16,
  terrariumId = 'forest-1',
  epoch = crypto.randomUUID(),
  writers = ['sensor-authority', 'assignment-machine', 'assignment-domain', 'test-writer'],
  fault = () => {},
  workflowEnvelope = null
} = {}) {
  if (!scratchRoot || typeof scratchRoot !== 'string') {
    throw new TypeError('scratchRoot is required');
  }

  const resolvedRoot = path.resolve(scratchRoot);
  fs.mkdirSync(resolvedRoot, { mode: 0o700, recursive: true });
  fs.chmodSync(resolvedRoot, 0o700);
  const dbPath = path.join(resolvedRoot, 'sensor-authority.db');

  // 1. Build and seed real V10 database in memory
  const memDb = createRealV10Database({ terrariumId });
  memDb.pragma('mmap_size = 0');

  seedPilotAuthorityEvents(memDb, scale, terrariumId);
  insertSecretCanaries(memDb);
  if (terrariumId !== 'terra') {
    memDb.prepare('INSERT OR REPLACE INTO sensor_credential_terrariums (credential_id, terrarium_id) VALUES (?, ?)').run('cred-canary-1', terrariumId);
  }

  // 2. Validate pristine seed before migration
  validateCompleteSeed(memDb);
  const seedRows = countAllRows(memDb);

  // 3. Serialize and write to disk
  fs.writeFileSync(dbPath, memDb.serialize(), { mode: 0o600 });
  fs.chmodSync(dbPath, 0o600);
  memDb.close();

  // 4. Open and install Pilot Schema V11
  let db = new Database(dbPath);
  installPilotSchema(db, { epoch, fault });
  ensureExactFileModes(dbPath);

  // 5. Create Pilot Ledger
  let ledger = createPilotLedger({
    db,
    epoch,
    writers,
    workflowEnvelope,
    fault
  });

  let deltaCounter = 0;

  function applyDelta(step = 1, options = {}) {
    deltaCounter += 1;
    const mergedOptions = { terrariumId, ...options };
    if (step === 1) {
      return applyDeltaStep1(ledger, deltaCounter, mergedOptions);
    }
    if (step === 2) {
      return applyDeltaStep2(ledger, deltaCounter, mergedOptions);
    }
    throw new Error(`Unsupported delta step: ${step}`);
  }

  function reopen() {
    try {
      db.close();
    } catch (_) {}

    ensureExactFileModes(dbPath);
    db = openPilotDatabase({ dbPath });
    ledger = createPilotLedger({
      db,
      epoch,
      writers,
      workflowEnvelope,
      fault
    });

    return { db, ledger, recorder: ledger };
  }

  function close() {
    try {
      db.close();
    } catch (_) {}
  }

  return {
    get db() { return db; },
    get ledger() { return ledger; },
    get recorder() { return ledger; },
    dbPath,
    epoch,
    incarnation: epoch,
    terrariumId,
    registry: {
      terrariumId,
      nodeId: 'node-a',
      producerId: 'producer-a',
      generationId: 'generation-a'
    },
    scratchRoot: resolvedRoot,
    seedRows,
    applyDelta,
    reopen,
    close
  };
}

module.exports = {
  createPilotDbFixture,
  seedPilotAuthorityEvents,
  validateCompleteSeed,
  countAllRows,
  sha256Hex,
  BASE_ROWID
};
