'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  TARGET_ALLOCATION_FILENAME,
  TARGET_ALLOCATION_ANCHOR_FILENAME,
  allocateRecoveryPartial,
  cleanTransientPartial,
  publishRecoveryTarget,
  resolveRecoveryTarget,
  inspectRecoveryTarget,
  withRecoveryTargetMutation,
  validateRetainedRecoveryPartial
} = require('../../lib/sensor-recovery-paths');
const {
  loadAllocationSidecar,
  assertOwnedAllocationSidecar,
  cleanTransientPartialCore
} = require('../../lib/sensor-recovery-paths-allocation');
const {
  captureFileSeal,
  matchesFileSeal
} = require('../../lib/sensor-recovery-paths-pin');
const { openDla } = require('../../lib/sensor-authority-dla/open');

const RECOVERY_ID = 'c'.repeat(32);
const JOB_ID = '11111111-2222-4333-8444-555566667777';
const ARCHIVE_SHA = 'd'.repeat(64);
const TOKEN = 'ownership-v2-token';

describe('Gate6b partial allocation ownership v2', () => {
  let base;
  let roots;
  let options;

  beforeEach(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'bw07-ownership-v2-'));
    fs.chmodSync(base, 0o700);
    for (const item of ['recovery', 'authority', 'notes', 'auth']) fs.mkdirSync(path.join(base, item), { mode: 0o700 });
    roots = { authorityDir: path.join(base, 'authority'), notesDir: path.join(base, 'notes'), authDir: path.join(base, 'auth') };
    options = { recoveryRoot: path.join(base, 'recovery'), recoveryId: RECOVERY_ID, jobId: JOB_ID, archiveSha256: ARCHIVE_SHA, protectedRoots: roots };
  });

  afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

  function bind() { return resolveRecoveryTarget(options); }
  function sidecarPath(target) { return path.join(target.targetDir, TARGET_ALLOCATION_FILENAME); }
  function anchorPath(target) { return path.join(target.targetDir, TARGET_ALLOCATION_ANCHOR_FILENAME); }
  function recordFor(target) {
    let sidecarStat = null;
    try { sidecarStat = fs.lstatSync(sidecarPath(target)); }
    catch (error) { if (!error || error.code !== 'ENOENT') throw error; }
    const record = {
      recoveryId: target.recoveryId, jobId: target.jobId, archiveSha256: target.archiveSha256,
      targetDir: target.targetDir, targetDirDev: fs.lstatSync(target.targetDir).dev,
      partialPath: target.partialPath, anchorPath: anchorPath(target), dbPath: target.dbPath,
      allocationPath: sidecarPath(target), allocation: null,
      sidecarDev: sidecarStat?.dev ?? null, sidecarIno: sidecarStat?.ino ?? null,
      sidecarSeal: sidecarStat ? captureFileSeal(fs, sidecarPath(target), sidecarStat.dev, sidecarStat.ino, 1) : null
    };
    return record;
  }

  test('writes the strict canonical v2 tuple and anchor-backed partial allocation', () => {
    const target = bind();
    const allocation = allocateRecoveryPartial({ target, allocationToken: TOKEN, content: Buffer.alloc(0) });
    const partial = fs.lstatSync(target.partialPath);
    const anchor = fs.lstatSync(anchorPath(target));
    const sidecarStat = fs.lstatSync(sidecarPath(target));
    const value = JSON.parse(fs.readFileSync(sidecarPath(target), 'utf8'));
    expect(Object.keys(value).sort()).toEqual([
      'allocated_at_utc', 'allocation_token', 'anchor_filename', 'archive_sha256',
      'contract_version', 'job_id', 'partial_dev', 'partial_ino', 'recovery_id'
    ]);
    expect(value).toMatchObject({
      allocation_token: TOKEN, anchor_filename: TARGET_ALLOCATION_ANCHOR_FILENAME,
      archive_sha256: ARCHIVE_SHA, contract_version: 'sensor-recovery-partial-allocation-v2',
      job_id: JOB_ID, recovery_id: RECOVERY_ID, partial_dev: partial.dev, partial_ino: partial.ino
    });
    expect(partial).toMatchObject({ mode: expect.any(Number), nlink: 2 });
    expect(anchor).toMatchObject({ dev: partial.dev, ino: partial.ino, nlink: 2 });
    expect(partial.mode & 0o777).toBe(0o600);
    expect(anchor.mode & 0o777).toBe(0o600);
    expect(sidecarStat.nlink).toBe(1);
    expect(allocation.allocationToken).toBe(TOKEN);
  });

  test.each([
    ['sensor-recovery-partial-allocation-v1', false],
    ['sensor-recovery-partial-allocation-v3', true]
  ])('rejects %s without rewriting or deleting retained files', (version, isUnknown) => {
    const target = bind();
    allocateRecoveryPartial({ target, allocationToken: TOKEN, content: 'retained' });
    const sidecar = sidecarPath(target);
    const before = fs.readFileSync(sidecar);
    const value = JSON.parse(before);
    value.contract_version = version;
    if (!isUnknown) delete value.anchor_filename;
    fs.writeFileSync(sidecar, JSON.stringify(value), { mode: 0o600 });
    const malformedBytes = fs.readFileSync(sidecar);
    expect(() => bind()).toThrow(expect.objectContaining({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED', status: 409 }));
    expect(fs.existsSync(target.partialPath)).toBe(true);
    expect(fs.existsSync(anchorPath(target))).toBe(true);
    expect(fs.readFileSync(sidecar)).toEqual(malformedBytes);
  });

  test('rejects empty explicit tokens rather than falling back to a generated token', () => {
    const target = bind();
    expect(() => allocateRecoveryPartial({ target, allocationToken: '' }))
      .toThrow(expect.objectContaining({ code: 'SENSOR_RECOVERY_TARGET_INVALID' }));
    expect(fs.existsSync(target.partialPath)).toBe(false);
    expect(fs.existsSync(anchorPath(target))).toBe(false);
  });

  test('retained anchor prevents inode reuse adoption after partial replacement', async () => {
    const target = bind();
    const allocation = allocateRecoveryPartial({ target, allocationToken: TOKEN, content: 'original-data' });
    const anchorInode = fs.lstatSync(anchorPath(target)).ino;
    fs.unlinkSync(target.partialPath);
    fs.writeFileSync(target.partialPath, 'foreign-data', { mode: 0o600, flag: 'wx' });
    const foreignBytes = fs.readFileSync(target.partialPath);
    const validator = jest.fn(async (_file, binding) => ({ valid: true, ...binding }));
    await expect(publishRecoveryTarget({ target, allocationToken: TOKEN, validatePartial: validator, validateExisting: validator }))
      .rejects.toMatchObject({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' });
    expect(() => cleanTransientPartial({ target, allocationToken: TOKEN })).toThrow();
    expect(() => allocateRecoveryPartial({ target, allocationToken: TOKEN })).toThrow();
    expect(validator).not.toHaveBeenCalled();
    expect(fs.readFileSync(target.partialPath)).toEqual(foreignBytes);
    expect(fs.lstatSync(anchorPath(target)).ino).toBe(anchorInode);
    expect(JSON.parse(fs.readFileSync(sidecarPath(target), 'utf8')).partial_ino).toBe(allocation.ino);
  });

  test('explicit token cleanup durably retires only the owned incomplete allocation', () => {
    const target = bind();
    allocateRecoveryPartial({ target, allocationToken: TOKEN, content: 'incomplete' });
    expect(cleanTransientPartial({ target, allocationToken: TOKEN })).toBe(true);
    expect(fs.existsSync(target.partialPath)).toBe(false);
    expect(fs.existsSync(anchorPath(target))).toBe(false);
    expect(fs.existsSync(sidecarPath(target))).toBe(false);
  });

  test('repairs an anchor-only committed allocation without changing its inode', async () => {
    const target = bind();
    const allocation = allocateRecoveryPartial({ target, allocationToken: TOKEN, content: 'partial' });
    fs.unlinkSync(target.partialPath);
    const restarted = bind();
    const anchor = fs.lstatSync(anchorPath(restarted));
    expect(anchor.nlink).toBe(1);
    const valid = await validateRetainedRecoveryPartial({
      target: restarted,
      validator: async (_file, binding) => ({ valid: true, ...binding })
    });
    expect(valid).toEqual({ valid: true, allocationToken: TOKEN });
    expect(fs.lstatSync(restarted.partialPath)).toMatchObject({ dev: anchor.dev, ino: allocation.ino, nlink: 2 });
    expect(fs.lstatSync(anchorPath(restarted)).nlink).toBe(2);
  });

  test('missing anchor is retained and never recreated from the numeric tuple', () => {
    const target = bind();
    allocateRecoveryPartial({ target, allocationToken: TOKEN, content: 'owned' });
    fs.unlinkSync(anchorPath(target));
    const partialBytes = fs.readFileSync(target.partialPath);
    const sidecarBytes = fs.readFileSync(sidecarPath(target));
    expect(() => bind()).toThrow(expect.objectContaining({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' }));
    expect(fs.readFileSync(target.partialPath)).toEqual(partialBytes);
    expect(fs.readFileSync(sidecarPath(target))).toEqual(sidecarBytes);
    expect(fs.existsSync(anchorPath(target))).toBe(false);
  });

  test('token-bound cleanup can retire a sidecar-only residue after proven data-name absence', () => {
    const target = bind();
    allocateRecoveryPartial({ target, allocationToken: TOKEN, content: 'owned' });
    fs.unlinkSync(target.partialPath);
    fs.unlinkSync(anchorPath(target));
    const restarted = bind();
    expect(cleanTransientPartial({ target: restarted, allocationToken: TOKEN })).toBe(true);
    expect(fs.existsSync(sidecarPath(target))).toBe(false);
  });

  test('sidecar-only cleanup repeats the final-absence proof before deleting metadata', () => {
    const target = bind();
    allocateRecoveryPartial({ target, allocationToken: TOKEN, content: 'owned' });
    fs.unlinkSync(target.partialPath);
    fs.unlinkSync(anchorPath(target));
    const restarted = bind();
    let finalLookups = 0;
    const racedFinalFs = {
      ...fs,
      lstatSync: (name, options) => {
        if (name === restarted.dbPath) {
          finalLookups += 1;
          if (finalLookups === 7) return fs.lstatSync(restarted.targetDir, options);
        }
        return fs.lstatSync(name, options);
      }
    };
    let cleanupError;
    try { cleanTransientPartial({ target: restarted, allocationToken: TOKEN, fs: racedFinalFs }); }
    catch (error) { cleanupError = error; }
    expect(finalLookups).toBe(7);
    expect(cleanupError).toMatchObject({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' });
    expect(fs.existsSync(sidecarPath(target))).toBe(true);
  });

  test('rejects sidecar token rebinding and non-ENOENT anchor and data lookup faults', () => {
    const target = bind();
    allocateRecoveryPartial({ target, allocationToken: TOKEN, content: 'retained' });
    const record = recordFor(target);
    record.allocation = loadAllocationSidecar(record, fs);
    expect(assertOwnedAllocationSidecar(record, fs)).toBeUndefined();
    const errorFs = {
      ...fs,
      lstatSync: (name, options) => {
        if (name === target.partialPath || name === target.dbPath || name === anchorPath(target)) {
          const error = new Error('EACCES'); error.code = 'EACCES'; throw error;
        }
        return fs.lstatSync(name, options);
      }
    };
    expect(() => loadAllocationSidecar(record, errorFs)).toThrow('EACCES');
    expect(fs.existsSync(target.partialPath)).toBe(true);
    expect(fs.existsSync(anchorPath(target))).toBe(true);
  });

  test('sidecar loader retains every orphan topology and propagates non-absence storage faults', () => {
    const target = bind();
    const allocation = allocateRecoveryPartial({ target, allocationToken: TOKEN, content: 'source' });
    const record = recordFor(target);
    record.allocation = loadAllocationSidecar(record, fs);
    fs.unlinkSync(target.partialPath);
    const dbFaultFs = {
      ...fs,
      lstatSync: (name, options) => {
        if (name === target.dbPath) { const error = new Error('EIO'); error.code = 'EIO'; throw error; }
        return fs.lstatSync(name, options);
      }
    };
    expect(() => loadAllocationSidecar(record, dbFaultFs)).toThrow('EIO');

    const anchorFaultFs = {
      ...fs,
      lstatSync: (name, options) => {
        if (name === anchorPath(target)) { const error = new Error('EPERM'); error.code = 'EPERM'; throw error; }
        return fs.lstatSync(name, options);
      }
    };
    expect(() => loadAllocationSidecar(record, anchorFaultFs)).toThrow('EPERM');

    fs.linkSync(anchorPath(target), target.dbPath);
    fs.unlinkSync(anchorPath(target));
    const noAnchorRecord = recordFor(target);
    let dbCalls = 0;
    const legacyUnlinkedFs = {
      ...fs,
      lstatSync: (name, options) => {
        const stat = fs.lstatSync(name, options);
        if (name === target.dbPath && ++dbCalls === 1) return Object.assign(Object.create(stat), { nlink: 2 });
        return stat;
      }
    };
    expect(loadAllocationSidecar(noAnchorRecord, legacyUnlinkedFs)).toMatchObject({
      token: TOKEN, dev: allocation.dev, ino: allocation.ino, orphanRecovered: true
    });
  });

  test('sidecar loader preserves null-like filesystem throws as absence observations', () => {
    const target = bind();
    allocateRecoveryPartial({ target, allocationToken: TOKEN, content: 'owned' });
    const record = recordFor(target);
    fs.unlinkSync(target.partialPath);
    const nullMissingFs = {
      ...fs,
      lstatSync: (name, options) => {
        if (name === target.dbPath) throw null;
        return fs.lstatSync(name, options);
      }
    };
    let caught = 'not-caught';
    try { loadAllocationSidecar(record, nullMissingFs); }
    catch (error) { caught = error; }
    expect(caught).toBeNull();
  });

  test('allocation refuses sidecar-only reuse and rechecks path races after metadata load', () => {
    const target = bind();
    allocateRecoveryPartial({ target, allocationToken: TOKEN, content: 'owned' });
    fs.unlinkSync(target.partialPath);
    fs.unlinkSync(anchorPath(target));
    const metadataOnly = bind();
    expect(() => allocateRecoveryPartial({ target: metadataOnly, allocationToken: TOKEN }))
      .toThrow(expect.objectContaining({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' }));

    options = { ...options, recoveryId: 'f'.repeat(32) };
    const retry = bind();
    allocateRecoveryPartial({ target: retry, allocationToken: TOKEN, content: 'owned-again' });
    let partialCalls = 0;
    const lookupRaceFs = {
      ...fs,
      lstatSync: (name, options) => {
        if (name === retry.partialPath && ++partialCalls === 2) { const error = new Error('EIO'); error.code = 'EIO'; throw error; }
        return fs.lstatSync(name, options);
      }
    };
    expect(() => allocateRecoveryPartial({ target: retry, allocationToken: TOKEN, fs: lookupRaceFs })).toThrow('EIO');
  });

  test('sidecar with foreign final or substituted anchor never produces an allocation', () => {
    const target = bind();
    allocateRecoveryPartial({ target, allocationToken: TOKEN, content: 'owned' });
    const record = recordFor(target);
    record.allocation = loadAllocationSidecar(record, fs);
    fs.writeFileSync(target.dbPath, 'foreign-final', { mode: 0o600, flag: 'wx' });
    expect(() => loadAllocationSidecar(record, fs))
      .toThrow(expect.objectContaining({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' }));
    expect(fs.readFileSync(target.dbPath, 'utf8')).toBe('foreign-final');
    expect(fs.readFileSync(target.partialPath, 'utf8')).toBe('owned');
  });

  test('loader covers missing-anchor final errors, swapped anchors and non-absence anchor faults', () => {
    const target = bind();
    allocateRecoveryPartial({ target, allocationToken: TOKEN, content: 'retained' });
    const record = recordFor(target);
    fs.unlinkSync(target.partialPath);
    const retainedName = path.join(target.targetDir, 'held-anchor-inode');
    fs.renameSync(anchorPath(target), retainedName);

    let dbCalls = 0;
    const finalFaultFs = {
      ...fs,
      lstatSync: (name, options) => {
        if (name === target.dbPath && ++dbCalls === 2) { const error = new Error('EIO'); error.code = 'EIO'; throw error; }
        return fs.lstatSync(name, options);
      }
    };
    expect(() => loadAllocationSidecar(record, finalFaultFs)).toThrow('EIO');

    fs.writeFileSync(anchorPath(target), 'foreign-anchor', { mode: 0o600, flag: 'wx' });
    expect(() => loadAllocationSidecar(record, fs))
      .toThrow(expect.objectContaining({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' }));
    expect(fs.readFileSync(anchorPath(target), 'utf8')).toBe('foreign-anchor');
    expect(fs.existsSync(retainedName)).toBe(true);
  });

  test('partial-sidecar loader rejects anchor I/O faults and a conflicting final inode', () => {
    const target = bind();
    allocateRecoveryPartial({ target, allocationToken: TOKEN, content: 'owned' });
    const record = recordFor(target);
    const anchorFaultFs = {
      ...fs,
      lstatSync: (name, options) => {
        if (name === anchorPath(target)) { const error = new Error('EIO'); error.code = 'EIO'; throw error; }
        return fs.lstatSync(name, options);
      }
    };
    expect(() => loadAllocationSidecar(record, anchorFaultFs)).toThrow('EIO');
    fs.writeFileSync(target.dbPath, 'foreign-final', { mode: 0o600, flag: 'wx' });
    expect(() => loadAllocationSidecar(record, fs))
      .toThrow(expect.objectContaining({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' }));
    expect(fs.readFileSync(target.dbPath, 'utf8')).toBe('foreign-final');
  });

  test('anchor-only core repair rejects a replacement stat before making a partial name', () => {
    const target = bind();
    const allocation = allocateRecoveryPartial({ target, allocationToken: TOKEN, content: 'original' });
    fs.unlinkSync(target.partialPath);
    let anchorCalls = 0;
    const raceFs = {
      ...fs,
      lstatSync: (name, options) => {
        const stat = fs.lstatSync(name, options);
        if (name === anchorPath(target) && ++anchorCalls === 2) return Object.assign(Object.create(stat), { nlink: 2 });
        return stat;
      }
    };
    expect(() => allocateRecoveryPartial({ target, allocationToken: allocation.allocationToken, fs: raceFs }))
      .toThrow(expect.objectContaining({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' }));
    expect(fs.existsSync(target.partialPath)).toBe(false);
    expect(fs.lstatSync(anchorPath(target))).toMatchObject({ ino: allocation.ino, nlink: 1 });
  });

  test('exclusive creation refuses a name that changes between preflight and the descriptor check', () => {
    const target = bind();
    let created = false;
    const changedNameFs = {
      ...fs,
      openSync: (name, flags, mode) => {
        const fd = fs.openSync(name, flags, mode);
        if (name === target.partialPath) created = true;
        return fd;
      },
      lstatSync: (name, options) => {
        const stat = fs.lstatSync(name, options);
        if (name === target.partialPath && created) return Object.assign(Object.create(stat), { nlink: 2 });
        return stat;
      }
    };
    expect(() => allocateRecoveryPartial({ target, allocationToken: TOKEN, fs: changedNameFs }))
      .toThrow(expect.objectContaining({ code: 'SENSOR_RECOVERY_STORAGE_INSECURE' }));
    expect(fs.existsSync(target.partialPath)).toBe(true);
    expect(fs.existsSync(anchorPath(target))).toBe(false);
    expect(fs.existsSync(sidecarPath(target))).toBe(false);
  });

  test('allocation refuses a partial-anchor alias pair that does not match the open descriptor', () => {
    const target = bind();
    let linked = false;
    const wrongAnchorFs = {
      ...fs,
      linkSync: (from, to) => { fs.linkSync(from, to); linked = true; },
      lstatSync: (name, options) => {
        const stat = fs.lstatSync(name, options);
        if (linked && name === anchorPath(target)) return Object.assign(Object.create(stat), { nlink: 3 });
        return stat;
      }
    };
    expect(() => allocateRecoveryPartial({ target, allocationToken: TOKEN, content: 'partial', fs: wrongAnchorFs }))
      .toThrow(expect.objectContaining({ code: 'SENSOR_RECOVERY_STORAGE_INSECURE' }));
    expect(fs.existsSync(target.partialPath)).toBe(true);
    expect(fs.existsSync(anchorPath(target))).toBe(true);
    expect(fs.existsSync(sidecarPath(target))).toBe(false);
  });

  test('cleanup rejects an unsafe replaced partial directory and preserves anchor and sidecar', () => {
    const target = bind();
    allocateRecoveryPartial({ target, allocationToken: TOKEN, content: 'retained' });
    fs.unlinkSync(target.partialPath);
    fs.mkdirSync(target.partialPath, { mode: 0o700 });
    expect(() => cleanTransientPartial({ target, allocationToken: TOKEN }))
      .toThrow(expect.objectContaining({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' }));
    expect(fs.existsSync(anchorPath(target))).toBe(true);
    expect(fs.existsSync(sidecarPath(target))).toBe(true);
  });

  test('fresh explicit allocation resumes anchor-only state only for the retained token', () => {
    const target = bind();
    const allocated = allocateRecoveryPartial({ target, allocationToken: TOKEN, content: 'retained' });
    fs.unlinkSync(target.partialPath);
    const restarted = bind();
    const resumed = allocateRecoveryPartial({ target: restarted, allocationToken: allocated.allocationToken });
    expect(resumed).toEqual(allocated);
    expect(fs.lstatSync(restarted.partialPath)).toMatchObject({ ino: allocated.ino, nlink: 2 });
  });

  test('allocation races and changed creation descriptors fail closed without adopting the names', () => {
    const first = bind();
    const raceFs = {
      ...fs,
      openSync: (name, flags, mode) => {
        if (name === first.partialPath) { const error = new Error('EEXIST'); error.code = 'EEXIST'; throw error; }
        return fs.openSync(name, flags, mode);
      }
    };
    expect(() => allocateRecoveryPartial({ target: first, fs: raceFs }))
      .toThrow(expect.objectContaining({ code: 'SENSOR_RECOVERY_TARGET_DIVERGENT' }));
    expect(fs.existsSync(first.partialPath)).toBe(false);

    const second = bind();
    let allocationFd = null;
    const mismatchFs = {
      ...fs,
      openSync: (name, flags, mode) => {
        allocationFd = fs.openSync(name, flags, mode);
        return allocationFd;
      },
      fstatSync: (fd, options) => {
        const stat = fs.fstatSync(fd, options);
        if (fd === allocationFd) return Object.assign(Object.create(stat), { dev: stat.dev + 1 });
        return stat;
      }
    };
    expect(() => allocateRecoveryPartial({ target: second, fs: mismatchFs }))
      .toThrow(expect.objectContaining({ code: 'SENSOR_RECOVERY_STORAGE_INSECURE' }));
    expect(fs.existsSync(second.partialPath)).toBe(true);
    expect(fs.existsSync(anchorPath(second))).toBe(false);
  });

  test('idempotent allocation does not return a same-token inode after the partial name changes', () => {
    const target = bind();
    const allocation = allocateRecoveryPartial({ target, allocationToken: TOKEN, content: 'original' });
    let partialLookups = 0;
    const raced = {
      ...fs,
      lstatSync: (name, options) => {
        const stat = fs.lstatSync(name, options);
        if (name === target.partialPath && ++partialLookups === 2) return Object.assign(Object.create(stat), { ino: stat.ino + 1 });
        return stat;
      }
    };
    expect(() => allocateRecoveryPartial({ target, allocationToken: TOKEN, fs: raced }))
      .toThrow(expect.objectContaining({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' }));
    expect(fs.readFileSync(target.partialPath, 'utf8')).toBe('original');
    expect(JSON.parse(fs.readFileSync(sidecarPath(target), 'utf8')).partial_ino).toBe(allocation.ino);
  });

  test('descriptor seal comparison accepts Number-valued filesystem shims without widening authority', () => {
    const target = bind();
    fs.writeFileSync(target.partialPath, 'sealed', { mode: 0o600 });
    const numericFs = {
      ...fs,
      lstatSync: (name, options) => {
        const stat = fs.lstatSync(name, options);
        if (name !== target.partialPath || !options || options.bigint !== true) return stat;
        return Object.assign(Object.create(stat), {
          isFile: () => stat.isFile(),
          isSymbolicLink: () => stat.isSymbolicLink(),
          mode: Number(stat.mode), uid: Number(stat.uid), dev: Number(stat.dev), ino: Number(stat.ino),
          nlink: Number(stat.nlink), size: Number(stat.size), mtimeNs: Number(stat.mtimeNs),
          ctimeNs: Number(stat.ctimeNs), birthtimeNs: Number(stat.birthtimeNs)
        });
      }
    };
    const stat = fs.lstatSync(target.partialPath);
    const seal = captureFileSeal(numericFs, target.partialPath, stat.dev, stat.ino, 1);
    expect(seal).not.toBeNull();
    expect(matchesFileSeal(numericFs, target.partialPath, seal)).toBe(true);
  });

  test('cleanup refuses cached allocations whose partial attributes or anchor identity changed', () => {
    const target = bind();
    const allocation = allocateRecoveryPartial({ target, allocationToken: TOKEN, content: 'keep' });
    fs.chmodSync(target.partialPath, 0o644);
    expect(() => cleanTransientPartial({ target, allocationToken: TOKEN }))
      .toThrow(expect.objectContaining({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' }));
    fs.chmodSync(target.partialPath, 0o600);
    fs.unlinkSync(target.partialPath);
    const retainedAnchorPath = path.join(target.targetDir, 'retained-original-anchor');
    fs.renameSync(anchorPath(target), retainedAnchorPath);
    fs.writeFileSync(anchorPath(target), 'foreign-anchor', { mode: 0o600, flag: 'wx' });
    const record = recordFor(target);
    record.allocation = { token: TOKEN, dev: allocation.dev, ino: allocation.ino, jobId: JOB_ID, archiveSha256: ARCHIVE_SHA, recoveryId: RECOVERY_ID };
    record.sidecarDev = fs.lstatSync(sidecarPath(target)).dev;
    record.sidecarIno = fs.lstatSync(sidecarPath(target)).ino;
    expect(() => cleanTransientPartialCore(record, { allocationToken: TOKEN, fsImpl: fs }))
      .toThrow(expect.objectContaining({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' }));
    expect(fs.readFileSync(anchorPath(target), 'utf8')).toBe('foreign-anchor');
    expect(fs.existsSync(sidecarPath(target))).toBe(true);
  });

  test('public cleanup refuses replaced foreign anchor and preserves all original payloads', () => {
    const target = bind();
    const allocation = allocateRecoveryPartial({ target, allocationToken: TOKEN, content: 'retained-partial' });
    const originalAnchor = path.join(target.targetDir, 'original-anchor-inode');
    fs.renameSync(anchorPath(target), originalAnchor);
    fs.writeFileSync(anchorPath(target), 'foreign-anchor-bytes', { mode: 0o600, flag: 'wx' });
    expect(() => cleanTransientPartial({ target, allocationToken: allocation.allocationToken }))
      .toThrow(expect.objectContaining({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' }));
    expect(fs.readFileSync(target.partialPath, 'utf8')).toBe('retained-partial');
    expect(fs.readFileSync(anchorPath(target), 'utf8')).toBe('foreign-anchor-bytes');
    expect(fs.existsSync(originalAnchor)).toBe(true);
    expect(fs.existsSync(sidecarPath(target))).toBe(true);
  });

  test('mutation topology guard rejects an extra data alias before allocation callbacks', () => {
    const target = bind();
    const allocation = allocateRecoveryPartial({ target, allocationToken: TOKEN, content: 'owned-bytes' });
    const alias = path.join(target.targetDir, 'mutation-alias');
    fs.linkSync(target.partialPath, alias);
    expect(() => allocateRecoveryPartial({ target, allocationToken: allocation.allocationToken }))
      .toThrow(expect.objectContaining({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' }));
    expect(fs.readFileSync(alias, 'utf8')).toBe('owned-bytes');
    expect(fs.readFileSync(target.partialPath, 'utf8')).toBe('owned-bytes');
    expect(fs.existsSync(anchorPath(target))).toBe(true);
    expect(fs.existsSync(sidecarPath(target))).toBe(true);
  });

  test('target owner rejects invalid work and competing handles, permits nested work, then releases', async () => {
    const target = bind();
    await expect(withRecoveryTargetMutation({ target, operation: null }))
      .rejects.toMatchObject({ code: 'SENSOR_RECOVERY_TARGET_INVALID' });
    let release;
    let signalEntered;
    const entered = new Promise(resolve => { signalEntered = resolve; });
    const first = withRecoveryTargetMutation({ target, operation: async () => {
      const nested = await withRecoveryTargetMutation({ target, operation: async () => 'nested' });
      expect(nested).toBe('nested');
      signalEntered();
      await new Promise(resolve => { release = resolve; });
      throw new Error('intentional owner unwind');
    } });
    await entered;
    await expect(withRecoveryTargetMutation({ target, operation: async () => 'must-not-run' }))
      .rejects.toMatchObject({ code: 'SENSOR_RECOVERY_TARGET_DIVERGENT' });
    release();
    await expect(first).rejects.toThrow('intentional owner unwind');
    await expect(withRecoveryTargetMutation({ target, operation: async () => 'released' })).resolves.toBe('released');
  });

  test('retained-partial validation distinguishes absence from invalid DLA proof', async () => {
    const target = bind();
    expect(await validateRetainedRecoveryPartial({ target, validator: async () => ({ valid: true }) }))
      .toEqual({ valid: false, allocationToken: null });

    allocateRecoveryPartial({ target, allocationToken: TOKEN, content: 'not-a-dla' });
    expect(await validateRetainedRecoveryPartial({
      target,
      validator: async () => { throw Object.assign(new Error('invalid DLA schema'), { code: 'DLA_SCHEMA_INVALID' }); }
    })).toEqual({ valid: false, allocationToken: TOKEN });
    expect(await validateRetainedRecoveryPartial({
      target,
      validator: async (_file, binding) => ({ valid: false, ...binding })
    })).toEqual({ valid: false, allocationToken: TOKEN });
  });

  test('retained partial preflight refuses anchor-only repair when a final path appeared', async () => {
    const target = bind();
    allocateRecoveryPartial({ target, allocationToken: TOKEN, content: 'owned' });
    fs.unlinkSync(target.partialPath);
    fs.writeFileSync(target.dbPath, 'foreign-final', { mode: 0o600, flag: 'wx' });
    await expect(validateRetainedRecoveryPartial({ target, validator: async () => ({ valid: true }) }))
      .rejects.toMatchObject({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' });
    expect(fs.existsSync(target.partialPath)).toBe(false);
    expect(fs.lstatSync(anchorPath(target)).nlink).toBe(1);
    expect(fs.readFileSync(target.dbPath, 'utf8')).toBe('foreign-final');
  });

  test('retained partial proof rejects malformed proof objects and releases its ownership lease', async () => {
    const target = bind();
    allocateRecoveryPartial({ target, allocationToken: TOKEN, content: 'partial' });
    const malformedProof = {};
    Object.defineProperty(malformedProof, 'valid', { get() { throw new TypeError('broken proof accessor'); } });
    await expect(validateRetainedRecoveryPartial({ target, validator: async () => malformedProof }))
      .rejects.toThrow('broken proof accessor');
    await expect(withRecoveryTargetMutation({ target, operation: async () => 'released' })).resolves.toBe('released');
    expect(fs.existsSync(target.partialPath)).toBe(true);
    expect(fs.existsSync(anchorPath(target))).toBe(true);
  });

  test('retained validator callback failures release every pinned descriptor and the mutation owner', async () => {
    const target = bind();
    allocateRecoveryPartial({ target, allocationToken: TOKEN, content: 'partial' });
    const opened = new Set();
    const trackingFs = {
      ...fs,
      openSync: (name, flags, mode) => {
        const fd = fs.openSync(name, flags, mode);
        opened.add(fd);
        return fd;
      },
      closeSync: fd => { opened.delete(fd); return fs.closeSync(fd); }
    };
    await expect(validateRetainedRecoveryPartial({
      target, fs: trackingFs,
      validator: async () => { throw Object.assign(new Error('I/O failed'), { code: 'EIO' }); }
    })).rejects.toMatchObject({ code: 'EIO' });
    expect(opened.size).toBe(0);
    await expect(withRecoveryTargetMutation({ target, operation: async () => 'released' })).resolves.toBe('released');
  });

  test('public validation lease is usable in the validator, rejects reentrant cleanup, then expires', async () => {
    const target = bind();
    const allocation = allocateRecoveryPartial({ target, allocationToken: TOKEN, content: 'not-sqlite' });
    let callbackOpenError;
    let reentrantError;
    let capturedLease;
    let capturedBinding;
    const DatabaseSpy = jest.fn(() => { throw new Error('database constructor reached'); });
    await expect(publishRecoveryTarget({
      target,
      allocationToken: TOKEN,
      validatePartial: async (filePath, binding, lease) => {
        capturedLease = lease;
        capturedBinding = binding;
        try { openDla({ dbPath: filePath, Database: DatabaseSpy, fs, recoveryLease: lease, recoveryBinding: binding }); }
        catch (error) { callbackOpenError = error; }
        try { cleanTransientPartial({ target, allocationToken: allocation.allocationToken }); }
        catch (error) { reentrantError = error; }
        throw Object.assign(new Error('synthetic DLA invalidity'), { code: 'DLA_SCHEMA_INVALID' });
      }
    })).rejects.toMatchObject({ code: 'SENSOR_RECOVERY_PARTIAL_INVALID' });
    expect(callbackOpenError.message).toBe('database constructor reached');
    expect(DatabaseSpy).toHaveBeenCalledTimes(1);
    expect(reentrantError).toMatchObject({ code: 'SENSOR_RECOVERY_TARGET_DIVERGENT' });
    expect(fs.readFileSync(target.partialPath, 'utf8')).toBe('not-sqlite');
    expect(fs.existsSync(anchorPath(target))).toBe(true);
    expect(fs.existsSync(sidecarPath(target))).toBe(true);
    const ExpiredDatabase = jest.fn(() => { throw new Error('expired lease opened SQLite'); });
    expect(() => openDla({ dbPath: target.partialPath, Database: ExpiredDatabase, fs, recoveryLease: capturedLease, recoveryBinding: capturedBinding }))
      .toThrow(expect.objectContaining({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' }));
    expect(ExpiredDatabase).not.toHaveBeenCalled();
  });

  test('control-file replacement during callback invalidates the active lease and retains the partial', async () => {
    const target = bind();
    allocateRecoveryPartial({ target, allocationToken: TOKEN, content: 'control-bound' });
    const originalLedger = fs.readFileSync(target.ledgerPath);
    const movedLedger = path.join(target.targetDir, 'retained-ledger-inode');
    await expect(validateRetainedRecoveryPartial({
      target,
      validator: async (_file, binding) => {
        fs.renameSync(target.ledgerPath, movedLedger);
        fs.writeFileSync(target.ledgerPath, originalLedger, { mode: 0o600, flag: 'wx' });
        return { valid: true, ...binding };
      }
    })).rejects.toMatchObject({ code: 'SENSOR_RECOVERY_STORAGE_INSECURE' });
    expect(fs.existsSync(movedLedger)).toBe(true);
    expect(fs.readFileSync(target.partialPath, 'utf8')).toBe('control-bound');
    expect(fs.existsSync(anchorPath(target))).toBe(true);
    expect(fs.existsSync(sidecarPath(target))).toBe(true);
  });

  test.each(['EIO', 'SQLITE_IOERR', 'SQLITE_FULL'])('storage failure %s is not treated as invalid-DLA rebuild permission', async code => {
    const target = bind();
    allocateRecoveryPartial({ target, allocationToken: TOKEN, content: 'keep-after-storage-failure' });
    await expect(validateRetainedRecoveryPartial({
      target,
      validator: async () => { throw Object.assign(new Error('storage unavailable'), { code }); }
    })).rejects.toMatchObject({ code });
    expect(fs.readFileSync(target.partialPath, 'utf8')).toBe('keep-after-storage-failure');
    expect(fs.existsSync(anchorPath(target))).toBe(true);
    expect(fs.existsSync(sidecarPath(target))).toBe(true);
  });

  test('validator reentrancy is rejected and the captured lease expires after callback unwind', async () => {
    const target = bind();
    const allocation = allocateRecoveryPartial({ target, allocationToken: TOKEN, content: 'not-sqlite' });
    let capturedLease;
    let capturedBinding;
    let reentrantError;
    const DatabaseSpy = jest.fn(() => { throw new Error('Database open should be denied by expired lease'); });
    const validator = async (filePath, binding, lease) => {
      capturedLease = lease;
      capturedBinding = binding;
      try { cleanTransientPartial({ target, allocationToken: allocation.allocationToken }); }
      catch (error) { reentrantError = error; }
      throw Object.assign(new Error('schema mismatch'), { code: 'DLA_SCHEMA_INVALID' });
    };
    await expect(publishRecoveryTarget({ target, allocationToken: TOKEN, validatePartial: validator }))
      .rejects.toMatchObject({ code: 'SENSOR_RECOVERY_PARTIAL_INVALID' });
    expect(reentrantError).toMatchObject({ code: 'SENSOR_RECOVERY_TARGET_DIVERGENT' });
    expect(fs.readFileSync(target.partialPath, 'utf8')).toBe('not-sqlite');
    expect(fs.existsSync(anchorPath(target))).toBe(true);
    expect(fs.existsSync(sidecarPath(target))).toBe(true);
    expect(() => openDla({ dbPath: target.partialPath, Database: DatabaseSpy, fs, recoveryLease: capturedLease, recoveryBinding: capturedBinding }))
      .toThrow(expect.objectContaining({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' }));
    expect(DatabaseSpy).not.toHaveBeenCalled();
  });

  test('validation control pins reject a replaced ledger even when bytes are copied back', async () => {
    const target = bind();
    allocateRecoveryPartial({ target, allocationToken: TOKEN, content: 'keep' });
    const originalLedger = fs.readFileSync(target.ledgerPath);
    const heldLedger = path.join(target.targetDir, 'held-original-ledger');
    let leaseError;
    await expect(validateRetainedRecoveryPartial({
      target,
      validator: async (filePath, binding, lease) => {
        fs.renameSync(target.ledgerPath, heldLedger);
        fs.writeFileSync(target.ledgerPath, originalLedger, { mode: 0o600, flag: 'wx' });
        const DatabaseSpy = jest.fn(() => { throw new Error('Database must not open with changed control pins'); });
        try { openDla({ dbPath: filePath, Database: DatabaseSpy, fs, recoveryLease: lease, recoveryBinding: binding }); }
        catch (error) { leaseError = error; }
        return { valid: true, ...binding };
      }
    })).rejects.toMatchObject({ code: 'SENSOR_RECOVERY_STORAGE_INSECURE' });
    expect(leaseError).toMatchObject({ code: 'SENSOR_RECOVERY_STORAGE_INSECURE' });
    expect(fs.existsSync(heldLedger)).toBe(true);
    expect(fs.readFileSync(target.partialPath, 'utf8')).toBe('keep');
    expect(fs.existsSync(anchorPath(target))).toBe(true);
    expect(fs.existsSync(sidecarPath(target))).toBe(true);
  });

  test('inspection rejects forged targets and keeps anchor-only recovery non-successful', () => {
    expect(() => inspectRecoveryTarget({ target: null }))
      .toThrow(expect.objectContaining({ code: 'SENSOR_RECOVERY_TARGET_INVALID' }));
    const target = bind();
    const allocation = allocateRecoveryPartial({ target, allocationToken: TOKEN, content: 'partial' });
    fs.unlinkSync(target.partialPath);
    const restarted = bind();
    expect(inspectRecoveryTarget({ target: restarted }).status).toBe('reconcile_required');
    expect(fs.lstatSync(anchorPath(restarted))).toMatchObject({ ino: allocation.ino, nlink: 1 });
  });

  test('inspection classifies each owned restart topology without publishing success', () => {
    const target = bind();
    allocateRecoveryPartial({ target, allocationToken: TOKEN, content: 'data' });
    expect(inspectRecoveryTarget({ target }).status).toBe('partial_present');
    fs.linkSync(target.partialPath, target.dbPath);
    expect(inspectRecoveryTarget({ target }).status).toBe('reconcile_required');
    fs.unlinkSync(target.partialPath);
    expect(inspectRecoveryTarget({ target }).status).toBe('reconcile_required');
    fs.unlinkSync(anchorPath(target));
    expect(inspectRecoveryTarget({ target }).status).toBe('reconcile_required');
  });

  test('fresh resolution maps stale allocation metadata to manual resolution and preserves all data', () => {
    const target = bind();
    allocateRecoveryPartial({ target, allocationToken: TOKEN, content: 'keep' });
    const sidecar = JSON.parse(fs.readFileSync(sidecarPath(target), 'utf8'));
    sidecar.contract_version = 'sensor-recovery-partial-allocation-v1';
    fs.writeFileSync(sidecarPath(target), JSON.stringify(sidecar), { mode: 0o600 });
    expect(() => bind()).toThrow(expect.objectContaining({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' }));
    expect(fs.readFileSync(target.partialPath, 'utf8')).toBe('keep');
    expect(fs.existsSync(anchorPath(target))).toBe(true);
  });

  test('final-only target without allocation metadata remains positively validated and compatible', async () => {
    const target = bind();
    allocateRecoveryPartial({ target, allocationToken: TOKEN, content: 'final' });
    fs.linkSync(target.partialPath, target.dbPath);
    fs.unlinkSync(target.partialPath);
    fs.unlinkSync(anchorPath(target));
    fs.unlinkSync(sidecarPath(target));
    const restarted = bind();
    await expect(publishRecoveryTarget({ target: restarted, validateExisting: async (_file, binding) => ({ valid: true, ...binding }) }))
      .resolves.toMatchObject({ status: 'verified_existing' });
    expect(fs.readFileSync(target.dbPath, 'utf8')).toBe('final');
    expect(fs.lstatSync(target.dbPath).nlink).toBe(1);
  });

  test('linkpair with a foreign fourth inode alias is retained as manual resolution', async () => {
    const target = bind();
    allocateRecoveryPartial({ target, allocationToken: TOKEN, content: 'owned' });
    fs.linkSync(target.partialPath, target.dbPath);
    const alias = path.join(target.targetDir, 'extra-linkpair-alias');
    fs.linkSync(target.dbPath, alias);
    const validator = jest.fn(async (_file, binding) => ({ valid: true, ...binding }));
    await expect(publishRecoveryTarget({ target, validateExisting: validator }))
      .rejects.toMatchObject({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' });
    expect(validator).not.toHaveBeenCalled();
    expect(fs.readFileSync(target.partialPath, 'utf8')).toBe('owned');
    expect(fs.readFileSync(alias, 'utf8')).toBe('owned');
    expect(fs.existsSync(anchorPath(target))).toBe(true);
    expect(fs.existsSync(sidecarPath(target))).toBe(true);
  });

  test('ledger-fsync uncertainty keeps the final bytes and is recoverable from a fresh handle', async () => {
    const target = bind();
    allocateRecoveryPartial({ target, allocationToken: TOKEN, content: 'durable-payload' });
    const ledger = path.join(target.targetDir, 'target-binding.json');
    const ledgerFds = new Set();
    const faultFs = {
      ...fs,
      openSync: (name, flags, mode) => {
        const fd = fs.openSync(name, flags, mode);
        if (name === ledger) ledgerFds.add(fd);
        return fd;
      },
      fsyncSync: fd => {
        if (ledgerFds.has(fd)) { const error = new Error('EIO'); error.code = 'EIO'; throw error; }
        return fs.fsyncSync(fd);
      }
    };
    const proof = async (_file, binding) => ({ valid: true, ...binding });
    await expect(publishRecoveryTarget({ target, allocationToken: TOKEN, validatePartial: proof, fs: faultFs }))
      .rejects.toMatchObject({ code: 'SENSOR_RECOVERY_FSYNC_UNCERTAIN' });
    expect(fs.readFileSync(target.dbPath, 'utf8')).toBe('durable-payload');
    expect(fs.lstatSync(target.dbPath).nlink).toBe(1);
    expect(fs.existsSync(target.partialPath)).toBe(false);
    expect(fs.existsSync(anchorPath(target))).toBe(false);
    expect(fs.existsSync(sidecarPath(target))).toBe(false);
    const restarted = bind();
    await expect(publishRecoveryTarget({ target: restarted, validateExisting: proof })).resolves.toMatchObject({ status: 'verified_existing' });
    expect(fs.readFileSync(restarted.dbPath, 'utf8')).toBe('durable-payload');
  });

  test('publication fsyncs the directory after final link creation and before partial unlink', async () => {
    const target = bind();
    allocateRecoveryPartial({ target, allocationToken: TOKEN, content: 'ordered-data' });
    const events = [];
    const directoryFds = new Set();
    const orderingFs = {
      ...fs,
      openSync: (name, flags, mode) => {
        const fd = fs.openSync(name, flags, mode);
        if (name === target.targetDir) directoryFds.add(fd);
        return fd;
      },
      closeSync: fd => { directoryFds.delete(fd); return fs.closeSync(fd); },
      fsyncSync: fd => {
        if (directoryFds.has(fd)) events.push('target-directory-fsync');
        return fs.fsyncSync(fd);
      },
      linkSync: (from, to) => { fs.linkSync(from, to); if (to === target.dbPath) events.push('final-link'); },
      unlinkSync: name => { if (name === target.partialPath) events.push('partial-unlink'); return fs.unlinkSync(name); }
    };
    await publishRecoveryTarget({
      target,
      allocationToken: TOKEN,
      validatePartial: async (_file, binding) => ({ valid: true, ...binding }),
      fs: orderingFs
    });
    expect(events.indexOf('final-link')).toBeGreaterThanOrEqual(0);
    expect(events.indexOf('target-directory-fsync')).toBeGreaterThan(events.indexOf('final-link'));
    expect(events.indexOf('partial-unlink')).toBeGreaterThan(events.indexOf('target-directory-fsync'));
  });

  test('extra final alias fails closed without publishing or deleting ownership metadata', async () => {
    const target = bind();
    const allocated = allocateRecoveryPartial({ target, allocationToken: TOKEN, content: 'foreign-link-data' });
    fs.linkSync(target.partialPath, target.dbPath);
    fs.unlinkSync(target.partialPath);
    const extra = path.join(target.targetDir, 'unowned-final-alias');
    fs.linkSync(target.dbPath, extra);
    const validator = jest.fn(async (_file, binding) => ({ valid: true, ...binding }));
    await expect(publishRecoveryTarget({ target, allocationToken: allocated.allocationToken, validateExisting: validator }))
      .rejects.toMatchObject({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' });
    expect(validator).not.toHaveBeenCalled();
    expect(fs.existsSync(anchorPath(target))).toBe(true);
    expect(fs.existsSync(sidecarPath(target))).toBe(true);
    expect(fs.readFileSync(target.dbPath, 'utf8')).toBe('foreign-link-data');
    expect(fs.lstatSync(target.dbPath).nlink).toBe(3);
  });

  test('a fourth inode alias is rejected as a foreign topology before validation', async () => {
    const target = bind();
    allocateRecoveryPartial({ target, allocationToken: TOKEN, content: 'retained' });
    fs.linkSync(target.partialPath, target.dbPath);
    fs.unlinkSync(target.partialPath);
    const extraOne = path.join(target.targetDir, 'alias-one');
    const extraTwo = path.join(target.targetDir, 'alias-two');
    fs.linkSync(target.dbPath, extraOne);
    fs.linkSync(target.dbPath, extraTwo);
    const validator = jest.fn(async (_file, binding) => ({ valid: true, ...binding }));
    await expect(publishRecoveryTarget({ target, validateExisting: validator }))
      .rejects.toMatchObject({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' });
    expect(validator).not.toHaveBeenCalled();
    expect(fs.existsSync(anchorPath(target))).toBe(true);
    expect(fs.existsSync(sidecarPath(target))).toBe(true);
    expect(fs.lstatSync(target.dbPath).nlink).toBe(4);
    expect(fs.readFileSync(extraOne)).toEqual(fs.readFileSync(target.dbPath));
    expect(fs.readFileSync(extraTwo)).toEqual(fs.readFileSync(target.dbPath));
  });

  test('positive forward resume accepts final plus sidecar after anchor unlink', async () => {
    const target = bind();
    allocateRecoveryPartial({ target, allocationToken: TOKEN, content: 'forward-only' });
    fs.linkSync(target.partialPath, target.dbPath);
    fs.unlinkSync(target.partialPath);
    fs.unlinkSync(anchorPath(target));
    const validator = async (_file, binding) => ({ valid: true, ...binding });
    await expect(publishRecoveryTarget({ target, validateExisting: validator }))
      .resolves.toMatchObject({ status: 'verified_existing' });
    expect(fs.readFileSync(target.dbPath, 'utf8')).toBe('forward-only');
    expect(fs.lstatSync(target.dbPath).nlink).toBe(1);
    expect(fs.existsSync(sidecarPath(target))).toBe(false);
  });

  test('forward finalization refuses a final-path identity swap before validation', async () => {
    const target = bind();
    allocateRecoveryPartial({ target, allocationToken: TOKEN, content: 'owned' });
    fs.linkSync(target.partialPath, target.dbPath);
    fs.unlinkSync(target.partialPath);
    const baseStat = fs.lstatSync(target.dbPath);
    let finalCalls = 0;
    const replacementFs = {
      ...fs,
      lstatSync: (name, options) => {
        const stat = fs.lstatSync(name, options);
        if (name === target.dbPath && ++finalCalls === 5) return Object.assign(Object.create(stat), { ino: stat.ino + 1 });
        return stat;
      }
    };
    const validator = jest.fn(async (_file, binding) => ({ valid: true, ...binding }));
    await expect(publishRecoveryTarget({ target, validateExisting: validator, fs: replacementFs }))
      .rejects.toMatchObject({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' });
    expect(validator).not.toHaveBeenCalled();
    expect(fs.lstatSync(target.dbPath).ino).toBe(baseStat.ino);
    expect(fs.existsSync(anchorPath(target))).toBe(true);
    expect(fs.existsSync(sidecarPath(target))).toBe(true);
  });
});
