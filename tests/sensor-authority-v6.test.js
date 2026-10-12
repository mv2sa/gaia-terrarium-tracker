'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const Database = require('better-sqlite3');
const { resolveSensorAuthorityConfig } = require('../lib/sensor-authority-config');
const { openSensorAuthorityStore, validateSchema } = require('../lib/sensor-authority-store');
const { V5_SCHEMA, V6_SCHEMA, classifySchemaState, validateSchema: validatePinnedSchema } = require('../lib/sensor-authority-schema');
const { createSensorAuthorityService } = require('../lib/services/sensor-authority');
const { hashSensorPayload } = require('../lib/sensor-authority-canonical');
const { seedReleasedHistoryReadiness } = require('./helpers/sensor-history-readiness');

let root; let notes; let config;
const hex = character => character.repeat(64);

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'sensor-v6-'));
  notes = path.join(root, 'notes');
  fs.mkdirSync(notes);
  config = resolveSensorAuthorityConfig({ env: { SENSOR_AUTHORITY_ENABLED: '1' }, notesDir: notes, fs });
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function seedV5() {
  fs.mkdirSync(config.authorityDir, { recursive: true });
  const db = new Database(config.dbPath);
  db.pragma('foreign_keys = ON');
  db.exec(V5_SCHEMA);
  db.pragma('user_version = 5');
  db.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)').run('producer', 'node', 'terra', 'label', 1);
  db.prepare("INSERT INTO sensor_generations VALUES ('producer','generation','terra','label',1,'active','capture',1)").run();
  db.prepare('INSERT INTO sensor_config_revisions VALUES (?,?,?,?,?,?)').run('config', 'terra', 'label', '{}', hex('a'), 1);
  db.prepare('INSERT INTO sensor_calibration_revisions VALUES (?,?,?,?,?,?)').run('calibration', 'terra', 'label', '{}', hex('b'), 1);
  db.prepare('INSERT INTO sensor_generation_revisions VALUES (?,?,?,?,?)').run('producer', 'generation', 'config', 'calibration', 1);
  db.prepare('INSERT INTO sensor_events VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run('producer', 'generation', 1, hex('c'), 'reading', 'terra', 'label', 'config', 'calibration', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00', 'Etc/UTC', '2026-01-01T00:00:01.000Z', null, null, 1, 'C', null, null);
  db.prepare("INSERT INTO sensor_node_credentials VALUES ('credential','node','active',1,NULL)").run();
  db.prepare('INSERT INTO sensor_activation_authorizations VALUES (?,?,?,?,?,?,?,?)').run('activation', 'node', 9999999999, '{}\n', hex('d'), hex('e'), 'credential', 1);
  db.close();
}

test('migrates exact populated v5 through v6 to current v7 without changing events', () => {
  seedV5();
  const db = openSensorAuthorityStore({ config, fs, Database, notesDir: notes });
  expect(db.pragma('user_version', { simple: true })).toBe(7);
  expect(db.prepare('SELECT producer_id,generation_id,sequence,payload_hash FROM sensor_events').all()).toEqual([
    { producer_id: 'producer', generation_id: 'generation', sequence: 1, payload_hash: hex('c') }
  ]);
  for (const table of ['sensor_migration_checkpoints', 'sensor_migration_checkpoint_watermarks', 'sensor_migration_premap_exclusions', 'sensor_migration_allocations', 'sensor_migration_lineage', 'sensor_migration_chunk_checkpoints']) {
    expect(db.prepare(`SELECT COUNT(*) count FROM ${table}`).get().count).toBe(0);
  }
  expect(db.prepare('SELECT event_rowid,producer_id,generation_id,sequence FROM sensor_canonical_events').all()).toEqual([
    { event_rowid: 1, producer_id: 'producer', generation_id: 'generation', sequence: 1 }
  ]);
  expect(db.pragma('foreign_key_check')).toEqual([]);
  expect(db.pragma('integrity_check')).toEqual([{ integrity_check: 'ok' }]);
  validateSchema(db);
  db.close();
});

test.each(['v6-created', 'v6-before-commit'])('rolls an interrupted v5-to-v6 migration back at %s', failurePoint => {
  seedV5();
  expect(() => openSensorAuthorityStore({ config, fs, Database, notesDir: notes, schemaMigrationStep(point) { if (point === failurePoint) throw new Error('injected-v6'); } })).toThrow('injected-v6');
  const db = new Database(config.dbPath);
  expect(db.pragma('user_version', { simple: true })).toBe(5);
  expect(db.prepare("SELECT name FROM sqlite_master WHERE name='sensor_migration_checkpoints'").get()).toBeUndefined();
  expect(db.prepare('SELECT COUNT(*) count FROM sensor_events').get().count).toBe(1);
  db.close();
});

test('reports an after-commit callback failure with the complete v6 migration preserved', () => {
  seedV5();
  expect(() => openSensorAuthorityStore({ config, fs, Database, notesDir: notes, schemaMigrationStep(point) { if (point === 'v6-after-commit') throw new Error('after-v6'); } })).toThrow('after-v6');
  const db = new Database(config.dbPath);
  expect(db.pragma('user_version', { simple: true })).toBe(6);
  expect(db.prepare("SELECT name FROM sqlite_master WHERE name='sensor_migration_checkpoints'").get()).toEqual({ name: 'sensor_migration_checkpoints' });
  validatePinnedSchema(db, V6_SCHEMA, message => { throw new Error(message); });
  db.close();
});

test.each([
  ['before commit', 'v6-before-commit', 5, false],
  ['after commit', 'v6-after-commit', 6, true]
])('survives a v6 process crash %s', (_label, crashPoint, expectedVersion, hasV6Objects) => {
  seedV5();
  const script = `
    const fs=require('fs'); const Database=require('better-sqlite3');
    const {openSensorAuthorityStore}=require('./lib/sensor-authority-store');
    const file=process.argv[1],notes=process.argv[2],dir=process.argv[3];
    openSensorAuthorityStore({config:{enabled:true,authorityDir:dir,dbPath:file},fs,Database,notesDir:notes,schemaMigrationStep(point){if(point==='${crashPoint}')process.kill(process.pid,'SIGKILL');}});`;
  const result = spawnSync(process.execPath, ['-e', script, config.dbPath, notes, config.authorityDir], { cwd: path.resolve(__dirname, '..') });
  expect(result.signal).toBe('SIGKILL');
  const db = new Database(config.dbPath);
  expect(db.pragma('user_version', { simple: true })).toBe(expectedVersion);
  expect(classifySchemaState(db, message => { throw new Error(message); })).toBe(expectedVersion === 5 ? 'v5' : 'v6');
  expect(Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE name='sensor_migration_checkpoints'").get())).toBe(hasV6Objects);
  expect(db.prepare('SELECT * FROM sensor_producers').all()).toEqual([
    { producer_id: 'producer', node_id: 'node', terrarium_id: 'terra', label: 'label', created_at_ms: 1 }
  ]);
  expect(db.prepare('SELECT * FROM sensor_generations').all()).toEqual([
    { producer_id: 'producer', generation_id: 'generation', terrarium_id: 'terra', label: 'label', fence: 1, state: 'active', purpose: 'capture', created_at_ms: 1 }
  ]);
  expect(db.prepare('SELECT producer_id,generation_id,sequence,payload_hash,event_type FROM sensor_events').all()).toEqual([
    { producer_id: 'producer', generation_id: 'generation', sequence: 1, payload_hash: hex('c'), event_type: 'reading' }
  ]);
  if (hasV6Objects) validatePinnedSchema(db, V6_SCHEMA, message => { throw new Error(message); });
  else expect(db.prepare('SELECT sql FROM sqlite_master WHERE name=?').get('sensor_events').sql).toContain('PRIMARY KEY(producer_id,generation_id,sequence)');
  expect(db.pragma('foreign_key_check')).toEqual([]);
  expect(db.pragma('integrity_check')).toEqual([{ integrity_check: 'ok' }]);
  db.close();
});

test('canonical reads exclude immutable pre-map evidence while physical history and progress remain explicit', () => {
  seedV5();
  let service = createSensorAuthorityService({ config, openStore: () => openSensorAuthorityStore({ config, fs, Database, notesDir: notes }), hashPayload: hashSensorPayload, validateTerrarium: () => true, now: () => 1000 });
  seedReleasedHistoryReadiness(service);
  service = createSensorAuthorityService({ config, openStore: () => openSensorAuthorityStore({ config, fs, Database, notesDir: notes }), hashPayload: hashSensorPayload, validateTerrarium: () => true, now: () => 1000 });
  const db = service.open();
  db.prepare('INSERT INTO sensor_migration_premap_exclusions VALUES (?,?,?,?,?,?,?,?,?)').run('producer', 'generation', 1, hex('c'), 'reading', 'history-operation', 'premap-retired', hex('6'), 3);
  expect(db.prepare('SELECT COUNT(*) count FROM sensor_events').get().count).toBe(1);
  expect(db.prepare('SELECT COUNT(*) count FROM sensor_canonical_events').get().count).toBe(0);
  expect(service.listEvents({ terrariumId: 'terra', from: '2025-12-31T00:00:00Z', to: '2026-01-02T00:00:00Z' })).toEqual({ rows: [], nextCursor: null });
  expect(service.deliveryProgress()).toMatchObject({ physical_event_count: 1, canonical_event_count: 0, excluded_event_count: 1 });
  expect(service.health()).toMatchObject({ events: 1, physical_event_count: 1, canonical_event_count: 0, excluded_event_count: 1 });
  expect(() => db.prepare("UPDATE sensor_migration_checkpoints SET committed_at_ms=4 WHERE operation_id='history-operation'").run()).toThrow('sensor migration tables are append-only');
  expect(() => db.prepare("DELETE FROM sensor_migration_checkpoints WHERE operation_id='history-operation'").run()).toThrow('sensor migration tables are append-only');
  expect(() => db.prepare("UPDATE sensor_migration_premap_exclusions SET retired_at_ms=4 WHERE producer_id='producer'").run()).toThrow('sensor migration tables are append-only');
  expect(() => db.prepare("DELETE FROM sensor_migration_premap_exclusions WHERE producer_id='producer'").run()).toThrow('sensor migration tables are append-only');
  db.close();
});

test('installs update and delete append-only triggers for every migration table', () => {
  const db = openSensorAuthorityStore({ config, fs, Database, notesDir: notes });
  const targets = db.prepare("SELECT tbl_name,COUNT(*) count FROM sqlite_master WHERE type='trigger' AND name LIKE 'migration_%_append_only_%' GROUP BY tbl_name ORDER BY tbl_name").all();
  expect(targets).toEqual([
    { tbl_name: 'sensor_migration_allocations', count: 2 },
    { tbl_name: 'sensor_migration_checkpoint_watermarks', count: 2 },
    { tbl_name: 'sensor_migration_checkpoints', count: 2 },
    { tbl_name: 'sensor_migration_chunk_checkpoints', count: 2 },
    { tbl_name: 'sensor_migration_lineage', count: 2 },
    { tbl_name: 'sensor_migration_mapped_baseline', count: 2 },
    { tbl_name: 'sensor_migration_premap_exclusions', count: 2 }
  ]);
  db.close();
});
