'use strict';

const { migrateV9ToV10 } = require('../scripts/sensor-authority-v10-offline-migration');

const { v7Database, hex } = require('./helpers/sensor-authority-v8-fixture');
const { migrateV7ToV8, validateV8 } = require('../lib/sensor-authority-schema-v8');
const { migrateV8ToV9, validateV9 } = require('../lib/sensor-authority-schema-v9');
const {
  V10_OBJECTS,
  createV10Objects,
  validateV10,
  canonicalPurposeRequest
} = require('../lib/sensor-authority-schema-v10');
const {
  canonicalBytes,
  sha256,
  canonicalLogicalAssignment,
  canonicalLogicalReassignment,
  canonicalLogicalMoveDestination
} = require('../lib/sensor-logical-series-canonical');

function v9Database(options) {
  const db = v7Database(options);
  migrateV7ToV8(db);
  migrateV8ToV9(db);
  return db;
}

function makeV10Db() {
  const db = v9Database();
  migrateV9ToV10(db);
  return db;
}

function makePurposeRequestDoc(operationId, seriesId, basePurposeVersion, purpose) {
  return canonicalPurposeRequest({
    contract_version: 'sensor-logical-purpose-update-v1',
    operation_id: operationId,
    series_id: seriesId,
    base_purpose_version: basePurposeVersion,
    purpose
  });
}

function makePurposeEvent(e) {
  const payload = {
    event_id: e.event_id,
    operation_id: e.operation_id,
    series_id: e.series_id,
    prior_purpose: e.prior_purpose,
    new_purpose: e.new_purpose,
    prior_version: e.prior_version,
    new_version: e.new_version,
    request_sha256: e.request_sha256,
    created_at_ms: e.created_at_ms
  };
  return { ...payload, entry_sha256: sha256(canonicalBytes(payload)) };
}

describe('sensor-authority-validation-v10 comprehensive validation and adversarial suite', () => {
  describe('canonicalPurposeRequest', () => {
    const validOpId = '11111111-1111-4111-8111-111111111111';
    const validSeriesId = hex('1');

    test('valid input creates exact canonical structure, UTF-8 bytes, and sha256', () => {
      const doc = canonicalPurposeRequest({
        contract_version: 'sensor-logical-purpose-update-v1',
        operation_id: validOpId,
        series_id: validSeriesId,
        base_purpose_version: 1,
        purpose: 'Basking temp'
      });
      expect(doc.value).toEqual({
        contract_version: 'sensor-logical-purpose-update-v1',
        operation_id: validOpId,
        series_id: validSeriesId,
        base_purpose_version: 1,
        purpose: 'Basking temp'
      });
      expect(doc.bytes.toString('utf8')).toBe(
        `{"contract_version":"sensor-logical-purpose-update-v1","operation_id":"${validOpId}","series_id":"${validSeriesId}","base_purpose_version":1,"purpose":"Basking temp"}`
      );
      expect(doc.sha256).toMatch(/^[0-9a-f]{64}$/);
    });

    test('accepts series-<uuid> series_id and 64 Unicode scalar characters with surrogate pairs in purpose', () => {
      const uuidSeries = 'series-22222222-2222-4222-8222-222222222222';
      const maxPurpose = '🦎'.repeat(32);
      const doc = canonicalPurposeRequest({
        contract_version: 'sensor-logical-purpose-update-v1',
        operation_id: validOpId,
        series_id: uuidSeries,
        base_purpose_version: 99,
        purpose: maxPurpose
      });
      expect(doc.value.series_id).toBe(uuidSeries);
      expect(doc.value.purpose).toBe(maxPurpose);
    });

    test('rejects non-object or array input', () => {
      for (const bad of [null, undefined, 'str', 123, []]) {
        expect(() => canonicalPurposeRequest(bad)).toThrow(/Invalid purpose request input/);
      }
    });

    test('rejects extra or missing keys', () => {
      expect(() => canonicalPurposeRequest({
        contract_version: 'sensor-logical-purpose-update-v1', operation_id: validOpId, series_id: validSeriesId, base_purpose_version: 1
      })).toThrow(/unexpected keys/);

      expect(() => canonicalPurposeRequest({
        contract_version: 'sensor-logical-purpose-update-v1', operation_id: validOpId, series_id: validSeriesId, base_purpose_version: 1, purpose: 'Test', extra: true
      })).toThrow(/unexpected keys/);
    });

    test('rejects wrong contract_version', () => {
      expect(() => canonicalPurposeRequest({
        contract_version: 'sensor-logical-purpose-update-v2', operation_id: validOpId, series_id: validSeriesId, base_purpose_version: 1, purpose: 'Test'
      })).toThrow(/Invalid contract version/);
    });

    test('rejects invalid operation_id and series_id', () => {
      expect(() => canonicalPurposeRequest({
        contract_version: 'sensor-logical-purpose-update-v1', operation_id: 'not-a-uuid', series_id: validSeriesId, base_purpose_version: 1, purpose: 'Test'
      })).toThrow();

      expect(() => canonicalPurposeRequest({
        contract_version: 'sensor-logical-purpose-update-v1', operation_id: validOpId, series_id: 'bad-series', base_purpose_version: 1, purpose: 'Test'
      })).toThrow(/series_id/);
    });

    test('rejects invalid base_purpose_version', () => {
      for (const badVer of [0, -1, 1.5, NaN, Infinity, -0, '1', null]) {
        expect(() => canonicalPurposeRequest({
          contract_version: 'sensor-logical-purpose-update-v1', operation_id: validOpId, series_id: validSeriesId, base_purpose_version: badVer, purpose: 'Test'
        })).toThrow(/base_purpose_version must be a safe integer/);
      }
    });

    test('rejects invalid purpose strings (untrimmed, controls, unpaired surrogates, empty, > 64 chars)', () => {
      const badPurposes = [
        123, null, '  leading', 'trailing  ', '\tcontrols\t', '\nnewline', 'control\x00null',
        'del\x7fchar', 'c1\x85control', '\uD800', '\uDC00', '\uD800\u0020', '\uD800\uDBFF', '',
        '\u00A0', '\u3000', '\uFEFF', 'A'.repeat(65)
      ];
      for (const p of badPurposes) {
        expect(() => canonicalPurposeRequest({
          contract_version: 'sensor-logical-purpose-update-v1', operation_id: validOpId, series_id: validSeriesId, base_purpose_version: 1, purpose: p
        })).toThrow(/purpose/);
      }
    });

    test('preserves historical whitespace-only request bytes only for explicit audit reconstruction', () => {
      const historical = {
        contract_version: 'sensor-logical-purpose-update-v1',
        operation_id: validOpId,
        series_id: validSeriesId,
        base_purpose_version: 1,
        purpose: '\u00A0'
      };
      expect(() => canonicalPurposeRequest(historical)).toThrow(/non-whitespace/);
      expect(canonicalPurposeRequest(historical, { allowWhitespaceOnly: true }).value.purpose).toBe('\u00A0');
    });
  });

  describe('validateV10 schema, blobs, and intents', () => {
    test('rejects user_version mismatch', () => {
      const db = makeV10Db();
      db.pragma('user_version = 8');
      expect(() => validateV10(db)).toThrow(/Sensor authority schema is not V10/);
      db.close();
    });

    test('rejects unexpected, missing, or invalid schema objects', () => {
      {
        const db = makeV10Db();
        db.exec('CREATE TABLE bonus_table (id INTEGER PRIMARY KEY)');
        expect(() => validateV10(db)).toThrow(/Unexpected V10 object: bonus_table/);
        db.close();
      }
      {
        const db = makeV10Db();
        db.exec('DROP TRIGGER sensor_logical_purpose_events_no_delete');
        expect(() => validateV10(db)).toThrow(/Missing V10 object: sensor_logical_purpose_events_no_delete/);
        db.close();
      }
      {
        const db = makeV10Db();
        db.exec('DROP TRIGGER sensor_logical_purpose_events_no_update');
        db.exec("CREATE TRIGGER sensor_logical_purpose_events_no_update BEFORE UPDATE ON sensor_logical_purpose_events BEGIN SELECT RAISE(ABORT,'modified'); END");
        expect(() => validateV10(db)).toThrow(/Invalid V10 object: sensor_logical_purpose_events_no_update/);
        db.close();
      }
    });

    test('validates and accepts assignment, reassignment, and move destination intents', () => {
      const db = makeV10Db();
      const series = db.prepare('SELECT series_id FROM sensor_logical_series LIMIT 1').get();
      const map = db.prepare('SELECT node_version FROM sensor_assignment_node_maps WHERE node_id=?').get('node-a');
      const addIntent = (opId, contract, doc) => {
        const req = require('../lib/sensor-assignment-canonical').canonicalRequest({
          operation_id: opId, node_id: 'node-a', base_version: map.node_version, intent: 'save', history_policy: 'preserve', probes: [{ channel: 0, terrarium: 'terra', label: 'temp' }], reset_scopes: [], confirm_remove_all: false
        });
        db.prepare('INSERT INTO sensor_assignment_requests VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(opId, 'node-a', map.node_version, 'save', 'preserve', 0, req.bytes, req.sha256, 'no_change', map.node_version, null, 100);
        db.prepare('INSERT INTO sensor_assignment_request_probes VALUES (?,?,?,?)').run(opId, 0, 'terra', 'temp');
        db.prepare('INSERT INTO sensor_logical_intents VALUES (?,?,?,?,?,?)').run(opId, contract, doc.bytes, doc.sha256, doc.value.series_id, 100);
      };

      addIntent('33333333-1111-4111-8111-111111111111', 'sensor-logical-assignment-v1', canonicalLogicalAssignment({ operation_id: '33333333-1111-4111-8111-111111111111', node_id: 'node-a', base_version: map.node_version, destination: { channel: 1, terrarium: 'terra', name: 'Probe B', purpose: 'Temp B' } }));
      addIntent('33333333-2222-4222-8222-222222222222', 'sensor-logical-reassignment-v1', canonicalLogicalReassignment({ operation_id: '33333333-2222-4222-8222-222222222222', node_id: 'node-a', base_version: map.node_version, source: { terrarium: 'terra', label: 'temp' }, destination: { channel: 1, terrarium: 'terra', name: 'Probe C', purpose: 'Temp C' }, confirm_remove_all: false }));
      addIntent('33333333-3333-4333-8333-333333333333', 'sensor-logical-move-destination-v1', canonicalLogicalMoveDestination({ operation_id: '33333333-3333-4333-8333-333333333333', node_id: 'node-a', base_version: map.node_version, series_id: series.series_id, terrarium: 'terra', channel: 1 }));

      validateV10(db);
      db.close();
    });

    test('preserves historically canonical whitespace-only assignment intent bytes through V9 and V10 validation', () => {
      const db = v9Database();
      const map = db.prepare('SELECT node_version FROM sensor_assignment_node_maps WHERE node_id=?').get('node-a');
      const opId = '33333333-4444-4444-8444-444444444444';
      const req = require('../lib/sensor-assignment-canonical').canonicalRequest({
        operation_id: opId,
        node_id: 'node-a',
        base_version: map.node_version,
        intent: 'save',
        history_policy: 'preserve',
        probes: [{ channel: 0, terrarium: 'terra', label: 'temp' }],
        reset_scopes: [],
        confirm_remove_all: false
      });
      const historicalIntent = canonicalLogicalAssignment({
        operation_id: opId,
        node_id: 'node-a',
        base_version: map.node_version,
        destination: { channel: 1, terrarium: 'terra', name: '\u00A0', purpose: '\u3000' }
      }, { allowWhitespaceOnly: true });
      db.prepare('INSERT INTO sensor_assignment_requests VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(
        opId, 'node-a', map.node_version, 'save', 'preserve', 0,
        req.bytes, req.sha256, 'no_change', map.node_version, null, 100
      );
      db.prepare('INSERT INTO sensor_assignment_request_probes VALUES (?,?,?,?)').run(opId, 0, 'terra', 'temp');
      db.prepare('INSERT INTO sensor_logical_intents VALUES (?,?,?,?,?,?)').run(
        opId, 'sensor-logical-assignment-v1', historicalIntent.bytes,
        historicalIntent.sha256, historicalIntent.value.series_id, 100
      );

      expect(() => validateV9(db)).not.toThrow();
      migrateV9ToV10(db);
      expect(() => validateV10(db)).not.toThrow();
      const stored = db.prepare('SELECT intent_blob, intent_hash FROM sensor_logical_intents WHERE operation_id=?').get(opId);
      expect(stored.intent_blob.equals(historicalIntent.bytes)).toBe(true);
      expect(stored.intent_hash).toBe(historicalIntent.sha256);
      db.close();
    });

    test('rejects tampered logical intents (missing request, not JSON, non-canonical, series_id mismatch, not buffer)', () => {
      // 1. Missing request
      {
        const db = makeV10Db();
        db.pragma('foreign_keys=OFF');
        const blob = Buffer.from('{}');
        db.prepare('INSERT INTO sensor_logical_intents VALUES (?,?,?,?,?,?)').run('op-missing', 'sensor-logical-assignment-v1', blob, sha256(blob), 'series-x', 100);
        expect(() => validateV10(db)).toThrow(/Intent references missing request/);
        db.close();
      }

      // 2. Not JSON
      {
        const db = makeV10Db();
        const map = db.prepare('SELECT node_version FROM sensor_assignment_node_maps WHERE node_id=?').get('node-a');
        const opId = '44444444-1111-4111-8111-111111111111';
        const req = require('../lib/sensor-assignment-canonical').canonicalRequest({ operation_id: opId, node_id: 'node-a', base_version: map.node_version, intent: 'save', history_policy: 'preserve', probes: [{ channel: 0, terrarium: 'terra', label: 'temp' }], reset_scopes: [], confirm_remove_all: false });
        db.prepare('INSERT INTO sensor_assignment_requests VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(opId, 'node-a', map.node_version, 'save', 'preserve', 0, req.bytes, req.sha256, 'no_change', map.node_version, null, 100);
        db.prepare('INSERT INTO sensor_assignment_request_probes VALUES (?,?,?,?)').run(opId, 0, 'terra', 'temp');
        const bad = Buffer.from('not json');
        db.prepare('INSERT INTO sensor_logical_intents VALUES (?,?,?,?,?,?)').run(opId, 'sensor-logical-assignment-v1', bad, sha256(bad), 'series-x', 100);
        expect(() => validateV10(db)).toThrow(/Intent blob is not valid JSON/);
        db.close();
      }

      // 3. Not canonical
      {
        const db = makeV10Db();
        const map = db.prepare('SELECT node_version FROM sensor_assignment_node_maps WHERE node_id=?').get('node-a');
        const opId = '44444444-2222-4222-8222-222222222222';
        const req = require('../lib/sensor-assignment-canonical').canonicalRequest({ operation_id: opId, node_id: 'node-a', base_version: map.node_version, intent: 'save', history_policy: 'preserve', probes: [{ channel: 0, terrarium: 'terra', label: 'temp' }], reset_scopes: [], confirm_remove_all: false });
        db.prepare('INSERT INTO sensor_assignment_requests VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(opId, 'node-a', map.node_version, 'save', 'preserve', 0, req.bytes, req.sha256, 'no_change', map.node_version, null, 100);
        db.prepare('INSERT INTO sensor_assignment_request_probes VALUES (?,?,?,?)').run(opId, 0, 'terra', 'temp');
        const nonCanon = Buffer.from('{"extra":1}');
        db.prepare('INSERT INTO sensor_logical_intents VALUES (?,?,?,?,?,?)').run(opId, 'sensor-logical-assignment-v1', nonCanon, sha256(nonCanon), 'series-x', 100);
        expect(() => validateV10(db)).toThrow(/Intent blob is not canonical/);
        db.close();
      }

      // 4. Series_id mismatch
      {
        const db = makeV10Db();
        const map = db.prepare('SELECT node_version FROM sensor_assignment_node_maps WHERE node_id=?').get('node-a');
        const opId = '44444444-3333-4333-8333-333333333333';
        const req = require('../lib/sensor-assignment-canonical').canonicalRequest({ operation_id: opId, node_id: 'node-a', base_version: map.node_version, intent: 'save', history_policy: 'preserve', probes: [{ channel: 0, terrarium: 'terra', label: 'temp' }], reset_scopes: [], confirm_remove_all: false });
        db.prepare('INSERT INTO sensor_assignment_requests VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(opId, 'node-a', map.node_version, 'save', 'preserve', 0, req.bytes, req.sha256, 'no_change', map.node_version, null, 100);
        db.prepare('INSERT INTO sensor_assignment_request_probes VALUES (?,?,?,?)').run(opId, 0, 'terra', 'temp');
        const docAssign = canonicalLogicalAssignment({ operation_id: opId, node_id: 'node-a', base_version: map.node_version, destination: { channel: 1, terrarium: 'terra', name: 'Probe D', purpose: 'Temp D' } });
        db.prepare('INSERT INTO sensor_logical_intents VALUES (?,?,?,?,?,?)').run(opId, 'sensor-logical-assignment-v1', docAssign.bytes, docAssign.sha256, 'series-different', 100);
        expect(() => validateV10(db)).toThrow(/Intent series_id mismatch/);
        db.close();
      }

      // 5. Non-matching intent_hash
      {
        const db = makeV10Db();
        const map = db.prepare('SELECT node_version FROM sensor_assignment_node_maps WHERE node_id=?').get('node-a');
        const opId = '44444444-5555-4555-8555-555555555555';
        const req = require('../lib/sensor-assignment-canonical').canonicalRequest({ operation_id: opId, node_id: 'node-a', base_version: map.node_version, intent: 'save', history_policy: 'preserve', probes: [{ channel: 0, terrarium: 'terra', label: 'temp' }], reset_scopes: [], confirm_remove_all: false });
        db.prepare('INSERT INTO sensor_assignment_requests VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(opId, 'node-a', map.node_version, 'save', 'preserve', 0, req.bytes, req.sha256, 'no_change', map.node_version, null, 100);
        db.prepare('INSERT INTO sensor_assignment_request_probes VALUES (?,?,?,?)').run(opId, 0, 'terra', 'temp');
        db.prepare('INSERT INTO sensor_logical_intents VALUES (?,?,?,?,?,?)').run(opId, 'sensor-logical-assignment-v1', Buffer.from('{}'), hex('a'), 'series-x', 100);
        expect(() => validateV10(db)).toThrow(/Invalid sensor_logical_intents BLOB hash/);
        db.close();
      }
    });
  });

  describe('validateV10 series, reservations, name events, and memberships', () => {
    test('rejects series with forbidden heater name, regressing updated_at_ms, active mismatch, or bad purpose', () => {
      // 1. Forbidden heater name
      {
        const db = makeV10Db();
        db.prepare("UPDATE sensor_logical_series SET name='heater'").run();
        expect(() => validateV10(db)).toThrow(/forbidden name 'heater'/);
        db.close();
      }

      // 2. updated_at_ms < created_at_ms
      {
        const db = makeV10Db();
        db.prepare('UPDATE sensor_logical_series SET updated_at_ms = created_at_ms - 1').run();
        expect(() => validateV10(db)).toThrow(/updated_at_ms is before created_at_ms/);
        db.close();
      }

      // 3. Active series without active capture generation
      {
        const db = makeV10Db();
        db.prepare("UPDATE sensor_generations SET state='retired'").run();
        expect(() => validateV10(db)).toThrow(/Active series .* has no active capture generations/);
        db.close();
      }

      // 4. Retired series with active capture generations
      {
        const db = makeV10Db();
        db.prepare("UPDATE sensor_logical_series SET status='retired'").run();
        expect(() => validateV10(db)).toThrow(/with active capture generations has status retired/);
        db.close();
      }

      // 5. Staged series with missing operation
      {
        const db = makeV10Db();
        db.prepare("INSERT INTO sensor_logical_series VALUES ('series-staged-no-op', 'terra', 'l-no-op', 'Name', 'purpose', 1, 'staged', 100, 100, 1)").run();
        expect(() => validateV10(db)).toThrow(/Staged series .* has no unresolved operation/);
        db.close();
      }

      // 6. Series with invalid purpose text
      {
        const db = makeV10Db();
        const series = db.prepare('SELECT series_id FROM sensor_logical_series LIMIT 1').get();
        db.exec('DROP TRIGGER sensor_logical_series_immutable_fields');
        db.prepare("UPDATE sensor_logical_series SET purpose='  untrimmed  ' WHERE series_id=?").run(series.series_id);
        db.exec(V10_OBJECTS.sensor_logical_series_immutable_fields);
        expect(() => validateV10(db)).toThrow(/invalid purpose text/);
        db.close();
      }

      // 7. Staged series with purpose_version != 1
      {
        const db = v9Database();
        const { createSensorAssignmentDomain } = require('../lib/sensor-assignment-domain');
        const domain = createSensorAssignmentDomain({ database: db, now: () => 100, randomUUID: () => 'staged-uuid' });
        const map = domain.getNodeMap('node-a');
        const staged = domain.assign({
          operation_id: 'cccc1111-1111-4111-8111-111111111111',
          node_id: 'node-a',
          base_version: map.node_version,
          destination: { channel: 1, terrarium: 'terra', name: 'Staged Name', purpose: 'purpose' }
        });
        db.exec('DROP TRIGGER sensor_logical_series_immutable_fields');
        db.exec(`ALTER TABLE sensor_logical_series ADD COLUMN purpose_version INTEGER NOT NULL DEFAULT 1 CHECK(typeof(purpose_version)='integer' AND purpose_version BETWEEN 1 AND ${Number.MAX_SAFE_INTEGER})`);
        createV10Objects(db);
        db.pragma('user_version=10');

        db.exec('DROP TRIGGER sensor_logical_series_immutable_fields');
        db.prepare('UPDATE sensor_logical_series SET purpose_version=2 WHERE series_id=?').run(staged.series_id);
        db.exec(V10_OBJECTS.sensor_logical_series_immutable_fields);

        expect(() => validateV10(db)).toThrow(/must remain at purpose_version 1/);
        db.close();
      }
    });

    test('rejects name reservation tampering', () => {
      // 1. Forbidden name heater
      {
        const db = makeV10Db();
        const series = db.prepare('SELECT series_id FROM sensor_logical_series LIMIT 1').get();
        db.prepare("INSERT INTO sensor_logical_name_reservations VALUES ('terra', 'heater', ?, 100)").run(series.series_id);
        expect(() => validateV10(db)).toThrow(/forbidden name 'heater'/);
        db.close();
      }

      // 2. Missing series
      {
        const db = makeV10Db();
        db.pragma('foreign_keys=OFF');
        db.prepare("INSERT INTO sensor_logical_name_reservations VALUES ('terra', 'orphaned', 'missing-s', 100)").run();
        expect(() => validateV10(db)).toThrow(/Reservation references missing series/);
        db.close();
      }

      // 3. Terrarium mismatch
      {
        const db = makeV10Db();
        const series = db.prepare('SELECT series_id FROM sensor_logical_series LIMIT 1').get();
        db.prepare("INSERT INTO sensor_logical_name_reservations VALUES ('other-terra', 'other-name', ?, 100)").run(series.series_id);
        expect(() => validateV10(db)).toThrow(/does not match series terrarium/);
        db.close();
      }

      // 4. Current name not reserved
      {
        const db = makeV10Db();
        const series = db.prepare('SELECT series_id FROM sensor_logical_series LIMIT 1').get();
        db.prepare("UPDATE sensor_logical_series SET name='Unreserved' WHERE series_id=?").run(series.series_id);
        expect(() => validateV10(db)).toThrow(/current name 'Unreserved' is not reserved/);
        db.close();
      }
    });

    test('rejects name event tampering and broken name event chains', () => {
      // 1. Name event entry_sha256 mismatch
      {
        const db = makeV10Db();
        const series = db.prepare('SELECT series_id FROM sensor_logical_series LIMIT 1').get();
        db.prepare('INSERT INTO sensor_logical_name_events VALUES (?,?,?,?,?,?,?,?,?,?)').run('evt-ne-1', '55555555-1111-4111-8111-111111111111', series.series_id, 'temp', 'new-temp', 1, 2, hex('a'), 100, hex('b'));
        expect(() => validateV10(db)).toThrow(/entry_sha256 mismatch/);
        db.close();
      }

      // 2. Name event references missing series
      {
        const db = makeV10Db();
        db.pragma('foreign_keys=OFF');
        const p = { event_id: 'evt-ne-orphan', operation_id: '55555555-2222-4222-8222-222222222222', series_id: 'missing-s', prior_name: 'a', new_name: 'b', prior_version: 1, new_version: 2, request_sha256: hex('a'), created_at_ms: 100 };
        const h = sha256(canonicalBytes(p));
        db.prepare('INSERT INTO sensor_logical_name_events VALUES (?,?,?,?,?,?,?,?,?,?)').run(p.event_id, p.operation_id, p.series_id, p.prior_name, p.new_name, p.prior_version, p.new_version, p.request_sha256, p.created_at_ms, h);
        expect(() => validateV10(db)).toThrow(/references missing series/);
        db.close();
      }

      // 3. Name event non-consecutive version
      {
        const db = makeV10Db();
        const series = db.prepare('SELECT series_id FROM sensor_logical_series LIMIT 1').get();
        const p = { event_id: 'evt-ne-skip', operation_id: '55555555-3333-4333-8333-333333333333', series_id: series.series_id, prior_name: 'temp', new_name: 'b', prior_version: 1, new_version: 3, request_sha256: hex('a'), created_at_ms: 100 };
        const h = sha256(canonicalBytes(p));
        db.prepare('INSERT INTO sensor_logical_name_events VALUES (?,?,?,?,?,?,?,?,?,?)').run(p.event_id, p.operation_id, p.series_id, p.prior_name, p.new_name, p.prior_version, p.new_version, p.request_sha256, p.created_at_ms, h);
        expect(() => validateV10(db)).toThrow(/non-consecutive version/);
        db.close();
      }

      // 4. Series with name_version > 1 has no name events
      {
        const db = makeV10Db();
        db.prepare('UPDATE sensor_logical_series SET name_version=2').run();
        expect(() => validateV10(db)).toThrow(/has no name events/);
        db.close();
      }

      // 5. Name event chain start != 1
      {
        const db = makeV10Db();
        const series = db.prepare('SELECT series_id FROM sensor_logical_series LIMIT 1').get();
        const p = { event_id: 'evt-ne-start', operation_id: '55555555-4444-4444-8444-444444444444', series_id: series.series_id, prior_name: 'temp', new_name: 'b', prior_version: 2, new_version: 3, request_sha256: hex('a'), created_at_ms: 100 };
        const h = sha256(canonicalBytes(p));
        db.prepare('INSERT INTO sensor_logical_name_events VALUES (?,?,?,?,?,?,?,?,?,?)').run(p.event_id, p.operation_id, p.series_id, p.prior_name, p.new_name, p.prior_version, p.new_version, p.request_sha256, p.created_at_ms, h);
        expect(() => validateV10(db)).toThrow(/event chain must start at prior_version 1/);
        db.close();
      }

      // 6. Name event chain version broken at second event
      {
        const db = makeV10Db();
        const series = db.prepare('SELECT series_id FROM sensor_logical_series LIMIT 1').get();
        const makeEvent = (e) => ({ ...e, hash: sha256(canonicalBytes({ ...e, request_sha256: hex('a'), created_at_ms: 100 })) });
        const e1 = makeEvent({ event_id: 'evt-c1', operation_id: '55555555-5555-4555-8555-555555555555', series_id: series.series_id, prior_name: 'temp', new_name: 'mid', prior_version: 1, new_version: 2 });
        const e2 = makeEvent({ event_id: 'evt-c2', operation_id: '55555555-6666-4666-8666-666666666666', series_id: series.series_id, prior_name: 'mid', new_name: 'fin', prior_version: 3, new_version: 4 });
        const ins = db.prepare('INSERT INTO sensor_logical_name_events VALUES (?,?,?,?,?,?,?,?,?,?)');
        ins.run(e1.event_id, e1.operation_id, e1.series_id, e1.prior_name, e1.new_name, e1.prior_version, e1.new_version, hex('a'), 100, e1.hash);
        ins.run(e2.event_id, e2.operation_id, e2.series_id, e2.prior_name, e2.new_name, e2.prior_version, e2.new_version, hex('a'), 100, e2.hash);
        expect(() => validateV10(db)).toThrow(/event chain version broken/);
        db.close();
      }

      // 7. Name event chain name broken at second event
      {
        const db = makeV10Db();
        const series = db.prepare('SELECT series_id FROM sensor_logical_series LIMIT 1').get();
        const makeEvent = (e) => ({ ...e, hash: sha256(canonicalBytes({ ...e, request_sha256: hex('a'), created_at_ms: 100 })) });
        const e1 = makeEvent({ event_id: 'evt-d1', operation_id: '55555555-7777-4777-8777-777777777777', series_id: series.series_id, prior_name: 'temp', new_name: 'mid', prior_version: 1, new_version: 2 });
        const e2 = makeEvent({ event_id: 'evt-d2', operation_id: '55555555-8888-4888-8888-888888888888', series_id: series.series_id, prior_name: 'WRONG', new_name: 'fin', prior_version: 2, new_version: 3 });
        const ins = db.prepare('INSERT INTO sensor_logical_name_events VALUES (?,?,?,?,?,?,?,?,?,?)');
        ins.run(e1.event_id, e1.operation_id, e1.series_id, e1.prior_name, e1.new_name, e1.prior_version, e1.new_version, hex('a'), 100, e1.hash);
        ins.run(e2.event_id, e2.operation_id, e2.series_id, e2.prior_name, e2.new_name, e2.prior_version, e2.new_version, hex('a'), 100, e2.hash);
        expect(() => validateV10(db)).toThrow(/event chain name broken/);
        db.close();
      }

      // 8. Series current state mismatch with end of name event chain
      {
        const db = makeV10Db();
        const series = db.prepare('SELECT series_id FROM sensor_logical_series LIMIT 1').get();
        const p = { event_id: 'evt-e1', operation_id: '55555555-9999-4999-8999-999999999999', series_id: series.series_id, prior_name: 'temp', new_name: 'other-tip', prior_version: 1, new_version: 2, request_sha256: hex('a'), created_at_ms: 100 };
        const h = sha256(canonicalBytes(p));
        db.prepare('INSERT INTO sensor_logical_name_events VALUES (?,?,?,?,?,?,?,?,?,?)').run(p.event_id, p.operation_id, p.series_id, p.prior_name, p.new_name, p.prior_version, p.new_version, p.request_sha256, p.created_at_ms, h);
        expect(() => validateV10(db)).toThrow(/current state does not match end of name event chain/);
        db.close();
      }

      // 9. Rename request references missing series
      {
        const db = makeV10Db();
        db.pragma('foreign_keys=OFF');
        db.prepare("INSERT INTO sensor_logical_rename_requests VALUES ('op-rr-miss', 'missing-s', ?, 'no_change', 'name', 1, 100)").run(hex('c'));
        expect(() => validateV10(db)).toThrow(/Rename request references missing series/);
        db.close();
      }

      // 10. Rename request marked renamed but missing name event
      {
        const db = makeV10Db();
        const series = db.prepare('SELECT series_id FROM sensor_logical_series LIMIT 1').get();
        db.prepare("INSERT INTO sensor_logical_rename_requests VALUES ('op-rr-no-evt', ?, ?, 'renamed', 'New Name', 2, 100)").run(series.series_id, hex('c'));
        expect(() => validateV10(db)).toThrow(/marked renamed but missing matching name event/);
        db.close();
      }

      // 11. Name event lacks exact renamed request
      {
        const db = makeV10Db();
        const series = db.prepare('SELECT series_id FROM sensor_logical_series LIMIT 1').get();
        const p = { event_id: 'evt-no-req', operation_id: '66666666-1111-4111-8111-111111111111', series_id: series.series_id, prior_name: 'temp', new_name: 'New Name', prior_version: 1, new_version: 2, request_sha256: hex('c'), created_at_ms: 100 };
        const h = sha256(canonicalBytes(p));
        db.prepare('INSERT INTO sensor_logical_name_events VALUES (?,?,?,?,?,?,?,?,?,?)').run(p.event_id, p.operation_id, p.series_id, p.prior_name, p.new_name, p.prior_version, p.new_version, p.request_sha256, p.created_at_ms, h);
        db.prepare("INSERT INTO sensor_logical_rename_requests VALUES (?, ?, ?, 'renamed', 'DIFFERENT', 2, 100)").run(p.operation_id, series.series_id, hex('c'));
        db.prepare("INSERT INTO sensor_logical_name_reservations VALUES ('terra', 'New Name', ?, 100)").run(series.series_id);
        db.prepare("UPDATE sensor_logical_series SET name='New Name', name_version=2 WHERE series_id=?").run(series.series_id);
        expect(() => validateV10(db)).toThrow(/lacks an exact renamed request/);
        db.close();
      }

      // 12. Multi-event name chain with valid renamed and no_change requests
      {
        const db = makeV10Db();
        const series = db.prepare('SELECT series_id FROM sensor_logical_series LIMIT 1').get();
        const p1 = { event_id: 'evt-n1', operation_id: 'aaaaaaaa-1111-4111-8111-111111111111', series_id: series.series_id, prior_name: 'temp', new_name: 'Mid Name', prior_version: 1, new_version: 2, request_sha256: hex('1'), created_at_ms: 100 };
        const p2 = { event_id: 'evt-n2', operation_id: 'aaaaaaaa-2222-4222-8222-222222222222', series_id: series.series_id, prior_name: 'Mid Name', new_name: 'Final Name', prior_version: 2, new_version: 3, request_sha256: hex('2'), created_at_ms: 200 };
        const h1 = sha256(canonicalBytes(p1));
        const h2 = sha256(canonicalBytes(p2));
        db.prepare('INSERT INTO sensor_logical_name_events VALUES (?,?,?,?,?,?,?,?,?,?)').run(p1.event_id, p1.operation_id, p1.series_id, p1.prior_name, p1.new_name, p1.prior_version, p1.new_version, p1.request_sha256, p1.created_at_ms, h1);
        db.prepare('INSERT INTO sensor_logical_name_events VALUES (?,?,?,?,?,?,?,?,?,?)').run(p2.event_id, p2.operation_id, p2.series_id, p2.prior_name, p2.new_name, p2.prior_version, p2.new_version, p2.request_sha256, p2.created_at_ms, h2);
        db.prepare("INSERT INTO sensor_logical_rename_requests VALUES (?, ?, ?, 'renamed', 'Mid Name', 2, 100)").run(p1.operation_id, series.series_id, p1.request_sha256);
        db.prepare("INSERT INTO sensor_logical_rename_requests VALUES (?, ?, ?, 'renamed', 'Final Name', 3, 200)").run(p2.operation_id, series.series_id, p2.request_sha256);
        db.prepare("INSERT INTO sensor_logical_rename_requests VALUES ('op-nc-name', ?, ?, 'no_change', 'Final Name', 3, 250)").run(series.series_id, hex('3'));
        db.prepare("INSERT INTO sensor_logical_name_reservations VALUES ('terra', 'Mid Name', ?, 100)").run(series.series_id);
        db.prepare("INSERT INTO sensor_logical_name_reservations VALUES ('terra', 'Final Name', ?, 200)").run(series.series_id);
        db.prepare("UPDATE sensor_logical_series SET name='Final Name', name_version=3, updated_at_ms=200 WHERE series_id=?").run(series.series_id);
        db.prepare("INSERT INTO sensor_logical_memberships VALUES (?, 'p-detached', 'terra', 'temp', 'assignment', 100)").run(series.series_id);

        validateV10(db);
        db.close();
      }
    });

    test('rejects membership and producer scope mismatches and missing memberships', () => {
      // 1. Missing series
      {
        const db = makeV10Db();
        db.pragma('foreign_keys=OFF');
        db.prepare("INSERT INTO sensor_logical_memberships VALUES ('missing-s', 'p-x', 'terra', 'temp', 'assignment', 100)").run();
        expect(() => validateV10(db)).toThrow(/Membership references missing series/);
        db.close();
      }

      // 2. Scope mismatch with series
      {
        const db = makeV10Db();
        const series = db.prepare('SELECT series_id FROM sensor_logical_series LIMIT 1').get();
        db.prepare('INSERT INTO sensor_logical_memberships VALUES (?,?,?,?,?,?)').run(series.series_id, 'p-mismatch', 'other-terra', 'temp', 'assignment', 100);
        expect(() => validateV10(db)).toThrow(/Membership scope mismatch/);
        db.close();
      }

      // 3. Producer scope mismatch with sensor_producers
      {
        const db = makeV10Db();
        const series = db.prepare('SELECT series_id FROM sensor_logical_series LIMIT 1').get();
        db.prepare("INSERT INTO sensor_producers VALUES ('p-scope-err', 'node-a', 'other-terra', 'other-label', 100)").run();
        db.prepare('INSERT INTO sensor_logical_memberships VALUES (?,?,?,?,?,?)').run(series.series_id, 'p-scope-err', 'terra', 'temp', 'assignment', 100);
        expect(() => validateV10(db)).toThrow(/membership scope mismatch with sensor_producers/);
        db.close();
      }

      // 4. Missing logical series membership
      {
        const db = makeV10Db();
        db.prepare("INSERT INTO sensor_producers VALUES ('p-unlinked', 'node-a', 'terra', 'extra-label', 100)").run();
        expect(() => validateV10(db)).toThrow(/Producer p-unlinked missing logical series membership/);
        db.close();
      }
    });
  });

});
