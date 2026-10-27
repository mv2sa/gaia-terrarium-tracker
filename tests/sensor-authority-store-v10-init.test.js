'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const { V7_SCHEMA } = require('../lib/sensor-authority-schema');
const { migrateV7ToV8 } = require('../lib/sensor-authority-schema-v8');
const { migrateV8ToV9 } = require('../lib/sensor-authority-schema-v9');
const {
  validateV10,
  schemaFingerprint,
  expectedV10Fingerprint
} = require('../lib/sensor-authority-schema-v10');
const {
  initSensorAuthorityStoreV10,
  ensureV10Schema,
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

describe('sensor-authority-store-v10-init: direct V10 initialization', () => {
  let tempDir;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sensor-store-v10-init-'));
  });

  afterEach(() => {
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test('initSensorAuthorityStoreV10 initializes fresh empty database directly to V10 with exact modes and pragmas', () => {
    const freshDbPath = path.join(tempDir, 'fresh-v10.db');
    expect(fs.existsSync(freshDbPath)).toBe(false);

    const db = initSensorAuthorityStoreV10({ dbPath: freshDbPath, Database, fs });
    expect(db.pragma('user_version', { simple: true })).toBe(10);
    expect(db.pragma('journal_mode', { simple: true })).toBe('wal');
    expect(db.pragma('synchronous', { simple: true })).toBe(2);
    expect(JSON.stringify(schemaFingerprint(db))).toBe(JSON.stringify(expectedV10Fingerprint()));
    validateV10(db);
    db.close();

    expect(fs.existsSync(freshDbPath)).toBe(true);
    expect(fs.statSync(freshDbPath).mode & 0o777).toBe(0o600);
    expect(fs.statSync(tempDir).mode & 0o777).toBe(0o700);

    // Subsequent open with openSensorAuthorityRequestV10 succeeds
    const req = openSensorAuthorityRequestV10({ dbPath: freshDbPath, Database, fs });
    expect(req.pragma('user_version', { simple: true })).toBe(10);
    req.close();
  });

  test('ensureV10Schema accepts valid V10 database and initializes empty database', () => {
    // 1. Empty database initializes cleanly
    const memEmpty = new Database(':memory:');
    const initialized = ensureV10Schema(memEmpty);
    expect(initialized.pragma('user_version', { simple: true })).toBe(10);
    validateV10(initialized);

    // 2. Existing valid V10 passes
    expect(ensureV10Schema(initialized)).toBe(initialized);
    memEmpty.close();

    // 3. Invalid handle throws
    expect(() => ensureV10Schema(null)).toThrow(/Valid database handle required/);
  });

  test('ensureV10Schema fails closed on non-V10 database and non-empty database with user_version 0', () => {
    // Non-empty database with user_version 0
    const dirtyDb = new Database(':memory:');
    dirtyDb.exec('CREATE TABLE dirty(x INT)');
    expect(() => ensureV10Schema(dirtyDb)).toThrow(/Sensor authority schema is not V10/);
    dirtyDb.close();

    // V9 database fails closed
    const v9Path = path.join(tempDir, 'v9-reject.db');
    createV9File(v9Path);
    const db = new Database(v9Path);
    expect(() => ensureV10Schema(db)).toThrow(/Sensor authority schema is not V10/);
    db.close();
  });

  test('initSensorAuthorityStoreV10 fails closed on missing dependencies or non-absolute path', () => {
    expect(() => initSensorAuthorityStoreV10({})).toThrow(/V10 store dependencies are required/);
    expect(() => initSensorAuthorityStoreV10({ dbPath: 'relative.db', Database, fs })).toThrow(/path must be absolute/);
  });

  test('initSensorAuthorityStoreV10 creates directory when missing and cleans up db on error', () => {
    // 1. Directory missing: creates directory with 0700
    const missingDir = path.join(tempDir, 'missing-sub', 'auth.db');
    expect(fs.existsSync(path.dirname(missingDir))).toBe(false);
    const db = initSensorAuthorityStoreV10({ dbPath: missingDir, Database, fs });
    expect(fs.existsSync(path.dirname(missingDir))).toBe(true);
    db.close();

    // 2. Database fails during init: closes db and rethrows
    function ThrowingInitDatabase(...args) {
      const d = new Database(...args);
      d.exec('CREATE TABLE dirty_obj(a INT)'); // makes it non-empty so ensureV10Schema fails
      return d;
    }
    expect(() => initSensorAuthorityStoreV10({
      dbPath: path.join(tempDir, 'fail-sub.db'),
      Database: ThrowingInitDatabase,
      fs
    })).toThrow();

    // 3. Database constructor failure before db is created
    function CtorFailDatabase() { throw new Error('fail ctor'); }
    expect(() => initSensorAuthorityStoreV10({
      dbPath: path.join(tempDir, 'fail-ctor.db'),
      Database: CtorFailDatabase,
      fs
    })).toThrow('fail ctor');
  });

  test('existing V10 initialization is idempotent without chmod', () => {
    const dbPath = path.join(tempDir, 'authority.db');
    initSensorAuthorityStoreV10({ dbPath, Database, fs }).close();
    const chmodSync = jest.fn(() => { throw new Error('unexpected chmod'); });
    const db = initSensorAuthorityStoreV10({ dbPath, Database, fs: { ...fs, chmodSync } });
    validateV10(db); db.close();
    expect(chmodSync).not.toHaveBeenCalled();
  });

  test.each(['caller', 'root', 'root-sticky'])('allocates private nested storage below trusted %s ancestor without adopting its permissions', owner => {
    const parent = path.join(tempDir, 'trusted-parent');
    fs.mkdirSync(parent, { mode: 0o755 });
    if (owner === 'root-sticky') fs.chmodSync(parent, 0o1777);
    const marker = path.join(parent, 'keep');
    fs.writeFileSync(marker, 'existing ancestor data\n', { mode: 0o640 });
    const before = { parent: fs.statSync(parent), marker: fs.statSync(marker), bytes: fs.readFileSync(marker) };
    const chmodSync = jest.fn(() => { throw new Error('unexpected chmod'); });
    // Synthetic ownership exercises root-owned ancestors without requiring privilege to allocate there.
    const fsImpl = { ...fs, chmodSync, lstatSync(file) {
      const stat = fs.lstatSync(file);
      return owner.startsWith('root') && file === parent ? Object.assign(Object.create(stat), { uid: 0 }) : stat;
    } };
    const dbPath = path.join(parent, 'nested', 'authority', 'sensor-authority.db');
    const db = initSensorAuthorityStoreV10({ dbPath, Database, fs: fsImpl });
    validateV10(db); db.close();
    expect(fs.statSync(path.join(parent, 'nested')).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.dirname(dbPath)).mode & 0o777).toBe(0o700);
    expect(fs.statSync(dbPath).mode & 0o777).toBe(0o600);
    expect(fs.statSync(parent).mode).toBe(before.parent.mode);
    expect(fs.statSync(parent).ino).toBe(before.parent.ino);
    expect(fs.statSync(marker).mode).toBe(before.marker.mode);
    expect(fs.readFileSync(marker)).toEqual(before.bytes);
    expect(chmodSync).not.toHaveBeenCalled();
  });

  test.each(['writable', 'foreign', 'foreign-sticky', 'not-directory'])('rejects %s allocation ancestor before creating children or chmod', kind => {
    const parent = path.join(tempDir, 'unsafe-parent');
    fs.mkdirSync(parent, { mode: kind === 'writable' ? 0o775 : 0o755 });
    fs.chmodSync(parent, kind === 'writable' ? 0o775 : 0o755);
    if (kind === 'foreign-sticky') fs.chmodSync(parent, 0o1777);
    const before = fs.statSync(parent);
    const chmodSync = jest.fn(() => { throw new Error('unexpected chmod'); });
    const fsImpl = { ...fs, chmodSync, lstatSync(file) {
      const stat = fs.lstatSync(file);
      if (file !== parent) return stat;
      if (kind.startsWith('foreign')) return Object.assign(Object.create(stat), { uid: process.getuid() + 12345 });
      if (kind === 'not-directory') return Object.assign(Object.create(stat), { isDirectory: () => false });
      return stat;
    } };
    expect(() => initSensorAuthorityStoreV10({ dbPath: path.join(parent, 'nested', 'authority.db'), Database, fs: fsImpl })).toThrow(
      expect.objectContaining({ code: 'SENSOR_AUTHORITY_STORAGE_INSECURE' }));
    expect(fs.readdirSync(parent)).toEqual([]);
    expect(fs.statSync(parent).mode).toBe(before.mode);
    expect(chmodSync).not.toHaveBeenCalled();
  });

  describe.each(['initializer', 'group'])('%s rejects unsafe storage without mutation', entry => {
    function invoke(dbPath, fsImpl = fs) {
      if (entry === 'initializer') return initSensorAuthorityStoreV10({ dbPath, Database, fs: fsImpl }).close();
      require('../lib/server-wiring/sensor-authority-group').createSensorAuthorityGroup({
        env: { SENSOR_AUTHORITY_ENABLED: '1', SENSOR_AUTHORITY_DIR: path.dirname(dbPath) },
        notesDir: path.join(tempDir, 'notes'), authDir: path.join(tempDir, 'notes', 'auth'), fs: fsImpl, Database
      });
    }
    test.each(['dangling', 'parent', 'ancestor', 'db-hardlink', 'wal-hardlink', 'shm-hardlink', 'wal-symlink', 'v9-parent-mode'])('%s preserves external bytes and modes', kind => {
      const authority = path.join(tempDir, 'authority'), external = path.join(tempDir, 'external');
      fs.mkdirSync(authority, { mode: 0o700 }); fs.mkdirSync(external, { mode: 0o700 });
      const dbPath = path.join(authority, 'sensor-authority.db');
      const target = path.join(external, 'target');
      if (kind === 'dangling') fs.symlinkSync(target, dbPath);
      else if (kind === 'parent' || kind === 'ancestor') {
        fs.rmdirSync(authority); fs.symlinkSync(external, authority);
        if (kind === 'ancestor') fs.mkdirSync(path.join(external, 'nested'), { mode: 0o700 });
      } else {
        fs.writeFileSync(target, 'external bytes', { mode: 0o600 });
        if (kind === 'db-hardlink') fs.linkSync(target, dbPath);
        else if (kind === 'v9-parent-mode') { createV9File(dbPath); fs.chmodSync(dbPath, 0o600); fs.chmodSync(authority, 0o755); }
        else if (kind === 'wal-symlink') fs.symlinkSync(target, `${dbPath}-wal`);
        else {
          initSensorAuthorityStoreV10({ dbPath, Database, fs }).close();
          fs.linkSync(target, `${dbPath}-${kind === 'wal-hardlink' ? 'wal' : 'shm'}`);
        }
      }
      const snapshot = root => fs.readdirSync(root).sort().map(name => {
        const file = path.join(root, name), stat = fs.lstatSync(file);
        return [name, stat.mode, stat.ino, stat.isSymbolicLink() ? fs.readlinkSync(file) : stat.isDirectory() ? snapshot(file) : fs.readFileSync(file)];
      });
      const before = snapshot(tempDir);
      const chmodSync = jest.fn(() => { throw new Error('must not chmod'); });
      expect(() => invoke(kind === 'ancestor' ? path.join(authority, 'nested', 'sensor-authority.db') : dbPath, { ...fs, chmodSync })).toThrow();
      expect(chmodSync).not.toHaveBeenCalled();
      expect(snapshot(tempDir)).toEqual(before);
      if (kind === 'dangling') expect(fs.existsSync(target)).toBe(false);
    });
    test('exclusive allocation loses a race without adopting or removing the competing file', () => {
      const authority = path.join(tempDir, 'authority');
      fs.mkdirSync(authority, { mode: 0o700 });
      const dbPath = path.join(authority, 'sensor-authority.db');
      const racingFs = { ...fs, openSync(file, flags, mode) {
        fs.writeFileSync(file, 'competing allocation', { mode: 0o600 });
        return fs.openSync(file, flags, mode);
      } };
      expect(() => invoke(dbPath, racingFs)).toThrow(expect.objectContaining({ code: 'EEXIST' }));
      expect(fs.readFileSync(dbPath, 'utf8')).toBe('competing allocation');
    });
  });

  test('exclusive allocation conflict preserves the competing file', () => {
    const dbPath = path.join(tempDir, 'race.db');
    const racingFs = { ...fs, openSync(file, flags, mode) {
      fs.writeFileSync(file, 'competitor', { mode: 0o600 });
      return fs.openSync(file, flags, mode);
    } };
    expect(() => initSensorAuthorityStoreV10({ dbPath, Database, fs: racingFs })).toThrow(expect.objectContaining({ code: 'EEXIST' }));
    expect(fs.readFileSync(dbPath, 'utf8')).toBe('competitor');
  });

  test('refuses noncanonical spelling and inaccessible paths before allocation', () => {
    const dbPath = path.join(tempDir, 'authority.db');
    expect(() => initSensorAuthorityStoreV10({ dbPath: `${tempDir}/nested/../authority.db`, Database, fs })).toThrow();
    const denied = Object.assign(new Error('denied'), { code: 'EACCES' });
    expect(() => initSensorAuthorityStoreV10({ dbPath, Database, fs: { ...fs, lstatSync() { throw denied; } } })).toThrow(denied);
    expect(fs.existsSync(dbPath)).toBe(false);
  });

  test('rolls back only owned directory and file allocations on constructor failure', () => {
    const directory = path.join(tempDir, 'new'), dbPath = path.join(directory, 'authority.db');
    function BrokenDatabase() { throw new Error('constructor failed'); }
    expect(() => initSensorAuthorityStoreV10({ dbPath, Database: BrokenDatabase, fs })).toThrow('constructor failed');
    expect(fs.existsSync(directory)).toBe(false);
  });

  test('identity replacement blocks initialization and cleanup never removes the replacement', () => {
    const dbPath = path.join(tempDir, 'authority.db');
    let allocatedStat;
    const swapped = { ...fs,
      fstatSync(fd) { allocatedStat = fs.fstatSync(fd); return Object.assign(Object.create(allocatedStat), { ino: allocatedStat.ino + 1 }); }
    };
    let error;
    try { initSensorAuthorityStoreV10({ dbPath, Database, fs: swapped }); } catch (caught) { error = caught; }
    expect(error).toMatchObject({ code: 'SENSOR_AUTHORITY_STORAGE_INSECURE', cleanupCause: { code: 'SENSOR_AUTHORITY_STORAGE_INSECURE' } });
    expect(fs.statSync(dbPath).ino).toBe(allocatedStat.ino);
  });

  test.each(['uid', 'mode', 'nlink', 'type'])('refuses untrusted existing file %s without opening or chmod', field => {
    const dbPath = path.join(tempDir, 'authority.db');
    fs.writeFileSync(dbPath, 'untouched', { mode: 0o600 });
    const DatabaseSpy = jest.fn();
    const unsafe = { ...fs, lstatSync(file) {
      const stat = fs.lstatSync(file);
      if (file !== dbPath) return stat;
      return Object.assign(Object.create(stat), field === 'uid' ? { uid: stat.uid + 1 } : field === 'mode' ? { mode: 0o644 } : field === 'nlink' ? { nlink: 2 } : { isFile: () => false });
    } };
    expect(() => initSensorAuthorityStoreV10({ dbPath, Database: DatabaseSpy, fs: unsafe })).toThrow();
    expect(DatabaseSpy).not.toHaveBeenCalled();
    expect(fs.readFileSync(dbPath, 'utf8')).toBe('untouched');
  });
});
