'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const Database = require('better-sqlite3');

const { createRealV10Database } = require('../../../tests/helpers/dla-fixture');
const { insertSecretCanaries } = require('../bw-c20-synthetic-evaluation/fixtures');
const { hashSensorPayload } = require('../../../lib/sensor-authority-canonical');
const { validateV10 } = require('../../../lib/sensor-authority-schema-v10');
const { validateSourceInventory } = require('../../../lib/sensor-authority-dla/source-spec');
const { openSensorAuthorityRequestV10 } = require('../../../lib/sensor-authority-store-v10');
const { createSensorAuthorityService } = require('../../../lib/services/sensor-authority');
const { createSensorAssignmentDomain } = require('../../../lib/sensor-assignment-domain');
const { createSensorAssignmentMachine } = require('../../../lib/services/sensor-assignment-machine');
const { installRecorderTables, installAllGuards } = require('./db-guards');
const canonical = require('../../../lib/sensor-assignment-canonical');
const v3 = require('../../../lib/sensor-assignment-v3-canonical');

const { createNativeSourceContext } = require('./native-source-support');

const BASE_ROWID = 9007199254740992n; // 2^53

function sha256Hex(bufOrStr) {
  const buf = Buffer.isBuffer(bufOrStr) ? bufOrStr : Buffer.from(String(bufOrStr), 'utf8');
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

function seedNativeAuthorityEvents(db, scale = 16, terrariumId = 'terra') {
  const node = 'node-a';
  const producer = 'producer-a';
  const terrarium = terrariumId;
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

function createPristineNativeDbFixture({
  scratchRoot,
  scale = 16,
  terrariumId = 'terra',
  fsImpl = fs,
  DatabaseImpl = Database
} = {}) {
  if (!scratchRoot || typeof scratchRoot !== 'string') {
    throw new TypeError('scratchRoot is required');
  }

  const resolvedTerrariumId = terrariumId;
  const resolvedRoot = path.resolve(scratchRoot);
  fsImpl.mkdirSync(resolvedRoot, { mode: 0o700, recursive: true });
  const dbPath = path.join(resolvedRoot, 'sensor-authority.db');

  // 1. Build and seed real V10 database in memory
  const memDb = createRealV10Database({ terrariumId: resolvedTerrariumId });
  memDb.pragma('mmap_size = 0');

  seedNativeAuthorityEvents(memDb, scale, resolvedTerrariumId);
  insertSecretCanaries(memDb);
  if (resolvedTerrariumId !== 'terra') {
    memDb.prepare('INSERT OR REPLACE INTO sensor_credential_terrariums (credential_id, terrarium_id) VALUES (?, ?)').run('cred-canary-1', resolvedTerrariumId);
  }

  // 2. Full native integrity, foreign key, and DLA source closure validation AFTER complete seed
  validateCompleteSeed(memDb);
  const seedRows = countAllRows(memDb);

  // 3. Serialize and write to disk with mode 0o600
  fsImpl.writeFileSync(dbPath, memDb.serialize(), { mode: 0o600 });
  memDb.close();

  // 4. Open via unchanged openSensorAuthorityRequestV10
  let db = openSensorAuthorityRequestV10({ dbPath, Database: DatabaseImpl, fs: fsImpl });

  // 5. Create native source context bound to realpath + db.name
  let sourceContext = createNativeSourceContext({
    root: 'A',
    db,
    dbPath,
    nature: 'pristine-native'
  });

  function reopen() {
    try {
      db.close();
    } catch (_) {}
    db = openSensorAuthorityRequestV10({ dbPath, Database: DatabaseImpl, fs: fsImpl });
    sourceContext = createNativeSourceContext({
      root: 'A',
      db,
      dbPath,
      nature: 'pristine-native'
    });
    return db;
  }

  function close() {
    try {
      db.close();
    } catch (_) {}
  }

  return {
    get db() { return db; },
    get sourceContext() { return sourceContext; },
    dbPath,
    terrariumId: resolvedTerrariumId,
    scratchRoot: resolvedRoot,
    seedRows,
    reopen,
    close
  };
}

function testOpenerFingerprintIncompatibility({ scratchRoot }) {
  const resolved = path.resolve(scratchRoot);
  fs.mkdirSync(resolved, { recursive: true, mode: 0o700 });
  const dbPath = path.join(resolved, 'incompatibility-check.db');

  const memDb = createRealV10Database();
  seedNativeAuthorityEvents(memDb, 8);
  insertSecretCanaries(memDb);
  validateCompleteSeed(memDb);
  fs.writeFileSync(dbPath, memDb.serialize(), { mode: 0o600 });
  memDb.close();

  // 1. Pristine native DB opens with valid fingerprint
  const validDb = openSensorAuthorityRequestV10({ dbPath, Database, fs });
  validDb.close();

  // 2. Install recorder schema tables and triggers on disk
  const modDb = new Database(dbPath);
  modDb.exec('BEGIN IMMEDIATE');
  installRecorderTables(modDb);
  installAllGuards(modDb);
  modDb.exec('COMMIT');
  const modTables = modDb.prepare("SELECT count(*) as c FROM sqlite_master WHERE name LIKE '_bw_%'").get().c;
  modDb.close();

  // 3. Attempting to open through openSensorAuthorityRequestV10 FAILS with fingerprint mismatch
  let fingerprintFailed = false;
  try {
    openSensorAuthorityRequestV10({ dbPath, Database, fs });
  } catch (err) {
    if (err.message?.includes('Sensor authority V10 fingerprint is invalid')) {
      fingerprintFailed = true;
    }
  }

  return {
    incompatibilityProven: fingerprintFailed,
    recorderTablesCount: modTables
  };
}

async function exerciseNativeIngestWorkflows({ dbPath, scale = 16, terrariumId = 'terra' }) {
  const service = createSensorAuthorityService({
    config: { enabled: true, runtimeSchema: 'v10', dbPath },
    openStore: () => openSensorAuthorityRequestV10({ dbPath, Database, fs }),
    hashPayload: hashSensorPayload,
    authorizeAssignmentInTransaction: (database, valid) =>
      createSensorAssignmentDomain({ database, now: () => Date.now() }).authorizeIngestInTransaction(valid),
    validateTerrarium: id => id === terrariumId,
    now: () => Date.now()
  });

  try {
  const producer = 'producer-a';
  const generation = 'generation-a';
  const nowIso = new Date().toISOString();

  // 1. admitIngest -> ingest valid generated batch + gaps
  const release1 = service.admitIngest();
  const nextSeq1 = scale + 4;
  const nextSeqGap = scale + 5;
  const payload1 = {
    producer_id: producer,
    generation_id: generation,
    sequence: nextSeq1,
    event_type: 'reading',
    terrarium_id: terrariumId,
    label: 'temp',
    config_revision_id: 'config-a',
    calibration_revision_id: 'calibration-a',
    observed_at_utc: nowIso,
    original_timestamp: nowIso,
    source_timezone: 'UTC',
    raw_value: 26.5,
    raw_unit: 'C',
    calibrated_value: 26.5,
    calibrated_unit: 'C'
  };
  const event1 = { ...payload1, payload_hash: hashSensorPayload(payload1) };

  const gapPayload = {
    producer_id: producer,
    generation_id: generation,
    sequence: nextSeqGap,
    event_type: 'gap_marker',
    terrarium_id: terrariumId,
    label: 'temp',
    config_revision_id: 'config-a',
    calibration_revision_id: 'calibration-a',
    observed_at_utc: nowIso,
    original_timestamp: nowIso,
    source_timezone: 'UTC',
    gap_range_end: nextSeqGap + 2,
    gap_reason: 'local_storage'
  };
  const eventGap = {
    ...gapPayload,
    payload_hash: hashSensorPayload(gapPayload)
  };

  const batch1 = {
    batch_id: 'qual-batch-1',
    node_id: 'node-a',
    producer_id: producer,
    generation_id: generation,
    fence: 1,
    terrarium_id: terrariumId,
    label: 'temp',
    events: [event1, eventGap]
  };

  const ingestRes1 = service.ingest(batch1, release1.lease);
  release1();

  if (!ingestRes1.acknowledged) {
    throw new Error('admitIngest -> ingest valid batch failed');
  }

  // 2. Exact replay
  const replayRes = service.ingest(batch1);
  if (!replayRes.acknowledged) {
    throw new Error('Exact replay failed');
  }

  // Conflicting payload reject
  let conflictRejected = false;
  try {
    const conflictingEvent = {
      ...event1,
      raw_value: 99.9,
      payload_hash: hashSensorPayload({ ...payload1, raw_value: 99.9 })
    };
    service.ingest({ ...batch1, events: [conflictingEvent] });
  } catch (_) {
    conflictRejected = true;
  }
  if (!conflictRejected) throw new Error('Conflicting payload was not rejected');

  // 3. Draining accepts preadmitted work / new rejects
  const preadmittedRelease = service.admitIngest();
  const maintOpId = '00000000-0000-4000-8000-000000000099';
  service.beginMaintenance({
    operationId: maintOpId,
    owner: 'qual-maint',
    type: 'restore',
    scope: 'all'
  });

  // New admission attempt while draining must reject
  let newIngestRejected = false;
  try {
    service.admitIngest();
  } catch (err) {
    if (err.code === 'SENSOR_AUTHORITY_MAINTENANCE') newIngestRejected = true;
  }
  if (!newIngestRejected) throw new Error('New admission was not rejected while draining');

  // Preadmitted work with preadmitted lease succeeds
  const nextSeqPre = nextSeqGap + 3;
  const prePayload = {
    ...payload1,
    sequence: nextSeqPre
  };
  const preEvent = { ...prePayload, payload_hash: hashSensorPayload(prePayload) };
  const preBatch = {
    ...batch1,
    batch_id: 'qual-pre-batch',
    events: [preEvent]
  };
  const preRes = service.ingest(preBatch, preadmittedRelease.lease);
  if (!preRes.acknowledged) throw new Error('Preadmitted work failed to ingest under draining');

  // 4. Hold refuses until release then heartbeat / release
  let holdRefused = false;
  try {
    service.holdMaintenance(maintOpId);
  } catch (err) {
    if (err.code === 'SENSOR_COORDINATOR_DRAINING') holdRefused = true;
  }
  if (!holdRefused) throw new Error('Hold maintenance did not refuse while preadmitted work was undrained');

  // Release preadmitted work
  preadmittedRelease();

  // Now hold maintenance succeeds
  const holdRes = service.holdMaintenance(maintOpId);
  if (holdRes.phase !== 'held') throw new Error('Hold maintenance failed');

  // Heartbeat
  service.heartbeat(maintOpId);

  // Release maintenance
  service.releaseMaintenance(maintOpId);

  return {
    workflow: 'sensor-authority-ingest',
    executed: ['admit-ingest', 'gap-marker-ingest', 'exact-replay', 'conflict-reject', 'draining-accepts-preadmitted', 'draining-rejects-new', 'hold-refuses-until-drained', 'heartbeat', 'release-maintenance'],
    status: 'PASSED'
  };
  } finally {
    service.close();
  }
}

async function exerciseNativeAssignmentWorkflows({ dbFixture, terrariumId = 'terra' }) {
  const nodeId = 'node-a';
  const credentialId = 'cred-canary-1';
  const disposableSecret = Buffer.alloc(32, 77); // disposable credential secret

  const domain = createSensorAssignmentDomain({
    database: dbFixture.db,
    now: () => 1760000000000,
    randomUUID: () => crypto.randomUUID()
  });

  const nodeMap = domain.getNodeMap(nodeId);

  // 1. Requested cancel workflow using actual domain.assign creating logical staged series
  const opIdCancel = '00000000-0000-4000-8000-000000000082';
  const assignRes = domain.assign({
    operation_id: opIdCancel,
    node_id: nodeId,
    base_version: nodeMap.node_version,
    destination: {
      channel: 2,
      terrarium: terrariumId,
      name: 'Cancel Test Series',
      purpose: 'ambient_temperature'
    }
  });
  if (assignRes.phase !== 'requested') throw new Error('Assign did not enter requested phase');

  // Assert nonzero pre-state
  const preStagedSeries = dbFixture.db.prepare(
    "SELECT count(*) as c FROM sensor_logical_series WHERE status='staged' AND series_id=?"
  ).get(`series-${opIdCancel}`).c;
  const preNameRes = dbFixture.db.prepare(
    'SELECT count(*) as c FROM sensor_logical_name_reservations WHERE series_id=?'
  ).get(`series-${opIdCancel}`).c;
  if (preStagedSeries !== 1 || preNameRes !== 1) {
    throw new Error('Pre-cancel logical staged series and reservation was not created');
  }

  // Cancel and assert absent/retired post-state
  const cancelRes = domain.cancel(opIdCancel);
  if (cancelRes.phase !== 'cancelled') throw new Error('Requested cancel failed');

  const postStagedSeries = dbFixture.db.prepare(
    "SELECT count(*) as c FROM sensor_logical_series WHERE status='staged' AND series_id=?"
  ).get(`series-${opIdCancel}`).c;
  const postNameRes = dbFixture.db.prepare(
    'SELECT count(*) as c FROM sensor_logical_name_reservations WHERE series_id=?'
  ).get(`series-${opIdCancel}`).c;
  if (postStagedSeries !== 0 || postNameRes !== 0) {
    throw new Error('Post-cancel staged series or reservation was not cleaned up');
  }

  // 2. Full commit workflow on opId1
  const opId1 = '00000000-0000-4000-8000-000000000081';
  const cleanMap = domain.getNodeMap(nodeId);
  domain.request({
    operation_id: opId1,
    node_id: nodeId,
    base_version: cleanMap.node_version,
    intent: 'save',
    history_policy: 'preserve',
    probes: [{ channel: 1, terrarium: terrariumId, label: 'temp' }],
    reset_scopes: [],
    confirm_remove_all: false
  });

  // Negative: Premature commit
  let prematureCommitRejected = false;
  try {
    domain.commitAcceptedReceipt({ operationId: opId1 });
  } catch (err) {
    if (err.code === 'SENSOR_ASSIGNMENT_OPERATION_UNAVAILABLE' || err.code === 'SENSOR_ASSIGNMENT_RECEIPT_COMMIT_BLOCKED') {
      prematureCommitRejected = true;
    }
  }
  if (!prematureCommitRejected) throw new Error('Premature commit was not rejected');

  // 3. Machine fetch publication
  const machine = createSensorAssignmentMachine({
    withAssignmentRequest: cb => cb(domain),
    readSecret: () => disposableSecret,
    resolveActiveSigner: () => ({ credentialId }),
    assignmentPublishEnabled: true,
    now: () => 1760000000000
  });

  const fetchRes = machine.fetch({ node_id: nodeId, allow_publish: true });
  if (!fetchRes.value || !fetchRes.value.operation) {
    throw new Error('Assignment fetch publication failed');
  }
  const publishedRow = dbFixture.db.prepare('SELECT phase FROM sensor_assignment_operations WHERE operation_id=?').get(opId1);
  if (publishedRow?.phase !== 'published') {
    throw new Error('Assignment operation did not enter published phase');
  }

  // 4. Negative: Cancel after publish
  let cancelAfterPublishRejected = false;
  try {
    domain.cancel(opId1);
  } catch (err) {
    if (err.code === 'SENSOR_ASSIGNMENT_OPERATION_UNAVAILABLE') {
      cancelAfterPublishRejected = true;
    }
  }
  if (!cancelAfterPublishRejected) throw new Error('Cancel after publish was not rejected');

  // 5. Machine acknowledge transition with canonical HMAC signing
  const op = dbFixture.db.prepare('SELECT * FROM sensor_assignment_operations WHERE operation_id=?').get(opId1);
  const req = dbFixture.db.prepare('SELECT request_hash,intent FROM sensor_assignment_requests WHERE operation_id=?').get(opId1);
  const opSet = JSON.parse(op.operation_set_blob);
  const oldPtr = opSet.replaced[0].old;
  const newPtr = opSet.replaced[0].new;
  const stagedPtrs = [...opSet.replaced, ...opSet.added].map(e => e.new);

  const ackRes = machine.acknowledge({
    node_id: nodeId,
    operation_id: opId1,
    request_sha256: req.request_hash,
    operation_set_sha256: op.operation_set_hash,
    staged: stagedPtrs
  });
  if (!ackRes.value || !ackRes.value.authorization || !ackRes.value.grant) {
    throw new Error('Machine acknowledge failed');
  }

  // 6. Valid receipt signed with canonical HMAC
  const serverMaxSeq = dbFixture.db.prepare(
    'SELECT COALESCE(MAX(sequence), 0) as m FROM sensor_events WHERE producer_id=? AND generation_id=?'
  ).get(oldPtr.producer_id, oldPtr.generation_id).m;

  const validReceipt = canonical.canonicalReceipt({
    contract_version: 'bw07-config-transition-receipt-v1',
    operation_id: opId1,
    request_sha256: req.request_hash,
    operation_set_sha256: op.operation_set_hash,
    authorization_sha256: ackRes.value.authorization.sha256,
    grant_sha256: ackRes.value.grant.sha256,
    retained: [],
    new: [newPtr],
    old_seals: [{
      terrarium_id: terrariumId,
      label: 'temp',
      producer_id: oldPtr.producer_id,
      generation_id: oldPtr.generation_id,
      final_sequence: serverMaxSeq + 10
    }],
    local_committed_at: 1760000000000
  });

  const receiptSig = v3.hmac(disposableSecret, 'bw07-config-transition-receipt-v1', opId1, validReceipt.sha256);
  const receiptRes = machine.receipt({
    node_id: nodeId,
    operation_id: opId1,
    receipt: validReceipt.bytes.toString('utf8'),
    receipt_sha256: validReceipt.sha256,
    signing_credential_id: credentialId,
    signature: receiptSig
  });
  if (!receiptRes.value?.committed) throw new Error('Machine receipt commit failed');

  // 7. Negative: Insufficient watermark in an independent native DB fixture
  const lowScratch = path.join(dbFixture.scratchRoot, 'low-watermark-scratch');
  const lowFixture = createPristineNativeDbFixture({ scratchRoot: lowScratch, scale: 16, terrariumId });
  try {
    const lowDomain = createSensorAssignmentDomain({
      database: lowFixture.db,
      now: () => 1760000000000,
      randomUUID: () => crypto.randomUUID()
    });
    const lowMap = lowDomain.getNodeMap(nodeId);
    const opIdLow = '00000000-0000-4000-8000-000000000083';
    lowDomain.request({
      operation_id: opIdLow,
      node_id: nodeId,
      base_version: lowMap.node_version,
      intent: 'save',
      history_policy: 'preserve',
      probes: [{ channel: 1, terrarium: terrariumId, label: 'temp' }],
      reset_scopes: [],
      confirm_remove_all: false
    });
    const lowMachine = createSensorAssignmentMachine({
      withAssignmentRequest: cb => cb(lowDomain),
      readSecret: () => disposableSecret,
      resolveActiveSigner: () => ({ credentialId }),
      assignmentPublishEnabled: true,
      now: () => 1760000000000
    });
    lowMachine.fetch({ node_id: nodeId, allow_publish: true });
    const lowOp = lowFixture.db.prepare('SELECT * FROM sensor_assignment_operations WHERE operation_id=?').get(opIdLow);
    const lowReq = lowFixture.db.prepare('SELECT request_hash FROM sensor_assignment_requests WHERE operation_id=?').get(opIdLow);
    const lowSet = JSON.parse(lowOp.operation_set_blob);
    const lowOldPtr = lowSet.replaced[0].old;
    const lowNewPtr = lowSet.replaced[0].new;

    const lowAck = lowMachine.acknowledge({
      node_id: nodeId,
      operation_id: opIdLow,
      request_sha256: lowReq.request_hash,
      operation_set_sha256: lowOp.operation_set_hash,
      staged: [...lowSet.replaced, ...lowSet.added].map(e => e.new)
    });

    const lowReceipt = canonical.canonicalReceipt({
      contract_version: 'bw07-config-transition-receipt-v1',
      operation_id: opIdLow,
      request_sha256: lowReq.request_hash,
      operation_set_sha256: lowOp.operation_set_hash,
      authorization_sha256: lowAck.value.authorization.sha256,
      grant_sha256: lowAck.value.grant.sha256,
      retained: [],
      new: [lowNewPtr],
      old_seals: [{
        terrarium_id: terrariumId,
        label: 'temp',
        producer_id: lowOldPtr.producer_id,
        generation_id: lowOldPtr.generation_id,
        final_sequence: 0 // Insufficient watermark!
      }],
      local_committed_at: 1760000000000
    });

    const lowSig = v3.hmac(disposableSecret, 'bw07-config-transition-receipt-v1', opIdLow, lowReceipt.sha256);
    let lowWatermarkRejected = false;
    try {
      lowMachine.receipt({
        node_id: nodeId,
        operation_id: opIdLow,
        receipt: lowReceipt.bytes.toString('utf8'),
        receipt_sha256: lowReceipt.sha256,
        signing_credential_id: credentialId,
        signature: lowSig
      });
    } catch (err) {
      if (err.message?.includes('below server') || err.code === 'SENSOR_ASSIGNMENT_RECEIPT_COMMIT_BLOCKED') {
        lowWatermarkRejected = true;
      }
    }
    if (!lowWatermarkRejected) throw new Error('Insufficient watermark commit was not rejected');
  } finally {
    lowFixture.close();
  }

  // 8. Verify trigger-created state events exist on opId1
  const stateEvents = dbFixture.db.prepare(
    'SELECT * FROM sensor_assignment_state_events WHERE operation_id=? ORDER BY ordinal'
  ).all(opId1);
  if (stateEvents.length < 3) {
    throw new Error('Trigger-created state events were not recorded');
  }

  // 9. Close and reopen verification
  dbFixture.close();
  const reopenedDb = dbFixture.reopen();

  const stateEventsAfterReopen = reopenedDb.prepare(
    'SELECT count(*) as c FROM sensor_assignment_state_events WHERE operation_id=?'
  ).get(opId1).c;
  if (stateEventsAfterReopen !== stateEvents.length) {
    throw new Error('State events count differed after reopen');
  }

  const generationState = reopenedDb.prepare(
    'SELECT state FROM sensor_generations WHERE producer_id=? AND generation_id=?'
  ).get(oldPtr.producer_id, oldPtr.generation_id);
  if (generationState?.state !== 'retired') {
    throw new Error('Retired generation state not persistent after reopen');
  }

  return {
    workflow: 'sensor-assignment-transitions',
    executed: [
      'logical-assign-pre-state',
      'requested-cancel-post-state',
      'premature-commit-reject',
      'fetch-publication',
      'cancel-after-publish-reject',
      'machine-acknowledge-hmac',
      'insufficient-watermark-reject',
      'machine-receipt-commit-hmac',
      'state-events-triggers-verified',
      'reopen-durability-verified'
    ],
    status: 'PASSED'
  };
}

const {
  exerciseNativeProcessConcurrency,
  exerciseNativeProcessSigkill
} = require('./native-qualification-process');

module.exports = {
  createPristineNativeDbFixture,
  seedNativeAuthorityEvents,
  validateCompleteSeed,
  testOpenerFingerprintIncompatibility,
  exerciseNativeIngestWorkflows,
  exerciseNativeAssignmentWorkflows,
  exerciseNativeProcessConcurrency,
  exerciseNativeProcessSigkill,
  BASE_ROWID,
  sha256Hex
};
