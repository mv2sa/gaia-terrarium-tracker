'use strict';

const Database = require('better-sqlite3');
const { createRealV10Database } = require('./dla-fixture');
const { createSensorLogicalPurposeDomain } = require('../../lib/sensor-logical-purpose-domain');
const { createSensorLogicalSeriesDomain } = require('../../lib/sensor-logical-series-domain');
const { createSensorAssignmentDomain } = require('../../lib/sensor-assignment-domain');
const { createSensorAssignmentQueries } = require('../../lib/sensor-assignment-domain-queries');
const canonical = require('../../lib/sensor-assignment-canonical');
const stored = require('../../lib/sensor-assignment-stored-canonical');
const { hashSensorPayload } = require('../../lib/sensor-authority-canonical');
const { createDlaSchema } = require('../../lib/sensor-authority-dla/schema');
const { getSourceProjectDescriptors, readSourceRows } = require('../../lib/sensor-authority-dla/source-spec');
const { createSensorAuthorityService } = require('../../lib/services/sensor-authority');
const { createSensorLogicalSeriesV2Domain } = require('../../lib/sensor-logical-series-v2-domain');
const { validateV10 } = require('../../lib/sensor-authority-schema-v10');
const { validateDlaClosure } = require('../../lib/sensor-authority-dla/validate');
const { sha256, canonicalBytes } = require('../../lib/sensor-logical-series-canonical');

const TOPOLOGICAL_INCLUDED_ORDER = Object.freeze([
  'sensor_producers',
  'sensor_generations',
  'sensor_config_revisions',
  'sensor_calibration_revisions',
  'sensor_generation_revisions',
  'sensor_provisioning_acknowledgments',
  'sensor_staged_acknowledgments',
  'sensor_events',
  'sensor_gap_markers',
  'sensor_activation_authorizations',
  'sensor_activation_transitions',
  'sensor_activation_old_watermarks',
  'sensor_activation_new_generations',
  'sensor_migration_checkpoints',
  'sensor_migration_checkpoint_watermarks',
  'sensor_migration_premap_exclusions',
  'sensor_migration_allocations',
  'sensor_migration_lineage',
  'sensor_migration_chunk_checkpoints',
  'sensor_migration_mapped_baseline',
  'sensor_assignment_node_maps',
  'sensor_assignment_operations',
  'sensor_assignment_requests',
  'sensor_assignment_request_probes',
  'sensor_assignment_request_resets',
  'sensor_assignment_entries',
  'sensor_assignment_scope_reservations',
  'sensor_assignment_state_events',
  'sensor_assignment_publications',
  'sensor_assignment_artifacts',
  'sensor_assignment_receipts',
  'sensor_assignment_closing_watermarks',
  'sensor_logical_series',
  'sensor_logical_name_reservations',
  'sensor_logical_name_events',
  'sensor_logical_memberships',
  'sensor_logical_intents',
  'sensor_logical_rename_requests',
  'sensor_logical_purpose_requests',
  'sensor_logical_purpose_events',
  'sensor_logical_import_applications'
]);

function copyV10ToDla(v10Db, targetDlaDb) {
  const descriptors = getSourceProjectDescriptors();
  targetDlaDb.pragma('defer_foreign_keys = ON');
  const runCopy = targetDlaDb.transaction(() => {
    for (const tableName of TOPOLOGICAL_INCLUDED_ORDER) {
      const desc = descriptors[tableName];
      if (!desc) continue;
      const insertStmt = targetDlaDb.prepare(desc.dlaInsertSql);
      for (const row of readSourceRows(v10Db, desc)) {
        const values = desc.projectedColumns.map(col => {
          const val = row[col.name];
          if (col.type === 'TEXT' && Buffer.isBuffer(val)) {
            return val.toString('utf8');
          }
          return val;
        });
        insertStmt.run(...values);
      }
    }
  });
  runCopy();
  targetDlaDb.pragma('defer_foreign_keys = OFF');
}

function createPositiveClosureFixture() {
  const v10Db = createRealV10Database();
  const series = v10Db.prepare('SELECT series_id FROM sensor_logical_series').get();
  const seriesId = series.series_id;

  // 1. Purpose update via real domain API
  const purposeDomain = createSensorLogicalPurposeDomain({ database: v10Db });
  purposeDomain.updatePurpose({
    contract_version: 'sensor-logical-purpose-update-v1',
    operation_id: '00000000-0000-4000-8000-000000000001',
    series_id: seriesId,
    base_purpose_version: 1,
    purpose: 'Basking Area'
  });

  // 2. Rename logical series via real domain API
  const seriesDomain = createSensorLogicalSeriesDomain({ database: v10Db });
  seriesDomain.renameLogicalSeries({
    operation_id: '00000000-0000-4000-8000-000000000002',
    series_id: seriesId,
    base_name_version: 1,
    name: 'Ambient Temperature'
  });
  seriesDomain.renameLogicalSeries({ operation_id: '00000000-0000-4000-8000-000000000003',
    series_id: seriesId, base_name_version: 2, name: 'Ambient Temperature' });
  purposeDomain.updatePurpose({ contract_version: 'sensor-logical-purpose-update-v1',
    operation_id: '00000000-0000-4000-8000-000000000004', series_id: seriesId,
    base_purpose_version: 2, purpose: 'Basking Area' });

  // 3. Events: reading, heater, gap marker via REAL sensor-authority ingest service API
  const service = createSensorAuthorityService({
    config: { enabled: true },
    openStore: () => v10Db,
    hashPayload: hashSensorPayload,
    validateTerrarium: () => true,
    now: () => 1000
  });

  const p1 = {
    producer_id: 'producer-a',
    generation_id: 'generation-a',
    sequence: 1,
    event_type: 'reading',
    terrarium_id: 'terra',
    label: 'temp',
    config_revision_id: 'config-a',
    calibration_revision_id: 'calibration-a',
    observed_at_utc: '2026-10-01T12:00:00.000Z',
    original_timestamp: '2026-10-01T12:00:00.000Z',
    source_timezone: 'UTC',
    raw_value: 26.5,
    raw_unit: 'C',
    calibrated_value: 26.5,
    calibrated_unit: 'C'
  };

  const gap = {
    producer_id: 'producer-a',
    generation_id: 'generation-a',
    sequence: 2,
    event_type: 'gap_marker',
    terrarium_id: 'terra',
    label: 'temp',
    config_revision_id: 'config-a',
    calibration_revision_id: 'calibration-a',
    observed_at_utc: '2026-10-01T12:01:00.000Z',
    original_timestamp: '2026-10-01T12:01:00.000Z',
    source_timezone: 'UTC',
    gap_range_end: 4,
    gap_reason: 'outbox_quota'
  };

  const heater = {
    producer_id: 'producer-a',
    generation_id: 'generation-a',
    sequence: 5,
    event_type: 'heater_marker',
    terrarium_id: 'terra',
    label: 'temp',
    config_revision_id: 'config-a',
    calibration_revision_id: 'calibration-a',
    observed_at_utc: '2026-10-01T12:02:00.000Z',
    original_timestamp: '2026-10-01T12:02:00.000Z',
    source_timezone: 'UTC',
    heater_state: 'active',
    heater_reason: 'dry_down'
  };

  const batch = {
    batch_id: 'batch-1',
    node_id: 'node-a',
    producer_id: 'producer-a',
    generation_id: 'generation-a',
    fence: 1,
    terrarium_id: 'terra',
    label: 'temp',
    events: [
      { ...p1, payload_hash: hashSensorPayload(p1) },
      { ...gap, payload_hash: hashSensorPayload(gap) },
      { ...heater, payload_hash: hashSensorPayload(heater) }
    ]
  };

  service.ingest(batch);

  // Assert real physical event-kind counts [reading, heater_marker, gap_marker]
  const eventCounts = v10Db.prepare(
    'SELECT event_type, COUNT(*) as cnt FROM sensor_events GROUP BY event_type ORDER BY event_type'
  ).all();
  if (
    eventCounts.length !== 3 ||
    eventCounts[0].event_type !== 'gap_marker' || Number(eventCounts[0].cnt) !== 1 ||
    eventCounts[1].event_type !== 'heater_marker' || Number(eventCounts[1].cnt) !== 1 ||
    eventCounts[2].event_type !== 'reading' || Number(eventCounts[2].cnt) !== 1
  ) {
    throw new Error('Real physical event counts mismatch expected [reading, heater_marker, gap_marker]');
  }

  // 4. Cancelled assignment operation via real domain API
  const assignDomain = createSensorAssignmentDomain({ database: v10Db });
  const nodeMap = assignDomain.getNodeMap('node-a');
  const cancelOp = assignDomain.assign({
    operation_id: '00000000-0000-4000-8000-000000000010',
    node_id: 'node-a',
    base_version: nodeMap.node_version,
    destination: { channel: 1, terrarium: 'terra', name: 'Probe 2', purpose: 'Ambient' }
  });
  assignDomain.cancel(cancelOp.operation_id);

  // Producer assignment entry exists from the cancelled operation
  const cancelledEntry = v10Db.prepare(
    "SELECT new_producer_id FROM sensor_assignment_entries WHERE operation_id=? AND kind='added' LIMIT 1"
  ).get(cancelOp.operation_id);

  // 5. Committed assignment operation via real domain workflow
  const committedOpId = '00000000-0000-4000-8000-000000000060';
  const queries = createSensorAssignmentQueries({
    database: v10Db,
    hash: canonical.hashBytes,
    stored,
    fail: (_code, message) => { throw new Error(message); }
  });

  const updatedNodeMap = assignDomain.getNodeMap('node-a');
  assignDomain.reassign({
    operation_id: committedOpId,
    node_id: 'node-a',
    base_version: updatedNodeMap.node_version,
    confirm_remove_all: false,
    source: { terrarium: 'terra', label: 'temp' },
    destination: { channel: 0, terrarium: 'terra', name: 'Replaced Temp', purpose: 'Ambient' }
  });

  const pubBlob = Buffer.from('{}');
  assignDomain.fetchTransition({
    nodeId: 'node-a',
    allowPublish: true,
    publicationEnabled: true,
    signingCredentialId: 'credential-a',
    publicationBlob: pubBlob,
    publicationHash: canonical.hashBytes(pubBlob),
    signature: 'a'.repeat(64)
  });

  const operation = v10Db.prepare('SELECT * FROM sensor_assignment_operations WHERE operation_id=?').get(committedOpId);
  const request = v10Db.prepare('SELECT request_hash,intent FROM sensor_assignment_requests WHERE operation_id=?').get(committedOpId);
  const sets = queries.operationSets(committedOpId);

  const authorization = canonical.canonicalAuthorization({
    contract_version: 'bw07-config-activation-v1',
    operation_id: committedOpId,
    node_id: 'node-a',
    intent: request.intent,
    request_sha256: request.request_hash,
    operation_set_sha256: operation.operation_set_hash,
    old_set: sets.old,
    new_set: sets.next,
    expires_at: Number.MAX_SAFE_INTEGER
  });

  const grant = canonical.canonicalGrant({
    contract_version: 'bw07-config-fence-grant-v1',
    operation_id: committedOpId,
    node_id: 'node-a',
    authorization_sha256: authorization.sha256,
    operation_set_sha256: operation.operation_set_hash,
    old_set: sets.old,
    new_set: sets.next,
    granted_at_ms: 30,
    expires_at: Number.MAX_SAFE_INTEGER
  });

  assignDomain.acknowledgeTransition({
    operationId: committedOpId,
    requestSha256: request.request_hash,
    operationSetSha256: operation.operation_set_hash,
    staged: sets.staged,
    authorizationBlob: authorization.bytes,
    authorizationHash: authorization.sha256,
    authorizationSignature: 'b'.repeat(64),
    grantBlob: grant.bytes,
    grantHash: grant.sha256,
    grantSignature: 'c'.repeat(64),
    signingCredentialId: 'credential-a'
  });

  const expectedNew = sets.next.filter(
    pointer => !sets.retained.some(
      item => item.producer_id === pointer.producer_id && item.generation_id === pointer.generation_id
    )
  );

  const receipt = canonical.canonicalReceipt({
    contract_version: 'bw07-config-transition-receipt-v1',
    operation_id: committedOpId,
    request_sha256: request.request_hash,
    operation_set_sha256: operation.operation_set_hash,
    authorization_sha256: authorization.sha256,
    grant_sha256: grant.sha256,
    retained: sets.retained,
    new: expectedNew,
    old_seals: [{
      terrarium_id: 'terra',
      label: 'temp',
      producer_id: 'producer-a',
      generation_id: 'generation-a',
      final_sequence: 10
    }],
    local_committed_at: 40
  });

  assignDomain.acceptReceipt({
    operationId: committedOpId,
    receiptBlob: receipt.bytes,
    receiptHash: receipt.sha256,
    acceptedTransportSigner: 'credential-a',
    signature: 'd'.repeat(64)
  });

  assignDomain.commitAcceptedReceipt({
    operationId: committedOpId,
    seals: [{
      producer_id: 'producer-a',
      generation_id: 'generation-a',
      final_sequence: 10
    }]
  });

  const newAssignedEntry = v10Db.prepare(
    "SELECT new_producer_id FROM sensor_assignment_entries WHERE operation_id=? AND kind='added' LIMIT 1"
  ).get(committedOpId);

  // Validate V10 source schema after workflow
  validateV10(v10Db);

  // Extract companion memberships from real exporter
  const v2Domain = createSensorLogicalSeriesV2Domain({ database: v10Db });
  const exported = v2Domain.exportLogicalSeriesMetadataV2();
  const companionMemberships = exported.memberships;

  // Copy into clean DLA database with PRAGMA foreign_keys = ON
  const dlaDb = new Database(':memory:');
  dlaDb.pragma('foreign_keys = ON');
  createDlaSchema(dlaDb);
  copyV10ToDla(v10Db, dlaDb);

  const knownTerrariums = ['terra'];

  return {
    dlaDb,
    v10Db,
    knownTerrariums,
    companionMemberships,
    seriesId,
    producerId: 'producer-a',
    generationId: 'generation-a',
    committedOpId,
    cancelledOpId: cancelOp.operation_id,
    cancelledProducerId: cancelledEntry.new_producer_id,
    newAssignedProducerId: newAssignedEntry.new_producer_id,
    assignDomain,
    service
  };
}

function ingestAuthorizedRetiredTail(v10Db, assignDomain, { startSeq = 6, endSeq = 7 } = {}) {
  const service = createSensorAuthorityService({
    config: { enabled: true },
    openStore: () => v10Db,
    hashPayload: hashSensorPayload,
    validateTerrarium: () => true,
    authorizeAssignmentInTransaction: (_database, valid) => assignDomain.authorizeIngestInTransaction(valid),
    now: () => 1000
  });

  const events = [];
  for (let s = startSeq; s <= endSeq; s += 1) {
    const p = {
      producer_id: 'producer-a',
      generation_id: 'generation-a',
      sequence: s,
      event_type: 'reading',
      terrarium_id: 'terra',
      label: 'temp',
      config_revision_id: 'config-a',
      calibration_revision_id: 'calibration-a',
      observed_at_utc: `2026-10-01T12:${String(s).padStart(2, '0')}:00.000Z`,
      original_timestamp: `2026-10-01T12:${String(s).padStart(2, '0')}:00.000Z`,
      source_timezone: 'UTC',
      raw_value: 20.0 + s,
      raw_unit: 'C',
      calibrated_value: 20.0 + s,
      calibrated_unit: 'C'
    };
    events.push({ ...p, payload_hash: hashSensorPayload(p) });
  }

  return service.ingest({
    batch_id: `tail-batch-${startSeq}-${endSeq}`,
    node_id: 'node-a',
    producer_id: 'producer-a',
    generation_id: 'generation-a',
    fence: 1,
    terrarium_id: 'terra',
    label: 'temp',
    events
  });
}

// Negative tamper helpers
function tamperOldFenceMismatch(dlaDb) {
  dlaDb.exec('DROP TRIGGER IF EXISTS sensor_assignment_closing_watermarks_append_only_update');
  dlaDb.prepare('UPDATE sensor_assignment_closing_watermarks SET fence = fence + 10').run();
}

function tamperReceiptNullAcknowledgedAt(dlaDb) {
  dlaDb.pragma('foreign_keys = OFF');
  const currentOps = dlaDb.prepare('SELECT * FROM sensor_assignment_operations').all();
  dlaDb.exec('DROP TRIGGER IF EXISTS sensor_assignment_operations_append_only_update');
  dlaDb.exec('DROP TRIGGER IF EXISTS sensor_assignment_operations_append_only_delete');
  dlaDb.exec('DROP TABLE sensor_assignment_operations');
  dlaDb.exec(
    'CREATE TABLE sensor_assignment_operations (' +
    'operation_id TEXT PRIMARY KEY, node_id TEXT, desired_hash TEXT, operation_set_hash TEXT, ' +
    'phase TEXT, blocked_code TEXT, blocked_from_phase TEXT, blocked_at_ms INTEGER, ' +
    'requested_at_ms INTEGER, published_at_ms INTEGER, acknowledged_at_ms INTEGER, ' +
    'switched_at_ms INTEGER, committed_at_ms INTEGER, cancelled_at_ms INTEGER, state_changed_at_ms INTEGER)'
  );
  const insertStmt = dlaDb.prepare(
    'INSERT INTO sensor_assignment_operations VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  );
  for (const op of currentOps) {
    const isWithReceipt = dlaDb.prepare('SELECT 1 FROM sensor_assignment_receipts WHERE operation_id=?').get(op.operation_id);
    insertStmt.run(
      op.operation_id, op.node_id, op.desired_hash, op.operation_set_hash,
      op.phase, op.blocked_code, op.blocked_from_phase, op.blocked_at_ms,
      op.requested_at_ms, op.published_at_ms, isWithReceipt ? null : op.acknowledged_at_ms,
      op.switched_at_ms, op.committed_at_ms, op.cancelled_at_ms, op.state_changed_at_ms
    );
  }
  dlaDb.pragma('foreign_keys = ON');
}

function tamperWrongNameTip(dlaDb, seriesId) {
  dlaDb.exec('DROP TRIGGER IF EXISTS sensor_logical_series_append_only_update');
  dlaDb.prepare('UPDATE sensor_logical_series SET name_version = name_version + 1 WHERE series_id=?').run(seriesId);
}

function tamperUpdatedRequestMissingEvent(dlaDb, seriesId) {
  dlaDb.prepare(
    'INSERT INTO sensor_logical_purpose_requests (' +
    'operation_id, series_id, base_purpose_version, purpose, request_blob, request_sha256, result, purpose_version, created_at_ms' +
    ') VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).run(
    '00000000-0000-4000-8000-000000000099',
    seriesId,
    2,
    'Orphan Purpose',
    Buffer.from('orphan'),
    sha256(Buffer.from('orphan')),
    'updated',
    3,
    Date.now()
  );
}

function tamperNonCanonicalIntentCorrectHash(dlaDb, opId) {
  dlaDb.exec('DROP TRIGGER IF EXISTS sensor_logical_intents_append_only_update');
  const nonCanonicalJson = '{\n  "contract_version": "sensor-logical-assignment-v1",\n  "extra_space": true\n}';
  const blob = Buffer.from(nonCanonicalJson, 'utf8');
  const hash = sha256(blob);
  dlaDb.prepare(
    'UPDATE sensor_logical_intents SET intent_blob=?, intent_hash=? WHERE operation_id=?'
  ).run(blob, hash, opId);
}

function tamperMixedCancelledCommittedOmittedMembership(dlaDb, seriesId) {
  // Find a producer that has committed entries
  const committedProducer = dlaDb.prepare(
    "SELECT new_producer_id FROM sensor_assignment_entries WHERE new_producer_id IS NOT NULL AND operation_id IN (SELECT operation_id FROM sensor_assignment_operations WHERE phase='committed') LIMIT 1"
  ).get().new_producer_id;

  const gen = dlaDb.prepare('SELECT generation_id, fence, purpose FROM sensor_generations WHERE producer_id=?').get(committedProducer);
  const rev = dlaDb.prepare('SELECT config_revision_id, calibration_revision_id FROM sensor_generation_revisions WHERE producer_id=? AND generation_id=?').get(committedProducer, gen.generation_id);
  const cfg = dlaDb.prepare('SELECT payload_hash FROM sensor_config_revisions WHERE revision_id=?').get(rev.config_revision_id);
  const cal = dlaDb.prepare('SELECT payload_hash FROM sensor_calibration_revisions WHERE revision_id=?').get(rev.calibration_revision_id);

  // Insert a cancelled request and operation entry with that same producer
  const cancelOpId = '00000000-0000-4000-8000-000000000088';
  dlaDb.pragma('defer_foreign_keys = ON');
  const runTx = dlaDb.transaction(() => {
    dlaDb.prepare(
      'INSERT INTO sensor_assignment_requests (' +
      'operation_id, node_id, base_version, intent, history_policy, confirm_remove_all, request_hash, result, result_node_version, transition_operation_id, created_at_ms' +
      ') VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(cancelOpId, 'node-a', '0'.repeat(64), 'save', 'preserve', 0, '1'.repeat(64), 'transition', null, cancelOpId, 100);

    dlaDb.prepare(
      'INSERT INTO sensor_assignment_operations (' +
      'operation_id, node_id, desired_hash, operation_set_hash, phase, requested_at_ms, cancelled_at_ms, state_changed_at_ms' +
      ') VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(cancelOpId, 'node-a', '1'.repeat(64), '2'.repeat(64), 'cancelled', 100, 110, 110);

    dlaDb.prepare(
      'INSERT INTO sensor_assignment_entries (' +
      'operation_id, ordinal, kind, terrarium, label, ' +
      'old_producer_id, old_generation_id, old_fence, old_purpose, old_config_revision_id, old_config_hash, old_calibration_revision_id, old_calibration_hash, ' +
      'new_producer_id, new_generation_id, new_fence, new_purpose, new_config_revision_id, new_config_hash, new_calibration_revision_id, new_calibration_hash' +
      ') VALUES (?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(
      cancelOpId, 'added', 'terra', 'series-00000000-0000-4000-8000-000000000060',
      null, null, null, null, null, null, null, null,
      committedProducer, gen.generation_id, gen.fence, gen.purpose, rev.config_revision_id, cfg.payload_hash, rev.calibration_revision_id, cal.payload_hash
    );
  });
  runTx();
  dlaDb.pragma('defer_foreign_keys = OFF');
}

function tamperUnknownReservationTerrarium(dlaDb, seriesId) {
  dlaDb.prepare(
    'INSERT INTO sensor_logical_name_reservations (terrarium_id, name, series_id, reserved_at_ms) VALUES (?, ?, ?, ?)'
  ).run('terra-alien', 'Alien Name', seriesId, Date.now());
}

function tamperGapEventWithoutRow(dlaDb) {
  const dummyPayload = {
    version: 'sensor-event-payload-v1',
    event_type: 'gap_marker',
    producer_id: 'producer-a',
    generation_id: 'generation-a',
    sequence: 4,
    terrarium_id: 'terra',
    label: 'temp',
    config_revision_id: 'config-a',
    calibration_revision_id: 'calibration-a',
    observed_at_utc: '2026-10-01T12:00:00.000Z',
    original_timestamp: '2026-10-01T12:00:00.000Z',
    source_timezone: 'UTC',
    raw_value: null,
    raw_unit: null,
    calibrated_value: null,
    calibrated_unit: null,
    heater_state: null,
    heater_reason: null,
    gap_range_end: 5,
    gap_reason: 'orphan_gap'
  };
  const dummyHash = hashSensorPayload(dummyPayload);

  const maxRowid = Number(dlaDb.prepare('SELECT MAX(event_rowid) as m FROM sensor_events').get().m || 0) + 1;

  dlaDb.prepare(
    'INSERT INTO sensor_events (' +
    'event_rowid, producer_id, generation_id, sequence, payload_hash, event_type, ' +
    'terrarium_id, label, config_revision_id, calibration_revision_id, ' +
    'observed_at_utc, original_timestamp, source_timezone, received_at_utc, ' +
    'raw_value, raw_unit, calibrated_value, calibrated_unit, heater_state, heater_reason' +
    ') VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).run(
    maxRowid, 'producer-a', 'generation-a', 4, dummyHash, 'gap_marker',
    'terra', 'temp', 'config-a', 'calibration-a',
    '2026-10-01T12:00:00.000Z', '2026-10-01T12:00:00.000Z', 'UTC', '2026-10-01T12:00:01.000Z',
    null, null, null, null, null, null
  );
}

module.exports = {
  checkFullMembershipFixture,
  checkSharedLogicalStateFixture,
  rehashMembership,
  checkLogicalReplayFixture,
  checkStateBindingFixture,
  addCancelledResidue,
  checkGuardFailureFixture,
  checkRetiredTailFixture,
  copyV10ToDla,
  createPositiveClosureFixture,
  tamperOldFenceMismatch,
  tamperReceiptNullAcknowledgedAt,
  tamperWrongNameTip,
  tamperUpdatedRequestMissingEvent,
  tamperNonCanonicalIntentCorrectHash,
  tamperMixedCancelledCommittedOmittedMembership,
  tamperUnknownReservationTerrarium,
  tamperGapEventWithoutRow
};

function checkGuardFailureFixture() {
  const db = new Database(':memory:');
  const {
    checkDdlPk,
    checkDdlCheck,
    checkOperationInsertGuard,
    checkCommittedOperationPrerequisites,
    checkArtifactValidateGuard,
    checkNodeMapCommitGuard,
    checkPurposeRequestsInsertGuard,
    checkPurposeEventsInsertGuard
  } = require('../../lib/sensor-authority-dla/validation-guards-registry');

  // 1. checkDdlPk
  db.exec('CREATE TABLE test_pk (id TEXT)');
  db.prepare('INSERT INTO test_pk VALUES (?)').run('dup');
  db.prepare('INSERT INTO test_pk VALUES (?)').run('dup');
  expect(() => checkDdlPk(db, 'test_pk', ['id'])).toThrow(/Duplicate primary key found/);

  // 2. checkDdlCheck
  db.exec('CREATE TABLE test_chk (val TEXT)');
  db.prepare('INSERT INTO test_chk VALUES (?)').run('bad');
  expect(() => checkDdlCheck(db, 'test_chk', "val='good'", 'chk_good')).toThrow(/CHECK constraint violation/);

  // 3. checkOperationInsertGuard
  db.exec('CREATE TABLE sensor_assignment_operations (operation_id TEXT, node_id TEXT, phase TEXT)');
  db.exec('CREATE TABLE sensor_assignment_requests (operation_id TEXT, node_id TEXT)');
  db.exec('CREATE TABLE sensor_assignment_entries (operation_id TEXT)');
  db.prepare("INSERT INTO sensor_assignment_operations VALUES ('op1', 'n1', 'requested')").run();
  expect(() => checkOperationInsertGuard(db)).toThrow(/Assignment operation missing required request/);

  // 4. checkCommittedOperationPrerequisites
  db.exec('ALTER TABLE sensor_assignment_operations ADD COLUMN desired_hash TEXT');
  db.exec('ALTER TABLE sensor_assignment_operations ADD COLUMN committed_at_ms INTEGER');
  db.exec('CREATE TABLE sensor_assignment_publications (operation_id TEXT)');
  db.exec('CREATE TABLE sensor_assignment_artifacts (operation_id TEXT)');
  db.exec('CREATE TABLE sensor_assignment_receipts (operation_id TEXT)');
  db.exec('CREATE TABLE sensor_assignment_node_maps (node_id TEXT, node_version TEXT, map_hash TEXT, updated_at_ms INTEGER)');
  db.prepare("UPDATE sensor_assignment_operations SET phase='committed', operation_id='op_comm', node_id='n1'").run();
  expect(() => checkCommittedOperationPrerequisites(db)).toThrow(/Committed assignment operation missing required transition prerequisites/);

  // 5. checkArtifactValidateGuard
  db.prepare("INSERT INTO sensor_assignment_artifacts VALUES ('op_comm')").run();
  db.prepare("UPDATE sensor_assignment_operations SET phase='cancelled'").run();
  expect(() => checkArtifactValidateGuard(db)).toThrow(/Artifact references missing or cancelled operation/);

  // 6. checkNodeMapCommitGuard
  db.prepare("INSERT INTO sensor_assignment_node_maps VALUES ('n1', 'v_uncommitted', 'different', 1)").run();
  expect(() => checkNodeMapCommitGuard(db)).toThrow(/Node map commit prerequisite not satisfied/);

  // 7. checkPurposeRequestsInsertGuard
  db.exec('CREATE TABLE sensor_logical_purpose_requests (operation_id TEXT, series_id TEXT, result TEXT)');
  db.exec('CREATE TABLE sensor_logical_series (series_id TEXT, status TEXT, purpose_version INTEGER)');
  db.prepare("INSERT INTO sensor_logical_purpose_requests VALUES ('op_p', 's_staged', 'updated')").run();
  db.prepare("INSERT INTO sensor_logical_series VALUES ('s_staged', 'staged', 1)").run();
  expect(() => checkPurposeRequestsInsertGuard(db)).toThrow(/Purpose request references missing or staged series/);

  // 8. checkPurposeEventsInsertGuard
  db.exec('CREATE TABLE sensor_logical_purpose_events (event_id TEXT, operation_id TEXT, series_id TEXT)');
  db.prepare("INSERT INTO sensor_logical_purpose_events VALUES ('e1', 'op_no_req', 's1')").run();
  expect(() => checkPurposeEventsInsertGuard(db)).toThrow(/Purpose event missing matching updated purpose request/);

  db.close();
}

function checkFullMembershipFixture() {
  const { checkMembershipsResidue } = require('../../lib/sensor-authority-dla/validation-memberships');
  const fixture = createPositiveClosureFixture();
  try {
    const original = fixture.companionMemberships[0];
    for (const change of [{ recorded_label: 'different' }, { reason: 'restore' },
      { linked_at_ms: original.linked_at_ms + 1 }, { terrarium_id: 'other' }]) {
      const altered = rehashMembership({ ...original, ...change });
      expect(() => checkMembershipsResidue(fixture.dlaDb, [altered, ...fixture.companionMemberships.slice(1)]))
        .toThrow(/retained fields differ/);
    }
    const upper = { ...original, terrarium_id: original.terrarium_id.toUpperCase() };
    expect(() => checkMembershipsResidue(fixture.dlaDb, [upper])).toThrow(/must already be canonical/);
    expect(() => checkMembershipsResidue(fixture.dlaDb, fixture.companionMemberships.slice(1)))
      .toThrow(/does not match the exporter projection/);
    const residue = addCancelledResidue(fixture);
    expect(() => checkMembershipsResidue(fixture.dlaDb, fixture.companionMemberships)).not.toThrow();
    expect(() => checkMembershipsResidue(fixture.dlaDb, [...fixture.companionMemberships, rehashMembership(residue)]))
      .toThrow(/excluded by the exporter/);
    expect(fixture.dlaDb.prepare('SELECT 1 FROM sensor_logical_intents WHERE operation_id=?').get(fixture.cancelledOpId)).toBeDefined();
    expect(fixture.dlaDb.prepare('SELECT 1 FROM sensor_logical_series WHERE series_id=?').get(`series-${fixture.cancelledOpId}`)).toBeUndefined();
  } finally {
    fixture.dlaDb.close();
    fixture.v10Db.close();
  }
}

function checkSharedLogicalStateFixture() {
  const { validateV10LogicalState } = require('../../lib/sensor-authority-schema-v10');
  for (const kind of ['reservation', 'membership', 'producer']) {
    const fixture = createPositiveClosureFixture();
    try {
      // A prepare-only handle proves the wrapper does not inspect schema or pragmas.
      expect(() => validateV10LogicalState({ prepare: sql => fixture.dlaDb.prepare(sql) },
        message => { throw new Error(message); })).not.toThrow();
      if (kind === 'reservation') {
        fixture.dlaDb.exec('DROP TRIGGER sensor_logical_name_reservations_append_only_delete');
        fixture.dlaDb.prepare('DELETE FROM sensor_logical_name_reservations WHERE series_id=? AND name=?')
          .run(fixture.seriesId, 'Ambient Temperature');
      } else if (kind === 'membership') {
        fixture.dlaDb.exec('DROP TRIGGER sensor_logical_memberships_append_only_update');
        fixture.dlaDb.prepare("UPDATE sensor_logical_memberships SET recorded_label='wrong-scope' WHERE producer_id='producer-a'").run();
        fixture.companionMemberships = fixture.companionMemberships.map(m =>
          m.producer_id === 'producer-a' ? rehashMembership({ ...m, recorded_label: 'wrong-scope' }) : m);
      } else {
        fixture.dlaDb.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)')
          .run('nonexempt-producer', 'node-a', 'terra', 'temp', 100);
      }
      expect(() => validateDlaClosure(fixture.dlaDb, fixture)).toThrow(expect.objectContaining({
        code: 'DLA_VALIDATION_FAILED', check: 'logical_state', message: 'DLA closure validation failed'
      }));
      try { validateDlaClosure(fixture.dlaDb, fixture); } catch (error) {
        expect(JSON.stringify(error)).not.toContain(fixture.seriesId);
        expect(error.message).not.toContain('nonexempt-producer');
      }
    } finally {
      fixture.dlaDb.close();
      fixture.v10Db.close();
    }
  }
}

function rehashMembership({ entry_sha256: _hash, ...payload }) {
  return { ...payload, entry_sha256: sha256(canonicalBytes(payload)) };
}

function checkLogicalReplayFixture() {
  const { checkLogicalReplay } = require('../../lib/sensor-authority-dla/validation-guard-logical');
  const cases = [
    ['sensor_logical_series', "UPDATE sensor_logical_series SET name='wrong tip' WHERE name_version=2"],
    ['sensor_logical_rename_requests', "DELETE FROM sensor_logical_rename_requests WHERE result='renamed'"],
    ['sensor_logical_rename_requests', "UPDATE sensor_logical_rename_requests SET name='wrong base' WHERE result='no_change'"],
    ['sensor_logical_rename_requests', "UPDATE sensor_logical_rename_requests SET request_sha256=replace(request_sha256,'a','b') WHERE result='no_change'"],
    ['sensor_logical_purpose_requests', "UPDATE sensor_logical_purpose_requests SET purpose='wrong base' WHERE result='no_change'"],
    ['sensor_logical_purpose_requests', "UPDATE sensor_logical_purpose_requests SET operation_id='invalid' WHERE result='no_change'"],
    ['sensor_logical_purpose_requests', "UPDATE sensor_logical_purpose_requests SET request_blob=x'7b7d' WHERE result='no_change'"],
    ['sensor_logical_purpose_requests', "UPDATE sensor_logical_purpose_requests SET request_sha256=replace(request_sha256,'a','b') WHERE result='no_change'"]
  ];
  for (const [table, sql] of cases) {
    const fixture = createPositiveClosureFixture();
    try {
      fixture.dlaDb.exec(`DROP TRIGGER ${table}_append_only_update; DROP TRIGGER ${table}_append_only_delete`);
      fixture.dlaDb.exec(sql);
      expect(() => checkLogicalReplay(fixture.dlaDb)).toThrow(expect.objectContaining({ check: 'logical_replay' }));
    } finally {
      fixture.dlaDb.close();
      fixture.v10Db.close();
    }
  }
  const duplicate = createPositiveClosureFixture();
  try {
    duplicate.dlaDb.exec(`INSERT INTO sensor_logical_name_events
      SELECT 'duplicate', operation_id, series_id, prior_name, new_name, prior_version,
        new_version, request_sha256, created_at_ms, entry_sha256 FROM sensor_logical_name_events LIMIT 1`);
    expect(() => checkLogicalReplay(duplicate.dlaDb)).toThrow(expect.objectContaining({ table: 'sensor_logical_name_events' }));
  } finally {
    duplicate.dlaDb.close();
    duplicate.v10Db.close();
  }
}

function checkStateBindingFixture() {
  const { V8_V10_GUARDS_REGISTRY, auditGuardsRegistry, checkNodeMapCommitGuard } =
    require('../../lib/sensor-authority-dla/validation-guards-registry');
  const fixture = createPositiveClosureFixture();
  try {
    const sql = [];
    auditGuardsRegistry({ prepare: text => { sql.push(text); return fixture.dlaDb.prepare(text); } });
    for (const entry of Object.values(V8_V10_GUARDS_REGISTRY)) {
      expect(entry.checkName).toEqual(expect.any(String));
      if (entry.status === 'final_state_sql') expect(entry.checkFn).toEqual(expect.any(Function));
      else expect(entry.reason).toEqual(expect.any(String));
    }
    expect(sql.some(text => text.includes('g.fence=e.old_fence'))).toBe(true);
    expect(sql.some(text => text.includes('LAG(to_phase)'))).toBe(true);
    fixture.dlaDb.exec('DROP TRIGGER sensor_assignment_entries_append_only_update');
    fixture.dlaDb.prepare("UPDATE sensor_assignment_entries SET new_fence=new_fence+1 WHERE operation_id=? AND kind='added'")
      .run(fixture.committedOpId);
    expect(() => auditGuardsRegistry(fixture.dlaDb)).toThrow(expect.objectContaining({ check: 'assignment_pointer_bindings' }));
    fixture.dlaDb.prepare("UPDATE sensor_assignment_entries SET new_fence=new_fence-1 WHERE operation_id=? AND kind='added'")
      .run(fixture.committedOpId);
    fixture.dlaDb.exec('DROP TRIGGER sensor_assignment_state_events_append_only_update');
    fixture.dlaDb.prepare('UPDATE sensor_assignment_state_events SET occurred_at_ms=occurred_at_ms+1 WHERE ordinal=1').run();
    expect(() => auditGuardsRegistry(fixture.dlaDb)).toThrow(expect.objectContaining({ check: 'assignment_state_projection' }));
  } finally {
    fixture.dlaDb.close();
    fixture.v10Db.close();
  }
  const seeded = createRealV10Database();
  try {
    const domain = createSensorAssignmentDomain({ database: seeded });
    const op = domain.assign({ operation_id: '00000000-0000-4000-8000-000000000080', node_id: 'node-a',
      base_version: domain.getNodeMap('node-a').node_version,
      destination: { channel: 1, terrarium: 'terra', name: 'Cancelled probe', purpose: 'Ambient' } });
    domain.cancel(op.operation_id);
    expect(() => checkNodeMapCommitGuard(seeded)).not.toThrow();
  } finally {
    seeded.close();
  }
}

function checkRetiredTailFixture() {
  const fixture = createPositiveClosureFixture();
  expect(validateDlaClosure(fixture.dlaDb, {
    knownTerrariums: fixture.knownTerrariums,
    companionMemberships: fixture.companionMemberships
  })).toBe(true);

  const before = fixture.v10Db.prepare('SELECT * FROM sensor_assignment_closing_watermarks').get();
  expect(before).toMatchObject({ server_max_sequence: 5, final_sequence: 10 });
  expect(ingestAuthorizedRetiredTail(fixture.v10Db, fixture.assignDomain, { startSeq: 6, endSeq: 10 }))
    .toMatchObject({ acknowledged: true, committedThroughSequence: 10 });
  expect(fixture.v10Db.prepare('SELECT * FROM sensor_assignment_closing_watermarks').get()).toEqual(before);
  expect(() => ingestAuthorizedRetiredTail(fixture.v10Db, fixture.assignDomain, { startSeq: 11, endSeq: 11 }))
    .toThrow(expect.objectContaining({ code: 'SENSOR_ASSIGNMENT_CLOSING_WATERMARK_EXCEEDED' }));
  require('../../lib/sensor-authority-schema-v10').validateV10(fixture.v10Db);

  const dlaTailDb = new Database(':memory:');
  dlaTailDb.pragma('foreign_keys = ON');
  createDlaSchema(dlaTailDb);
  copyV10ToDla(fixture.v10Db, dlaTailDb);

  expect(validateDlaClosure(dlaTailDb, {
    knownTerrariums: fixture.knownTerrariums,
    companionMemberships: fixture.companionMemberships
  })).toBe(true);

  dlaTailDb.exec('DROP TRIGGER IF EXISTS sensor_events_append_only_update');
  const { hashSensorPayload } = require('../../lib/sensor-authority-canonical');
  const pExceed = {
    producer_id: 'producer-a', generation_id: 'generation-a', sequence: 11, event_type: 'reading',
    terrarium_id: 'terra', label: 'temp', config_revision_id: 'config-a', calibration_revision_id: 'calibration-a',
    observed_at_utc: '2026-10-01T12:05:00.000Z', original_timestamp: '2026-10-01T12:05:00.000Z', source_timezone: 'UTC',
    raw_value: 30.0, raw_unit: 'C', calibrated_value: 30.0, calibrated_unit: 'C'
  };
  const maxRowid = Number(dlaTailDb.prepare('SELECT MAX(event_rowid) as m FROM sensor_events').get().m || 0) + 1;
  dlaTailDb.prepare('INSERT INTO sensor_events (event_rowid, producer_id, generation_id, sequence, payload_hash, event_type, terrarium_id, label, config_revision_id, calibration_revision_id, observed_at_utc, original_timestamp, source_timezone, received_at_utc, raw_value, raw_unit, calibrated_value, calibrated_unit, heater_state, heater_reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    maxRowid, 'producer-a', 'generation-a', 11, hashSensorPayload(pExceed), 'reading', 'terra', 'temp', 'config-a', 'calibration-a',
    '2026-10-01T12:05:00.000Z', '2026-10-01T12:05:00.000Z', 'UTC', '2026-10-01T12:05:01.000Z', 30.0, 'C', 30.0, 'C', null, null
  );

  expect(() => validateDlaClosure(dlaTailDb, {
    knownTerrariums: fixture.knownTerrariums,
    companionMemberships: fixture.companionMemberships
  })).toThrow(/Present telemetry coverage exceeds watermark final_sequence seal/);

  fixture.dlaDb.close();
  fixture.v10Db.close();
  dlaTailDb.close();
}

function addCancelledResidue(fixture) {
  const { v10Db, assignDomain, seriesId } = fixture;
  const operationId = '00000000-0000-4000-8000-000000000070';
  assignDomain.moveDestination({ operation_id: operationId, node_id: 'node-a',
    base_version: assignDomain.getNodeMap('node-a').node_version,
    series_id: seriesId, terrarium: 'terra', channel: 1 });
  const membership = v10Db.prepare(`SELECT m.* FROM sensor_logical_memberships m
    JOIN sensor_assignment_entries e ON e.new_producer_id=m.producer_id
    WHERE e.operation_id=? AND e.kind='added'`).get(operationId);
  assignDomain.cancel(operationId);
  // The raw residue is the exact membership created by the domain, not a
  // fabricated producer or a membership attached to an unrelated series.
  v10Db.prepare('INSERT INTO sensor_logical_memberships VALUES (?,?,?,?,?,?)').run(
    membership.series_id, membership.producer_id, membership.terrarium_id,
    membership.recorded_label, membership.reason, membership.linked_at_ms);
  validateV10(v10Db);
  const companion = createSensorLogicalSeriesV2Domain({ database: v10Db }).exportLogicalSeriesMetadataV2();
  expect(companion.memberships.some(m => m.producer_id === membership.producer_id)).toBe(false);
  fixture.dlaDb.close();
  fixture.dlaDb = new Database(':memory:');
  createDlaSchema(fixture.dlaDb);
  copyV10ToDla(v10Db, fixture.dlaDb);
  fixture.companionMemberships = companion.memberships;
  return membership;
}
