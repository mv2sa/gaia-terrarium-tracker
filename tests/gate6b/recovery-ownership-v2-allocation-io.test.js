'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { resolveRecoveryTarget, allocateRecoveryPartial, TARGET_ALLOCATION_FILENAME,
  TARGET_ALLOCATION_ANCHOR_FILENAME } = require('../../lib/sensor-recovery-paths');
const { loadAllocationSidecar, cleanTransientPartialCore, allocateRecoveryPartialCore,
  assertOwnedAllocationSidecar, persistAllocationSidecar } = require('../../lib/sensor-recovery-paths-allocation');

describe('V2 allocation core late-I/O defenses', () => {
  let root;
  let target;
  let record;
  const token = 'v2-allocation-io-token';
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-allocation-io-'));
    fs.chmodSync(root, 0o700);
    for (const name of ['recovery', 'authority', 'notes', 'auth']) fs.mkdirSync(path.join(root, name), { mode: 0o700 });
    const options = { recoveryRoot: path.join(root, 'recovery'), recoveryId: '5'.repeat(32),
      jobId: '11111111-2222-4333-8444-555566667777', archiveSha256: 'c'.repeat(64),
      protectedRoots: { authorityDir: path.join(root, 'authority'), notesDir: path.join(root, 'notes'), authDir: path.join(root, 'auth') } };
    target = resolveRecoveryTarget(options);
    allocateRecoveryPartial({ target, allocationToken: token, content: 'owned allocation bytes' });
    const dir = fs.statSync(target.targetDir);
    record = { ...options, targetDir: target.targetDir, targetDirDev: dir.dev, targetDirIno: dir.ino,
      partialPath: target.partialPath, dbPath: target.dbPath,
      anchorPath: path.join(target.targetDir, TARGET_ALLOCATION_ANCHOR_FILENAME),
      allocationPath: path.join(target.targetDir, TARGET_ALLOCATION_FILENAME), sidecarDev: null, sidecarIno: null,
      sidecarSeal: null, allocation: null };
    record.allocation = loadAllocationSidecar(record, fs, token);
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  function retained() {
    expect(fs.readFileSync(record.anchorPath, 'utf8')).toBe('owned allocation bytes');
    expect(fs.existsSync(record.allocationPath)).toBe(true);
  }

  test('anchor-only cleanup retires only the token-bound inode and metadata', () => {
    fs.unlinkSync(record.partialPath);
    expect(cleanTransientPartialCore(record, { allocationToken: token, fsImpl: fs })).toBe(true);
    expect(fs.existsSync(record.anchorPath)).toBe(false);
    expect(fs.existsSync(record.allocationPath)).toBe(false);
    expect(fs.existsSync(record.dbPath)).toBe(false);
  });

  test('an anchor-only cleanup retries safely after the first unlink durability barrier fails', () => {
    const io = { ...fs, fsyncSync: fd => {
      if (fs.fstatSync(fd).isDirectory()) throw Object.assign(new Error('injected directory uncertainty'), { code: 'EIO' });
      fs.fsyncSync(fd);
    } };
    expect(() => cleanTransientPartialCore(record, { allocationToken: token, fsImpl: io })).toThrow(/uncertainty/);
    expect(fs.existsSync(record.partialPath)).toBe(false);
    retained();
    expect(cleanTransientPartialCore(record, { allocationToken: token, fsImpl: fs })).toBe(true);
    expect(fs.existsSync(record.anchorPath)).toBe(false);
    expect(fs.existsSync(record.allocationPath)).toBe(false);
  });

  test('orphan loading does not suppress a late final-name I/O failure', () => {
    fs.unlinkSync(record.partialPath);
    let seen = 0;
    const fault = Object.assign(new Error('injected second final lookup failure'), { code: 'EIO' });
    const io = { ...fs, lstatSync: (file, ...args) => {
      if (file === record.dbPath && ++seen === 2) throw fault;
      return fs.lstatSync(file, ...args);
    } };
    expect(() => loadAllocationSidecar(record, io, token)).toThrow(fault);
    retained();
  });

  test('the loader refuses a late final-name I/O failure when the partial is still present', () => {
    const fault = Object.assign(new Error('injected final lookup failure'), { code: 'EIO' });
    const io = { ...fs, lstatSync: (file, ...args) => {
      if (file === record.dbPath) throw fault;
      return fs.lstatSync(file, ...args);
    } };
    expect(() => loadAllocationSidecar(record, io, token)).toThrow(fault);
    retained();
  });

  test.each(['token', 'inode'])('allocation cannot fall through and replace retained %s ownership', field => {
    if (field === 'token') {
      expect(() => allocateRecoveryPartialCore(record, { allocationToken: null, content: '', fsImpl: fs })).toThrow(/residue/);
    } else {
      let seen = 0;
      const io = { ...fs, lstatSync: (file, ...args) => {
        const stat = fs.lstatSync(file, ...args);
        if (file === record.partialPath && ++seen === 2) return Object.assign(Object.create(stat), { ino: stat.ino + 1 });
        return stat;
      } };
      expect(() => allocateRecoveryPartialCore(record, { allocationToken: token, content: '', fsImpl: io })).toThrow(/residue/);
    }
    retained();
  });

  test('absence checks preserve unexpected I/O failures instead of treating them as empty storage', () => {
    fs.unlinkSync(record.partialPath); fs.unlinkSync(record.anchorPath); fs.unlinkSync(record.allocationPath);
    record.allocation = null; record.sidecarDev = null; record.sidecarIno = null; record.sidecarSeal = null;
    let partialCalls = 0;
    const fault = Object.assign(new Error('late pre-allocation lookup failure'), { code: 'EIO' });
    const io = { ...fs, lstatSync: (file, ...args) => {
      if (file === record.partialPath && ++partialCalls === 1) throw fault;
      return fs.lstatSync(file, ...args);
    } };
    expect(() => allocateRecoveryPartialCore(record, { allocationToken: token, content: '', fsImpl: io })).toThrow(fault);
    expect(fs.existsSync(record.partialPath)).toBe(false);
  });

  test('cleanup refuses uncommitted residue and preserves an otherwise empty directory', () => {
    fs.unlinkSync(record.allocationPath);
    expect(() => cleanTransientPartialCore(record, { allocationToken: token, fsImpl: fs })).toThrow(/Uncommitted allocation residue/);
    fs.unlinkSync(record.partialPath); fs.unlinkSync(record.anchorPath);
    expect(cleanTransientPartialCore(record, { allocationToken: token, fsImpl: fs })).toBe(false);
  });

  test('a missing partial found at the final cleanup read is reconciled through its still-owned anchor', () => {
    let seen = 0;
    const io = { ...fs, lstatSync: (file, ...args) => {
      if (file === record.partialPath && ++seen === 2) fs.unlinkSync(file);
      return fs.lstatSync(file, ...args);
    } };
    expect(cleanTransientPartialCore(record, { allocationToken: token, fsImpl: io })).toBe(true);
    expect(fs.existsSync(record.anchorPath)).toBe(false);
    expect(fs.existsSync(record.allocationPath)).toBe(false);
  });

  test('cleanup requires explicit authorization even when a warm record knows the token', () => {
    expect(() => cleanTransientPartialCore(record, { allocationToken: null, fsImpl: fs })).toThrow(/Explicit matching token/);
    retained();
  });

  test.each(['type', 'mode', 'owner', 'links'])('late partial %s drift blocks core cleanup after metadata preflight', kind => {
    let seen = 0;
    const io = { ...fs, lstatSync: (file, ...args) => {
      const stat = fs.lstatSync(file, ...args);
      if (file === record.partialPath && ++seen === 2) {
        const overrides = kind === 'type' ? { isFile: () => false } : kind === 'mode' ? { mode: stat.mode | 0o044 } :
          kind === 'owner' ? { uid: stat.uid + 1 } : { nlink: stat.nlink + 1 };
        return Object.assign(Object.create(stat), overrides);
      }
      return stat;
    } };
    expect(() => cleanTransientPartialCore(record, { allocationToken: token, fsImpl: io }))
      .toThrow(expect.objectContaining({ code: 'SENSOR_RECOVERY_STORAGE_INSECURE' }));
    retained();
    expect(fs.existsSync(record.partialPath)).toBe(true);
  });

  test.each(['partial', 'final', 'sidecar'])('late %s lookup I/O failure never permits cleanup', item => {
    const file = item === 'partial' ? record.partialPath : item === 'final' ? record.dbPath : record.allocationPath;
    let seen = 0;
    const fault = Object.assign(new Error('injected lookup failure'), { code: 'EIO' });
    const io = { ...fs, lstatSync: (name, ...args) => {
      if (name === file && ++seen === (item === 'partial' ? 2 : 1)) throw fault;
      return fs.lstatSync(name, ...args);
    } };
    expect(() => cleanTransientPartialCore(record, { allocationToken: token, fsImpl: io })).toThrow(fault);
    retained();
  });

  test('same-inode sidecar mutation is detected against retained control evidence', () => {
    const text = fs.readFileSync(record.allocationPath, 'utf8');
    fs.writeFileSync(record.allocationPath, text + ' ');
    expect(() => assertOwnedAllocationSidecar(record, fs)).toThrow(/changed since ownership was retained/);
    retained();
  });

  test('sidecar ownership bootstraps a missing in-memory seal but rejects a failed fresh seal', () => {
    record.sidecarSeal = null;
    assertOwnedAllocationSidecar(record, fs);
    expect(record.sidecarSeal).not.toBeNull();
    let captures = 0;
    const io = { ...fs, lstatSync: (file, options) => {
      const stat = fs.lstatSync(file, options);
      if (file === record.allocationPath && options?.bigint && ++captures === 2) {
        return Object.assign(Object.create(stat), { nlink: 2n });
      }
      return stat;
    } };
    expect(() => assertOwnedAllocationSidecar(record, io)).toThrow(/could not be sealed/);
    retained();
  });

  test('reuse does not suppress a late partial lookup failure', () => {
    let seen = 0;
    const fault = Object.assign(new Error('late partial reuse failure'), { code: 'EIO' });
    const io = { ...fs, lstatSync: (file, ...args) => {
      if (file === record.partialPath && ++seen === 2) throw fault;
      return fs.lstatSync(file, ...args);
    } };
    expect(() => allocateRecoveryPartialCore(record, { allocationToken: token, content: '', fsImpl: io })).toThrow(fault);
    retained();
  });

  test.each(['final', 'anchor'])('late %s I/O after partial unlink retains all remaining evidence', item => {
    let barrierPassed = false;
    const fault = Object.assign(new Error('late cleanup read failure'), { code: 'EACCES' });
    const io = { ...fs,
      fsyncSync: fd => { fs.fsyncSync(fd); if (fs.fstatSync(fd).isDirectory()) barrierPassed = true; },
      lstatSync: (file, ...args) => {
        if (barrierPassed && file === (item === 'final' ? record.dbPath : record.anchorPath)) throw fault;
        return fs.lstatSync(file, ...args);
      }
    };
    expect(() => cleanTransientPartialCore(record, { allocationToken: token, fsImpl: io })).toThrow(fault);
    expect(fs.existsSync(record.partialPath)).toBe(false);
    retained();
    expect(cleanTransientPartialCore(record, { allocationToken: token, fsImpl: fs })).toBe(true);
  });

  test('metadata-only residue cannot become an allocation; absent data with an incorrect token is never repaired', () => {
    fs.unlinkSync(record.partialPath);
    fs.unlinkSync(record.anchorPath);
    record.allocation = null;
    expect(() => allocateRecoveryPartialCore(record, { allocationToken: token, content: '', fsImpl: fs }))
      .toThrow(/Metadata-only allocation/);
    expect(fs.existsSync(record.allocationPath)).toBe(true);
  });

  test('allocation rechecks reject wrong anchor link evidence before repairing an absent partial', () => {
    fs.unlinkSync(record.partialPath);
    let seen = 0;
    const io = { ...fs, lstatSync: (file, ...args) => {
      const stat = fs.lstatSync(file, ...args);
      if (file === record.anchorPath && ++seen === 2) return Object.assign(Object.create(stat), { nlink: 2 });
      return stat;
    } };
    expect(() => allocateRecoveryPartialCore(record, { allocationToken: token, content: '', fsImpl: io }))
      .toThrow(/cannot be rebound or replaced/);
    retained();
    expect(fs.existsSync(record.partialPath)).toBe(false);
  });

  test('an unsealable newly persisted sidecar fails closed and closes creation descriptors', () => {
    fs.unlinkSync(record.allocationPath);
    record.sidecarDev = null; record.sidecarIno = null; record.sidecarSeal = null;
    const descriptors = new Set();
    const io = { ...fs,
      openSync: (...args) => { const fd = fs.openSync(...args); descriptors.add(fd); return fd; },
      closeSync: fd => { descriptors.delete(fd); fs.closeSync(fd); },
      lstatSync: (file, options) => {
        const stat = fs.lstatSync(file, options);
        if (file === record.allocationPath && options?.bigint) return Object.assign(Object.create(stat), { nlink: 2n });
        return stat;
      }
    };
    expect(() => persistAllocationSidecar(record, record.allocation, io)).toThrow(/could not be sealed/);
    expect(descriptors.size).toBe(0);
    retained();
  });
});
