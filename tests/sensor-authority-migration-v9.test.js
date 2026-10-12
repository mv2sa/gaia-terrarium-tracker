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
describe('sensor-authority-migration-v9-lib core unit tests', () => {
  test('canonicalJson handles scalars, arrays, nested objects, and sorts keys deterministically', () => {
    expect(canonicalJson(null)).toBe('null');
    expect(canonicalJson(123)).toBe('123');
    expect(canonicalJson('str')).toBe('"str"');
    expect(canonicalJson([3, 1, 2])).toBe('[3,1,2]');
    expect(canonicalJson({ b: 2, a: 1 })).toBe('{"a":1,"b":2}');
    expect(canonicalJson({ z: { y: 2, x: 1 }, a: [null, true] })).toBe('{"a":[null,true],"z":{"x":1,"y":2}}');
  });
  test('parseArgs parses all flags and validates required options', () => {
    expect(parseArgs(['--authority-db', '/tmp/a.db'])).toEqual({
      authorityDb: '/tmp/a.db',
      backupFile: null,
      apply: false,
      verifyForward: false,
      expectedPreflightSha256: null,
      offlineConfirmation: null,
      pretty: false
    });
    expect(parseArgs(['--database=/tmp/b.db', '--backup=/tmp/bak.db', '--apply', '--verify-forward', '--expected-preflight-sha256=abc', '--offline-confirmation=xyz', '--pretty'])).toEqual({
      authorityDb: '/tmp/b.db',
      backupFile: '/tmp/bak.db',
      apply: true,
      verifyForward: true,
      expectedPreflightSha256: 'abc',
      offlineConfirmation: 'xyz',
      pretty: true
    });
    expect(parseArgs(['--database', '/tmp/b.db', '--backup', '/tmp/bak.db'])).toEqual({
      authorityDb: '/tmp/b.db',
      backupFile: '/tmp/bak.db',
      apply: false,
      verifyForward: false,
      expectedPreflightSha256: null,
      offlineConfirmation: null,
      pretty: false
    });
    expect(parseArgs(['--db', '/tmp/c.db', '--backup-file', '/tmp/bak2.db', '--expected-preflight-sha256', 'tok', '--offline-confirmation', 'phrase'])).toEqual({
      authorityDb: '/tmp/c.db',
      backupFile: '/tmp/bak2.db',
      apply: false,
      verifyForward: false,
      expectedPreflightSha256: 'tok',
      offlineConfirmation: 'phrase',
      pretty: false
    });
    const origArgv = process.argv;
    process.argv = ['node', 'migrate.js', '--authority-db', '/tmp/default-argv.db'];
    expect(parseArgs()).toEqual({
      authorityDb: '/tmp/default-argv.db',
      backupFile: null,
      apply: false,
      verifyForward: false,
      expectedPreflightSha256: null,
      offlineConfirmation: null,
      pretty: false
    });
    process.argv = origArgv;
    expect(() => parseArgs([])).toThrow(/--authority-db <path> is required/);
    expect(() => parseArgs(['--unknown'])).toThrow(/Unknown argument: --unknown/);
    expect(() => parseArgs(['--authority-db'])).toThrow(/Missing value for --authority-db/);
    expect(() => parseArgs(['--authority-db', '--apply'])).toThrow(/Missing value for --authority-db/);
    expect(() => parseArgs(['--authority-db', '/tmp/a.db', '--backup-file'])).toThrow(/Missing value for --backup-file/);
    expect(() => parseArgs(['--authority-db', '/tmp/a.db', '--backup-file', '--apply'])).toThrow(/Missing value for --backup-file/);
    expect(() => parseArgs(['--authority-db', '/tmp/a.db', '--expected-preflight-sha256'])).toThrow(/Missing value for --expected-preflight-sha256/);
    expect(() => parseArgs(['--authority-db', '/tmp/a.db', '--expected-preflight-sha256', '--apply'])).toThrow(/Missing value for --expected-preflight-sha256/);
    expect(() => parseArgs(['--authority-db', '/tmp/a.db', '--offline-confirmation'])).toThrow(/Missing value for --offline-confirmation/);
    expect(() => parseArgs(['--authority-db', '/tmp/a.db', '--offline-confirmation', '--apply'])).toThrow(/Missing value for --offline-confirmation/);
  });
  test('assertSafePathChain validates lexical normalization, ancestry, ownership, and mode', () => {
    const { tempDir, dbPath } = createV8Fixture();
    expect(() => assertSafePathChain('')).toThrow(/must be a non-empty string/);
    expect(() => assertSafePathChain(123)).toThrow(/must be a non-empty string/);
    expect(() => assertSafePathChain('relative/path.db')).toThrow(/must be absolute/);
    expect(() => assertSafePathChain('/tmp/foo/../bar')).toThrow(/non-canonical/);
    expect(() => assertSafePathChain('/tmp/foo/./bar')).toThrow(/non-canonical/);
    expect(() => assertSafePathChain('/tmp/foo/.')).toThrow(/non-canonical/);
    expect(() => assertSafePathChain('/tmp/foo/..')).toThrow(/non-canonical/);
    expect(() => assertSafePathChain('/nonexistent-dir-xyz/file.db')).toThrow(/cannot be accessed/);
    const notDir = path.join(tempDir, 'file-ancestor');
    fs.writeFileSync(notDir, 'x');
    expect(() => assertSafePathChain(path.join(notDir, 'child.db'))).toThrow(/ancestor directory is unsafe/);
    const symDir = path.join(tempDir, 'sym-dir');
    fs.symlinkSync(tempDir, symDir);
    expect(() => assertSafePathChain(path.join(symDir, 'sensor-authority.db'))).toThrow(/ancestor directory is unsafe/);
    fs.chmodSync(tempDir, 0o755);
    expect(() => assertSafePathChain(dbPath, { expectedDirMode: 0o700 })).toThrow(/directory permissions are not exact/);
    fs.chmodSync(tempDir, 0o700);
    const parentDirMockFs = {
      ...fs,
      realpathSync: p => {
        if (p === tempDir) return '/different/canonical/path';
        return fs.realpathSync(p);
      }
    };
    expect(() => assertSafePathChain(dbPath, { fs: parentDirMockFs, path })).toThrow(/resolves to a different canonical path/);
    const parentRealpathErrFs = {
      ...fs,
      realpathSync: p => {
        if (p === tempDir) throw new Error('realpath failure');
        return fs.realpathSync(p);
      }
    };
    expect(() => assertSafePathChain(dbPath, { fs: parentRealpathErrFs, path })).toThrow(/cannot be resolved/);
    const missingFile = path.join(tempDir, 'missing.db');
    expect(assertSafePathChain(missingFile, { allowMissingFile: true })).toEqual({ exists: false, stat: null });
    expect(() => assertSafePathChain(missingFile, { allowMissingFile: false })).toThrow(/must already exist/);
    const fileStatErrFs = {
      ...fs,
      lstatSync: p => {
        if (p === dbPath) {
          const err = new Error('EACCES mock');
          err.code = 'EACCES';
          throw err;
        }
        return fs.lstatSync(p);
      }
    };
    expect(() => assertSafePathChain(dbPath, { fs: fileStatErrFs, path })).toThrow(/cannot be accessed: EACCES mock/);
    const dirFile = path.join(tempDir, 'dir-file');
    fs.mkdirSync(dirFile, { mode: 0o700 });
    expect(() => assertSafePathChain(dirFile, { allowMissingFile: false })).toThrow(/file is unsafe/);
    const symFile = path.join(tempDir, 'sym-file.db');
    fs.symlinkSync(dbPath, symFile);
    expect(() => assertSafePathChain(symFile, { allowMissingFile: false })).toThrow(/file is unsafe/);
    fs.chmodSync(dbPath, 0o644);
    expect(() => assertSafePathChain(dbPath, { expectedFileMode: 0o600 })).toThrow(/file permissions are not exact/);
    fs.chmodSync(dbPath, 0o600);
    const fileRealpathMockFs = {
      ...fs,
      realpathSync: p => {
        if (p === dbPath) return '/different/file.db';
        return fs.realpathSync(p);
      }
    };
    expect(() => assertSafePathChain(dbPath, { fs: fileRealpathMockFs, path })).toThrow(/resolves to a different canonical path/);
    const origGetuid = process.getuid;
    try {
      process.getuid = undefined;
      expect(() => assertSafePathChain(dbPath, { expectedFileMode: 0o600 })).not.toThrow();
    } finally {
      process.getuid = origGetuid;
    }
    const rootStatFs = {
      ...fs,
      lstatSync: p => {
        const stat = fs.lstatSync(p);
        return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { uid: 0 });
      }
    };
    expect(() => assertSafePathChain(dbPath, { fs: rootStatFs, path, expectedFileMode: 0o600 })).not.toThrow();
    try {
      process.getuid = () => 9999; // Non-matching uid
      expect(() => assertSafePathChain(dbPath, { expectedFileMode: 0o600 })).toThrow(/ownership is untrusted/);
    } finally {
      process.getuid = origGetuid;
    }
    const currentUid = process.getuid();
    const untrustedFileStatFs = {
      ...fs,
      lstatSync: p => {
        const stat = fs.lstatSync(p);
        if (p !== dbPath) return stat;
        return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, {
          uid: currentUid === 1 ? 2 : 1
        });
      }
    };
    expect(() => assertSafePathChain(dbPath, {
      fs: untrustedFileStatFs,
      path,
      expectedFileMode: 0o600
    })).toThrow(/file ownership is untrusted/);
    const hardLinkPath = path.join(tempDir, 'sensor-authority-hard-link.db');
    fs.linkSync(dbPath, hardLinkPath);
    expect(() => assertSafePathChain(dbPath, { expectedFileMode: 0o600 })).toThrow(/unsafe hard links/);
    fs.unlinkSync(hardLinkPath);
    fs.rmSync(tempDir, { recursive: true, force: true });
  });
  test('inspectDatabasePath and inspectBackupPath enforce storage safety and collision bounds', () => {
    const { tempDir, dbPath } = createV8Fixture();
    const backupDir = createSeparateBackupDir();
    const backupPath = path.join(backupDir, 'backup.db');
    expect(() => inspectDatabasePath(dbPath)).not.toThrow();
    const walPath = `${dbPath}-wal`;
    fs.writeFileSync(walPath, 'wal', { mode: 0o600 });
    expect(() => inspectDatabasePath(dbPath)).not.toThrow();
    fs.rmSync(walPath);
    expect(() => inspectBackupPath(backupPath, dbPath)).not.toThrow();
    expect(() => inspectBackupPath('', dbPath)).toThrow(/must be a non-empty string/);
    expect(() => inspectBackupPath(123, dbPath)).toThrow(/must be a non-empty string/);
    expect(() => inspectBackupPath('relative/path.db', dbPath)).toThrow(/must be absolute/);
    expect(() => inspectBackupPath(dbPath, dbPath)).toThrow(/must not collide/);
    expect(() => inspectBackupPath(`${dbPath}-wal`, dbPath)).toThrow(/must not collide/);
    const insideBackup = path.join(tempDir, 'nested-backup.db');
    expect(() => inspectBackupPath(insideBackup, dbPath)).toThrow(/must not reside inside authority directory/);
    fs.writeFileSync(backupPath, 'existing', { mode: 0o600 });
    expect(() => inspectBackupPath(backupPath, dbPath)).toThrow(/already exists; refusing to overwrite/);
    fs.rmSync(backupPath);
    const stagingPath = `${backupPath}.partial`;
    fs.writeFileSync(stagingPath, 'partial', { mode: 0o600 });
    expect(() => inspectBackupPath(backupPath, dbPath)).toThrow(/Surviving partial backup file exists/);
    fs.rmSync(stagingPath);
    const stagingErrFs = {
      ...fs,
      lstatSync: p => {
        if (p === stagingPath) {
          const err = new Error('EPERM staging');
          err.code = 'EPERM';
          throw err;
        }
        return fs.lstatSync(p);
      }
    };
    expect(() => inspectBackupPath(backupPath, dbPath, { fs: stagingErrFs, path })).toThrow(/Staging path check failed: EPERM staging/);
    fs.rmSync(tempDir, { recursive: true, force: true });
    fs.rmSync(backupDir, { recursive: true, force: true });
  });
  test('computePreflightEvidence rejects invalid V8, unresolved operations, and staged capture generations', () => {
    {
      const { tempDir, dbPath } = createV8Fixture();
      const db = new Database(dbPath);
      db.pragma('user_version = 7');
      expect(() => computePreflightEvidence(db)).toThrow(/Sensor authority schema is not V8/);
      db.close();
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
    {
      const { tempDir, dbPath } = createV8Fixture();
      const db = new Database(dbPath);
      const { createSensorAssignmentDomain } = require('../lib/sensor-assignment-domain');
      const domain = createSensorAssignmentDomain({ database: db, now: () => 100, randomUUID: () => 'op-1111' });
      const map = domain.getNodeMap('node-1');
      domain.request({
        operation_id: '11111111-1111-4111-8111-111111111111',
        node_id: 'node-1',
        base_version: map.node_version,
        intent: 'save',
        history_policy: 'preserve',
        probes: [{ channel: 1, terrarium: 'terra-1', label: 'temp' }],
        reset_scopes: [],
        confirm_remove_all: false
      });
      expect(() => computePreflightEvidence(db)).toThrow(/unresolved assignment operations/);
      db.close();
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
    {
      const { tempDir, dbPath } = createV8Fixture();
      const db = new Database(dbPath);
      db.prepare("UPDATE sensor_generations SET state='staged' WHERE purpose='capture'").run();
      expect(() => computePreflightEvidence(db)).toThrow(/staged capture generations/);
      db.close();
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
  test('computeTableEvidence streams rows with typed SQLite classes and safeBigInts in O(1) memory', () => {
    const { tempDir, dbPath } = createV8Fixture();
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE test_types (
        id INTEGER PRIMARY KEY,
        int_val INTEGER,
        real_val REAL,
        neg_zero REAL,
        text_val TEXT,
        blob_val BLOB,
        null_val TEXT
      )
    `);
    const insert = db.prepare('INSERT INTO test_types VALUES (?,?,?,?,?,?,?)');
    insert.run(1, 9007199254740993n, 3.14159, -0, 'test text', Buffer.from([0xde, 0xad, 0xbe, 0xef]), null);
    insert.run(2, 42, 0.0, 0, 'more text', Buffer.from([0x01]), null);
    const evidence = computeTableEvidence(db, 'test_types');
    expect(evidence.count).toBe(2);
    expect(evidence.row_root).toHaveLength(64);
    db.exec('CREATE TABLE test_high_rows (id INTEGER PRIMARY KEY, val TEXT)');
    const insertHigh = db.prepare('INSERT INTO test_high_rows VALUES (?,?)');
    const tx = db.transaction(() => {
      for (let i = 1; i <= 1000; i += 1) {
        insertHigh.run(i, `row-${i}`);
      }
    });
    tx();
    const highEvidence = computeTableEvidence(db, 'test_high_rows');
    expect(highEvidence.count).toBe(1000);
    expect(highEvidence.row_root).toHaveLength(64);
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });
  test('computeTableEvidence rejects unsupported values instead of silently weakening evidence', () => {
    const db = {
      prepare: () => ({
        safeIntegers: jest.fn(),
        iterate: () => [{ unsupported: true }]
      })
    };
    expect(() => computeTableEvidence(db, 'validated_table')).toThrow(TypeError);
  });
  test('computeTableEvidence distinguishes negative zero from ordinary REAL zero', () => {
    const fakeDb = value => ({ prepare: () => ({ safeIntegers: jest.fn(), iterate: () => [{ value }] }) });
    expect(computeTableEvidence(fakeDb(-0), 'validated_table').row_root)
      .not.toBe(computeTableEvidence(fakeDb(0), 'validated_table').row_root);
  });
  test('computeRowRoot generates distinct typed hashes for integer, float, and buffer encodings', () => {
    const r1 = computeRowRoot([{ val: 42 }]);
    const r2 = computeRowRoot([{ val: 42n }]);
    const r3 = computeRowRoot([{ val: '42' }]);
    const r4 = computeRowRoot([{ val: Buffer.from('42') }]);
    const r5 = computeRowRoot([{ val: null }]);
    const r6 = computeRowRoot([{ val: -0 }]);
    const set = new Set([r1, r2, r3, r4, r5, r6]);
    expect(set.size).toBe(6);
  });
  test('computeRowRoot rejects unsupported values instead of confusing typed encodings', () => {
    expect(() => computeRowRoot([{ val: true }])).toThrow(TypeError);
  });
  test('deriveExpectedV9SeedManifest accurately extracts active, retired, and detached scopes', () => {
    const { tempDir, dbPath } = createV8Fixture();
    const db = new Database(dbPath);
    const manifest = deriveExpectedV9SeedManifest(db);
    expect(manifest.series).toHaveLength(3); // temp (active), humidity (retired), co2 (detached)
    expect(manifest.reservations).toHaveLength(3);
    expect(manifest.memberships).toHaveLength(2); // temp (producer-1), humidity (producer-retired)
    const activeSeries = manifest.series.find(s => s.recorded_label === 'temp');
    expect(activeSeries.status).toBe('active');
    const retiredSeries = manifest.series.find(s => s.recorded_label === 'humidity');
    expect(retiredSeries.status).toBe('retired');
    const detachedSeries = manifest.series.find(s => s.recorded_label === 'co2');
    expect(detachedSeries.status).toBe('detached');
    const cfgX = Buffer.from('{"channel":3,"terrarium":"terra-2","label":"zeta"}');
    const cfgA = Buffer.from('{"channel":4,"terrarium":"terra-2","label":"alpha"}');
    const cal = Buffer.from('{"temp_offset_c":0,"humidity_offset_pct":0}');
    db.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)').run('producer-z', 'node-1', 'terra-2', 'zeta', 200);
    db.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)').run('producer-a', 'node-1', 'terra-2', 'alpha', 201);
    db.prepare('INSERT INTO sensor_config_revisions VALUES (?,?,?,?,?,?)').run('cfg-z', 'terra-2', 'zeta', cfgX.toString(), hash(cfgX), 200);
    db.prepare('INSERT INTO sensor_calibration_revisions VALUES (?,?,?,?,?,?)').run('cal-z', 'terra-2', 'zeta', cal.toString(), hash(cal), 200);
    db.prepare('INSERT INTO sensor_config_revisions VALUES (?,?,?,?,?,?)').run('cfg-a', 'terra-2', 'alpha', cfgA.toString(), hash(cfgA), 201);
    db.prepare('INSERT INTO sensor_calibration_revisions VALUES (?,?,?,?,?,?)').run('cal-a', 'terra-2', 'alpha', cal.toString(), hash(cal), 201);
    const sortedManifest = deriveExpectedV9SeedManifest(db);
    expect(sortedManifest.reservations).toEqual([...sortedManifest.reservations].sort((a, b) =>
      a.terrarium_id === b.terrarium_id
        ? a.name.localeCompare(b.name)
        : a.terrarium_id.localeCompare(b.terrarium_id)
    ));
    expect(sortedManifest.memberships).toEqual([...sortedManifest.memberships].sort((a, b) =>
      a.series_id === b.series_id
        ? a.producer_id.localeCompare(b.producer_id)
        : a.series_id.localeCompare(b.series_id)
    ));
    db.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)').run('producer-z-2', 'node-2', 'terra-2', 'zeta', 202);
    const multiProducerManifest = deriveExpectedV9SeedManifest(db);
    const zetaMemberships = multiProducerManifest.memberships.filter(row => row.recorded_label === 'zeta');
    expect(zetaMemberships.map(row => row.producer_id)).toEqual(['producer-z', 'producer-z-2']);
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });
  test('derived reservation order matches SQLite BINARY order for mixed-case and Unicode labels', () => {
    const { tempDir, dbPath } = createV8Fixture({ afterV8(db) {
      for (const [index, label] of ['Temp', 'air', 'Árbol', 'éclair'].entries()) {
        const config = Buffer.from(`{"channel":${index + 3},"terrarium":"terra-order","label":"${label}"}`);
        const calibration = Buffer.from('{"temp_offset_c":0,"humidity_offset_pct":0}');
        db.prepare('INSERT INTO sensor_config_revisions VALUES (?,?,?,?,?,?)').run(`order-cfg-${index}`, 'terra-order', label, config.toString(), hash(config), 200 + index);
        db.prepare('INSERT INTO sensor_calibration_revisions VALUES (?,?,?,?,?,?)').run(`order-cal-${index}`, 'terra-order', label, calibration.toString(), hash(calibration), 200 + index);
      }
    } });
    const db = new Database(dbPath);
    const expected = db.prepare("SELECT label FROM sensor_config_revisions WHERE terrarium_id='terra-order' ORDER BY terrarium_id,label").all().map(row => row.label);
    const derived = deriveExpectedV9SeedManifest(db).reservations.filter(row => row.terrarium_id === 'terra-order').map(row => row.name);
    expect(derived).toEqual(expected);
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });
  test('retained backup reuse rejects wrong modes and token drift, and returns null when absent', async () => {
    const { tempDir, dbPath } = createV8Fixture();
    const backupDir = createSeparateBackupDir();
    const backupPath = path.join(backupDir, 'retained.db');
    const db = new Database(dbPath, { readonly: true });
    const preflight = computePreflightEvidence(db);
    db.close();
    expect(loadVerifiedBackup(backupPath, dbPath, preflight.preflight_sha256, { fs, path, Database })).toBeNull();
    fs.copyFileSync(dbPath, backupPath);
    fs.chmodSync(backupPath, 0o640);
    expect(() => loadVerifiedBackup(backupPath, dbPath, preflight.preflight_sha256, { fs, path, Database }))
      .toThrow(/Retained backup permissions are not exact/);
    fs.chmodSync(backupPath, 0o600);
    expect(() => loadVerifiedBackup(backupPath, dbPath, '0'.repeat(64), { fs, path, Database }))
      .toThrow(/Retained backup does not match/);
    expect(loadVerifiedBackup(backupPath, dbPath, preflight.preflight_sha256))
      .toMatchObject({ verified: true, reused: true, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    fs.rmSync(tempDir, { recursive: true, force: true });
    fs.rmSync(backupDir, { recursive: true, force: true });
  });
  test('seed evidence fails closed before materializing arrays beyond supported bounds', () => {
    const overSeriesDb = {
      prepare: sql => sql.includes('SELECT DISTINCT')
        ? { all: () => Array.from({ length: 4097 }, (_, index) => ({ terrarium_id: 't', label: `l${index}` })) }
        : { get: () => ({ count: 1 }) }
    };
    expect(() => deriveExpectedV9SeedManifest(overSeriesDb)).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_SEED_LIMIT_EXCEEDED' }));
    const overV9Db = { prepare: () => ({ get: () => ({ count: 16385 }) }) };
    expect(() => readV9SeedManifest(overV9Db)).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_SEED_LIMIT_EXCEEDED' }));
  });
  // This case creates a native better-sqlite3 backup during apply; allow bounded full-gate host contention.
  // The timeout is test scheduling headroom, not a backup latency/SLA assertion.
  test('migration seeds bounded exact multi-producer, event-only, cancelled-operation, and non-heater scopes', async () => {
    const operationId = '55555555-5555-4555-8555-555555555555';
    const { tempDir, dbPath } = createV8Fixture({ afterV8(db) {
      db.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)').run('producer-second', 'node-2', 'terra-1', 'temp', 90);
      db.prepare('INSERT INTO sensor_generations VALUES (?,?,?,?,?,?,?,?)').run('producer-second', 'gen-second', 'terra-1', 'temp', 1, 'retired', 'capture', 90);
      db.prepare('INSERT INTO sensor_generation_revisions VALUES (?,?,?,?,?)').run('producer-second', 'gen-second', 'cfg-1', 'cal-1', 90);
      const cfgEvent = Buffer.from('{"channel":5,"terrarium":"terra-event","label":"event-only"}');
      const calEvent = Buffer.from('{"temp_offset_c":0,"humidity_offset_pct":0}');
      db.prepare('INSERT INTO sensor_config_revisions VALUES (?,?,?,?,?,?)').run('cfg-event', 'terra-event', 'event-only', cfgEvent.toString(), hash(cfgEvent), 140);
      db.prepare('INSERT INTO sensor_calibration_revisions VALUES (?,?,?,?,?,?)').run('cal-event', 'terra-event', 'event-only', calEvent.toString(), hash(calEvent), 140);
      db.prepare('INSERT INTO sensor_events VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(
        'producer-1', 'gen-1', 1, 'e'.repeat(64), 'reading', 'terra-event', 'event-only', 'cfg-event', 'cal-event',
        '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 'UTC', '2026-01-01T00:00:01.000Z', 1, 'c', 1, 'c', null, null
      );
      const { createSensorAssignmentDomain } = require('../lib/sensor-assignment-domain');
      const domain = createSensorAssignmentDomain({ database: db, now: () => 150 });
      const map = domain.getNodeMap('node-1');
      domain.request({ operation_id: operationId, node_id: 'node-1', base_version: map.node_version,
        intent: 'save', history_policy: 'preserve', reset_scopes: [], confirm_remove_all: false,
        probes: [...map.probes.map(probe => ({ channel: JSON.parse(probe.config_revision.payload).channel,
          terrarium: probe.terrarium_id, label: probe.label })), { channel: 6, terrarium: 'terra-1', label: 'cancelled' }] });
      domain.cancel(operationId);
      db.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)').run('producer-heater', 'node-2', 'ambient', 'heater', 160);
      db.prepare('INSERT INTO sensor_generations VALUES (?,?,?,?,?,?,?,?)').run('producer-heater', 'gen-heater', 'ambient', 'heater', 1, 'retired', 'capture', 160);
    } });
    const backupDir = createSeparateBackupDir();
    const backupPath = path.join(backupDir, 'bounded-seed.db');
    const dry = await migrateSensorAuthorityV9({ authorityDb: dbPath, apply: false, fs, path, Database });
    const result = await migrateSensorAuthorityV9({ authorityDb: dbPath, backupFile: backupPath, apply: true,
      expectedPreflightSha256: dry.preflight_sha256, offlineConfirmation: OFFLINE_CONFIRMATION_PHRASE, fs, path, Database });
    expect(result.postflight.seed_manifest).toEqual(expect.objectContaining({ series_count: 5, reservations_count: 5, memberships_count: 4 }));
    const db = new Database(dbPath, { readonly: true });
    expect(db.prepare("SELECT COUNT(*) count FROM sensor_logical_memberships WHERE recorded_label='temp'").get().count).toBe(2);
    expect(db.prepare("SELECT status FROM sensor_logical_series WHERE recorded_label='event-only'").get().status).toBe('detached');
    expect(db.prepare("SELECT COUNT(*) count FROM sensor_logical_series WHERE recorded_label='heater'").get().count).toBe(0);
    expect(db.prepare('SELECT phase FROM sensor_assignment_operations WHERE operation_id=?').get(operationId).phase).toBe('cancelled');
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
    fs.rmSync(backupDir, { recursive: true, force: true });
  }, 30000);
});
