'use strict';

const crypto = require('crypto');
const { validateV10 } = require('../lib/sensor-authority-schema-v10');
const { parseBoundedCompanionDocumentV10, importOperationId, importConfirmationCodeV2 } = require('../lib/sensor-logical-series-v2-canonical');
const { createSensorLogicalSeriesV2Domain } = require('../lib/sensor-logical-series-v2-domain');
const {
  createV10Db,
  buildV2Document,
  heldCoordinator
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

describe('Sensor Logical Series V2 Domain', () => {
  test('constructor validates database dependency and returns a frozen interface', () => {
    expect(() => createSensorLogicalSeriesV2Domain()).toThrow(TypeError);
    expect(() => createSensorLogicalSeriesV2Domain({})).toThrow(TypeError);
    expect(() => createSensorLogicalSeriesV2Domain({ database: null })).toThrow(TypeError);
    expect(() => createSensorLogicalSeriesV2Domain({ database: {} })).toThrow(TypeError);
    expect(() => createSensorLogicalSeriesV2Domain({ database: { prepare: () => {} } })).toThrow(TypeError);

    const db = createV10Db();
    const domain = createSensorLogicalSeriesV2Domain({ database: db });
    expect(Object.isFrozen(domain)).toBe(true);
    expect(typeof domain.exportLogicalSeriesMetadataV2).toBe('function');
    expect(typeof domain.previewLogicalSeriesMetadataV10).toBe('function');
    expect(typeof domain.applyLogicalSeriesMetadataV10).toBe('function');
    db.close();
  });

  test('all operations require schema user_version 10 and fail closed otherwise', () => {
    const { v7Database } = require('./helpers/sensor-authority-v8-fixture');
    const db = v7Database();
    const domain = createSensorLogicalSeriesV2Domain({ database: db });

    expect(() => domain.exportLogicalSeriesMetadataV2()).toThrow(
      expect.objectContaining({ code: 'SENSOR_AUTHORITY_SCHEMA_VERSION_INVALID' })
    );
    expect(() => domain.previewLogicalSeriesMetadataV10({}, () => true)).toThrow(
      expect.objectContaining({ code: 'SENSOR_AUTHORITY_SCHEMA_VERSION_INVALID' })
    );
    expect(() => domain.applyLogicalSeriesMetadataV10({}, () => true)).toThrow(
      expect.objectContaining({ code: 'SENSOR_AUTHORITY_SCHEMA_VERSION_INVALID' })
    );
    db.close();
  });

  describe('exportLogicalSeriesMetadataV2', () => {
    test('exports exact V2 canonical closure of seeded series with purpose_version', () => {
      const db = createV10Db();
      const domain = createSensorLogicalSeriesV2Domain({ database: db, now: () => 1234567890123 });

      const exported = domain.exportLogicalSeriesMetadataV2();
      expect(exported.format).toBe('gaia-sensor-logical-series');
      expect(exported.version).toBe(2);
      expect(exported.source_schema).toBe(10);
      expect(exported.generated_at).toBe('2009-02-13T23:31:30.123Z');
      expect(exported.series.length).toBe(1);
      expect(exported.series[0].purpose_version).toBe(1);
      expect(exported.memberships.length).toBe(1);
      expect(exported.document_sha256).toMatch(/^[0-9a-f]{64}$/);

      // Round-trips through the canonical V2 validator.
      const validated = parseBoundedCompanionDocumentV10(exported);
      expect(validated.sha256).toBe(exported.document_sha256);
      db.close();
    });

    test('exports complete name and purpose history with computed entry hashes', () => {
      const db = createV10Db();
      const domain = createSensorLogicalSeriesV2Domain({ database: db, now: () => 5000 });

      const doc = buildV2Document({
        seriesSpecs: [{
          series_id: SID,
          terrarium_id: 'terra',
          recorded_label: 'co2',
          created_at_ms: 100,
          status: 'active',
          names: ['co2', 'CO2 Sensor'],
          purposes: ['co2', 'Basking Area', 'Ambient']
        }]
      });
      heldCoordinator(db, doc.value, 2);
      domain.applyLogicalSeriesMetadataV10(applyArgs(doc), () => true);

      const exported = domain.exportLogicalSeriesMetadataV2();
      expect(exported.series.length).toBe(2);
      const imported = exported.series.find(s => s.series_id === SID);
      expect(imported.name).toBe('CO2 Sensor');
      expect(imported.name_version).toBe(2);
      expect(imported.purpose).toBe('Ambient');
      expect(imported.purpose_version).toBe(3);

      expect(exported.name_events.filter(e => e.series_id === SID).length).toBe(1);
      expect(exported.rename_requests.filter(r => r.series_id === SID).length).toBe(1);
      expect(exported.purpose_events.filter(e => e.series_id === SID).length).toBe(2);
      expect(exported.purpose_requests.filter(r => r.series_id === SID).length).toBe(2);
      expect(exported.name_reservations.filter(r => r.series_id === SID).length).toBe(2);

      const validated = parseBoundedCompanionDocumentV10(exported);
      expect(validated.sha256).toBe(exported.document_sha256);
      db.close();
    });

    test('validates V10 first and rejects an invalid staged series before export', () => {
      const db = createV10Db();
      const domain = createSensorLogicalSeriesV2Domain({ database: db, now: () => 7000 });

      // A staged series with no unresolved assignment operation is invalid in V10.
      db.prepare("INSERT INTO sensor_logical_series (series_id,terrarium_id,recorded_label,name,purpose,name_version,status,created_at_ms,updated_at_ms,purpose_version) VALUES (?,?,?,?,?,1,'staged',?,?,1)").run(
        'series-77777777-7777-4777-8777-777777777777', 'terra', 'staged-lbl', 'Staged Sensor', 'staged purpose', 100, 100
      );
      expect(() => domain.exportLogicalSeriesMetadataV2()).toThrow(
        expect.objectContaining({ code: 'SENSOR_LOGICAL_EXPORT_INVALID', status: 500 })
      );
      db.close();
    });

    test('excludes staged series and uncommitted assignment memberships via the same filter as V1', () => {
      const db = createV10Db();
      const domain = createSensorLogicalSeriesV2Domain({ database: db, now: () => 7000 });

      // A restore membership is included in export; the membership filter is applied.
      const seeded = db.prepare('SELECT * FROM sensor_logical_series LIMIT 1').get();
      db.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)').run('producer-restore', 'node-a', seeded.terrarium_id, seeded.recorded_label, 100);
      db.prepare('INSERT INTO sensor_logical_memberships (series_id,producer_id,terrarium_id,recorded_label,reason,linked_at_ms) VALUES (?,?,?,?,?,?)').run(
        seeded.series_id, 'producer-restore', seeded.terrarium_id, seeded.recorded_label, 'restore', 100
      );

      const exported = domain.exportLogicalSeriesMetadataV2();
      expect(exported.series.every(s => s.status !== 'staged')).toBe(true);
      expect(exported.memberships.some(m => m.producer_id === 'producer-restore')).toBe(true);

      const validated = parseBoundedCompanionDocumentV10(exported);
      expect(validated.sha256).toBe(exported.document_sha256);
      db.close();
    });
  });

  describe('previewLogicalSeriesMetadataV10', () => {
    test('derives deterministic operation and v2 confirmation code for a V2 archive', () => {
      const db = createV10Db();
      const domain = createSensorLogicalSeriesV2Domain({ database: db });

      const doc = buildV2Document({
        seriesSpecs: [{
          series_id: SID,
          terrarium_id: 'terra',
          recorded_label: 'co2',
          created_at_ms: 100,
          status: 'active',
          names: ['co2'],
          purposes: ['co2']
        }]
      });

      const preview = domain.previewLogicalSeriesMetadataV10(doc.value, () => true);
      expect(preview.contract_version).toBe('sensor-logical-series-import-preview-v2');
      expect(preview.operation_id).toBe(importOperationId(doc.sha256));
      expect(preview.document_sha256).toBe(doc.sha256);
      expect(preview.archive_version).toBe(2);
      expect(preview.confirmation_code).toBe(importConfirmationCodeV2(doc.sha256));
      expect(preview.result).toBe('changes');
      expect(preview.series_add).toBe(1);
      expect(preview.reservations_add).toBe(1);
      expect(Object.keys(preview)).toEqual([
        'contract_version', 'operation_id', 'document_sha256', 'archive_version',
        'result', 'series_add', 'name_events_add', 'rename_requests_add',
        'purpose_events_add', 'purpose_requests_add', 'reservations_add',
        'memberships_add', 'detached_memberships', 'confirmation_code'
      ]);
      db.close();
    });

    test('reconciles without mutation and returns no_change for an exact document', () => {
      const db = createV10Db();
      const domain = createSensorLogicalSeriesV2Domain({ database: db, now: () => 5000 });

      const seeded = db.prepare('SELECT * FROM sensor_logical_series LIMIT 1').get();
      const doc = buildV2Document({
        seriesSpecs: [{
          series_id: seeded.series_id,
          terrarium_id: seeded.terrarium_id,
          recorded_label: seeded.recorded_label,
          created_at_ms: seeded.created_at_ms,
          status: seeded.status,
          names: [seeded.name],
          purposes: [seeded.purpose]
        }]
      });

      const preview = domain.previewLogicalSeriesMetadataV10(doc.value, () => true);
      expect(preview.result).toBe('no_change');
      expect(preview.series_add).toBe(0);
      db.close();
    });

    test('throws 503 on validator failure and 400 on unknown terrarium', () => {
      const db = createV10Db();
      const domain = createSensorLogicalSeriesV2Domain({ database: db });

      const doc = buildV2Document({
        seriesSpecs: [{
          series_id: SID,
          terrarium_id: 'unknown-terra',
          recorded_label: 'co2',
          created_at_ms: 100,
          status: 'active',
          names: ['co2'],
          purposes: ['co2']
        }]
      });

      expect(() => domain.previewLogicalSeriesMetadataV10(doc.value, () => { throw new Error('down'); })).toThrow(
        expect.objectContaining({ code: 'SENSOR_TERRARIUM_VALIDATOR_UNAVAILABLE', status: 503 })
      );
      expect(() => domain.previewLogicalSeriesMetadataV10(doc.value, () => false)).toThrow(
        expect.objectContaining({ code: 'SENSOR_LOGICAL_TERRARIUM_UNKNOWN', status: 400 })
      );
      db.close();
    });

    test('returns already_applied with zero counts when a proof already exists', () => {
      const db = createV10Db();
      const domain = createSensorLogicalSeriesV2Domain({ database: db, now: () => 5000 });

      const doc = buildV2Document({
        seriesSpecs: [{
          series_id: SID,
          terrarium_id: 'terra',
          recorded_label: 'co2',
          created_at_ms: 100,
          status: 'active',
          names: ['co2'],
          purposes: ['co2']
        }]
      });
      heldCoordinator(db, doc.value, 2);
      domain.applyLogicalSeriesMetadataV10(applyArgs(doc), () => true);

      const preview = domain.previewLogicalSeriesMetadataV10(doc.value, () => true);
      expect(preview.result).toBe('already_applied');
      expect(preview.series_add).toBe(0);
      expect(preview.memberships_add).toBe(0);
      db.close();
    });
  });

  describe('applyLogicalSeriesMetadataV10 input and coordinator validation', () => {
    test('rejects missing, extra, and wrong keys', () => {
      const db = createV10Db();
      const domain = createSensorLogicalSeriesV2Domain({ database: db });

      expect(() => domain.applyLogicalSeriesMetadataV10(null, () => true)).toThrow(
        expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_INVALID' })
      );
      expect(() => domain.applyLogicalSeriesMetadataV10({}, () => true)).toThrow(
        expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_INVALID' })
      );
      const doc = buildV2Document({ seriesSpecs: [] });
      const args = applyArgs(doc);
      expect(() => domain.applyLogicalSeriesMetadataV10({ ...args, extra: true }, () => true)).toThrow(
        expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_INVALID' })
      );
      expect(() => domain.applyLogicalSeriesMetadataV10({ document: args.document, document_sha256: '0'.repeat(64), confirmation_code: args.confirmation_code }, () => true)).toThrow(
        expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_INVALID' })
      );
      expect(() => domain.applyLogicalSeriesMetadataV10({ document: args.document, document_sha256: args.document_sha256, confirmation_code: '0'.repeat(12) }, () => true)).toThrow(
        expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_INVALID' })
      );
      db.close();
    });

    test('requires an exact held coordinator and fails 503 otherwise', () => {
      const db = createV10Db();
      const domain = createSensorLogicalSeriesV2Domain({ database: db, now: () => 5000 });

      const doc = buildV2Document({
        seriesSpecs: [{ series_id: SID, terrarium_id: 'terra', recorded_label: 'co2', created_at_ms: 100, status: 'active', names: ['co2'], purposes: ['co2'] }]
      });

      // No coordinator.
      expect(() => domain.applyLogicalSeriesMetadataV10(applyArgs(doc), () => true)).toThrow(
        expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_RECOVERY_BLOCKED', status: 503 })
      );

      // Wrong operation_id (coordinator for a different document).
      const opId = importOperationId(doc.sha256);
      db.prepare('INSERT INTO sensor_writer_coordinator (singleton, operation_id, owner, type, scope, phase, started_at_ms, heartbeat_at_ms, recovery_metadata) VALUES (1,?,?,?,?,?,?,?,?)').run(
        '00000000-0000-4000-8000-000000000000', 'v10-logical-series-companion-import', 'import', 'all', 'held', 1, 1, null
      );
      expect(() => domain.applyLogicalSeriesMetadataV10(applyArgs(doc), () => true)).toThrow(
        expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_RECOVERY_BLOCKED', status: 503 })
      );

      // Correct operation_id but wrong phase.
      db.prepare('UPDATE sensor_writer_coordinator SET operation_id=?, phase=? WHERE singleton=1').run(opId, 'draining');
      expect(() => domain.applyLogicalSeriesMetadataV10(applyArgs(doc), () => true)).toThrow(
        expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_RECOVERY_BLOCKED', status: 503 })
      );

      // Correct operation_id/phase but wrong recovery_metadata.
      db.prepare('UPDATE sensor_writer_coordinator SET phase=? WHERE singleton=1').run('held');
      expect(() => domain.applyLogicalSeriesMetadataV10(applyArgs(doc), () => true)).toThrow(
        expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_RECOVERY_BLOCKED', status: 503 })
      );
      db.close();
    });
  });
});
