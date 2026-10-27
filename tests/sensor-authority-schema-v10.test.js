'use strict';

const { migrateV9ToV10 } = require('../scripts/sensor-authority-v10-offline-migration');

const Database = require('better-sqlite3');
const { v7Database, hex } = require('./helpers/sensor-authority-v8-fixture');
const { migrateV7ToV8 } = require('../lib/sensor-authority-schema-v8');
const { migrateV8ToV9, validateV9 } = require('../lib/sensor-authority-schema-v9');
const {
  V10_OBJECTS,
  V10_STATEMENTS,
  createV10Objects,
  validateV10,
  schemaFingerprint,
  expectedV10Fingerprint,
  expectedV10Objects,
  isV10,
  canonicalPurposeRequest,
  canonicalImportApplicationResult
} = require('../lib/sensor-authority-schema-v10');
const { canonicalBytes, sha256 } = require('../lib/sensor-logical-series-canonical');

function v9Database(options) {
  const db = v7Database(options);
  migrateV7ToV8(db);
  migrateV8ToV9(db);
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
  const entry_sha256 = sha256(canonicalBytes(payload));
  return { ...payload, entry_sha256 };
}

describe('sensor-authority-schema-v10 core migration and storage', () => {
  test('V10 exports expected API constants and frozen structures', () => {
    expect(typeof V10_OBJECTS).toBe('object');
    expect(Object.isFrozen(V10_OBJECTS)).toBe(true);
    expect(Array.isArray(V10_STATEMENTS)).toBe(true);
    expect(Object.isFrozen(V10_STATEMENTS)).toBe(true);
    expect(typeof createV10Objects).toBe('function');
    expect(typeof migrateV9ToV10).toBe('function');
    expect(typeof validateV10).toBe('function');
    expect(typeof schemaFingerprint).toBe('function');
    expect(typeof expectedV10Fingerprint).toBe('function');
    expect(typeof isV10).toBe('function');
  });

  test('V9 to V10 migration creates V10 objects, sets user_version=10, and matches expected fingerprint', () => {
    const db = v9Database();
    expect(isV10(db)).toBe(false);

    const steps = [];
    migrateV9ToV10(db, msg => { throw new Error(msg); }, step => steps.push(step));

    expect(isV10(db)).toBe(true);
    expect(db.pragma('user_version', { simple: true })).toBe(10);
    expect(steps).toEqual([
      'v10-locked',
      'v10-series-altered',
      'v10-objects-created',
      'v10-purpose-seeded',
      'v10-version-set',
      'v10-before-commit',
      'v10-after-commit'
    ]);

    validateV10(db);
    expect(schemaFingerprint(db)).toEqual(expectedV10Fingerprint());
    db.close();
  });

  test('V9 to V10 migration restores prior legacy_alter_table/foreign_keys/synchronous pragmas', () => {
    const db = v9Database();
    db.pragma('legacy_alter_table=ON');
    db.pragma('foreign_keys=OFF');
    db.pragma('synchronous=NORMAL');
    migrateV9ToV10(db);
    expect(db.pragma('legacy_alter_table', { simple: true })).toBe(1);
    expect(db.pragma('foreign_keys', { simple: true })).toBe(0);
    expect(db.pragma('synchronous', { simple: true })).toBe(1);
    db.close();
  });

  test('V9 to V10 migration works with default reject, step, and options arguments', () => {
    const db = v9Database();
    migrateV9ToV10(db);
    expect(isV10(db)).toBe(true);
    validateV10(db);
    expect(() => migrateV9ToV10(db)).toThrow(/Sensor authority schema is not V9/);
    db.close();
  });

  test('V9 to V10 migration preserves all pre-V10 rows, seeds purpose_version=1, and leaves new ledgers empty', () => {
    const db = v9Database();
    const preTables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(r => r.name);
    const preRows = new Map();
    for (const name of preTables) {
      preRows.set(name, db.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all());
    }

    migrateV9ToV10(db);

    for (const [name, rows] of preRows) {
      if (name === 'sensor_logical_series') {
        const postSeries = db.prepare('SELECT series_id, terrarium_id, recorded_label, name, purpose, name_version, status, created_at_ms, updated_at_ms FROM sensor_logical_series ORDER BY rowid').all();
        expect(postSeries).toEqual(rows);
      } else {
        const postRows = db.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all();
        expect(postRows).toEqual(rows);
      }
    }

    const series = db.prepare('SELECT * FROM sensor_logical_series').all();
    expect(series.length).toBeGreaterThan(0);
    for (const s of series) {
      expect(s.purpose_version).toBe(1);
    }

    expect(db.prepare('SELECT COUNT(*) count FROM sensor_logical_purpose_requests').get().count).toBe(0);
    expect(db.prepare('SELECT COUNT(*) count FROM sensor_logical_purpose_events').get().count).toBe(0);
    expect(db.prepare('SELECT COUNT(*) count FROM sensor_logical_import_applications').get().count).toBe(0);

    db.close();
  });

  test('V9 to V10 migration rolls back cleanly across every pre-commit step', () => {
    const preCommitSteps = [
      'v10-locked',
      'v10-series-altered',
      'v10-objects-created',
      'v10-purpose-seeded',
      'v10-version-set',
      'v10-before-commit'
    ];

    for (const stepToFail of preCommitSteps) {
      const db = v9Database();
      expect(() => {
        migrateV9ToV10(db, msg => { throw new Error(msg); }, step => {
          if (step === stepToFail) throw new Error(`boom at ${stepToFail}`);
        });
      }).toThrow(`boom at ${stepToFail}`);

      expect(db.pragma('user_version', { simple: true })).toBe(9);
      expect(isV10(db)).toBe(false);
      validateV9(db);
      expect(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sensor_logical_purpose_requests'").get()).toBeUndefined();
      expect(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sensor_logical_purpose_events'").get()).toBeUndefined();
      expect(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sensor_logical_import_applications'").get()).toBeUndefined();
      const cols = db.prepare("PRAGMA table_info('sensor_logical_series')").all().map(c => c.name);
      expect(cols).not.toContain('purpose_version');
      db.close();
    }
  });

  test('V9 to V10 post-commit step failure retains committed V10 schema', () => {
    const db = v9Database();
    expect(() => {
      migrateV9ToV10(db, msg => { throw new Error(msg); }, step => {
        if (step === 'v10-after-commit') throw new Error('boom after commit');
      });
    }).toThrow('boom after commit');

    expect(db.pragma('user_version', { simple: true })).toBe(10);
    expect(isV10(db)).toBe(true);
    validateV10(db);
    db.close();
  });

  test('V9 to V10 migration rejects non-V9, unresolved operations, staged generations, staged series, and held coordinator', () => {
    // 1. Non-V9 (V8) database
    {
      const db = v7Database();
      migrateV7ToV8(db);
      expect(() => migrateV9ToV10(db)).toThrow(/Sensor authority schema is not V9/);
      db.close();
    }

    // 2. Staged logical series
    {
      const db = v9Database();
      const { createSensorAssignmentDomain } = require('../lib/sensor-assignment-domain');
      const domain = createSensorAssignmentDomain({ database: db, now: () => 100, randomUUID: () => 'staged-uuid' });
      const map = domain.getNodeMap('node-a');
      domain.assign({
        operation_id: 'cccc1111-1111-4111-8111-111111111111',
        node_id: 'node-a',
        base_version: map.node_version,
        destination: { channel: 1, terrarium: 'terra', name: 'Staged Series', purpose: 'staged-purpose' }
      });
      expect(() => migrateV9ToV10(db)).toThrow(/refuses staged logical series/);
      expect(db.pragma('user_version', { simple: true })).toBe(9);
      db.close();
    }

    // 3. Unresolved assignment operation without staged series
    {
      const db = v9Database();
      const { createSensorAssignmentDomain } = require('../lib/sensor-assignment-domain');
      const domain = createSensorAssignmentDomain({ database: db, now: () => 100, randomUUID: () => 'op-unresolved' });
      const map = domain.getNodeMap('node-a');
      domain.request({
        operation_id: '11111111-1111-4111-8111-111111111111',
        node_id: 'node-a',
        base_version: map.node_version,
        intent: 'save',
        history_policy: 'preserve',
        probes: [{ channel: 1, terrarium: 'terra', label: 'temp' }],
        reset_scopes: [],
        confirm_remove_all: false
      });
      expect(() => migrateV9ToV10(db)).toThrow(/refuses unresolved assignment operations/);
      expect(db.pragma('user_version', { simple: true })).toBe(9);
      db.close();
    }

    // 4. Staged capture generation
    {
      const db = v9Database();
      db.prepare("INSERT INTO sensor_generations VALUES ('producer-a', 'gen-extra-staged', 'terra', 'temp', 2, 'staged', 'capture', 100)").run();
      expect(() => migrateV9ToV10(db)).toThrow(/refuses staged capture generations/);
      expect(db.pragma('user_version', { simple: true })).toBe(9);
      db.close();
    }

    // 5. Existing writer coordinator in any phase (draining, held, blocked)
    for (const phase of ['draining', 'held', 'blocked']) {
      const db = v9Database();
      db.prepare("INSERT INTO sensor_writer_coordinator VALUES (1, 'op-coord', 'owner', 'import', 'all', ?, 100, 100, NULL)").run(phase);
      expect(() => migrateV9ToV10(db)).toThrow(/refuses existing writer coordinator/);
      expect(db.pragma('user_version', { simple: true })).toBe(9);
      expect(isV10(db)).toBe(false);
      db.close();
    }

    // 6. expectedPreflightCheck failure
    {
      const db = v9Database();
      expect(() => migrateV9ToV10(db, msg => { throw new Error(msg); }, () => {}, {
        expectedPreflightCheck: () => { throw new Error('preflight check failed'); }
      })).toThrow(/preflight check failed/);
      expect(db.pragma('user_version', { simple: true })).toBe(9);
      db.close();
    }

    // 7. Table mutation during migration
    {
      const db = v9Database();
      expect(() => migrateV9ToV10(db, msg => { throw new Error(msg); }, step => {
        if (step === 'v10-objects-created') {
          db.prepare("INSERT INTO sensor_producers VALUES ('mutated-producer', 'node-a', 'terra', 'temp', 999)").run();
        }
      })).toThrow(/V9 table changed during V10 migration/);
      expect(db.pragma('user_version', { simple: true })).toBe(9);
      db.close();
    }
  });

  test('V10 table and trigger CHECK / FK / unique constraints enforce data integrity', () => {
    const db = v9Database();
    migrateV9ToV10(db);
    db.exec('DROP TRIGGER sensor_logical_purpose_requests_insert_guard');
    db.exec('DROP TRIGGER sensor_logical_purpose_events_insert_guard');
    const series = db.prepare('SELECT series_id, purpose, purpose_version FROM sensor_logical_series LIMIT 1').get();

    // 1. sensor_logical_series purpose_version checks
    expect(() => db.prepare("INSERT INTO sensor_logical_series VALUES ('s-bad', 'terra', 'label', 'name', 'purpose', 1, 'active', 100, 100, 0)").run()).toThrow(/CHECK constraint/);
    expect(() => db.prepare("INSERT INTO sensor_logical_series VALUES ('s-bad', 'terra', 'label', 'name', 'purpose', 1, 'active', 100, 100, -1)").run()).toThrow(/CHECK constraint/);
    expect(() => db.prepare("INSERT INTO sensor_logical_series VALUES ('s-bad', 'terra', 'label', 'name', 'purpose', 1, 'active', 100, 100, 'text')").run()).toThrow(/CHECK constraint/);

    // 2. sensor_logical_purpose_requests constraints
    const h = hex('a');
    const reqDoc = makePurposeRequestDoc('11111111-1111-4111-8111-111111111111', series.series_id, 1, 'New purpose');
    // Result updated with mismatched purpose_version
    expect(() => db.prepare('INSERT INTO sensor_logical_purpose_requests VALUES (?,?,?,?,?,?,?,?,?)').run(
      reqDoc.value.operation_id, series.series_id, 1, 'New purpose', reqDoc.bytes, reqDoc.sha256, 'updated', 3, 100
    )).toThrow(/CHECK constraint/);
    // Result no_change with mismatched purpose_version
    expect(() => db.prepare('INSERT INTO sensor_logical_purpose_requests VALUES (?,?,?,?,?,?,?,?,?)').run(
      reqDoc.value.operation_id, series.series_id, 1, series.purpose, reqDoc.bytes, reqDoc.sha256, 'no_change', 2, 100
    )).toThrow(/CHECK constraint/);
    // Invalid result value
    expect(() => db.prepare('INSERT INTO sensor_logical_purpose_requests VALUES (?,?,?,?,?,?,?,?,?)').run(
      reqDoc.value.operation_id, series.series_id, 1, 'New purpose', reqDoc.bytes, reqDoc.sha256, 'invalid_result', 2, 100
    )).toThrow(/CHECK constraint/);
    // Invalid request_blob (not a blob)
    expect(() => db.prepare('INSERT INTO sensor_logical_purpose_requests VALUES (?,?,?,?,?,?,?,?,?)').run(
      reqDoc.value.operation_id, series.series_id, 1, 'New purpose', 'not a blob', reqDoc.sha256, 'updated', 2, 100
    )).toThrow(/CHECK constraint/);
    // Invalid request_sha256
    expect(() => db.prepare('INSERT INTO sensor_logical_purpose_requests VALUES (?,?,?,?,?,?,?,?,?)').run(
      reqDoc.value.operation_id, series.series_id, 1, 'New purpose', reqDoc.bytes, 'bad-hex', 'updated', 2, 100
    )).toThrow(/CHECK constraint/);

    // 3. sensor_logical_purpose_events constraints
    // new_version must equal prior_version + 1
    expect(() => db.prepare('INSERT INTO sensor_logical_purpose_events VALUES (?,?,?,?,?,?,?,?,?,?)').run(
      'evt-1', reqDoc.value.operation_id, series.series_id, series.purpose, 'New purpose', 1, 3, reqDoc.sha256, 100, h
    )).toThrow(/CHECK constraint/);
    // new_purpose must differ from prior_purpose
    expect(() => db.prepare('INSERT INTO sensor_logical_purpose_events VALUES (?,?,?,?,?,?,?,?,?,?)').run(
      'evt-1', reqDoc.value.operation_id, series.series_id, series.purpose, series.purpose, 1, 2, reqDoc.sha256, 100, h
    )).toThrow(/CHECK constraint/);

    // 4. sensor_logical_import_applications constraints
    expect(() => db.prepare('INSERT INTO sensor_logical_import_applications VALUES (?,?,?,?,?,?)').run(
      h, 'op-app', 3, Buffer.from('{}'), h, 100
    )).toThrow(/CHECK constraint/);
    expect(() => db.prepare('INSERT INTO sensor_logical_import_applications VALUES (?,?,?,?,?,?)').run(
      'not-hex', 'op-app', 1, Buffer.from('{}'), h, 100
    )).toThrow(/CHECK constraint/);

    db.close();
  });

  test('V10 immutability triggers reject UPDATE and DELETE on immutable tables and fields', () => {
    const db = v9Database();
    migrateV9ToV10(db);
    const series = db.prepare('SELECT series_id, purpose FROM sensor_logical_series LIMIT 1').get();

    // 1. Series scope fields are immutable
    expect(() => db.prepare("UPDATE sensor_logical_series SET series_id='tampered' WHERE series_id=?").run(series.series_id)).toThrow(/immutable/);
    expect(() => db.prepare("UPDATE sensor_logical_series SET terrarium_id='other' WHERE series_id=?").run(series.series_id)).toThrow(/immutable/);
    expect(() => db.prepare("UPDATE sensor_logical_series SET recorded_label='other' WHERE series_id=?").run(series.series_id)).toThrow(/immutable/);
    expect(() => db.prepare("UPDATE sensor_logical_series SET created_at_ms=0 WHERE series_id=?").run(series.series_id)).toThrow(/immutable/);
    expect(() => db.prepare('DELETE FROM sensor_logical_series WHERE series_id=?').run(series.series_id)).toThrow(/immutable/);

    // 2. Direct Purpose and Purpose version updates without matching event are rejected
    expect(() => db.prepare("UPDATE sensor_logical_series SET purpose='Direct update' WHERE series_id=?").run(series.series_id)).toThrow(/immutable/);
    expect(() => db.prepare('UPDATE sensor_logical_series SET purpose_version=2 WHERE series_id=?').run(series.series_id)).toThrow(/immutable/);

    // 3. Purpose request and event immutability
    const reqDoc = makePurposeRequestDoc('22222222-2222-4222-8222-222222222222', series.series_id, 1, 'Valid purpose');
    db.prepare('INSERT INTO sensor_logical_purpose_requests VALUES (?,?,?,?,?,?,?,?,?)').run(
      reqDoc.value.operation_id, series.series_id, 1, 'Valid purpose', reqDoc.bytes, reqDoc.sha256, 'updated', 2, 200
    );
    expect(() => db.prepare("UPDATE sensor_logical_purpose_requests SET purpose='tampered' WHERE operation_id=?").run(reqDoc.value.operation_id)).toThrow(/immutable/);
    expect(() => db.prepare('DELETE FROM sensor_logical_purpose_requests WHERE operation_id=?').run(reqDoc.value.operation_id)).toThrow(/immutable/);

    const evt = makePurposeEvent({
      event_id: 'evt-2',
      operation_id: reqDoc.value.operation_id,
      series_id: series.series_id,
      prior_purpose: series.purpose,
      new_purpose: 'Valid purpose',
      prior_version: 1,
      new_version: 2,
      request_sha256: reqDoc.sha256,
      created_at_ms: 200
    });
    db.prepare('INSERT INTO sensor_logical_purpose_events VALUES (?,?,?,?,?,?,?,?,?,?)').run(
      evt.event_id, evt.operation_id, evt.series_id, evt.prior_purpose, evt.new_purpose, evt.prior_version, evt.new_version, evt.request_sha256, evt.created_at_ms, evt.entry_sha256
    );
    expect(() => db.prepare("UPDATE sensor_logical_purpose_events SET new_purpose='tampered' WHERE event_id='evt-2'").run()).toThrow(/immutable/);
    expect(() => db.prepare("DELETE FROM sensor_logical_purpose_events WHERE event_id='evt-2'").run()).toThrow(/immutable/);

    // 4. Import application immutability
    const appBlob = Buffer.from('{"imported":true}');
    const appHash = sha256(appBlob);
    db.prepare('INSERT INTO sensor_logical_import_applications VALUES (?,?,?,?,?,?)').run(
      hex('f'), 'op-import-1', 2, appBlob, appHash, 200
    );
    expect(() => db.prepare("UPDATE sensor_logical_import_applications SET archive_version=1 WHERE document_sha256=?").run(hex('f'))).toThrow(/immutable/);
    expect(() => db.prepare("DELETE FROM sensor_logical_import_applications WHERE document_sha256=?").run(hex('f'))).toThrow(/immutable/);

    db.close();
  });

  test('V10 insert guards enforce series state, prior version, and updated vs no_change closure', () => {
    const db = v9Database();
    migrateV9ToV10(db);
    const series = db.prepare('SELECT series_id, purpose, purpose_version FROM sensor_logical_series LIMIT 1').get();

    // 1. Request on non-existent series
    const docMissing = makePurposeRequestDoc('33333333-3333-4333-8333-333333333333', hex('f'), 1, 'Missing');
    expect(() => db.prepare('INSERT INTO sensor_logical_purpose_requests VALUES (?,?,?,?,?,?,?,?,?)').run(
      docMissing.value.operation_id, hex('f'), 1, 'Missing', docMissing.bytes, docMissing.sha256, 'updated', 2, 100
    )).toThrow(/invalid purpose request/);

    // 2. Request with base_purpose_version mismatch
    const docVerMismatch = makePurposeRequestDoc('44444444-4444-4444-8444-444444444444', series.series_id, 2, 'Mismatch');
    expect(() => db.prepare('INSERT INTO sensor_logical_purpose_requests VALUES (?,?,?,?,?,?,?,?,?)').run(
      docVerMismatch.value.operation_id, series.series_id, 2, 'Mismatch', docVerMismatch.bytes, docVerMismatch.sha256, 'updated', 3, 100
    )).toThrow(/invalid purpose request/);

    // 3. no_change request with purpose differing from current series purpose
    const docNcMismatch = makePurposeRequestDoc('55555555-5555-4555-8555-555555555555', series.series_id, 1, 'Different purpose');
    expect(() => db.prepare('INSERT INTO sensor_logical_purpose_requests VALUES (?,?,?,?,?,?,?,?,?)').run(
      docNcMismatch.value.operation_id, series.series_id, 1, 'Different purpose', docNcMismatch.bytes, docNcMismatch.sha256, 'no_change', 1, 100
    )).toThrow(/invalid purpose request/);

    // 4. updated request with purpose identical to current series purpose
    const docUpIdentical = makePurposeRequestDoc('66666666-6666-4666-8666-666666666666', series.series_id, 1, series.purpose);
    expect(() => db.prepare('INSERT INTO sensor_logical_purpose_requests VALUES (?,?,?,?,?,?,?,?,?)').run(
      docUpIdentical.value.operation_id, series.series_id, 1, series.purpose, docUpIdentical.bytes, docUpIdentical.sha256, 'updated', 2, 100
    )).toThrow(/invalid purpose request/);

    // 5. Valid no_change request can be inserted, but cannot receive a purpose event
    const docNcOk = makePurposeRequestDoc('77777777-7777-4777-8777-777777777777', series.series_id, 1, series.purpose);
    db.prepare('INSERT INTO sensor_logical_purpose_requests VALUES (?,?,?,?,?,?,?,?,?)').run(
      docNcOk.value.operation_id, series.series_id, 1, series.purpose, docNcOk.bytes, docNcOk.sha256, 'no_change', 1, 100
    );
    expect(() => {
      const evtNc = makePurposeEvent({
        event_id: 'evt-nc-fail',
        operation_id: docNcOk.value.operation_id,
        series_id: series.series_id,
        prior_purpose: series.purpose,
        new_purpose: 'Something else',
        prior_version: 1,
        new_version: 2,
        request_sha256: docNcOk.sha256,
        created_at_ms: 100
      });
      db.prepare('INSERT INTO sensor_logical_purpose_events VALUES (?,?,?,?,?,?,?,?,?,?)').run(
        evtNc.event_id, evtNc.operation_id, evtNc.series_id, evtNc.prior_purpose, evtNc.new_purpose, evtNc.prior_version, evtNc.new_version, evtNc.request_sha256, evtNc.created_at_ms, evtNc.entry_sha256
      );
    }).toThrow(/invalid purpose event/);

    // 6. Event with mismatched request details is rejected
    const docUpOk = makePurposeRequestDoc('88888888-8888-4888-8888-888888888888', series.series_id, 1, 'Valid target');
    db.prepare('INSERT INTO sensor_logical_purpose_requests VALUES (?,?,?,?,?,?,?,?,?)').run(
      docUpOk.value.operation_id, series.series_id, 1, 'Valid target', docUpOk.bytes, docUpOk.sha256, 'updated', 2, 100
    );
    expect(() => {
      const evtBadHash = makePurposeEvent({
        event_id: 'evt-bad-hash',
        operation_id: docUpOk.value.operation_id,
        series_id: series.series_id,
        prior_purpose: series.purpose,
        new_purpose: 'Valid target',
        prior_version: 1,
        new_version: 2,
        request_sha256: hex('0'),
        created_at_ms: 100
      });
      db.prepare('INSERT INTO sensor_logical_purpose_events VALUES (?,?,?,?,?,?,?,?,?,?)').run(
        evtBadHash.event_id, evtBadHash.operation_id, evtBadHash.series_id, evtBadHash.prior_purpose, evtBadHash.new_purpose, evtBadHash.prior_version, evtBadHash.new_version, evtBadHash.request_sha256, evtBadHash.created_at_ms, evtBadHash.entry_sha256
      );
    }).toThrow();

    db.close();
  });

  test('V10 supports full valid Purpose update lifecycle: v1 -> v2 -> v3 and historical no-change validation', () => {
    const db = v9Database();
    migrateV9ToV10(db);
    const series = db.prepare('SELECT series_id, purpose, purpose_version FROM sensor_logical_series LIMIT 1').get();

    // 1. Initial no_change request at version 1
    const req1Nc = makePurposeRequestDoc('aaaaaaaa-1111-4111-8111-111111111111', series.series_id, 1, series.purpose);
    db.prepare('INSERT INTO sensor_logical_purpose_requests VALUES (?,?,?,?,?,?,?,?,?)').run(
      req1Nc.value.operation_id, series.series_id, 1, series.purpose, req1Nc.bytes, req1Nc.sha256, 'no_change', 1, 100
    );
    validateV10(db);

    // 2. First Purpose update: v1 -> v2 ('Ledge basking')
    const req1Up = makePurposeRequestDoc('aaaaaaaa-2222-4222-8222-222222222222', series.series_id, 1, 'Ledge basking');
    db.prepare('INSERT INTO sensor_logical_purpose_requests VALUES (?,?,?,?,?,?,?,?,?)').run(
      req1Up.value.operation_id, series.series_id, 1, 'Ledge basking', req1Up.bytes, req1Up.sha256, 'updated', 2, 200
    );
    const evt1 = makePurposeEvent({
      event_id: 'evt-v1-to-v2',
      operation_id: req1Up.value.operation_id,
      series_id: series.series_id,
      prior_purpose: series.purpose,
      new_purpose: 'Ledge basking',
      prior_version: 1,
      new_version: 2,
      request_sha256: req1Up.sha256,
      created_at_ms: 200
    });
    db.prepare('INSERT INTO sensor_logical_purpose_events VALUES (?,?,?,?,?,?,?,?,?,?)').run(
      evt1.event_id, evt1.operation_id, evt1.series_id, evt1.prior_purpose, evt1.new_purpose, evt1.prior_version, evt1.new_version, evt1.request_sha256, evt1.created_at_ms, evt1.entry_sha256
    );
    db.prepare('UPDATE sensor_logical_series SET purpose=?, purpose_version=2, updated_at_ms=200 WHERE series_id=?').run(
      'Ledge basking', series.series_id
    );
    validateV10(db);

    // 3. no_change request at version 2
    const req2Nc = makePurposeRequestDoc('aaaaaaaa-5555-4555-8555-555555555555', series.series_id, 2, 'Ledge basking');
    db.prepare('INSERT INTO sensor_logical_purpose_requests VALUES (?,?,?,?,?,?,?,?,?)').run(
      req2Nc.value.operation_id, series.series_id, 2, 'Ledge basking', req2Nc.bytes, req2Nc.sha256, 'no_change', 2, 250
    );
    validateV10(db);

    // 4. Second Purpose update: v2 -> v3 ('Basking warm spot')
    const req2Up = makePurposeRequestDoc('aaaaaaaa-3333-4333-8333-333333333333', series.series_id, 2, 'Basking warm spot');
    db.prepare('INSERT INTO sensor_logical_purpose_requests VALUES (?,?,?,?,?,?,?,?,?)').run(
      req2Up.value.operation_id, series.series_id, 2, 'Basking warm spot', req2Up.bytes, req2Up.sha256, 'updated', 3, 300
    );
    const evt2 = makePurposeEvent({
      event_id: 'evt-v2-to-v3',
      operation_id: req2Up.value.operation_id,
      series_id: series.series_id,
      prior_purpose: 'Ledge basking',
      new_purpose: 'Basking warm spot',
      prior_version: 2,
      new_version: 3,
      request_sha256: req2Up.sha256,
      created_at_ms: 300
    });
    db.prepare('INSERT INTO sensor_logical_purpose_events VALUES (?,?,?,?,?,?,?,?,?,?)').run(
      evt2.event_id, evt2.operation_id, evt2.series_id, evt2.prior_purpose, evt2.new_purpose, evt2.prior_version, evt2.new_version, evt2.request_sha256, evt2.created_at_ms, evt2.entry_sha256
    );
    db.prepare('UPDATE sensor_logical_series SET purpose=?, purpose_version=3, updated_at_ms=300 WHERE series_id=?').run(
      'Basking warm spot', series.series_id
    );
    validateV10(db);

    // 5. no_change request at version 3
    const req3Nc = makePurposeRequestDoc('aaaaaaaa-6666-4666-8666-666666666666', series.series_id, 3, 'Basking warm spot');
    db.prepare('INSERT INTO sensor_logical_purpose_requests VALUES (?,?,?,?,?,?,?,?,?)').run(
      req3Nc.value.operation_id, series.series_id, 3, 'Basking warm spot', req3Nc.bytes, req3Nc.sha256, 'no_change', 3, 350
    );
    validateV10(db);

    // 6. Valid import application
    const appDoc = canonicalImportApplicationResult({
      contract_version: 'sensor-logical-series-import-application-v1',
      operation_id: 'bbbb1111-1111-4111-8111-111111111111',
      document_sha256: hex('d'),
      archive_version: 2,
      result: 'applied',
      series_added: 1,
      name_events_added: 0,
      rename_requests_added: 0,
      purpose_events_added: 0,
      purpose_requests_added: 0,
      reservations_added: 0,
      memberships_added: 0,
      detached_memberships: 0,
      applied_at_ms: 400
    });
    db.prepare('INSERT INTO sensor_logical_import_applications VALUES (?,?,?,?,?,?)').run(
      hex('d'), 'bbbb1111-1111-4111-8111-111111111111', 2, appDoc.bytes, appDoc.sha256, 400
    );
    validateV10(db);

    db.close();
  });

  test('decisive import application uniqueness: same document hash conflicts and same operation conflicts', () => {
    const db = v9Database();
    migrateV9ToV10(db);

    const docHash1 = hex('1');
    const docHash2 = hex('2');
    const op1 = '11111111-1111-4111-8111-111111111111';
    const op2 = '22222222-2222-4222-8222-222222222222';
    const appDoc1 = canonicalImportApplicationResult({
      contract_version: 'sensor-logical-series-import-application-v1',
      operation_id: op1,
      document_sha256: docHash1,
      archive_version: 2,
      result: 'applied',
      series_added: 1,
      name_events_added: 0,
      rename_requests_added: 0,
      purpose_events_added: 0,
      purpose_requests_added: 0,
      reservations_added: 0,
      memberships_added: 0,
      detached_memberships: 0,
      applied_at_ms: 100
    });
    const appDoc2 = canonicalImportApplicationResult({
      contract_version: 'sensor-logical-series-import-application-v1',
      operation_id: op2,
      document_sha256: docHash2,
      archive_version: 1,
      result: 'no_change',
      series_added: 0,
      name_events_added: 0,
      rename_requests_added: 0,
      purpose_events_added: 0,
      purpose_requests_added: 0,
      reservations_added: 0,
      memberships_added: 0,
      detached_memberships: 0,
      applied_at_ms: 200
    });

    // Initial valid application
    db.prepare('INSERT INTO sensor_logical_import_applications VALUES (?,?,?,?,?,?)').run(
      docHash1, op1, 2, appDoc1.bytes, appDoc1.sha256, 100
    );
    validateV10(db);

    // 1. Same document hash under second operation must conflict (document_sha256 PRIMARY KEY replay identity)
    expect(() => db.prepare('INSERT INTO sensor_logical_import_applications VALUES (?,?,?,?,?,?)').run(
      docHash1, op2, 1, appDoc2.bytes, appDoc2.sha256, 200
    )).toThrow(/UNIQUE constraint failed: sensor_logical_import_applications\.document_sha256/);

    // 2. Same operation under second document hash must conflict (operation_id UNIQUE constraint)
    expect(() => db.prepare('INSERT INTO sensor_logical_import_applications VALUES (?,?,?,?,?,?)').run(
      docHash2, op1, 1, appDoc2.bytes, appDoc2.sha256, 200
    )).toThrow(/UNIQUE constraint failed: sensor_logical_import_applications\.operation_id/);

    // 3. Different document hash and different operation succeeds
    db.prepare('INSERT INTO sensor_logical_import_applications VALUES (?,?,?,?,?,?)').run(
      docHash2, op2, 1, appDoc2.bytes, appDoc2.sha256, 200
    );
    validateV10(db);

    db.close();
  });

  test('expectedV10Objects and createV10Objects behavior', () => {
    const expected = expectedV10Objects();
    expect(expected.has('sensor_logical_series')).toBe(true);
    expect(expected.has('sensor_logical_purpose_requests')).toBe(true);
    expect(expected.has('sensor_logical_purpose_events')).toBe(true);
    expect(expected.has('sensor_logical_import_applications')).toBe(true);

    const memDb = new Database(':memory:');
    const { V7_SCHEMA } = require('../lib/sensor-authority-schema');
    memDb.exec(V7_SCHEMA);
    memDb.pragma('user_version = 7');
    memDb.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)').run('p', 'n', 't', 'l', 1);
    memDb.prepare('INSERT INTO sensor_node_credentials VALUES (?,?,?,?,?)').run('c', 'n', 'active', 1, null);
    const cfg = Buffer.from('{"channel":0,"terrarium":"t","label":"l"}');
    const cal = Buffer.from('{"temp_offset_c":0,"humidity_offset_pct":0}');
    memDb.prepare('INSERT INTO sensor_config_revisions VALUES (?,?,?,?,?,?)').run('c', 't', 'l', cfg.toString(), sha256(cfg), 1);
    memDb.prepare('INSERT INTO sensor_calibration_revisions VALUES (?,?,?,?,?,?)').run('ca', 't', 'l', cal.toString(), sha256(cal), 1);
    memDb.prepare('INSERT INTO sensor_generations VALUES (?,?,?,?,?,?,?,?)').run('p', 'g', 't', 'l', 1, 'active', 'capture', 1);
    memDb.prepare('INSERT INTO sensor_generation_revisions VALUES (?,?,?,?,?)').run('p', 'g', 'c', 'ca', 1);
    memDb.prepare('INSERT INTO sensor_provisioning_acknowledgments VALUES (?,?,?,?,?,?,?,?,?)').run('p', 'g', 'n', 't', 'l', 1, 'c', 'ca', 1);
    migrateV7ToV8(memDb);
    migrateV8ToV9(memDb);
    migrateV9ToV10(memDb);

    expect(schemaFingerprint(memDb)).toEqual(expectedV10Fingerprint());
    memDb.close();
  });
});
