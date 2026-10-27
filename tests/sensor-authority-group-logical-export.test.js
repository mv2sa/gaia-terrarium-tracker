'use strict';

const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const { createSensorAuthorityGroup } = require('../lib/server-wiring/sensor-authority-group');
const { migrateV9ToV10 } = require('../scripts/sensor-authority-v10-offline-migration');
const { validateV10 } = require('../lib/sensor-authority-schema-v10');
const { createV9Fixture } = require('./helpers/sensor-authority-v10-fixture');
const {
  CONTRACT_VERSION,
  EXPORT_OWNER,
  EXPORT_TYPE,
  EXPORT_SCOPE,
  canonicalExportRecoveryMetadata
} = require('../lib/sensor-logical-authority-export-canonical');

const validOp = '11111111-1111-4111-8111-111111111111';
const validJob = '22222222-2222-4222-8222-222222222222';

function fixture() {
  const value = createV9Fixture();
  const db = new Database(value.dbPath);
  migrateV9ToV10(db);
  db.close();
  fs.chmodSync(value.dbPath, 0o600);
  const root = fs.mkdtempSync(path.join(path.dirname(value.tempDir), 'authority-group-export-'));
  const authorityDir = path.join(root, 'authority');
  fs.renameSync(value.tempDir, authorityDir);
  const notesDir = path.join(root, 'notes');
  fs.mkdirSync(notesDir, { recursive: true, mode: 0o700 });
  const snapshotParent = fs.mkdtempSync(path.join(root, 'snap-parent-'));
  fs.chmodSync(snapshotParent, 0o700);
  return {
    tempDir: root,
    authorityDir,
    dbPath: path.join(authorityDir, path.basename(value.dbPath)),
    notesDir,
    authDir: path.join(notesDir, 'auth'),
    snapshotParent
  };
}

function createGroup(value, env = {}, extra = {}) {
  return createSensorAuthorityGroup({
    env: {
      SENSOR_AUTHORITY_ENABLED: '1',
      SENSOR_AUTHORITY_DIR: value.authorityDir,
      SENSOR_AUTHORITY_RUNTIME_SCHEMA: 'v10',
      ...env
    },
    notesDir: value.notesDir,
    authDir: value.authDir,
    loadRegistry: () => ({ terrariums: [{ id: 'terra-1' }, { id: 'terra-2' }] }),
    getRegistryTerrariums: registry => registry.terrariums,
    fs,
    Database,
    now: () => 1000,
    ...extra
  });
}

describe('sensor authority group logical export integration', () => {
  let value;

  beforeEach(() => {
    value = fixture();
  });

  afterEach(() => {
    fs.rmSync(value.tempDir, { recursive: true, force: true });
  });

  test('group exposes snapshotLogicalAuthorityForExport capability on valid V10', () => {
    const group = createGroup(value);
    expect(typeof group.snapshotLogicalAuthorityForExport).toBe('function');
    group.service.open().close();
  });

  test('real two-DB active WAL capture coherence and source lock release before handle return', async () => {
    const group = createGroup(value);

    // Active concurrent WAL writer
    const liveWriter = new Database(value.dbPath);
    liveWriter.pragma('journal_mode=WAL');
    liveWriter.pragma('wal_autocheckpoint=0');

    let committedDuringBackup = false;
    const scratchParent = fs.mkdtempSync(path.join(value.tempDir, 'export-scratch-'));
    fs.chmodSync(scratchParent, 0o700);

    const snapshot = await group.snapshotLogicalAuthorityForExport({
      operationId: validOp,
      jobId: validJob,
      snapshotParent: scratchParent,
      backupProgress: () => {
        if (!committedDuringBackup) {
          committedDuringBackup = true;
          liveWriter.prepare("INSERT INTO sensor_node_credentials(credential_id,node_id,state,created_at_ms,revoked_at_ms) VALUES('live-cred','node-2','active',500,null)").run();
        }
        return 1;
      }
    });

    expect(committedDuringBackup).toBe(true);
    expect(snapshot).toBeDefined();
    expect(snapshot.pragma('query_only', { simple: true })).toBe(1);
    validateV10(snapshot);

    // Snapshot captured the held coordinator lock
    const snapCoordinator = snapshot.prepare('SELECT * FROM sensor_writer_coordinator WHERE singleton=1').get();
    expect(snapCoordinator).toMatchObject({
      operation_id: validOp,
      owner: EXPORT_OWNER,
      type: EXPORT_TYPE,
      scope: EXPORT_SCOPE,
      phase: 'held'
    });

    // Live database had its lock released BEFORE snapshot handle was returned
    const liveDb = group.service.open();
    expect(liveDb.prepare('SELECT COUNT(*) count FROM sensor_writer_coordinator').get().count).toBe(0);

    // Live writer can continue immediately
    liveWriter.prepare("INSERT INTO sensor_node_credentials(credential_id,node_id,state,created_at_ms,revoked_at_ms) VALUES('after-cred','node-3','active',600,null)").run();
    expect(liveDb.prepare("SELECT COUNT(*) count FROM sensor_node_credentials WHERE credential_id='after-cred'").get().count).toBe(1);

    snapshot.close();
    liveWriter.close();
    liveDb.close();
  });

  test('accepted admission drain allows in-flight ingest writes to finish before snapshot is taken', async () => {
    const group = createGroup(value);
    const releaseIngest = group.service.admitIngest();
    expect(group.service.admittedWrites()).toBe(1);

    let releasedAdmitted = false;
    // Release admitted write slightly later
    setTimeout(() => {
      releasedAdmitted = true;
      releaseIngest();
    }, 50);

    const snapshot = await group.snapshotLogicalAuthorityForExport({
      operationId: validOp,
      jobId: validJob,
      snapshotParent: value.snapshotParent,
      pollIntervalMs: 10,
      drainBudgetMs: 5000
    });

    expect(releasedAdmitted).toBe(true);
    expect(snapshot.pragma('query_only', { simple: true })).toBe(1);
    snapshot.close();

    const liveDb = group.service.open();
    expect(liveDb.prepare('SELECT COUNT(*) count FROM sensor_writer_coordinator').get().count).toBe(0);
    liveDb.close();
  });

  test('foreign lock causes snapshotLogicalAuthorityForExport to reject without removing foreign lock', async () => {
    const group = createGroup(value);
    const liveDb = group.service.open();
    liveDb.prepare(`
      INSERT INTO sensor_writer_coordinator
        (singleton,operation_id,owner,type,scope,phase,started_at_ms,heartbeat_at_ms,recovery_metadata)
      VALUES (1,'other-op','foreign-owner','restore','all','held',100,100,NULL)
    `).run();

    await expect(group.snapshotLogicalAuthorityForExport({
      operationId: validOp,
      jobId: validJob,
      snapshotParent: value.snapshotParent
    })).rejects.toThrow(expect.objectContaining({ code: 'SENSOR_COORDINATOR_BUSY' }));

    const lock = liveDb.prepare('SELECT * FROM sensor_writer_coordinator WHERE singleton=1').get();
    expect(lock.owner).toBe('foreign-owner');
    liveDb.close();
  });

  test('snapshotParent rejects overlap with notes or authority directory', async () => {
    const group = createGroup(value);

    await expect(group.snapshotLogicalAuthorityForExport({
      operationId: validOp,
      jobId: validJob,
      snapshotParent: value.notesDir
    })).rejects.toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_STORAGE_INSECURE' }));

    await expect(group.snapshotLogicalAuthorityForExport({
      operationId: validOp,
      jobId: validJob,
      snapshotParent: value.authorityDir
    })).rejects.toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_STORAGE_INSECURE' }));

    group.service.open().close();
  });

  test.each(['draining', 'held'])('startup dispatcher recovers crashed export lock in %s phase', phase => {
    const db = new Database(value.dbPath);
    const meta = canonicalExportRecoveryMetadata({
      contract_version: CONTRACT_VERSION,
      operation_id: validOp,
      job_id: validJob
    }).text;
    db.prepare(`
      INSERT INTO sensor_writer_coordinator
        (singleton,operation_id,owner,type,scope,phase,started_at_ms,heartbeat_at_ms,recovery_metadata)
      VALUES (1,?,?,?,?,?,?,?,?)
    `).run(validOp, EXPORT_OWNER, EXPORT_TYPE, EXPORT_SCOPE, phase, 100, 100, meta);
    db.close();

    // Opening group triggers startup recovery dispatcher
    const group = createGroup(value);
    const liveDb = group.service.open();
    expect(liveDb.prepare('SELECT COUNT(*) count FROM sensor_writer_coordinator').get().count).toBe(0);
    liveDb.close();
  });

  test('startup dispatcher rejects foreign and malformed locks on startup', () => {
    const db = new Database(value.dbPath);
    db.prepare(`
      INSERT INTO sensor_writer_coordinator
        (singleton,operation_id,owner,type,scope,phase,started_at_ms,heartbeat_at_ms,recovery_metadata)
      VALUES (1,'foreign-op','foreign-owner','restore','all','held',100,100,NULL)
    `).run();
    db.close();

    expect(() => createGroup(value)).toThrow(expect.objectContaining({
      code: 'SENSOR_LOGICAL_IMPORT_RECOVERY_BLOCKED'
    }));

    // Malformed export coordinator
    const fix2 = fixture();
    const db2 = new Database(fix2.dbPath);
    db2.prepare(`
      INSERT INTO sensor_writer_coordinator
        (singleton,operation_id,owner,type,scope,phase,started_at_ms,heartbeat_at_ms,recovery_metadata)
      VALUES (1,?,?,?,?,?,?,?,?)
    `).run(validOp, EXPORT_OWNER, EXPORT_TYPE, EXPORT_SCOPE, 'held', 100, 100, 'malformed-json');
    db2.close();

    expect(() => createGroup(fix2)).toThrow(expect.objectContaining({
      code: 'SENSOR_LOGICAL_EXPORT_RECOVERY_BLOCKED'
    }));
    fs.rmSync(fix2.tempDir, { recursive: true, force: true });
  });
});
