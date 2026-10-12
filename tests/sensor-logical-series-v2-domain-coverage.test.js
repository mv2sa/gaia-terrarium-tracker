'use strict';

const {
  V10_OBJECTS,
  canonicalImportApplicationResult,
  canonicalPurposeRequest
} = require('../lib/sensor-authority-schema-v10');
const {
  canonicalBytes,
  canonicalCompanionArchiveV2,
  importConfirmationCodeV2,
  sha256
} = require('../lib/sensor-logical-series-v2-canonical');
const { canonicalCompanionArchive } = require('../lib/sensor-logical-series-canonical');
const { createSensorLogicalSeriesV2Domain } = require('../lib/sensor-logical-series-v2-domain');
const {
  buildV2Document,
  createV10Db,
  entry,
  heldCoordinator,
  opUuid
} = require('./helpers/sensor-logical-v2-domain-fixture');

const SID = 'series-99999999-9999-4999-8999-999999999999';

function applyArgs(doc) {
  return {
    document: doc.value,
    document_sha256: doc.sha256,
    confirmation_code: importConfirmationCodeV2(doc.sha256)
  };
}

function withGeneratedAt(document, milliseconds) {
  const payload = {
    ...document,
    generated_at: new Date(milliseconds).toISOString()
  };
  delete payload.document_sha256;
  const documentSha256 = sha256(canonicalBytes(payload));
  return canonicalCompanionArchiveV2({ ...payload, document_sha256: documentSha256 });
}

function importedDocument(generatedAt = 1700000000000) {
  return buildV2Document({
    generatedAt,
    seriesSpecs: [{
      series_id: SID,
      terrarium_id: 'terra',
      recorded_label: 'co2',
      created_at_ms: 100,
      status: 'detached',
      names: ['co2', 'CO2 Sensor', 'CO2 Final'],
      purposes: ['co2', 'Basking Area', 'Ambient'],
      purpose_no_change: [{ seed: 'co2-no-change-v1', version: 1, purpose: 'co2' }]
    }],
    memberships: [{
      series_id: SID,
      producer_id: 'detached-producer',
      terrarium_id: 'terra',
      recorded_label: 'co2',
      reason: 'restore',
      linked_at_ms: 100
    }]
  });
}

function v1Document(series) {
  const reservationPayload = {
    terrarium_id: series.terrarium_id,
    name: series.name,
    series_id: series.series_id,
    reserved_at_ms: series.created_at_ms
  };
  const seriesPayload = {
    series_id: series.series_id,
    terrarium_id: series.terrarium_id,
    recorded_label: series.recorded_label,
    name: series.name,
    purpose: series.purpose,
    name_version: 1,
    status: series.status,
    created_at_ms: series.created_at_ms
  };
  const payload = {
    format: 'gaia-sensor-logical-series',
    version: 1,
    generated_at: new Date(1700000030000).toISOString(),
    source_schema: 9,
    series: [entry(seriesPayload)],
    name_events: [],
    rename_requests: [],
    name_reservations: [entry(reservationPayload)],
    memberships: []
  };
  const documentSha256 = sha256(canonicalBytes(payload));
  return canonicalCompanionArchive({ ...payload, document_sha256: documentSha256 });
}

function mutateProof(db, mutate) {
  db.exec('DROP TRIGGER sensor_logical_import_applications_no_update');
  mutate();
  db.exec(V10_OBJECTS.sensor_logical_import_applications_no_update);
}

describe('sensor logical series V2 domain branch closure', () => {
  test.each([
    ['noncanonical bytes', (db, proof) => {
      const value = JSON.parse(proof.result_blob.toString('utf8'));
      const bytes = Buffer.from(JSON.stringify(value, null, 2));
      db.prepare('UPDATE sensor_logical_import_applications SET result_blob=?,result_hash=?').run(bytes, sha256(bytes));
    }],
    ['wrong hash', (db) => {
      db.prepare('UPDATE sensor_logical_import_applications SET result_hash=?').run('0'.repeat(64));
    }],
    ['wrong bound timestamp', (db, proof) => {
      db.prepare('UPDATE sensor_logical_import_applications SET applied_at_ms=?').run(proof.applied_at_ms + 1);
    }]
  ])('preview and apply block a stored proof with %s', (_label, corrupt) => {
    const db = createV10Db();
    const domain = createSensorLogicalSeriesV2Domain({ database: db, now: () => 5000 });
    const doc = buildV2Document({ seriesSpecs: [] });
    heldCoordinator(db, doc.value, 2);
    domain.applyLogicalSeriesMetadataV10(applyArgs(doc), () => true);
    const proof = db.prepare('SELECT * FROM sensor_logical_import_applications').get();
    mutateProof(db, () => corrupt(db, proof));
    heldCoordinator(db, doc.value, 2);

    expect(() => domain.previewLogicalSeriesMetadataV10(doc.value, () => true)).toThrow(
      expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_RECOVERY_BLOCKED', status: 503 })
    );
    expect(() => domain.applyLogicalSeriesMetadataV10(applyArgs(doc), () => true)).toThrow(
      expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_RECOVERY_BLOCKED', status: 503 })
    );
    db.close();
  });

  test('fresh import inserts historical no-change before its update and returns the public V2 contract', () => {
    const db = createV10Db();
    const domain = createSensorLogicalSeriesV2Domain({ database: db, now: () => 5000 });
    const doc = importedDocument();
    heldCoordinator(db, doc.value, 2);
    const result = domain.applyLogicalSeriesMetadataV10(applyArgs(doc), () => true);

    expect(result.contract_version).toBe('sensor-logical-series-import-v2');
    expect(result.purpose_requests_added).toBe(3);
    expect(db.prepare("SELECT result FROM sensor_logical_purpose_requests WHERE series_id=? ORDER BY created_at_ms").all(SID))
      .toEqual([{ result: 'updated' }, { result: 'updated' }, { result: 'no_change' }]);
    const proof = db.prepare('SELECT * FROM sensor_logical_import_applications').get();
    expect(canonicalImportApplicationResult(JSON.parse(proof.result_blob.toString('utf8'))).bytes).toEqual(proof.result_blob);
    db.close();
  });

  test('new document over exact local closure skips existing rows and preserves shorter origins', () => {
    const db = createV10Db();
    const domain = createSensorLogicalSeriesV2Domain({ database: db, now: () => 5000 });
    const full = importedDocument();
    heldCoordinator(db, full.value, 2);
    domain.applyLogicalSeriesMetadataV10(applyArgs(full), () => true);

    const exported = domain.exportLogicalSeriesMetadataV2();
    const exactNewDocument = withGeneratedAt(exported, 1700000010000);
    const preview = domain.previewLogicalSeriesMetadataV10(exactNewDocument.value, () => true);
    expect(preview).toMatchObject({
      result: 'no_change', series_add: 0, name_events_add: 0, rename_requests_add: 0,
      purpose_events_add: 0, purpose_requests_add: 0, reservations_add: 0,
      memberships_add: 0, detached_memberships: 0
    });
    heldCoordinator(db, exactNewDocument.value, 2);
    const exactApply = domain.applyLogicalSeriesMetadataV10(applyArgs(exactNewDocument), () => true);
    expect(exactApply.result).toBe('no_change');

    const origin = buildV2Document({
      generatedAt: 1700000020000,
      seriesSpecs: [{
        series_id: SID, terrarium_id: 'terra', recorded_label: 'co2', created_at_ms: 100,
        status: 'detached', names: ['co2'], purposes: ['co2']
      }]
    });
    heldCoordinator(db, origin.value, 2);
    const shorter = domain.applyLogicalSeriesMetadataV10(applyArgs(origin), () => true);
    expect(shorter.result).toBe('no_change');
    expect(db.prepare('SELECT name,purpose,name_version,purpose_version FROM sensor_logical_series WHERE series_id=?').get(SID))
      .toEqual({ name: 'CO2 Final', purpose: 'Ambient', name_version: 3, purpose_version: 3 });
    db.close();
  });

  test('a new document hash skips an exact local no-change request at the current Purpose tip', () => {
    const db = createV10Db();
    const domain = createSensorLogicalSeriesV2Domain({ database: db, now: () => 5000 });
    const document = buildV2Document({
      seriesSpecs: [{
        series_id: SID, terrarium_id: 'terra', recorded_label: 'co2', created_at_ms: 100,
        status: 'detached', names: ['co2'], purposes: ['co2'],
        purpose_no_change: [{ seed: 'current-tip-no-change', version: 1, purpose: 'co2' }]
      }]
    });
    heldCoordinator(db, document.value, 2);
    expect(domain.applyLogicalSeriesMetadataV10(applyArgs(document), () => true).purpose_requests_added).toBe(1);

    const rehashed = withGeneratedAt(document.value, 1700000100000);
    heldCoordinator(db, rehashed.value, 2);
    expect(domain.applyLogicalSeriesMetadataV10(applyArgs(rehashed), () => true)).toMatchObject({
      result: 'no_change', purpose_requests_added: 0
    });
    expect(db.prepare('SELECT COUNT(*) count FROM sensor_logical_purpose_requests').get().count).toBe(1);
    db.close();
  });

  test('preview rejects a proof that collides only on the deterministic operation identity', () => {
    const db = createV10Db();
    const domain = createSensorLogicalSeriesV2Domain({ database: db, now: () => 5000 });
    const document = buildV2Document({ seriesSpecs: [] });
    const operationId = heldCoordinator(db, document.value, 2);
    const otherDocument = 'f'.repeat(64);
    const proof = canonicalImportApplicationResult({
      contract_version: 'sensor-logical-series-import-application-v1',
      operation_id: operationId,
      document_sha256: otherDocument,
      archive_version: 2,
      result: 'no_change',
      series_added: 0,
      name_events_added: 0,
      rename_requests_added: 0,
      purpose_events_added: 0,
      purpose_requests_added: 0,
      reservations_added: 0,
      memberships_added: 0,
      detached_memberships: 0,
      applied_at_ms: 100
    });
    db.prepare(`
      INSERT INTO sensor_logical_import_applications
        (document_sha256,operation_id,archive_version,result_blob,result_hash,applied_at_ms)
      VALUES (?,?,?,?,?,?)
    `).run(otherDocument, operationId, 2, proof.bytes, proof.sha256, 100);

    expect(() => domain.previewLogicalSeriesMetadataV10(document.value, () => true)).toThrow(
      expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_OPERATION_CONFLICT', status: 409 })
    );
    db.close();
  });

  test('proof replay validates the complete V10 authority before returning stored counts', () => {
    const db = createV10Db();
    const domain = createSensorLogicalSeriesV2Domain({ database: db, now: () => 5000 });
    const doc = buildV2Document({ seriesSpecs: [] });
    heldCoordinator(db, doc.value, 2);
    domain.applyLogicalSeriesMetadataV10(applyArgs(doc), () => true);
    db.exec('DROP TRIGGER sensor_logical_purpose_events_no_delete');

    expect(() => domain.applyLogicalSeriesMetadataV10(applyArgs(doc), () => true)).toThrow(
      expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_INVALID', status: 400 })
    );
    db.close();
  });

  test('preview skips staged rows and covers active, retired, and detached derived statuses', () => {
    const db = createV10Db();
    const domain = createSensorLogicalSeriesV2Domain({ database: db, now: () => 5000 });
    db.prepare("INSERT INTO sensor_logical_series(series_id,terrarium_id,recorded_label,name,purpose,name_version,status,created_at_ms,updated_at_ms,purpose_version) VALUES (?,?,?,?,?,1,'staged',1,1,1)")
      .run('series-77777777-7777-4777-8777-777777777777', 'terra', 'pending', 'Pending', 'Pending');
    db.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)').run('retired-producer', 'node-a', 'terra', 'retired-scope', 1);
    db.prepare("INSERT INTO sensor_logical_series(series_id,terrarium_id,recorded_label,name,purpose,name_version,status,created_at_ms,updated_at_ms,purpose_version) VALUES (?,?,?,?,?,1,'active',1,1,1)")
      .run('series-66666666-6666-4666-8666-666666666666', 'terra', 'retired-scope', 'Retired', 'Retired');
    const doc = buildV2Document({ seriesSpecs: [] });
    const preview = domain.previewLogicalSeriesMetadataV10(doc.value);
    expect(preview.result).toBe('changes');
    db.close();
  });

  test('V1 preview negotiates empty Purpose arrays without mutation', () => {
    const db = createV10Db();
    const seeded = db.prepare('SELECT * FROM sensor_logical_series LIMIT 1').get();
    const domain = createSensorLogicalSeriesV2Domain({ database: db });
    const doc = v1Document(seeded);
    expect(domain.previewLogicalSeriesMetadataV10(doc.value, () => true)).toMatchObject({
      archive_version: 1,
      result: 'no_change',
      purpose_events_add: 0,
      purpose_requests_add: 0
    });
    db.close();
  });

  test('a nonempty shorter event prefix is accepted without regressing either tip', () => {
    const db = createV10Db();
    const domain = createSensorLogicalSeriesV2Domain({ database: db, now: () => 5000 });
    const full = buildV2Document({
      seriesSpecs: [{
        series_id: SID, terrarium_id: 'terra', recorded_label: 'co2', created_at_ms: 100,
        status: 'detached', names: ['co2', 'CO2 Sensor', 'CO2 Final'],
        purposes: ['co2', 'Ambient', 'Final purpose']
      }]
    });
    heldCoordinator(db, full.value, 2);
    domain.applyLogicalSeriesMetadataV10(applyArgs(full), () => true);
    const shorter = buildV2Document({
      generatedAt: 1700000080000,
      seriesSpecs: [{
        series_id: SID, terrarium_id: 'terra', recorded_label: 'co2', created_at_ms: 100,
        status: 'detached', names: ['co2', 'CO2 Sensor'], purposes: ['co2', 'Ambient']
      }]
    });
    heldCoordinator(db, shorter.value, 2);
    expect(domain.applyLogicalSeriesMetadataV10(applyArgs(shorter), () => true).result).toBe('no_change');
    expect(db.prepare('SELECT name,purpose,name_version,purpose_version FROM sensor_logical_series WHERE series_id=?').get(SID))
      .toEqual({ name: 'CO2 Final', purpose: 'Final purpose', name_version: 3, purpose_version: 3 });
    db.close();
  });

  test('new series derive active and retired status, and existing membership is skipped', () => {
    const db = createV10Db();
    const domain = createSensorLogicalSeriesV2Domain({ database: db, now: () => 5000 });
    const activeSid = 'series-55555555-5555-4555-8555-555555555555';
    const retiredSid = 'series-44444444-4444-4444-8444-444444444444';
    db.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)').run('active-p', 'node-a', 'terra', 'active-new', 1);
    db.prepare('INSERT INTO sensor_generations VALUES (?,?,?,?,?,?,?,?)').run('active-p', 'active-g', 'terra', 'active-new', 1, 'active', 'capture', 1);
    db.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)').run('retired-p', 'node-a', 'terra', 'retired-new', 1);
    const doc = buildV2Document({
      seriesSpecs: [
        { series_id: activeSid, terrarium_id: 'terra', recorded_label: 'active-new', created_at_ms: 100, status: 'active', names: ['Active'], purposes: ['Active'] },
        { series_id: retiredSid, terrarium_id: 'terra', recorded_label: 'retired-new', created_at_ms: 100, status: 'retired', names: ['Retired'], purposes: ['Retired'] }
      ],
      memberships: [
        { series_id: activeSid, producer_id: 'active-p', terrarium_id: 'terra', recorded_label: 'active-new', reason: 'restore', linked_at_ms: 100 },
        { series_id: retiredSid, producer_id: 'retired-p', terrarium_id: 'terra', recorded_label: 'retired-new', reason: 'restore', linked_at_ms: 100 }
      ]
    });
    heldCoordinator(db, doc.value, 2);
    domain.applyLogicalSeriesMetadataV10(applyArgs(doc), () => true);
    expect(db.prepare('SELECT status FROM sensor_logical_series WHERE series_id=?').get(activeSid).status).toBe('active');
    expect(db.prepare('SELECT status FROM sensor_logical_series WHERE series_id=?').get(retiredSid).status).toBe('retired');

    const rehashed = withGeneratedAt(doc.value, 1700000090000);
    heldCoordinator(db, rehashed.value, 2);
    expect(domain.applyLogicalSeriesMetadataV10(applyArgs(rehashed), () => true)).toMatchObject({
      result: 'no_change', memberships_added: 0
    });
    db.close();
  });

  test.each([
    ['equal name history with a different tip', { names: ['Wrong name'], purposes: ['temp'] }],
    ['equal Purpose history with a different tip', { names: ['temp'], purposes: ['Wrong purpose'] }]
  ])('rejects %s', (_label, history) => {
    const db = createV10Db();
    const seeded = db.prepare('SELECT * FROM sensor_logical_series LIMIT 1').get();
    const domain = createSensorLogicalSeriesV2Domain({ database: db, now: () => 5000 });
    const doc = buildV2Document({
      seriesSpecs: [{
        series_id: seeded.series_id,
        terrarium_id: seeded.terrarium_id,
        recorded_label: seeded.recorded_label,
        created_at_ms: seeded.created_at_ms,
        status: seeded.status,
        names: history.names,
        purposes: history.purposes
      }]
    });
    heldCoordinator(db, doc.value, 2);
    expect(() => domain.applyLogicalSeriesMetadataV10(applyArgs(doc), () => true)).toThrow(
      expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_CONFLICT', status: 409 })
    );
    db.close();
  });

  test.each([
    ['shorter name history with a wrong origin', { names: ['Wrong origin'], purposes: ['co2'] }],
    ['shorter Purpose history with a wrong origin', { names: ['co2'], purposes: ['Wrong origin'] }]
  ])('rejects %s', (_label, shorterHistory) => {
    const db = createV10Db();
    const domain = createSensorLogicalSeriesV2Domain({ database: db, now: () => 5000 });
    const full = buildV2Document({
      seriesSpecs: [{
        series_id: SID, terrarium_id: 'terra', recorded_label: 'co2', created_at_ms: 100,
        status: 'detached', names: ['co2', 'CO2 Sensor'], purposes: ['co2', 'Ambient']
      }]
    });
    heldCoordinator(db, full.value, 2);
    domain.applyLogicalSeriesMetadataV10(applyArgs(full), () => true);

    const shorter = buildV2Document({
      generatedAt: 1700000040000,
      seriesSpecs: [{
        series_id: SID, terrarium_id: 'terra', recorded_label: 'co2', created_at_ms: 100,
        status: 'detached', names: shorterHistory.names, purposes: shorterHistory.purposes
      }]
    });
    heldCoordinator(db, shorter.value, 2);
    expect(() => domain.applyLogicalSeriesMetadataV10(applyArgs(shorter), () => true)).toThrow(
      expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_CONFLICT', status: 409 })
    );
    db.close();
  });

  test('rejects a canonical Purpose extension that does not link to the local current tip', () => {
    const db = createV10Db();
    const domain = createSensorLogicalSeriesV2Domain({ database: db, now: () => 5000 });
    const base = buildV2Document({
      seriesSpecs: [{
        series_id: SID, terrarium_id: 'terra', recorded_label: 'co2', created_at_ms: 100,
        status: 'detached', names: ['co2'], purposes: ['co2', 'Ambient']
      }]
    });
    heldCoordinator(db, base.value, 2);
    domain.applyLogicalSeriesMetadataV10(applyArgs(base), () => true);
    db.exec('DROP TRIGGER sensor_logical_series_immutable_fields');
    db.prepare("UPDATE sensor_logical_series SET purpose='Local drift' WHERE series_id=?").run(SID);
    db.exec(V10_OBJECTS.sensor_logical_series_immutable_fields);

    const extension = buildV2Document({
      generatedAt: 1700000050000,
      seriesSpecs: [{
        series_id: SID, terrarium_id: 'terra', recorded_label: 'co2', created_at_ms: 100,
        status: 'detached', names: ['co2'], purposes: ['co2', 'Ambient', 'Final']
      }]
    });
    heldCoordinator(db, extension.value, 2);
    expect(() => domain.applyLogicalSeriesMetadataV10(applyArgs(extension), () => true)).toThrow(
      expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_CONFLICT', status: 409 })
    );
    db.close();
  });

  test('rejects an existing producer membership with different immutable membership content', () => {
    const db = createV10Db();
    const seeded = db.prepare('SELECT * FROM sensor_logical_series LIMIT 1').get();
    const domain = createSensorLogicalSeriesV2Domain({ database: db, now: () => 5000 });
    const doc = buildV2Document({
      seriesSpecs: [{
        series_id: seeded.series_id, terrarium_id: seeded.terrarium_id,
        recorded_label: seeded.recorded_label, created_at_ms: seeded.created_at_ms,
        status: seeded.status, names: [seeded.name], purposes: [seeded.purpose]
      }],
      memberships: [{
        series_id: seeded.series_id, producer_id: 'producer-a', terrarium_id: seeded.terrarium_id,
        recorded_label: seeded.recorded_label, reason: 'restore', linked_at_ms: 999
      }]
    });
    heldCoordinator(db, doc.value, 2);
    expect(() => domain.applyLogicalSeriesMetadataV10(applyArgs(doc), () => true)).toThrow(
      expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_CONFLICT', status: 409 })
    );
    db.close();
  });

  test('rejects name and Purpose operation collisions with different canonical events', () => {
    const db = createV10Db();
    const domain = createSensorLogicalSeriesV2Domain({ database: db, now: () => 5000 });
    const base = buildV2Document({
      seriesSpecs: [{
        series_id: SID, terrarium_id: 'terra', recorded_label: 'co2', created_at_ms: 100,
        status: 'detached', names: ['co2', 'CO2 Sensor'], purposes: ['co2', 'Ambient']
      }]
    });
    heldCoordinator(db, base.value, 2);
    domain.applyLogicalSeriesMetadataV10(applyArgs(base), () => true);

    const nameOperation = base.value.name_events[0].operation_id;
    const nameRequestHash = sha256(canonicalBytes({
      operation_id: nameOperation, series_id: 'series-88888888-8888-4888-8888-888888888888',
      base_name_version: 1, name: 'Humidity Sensor'
    }));
    const purposeOperation = base.value.purpose_events[0].operation_id;
    const purposeRequest = canonicalPurposeRequest({
      contract_version: 'sensor-logical-purpose-update-v1', operation_id: purposeOperation,
      series_id: 'series-88888888-8888-4888-8888-888888888888',
      base_purpose_version: 1, purpose: 'Humidity ambient'
    });
    const otherSeries = 'series-88888888-8888-4888-8888-888888888888';
    const payload = {
      format: 'gaia-sensor-logical-series', version: 2,
      generated_at: new Date(1700000060000).toISOString(), source_schema: 10,
      series: [entry({
        series_id: otherSeries, terrarium_id: 'terra', recorded_label: 'humidity',
        name: 'Humidity Sensor', purpose: 'Humidity ambient', name_version: 2,
        purpose_version: 2, status: 'detached', created_at_ms: 200
      })],
      name_events: [entry({
        event_id: opUuid('new-name-event'), operation_id: nameOperation, series_id: otherSeries,
        prior_name: 'humidity', new_name: 'Humidity Sensor', prior_version: 1, new_version: 2,
        request_sha256: nameRequestHash, created_at_ms: 201
      })],
      rename_requests: [entry({
        operation_id: nameOperation, series_id: otherSeries, request_sha256: nameRequestHash,
        result: 'renamed', name: 'Humidity Sensor', name_version: 2, created_at_ms: 201
      })],
      purpose_events: [entry({
        event_id: opUuid('new-purpose-event'), operation_id: purposeOperation, series_id: otherSeries,
        prior_purpose: 'humidity', new_purpose: 'Humidity ambient', prior_version: 1,
        new_version: 2, request_sha256: purposeRequest.sha256, created_at_ms: 202
      })],
      purpose_requests: [entry({
        operation_id: purposeOperation, series_id: otherSeries, base_purpose_version: 1,
        purpose: 'Humidity ambient', request_sha256: purposeRequest.sha256, result: 'updated',
        purpose_version: 2, created_at_ms: 202
      })],
      name_reservations: [
        entry({ terrarium_id: 'terra', name: 'Humidity Sensor', series_id: otherSeries, reserved_at_ms: 200 }),
        entry({ terrarium_id: 'terra', name: 'humidity', series_id: otherSeries, reserved_at_ms: 200 })
      ],
      memberships: []
    };
    payload.name_reservations.sort((a, b) => Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)));
    const documentSha256 = sha256(canonicalBytes(payload));
    const collision = canonicalCompanionArchiveV2({ ...payload, document_sha256: documentSha256 });
    heldCoordinator(db, collision.value, 2);
    expect(() => domain.applyLogicalSeriesMetadataV10(applyArgs(collision), () => true)).toThrow(
      expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_CONFLICT', status: 409 })
    );

    const purposeOnlyPayload = {
      ...payload,
      generated_at: new Date(1700000070000).toISOString(),
      name_events: [],
      rename_requests: [],
      series: [entry({
        series_id: otherSeries, terrarium_id: 'terra', recorded_label: 'humidity',
        name: 'humidity', purpose: 'Humidity ambient', name_version: 1,
        purpose_version: 2, status: 'detached', created_at_ms: 200
      })],
      name_reservations: [entry({
        terrarium_id: 'terra', name: 'humidity', series_id: otherSeries, reserved_at_ms: 200
      })]
    };
    const purposeOnlySha = sha256(canonicalBytes(purposeOnlyPayload));
    const purposeCollision = canonicalCompanionArchiveV2({
      ...purposeOnlyPayload, document_sha256: purposeOnlySha
    });
    heldCoordinator(db, purposeCollision.value, 2);
    expect(() => domain.applyLogicalSeriesMetadataV10(applyArgs(purposeCollision), () => true)).toThrow(
      expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_CONFLICT', status: 409 })
    );
    db.close();
  });
});
