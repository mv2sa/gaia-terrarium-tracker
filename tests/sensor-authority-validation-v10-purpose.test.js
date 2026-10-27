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
  sha256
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

describe('sensor-authority-validation-v10 purpose requests and events', () => {
    test('rejects purpose event tampering and invalid event structures', () => {
      // 1. Purpose event references missing series
      {
        const db = makeV10Db();
        db.pragma('foreign_keys=OFF');
        db.exec('DROP TRIGGER sensor_logical_purpose_events_insert_guard');
        const evt = makePurposeEvent({ event_id: 'evt-miss-s', operation_id: '77777777-1111-4111-8111-111111111111', series_id: 'missing-s', prior_purpose: 'old', new_purpose: 'new', prior_version: 1, new_version: 2, request_sha256: hex('a'), created_at_ms: 100 });
        db.prepare('INSERT INTO sensor_logical_purpose_events VALUES (?,?,?,?,?,?,?,?,?,?)').run(evt.event_id, evt.operation_id, evt.series_id, evt.prior_purpose, evt.new_purpose, evt.prior_version, evt.new_version, evt.request_sha256, evt.created_at_ms, evt.entry_sha256);
        db.exec(V10_OBJECTS.sensor_logical_purpose_events_insert_guard);
        expect(() => validateV10(db)).toThrow(/Purpose event .* references missing series/);
        db.close();
      }

      // 2. Purpose event on staged series
      {
        const db = v9Database();
        const { createSensorAssignmentDomain } = require('../lib/sensor-assignment-domain');
        const domain = createSensorAssignmentDomain({ database: db, now: () => 100, randomUUID: () => 'staged-uuid' });
        const map = domain.getNodeMap('node-a');
        const staged = domain.assign({ operation_id: '77777777-2222-4222-8222-222222222222', node_id: 'node-a', base_version: map.node_version, destination: { channel: 1, terrarium: 'terra', name: 'Staged Series', purpose: 'staged-purpose' } });
        db.exec('DROP TRIGGER sensor_logical_series_immutable_fields');
        db.exec(`ALTER TABLE sensor_logical_series ADD COLUMN purpose_version INTEGER NOT NULL DEFAULT 1 CHECK(typeof(purpose_version)='integer' AND purpose_version BETWEEN 1 AND ${Number.MAX_SAFE_INTEGER})`);
        createV10Objects(db);
        db.pragma('user_version=10');
        db.pragma('foreign_keys=OFF');
        db.exec('DROP TRIGGER sensor_logical_purpose_events_insert_guard');
        const evt = makePurposeEvent({ event_id: 'evt-staged', operation_id: '77777777-2222-4222-8222-222222222222', series_id: staged.series_id, prior_purpose: 'old', new_purpose: 'new', prior_version: 1, new_version: 2, request_sha256: hex('a'), created_at_ms: 100 });
        db.prepare('INSERT INTO sensor_logical_purpose_events VALUES (?,?,?,?,?,?,?,?,?,?)').run(evt.event_id, evt.operation_id, evt.series_id, evt.prior_purpose, evt.new_purpose, evt.prior_version, evt.new_version, evt.request_sha256, evt.created_at_ms, evt.entry_sha256);
        db.exec(V10_OBJECTS.sensor_logical_purpose_events_insert_guard);
        expect(() => validateV10(db)).toThrow(/Staged series .* cannot have purpose events/);
        db.close();
      }

      // 3. Purpose event with invalid purpose text
      {
        const db = makeV10Db();
        const series = db.prepare('SELECT series_id FROM sensor_logical_series LIMIT 1').get();
        db.pragma('foreign_keys=OFF');
        db.exec('DROP TRIGGER sensor_logical_purpose_events_insert_guard');
        const evt = makePurposeEvent({ event_id: 'evt-bad-txt', operation_id: '77777777-3333-4333-8333-333333333333', series_id: series.series_id, prior_purpose: '  bad  ', new_purpose: 'new', prior_version: 1, new_version: 2, request_sha256: hex('a'), created_at_ms: 100 });
        db.prepare('INSERT INTO sensor_logical_purpose_events VALUES (?,?,?,?,?,?,?,?,?,?)').run(evt.event_id, evt.operation_id, evt.series_id, evt.prior_purpose, evt.new_purpose, evt.prior_version, evt.new_version, evt.request_sha256, evt.created_at_ms, evt.entry_sha256);
        db.exec(V10_OBJECTS.sensor_logical_purpose_events_insert_guard);
        expect(() => validateV10(db)).toThrow(/invalid purpose text/);
        db.close();
      }

      // 4. Series with purpose_version > 1 but no purpose events
      {
        const db = makeV10Db();
        db.exec('DROP TRIGGER sensor_logical_series_immutable_fields');
        db.prepare('UPDATE sensor_logical_series SET purpose_version=2').run();
        db.exec(V10_OBJECTS.sensor_logical_series_immutable_fields);
        expect(() => validateV10(db)).toThrow(/has no purpose events/);
        db.close();
      }

      // 5. Purpose event chain not starting at prior_version 1
      {
        const db = makeV10Db();
        const series = db.prepare('SELECT series_id, purpose FROM sensor_logical_series LIMIT 1').get();
        const reqDoc = makePurposeRequestDoc('88888888-8888-4888-8888-888888888888', series.series_id, 2, 'Target');
        db.exec('DROP TRIGGER sensor_logical_purpose_requests_insert_guard');
        db.exec('DROP TRIGGER sensor_logical_purpose_events_insert_guard');
        db.exec('DROP TRIGGER sensor_logical_series_immutable_fields');
        db.prepare('INSERT INTO sensor_logical_purpose_requests VALUES (?,?,?,?,?,?,?,?,?)').run(
          reqDoc.value.operation_id, series.series_id, 2, 'Target', reqDoc.bytes, reqDoc.sha256, 'updated', 3, 100
        );
        const evt = makePurposeEvent({
          event_id: 'evt-skip-1', operation_id: reqDoc.value.operation_id, series_id: series.series_id,
          prior_purpose: series.purpose, new_purpose: 'Target', prior_version: 2, new_version: 3,
          request_sha256: reqDoc.sha256, created_at_ms: 100
        });
        db.prepare('INSERT INTO sensor_logical_purpose_events VALUES (?,?,?,?,?,?,?,?,?,?)').run(
          evt.event_id, evt.operation_id, evt.series_id, evt.prior_purpose, evt.new_purpose, evt.prior_version, evt.new_version, evt.request_sha256, evt.created_at_ms, evt.entry_sha256
        );
        db.prepare('UPDATE sensor_logical_series SET purpose=?, purpose_version=3, updated_at_ms=100 WHERE series_id=?').run('Target', series.series_id);
        db.exec(V10_OBJECTS.sensor_logical_purpose_requests_insert_guard);
        db.exec(V10_OBJECTS.sensor_logical_purpose_events_insert_guard);
        db.exec(V10_OBJECTS.sensor_logical_series_immutable_fields);
        expect(() => validateV10(db)).toThrow(/event chain must start at prior_version 1/);
        db.close();
      }

      // 6. Purpose event chain version broken at intermediate event
      {
        const db = makeV10Db();
        const series = db.prepare('SELECT series_id, purpose FROM sensor_logical_series LIMIT 1').get();
        db.exec('DROP TRIGGER sensor_logical_purpose_requests_insert_guard');
        db.exec('DROP TRIGGER sensor_logical_purpose_events_insert_guard');
        db.exec('DROP TRIGGER sensor_logical_series_immutable_fields');
        const req1 = makePurposeRequestDoc('99999999-1111-4111-8111-111111111111', series.series_id, 1, 'Mid');
        const req2 = makePurposeRequestDoc('99999999-2222-4222-8222-222222222222', series.series_id, 3, 'Final');
        db.prepare('INSERT INTO sensor_logical_purpose_requests VALUES (?,?,?,?,?,?,?,?,?)').run(
          req1.value.operation_id, series.series_id, 1, 'Mid', req1.bytes, req1.sha256, 'updated', 2, 100
        );
        db.prepare('INSERT INTO sensor_logical_purpose_requests VALUES (?,?,?,?,?,?,?,?,?)').run(
          req2.value.operation_id, series.series_id, 3, 'Final', req2.bytes, req2.sha256, 'updated', 4, 200
        );
        const e1 = makePurposeEvent({
          event_id: 'evt-chain-1', operation_id: req1.value.operation_id, series_id: series.series_id,
          prior_purpose: series.purpose, new_purpose: 'Mid', prior_version: 1, new_version: 2,
          request_sha256: req1.sha256, created_at_ms: 100
        });
        const e2 = makePurposeEvent({
          event_id: 'evt-chain-2', operation_id: req2.value.operation_id, series_id: series.series_id,
          prior_purpose: 'Mid', new_purpose: 'Final', prior_version: 3, new_version: 4,
          request_sha256: req2.sha256, created_at_ms: 200
        });
        db.prepare('INSERT INTO sensor_logical_purpose_events VALUES (?,?,?,?,?,?,?,?,?,?)').run(
          e1.event_id, e1.operation_id, e1.series_id, e1.prior_purpose, e1.new_purpose, e1.prior_version, e1.new_version, e1.request_sha256, e1.created_at_ms, e1.entry_sha256
        );
        db.prepare('INSERT INTO sensor_logical_purpose_events VALUES (?,?,?,?,?,?,?,?,?,?)').run(
          e2.event_id, e2.operation_id, e2.series_id, e2.prior_purpose, e2.new_purpose, e2.prior_version, e2.new_version, e2.request_sha256, e2.created_at_ms, e2.entry_sha256
        );
        db.prepare('UPDATE sensor_logical_series SET purpose=?, purpose_version=4, updated_at_ms=200 WHERE series_id=?').run('Final', series.series_id);
        db.exec(V10_OBJECTS.sensor_logical_purpose_requests_insert_guard);
        db.exec(V10_OBJECTS.sensor_logical_purpose_events_insert_guard);
        db.exec(V10_OBJECTS.sensor_logical_series_immutable_fields);
        expect(() => validateV10(db)).toThrow(/purpose event chain version broken/);
        db.close();
      }

      // 7. Purpose event chain purpose broken at intermediate event
      {
        const db = makeV10Db();
        const series = db.prepare('SELECT series_id, purpose FROM sensor_logical_series LIMIT 1').get();
        db.exec('DROP TRIGGER sensor_logical_purpose_requests_insert_guard');
        db.exec('DROP TRIGGER sensor_logical_purpose_events_insert_guard');
        db.exec('DROP TRIGGER sensor_logical_series_immutable_fields');
        const req1 = makePurposeRequestDoc('88888888-1111-4111-8111-111111111111', series.series_id, 1, 'Mid');
        const req2 = makePurposeRequestDoc('88888888-2222-4222-8222-222222222222', series.series_id, 2, 'Final');
        db.prepare('INSERT INTO sensor_logical_purpose_requests VALUES (?,?,?,?,?,?,?,?,?)').run(req1.value.operation_id, series.series_id, 1, 'Mid', req1.bytes, req1.sha256, 'updated', 2, 100);
        db.prepare('INSERT INTO sensor_logical_purpose_requests VALUES (?,?,?,?,?,?,?,?,?)').run(req2.value.operation_id, series.series_id, 2, 'Final', req2.bytes, req2.sha256, 'updated', 3, 200);
        const e1 = makePurposeEvent({ event_id: 'evt-pb-1', operation_id: req1.value.operation_id, series_id: series.series_id, prior_purpose: series.purpose, new_purpose: 'Mid', prior_version: 1, new_version: 2, request_sha256: req1.sha256, created_at_ms: 100 });
        const e2 = makePurposeEvent({ event_id: 'evt-pb-2', operation_id: req2.value.operation_id, series_id: series.series_id, prior_purpose: 'DIFFERENT_THAN_MID', new_purpose: 'Final', prior_version: 2, new_version: 3, request_sha256: req2.sha256, created_at_ms: 200 });
        db.prepare('INSERT INTO sensor_logical_purpose_events VALUES (?,?,?,?,?,?,?,?,?,?)').run(e1.event_id, e1.operation_id, e1.series_id, e1.prior_purpose, e1.new_purpose, e1.prior_version, e1.new_version, e1.request_sha256, e1.created_at_ms, e1.entry_sha256);
        db.prepare('INSERT INTO sensor_logical_purpose_events VALUES (?,?,?,?,?,?,?,?,?,?)').run(e2.event_id, e2.operation_id, e2.series_id, e2.prior_purpose, e2.new_purpose, e2.prior_version, e2.new_version, e2.request_sha256, e2.created_at_ms, e2.entry_sha256);
        db.prepare('UPDATE sensor_logical_series SET purpose=?, purpose_version=3, updated_at_ms=200 WHERE series_id=?').run('Final', series.series_id);
        db.exec(V10_OBJECTS.sensor_logical_purpose_requests_insert_guard);
        db.exec(V10_OBJECTS.sensor_logical_purpose_events_insert_guard);
        db.exec(V10_OBJECTS.sensor_logical_series_immutable_fields);
        expect(() => validateV10(db)).toThrow(/purpose event chain purpose broken/);
        db.close();
      }

      // 8. Purpose event lacks exact updated request
      {
        const db = makeV10Db();
        const series = db.prepare('SELECT series_id, purpose FROM sensor_logical_series LIMIT 1').get();
        db.pragma('foreign_keys=OFF');
        db.exec('DROP TRIGGER sensor_logical_purpose_requests_insert_guard');
        db.exec('DROP TRIGGER sensor_logical_purpose_events_insert_guard');
        db.exec('DROP TRIGGER sensor_logical_series_immutable_fields');
        const req = makePurposeRequestDoc('99999999-3333-4333-8333-333333333333', series.series_id, 1, 'Target');
        db.prepare('INSERT INTO sensor_logical_purpose_requests VALUES (?,?,?,?,?,?,?,?,?)').run(req.value.operation_id, series.series_id, 1, 'Target', req.bytes, req.sha256, 'updated', 2, 100);
        const evt = makePurposeEvent({ event_id: 'evt-mismatch-req', operation_id: req.value.operation_id, series_id: series.series_id, prior_purpose: series.purpose, new_purpose: 'Target', prior_version: 1, new_version: 2, request_sha256: hex('0'), created_at_ms: 100 });
        db.prepare('INSERT INTO sensor_logical_purpose_events VALUES (?,?,?,?,?,?,?,?,?,?)').run(evt.event_id, evt.operation_id, evt.series_id, evt.prior_purpose, evt.new_purpose, evt.prior_version, evt.new_version, evt.request_sha256, evt.created_at_ms, evt.entry_sha256);
        db.prepare("UPDATE sensor_logical_series SET purpose='Target', purpose_version=2 WHERE series_id=?").run(series.series_id);
        db.exec(V10_OBJECTS.sensor_logical_purpose_requests_insert_guard);
        db.exec(V10_OBJECTS.sensor_logical_purpose_events_insert_guard);
        db.exec(V10_OBJECTS.sensor_logical_series_immutable_fields);
        expect(() => validateV10(db)).toThrow(/does not match linked purpose event/);
        db.close();
      }

      // 9. Purpose request references missing series
      {
        const db = makeV10Db();
        db.pragma('foreign_keys=OFF');
        db.exec('DROP TRIGGER sensor_logical_purpose_requests_insert_guard');
        const req = makePurposeRequestDoc('99999999-4444-4444-8444-444444444444', hex('f'), 1, 'Target');
        db.prepare('INSERT INTO sensor_logical_purpose_requests VALUES (?,?,?,?,?,?,?,?,?)').run(req.value.operation_id, hex('f'), 1, 'Target', req.bytes, req.sha256, 'no_change', 1, 100);
        db.exec(V10_OBJECTS.sensor_logical_purpose_requests_insert_guard);
        expect(() => validateV10(db)).toThrow(/Purpose request references missing series/);
        db.close();
      }

      // 10. Purpose request operation_id mismatch
      {
        const db = makeV10Db();
        const series = db.prepare('SELECT series_id, purpose FROM sensor_logical_series LIMIT 1').get();
        const req = makePurposeRequestDoc('99999999-5555-4555-8555-555555555555', series.series_id, 1, series.purpose);
        db.exec('DROP TRIGGER sensor_logical_purpose_requests_insert_guard');
        db.prepare('INSERT INTO sensor_logical_purpose_requests VALUES (?,?,?,?,?,?,?,?,?)').run('99999999-6666-4666-8666-666666666666', series.series_id, 1, series.purpose, req.bytes, req.sha256, 'no_change', 1, 100);
        db.exec(V10_OBJECTS.sensor_logical_purpose_requests_insert_guard);
        expect(() => validateV10(db)).toThrow(/Purpose request operation_id mismatch/);
        db.close();
      }

      // 11. Purpose request series_id mismatch
      {
        const db = makeV10Db();
        const series = db.prepare('SELECT series_id, purpose FROM sensor_logical_series LIMIT 1').get();
        const req = makePurposeRequestDoc('99999999-7777-4777-8777-777777777777', hex('2'), 1, series.purpose);
        db.exec('DROP TRIGGER sensor_logical_purpose_requests_insert_guard');
        db.prepare('INSERT INTO sensor_logical_purpose_requests VALUES (?,?,?,?,?,?,?,?,?)').run(req.value.operation_id, series.series_id, 1, series.purpose, req.bytes, req.sha256, 'no_change', 1, 100);
        db.exec(V10_OBJECTS.sensor_logical_purpose_requests_insert_guard);
        expect(() => validateV10(db)).toThrow(/Purpose request series_id mismatch/);
        db.close();
      }

      // 12. Purpose request base_purpose_version mismatch
      {
        const db = makeV10Db();
        const series = db.prepare('SELECT series_id, purpose FROM sensor_logical_series LIMIT 1').get();
        const req = makePurposeRequestDoc('99999999-8888-4888-8888-888888888888', series.series_id, 2, series.purpose);
        db.exec('DROP TRIGGER sensor_logical_purpose_requests_insert_guard');
        db.prepare('INSERT INTO sensor_logical_purpose_requests VALUES (?,?,?,?,?,?,?,?,?)').run(req.value.operation_id, series.series_id, 1, series.purpose, req.bytes, req.sha256, 'no_change', 1, 100);
        db.exec(V10_OBJECTS.sensor_logical_purpose_requests_insert_guard);
        expect(() => validateV10(db)).toThrow(/Purpose request base_purpose_version mismatch/);
        db.close();
      }

      // 13. Purpose request BLOB hash mismatch
      {
        const db = makeV10Db();
        const series = db.prepare('SELECT series_id, purpose FROM sensor_logical_series LIMIT 1').get();
        db.exec('DROP TRIGGER sensor_logical_purpose_requests_insert_guard');
        db.prepare('INSERT INTO sensor_logical_purpose_requests VALUES (?,?,?,?,?,?,?,?,?)').run(
          '11111111-1111-4111-8111-111111111111', series.series_id, 1, series.purpose, Buffer.from('{}'), hex('f'), 'no_change', 1, 100
        );
        db.exec(V10_OBJECTS.sensor_logical_purpose_requests_insert_guard);
        expect(() => validateV10(db)).toThrow(/Invalid sensor_logical_purpose_requests BLOB hash/);
        db.close();
      }

      // 14. Purpose request BLOB not valid JSON
      {
        const db = makeV10Db();
        const series = db.prepare('SELECT series_id, purpose FROM sensor_logical_series LIMIT 1').get();
        const badBlob = Buffer.from('not json');
        db.exec('DROP TRIGGER sensor_logical_purpose_requests_insert_guard');
        db.prepare('INSERT INTO sensor_logical_purpose_requests VALUES (?,?,?,?,?,?,?,?,?)').run(
          '22222222-2222-4222-8222-222222222222', series.series_id, 1, series.purpose, badBlob, sha256(badBlob), 'no_change', 1, 100
        );
        db.exec(V10_OBJECTS.sensor_logical_purpose_requests_insert_guard);
        expect(() => validateV10(db)).toThrow(/not valid JSON/);
        db.close();
      }

      // 15. Purpose request BLOB not canonical
      {
        const db = makeV10Db();
        const series = db.prepare('SELECT series_id, purpose FROM sensor_logical_series LIMIT 1').get();
        const nonCanonicalBlob = Buffer.from(JSON.stringify({
          contract_version: 'sensor-logical-purpose-update-v1', operation_id: '33333333-3333-4333-8333-333333333333', series_id: series.series_id, base_purpose_version: 1, purpose: series.purpose, extra: true
        }));
        db.exec('DROP TRIGGER sensor_logical_purpose_requests_insert_guard');
        db.prepare('INSERT INTO sensor_logical_purpose_requests VALUES (?,?,?,?,?,?,?,?,?)').run(
          '33333333-3333-4333-8333-333333333333', series.series_id, 1, series.purpose, nonCanonicalBlob, sha256(nonCanonicalBlob), 'no_change', 1, 100
        );
        db.exec(V10_OBJECTS.sensor_logical_purpose_requests_insert_guard);
        expect(() => validateV10(db)).toThrow(/not canonical/);
        db.close();
      }

      // 16. Purpose request relational mismatch (purpose mismatch)
      {
        const db = makeV10Db();
        const series = db.prepare('SELECT series_id, purpose FROM sensor_logical_series LIMIT 1').get();
        const doc = makePurposeRequestDoc('44444444-4444-4444-8444-444444444444', series.series_id, 1, 'Something');
        db.exec('DROP TRIGGER sensor_logical_purpose_requests_insert_guard');
        db.prepare('INSERT INTO sensor_logical_purpose_requests VALUES (?,?,?,?,?,?,?,?,?)').run(
          doc.value.operation_id, series.series_id, 1, series.purpose, doc.bytes, doc.sha256, 'no_change', 1, 100
        );
        db.exec(V10_OBJECTS.sensor_logical_purpose_requests_insert_guard);
        expect(() => validateV10(db)).toThrow(/Purpose request purpose mismatch/);
        db.close();
      }

      // 17. Updated purpose request missing matching event
      {
        const db = makeV10Db();
        const series = db.prepare('SELECT series_id, purpose FROM sensor_logical_series LIMIT 1').get();
        const doc = makePurposeRequestDoc('55555555-5555-4555-8555-555555555555', series.series_id, 1, 'New purpose');
        db.prepare('INSERT INTO sensor_logical_purpose_requests VALUES (?,?,?,?,?,?,?,?,?)').run(
          doc.value.operation_id, series.series_id, 1, 'New purpose', doc.bytes, doc.sha256, 'updated', 2, 100
        );
        expect(() => validateV10(db)).toThrow(/missing matching purpose event/);
        db.close();
      }

      // 18. no_change purpose request purpose mismatch with historical version
      {
        const db = makeV10Db();
        const series = db.prepare('SELECT series_id, purpose FROM sensor_logical_series LIMIT 1').get();
        const docNc = makePurposeRequestDoc('66666666-6666-4666-8666-666666666666', series.series_id, 1, 'Wrong historical purpose');
        db.exec('DROP TRIGGER sensor_logical_purpose_requests_insert_guard');
        db.prepare('INSERT INTO sensor_logical_purpose_requests VALUES (?,?,?,?,?,?,?,?,?)').run(
          docNc.value.operation_id, series.series_id, 1, 'Wrong historical purpose', docNc.bytes, docNc.sha256, 'no_change', 1, 100
        );
        db.exec(V10_OBJECTS.sensor_logical_purpose_requests_insert_guard);
        expect(() => validateV10(db)).toThrow(/does not match historical purpose at base version 1/);
        db.close();
      }

      // 18b. no_change purpose request at base_purpose_version 2 when series has no events
      {
        const db = makeV10Db();
        const series = db.prepare('SELECT series_id, purpose FROM sensor_logical_series LIMIT 1').get();
        const docNc2 = makePurposeRequestDoc('66666666-7777-4777-8777-777777777777', series.series_id, 2, series.purpose);
        db.exec('DROP TRIGGER sensor_logical_purpose_requests_insert_guard');
        db.prepare('INSERT INTO sensor_logical_purpose_requests VALUES (?,?,?,?,?,?,?,?,?)').run(
          docNc2.value.operation_id, series.series_id, 2, series.purpose, docNc2.bytes, docNc2.sha256, 'no_change', 2, 100
        );
        db.exec(V10_OBJECTS.sensor_logical_purpose_requests_insert_guard);
        expect(() => validateV10(db)).toThrow(/does not match historical purpose at base version 2/);
        db.close();
      }

      // 18c. no_change purpose request at non-existent base_purpose_version 99 when series has events
      {
        const db = makeV10Db();
        const series = db.prepare('SELECT series_id, purpose FROM sensor_logical_series LIMIT 1').get();
        const reqUp = makePurposeRequestDoc('66666666-8888-4888-8888-888888888888', series.series_id, 1, 'Updated Step');
        db.prepare('INSERT INTO sensor_logical_purpose_requests VALUES (?,?,?,?,?,?,?,?,?)').run(
          reqUp.value.operation_id, series.series_id, 1, 'Updated Step', reqUp.bytes, reqUp.sha256, 'updated', 2, 100
        );
        const evt = makePurposeEvent({
          event_id: 'evt-hist-step', operation_id: reqUp.value.operation_id, series_id: series.series_id,
          prior_purpose: series.purpose, new_purpose: 'Updated Step', prior_version: 1, new_version: 2,
          request_sha256: reqUp.sha256, created_at_ms: 100
        });
        db.prepare('INSERT INTO sensor_logical_purpose_events VALUES (?,?,?,?,?,?,?,?,?,?)').run(
          evt.event_id, evt.operation_id, evt.series_id, evt.prior_purpose, evt.new_purpose, evt.prior_version, evt.new_version, evt.request_sha256, evt.created_at_ms, evt.entry_sha256
        );
        db.prepare("UPDATE sensor_logical_series SET purpose='Updated Step', purpose_version=2, updated_at_ms=100 WHERE series_id=?").run(series.series_id);

        const docNc99 = makePurposeRequestDoc('66666666-9999-4999-8999-999999999999', series.series_id, 99, 'Updated Step');
        db.exec('DROP TRIGGER sensor_logical_purpose_requests_insert_guard');
        db.prepare('INSERT INTO sensor_logical_purpose_requests VALUES (?,?,?,?,?,?,?,?,?)').run(
          docNc99.value.operation_id, series.series_id, 99, 'Updated Step', docNc99.bytes, docNc99.sha256, 'no_change', 99, 200
        );
        db.exec(V10_OBJECTS.sensor_logical_purpose_requests_insert_guard);
        expect(() => validateV10(db)).toThrow(/does not match historical purpose at base version 99/);
        db.close();
      }

      // 19. Purpose event entry_sha256 mismatch
      {
        const db = makeV10Db();
        const series = db.prepare('SELECT series_id, purpose FROM sensor_logical_series LIMIT 1').get();
        const reqDoc = makePurposeRequestDoc('77777777-7777-4777-8777-777777777777', series.series_id, 1, 'Target');
        db.prepare('INSERT INTO sensor_logical_purpose_requests VALUES (?,?,?,?,?,?,?,?,?)').run(
          reqDoc.value.operation_id, series.series_id, 1, 'Target', reqDoc.bytes, reqDoc.sha256, 'updated', 2, 100
        );
        db.exec('DROP TRIGGER sensor_logical_purpose_events_insert_guard');
        db.prepare('INSERT INTO sensor_logical_purpose_events VALUES (?,?,?,?,?,?,?,?,?,?)').run(
          'evt-bad-hash', reqDoc.value.operation_id, series.series_id, series.purpose, 'Target', 1, 2, reqDoc.sha256, 100, hex('0')
        );
        db.exec(V10_OBJECTS.sensor_logical_purpose_events_insert_guard);
        expect(() => validateV10(db)).toThrow(/entry_sha256 mismatch/);
        db.close();
      }

      // 20. no_change purpose request has an event
      {
        const db = makeV10Db();
        const series = db.prepare('SELECT series_id, purpose FROM sensor_logical_series LIMIT 1').get();
        const req = makePurposeRequestDoc('aaaaaaaa-1111-4111-8111-111111111111', series.series_id, 1, series.purpose);
        db.pragma('foreign_keys=OFF');
        db.exec('DROP TRIGGER sensor_logical_purpose_requests_insert_guard');
        db.exec('DROP TRIGGER sensor_logical_purpose_events_insert_guard');
        db.exec('DROP TRIGGER sensor_logical_series_immutable_fields');
        db.prepare('INSERT INTO sensor_logical_purpose_requests VALUES (?,?,?,?,?,?,?,?,?)').run(req.value.operation_id, series.series_id, 1, series.purpose, req.bytes, req.sha256, 'no_change', 1, 100);
        const evt = makePurposeEvent({ event_id: 'evt-nc-conflict', operation_id: req.value.operation_id, series_id: series.series_id, prior_purpose: series.purpose, new_purpose: 'Target', prior_version: 1, new_version: 2, request_sha256: req.sha256, created_at_ms: 100 });
        db.prepare('INSERT INTO sensor_logical_purpose_events VALUES (?,?,?,?,?,?,?,?,?,?)').run(evt.event_id, evt.operation_id, evt.series_id, evt.prior_purpose, evt.new_purpose, evt.prior_version, evt.new_version, evt.request_sha256, evt.created_at_ms, evt.entry_sha256);
        db.prepare("UPDATE sensor_logical_series SET purpose='Target', purpose_version=2 WHERE series_id=?").run(series.series_id);
        db.exec(V10_OBJECTS.sensor_logical_purpose_requests_insert_guard);
        db.exec(V10_OBJECTS.sensor_logical_purpose_events_insert_guard);
        db.exec(V10_OBJECTS.sensor_logical_series_immutable_fields);
        expect(() => validateV10(db)).toThrow(/no_change purpose request .* cannot have a purpose event/);
        db.close();
      }

      // 21. Event lacks an exact updated request (missing request completely)
      {
        const db = makeV10Db();
        const series = db.prepare('SELECT series_id, purpose FROM sensor_logical_series LIMIT 1').get();
        db.pragma('foreign_keys=OFF');
        db.exec('DROP TRIGGER sensor_logical_purpose_events_insert_guard');
        db.exec('DROP TRIGGER sensor_logical_series_immutable_fields');
        const evt = makePurposeEvent({ event_id: 'evt-no-match-at-all', operation_id: 'aaaaaaaa-2222-4222-8222-222222222222', series_id: series.series_id, prior_purpose: series.purpose, new_purpose: 'Target', prior_version: 1, new_version: 2, request_sha256: hex('a'), created_at_ms: 100 });
        db.prepare('INSERT INTO sensor_logical_purpose_events VALUES (?,?,?,?,?,?,?,?,?,?)').run(evt.event_id, evt.operation_id, evt.series_id, evt.prior_purpose, evt.new_purpose, evt.prior_version, evt.new_version, evt.request_sha256, evt.created_at_ms, evt.entry_sha256);
        db.prepare("UPDATE sensor_logical_series SET purpose='Target', purpose_version=2 WHERE series_id=?").run(series.series_id);
        db.exec(V10_OBJECTS.sensor_logical_purpose_events_insert_guard);
        db.exec(V10_OBJECTS.sensor_logical_series_immutable_fields);
        expect(() => validateV10(db)).toThrow(/lacks an exact updated request/);
        db.close();
      }

      // 22. Purpose request blob byte mismatch
      {
        const db = makeV10Db();
        const series = db.prepare('SELECT series_id, purpose FROM sensor_logical_series LIMIT 1').get();
        const doc = makePurposeRequestDoc('aaaaaaaa-3333-4333-8333-333333333333', series.series_id, 1, series.purpose);
        const spaced = Buffer.from(JSON.stringify(doc.value, null, 2));
        db.exec('DROP TRIGGER sensor_logical_purpose_requests_insert_guard');
        db.prepare('INSERT INTO sensor_logical_purpose_requests VALUES (?,?,?,?,?,?,?,?,?)').run(doc.value.operation_id, series.series_id, 1, series.purpose, spaced, sha256(spaced), 'no_change', 1, 100);
        db.exec(V10_OBJECTS.sensor_logical_purpose_requests_insert_guard);
        expect(() => validateV10(db)).toThrow(/bytes mismatch canonical format/);
        db.close();
      }

      // 23. Purpose event chain tip mismatch with series current state
      {
        const db = makeV10Db();
        const series = db.prepare('SELECT series_id, purpose FROM sensor_logical_series LIMIT 1').get();
        db.pragma('foreign_keys=OFF');
        db.exec('DROP TRIGGER sensor_logical_purpose_events_insert_guard');
        const evt = makePurposeEvent({
          event_id: 'evt-tip-err', operation_id: '88888888-9999-4999-8999-999999999999', series_id: series.series_id,
          prior_purpose: series.purpose, new_purpose: 'New Tip', prior_version: 1, new_version: 2,
          request_sha256: hex('a'), created_at_ms: 100
        });
        db.prepare('INSERT INTO sensor_logical_purpose_events VALUES (?,?,?,?,?,?,?,?,?,?)').run(
          evt.event_id, evt.operation_id, evt.series_id, evt.prior_purpose, evt.new_purpose, evt.prior_version, evt.new_version, evt.request_sha256, evt.created_at_ms, evt.entry_sha256
        );
        db.exec(V10_OBJECTS.sensor_logical_purpose_events_insert_guard);
        expect(() => validateV10(db)).toThrow(/current state does not match end of purpose event chain/);
        db.close();
      }
    });

    test('validates database with multiple valid purpose requests and events', () => {
      const db = makeV10Db();
      const series = db.prepare('SELECT series_id, purpose FROM sensor_logical_series LIMIT 1').get();
      const req1 = makePurposeRequestDoc('11111111-2222-4222-8222-222222222222', series.series_id, 1, 'Step 1');
      db.prepare('INSERT INTO sensor_logical_purpose_requests VALUES (?,?,?,?,?,?,?,?,?)').run(
        req1.value.operation_id, series.series_id, 1, 'Step 1', req1.bytes, req1.sha256, 'updated', 2, 100
      );
      const evt1 = makePurposeEvent({
        event_id: 'evt-s1', operation_id: req1.value.operation_id, series_id: series.series_id,
        prior_purpose: series.purpose, new_purpose: 'Step 1', prior_version: 1, new_version: 2,
        request_sha256: req1.sha256, created_at_ms: 100
      });
      db.prepare('INSERT INTO sensor_logical_purpose_events VALUES (?,?,?,?,?,?,?,?,?,?)').run(
        evt1.event_id, evt1.operation_id, evt1.series_id, evt1.prior_purpose, evt1.new_purpose, evt1.prior_version, evt1.new_version, evt1.request_sha256, evt1.created_at_ms, evt1.entry_sha256
      );
      db.prepare("UPDATE sensor_logical_series SET purpose='Step 1', purpose_version=2, updated_at_ms=100 WHERE series_id=?").run(series.series_id);

      const req2 = makePurposeRequestDoc('11111111-3333-4333-8333-333333333333', series.series_id, 2, 'Step 2');
      db.prepare('INSERT INTO sensor_logical_purpose_requests VALUES (?,?,?,?,?,?,?,?,?)').run(
        req2.value.operation_id, series.series_id, 2, 'Step 2', req2.bytes, req2.sha256, 'updated', 3, 200
      );
      const evt2 = makePurposeEvent({
        event_id: 'evt-s2', operation_id: req2.value.operation_id, series_id: series.series_id,
        prior_purpose: 'Step 1', new_purpose: 'Step 2', prior_version: 2, new_version: 3,
        request_sha256: req2.sha256, created_at_ms: 200
      });
      db.prepare('INSERT INTO sensor_logical_purpose_events VALUES (?,?,?,?,?,?,?,?,?,?)').run(
        evt2.event_id, evt2.operation_id, evt2.series_id, evt2.prior_purpose, evt2.new_purpose, evt2.prior_version, evt2.new_version, evt2.request_sha256, evt2.created_at_ms, evt2.entry_sha256
      );
      db.prepare("UPDATE sensor_logical_series SET purpose='Step 2', purpose_version=3, updated_at_ms=200 WHERE series_id=?").run(series.series_id);

      expect(() => validateV10(db)).not.toThrow();
      db.close();
    });

    test('purpose request and event created_at_ms mismatch is rejected by insert guard and validator', () => {
      const db = makeV10Db();
      const series = db.prepare('SELECT series_id, purpose FROM sensor_logical_series LIMIT 1').get();
      const req = makePurposeRequestDoc('11111111-8888-4888-8888-888888888888', series.series_id, 1, 'New Purpose');
      db.prepare('INSERT INTO sensor_logical_purpose_requests VALUES (?,?,?,?,?,?,?,?,?)').run(
        req.value.operation_id, series.series_id, 1, 'New Purpose', req.bytes, req.sha256, 'updated', 2, 100
      );

      // Event insert guard rejects created_at_ms mismatch with request
      const badEvt = makePurposeEvent({
        event_id: 'evt-mismatch-time',
        operation_id: req.value.operation_id,
        series_id: series.series_id,
        prior_purpose: series.purpose,
        new_purpose: 'New Purpose',
        prior_version: 1,
        new_version: 2,
        request_sha256: req.sha256,
        created_at_ms: 200 // Mismatch: request was created at 100
      });
      expect(() => db.prepare('INSERT INTO sensor_logical_purpose_events VALUES (?,?,?,?,?,?,?,?,?,?)').run(
        badEvt.event_id, badEvt.operation_id, badEvt.series_id, badEvt.prior_purpose, badEvt.new_purpose, badEvt.prior_version, badEvt.new_version, badEvt.request_sha256, badEvt.created_at_ms, badEvt.entry_sha256
      )).toThrow(/invalid purpose event/);

      // Validator also rejects created_at_ms mismatch
      db.exec('DROP TRIGGER sensor_logical_purpose_events_insert_guard');
      db.prepare('INSERT INTO sensor_logical_purpose_events VALUES (?,?,?,?,?,?,?,?,?,?)').run(
        badEvt.event_id, badEvt.operation_id, badEvt.series_id, badEvt.prior_purpose, badEvt.new_purpose, badEvt.prior_version, badEvt.new_version, badEvt.request_sha256, badEvt.created_at_ms, badEvt.entry_sha256
      );
      db.prepare("UPDATE sensor_logical_series SET purpose='New Purpose', purpose_version=2, updated_at_ms=200 WHERE series_id=?").run(series.series_id);
      db.exec(V10_OBJECTS.sensor_logical_purpose_events_insert_guard);
      expect(() => validateV10(db)).toThrow(/does not match linked purpose event/);
      db.close();
    });

    test('rejects database on foreign key or integrity check failure', () => {
      const db = makeV10Db();
      db.pragma('foreign_keys=OFF');
      db.prepare("INSERT INTO sensor_assignment_scope_reservations VALUES ('terra', 'temp', 'missing-operation', 100)").run();
      expect(() => validateV10(db)).toThrow(/integrity check failed/);
      db.close();
    });

    test('V8 and V9 validators reject V10 database', () => {
      const db = makeV10Db();
      expect(() => validateV8(db)).toThrow(/Sensor authority schema is not V8/);
      expect(() => validateV9(db)).toThrow(/Sensor authority schema is not V9/);
      db.close();
    });
  });
