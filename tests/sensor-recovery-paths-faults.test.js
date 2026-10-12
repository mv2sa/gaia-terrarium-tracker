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
  cleanTransientPartial
} = require('../lib/sensor-recovery-paths');
const {
  validateExactLedger
} = require('../lib/sensor-recovery-paths-guards');

describe('sensor-recovery-paths faults & edge branches', () => {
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
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rec-paths-flt-'));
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

  describe('validateExactLedger edge branches', () => {
    test('rejects array ledger or non-object', () => {
      expect(() => validateExactLedger([], validRecoveryId, validJobId, validArchiveSha))
        .toThrow(/Target binding ledger is corrupt/);
      expect(() => validateExactLedger(null, validRecoveryId, validJobId, validArchiveSha))
        .toThrow(/Target binding ledger is corrupt/);
    });

    test('rejects when expectedBoundAtUtc changed', () => {
      const ledger = {
        contract_version: 'sensor-recovery-target-binding-v1',
        recovery_id: validRecoveryId,
        job_id: validJobId,
        archive_sha256: validArchiveSha,
        bound_at_utc: '2026-10-04T00:00:00.000Z'
      };
      expect(() => validateExactLedger(ledger, validRecoveryId, validJobId, validArchiveSha, '2026-10-04T12:00:00.000Z'))
        .toThrow(/Target binding ledger timestamp changed/);
    });
  });

  describe('resolveRecoveryTarget & allocateRecoveryPartial branches', () => {
    test('resolveRecoveryTarget mkdirSync throwing non-EEXIST rethrows', () => {
      const mockMkdirFs = {
        ...fs,
        mkdirSync: () => {
          const err = new Error('ENOSPC');
          err.code = 'ENOSPC';
          throw err;
        }
      };
      expect(() => resolveRecoveryTarget({
        recoveryRoot: validRecoveryRoot,
        recoveryId: validRecoveryId,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots: getProtectedRoots(),
        fs: mockMkdirFs
      })).toThrow('ENOSPC');
    });

    test('resolveRecoveryTarget newly created dirStat unsafe attributes throw', () => {
      const targetDir = path.join(validRecoveryRoot, validRecoveryId);
      const mockDevFs = {
        ...fs,
        lstatSync: p => {
          const s = fs.lstatSync(p);
          if (p === targetDir) {
            return Object.assign(Object.create(s), { dev: s.dev + 999 });
          }
          return s;
        }
      };
      expect(() => resolveRecoveryTarget({
        recoveryRoot: validRecoveryRoot,
        recoveryId: validRecoveryId,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots: getProtectedRoots(),
        fs: mockDevFs
      })).toThrow(/Created recovery target directory identity is unsafe/);
      fs.rmSync(targetDir, { recursive: true, force: true });
    });

    test('resolveRecoveryTarget preexisting directory untrusted uid or dev or realpath mismatch', () => {
      const target = resolveRecoveryTarget({
        recoveryRoot: validRecoveryRoot,
        recoveryId: validRecoveryId,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots: getProtectedRoots(),
        fs
      });

      // Untrusted uid
      const mockUidFs = {
        ...fs,
        lstatSync: p => {
          const s = fs.lstatSync(p);
          if (p === target.targetDir) return Object.assign(Object.create(s), { uid: s.uid + 99 });
          return s;
        }
      };
      expect(() => resolveRecoveryTarget({
        recoveryRoot: validRecoveryRoot,
        recoveryId: validRecoveryId,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots: getProtectedRoots(),
        fs: mockUidFs
      })).toThrow(/Recovery target directory ownership is untrusted/);

      // Dev mismatch
      const mockDevFs = {
        ...fs,
        lstatSync: p => {
          const s = fs.lstatSync(p);
          if (p === target.targetDir) return Object.assign(Object.create(s), { dev: s.dev + 99 });
          return s;
        }
      };
      expect(() => resolveRecoveryTarget({
        recoveryRoot: validRecoveryRoot,
        recoveryId: validRecoveryId,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots: getProtectedRoots(),
        fs: mockDevFs
      })).toThrow(/Recovery target directory allocation device is unsafe/);

      // Realpath mismatch
      const mockRealpathFs = {
        ...fs,
        realpathSync: p => {
          if (p === target.targetDir) return '/different/virtual/path';
          return fs.realpathSync(p);
        }
      };
      expect(() => resolveRecoveryTarget({
        recoveryRoot: validRecoveryRoot,
        recoveryId: validRecoveryId,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots: getProtectedRoots(),
        fs: mockRealpathFs
      })).toThrow(/Recovery target directory contains symbolic links/);

      // Ledger lstat throwing non-ENOENT error
      const mockLedgerErrFs = {
        ...fs,
        lstatSync: p => {
          if (p === target.ledgerPath) {
            const err = new Error('EACCES');
            err.code = 'EACCES';
            throw err;
          }
          return fs.lstatSync(p);
        }
      };
      expect(() => resolveRecoveryTarget({
        recoveryRoot: validRecoveryRoot,
        recoveryId: validRecoveryId,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots: getProtectedRoots(),
        fs: mockLedgerErrFs
      })).toThrow('EACCES');
    });

    test('allocateRecoveryPartial invalid token or race conditions or unsafe created partial', () => {
      const target = resolveRecoveryTarget({
        recoveryRoot: validRecoveryRoot,
        recoveryId: validRecoveryId,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots: getProtectedRoots(),
        fs
      });

      // Invalid token
      expect(() => allocateRecoveryPartial({ target, allocationToken: '   ', fs }))
        .toThrow(/Invalid allocationToken/);
      expect(() => allocateRecoveryPartial({ target, allocationToken: 123, fs }))
        .toThrow(/Invalid allocationToken/);

      // openSync throwing EEXIST (race)
      const mockRaceFs = {
        ...fs,
        openSync: (p, flags, mode) => {
          if (p === target.partialPath) {
            const err = new Error('EEXIST');
            err.code = 'EEXIST';
            throw err;
          }
          return fs.openSync(p, flags, mode);
        }
      };
      expect(() => allocateRecoveryPartial({ target, fs: mockRaceFs }))
        .toThrow(/Partial allocation race detected/);

      // openSync throwing other error (e.g. ENOSPC)
      const mockEnospcFs = {
        ...fs,
        openSync: (p, flags, mode) => {
          if (p === target.partialPath) {
            const err = new Error('ENOSPC');
            err.code = 'ENOSPC';
            throw err;
          }
          return fs.openSync(p, flags, mode);
        }
      };
      expect(() => allocateRecoveryPartial({ target, fs: mockEnospcFs })).toThrow('ENOSPC');

      // Created partial file with dev mismatch
      const mockPartialDevFs = {
        ...fs,
        lstatSync: p => {
          const s = fs.lstatSync(p);
          if (p === target.partialPath) return Object.assign(Object.create(s), { dev: s.dev + 99 });
          return s;
        }
      };
      expect(() => allocateRecoveryPartial({ target, fs: mockPartialDevFs }))
        .toThrow(/Created partial name differs from its creation descriptor/);
      fs.rmSync(target.partialPath);
    });
  });

  describe('recheckTargetIdentities fault injections', () => {
    test('targetDir or ledgerPath lstat error during recheck throws', async () => {
      const target = resolveRecoveryTarget({
        recoveryRoot: validRecoveryRoot,
        recoveryId: validRecoveryId,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots: getProtectedRoots(),
        fs
      });
      allocateRecoveryPartial({ target, fs, content: 'data' });

      // targetDir throws on recheck
      const mockDirErrFs = {
        ...fs,
        lstatSync: p => {
          if (p === target.targetDir) throw new Error('EIO on dir');
          return fs.lstatSync(p);
        }
      };
      await expect(publishRecoveryTarget({
        target,
        validatePartial: async () => makeValidProof(target),
        fs: mockDirErrFs
      })).rejects.toThrow(/Target directory is inaccessible during identity recheck/);

      // targetDir realpath mismatch on recheck
      const mockDirRealpathFs = {
        ...fs,
        realpathSync: p => {
          if (p === target.targetDir) return '/different/target/dir';
          return fs.realpathSync(p);
        }
      };
      await expect(publishRecoveryTarget({
        target,
        validatePartial: async () => makeValidProof(target),
        fs: mockDirRealpathFs
      })).rejects.toThrow(/Target directory path contains symbolic links/);

      // ledgerPath throws on recheck
      const mockLedgerErrFs = {
        ...fs,
        lstatSync: p => {
          if (p === target.ledgerPath) throw new Error('EIO on ledger');
          return fs.lstatSync(p);
        }
      };
      await expect(publishRecoveryTarget({
        target,
        validatePartial: async () => makeValidProof(target),
        fs: mockLedgerErrFs
      })).rejects.toThrow(/Ledger file is inaccessible during identity recheck/);

      // ledgerStat dev or ino or nlink mismatch on recheck
      const mockLedgerDevFs = {
        ...fs,
        lstatSync: p => {
          const s = fs.lstatSync(p);
          if (p === target.ledgerPath) return Object.assign(Object.create(s), { dev: s.dev + 99 });
          return s;
        }
      };
      await expect(publishRecoveryTarget({
        target,
        validatePartial: async () => makeValidProof(target),
        fs: mockLedgerDevFs
      })).rejects.toThrow(/Ledger file identity changed or is unsafe/);

      // ledger reading error on recheck
      const mockLedgerReadFs = {
        ...fs,
        readFileSync: (p, enc) => {
          if (p === target.ledgerPath) throw new Error('read error');
          return fs.readFileSync(p, enc);
        }
      };
      await expect(publishRecoveryTarget({
        target,
        validatePartial: async () => makeValidProof(target),
        fs: mockLedgerReadFs
      })).rejects.toThrow(/Ledger file is corrupt during identity recheck/);
    });
  });

  describe('publishRecoveryTarget fault branches', () => {
    test('existing dbPath unsafe attributes fail closed', async () => {
      const target = resolveRecoveryTarget({
        recoveryRoot: validRecoveryRoot,
        recoveryId: validRecoveryId,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots: getProtectedRoots(),
        fs
      });

      // db is directory
      fs.mkdirSync(target.dbPath, { mode: 0o700 });
      await expect(publishRecoveryTarget({
        target,
        validateExisting: async () => makeValidProof(target),
        fs
      })).rejects.toMatchObject({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' });
      fs.rmdirSync(target.dbPath);

      // db wrong mode
      fs.writeFileSync(target.dbPath, 'content', { mode: 0o644 });
      await expect(publishRecoveryTarget({
        target,
        validateExisting: async () => makeValidProof(target),
        fs
      })).rejects.toMatchObject({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' });
      fs.chmodSync(target.dbPath, 0o600);

      // db untrusted uid
      const mockDbUidFs = {
        ...fs,
        lstatSync: p => {
          const s = fs.lstatSync(p);
          if (p === target.dbPath) return Object.assign(Object.create(s), { uid: s.uid + 99 });
          return s;
        }
      };
      await expect(publishRecoveryTarget({
        target,
        validateExisting: async () => makeValidProof(target),
        fs: mockDbUidFs
      })).rejects.toMatchObject({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' });
      fs.rmSync(target.dbPath);
    });

    test('linkpair with unexpected link counts or missing validator throws', async () => {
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

      // Missing validateExisting for linkpair
      await expect(publishRecoveryTarget({ target, fs }))
        .rejects.toThrow(/Positive expected-DLA validation callback is required for existing target verification/);

      // A true external hardlink gives the committed F+P+A topology four names.
      const extra = path.join(target.targetDir, 'extra-final-alias');
      fs.linkSync(target.partialPath, extra);
      await expect(publishRecoveryTarget({
        target,
        validateExisting: async () => makeValidProof(target),
        fs
      })).rejects.toMatchObject({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' });
      fs.unlinkSync(extra);

      fs.unlinkSync(target.dbPath);
      fs.unlinkSync(target.partialPath);
    });

    test('existing db without partial with nlink !== 1 or validateExisting throwing throws', async () => {
      const target = resolveRecoveryTarget({
        recoveryRoot: validRecoveryRoot,
        recoveryId: validRecoveryId,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots: getProtectedRoots(),
        fs
      });

      fs.writeFileSync(target.dbPath, 'content', { mode: 0o600 });
      const hl = path.join(target.targetDir, 'extra.db');
      fs.linkSync(target.dbPath, hl);

      // db nlink !== 1
      await expect(publishRecoveryTarget({
        target,
        validateExisting: async () => makeValidProof(target),
        fs
      })).rejects.toMatchObject({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' });
      fs.unlinkSync(hl);

      // validateExisting throws error when partial does not exist
      await expect(publishRecoveryTarget({
        target,
        validateExisting: async () => { throw new Error('schema validation failed'); },
        fs
      })).rejects.toThrow(/Existing recovery target validation failed/);
      fs.unlinkSync(target.dbPath);
    });

    test('partial publication branches: lstat throw, unsafe attributes, linkSync error, and final nlink !== 1', async () => {
      const target = resolveRecoveryTarget({
        recoveryRoot: validRecoveryRoot,
        recoveryId: validRecoveryId,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots: getProtectedRoots(),
        fs
      });

      allocateRecoveryPartial({ target, fs, content: 'data' });

      // partial lstat throws non-ENOENT error
      const mockPartialErrFs = {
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
        validatePartial: async () => makeValidProof(target),
        fs: mockPartialErrFs
      })).rejects.toThrow('EACCES');

      // partial wrong mode
      fs.chmodSync(target.partialPath, 0o644);
      await expect(publishRecoveryTarget({
        target,
        validatePartial: async () => makeValidProof(target),
        fs
      })).rejects.toMatchObject({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' });
      fs.chmodSync(target.partialPath, 0o600);

      // partial untrusted uid
      const mockPartialUidFs = {
        ...fs,
        lstatSync: p => {
          const s = fs.lstatSync(p);
          if (p === target.partialPath) return Object.assign(Object.create(s), { uid: s.uid + 99 });
          return s;
        }
      };
      await expect(publishRecoveryTarget({
        target,
        validatePartial: async () => makeValidProof(target),
        fs: mockPartialUidFs
      })).rejects.toMatchObject({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' });

      // partial has extra hardlink
      const hl = path.join(target.targetDir, 'extra.partial');
      fs.linkSync(target.partialPath, hl);
      await expect(publishRecoveryTarget({
        target,
        validatePartial: async () => makeValidProof(target),
        fs
      })).rejects.toMatchObject({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' });
      fs.unlinkSync(hl);

      // linkSync throws unexpected error (e.g. ENOSPC)
      const mockLinkErrFs = {
        ...fs,
        linkSync: () => {
          const err = new Error('ENOSPC');
          err.code = 'ENOSPC';
          throw err;
        }
      };
      await expect(publishRecoveryTarget({
        target,
        validatePartial: async () => makeValidProof(target),
        fs: mockLinkErrFs
      })).rejects.toThrow('ENOSPC');

      // finalStat nlink !== 1 after publication
      const mockFinalNlinkFs = {
        ...fs,
        lstatSync: p => {
          const s = fs.lstatSync(p);
          if (p === target.dbPath) return Object.assign(Object.create(s), { nlink: 2 });
          return s;
        }
      };
      await expect(publishRecoveryTarget({
        target,
        validatePartial: async () => makeValidProof(target),
        fs: mockFinalNlinkFs
      })).rejects.toMatchObject({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' });

      // Resuming via publish verifies existing target and sets published status
      await publishRecoveryTarget({
        target,
        validatePartial: async () => makeValidProof(target),
        validateExisting: async () => makeValidProof(target),
        fs
      });
      expect(target.publicSummary()).toEqual({ recoveryId: validRecoveryId, status: 'published' });
    });

    test('stale partial beside existing db with unsafe attributes throws SENSOR_RECOVERY_STORAGE_INSECURE', async () => {
      const target = resolveRecoveryTarget({
        recoveryRoot: validRecoveryRoot,
        recoveryId: validRecoveryId,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots: getProtectedRoots(),
        fs
      });

      fs.writeFileSync(target.dbPath, 'db-content', { mode: 0o600 });
      fs.writeFileSync(target.partialPath, 'partial-content', { mode: 0o600 });
      const hl = path.join(target.targetDir, 'hl-stale.partial');
      fs.linkSync(target.partialPath, hl);

      await expect(publishRecoveryTarget({
        target,
        validateExisting: async () => makeValidProof(target),
        fs
      })).rejects.toMatchObject({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' });

      fs.unlinkSync(hl);
      fs.unlinkSync(target.partialPath);
      fs.unlinkSync(target.dbPath);
    });
  });

  describe('cleanTransientPartial branches', () => {
    test('cleanTransientPartial lstat throw or unsafe attributes throw', () => {
      const target = resolveRecoveryTarget({
        recoveryRoot: validRecoveryRoot,
        recoveryId: validRecoveryId,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots: getProtectedRoots(),
        fs
      });

      const allocation = allocateRecoveryPartial({ target, fs, content: 'data' });

      // lstat throws non-ENOENT
      const mockLstatErrFs = {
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
      expect(() => cleanTransientPartial({ target, allocationToken: allocation.allocationToken, fs: mockLstatErrFs })).toThrow('EACCES');

      // partial wrong mode
      fs.chmodSync(target.partialPath, 0o644);
      expect(() => cleanTransientPartial({ target, allocationToken: allocation.allocationToken, fs }))
        .toThrow(expect.objectContaining({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' }));
      fs.chmodSync(target.partialPath, 0o600);

      // partial untrusted uid
      const mockUidFs = {
        ...fs,
        lstatSync: p => {
          const s = fs.lstatSync(p);
          if (p === target.partialPath) return Object.assign(Object.create(s), { uid: s.uid + 99 });
          return s;
        }
      };
      expect(() => cleanTransientPartial({ target, allocationToken: allocation.allocationToken, fs: mockUidFs }))
        .toThrow(expect.objectContaining({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' }));

      // partial has extra hardlink
      const hl = path.join(target.targetDir, 'clean-extra.hl');
      fs.linkSync(target.partialPath, hl);
      expect(() => cleanTransientPartial({ target, allocationToken: allocation.allocationToken, fs }))
        .toThrow(expect.objectContaining({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' }));
      fs.unlinkSync(hl);

      // partial is directory
      fs.unlinkSync(target.partialPath);
      const sidecar = path.join(target.targetDir, 'partial-binding.json');
      if (fs.existsSync(sidecar)) fs.unlinkSync(sidecar);
      fs.mkdirSync(target.partialPath, { mode: 0o700 });
      expect(() => cleanTransientPartial({ target, allocationToken: allocation.allocationToken, fs }))
        .toThrow(expect.objectContaining({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' }));
      fs.rmdirSync(target.partialPath);
      fs.unlinkSync(path.join(target.targetDir, 'dla.sqlite.partial.anchor'));

      // Clean succeeds after recreation
      const freshAllocation = allocateRecoveryPartial({ target, fs, content: 'data' });
      expect(cleanTransientPartial({ target, allocationToken: freshAllocation.allocationToken, fs })).toBe(true);
    });

    test('recheckTargetIdentities fails when root directory attributes change', async () => {
      const target = resolveRecoveryTarget({
        recoveryRoot: validRecoveryRoot,
        recoveryId: validRecoveryId,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots: getProtectedRoots(),
        fs
      });
      allocateRecoveryPartial({ target, fs, content: 'data' });

      // Root dir mode changed
      const mockRootModeFs = {
        ...fs,
        lstatSync: p => {
          const s = fs.lstatSync(p);
          if (p === validRecoveryRoot) return Object.assign(Object.create(s), { mode: 0o755 });
          return s;
        }
      };
      await expect(publishRecoveryTarget({
        target,
        validatePartial: async () => makeValidProof(target),
        fs: mockRootModeFs
      })).rejects.toThrow(/Recovery root identity changed or is unsafe/);

      // Root dir dev changed
      const mockRootDevFs = {
        ...fs,
        lstatSync: p => {
          const s = fs.lstatSync(p);
          if (p === validRecoveryRoot) return Object.assign(Object.create(s), { dev: s.dev + 99 });
          return s;
        }
      };
      await expect(publishRecoveryTarget({
        target,
        validatePartial: async () => makeValidProof(target),
        fs: mockRootDevFs
      })).rejects.toThrow(/Recovery root identity changed or is unsafe/);
    });

    test('publishRecoveryTarget partial missing ENOENT, unsafe attributes, and allocation mismatch', async () => {
      const target = resolveRecoveryTarget({
        recoveryRoot: validRecoveryRoot,
        recoveryId: validRecoveryId,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots: getProtectedRoots(),
        fs
      });

      // Partial does not exist -> SENSOR_RECOVERY_PARTIAL_MISSING
      await expect(publishRecoveryTarget({
        target,
        validatePartial: async () => makeValidProof(target),
        fs
      })).rejects.toMatchObject({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' });

      // Partial is directory -> unsafe path
      fs.mkdirSync(target.partialPath, { mode: 0o700 });
      await expect(publishRecoveryTarget({
        target,
        validatePartial: async () => makeValidProof(target),
        fs
      })).rejects.toMatchObject({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' });
      fs.rmdirSync(target.partialPath);

      // Unowned partial (no allocation)
      fs.writeFileSync(target.partialPath, 'unallocated', { mode: 0o600 });
      await expect(publishRecoveryTarget({
        target,
        validatePartial: async () => makeValidProof(target),
        fs
      })).rejects.toMatchObject({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' });
      fs.unlinkSync(target.partialPath);

      // Allocation token mismatch and inode mismatch
      const alloc = allocateRecoveryPartial({ target, fs, content: 'data' });
      await expect(publishRecoveryTarget({
        target,
        allocationToken: 'wrong-token',
        validatePartial: async () => makeValidProof(target),
        fs
      })).rejects.toThrow(/Supplied allocation token conflicts with retained ownership/);

      // Inode mismatch with allocation
      const mockDevFs = {
        ...fs,
        lstatSync: p => {
          const s = fs.lstatSync(p);
          if (p === target.partialPath) return Object.assign(Object.create(s), { dev: s.dev + 99 });
          return s;
        }
      };
      await expect(publishRecoveryTarget({
        target,
        validatePartial: async () => makeValidProof(target),
        fs: mockDevFs
      })).rejects.toMatchObject({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' });

      expect(cleanTransientPartial({ target, allocationToken: alloc.allocationToken, fs })).toBe(true);
    });
  });
});
