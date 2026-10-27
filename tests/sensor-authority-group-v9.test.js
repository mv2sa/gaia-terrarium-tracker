'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const { createSensorAuthorityGroup } = require('../lib/server-wiring/sensor-authority-group');
const { migrateSensorAuthorityStoreV8ToV9 } = require('../lib/sensor-authority-store-v9');
const { migrateSensorAuthorityStoreV7ToV8 } = require('../lib/sensor-authority-store-v8');
const { V7_SCHEMA } = require('../lib/sensor-authority-schema');
const { canonicalCompanionArchive } = require('../lib/sensor-logical-series-canonical');

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'authority-group-v9-'));
  const notesDir = path.join(root, 'notes');
  const authorityDir = path.join(root, 'authority');
  const authDir = path.join(notesDir, 'auth');
  fs.mkdirSync(notesDir);
  fs.mkdirSync(authorityDir, { mode: 0o700 });
  const dbPath = path.join(authorityDir, 'sensor-authority.db');
  const db = new Database(dbPath);
  db.exec(V7_SCHEMA);
  db.pragma('user_version=7');
  db.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)').run('producer-a', 'node-a', 'terra', 'temp', 1);
  db.prepare('INSERT INTO sensor_node_credentials VALUES (?,?,?,?,?)').run('credential-a', 'node-a', 'active', 1, null);
  const config = Buffer.from('{"channel":0,"terrarium":"terra","label":"temp"}');
  const calibration = Buffer.from('{"temp_offset_c":0,"humidity_offset_pct":0}');
  const digest = value => crypto.createHash('sha256').update(value).digest('hex');
  db.prepare('INSERT INTO sensor_config_revisions (revision_id,terrarium_id,label,payload_json,payload_hash,created_at_ms) VALUES (?,?,?,?,?,?)').run('config-a', 'terra', 'temp', config.toString(), digest(config), 1);
  db.prepare('INSERT INTO sensor_calibration_revisions (revision_id,terrarium_id,label,payload_json,payload_hash,created_at_ms) VALUES (?,?,?,?,?,?)').run('calibration-a', 'terra', 'temp', calibration.toString(), digest(calibration), 1);
  db.prepare('INSERT INTO sensor_generations VALUES (?,?,?,?,?,?,?,?)').run('producer-a', 'generation-a', 'terra', 'temp', 1, 'active', 'capture', 1);
  db.prepare('INSERT INTO sensor_generation_revisions VALUES (?,?,?,?,?)').run('producer-a', 'generation-a', 'config-a', 'calibration-a', 1);
  db.prepare('INSERT INTO sensor_provisioning_acknowledgments VALUES (?,?,?,?,?,?,?,?,?)').run('producer-a', 'generation-a', 'node-a', 'terra', 'temp', 1, 'config-a', 'calibration-a', 1);
  db.close();
  fs.chmodSync(dbPath, 0o600);
  migrateSensorAuthorityStoreV7ToV8({ dbPath, Database, fs }).close();
  migrateSensorAuthorityStoreV8ToV9({ dbPath, Database, fs }).close();
  return { root, notesDir, authorityDir, authDir, dbPath };
}

function fixtureV8() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'authority-group-v8-'));
  const notesDir = path.join(root, 'notes');
  const authorityDir = path.join(root, 'authority');
  const authDir = path.join(notesDir, 'auth');
  fs.mkdirSync(notesDir);
  fs.mkdirSync(authorityDir, { mode: 0o700 });
  const dbPath = path.join(authorityDir, 'sensor-authority.db');
  const db = new Database(dbPath);
  db.exec(V7_SCHEMA);
  db.pragma('user_version=7');
  db.close();
  fs.chmodSync(dbPath, 0o600);
  migrateSensorAuthorityStoreV7ToV8({ dbPath, Database, fs }).close();
  return { root, notesDir, authorityDir, authDir, dbPath };
}

afterEach(() => jest.restoreAllMocks());

// Legacy stores remain recovery evidence, but are no longer live composition choices.
// Request/credential/maintenance wiring assertions run against V10 in group-v8/group-v10.
describe('legacy authority cannot be selected by live runtime', () => {
  test.each(['v7', 'v8', 'v9'])('rejects %s even disabled, with no storage or registry IO', schema => {
    const DatabaseSpy = jest.fn(), loadRegistry = jest.fn();
    for (const enabled of ['0', '1']) {
      expect(() => createSensorAuthorityGroup({
        env: { SENSOR_AUTHORITY_ENABLED: enabled, SENSOR_AUTHORITY_RUNTIME_SCHEMA: schema,
          SENSOR_ASSIGNMENT_CONTROLS_ENABLED: '1', SENSOR_ASSIGNMENT_PUBLISH_ENABLED: '1' },
        notesDir: '/notes', fs: {}, Database: DatabaseSpy, loadRegistry
      })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_RUNTIME_SCHEMA_INVALID' }));
    }
    expect(DatabaseSpy).not.toHaveBeenCalled();
    expect(loadRegistry).not.toHaveBeenCalled();
  });

  test.each(['valid', 'invalid', 'symlink', 'oversized', 'insecure-mode', 'maintenance'])('never imports or normalizes a legacy %s pending file', kind => {
    const value = fixture();
    try {
      const file = path.join(value.authorityDir, 'pending-logical-series-import-v1.json');
      // Frozen legacy input, independent of the generic current V2 exporter.
      const payload = Object.freeze({ format: 'gaia-sensor-logical-series', version: 1,
        generated_at: '2026-08-23T00:00:00.000Z', source_schema: 9,
        series: [], name_events: [], rename_requests: [], name_reservations: [], memberships: [] });
      const { canonicalBytes, sha256 } = require('../lib/sensor-logical-series-canonical');
      const document = canonicalCompanionArchive({ ...payload, document_sha256: sha256(canonicalBytes(payload)) });
      if (kind === 'symlink') fs.symlinkSync(value.dbPath, file);
      else fs.writeFileSync(file, kind === 'oversized' ? 'x'.repeat(1048577) : kind === 'invalid' ? '{bad' : document.bytes,
        { mode: kind === 'insecure-mode' ? 0o644 : 0o600 });
      if (kind === 'maintenance') {
        const db = new Database(value.dbPath);
        db.prepare("INSERT INTO sensor_writer_coordinator(singleton,operation_id,owner,type,scope,phase,started_at_ms,heartbeat_at_ms) VALUES(1,?,'test','import','all','draining',1,1)").run('11111111-1111-4111-8111-111111111111');
        db.close();
      }
      const beforeDb = fs.readFileSync(value.dbPath);
      const before = fs.lstatSync(file);
      const bytes = before.isSymbolicLink() ? fs.readlinkSync(file) : fs.readFileSync(file);
      expect(() => createSensorAuthorityGroup({ env: {
        SENSOR_AUTHORITY_ENABLED: '1', SENSOR_AUTHORITY_RUNTIME_SCHEMA: 'v9', SENSOR_AUTHORITY_DIR: value.authorityDir
      }, notesDir: value.notesDir, authDir: value.authDir, fs, Database })).toThrow(
        expect.objectContaining({ code: 'SENSOR_AUTHORITY_RUNTIME_SCHEMA_INVALID' }));
      expect(fs.readFileSync(value.dbPath)).toEqual(beforeDb);
      expect(fs.lstatSync(file).mode).toBe(before.mode);
      expect(before.isSymbolicLink() ? fs.readlinkSync(file) : fs.readFileSync(file)).toEqual(bytes);
      expect(fs.existsSync(`${file}.applied`)).toBe(false);
    } finally { fs.rmSync(value.root, { recursive: true, force: true }); }
  });

  test.each([fixture, fixtureV8])('default V10 refuses older populated stores without migration or fallback', makeFixture => {
    const value = makeFixture();
    try {
      const before = fs.readFileSync(value.dbPath);
      expect(() => createSensorAuthorityGroup({ env: {
        SENSOR_AUTHORITY_ENABLED: '1', SENSOR_AUTHORITY_DIR: value.authorityDir
      }, notesDir: value.notesDir, authDir: value.authDir, fs, Database })).toThrow(
        expect.objectContaining({ code: 'SENSOR_AUTHORITY_SCHEMA_INVALID' }));
      expect(fs.readFileSync(value.dbPath)).toEqual(before);
    } finally { fs.rmSync(value.root, { recursive: true, force: true }); }
  });

  test('retained V9 direct read-only helper still validates, projects, and closes without runtime selection', () => {
    const value = fixture();
    const { openSensorAuthorityStoreReadOnlyV9 } = require('../lib/sensor-authority-store-v9');
    const { createSensorAssignmentDomain } = require('../lib/sensor-assignment-domain');
    try {
      const before = fs.readFileSync(value.dbPath);
      const db = openSensorAuthorityStoreReadOnlyV9({ dbPath: value.dbPath, Database, fs });
      try {
        const domain = createSensorAssignmentDomain({ database: db });
        expect(domain.listLogicalSeries().series).toHaveLength(1);
        expect(() => db.exec('DELETE FROM sensor_producers')).toThrow();
      } finally { db.close(); }
      expect(db.open).toBe(false);
      expect(fs.readFileSync(value.dbPath)).toEqual(before);
    } finally { fs.rmSync(value.root, { recursive: true, force: true }); }
  });
});
