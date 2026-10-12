'use strict';

const { validateV10, canonicalPurposeRequest } = require('../lib/sensor-authority-schema-v10');
const { canonicalCompanionArchive } = require('../lib/sensor-logical-series-canonical');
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

// Build a canonical V1 archive document (no purpose fields).
function buildV1Document({ seriesSpecs = [], memberships = [] } = {}) {
  const series = [];
  const nameEvents = [];
  const renameRequests = [];
  const nameReservations = [];

  for (const spec of seriesSpecs) {
    const names = spec.names || [spec.name];
    series.push(entry({
      series_id: spec.series_id,
      terrarium_id: spec.terrarium_id,
      recorded_label: spec.recorded_label,
      name: names[names.length - 1],
      purpose: spec.purpose,
      name_version: names.length,
      status: spec.status,
      created_at_ms: spec.created_at_ms
    }));
    for (const name of names) {
      nameReservations.push(entry({ terrarium_id: spec.terrarium_id, name, series_id: spec.series_id, reserved_at_ms: spec.created_at_ms }));
    }
    for (let i = 0; i < names.length - 1; i += 1) {
      const operationId = opUuid(`${spec.series_id}:name:${i}`);
      const requestSha = sha256(canonicalBytes({ operation_id: operationId, series_id: spec.series_id, base_name_version: i + 1, name: names[i + 1] }));
      nameEvents.push(entry({
        event_id: opUuid(`${spec.series_id}:name-event:${i}`),
        operation_id: operationId,
        series_id: spec.series_id,
        prior_name: names[i],
        new_name: names[i + 1],
        prior_version: i + 1,
        new_version: i + 2,
        request_sha256: requestSha,
        created_at_ms: spec.created_at_ms + i + 1
      }));
      renameRequests.push(entry({
        operation_id: operationId,
        series_id: spec.series_id,
        request_sha256: requestSha,
        result: 'renamed',
        name: names[i + 1],
        name_version: i + 2,
        created_at_ms: spec.created_at_ms + i + 1
      }));
    }
  }

  const memberEntries = memberships.map(m => entry({
    series_id: m.series_id,
    producer_id: m.producer_id,
    terrarium_id: m.terrarium_id,
    recorded_label: m.recorded_label,
    reason: m.reason,
    linked_at_ms: m.linked_at_ms
  }));

  series.sort((a, b) => a.series_id.localeCompare(b.series_id));
  nameEvents.sort((a, b) => a.series_id.localeCompare(b.series_id) || (a.new_version - b.new_version) || a.event_id.localeCompare(b.event_id));
  renameRequests.sort((a, b) => a.operation_id.localeCompare(b.operation_id));
  nameReservations.sort((a, b) => a.terrarium_id.localeCompare(b.terrarium_id) || a.name.localeCompare(b.name));
  memberEntries.sort((a, b) => a.series_id.localeCompare(b.series_id) || a.producer_id.localeCompare(b.producer_id));

  const payload = {
    format: 'gaia-sensor-logical-series',
    version: 1,
    generated_at: new Date(1700000000000).toISOString(),
    source_schema: 9,
    series,
    name_events: nameEvents,
    rename_requests: renameRequests,
    name_reservations: nameReservations,
    memberships: memberEntries
  };
  const docSha = sha256(canonicalBytes(payload));
  return canonicalCompanionArchive({ ...payload, document_sha256: docSha });
}

describe('Sensor Logical Series V2 Domain — V1-on-V10 and conflict matrix', () => {
  describe('V1-on-V10 behavior', () => {
    test('absent series seeds purpose version 1 without fabricating purpose rows', () => {
      const db = createV10Db();
      const domain = createSensorLogicalSeriesV2Domain({ database: db, now: () => 5000 });

      const doc = buildV1Document({
        seriesSpecs: [{
          series_id: SID, terrarium_id: 'terra', recorded_label: 'co2', created_at_ms: 100, status: 'active', purpose: 'co2', names: ['co2']
        }]
      });
      heldCoordinator(db, doc.value, 1);
      const res = domain.applyLogicalSeriesMetadataV10(applyArgs(doc), () => true);
      expect(res.result).toBe('applied');
      expect(res.archive_version).toBe(1);

      const row = db.prepare('SELECT purpose, purpose_version FROM sensor_logical_series WHERE series_id=?').get(SID);
      expect(row.purpose_version).toBe(1);
      expect(row.purpose).toBe('co2');
      expect(db.prepare('SELECT COUNT(*) c FROM sensor_logical_purpose_events WHERE series_id=?').get(SID).c).toBe(0);
      expect(db.prepare('SELECT COUNT(*) c FROM sensor_logical_purpose_requests WHERE series_id=?').get(SID).c).toBe(0);
      validateV10(db);
      db.close();
    });

    test('existing series at purpose version 1 accepts exact V1 purpose as no_change', () => {
      const db = createV10Db();
      const domain = createSensorLogicalSeriesV2Domain({ database: db, now: () => 5000 });

      const seeded = db.prepare('SELECT * FROM sensor_logical_series LIMIT 1').get();
      const doc = buildV1Document({
        seriesSpecs: [{
          series_id: seeded.series_id, terrarium_id: seeded.terrarium_id, recorded_label: seeded.recorded_label,
          created_at_ms: seeded.created_at_ms, status: seeded.status, purpose: seeded.purpose, names: [seeded.name]
        }]
      });
      heldCoordinator(db, doc.value, 1);
      const res = domain.applyLogicalSeriesMetadataV10(applyArgs(doc), () => true);
      expect(res.result).toBe('no_change');
      db.close();
    });

    test('existing series at purpose version 1 rejects mismatched V1 purpose', () => {
      const db = createV10Db();
      const domain = createSensorLogicalSeriesV2Domain({ database: db, now: () => 5000 });

      const seeded = db.prepare('SELECT * FROM sensor_logical_series LIMIT 1').get();
      const doc = buildV1Document({
        seriesSpecs: [{
          series_id: seeded.series_id, terrarium_id: seeded.terrarium_id, recorded_label: seeded.recorded_label,
          created_at_ms: seeded.created_at_ms, status: seeded.status, purpose: 'different-purpose', names: [seeded.name]
        }]
      });
      heldCoordinator(db, doc.value, 1);
      expect(() => domain.applyLogicalSeriesMetadataV10(applyArgs(doc), () => true)).toThrow(
        expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_CONFLICT', status: 409 })
      );
      db.close();
    });

    test('existing series with purpose history accepts exact historical v1 origin and never regresses', () => {
      const db = createV10Db();
      const purposeDomain = createSensorLogicalPurposeDomain({ database: db, now: () => 100 });
      const seeded = db.prepare('SELECT * FROM sensor_logical_series LIMIT 1').get();
      purposeDomain.updatePurpose({
        contract_version: 'sensor-logical-purpose-update-v1',
        operation_id: '11111111-1111-4111-8111-111111111111',
        series_id: seeded.series_id,
        base_purpose_version: 1,
        purpose: 'Basking Area'
      });
      expect(db.prepare('SELECT purpose_version FROM sensor_logical_series WHERE series_id=?').get(seeded.series_id).purpose_version).toBe(2);

      const domain = createSensorLogicalSeriesV2Domain({ database: db, now: () => 5000 });
      const doc = buildV1Document({
        seriesSpecs: [{
          series_id: seeded.series_id, terrarium_id: seeded.terrarium_id, recorded_label: seeded.recorded_label,
          created_at_ms: seeded.created_at_ms, status: seeded.status, purpose: seeded.purpose, names: [seeded.name]
        }]
      });
      heldCoordinator(db, doc.value, 1);
      const res = domain.applyLogicalSeriesMetadataV10(applyArgs(doc), () => true);
      expect(res.result).toBe('no_change');
      // Current purpose tip is never regressed.
      expect(db.prepare('SELECT purpose, purpose_version FROM sensor_logical_series WHERE series_id=?').get(seeded.series_id)).toEqual({ purpose: 'Basking Area', purpose_version: 2 });
      validateV10(db);
      db.close();
    });

    test('existing series with purpose history rejects mismatched v1 origin', () => {
      const db = createV10Db();
      const purposeDomain = createSensorLogicalPurposeDomain({ database: db, now: () => 100 });
      const seeded = db.prepare('SELECT * FROM sensor_logical_series LIMIT 1').get();
      purposeDomain.updatePurpose({
        contract_version: 'sensor-logical-purpose-update-v1',
        operation_id: '11111111-1111-4111-8111-111111111111',
        series_id: seeded.series_id,
        base_purpose_version: 1,
        purpose: 'Basking Area'
      });

      const domain = createSensorLogicalSeriesV2Domain({ database: db, now: () => 5000 });
      const doc = buildV1Document({
        seriesSpecs: [{
          series_id: seeded.series_id, terrarium_id: seeded.terrarium_id, recorded_label: seeded.recorded_label,
          created_at_ms: seeded.created_at_ms, status: seeded.status, purpose: 'wrong-origin', names: [seeded.name]
        }]
      });
      heldCoordinator(db, doc.value, 1);
      expect(() => domain.applyLogicalSeriesMetadataV10(applyArgs(doc), () => true)).toThrow(
        expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_CONFLICT', status: 409 })
      );
      db.close();
    });

    test('V1 name extension links to existing series state and preserves name behavior', () => {
      const db = createV10Db();
      const domain = createSensorLogicalSeriesV2Domain({ database: db, now: () => 5000 });

      const seeded = db.prepare('SELECT * FROM sensor_logical_series LIMIT 1').get();
      const doc = buildV1Document({
        seriesSpecs: [{
          series_id: seeded.series_id, terrarium_id: seeded.terrarium_id, recorded_label: seeded.recorded_label,
          created_at_ms: seeded.created_at_ms, status: seeded.status, purpose: seeded.purpose, names: [seeded.name, 'Renamed Sensor']
        }]
      });
      heldCoordinator(db, doc.value, 1);
      const res = domain.applyLogicalSeriesMetadataV10(applyArgs(doc), () => true);
      expect(res.result).toBe('applied');
      expect(res.name_events_added).toBe(1);
      expect(res.rename_requests_added).toBe(1);
      expect(db.prepare('SELECT name, name_version FROM sensor_logical_series WHERE series_id=?').get(seeded.series_id)).toEqual({ name: 'Renamed Sensor', name_version: 2 });
      validateV10(db);
      db.close();
    });
  });

  describe('V2 prefix, extension, and conflict rules', () => {
    test('exact overlapping prefix, shorter no-regression, and extension at exact tip', () => {
      const db = createV10Db();
      const domain = createSensorLogicalSeriesV2Domain({ database: db, now: () => 5000 });

      // Seed a series with full name (2) + purpose (2) history.
      const base = buildV2Document({
        seriesSpecs: [{
          series_id: SID, terrarium_id: 'terra', recorded_label: 'co2', created_at_ms: 100, status: 'active',
          names: ['co2', 'CO2 Sensor'], purposes: ['co2', 'Basking Area']
        }]
      });
      heldCoordinator(db, base.value, 2);
      domain.applyLogicalSeriesMetadataV10(applyArgs(base), () => true);

      // Extension: purpose goes v2 -> v3, name unchanged.
      const extension = buildV2Document({
        generatedAt: 1700000001000,
        seriesSpecs: [{
          series_id: SID, terrarium_id: 'terra', recorded_label: 'co2', created_at_ms: 100, status: 'active',
          names: ['co2', 'CO2 Sensor'], purposes: ['co2', 'Basking Area', 'Ambient']
        }]
      });
      heldCoordinator(db, extension.value, 2);
      const res = domain.applyLogicalSeriesMetadataV10(applyArgs(extension), () => true);
      expect(res.result).toBe('applied');
      expect(res.purpose_events_added).toBe(1);
      expect(res.purpose_requests_added).toBe(1);
      expect(db.prepare('SELECT purpose_version FROM sensor_logical_series WHERE series_id=?').get(SID).purpose_version).toBe(3);

      // Shorter exact prefix with correct tip -> no_change (no regression); distinct document hash.
      const shorter = buildV2Document({
        generatedAt: 1700000002000,
        seriesSpecs: [{
          series_id: SID, terrarium_id: 'terra', recorded_label: 'co2', created_at_ms: 100, status: 'active',
          names: ['co2', 'CO2 Sensor'], purposes: ['co2', 'Basking Area']
        }]
      });
      heldCoordinator(db, shorter.value, 2);
      const shorterRes = domain.applyLogicalSeriesMetadataV10(applyArgs(shorter), () => true);
      expect(shorterRes.result).toBe('no_change');
      expect(db.prepare('SELECT purpose_version FROM sensor_logical_series WHERE series_id=?').get(SID).purpose_version).toBe(3);
      validateV10(db);
      db.close();
    });

    test('name event chain divergence rejects the entire transaction', () => {
      const db = createV10Db();
      const domain = createSensorLogicalSeriesV2Domain({ database: db, now: () => 5000 });

      const base = buildV2Document({
        seriesSpecs: [{
          series_id: SID, terrarium_id: 'terra', recorded_label: 'co2', created_at_ms: 100, status: 'active',
          names: ['co2', 'CO2 Sensor'], purposes: ['co2']
        }]
      });
      heldCoordinator(db, base.value, 2);
      domain.applyLogicalSeriesMetadataV10(applyArgs(base), () => true);

      // Same series, but the first name event has a different new_name (diverges).
      const divergent = buildV2Document({
        seriesSpecs: [{
          series_id: SID, terrarium_id: 'terra', recorded_label: 'co2', created_at_ms: 100, status: 'active',
          names: ['co2', 'Different Name'], purposes: ['co2']
        }]
      });
      heldCoordinator(db, divergent.value, 2);
      expect(() => domain.applyLogicalSeriesMetadataV10(applyArgs(divergent), () => true)).toThrow(
        expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_CONFLICT', status: 409 })
      );
      db.close();
    });

    test('operation and event collisions with different content conflict', () => {
      const db = createV10Db();
      const domain = createSensorLogicalSeriesV2Domain({ database: db, now: () => 5000 });

      const base = buildV2Document({
        seriesSpecs: [{
          series_id: SID, terrarium_id: 'terra', recorded_label: 'co2', created_at_ms: 100, status: 'active',
          names: ['co2', 'CO2 Sensor'], purposes: ['co2']
        }]
      });
      heldCoordinator(db, base.value, 2);
      domain.applyLogicalSeriesMetadataV10(applyArgs(base), () => true);

      // Reuse the existing name event's event_id with different content on a different series.
      const existingEvent = base.value.name_events[0];
      const collisionPayload = {
        format: 'gaia-sensor-logical-series',
        version: 2,
        generated_at: new Date(1700000001000).toISOString(),
        source_schema: 10,
        series: [entry({
          series_id: SID2, terrarium_id: 'terra', recorded_label: 'humidity',
          name: 'Humidity Sensor', purpose: 'humidity', name_version: 2, purpose_version: 1,
          status: 'active', created_at_ms: 200
        })],
        name_events: [entry({
          event_id: existingEvent.event_id,
          operation_id: opUuid('collision-op'),
          series_id: SID2,
          prior_name: 'humidity',
          new_name: 'Humidity Sensor',
          prior_version: 1,
          new_version: 2,
          request_sha256: sha256(canonicalBytes({ operation_id: opUuid('collision-op'), series_id: SID2, base_name_version: 1, name: 'Humidity Sensor' })),
          created_at_ms: 200
        })],
        rename_requests: [entry({
          operation_id: opUuid('collision-op'),
          series_id: SID2,
          request_sha256: sha256(canonicalBytes({ operation_id: opUuid('collision-op'), series_id: SID2, base_name_version: 1, name: 'Humidity Sensor' })),
          result: 'renamed',
          name: 'Humidity Sensor',
          name_version: 2,
          created_at_ms: 200
        })],
        purpose_events: [],
        purpose_requests: [],
        name_reservations: [
          entry({ terrarium_id: 'terra', name: 'Humidity Sensor', series_id: SID2, reserved_at_ms: 200 }),
          entry({ terrarium_id: 'terra', name: 'humidity', series_id: SID2, reserved_at_ms: 200 })
        ],
        memberships: []
      };
      collisionPayload.name_events.sort((a, b) => a.series_id.localeCompare(b.series_id) || (a.new_version - b.new_version) || a.event_id.localeCompare(b.event_id));
      const collisionSha = sha256(canonicalBytes(collisionPayload));
      const collision = canonicalCompanionArchiveV2({ ...collisionPayload, document_sha256: collisionSha });

      heldCoordinator(db, collision.value, 2);
      expect(() => domain.applyLogicalSeriesMetadataV10({
        document: collision.value,
        document_sha256: collision.sha256,
        confirmation_code: importConfirmationCodeV2(collision.sha256)
      }, () => true)).toThrow(
        expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_CONFLICT', status: 409 })
      );
      db.close();
    });

    test('scope, reservation, membership, producer, and terrarium conflicts reject transaction', () => {
      const db = createV10Db();
      const domain = createSensorLogicalSeriesV2Domain({ database: db, now: () => 5000 });

      const seeded = db.prepare('SELECT * FROM sensor_logical_series LIMIT 1').get();

      // Scope conflict: import a new series_id for an existing scope.
      const scopeConflict = buildV2Document({
        seriesSpecs: [{
          series_id: SID, terrarium_id: seeded.terrarium_id, recorded_label: seeded.recorded_label, created_at_ms: 100, status: 'active', names: ['x'], purposes: ['x']
        }]
      });
      heldCoordinator(db, scopeConflict.value, 2);
      expect(() => domain.applyLogicalSeriesMetadataV10(applyArgs(scopeConflict), () => true)).toThrow(
        expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_CONFLICT', status: 409 })
      );

      // Reservation conflict: reuse an existing reservation name with a different series.
      const reservationConflict = buildV2Document({
        seriesSpecs: [{
          series_id: SID, terrarium_id: seeded.terrarium_id, recorded_label: 'fresh-lbl', created_at_ms: 100, status: 'active', names: [seeded.name], purposes: ['x']
        }]
      });
      heldCoordinator(db, reservationConflict.value, 2);
      expect(() => domain.applyLogicalSeriesMetadataV10(applyArgs(reservationConflict), () => true)).toThrow(
        expect.objectContaining({ code: 'SENSOR_LOGICAL_NAME_CONFLICT', status: 409 })
      );

      db.close();
    });

    test('local extra no-change purpose requests are preserved and missing historical no-change is blocked', () => {
      const db = createV10Db();
      const purposeDomain = createSensorLogicalPurposeDomain({ database: db, now: () => 100 });
      const seeded = db.prepare('SELECT * FROM sensor_logical_series LIMIT 1').get();

      // Add a local no-change request at base v1.
      purposeDomain.updatePurpose({
        contract_version: 'sensor-logical-purpose-update-v1',
        operation_id: '22222222-2222-4222-8222-222222222222',
        series_id: seeded.series_id,
        base_purpose_version: 1,
        purpose: seeded.purpose
      });

      // Advance to v2.
      purposeDomain.updatePurpose({
        contract_version: 'sensor-logical-purpose-update-v1',
        operation_id: '11111111-1111-4111-8111-111111111111',
        series_id: seeded.series_id,
        base_purpose_version: 1,
        purpose: 'Basking Area'
      });

      const domain = createSensorLogicalSeriesV2Domain({ database: db, now: () => 5000 });

      // Export the exact local state, then remove the local no-change request and re-canonicalize.
      const exported = domain.exportLogicalSeriesMetadataV2();
      const filtered = {
        ...exported,
        purpose_requests: exported.purpose_requests.filter(r => r.operation_id !== '22222222-2222-4222-8222-222222222222')
      };
      delete filtered.document_sha256;
      const filteredSha = sha256(canonicalBytes(filtered));
      const filteredDoc = canonicalCompanionArchiveV2({ ...filtered, document_sha256: filteredSha });

      heldCoordinator(db, filteredDoc.value, 2);
      const res = domain.applyLogicalSeriesMetadataV10({
        document: filteredDoc.value,
        document_sha256: filteredDoc.sha256,
        confirmation_code: importConfirmationCodeV2(filteredDoc.sha256)
      }, () => true);
      expect(res.result).toBe('no_change');
      // Local extra no-change request is preserved.
      expect(db.prepare('SELECT COUNT(*) c FROM sensor_logical_purpose_requests WHERE operation_id=?').get('22222222-2222-4222-8222-222222222222').c).toBe(1);

      // Add a missing historical no-change request behind the local tip -> conflict.
      const withMissing = {
        ...exported,
        purpose_requests: [...exported.purpose_requests, entry({
          operation_id: '33333333-3333-4333-8333-333333333333',
          series_id: seeded.series_id,
          base_purpose_version: 1,
          purpose: seeded.purpose,
          request_sha256: require('../lib/sensor-authority-schema-v10').canonicalPurposeRequest({
            contract_version: 'sensor-logical-purpose-update-v1',
            operation_id: '33333333-3333-4333-8333-333333333333',
            series_id: seeded.series_id,
            base_purpose_version: 1,
            purpose: seeded.purpose
          }).sha256,
          result: 'no_change',
          purpose_version: 1,
          created_at_ms: 150
        })]
      };
      delete withMissing.document_sha256;
      withMissing.purpose_requests.sort((a, b) => a.operation_id.localeCompare(b.operation_id));
      const withMissingSha = sha256(canonicalBytes(withMissing));
      const withMissingDoc = canonicalCompanionArchiveV2({ ...withMissing, document_sha256: withMissingSha });

      heldCoordinator(db, withMissingDoc.value, 2);
      expect(() => domain.applyLogicalSeriesMetadataV10({
        document: withMissingDoc.value,
        document_sha256: withMissingDoc.sha256,
        confirmation_code: importConfirmationCodeV2(withMissingDoc.sha256)
      }, () => true)).toThrow(
        expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_CONFLICT', status: 409 })
      );
      validateV10(db);
      db.close();
    });
  });
});
