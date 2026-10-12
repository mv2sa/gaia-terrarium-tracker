'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const Database = require('better-sqlite3');
const { resolveSensorAuthorityConfig } = require('../lib/sensor-authority-config');
const { openSensorAuthorityStore, validateSchema } = require('../lib/sensor-authority-store');
const { V4_SCHEMA } = require('../lib/sensor-authority-schema');
const { createSensorAuthorityService } = require('../lib/services/sensor-authority');
const { hashSensorPayload } = require('../lib/sensor-authority-canonical');
const { seedReleasedHistoryReadiness } = require('./helpers/sensor-history-readiness');

let root; let notes; let config;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'sensor-v5-'));
  notes = path.join(root, 'notes'); fs.mkdirSync(notes);
  config = resolveSensorAuthorityConfig({ env: { SENSOR_AUTHORITY_ENABLED: '1' }, notesDir: notes, fs });
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function seedV4({ children = false } = {}) {
  fs.mkdirSync(config.authorityDir, { recursive: true });
  const db = new Database(config.dbPath); db.pragma('foreign_keys = ON'); db.exec(V4_SCHEMA); db.pragma('user_version = 4');
  db.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)').run('producer', 'node', 'terra', 'label', 1);
  db.prepare("INSERT INTO sensor_generations VALUES (?,?,?,?,?,'active',?)").run('producer', 'generation', 'terra', 'label', 1, 2);
  if (children) {
    db.prepare('INSERT INTO sensor_config_revisions VALUES (?,?,?,?,?,?)').run('config', 'terra', 'label', '{}', 'a'.repeat(64), 1);
    db.prepare('INSERT INTO sensor_calibration_revisions VALUES (?,?,?,?,?,?)').run('calibration', 'terra', 'label', '{}', 'b'.repeat(64), 1);
    db.prepare('INSERT INTO sensor_generation_revisions VALUES (?,?,?,?,?)').run('producer', 'generation', 'config', 'calibration', 2);
    db.prepare('INSERT INTO sensor_events VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run('producer', 'generation', 1, 'c'.repeat(64), 'reading', 'terra', 'label', 'config', 'calibration', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00', 'Etc/UTC', '2026-01-01T00:00:01.000Z', null, null, 1, 'C', null, null);
    db.prepare("INSERT INTO sensor_node_credentials VALUES ('credential','node','active',1,NULL)").run();
    db.prepare("INSERT INTO sensor_activation_authorizations VALUES ('activation','node',9999999999,?,'d'||substr(?,2),?,'credential',1)").run('{"contract_version":"bw07-staged-activation-v1"}\n', 'd'.repeat(64), 'e'.repeat(64));
    db.prepare("INSERT INTO sensor_activation_transitions VALUES ('activation','node',?,0,1,'receipt',?,?,'credential',1)").run('d'.repeat(64), 'f'.repeat(64), '1'.repeat(64));
    db.prepare("INSERT INTO sensor_activation_old_watermarks VALUES ('activation','producer','generation',1)").run();
    db.prepare("INSERT INTO sensor_activation_new_generations VALUES ('activation','terra','label','producer','generation',1)").run();
  }
  db.close();
}

test('migrates exact populated v4 generations and all child foreign keys to v5', () => {
  seedV4({ children: true });
  const before = new Database(config.dbPath).prepare('SELECT * FROM sensor_generations').all();
  const db = openSensorAuthorityStore({ config, fs, Database, notesDir: notes });
  expect(db.pragma('user_version', { simple: true })).toBe(7);
  expect(db.prepare('SELECT * FROM sensor_generations').all()).toEqual(before.map(row => ({ ...row, purpose: 'capture' })));
  expect(db.pragma('foreign_key_check')).toEqual([]);
  expect(db.pragma('integrity_check')).toEqual([{ integrity_check: 'ok' }]);
  for (const table of ['sensor_generation_revisions', 'sensor_events', 'sensor_activation_old_watermarks', 'sensor_activation_new_generations']) {
    expect(db.prepare('SELECT sql FROM sqlite_master WHERE name=?').get(table).sql).toContain('REFERENCES sensor_generations');
    expect(db.prepare('SELECT sql FROM sqlite_master WHERE name=?').get(table).sql).not.toContain('sensor_generations_v4');
  }
  validateSchema(db); db.close();
  openSensorAuthorityStore({ config, fs, Database, notesDir: notes }).close();
});

test('v5 generation constraints require explicit valid purpose/fence/state and capture-only indexes', () => {
  const db = openSensorAuthorityStore({ config, fs, Database, notesDir: notes });
  for (let index = 1; index <= 7; index++) db.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)').run(`p${index}`, `n${index}`, `t${index}`, 'label', index);
  expect(() => db.prepare("INSERT INTO sensor_generations(producer_id,generation_id,terrarium_id,label,fence,state,created_at_ms) VALUES ('p1','g1','t1','label',1,'active',1)").run()).toThrow();
  expect(() => db.prepare("INSERT INTO sensor_generations VALUES ('p1','g1','t1','label',NULL,'retired','capture',1)").run()).toThrow();
  expect(() => db.prepare("INSERT INTO sensor_generations VALUES ('p1','g1','t1','label',1,'active','unknown',1)").run()).toThrow();
  expect(() => db.prepare("INSERT INTO sensor_generations VALUES ('p1','g1','t1','label',NULL,'active','legacy_import',1)").run()).toThrow();
  expect(() => db.prepare("INSERT INTO sensor_generations VALUES ('p1','g1','t1','label',1,'retired','legacy_import',1)").run()).toThrow();
  db.prepare("INSERT INTO sensor_generations VALUES ('p1','legacy1','t1','label',NULL,'retired','legacy_import',1)").run();
  db.prepare("INSERT INTO sensor_generations VALUES ('p1','legacy2','t1','label',NULL,'retired','legacy_import',2)").run();
  db.prepare("INSERT INTO sensor_generations VALUES ('p2','active','shared','label',1,'active','capture',1)").run();
  expect(() => db.prepare("INSERT INTO sensor_generations VALUES ('p3','active','shared','label',1,'active','capture',1)").run()).toThrow();
  db.prepare("INSERT INTO sensor_generations VALUES ('p4','staged','stage','label',1,'staged','capture',1)").run();
  expect(() => db.prepare("INSERT INTO sensor_generations VALUES ('p5','staged','stage','label',1,'staged','capture',1)").run()).toThrow();
  expect(db.prepare("SELECT sql FROM sqlite_master WHERE name='sensor_one_active_generation'").get().sql).toContain("WHERE purpose='capture' AND state='active'");
  db.close();
});

test.each([
  'v5-index-active-dropped', 'v5-index-staged-dropped', 'v5-table-renamed', 'v5-table-created',
  'v5-rows-copied', 'v5-equivalence-checked', 'v5-old-table-dropped', 'v5-active-index-created',
  'v5-staged-index-created', 'v5-temp-fk-checked', 'v5-version-set', 'v5-before-commit'
])('rolls every interrupted v4-to-v5 mutation back at %s', failurePoint => {
  seedV4({ children: true });
  expect(() => openSensorAuthorityStore({ config, fs, Database, notesDir: notes, schemaMigrationStep(point) { if (point === failurePoint) throw new Error('injected-v5'); } })).toThrow('injected-v5');
  const db = new Database(config.dbPath);
  expect(db.pragma('user_version', { simple: true })).toBe(4);
  expect(db.prepare("SELECT name FROM pragma_table_info('sensor_generations') WHERE name='purpose'").get()).toBeUndefined();
  expect(db.prepare("SELECT name FROM sqlite_master WHERE name='sensor_generations_v4'").get()).toBeUndefined();
  expect(db.pragma('foreign_key_check')).toEqual([]); db.close();
});

test.each([
  ['copied row mismatch', 'v5-rows-copied', db => db.prepare("UPDATE sensor_generations SET created_at_ms=99").run(), 'migration mismatch'],
  ['old table mutation', 'v5-rows-copied', db => db.prepare("UPDATE sensor_generations_v4 SET created_at_ms=99").run(), 'old generation table changed'],
  ['temporary FK reference', 'v5-staged-index-created', db => db.exec('CREATE TABLE temp_reference(value TEXT REFERENCES sensor_generations_v4(generation_id))'), 'temporary foreign-key reference']
])('detects %s and rolls exact v4 back', (_label, point, mutate, message) => {
  seedV4({ children: true });
  expect(() => openSensorAuthorityStore({ config, fs, Database, notesDir: notes, schemaMigrationStep(current, db) { if (current === point) mutate(db); } })).toThrow(expect.objectContaining({ message: expect.stringContaining(message) }));
  const db = new Database(config.dbPath);
  expect(db.pragma('user_version', { simple: true })).toBe(4);
  expect(db.prepare("SELECT name FROM pragma_table_info('sensor_generations') WHERE name='purpose'").get()).toBeUndefined();
  expect(db.prepare("SELECT name FROM sqlite_master WHERE name='temp_reference'").get()).toBeUndefined();
  db.close();
});

test('v5 writer lock leaves exact v4 untouched', () => {
  seedV4();
  const blocker = new Database(config.dbPath); blocker.exec('BEGIN IMMEDIATE');
  const contender = new Database(config.dbPath); contender.pragma('busy_timeout = 1');
  const { ensureCurrentSchema } = require('../lib/sensor-authority-schema');
  expect(() => ensureCurrentSchema(contender, message => { throw new Error(message); })).toThrow();
  blocker.exec('ROLLBACK'); blocker.close(); contender.close();
  const db = new Database(config.dbPath); expect(db.pragma('user_version', { simple: true })).toBe(4); db.close();
});

test.each([
  ['before v5 commit', 'v5-before-commit', 4, false],
  ['after v5 commit', 'v5-after-commit', 5, true]
])('survives a v5 process crash %s', (_label, crashPoint, expectedVersion, hasPurpose) => {
  const script = `
    const fs=require('fs'); const Database=require('better-sqlite3');
    const {V4_SCHEMA}=require('./lib/sensor-authority-schema'); const {openSensorAuthorityStore}=require('./lib/sensor-authority-store');
    const file=process.argv[1],notes=process.argv[2],dir=process.argv[3]; fs.mkdirSync(dir,{recursive:true});
    const db=new Database(file); db.exec(V4_SCHEMA); db.pragma('user_version = 4'); db.close();
    openSensorAuthorityStore({config:{enabled:true,authorityDir:dir,dbPath:file},fs,Database,notesDir:notes,schemaMigrationStep(point){if(point==='${crashPoint}')process.kill(process.pid,'SIGKILL');}});`;
  const result = spawnSync(process.execPath, ['-e', script, config.dbPath, notes, config.authorityDir], { cwd: path.resolve(__dirname, '..') });
  expect(result.signal).toBe('SIGKILL');
  const db = new Database(config.dbPath); expect(db.pragma('user_version', { simple: true })).toBe(expectedVersion);
  expect(Boolean(db.prepare("SELECT 1 FROM pragma_table_info('sensor_generations') WHERE name='purpose'").get())).toBe(hasPurpose); db.close();
});

test('capture service ignores legacy-import generations while historical reads retain their events', () => {
  let service = createSensorAuthorityService({ config, openStore: () => openSensorAuthorityStore({ config, fs, Database, notesDir: notes }), hashPayload: hashSensorPayload, validateTerrarium: () => true, now: () => 1000 });
  service.registerCredentialMetadata({ credentialId: 'credential', nodeId: 'node', state: 'active', allowedTerrariumIds: ['terra'] });
  service.registerProducer({ producerId: 'capture', nodeId: 'node', terrariumId: 'terra', label: 'live', generationId: 'capture-gen', fence: 1 });
  service.saveRevision({ kind: 'config', revisionId: 'capture-cfg', terrariumId: 'terra', label: 'live', payloadJson: '{}', payloadHash: require('crypto').createHash('sha256').update('{}').digest('hex') });
  service.saveRevision({ kind: 'calibration', revisionId: 'capture-cal', terrariumId: 'terra', label: 'live', payloadJson: '{}', payloadHash: require('crypto').createHash('sha256').update('{}').digest('hex') });
  service.issueAssignmentRevisions({ producerId: 'capture', generationId: 'capture-gen', configRevisionId: 'capture-cfg', calibrationRevisionId: 'capture-cal' });
  let db = service.open();
  db.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)').run('legacy', 'node', 'terra', 'legacy', 1);
  db.prepare("INSERT INTO sensor_generations VALUES ('legacy','legacy-gen','terra','legacy',NULL,'retired','legacy_import',1)").run();
  db.prepare("INSERT INTO sensor_config_revisions VALUES ('legacy-cfg','terra','legacy','{}',?,1)").run('a'.repeat(64));
  db.prepare("INSERT INTO sensor_calibration_revisions VALUES ('legacy-cal','terra','legacy','{}',?,1)").run('b'.repeat(64));
  db.prepare("INSERT INTO sensor_generation_revisions VALUES ('legacy','legacy-gen','legacy-cfg','legacy-cal',1)").run();
  db.prepare("INSERT INTO sensor_events VALUES ('legacy','legacy-gen',1,?,'reading','terra','legacy','legacy-cfg','legacy-cal','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00','Etc/UTC','2026-01-01T00:00:01.000Z',NULL,NULL,1,'C',NULL,NULL)").run('c'.repeat(64));
  expect(service.listNodeAssignments({ nodeId: 'node' }).map(row => row.generation_id)).toEqual(['capture-gen']);
  expect(service.deliveryProgress().assignments.map(row => row.generation_id)).toEqual(['capture-gen']);
  expect(() => service.issueAssignmentRevisions({ producerId: 'legacy', generationId: 'legacy-gen', configRevisionId: 'legacy-cfg', calibrationRevisionId: 'legacy-cal' })).toThrow(expect.objectContaining({ code: 'SENSOR_ASSIGNMENT_UNAVAILABLE' }));
  expect(() => service.saveAndIssueAssignmentRevisions({ producerId: 'legacy', generationId: 'legacy-gen', config: { kind: 'config', revisionId: 'legacy-cfg', terrariumId: 'terra', label: 'legacy', payloadJson: '{}', payloadHash: 'a'.repeat(64) }, calibration: { kind: 'calibration', revisionId: 'legacy-cal', terrariumId: 'terra', label: 'legacy', payloadJson: '{}', payloadHash: 'b'.repeat(64) } })).toThrow(expect.objectContaining({ code: 'SENSOR_ASSIGNMENT_UNAVAILABLE' }));
  expect(service.assignmentProvisioned({ producerId: 'legacy', generationId: 'legacy-gen' })).toBe(false);
  seedReleasedHistoryReadiness(service);
  service = createSensorAuthorityService({ config, openStore: () => openSensorAuthorityStore({ config, fs, Database, notesDir: notes }), hashPayload: hashSensorPayload, validateTerrarium: () => true, now: () => 1000 });
  db = service.open();
  expect(service.listEvents({ terrariumId: 'terra', from: '2025-12-31T00:00:00Z', to: '2026-01-02T00:00:00Z' }).rows.some(row => row.generation_id === 'legacy-gen')).toBe(true);
  db.pragma('ignore_check_constraints = ON');
  db.prepare("UPDATE sensor_generations SET state='active',fence=1 WHERE producer_id='legacy'").run();
  db.prepare("INSERT INTO sensor_provisioning_acknowledgments VALUES ('legacy','legacy-gen','node','terra','legacy',1,'legacy-cfg','legacy-cal',1)").run();
  const legacyEvent = { producer_id: 'legacy', generation_id: 'legacy-gen', sequence: 2, event_type: 'reading', terrarium_id: 'terra', label: 'legacy', config_revision_id: 'legacy-cfg', calibration_revision_id: 'legacy-cal', observed_at_utc: '2026-01-01T00:01:00.000Z', original_timestamp: '2026-01-01T00:01:00', source_timezone: 'Etc/UTC', raw_value: 2, raw_unit: 'C', calibrated_value: 2, calibrated_unit: 'C' };
  legacyEvent.payload_hash = hashSensorPayload(legacyEvent);
  const legacyBatch = { batch_id: 'legacy-batch', node_id: 'node', producer_id: 'legacy', generation_id: 'legacy-gen', fence: 1, terrarium_id: 'terra', label: 'legacy', events: [legacyEvent] };
  expect(() => service.ingest(legacyBatch)).toThrow(expect.objectContaining({ code: 'SENSOR_FENCE_STALE' }));
  expect(() => service.validateDeferredBatch({ batch: legacyBatch, credentialId: 'credential', nodeId: 'node', signed: { batch_id: 'legacy-batch', node_id: 'node', generation_id: 'legacy-gen', fence: '1' } })).toThrow(expect.objectContaining({ code: 'SENSOR_BATCH_UNAUTHORIZED' }));
  db.close();
});
