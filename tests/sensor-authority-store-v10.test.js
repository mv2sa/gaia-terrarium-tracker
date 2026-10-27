'use strict';

const { migrateV9ToV10, migrateSensorAuthorityStoreV9ToV10 } = require('../scripts/sensor-authority-v10-offline-migration');

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const { V7_SCHEMA } = require('../lib/sensor-authority-schema');
const { migrateV7ToV8 } = require('../lib/sensor-authority-schema-v8');
const { migrateV8ToV9 } = require('../lib/sensor-authority-schema-v9');
const { openSensorAuthorityStoreV9 } = require('../lib/sensor-authority-store-v9');
const {
  validateV10,
  schemaFingerprint,
  expectedV10Fingerprint,
  isV10
} = require('../lib/sensor-authority-schema-v10');
const {
  openSensorAuthorityStoreV10,
  openSensorAuthorityStoreReadOnlyV10,
  openSensorAuthorityStoreSnapshotReadOnlyV10,
  openSensorAuthorityStoreWritableV10,
  openSensorAuthorityRequestV10
} = require('../lib/sensor-authority-store-v10');

const hash = v => crypto.createHash('sha256').update(v).digest('hex');

function createV9File(dbPath) {
  const db = new Database(dbPath);
  db.transaction(() => {
    db.exec(V7_SCHEMA);
    db.pragma('user_version = 7');
    db.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)').run('p-1', 'node-1', 'terra', 'temp', 1);
    db.prepare('INSERT INTO sensor_node_credentials VALUES (?,?,?,?,?)').run('cred-1', 'node-1', 'active', 1, null);
    const cfg = Buffer.from('{"channel":0,"terrarium":"terra","label":"temp"}');
    const cal = Buffer.from('{"temp_offset_c":0,"humidity_offset_pct":0}');
    db.prepare('INSERT INTO sensor_config_revisions VALUES (?,?,?,?,?,?)').run('c-1', 'terra', 'temp', cfg.toString(), hash(cfg), 1);
    db.prepare('INSERT INTO sensor_calibration_revisions VALUES (?,?,?,?,?,?)').run('ca-1', 'terra', 'temp', cal.toString(), hash(cal), 1);
    db.prepare('INSERT INTO sensor_generations VALUES (?,?,?,?,?,?,?,?)').run('p-1', 'g-1', 'terra', 'temp', 1, 'active', 'capture', 1);
    db.prepare('INSERT INTO sensor_generation_revisions VALUES (?,?,?,?,?)').run('p-1', 'g-1', 'c-1', 'ca-1', 1);
    db.prepare('INSERT INTO sensor_provisioning_acknowledgments VALUES (?,?,?,?,?,?,?,?,?)').run('p-1', 'g-1', 'node-1', 'terra', 'temp', 1, 'c-1', 'ca-1', 1);
  })();
  // Migrations retain their own transactions and connection-pragma changes.
  migrateV7ToV8(db);
  migrateV8ToV9(db);
  db.close();
}

function createV10File(dbPath) {
  createV9File(dbPath);
  const db = new Database(dbPath);
  migrateV9ToV10(db);
  db.close();
}

describe('sensor-authority-store-v10', () => {
  let tempDir;
  let dbPath;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sensor-store-v10-test-'));
    fs.chmodSync(tempDir, 0o700);
    dbPath = path.join(tempDir, 'sensor-authority.db');
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  test('writable, request, and read-only openers succeed on valid V10 database', () => {
    createV10File(dbPath);
    fs.chmodSync(dbPath, 0o600);

    const writable = openSensorAuthorityStoreWritableV10({ dbPath, Database, fs });
    expect(isV10(writable)).toBe(true);
    expect(writable.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(writable.pragma('journal_mode', { simple: true })).toBe('wal');
    expect(writable.pragma('synchronous', { simple: true })).toBe(2);
    validateV10(writable);
    writable.close();

    const request = openSensorAuthorityRequestV10({ dbPath, Database, fs });
    expect(isV10(request)).toBe(true);
    expect(request.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(request.pragma('journal_mode', { simple: true })).toBe('wal');
    expect(request.pragma('synchronous', { simple: true })).toBe(2);
    request.close();

    const readOnly = openSensorAuthorityStoreReadOnlyV10({ dbPath, Database, fs });
    expect(isV10(readOnly)).toBe(true);
    expect(readOnly.pragma('query_only', { simple: true })).toBe(1);
    expect(() => readOnly.exec('CREATE TABLE fail(x)')).toThrow();
    readOnly.close();
  });

  test('V9 is rejected by non-migrate V10 openers and V10 is rejected by V9 opener', () => {
    createV9File(dbPath);
    fs.chmodSync(dbPath, 0o600);

    expect(() => openSensorAuthorityStoreWritableV10({ dbPath, Database, fs })).toThrow(/Sensor authority schema is not V10/);
    // Obsolete options cannot opt the current opener into recovery or mutate V9.
    const before = fs.readFileSync(dbPath);
    const migrationStep = jest.fn();
    expect(() => openSensorAuthorityStoreV10({ dbPath, Database, fs, migrate: true, schemaMigrationStep: migrationStep })).toThrow(/Sensor authority schema is not V10/);
    expect(migrationStep).not.toHaveBeenCalled();
    expect(fs.readFileSync(dbPath)).toEqual(before);
    expect(() => openSensorAuthorityStoreReadOnlyV10({ dbPath, Database, fs })).toThrow(/Sensor authority schema is not V10/);
    expect(() => openSensorAuthorityRequestV10({ dbPath, Database, fs })).toThrow(/Sensor authority schema is not V10/);

    // Old V9 opener must continue rejecting V10 without modification
    const v10Path = path.join(tempDir, 'v10.db');
    createV10File(v10Path);
    fs.chmodSync(v10Path, 0o600);
    expect(() => openSensorAuthorityStoreV9({ dbPath: v10Path, Database, fs })).toThrow(/Sensor authority schema is not V9/);
  });

  test('migration wrapper migrates V9 to V10 and rejects already-migrated V10', () => {
    createV9File(dbPath);
    fs.chmodSync(dbPath, 0o600);

    const steps = [];
    let preflightCalled = false;
    const migrated = migrateSensorAuthorityStoreV9ToV10({
      dbPath,
      Database,
      fs,
      schemaMigrationStep: step => steps.push(step),
      expectedPreflightCheck: db => {
        preflightCalled = true;
        expect(db.pragma('user_version', { simple: true })).toBe(9);
      }
    });

    expect(isV10(migrated)).toBe(true);
    expect(migrated.pragma('user_version', { simple: true })).toBe(10);
    expect(preflightCalled).toBe(true);
    expect(steps).toEqual([
      'v10-locked',
      'v10-series-altered',
      'v10-objects-created',
      'v10-purpose-seeded',
      'v10-version-set',
      'v10-before-commit',
      'v10-after-commit'
    ]);
    migrated.close();

    // V10 rejected by migration wrapper as already migrated / non-V9
    expect(() => migrateSensorAuthorityStoreV9ToV10({ dbPath, Database, fs })).toThrow(/Sensor authority schema is not V9/);
  });

  test('path safety: rejects relative, non-existent, symlink, and non-regular paths', () => {
    createV10File(dbPath);
    fs.chmodSync(dbPath, 0o600);

    // Relative path
    expect(() => openSensorAuthorityStoreV10({ dbPath: 'relative/path.db', Database, fs })).toThrow(/must be absolute/);

    // Missing file
    const missingFile = path.join(tempDir, 'non-existent.db');
    expect(() => openSensorAuthorityStoreV10({ dbPath: missingFile, Database, fs })).toThrow(/must already exist/);

    // Missing directory
    const missingDirDb = path.join(tempDir, 'missing-dir', 'db.db');
    expect(() => openSensorAuthorityStoreV10({ dbPath: missingDirDb, Database, fs })).toThrow();

    // DB path is a directory
    const dirAsDb = path.join(tempDir, 'dir-as-db');
    fs.mkdirSync(dirAsDb);
    expect(() => openSensorAuthorityStoreV10({ dbPath: dirAsDb, Database, fs })).toThrow(/database path is unsafe/);

    // DB path is a symlink
    const symlinkDb = path.join(tempDir, 'symlink.db');
    fs.symlinkSync(dbPath, symlinkDb);
    expect(() => openSensorAuthorityStoreV10({ dbPath: symlinkDb, Database, fs })).toThrow(/database path is unsafe/);

    // Parent directory is a symlink
    const symlinkDir = path.join(tempDir, 'symlink-dir');
    fs.symlinkSync(tempDir, symlinkDir);
    expect(() => openSensorAuthorityStoreV10({ dbPath: path.join(symlinkDir, 'sensor-authority.db'), Database, fs })).toThrow(/directory is unsafe/);

    // Sidecar is a symlink
    fs.symlinkSync(dbPath, `${dbPath}-wal`);
    expect(() => openSensorAuthorityStoreV10({ dbPath, Database, fs })).toThrow(/sidecar is unsafe/);
    fs.rmSync(`${dbPath}-wal`);

    // Sidecar is a directory
    fs.mkdirSync(`${dbPath}-wal`);
    expect(() => openSensorAuthorityStoreV10({ dbPath, Database, fs })).toThrow(/sidecar is unsafe/);
    fs.rmSync(`${dbPath}-wal`, { recursive: true });
  });

  test('dependency checks throw if dbPath, Database, or fs is missing', async () => {
    createV10File(dbPath);
    expect(() => openSensorAuthorityStoreV10({})).toThrow(/dependencies are required/);
    expect(() => openSensorAuthorityStoreV10({ dbPath })).toThrow(/dependencies are required/);
    expect(() => openSensorAuthorityStoreV10({ dbPath, Database })).toThrow(/dependencies are required/);

    expect(() => openSensorAuthorityStoreReadOnlyV10({})).toThrow(/dependencies are required/);
    expect(() => openSensorAuthorityStoreReadOnlyV10({ dbPath })).toThrow(/dependencies are required/);
    expect(() => openSensorAuthorityStoreReadOnlyV10({ dbPath, Database })).toThrow(/dependencies are required/);

    expect(() => openSensorAuthorityRequestV10({})).toThrow(/dependencies are required/);
    expect(() => openSensorAuthorityRequestV10({ dbPath })).toThrow(/dependencies are required/);
    expect(() => openSensorAuthorityRequestV10({ dbPath, Database })).toThrow(/dependencies are required/);

    await expect(openSensorAuthorityStoreSnapshotReadOnlyV10()).rejects.toThrow(/dependencies are required/);
    await expect(openSensorAuthorityStoreSnapshotReadOnlyV10({})).rejects.toThrow(/dependencies are required/);
    await expect(openSensorAuthorityStoreSnapshotReadOnlyV10({ dbPath })).rejects.toThrow(/dependencies are required/);
    await expect(openSensorAuthorityStoreSnapshotReadOnlyV10({ dbPath, Database })).rejects.toThrow(/dependencies are required/);
  });

  test('read-only opener preserves source DB and active WAL/SHM byte-for-byte and permissions', () => {
    createV10File(dbPath);
    fs.chmodSync(dbPath, 0o600);

    const live = new Database(dbPath);
    live.pragma('journal_mode=WAL');
    live.pragma('wal_autocheckpoint=0');
    live.exec('BEGIN IMMEDIATE');
    live.prepare("INSERT INTO sensor_node_credentials VALUES ('wal-cred','node-2','active',100,NULL)").run();
    live.exec('COMMIT');

    const files = [dbPath, `${dbPath}-wal`, `${dbPath}-shm`];
    expect(files.every(f => fs.existsSync(f))).toBe(true);
    const before = files.map(f => ({
      bytes: fs.readFileSync(f),
      mode: fs.statSync(f).mode & 0o777,
      mtime: fs.statSync(f).mtimeMs
    }));

    const readOnly = openSensorAuthorityStoreReadOnlyV10({ dbPath, Database, fs });
    expect(readOnly.prepare("SELECT 1 FROM sensor_node_credentials WHERE credential_id='wal-cred'").get()).toEqual({ 1: 1 });
    expect(readOnly.pragma('query_only', { simple: true })).toBe(1);
    readOnly.close();

    files.forEach((f, idx) => {
      expect(fs.readFileSync(f)).toEqual(before[idx].bytes);
      expect(fs.statSync(f).mode & 0o777).toBe(before[idx].mode);
      expect(fs.statSync(f).mtimeMs).toBe(before[idx].mtime);
    });

    live.close();
  });

  test('snapshot read-only opener creates coherent snapshot under active concurrent WAL writer', async () => {
    createV10File(dbPath);
    fs.chmodSync(dbPath, 0o600);

    const writer = new Database(dbPath);
    writer.pragma('journal_mode=WAL');
    writer.pragma('wal_autocheckpoint=0');

    let committedDuringBackup = false;
    const snapshot = await openSensorAuthorityStoreSnapshotReadOnlyV10({
      dbPath,
      Database,
      fs,
      backupProgress: () => {
        if (!committedDuringBackup) {
          committedDuringBackup = true;
          writer.prepare("INSERT INTO sensor_node_credentials(credential_id,node_id,state,created_at_ms,revoked_at_ms) VALUES('during-snap','node-2','active',200,null)").run();
        }
        return 1;
      }
    });

    expect(committedDuringBackup).toBe(true);
    expect(snapshot.pragma('query_only', { simple: true })).toBe(1);
    expect(snapshot.prepare("SELECT COUNT(*) count FROM sensor_node_credentials WHERE credential_id='during-snap'").get().count).toBe(1);
    expect(snapshot.pragma('quick_check', { simple: true })).toBe('ok');
    expect(snapshot.pragma('foreign_key_check')).toEqual([]);

    // Idempotent close removes temp snapshot dir
    snapshot.close();
    snapshot.close();

    expect(writer.prepare("SELECT COUNT(*) count FROM sensor_node_credentials WHERE credential_id='during-snap'").get().count).toBe(1);
    writer.close();
  }, 30000);

  test('snapshot defaults to SNAPSHOT_PAGE_RATE and tests default migration step', () => {
    createV9File(dbPath);
    fs.chmodSync(dbPath, 0o600);

    // Call migration without passing schemaMigrationStep to exercise default parameter
    const migrated = migrateSensorAuthorityStoreV9ToV10({ dbPath, Database, fs });
    expect(isV10(migrated)).toBe(true);
    migrated.close();

    // Inspect default progress callback
    const rates = [];
    function InspectingDatabase(...args) {
      const db = new Database(...args);
      if (args[0] === dbPath) {
        const backup = db.backup.bind(db);
        db.backup = (target, options) => {
          rates.push(options.progress({ totalPages: 10, remainingPages: 10 }));
          return backup(target, options);
        };
      }
      return db;
    }

    return openSensorAuthorityStoreSnapshotReadOnlyV10({ dbPath, Database: InspectingDatabase, fs }).then(snap => {
      expect(rates).toEqual([0x7fffffff]);
      snap.close();
    });
  }, 30000);

  test('snapshot read-only opener defaults to SNAPSHOT_PAGE_RATE progress function and leaves source untouched', async () => {
    createV10File(dbPath);
    fs.chmodSync(dbPath, 0o600);

    const files = [dbPath, `${dbPath}-wal`, `${dbPath}-shm`].filter(f => fs.existsSync(f));
    const beforeHashes = files.map(f => ({ file: f, hash: hash(fs.readFileSync(f)), mode: fs.statSync(f).mode & 0o777 }));

    const snapshot = await openSensorAuthorityStoreSnapshotReadOnlyV10({ dbPath, Database, fs });
    expect(snapshot.pragma('query_only', { simple: true })).toBe(1);
    validateV10(snapshot);
    snapshot.close();

    files.forEach(f => {
      const match = beforeHashes.find(b => b.file === f);
      expect(hash(fs.readFileSync(f))).toBe(match.hash);
      expect(fs.statSync(f).mode & 0o777).toBe(match.mode);
    });
  }, 30000);

  test('snapshot read-only opener cleans up on backup failure or validation failure', async () => {
    createV10File(dbPath);
    fs.chmodSync(dbPath, 0o600);

    class FailingBackupDatabase extends Database {
      backup() {
        return Promise.reject(new Error('simulated backup failure'));
      }
    }

    await expect(openSensorAuthorityStoreSnapshotReadOnlyV10({ dbPath, Database: FailingBackupDatabase, fs })).rejects.toThrow('simulated backup failure');

    // Validation failure on copied db
    let opened = 0;
    function CorruptCopyDatabase(...args) {
      opened += 1;
      const db = new Database(...args);
      if (opened === 2) {
        db.pragma('user_version=99');
      }
      return db;
    }

    await expect(openSensorAuthorityStoreSnapshotReadOnlyV10({ dbPath, Database: CorruptCopyDatabase, fs })).rejects.toThrow(/Sensor authority schema is not V10/);
  }, 30000);

  test('snapshot read-only opener validates snapshotParent strictly and never chmods foreign parent', async () => {
    createV10File(dbPath);
    fs.chmodSync(dbPath, 0o600);

    // Non-string or relative path
    await expect(openSensorAuthorityStoreSnapshotReadOnlyV10({ dbPath, Database, fs, snapshotParent: 123 }))
      .rejects.toThrow(/Snapshot parent path must be absolute/);
    await expect(openSensorAuthorityStoreSnapshotReadOnlyV10({ dbPath, Database, fs, snapshotParent: 'relative/dir' }))
      .rejects.toThrow(/Snapshot parent path must be absolute/);

    // Missing parent directory (ENOENT)
    const missingParent = path.join(tempDir, 'missing-parent');
    await expect(openSensorAuthorityStoreSnapshotReadOnlyV10({ dbPath, Database, fs, snapshotParent: missingParent }))
      .rejects.toThrow(/Snapshot parent directory must exist/);

    // Non-ENOENT stat error on parent
    const statErrFs = {
      ...fs,
      lstatSync: p => {
        if (p === missingParent) {
          const err = new Error('permission denied');
          err.code = 'EACCES';
          throw err;
        }
        return fs.lstatSync(p);
      }
    };
    await expect(openSensorAuthorityStoreSnapshotReadOnlyV10({ dbPath, Database, fs: statErrFs, snapshotParent: missingParent }))
      .rejects.toThrow('permission denied');

    // File as parent
    const fileAsParent = path.join(tempDir, 'file-parent');
    fs.writeFileSync(fileAsParent, 'data', { mode: 0o700 });
    await expect(openSensorAuthorityStoreSnapshotReadOnlyV10({ dbPath, Database, fs, snapshotParent: fileAsParent }))
      .rejects.toThrow(/Snapshot parent directory is unsafe/);

    // Insecure directory mode (0o755 instead of 0o700)
    const insecureParent = fs.mkdtempSync(path.join(tempDir, 'insecure-parent-'));
    fs.chmodSync(insecureParent, 0o755);
    await expect(openSensorAuthorityStoreSnapshotReadOnlyV10({ dbPath, Database, fs, snapshotParent: insecureParent }))
      .rejects.toThrow(/Snapshot parent permissions are not exact/);

    // Parent is a symlink or contains symlinks
    const realParent = fs.mkdtempSync(path.join(tempDir, 'real-parent-'));
    fs.chmodSync(realParent, 0o700);
    const symlinkParent = path.join(tempDir, 'symlink-parent');
    fs.symlinkSync(realParent, symlinkParent);
    await expect(openSensorAuthorityStoreSnapshotReadOnlyV10({ dbPath, Database, fs, snapshotParent: symlinkParent }))
      .rejects.toThrow(/Snapshot parent directory is unsafe/);

    // Realpath failure on snapshotParent
    const realpathFailFs = {
      ...fs,
      realpathSync: p => {
        if (p === realParent) throw new Error('realpath error');
        return fs.realpathSync(p);
      }
    };
    await expect(openSensorAuthorityStoreSnapshotReadOnlyV10({ dbPath, Database, fs: realpathFailFs, snapshotParent: realParent }))
      .rejects.toThrow(/Snapshot parent is unsafe/);

    // Snapshot parent path contains symlink components
    const realSubdir = path.join(realParent, 'sub');
    fs.mkdirSync(realSubdir, { mode: 0o700 });
    const symlinkSubdir = path.join(symlinkParent, 'sub');
    await expect(openSensorAuthorityStoreSnapshotReadOnlyV10({ dbPath, Database, fs, snapshotParent: symlinkSubdir }))
      .rejects.toThrow(/Snapshot parent path contains symbolic links/);

    // Overlap with live database directory
    await expect(openSensorAuthorityStoreSnapshotReadOnlyV10({ dbPath, Database, fs, snapshotParent: tempDir }))
      .rejects.toThrow(/Snapshot parent must not overlap sensor authority storage/);

    // Subdirectory of live database directory
    const insideLiveDir = path.join(tempDir, 'inside');
    fs.mkdirSync(insideLiveDir, { mode: 0o700 });
    await expect(openSensorAuthorityStoreSnapshotReadOnlyV10({ dbPath, Database, fs, snapshotParent: insideLiveDir }))
      .rejects.toThrow(/Snapshot parent must not overlap sensor authority storage/);

    // Symlinked parent resolving into live database directory
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'outside-test-'));
    fs.chmodSync(outsideDir, 0o700);
    const symlinkToLive = path.join(outsideDir, 'live-symlink');
    fs.symlinkSync(tempDir, symlinkToLive);
    await expect(openSensorAuthorityStoreSnapshotReadOnlyV10({ dbPath, Database, fs, snapshotParent: symlinkToLive }))
      .rejects.toThrow();
    fs.rmSync(outsideDir, { recursive: true, force: true });

    // Live directory resolved realpath overlaps with snapshotParent realpath
    const realOverlapRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'overlap-root-'));
    fs.chmodSync(realOverlapRoot, 0o700);
    const testParentDir = path.join(realOverlapRoot, 'scratch');
    fs.mkdirSync(testParentDir, { mode: 0o700 });
    const mockOverlapFs = {
      ...fs,
      realpathSync: p => {
        if (p === tempDir) return realOverlapRoot;
        return fs.realpathSync(p);
      }
    };
    await expect(openSensorAuthorityStoreSnapshotReadOnlyV10({ dbPath, Database, fs: mockOverlapFs, snapshotParent: testParentDir }))
      .rejects.toThrow(/Snapshot parent must not overlap sensor authority storage/);
    fs.rmSync(realOverlapRoot, { recursive: true, force: true });

    // Live directory realpath resolution throws (fails closed)
    const testParentDir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'test-parent-'));
    fs.chmodSync(testParentDir2, 0o700);
    const mockCatchFs = {
      ...fs,
      realpathSync: p => {
        if (p === tempDir) throw new Error('realpath error');
        if (p === testParentDir2) return testParentDir2;
        return fs.realpathSync(p);
      }
    };
    await expect(openSensorAuthorityStoreSnapshotReadOnlyV10({ dbPath, Database, fs: mockCatchFs, snapshotParent: testParentDir2 }))
      .rejects.toThrow(/Live sensor authority storage is inaccessible/);
    fs.rmSync(testParentDir2, { recursive: true, force: true });

    // Canonical spelling checks (no '.' or '..' segments, no trailing slash)
    await expect(openSensorAuthorityStoreSnapshotReadOnlyV10({ dbPath, Database, fs, snapshotParent: `${tempDir}/.` }))
      .rejects.toThrow(/Snapshot parent path spelling must be canonical/);
    await expect(openSensorAuthorityStoreSnapshotReadOnlyV10({ dbPath, Database, fs, snapshotParent: `${tempDir}/./extra` }))
      .rejects.toThrow(/Snapshot parent path spelling must be canonical/);
    await expect(openSensorAuthorityStoreSnapshotReadOnlyV10({ dbPath, Database, fs, snapshotParent: `${tempDir}/` }))
      .rejects.toThrow(/Snapshot parent path spelling must be canonical/);

    // Ownership check (parent not owned by current process)
    const currentUid = typeof process.getuid === 'function' ? process.getuid() : 1000;
    const testParentOwner = fs.mkdtempSync(path.join(os.tmpdir(), 'test-owner-'));
    fs.chmodSync(testParentOwner, 0o700);
    const mockOwnerFs = {
      ...fs,
      lstatSync: p => {
        const s = fs.lstatSync(p);
        if (p === testParentOwner) return Object.assign(Object.create(s), { uid: currentUid + 1 });
        return s;
      }
    };
    await expect(openSensorAuthorityStoreSnapshotReadOnlyV10({ dbPath, Database, fs: mockOwnerFs, snapshotParent: testParentOwner }))
      .rejects.toThrow(/Snapshot parent is not owned by current process/);

    // Ancestry safety: group or world writable ancestor
    const mockWritableFs = {
      ...fs,
      lstatSync: p => {
        const s = fs.lstatSync(p);
        if (p === path.dirname(testParentOwner)) return Object.assign(Object.create(s), { mode: 0o777 });
        return s;
      }
    };
    await expect(openSensorAuthorityStoreSnapshotReadOnlyV10({ dbPath, Database, fs: mockWritableFs, snapshotParent: testParentOwner }))
      .rejects.toThrow(/Snapshot parent ancestry is group or world writable/);

    // Ancestry safety: ancestor contains symlinks
    const mockSymlinkAncestorFs = {
      ...fs,
      lstatSync: p => {
        const s = fs.lstatSync(p);
        if (p === path.dirname(testParentOwner)) return Object.assign(Object.create(s), { isSymbolicLink: () => true });
        return s;
      }
    };
    await expect(openSensorAuthorityStoreSnapshotReadOnlyV10({ dbPath, Database, fs: mockSymlinkAncestorFs, snapshotParent: testParentOwner }))
      .rejects.toThrow(/Snapshot parent ancestry contains symbolic links/);

    // Ancestry safety: ancestor ownership untrusted
    const mockUntrustedAncestorFs = {
      ...fs,
      lstatSync: p => {
        const s = fs.lstatSync(p);
        if (p === path.dirname(testParentOwner)) return Object.assign(Object.create(s), { uid: currentUid + 10, mode: 0o700 });
        return s;
      }
    };
    await expect(openSensorAuthorityStoreSnapshotReadOnlyV10({ dbPath, Database, fs: mockUntrustedAncestorFs, snapshotParent: testParentOwner }))
      .rejects.toThrow(/Snapshot parent ancestry ownership is untrusted/);

    // Ancestry safety: ancestor stat throws
    const mockInaccessibleAncestorFs = {
      ...fs,
      lstatSync: p => {
        if (p === path.dirname(testParentOwner)) throw new Error('EACCES');
        return fs.lstatSync(p);
      }
    };
    await expect(openSensorAuthorityStoreSnapshotReadOnlyV10({ dbPath, Database, fs: mockInaccessibleAncestorFs, snapshotParent: testParentOwner }))
      .rejects.toThrow(/Snapshot parent ancestry is inaccessible/);

    // Bind alias: dev:ino match between parent and live directory
    const mockBindAliasFs = {
      ...fs,
      statSync: p => {
        const s = fs.statSync(p);
        if (p === testParentOwner) return Object.assign(Object.create(s), { dev: 999, ino: 888 });
        if (p === tempDir) return Object.assign(Object.create(s), { dev: 999, ino: 888 });
        return s;
      }
    };
    await expect(openSensorAuthorityStoreSnapshotReadOnlyV10({ dbPath, Database, fs: mockBindAliasFs, snapshotParent: testParentOwner }))
      .rejects.toThrow(/Snapshot parent overlaps protected storage/);

    // Bind alias: dev:ino match between parent and live directory ancestor
    const mockLiveAncestorBindFs = {
      ...fs,
      statSync: p => {
        const s = fs.statSync(p);
        if (p === testParentOwner) return Object.assign(Object.create(s), { dev: 999, ino: 777 });
        if (p === path.dirname(tempDir)) return Object.assign(Object.create(s), { dev: 999, ino: 777 });
        return s;
      }
    };
    await expect(openSensorAuthorityStoreSnapshotReadOnlyV10({ dbPath, Database, fs: mockLiveAncestorBindFs, snapshotParent: testParentOwner }))
      .rejects.toThrow(/Snapshot parent overlaps protected storage/);

    // Bind alias: stat failure on live storage
    const mockLiveStatFailFs = {
      ...fs,
      statSync: p => {
        if (p === tempDir) throw new Error('EACCES');
        return fs.statSync(p);
      }
    };
    await expect(openSensorAuthorityStoreSnapshotReadOnlyV10({ dbPath, Database, fs: mockLiveStatFailFs, snapshotParent: testParentOwner }))
      .rejects.toThrow(/Live sensor authority storage is inaccessible/);

    // Bind alias: stat failure on parent during bind alias check
    const mockParentStatFailFs = {
      ...fs,
      statSync: p => {
        if (p === testParentOwner) throw new Error('EACCES');
        return fs.statSync(p);
      }
    };
    await expect(openSensorAuthorityStoreSnapshotReadOnlyV10({ dbPath, Database, fs: mockParentStatFailFs, snapshotParent: testParentOwner }))
      .rejects.toThrow(/Snapshot parent is inaccessible/);

    // Bind alias: stat failure on parent ancestor during bind alias check
    const mockParentAncestorStatFs = {
      ...fs,
      statSync: p => {
        if (p === path.dirname(testParentOwner)) throw new Error('EACCES');
        return fs.statSync(p);
      }
    };
    await expect(openSensorAuthorityStoreSnapshotReadOnlyV10({ dbPath, Database, fs: mockParentAncestorStatFs, snapshotParent: testParentOwner }))
      .rejects.toThrow(/Snapshot parent is inaccessible/);

    // Bind alias: stat failure on live directory ancestor during bind alias check
    const subLiveDir = path.join(tempDir, 'sub-auth');
    fs.mkdirSync(subLiveDir, { mode: 0o700 });
    const subDbPath = path.join(subLiveDir, 'sensor-authority.db');
    fs.copyFileSync(dbPath, subDbPath);
    for (const suffix of ['-wal', '-shm']) {
      try { fs.copyFileSync(`${dbPath}${suffix}`, `${subDbPath}${suffix}`); } catch (_) {}
    }
    const mockLiveAncestorStatFailFs2 = {
      ...fs,
      statSync: p => {
        if (p === subLiveDir) return fs.statSync(subLiveDir);
        if (p === tempDir) throw new Error('EACCES');
        return fs.statSync(p);
      }
    };
    await expect(openSensorAuthorityStoreSnapshotReadOnlyV10({ dbPath: subDbPath, Database, fs: mockLiveAncestorStatFailFs2, snapshotParent: testParentOwner }))
      .rejects.toThrow(/Live sensor authority storage is inaccessible/);

    // Allocation root dev mismatch
    const mockAllocationDevFs = {
      ...fs,
      lstatSync: p => {
        const s = fs.lstatSync(p);
        if (p.includes('sensor-authority-v10-snapshot-')) return Object.assign(Object.create(s), { dev: 99999 });
        return s;
      }
    };
    await expect(openSensorAuthorityStoreSnapshotReadOnlyV10({ dbPath, Database, fs: mockAllocationDevFs, snapshotParent: testParentOwner }))
      .rejects.toThrow(/Snapshot allocation root identity is unsafe/);

    // Hardlink on snapshot file detected
    const mockHardlinkFs = {
      ...fs,
      fstatSync: fd => {
        const s = fs.fstatSync(fd);
        return Object.assign(Object.create(s), { nlink: 2 });
      }
    };
    await expect(openSensorAuthorityStoreSnapshotReadOnlyV10({ dbPath, Database, fs: mockHardlinkFs, snapshotParent: testParentOwner }))
      .rejects.toThrow(/Snapshot file has hardlinks/);

    fs.rmSync(testParentOwner, { recursive: true, force: true });

    // Valid private parent succeeds without modifying parent's permissions
    const validParent = fs.mkdtempSync(path.join(os.tmpdir(), 'valid-snap-parent-'));
    fs.chmodSync(validParent, 0o700);
    const parentStatBefore = fs.statSync(validParent);

    const snapshot = await openSensorAuthorityStoreSnapshotReadOnlyV10({ dbPath, Database, fs, snapshotParent: validParent });
    expect(snapshot.pragma('query_only', { simple: true })).toBe(1);
    validateV10(snapshot);

    // Parent mode was not modified
    expect(fs.statSync(validParent).mode).toBe(parentStatBefore.mode);

    snapshot.close();
    fs.rmSync(validParent, { recursive: true, force: true });
  }, 30000); // Real disk-backed snapshots and the complete path-safety matrix retain a bounded I/O allowance.

  test('read-only openers fail closed on wrong directory, db, wal, or shm modes without mutating source', async () => {
    createV10File(dbPath);
    fs.chmodSync(tempDir, 0o700);
    fs.chmodSync(dbPath, 0o600);
    fs.writeFileSync(`${dbPath}-wal`, '', { mode: 0o600 });
    fs.writeFileSync(`${dbPath}-shm`, '', { mode: 0o600 });

    const sourcePaths = [tempDir, dbPath, `${dbPath}-wal`, `${dbPath}-shm`];
    const chmodTargets = [];
    const trackingFs = Object.assign(Object.create(fs), {
      chmodSync: (p, mode) => {
        chmodTargets.push(p);
        return fs.chmodSync(p, mode);
      }
    });

    const snapshotSource = () => sourcePaths.map(p => ({
      path: p,
      exists: fs.existsSync(p),
      mode: fs.existsSync(p) ? (fs.statSync(p).mode & 0o777) : null,
      bytes: fs.existsSync(p) && fs.statSync(p).isFile() ? fs.readFileSync(p) : null,
      mtimeMs: fs.existsSync(p) ? fs.statSync(p).mtimeMs : null
    }));

    const cases = [
      { target: tempDir, wrongMode: 0o755, resetMode: 0o700, err: /Sensor authority permissions are not exact/ },
      { target: dbPath, wrongMode: 0o644, resetMode: 0o600, err: /Sensor authority permissions are not exact/ },
      { target: `${dbPath}-wal`, wrongMode: 0o644, resetMode: 0o600, err: /Sensor authority sidecar permissions are not exact/ },
      { target: `${dbPath}-shm`, wrongMode: 0o644, resetMode: 0o600, err: /Sensor authority sidecar permissions are not exact/ }
    ];

    for (const c of cases) {
      fs.chmodSync(c.target, c.wrongMode);
      const beforeState = snapshotSource();
      chmodTargets.length = 0;

      // openSensorAuthorityStoreReadOnlyV10 must fail closed
      expect(() => openSensorAuthorityStoreReadOnlyV10({ dbPath, Database, fs: trackingFs }))
        .toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_STORAGE_INSECURE', message: expect.stringMatching(c.err) }));

      // openSensorAuthorityStoreSnapshotReadOnlyV10 must fail closed
      await expect(openSensorAuthorityStoreSnapshotReadOnlyV10({ dbPath, Database, fs: trackingFs }))
        .rejects.toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_STORAGE_INSECURE', message: expect.stringMatching(c.err) }));

      // Source objects must remain completely unmutated
      const afterState = snapshotSource();
      expect(afterState).toEqual(beforeState);

      // No chmodSync call may target any source path
      for (const target of chmodTargets) {
        expect(sourcePaths).not.toContain(target);
      }

      fs.chmodSync(c.target, c.resetMode);
    }

    const sidecarSnap = await openSensorAuthorityStoreSnapshotReadOnlyV10({ dbPath, Database, fs });
    sidecarSnap.close();

    fs.rmSync(`${dbPath}-wal`, { force: true });
    fs.rmSync(`${dbPath}-shm`, { force: true });
  }, 30000);

  test('read-only openers never chmod source paths on successful open', async () => {
    const cleanDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sensor-store-v10-succ-'));
    fs.chmodSync(cleanDir, 0o700);
    const cleanDb = path.join(cleanDir, 'sensor-authority.db');
    createV10File(cleanDb);
    fs.chmodSync(cleanDb, 0o600);

    const sourcePaths = [cleanDir, cleanDb];
    const chmodTargets = [];
    const trackingFs = Object.assign(Object.create(fs), {
      chmodSync: (p, mode) => {
        chmodTargets.push(p);
        return fs.chmodSync(p, mode);
      }
    });

    const beforeState = sourcePaths.map(p => ({
      path: p,
      mode: fs.statSync(p).mode & 0o777,
      bytes: fs.statSync(p).isFile() ? fs.readFileSync(p) : null,
      mtimeMs: fs.statSync(p).mtimeMs
    }));

    const readOnly = openSensorAuthorityStoreReadOnlyV10({ dbPath: cleanDb, Database, fs: trackingFs });
    expect(readOnly.pragma('query_only', { simple: true })).toBe(1);
    readOnly.close();

    const snapshot = await openSensorAuthorityStoreSnapshotReadOnlyV10({ dbPath: cleanDb, Database, fs: trackingFs });
    expect(snapshot.pragma('query_only', { simple: true })).toBe(1);
    snapshot.close();

    const afterState = sourcePaths.map(p => ({
      path: p,
      mode: fs.statSync(p).mode & 0o777,
      bytes: fs.statSync(p).isFile() ? fs.readFileSync(p) : null,
      mtimeMs: fs.statSync(p).mtimeMs
    }));
    expect(afterState).toEqual(beforeState);

    for (const target of chmodTargets) {
      expect(sourcePaths).not.toContain(target);
    }

    fs.rmSync(cleanDir, { recursive: true, force: true });
  });

  test('request opener enforces exact permissions, fingerprint, and quick_check', () => {
    createV10File(dbPath);
    fs.chmodSync(dbPath, 0o600);

    // Incorrect directory mode
    fs.chmodSync(tempDir, 0o755);
    expect(() => openSensorAuthorityRequestV10({ dbPath, Database, fs })).toThrow(/Sensor authority permissions are not exact/);
    fs.chmodSync(tempDir, 0o700);

    // Incorrect db mode
    fs.chmodSync(dbPath, 0o644);
    expect(() => openSensorAuthorityRequestV10({ dbPath, Database, fs })).toThrow(/Sensor authority permissions are not exact/);
    fs.chmodSync(dbPath, 0o600);

    // Sidecar with incorrect mode
    fs.writeFileSync(`${dbPath}-wal`, '', { mode: 0o644 });
    expect(() => openSensorAuthorityRequestV10({ dbPath, Database, fs })).toThrow(/Sensor authority sidecar permissions are not exact/);
    fs.rmSync(`${dbPath}-wal`);

    // Sidecar with correct mode
    fs.writeFileSync(`${dbPath}-wal`, '', { mode: 0o600 });
    const validReq = openSensorAuthorityRequestV10({ dbPath, Database, fs });
    expect(validReq).toBeDefined();
    validReq.close();
    fs.rmSync(`${dbPath}-wal`);

    // Schema fingerprint mismatch
    const corruptDb = new Database(dbPath);
    corruptDb.exec('CREATE TABLE extra_table(x INT)');
    corruptDb.close();
    expect(() => openSensorAuthorityRequestV10({ dbPath, Database, fs })).toThrow(/Sensor authority V10 fingerprint is invalid/);

    // Integrity check failure
    const fixDb = new Database(dbPath);
    fixDb.exec('DROP TABLE extra_table');
    fixDb.close();

    function BadQuickCheckDatabase(...args) {
      const db = new Database(...args);
      const origPragma = db.pragma.bind(db);
      db.pragma = (stmt, opts) => {
        if (stmt === 'quick_check') return 'corrupt';
        return origPragma(stmt, opts);
      };
      return db;
    }
    expect(() => openSensorAuthorityRequestV10({ dbPath, Database: BadQuickCheckDatabase, fs })).toThrow(/Sensor authority integrity check failed/);
  });

  test('error handling and driver cleanup across injected failures', () => {
    createV10File(dbPath);
    fs.chmodSync(dbPath, 0o600);

    const eacces = () => {
      const err = new Error('permission denied');
      err.code = 'EACCES';
      return err;
    };

    // Non-ENOENT lstat error on db file in existingFile
    const lstatFailFs = { ...fs, lstatSync: p => { if (p === dbPath) throw eacces(); return fs.lstatSync(p); } };
    expect(() => openSensorAuthorityStoreV10({ dbPath, Database, fs: lstatFailFs })).toThrow('permission denied');

    // Non-ENOENT sidecar stat error in inspectPath
    const sidecarStatFailFs = { ...fs, lstatSync: p => { if (p.endsWith('-wal')) throw eacces(); return fs.lstatSync(p); } };
    expect(() => openSensorAuthorityStoreV10({ dbPath, Database, fs: sidecarStatFailFs })).toThrow('permission denied');

    // Non-ENOENT sidecar chmod error in openSensorAuthorityStoreV10
    const chmodFailFs = { ...fs, chmodSync: (p, mode) => { if (p === `${dbPath}-wal`) throw eacces(); return fs.chmodSync(p, mode); } };
    expect(() => openSensorAuthorityStoreV10({ dbPath, Database, fs: chmodFailFs })).toThrow('permission denied');

    // ENOENT sidecar chmod error in openSensorAuthorityStoreV10 is safely ignored
    const chmodEnoentFs = {
      ...fs,
      chmodSync: (p, mode) => {
        if (p.endsWith('-wal') || p.endsWith('-shm')) {
          const err = new Error('not found');
          err.code = 'ENOENT';
          throw err;
        }
        return fs.chmodSync(p, mode);
      }
    };
    openSensorAuthorityStoreV10({ dbPath, Database, fs: chmodEnoentFs }).close();

    // exactMode permission mismatch
    const badModeFs = {
      ...fs,
      lstatSync: p => {
        const real = fs.lstatSync(p);
        if (p === dbPath) return { ...real, isSymbolicLink: () => false, isFile: () => true, mode: 0o100777 };
        return real;
      }
    };
    expect(() => openSensorAuthorityStoreV10({ dbPath, Database, fs: badModeFs })).toThrow(/permissions are not exact/);

    // Database constructor failure in openSensorAuthorityStoreV10 closes db if created
    function ThrowingDatabase() {
      throw new Error('database constructor failure');
    }
    expect(() => openSensorAuthorityStoreV10({ dbPath, Database: ThrowingDatabase, fs })).toThrow('database constructor failure');

    // Read-only opener copyFileSync failure
    const copyFailFs = { ...fs, copyFileSync: (src, dst, ...rest) => { if (src === dbPath) throw eacces(); return fs.copyFileSync(src, dst, ...rest); } };
    expect(() => openSensorAuthorityStoreReadOnlyV10({ dbPath, Database, fs: copyFailFs })).toThrow('permission denied');

    // Read-only opener sidecar copy failure
    fs.writeFileSync(`${dbPath}-wal`, 'wal-content', { mode: 0o600 });
    const copySidecarFailFs = { ...fs, copyFileSync: (src, dst, ...rest) => { if (src.endsWith('-wal')) throw eacces(); return fs.copyFileSync(src, dst, ...rest); } };
    expect(() => openSensorAuthorityStoreReadOnlyV10({ dbPath, Database, fs: copySidecarFailFs })).toThrow('permission denied');
    fs.rmSync(`${dbPath}-wal`);

    // Read-only opener serialize failure (closes copied DB)
    function FailSerializeDatabase(...args) {
      const db = new Database(...args);
      if (!db.readonly) {
        db.serialize = () => { throw new Error('serialize failed'); };
      }
      return db;
    }
    expect(() => openSensorAuthorityStoreReadOnlyV10({ dbPath, Database: FailSerializeDatabase, fs })).toThrow('serialize failed');

    // Read-only opener second db constructor failure
    let count = 0;
    function FailSecondDatabase(...args) {
      count += 1;
      if (count === 2) throw new Error('second db open failure');
      return new Database(...args);
    }
    expect(() => openSensorAuthorityStoreReadOnlyV10({ dbPath, Database: FailSecondDatabase, fs })).toThrow('second db open failure');

    // Request opener request sidecar lstat non-ENOENT error
    const reqSidecarFailFs = { ...fs, lstatSync: p => { if (p.endsWith('-wal')) throw eacces(); return fs.lstatSync(p); } };
    expect(() => openSensorAuthorityRequestV10({ dbPath, Database, fs: reqSidecarFailFs })).toThrow('permission denied');

    // Request opener constructor throw
    expect(() => openSensorAuthorityRequestV10({ dbPath, Database: ThrowingDatabase, fs })).toThrow('database constructor failure');

    // Request opener foreign_key_check failure
    function BadFkDatabase(...args) {
      const db = new Database(...args);
      const origPragma = db.pragma.bind(db);
      db.pragma = (stmt, opts) => {
        if (stmt === 'foreign_key_check') return [{ table: 'sensor_logical_series', rowid: 1, parent: 'x', fkid: 0 }];
        return origPragma(stmt, opts);
      };
      return db;
    }
    expect(() => openSensorAuthorityRequestV10({ dbPath, Database: BadFkDatabase, fs })).toThrow(/Sensor authority integrity check failed/);
  });

  test('snapshot read-only opener detects hardlinks on source database and sidecars', async () => {
    createV10File(dbPath);
    fs.chmodSync(tempDir, 0o700);
    fs.chmodSync(dbPath, 0o600);
    fs.writeFileSync(`${dbPath}-wal`, '', { mode: 0o600 });
    const snapParent = fs.mkdtempSync(path.join(os.tmpdir(), 'snap-hl-'));
    fs.chmodSync(snapParent, 0o700);

    // Hardlink on source dbPath
    const mockDbHlFs = {
      ...fs,
      lstatSync: p => {
        const s = fs.lstatSync(p);
        if (p === dbPath) return Object.assign(Object.create(s), { nlink: 2 });
        return s;
      }
    };
    await expect(openSensorAuthorityStoreSnapshotReadOnlyV10({ dbPath, Database, fs: mockDbHlFs, snapshotParent: snapParent }))
      .rejects.toThrow(/Source authority database has hardlinks/);

    // Hardlink on sidecar
    const mockSidecarHlFs = {
      ...fs,
      lstatSync: p => {
        const s = fs.lstatSync(p);
        if (p === `${dbPath}-wal`) return Object.assign(Object.create(s), { nlink: 2 });
        return s;
      }
    };
    await expect(openSensorAuthorityStoreSnapshotReadOnlyV10({ dbPath, Database, fs: mockSidecarHlFs, snapshotParent: snapParent }))
      .rejects.toThrow(/Sensor authority sidecar has hardlinks/);

    fs.rmSync(snapParent, { recursive: true, force: true });
    fs.rmSync(`${dbPath}-wal`);
  });

  test('snapshot allocation re-checks parent identity and attaches cleanup error if close throws', async () => {
    createV10File(dbPath);
    fs.chmodSync(tempDir, 0o700);
    fs.chmodSync(dbPath, 0o600);
    const snapParent = fs.mkdtempSync(path.join(os.tmpdir(), 'snap-recheck-'));
    fs.chmodSync(snapParent, 0o700);

    // Parent stat re-check throws
    let parentLstatCount = 0;
    const mockParentLstatThrowFs = {
      ...fs,
      lstatSync: p => {
        const s = fs.lstatSync(p);
        if (p === snapParent) {
          parentLstatCount += 1;
          if (parentLstatCount > 1) throw new Error('parent inaccessible during recheck');
        }
        return s;
      }
    };
    await expect(openSensorAuthorityStoreSnapshotReadOnlyV10({ dbPath, Database, fs: mockParentLstatThrowFs, snapshotParent: snapParent }))
      .rejects.toThrow(/Snapshot parent identity changed during allocation/);

    // Parent dev/ino changed on re-check
    let parentDevCount = 0;
    const mockParentDevChangeFs = {
      ...fs,
      lstatSync: p => {
        const s = fs.lstatSync(p);
        if (p === snapParent) {
          parentDevCount += 1;
          if (parentDevCount > 1) return Object.assign(Object.create(s), { dev: s.dev + 9999 });
        }
        return s;
      }
    };
    await expect(openSensorAuthorityStoreSnapshotReadOnlyV10({ dbPath, Database, fs: mockParentDevChangeFs, snapshotParent: snapParent }))
      .rejects.toThrow(/Snapshot parent identity changed during allocation/);

    // Backup error and close cleanup error chains cleanupCause
    class FailingBackupAndCloseDatabase extends Database {
      backup() {
        return Promise.reject(new Error('backup failed'));
      }
      close() {
        throw new Error('source db close cleanup failed');
      }
    }
    let caught;
    try {
      await openSensorAuthorityStoreSnapshotReadOnlyV10({ dbPath, Database: FailingBackupAndCloseDatabase, fs, snapshotParent: snapParent });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeDefined();
    expect(caught.message).toBe('backup failed');
    expect(caught.cleanupCause).toBeDefined();
    expect(caught.cleanupCause.message).toBe('source db close cleanup failed');

    fs.rmSync(snapParent, { recursive: true, force: true });
  });

  test('sensor snapshot paths helper covers root normalization, mediaDir, overlap, and safe removal edge cases', () => {
    const {
      normalizeProtectedRoots,
      checkProtectedRootOverlap,
      safeRemoveAllocatedDir
    } = require('../lib/sensor-snapshot-paths');

    // normalizeProtectedRoots with array input and mediaDir in object input
    const arrayRoots = normalizeProtectedRoots([{ name: 'custom', path: '/var/custom', required: false }, null]);
    expect(arrayRoots).toHaveLength(1);
    expect(arrayRoots[0].path).toBe('/var/custom');

    const mediaObjRoots = normalizeProtectedRoots({ mediaDir: '/var/media' });
    expect(mediaObjRoots).toHaveLength(1);
    expect(mediaObjRoots[0].name).toBe('mediaDir');

    expect(normalizeProtectedRoots(null)).toEqual([]);
    expect(normalizeProtectedRoots('not-an-object')).toEqual([]);
    expect(normalizeProtectedRoots()).toEqual([]);

    // Realpath overlap on non-live authority root
    const testNotesRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'paths-notes-root-'));
    fs.chmodSync(testNotesRoot, 0o700);
    const testNotesSub = path.join(testNotesRoot, 'notes-sub');
    fs.mkdirSync(testNotesSub, { mode: 0o700 });
    const testParent = fs.mkdtempSync(path.join(os.tmpdir(), 'paths-parent-'));
    fs.chmodSync(testParent, 0o700);

    const mockOverlapNotesFs = {
      ...fs,
      realpathSync: p => {
        if (p === testNotesSub) return '/same/virtual/path';
        if (p === testParent) return '/same/virtual/path';
        return fs.realpathSync(p);
      }
    };
    expect(() => checkProtectedRootOverlap(
      testParent,
      '/same/virtual/path',
      fs.statSync(testParent),
      { notesDir: testNotesSub },
      mockOverlapNotesFs
    )).toThrow(/Snapshot parent overlaps protected storage/);

    // Root ancestor stat throws for non-live authority root
    const mockNotesAncestorStatFailFs = {
      ...fs,
      statSync: p => {
        if (p === testNotesRoot) throw new Error('notes ancestor stat failure');
        return fs.statSync(p);
      }
    };
    expect(() => checkProtectedRootOverlap(
      testParent,
      testParent,
      fs.statSync(testParent),
      { notesDir: testNotesSub },
      mockNotesAncestorStatFailFs
    )).toThrow(/Protected storage verification failed/);

    // safeRemoveAllocatedDir edge cases
    const allocDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alloc-dir-'));
    fs.chmodSync(allocDir, 0o700);
    const allocStat = fs.lstatSync(allocDir);

    // non-ENOENT error on lstat throws
    const mockLstatThrowFs = {
      ...fs,
      lstatSync: () => { const err = new Error('EACCES'); err.code = 'EACCES'; throw err; }
    };
    expect(() => safeRemoveAllocatedDir(allocDir, allocStat, mockLstatThrowFs)).toThrow('EACCES');

    // file instead of directory
    const mockFileFs = {
      ...fs,
      lstatSync: () => ({ isSymbolicLink: () => false, isDirectory: () => false, dev: allocStat.dev, ino: allocStat.ino, uid: allocStat.uid })
    };
    expect(() => safeRemoveAllocatedDir(allocDir, allocStat, mockFileFs)).toThrow(/Snapshot allocation root identity is unsafe/);

    // dev mismatch
    const mockDevMismatchFs = {
      ...fs,
      lstatSync: () => ({ isSymbolicLink: () => false, isDirectory: () => true, dev: allocStat.dev + 1, ino: allocStat.ino, uid: allocStat.uid })
    };
    expect(() => safeRemoveAllocatedDir(allocDir, allocStat, mockDevMismatchFs)).toThrow(/Snapshot allocation root identity is unsafe/);

    // uid mismatch
    const mockUidMismatchFs = {
      ...fs,
      lstatSync: () => ({ isSymbolicLink: () => false, isDirectory: () => true, dev: allocStat.dev, ino: allocStat.ino, uid: allocStat.uid + 10 })
    };
    expect(() => safeRemoveAllocatedDir(allocDir, allocStat, mockUidMismatchFs)).toThrow(/Snapshot allocation root identity is unsafe/);

    // Successful safe remove
    safeRemoveAllocatedDir(allocDir, allocStat, fs);
    expect(fs.existsSync(allocDir)).toBe(false);

    // safeRemoveAllocatedDir returns cleanly when directory does not exist (ENOENT)
    expect(safeRemoveAllocatedDir(path.join(testNotesRoot, 'nonexistent-sub'), allocStat, fs)).toBeUndefined();

    fs.rmSync(testNotesRoot, { recursive: true, force: true });
    fs.rmSync(testParent, { recursive: true, force: true });
  });

  test('snapshot cleanup failure captures cleanupCause and keeps first error', async () => {
    createV10File(dbPath);
    fs.chmodSync(tempDir, 0o700);
    fs.chmodSync(dbPath, 0o600);
    const snapParent = fs.mkdtempSync(path.join(os.tmpdir(), 'snap-errs-'));
    fs.chmodSync(snapParent, 0o700);

    const mockRmFailFs = {
      ...fs,
      rmSync: (p, opts) => {
        if (typeof p === 'string' && p.includes('sensor-authority-v10-snapshot-')) throw new Error('rm failed');
        return fs.rmSync(p, opts);
      }
    };

    // 1. safeRemoveAllocatedDir throw sets cleanupCause
    class FailingBackupDb extends Database {
      backup() { return Promise.reject(new Error('backup failed')); }
    }
    await expect(openSensorAuthorityStoreSnapshotReadOnlyV10({ dbPath, Database: FailingBackupDb, fs: mockRmFailFs, snapshotParent: snapParent }))
      .rejects.toMatchObject({ message: 'backup failed', cleanupCause: { message: 'rm failed' } });

    // 2. Both close and remove failure keeps first (close) error
    class FailingBackupAndCloseDb extends Database {
      backup() { return Promise.reject(new Error('backup failed')); }
      close() { throw new Error('close failed'); }
    }
    await expect(openSensorAuthorityStoreSnapshotReadOnlyV10({ dbPath, Database: FailingBackupAndCloseDb, fs: mockRmFailFs, snapshotParent: snapParent }))
      .rejects.toMatchObject({ message: 'backup failed', cleanupCause: { message: 'close failed' } });

    // 3. copiedDb close failure sets cleanupCause
    class CloseFailingCopyDatabase extends Database {
      constructor(...args) {
        super(...args);
        if (args[0] && args[0].includes('sensor-authority-v10-snapshot-') && !args[1]?.readonly) {
          this.pragma('user_version = 9');
          this.close = () => { throw new Error('copied db close simulated failure'); };
        }
      }
    }
    await expect(openSensorAuthorityStoreSnapshotReadOnlyV10({ dbPath, Database: CloseFailingCopyDatabase, fs, snapshotParent: snapParent }))
      .rejects.toMatchObject({ cleanupCause: { message: 'copied db close simulated failure' } });

    fs.rmSync(snapParent, { recursive: true, force: true });
  });
});
