'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  TARGET_DB_FILENAME,
  TARGET_PARTIAL_FILENAME,
  TARGET_LEDGER_FILENAME,
  resolveRecoveryTarget,
  allocateRecoveryPartial,
  publishRecoveryTarget,
  cleanTransientPartial,
  inspectRecoveryTarget
} = require('../lib/sensor-recovery-paths');

describe('sensor-recovery-paths security & faults', () => {
  let tempRoot;
  let validRecoveryRoot;
  let liveAuthDir;
  let notesDir;
  let authDir;
  let mediaDir;
  let webDir;
  let staticDir;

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
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rec-paths-sec-'));
    fs.chmodSync(tempRoot, 0o700);

    validRecoveryRoot = path.join(tempRoot, 'sensor-recovery');
    fs.mkdirSync(validRecoveryRoot, { mode: 0o700 });

    liveAuthDir = path.join(tempRoot, 'authority');
    fs.mkdirSync(liveAuthDir, { mode: 0o700 });

    notesDir = path.join(tempRoot, 'notes');
    fs.mkdirSync(notesDir, { mode: 0o700 });

    authDir = path.join(notesDir, 'auth');
    fs.mkdirSync(authDir, { mode: 0o700 });

    mediaDir = path.join(tempRoot, 'media');
    fs.mkdirSync(mediaDir, { mode: 0o700 });

    webDir = path.join(tempRoot, 'web');
    fs.mkdirSync(webDir, { mode: 0o700 });

    staticDir = path.join(tempRoot, 'static');
    fs.mkdirSync(staticDir, { mode: 0o700 });
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  const getProtectedRoots = () => ({
    authorityDir: liveAuthDir,
    notesDir,
    authDir,
    mediaDir,
    webDir,
    staticDir
  });

  describe('1 & 2: Forged handles, invalid arguments & identity rechecks', () => {
    test('rejects forged ordinary target objects across all operations', async () => {
      const forgedTarget = {
        recoveryId: validRecoveryId,
        jobId: validJobId,
        archiveSha256: validArchiveSha,
        targetDir: path.join(validRecoveryRoot, validRecoveryId),
        dbPath: path.join(validRecoveryRoot, validRecoveryId, TARGET_DB_FILENAME),
        partialPath: path.join(validRecoveryRoot, validRecoveryId, TARGET_PARTIAL_FILENAME),
        ledgerPath: path.join(validRecoveryRoot, validRecoveryId, TARGET_LEDGER_FILENAME)
      };

      for (const bad of [null, undefined, 123, 'string', {}, forgedTarget]) {
        expect(() => allocateRecoveryPartial({ target: bad, fs }))
          .toThrow(expect.objectContaining({ code: 'SENSOR_RECOVERY_TARGET_INVALID', status: 400 }));

        await expect(publishRecoveryTarget({ target: bad, fs, validatePartial: async () => ({}) }))
          .rejects.toThrow(expect.objectContaining({ code: 'SENSOR_RECOVERY_TARGET_INVALID', status: 400 }));

        expect(() => cleanTransientPartial({ target: bad, fs }))
          .toThrow(expect.objectContaining({ code: 'SENSOR_RECOVERY_TARGET_INVALID', status: 400 }));

        expect(() => inspectRecoveryTarget({ target: bad, fs }))
          .toThrow(expect.objectContaining({ code: 'SENSOR_RECOVERY_TARGET_INVALID', status: 400 }));
      }
    });

    test('recheckTargetIdentities detects modified targetDir during async validation', async () => {
      const target = resolveRecoveryTarget({
        recoveryRoot: validRecoveryRoot,
        recoveryId: validRecoveryId,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots: getProtectedRoots(),
        fs
      });

      allocateRecoveryPartial({ target, fs, content: 'data' });

      await expect(publishRecoveryTarget({
        target,
        validatePartial: async () => {
          // Invalidate targetDir permissions during callback
          fs.chmodSync(target.targetDir, 0o755);
          return makeValidProof(target);
        },
        fs
      })).rejects.toThrow(/Target directory identity changed or is unsafe/);

      fs.chmodSync(target.targetDir, 0o700);
    });

    test('recheckTargetIdentities detects modified ledger during async validation', async () => {
      const target = resolveRecoveryTarget({
        recoveryRoot: validRecoveryRoot,
        recoveryId: validRecoveryId,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots: getProtectedRoots(),
        fs
      });

      allocateRecoveryPartial({ target, fs, content: 'data' });

      await expect(publishRecoveryTarget({
        target,
        validatePartial: async () => {
          fs.writeFileSync(target.ledgerPath, '{}', { mode: 0o600 });
          return makeValidProof(target);
        },
        fs
      })).rejects.toThrow(/Target binding ledger fields are divergent or unexpected/);
    });

    test('detects partial replacement (different inode) during async validation', async () => {
      const target = resolveRecoveryTarget({
        recoveryRoot: validRecoveryRoot,
        recoveryId: validRecoveryId,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots: getProtectedRoots(),
        fs
      });

      allocateRecoveryPartial({ target, fs, content: 'data' });

      await expect(publishRecoveryTarget({
        target,
        validatePartial: async () => {
          // Unlink and recreate with different inode
          fs.unlinkSync(target.partialPath);
          fs.writeFileSync(target.partialPath, 'replaced-data', { mode: 0o600 });
          return makeValidProof(target);
        },
        fs
      })).rejects.toThrow(/Partial recovery database was replaced during validation/);
    });

    test('recheckTargetIdentities fails if root directory identity changes or becomes inaccessible', async () => {
      const target = resolveRecoveryTarget({
        recoveryRoot: validRecoveryRoot,
        recoveryId: validRecoveryId,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots: getProtectedRoots(),
        fs
      });
      allocateRecoveryPartial({ target, fs, content: 'data' });

      const mockRootFs = {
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

      await expect(publishRecoveryTarget({
        target,
        validatePartial: async () => makeValidProof(target),
        fs: mockRootFs
      })).rejects.toThrow(/Recovery root is inaccessible during identity recheck/);
    });
  });

  describe('3: DLA proof verification, unowned partials & foreign partial preservation', () => {
    let target;

    beforeEach(() => {
      target = resolveRecoveryTarget({
        recoveryRoot: validRecoveryRoot,
        recoveryId: validRecoveryId,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots: getProtectedRoots(),
        fs
      });
    });

    test('publication rejects missing, unbound truthy, or mismatched proof callbacks', async () => {
      allocateRecoveryPartial({ target, fs, content: 'data' });

      // Missing callback
      await expect(publishRecoveryTarget({ target, fs }))
        .rejects.toThrow(expect.objectContaining({
          code: 'SENSOR_RECOVERY_PARTIAL_INVALID',
          status: 400
        }));

      // Unbound boolean true
      await expect(publishRecoveryTarget({ target, fs, validatePartial: async () => true }))
        .rejects.toThrow(/returned unbound or non-object proof/);

      // Null or undefined
      await expect(publishRecoveryTarget({ target, fs, validatePartial: async () => null }))
        .rejects.toThrow(/returned unbound or non-object proof/);

      // Proof marked invalid
      await expect(publishRecoveryTarget({
        target,
        fs,
        validatePartial: async () => ({ ...makeValidProof(target), valid: false })
      })).rejects.toThrow(/proof marked invalid/);

      // Mismatched fields
      await expect(publishRecoveryTarget({
        target,
        fs,
        validatePartial: async () => ({ ...makeValidProof(target), recoveryId: '9'.repeat(32) })
      })).rejects.toThrow(/proof failed expected target binding/);

      await expect(publishRecoveryTarget({
        target,
        fs,
        validatePartial: async () => ({ ...makeValidProof(target), jobId: '99999999-9999-4999-8999-999999999999' })
      })).rejects.toThrow(/proof failed expected target binding/);

      await expect(publishRecoveryTarget({
        target,
        fs,
        validatePartial: async () => ({ ...makeValidProof(target), archiveSha256: '9'.repeat(64) })
      })).rejects.toThrow(/proof failed expected target binding/);
    });

    test('existing target verification rejects missing or unbound proof', async () => {
      fs.writeFileSync(target.dbPath, 'existing-data', { mode: 0o600 });

      await expect(publishRecoveryTarget({ target, fs }))
        .rejects.toThrow(expect.objectContaining({
          code: 'SENSOR_RECOVERY_TARGET_DIVERGENT',
          status: 409
        }));

      await expect(publishRecoveryTarget({ target, fs, validateExisting: async () => true }))
        .rejects.toThrow(/returned unbound or non-object proof/);

      // Proof marked invalid
      await expect(publishRecoveryTarget({
        target,
        fs,
        validateExisting: async () => ({ ...makeValidProof(target), valid: false })
      })).rejects.toThrow(/proof marked invalid/);

      // Mismatched fields on existing target
      await expect(publishRecoveryTarget({
        target,
        fs,
        validateExisting: async () => ({ ...makeValidProof(target), recoveryId: '9'.repeat(32) })
      })).rejects.toThrow(/proof failed expected target binding/);

      await expect(publishRecoveryTarget({
        target,
        fs,
        validateExisting: async () => ({ ...makeValidProof(target), jobId: '99999999-9999-4999-8999-999999999999' })
      })).rejects.toThrow(/proof failed expected target binding/);

      await expect(publishRecoveryTarget({
        target,
        fs,
        validateExisting: async () => ({ ...makeValidProof(target), archiveSha256: '9'.repeat(64) })
      })).rejects.toThrow(/proof failed expected target binding/);
    });

    test('generic callback error handling never echoes private host paths', async () => {
      allocateRecoveryPartial({ target, fs, content: 'data' });

      const privatePathMsg = `Error in /home/keeper/private/storage/schema.sql at line 42`;
      let errorThrown = null;

      try {
        await publishRecoveryTarget({
          target,
          validatePartial: async () => {
            throw new Error(privatePathMsg);
          },
          fs
        });
      } catch (err) {
        errorThrown = err;
      }

      expect(errorThrown).not.toBeNull();
      expect(errorThrown.code).toBe('SENSOR_RECOVERY_PARTIAL_INVALID');
      expect(errorThrown.message).toBe('Partial recovery database validation failed.');
      expect(errorThrown.message).not.toContain('/home/keeper/private/storage');
      expect(errorThrown.cause).toBeDefined();
    });

    test('retains an unrelated foreign partial beside completed target without deletion', async () => {
      fs.writeFileSync(target.dbPath, 'completed-target', { mode: 0o600 });
      fs.writeFileSync(target.partialPath, 'stale-transient', { mode: 0o600 });

      const validateExisting = jest.fn(async () => makeValidProof(target));
      await expect(publishRecoveryTarget({
        target,
        validateExisting,
        fs
      })).rejects.toMatchObject({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED', status: 409 });

      expect(validateExisting).not.toHaveBeenCalled();
      expect(fs.readFileSync(target.partialPath, 'utf8')).toBe('stale-transient');
      expect(fs.readFileSync(target.dbPath, 'utf8')).toBe('completed-target');
    });

    test('linkpair is NOT unlinked if validateExisting fails or rejects', async () => {
      allocateRecoveryPartial({ target, fs, content: 'data' });
      fs.linkSync(target.partialPath, target.dbPath);

      expect(fs.statSync(target.dbPath).nlink).toBe(3);
      expect(fs.statSync(target.partialPath).nlink).toBe(3);

      await expect(publishRecoveryTarget({
        target,
        validateExisting: async () => { throw new Error('schema failure'); },
        fs
      })).rejects.toThrow(/Existing recovery target validation failed/);

      // Linkpair remains intact!
      expect(fs.existsSync(target.partialPath)).toBe(true);
      expect(fs.existsSync(target.dbPath)).toBe(true);
      expect(fs.statSync(target.dbPath).nlink).toBe(3);
      expect(fs.statSync(target.partialPath).nlink).toBe(3);
    });

    test('reconciles linkpair successfully after crash when validateExisting passes', async () => {
      allocateRecoveryPartial({ target, fs, content: 'crash-recovered-content' });
      fs.linkSync(target.partialPath, target.dbPath);

      const steps = [];
      const res = await publishRecoveryTarget({
        target,
        validateExisting: async () => makeValidProof(target),
        fs,
        step: name => steps.push(name)
      });

      expect(res.status).toBe('verified_existing');
      expect(fs.existsSync(target.partialPath)).toBe(false);
      expect(fs.statSync(target.dbPath).nlink).toBe(1);
      expect(steps).toContain('reconcile-linkpair-before-unlink');
      expect(steps).toContain('after-partial-unlink');
      expect(steps).toContain('after-anchor-unlink');
    });

    test('cleanTransientPartial refuses to delete foreign or unallocated partial', () => {
      // Unallocated file
      fs.writeFileSync(target.partialPath, 'foreign-data', { mode: 0o600 });
      expect(() => cleanTransientPartial({ target, fs }))
        .toThrow(expect.objectContaining({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' }));
      expect(fs.existsSync(target.partialPath)).toBe(true);
      fs.rmSync(target.partialPath);

      // Token mismatch
      const alloc = allocateRecoveryPartial({ target, fs, content: 'token-data' });
      expect(() => cleanTransientPartial({ target, allocationToken: 'wrong-token', fs }))
        .toThrow(expect.objectContaining({ code: 'SENSOR_RECOVERY_STORAGE_INSECURE' }));
      expect(fs.existsSync(target.partialPath)).toBe(true);

      // Successful cleanup with matching token
      expect(cleanTransientPartial({ target, allocationToken: alloc.allocationToken, fs })).toBe(true);
      expect(fs.existsSync(target.partialPath)).toBe(false);
    });
  });

  describe('4: Short writes, fsync order, races, and uncertain fsync', () => {
    test('writeAllSync detects zero progress or short write and fails closed', () => {
      let writeCalls = 0;
      const mockShortWriteFs = {
        ...fs,
        writeSync: (fd, buf, offset, length) => {
          writeCalls++;
          if (writeCalls === 1) return 10; // partial write
          return 0; // zero progress
        }
      };

      expect(() => resolveRecoveryTarget({
        recoveryRoot: validRecoveryRoot,
        recoveryId: validRecoveryId,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots: getProtectedRoots(),
        fs: mockShortWriteFs
      })).toThrow(/Short write or zero progress writing ledger file/);
    });

    test('writeAllSync loops to write full buffer across multiple chunks', () => {
      let totalWritten = 0;
      const originalWrite = fs.writeSync;
      const mockChunkWriteFs = {
        ...fs,
        writeSync: (fd, buf, offset, length) => {
          const chunk = Math.min(20, length);
          originalWrite.call(fs, fd, buf, offset, chunk);
          totalWritten += chunk;
          return chunk;
        }
      };

      const target = resolveRecoveryTarget({
        recoveryRoot: validRecoveryRoot,
        recoveryId: validRecoveryId,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots: getProtectedRoots(),
        fs: mockChunkWriteFs
      });

      expect(totalWritten).toBeGreaterThan(20);
      const ledger = JSON.parse(fs.readFileSync(target.ledgerPath, 'utf8'));
      expect(ledger.recovery_id).toBe(validRecoveryId);
    });

    test('fsync order: partial FILE is fsynced before linkSync', async () => {
      const target = resolveRecoveryTarget({
        recoveryRoot: validRecoveryRoot,
        recoveryId: validRecoveryId,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots: getProtectedRoots(),
        fs
      });

      allocateRecoveryPartial({ target, fs, content: 'data' });

      const fsyncCalls = [];
      const mockFsyncFs = {
        ...fs,
        fsyncSync: fd => {
          fsyncCalls.push('fsync');
          return fs.fsyncSync(fd);
        }
      };

      const steps = [];
      await publishRecoveryTarget({
        target,
        validatePartial: async () => makeValidProof(target),
        fs: mockFsyncFs,
        step: name => steps.push(name)
      });

      expect(steps[0]).toBe('before-fsync-partial');
      expect(steps[1]).toBe('before-link');
      expect(fsyncCalls.length).toBeGreaterThanOrEqual(2); // file fsync + dir fsync
    });

    test('publication race collision throws 409 and never overwrites', async () => {
      const target = resolveRecoveryTarget({
        recoveryRoot: validRecoveryRoot,
        recoveryId: validRecoveryId,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots: getProtectedRoots(),
        fs
      });

      allocateRecoveryPartial({ target, fs, content: 'candidate-2' });

      await expect(publishRecoveryTarget({
        target,
        validatePartial: async () => makeValidProof(target),
        fs,
        step: name => {
          if (name === 'before-link') {
            fs.writeFileSync(target.dbPath, 'winning-candidate-1', { mode: 0o600 });
          }
        }
      })).rejects.toThrow(expect.objectContaining({
        code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED',
        status: 409
      }));

      expect(fs.readFileSync(target.dbPath, 'utf8')).toBe('winning-candidate-1');
    });

    test('uncertain directory fsync failure preserves state without rollback delete', async () => {
      const target = resolveRecoveryTarget({
        recoveryRoot: validRecoveryRoot,
        recoveryId: validRecoveryId,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots: getProtectedRoots(),
        fs
      });

      allocateRecoveryPartial({ target, fs, content: 'data' });

      let dirFsyncCount = 0;
      const mockDirFsyncErrFs = {
        ...fs,
        fsyncSync: fd => {
          dirFsyncCount++;
          // First is file fsync (succeeds), second is dir fsync (fails)
          if (dirFsyncCount === 2) {
            throw new Error('EIO on directory fsync');
          }
          return fs.fsyncSync(fd);
        }
      };

      await expect(publishRecoveryTarget({
        target,
        validatePartial: async () => makeValidProof(target),
        fs: mockDirFsyncErrFs
      })).rejects.toThrow(expect.objectContaining({
        code: 'SENSOR_RECOVERY_FSYNC_UNCERTAIN',
        status: 500
      }));

      // Target database was NOT deleted
      expect(fs.existsSync(target.dbPath)).toBe(true);

      // Resuming via normal publish verifies existing target
      const res = await publishRecoveryTarget({
        target,
        validateExisting: async () => makeValidProof(target),
        fs
      });
      expect(res.status).toBe('verified_existing');
    });
  });

  describe('5: Inspection faults and status distinctions', () => {
    test('distinguishes not_found (ENOENT) from inaccessible (EACCES)', () => {
      const target = resolveRecoveryTarget({
        recoveryRoot: validRecoveryRoot,
        recoveryId: validRecoveryId,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots: getProtectedRoots(),
        fs
      });

      // Target dir throws EACCES
      const mockAccFs = {
        ...fs,
        lstatSync: p => {
          if (p === target.targetDir) {
            const err = new Error('EACCES');
            err.code = 'EACCES';
            throw err;
          }
          return fs.lstatSync(p);
        }
      };

      const ins = inspectRecoveryTarget({ target, fs: mockAccFs });
      expect(ins.status).toBe('inaccessible');
      expect(ins.exists).toBe(true);
      expect(ins.publicSummary().status).toBe('inaccessible');
    });

    test('distinguishes corrupt ledger from unbound and divergent', () => {
      const target = resolveRecoveryTarget({
        recoveryRoot: validRecoveryRoot,
        recoveryId: validRecoveryId,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots: getProtectedRoots(),
        fs
      });

      // Missing ledger -> unbound
      fs.unlinkSync(target.ledgerPath);
      let ins = inspectRecoveryTarget({ target, fs });
      expect(ins.status).toBe('unbound');
      expect(ins.publicSummary()).toEqual({ recoveryId: validRecoveryId, status: 'unbound' });

      // Corrupt ledger -> corrupt
      fs.writeFileSync(target.ledgerPath, '{ bad json', { mode: 0o600 });
      ins = inspectRecoveryTarget({ target, fs });
      expect(ins.status).toBe('corrupt');
      expect(ins.publicSummary()).toEqual({ recoveryId: validRecoveryId, status: 'corrupt' });

      // Divergent ledger -> divergent
      fs.writeFileSync(target.ledgerPath, JSON.stringify({
        contract_version: 'sensor-recovery-target-binding-v1',
        recovery_id: validRecoveryId,
        job_id: '99999999-9999-4999-8999-999999999999',
        archive_sha256: validArchiveSha,
        bound_at_utc: new Date().toISOString()
      }), { mode: 0o600 });
      ins = inspectRecoveryTarget({ target, fs });
      expect(ins.status).toBe('divergent');
      expect(ins.publicSummary()).toEqual({ recoveryId: validRecoveryId, status: 'divergent' });
    });

    test('distinguishes unverified database from published database', async () => {
      const target = resolveRecoveryTarget({
        recoveryRoot: validRecoveryRoot,
        recoveryId: validRecoveryId,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots: getProtectedRoots(),
        fs
      });

      fs.writeFileSync(target.dbPath, 'data', { mode: 0o600 });

      // nlink 1 but proof absent -> unverified
      let ins = inspectRecoveryTarget({ target, fs });
      expect(ins.status).toBe('unverified');

      // Bare proof object does NOT authorize publication
      ins = inspectRecoveryTarget({ target, proof: makeValidProof(target), fs });
      expect(ins.status).toBe('unverified');

      // Real trusted validation callback runs via publishRecoveryTarget -> published
      await publishRecoveryTarget({
        target,
        validateExisting: async () => makeValidProof(target),
        fs
      });
      ins = inspectRecoveryTarget({ target, fs });
      expect(ins.status).toBe('published');

      // Replaced DB file (different inode) invalidates published state back to unverified
      fs.unlinkSync(target.dbPath);
      fs.writeFileSync(target.dbPath, 'replaced-db', { mode: 0o600 });
      ins = inspectRecoveryTarget({ target, fs });
      expect(ins.status).toBe('unverified');
    });

    test('detects corrupt database attributes during inspection', () => {
      const target = resolveRecoveryTarget({
        recoveryRoot: validRecoveryRoot,
        recoveryId: validRecoveryId,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots: getProtectedRoots(),
        fs
      });

      // Wrong mode on dbPath
      fs.writeFileSync(target.dbPath, 'data', { mode: 0o644 });
      let ins = inspectRecoveryTarget({ target, fs });
      expect(ins.status).toBe('manual_resolution_required');

      // Hardlinks on dbPath
      fs.chmodSync(target.dbPath, 0o600);
      const hl = path.join(target.targetDir, 'extra.hl');
      fs.linkSync(target.dbPath, hl);
      ins = inspectRecoveryTarget({ target, fs });
      expect(ins.status).toBe('manual_resolution_required');

      fs.unlinkSync(hl);
      fs.unlinkSync(target.dbPath);

      // Wrong mode on partialPath
      fs.writeFileSync(target.partialPath, 'data', { mode: 0o644 });
      ins = inspectRecoveryTarget({ target, fs });
      expect(ins.status).toBe('manual_resolution_required');
    });
  });
});
