'use strict';

const { validateV10, V10_OBJECTS, canonicalPurposeRequest } = require('../lib/sensor-authority-schema-v10');
const { parseBoundedCompanionDocumentV10, importOperationId, importConfirmationCodeV2, canonicalBytes, sha256, canonicalCompanionArchiveV2 } = require('../lib/sensor-logical-series-v2-canonical');
const { createSensorLogicalSeriesV2Domain } = require('../lib/sensor-logical-series-v2-domain');
const { createSensorLogicalPurposeDomain } = require('../lib/sensor-logical-purpose-domain');
const {
  createV10Db,
  buildV2Document,
  heldCoordinator,
  entry,
  opUuid
} = require('./helpers/sensor-logical-v2-domain-fixture');

const SID = 'series-99999999-9999-4999-8999-999999999999';
const SID2 = 'series-88888888-8888-4888-8888-888888888888';

function applyArgs(doc) {
  return {
    document: doc.value,
    document_sha256: doc.sha256,
    confirmation_code: importConfirmationCodeV2(doc.sha256)
  };
}

// Canonicalize a raw V2 payload (no document_sha256) via the canonical module.
function canonicalize(payload) {
  const docSha = sha256(canonicalBytes(payload));
  return canonicalCompanionArchiveV2({ ...payload, document_sha256: docSha });
}

describe('Sensor Logical Series V2 Domain — conflicts, replay, rollback, and invariants', () => {
  test('series definition conflict and producer/membership conflicts reject the transaction', () => {
    const db = createV10Db();
    const domain = createSensorLogicalSeriesV2Domain({ database: db, now: () => 5000 });

    const seeded = db.prepare('SELECT * FROM sensor_logical_series LIMIT 1').get();

    // Series definition conflict: same series_id, different created_at_ms.
    const defConflict = buildV2Document({
      seriesSpecs: [{
        series_id: seeded.series_id, terrarium_id: seeded.terrarium_id, recorded_label: seeded.recorded_label,
        created_at_ms: seeded.created_at_ms + 5, status: seeded.status, names: [seeded.name], purposes: [seeded.purpose]
      }]
    });
    heldCoordinator(db, defConflict.value, 2);
    expect(() => domain.applyLogicalSeriesMetadataV10(applyArgs(defConflict), () => true)).toThrow(
      expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_CONFLICT', status: 409 })
    );

    // Producer scope conflict: import a membership whose producer scope disagrees with local.
    const producerConflict = buildV2Document({
      seriesSpecs: [{
        series_id: SID, terrarium_id: 'terra', recorded_label: 'co2', created_at_ms: 100, status: 'active', names: ['co2'], purposes: ['co2']
      }],
      memberships: [{ series_id: SID, producer_id: 'producer-a', terrarium_id: 'terra', recorded_label: 'co2', reason: 'restore', linked_at_ms: 100 }]
    });
    heldCoordinator(db, producerConflict.value, 2);
    expect(() => domain.applyLogicalSeriesMetadataV10(applyArgs(producerConflict), () => true)).toThrow(
      expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_CONFLICT', status: 409 })
    );

    // Membership conflict: import a membership for an existing producer with different scope.
    const membershipConflict = buildV2Document({
      seriesSpecs: [{
        series_id: SID, terrarium_id: 'terra', recorded_label: 'co2', created_at_ms: 100, status: 'active', names: ['co2'], purposes: ['co2']
      }],
      memberships: [{ series_id: SID, producer_id: 'producer-a', terrarium_id: 'terra', recorded_label: 'co2', reason: 'restore', linked_at_ms: 999 }]
    });
    heldCoordinator(db, membershipConflict.value, 2);
    expect(() => domain.applyLogicalSeriesMetadataV10(applyArgs(membershipConflict), () => true)).toThrow(
      expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_CONFLICT', status: 409 })
    );
    db.close();
  });

  test('name event chain extension and tip conflicts', () => {
    const db = createV10Db();
    const domain = createSensorLogicalSeriesV2Domain({ database: db, now: () => 5000 });

    // Seed a series with one name event (name_version 2).
    const base = buildV2Document({
      seriesSpecs: [{
        series_id: SID, terrarium_id: 'terra', recorded_label: 'co2', created_at_ms: 100, status: 'active',
        names: ['co2', 'CO2 Sensor'], purposes: ['co2']
      }]
    });
    heldCoordinator(db, base.value, 2);
    domain.applyLogicalSeriesMetadataV10(applyArgs(base), () => true);

    // Extension is internally canonical, but does not link to the drifted local tip.
    const ne2 = entry({
      event_id: opUuid('ext-event'),
      operation_id: opUuid('ext-op'),
      series_id: SID,
      prior_name: 'CO2 Sensor', new_name: 'Final', prior_version: 2, new_version: 3,
      request_sha256: sha256(canonicalBytes({ operation_id: opUuid('ext-op'), series_id: SID, base_name_version: 2, name: 'Final' })),
      created_at_ms: 300
    });
    const notLink = canonicalize({
      format: 'gaia-sensor-logical-series', version: 2, generated_at: new Date(1700000001000).toISOString(), source_schema: 10,
      series: [entry({ series_id: SID, terrarium_id: 'terra', recorded_label: 'co2', name: 'Final', purpose: 'co2', name_version: 3, purpose_version: 1, status: 'active', created_at_ms: 100 })],
      name_events: [...base.value.name_events, ne2].sort((a, b) => a.new_version - b.new_version),
      rename_requests: [...base.value.rename_requests, entry({ operation_id: opUuid('ext-op'), series_id: SID, request_sha256: ne2.request_sha256, result: 'renamed', name: 'Final', name_version: 3, created_at_ms: 300 })].sort((a, b) => a.operation_id.localeCompare(b.operation_id)),
      purpose_events: [], purpose_requests: [],
      name_reservations: [
        entry({ terrarium_id: 'terra', name: 'co2', series_id: SID, reserved_at_ms: 100 }),
        entry({ terrarium_id: 'terra', name: 'CO2 Sensor', series_id: SID, reserved_at_ms: 100 }),
        entry({ terrarium_id: 'terra', name: 'Final', series_id: SID, reserved_at_ms: 100 })
      ].sort((a, b) => Buffer.compare(Buffer.from(a.name), Buffer.from(b.name))),
      memberships: []
    });
    db.prepare("UPDATE sensor_logical_series SET name='Local drift' WHERE series_id=?").run(SID);
    heldCoordinator(db, notLink.value, 2);
    expect(() => domain.applyLogicalSeriesMetadataV10(applyArgs(notLink), () => true)).toThrow(
      expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_CONFLICT', status: 409 })
    );
    db.prepare("UPDATE sensor_logical_series SET name='CO2 Sensor' WHERE series_id=?").run(SID);

    // Exact-length chain with wrong tip name.
    const wrongTip = buildV2Document({
      seriesSpecs: [{
        series_id: SID, terrarium_id: 'terra', recorded_label: 'co2', created_at_ms: 100, status: 'active',
        names: ['co2', 'Wrong Tip'], purposes: ['co2']
      }]
    });
    heldCoordinator(db, wrongTip.value, 2);
    expect(() => domain.applyLogicalSeriesMetadataV10(applyArgs(wrongTip), () => true)).toThrow(
      expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_CONFLICT', status: 409 })
    );
    db.close();
  });

  test('shorter name prefix with mismatched tip conflicts', () => {
    const db = createV10Db();
    const domain = createSensorLogicalSeriesV2Domain({ database: db, now: () => 5000 });

    // Seed a series with two name events (name_version 3).
    const base = buildV2Document({
      seriesSpecs: [{
        series_id: SID, terrarium_id: 'terra', recorded_label: 'co2', created_at_ms: 100, status: 'active',
        names: ['co2', 'CO2 Sensor', 'Final Name'], purposes: ['co2']
      }]
    });
    heldCoordinator(db, base.value, 2);
    domain.applyLogicalSeriesMetadataV10(applyArgs(base), () => true);

    // Shorter prefix (1 name event) with wrong tip.
    const shorterWrongTip = buildV2Document({
      seriesSpecs: [{
        series_id: SID, terrarium_id: 'terra', recorded_label: 'co2', created_at_ms: 100, status: 'active',
        names: ['co2', 'Wrong Shorter Tip'], purposes: ['co2']
      }]
    });
    heldCoordinator(db, shorterWrongTip.value, 2);
    expect(() => domain.applyLogicalSeriesMetadataV10(applyArgs(shorterWrongTip), () => true)).toThrow(
      expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_CONFLICT', status: 409 })
    );
    db.close();
  });

  test('purpose event chain divergence, extension not linking, and tip conflicts', () => {
    const db = createV10Db();
    const domain = createSensorLogicalSeriesV2Domain({ database: db, now: () => 5000 });

    const base = buildV2Document({
      seriesSpecs: [{
        series_id: SID, terrarium_id: 'terra', recorded_label: 'co2', created_at_ms: 100, status: 'active',
        names: ['co2'], purposes: ['co2', 'Basking Area']
      }]
    });
    heldCoordinator(db, base.value, 2);
    domain.applyLogicalSeriesMetadataV10(applyArgs(base), () => true);

    // Purpose divergence: same event count, different purpose value.
    const divergent = buildV2Document({
      seriesSpecs: [{
        series_id: SID, terrarium_id: 'terra', recorded_label: 'co2', created_at_ms: 100, status: 'active',
        names: ['co2'], purposes: ['co2', 'Different Purpose']
      }]
    });
    heldCoordinator(db, divergent.value, 2);
    expect(() => domain.applyLogicalSeriesMetadataV10(applyArgs(divergent), () => true)).toThrow(
      expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_CONFLICT', status: 409 })
    );

    // Purpose exact-length but wrong tip (can't happen with valid chain, so exact mismatch via tip).
    const exactWrongTip = buildV2Document({
      generatedAt: 1700000001000,
      seriesSpecs: [{
        series_id: SID, terrarium_id: 'terra', recorded_label: 'co2', created_at_ms: 100, status: 'active',
        names: ['co2'], purposes: ['co2', 'Basking Area', 'Wrong Third']
      }]
    });
    heldCoordinator(db, exactWrongTip.value, 2);
    domain.applyLogicalSeriesMetadataV10(applyArgs(exactWrongTip), () => true);

    // Shorter purpose prefix with wrong tip.
    const shorterWrongPurpose = buildV2Document({
      generatedAt: 1700000002000,
      seriesSpecs: [{
        series_id: SID, terrarium_id: 'terra', recorded_label: 'co2', created_at_ms: 100, status: 'active',
        names: ['co2'], purposes: ['co2', 'Wrong Shorter']
      }]
    });
    heldCoordinator(db, shorterWrongPurpose.value, 2);
    expect(() => domain.applyLogicalSeriesMetadataV10(applyArgs(shorterWrongPurpose), () => true)).toThrow(
      expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_CONFLICT', status: 409 })
    );
    db.close();
  });

  test('name/purpose event and request collisions with different content conflict', () => {
    const db = createV10Db();
    const domain = createSensorLogicalSeriesV2Domain({ database: db, now: () => 5000 });

    const base = buildV2Document({
      seriesSpecs: [{
        series_id: SID, terrarium_id: 'terra', recorded_label: 'co2', created_at_ms: 100, status: 'active',
        names: ['co2', 'CO2 Sensor'], purposes: ['co2', 'Basking Area']
      }]
    });
    heldCoordinator(db, base.value, 2);
    domain.applyLogicalSeriesMetadataV10(applyArgs(base), () => true);

    const existingNameOp = base.value.name_events[0].operation_id;
    const existingPurposeEventId = base.value.purpose_events[0].event_id;
    const existingPurposeReqOp = base.value.purpose_requests[0].operation_id;

    // Rename request collision: reuse existing rename request operation_id with different content.
    const renameCollision = canonicalize({
      format: 'gaia-sensor-logical-series', version: 2, generated_at: new Date(1700000001000).toISOString(), source_schema: 10,
      series: [entry({ series_id: SID2, terrarium_id: 'terra', recorded_label: 'humidity', name: 'humidity', purpose: 'humidity', name_version: 1, purpose_version: 1, status: 'active', created_at_ms: 200 })],
      name_events: [],
      rename_requests: [entry({ operation_id: existingNameOp, series_id: SID2, request_sha256: 'c'.repeat(64), result: 'no_change', name: 'humidity', name_version: 1, created_at_ms: 200 })],
      purpose_events: [], purpose_requests: [],
      name_reservations: [entry({ terrarium_id: 'terra', name: 'humidity', series_id: SID2, reserved_at_ms: 200 })],
      memberships: []
    });
    heldCoordinator(db, renameCollision.value, 2);
    expect(() => domain.applyLogicalSeriesMetadataV10(applyArgs(renameCollision), () => true)).toThrow(
      expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_CONFLICT', status: 409 })
    );

    // Purpose event collision: reuse existing purpose event_id with different content.
    const purposeEventOp = opUuid('pev-collision');
    const purposeEventRequest = canonicalPurposeRequest({
      contract_version: 'sensor-logical-purpose-update-v1', operation_id: purposeEventOp,
      series_id: SID2, base_purpose_version: 1, purpose: 'Ambient'
    });
    const purposeEventCollision = canonicalize({
      format: 'gaia-sensor-logical-series', version: 2, generated_at: new Date(1700000002000).toISOString(), source_schema: 10,
      series: [entry({ series_id: SID2, terrarium_id: 'terra', recorded_label: 'humidity', name: 'humidity', purpose: 'Ambient', name_version: 1, purpose_version: 2, status: 'active', created_at_ms: 200 })],
      name_events: [],
      rename_requests: [],
      purpose_events: [entry({ event_id: existingPurposeEventId, operation_id: purposeEventOp, series_id: SID2, prior_purpose: 'humidity', new_purpose: 'Ambient', prior_version: 1, new_version: 2, request_sha256: purposeEventRequest.sha256, created_at_ms: 300 })],
      purpose_requests: [entry({ operation_id: purposeEventOp, series_id: SID2, base_purpose_version: 1, purpose: 'Ambient', request_sha256: purposeEventRequest.sha256, result: 'updated', purpose_version: 2, created_at_ms: 300 })],
      name_reservations: [entry({ terrarium_id: 'terra', name: 'humidity', series_id: SID2, reserved_at_ms: 200 })],
      memberships: []
    });
    heldCoordinator(db, purposeEventCollision.value, 2);
    expect(() => domain.applyLogicalSeriesMetadataV10(applyArgs(purposeEventCollision), () => true)).toThrow(
      expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_CONFLICT', status: 409 })
    );

    // Purpose request collision: reuse existing purpose request operation_id with different content.
    const purposeNoChangeRequest = canonicalPurposeRequest({
      contract_version: 'sensor-logical-purpose-update-v1', operation_id: existingPurposeReqOp,
      series_id: SID2, base_purpose_version: 1, purpose: 'humidity'
    });
    const purposeReqCollision = canonicalize({
      format: 'gaia-sensor-logical-series', version: 2, generated_at: new Date(1700000003000).toISOString(), source_schema: 10,
      series: [entry({ series_id: SID2, terrarium_id: 'terra', recorded_label: 'humidity', name: 'humidity', purpose: 'humidity', name_version: 1, purpose_version: 1, status: 'active', created_at_ms: 200 })],
      name_events: [], rename_requests: [], purpose_events: [],
      purpose_requests: [entry({ operation_id: existingPurposeReqOp, series_id: SID2, base_purpose_version: 1, purpose: 'humidity', request_sha256: purposeNoChangeRequest.sha256, result: 'no_change', purpose_version: 1, created_at_ms: 200 })],
      name_reservations: [entry({ terrarium_id: 'terra', name: 'humidity', series_id: SID2, reserved_at_ms: 200 })],
      memberships: []
    });
    heldCoordinator(db, purposeReqCollision.value, 2);
    expect(() => domain.applyLogicalSeriesMetadataV10(applyArgs(purposeReqCollision), () => true)).toThrow(
      expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_CONFLICT', status: 409 })
    );
    db.close();
  });

  test('replay returns stored original counts and validates V10 after success', () => {
    const db = createV10Db();
    const domain = createSensorLogicalSeriesV2Domain({ database: db, now: () => 5000 });

    const doc = buildV2Document({
      seriesSpecs: [{
        series_id: SID, terrarium_id: 'terra', recorded_label: 'co2', created_at_ms: 100, status: 'active',
        names: ['co2', 'CO2 Sensor'], purposes: ['co2', 'Basking Area']
      }]
    });
    heldCoordinator(db, doc.value, 2);
    const first = domain.applyLogicalSeriesMetadataV10(applyArgs(doc), () => true);
    expect(first.replayed).toBe(false);

    // Replay returns the original counts even though a second application would add nothing.
    const replay = domain.applyLogicalSeriesMetadataV10(applyArgs(doc), () => true);
    expect(replay.replayed).toBe(true);
    expect(replay.result).toBe('applied');
    expect(replay.series_added).toBe(1);
    expect(replay.name_events_added).toBe(1);
    expect(replay.purpose_events_added).toBe(1);
    validateV10(db);
    db.close();
  });

  test('atomically restores historically canonical whitespace-only Purpose request and event bytes', () => {
    const db = createV10Db();
    const domain = createSensorLogicalSeriesV2Domain({ database: db, now: () => 5000 });
    const doc = buildV2Document({
      seriesSpecs: [{
        series_id: SID,
        terrarium_id: 'terra',
        recorded_label: 'co2',
        created_at_ms: 100,
        status: 'detached',
        names: ['CO2'],
        purposes: ['Initial purpose', '\u00A0']
      }]
    });
    heldCoordinator(db, doc.value, 2);

    const result = domain.applyLogicalSeriesMetadataV10(applyArgs(doc), () => true);

    expect(result).toMatchObject({ purpose_events_added: 1, purpose_requests_added: 1 });
    const request = db.prepare('SELECT purpose, request_blob, request_sha256 FROM sensor_logical_purpose_requests').get();
    expect(request.purpose).toBe('\u00A0');
    expect(sha256(request.request_blob)).toBe(request.request_sha256);
    expect(() => validateV10(db)).not.toThrow();
    db.close();
  });

  test('corrupt stored proof blocks with 503 and mismatched proof conflicts with 409', () => {
    const db = createV10Db();
    const domain = createSensorLogicalSeriesV2Domain({ database: db, now: () => 5000 });

    const doc = buildV2Document({
      seriesSpecs: [{ series_id: SID, terrarium_id: 'terra', recorded_label: 'co2', created_at_ms: 100, status: 'active', names: ['co2'], purposes: ['co2'] }]
    });
    heldCoordinator(db, doc.value, 2);
    domain.applyLogicalSeriesMetadataV10(applyArgs(doc), () => true);

    // Corrupt the stored proof blob while preserving its operation identity.
    db.exec('DROP TRIGGER sensor_logical_import_applications_no_update');
    const corruptBlob = Buffer.from('{}');
    db.prepare('UPDATE sensor_logical_import_applications SET result_blob=?, result_hash=?').run(corruptBlob, sha256(corruptBlob));
    db.exec(V10_OBJECTS.sensor_logical_import_applications_no_update);
    heldCoordinator(db, doc.value, 2);
    expect(() => domain.applyLogicalSeriesMetadataV10(applyArgs(doc), () => true)).toThrow(
      expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_RECOVERY_BLOCKED', status: 503 })
    );
    db.close();

    const db2 = createV10Db();
    const domain2 = createSensorLogicalSeriesV2Domain({ database: db2, now: () => 5000 });
    const doc2 = buildV2Document({
      seriesSpecs: [{ series_id: SID, terrarium_id: 'terra', recorded_label: 'co2', created_at_ms: 100, status: 'active', names: ['co2'], purposes: ['co2'] }]
    });
    heldCoordinator(db2, doc2.value, 2);

    // Manually insert a corrupt proof: correct document_sha256, wrong operation_id.
    const opId = importOperationId(doc2.sha256);
    db2.prepare('INSERT INTO sensor_logical_import_applications (document_sha256, operation_id, archive_version, result_blob, result_hash, applied_at_ms) VALUES (?,?,?,?,?,?)').run(
      doc2.sha256, '00000000-0000-4000-8000-000000000000', 2, Buffer.from('{}'), '0'.repeat(64), 1
    );
    expect(() => domain2.applyLogicalSeriesMetadataV10(applyArgs(doc2), () => true)).toThrow(
      expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_OPERATION_CONFLICT', status: 409 })
    );
    db2.close();
  });

  test('status-only correction applies with zero add counts and detached memberships are counted', () => {
    const db = createV10Db();
    const domain = createSensorLogicalSeriesV2Domain({ database: db, now: () => 5000 });

    // A detached membership: producer absent.
    const doc = buildV2Document({
      seriesSpecs: [{
        series_id: SID, terrarium_id: 'terra', recorded_label: 'co2', created_at_ms: 100, status: 'detached', names: ['co2'], purposes: ['co2']
      }],
      memberships: [{ series_id: SID, producer_id: 'missing-producer', terrarium_id: 'terra', recorded_label: 'co2', reason: 'restore', linked_at_ms: 100 }]
    });
    heldCoordinator(db, doc.value, 2);
    const res = domain.applyLogicalSeriesMetadataV10(applyArgs(doc), () => true);
    expect(res.result).toBe('applied');
    expect(res.memberships_added).toBe(1);
    expect(res.detached_memberships).toBe(1);

    // Status-only correction: change producer/generation state so derived status changes.
    const seeded = db.prepare('SELECT * FROM sensor_logical_series LIMIT 1').get();
    db.prepare("UPDATE sensor_generations SET state='retired' WHERE producer_id='producer-a'").run();
    const statusDoc = buildV2Document({
      generatedAt: 1700000001000,
      seriesSpecs: [{
        series_id: seeded.series_id, terrarium_id: seeded.terrarium_id, recorded_label: seeded.recorded_label,
        created_at_ms: seeded.created_at_ms, status: 'retired', names: [seeded.name], purposes: [seeded.purpose]
      }]
    });
    heldCoordinator(db, statusDoc.value, 2);
    const statusRes = domain.applyLogicalSeriesMetadataV10(applyArgs(statusDoc), () => true);
    expect(statusRes.result).toBe('applied');
    expect(statusRes.series_added).toBe(0);
    expect(statusRes.name_events_added).toBe(0);
    validateV10(db);
    db.close();
  });

  test('rolls back the entire transaction on a pre-commit step failure', () => {
    const db = createV10Db();
    let steps = [];
    const domain = createSensorLogicalSeriesV2Domain({
      database: db,
      now: () => 5000,
      step: name => {
        steps.push(name);
        if (name === 'v2-import-before-commit') throw new Error('injected kill');
      }
    });

    const doc = buildV2Document({
      seriesSpecs: [{
        series_id: SID, terrarium_id: 'terra', recorded_label: 'co2', created_at_ms: 100, status: 'active',
        names: ['co2', 'CO2 Sensor'], purposes: ['co2', 'Basking Area']
      }]
    });
    heldCoordinator(db, doc.value, 2);
    expect(() => domain.applyLogicalSeriesMetadataV10(applyArgs(doc), () => true)).toThrow(/injected kill/);

    // Nothing committed: series, events, proof all absent.
    expect(db.prepare('SELECT COUNT(*) c FROM sensor_logical_series WHERE series_id=?').get(SID).c).toBe(0);
    expect(db.prepare('SELECT COUNT(*) c FROM sensor_logical_name_events').get().c).toBe(0);
    expect(db.prepare('SELECT COUNT(*) c FROM sensor_logical_import_applications').get().c).toBe(0);
    expect(steps).toContain('v2-import-transaction-begin');
    expect(steps).toContain('v2-import-before-proof');
    expect(steps).toContain('v2-import-before-commit');
    expect(steps).not.toContain('v2-import-after-commit');
    db.close();
  });

  test('typed-root invariance: only logical metadata and proof tables mutate', () => {
    const db = createV10Db();
    const snapshotTables = [
      'sensor_events', 'sensor_gap_markers', 'sensor_generations', 'sensor_generation_revisions',
      'sensor_config_revisions', 'sensor_calibration_revisions', 'sensor_node_credentials',
      'sensor_assignment_node_maps', 'sensor_producers', 'sensor_assignment_requests',
      'sensor_assignment_operations', 'sensor_assignment_entries', 'sensor_assignment_scope_reservations',
      'sensor_assignment_publications', 'sensor_assignment_artifacts', 'sensor_assignment_receipts',
      'sensor_assignment_state_events', 'sensor_credential_terrariums', 'sensor_credential_nonces',
      'sensor_credential_proofs', 'sensor_provisioning_acknowledgments'
    ];
    const snapshot = {};
    for (const t of snapshotTables) {
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(t)) {
        snapshot[t] = db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all();
      }
    }

    const domain = createSensorLogicalSeriesV2Domain({ database: db, now: () => 5000 });
    const doc = buildV2Document({
      seriesSpecs: [{
        series_id: SID, terrarium_id: 'terra', recorded_label: 'co2', created_at_ms: 100, status: 'active',
        names: ['co2', 'CO2 Sensor'], purposes: ['co2', 'Basking Area']
      }]
    });
    heldCoordinator(db, doc.value, 2);
    domain.applyLogicalSeriesMetadataV10(applyArgs(doc), () => true);

    for (const t of Object.keys(snapshot)) {
      expect(db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()).toEqual(snapshot[t]);
    }
    db.close();
  });

  test('error messages are generic and never leak raw terrarium/producer/path values', () => {
    const db = createV10Db();
    const domain = createSensorLogicalSeriesV2Domain({ database: db, now: () => 5000 });

    const doc = buildV2Document({
      seriesSpecs: [{
        series_id: SID, terrarium_id: 'secret-terrarium', recorded_label: 'secret-label', created_at_ms: 100, status: 'active', names: ['secret-name'], purposes: ['secret-purpose']
      }]
    });
    try {
      domain.previewLogicalSeriesMetadataV10(doc.value, () => false);
      throw new Error('should have thrown');
    } catch (err) {
      expect(err.code).toBe('SENSOR_LOGICAL_TERRARIUM_UNKNOWN');
      expect(err.message).not.toContain('secret-terrarium');
      expect(err.message).not.toContain('secret-label');
      expect(err.message).not.toContain('secret-name');
    }

    const doc2 = buildV2Document({
      seriesSpecs: [{
        series_id: SID, terrarium_id: 'terra', recorded_label: 'secret-lbl', created_at_ms: 100, status: 'active', names: ['secret-name'], purposes: ['secret-purpose']
      }]
    });
    heldCoordinator(db, doc2.value, 2);
    db.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)').run('secret-producer', 'node-a', 'terra', 'other-lbl', 100);
    try {
      domain.applyLogicalSeriesMetadataV10(applyArgs(doc2), () => true);
      throw new Error('should have thrown');
    } catch (err) {
      expect(['SENSOR_LOGICAL_IMPORT_CONFLICT', 'SENSOR_LOGICAL_NAME_CONFLICT', 'SENSOR_LOGICAL_IMPORT_INVALID']).toContain(err.code);
      expect(err.message).not.toContain('secret-name');
      expect(err.message).not.toContain('secret-purpose');
      expect(err.message).not.toContain('secret-producer');
      expect(err.message).not.toContain('secret-lbl');
    }
    db.close();
  });

  test('preview reports purpose, membership, and reservation counts', () => {
    const db = createV10Db();
    const domain = createSensorLogicalSeriesV2Domain({ database: db, now: () => 5000 });

    const doc = buildV2Document({
      seriesSpecs: [
        { series_id: SID, terrarium_id: 'terra', recorded_label: 'co2', created_at_ms: 100, status: 'detached', names: ['co2'], purposes: ['co2', 'Basking Area'] },
        { series_id: SID2, terrarium_id: 'terra', recorded_label: 'humidity', created_at_ms: 100, status: 'detached', names: ['humidity'], purposes: ['humidity'] }
      ],
      memberships: [{ series_id: SID, producer_id: 'ghost-producer', terrarium_id: 'terra', recorded_label: 'co2', reason: 'restore', linked_at_ms: 100 }]
    });

    const preview = domain.previewLogicalSeriesMetadataV10(doc.value, () => true);
    expect(preview.result).toBe('changes');
    expect(preview.series_add).toBe(2);
    expect(preview.reservations_add).toBe(2);
    expect(preview.purpose_events_add).toBe(1);
    expect(preview.purpose_requests_add).toBe(1);
    expect(preview.memberships_add).toBe(1);
    expect(preview.detached_memberships).toBe(1);
    db.close();
  });
});
