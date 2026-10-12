'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const files = require('../../lib/sensor-recovery-runtime/files');
const { transitionRecoveryEpoch } = require('../../lib/sensor-recovery-runtime/epoch');
const { createSensorRecoveryReadinessMiddleware } = require('../../lib/sensor-recovery-runtime/router');
const { createRecoveryRuntimeSchema } = require('../../lib/sensor-recovery-runtime/schema');
const { initRecoveryEpoch } = require('../../lib/sensor-recovery-runtime/epoch');
const { markReady } = require('../../lib/sensor-recovery-runtime/replay');
const { recoveryTailReport } = require('../../lib/sensor-recovery-runtime/readiness');
const { prepareRecovery: rawPrepareRecovery } = require('../../lib/sensor-recovery-runtime/prepare');
const { loadSecretKey } = require('../../lib/sensor-recovery-runtime/attest');

function statWith(stat, fields) {
  const copy = Object.create(Object.getPrototypeOf(stat));
  Object.assign(copy, stat, fields);
  return copy;
}

describe('R1 coverage: filesystem failures and terminal epoch', () => {
  let root;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'r1-cov-files-'));
    fs.chmodSync(root, 0o700);
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  test('private directory and destination reject malformed and uninspectable paths', () => {
    expect(() => files.assertPrivateDirectory('relative')).toThrow(/absolute and normalized/);
    expect(files.assertPrivateDirectory(root)).toMatchObject({ uid: process.getuid() });
    expect(() => files.assertPrivateDestination('relative/file')).toThrow(/absolute and normalized/);
    const target = path.join(root, 'candidate');
    const identity = files.assertPrivateDirectory(root, fs);
    expect(() => files.assertDirectoryIdentity(root, { ...identity, ino: identity.ino + 1 }))
      .toThrow(/identity changed during file operation/);
    expect(files.assertPrivateDestination(target, fs)).toMatchObject({ uid: process.getuid() });
    fs.writeFileSync(target, 'foreign', { mode: 0o600 });
    expect(files.assertPrivateRegularFile(target).isFile()).toBe(true);
    expect(() => files.assertPrivateDestination(target, fs)).toThrow(/must not already exist/);
    const blockedFs = Object.create(fs);
    blockedFs.lstatSync = candidate => {
      if (candidate === target) throw Object.assign(new Error('inspection denied'), { code: 'EACCES' });
      return fs.lstatSync(candidate);
    };
    expect(() => files.assertPrivateDestination(target, blockedFs)).toThrow(/inspection denied/);
    const stat = fs.lstatSync(root);
    expect(() => files.assertPrivateRegularFile(root, fs)).toThrow(/owned regular single-link file/);
    expect(() => files.assertPrivateRegularFile(target, fs, { dev: stat.dev + 1 })).toThrow(/owned regular single-link file/);
  });

  test('exclusive allocation rejects invalid descriptor metadata and leaves uncertain files untouched', () => {
    const target = path.join(root, 'invalid-open');
    const invalidStatFs = Object.create(fs);
    invalidStatFs.fstatSync = fd => {
      const stat = fs.fstatSync(fd);
      return { ...stat, isFile: () => false };
    };
    expect(() => files.createExclusivePrivateFile(target, invalidStatFs)).toThrow(/private single-link ownership/);
    expect(fs.existsSync(target)).toBe(false);

    const unreadableTarget = path.join(root, 'unknown-open');
    const unreadableFs = Object.create(fs);
    unreadableFs.fstatSync = () => { throw new Error('descriptor inspection denied'); };
    expect(() => files.createExclusivePrivateFile(unreadableTarget, unreadableFs)).toThrow(/descriptor inspection denied/);
    expect(fs.existsSync(unreadableTarget)).toBe(true);

    const racedDirectoryPath = path.join(root, 'directory-race');
    let directoryChecks = 0;
    const movedDirectoryFs = Object.create(fs);
    movedDirectoryFs.lstatSync = candidate => {
      const stat = fs.lstatSync(candidate);
      if (candidate === root && ++directoryChecks === 2) return statWith(stat, { ino: stat.ino + 1 });
      return stat;
    };
    expect(() => files.createExclusivePrivateFile(racedDirectoryPath, movedDirectoryFs))
      .toThrow(/directory identity changed/);
    expect(fs.existsSync(racedDirectoryPath)).toBe(false);
  });

  test('fresh secret read rejects a descriptor whose inode changed after lstat', () => {
    const secret = path.join(root, 'candidate.key');
    fs.writeFileSync(secret, Buffer.alloc(32, 0x5a), { mode: 0o600, flag: 'wx' });
    const racingFs = Object.create(fs);
    racingFs.fstatSync = fd => {
      const stat = fs.fstatSync(fd);
      return statWith(stat, { dev: stat.dev + 1 });
    };
    expect(() => files.readFreshSecret(secret, { fs: racingFs })).toThrow(/identity or permissions changed/);

    const noFollowFs = Object.create(fs);
    Object.defineProperty(noFollowFs, 'constants', { value: { ...fs.constants, O_NOFOLLOW: 0 } });
    expect(files.readFreshSecret(secret, { fs: noFollowFs })).toEqual(Buffer.alloc(32, 0x5a));
    expect(files.readFreshSecret(secret)).toEqual(Buffer.alloc(32, 0x5a));
  });

  test('private file operations support string bytes, idempotent exact replay, and missing fchmod', () => {
    const target = path.join(root, 'string-artifact');
    expect(files.writeExclusivePrivateFile(target, 'artifact', fs)).toBe(true);
    expect(files.writeExclusivePrivateFile(target, 'artifact', fs)).toBe(true);
    expect(() => files.writeExclusivePrivateFile(target, 'artifacT', fs)).toThrow(/differs; refusing overwrite/);
    const noFchmodFs = Object.create(fs);
    noFchmodFs.fchmodSync = undefined;
    Object.defineProperty(noFchmodFs, 'constants', { value: { ...fs.constants, O_NOFOLLOW: 0 } });
    const allocatedPath = path.join(root, 'no-fchmod');
    const allocation = files.createExclusivePrivateFile(allocatedPath, noFchmodFs);
    expect(fs.statSync(allocatedPath).mode & 0o777).toBe(0o600);
    fs.closeSync(allocation.fd);
    fs.unlinkSync(allocatedPath);
    const defaultFsPath = path.join(root, 'default-fs');
    expect(files.writeExclusivePrivateFile(defaultFsPath, Buffer.from('default'))).toBe(true);
    const descriptor = files.createExclusivePrivateFile(path.join(root, 'default-allocation'));
    fs.closeSync(descriptor.fd);
    fs.unlinkSync(path.join(root, 'default-allocation'));
  });

  test('ready epoch has no forward transition', () => {
    const readyDb = {
      prepare: () => ({ get: () => ({ epoch_id: 1, phase: 'ready', updated_at_ms: 100 }) })
    };
    expect(() => transitionRecoveryEpoch(readyDb, 'activated'))
      .toThrow(/Invalid forward transition from ready to activated; expected none \(terminal\)/);
  });

  test('READY transition refuses a materialized epoch before activation', () => {
    const db = new Database(':memory:');
    createRecoveryRuntimeSchema(db);
    initRecoveryEpoch(db, { now: 100 });
    expect(() => markReady({ r1: db })).toThrow(/Cannot mark recovery ready from phase 'materialized'/);
    expect(db.prepare('SELECT phase FROM sensor_recovery_epoch WHERE epoch_id=1').get().phase).toBe('materialized');
    db.close();
    const uninitialized = new Database(':memory:');
    createRecoveryRuntimeSchema(uninitialized);
    expect(() => markReady({ r1: uninitialized })).toThrow(/Cannot mark recovery ready from phase 'uninitialized'/);
    uninitialized.close();
  });

  test('prepare rejects an omitted options object before database access', () => {
    expect(() => rawPrepareRecovery()).toThrow(/Database handle must be provided to prepareRecovery/);
    const db = new Database(':memory:');
    createRecoveryRuntimeSchema(db);
    expect(() => rawPrepareRecovery({ r1: db, ownerInput: {}, authDir: root }))
      .toThrow(/Cannot prepare recovery from epoch phase 'uninitialized'/);
    initRecoveryEpoch(db, { now: 100 });
    transitionRecoveryEpoch(db, 'prepared', { now: 101 });
    transitionRecoveryEpoch(db, 'staged', { now: 102 });
    expect(() => rawPrepareRecovery({ r1: db, ownerInput: {}, authDir: root }))
      .toThrow(/Cannot prepare recovery from epoch phase 'staged'/);
    db.close();
  });

  test('readiness middleware invokes next only for the ready recovery epoch', () => {
    const response = { status: code => { response.statusCode = code; return response; },
      json: body => { response.body = body; return response; } };
    const readyDb = { prepare: () => ({ get: () => ({ epoch_id: 1, phase: 'ready', updated_at_ms: 100 }) }) };
    let called = false;
    createSensorRecoveryReadinessMiddleware({ enabled: true, r1: readyDb })({}, response, () => { called = true; });
    expect(called).toBe(true);
    expect(response.statusCode).toBeUndefined();
  });

  test('tail report fails readiness closed when a schema-valid R1 has no activation proof', () => {
    const db = new Database(':memory:');
    createRecoveryRuntimeSchema(db);
    const report = recoveryTailReport(db);
    expect(report.complete).toBe(false);
    expect(report.prefix.complete).toBe(true);
    expect(report.activation_complete).toBe(false);
    expect(report.logical_metadata_verified).toBe(false);
    db.close();
  });

  test('secret loader refuses a dependency that returns text instead of descriptor bytes', () => {
    const auth = path.join(root, 'auth');
    fs.mkdirSync(auth, { mode: 0o700 });
    fs.writeFileSync(path.join(auth, 'cred.key'), Buffer.alloc(32, 0x11), { mode: 0o600, flag: 'wx' });
    expect(loadSecretKey(auth, 'cred')).toEqual(Buffer.alloc(32, 0x11));
    const textReadFs = Object.create(fs);
    textReadFs.readFileSync = descriptor => typeof descriptor === 'number'
      ? 'x'.repeat(32)
      : fs.readFileSync(descriptor);
    expect(() => loadSecretKey(auth, 'cred', textReadFs)).toThrow(/must be exactly 32 bytes/);
  });

});
