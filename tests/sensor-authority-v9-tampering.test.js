'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const { v7Database, hex } = require('./helpers/sensor-authority-v8-fixture');
const { migrateV7ToV8, validateV8 } = require('../lib/sensor-authority-schema-v8');
const {
  V9_OBJECTS,
  migrateV8ToV9,
  validateV9,
  schemaFingerprint,
  expectedV9Fingerprint,
  isV9
} = require('../lib/sensor-authority-schema-v9');
const {
  openSensorAuthorityStoreV9,
  openSensorAuthorityStoreReadOnlyV9,
  openSensorAuthorityStoreWritableV9,
  migrateSensorAuthorityStoreV8ToV9,
  openSensorAuthorityRequestV9
} = require('../lib/sensor-authority-store-v9');
const { deterministicSeriesId } = require('../lib/sensor-logical-series-canonical');

function v8Database(options) {
  const db = v7Database(options);
  migrateV7ToV8(db);
  return db;
}

test('validateV9 rejects various database tampering scenarios', () => {
  // Test tampering on copies
  const makeDb = () => {
    const db = v8Database();
    migrateV8ToV9(db);
    return db;
  };

  // 1. Invalid user_version
  {
    const db = makeDb();
    db.pragma('user_version = 8');
    expect(() => validateV9(db)).toThrow(/Sensor authority schema is not V9/);
    db.close();
  }

  // 2. Active series without active capture generation
  {
    const db = makeDb();
    db.prepare("UPDATE sensor_generations SET state='retired'").run();
    expect(() => validateV9(db)).toThrow(/Active series .* has no active capture generations/);
    db.close();
  }

  // 3. Current series name not reserved
  {
    const db = makeDb();
    const series = db.prepare('SELECT series_id FROM sensor_logical_series LIMIT 1').get();
    db.prepare("UPDATE sensor_logical_series SET name='Unreserved' WHERE series_id=?").run(series.series_id);
    expect(() => validateV9(db)).toThrow(/current name 'Unreserved' is not reserved/);
    db.close();
  }

  // 4. Producer missing logical membership
  {
    const db = makeDb();
    db.prepare("INSERT INTO sensor_producers VALUES ('orphan-p', 'node-1', 'terra', 'extra', 100)").run();
    expect(() => validateV9(db)).toThrow(/Producer orphan-p missing logical series membership/);
    db.close();
  }

  // 5. Name event entry_sha256 mismatch
  {
    const db = makeDb();
    const series = db.prepare('SELECT series_id FROM sensor_logical_series LIMIT 1').get();
    db.prepare('INSERT INTO sensor_logical_name_events VALUES (?,?,?,?,?,?,?,?,?,?)').run(
      'evt-x', 'op-x', series.series_id, 'temp', 'new-temp', 1, 2, hex('a'), 100, hex('a')
    );
    expect(() => validateV9(db)).toThrow(/entry_sha256 mismatch/);
    db.close();
  }

  // 6. Name event chain broken
  {
    const db = makeDb();
    const series = db.prepare('SELECT series_id FROM sensor_logical_series LIMIT 1').get();
    const { canonicalBytes, sha256 } = require('../lib/sensor-logical-series-canonical');
    const p1 = {
      event_id: 'evt-1',
      operation_id: '11111111-1111-4111-8111-111111111111',
      series_id: series.series_id,
      prior_name: 'temp',
      new_name: 'basking',
      prior_version: 2, // broken: should be 1
      new_version: 3,
      request_sha256: hex('a'),
      created_at_ms: 100
    };
    const hash1 = sha256(canonicalBytes(p1));
    db.prepare('INSERT INTO sensor_logical_name_events VALUES (?,?,?,?,?,?,?,?,?,?)').run(
      p1.event_id, p1.operation_id, p1.series_id, p1.prior_name, p1.new_name, p1.prior_version, p1.new_version, p1.request_sha256, p1.created_at_ms, hash1
    );
    expect(() => validateV9(db)).toThrow(/event chain must start at prior_version 1/);
    db.close();
  }

  // 6b. Name event chain version broken at second event
  {
    const db = makeDb();
    const series = db.prepare('SELECT series_id FROM sensor_logical_series LIMIT 1').get();
    const { canonicalBytes, sha256 } = require('../lib/sensor-logical-series-canonical');
    const event = overrides => {
      const p = {
        event_id: overrides.event_id, operation_id: overrides.operation_id, series_id: series.series_id,
        prior_name: overrides.prior_name, new_name: overrides.new_name, prior_version: overrides.prior_version,
        new_version: overrides.new_version, request_sha256: hex('a'), created_at_ms: 100
      };
      return { ...p, hash: sha256(canonicalBytes(p)) };
    };
    const e1 = event({ event_id: 'evt-a', operation_id: 'aaaa4444-4444-4444-8444-444444444444', prior_name: 'temp', new_name: 'mid', prior_version: 1, new_version: 2 });
    const e2 = event({ event_id: 'evt-b', operation_id: 'aaaa5555-5555-4555-8555-555555555555', prior_name: 'mid', new_name: 'final', prior_version: 3, new_version: 4 });
    const ins = db.prepare('INSERT INTO sensor_logical_name_events VALUES (?,?,?,?,?,?,?,?,?,?)');
    ins.run(e1.event_id, e1.operation_id, e1.series_id, e1.prior_name, e1.new_name, e1.prior_version, e1.new_version, e1.request_sha256, e1.created_at_ms, e1.hash);
    ins.run(e2.event_id, e2.operation_id, e2.series_id, e2.prior_name, e2.new_name, e2.prior_version, e2.new_version, e2.request_sha256, e2.created_at_ms, e2.hash);
    expect(() => validateV9(db)).toThrow(/event chain version broken/);
    db.close();
  }

  // 6c. Name event chain name broken at second event
  {
    const db = makeDb();
    const series = db.prepare('SELECT series_id FROM sensor_logical_series LIMIT 1').get();
    const { canonicalBytes, sha256 } = require('../lib/sensor-logical-series-canonical');
    const event = overrides => {
      const p = {
        event_id: overrides.event_id, operation_id: overrides.operation_id, series_id: series.series_id,
        prior_name: overrides.prior_name, new_name: overrides.new_name, prior_version: overrides.prior_version,
        new_version: overrides.new_version, request_sha256: hex('a'), created_at_ms: 100
      };
      return { ...p, hash: sha256(canonicalBytes(p)) };
    };
    const e1 = event({ event_id: 'evt-c', operation_id: 'aaaa6666-6666-4666-8666-666666666666', prior_name: 'temp', new_name: 'mid', prior_version: 1, new_version: 2 });
    const e2 = event({ event_id: 'evt-d', operation_id: 'aaaa7777-7777-4777-8777-777777777777', prior_name: 'WRONG', new_name: 'final', prior_version: 2, new_version: 3 });
    const ins = db.prepare('INSERT INTO sensor_logical_name_events VALUES (?,?,?,?,?,?,?,?,?,?)');
    ins.run(e1.event_id, e1.operation_id, e1.series_id, e1.prior_name, e1.new_name, e1.prior_version, e1.new_version, e1.request_sha256, e1.created_at_ms, e1.hash);
    ins.run(e2.event_id, e2.operation_id, e2.series_id, e2.prior_name, e2.new_name, e2.prior_version, e2.new_version, e2.request_sha256, e2.created_at_ms, e2.hash);
    expect(() => validateV9(db)).toThrow(/event chain name broken/);
    db.close();
  }

  // 7. Intent canonical validation
  {
    const db = makeDb();
    const series = db.prepare('SELECT series_id FROM sensor_logical_series LIMIT 1').get();
    const map = db.prepare('SELECT node_version FROM sensor_assignment_node_maps WHERE node_id=?').get('node-a');
    const opId1 = '55555555-5555-4555-8555-555555555555';
    const reqDoc1 = require('../lib/sensor-assignment-canonical').canonicalRequest({
      operation_id: opId1,
      node_id: 'node-a',
      base_version: map.node_version,
      intent: 'save',
      history_policy: 'preserve',
      probes: [{ channel: 0, terrarium: 'terra', label: 'temp' }],
      reset_scopes: [],
      confirm_remove_all: false
    });
    db.prepare('INSERT INTO sensor_assignment_requests VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(
      opId1, 'node-a', map.node_version, 'save', 'preserve', 0, reqDoc1.bytes, reqDoc1.sha256, 'no_change', map.node_version, null, 100
    );
    db.prepare('INSERT INTO sensor_assignment_request_probes VALUES (?,?,?,?)').run(opId1, 0, 'terra', 'temp');

    const { canonicalLogicalAssignment, canonicalLogicalReassignment, canonicalLogicalMoveDestination } = require('../lib/sensor-logical-series-canonical');
    const docAssign = canonicalLogicalAssignment({
      operation_id: opId1, node_id: 'node-a', base_version: map.node_version, destination: { channel: 1, terrarium: 'terra', name: 'Ambient', purpose: 'Ambient temp' }
    });

    // Corrupt intent hash inserted
    db.prepare('INSERT INTO sensor_logical_intents VALUES (?,?,?,?,?,?)').run(
      opId1, 'sensor-logical-assignment-v1', docAssign.bytes, hex('f'), docAssign.value.series_id, 100
    );
    expect(() => validateV9(db)).toThrow(/Invalid sensor_logical_intents BLOB hash/);

    db.close();
  }

  // Valid reassignment and move intents
  {
    const db = makeDb();
    const series = db.prepare('SELECT series_id FROM sensor_logical_series LIMIT 1').get();
    const map = db.prepare('SELECT node_version FROM sensor_assignment_node_maps WHERE node_id=?').get('node-a');
    const { canonicalLogicalReassignment, canonicalLogicalMoveDestination } = require('../lib/sensor-logical-series-canonical');

    const opId2 = '66666666-6666-4666-8666-666666666666';
    const reqDoc2 = require('../lib/sensor-assignment-canonical').canonicalRequest({
      operation_id: opId2, node_id: 'node-a', base_version: map.node_version, intent: 'save', history_policy: 'preserve', probes: [{ channel: 0, terrarium: 'terra', label: 'temp' }], reset_scopes: [], confirm_remove_all: false
    });
    db.prepare('INSERT INTO sensor_assignment_requests VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(
      opId2, 'node-a', map.node_version, 'save', 'preserve', 0, reqDoc2.bytes, reqDoc2.sha256, 'no_change', map.node_version, null, 100
    );
    db.prepare('INSERT INTO sensor_assignment_request_probes VALUES (?,?,?,?)').run(opId2, 0, 'terra', 'temp');
    const docReassign = canonicalLogicalReassignment({
      operation_id: opId2, node_id: 'node-a', base_version: map.node_version, source: { terrarium: 'terra', label: 'temp' }, destination: { channel: 1, terrarium: 'terra', name: 'Ambient', purpose: 'Ambient temp' }, confirm_remove_all: false
    });
    db.prepare('INSERT INTO sensor_logical_intents VALUES (?,?,?,?,?,?)').run(
      opId2, 'sensor-logical-reassignment-v1', docReassign.bytes, docReassign.sha256, docReassign.value.series_id, 100
    );

    const opId3 = '77777777-7777-4777-8777-777777777777';
    const reqDoc3 = require('../lib/sensor-assignment-canonical').canonicalRequest({
      operation_id: opId3, node_id: 'node-a', base_version: map.node_version, intent: 'save', history_policy: 'preserve', probes: [{ channel: 0, terrarium: 'terra', label: 'temp' }], reset_scopes: [], confirm_remove_all: false
    });
    db.prepare('INSERT INTO sensor_assignment_requests VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(
      opId3, 'node-a', map.node_version, 'save', 'preserve', 0, reqDoc3.bytes, reqDoc3.sha256, 'no_change', map.node_version, null, 100
    );
    db.prepare('INSERT INTO sensor_assignment_request_probes VALUES (?,?,?,?)').run(opId3, 0, 'terra', 'temp');
    const docMove = canonicalLogicalMoveDestination({
      operation_id: opId3, node_id: 'node-a', base_version: map.node_version, series_id: series.series_id, terrarium: 'terra', channel: 1
    });
    db.prepare('INSERT INTO sensor_logical_intents VALUES (?,?,?,?,?,?)').run(
      opId3, 'sensor-logical-move-destination-v1', docMove.bytes, docMove.sha256, docMove.value.series_id, 100
    );

    validateV9(db);
    db.close();
  }

  // 8. Staged series without unresolved operation
  {
    const db = makeDb();
    db.prepare("INSERT INTO sensor_logical_series VALUES ('series-staged', 'terra', 'label', 'name', 'purpose', 1, 'staged', 100, 100)").run();
    expect(() => validateV9(db)).toThrow(/Staged series .* has no unresolved operation/);
    db.close();
  }

  // 9. Rename request consistency
  {
    const db = makeDb();
    const series = db.prepare('SELECT series_id FROM sensor_logical_series LIMIT 1').get();
    db.prepare("INSERT INTO sensor_logical_rename_requests VALUES ('op-rr', ?, ?, 'renamed', 'New Name', 2, 100)").run(series.series_id, hex('d'));
    expect(() => validateV9(db)).toThrow(/marked renamed but missing matching name event/);
    db.close();
  }

  // 9b. Intent blob not valid JSON
  {
    const db = makeDb();
    const map = db.prepare('SELECT node_version FROM sensor_assignment_node_maps WHERE node_id=?').get('node-a');
    const opId = 'aaaa1111-1111-4111-8111-111111111111';
    const reqDoc = require('../lib/sensor-assignment-canonical').canonicalRequest({
      operation_id: opId, node_id: 'node-a', base_version: map.node_version, intent: 'save', history_policy: 'preserve', probes: [{ channel: 0, terrarium: 'terra', label: 'temp' }], reset_scopes: [], confirm_remove_all: false
    });
    db.prepare('INSERT INTO sensor_assignment_requests VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(
      opId, 'node-a', map.node_version, 'save', 'preserve', 0, reqDoc.bytes, reqDoc.sha256, 'no_change', map.node_version, null, 100
    );
    db.prepare('INSERT INTO sensor_assignment_request_probes VALUES (?,?,?,?)').run(opId, 0, 'terra', 'temp');
    const badBlob = Buffer.from('not-json');
    db.prepare('INSERT INTO sensor_logical_intents VALUES (?,?,?,?,?,?)').run(
      opId, 'sensor-logical-assignment-v1', badBlob, require('crypto').createHash('sha256').update(badBlob).digest('hex'), 'series-x', 100
    );
    expect(() => validateV9(db)).toThrow(/Intent blob is not valid JSON/);
    db.close();
  }

  // 9c. Intent blob not canonical
  {
    const db = makeDb();
    const map = db.prepare('SELECT node_version FROM sensor_assignment_node_maps WHERE node_id=?').get('node-a');
    const opId = 'aaaa2222-2222-4222-8222-222222222222';
    const reqDoc = require('../lib/sensor-assignment-canonical').canonicalRequest({
      operation_id: opId, node_id: 'node-a', base_version: map.node_version, intent: 'save', history_policy: 'preserve', probes: [{ channel: 0, terrarium: 'terra', label: 'temp' }], reset_scopes: [], confirm_remove_all: false
    });
    db.prepare('INSERT INTO sensor_assignment_requests VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(
      opId, 'node-a', map.node_version, 'save', 'preserve', 0, reqDoc.bytes, reqDoc.sha256, 'no_change', map.node_version, null, 100
    );
    db.prepare('INSERT INTO sensor_assignment_request_probes VALUES (?,?,?,?)').run(opId, 0, 'terra', 'temp');
    const nonCanonical = Buffer.from(JSON.stringify({ foo: 1 }));
    db.prepare('INSERT INTO sensor_logical_intents VALUES (?,?,?,?,?,?)').run(
      opId, 'sensor-logical-assignment-v1', nonCanonical, require('crypto').createHash('sha256').update(nonCanonical).digest('hex'), 'series-x', 100
    );
    expect(() => validateV9(db)).toThrow(/Intent blob is not canonical/);
    db.close();
  }

  // 9d. Non-active series with active capture generations
  {
    const db = makeDb();
    db.prepare("UPDATE sensor_logical_series SET status='retired'").run();
    expect(() => validateV9(db)).toThrow(/with active capture generations has status retired/);
    db.close();
  }

  // 9e. Series current state does not match end of name event chain
  {
    const db = makeDb();
    const series = db.prepare('SELECT series_id FROM sensor_logical_series LIMIT 1').get();
    const { canonicalBytes, sha256 } = require('../lib/sensor-logical-series-canonical');
    const payload = {
      event_id: 'evt-end', operation_id: 'aaaa3333-3333-4333-8333-333333333333', series_id: series.series_id,
      prior_name: 'temp', new_name: 'X', prior_version: 1, new_version: 2, request_sha256: hex('a'), created_at_ms: 100
    };
    const hash1 = sha256(canonicalBytes(payload));
    db.prepare('INSERT INTO sensor_logical_name_events VALUES (?,?,?,?,?,?,?,?,?,?)').run(
      payload.event_id, payload.operation_id, payload.series_id, payload.prior_name, payload.new_name, payload.prior_version, payload.new_version, payload.request_sha256, payload.created_at_ms, hash1
    );
    expect(() => validateV9(db)).toThrow(/current state does not match end of name event chain/);
    db.close();
  }

  // 9f. Membership scope mismatch
  {
    const db = makeDb();
    const series = db.prepare('SELECT series_id FROM sensor_logical_series LIMIT 1').get();
    db.prepare('INSERT INTO sensor_logical_memberships VALUES (?,?,?,?,?,?)').run(
      series.series_id, 'producer-mismatch', 'other-terra', 'temp', 'assignment', 100
    );
    expect(() => validateV9(db)).toThrow(/Membership scope mismatch/);
    db.close();
  }

  // 9g. Producer membership scope mismatch with sensor_producers
  {
    const db = makeDb();
    const series = db.prepare('SELECT series_id FROM sensor_logical_series LIMIT 1').get();
    db.prepare("INSERT INTO sensor_producers VALUES ('producer-other', 'node-other', 'other-terra', 'other', 100)").run();
    db.prepare('INSERT INTO sensor_logical_memberships VALUES (?,?,?,?,?,?)').run(
      series.series_id, 'producer-other', 'terra', 'temp', 'assignment', 100
    );
    expect(() => validateV9(db)).toThrow(/membership scope mismatch with sensor_producers/);
    db.close();
  }

  // 9h. Foreign-key integrity failure
  {
    const db = makeDb();
    db.pragma('foreign_keys=OFF');
    db.prepare("INSERT INTO sensor_assignment_scope_reservations VALUES ('terra', 'temp', 'missing-operation', 100)").run();
    expect(() => validateV9(db)).toThrow(/Sensor authority integrity check failed/);
    db.close();
  }

  // 9i. Unexpected / invalid / missing V9 object
  {
    const db = makeDb();
    db.exec('CREATE TABLE extra_object (id INTEGER)');
    expect(() => validateV9(db)).toThrow(/Unexpected V9 object/);
    db.close();
  }
  {
    const db = makeDb();
    db.exec('DROP TRIGGER sensor_logical_series_no_delete');
    db.exec("CREATE TRIGGER sensor_logical_series_no_delete BEFORE DELETE ON sensor_logical_series BEGIN SELECT RAISE(ABORT,'changed'); END");
    expect(() => validateV9(db)).toThrow(/Invalid V9 object/);
    db.close();
  }
  {
    const db = makeDb();
    db.exec('DROP INDEX sensor_logical_series_scope');
    expect(() => validateV9(db)).toThrow(/Missing V9 object/);
    db.close();
  }

  // 9j. Intent references missing request
  {
    const db = makeDb();
    db.pragma('foreign_keys=OFF');
    const blob = Buffer.from('{}');
    db.prepare('INSERT INTO sensor_logical_intents VALUES (?,?,?,?,?,?)').run(
      'op-no-req', 'sensor-logical-assignment-v1', blob, require('crypto').createHash('sha256').update(blob).digest('hex'), 'series-x', 100
    );
    expect(() => validateV9(db)).toThrow(/Intent references missing request/);
    db.close();
  }

  // 9k. Intent blob bytes mismatch canonical format
  {
    const db = makeDb();
    const map = db.prepare('SELECT node_version FROM sensor_assignment_node_maps WHERE node_id=?').get('node-a');
    const opId = 'bbbb1111-1111-4111-8111-111111111111';
    const reqDoc = require('../lib/sensor-assignment-canonical').canonicalRequest({
      operation_id: opId, node_id: 'node-a', base_version: map.node_version, intent: 'save', history_policy: 'preserve', probes: [{ channel: 0, terrarium: 'terra', label: 'temp' }], reset_scopes: [], confirm_remove_all: false
    });
    db.prepare('INSERT INTO sensor_assignment_requests VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(
      opId, 'node-a', map.node_version, 'save', 'preserve', 0, reqDoc.bytes, reqDoc.sha256, 'no_change', map.node_version, null, 100
    );
    db.prepare('INSERT INTO sensor_assignment_request_probes VALUES (?,?,?,?)').run(opId, 0, 'terra', 'temp');
    const docAssign = require('../lib/sensor-logical-series-canonical').canonicalLogicalAssignment({
      operation_id: opId, node_id: 'node-a', base_version: map.node_version, destination: { channel: 1, terrarium: 'terra', name: 'Ambient', purpose: 'Ambient temp' }
    });
    const spaced = Buffer.from(JSON.stringify(docAssign.value, null, 2));
    db.prepare('INSERT INTO sensor_logical_intents VALUES (?,?,?,?,?,?)').run(
      opId, 'sensor-logical-assignment-v1', spaced, require('crypto').createHash('sha256').update(spaced).digest('hex'), docAssign.value.series_id, 100
    );
    expect(() => validateV9(db)).toThrow(/Intent blob bytes mismatch canonical format/);
    db.close();
  }

  // 9l. Intent series_id mismatch
  {
    const db = makeDb();
    const map = db.prepare('SELECT node_version FROM sensor_assignment_node_maps WHERE node_id=?').get('node-a');
    const opId = 'bbbb2222-2222-4222-8222-222222222222';
    const reqDoc = require('../lib/sensor-assignment-canonical').canonicalRequest({
      operation_id: opId, node_id: 'node-a', base_version: map.node_version, intent: 'save', history_policy: 'preserve', probes: [{ channel: 0, terrarium: 'terra', label: 'temp' }], reset_scopes: [], confirm_remove_all: false
    });
    db.prepare('INSERT INTO sensor_assignment_requests VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(
      opId, 'node-a', map.node_version, 'save', 'preserve', 0, reqDoc.bytes, reqDoc.sha256, 'no_change', map.node_version, null, 100
    );
    db.prepare('INSERT INTO sensor_assignment_request_probes VALUES (?,?,?,?)').run(opId, 0, 'terra', 'temp');
    const docAssign = require('../lib/sensor-logical-series-canonical').canonicalLogicalAssignment({
      operation_id: opId, node_id: 'node-a', base_version: map.node_version, destination: { channel: 1, terrarium: 'terra', name: 'Ambient', purpose: 'Ambient temp' }
    });
    db.prepare('INSERT INTO sensor_logical_intents VALUES (?,?,?,?,?,?)').run(
      opId, 'sensor-logical-assignment-v1', docAssign.bytes, docAssign.sha256, 'different-series', 100
    );
    expect(() => validateV9(db)).toThrow(/Intent series_id mismatch/);
    db.close();
  }

  // 9m. Series forbidden heater name, updated before created, reservation/name-event/membership/rename-request references
  {
    const db = makeDb();
    db.prepare("UPDATE sensor_logical_series SET name='heater'").run();
    expect(() => validateV9(db)).toThrow(/forbidden name 'heater'/);
    db.close();
  }
  {
    const db = makeDb();
    db.prepare("UPDATE sensor_logical_series SET updated_at_ms=0").run();
    expect(() => validateV9(db)).toThrow(/updated_at_ms is before created_at_ms/);
    db.close();
  }
  {
    const db = makeDb();
    const series = db.prepare('SELECT series_id FROM sensor_logical_series LIMIT 1').get();
    db.prepare("INSERT INTO sensor_logical_name_reservations VALUES ('terra', 'heater', ?, 100)").run(series.series_id);
    expect(() => validateV9(db)).toThrow(/forbidden name 'heater'/);
    db.close();
  }
  {
    const db = makeDb();
    db.pragma('foreign_keys=OFF');
    db.prepare("INSERT INTO sensor_logical_name_reservations VALUES ('terra', 'missing-name', 'series-missing', 100)").run();
    expect(() => validateV9(db)).toThrow(/Reservation references missing series/);
    db.close();
  }
  {
    const db = makeDb();
    const series = db.prepare('SELECT series_id FROM sensor_logical_series LIMIT 1').get();
    db.prepare("INSERT INTO sensor_logical_name_reservations VALUES ('other-terra', 'other-name', ?, 100)").run(series.series_id);
    expect(() => validateV9(db)).toThrow(/does not match series terrarium/);
    db.close();
  }

  // 9n. Name event references missing series / non-consecutive version
  {
    const db = makeDb();
    db.pragma('foreign_keys=OFF');
    const { canonicalBytes, sha256 } = require('../lib/sensor-logical-series-canonical');
    const payload = { event_id: 'evt-orphan', operation_id: 'bbbb3333-3333-4333-8333-333333333333', series_id: 'series-missing', prior_name: 'a', new_name: 'b', prior_version: 1, new_version: 2, request_sha256: hex('a'), created_at_ms: 100 };
    const hash1 = sha256(canonicalBytes(payload));
    db.prepare('INSERT INTO sensor_logical_name_events VALUES (?,?,?,?,?,?,?,?,?,?)').run(
      payload.event_id, payload.operation_id, payload.series_id, payload.prior_name, payload.new_name, payload.prior_version, payload.new_version, payload.request_sha256, payload.created_at_ms, hash1
    );
    expect(() => validateV9(db)).toThrow(/references missing series/);
    db.close();
  }
  {
    const db = makeDb();
    const series = db.prepare('SELECT series_id FROM sensor_logical_series LIMIT 1').get();
    const { canonicalBytes, sha256 } = require('../lib/sensor-logical-series-canonical');
    const payload = { event_id: 'evt-skip', operation_id: 'bbbb4444-4444-4444-8444-444444444444', series_id: series.series_id, prior_name: 'temp', new_name: 'skip', prior_version: 1, new_version: 3, request_sha256: hex('a'), created_at_ms: 100 };
    const hash1 = sha256(canonicalBytes(payload));
    db.prepare('INSERT INTO sensor_logical_name_events VALUES (?,?,?,?,?,?,?,?,?,?)').run(
      payload.event_id, payload.operation_id, payload.series_id, payload.prior_name, payload.new_name, payload.prior_version, payload.new_version, payload.request_sha256, payload.created_at_ms, hash1
    );
    expect(() => validateV9(db)).toThrow(/non-consecutive version/);
    db.close();
  }

  // 9o. Series with name_version > 1 but no name events
  {
    const db = makeDb();
    db.prepare("UPDATE sensor_logical_series SET name_version=2").run();
    expect(() => validateV9(db)).toThrow(/has no name events/);
    db.close();
  }

  // 9p. Rename request references missing series / membership references missing series
  {
    const db = makeDb();
    db.pragma('foreign_keys=OFF');
    db.prepare("INSERT INTO sensor_logical_rename_requests VALUES ('op-rr-missing', 'series-missing', ?, 'no_change', 'name', 1, 100)").run(hex('d'));
    expect(() => validateV9(db)).toThrow(/Rename request references missing series/);
    db.close();
  }
  {
    const db = makeDb();
    db.pragma('foreign_keys=OFF');
    db.prepare("INSERT INTO sensor_logical_memberships VALUES ('series-missing', 'producer-m', 'terra', 'temp', 'assignment', 100)").run();
    expect(() => validateV9(db)).toThrow(/Membership references missing series/);
    db.close();
  }

  // 10. Legacy authority endpoints and uncommitted ingest fail closed under V9
  {
    const db = makeDb();
    const { createSensorAuthorityService } = require('../lib/services/sensor-authority');
    const service = createSensorAuthorityService({
      config: { enabled: true, runtimeSchema: 'v9' },
      openStore: () => db,
      hashPayload: () => hex('0'),
      validateTerrarium: () => true
    });

    // 1. Legacy registerProducer fails closed under V9
    expect(() => service.registerProducer({
      producerId: 'producer-legacy',
      nodeId: 'node-a',
      terrariumId: 'terra',
      label: 'temp',
      generationId: 'gen-legacy',
      fence: 2
    })).toThrow(expect.objectContaining({ code: 'SENSOR_V9_LEGACY_PRODUCER_FORBIDDEN' }));

    // 2. Legacy stageGeneration fails closed under V9
    expect(() => service.stageGeneration({
      producerId: 'producer-a',
      nodeId: 'node-a',
      terrariumId: 'terra',
      label: 'temp',
      generationId: 'gen-staged',
      fence: 2,
      config: { revisionId: 'cfg-1', terrariumId: 'terra', label: 'temp', payloadJson: '{}', payloadHash: hex('1') },
      calibration: { revisionId: 'cal-1', terrariumId: 'terra', label: 'temp', payloadJson: '{}', payloadHash: hex('2') }
    })).toThrow(expect.objectContaining({ code: 'SENSOR_V9_LEGACY_STAGING_FORBIDDEN' }));

    // 3. Ingest authorization without logical membership fails closed
    const { createSensorAssignmentDomain } = require('../lib/sensor-assignment-domain');
    const domain = createSensorAssignmentDomain({ database: db });

    // Add a producer without adding logical membership
    db.prepare("INSERT INTO sensor_producers VALUES ('unlinked-producer', 'node-a', 'terra', 'unlinked', 100)").run();
    db.prepare("INSERT INTO sensor_generations VALUES ('unlinked-producer', 'unlinked-gen', 'terra', 'unlinked', 1, 'active', 'capture', 100)").run();
    db.prepare("INSERT INTO sensor_config_revisions VALUES ('cfg-u', 'terra', 'unlinked', '{}', ?, 100)").run(hex('c'));
    db.prepare("INSERT INTO sensor_calibration_revisions VALUES ('cal-u', 'terra', 'unlinked', '{}', ?, 100)").run(hex('d'));
    db.prepare("INSERT INTO sensor_generation_revisions VALUES ('unlinked-producer', 'unlinked-gen', 'cfg-u', 'cal-u', 100)").run();
    db.prepare("INSERT INTO sensor_provisioning_acknowledgments VALUES ('unlinked-producer', 'unlinked-gen', 'node-a', 'terra', 'unlinked', 1, 'cfg-u', 'cal-u', 100)").run();

    expect(() => domain.authorizeIngestInTransaction({
      producerId: 'unlinked-producer',
      generationId: 'unlinked-gen',
      nodeId: 'node-a',
      terrariumId: 'terra',
      label: 'unlinked',
      fence: 1,
      events: [{ config_revision_id: 'cfg-u', calibration_revision_id: 'cal-u', sequence: 1, payloadHash: hex('e') }]
    })).toThrow(expect.objectContaining({ code: 'SENSOR_BATCH_UNAUTHORIZED' }));

    // 4. Immutability triggers abort deletion of active/committed logical series and memberships
    const activeSeries = db.prepare("SELECT series_id FROM sensor_logical_series WHERE status='active' LIMIT 1").get();
    expect(() => db.prepare('DELETE FROM sensor_logical_series WHERE series_id=?').run(activeSeries.series_id)).toThrow(/immutable/);
    expect(() => db.prepare('DELETE FROM sensor_logical_name_reservations WHERE series_id=?').run(activeSeries.series_id)).toThrow(/immutable/);
    expect(() => db.prepare("DELETE FROM sensor_logical_memberships WHERE reason='v9_seed'").run()).toThrow(/immutable/);

    db.close();
  }
});

test('store permissions and request opener error branches', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sensor-auth-store-errors-'));
  const dbPath = path.join(tempDir, 'sensor-authority.db');

  expect(() => openSensorAuthorityStoreV9({ dbPath: 'relative/path', Database, fs })).toThrow(/must be absolute/);
  expect(() => openSensorAuthorityStoreV9({ dbPath: '/missing/dir/sensor-authority.db', Database, fs })).toThrow();
  expect(() => openSensorAuthorityStoreV9({ dbPath: path.join(tempDir, 'does-not-exist.db'), Database, fs })).toThrow(/must already exist/);
  expect(() => openSensorAuthorityRequestV9({})).toThrow(/dependencies are required/);

  // Build a real V9 database file
  const db = new Database(dbPath);
  db.exec(require('../lib/sensor-authority-schema').V7_SCHEMA);
  db.pragma('user_version = 7');
  db.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)').run('p-1', 'node-1', 'terra', 'temp', 1);
  db.prepare('INSERT INTO sensor_node_credentials VALUES (?,?,?,?,?)').run('cred-1', 'node-1', 'active', 1, null);
  const cfg = Buffer.from('{"channel":0,"terrarium":"terra","label":"temp"}');
  const cal = Buffer.from('{"temp_offset_c":0,"humidity_offset_pct":0}');
  const hash = v => crypto.createHash('sha256').update(v).digest('hex');
  db.prepare('INSERT INTO sensor_config_revisions VALUES (?,?,?,?,?,?)').run('c-1', 'terra', 'temp', cfg.toString(), hash(cfg), 1);
  db.prepare('INSERT INTO sensor_calibration_revisions VALUES (?,?,?,?,?,?)').run('ca-1', 'terra', 'temp', cal.toString(), hash(cal), 1);
  db.prepare('INSERT INTO sensor_generations VALUES (?,?,?,?,?,?,?,?)').run('p-1', 'g-1', 'terra', 'temp', 1, 'active', 'capture', 1);
  db.prepare('INSERT INTO sensor_generation_revisions VALUES (?,?,?,?,?)').run('p-1', 'g-1', 'c-1', 'ca-1', 1);
  db.prepare('INSERT INTO sensor_provisioning_acknowledgments VALUES (?,?,?,?,?,?,?,?,?)').run('p-1', 'g-1', 'node-1', 'terra', 'temp', 1, 'c-1', 'ca-1', 1);
  migrateV7ToV8(db);
  db.close();
  fs.chmodSync(dbPath, 0o600);
  fs.chmodSync(tempDir, 0o700);
  migrateSensorAuthorityStoreV8ToV9({ dbPath, Database, fs }).close();

  // Sidecar symlink rejected
  fs.symlinkSync(dbPath, `${dbPath}-wal`);
  expect(() => openSensorAuthorityStoreV9({ dbPath, Database, fs })).toThrow(/sidecar is unsafe/);
  fs.rmSync(`${dbPath}-wal`);

  // Request opener permission mismatch (directory mode)
  fs.chmodSync(tempDir, 0o755);
  expect(() => openSensorAuthorityRequestV9({ dbPath, Database, fs })).toThrow(/permissions are not exact/);
  fs.chmodSync(tempDir, 0o700);

  // Request opener sidecar permission mismatch
  fs.writeFileSync(`${dbPath}-wal`, '', { mode: 0o644 });
  expect(() => openSensorAuthorityRequestV9({ dbPath, Database, fs })).toThrow(/sidecar permissions are not exact/);
  fs.rmSync(`${dbPath}-wal`);

  // Request opener rejects a non-V9 database
  const v8DbPath = path.join(tempDir, 'v8.db');
  const v8db = new Database(v8DbPath);
  v8db.exec(require('../lib/sensor-authority-schema').V7_SCHEMA);
  v8db.pragma('user_version = 7');
  v8db.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)').run('p-1', 'node-1', 'terra', 'temp', 1);
  migrateV7ToV8(v8db);
  v8db.close();
  fs.chmodSync(v8DbPath, 0o600);
  expect(() => openSensorAuthorityRequestV9({ dbPath: v8DbPath, Database, fs })).toThrow(/not V9/);

  fs.rmSync(tempDir, { recursive: true, force: true });
});

test('store openers recover cleanly from injected fs failures', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sensor-auth-store-inject-'));
  const dbPath = path.join(tempDir, 'sensor-authority.db');

  const db = new Database(dbPath);
  db.exec(require('../lib/sensor-authority-schema').V7_SCHEMA);
  db.pragma('user_version = 7');
  db.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)').run('p-1', 'node-1', 'terra', 'temp', 1);
  db.prepare('INSERT INTO sensor_node_credentials VALUES (?,?,?,?,?)').run('cred-1', 'node-1', 'active', 1, null);
  const cfg = Buffer.from('{"channel":0,"terrarium":"terra","label":"temp"}');
  const cal = Buffer.from('{"temp_offset_c":0,"humidity_offset_pct":0}');
  const hash = v => crypto.createHash('sha256').update(v).digest('hex');
  db.prepare('INSERT INTO sensor_config_revisions VALUES (?,?,?,?,?,?)').run('c-1', 'terra', 'temp', cfg.toString(), hash(cfg), 1);
  db.prepare('INSERT INTO sensor_calibration_revisions VALUES (?,?,?,?,?,?)').run('ca-1', 'terra', 'temp', cal.toString(), hash(cal), 1);
  db.prepare('INSERT INTO sensor_generations VALUES (?,?,?,?,?,?,?,?)').run('p-1', 'g-1', 'terra', 'temp', 1, 'active', 'capture', 1);
  db.prepare('INSERT INTO sensor_generation_revisions VALUES (?,?,?,?,?)').run('p-1', 'g-1', 'c-1', 'ca-1', 1);
  db.prepare('INSERT INTO sensor_provisioning_acknowledgments VALUES (?,?,?,?,?,?,?,?,?)').run('p-1', 'g-1', 'node-1', 'terra', 'temp', 1, 'c-1', 'ca-1', 1);
  migrateV7ToV8(db);
  db.close();
  fs.chmodSync(dbPath, 0o600);
  fs.chmodSync(tempDir, 0o700);
  migrateSensorAuthorityStoreV8ToV9({ dbPath, Database, fs }).close();

  const eacces = () => { const e = new Error('boom'); e.code = 'EACCES'; return e; };

  // Non-ENOENT lstat error on the database file (existingFile rethrow)
  const lstatFailFs = { ...fs, lstatSync: p => { if (p === dbPath) throw eacces(); return fs.lstatSync(p); } };
  expect(() => openSensorAuthorityStoreV9({ dbPath, Database, fs: lstatFailFs })).toThrow(/boom/);

  // Sidecar exactMode rethrow (non-ENOENT chmod failure)
  const chmodFailFs = { ...fs, chmodSync: (p, mode) => { if (p === `${dbPath}-wal`) throw eacces(); return fs.chmodSync(p, mode); } };
  expect(() => openSensorAuthorityStoreV9({ dbPath, Database, fs: chmodFailFs })).toThrow(/boom/);

  // Read-only opener copy failure (copied.close + rethrow)
  const copyFailFs = { ...fs, copyFileSync: (src, dest, ...rest) => { if (src === dbPath) throw eacces(); return fs.copyFileSync(src, dest, ...rest); } };
  expect(() => openSensorAuthorityStoreReadOnlyV9({ dbPath, Database, fs: copyFailFs })).toThrow(/boom/);

  // Sidecar copy non-ENOENT rethrow in read-only store
  const copySidecarFailFs = { ...fs, copyFileSync: (src, dest, ...rest) => { if (src.endsWith('-wal')) throw eacces(); return fs.copyFileSync(src, dest, ...rest); } };
  fs.writeFileSync(`${dbPath}-wal`, 'wal-content');
  expect(() => openSensorAuthorityStoreReadOnlyV9({ dbPath, Database, fs: copySidecarFailFs })).toThrow(/boom/);
  fs.rmSync(`${dbPath}-wal`);

  // Dependencies validation
  expect(() => openSensorAuthorityStoreV9({})).toThrow(/dependencies/i);
  expect(() => openSensorAuthorityRequestV9({})).toThrow(/dependencies/i);

  // Directory is not a directory or symlink
  const notDirFs = { ...fs, lstatSync: p => { if (p === tempDir) return { isSymbolicLink: () => false, isDirectory: () => false }; return fs.lstatSync(p); } };
  expect(() => openSensorAuthorityStoreV9({ dbPath, Database, fs: notDirFs })).toThrow(/directory is unsafe/);

  // Database is not a file
  const notFileFs = { ...fs, lstatSync: p => { if (p === dbPath) return { isSymbolicLink: () => false, isFile: () => false }; return fs.lstatSync(p); } };
  expect(() => openSensorAuthorityStoreV9({ dbPath, Database, fs: notFileFs })).toThrow(/database path is unsafe/);

  // exactMode mismatch
  const badModeFs = { ...fs, lstatSync: p => {
    const real = fs.lstatSync(p);
    if (p === dbPath) {
      return { isSymbolicLink: () => false, isFile: () => true, isDirectory: () => false, mode: 0o100777 };
    }
    return real;
  } };
  expect(() => openSensorAuthorityStoreV9({ dbPath, Database, fs: badModeFs })).toThrow(/permissions are not exact/);

  // db.close on error in openSensorAuthorityStoreV9
  const trackingDb = [];
  function FailingDatabase(...args) {
    const instance = new Database(...args);
    trackingDb.push(instance);
    instance.pragma('foreign_keys=ON');
    instance.close();
    throw new Error('db open failed');
  }
  expect(() => openSensorAuthorityStoreV9({ dbPath, Database: FailingDatabase, fs })).toThrow(/db open failed/);

  // Read-only opener failure after copy (copied.close() covered)
  let copiedCount = 0;
  function FailSecondDb(...args) {
    copiedCount++;
    if (copiedCount === 2) throw new Error('second db open boom');
    return new Database(...args);
  }
  expect(() => openSensorAuthorityStoreReadOnlyV9({ dbPath, Database: FailSecondDb, fs })).toThrow(/second db open boom/);

  // Request opener with valid sidecar mode
  fs.writeFileSync(`${dbPath}-wal`, '', { mode: 0o600 });
  const reqDb = openSensorAuthorityRequestV9({ dbPath, Database, fs });
  expect(reqDb).toBeDefined();
  reqDb.close();
  try { fs.rmSync(`${dbPath}-wal`, { force: true }); } catch (_) {}

  // Request opener fingerprint mismatch
  const corruptFpDb = new Database(dbPath);
  corruptFpDb.exec("CREATE TABLE extra_table (x INT)");
  corruptFpDb.close();
  expect(() => openSensorAuthorityRequestV9({ dbPath, Database, fs })).toThrow(/fingerprint is invalid/);

  // Request opener integrity check failure
  const corruptDb = new Database(dbPath);
  corruptDb.exec("DROP TABLE extra_table");
  corruptDb.close();

  // Custom DB that fails quick_check or foreign_key_check
  function BadCheckDb(...args) {
    const instance = new Database(...args);
    const origPragma = instance.pragma.bind(instance);
    instance.pragma = (str, opts) => {
      if (str === 'quick_check') return 'corrupt';
      return origPragma(str, opts);
    };
    return instance;
  }
  expect(() => openSensorAuthorityRequestV9({ dbPath, Database: BadCheckDb, fs })).toThrow(/integrity check failed/);

  // Sidecar exactMode ENOENT is safely ignored
  const chmodEnoentFs = { ...fs, chmodSync: (p, mode) => {
    if (p.endsWith('-wal') || p.endsWith('-shm')) {
      const e = new Error('not found');
      e.code = 'ENOENT';
      throw e;
    }
    return fs.chmodSync(p, mode);
  } };
  openSensorAuthorityStoreV9({ dbPath, Database, fs: chmodEnoentFs }).close();

  // Read-only opener failure when copied is non-null (e.g. serialize throws)
  function SerializeFailDb(...args) {
    const instance = new Database(...args);
    if (!instance.readonly) {
      instance.serialize = () => { throw new Error('serialize boom'); };
    }
    return instance;
  }
  expect(() => openSensorAuthorityStoreReadOnlyV9({ dbPath, Database: SerializeFailDb, fs })).toThrow(/serialize boom/);

  // Request opener failure when Database constructor throws (db is undefined)
  function ThrowConstructorDb() {
    throw new Error('constructor boom');
  }
  expect(() => openSensorAuthorityRequestV9({ dbPath, Database: ThrowConstructorDb, fs })).toThrow(/constructor boom/);

  fs.rmSync(tempDir, { recursive: true, force: true });
});
