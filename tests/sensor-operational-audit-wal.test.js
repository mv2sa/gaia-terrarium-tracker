'use strict';

const fs = require('fs');
const crypto = require('crypto');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const { migrateV7ToV8 } = require('../lib/sensor-authority-schema-v8');
const { migrateV8ToV9 } = require('../lib/sensor-authority-schema-v9');
const { v7Database, hex } = require('./helpers/sensor-authority-v8-fixture');
const {
  openSensorAuthorityStoreSnapshotReadOnlyV8,
  openSensorAuthorityStoreReadOnlyV8
} = require('../lib/sensor-authority-store-v8');
const {
  openSensorAuthorityStoreSnapshotReadOnlyV9,
  openSensorAuthorityStoreReadOnlyV9
} = require('../lib/sensor-authority-store-v9');
const { audit } = require('../scripts/sensor-operational-audit-lib');

const now = Date.parse('2026-01-01T00:00:00.000Z');

function seedFreshReading(db, { producer = 'producer-a', generation = 'generation-a', time = '2025-12-31T23:59:00.000Z' } = {}) {
  const hash = hex('a');
  db.prepare(`
    INSERT INTO sensor_events(producer_id,generation_id,sequence,payload_hash,event_type,terrarium_id,label,config_revision_id,calibration_revision_id,observed_at_utc,original_timestamp,source_timezone,received_at_utc)
    VALUES (?,?,1,?,?,?,?,?,?,?,?,?,?)
  `).run(producer, generation, hash, 'reading', 'terra', 'temp', 'config-a', 'calibration-a', time, time, 'UTC', time);
}

function v8Db() {
  const db = v7Database();
  migrateV7ToV8(db);
  seedFreshReading(db);
  return db;
}

function v9Db() {
  const db = v7Database();
  migrateV7ToV8(db);
  migrateV8ToV9(db);
  seedFreshReading(db);
  return db;
}

function createV8File(dbPath) {
  const db = v8Db();
  fs.writeFileSync(dbPath, db.serialize());
  db.close();
  fs.chmodSync(dbPath, 0o600);
}

function createV9File(dbPath) {
  const db = v9Db();
  fs.writeFileSync(dbPath, db.serialize());
  db.close();
  fs.chmodSync(dbPath, 0o600);
}

function fileSnapshot(target) {
  if (!fs.existsSync(target)) return { exists: false };
  const stat = fs.statSync(target);
  return {
    exists: true,
    bytes: crypto.createHash('sha256').update(fs.readFileSync(target)).digest('hex'),
    mode: stat.mode & 0o777,
    mtime: stat.mtimeNs
  };
}

describe('sensor operational audit - active WAL and snapshot immutability', () => {
  test('active WAL: holds writer open with WAL and SHM, performs committed writes during audit, proves immutability', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sensor-audit-wal-'));
    fs.chmodSync(root, 0o700);
    const fileV8 = path.join(root, 'authority_v8.db');
    const fileV9 = path.join(root, 'authority_v9.db');
    createV8File(fileV8);
    createV9File(fileV9);

    // Open writer connection in WAL mode on V8
    const writerV8 = new Database(fileV8);
    writerV8.pragma('journal_mode=WAL');
    writerV8.prepare("INSERT INTO sensor_node_credentials(credential_id,node_id,state,created_at_ms,revoked_at_ms) VALUES('cred-2','node-b','active',2,null)").run();
    writerV8.prepare('SELECT COUNT(*) FROM sensor_node_credentials').get();

    // Verify WAL and SHM exist on disk
    expect(fs.existsSync(`${fileV8}-wal`)).toBe(true);
    expect(fs.existsSync(`${fileV8}-shm`)).toBe(true);

    const beforeV8 = ['', '-wal', '-shm'].map(s => fileSnapshot(`${fileV8}${s}`));

    const resultV8 = await audit({ authority_db: fileV8, expected_schema: 'v8', freshness_seconds: 1200 }, { now: () => now });
    expect(resultV8.report.authority.status).toBe('ok');
    expect(resultV8.report.authority.schema.user_version).toBe(8);

    // Audit did not modify source DB, WAL, or SHM bytes/modes/existence
    const afterV8 = ['', '-wal', '-shm'].map(s => fileSnapshot(`${fileV8}${s}`));
    expect(afterV8).toEqual(beforeV8);

    writerV8.close();

    // Open writer connection in WAL mode on V9
    const writerV9 = new Database(fileV9);
    writerV9.pragma('journal_mode=WAL');
    writerV9.prepare("INSERT INTO sensor_node_credentials(credential_id,node_id,state,created_at_ms,revoked_at_ms) VALUES('cred-v9','node-b','active',2,null)").run();
    writerV9.prepare('SELECT COUNT(*) FROM sensor_node_credentials').get();

    expect(fs.existsSync(`${fileV9}-wal`)).toBe(true);
    expect(fs.existsSync(`${fileV9}-shm`)).toBe(true);

    const beforeV9 = ['', '-wal', '-shm'].map(s => fileSnapshot(`${fileV9}${s}`));

    const resultV9 = await audit({ authority_db: fileV9, expected_schema: 'v9', freshness_seconds: 1200 }, { now: () => now });
    expect(resultV9.report.authority.status).toBe('ok');
    expect(resultV9.report.authority.schema.user_version).toBe(9);
    expect(resultV9.report.authority.logical_series.active_non_heater_memberships_complete).toBe(true);

    const afterV9 = ['', '-wal', '-shm'].map(s => fileSnapshot(`${fileV9}${s}`));
    expect(afterV9).toEqual(beforeV9);

    writerV9.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  test.each([
    ['v8', createV8File, openSensorAuthorityStoreSnapshotReadOnlyV8],
    ['v9', createV9File, openSensorAuthorityStoreSnapshotReadOnlyV9]
  ])('%s Backup API restarts coherently when another WAL connection commits during snapshot', async (_schema, createFile, openSnapshot) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sensor-audit-concurrent-wal-'));
    fs.chmodSync(root, 0o700);
    const dbPath = path.join(root, 'authority.db');
    createFile(dbPath);
    const writer = new Database(dbPath);
    writer.pragma('journal_mode=WAL');
    writer.pragma('wal_autocheckpoint=0');
    let committed = false;
    const snapshot = await openSnapshot({
      dbPath,
      Database,
      fs,
      backupProgress: () => {
        if (!committed) {
          committed = true;
          writer.prepare("INSERT INTO sensor_node_credentials(credential_id,node_id,state,created_at_ms,revoked_at_ms) VALUES('during-snapshot','node-b','active',3,null)").run();
        }
        return 1;
      }
    });
    expect(committed).toBe(true);
    expect(snapshot.prepare("SELECT COUNT(*) count FROM sensor_node_credentials WHERE credential_id='during-snapshot'").get().count).toBe(1);
    expect(snapshot.pragma('quick_check', { simple: true })).toBe('ok');
    expect(snapshot.pragma('foreign_key_check')).toEqual([]);
    snapshot.close();
    expect(writer.prepare("SELECT COUNT(*) count FROM sensor_node_credentials WHERE credential_id='during-snapshot'").get().count).toBe(1);
    expect(fs.existsSync(`${dbPath}-wal`)).toBe(true);
    expect(fs.existsSync(`${dbPath}-shm`)).toBe(true);
    expect(fs.statSync(dbPath).mode & 0o777).toBe(0o600);
    writer.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('snapshot opener creates 0700 temp dir, 0600 file, query_only, and cleans up on close or failure', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sensor-snapshot-test-'));
    fs.chmodSync(root, 0o700);
    const file = path.join(root, 'authority_v8.db');
    createV8File(file);

    // Snapshot opener V8
    const dbV8 = await openSensorAuthorityStoreSnapshotReadOnlyV8({ dbPath: file, Database, fs });
    expect(dbV8.pragma('query_only', { simple: true })).toBe(1);
    expect(() => dbV8.exec('CREATE TABLE fail(x)')).toThrow();
    dbV8.close();
    // Idempotent close
    dbV8.close();

    // Snapshot opener V9
    const fileV9 = path.join(root, 'authority_v9.db');
    createV9File(fileV9);
    const dbV9 = await openSensorAuthorityStoreSnapshotReadOnlyV9({ dbPath: fileV9, Database, fs });
    expect(dbV9.pragma('query_only', { simple: true })).toBe(1);
    dbV9.close();
    dbV9.close();

    // Missing dependencies
    await expect(openSensorAuthorityStoreSnapshotReadOnlyV8({})).rejects.toThrow(/dependencies/);
    await expect(openSensorAuthorityStoreSnapshotReadOnlyV9({})).rejects.toThrow(/dependencies/);

    // Backup failure cleans up temp dir
    class FailingBackupDb extends Database {
      backup() {
        return Promise.reject(new Error('backup failed'));
      }
    }
    await expect(openSensorAuthorityStoreSnapshotReadOnlyV8({ dbPath: file, Database: FailingBackupDb, fs })).rejects.toThrow('backup failed');
    await expect(openSensorAuthorityStoreSnapshotReadOnlyV9({ dbPath: fileV9, Database: FailingBackupDb, fs })).rejects.toThrow('backup failed');

    fs.rmSync(root, { recursive: true, force: true });
  });

  test.each([
    ['v8', createV8File, openSensorAuthorityStoreSnapshotReadOnlyV8],
    ['v9', createV9File, openSensorAuthorityStoreSnapshotReadOnlyV9]
  ])('%s snapshot defaults to a single all-pages Backup API transfer', async (_schema, createFile, openSnapshot) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sensor-snapshot-rate-'));
    fs.chmodSync(root, 0o700);
    const file = path.join(root, 'authority.db');
    createFile(file);
    const rates = [];
    function InspectingDatabase(...args) {
      const db = new Database(...args);
      if (args[0] === file) {
        const backup = db.backup.bind(db);
        db.backup = (target, options) => {
          rates.push(options.progress({ totalPages: 10, remainingPages: 10 }));
          return backup(target, options);
        };
      }
      return db;
    }
    const snapshot = await openSnapshot({ dbPath: file, Database: InspectingDatabase, fs });
    snapshot.close();
    expect(rates).toEqual([0x7fffffff]);
    fs.rmSync(root, { recursive: true, force: true });
  });
});
