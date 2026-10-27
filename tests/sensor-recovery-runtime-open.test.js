'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const Database = require('better-sqlite3');
const {
  RECOVERY_R1_APPLICATION_ID,
  RECOVERY_R1_USER_VERSION,
  createRecoveryRuntimeSchema
} = require('../lib/sensor-recovery-runtime/schema');
const {
  openSensorRecoveryRuntime,
  openSensorRecoveryRuntimeReadOnly
} = require('../lib/sensor-recovery-runtime/open');
const { createDlaSchema } = require('../lib/sensor-authority-dla/schema');
const { openDla } = require('../lib/sensor-authority-dla/open');
const { openSensorAuthorityStoreV10 } = require('../lib/sensor-authority-store-v10');
const { v7Database } = require('./helpers/sensor-authority-v8-fixture');
const { migrateV7ToV8 } = require('../lib/sensor-authority-schema-v8');
const { migrateV8ToV9 } = require('../lib/sensor-authority-schema-v9');
const { migrateV9ToV10 } = require('../scripts/sensor-authority-v10-offline-migration');

describe('Recovery Runtime Openers and Isolation', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'r1-open-test-'));
    expect(path.dirname(tmpDir)).toBe(path.resolve(os.tmpdir()));
    fs.chmodSync(tmpDir, 0o700);
  });

  afterEach(() => {
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  function createR1OnDisk(filePath) {
    const db = new Database(filePath);
    createRecoveryRuntimeSchema(db);
    db.close();
    fs.chmodSync(filePath, 0o600);
    return filePath;
  }

  function createDlaOnDisk(filePath) {
    const db = new Database(filePath);
    createDlaSchema(db);
    db.close();
    fs.chmodSync(filePath, 0o600);
    return filePath;
  }

  function createV10OnDisk(filePath) {
    const memDb = v7Database();
    migrateV7ToV8(memDb);
    migrateV8ToV9(memDb);
    migrateV9ToV10(memDb);
    const bytes = memDb.serialize();
    memDb.close();
    fs.writeFileSync(filePath, bytes, { mode: 0o600 });
    fs.chmodSync(filePath, 0o600);
    return filePath;
  }

  test('openSensorRecoveryRuntime opens valid R1 file and enforces query_only in read-only mode', () => {
    const r1Path = path.join(tmpDir, 'recovery.db');
    createR1OnDisk(r1Path);

    // Read-write open
    const rwDb = openSensorRecoveryRuntime({ dbPath: r1Path, Database, fs });
    expect(rwDb.pragma('application_id', { simple: true })).toBe(RECOVERY_R1_APPLICATION_ID);
    expect(rwDb.pragma('user_version', { simple: true })).toBe(RECOVERY_R1_USER_VERSION);
    expect(rwDb.pragma('query_only', { simple: true })).toBe(0);
    rwDb.close();

    // Read-only open
    const roDb = openSensorRecoveryRuntimeReadOnly({ dbPath: r1Path, Database, fs });
    expect(roDb.pragma('query_only', { simple: true })).toBe(1);
    roDb.close();
  });

  test('openSensorRecoveryRuntime works with skipPermissionChecks', () => {
    const r1Path = path.join(tmpDir, 'recovery-skip.db');
    createR1OnDisk(r1Path);
    const db = openSensorRecoveryRuntime({ dbPath: r1Path, Database, fs, skipPermissionChecks: true });
    expect(db.pragma('application_id', { simple: true })).toBe(RECOVERY_R1_APPLICATION_ID);
    db.close();
  });

  test('openSensorRecoveryRuntime rejects invalid parameters', () => {
    expect(() => openSensorRecoveryRuntime({ dbPath: null, Database, fs })).toThrow(/A valid file path must be provided/);
    expect(() => openSensorRecoveryRuntime({ dbPath: '/tmp/db', Database: null, fs })).toThrow(/Database constructor must be provided/);
    expect(() => openSensorRecoveryRuntime({ dbPath: 'relative/path.db', Database, fs })).toThrow(/dbPath must be an absolute path/);
    expect(() => openSensorRecoveryRuntime({ dbPath: '/tmp/foo/../bar.db', Database, fs })).toThrow(/dbPath must be a normalized path/);
  });

  test('openSensorRecoveryRuntime validates directory and file security permissions', () => {
    const subDir = path.join(tmpDir, 'bad-dir');
    fs.mkdirSync(subDir, { mode: 0o755 });
    const dbFile = path.join(subDir, 'r1.db');
    createR1OnDisk(dbFile);

    // Insecure directory mode
    expect(() => openSensorRecoveryRuntime({ dbPath: dbFile, Database, fs })).toThrow(/Directory must have private 0700 permissions/);

    // Fix dir mode, but make file mode insecure
    fs.chmodSync(subDir, 0o700);
    fs.chmodSync(dbFile, 0o644);
    expect(() => openSensorRecoveryRuntime({ dbPath: dbFile, Database, fs })).toThrow(/File must have private 0600 permissions/);

    // Missing file
    const nonExistent = path.join(tmpDir, 'missing.db');
    expect(() => openSensorRecoveryRuntime({ dbPath: nonExistent, Database, fs })).toThrow(/Target file inaccessible/);

    // Hardlinked file
    fs.chmodSync(dbFile, 0o600);
    const hardlink = path.join(tmpDir, 'link.db');
    fs.linkSync(dbFile, hardlink);
    expect(() => openSensorRecoveryRuntime({ dbPath: dbFile, Database, fs })).toThrow(/File must have link count 1/);
    fs.unlinkSync(hardlink);

    // Symlink file
    const symlink = path.join(tmpDir, 'sym.db');
    fs.symlinkSync(dbFile, symlink);
    expect(() => openSensorRecoveryRuntime({ dbPath: symlink, Database, fs })).toThrow(/Target must be a regular file, not a symlink/);

    // Inaccessible directory
    const missingDirDb = path.join('/tmp/nonexistent-dir-99999/test.db', '');
    expect(() => openSensorRecoveryRuntime({ dbPath: missingDirDb, Database, fs })).toThrow(/Directory inaccessible/);
  });

  test('openSensorRecoveryRuntime detects file identity change during open', () => {
    const r1Path = path.join(tmpDir, 'recovery.db');
    createR1OnDisk(r1Path);

    const mockFs = {
      ...fs,
      statSync: (p) => {
        const real = fs.statSync(p);
        return { ...real, ino: real.ino + 999 };
      }
    };

    expect(() => openSensorRecoveryRuntime({ dbPath: r1Path, Database, fs: mockFs })).toThrow(/File identity changed during open/);
  });

  test('Cross-opener isolation: R1 opener rejects V10 and DLA databases', () => {
    const v10Path = path.join(tmpDir, 'v10.db');
    createV10OnDisk(v10Path);

    const dlaPath = path.join(tmpDir, 'dla.db');
    createDlaOnDisk(dlaPath);

    // R1 opener rejects V10
    expect(() => openSensorRecoveryRuntime({ dbPath: v10Path, Database, fs })).toThrow(
      /Invalid Recovery Runtime application_id/
    );

    // R1 opener rejects DLA
    expect(() => openSensorRecoveryRuntime({ dbPath: dlaPath, Database, fs })).toThrow(
      /Invalid Recovery Runtime application_id/
    );
  });

  test('Cross-opener isolation: V10 opener rejects R1 database', () => {
    const r1Path = path.join(tmpDir, 'r1-for-v10.db');
    createR1OnDisk(r1Path);

    expect(() => openSensorAuthorityStoreV10({ dbPath: r1Path, Database, fs })).toThrow(
      /Sensor authority schema is not V10/
    );
  });

  test('Cross-opener isolation: DLA opener rejects R1 database', () => {
    const r1Path = path.join(tmpDir, 'r1-for-dla.db');
    createR1OnDisk(r1Path);

    expect(() => openDla({ dbPath: r1Path, Database, fs })).toThrow(
      /Invalid DLA application_id/
    );
  });
});
