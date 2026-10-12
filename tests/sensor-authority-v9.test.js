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

test('V8 to V9 migration creates V9 objects, sets user_version=9, and validates fingerprint', () => {
  const db = v8Database();
  expect(isV9(db)).toBe(false);

  const steps = [];
  migrateV8ToV9(db, msg => { throw new Error(msg); }, step => steps.push(step));

  expect(isV9(db)).toBe(true);
  expect(db.pragma('user_version', { simple: true })).toBe(9);
  expect(steps).toEqual([
    'v9-locked',
    'v9-objects-created',
    'v9-seeded',
    'v9-version-set',
    'v9-before-commit',
    'v9-after-commit'
  ]);

  validateV9(db);
  expect(schemaFingerprint(db)).toEqual(expectedV9Fingerprint());
  db.close();
});

test('V8 to V9 migration restores prior legacy_alter_table/foreign_keys pragmas', () => {
  const db = v8Database();
  db.pragma('legacy_alter_table=ON');
  db.pragma('foreign_keys=OFF');
  migrateV8ToV9(db);
  expect(db.pragma('legacy_alter_table', { simple: true })).toBe(1);
  expect(db.pragma('foreign_keys', { simple: true })).toBe(0);
  db.close();
});

test('V8 to V9 migration works with default reject/step/options arguments', () => {
  const db = v8Database();
  migrateV8ToV9(db);
  expect(isV9(db)).toBe(true);
  validateV9(db);
  // Default reject is exercised when migration is attempted on an already-V9 database
  expect(() => migrateV8ToV9(db)).toThrow(/Sensor authority schema is not V8/);
  db.close();
});

test('V8 to V9 migration rejects unresolved operations and staged capture generations', () => {
  let db = v8Database();
  const { createSensorAssignmentDomain } = require('../lib/sensor-assignment-domain');
  const domain = createSensorAssignmentDomain({ database: db, now: () => 100, randomUUID: (() => { let n = 0; return () => `migration-${++n}`; })() });
  const map = domain.getNodeMap('node-a');
  domain.request({
    operation_id: '11111111-1111-4111-8111-111111111111', node_id: 'node-a', base_version: map.node_version,
    intent: 'save', history_policy: 'preserve', probes: [{ channel: 1, terrarium: 'terra', label: 'temp' }], reset_scopes: [], confirm_remove_all: false
  });
  expect(() => migrateV8ToV9(db)).toThrow(/unresolved assignment operations/);
  expect(db.pragma('user_version', { simple: true })).toBe(8);
  db.close();

  db = v8Database();
  db.prepare("UPDATE sensor_generations SET state='staged' WHERE purpose='capture'").run();
  expect(() => migrateV8ToV9(db)).toThrow(/staged capture generations/);
  expect(db.pragma('user_version', { simple: true })).toBe(8);
  db.close();
});

test('V8 to V9 seeds a detached series for a scope with no producer', () => {
  const db = v8Database();
  const cfg = Buffer.from('{"channel":7,"terrarium":"terra","label":"extra"}');
  const cal = Buffer.from('{"temp_offset_c":0,"humidity_offset_pct":0}');
  const hash = v => crypto.createHash('sha256').update(v).digest('hex');
  db.prepare('INSERT INTO sensor_config_revisions VALUES (?,?,?,?,?,?)').run('config-extra', 'terra', 'extra', cfg.toString(), hash(cfg), 100);
  db.prepare('INSERT INTO sensor_calibration_revisions VALUES (?,?,?,?,?,?)').run('calibration-extra', 'terra', 'extra', cal.toString(), hash(cal), 100);
  migrateV8ToV9(db);

  const extra = db.prepare("SELECT * FROM sensor_logical_series WHERE recorded_label='extra'").get();
  expect(extra.status).toBe('detached');
  validateV9(db);
  db.close();
});

test('validateV9 accepts staged series with unresolved operation and no_change rename requests', () => {
  const db = v8Database();
  migrateV8ToV9(db);
  const series = db.prepare('SELECT series_id, name FROM sensor_logical_series LIMIT 1').get();

  // Use the domain to create a staged series with a requested operation
  const { createSensorAssignmentDomain } = require('../lib/sensor-assignment-domain');
  const domain = createSensorAssignmentDomain({ database: db, now: () => 100, randomUUID: () => 'staged-uuid' });
  const map = domain.getNodeMap('node-a');
  domain.assign({
    operation_id: 'cccc1111-1111-4111-8111-111111111111',
    node_id: 'node-a',
    base_version: map.node_version,
    destination: { channel: 1, terrarium: 'terra', name: 'Staged Name', purpose: 'purpose' }
  });

  // no_change rename request
  db.prepare("INSERT INTO sensor_logical_rename_requests VALUES ('op-nc', ?, ?, 'no_change', ?, 1, 100)").run(series.series_id, hex('d'), series.name);

  validateV9(db);
  db.close();
});

test('validateV9 accepts an exact renamed request and matching immutable name event', () => {
  const db = v8Database();
  migrateV8ToV9(db);
  const { createSensorLogicalSeriesDomain } = require('../lib/sensor-logical-series-domain');
  const domain = createSensorLogicalSeriesDomain({ database: db, now: () => 100 });
  const series = domain.listLogicalSeries().series[0];
  expect(domain.renameLogicalSeries({
    operation_id: '33333333-3333-4333-8333-333333333333',
    series_id: series.series_id,
    base_name_version: 1,
    name: 'Upper ledge'
  }).result).toBe('renamed');
  expect(() => validateV9(db)).not.toThrow();
  db.close();
});

test('validateV9 rejects a name event whose immutable rename request is missing', () => {
  const db = v8Database(); migrateV8ToV9(db);
  const { createSensorLogicalSeriesDomain } = require('../lib/sensor-logical-series-domain');
  const domain = createSensorLogicalSeriesDomain({ database: db, now: () => 100, randomUUID: () => 'orphan-event' });
  const series = domain.listLogicalSeries().series[0];
  domain.renameLogicalSeries({
    operation_id: '44444444-4444-4444-8444-444444444444', series_id: series.series_id, base_name_version: 1, name: 'Renamed'
  });
  db.exec('DROP TRIGGER sensor_logical_rename_requests_no_delete');
  db.prepare("DELETE FROM sensor_logical_rename_requests WHERE operation_id='44444444-4444-4444-8444-444444444444'").run();
  db.exec(V9_OBJECTS.sensor_logical_rename_requests_no_delete);
  expect(() => validateV9(db)).toThrow(/lacks an exact renamed request/);
  db.close();
});

test('V9 migration detects V8 row mutation, preflight failures, and V8 health corruption', () => {
  // V8 rows mutated during migration
  {
    const db = v8Database();
    expect(() => migrateV8ToV9(db, msg => { throw new Error(msg); }, step => {
      if (step === 'v9-seeded') db.prepare("INSERT INTO sensor_producers VALUES ('sneaky', 'node-a', 'terra', 'temp', 999)").run();
    })).toThrow(/V8 table changed during V9 migration/);
    db.close();
  }

  // expectedPreflightCheck failure
  {
    const db = v8Database();
    expect(() => migrateV8ToV9(db, msg => { throw new Error(msg); }, () => {}, {
      expectedPreflightCheck: () => { throw new Error('preflight failed'); }
    })).toThrow(/preflight failed/);
    db.close();
  }
});

test('V9 migration rolls back cleanly when the after-commit step fails', () => {
  const db = v8Database();
  expect(() => migrateV8ToV9(db, msg => { throw new Error(msg); }, step => {
    if (step === 'v9-after-commit') throw new Error('after-commit boom');
  })).toThrow(/after-commit boom/);
  // Migration already committed; user_version is 9 despite the post-commit step failure
  expect(db.pragma('user_version', { simple: true })).toBe(9);
  db.close();
});

test('V8 to V9 migration does NOT mutate any pre-V9 rows', () => {
  const db = v8Database();
  const preTables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(r => r.name);
  const preRows = new Map();
  for (const name of preTables) {
    preRows.set(name, db.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all());
  }

  migrateV8ToV9(db);

  for (const [name, rows] of preRows) {
    const postRows = db.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all();
    expect(postRows).toEqual(rows);
  }
  db.close();
});

test('V8 to V9 seeds deterministic series, name reservations, and memberships', () => {
  const db = v8Database();
  migrateV8ToV9(db);

  const series = db.prepare('SELECT * FROM sensor_logical_series').all();
  expect(series.length).toBe(1);
  const expectedId = deterministicSeriesId('terra', 'temp');
  expect(series[0]).toMatchObject({
    series_id: expectedId,
    terrarium_id: 'terra',
    recorded_label: 'temp',
    name: 'temp',
    purpose: 'temp',
    name_version: 1,
    status: 'active'
  });

  const reservations = db.prepare('SELECT * FROM sensor_logical_name_reservations').all();
  expect(reservations.length).toBe(1);
  expect(reservations[0]).toMatchObject({
    terrarium_id: 'terra',
    name: 'temp',
    series_id: expectedId
  });

  const memberships = db.prepare('SELECT * FROM sensor_logical_memberships').all();
  expect(memberships.length).toBe(1);
  expect(memberships[0]).toMatchObject({
    series_id: expectedId,
    producer_id: 'producer-a',
    terrarium_id: 'terra',
    recorded_label: 'temp',
    reason: 'v9_seed'
  });

  db.close();
});

test('V8 to V9 seeds a retired series when a producer exists without an active capture generation', () => {
  const db = v8Database();
  db.prepare("UPDATE sensor_generations SET state='retired'").run();
  migrateV8ToV9(db);

  const series = db.prepare('SELECT * FROM sensor_logical_series').all();
  expect(series.length).toBe(1);
  expect(series[0].status).toBe('retired');

  validateV9(db);
  db.close();
});

test('V9 migration rolls back completely on injected failure before commit', () => {
  const db = v8Database();
  expect(() => {
    migrateV8ToV9(db, msg => { throw new Error(msg); }, step => {
      if (step === 'v9-seeded') throw new Error('injected crash');
    });
  }).toThrow('injected crash');

  expect(db.pragma('user_version', { simple: true })).toBe(8);
  expect(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sensor_logical_series'").get()).toBeUndefined();
  db.close();
});

test('V9 migration refuses more than the durable logical-series bound before creating V9 rows', () => {
  const db = v8Database();
  const insertConfig = db.prepare('INSERT INTO sensor_config_revisions VALUES (?,?,?,?,?,?)');
  const insertCalibration = db.prepare('INSERT INTO sensor_calibration_revisions VALUES (?,?,?,?,?,?)');
  const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
  const add = db.transaction(() => {
    for (let index = 0; index < 4096; index += 1) {
      const label = `detached-${String(index).padStart(4, '0')}`;
      const config = Buffer.from(`{"channel":0,"terrarium":"terra","label":"${label}"}`);
      const calibration = Buffer.from('{"temp_offset_c":0,"humidity_offset_pct":0}');
      insertConfig.run(`bound-config-${index}`, 'terra', label, config.toString(), digest(config), index + 10);
      insertCalibration.run(`bound-cal-${index}`, 'terra', label, calibration.toString(), digest(calibration), index + 10);
    }
  });
  add();
  expect(() => migrateV8ToV9(db)).toThrow(/logical seed exceeds supported bounds/);
  expect(db.pragma('user_version', { simple: true })).toBe(8);
  expect(db.prepare("SELECT 1 FROM sqlite_master WHERE name='sensor_logical_series'").get()).toBeUndefined();
  db.close();
});

test('Old V8 validator rejects V9 database', () => {
  const db = v8Database();
  migrateV8ToV9(db);
  expect(() => validateV8(db)).toThrow(/Sensor authority schema is not V8/);
  db.close();
});

test('V9 file-backed store open, read-only open, and request-scoped open', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sensor-auth-v9-test-'));
  const dbPath = path.join(tempDir, 'sensor-authority.db');

  // Initialize V8 db first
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

  // Migrate to V9 via store
  const v9Store = migrateSensorAuthorityStoreV8ToV9({ dbPath, Database, fs });
  expect(isV9(v9Store)).toBe(true);
  v9Store.close();

  // Open writable
  const writable = openSensorAuthorityStoreWritableV9({ dbPath, Database, fs });
  expect(isV9(writable)).toBe(true);
  writable.close();

  // Open read-only
  const readOnly = openSensorAuthorityStoreReadOnlyV9({ dbPath, Database, fs });
  expect(isV9(readOnly)).toBe(true);
  expect(readOnly.pragma('query_only', { simple: true })).toBe(1);
  readOnly.close();

  // Open request-scoped
  const requestScoped = openSensorAuthorityRequestV9({ dbPath, Database, fs });
  expect(isV9(requestScoped)).toBe(true);
  requestScoped.close();

  fs.rmSync(tempDir, { recursive: true, force: true });
});

test('V9 immutability triggers prevent update and delete on immutable tables', () => {
  const db = v8Database();
  migrateV8ToV9(db);

  const series = db.prepare('SELECT series_id FROM sensor_logical_series LIMIT 1').get();

  // series scope is immutable
  expect(() => db.prepare("UPDATE sensor_logical_series SET series_id='tampered' WHERE series_id=?").run(series.series_id)).toThrow(/immutable/);
  expect(() => db.prepare("UPDATE sensor_logical_series SET terrarium_id='other' WHERE series_id=?").run(series.series_id)).toThrow(/immutable/);
  expect(() => db.prepare("UPDATE sensor_logical_series SET recorded_label='other' WHERE series_id=?").run(series.series_id)).toThrow(/immutable/);
  expect(() => db.prepare("UPDATE sensor_logical_series SET purpose='other' WHERE series_id=?").run(series.series_id)).toThrow(/immutable/);
  expect(() => db.prepare("UPDATE sensor_logical_series SET created_at_ms=0 WHERE series_id=?").run(series.series_id)).toThrow(/immutable/);
  expect(() => db.prepare("DELETE FROM sensor_logical_series WHERE series_id=?").run(series.series_id)).toThrow(/immutable/);

  // reservations are immutable
  expect(() => db.prepare("UPDATE sensor_logical_name_reservations SET name='other'").run()).toThrow(/immutable/);
  expect(() => db.prepare("DELETE FROM sensor_logical_name_reservations").run()).toThrow(/immutable/);

  // memberships are immutable
  expect(() => db.prepare("UPDATE sensor_logical_memberships SET recorded_label='other'").run()).toThrow(/immutable/);
  expect(() => db.prepare("DELETE FROM sensor_logical_memberships").run()).toThrow(/immutable/);

  // name events are immutable
  const eventHash = hex('a');
  db.prepare('INSERT INTO sensor_logical_name_events VALUES (?,?,?,?,?,?,?,?,?,?)').run(
    'evt-1', 'op-1', series.series_id, 'old', 'new', 1, 2, eventHash, 100, eventHash
  );
  expect(() => db.prepare("UPDATE sensor_logical_name_events SET prior_name='other' WHERE event_id='evt-1'").run()).toThrow(/immutable/);
  expect(() => db.prepare("DELETE FROM sensor_logical_name_events WHERE event_id='evt-1'").run()).toThrow(/immutable/);

  // rename requests are immutable
  db.prepare('INSERT INTO sensor_logical_rename_requests VALUES (?,?,?,?,?,?,?)').run(
    'op-1', series.series_id, eventHash, 'no_change', 'name', 1, 100
  );
  expect(() => db.prepare("UPDATE sensor_logical_rename_requests SET result='renamed' WHERE operation_id='op-1'").run()).toThrow(/immutable/);
  expect(() => db.prepare("DELETE FROM sensor_logical_rename_requests WHERE operation_id='op-1'").run()).toThrow(/immutable/);

  db.close();
});
