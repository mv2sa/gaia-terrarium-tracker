'use strict';
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const { withMigrationCase } = require('./helpers/migration-case');
const {
  OFFLINE_CONFIRMATION_PHRASE,
  canonicalJson,
  parseArgs,
  assertSafePathChain,
  inspectDatabasePath,
  inspectBackupPath,
  loadVerifiedBackup,
  computeTableEvidence,
  computeRowRoot,
  computePreflightEvidence,
  deriveExpectedV9SeedManifest,
  readV9SeedManifest,
  computePostflightEvidence,
  sha256StreamFd,
  fsyncDirectory,
  createBackup,
  verifyPermissions,
  verifyForward,
  migrateSensorAuthorityV9,
  migrate
} = require('../scripts/sensor-authority-migration-v9-lib');
const { V7_SCHEMA } = require('../lib/sensor-authority-schema');
const { migrateV7ToV8, validateV8 } = require('../lib/sensor-authority-schema-v8');
const { validateV9, isV9, schemaFingerprint, expectedV9Fingerprint } = require('../lib/sensor-authority-schema-v9');
function hash(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}
function createV8Fixture(overrides = {}) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v9-migration-test-'));
  fs.chmodSync(tempDir, 0o700);
  const dbPath = path.join(tempDir, 'sensor-authority.db');
  const db = new Database(dbPath);
  db.exec(V7_SCHEMA);
  db.pragma('user_version = 7');
  db.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)').run('producer-1', 'node-1', 'terra-1', 'temp', 100);
  db.prepare('INSERT INTO sensor_node_credentials VALUES (?,?,?,?,?)').run('cred-1', 'node-1', 'active', 100, null);
  const cfg = Buffer.from('{"channel":0,"terrarium":"terra-1","label":"temp"}');
  const cal = Buffer.from('{"temp_offset_c":0,"humidity_offset_pct":0}');
  db.prepare('INSERT INTO sensor_config_revisions VALUES (?,?,?,?,?,?)').run('cfg-1', 'terra-1', 'temp', cfg.toString(), hash(cfg), 100);
  db.prepare('INSERT INTO sensor_calibration_revisions VALUES (?,?,?,?,?,?)').run('cal-1', 'terra-1', 'temp', cal.toString(), hash(cal), 100);
  db.prepare('INSERT INTO sensor_generations VALUES (?,?,?,?,?,?,?,?)').run('producer-1', 'gen-1', 'terra-1', 'temp', 1, 'active', 'capture', 100);
  db.prepare('INSERT INTO sensor_generation_revisions VALUES (?,?,?,?,?)').run('producer-1', 'gen-1', 'cfg-1', 'cal-1', 100);
  db.prepare('INSERT INTO sensor_provisioning_acknowledgments VALUES (?,?,?,?,?,?,?,?,?)').run('producer-1', 'gen-1', 'node-1', 'terra-1', 'temp', 1, 'cfg-1', 'cal-1', 100);
  db.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)').run('producer-retired', 'node-1', 'terra-1', 'humidity', 120);
  db.prepare('INSERT INTO sensor_generations VALUES (?,?,?,?,?,?,?,?)').run('producer-retired', 'gen-ret', 'terra-1', 'humidity', 1, 'retired', 'capture', 120);
  const cfgH = Buffer.from('{"channel":1,"terrarium":"terra-1","label":"humidity"}');
  const calH = Buffer.from('{"temp_offset_c":0,"humidity_offset_pct":0}');
  db.prepare('INSERT INTO sensor_config_revisions VALUES (?,?,?,?,?,?)').run('cfg-h', 'terra-1', 'humidity', cfgH.toString(), hash(cfgH), 120);
  db.prepare('INSERT INTO sensor_calibration_revisions VALUES (?,?,?,?,?,?)').run('cal-h', 'terra-1', 'humidity', calH.toString(), hash(calH), 120);
  db.prepare('INSERT INTO sensor_generation_revisions VALUES (?,?,?,?,?)').run('producer-retired', 'gen-ret', 'cfg-h', 'cal-h', 120);
  db.prepare('INSERT INTO sensor_provisioning_acknowledgments VALUES (?,?,?,?,?,?,?,?,?)').run('producer-retired', 'gen-ret', 'node-1', 'terra-1', 'humidity', 1, 'cfg-h', 'cal-h', 120);
  const cfgD = Buffer.from('{"channel":2,"terrarium":"terra-1","label":"co2"}');
  const calD = Buffer.from('{"temp_offset_c":0,"humidity_offset_pct":0}');
  db.prepare('INSERT INTO sensor_config_revisions VALUES (?,?,?,?,?,?)').run('cfg-d', 'terra-1', 'co2', cfgD.toString(), hash(cfgD), 130);
  db.prepare('INSERT INTO sensor_calibration_revisions VALUES (?,?,?,?,?,?)').run('cal-d', 'terra-1', 'co2', calD.toString(), hash(calD), 130);
  if (overrides.beforeV8) {
    overrides.beforeV8(db);
  }
  migrateV7ToV8(db);
  if (overrides.afterV8) {
    overrides.afterV8(db);
  }
  db.close();
  fs.chmodSync(dbPath, 0o600);
  return { tempDir, dbPath };
}
function createSeparateBackupDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v9-backup-store-'));
  fs.chmodSync(dir, 0o700);
  return dir;
}
afterEach(() => {
  jest.restoreAllMocks();
});
describe('sensor-authority-migration-v9-lib apply and backup tests', () => {
  test('createBackup creates exclusively staged, fsynced, and atomically published snapshot bound to token', async () => {
    const { tempDir, dbPath } = createV8Fixture();
    const backupDir = createSeparateBackupDir();
    const backupPath = path.join(backupDir, 'sensor-authority-backup.db');
    const db = new Database(dbPath);
    const preflight = computePreflightEvidence(db);
    const backupInfo = await createBackup(db, backupPath, preflight.preflight_sha256, { fs, Database, path });
    expect(backupInfo.verified).toBe(true);
    expect(backupInfo.preflight.preflight_sha256).toBe(preflight.preflight_sha256);
    expect(fs.existsSync(backupPath)).toBe(true);
    expect(fs.existsSync(`${backupPath}.partial`)).toBe(false);
    const partialPath = `${backupPath}-2.db.partial`;
    fs.writeFileSync(partialPath, 'surviving', { mode: 0o600 });
    await expect(createBackup(db, `${backupPath}-2.db`, preflight.preflight_sha256, { fs, Database, path }))
      .rejects.toThrow(/Surviving partial backup file exists/);
    fs.rmSync(partialPath);
    const openErrFs = {
      ...fs,
      openSync: (p, flags, mode) => {
        if (typeof p === 'string' && p.endsWith('.partial')) {
          const err = new Error('EACCES open');
          err.code = 'EACCES';
          throw err;
        }
        return fs.openSync(p, flags, mode);
      }
    };
    await expect(createBackup(db, `${backupPath}-3.db`, preflight.preflight_sha256, { fs: openErrFs, Database, path }))
      .rejects.toThrow(/Failed to create staging backup file/);
    const mockInodeReplaceDb = {
      backup: p => {
        fs.unlinkSync(p);
        fs.writeFileSync(p, 'replaced', { mode: 0o600 });
        return Promise.resolve();
      }
    };
    await expect(createBackup(mockInodeReplaceDb, `${backupPath}-4.db`, preflight.preflight_sha256, { fs, Database, path }))
      .rejects.toThrow(/Staging backup file inode was replaced/);
    const mockHardLinkDb = {
      backup: p => {
        fs.linkSync(p, `${p}.alias`);
        return Promise.resolve();
      }
    };
    const hardLinkBackupPath = `${backupPath}-hard-link.db`;
    await expect(createBackup(mockHardLinkDb, hardLinkBackupPath, preflight.preflight_sha256, { fs, Database, path }))
      .rejects.toThrow(/Staging backup file has unsafe hard links/);
    fs.unlinkSync(`${hardLinkBackupPath}.partial.alias`);
    const mockNotFileDb = {
      backup: p => {
        fs.unlinkSync(p);
        fs.mkdirSync(p, { mode: 0o700 });
        return Promise.resolve();
      }
    };
    await expect(createBackup(mockNotFileDb, `${backupPath}-5.db`, preflight.preflight_sha256, { fs, Database, path }))
      .rejects.toThrow(/Staging backup file is unsafe/);
    fs.rmdirSync(`${backupPath}-5.db.partial`);
    let stagingFd = null;
    let stagingFstatCount = 0;
    const descMismatchFs = {
      ...fs,
      openSync: (...args) => {
        const fd = fs.openSync(...args);
        if (typeof args[0] === 'string' && args[0].endsWith('.partial')) {
          stagingFd = fd;
        }
        return fd;
      },
      fstatSync: fd => {
        const orig = fs.fstatSync(fd);
        if (fd === stagingFd && ++stagingFstatCount === 2) {
          return { ...orig, ino: orig.ino + 999 };
        }
        return orig;
      }
    };
    await expect(createBackup(db, `${backupPath}-6.db`, preflight.preflight_sha256, { fs: descMismatchFs, Database, path }))
      .rejects.toThrow(/Staging backup file descriptor mismatch/);
    let descriptorFd = null;
    let descriptorFstatCount = 0;
    const descHardLinkFs = {
      ...fs,
      openSync: (...args) => {
        const fd = fs.openSync(...args);
        if (typeof args[0] === 'string' && args[0].endsWith('.partial')) {
          descriptorFd = fd;
        }
        return fd;
      },
      fstatSync: fd => {
        const stat = fs.fstatSync(fd);
        return fd === descriptorFd && ++descriptorFstatCount === 2 ? { ...stat, nlink: 2 } : stat;
      }
    };
    await expect(createBackup(db, `${backupPath}-descriptor-link.db`, preflight.preflight_sha256, { fs: descHardLinkFs, Database, path }))
      .rejects.toThrow(/descriptor has unsafe hard links/);
    let chmodStagingOpen = 0;
    const chmodCheckFs = {
      ...fs,
      lstatSync: p => {
        const stat = fs.lstatSync(p);
        if (typeof p === 'string' && p.endsWith('.partial')) {
          chmodStagingOpen += 1;
          if (chmodStagingOpen === 1) {
            return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { mode: 0o100777 });
          }
        }
        return stat;
      }
    };
    const bakChmod = await createBackup(db, `${backupPath}-mode.db`, preflight.preflight_sha256, { fs: chmodCheckFs, Database, path });
    expect(bakChmod.verified).toBe(true);
    let finalOpenCount = 0;
    let finalFd = null;
    const finalInodeFs = {
      ...fs,
      openSync: (...args) => {
        const fd = fs.openSync(...args);
        if (args[0] === `${backupPath}-final-inode.db`) finalFd = fd;
        finalOpenCount += 1;
        return fd;
      },
      fstatSync: fd => {
        const stat = fs.fstatSync(fd);
        return fd === finalFd ? { ...stat, ino: stat.ino + 1 } : stat;
      }
    };
    await expect(createBackup(db, `${backupPath}-final-inode.db`, preflight.preflight_sha256, { fs: finalInodeFs, Database, path }))
      .rejects.toThrow(/Published backup file inode was replaced/);
    expect(finalOpenCount).toBeGreaterThan(0);
    let finalHardLinkFd = null;
    const finalHardLinkFs = {
      ...fs,
      openSync: (...args) => {
        const fd = fs.openSync(...args);
        if (args[0] === `${backupPath}-final-link.db`) finalHardLinkFd = fd;
        return fd;
      },
      fstatSync: fd => {
        const stat = fs.fstatSync(fd);
        return fd === finalHardLinkFd ? { ...stat, nlink: 2 } : stat;
      }
    };
    await expect(createBackup(db, `${backupPath}-final-link.db`, preflight.preflight_sha256, { fs: finalHardLinkFs, Database, path }))
      .rejects.toThrow(/Published backup file has unsafe hard links/);
    function MockVersionCorruptDb(p, opts) {
      const realDb = new Database(p, opts);
      const origPragma = realDb.pragma.bind(realDb);
      realDb.pragma = function (str, opt) {
        if (str === 'user_version') return 7;
        return origPragma(str, opt);
      };
      return realDb;
    }
    await expect(createBackup(db, `${backupPath}-badver.db`, preflight.preflight_sha256, { fs, Database: MockVersionCorruptDb, path }))
      .rejects.toThrow(/user_version is not 8/);
    function MockCheckCorruptDb(p, opts) {
      const realDb = new Database(p, opts);
      const origPragma = realDb.pragma.bind(realDb);
      realDb.pragma = function (str, opt) {
        if (str === 'quick_check') return 'corrupt';
        return origPragma(str, opt);
      };
      return realDb;
    }
    await expect(createBackup(db, `${backupPath}-badcheck.db`, preflight.preflight_sha256, { fs, Database: MockCheckCorruptDb, path }))
      .rejects.toThrow(/integrity check failed/);
    function MockFkCorruptDb(p, opts) {
      const realDb = new Database(p, opts);
      const origPragma = realDb.pragma.bind(realDb);
      realDb.pragma = function (str, opt) {
        if (str === 'foreign_key_check') return [{ table: 'sensor_producers' }];
        return origPragma(str, opt);
      };
      return realDb;
    }
    await expect(createBackup(db, `${backupPath}-badfk.db`, preflight.preflight_sha256, { fs, Database: MockFkCorruptDb, path }))
      .rejects.toThrow(/integrity check failed/);
    function MockV8CorruptDb(p, opts) {
      const realDb = new Database(p, opts);
      const origPrepare = realDb.prepare.bind(realDb);
      realDb.prepare = function (sql) {
        if (sql.includes('sqlite_master')) {
          return { all: () => [] };
        }
        return origPrepare(sql);
      };
      return realDb;
    }
    await expect(createBackup(db, `${backupPath}-badv8.db`, preflight.preflight_sha256, { fs, Database: MockV8CorruptDb, path }))
      .rejects.toThrow(/Backup schema validation failed/);
    await expect(createBackup(db, `${backupPath}-7.db`, '0'.repeat(64), { fs, Database, path }))
      .rejects.toThrow(/Backup preflight token does not match expected preflight token/);
    fs.writeFileSync(`${backupPath}-8.db`, 'collision', { mode: 0o600 });
    await expect(createBackup(db, `${backupPath}-8.db`, preflight.preflight_sha256, { fs, Database, path }))
      .rejects.toThrow(/Backup destination already exists; refusing to overwrite/);
    fs.rmSync(`${backupPath}-8.db`);
    const linkErrFs = {
      ...fs,
      linkSync: () => {
        const err = new Error('EXDEV error');
        err.code = 'EXDEV';
        throw err;
      }
    };
    await expect(createBackup(db, `${backupPath}-9.db`, preflight.preflight_sha256, { fs: linkErrFs, Database, path }))
      .rejects.toThrow(/Failed to publish backup file/);
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
    fs.rmSync(backupDir, { recursive: true, force: true });
  // Filesystem backup/publication checks run under instrumentation beside other release lanes.
  }, 30000);
  test('dry-run opens read-only and proves source DB, WAL, and SHM immutability', async () => {
    const { tempDir, dbPath } = createV8Fixture();
    const warmupDb = new Database(dbPath);
    warmupDb.pragma('journal_mode=WAL');
    warmupDb.prepare("INSERT INTO sensor_node_credentials VALUES ('cred-w', 'node-w', 'active', 200, null)").run();
    warmupDb.close();
    verifyPermissions(dbPath);
    const dbBytesBefore = fs.readFileSync(dbPath);
    const walBytesBefore = fs.existsSync(`${dbPath}-wal`) ? fs.readFileSync(`${dbPath}-wal`) : null;
    const shmBytesBefore = fs.existsSync(`${dbPath}-shm`) ? fs.readFileSync(`${dbPath}-shm`) : null;
    const result = await migrateSensorAuthorityV9({
      authorityDb: dbPath,
      apply: false,
      fs, path, Database
    });
    expect(result.status).toBe('dry_run_success');
    expect(result.applied).toBe(false);
    expect(result.preflight_sha256).toHaveLength(64);
    expect(fs.readFileSync(dbPath)).toEqual(dbBytesBefore);
    if (walBytesBefore) expect(fs.readFileSync(`${dbPath}-wal`)).toEqual(walBytesBefore);
    if (shmBytesBefore) expect(fs.readFileSync(`${dbPath}-shm`)).toEqual(shmBytesBefore);
    fs.rmSync(tempDir, { recursive: true, force: true });
  });
  test('apply mode validates token, offline phrase, concurrent writer ABA, and preflight check under lock', async () => {
    const { tempDir, dbPath } = createV8Fixture();
    const backupDir = createSeparateBackupDir();
    const backupPath = path.join(backupDir, 'backup.db');
    const dryRun = await migrateSensorAuthorityV9({ authorityDb: dbPath, apply: false, fs, path, Database });
    const validToken = dryRun.preflight_sha256;
    await expect(migrateSensorAuthorityV9({
      authorityDb: dbPath,
      backupFile: backupPath,
      apply: true,
      expectedPreflightSha256: validToken,
      offlineConfirmation: 'wrong',
      fs, path, Database
    })).rejects.toThrow(/Invalid offline confirmation phrase/);
    await expect(migrateSensorAuthorityV9({
      authorityDb: dbPath,
      backupFile: backupPath,
      apply: true,
      expectedPreflightSha256: validToken,
      fs, path, Database
    })).rejects.toThrow(/--offline-confirmation is required/);
    await expect(migrateSensorAuthorityV9({
      authorityDb: dbPath,
      backupFile: backupPath,
      apply: true,
      offlineConfirmation: OFFLINE_CONFIRMATION_PHRASE,
      fs, path, Database
    })).rejects.toThrow(/--expected-preflight-sha256 is required/);
    await expect(migrateSensorAuthorityV9({
      authorityDb: dbPath,
      backupFile: backupPath,
      apply: true,
      expectedPreflightSha256: 'INVALID-HEX-TOKEN',
      offlineConfirmation: OFFLINE_CONFIRMATION_PHRASE,
      fs, path, Database
    })).rejects.toThrow(/must be a lowercase 64-character hex string/);
    await expect(migrateSensorAuthorityV9({
      authorityDb: dbPath,
      backupFile: backupPath,
      apply: true,
      expectedPreflightSha256: '0'.repeat(64),
      offlineConfirmation: OFFLINE_CONFIRMATION_PHRASE,
      fs, path, Database
    })).rejects.toThrow(/Expected preflight token does not match live database/);
    await expect(migrateSensorAuthorityV9({
      authorityDb: dbPath,
      apply: true,
      expectedPreflightSha256: validToken,
      offlineConfirmation: OFFLINE_CONFIRMATION_PHRASE,
      fs, path, Database
    })).rejects.toThrow(/--backup-file is required/);
    let drifted = false;
    await expect(migrateSensorAuthorityV9({
      authorityDb: dbPath,
      backupFile: backupPath,
      apply: true,
      expectedPreflightSha256: validToken,
      offlineConfirmation: OFFLINE_CONFIRMATION_PHRASE,
      fs, path, Database,
      step: (s, db) => {
        if (s === 'v9-locked' && !drifted) {
          drifted = true;
          db.prepare("UPDATE sensor_node_credentials SET created_at_ms=999 WHERE credential_id='cred-1'").run();
        }
      }
    })).rejects.toThrow(/Preflight token mismatch under transaction lock: database has drifted/);
    fs.rmSync(tempDir, { recursive: true, force: true });
    fs.rmSync(backupDir, { recursive: true, force: true });
  }, 30000);
  // Real backup/apply and forward-verification cases use a bounded 30s ceiling under full-gate I/O contention.
  test.each([
      'v9-locked',
      'v9-objects-created',
      'v9-seeded',
      'v9-version-set',
      'v9-before-commit'
    ])('pre-commit failure at %s proves exact V8 rollback and source integrity', async hook => {
    await withMigrationCase(createV8Fixture, createSeparateBackupDir, async ({ dbPath, backupDir }) => {
      const backupPath = path.join(backupDir, `backup-${hook}.db`);
      const dryRun = await migrateSensorAuthorityV9({ authorityDb: dbPath, apply: false, fs, path, Database });
      const validToken = dryRun.preflight_sha256;
      await expect(migrateSensorAuthorityV9({
        authorityDb: dbPath,
        backupFile: backupPath,
        apply: true,
        expectedPreflightSha256: validToken,
        offlineConfirmation: OFFLINE_CONFIRMATION_PHRASE,
        fs, path, Database,
        step: s => {
          if (s === hook) throw new Error(`Injected pre-commit failure at ${hook}`);
        }
      })).rejects.toThrow(`Injected pre-commit failure at ${hook}`);
      const db = new Database(dbPath, { readonly: true });
      try {
      expect(db.pragma('user_version', { simple: true })).toBe(8);
      expect(isV9(db)).toBe(false);
      expect(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sensor_logical_series'").get()).toBeUndefined();
      expect(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sensor_logical_name_reservations'").get()).toBeUndefined();
      expect(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sensor_logical_memberships'").get()).toBeUndefined();
      } finally { db.close(); }
    });
  }, 30000);
  test('successful apply validates old V8 rows and roots, seeds exact V9 manifest, and verifies postflight', async () => {
    const { tempDir, dbPath } = createV8Fixture();
    const backupDir = createSeparateBackupDir();
    const backupPath = path.join(backupDir, 'sensor-authority-backup.db');
    const dryRun = await migrateSensorAuthorityV9({ authorityDb: dbPath, apply: false, fs, path, Database });
    const validToken = dryRun.preflight_sha256;
    const steps = [];
    const result = await migrate({
      authorityDb: dbPath,
      backupFile: backupPath,
      apply: true,
      expectedPreflightSha256: validToken,
      offlineConfirmation: OFFLINE_CONFIRMATION_PHRASE,
      fs, path, Database,
      step: s => steps.push(s)
    });
    expect(result.status).toBe('applied_success');
    expect(result.applied).toBe(true);
    expect(result.preflight_sha256).toBe(validToken);
    expect(result.postflight.user_version).toBe(9);
    expect(result.postflight.schema_version).toBe('v9');
    expect(result.postflight.logical_series_count).toBe(3);
    expect(result.postflight.name_reservations_count).toBe(3);
    expect(result.postflight.memberships_count).toBe(2);
    expect(result.postflight.seed_manifest).toEqual(expect.objectContaining({
      series_count: 3,
      series_root: expect.stringMatching(/^[0-9a-f]{64}$/),
      reservations_count: 3,
      reservations_root: expect.stringMatching(/^[0-9a-f]{64}$/),
      memberships_count: 2,
      memberships_root: expect.stringMatching(/^[0-9a-f]{64}$/)
    }));
    expect(result.backup.verified).toBe(true);
    expect(result.backup.sha256).toHaveLength(64);
    expect(steps).toEqual([
      'v9-locked',
      'v9-objects-created',
      'v9-seeded',
      'v9-version-set',
      'v9-before-commit',
      'v9-after-commit'
    ]);
    const db = new Database(dbPath, { readonly: true });
    try {
      expect(isV9(db)).toBe(true);
      validateV9(db);
      expect(schemaFingerprint(db)).toEqual(expectedV9Fingerprint());
    } finally { db.close(); }
    const bakDb = new Database(backupPath, { readonly: true });
    try {
      expect(bakDb.pragma('user_version', { simple: true })).toBe(8);
      validateV8(bakDb);
    } finally { bakDb.close(); }
    fs.rmSync(tempDir, { recursive: true, force: true });
    fs.rmSync(backupDir, { recursive: true, force: true });
  }, 30000);
  test.each([
    ['credential row count', 'v9-after-commit', db => db.prepare("INSERT INTO sensor_node_credentials VALUES ('cred-extra', 'node-extra', 'active', 200, null)").run()],
    ['credential row root', 'v9-after-commit', db => db.prepare("UPDATE sensor_node_credentials SET created_at_ms=999 WHERE credential_id='cred-1'").run()],
    ['logical series seed', 'v9-after-commit', db => db.prepare("UPDATE sensor_logical_series SET updated_at_ms=999999 WHERE recorded_label='temp'").run()],
    ['name reservations seed', 'v9-after-commit', db => {
      const series = db.prepare("SELECT series_id FROM sensor_logical_series WHERE recorded_label='temp'").get();
      db.prepare("INSERT INTO sensor_logical_name_reservations VALUES ('terra-1', 'alias-name', ?, 100)").run(series.series_id);
    }],
    ['memberships seed', 'v9-after-commit', db => {
      const series = db.prepare("SELECT series_id FROM sensor_logical_series WHERE recorded_label='temp'").get();
      db.prepare("INSERT INTO sensor_logical_memberships VALUES (?, 'producer-extra-member', 'terra-1', 'temp', 'assignment', 100)").run(series.series_id);
    }],
    ['pre-commit source drift', 'v9-seeded', db => db.prepare("INSERT INTO sensor_producers VALUES ('sneaky', 'node-1', 'terra-1', 'temp', 999)").run()]
  ])('postflight verification detects %s tampering', async (_name, hook, tamper) => {
    await withMigrationCase(createV8Fixture, createSeparateBackupDir, async ({ dbPath, backupDir }) => {
      const backupPath = path.join(backupDir, 'backup.db');
      const dryRun = await migrateSensorAuthorityV9({ authorityDb: dbPath, apply: false, fs, path, Database });
      const migration = migrateSensorAuthorityV9({
        authorityDb: dbPath,
        backupFile: backupPath,
        apply: true,
        expectedPreflightSha256: dryRun.preflight_sha256,
        offlineConfirmation: OFFLINE_CONFIRMATION_PHRASE,
        fs, path, Database,
        step: (s, db) => { if (s === hook) tamper(db); }
      });
      if (hook === 'v9-after-commit') {
        await expect(migration).rejects.toMatchObject({ code: 'SENSOR_AUTHORITY_FORWARD_VERIFICATION_REQUIRED' });
      } else {
        await expect(migration).rejects.toThrow(/V8 table changed during V9 migration/);
      }
    });
  }, 30000);
  test('verifyForward and apply-against-already-V9 validate forward-only recovery against backup', async () => {
    const { tempDir, dbPath } = createV8Fixture();
    const backupDir = createSeparateBackupDir();
    const backupPath = path.join(backupDir, 'sensor-authority-backup.db');
    const dryRun = await migrateSensorAuthorityV9({ authorityDb: dbPath, apply: false, fs, path, Database });
    const validToken = dryRun.preflight_sha256;
    await migrateSensorAuthorityV9({
      authorityDb: dbPath,
      backupFile: backupPath,
      apply: true,
      expectedPreflightSha256: validToken,
      offlineConfirmation: OFFLINE_CONFIRMATION_PHRASE,
      fs, path, Database
    });
    const v9Dry = await migrateSensorAuthorityV9({ authorityDb: dbPath, apply: false, fs, path, Database });
    expect(v9Dry.status).toBe('already_v9');
    expect(v9Dry.applied).toBe(false);
    const corruptDb = new Database(dbPath);
    corruptDb.prepare("UPDATE sensor_logical_series SET name='heater'").run();
    corruptDb.close();
    await expect(migrateSensorAuthorityV9({ authorityDb: dbPath, apply: false, fs, path, Database }))
      .rejects.toThrow(/forbidden name 'heater'/);
    const fixDb = new Database(dbPath);
    fixDb.prepare("UPDATE sensor_logical_series SET name=recorded_label").run();
    fixDb.close();
    const forwardResult = await verifyForward({
      authorityDb: dbPath,
      backupFile: backupPath,
      expectedPreflightSha256: validToken,
      fs, path, Database
    });
    expect(forwardResult.status).toBe('forward_verified_success');
    expect(forwardResult.applied).toBe(true);
    expect(forwardResult.postflight.logical_series_count).toBe(3);
    const applyAlreadyV9 = await migrateSensorAuthorityV9({
      authorityDb: dbPath,
      backupFile: backupPath,
      apply: true,
      expectedPreflightSha256: validToken,
      offlineConfirmation: OFFLINE_CONFIRMATION_PHRASE,
      fs, path, Database
    });
    expect(applyAlreadyV9.status).toBe('forward_verified_success');
    expect(applyAlreadyV9.applied).toBe(true);
    await expect(verifyForward({})).rejects.toThrow(/Authority database path is required/);
    await expect(verifyForward({ authorityDb: dbPath })).rejects.toThrow(/Backup file path is required/);
    await expect(verifyForward({ authorityDb: dbPath, backupFile: backupPath })).rejects.toThrow(/Expected preflight token is required/);
    await expect(verifyForward({ authorityDb: dbPath, backupFile: backupPath, expectedPreflightSha256: 'bad' })).rejects.toThrow(/must be a lowercase 64-character hex string/);
    const fakeBak = path.join(backupDir, 'fake-bak.db');
    const fDb = new Database(fakeBak);
    fDb.pragma('user_version = 7');
    fDb.close();
    fs.chmodSync(fakeBak, 0o600);
    await expect(verifyForward({ authorityDb: dbPath, backupFile: fakeBak, expectedPreflightSha256: validToken, fs, path, Database }))
      .rejects.toThrow(/Backup database is not V8/);
    fs.rmSync(fakeBak);
    const corruptV8Bak = path.join(backupDir, 'corrupt-v8.db');
    const cDb = new Database(corruptV8Bak);
    cDb.pragma('user_version = 8');
    cDb.close();
    fs.chmodSync(corruptV8Bak, 0o600);
    await expect(verifyForward({ authorityDb: dbPath, backupFile: corruptV8Bak, expectedPreflightSha256: validToken, fs, path, Database }))
      .rejects.toThrow(/Backup V8 validation failed/);
    fs.rmSync(corruptV8Bak);
    await expect(verifyForward({ authorityDb: dbPath, backupFile: backupPath, expectedPreflightSha256: '0'.repeat(64), fs, path, Database }))
      .rejects.toThrow(/Backup preflight token does not match expected preflight token/);
    const v8Temp = createV8Fixture();
    await expect(verifyForward({ authorityDb: v8Temp.dbPath, backupFile: backupPath, expectedPreflightSha256: validToken, fs, path, Database }))
      .rejects.toThrow(/Sensor authority database is not V9/);
    fs.rmSync(v8Temp.tempDir, { recursive: true, force: true });
    const authCorruptDb = new Database(dbPath);
    authCorruptDb.prepare("UPDATE sensor_logical_series SET name='heater'").run();
    authCorruptDb.close();
    await expect(verifyForward({ authorityDb: dbPath, backupFile: backupPath, expectedPreflightSha256: validToken, fs, path, Database }))
      .rejects.toThrow(/V9 validation failed/);
    const authFixDb = new Database(dbPath);
    authFixDb.prepare("UPDATE sensor_logical_series SET name=recorded_label").run();
    authFixDb.close();
    const countMismatchBak = path.join(backupDir, 'count-mismatch.db');
    fs.copyFileSync(backupPath, countMismatchBak);
    const cmDb = new Database(countMismatchBak);
    cmDb.prepare("INSERT INTO sensor_producers VALUES ('extra-p', 'node-1', 'terra-1', 'extra', 999)").run();
    cmDb.close();
    const cmReadDb = new Database(countMismatchBak, { readonly: true });
    let cmPreflight;
    try { cmPreflight = computePreflightEvidence(cmReadDb); } finally { cmReadDb.close(); }
    await expect(verifyForward({ authorityDb: dbPath, backupFile: countMismatchBak, expectedPreflightSha256: cmPreflight.preflight_sha256, fs, path, Database }))
      .rejects.toThrow(/V8 table count changed for sensor_producers/);
    fs.rmSync(countMismatchBak);
    const tamperedDb = new Database(dbPath);
    tamperedDb.prepare("UPDATE sensor_node_credentials SET created_at_ms=999 WHERE credential_id='cred-1'").run();
    tamperedDb.close();
    await expect(verifyForward({ authorityDb: dbPath, backupFile: backupPath, expectedPreflightSha256: validToken, fs, path, Database }))
      .rejects.toThrow(/V8 table row root changed for sensor_node_credentials/);
    const untamperDb = new Database(dbPath);
    untamperDb.prepare("UPDATE sensor_node_credentials SET created_at_ms=100 WHERE credential_id='cred-1'").run();
    untamperDb.close();
    const seriesTamperDb = new Database(dbPath);
    seriesTamperDb.prepare("UPDATE sensor_logical_series SET updated_at_ms=999999 WHERE recorded_label='temp'").run();
    seriesTamperDb.close();
    await expect(verifyForward({ authorityDb: dbPath, backupFile: backupPath, expectedPreflightSha256: validToken, fs, path, Database }))
      .rejects.toThrow(/V9 logical series seed manifest mismatch/);
    const seriesUntamperDb = new Database(dbPath);
    seriesUntamperDb.prepare("UPDATE sensor_logical_series SET updated_at_ms=created_at_ms WHERE recorded_label='temp'").run();
    seriesUntamperDb.close();
    const resTamperDb = new Database(dbPath);
    const tempSeries = resTamperDb.prepare("SELECT series_id FROM sensor_logical_series WHERE recorded_label='temp'").get();
    resTamperDb.prepare("INSERT INTO sensor_logical_name_reservations VALUES ('terra-1', 'alias-forward', ?, 100)").run(tempSeries.series_id);
    resTamperDb.close();
    await expect(verifyForward({ authorityDb: dbPath, backupFile: backupPath, expectedPreflightSha256: validToken, fs, path, Database }))
      .rejects.toThrow(/V9 name reservations seed manifest mismatch/);
    const resFixDb = new Database(dbPath);
    resFixDb.exec("DROP TRIGGER sensor_logical_name_reservations_no_delete");
    resFixDb.prepare("DELETE FROM sensor_logical_name_reservations WHERE name='alias-forward'").run();
    resFixDb.exec("CREATE TRIGGER sensor_logical_name_reservations_no_delete BEFORE DELETE ON sensor_logical_name_reservations WHEN EXISTS(SELECT 1 FROM sensor_logical_series s WHERE s.series_id=OLD.series_id AND s.status<>'staged') BEGIN SELECT RAISE(ABORT,'sensor logical name reservations are immutable'); END");
    resFixDb.close();
    const memTamperDb = new Database(dbPath);
    memTamperDb.prepare("INSERT INTO sensor_logical_memberships VALUES (?, 'p-extra-forward', 'terra-1', 'temp', 'assignment', 100)").run(tempSeries.series_id);
    memTamperDb.close();
    await expect(verifyForward({ authorityDb: dbPath, backupFile: backupPath, expectedPreflightSha256: validToken, fs, path, Database }))
      .rejects.toThrow(/V9 memberships seed manifest mismatch/);
    const memFixDb = new Database(dbPath);
    memFixDb.exec("DROP TRIGGER sensor_logical_memberships_no_delete");
    memFixDb.prepare("DELETE FROM sensor_logical_memberships WHERE producer_id='p-extra-forward'").run();
    memFixDb.exec("CREATE TRIGGER sensor_logical_memberships_no_delete BEFORE DELETE ON sensor_logical_memberships WHEN OLD.reason='v9_seed' OR EXISTS(SELECT 1 FROM sensor_assignment_operations o JOIN sensor_assignment_entries e ON e.operation_id=o.operation_id WHERE e.new_producer_id=OLD.producer_id AND o.phase='committed') BEGIN SELECT RAISE(ABORT,'sensor logical memberships are immutable'); END");
    memFixDb.close();
    const v8DirectDb = new Database(backupPath, { readonly: true });
    try {
      expect(() => computePostflightEvidence(v8DirectDb, 'a'.repeat(64), { sha256: 'a'.repeat(64), verified: true }))
        .toThrow(/Sensor authority schema is not V9/);
    } finally { v8DirectDb.close(); }
    fs.rmSync(tempDir, { recursive: true, force: true });
    fs.rmSync(backupDir, { recursive: true, force: true });
  }, 30000);
  test('fsyncDirectory fsyncs directory descriptor safely', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fsync-test-'));
    expect(() => fsyncDirectory(fs, tempDir)).not.toThrow();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });
  test('missing authorityDb argument throws error', async () => {
    await expect(migrateSensorAuthorityV9({})).rejects.toThrow(/database path is required/);
    await expect(migrateSensorAuthorityV9()).rejects.toThrow(/database path is required/);
  });
});
