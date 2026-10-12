'use strict';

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
  computePostflightEvidence,
  sha256StreamFd,
  fsyncDirectory,
  createBackup,
  verifyPermissions,
  verifyForward,
  assertPostflightMatches,
  migrateSensorAuthorityV10,
  migrate
} = require('../scripts/sensor-authority-migration-v10-lib');
const { validateV10, isV10, schemaFingerprint, expectedV10Fingerprint } = require('../lib/sensor-authority-schema-v10');
const { validateV9, isV9 } = require('../lib/sensor-authority-schema-v9');
const { createSensorAssignmentDomain } = require('../lib/sensor-assignment-domain');
const { hash, hex, createV9Fixture, createSeparateBackupDir } = require('./helpers/sensor-authority-v10-fixture');

afterEach(() => {
  jest.restoreAllMocks();
});

describe('sensor-authority-migration-v10-lib core unit tests', () => {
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
      authorityDb: '/tmp/a.db', backupFile: null, apply: false, verifyForward: false,
      expectedPreflightSha256: null, offlineConfirmation: null, pretty: false
    });
    expect(parseArgs(['--database=/tmp/b.db', '--backup=/tmp/bak.db', '--apply', '--verify-forward', '--expected-preflight-sha256=abc', '--offline-confirmation=xyz', '--pretty'])).toEqual({
      authorityDb: '/tmp/b.db', backupFile: '/tmp/bak.db', apply: true, verifyForward: true,
      expectedPreflightSha256: 'abc', offlineConfirmation: 'xyz', pretty: true
    });
    expect(parseArgs(['--database', '/tmp/b.db', '--backup', '/tmp/bak.db'])).toEqual({
      authorityDb: '/tmp/b.db', backupFile: '/tmp/bak.db', apply: false, verifyForward: false,
      expectedPreflightSha256: null, offlineConfirmation: null, pretty: false
    });
    expect(parseArgs(['--db', '/tmp/c.db', '--backup-file', '/tmp/bak2.db', '--expected-preflight-sha256', 'tok', '--offline-confirmation', 'phrase'])).toEqual({
      authorityDb: '/tmp/c.db', backupFile: '/tmp/bak2.db', apply: false, verifyForward: false,
      expectedPreflightSha256: 'tok', offlineConfirmation: 'phrase', pretty: false
    });
    const origArgv = process.argv;
    process.argv = ['node', 'migrate.js', '--authority-db', '/tmp/default-argv.db'];
    expect(parseArgs()).toEqual({
      authorityDb: '/tmp/default-argv.db', backupFile: null, apply: false, verifyForward: false,
      expectedPreflightSha256: null, offlineConfirmation: null, pretty: false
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
    const { tempDir, dbPath } = createV9Fixture();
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
    const parentDirMockFs = { ...fs, realpathSync: p => p === tempDir ? '/different/canonical/path' : fs.realpathSync(p) };
    expect(() => assertSafePathChain(dbPath, { fs: parentDirMockFs, path })).toThrow(/resolves to a different canonical path/);
    const parentRealpathErrFs = { ...fs, realpathSync: p => { if (p === tempDir) throw new Error('realpath failure'); return fs.realpathSync(p); } };
    expect(() => assertSafePathChain(dbPath, { fs: parentRealpathErrFs, path })).toThrow(/cannot be resolved/);
    const missingFile = path.join(tempDir, 'missing.db');
    expect(assertSafePathChain(missingFile, { allowMissingFile: true })).toEqual({ exists: false, stat: null });
    expect(() => assertSafePathChain(missingFile, { allowMissingFile: false })).toThrow(/must already exist/);
    const fileStatErrFs = { ...fs, lstatSync: p => { if (p === dbPath) { const err = new Error('EACCES mock'); err.code = 'EACCES'; throw err; } return fs.lstatSync(p); } };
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
    const fileRealpathMockFs = { ...fs, realpathSync: p => p === dbPath ? '/different/file.db' : fs.realpathSync(p) };
    expect(() => assertSafePathChain(dbPath, { fs: fileRealpathMockFs, path })).toThrow(/resolves to a different canonical path/);
    const origGetuid = process.getuid;
    try {
      process.getuid = undefined;
      expect(() => assertSafePathChain(dbPath, { expectedFileMode: 0o600 })).not.toThrow();
    } finally {
      process.getuid = origGetuid;
    }
    const rootStatFs = { ...fs, lstatSync: p => { const stat = fs.lstatSync(p); return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { uid: 0 }); } };
    expect(() => assertSafePathChain(dbPath, { fs: rootStatFs, path, expectedFileMode: 0o600 })).not.toThrow();
    try {
      process.getuid = () => 9999;
      expect(() => assertSafePathChain(dbPath, { expectedFileMode: 0o600 })).toThrow(/ownership is untrusted/);
    } finally {
      process.getuid = origGetuid;
    }
    const currentUid = process.getuid();
    const untrustedFileStatFs = {
      ...fs,
      lstatSync: p => {
        const stat = fs.lstatSync(p);
        return p !== dbPath ? stat : Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { uid: currentUid === 1 ? 2 : 1 });
      }
    };
    expect(() => assertSafePathChain(dbPath, { fs: untrustedFileStatFs, path, expectedFileMode: 0o600 })).toThrow(/file ownership is untrusted/);
    const hardLinkPath = path.join(tempDir, 'sensor-authority-hard-link.db');
    fs.linkSync(dbPath, hardLinkPath);
    expect(() => assertSafePathChain(dbPath, { expectedFileMode: 0o600 })).toThrow(/unsafe hard links/);
    fs.unlinkSync(hardLinkPath);
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  test('inspectDatabasePath and inspectBackupPath enforce storage safety and collision bounds', () => {
    const { tempDir, dbPath } = createV9Fixture();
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
    const stagingErrFs = { ...fs, lstatSync: p => { if (p === stagingPath) { const err = new Error('EPERM staging'); err.code = 'EPERM'; throw err; } return fs.lstatSync(p); } };
    expect(() => inspectBackupPath(backupPath, dbPath, { fs: stagingErrFs, path })).toThrow(/Staging path check failed: EPERM staging/);
    fs.rmSync(tempDir, { recursive: true, force: true });
    fs.rmSync(backupDir, { recursive: true, force: true });
  });

  test('computePreflightEvidence rejects invalid V9, unresolved operations, staged capture generations, staged series, held coordinator', () => {
    {
      const { tempDir, dbPath } = createV9Fixture();
      const db = new Database(dbPath);
      db.pragma('user_version = 8');
      expect(() => computePreflightEvidence(db)).toThrow(/Sensor authority schema is not V9/);
      db.close();
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
    {
      const { tempDir, dbPath } = createV9Fixture();
      const db = new Database(dbPath);
      const domain = createSensorAssignmentDomain({ database: db, now: () => 100, randomUUID: () => '11111111-1111-4111-8111-111111111111' });
      const map = domain.getNodeMap('node-1');
      domain.assign({
        operation_id: '11111111-1111-4111-8111-111111111111',
        node_id: 'node-1',
        base_version: map.node_version,
        destination: { channel: 5, terrarium: 'terra-1', name: 'Warm Side', purpose: 'Basking area' }
      });
      expect(() => computePreflightEvidence(db)).toThrow(/staged logical series/);
      db.close();
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
    {
      const { tempDir, dbPath } = createV9Fixture();
      const db = new Database(dbPath);
      const domain = createSensorAssignmentDomain({ database: db, now: () => 100, randomUUID: () => 'op-unres' });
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
      const { tempDir, dbPath } = createV9Fixture();
      const db = new Database(dbPath);
      db.prepare("UPDATE sensor_logical_series SET status='retired' WHERE recorded_label='temp'").run();
      db.prepare("UPDATE sensor_generations SET state='staged' WHERE purpose='capture' AND label='temp'").run();
      expect(() => computePreflightEvidence(db)).toThrow(/staged capture generations/);
      db.close();
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
    for (const phase of ['draining', 'held', 'blocked']) {
      const { tempDir, dbPath } = createV9Fixture({
        afterV9(db) {
          db.prepare('INSERT INTO sensor_writer_coordinator VALUES (1,?,?,?,?,?,?,?,?)').run('op-coord', 'owner-1', 'ingest', 'global', phase, 100, 100, null);
        }
      });
      const db = new Database(dbPath);
      expect(() => computePreflightEvidence(db)).toThrow(/existing writer coordinator/);
      db.close();
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test('coordinator row in any phase blocks apply mode even with offline confirmation phrase and leaves exact V9 state', async () => {
    for (const phase of ['draining', 'held', 'blocked']) {
      const { tempDir, dbPath } = createV9Fixture({
        afterV9(db) {
          db.prepare('INSERT INTO sensor_writer_coordinator VALUES (1,?,?,?,?,?,?,?,?)').run(`op-${phase}`, 'owner-1', 'ingest', 'global', phase, 100, 100, null);
        }
      });
      const backupDir = createSeparateBackupDir();
      const backupPath = path.join(backupDir, `backup-coord-${phase}.db`);

      await expect(migrateSensorAuthorityV10({
        authorityDb: dbPath,
        backupFile: backupPath,
        apply: true,
        expectedPreflightSha256: hex('0'),
        offlineConfirmation: OFFLINE_CONFIRMATION_PHRASE,
        fs, path, Database
      })).rejects.toThrow(/existing writer coordinator/);

      const db = new Database(dbPath, { readonly: true });
      expect(isV10(db)).toBe(false);
      expect(isV9(db)).toBe(true);
      expect(db.pragma('user_version', { simple: true })).toBe(9);
      expect(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sensor_logical_purpose_requests'").get()).toBeUndefined();
      expect(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sensor_logical_purpose_events'").get()).toBeUndefined();
      expect(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sensor_logical_import_applications'").get()).toBeUndefined();
      const seriesColumns = db.prepare("PRAGMA table_info('sensor_logical_series')").all().map(c => c.name);
      expect(seriesColumns).not.toContain('purpose_version');
      validateV9(db);
      db.close();

      fs.rmSync(tempDir, { recursive: true, force: true });
      fs.rmSync(backupDir, { recursive: true, force: true });
    }
  });

  test('computeTableEvidence streams rows with typed SQLite classes and safeBigInts in O(1) memory', () => {
    const { tempDir, dbPath } = createV9Fixture();
    const db = new Database(dbPath);
    db.exec('CREATE TABLE test_types (id INTEGER PRIMARY KEY, int_val INTEGER, real_val REAL, neg_zero REAL, text_val TEXT, blob_val BLOB, null_val TEXT)');
    const insert = db.prepare('INSERT INTO test_types VALUES (?,?,?,?,?,?,?)');
    insert.run(1, 9007199254740993n, 3.14159, -0, 'test text', Buffer.from([0xde, 0xad, 0xbe, 0xef]), null);
    insert.run(2, 42, 0.0, 0, 'more text', Buffer.from([0x01]), null);
    const evidence = computeTableEvidence(db, 'test_types');
    expect(evidence.count).toBe(2);
    expect(evidence.row_root).toHaveLength(64);
    db.exec('CREATE TABLE test_high_rows (id INTEGER PRIMARY KEY, val TEXT)');
    const insertHigh = db.prepare('INSERT INTO test_high_rows VALUES (?,?)');
    db.transaction(() => {
      for (let i = 1; i <= 1000; i += 1) insertHigh.run(i, `row-${i}`);
    })();
    const highEvidence = computeTableEvidence(db, 'test_high_rows');
    expect(highEvidence.count).toBe(1000);
    expect(highEvidence.row_root).toHaveLength(64);
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  test('computeTableEvidence rejects unsupported values and distinguishes negative zero', () => {
    const db = { prepare: () => ({ safeIntegers: jest.fn(), iterate: () => [{ unsupported: true }] }) };
    expect(() => computeTableEvidence(db, 'validated_table')).toThrow(TypeError);
    const fakeDb = value => ({ prepare: () => ({ safeIntegers: jest.fn(), iterate: () => [{ value }] }) });
    expect(computeTableEvidence(fakeDb(-0), 'validated_table').row_root).not.toBe(computeTableEvidence(fakeDb(0), 'validated_table').row_root);
  });

  test('computeRowRoot generates distinct typed hashes and rejects unsupported values', () => {
    const r1 = computeRowRoot([{ val: 42 }]);
    const r2 = computeRowRoot([{ val: 42n }]);
    const r3 = computeRowRoot([{ val: '42' }]);
    const r4 = computeRowRoot([{ val: Buffer.from('42') }]);
    const r5 = computeRowRoot([{ val: null }]);
    const r6 = computeRowRoot([{ val: -0 }]);
    expect(new Set([r1, r2, r3, r4, r5, r6]).size).toBe(6);
    expect(() => computeRowRoot([{ val: true }])).toThrow(TypeError);
  });

  test('retained backup reuse rejects wrong modes and token drift, and returns null when absent', async () => {
    const { tempDir, dbPath } = createV9Fixture();
    const backupDir = createSeparateBackupDir();
    const backupPath = path.join(backupDir, 'retained.db');
    const db = new Database(dbPath, { readonly: true });
    const preflight = computePreflightEvidence(db);
    db.close();
    expect(loadVerifiedBackup(backupPath, dbPath, preflight.preflight_sha256, { fs, path, Database })).toBeNull();
    fs.copyFileSync(dbPath, backupPath);
    fs.chmodSync(backupPath, 0o640);
    expect(() => loadVerifiedBackup(backupPath, dbPath, preflight.preflight_sha256, { fs, path, Database })).toThrow(/Retained backup permissions are not exact/);
    fs.chmodSync(backupPath, 0o600);
    const corruptBakDb = new Database(backupPath);
    corruptBakDb.pragma('user_version = 8');
    corruptBakDb.close();
    fs.chmodSync(backupPath, 0o600);
    expect(() => loadVerifiedBackup(backupPath, dbPath, preflight.preflight_sha256, { fs, path, Database })).toThrow(/Sensor authority schema is not V9/);
    fs.copyFileSync(dbPath, backupPath);
    expect(() => loadVerifiedBackup(backupPath, dbPath, '0'.repeat(64), { fs, path, Database })).toThrow(/Retained backup does not match/);
    expect(loadVerifiedBackup(backupPath, dbPath, preflight.preflight_sha256)).toMatchObject({ verified: true, reused: true, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    fs.rmSync(tempDir, { recursive: true, force: true });
    fs.rmSync(backupDir, { recursive: true, force: true });
  });

  // This real SQLite backup performs staging-file and destination fsyncs under coverage/full-gate host load.
  // Its 30s case budget is a CI scheduling allowance, not a backup performance SLA.
  test('createBackup creates exclusively staged, fsynced, and atomically published snapshot bound to token', async () => {
    const { tempDir, dbPath } = createV9Fixture();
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
    await expect(createBackup(db, `${backupPath}-2.db`, preflight.preflight_sha256, { fs, Database, path })).rejects.toThrow(/Surviving partial backup file exists/);
    fs.rmSync(partialPath);

    const openErrFs = { ...fs, openSync: (p, flags, mode) => { if (typeof p === 'string' && p.endsWith('.partial')) { const err = new Error('EACCES open'); err.code = 'EACCES'; throw err; } return fs.openSync(p, flags, mode); } };
    await expect(createBackup(db, `${backupPath}-3.db`, preflight.preflight_sha256, { fs: openErrFs, Database, path })).rejects.toThrow(/Failed to create staging backup file/);

    const mockInodeReplaceDb = { backup: p => { fs.unlinkSync(p); fs.writeFileSync(p, 'replaced', { mode: 0o600 }); return Promise.resolve(); } };
    await expect(createBackup(mockInodeReplaceDb, `${backupPath}-4.db`, preflight.preflight_sha256, { fs, Database, path })).rejects.toThrow(/Staging backup file inode was replaced/);

    const mockHardLinkDb = { backup: p => { fs.linkSync(p, `${p}.alias`); return Promise.resolve(); } };
    const hardLinkBackupPath = `${backupPath}-hard-link.db`;
    await expect(createBackup(mockHardLinkDb, hardLinkBackupPath, preflight.preflight_sha256, { fs, Database, path })).rejects.toThrow(/Staging backup file has unsafe hard links/);
    fs.unlinkSync(`${hardLinkBackupPath}.partial.alias`);

    const mockNotFileDb = { backup: p => { fs.unlinkSync(p); fs.mkdirSync(p, { mode: 0o700 }); return Promise.resolve(); } };
    await expect(createBackup(mockNotFileDb, `${backupPath}-5.db`, preflight.preflight_sha256, { fs, Database, path })).rejects.toThrow(/Staging backup file is unsafe/);
    fs.rmdirSync(`${backupPath}-5.db.partial`);

    let stagingFd = null;
    let stagingFstatCount = 0;
    const descMismatchFs = {
      ...fs,
      openSync: (...args) => { const fd = fs.openSync(...args); if (typeof args[0] === 'string' && args[0].endsWith('.partial')) stagingFd = fd; return fd; },
      fstatSync: fd => { const orig = fs.fstatSync(fd); return (fd === stagingFd && ++stagingFstatCount === 2) ? { ...orig, ino: orig.ino + 999 } : orig; }
    };
    await expect(createBackup(db, `${backupPath}-6.db`, preflight.preflight_sha256, { fs: descMismatchFs, Database, path })).rejects.toThrow(/Staging backup file descriptor mismatch/);

    let descriptorFd = null;
    let descriptorFstatCount = 0;
    const descHardLinkFs = {
      ...fs,
      openSync: (...args) => { const fd = fs.openSync(...args); if (typeof args[0] === 'string' && args[0].endsWith('.partial')) descriptorFd = fd; return fd; },
      fstatSync: fd => { const stat = fs.fstatSync(fd); return (fd === descriptorFd && ++descriptorFstatCount === 2) ? { ...stat, nlink: 2 } : stat; }
    };
    await expect(createBackup(db, `${backupPath}-descriptor-link.db`, preflight.preflight_sha256, { fs: descHardLinkFs, Database, path })).rejects.toThrow(/descriptor has unsafe hard links/);

    let chmodStagingOpen = 0;
    const chmodCheckFs = {
      ...fs,
      lstatSync: p => {
        const stat = fs.lstatSync(p);
        if (typeof p === 'string' && p.endsWith('.partial') && ++chmodStagingOpen === 1) return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { mode: 0o100777 });
        return stat;
      }
    };
    const bakChmod = await createBackup(db, `${backupPath}-mode.db`, preflight.preflight_sha256, { fs: chmodCheckFs, Database, path });
    expect(bakChmod.verified).toBe(true);

    let finalFd = null;
    const finalInodeFs = {
      ...fs,
      openSync: (...args) => { const fd = fs.openSync(...args); if (args[0] === `${backupPath}-final-inode.db`) finalFd = fd; return fd; },
      fstatSync: fd => { const stat = fs.fstatSync(fd); return fd === finalFd ? { ...stat, ino: stat.ino + 1 } : stat; }
    };
    await expect(createBackup(db, `${backupPath}-final-inode.db`, preflight.preflight_sha256, { fs: finalInodeFs, Database, path })).rejects.toThrow(/Published backup file inode was replaced/);

    let finalHardLinkFd = null;
    const finalHardLinkFs = {
      ...fs,
      openSync: (...args) => { const fd = fs.openSync(...args); if (args[0] === `${backupPath}-final-link.db`) finalHardLinkFd = fd; return fd; },
      fstatSync: fd => { const stat = fs.fstatSync(fd); return fd === finalHardLinkFd ? { ...stat, nlink: 2 } : stat; }
    };
    await expect(createBackup(db, `${backupPath}-final-link.db`, preflight.preflight_sha256, { fs: finalHardLinkFs, Database, path })).rejects.toThrow(/Published backup file has unsafe hard links/);

    function MockVersionCorruptDb(p, opts) {
      const realDb = new Database(p, opts);
      const origPragma = realDb.pragma.bind(realDb);
      realDb.pragma = (str, opt) => str === 'user_version' ? 8 : origPragma(str, opt);
      return realDb;
    }
    await expect(createBackup(db, `${backupPath}-badver.db`, preflight.preflight_sha256, { fs, Database: MockVersionCorruptDb, path })).rejects.toThrow(/user_version is not 9/);

    function MockCheckCorruptDb(p, opts) {
      const realDb = new Database(p, opts);
      const origPragma = realDb.pragma.bind(realDb);
      realDb.pragma = (str, opt) => str === 'quick_check' ? 'corrupt' : origPragma(str, opt);
      return realDb;
    }
    await expect(createBackup(db, `${backupPath}-badcheck.db`, preflight.preflight_sha256, { fs, Database: MockCheckCorruptDb, path })).rejects.toThrow(/integrity check failed/);

    function MockFkCorruptDb(p, opts) {
      const realDb = new Database(p, opts);
      const origPragma = realDb.pragma.bind(realDb);
      realDb.pragma = (str, opt) => str === 'foreign_key_check' ? [{ table: 'sensor_producers' }] : origPragma(str, opt);
      return realDb;
    }
    await expect(createBackup(db, `${backupPath}-badfk.db`, preflight.preflight_sha256, { fs, Database: MockFkCorruptDb, path })).rejects.toThrow(/integrity check failed/);

    function MockV9CorruptDb(p, opts) {
      const realDb = new Database(p, opts);
      const origPrepare = realDb.prepare.bind(realDb);
      realDb.prepare = sql => sql.includes('sqlite_master') ? { all: () => [] } : origPrepare(sql);
      return realDb;
    }
    await expect(createBackup(db, `${backupPath}-badv9.db`, preflight.preflight_sha256, { fs, Database: MockV9CorruptDb, path })).rejects.toThrow(/Backup schema validation failed/);

    await expect(createBackup(db, `${backupPath}-7.db`, '0'.repeat(64), { fs, Database, path })).rejects.toThrow(/Backup preflight token does not match expected preflight token/);
    fs.writeFileSync(`${backupPath}-8.db`, 'collision', { mode: 0o600 });
    await expect(createBackup(db, `${backupPath}-8.db`, preflight.preflight_sha256, { fs, Database, path })).rejects.toThrow(/Backup destination already exists; refusing to overwrite/);
    fs.rmSync(`${backupPath}-8.db`);

    const linkErrFs = {
      ...fs,
      linkSync: () => { const err = new Error('EXDEV error'); err.code = 'EXDEV'; throw err; },
      closeSync: fd => { try { fs.closeSync(fd); } catch (_) {} throw new Error('close error'); }
    };
    await expect(createBackup(db, `${backupPath}-9.db`, preflight.preflight_sha256, { fs: linkErrFs, Database, path })).rejects.toThrow(/Failed to publish backup file/);

    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
    fs.rmSync(backupDir, { recursive: true, force: true });
  }, 30000);

  test('dry-run opens read-only and proves source DB, WAL, and SHM immutability', async () => {
    const { tempDir, dbPath } = createV9Fixture();
    const warmupDb = new Database(dbPath);
    warmupDb.pragma('journal_mode=WAL');
    warmupDb.prepare("INSERT INTO sensor_node_credentials VALUES ('cred-w', 'node-w', 'active', 200, null)").run();
    warmupDb.close();
    verifyPermissions(dbPath);
    const dbBytesBefore = fs.readFileSync(dbPath);
    const walBytesBefore = fs.existsSync(`${dbPath}-wal`) ? fs.readFileSync(`${dbPath}-wal`) : null;
    const shmBytesBefore = fs.existsSync(`${dbPath}-shm`) ? fs.readFileSync(`${dbPath}-shm`) : null;
    const result = await migrateSensorAuthorityV10({ authorityDb: dbPath, apply: false, fs, path, Database });
    expect(result.status).toBe('dry_run_success');
    expect(result.applied).toBe(false);
    expect(result.preflight_sha256).toHaveLength(64);
    expect(fs.readFileSync(dbPath)).toEqual(dbBytesBefore);
    if (walBytesBefore) expect(fs.readFileSync(`${dbPath}-wal`)).toEqual(walBytesBefore);
    if (shmBytesBefore) expect(fs.readFileSync(`${dbPath}-shm`)).toEqual(shmBytesBefore);
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

});
