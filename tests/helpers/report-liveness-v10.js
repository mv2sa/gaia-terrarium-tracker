'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { performance } = require('perf_hooks');
const Database = require('better-sqlite3');
const { createV9Fixture } = require('./sensor-authority-v10-fixture');
const { migrateV9ToV10 } = require('../../scripts/sensor-authority-v10-offline-migration');
const { checkpointFor, insertCheckpoint } = require('./sensor-history-readiness');

const DEFAULT_TERRARIUM_ID = 'terra-1';
const DEFAULT_REFERENCE_ID = 'ambient-room';
const DAY_MS = 86400000;
const DEFAULT_CADENCE_MS = 5 * 60000;

const REPORT_SECTION_KEYS = Object.freeze([
  'targets', 'schedules', 'residents', 'profiles', 'notes', 'weights', 'lengths', 'sensors', 'plants', 'cleanup_crew', 'substrate'
]);

const PROBES = Object.freeze([
  { producerId: 'producer-1', generationId: 'gen-1', label: 'temp', configId: 'cfg-1', calibrationId: 'cal-1', channel: 0 },
  { producerId: 'producer-2', generationId: 'gen-2', label: 'probe-2', configId: 'cfg-2', calibrationId: 'cal-2', channel: 1 },
  { producerId: 'producer-3', generationId: 'gen-3', label: 'probe-3', configId: 'cfg-3', calibrationId: 'cal-3', channel: 2 },
  { producerId: 'producer-4', generationId: 'gen-4', label: 'probe-4', configId: 'cfg-4', calibrationId: 'cal-4', channel: 3 }
]);

const REFERENCE_PROBES = Object.freeze([
  { producerId: 'producer-ref-1', generationId: 'gen-ref-1', label: 'ambient-temp', configId: 'cfg-ref-1', calibrationId: 'cal-ref-1', channel: 0 }
]);

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function addV7Producer(db, probe, index, terrariumId = DEFAULT_TERRARIUM_ID) {
  const nodeId = `node-${index}`;
  const credentialId = `cred-${index}`;
  const configBytes = Buffer.from(JSON.stringify({ channel: probe.channel, terrarium: terrariumId, label: probe.label }));
  const calibrationBytes = Buffer.from('{"temp_offset_c":0,"humidity_offset_pct":0}');
  const createdAt = 200 + index;
  db.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)')
    .run(probe.producerId, nodeId, terrariumId, probe.label, createdAt);
  db.prepare('INSERT INTO sensor_node_credentials VALUES (?,?,?,?,?)')
    .run(credentialId, nodeId, 'active', createdAt, null);
  db.prepare('INSERT INTO sensor_config_revisions VALUES (?,?,?,?,?,?)')
    .run(probe.configId, terrariumId, probe.label, configBytes.toString(), sha256(configBytes), createdAt);
  db.prepare('INSERT INTO sensor_calibration_revisions VALUES (?,?,?,?,?,?)')
    .run(probe.calibrationId, terrariumId, probe.label, calibrationBytes.toString(), sha256(calibrationBytes), createdAt);
  db.prepare('INSERT INTO sensor_generations VALUES (?,?,?,?,?,?,?,?)')
    .run(probe.producerId, probe.generationId, terrariumId, probe.label, 1, 'active', 'capture', createdAt);
  db.prepare('INSERT INTO sensor_generation_revisions VALUES (?,?,?,?,?)')
    .run(probe.producerId, probe.generationId, probe.configId, probe.calibrationId, createdAt);
  db.prepare('INSERT INTO sensor_provisioning_acknowledgments VALUES (?,?,?,?,?,?,?,?,?)')
    .run(probe.producerId, probe.generationId, nodeId, terrariumId, probe.label,
      1, probe.configId, probe.calibrationId, createdAt);
}

function addV7RetiredGeneration(db, fence, terrariumId = DEFAULT_TERRARIUM_ID, probe = PROBES[0]) {
  const generationId = `gen-retired-${fence}`;
  const createdAt = 300 + fence;
  db.prepare('INSERT INTO sensor_generations VALUES (?,?,?,?,?,?,?,?)')
    .run(probe.producerId, generationId, terrariumId, probe.label, fence, 'retired', 'capture', createdAt);
  db.prepare('INSERT INTO sensor_generation_revisions VALUES (?,?,?,?,?)')
    .run(probe.producerId, generationId, probe.configId, probe.calibrationId, createdAt);
  db.prepare('INSERT INTO sensor_provisioning_acknowledgments VALUES (?,?,?,?,?,?,?,?,?)')
    .run(probe.producerId, generationId, 'node-1', terrariumId, probe.label, fence, probe.configId, probe.calibrationId, createdAt);
  return { producer_id: probe.producerId, generation_id: generationId };
}

function seedSyntheticHistory(db, backingHistoryDays, options = {}) {
  const terrariumId = options.terrariumId || DEFAULT_TERRARIUM_ID;
  const asOfMs = options.asOfMs || Date.now();
  const cadenceMs = options.cadenceMs || DEFAULT_CADENCE_MS;
  const probeList = options.probes || PROBES;
  const insert = db.prepare(`INSERT INTO sensor_events (
    producer_id,generation_id,sequence,payload_hash,event_type,terrarium_id,label,
    config_revision_id,calibration_revision_id,observed_at_utc,original_timestamp,
    source_timezone,received_at_utc,raw_value,raw_unit,calibrated_value,calibrated_unit,
    heater_state,heater_reason
  ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const startMs = asOfMs - backingHistoryDays * DAY_MS;
  const sequences = new Map(probeList.map(probe => [probe.producerId, 0]));
  let sampleIndex = 0;
  let eventCount = 0;
  db.transaction(() => {
    for (let timestampMs = startMs; timestampMs < asOfMs; timestampMs += cadenceMs, sampleIndex++) {
      const timestamp = new Date(timestampMs).toISOString();
      for (const [probeIndex, probe] of probeList.entries()) {
        const metrics = [
          ['C', 22 + ((sampleIndex + probeIndex * 7) % 45) / 10],
          ['%', 55 + ((sampleIndex * 3 + probeIndex * 11) % 240) / 10]
        ];
        for (const [metricIndex, [unit, value]] of metrics.entries()) {
          const sequence = sequences.get(probe.producerId) + 1;
          sequences.set(probe.producerId, sequence);
          const payloadHash = sha256(`${probe.producerId}:${sequence}:${timestamp}:${metricIndex}:${value}`);
          insert.run(probe.producerId, probe.generationId, sequence, payloadHash, 'reading', terrariumId,
            probe.label, probe.configId, probe.calibrationId, timestamp, timestamp, 'Etc/UTC', timestamp,
            value, unit, value, unit, null, null);
          eventCount++;
        }
      }
    }
  })();
  return eventCount;
}

function seedV10HistoryReadiness(db, retiredPairs, options = {}) {
  const asOfMs = options.asOfMs || Date.now();
  const probeList = options.probes || PROBES;
  const operationId = options.operationId || 'synthetic-v10-history-operation';
  const activationId = options.activationId || 'synthetic-v10-history-activation';
  const authorizationSha256 = 'd'.repeat(64);
  const receiptSha256 = 'b'.repeat(64);
  const seriesPairs = [
    ...probeList.map(probe => ({ producer_id: probe.producerId, generation_id: probe.generationId })),
    ...retiredPairs
  ].sort((left, right) => left.producer_id.localeCompare(right.producer_id)
    || left.generation_id.localeCompare(right.generation_id));
  const finalSequences = seriesPairs.map(pair => ({ ...pair,
    final_sequence: db.prepare('SELECT COALESCE(MAX(sequence),0) AS value FROM sensor_events WHERE producer_id=? AND generation_id=?')
      .get(pair.producer_id, pair.generation_id).value }));
  const finalSampleHighWater = Math.max(0, ...finalSequences.map(row => row.final_sequence));
  db.prepare('INSERT INTO sensor_activation_authorizations VALUES (?,?,?,?,?,?,?,?)')
    .run(activationId, 'node-1', asOfMs + DAY_MS, '{}', authorizationSha256, 'f'.repeat(64), 'cred-1', asOfMs);
  db.prepare('INSERT INTO sensor_activation_transitions VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(activationId, 'node-1', authorizationSha256, finalSampleHighWater, asOfMs, '{}',
      receiptSha256, 'e'.repeat(64), 'cred-1', asOfMs);

  const metadata = {
    snapshot_sha256: '1'.repeat(64),
    dry_run_id: '2'.repeat(64),
    source_namespace: 'synthetic-v10',
    source_timezone: 'Etc/UTC',
    dst_policy: 'ambiguous-reject_nonexistent-reject',
    allocation_policy_sha256: '3'.repeat(64),
    source_mapping_proof_sha256: '4'.repeat(64),
    premap_evidence_manifest_sha256: '5'.repeat(64),
    mapping_manifest_sha256: '6'.repeat(64),
    expected_ledger_root_sha256: '7'.repeat(64),
    report_sha256: '8'.repeat(64),
    sensor_samples_high_water: finalSampleHighWater,
    sensor_readings_coverage: { row_count: 0, sorted_key_sha256: '9'.repeat(64) },
    sensor_readings_secondary_coverage: { row_count: 0, sorted_key_sha256: 'a'.repeat(64) },
    activation_boundary: { activation_id: activationId, receipt_sha256: receiptSha256 }
  };
  const artifacts = { metadata, metadataSha256: 'c'.repeat(64), manifest: { entries: [{}] } };
  const phases = [
    ['premap-retired', null, 'prefence_rehearsal'],
    ['epoch-transitioned', 'premap-retired', 'prefence_rehearsal'],
    ['pre-apply', 'epoch-transitioned', 'postfence_final'],
    ['import-complete', 'pre-apply', 'postfence_final'],
    ['gate3c-verified', 'import-complete', 'gate3c_verification']
  ];
  for (const [phase, parentPhase, role] of phases) {
    const row = checkpointFor({ operationId, phase, parentPhase, role, artifacts, activationId,
      authorizationSha256, receiptSha256: phase === 'premap-retired' ? null : receiptSha256,
      chunkEntryLimit: ['pre-apply', 'import-complete', 'gate3c-verified'].includes(phase) ? 500 : null,
      committedAtMs: asOfMs });
    if (phase === 'gate3c-verified') row.verification_root_sha256 = 'e'.repeat(64);
    insertCheckpoint(db, row);
  }
  for (const row of finalSequences) {
    db.prepare('INSERT INTO sensor_activation_old_watermarks VALUES (?,?,?,?)')
      .run(activationId, row.producer_id, row.generation_id, row.final_sequence);
    db.prepare('INSERT INTO sensor_migration_checkpoint_watermarks VALUES (?,?,?,?,?)')
      .run(operationId, 'epoch-transitioned', row.producer_id, row.generation_id, row.final_sequence);
    db.prepare('INSERT INTO sensor_migration_checkpoint_watermarks VALUES (?,?,?,?,?)')
      .run(operationId, 'gate3c-verified', row.producer_id, row.generation_id, row.final_sequence);
  }
}

function createAuthorityFixture(backingHistoryDays, options = {}) {
  const terrariumId = options.terrariumId || DEFAULT_TERRARIUM_ID;
  const probeList = options.probes || PROBES;
  const includeReference = options.includeReference === true;
  const referenceId = options.referenceId || DEFAULT_REFERENCE_ID;
  const refProbes = options.referenceProbes || REFERENCE_PROBES;
  const readinessPairs = [];
  const fixture = createV9Fixture({
    beforeV8(db) {
      probeList.slice(1).forEach((probe, index) => addV7Producer(db, probe, index + 2, terrariumId));
      for (let fence = 2; fence <= 5; fence += 1) {
        readinessPairs.push(addV7RetiredGeneration(db, fence, terrariumId, probeList[0]));
      }
      if (includeReference) {
        refProbes.forEach((probe, index) => addV7Producer(db, probe, 100 + index, referenceId));
      }
    }
  });
  const db = new Database(fixture.dbPath);
  try {
    migrateV9ToV10(db);
    db.pragma('foreign_keys=ON');
    let eventCount = seedSyntheticHistory(db, backingHistoryDays, {
      terrariumId,
      probes: probeList,
      asOfMs: options.asOfMs,
      cadenceMs: options.cadenceMs
    });
    if (includeReference) {
      eventCount += seedSyntheticHistory(db, backingHistoryDays, {
        terrariumId: referenceId,
        probes: refProbes,
        asOfMs: options.asOfMs,
        cadenceMs: options.cadenceMs
      });
    }
    seedV10HistoryReadiness(db, readinessPairs, {
      probes: probeList,
      asOfMs: options.asOfMs
    });
    const readinessCheckpoints = db.prepare('SELECT COUNT(*) AS count FROM sensor_migration_checkpoints').get().count;
    if (readinessCheckpoints !== 5) throw new Error('Synthetic V10 readiness graph is incomplete.');
    return { ...fixture, eventCount, readinessCheckpoints };
  } catch (error) {
    fs.rmSync(fixture.tempDir, { recursive: true, force: true });
    throw error;
  } finally {
    db.close();
    fs.chmodSync(fixture.dbPath, 0o600);
  }
}

function createAuthorityDatabase(metrics, authorityDbPath) {
  return function TrackingDatabase(file, ...options) {
    const db = new Database(file, ...options);
    if (typeof file !== 'string' || path.resolve(file) !== path.resolve(authorityDbPath)) return db;
    metrics.opens++;
    let closed = false;
    const pragma = db.pragma.bind(db);
    db.pragma = (name, ...args) => {
      const key = typeof name === 'string' ? name.trim().toLowerCase() : '';
      const startedAt = performance.now();
      let result;
      try {
        result = pragma(name, ...args);
      } finally {
        const elapsed = performance.now() - startedAt;
        if (key === 'quick_check') {
          metrics.quickChecks++;
          metrics.quickCheckMs += elapsed;
        } else if (key === 'foreign_key_check') {
          metrics.foreignKeyChecks++;
          metrics.foreignKeyCheckMs += elapsed;
        }
      }
      if (key === 'quick_check' && metrics.stallNextQuickCheckMs > 0) {
        const stallMs = metrics.stallNextQuickCheckMs;
        metrics.stallNextQuickCheckMs = 0;
        const stallStartedAt = performance.now();
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, stallMs);
        metrics.injectedStalls++;
        metrics.injectedStallMs += performance.now() - stallStartedAt;
      }
      return result;
    };
    const close = db.close.bind(db);
    db.close = () => {
      if (!closed) {
        closed = true;
        metrics.closes++;
      }
      return close();
    };
    return db;
  };
}

module.exports = {
  DEFAULT_TERRARIUM_ID,
  DEFAULT_REFERENCE_ID,
  DEFAULT_CADENCE_MS,
  REPORT_SECTION_KEYS,
  PROBES,
  REFERENCE_PROBES,
  sha256,
  addV7Producer,
  addV7RetiredGeneration,
  seedSyntheticHistory,
  seedV10HistoryReadiness,
  createAuthorityFixture,
  createAuthorityDatabase
};
