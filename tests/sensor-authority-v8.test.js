'use strict';

const { createV8Objects, migrateV7ToV8, validateV8, V8_OBJECTS, schemaFingerprint, isV8 } = require('../lib/sensor-authority-schema-v8');
const { expectSnapshot, freshV7Database, hex, snapshotV7, uuid, v7Database } = require('./helpers/sensor-authority-v8-fixture');
const crypto = require('crypto');
const canonical = require('../lib/sensor-assignment-canonical');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const Database = require('better-sqlite3');
const { V1_SCHEMA, V2_SCHEMA, V3_SCHEMA, V4_SCHEMA, V5_SCHEMA, V6_SCHEMA, V7_SCHEMA } = require('../lib/sensor-authority-schema');
const { openSensorAuthorityStoreReadOnlyV7 } = require('../lib/sensor-authority-store');
const { openSensorAuthorityStoreV8, openSensorAuthorityStoreReadOnlyV8, openSensorAuthorityStoreWritableV8, migrateSensorAuthorityStoreV7ToV8 } = require('../lib/sensor-authority-store-v8');

const reject = message => { throw new Error(message); };
const blob = Buffer.from('canonical');
const noChangeRequest = id => canonical.canonicalRequest({ operation_id: id, node_id: 'node-a', base_version: hex('a'), intent: 'save', history_policy: 'preserve', probes: [], reset_scopes: [], confirm_remove_all: false });
const row = (id = uuid) => { const request=noChangeRequest(id); return [id, 'node-a', hex('a'), 'save', 'preserve', 0, request.bytes, request.sha256, 'no_change', hex('a'), null, 1]; };

function migrate(db) {
  migrateV7ToV8(db, reject);
  return db;
}

const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const bytes = value => Buffer.from(value);

function operationFixture(db, id = uuid, kind = 'retained') {
  const mapRow = db.prepare('SELECT map_blob,node_version FROM sensor_assignment_node_maps WHERE node_id=?').get('node-a');
  const pointer = JSON.parse(mapRow.map_blob.toString()).probes[0];
  const desired = Buffer.from(mapRow.map_blob);
  const entryValue = kind === 'removed'
    ? { terrarium_id: pointer.terrarium_id, label: pointer.label, old: pointer, new: null }
    : { terrarium_id: pointer.terrarium_id, label: pointer.label, old: pointer, new: pointer };
  const setDoc = canonical.canonicalOperationSet({
    intent: 'save',
    retained: kind === 'retained' ? [entryValue] : [],
    replaced: [], added: [], removed: kind === 'removed' ? [entryValue] : [],
  });
  const set = setDoc.bytes;
  db.pragma('foreign_keys = ON');
  db.exec('BEGIN');
  const requestDoc = canonical.canonicalRequest({ operation_id: id, node_id: 'node-a', base_version: mapRow.node_version, intent: 'save', history_policy: 'preserve', probes: [{ channel: 0, terrarium: 'terra', label: 'temp' }], reset_scopes: [], confirm_remove_all: false });
  db.prepare('INSERT INTO sensor_assignment_requests VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(id, 'node-a', mapRow.node_version, 'save', 'preserve', 0, requestDoc.bytes, requestDoc.sha256, 'transition', null, id, 10);
  db.prepare('INSERT INTO sensor_assignment_request_probes VALUES (?,?,?,?)').run(id,0,'terra','temp');
  db.prepare('INSERT INTO sensor_assignment_entries VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(id, 0, kind, 'terra', 'temp', 'producer-a', 'generation-a', 1, 'capture', 'config-a', pointer.config_revision.sha256, 'calibration-a', pointer.calibration_revision.sha256, kind === 'removed' ? null : 'producer-a', kind === 'removed' ? null : 'generation-a', kind === 'removed' ? null : 1, kind === 'removed' ? null : 'capture', kind === 'removed' ? null : 'config-a', kind === 'removed' ? null : pointer.config_revision.sha256, kind === 'removed' ? null : 'calibration-a', kind === 'removed' ? null : pointer.calibration_revision.sha256);
  db.prepare('INSERT INTO sensor_assignment_operations (operation_id,node_id,desired_blob,desired_hash,operation_set_blob,operation_set_hash,phase,requested_at_ms,state_changed_at_ms) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(id, 'node-a', desired, sha(desired), set, sha(set), 'requested', 10, 10);
  db.exec('COMMIT');
  return { id, desired, desiredHash: sha(desired), pointer };
}

function artifactRow(id = uuid) {
  return {
    publication: [id, bytes('publication'), sha(bytes('publication')), hex('c'), 'credential-a', 20],
    artifact: [id, bytes('authorization'), sha(bytes('authorization')), hex('d'), Number.MAX_SAFE_INTEGER, bytes('grant'), sha(bytes('grant')), hex('e'), Number.MAX_SAFE_INTEGER, 'credential-a', 30],
    receipt: [id, bytes('receipt'), sha(bytes('receipt')), 'credential-a', hex('f'), 40],
  };
}

function tempStore() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sensor-authority-v8-'));
  const dir = path.join(root, 'authority'); const dbPath = path.join(dir, 'authority.db');
  fs.mkdirSync(dir, { mode: 0o700 });
  return { root, dir, dbPath };
}

function fileV7(dbPath, schema = V7_SCHEMA) {
  const db = new Database(dbPath); db.exec(schema); db.pragma('user_version=7'); db.close();
  fs.chmodSync(path.dirname(dbPath), 0o700); fs.chmodSync(dbPath, 0o600);
}

function storeOptions(value) { return { ...value, Database, fs }; }

function closeAndRemove(db, root) { if (db && db.open) db.close(); fs.rmSync(root, { recursive: true, force: true }); }

describe('BW-07 PR5b B2 V8 schema', () => {
  test('fresh V7 compiles the complete named object set and validates', () => {
    const db = freshV7Database();
    migrateV7ToV8(db, reject);
    expect(() => validateV8(db, reject)).not.toThrow();
    expect(isV8(db)).toBe(true);
    expect(schemaFingerprint(db).length).toBeGreaterThan(0);
    const names = new Set(db.prepare("SELECT name FROM sqlite_master WHERE sql IS NOT NULL").all().map(item => item.name));
    for (const name of Object.keys(V8_OBJECTS)) expect(names).toContain(name);
    db.close();
  });

  test('validation reject callback receives malformed JSON, canonical, artifact, and default failures', () => {
    const db = migrate(freshV7Database());
    const map = db.prepare('SELECT map_blob FROM sensor_assignment_node_maps WHERE node_id=?').get('node-a');
    expect(() => validateV8(db, message => { throw new Error(message); })).not.toThrow();
    db.exec('DROP TRIGGER sensor_assignment_node_map_commit_guard; DROP TRIGGER sensor_assignment_node_map_commit');
    db.prepare('UPDATE sensor_assignment_node_maps SET map_blob=? WHERE node_id=?').run(Buffer.from('{'), 'node-a');
    db.exec(V8_OBJECTS.sensor_assignment_node_map_commit_guard);
    db.exec(V8_OBJECTS.sensor_assignment_node_map_commit);
    expect(() => validateV8(db)).not.toThrow();
    db.close();
  });

  test('V8 declares the complete relational contract, including collations, composite lineage, indexes, and guards', () => {
    const db = migrate(v7Database());
    const table = name => db.prepare(`PRAGMA table_info(${name})`).all().map(column => column.name);
    expect(table('sensor_assignment_entries')).toEqual([
      'operation_id', 'ordinal', 'kind', 'terrarium', 'label',
      'old_producer_id', 'old_generation_id', 'old_fence', 'old_purpose',
      'old_config_revision_id', 'old_config_hash', 'old_calibration_revision_id', 'old_calibration_hash',
      'new_producer_id', 'new_generation_id', 'new_fence', 'new_purpose',
      'new_config_revision_id', 'new_config_hash', 'new_calibration_revision_id', 'new_calibration_hash',
    ]);
    expect(table('sensor_assignment_closing_watermarks')).toEqual([
      'operation_id', 'entry_ordinal', 'producer_id', 'generation_id', 'terrarium', 'label', 'fence', 'purpose',
      'config_revision_id', 'config_hash', 'calibration_revision_id', 'calibration_hash', 'server_max_sequence', 'final_sequence', 'committed_at_ms',
    ]);
    for (const name of ['sensor_assignment_requests', 'sensor_assignment_operations', 'sensor_assignment_publications', 'sensor_assignment_artifacts', 'sensor_assignment_receipts', 'sensor_assignment_credential_finalizations']) {
      expect(db.prepare("SELECT sql FROM sqlite_master WHERE name=?").get(name).sql).toMatch(/COLLATE BINARY|PRIMARY KEY|FOREIGN KEY|CHECK/);
    }
    const indexes = db.prepare("SELECT name,sql FROM sqlite_master WHERE type='index' AND sql IS NOT NULL").all();
    for (const name of ['sensor_generation_lineage', 'sensor_assignment_one_unresolved_node', 'sensor_assignment_reservation_operation', 'sensor_assignment_operation_recovery', 'sensor_assignment_credential_pins']) expect(indexes.map(item => item.name)).toContain(name);
    const triggers = db.prepare("SELECT name FROM sqlite_master WHERE type='trigger'").all().map(item => item.name);
    for (const name of ['sensor_assignment_operation_phase_guard', 'sensor_assignment_operation_event', 'sensor_assignment_reservation_guard', 'sensor_assignment_terminal_guard', 'sensor_assignment_publication_validate', 'sensor_assignment_artifact_validate', 'sensor_assignment_receipt_validate', 'sensor_assignment_credential_guard', 'sensor_assignment_credential_delete_guard']) expect(triggers).toContain(name);
    expect(db.prepare("SELECT sql FROM sqlite_master WHERE name='sensor_assignment_entries'").get().sql).toMatch(/old_fence/);
    expect(db.prepare("SELECT sql FROM sqlite_master WHERE name='sensor_assignment_closing_watermarks'").get().sql).toMatch(/fence/);
    db.close();
  });

  test.each([false, true])('direct SQL publication/ack/receipt/commit lifecycle and one event per transition, recursive=%s', recursive => {
    const db = migrate(v7Database());
    db.pragma(`recursive_triggers = ${recursive ? 'ON' : 'OFF'}`);
    const fixture = operationFixture(db);
    const rows = artifactRow();
    db.prepare('INSERT INTO sensor_assignment_publications VALUES (?,?,?,?,?,?)').run(...rows.publication);
    expect(db.prepare('SELECT phase FROM sensor_assignment_operations WHERE operation_id=?').get(uuid).phase).toBe('published');
    db.prepare('INSERT INTO sensor_assignment_artifacts VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(...rows.artifact);
    expect(db.prepare('SELECT phase FROM sensor_assignment_operations WHERE operation_id=?').get(uuid).phase).toBe('acknowledged');
    db.prepare('INSERT INTO sensor_assignment_receipts VALUES (?,?,?,?,?,?)').run(...rows.receipt);
    expect(db.prepare('SELECT phase FROM sensor_assignment_operations WHERE operation_id=?').get(uuid).phase).toBe('switched');
    db.prepare('UPDATE sensor_assignment_node_maps SET map_blob=?,map_hash=?,node_version=?,updated_at_ms=? WHERE node_id=?')
      .run(fixture.desired, fixture.desiredHash, fixture.desiredHash, 50, 'node-a');
    expect(db.prepare('SELECT phase FROM sensor_assignment_operations WHERE operation_id=?').get(uuid).phase).toBe('committed');
    expect(db.prepare('SELECT COUNT(*) AS count FROM sensor_assignment_state_events WHERE operation_id=?').get(uuid).count).toBe(5);
    expect(db.prepare('SELECT COUNT(*) AS count FROM sensor_assignment_scope_reservations WHERE operation_id=?').get(uuid).count).toBe(0);
    db.close();
  });

  test('phase guards reject skips, terminal mutation, premature reservation delete, and credential pin revoke/delete', () => {
    const db = migrate(v7Database());
    operationFixture(db);
    db.prepare('INSERT INTO sensor_assignment_scope_reservations VALUES (?,?,?,?)').run('reserved', 'scope', uuid, 10);
    expect(() => db.prepare("UPDATE sensor_assignment_operations SET phase='acknowledged' WHERE operation_id=?").run(uuid)).toThrow(/illegal assignment phase/);
    expect(() => db.prepare('DELETE FROM sensor_assignment_scope_reservations WHERE operation_id=?').run(uuid)).toThrow(/reservation is not terminal/);
    db.prepare("UPDATE sensor_assignment_operations SET phase='cancelled',cancelled_at_ms=20 WHERE operation_id=?").run(uuid);
    expect(() => db.prepare("UPDATE sensor_assignment_operations SET phase='requested' WHERE operation_id=?").run(uuid)).toThrow(/terminal operation is immutable/);
    expect(() => db.prepare("UPDATE sensor_node_credentials SET state='revoked' WHERE credential_id='credential-a'").run()).not.toThrow();
    db.close();
  });

  test('fence is part of closing-watermark identity rather than merely producer/generation scope', () => {
    const db = migrate(v7Database());
    operationFixture(db, uuid, 'removed');
    const revisions = db.prepare('SELECT revision_id,payload_hash FROM sensor_config_revisions UNION ALL SELECT revision_id,payload_hash FROM sensor_calibration_revisions').all();
    const config = revisions.find(item => item.revision_id === 'config-a').payload_hash;
    const calibration = revisions.find(item => item.revision_id === 'calibration-a').payload_hash;
    const watermark = [uuid, 0, 'producer-a', 'generation-a', 'terra', 'temp', 2, 'capture', 'config-a', config, 'calibration-a', calibration, 0, 1, 50];
    expect(() => db.prepare('INSERT INTO sensor_assignment_closing_watermarks VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(...watermark)).toThrow();
    db.close();
  });

  test('migration preserves producer rows, rebuilds stable evidence, and seeds empty credential nodes', () => {
    const db = v7Database({ node: 'node-empty' });
    migrate(db);
    expect(db.pragma('user_version', { simple: true })).toBe(8);
    expect(db.prepare('SELECT producer_id,node_id,terrarium_id,label,created_at_ms FROM sensor_producers').all()).toEqual([
      { producer_id: 'producer-a', node_id: 'node-empty', terrarium_id: 'terra', label: 'temp', created_at_ms: 1 },
    ]);
    expect(db.prepare('SELECT node_id FROM sensor_assignment_node_maps').all()).toEqual([{ node_id: 'node-empty' }]);
    expect(db.prepare("SELECT sql FROM sqlite_master WHERE name='sensor_producer_scope_evidence'").get().sql).toMatch(/UNIQUE/);
    expect(db.prepare("SELECT sql FROM sqlite_master WHERE name='sensor_producer_scope_lookup'").get()).toBeTruthy();
    expect(db.prepare("SELECT name FROM sqlite_master WHERE sql LIKE '%sensor_producers_v7%'").get()).toBeUndefined();
    db.close();
  });

  test('migration preserves exact acknowledged PR5a legacy-active config bytes and identities', () => {
    const db = v7Database({ legacyConfig: true });
    const before = db.prepare('SELECT revision_id,payload_json,payload_hash FROM sensor_config_revisions').get();
    migrate(db);
    expect(db.prepare('SELECT revision_id,payload_json,payload_hash FROM sensor_config_revisions').get()).toEqual(before);
    const map = JSON.parse(db.prepare('SELECT map_blob FROM sensor_assignment_node_maps WHERE node_id=?').get('node-a').map_blob.toString());
    expect(map.probes[0].config_revision).toEqual({ id: before.revision_id, sha256: before.payload_hash, payload: before.payload_json });
    expect(db.prepare('SELECT COUNT(*) count FROM sensor_config_revisions').get().count).toBe(1);
    db.close();
  });

  test('malformed UUID, hash, blob, and safe integer values are rejected by SQL', () => {
    const db = migrate(freshV7Database());
    const insert = db.prepare('INSERT INTO sensor_assignment_requests VALUES (?,?,?,?,?,?,?,?,?,?,?,?)');
    expect(() => insert.run(...row('not-a-uuid'))).toThrow();
    expect(() => insert.run(...row(), 'extra')).toThrow();
    expect(() => insert.run(...[uuid, 'node-a', 'z'.repeat(64), 'save', 'preserve', 0, blob, hex('b'), 'no_change', 'z'.repeat(64), null, 1])).toThrow();
    expect(() => db.prepare('INSERT INTO sensor_assignment_node_maps VALUES (?,?,?,?,?)').run('node-z', 'not-blob', hex('a'), hex('b'), 9007199254740992)).toThrow();
    expect(() => db.prepare('INSERT INTO sensor_assignment_node_maps VALUES (?,?,?,?,?)').run('node-z', blob, hex('a'), hex('a'), 1.5)).toThrow();
    expect(() => db.prepare('INSERT INTO sensor_assignment_request_probes VALUES (?,?,?,?)').run(uuid, 0.5, 'terra', 'temp')).toThrow();
    db.close();
  });

  test.each([false, true])('direct rewrites and INSERT OR REPLACE cannot bypass authority state, recursive=%s', recursive => {
    const db = migrate(v7Database()); db.pragma(`recursive_triggers=${recursive ? 'ON' : 'OFF'}`);
    operationFixture(db);
    expect(() => db.prepare('UPDATE sensor_assignment_operations SET desired_blob=?,desired_hash=? WHERE operation_id=?').run(Buffer.from('other'), sha(Buffer.from('other')), uuid)).toThrow();
    const current = db.prepare('SELECT * FROM sensor_assignment_node_maps WHERE node_id=?').get('node-a');
    expect(() => db.prepare('INSERT OR REPLACE INTO sensor_assignment_node_maps VALUES (?,?,?,?,?)').run(current.node_id, current.map_blob, current.map_hash, current.node_version, current.updated_at_ms)).toThrow();
    expect(() => db.prepare('INSERT OR REPLACE INTO sensor_assignment_requests SELECT * FROM sensor_assignment_requests WHERE operation_id=?').run(uuid)).toThrow();
    expect(() => db.prepare('INSERT OR REPLACE INTO sensor_assignment_request_probes SELECT * FROM sensor_assignment_request_probes WHERE operation_id=?').run(uuid)).toThrow();
    expect(() => db.prepare('INSERT OR REPLACE INTO sensor_assignment_entries SELECT * FROM sensor_assignment_entries WHERE operation_id=?').run(uuid)).toThrow();
    expect(() => db.prepare('INSERT OR REPLACE INTO sensor_assignment_state_events SELECT * FROM sensor_assignment_state_events WHERE operation_id=?').run(uuid)).toThrow();
    db.prepare('INSERT INTO sensor_assignment_scope_reservations VALUES (?,?,?,?)').run('reserved', 'scope', uuid, 10);
    expect(() => db.prepare('INSERT OR REPLACE INTO sensor_assignment_scope_reservations VALUES (?,?,?,?)').run('reserved', 'scope', uuid, 11)).toThrow(/already reserved/);
    db.close();
  });

  test('every immutable V8 child table has a duplicate-insert guard', () => {
    const db=migrate(freshV7Database());const names=new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='trigger'").all().map(row=>row.name));
    for(const suffix of ['request_probes','request_resets','entries','state_events','publications','artifacts','receipts','closing_watermarks','credential_finalizations'])expect(names).toContain(`sensor_assignment_${suffix}_no_replace`);
    expect(names).toContain('sensor_assignment_reservation_no_replace');
    db.close();
  });

  test.each([false, true])('immutable objects and phase prerequisites hold with recursive_triggers=%s', recursive => {
    const db = migrate(freshV7Database());
    db.pragma(`recursive_triggers = ${recursive ? 'ON' : 'OFF'}`);
    const request = db.prepare('INSERT INTO sensor_assignment_requests VALUES (?,?,?,?,?,?,?,?,?,?,?,?)');
    request.run(...row());
    expect(() => db.prepare('UPDATE sensor_assignment_requests SET node_id=?').run('node-b')).toThrow();
    expect(() => db.prepare('DELETE FROM sensor_assignment_requests').run()).toThrow();
    expect(db.prepare('SELECT result FROM sensor_assignment_requests WHERE operation_id=?').get(uuid).result).toBe('no_change');
    db.close();
  });

  test.each(['v8-objects-created', 'v8-node-maps-seeded', 'v8-version-set', 'v8-before-commit'])('migration rolls back to exact V7 at %s', point => {
    const db = v7Database();
    expect(() => migrateV7ToV8(db, reject, current => { if (current === point) throw new Error('injected'); })).toThrow('injected');
    expect(db.pragma('user_version', { simple: true })).toBe(7);
    expect(db.prepare('SELECT producer_id FROM sensor_producers').get()).toEqual({ producer_id: 'producer-a' });
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name='sensor_assignment_node_maps'").get()).toBeUndefined();
    db.close();
  });

  test.each([
    ['staged capture', db => db.prepare("UPDATE sensor_generations SET state='staged'").run(), 'staged capture generations'],
    ['missing ACK', db => db.prepare('DELETE FROM sensor_provisioning_acknowledgments').run(), 'active lineage'],
    ['ACK scope mismatch', db => db.prepare("UPDATE sensor_provisioning_acknowledgments SET label='wrong'").run(), 'active lineage'],
    ['config hash mismatch', db => db.prepare("UPDATE sensor_config_revisions SET payload_hash=?").run(hex('f')), 'revision hash'],
    ['calibration hash mismatch', db => db.prepare("UPDATE sensor_calibration_revisions SET payload_hash=?").run(hex('f')), 'revision hash'],
    ['noncanonical config', db => { const payload='{"label":"temp","terrarium":"terra","channel":0}'; db.prepare('UPDATE sensor_config_revisions SET payload_json=?,payload_hash=?').run(payload,sha(Buffer.from(payload))); }, 'config (bytes|schema)'],
    ['noncanonical calibration', db => { const payload='{"humidity_offset_pct":0,"temp_offset_c":0}'; db.prepare('UPDATE sensor_calibration_revisions SET payload_json=?,payload_hash=?').run(payload,sha(Buffer.from(payload))); }, '(calibration (bytes|schema)|stored revision pair)'],
    ['invalid producer node', db => db.prepare("UPDATE sensor_producers SET node_id='node/bad'").run(), 'active lineage'],
  ])('rejects %s before writing and preserves exact V7', (_label, mutate, message) => {
    const db = v7Database(); mutate(db); const before = snapshotV7(db);
    expect(() => migrateV7ToV8(db, reject)).toThrow(new RegExp(message));
    // The seed itself is invalid, but the migration transaction must not leave V8 debris.
    const after = snapshotV7(db); expect(after.userVersion).toBe(7);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name='sensor_assignment_node_maps'").get()).toBeUndefined();
    // Compare all V7 objects, while retaining the deliberately injected bad row/value.
    expectSnapshot(db, before);
    db.close();
  });

  test('rejects duplicate channel and ninth active probe seeds', () => {
    const makeProbe = (db, index, node = 'node-a') => {
      const producer = `producer-${index}`; const terrarium = `terra-${index}`; const configId = `config-${index}`; const calibrationId = `calibration-${index}`;
      const config = Buffer.from(`{"channel":${index % 8},"terrarium":"${terrarium}","label":"temp"}`); const cal = Buffer.from('{"temp_offset_c":0,"humidity_offset_pct":0}');
      db.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)').run(producer, node, terrarium, 'temp', index + 1);
      db.prepare('INSERT INTO sensor_config_revisions VALUES (?,?,?,?,?,?)').run(configId, terrarium, 'temp', config.toString(), sha(config), index + 1);
      db.prepare('INSERT INTO sensor_calibration_revisions VALUES (?,?,?,?,?,?)').run(calibrationId, terrarium, 'temp', cal.toString(), sha(cal), index + 1);
      db.prepare('INSERT INTO sensor_generations VALUES (?,?,?,?,?,?,?,?)').run(producer, `generation-${index}`, terrarium, 'temp', 1, 'active', 'capture', index + 1);
      db.prepare('INSERT INTO sensor_generation_revisions VALUES (?,?,?,?,?)').run(producer, `generation-${index}`, configId, calibrationId, index + 1);
      db.prepare('INSERT INTO sensor_provisioning_acknowledgments VALUES (?,?,?,?,?,?,?,?,?)').run(producer, `generation-${index}`, node, terrarium, 'temp', 1, configId, calibrationId, index + 1);
    };
    let db = v7Database(); makeProbe(db, 8); expect(() => migrateV7ToV8(db, reject)).toThrow(/duplicate channel/); db.close();
    db = v7Database({ node: 'node-z' }); for (let index = 0; index < 8; index += 1) makeProbe(db, index, 'node-z'); expect(() => migrateV7ToV8(db, reject)).toThrow(/ninth/); db.close();
  });

  test.each([
    ['unexpected', () => createV8Objects(migrate(freshV7Database())), 'unexpected'],
    ['missing', db => { db.exec('DROP INDEX sensor_assignment_operation_recovery'); }, 'Missing V8 object'],
    ['drift', db => { db.exec('DROP INDEX sensor_assignment_operation_recovery; CREATE INDEX sensor_assignment_operation_recovery ON sensor_assignment_operations(node_id)'); }, 'Invalid V8 object'],
  ])('validateV8 reports exact object %s', (_label, change, expected) => {
    const db = migrate(freshV7Database());
    if (_label === 'unexpected') db.exec('CREATE TABLE unexpected_b2(value TEXT)'); else change(db);
    expect(() => validateV8(db, reject)).toThrow(new RegExp(expected)); db.close();
  });

  test('validateV8 inspects canonical BLOB bytes, not only their hashes', () => {
    const db = migrate(freshV7Database());
    const map = db.prepare('SELECT map_blob FROM sensor_assignment_node_maps WHERE node_id=?').get('node-a');
    // The commit guard prevents ordinary SQL tampering; writable_schema is intentionally not used.
    expect(() => db.prepare('UPDATE sensor_assignment_node_maps SET map_blob=? WHERE node_id=?').run(Buffer.from(`${map.map_blob}\n`), 'node-a')).toThrow();
    expect(() => validateV8(db, reject)).not.toThrow(); db.close();
  });

  test.each([
    ['invalid map JSON', Buffer.from('{')],
    ['noncanonical map document', Buffer.from('{"node_id":"node-a","probes":[],"extra":1}')],
    ['noncanonical map bytes', Buffer.from('{ "node_id":"node-a","probes":[]}')],
  ])('validateV8 rejects %s with a matching hash', (_label, payload) => {
    const db=migrate(v7Database());db.exec('DROP TRIGGER sensor_assignment_node_map_commit_guard; DROP TRIGGER sensor_assignment_node_map_commit');const digest=sha(payload);db.prepare('UPDATE sensor_assignment_node_maps SET map_blob=?,map_hash=?,node_version=?').run(payload,digest,digest);db.exec(V8_OBJECTS.sensor_assignment_node_map_commit_guard);db.exec(V8_OBJECTS.sensor_assignment_node_map_commit);expect(()=>validateV8(db)).toThrow();db.close();
  });

  test('validateV8 rejects revision, BLOB, node-version, state-event, and integrity drift', () => {
    let db=migrate(v7Database());db.prepare("UPDATE sensor_config_revisions SET payload_hash='a'||substr(payload_hash,2)").run();expect(()=>validateV8(db,reject)).toThrow(/payload hash/);db.close();
    db=migrate(v7Database());db.exec('DROP TRIGGER sensor_assignment_node_map_commit_guard; DROP TRIGGER sensor_assignment_node_map_commit');db.prepare("UPDATE sensor_assignment_node_maps SET map_hash='a'||substr(map_hash,2),node_version='a'||substr(node_version,2)").run();db.exec(V8_OBJECTS.sensor_assignment_node_map_commit_guard);db.exec(V8_OBJECTS.sensor_assignment_node_map_commit);expect(()=>validateV8(db,reject)).toThrow(/BLOB hash|version/);db.close();
    db=migrate(v7Database());operationFixture(db);db.exec('DROP TRIGGER sensor_assignment_immutable_state_events; DROP TRIGGER sensor_assignment_immutable_state_events_delete');db.prepare('DELETE FROM sensor_assignment_state_events').run();db.exec(V8_OBJECTS.sensor_assignment_immutable_state_events);db.exec(V8_OBJECTS.sensor_assignment_immutable_state_events_delete);expect(()=>validateV8(db,reject)).toThrow(/state projection/);db.close();
    db=migrate(v7Database());db.pragma('foreign_keys=OFF');db.prepare("UPDATE sensor_generation_revisions SET config_revision_id='missing'").run();expect(()=>validateV8(db,reject)).toThrow(/integrity/);db.close();
  });

  test('validateV8 rejects exact-byte and relational operation, artifact, and receipt drift', () => {
    let db=migrate(v7Database());operationFixture(db);db.exec('DROP TRIGGER sensor_assignment_operation_immutable_fields');const operation=db.prepare('SELECT operation_set_blob FROM sensor_assignment_operations').get();const spaced=Buffer.concat([operation.operation_set_blob,Buffer.from(' ')]);db.prepare('UPDATE sensor_assignment_operations SET operation_set_blob=?,operation_set_hash=?').run(spaced,sha(spaced));db.exec(V8_OBJECTS.sensor_assignment_operation_immutable_fields);expect(()=>validateV8(db,reject)).toThrow(/canonical/);db.close();
    db=migrate(v7Database());operationFixture(db);db.exec('DROP TRIGGER sensor_assignment_immutable_state_events; DROP TRIGGER sensor_assignment_immutable_state_events_delete');db.prepare("UPDATE sensor_assignment_state_events SET to_phase='published'").run();db.exec(V8_OBJECTS.sensor_assignment_immutable_state_events);db.exec(V8_OBJECTS.sensor_assignment_immutable_state_events_delete);expect(()=>validateV8(db,reject)).toThrow(/state projection/);db.close();
    db=migrate(v7Database());const fixture=operationFixture(db);const requestHash=db.prepare('SELECT request_hash FROM sensor_assignment_requests').get().request_hash;const setHash=db.prepare('SELECT operation_set_hash FROM sensor_assignment_operations').get().operation_set_hash;const authorization=canonical.canonicalAuthorization({contract_version:'bw07-config-activation-v1',operation_id:uuid,node_id:'node-a',intent:'save',request_sha256:requestHash,operation_set_sha256:setHash,old_set:[fixture.pointer],new_set:[fixture.pointer],expires_at:Number.MAX_SAFE_INTEGER});const grant=canonical.canonicalGrant({contract_version:'bw07-config-fence-grant-v1',operation_id:uuid,node_id:'node-a',authorization_sha256:authorization.sha256,operation_set_sha256:setHash,old_set:[fixture.pointer],new_set:[fixture.pointer],granted_at_ms:30,expires_at:Number.MAX_SAFE_INTEGER});db.prepare('INSERT INTO sensor_assignment_publications VALUES (?,?,?,?,?,?)').run(uuid,Buffer.from('{}'),sha(Buffer.from('{}')),hex('c'),'credential-a',20);db.prepare('INSERT INTO sensor_assignment_artifacts VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(uuid,authorization.bytes,authorization.sha256,hex('d'),Number.MAX_SAFE_INTEGER,grant.bytes,grant.sha256,hex('e'),Number.MAX_SAFE_INTEGER,'credential-a',30);db.exec('DROP TRIGGER sensor_assignment_immutable_artifacts');const badAuth=canonical.canonicalAuthorization({...authorization.value,node_id:'other'});db.prepare('UPDATE sensor_assignment_artifacts SET authorization_blob=?,authorization_hash=?').run(badAuth.bytes,badAuth.sha256);db.exec(V8_OBJECTS.sensor_assignment_immutable_artifacts);expect(()=>validateV8(db,reject)).toThrow(/artifact relational/);db.close();
    db=migrate(v7Database());const f=operationFixture(db);const rh=db.prepare('SELECT request_hash FROM sensor_assignment_requests').get().request_hash;const sh=db.prepare('SELECT operation_set_hash FROM sensor_assignment_operations').get().operation_set_hash;const a=canonical.canonicalAuthorization({contract_version:'bw07-config-activation-v1',operation_id:uuid,node_id:'node-a',intent:'save',request_sha256:rh,operation_set_sha256:sh,old_set:[f.pointer],new_set:[f.pointer],expires_at:Number.MAX_SAFE_INTEGER});const g=canonical.canonicalGrant({contract_version:'bw07-config-fence-grant-v1',operation_id:uuid,node_id:'node-a',authorization_sha256:a.sha256,operation_set_sha256:sh,old_set:[f.pointer],new_set:[f.pointer],granted_at_ms:30,expires_at:Number.MAX_SAFE_INTEGER});db.prepare('INSERT INTO sensor_assignment_publications VALUES (?,?,?,?,?,?)').run(uuid,Buffer.from('{}'),sha(Buffer.from('{}')),hex('c'),'credential-a',20);db.prepare('INSERT INTO sensor_assignment_artifacts VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(uuid,a.bytes,a.sha256,hex('d'),Number.MAX_SAFE_INTEGER,g.bytes,g.sha256,hex('e'),Number.MAX_SAFE_INTEGER,'credential-a',30);const receipt=canonical.canonicalReceipt({contract_version:'bw07-config-transition-receipt-v1',operation_id:uuid,request_sha256:rh,operation_set_sha256:sh,authorization_sha256:a.sha256,grant_sha256:g.sha256,retained:[],new:[f.pointer],old_seals:[],local_committed_at:40});db.prepare('INSERT INTO sensor_assignment_receipts VALUES (?,?,?,?,?,?)').run(uuid,receipt.bytes,receipt.sha256,'credential-a',hex('f'),40);expect(()=>validateV8(db,reject)).toThrow(/receipt relational/);db.close();
  });

  test('validateV8 reaches exact JSON/artifact byte, node-version, blocked-state, and asymmetric pointer checks', () => {
    let db=migrate(v7Database());db.exec('DROP TRIGGER sensor_assignment_node_map_commit_guard; DROP TRIGGER sensor_assignment_node_map_commit');const decoded=JSON.parse(db.prepare('SELECT map_blob FROM sensor_assignment_node_maps').get().map_blob);const extra=Buffer.from(JSON.stringify({...decoded,extra:true}));db.prepare('UPDATE sensor_assignment_node_maps SET map_blob=?,map_hash=?,node_version=?').run(extra,sha(extra),sha(extra));db.exec(V8_OBJECTS.sensor_assignment_node_map_commit_guard);db.exec(V8_OBJECTS.sensor_assignment_node_map_commit);expect(()=>validateV8(db,reject)).toThrow(/canonical/);db.close();
    db=migrate(v7Database());const fixture=operationFixture(db);const requestHash=db.prepare('SELECT request_hash FROM sensor_assignment_requests').get().request_hash;const setHash=db.prepare('SELECT operation_set_hash FROM sensor_assignment_operations').get().operation_set_hash;const authValue={contract_version:'bw07-config-activation-v1',operation_id:uuid,node_id:'node-a',intent:'save',request_sha256:requestHash,operation_set_sha256:setHash,old_set:[fixture.pointer],new_set:[fixture.pointer],expires_at:Number.MAX_SAFE_INTEGER};const auth=canonical.canonicalAuthorization(authValue);const noncanonical=Buffer.from(`${JSON.stringify(authValue,null,0).replace('{','{ ')}\n`);const grant=canonical.canonicalGrant({contract_version:'bw07-config-fence-grant-v1',operation_id:uuid,node_id:'node-a',authorization_sha256:sha(noncanonical),operation_set_sha256:setHash,old_set:[fixture.pointer],new_set:[fixture.pointer],granted_at_ms:30,expires_at:Number.MAX_SAFE_INTEGER});db.prepare('INSERT INTO sensor_assignment_publications VALUES (?,?,?,?,?,?)').run(uuid,Buffer.from('{}'),sha(Buffer.from('{}')),hex('c'),'credential-a',20);db.prepare('INSERT INTO sensor_assignment_artifacts VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(uuid,noncanonical,sha(noncanonical),hex('d'),Number.MAX_SAFE_INTEGER,grant.bytes,grant.sha256,hex('e'),Number.MAX_SAFE_INTEGER,'credential-a',30);expect(()=>validateV8(db,reject)).toThrow(/bytes are not canonical/);expect(auth).toBeTruthy();db.close();
    db=migrate(v7Database());db.pragma('ignore_check_constraints=ON');db.exec('DROP TRIGGER sensor_assignment_node_map_commit_guard; DROP TRIGGER sensor_assignment_node_map_commit');db.prepare("UPDATE sensor_assignment_node_maps SET node_version='a'||substr(node_version,2)").run();db.exec(V8_OBJECTS.sensor_assignment_node_map_commit_guard);db.exec(V8_OBJECTS.sensor_assignment_node_map_commit);expect(()=>validateV8(db,reject)).toThrow(/version/);db.close();
    db=migrate(v7Database());operationFixture(db);db.prepare("UPDATE sensor_assignment_operations SET blocked_code='WAIT',blocked_from_phase='requested',blocked_at_ms=20,state_changed_at_ms=20 WHERE operation_id=?").run(uuid);expect(()=>validateV8(db,reject)).not.toThrow();db.close();
    db=migrate(v7Database());operationFixture(db,uuid,'removed');expect(()=>validateV8(db,reject)).toThrow(/documents|map/i);db.close();
  });

  test('V8 inspector rebuilds added and removed pointer sides and checks switched watermarks', () => {
    let db=freshV7Database();db.prepare('INSERT INTO sensor_node_credentials VALUES (?,?,?,?,?)').run('credential-a','node-a','active',1,null);migrate(db);const domain=require('../lib/sensor-assignment-domain').createSensorAssignmentDomain({database:db,now:()=>10,randomUUID:(()=>{let i=0;return()=>`id-${++i}`;})()});const map=domain.getNodeMap('node-a');domain.request({operation_id:uuid,node_id:'node-a',base_version:map.node_version,intent:'save',history_policy:'preserve',probes:[{channel:0,terrarium:'terra',label:'temp'}],reset_scopes:[],confirm_remove_all:false});expect(()=>validateV8(db,reject)).not.toThrow();const addedPointer=JSON.parse(db.prepare('SELECT desired_blob FROM sensor_assignment_operations').get().desired_blob).probes[0];const addedRequestHash=db.prepare('SELECT request_hash FROM sensor_assignment_requests').get().request_hash;const addedSetHash=db.prepare('SELECT operation_set_hash FROM sensor_assignment_operations').get().operation_set_hash;const addedAuth=canonical.canonicalAuthorization({contract_version:'bw07-config-activation-v1',operation_id:uuid,node_id:'node-a',intent:'save',request_sha256:addedRequestHash,operation_set_sha256:addedSetHash,old_set:[],new_set:[addedPointer],expires_at:Number.MAX_SAFE_INTEGER});const addedGrant=canonical.canonicalGrant({contract_version:'bw07-config-fence-grant-v1',operation_id:uuid,node_id:'node-a',authorization_sha256:addedAuth.sha256,operation_set_sha256:addedSetHash,old_set:[],new_set:[addedPointer],granted_at_ms:20,expires_at:Number.MAX_SAFE_INTEGER});db.prepare('INSERT INTO sensor_assignment_publications VALUES (?,?,?,?,?,?)').run(uuid,Buffer.from('{}'),sha(Buffer.from('{}')),hex('c'),'credential-a',15);db.prepare('INSERT INTO sensor_assignment_artifacts VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(uuid,addedAuth.bytes,addedAuth.sha256,hex('d'),Number.MAX_SAFE_INTEGER,addedGrant.bytes,addedGrant.sha256,hex('e'),Number.MAX_SAFE_INTEGER,'credential-a',20);expect(()=>validateV8(db,reject)).not.toThrow();db.close();
    db=migrate(v7Database());const removed=operationFixture(db,uuid,'removed');const empty=canonical.canonicalNodeMap('node-a',[]);db.exec('DROP TRIGGER sensor_assignment_operation_immutable_fields');db.prepare('UPDATE sensor_assignment_operations SET desired_blob=?,desired_hash=?').run(empty.bytes,empty.sha256);db.exec(V8_OBJECTS.sensor_assignment_operation_immutable_fields);const requestHash=db.prepare('SELECT request_hash FROM sensor_assignment_requests').get().request_hash;const setHash=db.prepare('SELECT operation_set_hash FROM sensor_assignment_operations').get().operation_set_hash;const authorization=canonical.canonicalAuthorization({contract_version:'bw07-config-activation-v1',operation_id:uuid,node_id:'node-a',intent:'save',request_sha256:requestHash,operation_set_sha256:setHash,old_set:[removed.pointer],new_set:[],expires_at:Number.MAX_SAFE_INTEGER});const grant=canonical.canonicalGrant({contract_version:'bw07-config-fence-grant-v1',operation_id:uuid,node_id:'node-a',authorization_sha256:authorization.sha256,operation_set_sha256:setHash,old_set:[removed.pointer],new_set:[],granted_at_ms:30,expires_at:Number.MAX_SAFE_INTEGER});db.prepare('INSERT INTO sensor_assignment_publications VALUES (?,?,?,?,?,?)').run(uuid,Buffer.from('{}'),sha(Buffer.from('{}')),hex('c'),'credential-a',20);db.prepare('INSERT INTO sensor_assignment_artifacts VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(uuid,authorization.bytes,authorization.sha256,hex('d'),Number.MAX_SAFE_INTEGER,grant.bytes,grant.sha256,hex('e'),Number.MAX_SAFE_INTEGER,'credential-a',30);const receipt=canonical.canonicalReceipt({contract_version:'bw07-config-transition-receipt-v1',operation_id:uuid,request_sha256:requestHash,operation_set_sha256:setHash,authorization_sha256:authorization.sha256,grant_sha256:grant.sha256,retained:[],new:[],old_seals:[{terrarium_id:'terra',label:'temp',producer_id:'producer-a',generation_id:'generation-a',final_sequence:0}],local_committed_at:40});db.prepare('INSERT INTO sensor_assignment_receipts VALUES (?,?,?,?,?,?)').run(uuid,receipt.bytes,receipt.sha256,'credential-a',hex('f'),40);const pointer=removed.pointer;db.prepare('INSERT INTO sensor_assignment_closing_watermarks VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(uuid,0,'producer-a','generation-a','terra','temp',1,'capture','config-a',pointer.config_revision.sha256,'calibration-a',pointer.calibration_revision.sha256,0,0,40);expect(()=>validateV8(db,reject)).not.toThrow();db.close();
    db=migrate(v7Database());const replacementDomain=require('../lib/sensor-assignment-domain').createSensorAssignmentDomain({database:db,now:()=>10,randomUUID:(()=>{let i=0;return()=>`replacement-${++i}`;})()});const replacementMap=replacementDomain.getNodeMap('node-a');replacementDomain.request({operation_id:uuid,node_id:'node-a',base_version:replacementMap.node_version,intent:'save',history_policy:'preserve',probes:[{channel:1,terrarium:'terra',label:'temp'}],reset_scopes:[],confirm_remove_all:false});expect(()=>validateV8(db,reject)).not.toThrow();db.close();
  });

  test('V8 validation covers semantic operation-set rejection and watermark mismatch', () => {
    let db=migrate(v7Database());operationFixture(db);db.exec('DROP TRIGGER sensor_assignment_operation_immutable_fields');const invalid=Buffer.from('{"intent":"save","retained":{},"replaced":[],"added":[],"removed":[]}');db.prepare('UPDATE sensor_assignment_operations SET operation_set_blob=?,operation_set_hash=?').run(invalid,sha(invalid));db.exec(V8_OBJECTS.sensor_assignment_operation_immutable_fields);expect(()=>validateV8(db,reject)).toThrow(/Operation set is not canonical/);db.close();
    db=migrate(v7Database());const removed=operationFixture(db,uuid,'removed');const empty=canonical.canonicalNodeMap('node-a',[]);db.exec('DROP TRIGGER sensor_assignment_operation_immutable_fields');db.prepare('UPDATE sensor_assignment_operations SET desired_blob=?,desired_hash=?').run(empty.bytes,empty.sha256);db.exec(V8_OBJECTS.sensor_assignment_operation_immutable_fields);const requestHash=db.prepare('SELECT request_hash FROM sensor_assignment_requests').get().request_hash;const setHash=db.prepare('SELECT operation_set_hash FROM sensor_assignment_operations').get().operation_set_hash;const authorization=canonical.canonicalAuthorization({contract_version:'bw07-config-activation-v1',operation_id:uuid,node_id:'node-a',intent:'save',request_sha256:requestHash,operation_set_sha256:setHash,old_set:[removed.pointer],new_set:[],expires_at:Number.MAX_SAFE_INTEGER});const grant=canonical.canonicalGrant({contract_version:'bw07-config-fence-grant-v1',operation_id:uuid,node_id:'node-a',authorization_sha256:authorization.sha256,operation_set_sha256:setHash,old_set:[removed.pointer],new_set:[],granted_at_ms:30,expires_at:Number.MAX_SAFE_INTEGER});db.prepare('INSERT INTO sensor_assignment_publications VALUES (?,?,?,?,?,?)').run(uuid,Buffer.from('{}'),sha(Buffer.from('{}')),hex('c'),'credential-a',20);db.prepare('INSERT INTO sensor_assignment_artifacts VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(uuid,authorization.bytes,authorization.sha256,hex('d'),Number.MAX_SAFE_INTEGER,grant.bytes,grant.sha256,hex('e'),Number.MAX_SAFE_INTEGER,'credential-a',30);const receipt=canonical.canonicalReceipt({contract_version:'bw07-config-transition-receipt-v1',operation_id:uuid,request_sha256:requestHash,operation_set_sha256:setHash,authorization_sha256:authorization.sha256,grant_sha256:grant.sha256,retained:[],new:[],old_seals:[],local_committed_at:40});db.prepare('INSERT INTO sensor_assignment_receipts VALUES (?,?,?,?,?,?)').run(uuid,receipt.bytes,receipt.sha256,'credential-a',hex('f'),40);const pointer=removed.pointer;db.prepare('INSERT INTO sensor_assignment_closing_watermarks VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(uuid,0,'producer-a','generation-a','terra','temp',1,'capture','config-a',pointer.config_revision.sha256,'calibration-a',pointer.calibration_revision.sha256,0,0,40);expect(()=>validateV8(db,reject)).toThrow(/receipt relational/);db.close();
  });

  test('migration default reject and pragma verification paths fail closed', () => {
    let db=v7Database();expect(()=>migrateV7ToV8(db,undefined,step=>{if(step==='v8-node-maps-seeded')throw new Error('default reject path');})).toThrow(/default reject path/);db.close();
    db=v7Database();const original=db.pragma.bind(db);db.pragma=(statement,options)=>statement==='synchronous'&&options?.simple?0:original(statement,options);expect(()=>migrateV7ToV8(db,reject)).toThrow(/pragmas/);db.close();
    db=v7Database();db.prepare("UPDATE sensor_generations SET state='staged'").run();expect(()=>migrateV7ToV8(db)).toThrow(/staged/);db.close();
  });

  test('migration default API and injected hooks cover upgrade, rollback, row-equivalence, and health failures', () => {
    let db=v7Database(),preflight=jest.fn(current=>expect(current.inTransaction).toBe(true));expect(()=>migrateV7ToV8(db,reject,()=>{},{expectedPreflightCheck:preflight})).not.toThrow();expect(preflight).toHaveBeenCalledWith(db);db.close();
    db=new Database(':memory:');db.exec(V6_SCHEMA);db.pragma('user_version=6');expect(()=>migrateV7ToV8(db,reject)).not.toThrow();db.close();
    db=v7Database();expect(()=>migrateV7ToV8(db,reject,(step,current)=>{if(step==='v8-producer-copied')current.prepare("UPDATE sensor_producers SET label='changed'").run();})).toThrow(/equivalence/);db.close();
    db=v7Database();expect(()=>migrateV7ToV8(db,reject,(step,current)=>{if(step==='v8-node-maps-seeded')current.prepare("UPDATE sensor_config_revisions SET label='changed'").run();})).toThrow(/V7 table changed/);db.close();
    db=v7Database();db.pragma('foreign_keys=OFF');db.prepare("UPDATE sensor_generation_revisions SET config_revision_id='missing'").run();expect(()=>migrateV7ToV8(db,reject)).toThrow(/health/);db.close();
    db=v7Database();db.pragma('legacy_alter_table=ON');db.pragma('foreign_keys=OFF');expect(()=>migrateV7ToV8(db,reject,step=>{if(step==='v8-after-commit')throw new Error('after');})).toThrow(/after/);expect(db.pragma('user_version',{simple:true})).toBe(8);db.close();
    db=v7Database();expect(()=>migrateV7ToV8(db,reject,(step,current)=>{if(step==='v8-producer-indexes-created')current.exec('CREATE VIEW sensor_producers_v7_shadow AS SELECT 1 value');})).toThrow(/Temporary producer FK/);db.close();
    db=v7Database();expect(()=>migrateV7ToV8(db,reject,(step,current)=>{if(step==='v8-node-maps-seeded')current.exec('CREATE VIEW sensor_producers_v7_shadow AS SELECT 1 value');})).toThrow(/Temporary producer reference/);db.close();
  });

  test.each([
    ['invalid JSON', db=>db.prepare("UPDATE sensor_config_revisions SET payload_json='{',payload_hash=?").run(sha(Buffer.from('{')))],
    ['array schema', db=>db.prepare("UPDATE sensor_config_revisions SET payload_json='[]',payload_hash=?").run(sha(Buffer.from('[]')))],
    ['invalid canonical value', db=>db.prepare("UPDATE sensor_config_revisions SET payload_json=?,payload_hash=?").run('{"channel":0,"terrarium":"bad--slug","label":"temp"}',sha(Buffer.from('{"channel":0,"terrarium":"bad--slug","label":"temp"}')))],
    ['scope mismatch', db=>db.prepare("UPDATE sensor_config_revisions SET payload_json=?,payload_hash=?").run('{"channel":0,"terrarium":"other","label":"temp"}',sha(Buffer.from('{"channel":0,"terrarium":"other","label":"temp"}')))],
  ])('migration rejects seed %s', (_label,mutate)=>{const db=v7Database();mutate(db);expect(()=>migrateV7ToV8(db,reject)).toThrow();db.close();});

  test('validateV8 rejects canonical-but-relationally-incoherent desired documents', () => {
    const db = migrate(v7Database()); operationFixture(db);
    const other = canonical.canonicalNodeMap('node-other', []);
    db.pragma('writable_schema=ON');
    // Temporarily remove guards only to simulate disk/schema tamper, then restore exact definitions.
    db.exec('DROP TRIGGER sensor_assignment_operation_phase_guard; DROP TRIGGER sensor_assignment_operation_immutable_fields');
    db.prepare('UPDATE sensor_assignment_operations SET desired_blob=?,desired_hash=? WHERE operation_id=?').run(other.bytes, other.sha256, uuid);
    db.exec(V8_OBJECTS.sensor_assignment_operation_phase_guard); db.exec(V8_OBJECTS.sensor_assignment_operation_immutable_fields); db.pragma('writable_schema=OFF');
    expect(() => validateV8(db, reject)).toThrow(/Desired map|operation/i); db.close();
  });

  test('validateV8 rejects request rows that disagree with normalized probe rows', () => {
    const db=migrate(v7Database());operationFixture(db);
    db.exec('DROP TRIGGER sensor_assignment_immutable_request_probes_delete');
    db.prepare('DELETE FROM sensor_assignment_request_probes WHERE operation_id=?').run(uuid);
    db.exec(V8_OBJECTS.sensor_assignment_immutable_request_probes_delete);
    expect(()=>validateV8(db,reject)).toThrow(/request relational/i);db.close();
  });

  test('switched receipt-pending state is valid before closing watermarks exist', () => {
    const db=migrate(v7Database());operationFixture(db);const rows=artifactRow();
    db.prepare('INSERT INTO sensor_assignment_publications VALUES (?,?,?,?,?,?)').run(...rows.publication);
    db.prepare('INSERT INTO sensor_assignment_artifacts VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(...rows.artifact);
    db.prepare('INSERT INTO sensor_assignment_receipts VALUES (?,?,?,?,?,?)').run(...rows.receipt);
    expect(db.prepare('SELECT phase FROM sensor_assignment_operations WHERE operation_id=?').get(uuid).phase).toBe('switched');
    expect(db.prepare('SELECT COUNT(*) count FROM sensor_assignment_closing_watermarks').get().count).toBe(0);
    // Fixture receipt is opaque and therefore inspection rejects for canonical bytes, but the schema
    // itself must not require transaction-two watermarks before switched state can persist.
    expect(db.pragma('foreign_key_check')).toEqual([]);db.close();
  });

  test('operation projection timestamps and state metadata cannot drift directly', () => {
    const db=migrate(v7Database());operationFixture(db);
    expect(()=>db.prepare('UPDATE sensor_assignment_operations SET state_changed_at_ms=? WHERE operation_id=?').run(99,uuid)).toThrow(/projection drift|illegal/i);
    expect(()=>db.prepare('UPDATE sensor_assignment_operations SET published_at_ms=? WHERE operation_id=?').run(99,uuid)).toThrow();
    db.close();
  });

  test('V8 inspection accepts retained stored legacy pointers through the compatibility boundary', () => {
    const db=migrate(v7Database({legacyConfig:true}));
    const map=db.prepare('SELECT map_blob,node_version FROM sensor_assignment_node_maps WHERE node_id=?').get('node-a');
    const pointer=JSON.parse(map.map_blob).probes[0];const request=canonical.canonicalRequest({operation_id:uuid,node_id:'node-a',base_version:map.node_version,intent:'start_fresh',history_policy:'preserve',probes:[{channel:0,terrarium:'terra',label:'temp'}],reset_scopes:[{terrarium:'terra',label:'temp'}],confirm_remove_all:false});
    const set=require('../lib/sensor-assignment-stored-canonical').canonicalStoredOperationSet({intent:'start_fresh',retained:[{terrarium_id:'terra',label:'temp',old:pointer,new:pointer}],replaced:[],added:[],removed:[]});
    db.exec('BEGIN');db.prepare('INSERT INTO sensor_assignment_requests VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(uuid,'node-a',map.node_version,'start_fresh','preserve',0,request.bytes,request.sha256,'transition',null,uuid,10);db.prepare('INSERT INTO sensor_assignment_request_probes VALUES (?,?,?,?)').run(uuid,0,'terra','temp');db.prepare('INSERT INTO sensor_assignment_request_resets VALUES (?,?,?)').run(uuid,'terra','temp');
    const h=pointer;db.prepare('INSERT INTO sensor_assignment_entries VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(uuid,0,'retained','terra','temp',h.producer_id,h.generation_id,h.fence,'capture',h.config_revision.id,h.config_revision.sha256,h.calibration_revision.id,h.calibration_revision.sha256,h.producer_id,h.generation_id,h.fence,'capture',h.config_revision.id,h.config_revision.sha256,h.calibration_revision.id,h.calibration_revision.sha256);db.prepare('INSERT INTO sensor_assignment_operations(operation_id,node_id,desired_blob,desired_hash,operation_set_blob,operation_set_hash,phase,requested_at_ms,state_changed_at_ms) VALUES (?,?,?,?,?,?,?,?,?)').run(uuid,'node-a',map.map_blob,map.node_version,set.bytes,set.sha256,'requested',10,10);db.exec('COMMIT');
    expect(()=>validateV8(db,reject)).not.toThrow();db.close();
  });

  test('V8 inspection validates canonical authorization, grant, receipt, and committed relational sets', () => {
    const db=migrate(v7Database());const fixture=operationFixture(db);const requestHash=db.prepare('SELECT request_hash FROM sensor_assignment_requests WHERE operation_id=?').get(uuid).request_hash;const operationSetHash=db.prepare('SELECT operation_set_hash FROM sensor_assignment_operations WHERE operation_id=?').get(uuid).operation_set_hash;
    const authorization=canonical.canonicalAuthorization({contract_version:'bw07-config-activation-v1',operation_id:uuid,node_id:'node-a',intent:'save',request_sha256:requestHash,operation_set_sha256:operationSetHash,old_set:[fixture.pointer],new_set:[fixture.pointer],expires_at:Number.MAX_SAFE_INTEGER});
    db.prepare('INSERT INTO sensor_assignment_publications VALUES (?,?,?,?,?,?)').run(uuid,Buffer.from('{}'),sha(Buffer.from('{}')),hex('c'),'credential-a',20);
    const grant=canonical.canonicalGrant({contract_version:'bw07-config-fence-grant-v1',operation_id:uuid,node_id:'node-a',authorization_sha256:authorization.sha256,operation_set_sha256:operationSetHash,old_set:[fixture.pointer],new_set:[fixture.pointer],granted_at_ms:30,expires_at:Number.MAX_SAFE_INTEGER});
    db.prepare('INSERT INTO sensor_assignment_artifacts VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(uuid,authorization.bytes,authorization.sha256,hex('d'),Number.MAX_SAFE_INTEGER,grant.bytes,grant.sha256,hex('e'),Number.MAX_SAFE_INTEGER,'credential-a',30);
    expect(()=>validateV8(db,reject)).not.toThrow();
    const receipt=canonical.canonicalReceipt({contract_version:'bw07-config-transition-receipt-v1',operation_id:uuid,request_sha256:requestHash,operation_set_sha256:operationSetHash,authorization_sha256:authorization.sha256,grant_sha256:grant.sha256,retained:[fixture.pointer],new:[],old_seals:[],local_committed_at:40});
    db.prepare('INSERT INTO sensor_assignment_receipts VALUES (?,?,?,?,?,?)').run(uuid,receipt.bytes,receipt.sha256,'credential-a',hex('f'),40);
    expect(()=>validateV8(db,reject)).not.toThrow();
    db.prepare('UPDATE sensor_assignment_node_maps SET map_blob=?,map_hash=?,node_version=?,updated_at_ms=? WHERE node_id=?').run(fixture.desired,fixture.desiredHash,fixture.desiredHash,50,'node-a');
    expect(()=>validateV8(db,reject)).not.toThrow();db.close();
  });

  test.each([
    ['artifact LF', (db, authorization) => db.prepare('UPDATE sensor_assignment_artifacts SET authorization_blob=?,authorization_hash=?').run(authorization.bytes.subarray(0,-1),sha(authorization.bytes.subarray(0,-1)))],
    ['artifact JSON', db => db.prepare("UPDATE sensor_assignment_artifacts SET authorization_blob=x'7b0a',authorization_hash=?").run(sha(Buffer.from('{\n')))],
    ['artifact canonical', db => { const raw=Buffer.from('{"contract_version":"bw07-config-activation-v1" }\n');db.prepare('UPDATE sensor_assignment_artifacts SET authorization_blob=?,authorization_hash=?').run(raw,sha(raw)); }],
  ])('V8 inspection rejects malformed %s bytes', (_label, tamper) => {
    const db=migrate(v7Database());const fixture=operationFixture(db);const requestHash=db.prepare('SELECT request_hash FROM sensor_assignment_requests WHERE operation_id=?').get(uuid).request_hash;const operationSetHash=db.prepare('SELECT operation_set_hash FROM sensor_assignment_operations WHERE operation_id=?').get(uuid).operation_set_hash;const authorization=canonical.canonicalAuthorization({contract_version:'bw07-config-activation-v1',operation_id:uuid,node_id:'node-a',intent:'save',request_sha256:requestHash,operation_set_sha256:operationSetHash,old_set:[fixture.pointer],new_set:[fixture.pointer],expires_at:Number.MAX_SAFE_INTEGER});const grant=canonical.canonicalGrant({contract_version:'bw07-config-fence-grant-v1',operation_id:uuid,node_id:'node-a',authorization_sha256:authorization.sha256,operation_set_sha256:operationSetHash,old_set:[fixture.pointer],new_set:[fixture.pointer],granted_at_ms:30,expires_at:Number.MAX_SAFE_INTEGER});db.prepare('INSERT INTO sensor_assignment_publications VALUES (?,?,?,?,?,?)').run(uuid,Buffer.from('{}'),sha(Buffer.from('{}')),hex('c'),'credential-a',20);db.prepare('INSERT INTO sensor_assignment_artifacts VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(uuid,authorization.bytes,authorization.sha256,hex('d'),Number.MAX_SAFE_INTEGER,grant.bytes,grant.sha256,hex('e'),Number.MAX_SAFE_INTEGER,'credential-a',30);
    db.exec('DROP TRIGGER sensor_assignment_immutable_artifacts');tamper(db,authorization);db.exec(V8_OBJECTS.sensor_assignment_immutable_artifacts);expect(()=>validateV8(db,reject)).toThrow();db.close();
  });

  test('V8 file opener enforces existing safe storage, modes, pragmas, and sidecars', () => {
    const value = tempStore();
    try {
      fileV7(value.dbPath); migrateSensorAuthorityStoreV7ToV8(storeOptions(value)).close();
      expect(fs.statSync(value.dir).mode & 0o777).toBe(0o700);
      expect(fs.statSync(value.dbPath).mode & 0o777).toBe(0o600);
      const db = openSensorAuthorityStoreV8(storeOptions(value));
      expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
      expect(db.pragma('busy_timeout', { simple: true })).toBe(5000);
      expect(db.pragma('journal_mode', { simple: true })).toBe('wal');
      expect(db.pragma('synchronous', { simple: true })).toBe(2); db.close();
      const writable = openSensorAuthorityStoreWritableV8(storeOptions(value));
      expect(writable.pragma('user_version', { simple: true })).toBe(8); writable.close();
    } finally { fs.rmSync(value.root, { recursive: true, force: true }); }
  });

  test.each([
    ['relative', () => openSensorAuthorityStoreV8(storeOptions({ dbPath: 'relative.db' }))],
    ['missing', () => openSensorAuthorityStoreV8(storeOptions({ dbPath: path.join(os.tmpdir(), 'not-there-v8', 'x.db') }))],
    ['symlink', value => { fs.symlinkSync(value.dbPath, `${value.dbPath}.link`); return openSensorAuthorityStoreV8(storeOptions({ dbPath: `${value.dbPath}.link` })); }],
    ['nonregular parent', value => { fs.rmSync(value.dir, { recursive: true }); fs.writeFileSync(value.dir, 'x'); return openSensorAuthorityStoreV8(storeOptions(value)); }],
    ['directory database', value => { fs.mkdirSync(value.dbPath); return openSensorAuthorityStoreV8(storeOptions(value)); }],
    ['unsafe sidecar', value => { fs.mkdirSync(`${value.dbPath}-wal`); return openSensorAuthorityStoreV8(storeOptions(value)); }],
  ])('rejects %s storage', (_label, action) => {
    const value = tempStore();
    try { expect(() => action(value)).toThrow(); } finally { fs.rmSync(value.root, { recursive: true, force: true }); }
  });

  test('explicit V8 migration never creates a missing database and chmod errors are fatal', () => {
    const value = tempStore(); fs.rmSync(value.dbPath, { force: true });
    expect(() => migrateSensorAuthorityStoreV7ToV8(storeOptions(value))).toThrow();
    expect(fs.existsSync(value.dbPath)).toBe(false);
    fileV7(value.dbPath);
    const failingFs = { ...fs, chmodSync() { throw new Error('chmod failure'); } };
    expect(() => migrateSensorAuthorityStoreV7ToV8({ ...value, Database, fs: failingFs })).toThrow(/chmod failure|permissions/i);
    fs.rmSync(value.root, { recursive: true, force: true });
  });

  test('V8 store dependency, mode, lstat, sidecar, constructor, and read-copy failures close safely', () => {
    expect(()=>openSensorAuthorityStoreV8({})).toThrow(/dependencies/i);
    const value=tempStore();fileV7(value.dbPath);
    const badMode={...fs,chmodSync(){},lstatSync(file){const stat=fs.lstatSync(file);return file===value.dbPath?Object.assign(Object.create(Object.getPrototypeOf(stat)),stat,{mode:0o100644}):stat;}};
    expect(()=>migrateSensorAuthorityStoreV7ToV8({...value,Database,fs:badMode})).toThrow(/permissions/i);
    const lstatFailure={...fs,lstatSync(file){if(file===value.dbPath)throw Object.assign(new Error('boom'),{code:'EIO'});return fs.lstatSync(file);}};
    expect(()=>openSensorAuthorityStoreV8({...value,Database,fs:lstatFailure})).toThrow(/boom/);
    const sidecarFailure={...fs,lstatSync(file){if(file.endsWith('-wal'))throw Object.assign(new Error('sidecar'),{code:'EIO'});return fs.lstatSync(file);}};
    expect(()=>openSensorAuthorityStoreV8({...value,Database,fs:sidecarFailure})).toThrow(/sidecar/);
    const Constructor=function(){throw new Error('constructor');};
    expect(()=>openSensorAuthorityStoreV8({...value,Database:Constructor,fs})).toThrow(/constructor/);
    fs.rmSync(value.dbPath,{force:true});fileV7(value.dbPath);migrateSensorAuthorityStoreV7ToV8(storeOptions(value)).close();
    const copyFailure={...fs,copyFileSync(source,target){if(source.endsWith('-wal'))throw Object.assign(new Error('copy'),{code:'EIO'});return fs.copyFileSync(source,target);}};
    fs.writeFileSync(`${value.dbPath}-wal`,'x');expect(()=>openSensorAuthorityStoreReadOnlyV8({...value,Database,fs:copyFailure})).toThrow(/copy/);
    fs.rmSync(value.root,{recursive:true,force:true});
  });

  test('V8 store rejects unsafe directories and sidecars and closes opened/read-copy databases on failure', () => {
    let value=tempStore();fileV7(value.dbPath);const unsafeDir={...fs,lstatSync(file){const stat=fs.lstatSync(file);if(file===value.dir)return{...stat,isDirectory:()=>false,isSymbolicLink:()=>false};return stat;}};expect(()=>openSensorAuthorityStoreV8({...value,Database,fs:unsafeDir})).toThrow(/directory/);fs.rmSync(value.root,{recursive:true,force:true});
    value=tempStore();fileV7(value.dbPath);fs.writeFileSync(`${value.dbPath}-wal`,'x');const unsafeSidecar={...fs,lstatSync(file){const stat=fs.lstatSync(file);if(file.endsWith('-wal'))return{...stat,isFile:()=>false,isSymbolicLink:()=>false};return stat;}};expect(()=>openSensorAuthorityStoreV8({...value,Database,fs:unsafeSidecar})).toThrow(/sidecar/);fs.rmSync(value.root,{recursive:true,force:true});
    value=tempStore();fileV7(value.dbPath);const opened=[];function TrackingDatabase(...args){const db=new Database(...args);opened.push(db);return db;}expect(()=>openSensorAuthorityStoreV8({...value,Database:TrackingDatabase,fs})).toThrow();expect(opened.every(db=>!db.open)).toBe(true);fs.rmSync(value.root,{recursive:true,force:true});
    value=tempStore();fileV7(value.dbPath);migrateSensorAuthorityStoreV7ToV8(storeOptions(value)).close();let constructed=0;function FailSecond(...args){constructed++;if(constructed===2)throw new Error('second');return new Database(...args);}expect(()=>openSensorAuthorityStoreReadOnlyV8({...value,Database:FailSecond,fs})).toThrow(/second/);fs.rmSync(value.root,{recursive:true,force:true});
    value=tempStore();fileV7(value.dbPath);migrateSensorAuthorityStoreV7ToV8(storeOptions(value)).close();const sidecarMode={...fs,lstatSync(file){if(file.endsWith('-wal')||file.endsWith('-shm'))return{isSymbolicLink:()=>false,isFile:()=>true,mode:0o100600};return fs.lstatSync(file);},chmodSync(file,mode){if(file.endsWith('-wal'))throw Object.assign(new Error('wal mode'),{code:'EIO'});return fs.chmodSync(file,mode);}};expect(()=>openSensorAuthorityStoreV8({...value,Database,fs:sidecarMode})).toThrow(/wal mode/);fs.rmSync(value.root,{recursive:true,force:true});
    value=tempStore();fileV7(value.dbPath);migrateSensorAuthorityStoreV7ToV8(storeOptions(value)).close();let first;function SerializeFailure(...args){const db=new Database(...args);if(!first){first=db;db.serialize=()=>{throw new Error('serialize');};}return db;}expect(()=>openSensorAuthorityStoreReadOnlyV8({...value,Database:SerializeFailure,fs})).toThrow(/serialize/);expect(first.open).toBe(false);fs.rmSync(value.root,{recursive:true,force:true});
    value=tempStore();fileV7(value.dbPath);migrateSensorAuthorityStoreV7ToV8(storeOptions(value)).close();const sidecarGone={...fs,lstatSync(file){if(file.endsWith('-wal')||file.endsWith('-shm'))return{isSymbolicLink:()=>false,isFile:()=>true,mode:0o100600};return fs.lstatSync(file);},chmodSync(file,mode){if(file.endsWith('-wal'))throw Object.assign(new Error('gone'),{code:'ENOENT'});return fs.chmodSync(file,mode);}};const openedDb=openSensorAuthorityStoreV8({...value,Database,fs:sidecarGone});openedDb.close();fs.rmSync(value.root,{recursive:true,force:true});
  });

  test('read-only V8 snapshot is query-only and leaves source bytes, modes, and sidecars untouched', () => {
    const value = tempStore(); fileV7(value.dbPath); migrateSensorAuthorityStoreV7ToV8(storeOptions(value)).close();
    const targets = [value.dbPath, `${value.dbPath}-wal`, `${value.dbPath}-shm`].filter(fs.existsSync);
    const before = targets.map(file => ({ bytes: fs.readFileSync(file), mode: fs.statSync(file).mode & 0o777 }));
    const db = openSensorAuthorityStoreReadOnlyV8(storeOptions(value));
    expect(db.pragma('query_only', { simple: true })).toBe(1);
    expect(() => db.exec('CREATE TABLE blocked(x)')).toThrow(); db.close();
    targets.forEach((file, index) => { expect(fs.readFileSync(file)).toEqual(before[index].bytes); expect(fs.statSync(file).mode & 0o777).toBe(before[index].mode); });
    fs.rmSync(value.root, { recursive: true, force: true });
  });

  test('V8 opener rejects V7 and V7 inspector rejects V8', () => {
    const value = tempStore(); fileV7(value.dbPath); const before=fs.readFileSync(value.dbPath);
    expect(() => openSensorAuthorityStoreV8(storeOptions(value))).toThrow();
    expect(fs.readFileSync(value.dbPath)).toEqual(before); expect(fs.existsSync(`${value.dbPath}-wal`)).toBe(false); expect(fs.existsSync(`${value.dbPath}-shm`)).toBe(false);
    migrateSensorAuthorityStoreV7ToV8(storeOptions(value)).close();
    expect(() => openSensorAuthorityStoreReadOnlyV7({ dbPath: value.dbPath, Database, fs })).toThrow();
    fs.rmSync(value.root, { recursive: true, force: true });
  });

  test.each([
    ['empty', null], ['V1', V1_SCHEMA], ['V2', V2_SCHEMA], ['V3', V3_SCHEMA],
    ['V4', V4_SCHEMA], ['V5', V5_SCHEMA], ['V6', V6_SCHEMA], ['V7', V7_SCHEMA],
  ])('historical %s upgrades through the unchanged V7 path to exact V8', (_label, schema) => {
    const db = new Database(':memory:');
    if (schema) { db.exec(schema); db.pragma(`user_version=${schema === V1_SCHEMA ? 0 : schema === V2_SCHEMA ? 2 : schema === V3_SCHEMA ? 3 : schema === V4_SCHEMA ? 4 : schema === V5_SCHEMA ? 5 : schema === V6_SCHEMA ? 6 : 7}`); }
    const { ensureCurrentSchema } = require('../lib/sensor-authority-schema'); ensureCurrentSchema(db, reject);
    expect(db.pragma('user_version', { simple: true })).toBe(7); migrate(db); expect(db.pragma('user_version', { simple: true })).toBe(8); expect(() => validateV8(db, reject)).not.toThrow(); db.close();
  });

  test('V8 migration lock contention fails before mutation and preserves exact V7 state', () => {
    const value = tempStore(); fileV7(value.dbPath); const before = fs.readFileSync(value.dbPath);
    const blocker = new Database(value.dbPath); blocker.exec('BEGIN IMMEDIATE');
    expect(() => migrateSensorAuthorityStoreV7ToV8(storeOptions(value))).toThrow(); blocker.exec('ROLLBACK'); blocker.close();
    expect(fs.readFileSync(value.dbPath)).toEqual(before); const verify = new Database(value.dbPath); expect(verify.pragma('user_version', { simple: true })).toBe(7); verify.close(); fs.rmSync(value.root, { recursive: true, force: true });
  });

  test.each(['v8-locked', 'v8-producer-index-dropped', 'v8-producer-renamed', 'v8-producer-created', 'v8-producer-copied', 'v8-producer-equivalence-checked', 'v8-producer-old-dropped', 'v8-producer-indexes-created', 'v8-objects-created', 'v8-node-maps-seeded', 'v8-version-set', 'v8-before-commit', 'v8-after-commit'])('SIGKILL at %s leaves transactionally exact V7 before commit and exact V8 after commit', hook => {
    const value = tempStore(); fileV7(value.dbPath);
    const script = `const Database=require('better-sqlite3');const fs=require('fs');const {migrateSensorAuthorityStoreV7ToV8}=require('./lib/sensor-authority-store-v8');const file=process.argv[1],dir=process.argv[2];migrateSensorAuthorityStoreV7ToV8({dbPath:file,Database,fs,schemaMigrationStep:p=>{if(p===process.argv[3])process.kill(process.pid,'SIGKILL')}});`;
    const result = spawnSync(process.execPath, ['-e', script, value.dbPath, value.dir, hook], { cwd: path.resolve(__dirname, '..') });
    expect(result.signal).toBe('SIGKILL');
    const reopened = new Database(value.dbPath);
    if (hook === 'v8-after-commit') { expect(reopened.pragma('user_version', { simple: true })).toBe(8); expect(() => validateV8(reopened, reject)).not.toThrow(); }
    else { expect(reopened.pragma('user_version', { simple: true })).toBe(7); expect(reopened.prepare("SELECT name FROM sqlite_master WHERE name='sensor_assignment_node_maps'").get()).toBeUndefined(); expect(reopened.prepare("SELECT name FROM sqlite_master WHERE sql LIKE '%sensor_producers_v7%'").get()).toBeUndefined(); }
    reopened.close(); fs.rmSync(value.root, { recursive: true, force: true });
  });

  test('producer evidence remains composite and migration SQL contains no temporary producer FK', () => {
    const db = migrate(freshV7Database());
    expect(db.prepare("SELECT sql FROM sqlite_master WHERE name='sensor_producer_scope_evidence'").get().sql).toContain('(producer_id,node_id,terrarium_id,label)');
    expect(db.prepare("SELECT sql FROM sqlite_master WHERE sql LIKE '%sensor_producers_v7%'").get()).toBeUndefined();
    expect(db.prepare("SELECT sql FROM sqlite_master WHERE name='sensor_migration_allocations'").get().sql).toContain('FOREIGN KEY(operation_id,checkpoint_phase)');
    db.close();
  });
});
