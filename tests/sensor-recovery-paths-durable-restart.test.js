'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  TARGET_ALLOCATION_FILENAME,
  TARGET_ALLOCATION_ANCHOR_FILENAME,
  resolveRecoveryTarget,
  allocateRecoveryPartial,
  publishRecoveryTarget,
  cleanTransientPartial,
  inspectRecoveryTarget
} = require('../lib/sensor-recovery-paths');

describe('sensor-recovery-paths durable restart & crash reconciliation', () => {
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
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rec-paths-rst-'));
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

  test('Crash Case A: fresh target handle after process restart adopts exact owned partial via durable sidecar and publishes', async () => {
    // Process 1: allocate partial
    const target1 = resolveRecoveryTarget({
      recoveryRoot: validRecoveryRoot,
      recoveryId: validRecoveryId,
      archiveSha256: validArchiveSha,
      jobId: validJobId,
      protectedRoots: getProtectedRoots(),
      fs
    });

    const alloc1 = allocateRecoveryPartial({ target: target1, fs, content: 'partial-database-payload' });
    const sidecarPath = path.join(target1.targetDir, TARGET_ALLOCATION_FILENAME);
    expect(fs.existsSync(sidecarPath)).toBe(true);

    const sidecar = JSON.parse(fs.readFileSync(sidecarPath, 'utf8'));
    expect(sidecar.allocation_token).toBe(alloc1.allocationToken);
    expect(sidecar.recovery_id).toBe(validRecoveryId);

    // Process 1 crashes / handle discarded.
    // Process 2: fresh handle
    const target2 = resolveRecoveryTarget({
      recoveryRoot: validRecoveryRoot,
      recoveryId: validRecoveryId,
      archiveSha256: validArchiveSha,
      jobId: validJobId,
      protectedRoots: getProtectedRoots(),
      fs
    });

    // target2 recognized the owned allocation via durable sidecar!
    const res = await publishRecoveryTarget({
      target: target2,
      validatePartial: async p => {
        expect(p).toBe(target2.partialPath);
        return makeValidProof(target2);
      },
      fs
    });

    expect(res.status).toBe('published');
    expect(fs.existsSync(target2.dbPath)).toBe(true);
    expect(fs.existsSync(target2.partialPath)).toBe(false);
    expect(fs.existsSync(sidecarPath)).toBe(false);

    // Inspection with fresh handle now reflects published status
    const ins = inspectRecoveryTarget({ target: target2, fs });
    expect(ins.status).toBe('published');
  });

  test('Crash Case B: crash after linkSync - before unlink reconciles across fresh target handle', async () => {
    // Process 1: allocate and link, then simulate crash before unlink
    const target1 = resolveRecoveryTarget({
      recoveryRoot: validRecoveryRoot,
      recoveryId: validRecoveryId,
      archiveSha256: validArchiveSha,
      jobId: validJobId,
      protectedRoots: getProtectedRoots(),
      fs
    });
    allocateRecoveryPartial({ target: target1, fs, content: 'crash-db-content' });
    fs.linkSync(target1.partialPath, target1.dbPath);

    expect(fs.statSync(target1.dbPath).nlink).toBe(3);
    expect(fs.statSync(target1.partialPath).nlink).toBe(3);

    // Process 1 terminates. Process 2 starts:
    const target2 = resolveRecoveryTarget({
      recoveryRoot: validRecoveryRoot,
      recoveryId: validRecoveryId,
      archiveSha256: validArchiveSha,
      jobId: validJobId,
      protectedRoots: getProtectedRoots(),
      fs
    });

    // Inspect before reconcile reports reconcile_required
    let ins = inspectRecoveryTarget({ target: target2, fs });
    expect(ins.status).toBe('reconcile_required');

    const steps = [];
    const res = await publishRecoveryTarget({
      target: target2,
      validateExisting: async p => {
        expect(p).toBe(target2.dbPath);
        return makeValidProof(target2);
      },
      fs,
      step: name => steps.push(name)
    });

    expect(res.status).toBe('verified_existing');
    expect(fs.existsSync(target2.partialPath)).toBe(false);
    expect(fs.statSync(target2.dbPath).nlink).toBe(1);
    expect(steps).toContain('reconcile-linkpair-before-unlink');
    expect(steps).toContain('after-partial-unlink');
    expect(steps).toContain('after-anchor-unlink');

    // Inspect after reconcile reports published
    ins = inspectRecoveryTarget({ target: target2, fs });
    expect(ins.status).toBe('published');
  });

  test('Crash Case C: foreign same-UID partial without sidecar beside completed target is preserved and blocks fresh handle', async () => {
    const target1 = resolveRecoveryTarget({
      recoveryRoot: validRecoveryRoot,
      recoveryId: validRecoveryId,
      archiveSha256: validArchiveSha,
      jobId: validJobId,
      protectedRoots: getProtectedRoots(),
      fs
    });
    fs.writeFileSync(target1.dbPath, 'completed-db', { mode: 0o600 });
    fs.writeFileSync(target1.partialPath, 'foreign-unrecorded-partial', { mode: 0o600 });

    // Fresh handle
    const target2 = resolveRecoveryTarget({
      recoveryRoot: validRecoveryRoot,
      recoveryId: validRecoveryId,
      archiveSha256: validArchiveSha,
      jobId: validJobId,
      protectedRoots: getProtectedRoots(),
      fs
    });

    await expect(publishRecoveryTarget({
      target: target2,
      validateExisting: async () => makeValidProof(target2),
      fs
    })).rejects.toMatchObject({
      code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED',
      status: 409
    });

    // Foreign partial is preserved!
    expect(fs.existsSync(target2.partialPath)).toBe(true);
    expect(fs.readFileSync(target2.partialPath, 'utf8')).toBe('foreign-unrecorded-partial');
    expect(fs.readFileSync(target2.dbPath, 'utf8')).toBe('completed-db');
  });

  test('Crash Case D: foreign unrecorded partial without completed target blocks fresh handle allocation & cleanup', () => {
    const target1 = resolveRecoveryTarget({
      recoveryRoot: validRecoveryRoot,
      recoveryId: validRecoveryId,
      archiveSha256: validArchiveSha,
      jobId: validJobId,
      protectedRoots: getProtectedRoots(),
      fs
    });
    fs.writeFileSync(target1.partialPath, 'foreign-partial', { mode: 0o600 });

    // Fresh handle
    const target2 = resolveRecoveryTarget({
      recoveryRoot: validRecoveryRoot,
      recoveryId: validRecoveryId,
      archiveSha256: validArchiveSha,
      jobId: validJobId,
      protectedRoots: getProtectedRoots(),
      fs
    });

    // Cannot allocate over foreign partial
    expect(() => allocateRecoveryPartial({ target: target2, fs }))
      .toThrow(expect.objectContaining({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED', status: 409 }));

    // Cannot clean foreign partial
    expect(() => cleanTransientPartial({ target: target2, fs }))
      .toThrow(expect.objectContaining({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED', status: 409 }));

    expect(fs.existsSync(target2.partialPath)).toBe(true);
    expect(fs.readFileSync(target2.partialPath, 'utf8')).toBe('foreign-partial');
  });

  test('Crash Case E: file replacement inside async validator is detected and rejected', async () => {
    const target = resolveRecoveryTarget({
      recoveryRoot: validRecoveryRoot,
      recoveryId: validRecoveryId,
      archiveSha256: validArchiveSha,
      jobId: validJobId,
      protectedRoots: getProtectedRoots(),
      fs
    });

    fs.writeFileSync(target.dbPath, 'original-db', { mode: 0o600 });

    await expect(publishRecoveryTarget({
      target,
      validateExisting: async () => {
        // Unlink and recreate with different inode during async validation
        fs.unlinkSync(target.dbPath);
        fs.writeFileSync(target.dbPath, 'replaced-db', { mode: 0o600 });
        return makeValidProof(target);
      },
      fs
    })).rejects.toMatchObject({ code: 'SENSOR_RECOVERY_STORAGE_INSECURE' });

    expect(fs.readFileSync(target.dbPath, 'utf8')).toBe('replaced-db');
  });

  test('Crash Case F: post-publication uncertain directory fsync failure retries and succeeds using NEW handle', async () => {
    const target1 = resolveRecoveryTarget({
      recoveryRoot: validRecoveryRoot,
      recoveryId: validRecoveryId,
      archiveSha256: validArchiveSha,
      jobId: validJobId,
      protectedRoots: getProtectedRoots(),
      fs
    });

    allocateRecoveryPartial({ target: target1, fs, content: 'dla-content' });

    let fsyncCallCount = 0;
    const mockFsyncErrFs = {
      ...fs,
      fsyncSync: fd => {
        fsyncCallCount++;
        // File fsync is call 1; dir fsync is call 2 (inject failure)
        if (fsyncCallCount === 2) {
          throw new Error('EIO on directory fsync');
        }
        return fs.fsyncSync(fd);
      }
    };

    // First attempt fails with uncertain fsync, dbPath preserved
    await expect(publishRecoveryTarget({
      target: target1,
      validatePartial: async () => makeValidProof(target1),
      fs: mockFsyncErrFs
    })).rejects.toThrow(expect.objectContaining({
      code: 'SENSOR_RECOVERY_FSYNC_UNCERTAIN',
      status: 500
    }));

    expect(fs.existsSync(target1.dbPath)).toBe(true);

    // Process 1 discarded. Process 2 (fresh handle) resolves and verifies existing target
    const target2 = resolveRecoveryTarget({
      recoveryRoot: validRecoveryRoot,
      recoveryId: validRecoveryId,
      archiveSha256: validArchiveSha,
      jobId: validJobId,
      protectedRoots: getProtectedRoots(),
      fs
    });

    // Fresh handle sees the anchor-backed publication residue until finalization.
    let ins = inspectRecoveryTarget({ target: target2, fs });
    expect(ins.status).toBe('reconcile_required');

    // Process 2 publishes existing target
    const res = await publishRecoveryTarget({
      target: target2,
      validateExisting: async () => makeValidProof(target2),
      fs
    });

    expect(res.status).toBe('verified_existing');
    ins = inspectRecoveryTarget({ target: target2, fs });
    expect(ins.status).toBe('published');
  });

  test('publishRecoveryTarget linkpair edge faults: preDb mismatch, post-validation replacement, fsync error, and unsafe link count', async () => {
    const target = resolveRecoveryTarget({
      recoveryRoot: validRecoveryRoot,
      recoveryId: validRecoveryId,
      archiveSha256: validArchiveSha,
      jobId: validJobId,
      protectedRoots: getProtectedRoots(),
      fs
    });

    allocateRecoveryPartial({ target, fs, content: 'data' });
    fs.linkSync(target.partialPath, target.dbPath);

    // 1. The pinned database descriptor fails its real fstat identity check before validation.
    const databaseFds = new Set();
    const mockPreDbFs = {
      ...fs,
      openSync: (p, flags, mode) => {
        const fd = fs.openSync(p, flags, mode);
        if (p === target.dbPath) databaseFds.add(fd);
        return fd;
      },
      fstatSync: (fd, options) => {
        const stat = fs.fstatSync(fd, options);
        return databaseFds.has(fd) ? Object.assign(Object.create(stat), { mode: 0o755 }) : stat;
      }
    };
    const validatePreDb = jest.fn(async () => makeValidProof(target));
    await expect(publishRecoveryTarget({
      target,
      validateExisting: validatePreDb,
      fs: mockPreDbFs
    })).rejects.toThrow(/Database descriptor is unsafe or changed/);
    expect(validatePreDb).not.toHaveBeenCalled();

    // 2. postDb/postP dev/ino/nlink mismatch during validation (line 363)
    await expect(publishRecoveryTarget({
      target,
      validateExisting: async () => {
        // unlink dbPath and create different file
        fs.unlinkSync(target.dbPath);
        fs.writeFileSync(target.dbPath, 'diff-db', { mode: 0o600 });
        return makeValidProof(target);
      },
      fs
    })).rejects.toThrow(/Existing recovery target validation failed/);

    // Restore linkpair
    fs.unlinkSync(target.dbPath);
    fs.linkSync(target.partialPath, target.dbPath);

    // 3. linkpair directory fsync fails (lines 374-376)
    const mockDirFsyncErrFs = {
      ...fs,
      fsyncSync: fd => {
        if (fs.fstatSync(fd).isDirectory()) throw new Error('EIO on dir fsync');
        fs.fsyncSync(fd);
      }
    };
    await expect(publishRecoveryTarget({
      target,
      validateExisting: async () => makeValidProof(target),
      fs: mockDirFsyncErrFs
    })).rejects.toThrow(/Directory fsync failed before publication recovery cleanup/);

    // Restore linkpair for step 4
    if (fs.existsSync(target.dbPath)) fs.unlinkSync(target.dbPath);
    if (fs.existsSync(target.partialPath)) fs.unlinkSync(target.partialPath);
    if (fs.existsSync(path.join(target.targetDir, TARGET_ALLOCATION_ANCHOR_FILENAME))) fs.unlinkSync(path.join(target.targetDir, TARGET_ALLOCATION_ANCHOR_FILENAME));
    if (fs.existsSync(path.join(target.targetDir, TARGET_ALLOCATION_FILENAME))) fs.unlinkSync(path.join(target.targetDir, TARGET_ALLOCATION_FILENAME));
    allocateRecoveryPartial({ target, fs, content: 'data' });
    fs.linkSync(target.partialPath, target.dbPath);

    // 4. inconsistent nlink is rejected before validation or cleanup.
    const checkpoints = [];
    const mockReconciledNlinkFs = {
      ...fs,
      lstatSync: p => {
        const s = fs.lstatSync(p);
        if (p === target.dbPath) return Object.assign(Object.create(s), { nlink: 2 });
        return s;
      }
    };
    const validateNlink = jest.fn(async () => makeValidProof(target));
    await expect(publishRecoveryTarget({
      target,
      validateExisting: validateNlink,
      fs: mockReconciledNlinkFs,
      step: name => checkpoints.push(name)
    })).rejects.toMatchObject({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' });
    expect(checkpoints).toEqual([]);
    expect(validateNlink).not.toHaveBeenCalled();
    expect(fs.readFileSync(target.dbPath, 'utf8')).toBe('data');
    expect(fs.lstatSync(target.dbPath).nlink).toBe(3);
    expect(fs.readFileSync(target.partialPath, 'utf8')).toBe('data');
    expect(fs.existsSync(path.join(target.targetDir, TARGET_ALLOCATION_ANCHOR_FILENAME))).toBe(true);
    expect(fs.existsSync(path.join(target.targetDir, TARGET_ALLOCATION_FILENAME))).toBe(true);

    if (fs.existsSync(target.dbPath)) fs.unlinkSync(target.dbPath);
    if (fs.existsSync(target.partialPath)) fs.unlinkSync(target.partialPath);
  });

  test('publishRecoveryTarget existing db without partial: preDb mismatch, fsync error, and final identity mismatch', async () => {
    const target = resolveRecoveryTarget({
      recoveryRoot: validRecoveryRoot,
      recoveryId: validRecoveryId,
      archiveSha256: validArchiveSha,
      jobId: validJobId,
      protectedRoots: getProtectedRoots(),
      fs
    });

    fs.writeFileSync(target.dbPath, 'existing-data', { mode: 0o600 });

    // 1. preDb stat changed before validation (line 396)
    let preCall = 0;
    const mockPreDbFs = {
      ...fs,
      lstatSync: p => {
        const s = fs.lstatSync(p);
        if (p === target.dbPath) {
          preCall++;
          if (preCall === 2) return Object.assign(Object.create(s), { uid: s.uid + 99 });
        }
        return s;
      }
    };
    await expect(publishRecoveryTarget({
      target,
      validateExisting: async () => makeValidProof(target),
      fs: mockPreDbFs
    })).rejects.toMatchObject({ code: 'SENSOR_RECOVERY_STORAGE_INSECURE' });

    // 2. existing db without partial directory fsync fails (lines 423-425)
    const mockDirFsyncErrFs = {
      ...fs,
      fsyncSync: fd => {
        throw new Error('EIO on dir fsync existing');
      }
    };
    await expect(publishRecoveryTarget({
      target,
      validateExisting: async () => makeValidProof(target),
      fs: mockDirFsyncErrFs
    })).rejects.toThrow(/Directory fsync failed during target verification/);

    // 3. existing db without partial final stat dev/ino/nlink mismatch (line 430)
    let postCall = 0;
    const mockFinalMismatchFs = {
      ...fs,
      lstatSync: p => {
        const s = fs.lstatSync(p);
        if (p === target.dbPath) {
          postCall++;
          if (postCall === 4) return Object.assign(Object.create(s), { nlink: 2 });
        }
        return s;
      }
    };
    await expect(publishRecoveryTarget({
      target,
      validateExisting: async () => makeValidProof(target),
      fs: mockFinalMismatchFs
    })).rejects.toThrow(/Database file identity changed before validation/);
    fs.unlinkSync(target.dbPath);
  });

  test('publishRecoveryTarget from partial: preStat mismatch before validation throws', async () => {
    const target = resolveRecoveryTarget({
      recoveryRoot: validRecoveryRoot,
      recoveryId: validRecoveryId,
      archiveSha256: validArchiveSha,
      jobId: validJobId,
      protectedRoots: getProtectedRoots(),
      fs
    });

    const allocation = allocateRecoveryPartial({ target, fs, content: 'data' });

    let partialLstatCall = 0;
    const mockPreStatMismatchFs = {
      ...fs,
      lstatSync: p => {
        const s = fs.lstatSync(p);
        if (p === target.partialPath) {
          partialLstatCall++;
          if (partialLstatCall === 2) return Object.assign(Object.create(s), { ino: s.ino + 99 });
        }
        return s;
      }
    };

    await expect(publishRecoveryTarget({
      target,
      validatePartial: async () => makeValidProof(target),
      fs: mockPreStatMismatchFs
    })).rejects.toMatchObject({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' });

    cleanTransientPartial({ target, allocationToken: allocation.allocationToken, fs });
  });

  test('linkpair sidecar and token checks: missing sidecar, inode mismatch, token mismatch, pre/post replacement', async () => {
    const target = resolveRecoveryTarget({
      recoveryRoot: validRecoveryRoot,
      recoveryId: validRecoveryId,
      archiveSha256: validArchiveSha,
      jobId: validJobId,
      protectedRoots: getProtectedRoots(),
      fs
    });

    allocateRecoveryPartial({ target, fs, content: 'data', allocationToken: 'linkpair-token' });
    fs.linkSync(target.partialPath, target.dbPath);

    const sidecarPath = path.join(target.targetDir, TARGET_ALLOCATION_FILENAME);
    const originalMetadata = fs.readFileSync(sidecarPath);

    // 1. Missing sidecar -> line 305
    await expect(publishRecoveryTarget({
      target,
      validateExisting: async () => makeValidProof(target),
      fs: {
        ...fs,
        lstatSync: p => {
          if (p === sidecarPath) throw Object.assign(new Error('missing sidecar'), { code: 'ENOENT' });
          return fs.lstatSync(p);
        }
      }
    })).rejects.toMatchObject({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' });
    expect(fs.readFileSync(sidecarPath)).toEqual(originalMetadata);

    // Recreate sidecar but with wrong dev/ino -> line 308
    const realStat = fs.statSync(target.partialPath);
    const sidecarData = { ...JSON.parse(originalMetadata), partial_ino: realStat.ino + 999 };
    fs.writeFileSync(sidecarPath, JSON.stringify(sidecarData), { mode: 0o600 });
    // A fresh handle must compare the durable data identity to the actual file.
    expect(() => resolveRecoveryTarget({
      recoveryRoot: validRecoveryRoot,
      recoveryId: validRecoveryId,
      archiveSha256: validArchiveSha,
      jobId: validJobId,
      protectedRoots: getProtectedRoots(),
      fs
    })).toThrow(expect.objectContaining({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' }));
    expect(JSON.parse(fs.readFileSync(sidecarPath))).toEqual(sidecarData);
    expect(fs.readFileSync(target.partialPath, 'utf8')).toBe('data');
    expect(fs.readFileSync(target.dbPath, 'utf8')).toBe('data');

    // Recreate sidecar with matching inode but mismatched allocationToken
    sidecarData.partial_ino = realStat.ino;
    fs.writeFileSync(sidecarPath, originalMetadata);
    await expect(publishRecoveryTarget({
      target,
      allocationToken: 'different-token',
      validateExisting: async () => makeValidProof(target),
      fs
    })).rejects.toMatchObject({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' });
    expect(fs.readFileSync(sidecarPath)).toEqual(originalMetadata);
    expect(fs.lstatSync(target.dbPath).nlink).toBe(3);

    // 2. preSidecar identity mismatch before validation -> line 327
    let sidecarLstatCount = 0;
    const mockPreSidecarFs = {
      ...fs,
      lstatSync: p => {
        const s = fs.lstatSync(p);
        if (p === sidecarPath) {
          sidecarLstatCount++;
          if (sidecarLstatCount === 3) return Object.assign(Object.create(s), { mode: 0o644 });
        }
        return s;
      }
    };
    const sidecarGuardedValidator = jest.fn(async () => makeValidProof(target));
    await expect(publishRecoveryTarget({
      target,
      allocationToken: 'linkpair-token',
      validateExisting: sidecarGuardedValidator,
      fs: mockPreSidecarFs
    })).rejects.toMatchObject({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' });
    expect(sidecarGuardedValidator).not.toHaveBeenCalled();
    expect(fs.readFileSync(sidecarPath)).toEqual(originalMetadata);

    // 3. postSidecar replaced during validation -> line 354
    await expect(publishRecoveryTarget({
      target,
      allocationToken: 'linkpair-token',
      validateExisting: async () => {
        // Replace sidecar during validation
        fs.unlinkSync(sidecarPath);
        fs.writeFileSync(sidecarPath, JSON.stringify(sidecarData), { mode: 0o600 });
        return makeValidProof(target);
      },
      fs
    })).rejects.toMatchObject({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' });
    expect(fs.readFileSync(sidecarPath)).toEqual(Buffer.from(JSON.stringify(sidecarData)));
    expect(fs.readFileSync(target.partialPath, 'utf8')).toBe('data');
    expect(fs.readFileSync(target.dbPath, 'utf8')).toBe('data');

    fs.unlinkSync(sidecarPath);
    fs.unlinkSync(target.partialPath);
    fs.unlinkSync(path.join(target.targetDir, TARGET_ALLOCATION_ANCHOR_FILENAME));
    fs.unlinkSync(target.dbPath);
  });

  test('publishFromPartialTarget pre/post sidecar replacement checks and orphan sidecar cleanup', async () => {
    const target = resolveRecoveryTarget({
      recoveryRoot: validRecoveryRoot,
      recoveryId: validRecoveryId,
      archiveSha256: validArchiveSha,
      jobId: validJobId,
      protectedRoots: getProtectedRoots(),
      fs
    });

    const alloc = allocateRecoveryPartial({ target, fs, content: 'data' });
    const sidecarPath = path.join(target.targetDir, TARGET_ALLOCATION_FILENAME);

    // 1. preSidecar identity mismatch before validation -> line 524
    let sidecarLstatCall = 0;
    const mockPreSidecarFs = {
      ...fs,
      lstatSync: p => {
        const s = fs.lstatSync(p);
        if (p === sidecarPath) {
          sidecarLstatCall++;
          if (sidecarLstatCall === 1) return Object.assign(Object.create(s), { mode: 0o644 });
        }
        return s;
      }
    };
    await expect(publishRecoveryTarget({
      target,
      allocationToken: alloc.allocationToken,
      validatePartial: async () => makeValidProof(target),
      fs: mockPreSidecarFs
    })).rejects.toMatchObject({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' });

    // 2. postSidecar replaced during validation -> line 550
    await expect(publishRecoveryTarget({
      target,
      allocationToken: alloc.allocationToken,
      validatePartial: async () => {
        const sidecarContent = fs.readFileSync(sidecarPath, 'utf8');
        fs.unlinkSync(sidecarPath);
        fs.writeFileSync(sidecarPath, sidecarContent, { mode: 0o600 });
        return makeValidProof(target);
      },
      fs
    })).rejects.toThrow(/Allocation sidecar was replaced during validation/);

    // Clean transient partial and sidecar
    fs.unlinkSync(sidecarPath);
    fs.unlinkSync(target.partialPath);

    // 3. Orphan sidecar cleanup on existing target verification -> line 442
    fs.writeFileSync(target.dbPath, 'existing-db', { mode: 0o600 });
    const dbStat = fs.statSync(target.dbPath);
    const orphanSidecar = {
      allocated_at_utc: new Date().toISOString(),
      allocation_token: 'orphan-clean-token',
      archive_sha256: validArchiveSha,
      contract_version: 'sensor-recovery-partial-allocation-v1',
      job_id: validJobId,
      partial_dev: dbStat.dev,
      partial_ino: dbStat.ino,
      recovery_id: validRecoveryId
    };
    fs.writeFileSync(sidecarPath, JSON.stringify(orphanSidecar), { mode: 0o600 });

    // Literal legacy v1 fixture is a manual-resolution negative, never reinterpreted.
    expect(() => resolveRecoveryTarget({
      recoveryRoot: validRecoveryRoot,
      recoveryId: validRecoveryId,
      archiveSha256: validArchiveSha,
      jobId: validJobId,
      protectedRoots: getProtectedRoots(),
      fs
    })).toThrow(expect.objectContaining({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' }));
    expect(fs.readFileSync(sidecarPath, 'utf8')).toContain('sensor-recovery-partial-allocation-v1');
    expect(fs.existsSync(target.dbPath)).toBe(true);
    expect(fs.readFileSync(target.dbPath, 'utf8')).toBe('existing-db');
  });
});
