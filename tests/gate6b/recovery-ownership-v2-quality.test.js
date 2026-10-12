'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  resolveRecoveryTarget, allocateRecoveryPartial, publishRecoveryTarget, runRecoveryExternal,
  withRecoveryTargetMutation, validateRetainedRecoveryPartial, inspectRecoveryTarget,
  TARGET_ALLOCATION_FILENAME, TARGET_ALLOCATION_ANCHOR_FILENAME
} = require('../../lib/sensor-recovery-paths');

describe('V2 recovery I/O and directory-pin failure boundaries', () => {
  let root;
  let target;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-quality-'));
    fs.chmodSync(root, 0o700);
    for (const name of ['recovery', 'authority', 'notes', 'auth']) fs.mkdirSync(path.join(root, name), { mode: 0o700 });
    target = resolveRecoveryTarget({ recoveryRoot: path.join(root, 'recovery'), recoveryId: '6'.repeat(32),
      jobId: '11111111-2222-4333-8444-555566667777', archiveSha256: 'b'.repeat(64),
      protectedRoots: { authorityDir: path.join(root, 'authority'), notesDir: path.join(root, 'notes'), authDir: path.join(root, 'auth') } });
    allocateRecoveryPartial({ target, allocationToken: 'v2-quality-token', content: 'owned incomplete database' });
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  function assertRetained() {
    expect(fs.readFileSync(target.partialPath, 'utf8')).toBe('owned incomplete database');
    expect(fs.existsSync(path.join(target.targetDir, TARGET_ALLOCATION_ANCHOR_FILENAME))).toBe(true);
    expect(fs.existsSync(path.join(target.targetDir, TARGET_ALLOCATION_FILENAME))).toBe(true);
    expect(fs.existsSync(target.dbPath)).toBe(false);
  }

  function freshTarget(id) {
    return resolveRecoveryTarget({ recoveryRoot: path.join(root, 'recovery'), recoveryId: id.repeat(32),
      jobId: '11111111-2222-4333-8444-555566667777', archiveSha256: 'b'.repeat(64),
      protectedRoots: { authorityDir: path.join(root, 'authority'), notesDir: path.join(root, 'notes'), authDir: path.join(root, 'auth') } });
  }

  test('empty retained storage is not presented to a DLA validator', async () => {
    const empty = freshTarget('1');
    const validator = jest.fn();
    expect(await validateRetainedRecoveryPartial({ target: empty, validator })).toEqual({ valid: false, allocationToken: null });
    expect(validator).not.toHaveBeenCalled();
  });

  test('retained-partial repair does not re-link a partial beside a final target', async () => {
    fs.linkSync(target.partialPath, target.dbPath);
    fs.unlinkSync(target.partialPath);
    const validator = jest.fn();
    await expect(validateRetainedRecoveryPartial({ target, validator })).rejects.toMatchObject({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' });
    expect(validator).not.toHaveBeenCalled();
    expect(fs.existsSync(target.partialPath)).toBe(false);
    expect(fs.statSync(target.dbPath).nlink).toBe(2);
  });

  test('a late retained-partial lookup error is preserved before validation', async () => {
    let seen = 0;
    const error = Object.assign(new Error('late partial read'), { code: 'EIO' });
    const io = { ...fs, lstatSync: (file, ...args) => {
      if (file === target.partialPath && ++seen === 4) throw error;
      return fs.lstatSync(file, ...args);
    } };
    await expect(validateRetainedRecoveryPartial({ target, fs: io, validator: async (_file, binding) => ({ valid: true, ...binding }) })).rejects.toBe(error);
    assertRetained();
  });

  test('late link creation collisions never overwrite the foreign final', async () => {
    const io = { ...fs, linkSync: (from, to) => {
      if (to === target.dbPath) fs.writeFileSync(to, 'foreign occupied final', { flag: 'wx', mode: 0o600 });
      return fs.linkSync(from, to);
    } };
    await expect(publishRecoveryTarget({ target, fs: io, validatePartial: async (_file, binding) => ({ valid: true, ...binding }) }))
      .rejects.toMatchObject({ code: 'SENSOR_RECOVERY_TARGET_DIVERGENT' });
    expect(fs.readFileSync(target.dbPath, 'utf8')).toBe('foreign occupied final');
    expect(fs.readFileSync(target.partialPath, 'utf8')).toBe('owned incomplete database');
  });

  test('publication preserves a final-name I/O error after successful topology preflight', async () => {
    let finalReads = 0;
    const fault = Object.assign(new Error('late final-name read'), { code: 'EIO' });
    const io = { ...fs, lstatSync: (file, ...args) => {
      if (file === target.dbPath && ++finalReads === 3) throw fault;
      return fs.lstatSync(file, ...args);
    } };
    await expect(publishRecoveryTarget({ target, fs: io, validatePartial: jest.fn() })).rejects.toBe(fault);
    assertRetained();
  });

  test.each(['ino', 'nlink', 'dev'])('a late captured final %s mismatch prevents linkpair reconciliation', async field => {
    fs.linkSync(target.partialPath, target.dbPath);
    let finalReads = 0;
    const validator = jest.fn(async (_file, binding) => ({ valid: true, ...binding }));
    const io = { ...fs, lstatSync: (file, ...args) => {
      const stat = fs.lstatSync(file, ...args);
      if (file === target.dbPath && ++finalReads === 3) {
        return Object.assign(Object.create(stat), { [field]: stat[field] + 1 });
      }
      return stat;
    } };
    await expect(publishRecoveryTarget({ target, fs: io, validateExisting: validator })).rejects.toMatchObject({
      code: field === 'dev' ? 'SENSOR_RECOVERY_STORAGE_INSECURE' : 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED'
    });
    expect(validator).not.toHaveBeenCalled();
    expect(fs.readFileSync(target.partialPath, 'utf8')).toBe('owned incomplete database');
    expect(fs.statSync(target.dbPath).nlink).toBe(3);
  });

  test('final-only verification rejects an unexpected captured hardlink count', async () => {
    fs.linkSync(target.partialPath, target.dbPath);
    fs.unlinkSync(target.partialPath);
    fs.unlinkSync(path.join(target.targetDir, TARGET_ALLOCATION_ANCHOR_FILENAME));
    fs.unlinkSync(path.join(target.targetDir, TARGET_ALLOCATION_FILENAME));
    let finalReads = 0;
    const io = { ...fs, lstatSync: (file, ...args) => {
      const stat = fs.lstatSync(file, ...args);
      if (file === target.dbPath && ++finalReads === 2) return Object.assign(Object.create(stat), { nlink: 2 });
      return stat;
    } };
    const validator = jest.fn();
    await expect(publishRecoveryTarget({ target, fs: io, validateExisting: validator }))
      .rejects.toMatchObject({ code: 'SENSOR_RECOVERY_STORAGE_INSECURE' });
    expect(validator).not.toHaveBeenCalled();
    expect(fs.readFileSync(target.dbPath, 'utf8')).toBe('owned incomplete database');
  });

  test('a partial identity drift after the last topology check is rejected before linking', async () => {
    let beforeLink = false;
    let reads = 0;
    const io = { ...fs, lstatSync: (file, ...args) => {
      const stat = fs.lstatSync(file, ...args);
      if (beforeLink && file === target.partialPath && ++reads === 3) return Object.assign(Object.create(stat), { ino: stat.ino + 1 });
      return stat;
    } };
    await expect(publishRecoveryTarget({ target, fs: io, step: name => { if (name === 'before-link') beforeLink = true; },
      validatePartial: async (_file, binding) => ({ valid: true, ...binding }) }))
      .rejects.toMatchObject({ code: 'SENSOR_RECOVERY_STORAGE_INSECURE' });
    assertRetained();
  });

  test('inspection does not adopt data when its observed sidecar disappears before reload', () => {
    const sidecar = path.join(target.targetDir, TARGET_ALLOCATION_FILENAME);
    let seen = 0;
    const io = { ...fs, lstatSync: (file, ...args) => {
      if (file === sidecar && ++seen === 2) fs.unlinkSync(file);
      return fs.lstatSync(file, ...args);
    } };
    expect(inspectRecoveryTarget({ target, fs: io }).status).toBe('manual_resolution_required');
    expect(fs.readFileSync(target.partialPath, 'utf8')).toBe('owned incomplete database');
    expect(fs.existsSync(path.join(target.targetDir, TARGET_ALLOCATION_ANCHOR_FILENAME))).toBe(true);
  });

  test('inspection is conservative when data appears after an empty names snapshot', () => {
    const hidden = path.join(target.targetDir, 'retained-original-data');
    fs.unlinkSync(target.partialPath);
    fs.renameSync(path.join(target.targetDir, TARGET_ALLOCATION_ANCHOR_FILENAME), hidden);
    const sidecar = path.join(target.targetDir, TARGET_ALLOCATION_FILENAME);
    let sidecarReads = 0;
    const io = { ...fs, lstatSync: (file, ...args) => {
      if (file === sidecar && ++sidecarReads === 2) fs.renameSync(hidden, target.dbPath);
      return fs.lstatSync(file, ...args);
    } };
    expect(inspectRecoveryTarget({ target, fs: io }).status).toBe('manual_resolution_required');
    expect(fs.readFileSync(target.dbPath, 'utf8')).toBe('owned incomplete database');
    expect(fs.existsSync(sidecar)).toBe(true);
  });

  test.each(['anchor-io', 'link-count', 'data-identity'])('restart finalizer rejects a late %s fault before validation', async kind => {
    const anchor = file => path.join(file.targetDir, TARGET_ALLOCATION_ANCHOR_FILENAME);
    fs.linkSync(target.partialPath, target.dbPath);
    fs.unlinkSync(target.partialPath);
    const reads = { final: 0, anchor: 0 };
    let beforePin;
    const probe = { ...fs,
      lstatSync: (file, ...args) => {
        if (file === target.dbPath) reads.final += 1;
        if (file === anchor(target)) reads.anchor += 1;
        return fs.lstatSync(file, ...args);
      },
      openSync: (file, ...args) => {
        if (file === target.dbPath && !beforePin) beforePin = { ...reads };
        return fs.openSync(file, ...args);
      }
    };
    const valid = async (_file, binding) => ({ valid: true, ...binding });
    expect((await publishRecoveryTarget({ target, fs: probe, validateExisting: valid })).status).toBe('verified_existing');
    expect(beforePin.final).toBeGreaterThan(0);
    expect(beforePin.anchor).toBeGreaterThan(0);
    const second = freshTarget('3');
    allocateRecoveryPartial({ target: second, allocationToken: 'finalizer-token', content: 'finalizer retained data' });
    fs.linkSync(second.partialPath, second.dbPath);
    fs.unlinkSync(second.partialPath);
    const calls = { final: 0, anchor: 0 };
    const fault = Object.assign(new Error('late anchor lookup failed'), { code: 'EIO' });
    const io = { ...fs, lstatSync: (file, ...args) => {
      const key = file === second.dbPath ? 'final' : file === anchor(second) ? 'anchor' : null;
      if (key) calls[key] += 1;
      if (key === 'anchor' && calls.anchor === beforePin.anchor && kind === 'anchor-io') throw fault;
      const stat = fs.lstatSync(file, ...args);
      if (key === 'anchor' && calls.anchor === beforePin.anchor && kind === 'link-count') return Object.assign(Object.create(stat), { nlink: 4 });
      if (key === 'final' && calls.final === beforePin.final && kind === 'data-identity') return Object.assign(Object.create(stat), { ino: stat.ino + 1 });
      return stat;
    } };
    const validator = jest.fn(valid);
    const attempt = publishRecoveryTarget({ target: second, fs: io, validateExisting: validator });
    if (kind === 'anchor-io') await expect(attempt).rejects.toBe(fault);
    else await expect(attempt).rejects.toMatchObject({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' });
    expect(validator).not.toHaveBeenCalled();
    expect(fs.readFileSync(second.dbPath, 'utf8')).toBe('finalizer retained data');
    expect(fs.statSync(second.dbPath).nlink).toBe(2);
    expect(fs.existsSync(path.join(second.targetDir, TARGET_ALLOCATION_FILENAME))).toBe(true);
  });

  test('a failed final-only seal cannot publish a positive status after durability checks', async () => {
    fs.linkSync(target.partialPath, target.dbPath);
    fs.unlinkSync(target.partialPath);
    fs.unlinkSync(path.join(target.targetDir, TARGET_ALLOCATION_ANCHOR_FILENAME));
    fs.unlinkSync(path.join(target.targetDir, TARGET_ALLOCATION_FILENAME));
    let directorySyncs = 0;
    const io = { ...fs,
      fsyncSync: fd => { fs.fsyncSync(fd); if (fs.fstatSync(fd).isDirectory()) directorySyncs += 1; },
      lstatSync: (file, options) => {
        const stat = fs.lstatSync(file, options);
        if (directorySyncs >= 2 && file === target.dbPath && options?.bigint) return Object.assign(Object.create(stat), { nlink: 2n });
        return stat;
      }
    };
    await expect(publishRecoveryTarget({ target, fs: io, validateExisting: async (_file, binding) => ({ valid: true, ...binding }) }))
      .rejects.toMatchObject({ code: 'SENSOR_RECOVERY_STORAGE_INSECURE' });
    expect(fs.readFileSync(target.dbPath, 'utf8')).toBe('owned incomplete database');
  });

  test.each(['retained', 'partial', 'linked', 'anchored-final'])('%s operation retains data if metadata vanishes at its ownership reload', async operation => {
    if (operation === 'linked' || operation === 'anchored-final') fs.linkSync(target.partialPath, target.dbPath);
    if (operation === 'anchored-final') fs.unlinkSync(target.partialPath);
    const sidecar = path.join(target.targetDir, TARGET_ALLOCATION_FILENAME);
    let reads = 0;
    const removeAt = operation === 'retained' ? 6 : 11;
    const io = { ...fs, lstatSync: (file, ...args) => {
      if (file === sidecar && ++reads === removeAt) fs.unlinkSync(file);
      return fs.lstatSync(file, ...args);
    } };
    const validator = jest.fn(async (_file, binding) => ({ valid: true, ...binding }));
    const attempt = operation === 'retained'
      ? validateRetainedRecoveryPartial({ target, fs: io, validator })
      : publishRecoveryTarget({ target, fs: io, validatePartial: validator, validateExisting: validator });
    await expect(attempt).rejects.toMatchObject({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' });
    expect(validator).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(target.targetDir, TARGET_ALLOCATION_ANCHOR_FILENAME), 'utf8')).toBe('owned incomplete database');
  });

  test('the final repair lookup is still fail-closed after all earlier absence checks', async () => {
    fs.unlinkSync(target.partialPath);
    let finalReads = 0;
    let beforeRepair = 0;
    const probe = { ...fs, lstatSync: (file, ...args) => {
      if (file === target.dbPath) finalReads += 1;
      return fs.lstatSync(file, ...args);
    }, linkSync: (...args) => { beforeRepair = finalReads; return fs.linkSync(...args); } };
    const validator = async (_file, binding) => ({ valid: true, ...binding });
    expect((await validateRetainedRecoveryPartial({ target, fs: probe, validator })).valid).toBe(true);
    expect(beforeRepair).toBeGreaterThan(0);
    const second = freshTarget('2');
    allocateRecoveryPartial({ target: second, allocationToken: 'second-repair-token', content: 'second retained bytes' });
    fs.unlinkSync(second.partialPath);
    let reads = 0;
    const error = Object.assign(new Error('late final repair lookup'), { code: 'EIO' });
    const io = { ...fs, lstatSync: (file, ...args) => {
      if (file === second.dbPath && ++reads === beforeRepair) throw error;
      return fs.lstatSync(file, ...args);
    } };
    await expect(validateRetainedRecoveryPartial({ target: second, fs: io, validator })).rejects.toBe(error);
    expect(fs.existsSync(second.partialPath)).toBe(false);
    expect(fs.readFileSync(path.join(second.targetDir, TARGET_ALLOCATION_ANCHOR_FILENAME), 'utf8')).toBe('second retained bytes');
  });

  test.each(['EACCES', 'EIO', 'SQLITE_BUSY', 'SQLITE_IOERR', 'SENSOR_RECOVERY_STORAGE_INSECURE'])('%s is not reclassified as rebuildable invalid data', async code => {
    const error = Object.assign(new Error('injected dependency failure'), { code });
    await expect(publishRecoveryTarget({ target, validatePartial: async () => { throw error; } })).rejects.toBe(error);
    assertRetained();
  });

  test('callback argument validation does not borrow mutation authority', () => {
    expect(() => runRecoveryExternal(null)).toThrow(TypeError);
    assertRetained();
  });

  test('trusted orchestration can reuse its live owner while a separate target has its own owner', async () => {
    await withRecoveryTargetMutation({ target, operation: async () => {
      expect(allocateRecoveryPartial({ target, allocationToken: 'v2-quality-token' }).partialPath).toBe(target.partialPath);
      const second = resolveRecoveryTarget({ recoveryRoot: path.join(root, 'recovery'), recoveryId: '7'.repeat(32),
        jobId: '11111111-2222-4333-8444-555566667777', archiveSha256: 'b'.repeat(64),
        protectedRoots: { authorityDir: path.join(root, 'authority'), notesDir: path.join(root, 'notes'), authDir: path.join(root, 'auth') } });
      allocateRecoveryPartial({ target: second, allocationToken: 'other-target-token', content: 'other target bytes' });
      expect((await publishRecoveryTarget({ target, validatePartial: async (_file, binding) => ({ valid: true, ...binding }) })).status).toBe('published');
      expect((await publishRecoveryTarget({ target: second, validatePartial: async (_file, binding) => ({ valid: true, ...binding }) })).status).toBe('published');
    } });
  });

  test.each(['open-stat', 'post-validation-stat'])('directory-pin %s mismatch rejects and closes every descriptor', async when => {
    const descriptors = new Map();
    let validated = false;
    const io = { ...fs,
      openSync: (file, ...args) => { const fd = fs.openSync(file, ...args); descriptors.set(fd, file); return fd; },
      closeSync: fd => { descriptors.delete(fd); fs.closeSync(fd); },
      fstatSync: (fd, ...args) => {
        const stat = fs.fstatSync(fd, ...args);
        if (descriptors.get(fd) === target.targetDir && (when === 'open-stat' || validated)) {
          return Object.assign(Object.create(stat), { ino: stat.ino + 1 });
        }
        return stat;
      }
    };
    await expect(publishRecoveryTarget({ target, fs: io, validatePartial: async (_file, binding) => {
      validated = true;
      return { valid: true, ...binding };
    } })).rejects.toMatchObject({ code: 'SENSOR_RECOVERY_STORAGE_INSECURE' });
    expect(descriptors.size).toBe(0);
    assertRetained();
  });

  test('a control file that cannot be sealed is rejected before calling the validator', async () => {
    const sidecar = path.join(target.targetDir, TARGET_ALLOCATION_FILENAME);
    const validator = jest.fn(async (_file, binding) => ({ valid: true, ...binding }));
    let ledgerOpened = false;
    const io = { ...fs, openSync: (file, ...args) => {
      if (file === path.join(target.targetDir, 'target-binding.json')) ledgerOpened = true;
      return fs.openSync(file, ...args);
    }, lstatSync: (file, options) => {
      const stat = fs.lstatSync(file, options);
      if (ledgerOpened && file === sidecar && options?.bigint) return Object.assign(Object.create(stat), { nlink: 2n });
      return stat;
    } };
    await expect(publishRecoveryTarget({ target, fs: io, validatePartial: validator }))
      .rejects.toMatchObject({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' });
    expect(validator).not.toHaveBeenCalled();
    assertRetained();
  });

  test('a foreign final introduced during validation cannot pass the final lease topology check', async () => {
    await expect(publishRecoveryTarget({ target, validatePartial: async (_file, binding) => {
      fs.writeFileSync(target.dbPath, 'foreign final bytes', { mode: 0o600 });
      return { valid: true, ...binding };
    } })).rejects.toMatchObject({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' });
    expect(fs.readFileSync(target.dbPath, 'utf8')).toBe('foreign final bytes');
    expect(fs.readFileSync(target.partialPath, 'utf8')).toBe('owned incomplete database');
    expect(fs.existsSync(path.join(target.targetDir, TARGET_ALLOCATION_ANCHOR_FILENAME))).toBe(true);
    expect(fs.existsSync(path.join(target.targetDir, TARGET_ALLOCATION_FILENAME))).toBe(true);
  });

  test('directory descriptor fallback still proves exact named directory identity', async () => {
    const io = { ...fs, constants: { ...fs.constants, O_DIRECTORY: 0, O_NOFOLLOW: 0 } };
    expect((await publishRecoveryTarget({ target, fs: io,
      validatePartial: async (_file, binding) => ({ valid: true, ...binding }) })).status).toBe('published');
  });
});
