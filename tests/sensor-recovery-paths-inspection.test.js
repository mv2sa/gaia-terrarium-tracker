'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  TARGET_DB_FILENAME,
  TARGET_PARTIAL_FILENAME,
  resolveRecoveryTarget,
  allocateRecoveryPartial,
  publishRecoveryTarget,
  cleanTransientPartial,
  inspectRecoveryTarget
} = require('../lib/sensor-recovery-paths');

describe('sensor-recovery-paths inspection & status taxonomy', () => {
  let tempRoot;
  let validRecoveryRoot;
  let liveAuthDir;
  let notesDir;
  let authDir;

  const validRecoveryId = '11111111222233334444555566667777';
  const validArchiveSha = 'a'.repeat(64);
  const validJobId = '11111111-2222-4aaa-8bbb-555566667777';

  const makeValidProof = target => ({
    valid: true,
    recoveryId: target.recoveryId,
    jobId: target.jobId,
    archiveSha256: target.archiveSha256
  });

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rec-paths-ins-'));
    fs.chmodSync(tempRoot, 0o700);

    validRecoveryRoot = path.join(tempRoot, 'sensor-recovery');
    fs.mkdirSync(validRecoveryRoot, { mode: 0o700 });

    liveAuthDir = path.join(tempRoot, 'authority');
    fs.mkdirSync(liveAuthDir, { mode: 0o700 });

    notesDir = path.join(tempRoot, 'notes');
    fs.mkdirSync(notesDir, { mode: 0o700 });

    authDir = path.join(notesDir, 'auth');
    fs.mkdirSync(authDir, { mode: 0o700 });
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  const getProtectedRoots = () => ({
    authorityDir: liveAuthDir,
    notesDir,
    authDir
  });

  test('target directory missing with ENOENT returns not_found', () => {
    const target = resolveRecoveryTarget({
      recoveryRoot: validRecoveryRoot,
      recoveryId: validRecoveryId,
      archiveSha256: validArchiveSha,
      jobId: validJobId,
      protectedRoots: getProtectedRoots(),
      fs
    });

    fs.rmSync(target.targetDir, { recursive: true, force: true });
    const ins = inspectRecoveryTarget({ target, fs });
    expect(ins.status).toBe('not_found');
    expect(ins.exists).toBe(false);
    expect(ins.publicSummary()).toEqual({ recoveryId: validRecoveryId, status: 'not_found' });
  });

  test('target directory lstat throwing unexpected error rethrows', () => {
    const target = resolveRecoveryTarget({
      recoveryRoot: validRecoveryRoot,
      recoveryId: validRecoveryId,
      archiveSha256: validArchiveSha,
      jobId: validJobId,
      protectedRoots: getProtectedRoots(),
      fs
    });

    const mockThrowFs = {
      ...fs,
      lstatSync: p => {
        if (p === target.targetDir) {
          const err = new Error('EBUSY');
          err.code = 'EBUSY';
          throw err;
        }
        return fs.lstatSync(p);
      }
    };

    expect(() => inspectRecoveryTarget({ target, fs: mockThrowFs })).toThrow('EBUSY');
  });

  test('target directory corrupt attributes return corrupt status', () => {
    const target = resolveRecoveryTarget({
      recoveryRoot: validRecoveryRoot,
      recoveryId: validRecoveryId,
      archiveSha256: validArchiveSha,
      jobId: validJobId,
      protectedRoots: getProtectedRoots(),
      fs
    });

    // Wrong mode
    fs.chmodSync(target.targetDir, 0o755);
    let ins = inspectRecoveryTarget({ target, fs });
    expect(ins.status).toBe('corrupt');
    expect(ins.publicSummary()).toEqual({ recoveryId: validRecoveryId, status: 'corrupt' });
    fs.chmodSync(target.targetDir, 0o700);

    // Symlink
    const alt = path.join(tempRoot, 'alt');
    fs.mkdirSync(alt, { mode: 0o700 });
    fs.rmSync(target.targetDir, { recursive: true, force: true });
    fs.symlinkSync(alt, target.targetDir);
    ins = inspectRecoveryTarget({ target, fs });
    expect(ins.status).toBe('corrupt');
    expect(ins.publicSummary()).toEqual({ recoveryId: validRecoveryId, status: 'corrupt' });
    fs.unlinkSync(target.targetDir);
  });

  test('ledger file stat error distinctions (inaccessible, corrupt, rethrow)', () => {
    const target = resolveRecoveryTarget({
      recoveryRoot: validRecoveryRoot,
      recoveryId: validRecoveryId,
      archiveSha256: validArchiveSha,
      jobId: validJobId,
      protectedRoots: getProtectedRoots(),
      fs
    });

    // EPERM on ledger stat -> inaccessible
    const mockEpermFs = {
      ...fs,
      lstatSync: p => {
        if (p === target.ledgerPath) {
          const err = new Error('EPERM');
          err.code = 'EPERM';
          throw err;
        }
        return fs.lstatSync(p);
      }
    };
    let ins = inspectRecoveryTarget({ target, fs: mockEpermFs });
    expect(ins.status).toBe('inaccessible');
    expect(ins.publicSummary()).toEqual({ recoveryId: validRecoveryId, status: 'inaccessible' });

    // Unexpected error on ledger stat -> rethrows
    const mockThrowFs = {
      ...fs,
      lstatSync: p => {
        if (p === target.ledgerPath) {
          const err = new Error('EIO');
          err.code = 'EIO';
          throw err;
        }
        return fs.lstatSync(p);
      }
    };
    expect(() => inspectRecoveryTarget({ target, fs: mockThrowFs })).toThrow('EIO');

    // Ledger is symlink -> corrupt
    fs.unlinkSync(target.ledgerPath);
    const outside = path.join(tempRoot, 'out.json');
    fs.writeFileSync(outside, '{}', { mode: 0o600 });
    fs.symlinkSync(outside, target.ledgerPath);
    ins = inspectRecoveryTarget({ target, fs });
    expect(ins.status).toBe('corrupt');
    expect(ins.publicSummary()).toEqual({ recoveryId: validRecoveryId, status: 'corrupt' });
    fs.unlinkSync(target.ledgerPath);
  });

  test('ledger parse and schema validations during inspection', () => {
    const target = resolveRecoveryTarget({
      recoveryRoot: validRecoveryRoot,
      recoveryId: validRecoveryId,
      archiveSha256: validArchiveSha,
      jobId: validJobId,
      protectedRoots: getProtectedRoots(),
      fs
    });

    // Unreadable ledger file
    const mockReadFailFs = {
      ...fs,
      readFileSync: (p, enc) => {
        if (p === target.ledgerPath) throw new Error('read failure');
        return fs.readFileSync(p, enc);
      }
    };
    let ins = inspectRecoveryTarget({ target, fs: mockReadFailFs });
    expect(ins.status).toBe('corrupt');
    expect(ins.publicSummary()).toEqual({ recoveryId: validRecoveryId, status: 'corrupt' });

    // Ledger with extra fields -> corrupt
    fs.writeFileSync(target.ledgerPath, JSON.stringify({
      contract_version: 'sensor-recovery-target-binding-v1',
      recovery_id: validRecoveryId,
      job_id: validJobId,
      archive_sha256: validArchiveSha,
      bound_at_utc: new Date().toISOString(),
      extra: 'evil'
    }), { mode: 0o600 });
    ins = inspectRecoveryTarget({ target, fs });
    expect(ins.status).toBe('corrupt');
    expect(ins.publicSummary()).toEqual({ recoveryId: validRecoveryId, status: 'corrupt' });

    // Ledger with bad contract version -> corrupt
    fs.writeFileSync(target.ledgerPath, JSON.stringify({
      contract_version: 'bad-version',
      recovery_id: validRecoveryId,
      job_id: validJobId,
      archive_sha256: validArchiveSha,
      bound_at_utc: new Date().toISOString()
    }), { mode: 0o600 });
    ins = inspectRecoveryTarget({ target, fs });
    expect(ins.status).toBe('corrupt');
    expect(ins.publicSummary()).toEqual({ recoveryId: validRecoveryId, status: 'corrupt' });
  });

  test('dbPath and partialPath stat errors handle EACCES and rethrow other errors', () => {
    const target = resolveRecoveryTarget({
      recoveryRoot: validRecoveryRoot,
      recoveryId: validRecoveryId,
      archiveSha256: validArchiveSha,
      jobId: validJobId,
      protectedRoots: getProtectedRoots(),
      fs
    });

    // dbPath EACCES -> inaccessible
    const mockDbEaccesFs = {
      ...fs,
      lstatSync: p => {
        if (p === target.dbPath) {
          const err = new Error('EACCES');
          err.code = 'EACCES';
          throw err;
        }
        return fs.lstatSync(p);
      }
    };
    let ins = inspectRecoveryTarget({ target, fs: mockDbEaccesFs });
    expect(ins.status).toBe('inaccessible');
    expect(ins.publicSummary()).toEqual({ recoveryId: validRecoveryId, status: 'inaccessible' });

    // dbPath other error -> rethrows
    const mockDbThrowFs = {
      ...fs,
      lstatSync: p => {
        if (p === target.dbPath) {
          const err = new Error('EIO');
          err.code = 'EIO';
          throw err;
        }
        return fs.lstatSync(p);
      }
    };
    expect(() => inspectRecoveryTarget({ target, fs: mockDbThrowFs })).toThrow('EIO');

    // partialPath EPERM -> inaccessible
    const mockPartialEpermFs = {
      ...fs,
      lstatSync: p => {
        if (p === target.partialPath) {
          const err = new Error('EPERM');
          err.code = 'EPERM';
          throw err;
        }
        return fs.lstatSync(p);
      }
    };
    ins = inspectRecoveryTarget({ target, fs: mockPartialEpermFs });
    expect(ins.status).toBe('inaccessible');
    expect(ins.publicSummary()).toEqual({ recoveryId: validRecoveryId, status: 'inaccessible' });

    // partialPath other error -> rethrows
    const mockPartialThrowFs = {
      ...fs,
      lstatSync: p => {
        if (p === target.partialPath) {
          const err = new Error('EIO');
          err.code = 'EIO';
          throw err;
        }
        return fs.lstatSync(p);
      }
    };
    expect(() => inspectRecoveryTarget({ target, fs: mockPartialThrowFs })).toThrow('EIO');
  });

  test('db and partial file corrupt attributes during inspection', () => {
    const target = resolveRecoveryTarget({
      recoveryRoot: validRecoveryRoot,
      recoveryId: validRecoveryId,
      archiveSha256: validArchiveSha,
      jobId: validJobId,
      protectedRoots: getProtectedRoots(),
      fs
    });

    // db is symlink -> corrupt
    const out = path.join(tempRoot, 'out.db');
    fs.writeFileSync(out, 'db', { mode: 0o600 });
    fs.symlinkSync(out, target.dbPath);
    let ins = inspectRecoveryTarget({ target, fs });
    expect(ins.status).toBe('corrupt');
    expect(ins.publicSummary()).toEqual({ recoveryId: validRecoveryId, status: 'corrupt' });
    fs.unlinkSync(target.dbPath);

    // partial is symlink -> corrupt
    fs.symlinkSync(out, target.partialPath);
    ins = inspectRecoveryTarget({ target, fs });
    expect(ins.status).toBe('corrupt');
    expect(ins.publicSummary()).toEqual({ recoveryId: validRecoveryId, status: 'corrupt' });
    fs.unlinkSync(target.partialPath);

    // partial has hardlinks -> corrupt
    allocateRecoveryPartial({ target, fs, content: 'data' });
    const hl = path.join(target.targetDir, 'hl.partial');
    fs.linkSync(target.partialPath, hl);
    ins = inspectRecoveryTarget({ target, fs });
    expect(ins.status).toBe('manual_resolution_required');
    expect(ins.publicSummary()).toEqual({ recoveryId: validRecoveryId, status: 'manual_resolution_required' });
    fs.unlinkSync(hl);
    fs.unlinkSync(target.partialPath);
  });

  test('non-ENOENT stat error propagation in allocate, publish, and clean', async () => {
    const target = resolveRecoveryTarget({
      recoveryRoot: validRecoveryRoot,
      recoveryId: validRecoveryId,
      archiveSha256: validArchiveSha,
      jobId: validJobId,
      protectedRoots: getProtectedRoots(),
      fs
    });

    // allocateRecoveryPartial: partialPath lstat throwing non-ENOENT rethrows
    const mockAllocErrFs = {
      ...fs,
      lstatSync: p => {
        if (p === target.partialPath) {
          const err = new Error('EACCES');
          err.code = 'EACCES';
          throw err;
        }
        return fs.lstatSync(p);
      }
    };
    expect(() => allocateRecoveryPartial({ target, fs: mockAllocErrFs })).toThrow('EACCES');

    // publishRecoveryTarget: dbPath lstat throwing non-ENOENT rethrows
    const mockPubDbErrFs = {
      ...fs,
      lstatSync: p => {
        if (p === target.dbPath) {
          const err = new Error('EACCES');
          err.code = 'EACCES';
          throw err;
        }
        return fs.lstatSync(p);
      }
    };
    await expect(publishRecoveryTarget({
      target,
      validatePartial: async () => makeValidProof(target),
      fs: mockPubDbErrFs
    })).rejects.toThrow('EACCES');

    // publishRecoveryTarget: when dbExists=true, partialPath lstat throwing non-ENOENT rethrows
    fs.writeFileSync(target.dbPath, 'db-data', { mode: 0o600 });
    const mockPubPartialErrFs = {
      ...fs,
      lstatSync: p => {
        if (p === target.partialPath) {
          const err = new Error('EACCES');
          err.code = 'EACCES';
          throw err;
        }
        return fs.lstatSync(p);
      }
    };
    await expect(publishRecoveryTarget({
      target,
      validateExisting: async () => makeValidProof(target),
      fs: mockPubPartialErrFs
    })).rejects.toThrow('EACCES');

    // cleanTransientPartial: dbPath lstat throwing non-ENOENT rethrows
    fs.unlinkSync(target.dbPath);
    const allocation = allocateRecoveryPartial({ target, fs, content: 'data' });
    const mockCleanDbErrFs = {
      ...fs,
      lstatSync: p => {
        if (p === target.dbPath) {
          const err = new Error('EACCES');
          err.code = 'EACCES';
          throw err;
        }
        return fs.lstatSync(p);
      }
    };
    expect(() => cleanTransientPartial({ target, allocationToken: allocation.allocationToken, fs: mockCleanDbErrFs })).toThrow('EACCES');

    // Any final path, including a foreign inode, blocks token-bound cleanup.
    fs.writeFileSync(target.dbPath, 'foreign final', { mode: 0o600 });
    expect(() => cleanTransientPartial({ target, allocationToken: allocation.allocationToken, fs }))
      .toThrow(expect.objectContaining({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' }));
    expect(fs.existsSync(target.partialPath)).toBe(true);
    fs.unlinkSync(target.dbPath);
  });

  test('inspectRecoveryTarget root directory stat errors, unsafe attributes, and realpath mismatch', () => {
    const target = resolveRecoveryTarget({
      recoveryRoot: validRecoveryRoot,
      recoveryId: validRecoveryId,
      archiveSha256: validArchiveSha,
      jobId: validJobId,
      protectedRoots: getProtectedRoots(),
      fs
    });

    // 1. root directory missing with ENOENT -> not_found (line 633)
    const mockRootEnoentFs = {
      ...fs,
      lstatSync: p => {
        if (p === validRecoveryRoot) {
          const err = new Error('ENOENT');
          err.code = 'ENOENT';
          throw err;
        }
        return fs.lstatSync(p);
      }
    };
    let ins = inspectRecoveryTarget({ target, fs: mockRootEnoentFs });
    expect(ins.status).toBe('not_found');
    expect(ins.exists).toBe(false);

    // 2. root directory throwing EACCES -> inaccessible (line 634)
    const mockRootEaccesFs = {
      ...fs,
      lstatSync: p => {
        if (p === validRecoveryRoot) {
          const err = new Error('EACCES');
          err.code = 'EACCES';
          throw err;
        }
        return fs.lstatSync(p);
      }
    };
    ins = inspectRecoveryTarget({ target, fs: mockRootEaccesFs });
    expect(ins.status).toBe('inaccessible');
    expect(ins.exists).toBe(true);

    // 3. root directory unsafe attributes (wrong mode) -> corrupt (line 638)
    const mockRootCorruptFs = {
      ...fs,
      lstatSync: p => {
        const s = fs.lstatSync(p);
        if (p === validRecoveryRoot) return Object.assign(Object.create(s), { mode: 0o755 });
        return s;
      }
    };
    ins = inspectRecoveryTarget({ target, fs: mockRootCorruptFs });
    expect(ins.status).toBe('corrupt');

    // 4. target directory realpath mismatch -> corrupt (line 654)
    const mockRealpathMismatchFs = {
      ...fs,
      realpathSync: p => {
        if (p === target.targetDir) return '/different/virtual/realpath';
        return fs.realpathSync(p);
      }
    };
    ins = inspectRecoveryTarget({ target, fs: mockRealpathMismatchFs });
    expect(ins.status).toBe('corrupt');

    // 5. root directory throwing unexpected error -> rethrows (line 629)
    const mockRootBusyFs = {
      ...fs,
      lstatSync: p => {
        if (p === validRecoveryRoot) {
          const err = new Error('EBUSY');
          err.code = 'EBUSY';
          throw err;
        }
        return fs.lstatSync(p);
      }
    };
    expect(() => inspectRecoveryTarget({ target, fs: mockRootBusyFs })).toThrow('EBUSY');
  });
});
