'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  TARGET_ALLOCATION_FILENAME,
  TARGET_ALLOCATION_ANCHOR_FILENAME,
  resolveRecoveryTarget,
  allocateRecoveryPartial
} = require('../lib/sensor-recovery-paths');
const {
  validateExactAllocation,
  sanitizeErrorCause,
  normalizeRecoveryProtectedRoots,
  readBoundedFileSync
} = require('../lib/sensor-recovery-paths-guards');
const {
  persistAllocationSidecar,
  loadAllocationSidecar,
  removeAllocationSidecar,
  assertOwnedAllocationSidecar
} = require('../lib/sensor-recovery-paths-allocation');

describe('sensor-recovery-paths allocation sidecar & schema', () => {
  let tempRoot;
  let validRecoveryRoot;
  let liveAuthDir;
  let notesDir;
  let authDir;

  const validRecoveryId = '11111111222233334444555566667777';
  const validArchiveSha = 'a'.repeat(64);
  const validJobId = '11111111-2222-4aaa-8bbb-555566667777';

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rec-paths-alc-'));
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

  test('rejects unreloadable tokens before allocation and reloads accepted tokens', () => {
    const options = {
      recoveryRoot: validRecoveryRoot, recoveryId: validRecoveryId,
      archiveSha256: validArchiveSha, jobId: validJobId, protectedRoots: getProtectedRoots()
    };
    const target = resolveRecoveryTarget(options);
    expect(() => allocateRecoveryPartial({ target, allocationToken: 'token.with.dot' }))
      .toThrow(expect.objectContaining({ code: 'SENSOR_RECOVERY_TARGET_INVALID' }));
    expect(fs.existsSync(target.partialPath)).toBe(false);
    expect(fs.existsSync(path.join(target.targetDir, TARGET_ALLOCATION_FILENAME))).toBe(false);
    const allocation = allocateRecoveryPartial({ target, allocationToken: 'valid-token-123', content: 'synthetic' });
    const restarted = resolveRecoveryTarget(options);
    expect(allocateRecoveryPartial({ target: restarted, allocationToken: allocation.allocationToken }))
      .toEqual(allocation);
  });

  describe('validateExactAllocation schema checks', () => {
    const validSidecar = () => ({
      allocated_at_utc: new Date().toISOString(),
      allocation_token: 'valid-token-123',
      anchor_filename: 'dla.sqlite.partial.anchor',
      archive_sha256: validArchiveSha,
      contract_version: 'sensor-recovery-partial-allocation-v2',
      job_id: validJobId,
      partial_dev: 100,
      partial_ino: 200,
      recovery_id: validRecoveryId
    });

    test('rejects non-object, array, missing or extra fields', () => {
      expect(() => validateExactAllocation(null, validRecoveryId, validJobId, validArchiveSha))
        .toThrow(/Target allocation sidecar is corrupt/);
      expect(() => validateExactAllocation([], validRecoveryId, validJobId, validArchiveSha))
        .toThrow(/Target allocation sidecar is corrupt/);

      const missing = validSidecar();
      delete missing.allocation_token;
      expect(() => validateExactAllocation(missing, validRecoveryId, validJobId, validArchiveSha))
        .toThrow(/fields are divergent or unexpected/);

      const extra = validSidecar();
      extra.unknownKey = 1;
      expect(() => validateExactAllocation(extra, validRecoveryId, validJobId, validArchiveSha))
        .toThrow(/fields are divergent or unexpected/);
    });

    test('validates types, token, integers, and ISO timestamp', () => {
      const badVersion = validSidecar();
      badVersion.contract_version = 'wrong-version';
      expect(() => validateExactAllocation(badVersion, validRecoveryId, validJobId, validArchiveSha))
        .toThrow(expect.objectContaining({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' }));

      const badDate = validSidecar();
      badDate.allocated_at_utc = 'not-a-date';
      expect(() => validateExactAllocation(badDate, validRecoveryId, validJobId, validArchiveSha))
        .toThrow(/schema is invalid/);

      const badToken = validSidecar();
      badToken.allocation_token = '';
      expect(() => validateExactAllocation(badToken, validRecoveryId, validJobId, validArchiveSha))
        .toThrow(/schema is invalid/);

      const badDev = validSidecar();
      badDev.partial_dev = 1.5;
      expect(() => validateExactAllocation(badDev, validRecoveryId, validJobId, validArchiveSha))
        .toThrow(/schema is invalid/);

      const badIno = validSidecar();
      badIno.partial_ino = 'string';
      expect(() => validateExactAllocation(badIno, validRecoveryId, validJobId, validArchiveSha))
        .toThrow(/schema is invalid/);
    });

    test('rejects divergent recoveryId, jobId, archiveSha, or token mismatch', () => {
      const diffRecovery = validSidecar();
      diffRecovery.recovery_id = '9'.repeat(32);
      expect(() => validateExactAllocation(diffRecovery, validRecoveryId, validJobId, validArchiveSha))
        .toThrow(/bound to different job or archive/);

      const diffJob = validSidecar();
      diffJob.job_id = '99999999-9999-4999-8999-999999999999';
      expect(() => validateExactAllocation(diffJob, validRecoveryId, validJobId, validArchiveSha))
        .toThrow(/bound to different job or archive/);

      const diffSha = validSidecar();
      diffSha.archive_sha256 = '9'.repeat(64);
      expect(() => validateExactAllocation(diffSha, validRecoveryId, validJobId, validArchiveSha))
        .toThrow(/bound to different job or archive/);

      const matching = validSidecar();
      expect(() => validateExactAllocation(matching, validRecoveryId, validJobId, validArchiveSha, 'expected-token'))
        .toThrow(/Allocation token mismatch against durable sidecar/);
      expect(() => validateExactAllocation(matching, validRecoveryId, validJobId, validArchiveSha, 'valid-token-123'))
        .not.toThrow();
    });
  });

  describe('sanitizeErrorCause', () => {
    test('sanitizes errors with private paths and non-string messages', () => {
      const nonObj = sanitizeErrorCause(null);
      expect(nonObj.message).toBe('Validation callback failed.');

      const emptyObj = sanitizeErrorCause({});
      expect(emptyObj.message).toBe('Validation callback failed.');

      const nonStrMsg = sanitizeErrorCause({ message: 123 });
      expect(nonStrMsg.message).toBe('Validation callback failed.');

      const cleanErr = new Error('Schema mismatch at table sensors');
      cleanErr.code = 'SCHEMA_ERR';
      const sanitizedClean = sanitizeErrorCause(cleanErr);
      expect(sanitizedClean.message).toBe('Schema mismatch at table sensors');
      expect(sanitizedClean.code).toBe('SCHEMA_ERR');

      const leakyErr = new Error('Failed to read /home/keeper/private/key.pem');
      leakyErr.code = 'LEAK_ERR';
      const sanitizedLeaky = sanitizeErrorCause(leakyErr);
      expect(sanitizedLeaky.message).toBe('Validation callback failed.');
      expect(sanitizedLeaky.code).toBe('LEAK_ERR');
    });
  });

  describe('persistAllocationSidecar faults', () => {
    test('persistAllocationSidecar handles openSync errors and unsafe attributes', () => {
      const target = resolveRecoveryTarget({
        recoveryRoot: validRecoveryRoot,
        recoveryId: validRecoveryId,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots: getProtectedRoots(),
        fs
      });

      const fakeRecord = {
        recoveryId: validRecoveryId,
        jobId: validJobId,
        archiveSha256: validArchiveSha,
        targetDir: target.targetDir,
        targetDirDev: fs.statSync(target.targetDir).dev,
        allocationPath: path.join(target.targetDir, TARGET_ALLOCATION_FILENAME),
        anchorPath: path.join(target.targetDir, TARGET_ALLOCATION_ANCHOR_FILENAME)
      };

      // openSync throwing EEXIST
      const mockExistFs = {
        ...fs,
        openSync: (p, flags, mode) => {
          if (p === fakeRecord.allocationPath) {
            const err = new Error('EEXIST');
            err.code = 'EEXIST';
            throw err;
          }
          return fs.openSync(p, flags, mode);
        }
      };
      expect(() => persistAllocationSidecar(fakeRecord, { token: 't', dev: 1, ino: 2 }, mockExistFs))
        .toThrow(/Allocation sidecar collision detected/);

      // openSync throwing other error (e.g. ENOSPC)
      const mockOtherFs = {
        ...fs,
        openSync: (p, flags, mode) => {
          if (p === fakeRecord.allocationPath) {
            const err = new Error('ENOSPC');
            err.code = 'ENOSPC';
            throw err;
          }
          return fs.openSync(p, flags, mode);
        }
      };
      expect(() => persistAllocationSidecar(fakeRecord, { token: 't', dev: 1, ino: 2 }, mockOtherFs))
        .toThrow('ENOSPC');

      // unsafe attributes on persisted sidecar (e.g. dev mismatch)
      const mockDevFs = {
        ...fs,
        lstatSync: (p, options) => {
          const s = fs.lstatSync(p, options);
          if (p === fakeRecord.allocationPath) return Object.assign(Object.create(s), { dev: s.dev + 99 });
          return s;
        }
      };
      expect(() => persistAllocationSidecar(fakeRecord, { token: 't', dev: 1, ino: 2 }, mockDevFs))
        .toThrow(/Persisted allocation sidecar identity is unsafe/);
      fs.unlinkSync(fakeRecord.allocationPath);
    });
  });

  describe('loadAllocationSidecar and removeAllocationSidecar faults', () => {
    test('loadAllocationSidecar stat error, unsafe attributes, corrupt JSON, and inode mismatch', () => {
      const target = resolveRecoveryTarget({
        recoveryRoot: validRecoveryRoot,
        recoveryId: validRecoveryId,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots: getProtectedRoots(),
        fs
      });

      allocateRecoveryPartial({ target, fs, content: 'data' });
      const record = {
        recoveryId: validRecoveryId,
        jobId: validJobId,
        archiveSha256: validArchiveSha,
        targetDirDev: fs.statSync(target.targetDir).dev,
        allocationPath: path.join(target.targetDir, TARGET_ALLOCATION_FILENAME),
        anchorPath: path.join(target.targetDir, TARGET_ALLOCATION_ANCHOR_FILENAME),
        partialPath: target.partialPath,
        dbPath: target.dbPath
      };

      // stat throws non-ENOENT error on sidecar
      const mockSidecarErrFs = {
        ...fs,
        lstatSync: (p, options) => {
          if (p === record.allocationPath) {
            const err = new Error('EACCES');
            err.code = 'EACCES';
            throw err;
          }
          return fs.lstatSync(p, options);
        }
      };
      expect(() => loadAllocationSidecar(record, mockSidecarErrFs)).toThrow('EACCES');

      // sidecar file has unsafe attributes (e.g. wrong mode 0644)
      fs.chmodSync(record.allocationPath, 0o644);
      expect(() => loadAllocationSidecar(record, fs)).toThrow(/Durable allocation sidecar file has unsafe attributes/);
      fs.chmodSync(record.allocationPath, 0o600);

      // sidecar file corrupt JSON
      fs.writeFileSync(record.allocationPath, '{ corrupt', { mode: 0o600 });
      expect(() => loadAllocationSidecar(record, fs)).toThrow(/Durable allocation sidecar is corrupt/);

      // Restore sidecar
      fs.unlinkSync(record.allocationPath);
      const allocStat = fs.statSync(target.partialPath);
      persistAllocationSidecar(record, { token: 'token-abc', dev: allocStat.dev, ino: allocStat.ino }, fs);

      // partialPath throws non-ENOENT error
      const mockPartialErrFs = {
        ...fs,
        lstatSync: (p, options) => {
          if (p === record.partialPath) {
            const err = new Error('EACCES');
            err.code = 'EACCES';
            throw err;
          }
          return fs.lstatSync(p, options);
        }
      };
      expect(() => loadAllocationSidecar(record, mockPartialErrFs)).toThrow('EACCES');

      // The retained anchor keeps the original allocation identity after the partial name is removed.
      const originalIno = fs.lstatSync(record.partialPath).ino;
      fs.unlinkSync(record.partialPath);
      expect(loadAllocationSidecar(record, fs).ino).toBe(originalIno);

      // partialPath dev/ino mismatch with sidecar throws 409
      fs.writeFileSync(record.partialPath, 'new-file', { mode: 0o600 });
      expect(fs.lstatSync(record.partialPath).ino).not.toBe(originalIno);
      expect(() => loadAllocationSidecar(record, fs))
        .toThrow(expect.objectContaining({
          code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED',
          status: 409
        }));
      fs.unlinkSync(record.partialPath);
    });

    test('removeAllocationSidecar stat error and unsafe attributes', () => {
      const target = resolveRecoveryTarget({
        recoveryRoot: validRecoveryRoot,
        recoveryId: validRecoveryId,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots: getProtectedRoots(),
        fs
      });

      const record = {
        recoveryId: validRecoveryId,
        jobId: validJobId,
        archiveSha256: validArchiveSha,
        targetDirDev: fs.statSync(target.targetDir).dev,
        allocationPath: path.join(target.targetDir, TARGET_ALLOCATION_FILENAME),
        anchorPath: path.join(target.targetDir, TARGET_ALLOCATION_ANCHOR_FILENAME)
      };

      // stat throws non-ENOENT error
      const mockErrFs = {
        ...fs,
        lstatSync: (p, options) => {
          if (p === record.allocationPath) {
            const err = new Error('EACCES');
            err.code = 'EACCES';
            throw err;
          }
          return fs.lstatSync(p, options);
        }
      };
      expect(() => removeAllocationSidecar(record, mockErrFs)).toThrow('EACCES');

      // unsafe attributes (e.g. untrusted uid)
      fs.writeFileSync(record.allocationPath, '{}', { mode: 0o600 });
      const realStat = fs.statSync(record.allocationPath);
      record.sidecarDev = realStat.dev;
      record.sidecarIno = realStat.ino;
      const mockUidFs = {
        ...fs,
        lstatSync: (p, options) => {
          const s = fs.lstatSync(p, options);
          if (p === record.allocationPath) return Object.assign(Object.create(s), { uid: s.uid + 99 });
          return s;
        }
      };
      expect(() => removeAllocationSidecar(record, mockUidFs))
        .toThrow(/Durable allocation sidecar file has unsafe attributes/);

      // Clean removal succeeds
      fs.unlinkSync(record.allocationPath);
      persistAllocationSidecar(record, { token: 'valid-token', dev: 10, ino: 20 }, fs);
      expect(() => removeAllocationSidecar(record, fs)).toThrow(/no retained ownership proof/);
      expect(fs.existsSync(record.allocationPath)).toBe(true);
      record.allocation = { token: 'valid-token', dev: 10, ino: 20 };
      removeAllocationSidecar(record, fs);
      expect(fs.existsSync(record.allocationPath)).toBe(false);

      // Now record.allocationPath does not exist -> removeAllocationSidecar returns safely (line 128)
      expect(() => removeAllocationSidecar(record, fs)).not.toThrow();
      expect(() => assertOwnedAllocationSidecar(record, fs)).toThrow(/Owned allocation sidecar is missing/);
      expect(() => assertOwnedAllocationSidecar(record, mockErrFs)).toThrow('EACCES');
    });

    test('removeAllocationSidecar identity mismatch, corrupt JSON, and allocation mismatch', () => {
      const target = resolveRecoveryTarget({
        recoveryRoot: validRecoveryRoot,
        recoveryId: validRecoveryId,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots: getProtectedRoots(),
        fs
      });

      const record = {
        recoveryId: validRecoveryId,
        jobId: validJobId,
        archiveSha256: validArchiveSha,
        targetDirDev: fs.statSync(target.targetDir).dev,
        allocationPath: path.join(target.targetDir, TARGET_ALLOCATION_FILENAME),
        anchorPath: path.join(target.targetDir, TARGET_ALLOCATION_ANCHOR_FILENAME),
        sidecarDev: 111,
        sidecarIno: 222
      };

      // 1. sidecar dev/ino mismatch with record.sidecarDev/sidecarIno
      fs.writeFileSync(record.allocationPath, '{}', { mode: 0o600 });
      expect(() => removeAllocationSidecar(record, fs))
        .toThrow(/Durable allocation sidecar identity mismatch or unowned/);

      // Set matching sidecarDev and sidecarIno
      const realStat = fs.statSync(record.allocationPath);
      record.sidecarDev = realStat.dev;
      record.sidecarIno = realStat.ino;

      // 2. Corrupt JSON in sidecar
      fs.writeFileSync(record.allocationPath, '{ corrupt json', { mode: 0o600 });
      expect(() => removeAllocationSidecar(record, fs))
        .toThrow(/Durable allocation sidecar is corrupt/);

      // 3. Sidecar partial dev/ino mismatch with record.allocation
      fs.unlinkSync(record.allocationPath);
      persistAllocationSidecar(record, { token: 'token-abc', dev: 10, ino: 20 }, fs);
      const newSidecarStat = fs.statSync(record.allocationPath);
      record.sidecarDev = newSidecarStat.dev;
      record.sidecarIno = newSidecarStat.ino;
      record.allocation = { dev: 99, ino: 99 };
      expect(() => removeAllocationSidecar(record, fs))
        .toThrow(/Allocation sidecar dev\/ino does not match owned allocation/);

      // Clean removal when matching
      record.allocation = { dev: 10, ino: 20 };
      removeAllocationSidecar(record, fs);
      expect(fs.existsSync(record.allocationPath)).toBe(false);
    });

    test('loadAllocationSidecar orphan sidecar recovery and dbStat non-ENOENT error', () => {
      const target = resolveRecoveryTarget({
        recoveryRoot: validRecoveryRoot,
        recoveryId: validRecoveryId,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots: getProtectedRoots(),
        fs
      });

      fs.writeFileSync(target.dbPath, 'completed-db-content', { mode: 0o600 });
      const dbStat = fs.statSync(target.dbPath);

      const record = {
        recoveryId: validRecoveryId,
        jobId: validJobId,
        archiveSha256: validArchiveSha,
        targetDirDev: fs.statSync(target.targetDir).dev,
        allocationPath: path.join(target.targetDir, TARGET_ALLOCATION_FILENAME),
        anchorPath: path.join(target.targetDir, TARGET_ALLOCATION_ANCHOR_FILENAME),
        partialPath: target.partialPath,
        dbPath: target.dbPath
      };

      // Persist sidecar pointing to dbStat's dev and ino (orphan sidecar after partial unlinked)
      persistAllocationSidecar(record, { token: 'orphan-token', dev: dbStat.dev, ino: dbStat.ino }, fs);

      // 1. dbPath throws non-ENOENT error
      const mockDbErrFs = {
        ...fs,
        lstatSync: (p, options) => {
          if (p === target.dbPath) {
            const err = new Error('EACCES');
            err.code = 'EACCES';
            throw err;
          }
          return fs.lstatSync(p, options);
        }
      };
      expect(() => loadAllocationSidecar(record, mockDbErrFs)).toThrow('EACCES');

      // 2. Orphan sidecar successfully recovered!
      const loaded = loadAllocationSidecar(record, fs);
      expect(loaded).toBeDefined();
      expect(loaded.orphanRecovered).toBe(true);
      expect(loaded.token).toBe('orphan-token');
      expect(loaded.ino).toBe(dbStat.ino);

      // 3. db exists with DIFFERENT dev/ino -> fail closed, never infer an anchor.
      fs.unlinkSync(record.allocationPath);
      persistAllocationSidecar(record, { token: 'orphan-token', dev: dbStat.dev, ino: dbStat.ino + 999 }, fs);
      expect(() => loadAllocationSidecar(record, fs)).toThrow(expect.objectContaining({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' }));
      fs.unlinkSync(record.allocationPath);
      fs.unlinkSync(target.dbPath);

      // Sidecar-only state is not enough to prove ownership.
      const recordNoDb = {
        recoveryId: validRecoveryId,
        jobId: validJobId,
        archiveSha256: validArchiveSha,
        targetDirDev: fs.statSync(target.targetDir).dev,
        allocationPath: path.join(target.targetDir, TARGET_ALLOCATION_FILENAME),
        anchorPath: path.join(target.targetDir, TARGET_ALLOCATION_ANCHOR_FILENAME),
        partialPath: target.partialPath
      };
      persistAllocationSidecar(recordNoDb, { token: 'orphan-token', dev: 10, ino: 20 }, fs);
      expect(() => loadAllocationSidecar(recordNoDb, fs)).toThrow(expect.objectContaining({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' }));
      fs.unlinkSync(recordNoDb.allocationPath);
    });

    test('readBoundedFileSync rejects non-files, empty files, and oversized metadata', () => {
      const targetDir = path.join(validRecoveryRoot, validRecoveryId);
      if (!fs.existsSync(targetDir)) fs.mkdirSync(targetDir, { mode: 0o700 });
      const testFile = path.join(targetDir, 'test-bound.json');

      // Non-file (directory)
      expect(() => readBoundedFileSync(targetDir, fs)).toThrow(/Metadata path is not a regular file/);

      // Empty file (size 0)
      fs.writeFileSync(testFile, '', { mode: 0o600 });
      expect(() => readBoundedFileSync(testFile, fs)).toThrow(/Metadata file size exceeds allowed bound/);

      // Oversized file
      fs.writeFileSync(testFile, 'x'.repeat(4097), { mode: 0o600 });
      expect(() => readBoundedFileSync(testFile, fs)).toThrow(/Metadata file size exceeds allowed bound/);

      // Oversized read return (line 50)
      fs.writeFileSync(testFile, '{"valid":true}', { mode: 0o600 });
      const mockOversizedReadFs = {
        ...fs,
        readFileSync: () => 'x'.repeat(4097)
      };
      expect(() => readBoundedFileSync(testFile, mockOversizedReadFs)).toThrow(/Metadata file size exceeds allowed bound/);

      // Bounded read succeeds on valid file
      expect(readBoundedFileSync(testFile, fs)).toBe('{"valid":true}');

      // Bounded read succeeds when fs returns Buffer (line 48)
      const mockBufferReadFs = {
        ...fs,
        readFileSync: () => Buffer.from('{"valid":true}')
      };
      expect(readBoundedFileSync(testFile, mockBufferReadFs)).toBe('{"valid":true}');
      fs.unlinkSync(testFile);
    });

    test('normalizeRecoveryProtectedRoots descriptor empty path and identical dual live roots', () => {
      // Empty path in descriptor
      expect(() => normalizeRecoveryProtectedRoots({
        authorityDir: liveAuthDir,
        notesDir: { path: '' },
        authDir
      })).toThrow(/Empty path for protected root notesDir/);

      // Both authorityDir and liveDir supplied pointing to the same path
      const roots = normalizeRecoveryProtectedRoots({
        authorityDir: liveAuthDir,
        liveDir: liveAuthDir,
        notesDir,
        authDir
      });
      expect(roots.filter(r => r.isLiveAuthority)).toHaveLength(2);
      expect(roots.find(r => r.name === 'authorityDir').path).toBe(liveAuthDir);
      expect(roots.find(r => r.name === 'liveDir').path).toBe(liveAuthDir);
    });
  });
});
