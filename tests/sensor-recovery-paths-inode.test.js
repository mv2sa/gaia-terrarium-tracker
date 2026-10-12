'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  resolveRecoveryTarget,
  allocateRecoveryPartial,
  publishRecoveryTarget,
  inspectRecoveryTarget,
  TARGET_ALLOCATION_FILENAME
} = require('../lib/sensor-recovery-paths');
const {
  pinPrivateFile,
  assertPrivateDescriptor,
  assertPinnedPath,
  closePins,
  captureFileSeal,
  matchesFileSeal,
  captureDataFingerprint,
  assertDataFingerprint
} = require('../lib/sensor-recovery-paths-pin');

describe('recovery descriptor pins prevent same-path inode ABA', () => {
  let root;
  let target;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'recovery-inode-pin-'));
    fs.chmodSync(root, 0o700);
    for (const name of ['recovery', 'authority', 'notes', 'auth']) {
      fs.mkdirSync(path.join(root, name), { mode: 0o700 });
    }
    target = resolveRecoveryTarget({
      recoveryRoot: path.join(root, 'recovery'), recoveryId: 'e'.repeat(32),
      archiveSha256: 'f'.repeat(64), jobId: '11111111-1111-4111-8111-111111111111',
      protectedRoots: {
        authorityDir: path.join(root, 'authority'), notesDir: path.join(root, 'notes'),
        authDir: path.join(root, 'auth')
      }
    });
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  function trackingFs() {
    const trackedPaths = new Set([target.partialPath, target.dbPath, path.join(target.targetDir, TARGET_ALLOCATION_FILENAME)]);
    const openFds = new Set();
    return {
      openFds,
      fs: {
        ...fs,
        openSync(filePath, ...args) {
          const fd = fs.openSync(filePath, ...args);
          if (trackedPaths.has(filePath)) openFds.add(fd);
          return fd;
        },
        closeSync(fd) {
          openFds.delete(fd);
          return fs.closeSync(fd);
        }
      }
    };
  }

  function replaceBare(filePath, replacement) {
    fs.unlinkSync(filePath);
    fs.writeFileSync(filePath, replacement, { mode: 0o600 });
  }

  test.each([false, true])('linkpair fsyncs validator writes before cleanup (failure=%s)', async failSync => {
    const allocation = allocateRecoveryPartial({ target, content: 'initial database' });
    fs.linkSync(target.partialPath, target.dbPath);
    const { fs: fsImpl, openFds } = trackingFs();
    const inode = fs.statSync(target.dbPath).ino;
    let validated = false;
    let dataSyncs = 0;
    fsImpl.fsyncSync = fd => {
      if (validated && fs.fstatSync(fd).isFile() && fs.fstatSync(fd).ino === inode) {
        dataSyncs += 1;
        expect(fs.existsSync(target.partialPath)).toBe(true);
        if (failSync) throw Object.assign(new Error('injected data fsync uncertainty'), { code: 'EIO' });
      }
      fs.fsyncSync(fd);
    };
    const operation = publishRecoveryTarget({ target, allocationToken: allocation.allocationToken, fs: fsImpl,
      validateExisting: async (file, expected) => {
        fs.writeFileSync(file, 'validated checkpoint bytes');
        expect(fs.statSync(file).ino).toBe(inode);
        validated = true;
        return { valid: true, ...expected };
      } });
    if (failSync) {
      await expect(operation).rejects.toMatchObject({ code: 'SENSOR_RECOVERY_FSYNC_UNCERTAIN' });
      expect(fs.existsSync(target.partialPath)).toBe(true);
      expect(fs.existsSync(path.join(target.targetDir, TARGET_ALLOCATION_FILENAME))).toBe(true);
    } else {
      expect((await operation).status).toBe('verified_existing');
      expect(fs.existsSync(target.partialPath)).toBe(false);
    }
    expect(dataSyncs).toBe(1);
    expect(fs.readFileSync(target.dbPath, 'utf8')).toBe('validated checkpoint bytes');
    expect(openFds.size).toBe(0);
  });

  test('rejects unlink/recreate of partial while async validation is pending and closes all pins', async () => {
    allocateRecoveryPartial({ target, content: 'owned original' });
    const { fs: fsImpl, openFds } = trackingFs();
    const old = fs.lstatSync(target.partialPath);
    await expect(publishRecoveryTarget({
      target, fs: fsImpl,
      validatePartial: async (_file, expected) => {
        replaceBare(target.partialPath, 'foreign replacement');
        const replacement = fs.lstatSync(target.partialPath);
        expect(replacement.ino).not.toBe(old.ino);
        return { valid: true, ...expected };
      }
    })).rejects.toMatchObject({ code: 'SENSOR_RECOVERY_STORAGE_INSECURE' });
    expect(fs.readFileSync(target.partialPath, 'utf8')).toBe('foreign replacement');
    expect(fs.existsSync(target.dbPath)).toBe(false);
    expect(openFds.size).toBe(0);
  });

  test('rejects unlink/recreate of existing target while validation is pending and closes its pin', async () => {
    fs.writeFileSync(target.dbPath, 'owned database', { mode: 0o600 });
    const { fs: fsImpl, openFds } = trackingFs();
    const old = fs.lstatSync(target.dbPath);
    await expect(publishRecoveryTarget({
      target, fs: fsImpl,
      validateExisting: async (_file, expected) => {
        replaceBare(target.dbPath, 'foreign database');
        expect(fs.lstatSync(target.dbPath).ino).not.toBe(old.ino);
        return { valid: true, ...expected };
      }
    })).rejects.toMatchObject({ code: 'SENSOR_RECOVERY_STORAGE_INSECURE' });
    expect(fs.readFileSync(target.dbPath, 'utf8')).toBe('foreign database');
    expect(openFds.size).toBe(0);
  });

  test('accepts legitimate same-inode writes performed by the positive validator', async () => {
    fs.writeFileSync(target.dbPath, 'initial SQLite bytes', { mode: 0o600 });
    const before = fs.lstatSync(target.dbPath);
    const result = await publishRecoveryTarget({
      target,
      validateExisting: async (file, expected) => {
        fs.writeFileSync(file, 'validator checkpoint bytes');
        expect(fs.lstatSync(file).ino).toBe(before.ino);
        return { valid: true, ...expected };
      }
    });
    expect(result.status).toBe('verified_existing');
    expect(fs.readFileSync(target.dbPath, 'utf8')).toBe('validator checkpoint bytes');
    expect(inspectRecoveryTarget({ target }).status).toBe('published');
  });

  test('final seal invalidates inspection after an ordinary post-publication modification', async () => {
    allocateRecoveryPartial({ target, content: 'validated bytes' });
    await publishRecoveryTarget({
      target,
      validatePartial: async (_file, expected) => ({ valid: true, ...expected })
    });
    expect(inspectRecoveryTarget({ target }).status).toBe('published');
    fs.appendFileSync(target.dbPath, ' later change');
    expect(inspectRecoveryTarget({ target }).status).toBe('unverified');
  });

  test('descriptor and seal helpers fail closed and attempt every descriptor close', () => {
    const probePath = path.join(root, 'helper-probe');
    fs.writeFileSync(probePath, 'probe', { mode: 0o600 });
    const expected = fs.statSync(probePath);
    const pinnedFs = { ...fs, openSync: () => 77, fstatSync: () => expected, closeSync: jest.fn() };
    expect(() => assertPrivateDescriptor(pinnedFs, 77, expected.dev, expected.ino + 1, 1, 'probe'))
      .toThrow(/descriptor is unsafe/);

    for (const code of ['ELOOP', 'ENOENT']) {
      const openErrorFs = { ...fs, openSync: () => { const error = new Error(code); error.code = code; throw error; } };
      expect(() => pinPrivateFile(openErrorFs, probePath, expected.dev, expected.ino, 1, 'probe'))
        .toThrow(/path changed or is unsafe/);
    }
    const otherOpenError = new Error('EACCES');
    const openErrorFs = { ...fs, openSync: () => { throw otherOpenError; } };
    expect(() => pinPrivateFile(openErrorFs, probePath, expected.dev, expected.ino, 1, 'probe')).toThrow(otherOpenError);
    const emptyOpenErrorFs = { ...fs, openSync: () => { throw null; } };
    expect(() => pinPrivateFile(emptyOpenErrorFs, probePath, expected.dev, expected.ino, 1, 'probe')).toThrow();
    const failedDescriptorFs = {
      ...fs,
      openSync: () => 78,
      fstatSync: () => { throw new Error('bad fd'); },
      closeSync: jest.fn()
    };
    expect(() => pinPrivateFile(failedDescriptorFs, probePath, expected.dev, expected.ino, 1, 'probe'))
      .toThrow(/descriptor is inaccessible/);
    expect(failedDescriptorFs.closeSync).toHaveBeenCalledWith(78);

    const invalidStat = Object.assign(Object.create(expected), { nlink: expected.nlink + 1 });
    for (const label of ['Database', 'Partial', 'Allocation sidecar']) {
      expect(() => assertPinnedPath({ ...fs, fstatSync: () => invalidStat }, probePath,
        { fd: 1, label }, 1)).toThrow(/path no longer names its pinned file/);
    }

    const closeCalls = [];
    expect(() => closePins({
      closeSync: fd => { closeCalls.push(fd); if (fd === 1) throw new Error('close failed'); }
    }, [{ fd: 1 }, { fd: 2 }])).toThrow('close failed');
    expect(closeCalls).toEqual([1, 2]);
    expect(() => closePins({ closeSync: () => { throw new Error('still try remaining closes'); } },
      [{ fd: 3 }, { fd: 4 }])).toThrow('still try remaining closes');
    closePins({ closeSync: jest.fn() }, [{ fd: null }]);

    const noStatFs = { ...fs, lstatSync: () => { throw new Error('gone'); } };
    expect(captureFileSeal(noStatFs, probePath, expected.dev, expected.ino, 1)).toBeNull();
    expect(matchesFileSeal(noStatFs, probePath, { dev: String(expected.dev), ino: String(expected.ino), nlink: '1' })).toBe(false);
    expect(matchesFileSeal(fs, probePath, null)).toBe(false);
    expect(captureFileSeal(fs, probePath, expected.dev, expected.ino + 1, 1)).toBeNull();
    const validSeal = captureFileSeal(fs, probePath, expected.dev, expected.ino, 1);
    expect(matchesFileSeal(fs, probePath, validSeal)).toBe(true);
    expect(matchesFileSeal(fs, probePath, { ...validSeal, nlink: '2' })).toBe(false);
    const incompleteStat = Object.assign({
      ...fs.lstatSync(probePath, { bigint: true }),
      isSymbolicLink: () => false,
      isFile: () => true
    }, {
      mtimeNs: undefined, ctimeNs: undefined, birthtimeNs: undefined
    });
    const incompleteFs = { ...fs, lstatSync: () => incompleteStat };
    const incompleteSeal = captureFileSeal(incompleteFs, probePath, expected.dev, expected.ino, 1);
    expect(incompleteSeal.mtimeNs).toBeNull();
    expect(matchesFileSeal(incompleteFs, probePath, incompleteSeal)).toBe(true);

    const descriptor = fs.openSync(probePath, 'r+');
    try {
      const fingerprint = captureDataFingerprint(fs, descriptor);
      assertDataFingerprint(fs, { fd: descriptor, label: 'probe' }, fingerprint);
      fs.writeSync(descriptor, ' changed');
      expect(() => assertDataFingerprint(fs, { fd: descriptor, label: 'probe' }, fingerprint))
        .toThrow(/contents changed after validation/);
    } finally {
      fs.closeSync(descriptor);
    }
    const sparseStat = { size: 1n, mtimeNs: undefined, mtimeMs: 2, mode: 3n, uid: 4n };
    expect(captureDataFingerprint({ fstatSync: () => sparseStat }, 1)).toEqual({
      size: '1', mtimeNs: null, mtimeMs: '2', mode: '3', uid: '4'
    });
  });

  test('after-fsync callback mutation is rejected before reporting publication', async () => {
    allocateRecoveryPartial({ target, content: 'validated bytes' });
    await expect(publishRecoveryTarget({
      target,
      validatePartial: async (_file, expected) => ({ valid: true, ...expected }),
      step: name => {
        if (name === 'after-fsync') fs.appendFileSync(target.dbPath, ' callback mutation');
      }
    })).rejects.toMatchObject({ code: 'SENSOR_RECOVERY_STORAGE_INSECURE' });
    expect(fs.readFileSync(target.dbPath, 'utf8')).toBe('validated bytes callback mutation');
  });
});
