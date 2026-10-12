'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const Database = require('better-sqlite3');
const { resolveSensorAuthorityConfig } = require('../lib/sensor-authority-config');
const { openSensorAuthorityStore, openSensorAuthorityStoreReadOnlyV6, openSensorAuthorityStoreReadOnlyV7, openSensorAuthorityStoreWritableV6, openSensorAuthorityStoreWritableV7, validateSchema } = require('../lib/sensor-authority-store');
const { V6_SCHEMA } = require('../lib/sensor-authority-schema');

let root; let notes; let config;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'sensor-store-')); notes = path.join(root, 'notes'); fs.mkdirSync(notes); config = resolveSensorAuthorityConfig({ env: { SENSOR_AUTHORITY_ENABLED: '1' }, notesDir: notes, fs }); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

test('disabled opener is inert and enabled opener hardens and initializes idempotently', () => {
  expect(openSensorAuthorityStore({ config: { enabled: false }, fs, Database, notesDir: notes })).toBeNull();
  const db = openSensorAuthorityStore({ config, fs, Database, notesDir: notes });
  expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
  expect(db.pragma('journal_mode', { simple: true })).toBe('wal');
  expect(db.pragma('synchronous', { simple: true })).toBe(2);
  expect(fs.statSync(config.authorityDir).mode & 0o777).toBe(0o700);
  expect(fs.statSync(config.dbPath).mode & 0o777).toBe(0o600);
  validateSchema(db); db.close();
  openSensorAuthorityStore({ config, fs, Database, notesDir: notes }).close();
});

test('rejects unsafe directory/database kinds and malformed schema', () => {
  fs.writeFileSync(config.authorityDir, 'x');
  expect(() => openSensorAuthorityStore({ config, fs, Database, notesDir: notes })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_STORAGE_INSECURE' }));
  fs.rmSync(config.authorityDir); fs.mkdirSync(config.authorityDir);
  fs.mkdirSync(config.dbPath);
  expect(() => openSensorAuthorityStore({ config, fs, Database, notesDir: notes })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_STORAGE_INSECURE' }));
  fs.rmSync(config.dbPath, { recursive: true });
  const db = new Database(':memory:'); db.exec('CREATE TABLE sensor_producers(bad TEXT)');
  expect(() => validateSchema(db)).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_SCHEMA_INVALID' })); db.close();
});

test('read-only v6 opener validates without creating, migrating, chmodding, or changing journal mode', () => {
  fs.mkdirSync(config.authorityDir, { recursive: true }); const initialized = new Database(config.dbPath); initialized.exec(V6_SCHEMA); initialized.pragma('user_version=6'); initialized.pragma('journal_mode = WAL'); initialized.close(); fs.chmodSync(config.authorityDir,0o700); fs.chmodSync(config.dbPath,0o600);
  const beforeMode = fs.statSync(config.dbPath).mode & 0o777; for (const sidecar of [`${config.dbPath}-wal`, `${config.dbPath}-shm`]) if (fs.existsSync(sidecar)) fs.rmSync(sidecar);
  const readOnly = openSensorAuthorityStoreReadOnlyV6({ dbPath: config.dbPath, fs, Database });
  expect(readOnly.pragma('query_only', { simple: true })).toBe(0);
  expect(readOnly.pragma('user_version', { simple: true })).toBe(6);
  expect(readOnly.pragma('journal_mode', { simple: true })).toBe('memory');
  expect(() => readOnly.exec('CREATE TABLE forbidden(value)')).toThrow(); readOnly.close();
  expect(fs.statSync(config.dbPath).mode & 0o777).toBe(beforeMode);
  expect(fs.existsSync(`${config.dbPath}-wal`)).toBe(false); expect(fs.existsSync(`${config.dbPath}-shm`)).toBe(false);
});

test('read-only v6 opener leaves an active source WAL and SHM byte-identical', () => {
  fs.mkdirSync(config.authorityDir, { recursive: true }); const live = new Database(config.dbPath); live.exec(require('../lib/sensor-authority-schema').V6_SCHEMA); live.pragma('user_version=6'); live.pragma('journal_mode=WAL'); live.pragma('wal_autocheckpoint=0'); live.exec('BEGIN IMMEDIATE'); live.prepare("INSERT INTO sensor_node_credentials VALUES ('wal-credential','wal-node','active',1,NULL)").run(); live.exec('COMMIT');
  const targets = [config.dbPath, `${config.dbPath}-wal`, `${config.dbPath}-shm`]; expect(targets.every(file => fs.existsSync(file))).toBe(true); const before = targets.map(file => ({ bytes: fs.readFileSync(file), mode: fs.statSync(file).mode & 0o777, mtime: fs.statSync(file).mtimeMs }));
  const readOnly = openSensorAuthorityStoreReadOnlyV6({ dbPath: config.dbPath, fs, Database }); expect(readOnly.prepare("SELECT 1 FROM sensor_node_credentials WHERE credential_id='wal-credential'").get()).toEqual({ 1: 1 }); readOnly.close();
  targets.forEach((file, index) => { expect(fs.readFileSync(file)).toEqual(before[index].bytes); expect(fs.statSync(file).mode & 0o777).toBe(before[index].mode); expect(fs.statSync(file).mtimeMs).toBe(before[index].mtime); }); live.close();
});

test('writable importer opener accepts exact existing v6 and never migrates drift', () => {
  fs.mkdirSync(config.authorityDir, { recursive: true }); const initialized = new Database(config.dbPath); initialized.exec(V6_SCHEMA); initialized.pragma('user_version=6'); initialized.close(); fs.chmodSync(config.authorityDir,0o700); fs.chmodSync(config.dbPath,0o600);
  const writable = openSensorAuthorityStoreWritableV6({ dbPath: config.dbPath, fs, Database }); expect(writable.pragma('foreign_keys', { simple: true })).toBe(1); writable.close();
  const drift = new Database(config.dbPath); drift.pragma('user_version = 5'); drift.close();
  expect(() => openSensorAuthorityStoreWritableV6({ dbPath: config.dbPath, fs, Database })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_SCHEMA_INVALID' }));
});

test('v7 import openers accept exact current schema and reject v6', () => {
  openSensorAuthorityStore({ config, fs, Database, notesDir: notes }).close();
  const readOnly=openSensorAuthorityStoreReadOnlyV7({dbPath:config.dbPath,fs,Database});expect(readOnly.pragma('user_version',{simple:true})).toBe(7);readOnly.close();
  const writable=openSensorAuthorityStoreWritableV7({dbPath:config.dbPath,fs,Database});expect(writable.pragma('foreign_keys',{simple:true})).toBe(1);writable.close();
  expect(()=>openSensorAuthorityStoreWritableV6({dbPath:config.dbPath,fs,Database})).toThrow(expect.objectContaining({code:'SENSOR_AUTHORITY_SCHEMA_INVALID'}));
});

test('v7 read-only opener copies live WAL sidecars and cleans up after a driver failure', () => {
  const db = openSensorAuthorityStore({ config, fs, Database, notesDir: notes });
  db.pragma('wal_autocheckpoint=0');
  db.exec('BEGIN IMMEDIATE');
  db.prepare("INSERT INTO sensor_node_credentials VALUES ('v7-wal','node','active',1,NULL)").run();
  db.exec('COMMIT');
  const sidecars = [`${config.dbPath}-wal`, `${config.dbPath}-shm`];
  expect(sidecars.every(file => fs.existsSync(file))).toBe(true);

  const originalDatabase = Database;
  let opened = 0;
  function FailingAfterCopy(file, options) {
    opened += 1;
    if (opened === 2) throw new Error('serialized open failed');
    const openedDb = new originalDatabase(file, options);
    if (opened === 1) {
      const pragma = openedDb.pragma.bind(openedDb);
      openedDb.pragma = (statement, pragmaOptions) => {
        if (statement === 'journal_mode = DELETE') return pragma(statement, pragmaOptions);
        return pragma(statement, pragmaOptions);
      };
    }
    return openedDb;
  }
  expect(() => openSensorAuthorityStoreReadOnlyV7({ dbPath: config.dbPath, fs, Database: FailingAfterCopy })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_OPEN_FAILED' }));
  db.close();
});

test('v7 writable opener closes on schema and integrity errors and wraps open errors', () => {
  openSensorAuthorityStore({ config, fs, Database, notesDir: notes }).close();
  class Broken { constructor() { throw new Error('v7 driver'); } }
  expect(() => openSensorAuthorityStoreWritableV7({ dbPath: config.dbPath, fs, Database: Broken })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_OPEN_FAILED' }));

  const drift = new Database(config.dbPath);
  drift.pragma('user_version=6');
  drift.close();
  expect(() => openSensorAuthorityStoreWritableV7({ dbPath: config.dbPath, fs, Database })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_SCHEMA_INVALID' }));
});

test('v7 read-only opener preserves pinned schema errors and reports integrity failures', () => {
  openSensorAuthorityStore({ config, fs, Database, notesDir: notes }).close();
  const invalid = new Database(config.dbPath);
  invalid.exec('CREATE TABLE unexpected(value TEXT)');
  invalid.close();
  expect(() => openSensorAuthorityStoreReadOnlyV7({ dbPath: config.dbPath, fs, Database })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_SCHEMA_INVALID' }));

  class IntegrityBroken extends Database {
    pragma(statement, options) {
      if (statement === 'integrity_check') return [{ integrity_check: 'not ok' }];
      return super.pragma(statement, options);
    }
  }
  const clean = new Database(config.dbPath);
  clean.exec('DROP TABLE unexpected');
  clean.close();
  expect(() => openSensorAuthorityStoreReadOnlyV7({ dbPath: config.dbPath, fs, Database: IntegrityBroken })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_SCHEMA_INVALID' }));
});

test('importer openers reject integrity faults and unsafe sidecars', () => {
  openSensorAuthorityStore({ config, fs, Database, notesDir: notes }).close();
  const corrupt = new Database(config.dbPath); corrupt.pragma('foreign_keys=OFF'); corrupt.exec("INSERT INTO sensor_generation_revisions VALUES ('missing','missing','missing','missing',1)"); corrupt.close();
  expect(() => openSensorAuthorityStoreReadOnlyV6({ dbPath: config.dbPath, fs, Database })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_SCHEMA_INVALID' }));
  fs.rmSync(config.dbPath); fs.writeFileSync(config.dbPath, 'bad'); expect(() => openSensorAuthorityStoreReadOnlyV6({ dbPath: config.dbPath, fs, Database })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_SCHEMA_INVALID' }));
});

test('importer openers wrap driver-open failures and reject unsafe sidecars', () => {
  fs.mkdirSync(config.authorityDir, { recursive: true }); fs.writeFileSync(config.dbPath, 'x');
  const Broken = function Broken() { throw new Error('driver'); };
  expect(() => openSensorAuthorityStoreReadOnlyV6({ dbPath: config.dbPath, fs, Database: Broken })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_OPEN_FAILED' }));
  expect(() => openSensorAuthorityStoreWritableV6({ dbPath: config.dbPath, fs, Database: Broken })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_OPEN_FAILED' }));
  fs.mkdirSync(`${config.dbPath}-wal`); expect(() => openSensorAuthorityStoreReadOnlyV6({ dbPath: config.dbPath, fs, Database })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_STORAGE_INSECURE' }));
});

test.each([
  ['relative', () => openSensorAuthorityStoreReadOnlyV6({ dbPath: 'relative.db', fs, Database })],
  ['missing', () => openSensorAuthorityStoreReadOnlyV6({ dbPath: path.join(root, 'missing', 'authority.db'), fs, Database })],
  ['directory', () => { fs.mkdirSync(config.authorityDir, { recursive: true }); fs.mkdirSync(config.dbPath); return openSensorAuthorityStoreReadOnlyV6({ dbPath: config.dbPath, fs, Database }); }]
])('read-only importer opener rejects %s path', (_label, open) => {
  expect(open).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_STORAGE_INSECURE' }));
});

test.each([
  ['primary key', 'sensor_events', 'PRIMARY KEY(producer_id,generation_id,sequence)', 'UNIQUE(producer_id,generation_id,sequence)'],
  ['foreign key', 'sensor_events', ',FOREIGN KEY(producer_id,generation_id) REFERENCES sensor_generations(producer_id,generation_id)', ''],
  ['event check', 'sensor_events', "CHECK(event_type IN ('reading','heater_marker','gap_marker'))", ''],
  ['coordinator singleton check', 'sensor_writer_coordinator', 'CHECK(singleton=1)', '']
])('rejects weakened %s constraints despite identical column names', (_label, table, required, weakened) => {
  openSensorAuthorityStore({ config, fs, Database, notesDir: notes }).close();
  const tamper = new Database(config.dbPath);
  const row = tamper.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(table);
  tamper.pragma('foreign_keys = OFF');
  tamper.exec(`ALTER TABLE ${table} RENAME TO weakened_old; ${row.sql.replace(required, weakened)}; DROP TABLE weakened_old;`);
  if (table === 'sensor_events') tamper.exec('CREATE INDEX sensor_events_scope_time ON sensor_events(terrarium_id,label,observed_at_utc,sequence)');
  tamper.close();
  expect(() => openSensorAuthorityStore({ config, fs, Database, notesDir: notes })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_SCHEMA_INVALID' }));
});

test('rejects weakened scoped active-generation uniqueness', () => {
  const db = openSensorAuthorityStore({ config, fs, Database, notesDir: notes });
  db.exec("DROP INDEX sensor_one_active_generation; CREATE UNIQUE INDEX sensor_one_active_generation ON sensor_generations(terrarium_id,label,generation_id) WHERE state='active'");
  expect(() => validateSchema(db)).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_SCHEMA_INVALID' })); db.close();
});

test('migrates an exact populated v1 store to v2 without changing identities or foreign keys', () => {
  const { V1_SCHEMA } = require('../lib/sensor-authority-schema');
  fs.mkdirSync(config.authorityDir, { recursive: true });
  const v1 = new Database(config.dbPath); v1.pragma('foreign_keys = ON'); v1.exec(V1_SCHEMA);
  v1.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)').run('p1', 'n1', 'terra', 'temp', 1);
  v1.prepare('INSERT INTO sensor_generations VALUES (?,?,?,?,?,?,?)').run('p1', 'g0', 'terra', 'temp', 1, 0, 1);
  v1.prepare('INSERT INTO sensor_generations VALUES (?,?,?,?,?,?,?)').run('p1', 'g1', 'terra', 'temp', 2, 1, 2);
  v1.prepare('INSERT INTO sensor_config_revisions VALUES (?,?,?,?,?,?)').run('cfg', 'terra', 'temp', '{}', 'a'.repeat(64), 1);
  v1.prepare('INSERT INTO sensor_calibration_revisions VALUES (?,?,?,?,?,?)').run('cal', 'terra', 'temp', '{}', 'b'.repeat(64), 1);
  v1.prepare('INSERT INTO sensor_generation_revisions VALUES (?,?,?,?,?)').run('p1', 'g1', 'cfg', 'cal', 2);
  v1.prepare('INSERT INTO sensor_provisioning_acknowledgments VALUES (?,?,?,?,?,?,?,?,?)').run('p1', 'g1', 'n1', 'terra', 'temp', 2, 'cfg', 'cal', 3);
  v1.prepare('INSERT INTO sensor_events VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run('p1', 'g1', 1, 'c'.repeat(64), 'reading', 'terra', 'temp', 'cfg', 'cal', '2026-01-01T00:00:00.000Z', '2025-12-31 16:00:00', 'America/Los_Angeles', '2026-01-01T00:00:01.000Z', 1, 'C', 1, 'C', null, null);
  v1.prepare('INSERT INTO sensor_events VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run('p1', 'g1', 2, 'd'.repeat(64), 'gap_marker', 'terra', 'temp', 'cfg', 'cal', '2026-01-01T00:01:00.000Z', '2025-12-31 16:01:00', 'America/Los_Angeles', '2026-01-01T00:01:01.000Z', null, null, null, null, null, null);
  v1.prepare('INSERT INTO sensor_gap_markers VALUES (?,?,?,?,?)').run('p1', 'g1', 2, 4, 'local_storage');
  const tables = ['sensor_producers', 'sensor_config_revisions', 'sensor_calibration_revisions', 'sensor_generation_revisions', 'sensor_provisioning_acknowledgments', 'sensor_events', 'sensor_gap_markers'];
  const beforeRows = Object.fromEntries(tables.map(table => [table, v1.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]));
  v1.close();

  const db = openSensorAuthorityStore({ config, fs, Database, notesDir: notes });
  expect(db.pragma('user_version', { simple: true })).toBe(7);
  expect(db.prepare("SELECT name FROM sqlite_master WHERE name='sensor_staged_acknowledgments'").get()).toEqual({ name: 'sensor_staged_acknowledgments' });
  expect(db.prepare("SELECT name FROM sqlite_master WHERE name='sensor_activation_transitions'").get()).toEqual({ name: 'sensor_activation_transitions' });
  expect(db.prepare('SELECT producer_id,generation_id,state FROM sensor_generations ORDER BY generation_id').all()).toEqual([
    { producer_id: 'p1', generation_id: 'g0', state: 'retired' },
    { producer_id: 'p1', generation_id: 'g1', state: 'active' }
  ]);
  for (const table of tables) expect(db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()).toEqual(beforeRows[table]);
  expect(db.pragma('foreign_key_check')).toEqual([]);
  expect(db.prepare("SELECT sql FROM sqlite_master WHERE name='sensor_generation_revisions'").get().sql).toContain('REFERENCES sensor_generations');
  expect(db.prepare("SELECT sql FROM sqlite_master WHERE name='sensor_generation_revisions'").get().sql).not.toContain('sensor_generations_v1');
  db.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)').run('p2', 'n2', 'terra2', 'temp', 3);
  db.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)').run('p3', 'n3', 'terra3', 'temp', 4);
  db.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)').run('p4', 'n4', 'terra4', 'temp', 5);
  expect(() => db.prepare("INSERT INTO sensor_generations VALUES ('p2','g2','terra2','temp',1,'staged','capture',3)").run()).not.toThrow();
  expect(() => db.prepare("INSERT INTO sensor_generations VALUES ('p3','g3','terra2','temp',1,'staged','capture',4)").run()).toThrow();
  expect(() => db.prepare("INSERT INTO sensor_generations VALUES ('p3','g3','terra3','temp',1,'active','capture',4)").run()).not.toThrow();
  expect(() => db.prepare("INSERT INTO sensor_generations VALUES ('p4','g4','terra3','temp',1,'active','capture',5)").run()).toThrow();
  validateSchema(db); db.close();
  openSensorAuthorityStore({ config, fs, Database, notesDir: notes }).close();
});

test('rejects schema version mismatches and drift without modifying them', () => {
  const { V1_SCHEMA } = require('../lib/sensor-authority-schema');
  fs.mkdirSync(config.authorityDir, { recursive: true });
  const db = new Database(config.dbPath); db.exec(V1_SCHEMA); db.pragma('user_version = 7'); db.close();
  expect(() => openSensorAuthorityStore({ config, fs, Database, notesDir: notes })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_SCHEMA_INVALID' }));
  const verify = new Database(config.dbPath);
  expect(verify.pragma('user_version', { simple: true })).toBe(7);
  expect(verify.prepare("SELECT name FROM sqlite_master WHERE name='sensor_generations_v1'").get()).toBeUndefined(); verify.close();
});

test('rejects schema drift without changing its journal mode', () => {
  fs.mkdirSync(config.authorityDir, { recursive: true });
  const drift = new Database(config.dbPath); drift.pragma('journal_mode = DELETE'); drift.exec('CREATE TABLE unexpected(value TEXT)'); drift.close();
  expect(() => openSensorAuthorityStore({ config, fs, Database, notesDir: notes })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_SCHEMA_INVALID' }));
  const verify = new Database(config.dbPath);
  expect(verify.pragma('journal_mode', { simple: true })).toBe('delete');
  expect(verify.prepare("SELECT name FROM sqlite_master WHERE name='unexpected'").get()).toEqual({ name: 'unexpected' }); verify.close();
});

test('migrates exact populated v2 to v3 to v4 and rolls back interrupted v4 creation', () => {
  const { V2_SCHEMA } = require('../lib/sensor-authority-schema');
  fs.mkdirSync(config.authorityDir, { recursive: true }); const v2 = new Database(config.dbPath); v2.exec(V2_SCHEMA); v2.pragma('user_version = 2');
  v2.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)').run('p', 'n', 'terra', 'temp', 1);
  v2.prepare("INSERT INTO sensor_generations VALUES (?,?,?,?,?,'active',?)").run('p', 'g', 'terra', 'temp', 1, 1); v2.close();
  expect(() => openSensorAuthorityStore({ config, fs, Database, notesDir: notes, schemaMigrationStep(point) { if (point === 'v3-created') throw new Error('v3 injected'); } })).toThrow('v3 injected');
  let verify = new Database(config.dbPath); expect(verify.pragma('user_version', { simple: true })).toBe(2); expect(verify.prepare("SELECT name FROM sqlite_master WHERE name='sensor_staged_acknowledgments'").get()).toBeUndefined(); verify.close();
  expect(() => openSensorAuthorityStore({ config, fs, Database, notesDir: notes, schemaMigrationStep(point) { if (point === 'v4-created') throw new Error('v4 injected'); } })).toThrow('v4 injected');
  verify = new Database(config.dbPath); expect(verify.pragma('user_version', { simple: true })).toBe(3); expect(verify.prepare("SELECT name FROM sqlite_master WHERE name='sensor_staged_acknowledgments'").get()).toEqual({ name: 'sensor_staged_acknowledgments' }); expect(verify.prepare("SELECT name FROM sqlite_master WHERE name='sensor_activation_transitions'").get()).toBeUndefined(); verify.close();
  const db = openSensorAuthorityStore({ config, fs, Database, notesDir: notes });
  expect(db.pragma('user_version', { simple: true })).toBe(7); expect(db.prepare('SELECT producer_id,generation_id,state,purpose FROM sensor_generations').get()).toEqual({ producer_id: 'p', generation_id: 'g', state: 'active', purpose: 'capture' }); db.close();
  verify = openSensorAuthorityStore({ config, fs, Database, notesDir: notes }); expect(verify.pragma('user_version', { simple: true })).toBe(7); verify.close();
});

test('propagates a v3 writer lock without partial additions', () => {
  const { V2_SCHEMA, ensureCurrentSchema } = require('../lib/sensor-authority-schema');
  const db = {
    inTransaction: false,
    pragma(statement, options) { if (statement === 'user_version' && options?.simple) return 2; throw new Error('unexpected pragma'); },
    prepare(sql) { if (sql.startsWith('SELECT name,sql,type')) return { all: () => { const real = new Database(':memory:'); real.exec(V2_SCHEMA); const rows = real.prepare("SELECT name,sql,type FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite@_%' ESCAPE '@'").all(); real.close(); return rows; } }; throw new Error('unexpected prepare'); },
    exec(statement) { if (statement === 'BEGIN IMMEDIATE') throw new Error('locked-v3'); throw new Error('unexpected mutation'); }
  };
  expect(() => ensureCurrentSchema(db, message => { throw new Error(message); })).toThrow('locked-v3');
});

test('propagates a v4 writer lock without partial additions', () => {
  const { V3_SCHEMA, ensureCurrentSchema } = require('../lib/sensor-authority-schema');
  const db = {
    inTransaction: false,
    pragma(statement, options) { if (statement === 'user_version' && options?.simple) return 3; throw new Error('unexpected pragma'); },
    prepare(sql) { if (sql.startsWith('SELECT name,sql,type')) return { all: () => { const real = new Database(':memory:'); real.exec(V3_SCHEMA); const rows = real.prepare("SELECT name,sql,type FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite@_%' ESCAPE '@'").all(); real.close(); return rows; } }; throw new Error('unexpected prepare'); },
    exec(statement) { if (statement === 'BEGIN IMMEDIATE') throw new Error('locked-v4'); throw new Error('unexpected mutation'); }
  };
  expect(() => ensureCurrentSchema(db, message => { throw new Error(message); })).toThrow('locked-v4');
});

test.each(['locked', 'rebuilt'])('rolls an interrupted v1 migration back at %s', failurePoint => {
  const { V1_SCHEMA } = require('../lib/sensor-authority-schema');
  fs.mkdirSync(config.authorityDir, { recursive: true });
  const v1 = new Database(config.dbPath); v1.exec(V1_SCHEMA); v1.close();
  expect(() => openSensorAuthorityStore({ config, fs, Database, notesDir: notes, schemaMigrationStep(point) { if (point === failurePoint) throw new Error('injected'); } })).toThrow('injected');
  const verify = new Database(config.dbPath);
  expect(verify.pragma('user_version', { simple: true })).toBe(0);
  expect(verify.prepare("SELECT name FROM sqlite_master WHERE name='sensor_generations_v1'").get()).toBeUndefined();
  expect(verify.prepare("SELECT name FROM pragma_table_info('sensor_generations') WHERE name='active'").get()).toEqual({ name: 'active' }); verify.close();
});

test('rolls an interrupted fresh v2 creation back', () => {
  expect(() => openSensorAuthorityStore({ config, fs, Database, notesDir: notes, schemaMigrationStep(point) { if (point === 'fresh-locked') throw new Error('injected'); } })).toThrow('injected');
  const verify = new Database(config.dbPath);
  expect(verify.pragma('user_version', { simple: true })).toBe(0);
  expect(verify.prepare("SELECT name FROM sqlite_master WHERE sql IS NOT NULL").all()).toEqual([]); verify.close();
});

test('propagates a fresh-store writer lock without attempting partial schema creation', () => {
  const { ensureCurrentSchema } = require('../lib/sensor-authority-schema');
  const db = {
    inTransaction: false,
    pragma(statement, options) { if (statement === 'user_version' && options?.simple) return 0; throw new Error('unexpected pragma'); },
    prepare() { return { all: () => [] }; },
    exec(statement) { if (statement === 'BEGIN IMMEDIATE') throw new Error('locked'); throw new Error('unexpected mutation'); }
  };
  expect(() => ensureCurrentSchema(db, message => { throw new Error(message); })).toThrow('locked');
});

test('rejects corrupt integrity and foreign keys before migration', () => {
  const { V1_SCHEMA } = require('../lib/sensor-authority-schema');
  fs.mkdirSync(config.authorityDir, { recursive: true });
  const v1 = new Database(config.dbPath); v1.exec(V1_SCHEMA); v1.close();
  function CorruptIntegrity(file) {
    const db = new Database(file); const pragma = db.pragma.bind(db);
    db.pragma = (statement, options) => statement === 'integrity_check' ? [] : pragma(statement, options);
    return db;
  }
  expect(() => openSensorAuthorityStore({ config, fs, Database: CorruptIntegrity, notesDir: notes })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_SCHEMA_INVALID' }));
  const invalid = new Database(config.dbPath); invalid.pragma('foreign_keys = OFF');
  invalid.prepare('INSERT INTO sensor_generation_revisions VALUES (?,?,?,?,?)').run('missing', 'missing', 'cfg', 'cal', 1); invalid.close();
  expect(() => openSensorAuthorityStore({ config, fs, Database, notesDir: notes })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_SCHEMA_INVALID' }));
  const verify = new Database(config.dbPath); expect(verify.pragma('user_version', { simple: true })).toBe(0); verify.close();
});

test('rolls back a detected row mismatch after rebuilding', () => {
  const { V1_SCHEMA } = require('../lib/sensor-authority-schema');
  fs.mkdirSync(config.authorityDir, { recursive: true });
  const v1 = new Database(config.dbPath); v1.exec(V1_SCHEMA);
  v1.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)').run('p', 'n', 'terra', 'temp', 1);
  v1.prepare('INSERT INTO sensor_generations VALUES (?,?,?,?,?,?,?)').run('p', 'g', 'terra', 'temp', 1, 1, 1); v1.close();
  expect(() => openSensorAuthorityStore({ config, fs, Database, notesDir: notes, schemaMigrationStep(point, db) { if (point === 'rebuilt') db.prepare('UPDATE sensor_generations SET created_at_ms=2').run(); } })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_SCHEMA_INVALID' }));
  const verify = new Database(config.dbPath);
  expect(verify.prepare("SELECT name FROM pragma_table_info('sensor_generations') WHERE name='active'").get()).toEqual({ name: 'active' });
  expect(verify.prepare('SELECT created_at_ms FROM sensor_generations').get()).toEqual({ created_at_ms: 1 }); verify.close();
});

test('writer contention fails before mutation and leaves v1 intact', () => {
  const { V1_SCHEMA, ensureCurrentSchema } = require('../lib/sensor-authority-schema');
  fs.mkdirSync(config.authorityDir, { recursive: true });
  const seed = new Database(config.dbPath); seed.exec(V1_SCHEMA); seed.close();
  const blocker = new Database(config.dbPath); blocker.exec('BEGIN IMMEDIATE');
  const contender = new Database(config.dbPath); contender.pragma('busy_timeout = 1');
  expect(() => ensureCurrentSchema(contender, message => { throw new Error(message); })).toThrow();
  blocker.exec('ROLLBACK'); blocker.close(); contender.close();
  const verify = new Database(config.dbPath);
  expect(verify.pragma('user_version', { simple: true })).toBe(0);
  expect(verify.prepare("SELECT name FROM sqlite_master WHERE name='sensor_generations_v1'").get()).toBeUndefined(); verify.close();
});

test.each([
  ['before commit', 'rebuilt', 0, 'active'],
  ['after commit', 'after-commit', 2, 'state']
])('survives a process crash %s', (_label, crashPoint, expectedVersion, expectedColumn) => {
  const script = `
    const fs=require('fs'); const Database=require('better-sqlite3');
    const { V1_SCHEMA }=require('./lib/sensor-authority-schema');
    const { openSensorAuthorityStore }=require('./lib/sensor-authority-store');
    const file=process.argv[1], notes=process.argv[2], authority=process.argv[3];
    fs.mkdirSync(authority,{recursive:true}); const seed=new Database(file); seed.exec(V1_SCHEMA); seed.close();
    openSensorAuthorityStore({config:{enabled:true,authorityDir:authority,dbPath:file},fs,Database,notesDir:notes,
      schemaMigrationStep(point){
        if(point==='${crashPoint}') process.kill(process.pid,'SIGKILL');
      }
    });
  `;
  const result = spawnSync(process.execPath, ['-e', script, config.dbPath, notes, config.authorityDir], { cwd: path.resolve(__dirname, '..') });
  expect(result.signal).toBe('SIGKILL');
  const reopened = new Database(config.dbPath);
  expect(reopened.pragma('user_version', { simple: true })).toBe(expectedVersion);
  expect(reopened.prepare("SELECT name FROM pragma_table_info('sensor_generations') WHERE name=?").get(expectedColumn)).toEqual({ name: expectedColumn });
  reopened.close();
  if (expectedVersion === 2) openSensorAuthorityStore({ config, fs, Database, notesDir: notes }).close();
});

test.each([
  ['active credential uniqueness', 'sensor_one_active_credential'],
  ['pending credential uniqueness', 'sensor_one_pending_credential'],
  ['nonce expiry lookup', 'sensor_credential_nonces_expiry']
])('rejects missing pinned %s index', (_label, index) => {
  const db = openSensorAuthorityStore({ config, fs, Database, notesDir: notes }); db.exec(`DROP INDEX ${index}`);
  expect(() => validateSchema(db)).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_SCHEMA_INVALID' })); db.close();
});

test('pins credential terrarium binding cascade and composite identity', () => {
  const db = openSensorAuthorityStore({ config, fs, Database, notesDir: notes });
  const sql = db.prepare("SELECT sql FROM sqlite_master WHERE name='sensor_credential_terrariums'").get().sql;
  db.pragma('foreign_keys = OFF'); db.exec(`ALTER TABLE sensor_credential_terrariums RENAME TO old_bindings; ${sql.replace(' ON DELETE CASCADE', '')}; DROP TABLE old_bindings;`);
  expect(() => validateSchema(db)).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_SCHEMA_INVALID' })); db.close();
});

test('pins cascade behavior for nonce and proof references', () => {
  const db = openSensorAuthorityStore({ config, fs, Database, notesDir: notes });
  const nonceSql = db.prepare("SELECT sql FROM sqlite_master WHERE name='sensor_credential_nonces'").get().sql;
  const proofSql = db.prepare("SELECT sql FROM sqlite_master WHERE name='sensor_credential_proofs'").get().sql;
  expect(nonceSql).toContain('REFERENCES sensor_node_credentials(credential_id) ON DELETE CASCADE');
  expect(proofSql).toContain('REFERENCES sensor_node_credentials(credential_id) ON DELETE CASCADE');
  db.close();
});

test('pins generation revision and provisioning acknowledgment identities', () => {
  const db = openSensorAuthorityStore({ config, fs, Database, notesDir: notes });
  const revisions = db.prepare("SELECT sql FROM sqlite_master WHERE name='sensor_generation_revisions'").get().sql;
  const acknowledgments = db.prepare("SELECT sql FROM sqlite_master WHERE name='sensor_provisioning_acknowledgments'").get().sql;
  expect(revisions).toContain('PRIMARY KEY(producer_id,generation_id)');
  expect(revisions).toContain('REFERENCES sensor_config_revisions(revision_id)');
  expect(revisions).toContain('REFERENCES sensor_calibration_revisions(revision_id)');
  expect(revisions).toContain('FOREIGN KEY(producer_id,generation_id) REFERENCES sensor_generations(producer_id,generation_id)');
  expect(acknowledgments).toContain('PRIMARY KEY(producer_id,generation_id)');
  expect(acknowledgments).toContain('FOREIGN KEY(producer_id,generation_id,config_revision_id,calibration_revision_id) REFERENCES sensor_generation_revisions(producer_id,generation_id,config_revision_id,calibration_revision_id)');
  db.close();
});

test('activation transition generation identity includes producer id', () => {
  const db = openSensorAuthorityStore({ config, fs, Database, notesDir: notes });
  const sql = db.prepare("SELECT sql FROM sqlite_master WHERE name='sensor_activation_new_generations'").get().sql;
  expect(sql).toContain('UNIQUE(activation_id,producer_id,generation_id)');
  db.pragma('foreign_keys = OFF');
  db.prepare('INSERT INTO sensor_activation_new_generations VALUES (?,?,?,?,?,?)').run('act', 'terra-a', 'label', 'producer-a', 'shared-generation', 2);
  expect(() => db.prepare('INSERT INTO sensor_activation_new_generations VALUES (?,?,?,?,?,?)').run('act', 'terra-b', 'label', 'producer-b', 'shared-generation', 2)).not.toThrow();
  db.close();
});

test('rejects weakened provisioning acknowledgment binding', () => {
  const db = openSensorAuthorityStore({ config, fs, Database, notesDir: notes });
  const sql = db.prepare("SELECT sql FROM sqlite_master WHERE name='sensor_provisioning_acknowledgments'").get().sql;
  db.pragma('foreign_keys = OFF');
  db.exec(`ALTER TABLE sensor_provisioning_acknowledgments RENAME TO old_ack; ${sql.replace(',FOREIGN KEY(producer_id,generation_id,config_revision_id,calibration_revision_id) REFERENCES sensor_generation_revisions(producer_id,generation_id,config_revision_id,calibration_revision_id)', '')}; DROP TABLE old_ack;`);
  expect(() => validateSchema(db)).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_SCHEMA_INVALID' })); db.close();
});

test('rejects added schema objects the pinned DDL never granted', () => {
  const db = openSensorAuthorityStore({ config, fs, Database, notesDir: notes });
  db.exec("CREATE TRIGGER refuse_events BEFORE INSERT ON sensor_events BEGIN SELECT RAISE(ABORT,'refused'); END;");
  expect(() => validateSchema(db)).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_SCHEMA_INVALID' }));
  db.exec('DROP TRIGGER refuse_events; CREATE UNIQUE INDEX extra_unique ON sensor_events(received_at_utc)');
  expect(() => validateSchema(db)).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_SCHEMA_INVALID' }));
  db.exec('DROP INDEX extra_unique');
  expect(() => validateSchema(db)).not.toThrow();
  db.close();
});

test('rejects a missing required query index', () => {
  const db = openSensorAuthorityStore({ config, fs, Database, notesDir: notes }); db.exec('DROP INDEX sensor_events_scope_time');
  expect(() => validateSchema(db)).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_SCHEMA_INVALID' })); db.close();
});

test('rejects a malformed required query index', () => {
  const db = openSensorAuthorityStore({ config, fs, Database, notesDir: notes }); db.exec('DROP INDEX sensor_events_scope_time; CREATE INDEX sensor_events_scope_time ON sensor_events(terrarium_id,label,sequence)');
  expect(() => validateSchema(db)).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_SCHEMA_INVALID' })); db.close();
});

test('classifies open failures and filesystem stat failures', () => {
  class Broken { constructor() { throw new Error('no'); } }
  expect(() => openSensorAuthorityStore({ config, fs, Database: Broken, notesDir: notes })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_OPEN_FAILED' }));
  const brokenFs = { ...fs, lstatSync() { throw Object.assign(new Error('denied'), { code: 'EACCES' }); } };
  expect(() => openSensorAuthorityStore({ config, fs: brokenFs, Database, notesDir: notes })).toThrow('denied');
  const wrongModeFs = { ...fs, lstatSync(target) { const value = fs.lstatSync(target); return { ...value, mode: (value.mode & ~0o777) | 0o755, isDirectory: () => value.isDirectory(), isFile: () => value.isFile(), isSymbolicLink: () => value.isSymbolicLink() }; } };
  expect(() => openSensorAuthorityStore({ config, fs: wrongModeFs, Database, notesDir: notes })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_STORAGE_INSECURE' }));
  fs.rmSync(config.authorityDir, { recursive: true, force: true });
  const chmodFs = { ...fs, chmodSync() { throw new Error('chmod'); } };
  expect(() => openSensorAuthorityStore({ config, fs: chmodFs, Database, notesDir: notes })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_STORAGE_INSECURE' }));
  const sidecarFs = { ...fs, lstatSync(target) { if (target.endsWith('-wal')) return { isSymbolicLink: () => false, isFile: () => false }; return fs.lstatSync(target); } };
  expect(() => openSensorAuthorityStore({ config, fs: sidecarFs, Database, notesDir: notes })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_STORAGE_INSECURE' }));
});
