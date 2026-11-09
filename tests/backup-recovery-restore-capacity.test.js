'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');

const {
  CAPACITY_STATUS,
  TARGET_STATE,
  PROCESS_IDENTITY
} = require('../lib/backup-capacity-preflight');
const {
  RestoreDiskFullError,
  isRestoreDiskFullError,
  restoreLockPath,
  readRestoreLock,
  readRestoreJobRecord,
  restoreJobPaths
} = require('../lib/restore-jobs');
const {
  resolveDeviceIdentity,
  formatCapacityAssessment,
  createRestoreDiskFullError,
  assertScratchCapacity,
  calculateFutureUploadBytes,
  calculateFutureDestinationDemand,
  calculateFutureDestinationBytes,
  calculateFutureScratchDemand,
  assertAdmissionGating,
  assertPreUploadCapacity,
  assertPostUploadCapacity,
  assertMaterializeCapacity,
  assessDestinationCapacity,
  assessPreviewCapacity,
  acquireManagedLock,
  releaseManagedLock,
  inFlightLocks,
  retainedLocks,
  buildLockKey,
  isRestoreDiskFull
} = require('../lib/backup-recovery/capacity');

const { createBackupRecoveryService } = require('../lib/services/backup-recovery');
const {
  validateInspectedClosure,
  runPreviewValidation,
  materializeRestoration,
  computeConfirmationHash,
  asErrorRecord,
  restoreFailureWithCleanup
} = require('../lib/backup-recovery/materialize');
const { createApplyContextFactory } = require('../scripts/blue-whale-apply-context');
const { createMinimalCaptureFixture, privateDirectory } = require('./helpers/backup-recovery-minimal-fixture');
const { normalizeRecoveryLimits, createOperationContext } = require('../lib/backup-recovery/resources');

const LIMITS_INPUT = Object.freeze({
  maxEntries: 5000,
  maxFileBytes: 50 * 1024 * 1024,
  maxTotalBytes: 512 * 1024 * 1024,
  maxPrivateSnapshotBytes: 512 * 1024 * 1024,
  maxScratchBytes: 2 * 1024 * 1024 * 1024,
  maxDurationMs: 120000
});

// Generated SQLite capture/apply journeys use the existing materializer suite deadline.
jest.setTimeout(60000);

describe("C08-a restore capacity", () => {
let tempDirs = [];

function makeTempDir(prefix = 'c08a-test-') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    fs.chmodSync(dir, 0o700);
    tempDirs.push(dir);
    return fs.realpathSync(dir);
  }

afterEach(() => {
    inFlightLocks.clear();
    retainedLocks.clear();
    for (const d of tempDirs) {
      try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {}
    }
    tempDirs = [];
  });

describe('resolveDeviceIdentity', () => {
    test('returns null for non-string or whitespace-only paths', () => {
      expect(resolveDeviceIdentity(null)).toBeNull();
      expect(resolveDeviceIdentity(undefined)).toBeNull();
      expect(resolveDeviceIdentity('')).toBeNull();
      expect(resolveDeviceIdentity('   ')).toBeNull();
      expect(resolveDeviceIdentity(123)).toBeNull();
    });

    test('resolves device string for existing directory', () => {
      const dir = makeTempDir('dev-id-');
      const dev = resolveDeviceIdentity(dir);
      expect(typeof dev).toBe('string');
      expect(dev.length).toBeGreaterThan(0);
    });

    test('resolves device string from ancestor for non-existent path', () => {
      const dir = makeTempDir('dev-ancestor-');
      const nonExistent = path.join(dir, 'nested', 'deep', 'path');
      const dev = resolveDeviceIdentity(nonExistent);
      const parentDev = resolveDeviceIdentity(dir);
      expect(dev).toBe(parentDev);
    });

    test('returns null when stat throws a non-ENOENT error', () => {
      const fakeFs = {
        statSync: () => {
          const err = new Error('EACCES');
          err.code = 'EACCES';
          throw err;
        }
      };
      expect(resolveDeviceIdentity('/some/path', { fsImpl: fakeFs })).toBeNull();
    });

    test('returns null when path does not exist up to root', () => {
      const fakeFs = {
        statSync: () => {
          const err = new Error('ENOENT');
          err.code = 'ENOENT';
          throw err;
        }
      };
      expect(resolveDeviceIdentity('/nonexistent/root', { fsImpl: fakeFs })).toBeNull();
    });

    test('returns null when stat.dev is undefined or null', () => {
      const fakeFs = {
        statSync: () => ({ dev: undefined })
      };
      expect(resolveDeviceIdentity('/some/path', { fsImpl: fakeFs })).toBeNull();

      const fakeFsNull = {
        statSync: () => ({ dev: null })
      };
      expect(resolveDeviceIdentity('/some/path', { fsImpl: fakeFsNull })).toBeNull();
    });
  });

describe('formatCapacityAssessment and createRestoreDiskFullError', () => {
    test('formats assessment without leaking raw paths and includes demand', () => {
      const probe = {
        available_bytes: '1000',
        identity: PROCESS_IDENTITY.NON_ROOT,
        provisional: false,
        destination_ready: true,
        checked_at: '2026-10-17T00:00:00.000Z'
      };
      const demand = {
        kind: 'payload_phase',
        estimate_bytes: '500',
        proven_minimum_bytes: '500'
      };
      const assessment = formatCapacityAssessment(probe, demand, 'scratch');
      expect(assessment).toEqual({
        status: CAPACITY_STATUS.ADVISORY,
        phase: 'scratch',
        available_bytes: '1000',
        identity: PROCESS_IDENTITY.NON_ROOT,
        provisional: false,
        destination_ready: true,
        checked_at: '2026-10-17T00:00:00.000Z',
        demand: {
          kind: 'payload_phase',
          estimate_bytes: '500',
          proven_minimum_bytes: '500'
        }
      });
      expect(assessment.path).toBeUndefined();
      expect(assessment.targetPath).toBeUndefined();
    });

    test('formats assessment with probe reason when present', () => {
      const probe = {
        available_bytes: null,
        identity: PROCESS_IDENTITY.UNVERIFIED,
        provisional: true,
        destination_ready: false,
        checked_at: '2026-10-17T00:00:00.000Z',
        reason: 'Ancestor inspection derived'
      };
      const assessment = formatCapacityAssessment(probe, {}, 'destination');
      expect(assessment.reason).toBe('Ancestor inspection derived');
      expect(assessment.status).toBe(CAPACITY_STATUS.UNKNOWN);
    });

    test('createRestoreDiskFullError produces RestoreDiskFullError classified by isRestoreDiskFullError', () => {
      const assessment = { phase: 'scratch', available_bytes: '0' };
      const err = createRestoreDiskFullError('Custom message', {
        phase: 'scratch',
        assessment,
        availableBytes: '0',
        requiredBytes: 1000
      });
      expect(err).toBeInstanceOf(RestoreDiskFullError);
      expect(err.code).toBe('RESTORE_DISK_FULL');
      expect(err.message).toBe('Custom message');
      expect(err.phase).toBe('scratch');
      expect(err.preflight).toBe(assessment);
      expect(err.available_bytes).toBe('0');
      expect(err.required_bytes).toBe('1000');
      expect(isRestoreDiskFullError(err)).toBe(true);

      const defaultMsgErr = createRestoreDiskFullError(null, { phase: 'destination' });
      expect(defaultMsgErr.message).toBe('Insufficient disk space for restore (destination phase).');
      expect(defaultMsgErr.required_bytes).toBeNull();
    });
  });

describe('assertScratchCapacity', () => {
    test('refuses with RESTORE_DISK_FULL when available bytes is less than required for non-root', () => {
      const dir = makeTempDir('scratch-refuse-');
      const fakeFs = {
        lstatSync: () => ({ isSymbolicLink: () => false, isDirectory: () => true }),
        statfsSync: () => ({ bsize: 4096n, bavail: 0n, blocks: 1000n })
      };
      expect(() => assertScratchCapacity({
        scratchDir: dir,
        requiredBytes: 1000n,
        fsImpl: fakeFs,
        effectiveUid: () => 10001
      })).toThrow(RestoreDiskFullError);

      try {
        assertScratchCapacity({
          scratchDir: dir,
          requiredBytes: 1000n,
          fsImpl: fakeFs,
          effectiveUid: () => 10001
        });
      } catch (err) {
        expect(err.code).toBe('RESTORE_DISK_FULL');
        expect(err.phase).toBe('scratch');
        expect(err.preflight.status).toBe(CAPACITY_STATUS.INSUFFICIENT);
        expect(err.available_bytes).toBe('0');
        expect(err.required_bytes).toBe('1000');
      }
    });

    test('does NOT throw for root user (uid 0) even when available bytes is 0 (advisory state)', () => {
      const dir = makeTempDir('scratch-root-');
      const fakeFs = {
        lstatSync: () => ({ isSymbolicLink: () => false, isDirectory: () => true }),
        statfsSync: () => ({ bsize: 4096n, bavail: 0n, blocks: 1000n })
      };
      const assessment = assertScratchCapacity({
        scratchDir: dir,
        requiredBytes: 1000n,
        fsImpl: fakeFs,
        effectiveUid: () => 0
      });
      expect(assessment.status).toBe(CAPACITY_STATUS.ADVISORY);
      expect(assessment.identity).toBe(PROCESS_IDENTITY.ROOT);
    });

    test('does NOT throw for unverified user even when available bytes is 0', () => {
      const dir = makeTempDir('scratch-unverified-');
      const fakeFs = {
        lstatSync: () => ({ isSymbolicLink: () => false, isDirectory: () => true }),
        statfsSync: () => ({ bsize: 4096n, bavail: 0n, blocks: 1000n })
      };
      const assessment = assertScratchCapacity({
        scratchDir: dir,
        requiredBytes: 1000n,
        fsImpl: fakeFs,
        effectiveUid: () => -1
      });
      expect(assessment.status).toBe(CAPACITY_STATUS.ADVISORY);
      expect(assessment.identity).toBe(PROCESS_IDENTITY.UNVERIFIED);
    });

    test('does NOT throw when stats are unsupported or malformed (status unknown)', () => {
      const dir = makeTempDir('scratch-malformed-');
      const fakeFs = {
        lstatSync: () => ({ isSymbolicLink: () => false, isDirectory: () => true }),
        statfsSync: () => ({ bsize: 0n, bavail: -1n, blocks: 0n })
      };
      const assessment = assertScratchCapacity({
        scratchDir: dir,
        requiredBytes: 1000n,
        fsImpl: fakeFs,
        effectiveUid: () => 10001
      });
      expect(assessment.status).toBe(CAPACITY_STATUS.UNKNOWN);
    });

    test('passes when available bytes is sufficient for non-root', () => {
      const dir = makeTempDir('scratch-ok-');
      const fakeFs = {
        lstatSync: () => ({ isSymbolicLink: () => false, isDirectory: () => true }),
        statfsSync: () => ({ bsize: 4096n, bavail: 1000n, blocks: 2000n })
      };
      const assessment = assertScratchCapacity({
        scratchDir: dir,
        requiredBytes: 1000n,
        fsImpl: fakeFs,
        effectiveUid: () => 10001
      });
      expect(assessment.status).toBe(CAPACITY_STATUS.ADVISORY);
      expect(BigInt(assessment.available_bytes)).toBeGreaterThanOrEqual(1000n);
    });

    test('handles 0 requiredBytes gracefully without throwing', () => {
      const dir = makeTempDir('scratch-zero-');
      const fakeFs = {
        lstatSync: () => ({ isSymbolicLink: () => false, isDirectory: () => true }),
        statfsSync: () => ({ bsize: 4096n, bavail: 0n, blocks: 1000n })
      };
      const assessment = assertScratchCapacity({
        scratchDir: dir,
        requiredBytes: 0n,
        fsImpl: fakeFs,
        effectiveUid: () => 10001
      });
      expect(assessment.status).toBe(CAPACITY_STATUS.ADVISORY);
    });
  });

describe('assertMaterializeCapacity', () => {
    test('shared device: future upload and destination bytes combine and refuse when combined exceeds available', () => {
      const stagingDir = makeTempDir('staging-shared-');
      const destDir = makeTempDir('dest-shared-');

      // Shared dev id '999'
      const fakeFs = {
        statSync: (p) => ({ dev: 999n, ino: p === stagingDir ? 1n : 2n, isDirectory: () => true }),
        lstatSync: (p) => {
          if (p === stagingDir || p === destDir) return { isSymbolicLink: () => false, isDirectory: () => true };
          const err = new Error('ENOENT');
          err.code = 'ENOENT';
          throw err;
        },
        // 50 bytes free (bsize 1, bavail 50)
        statfsSync: () => ({ bsize: 1n, bavail: 50n, blocks: 1000n }),
        readdirSync: () => []
      };

      const state = {
        stagingDir,
        destination: { path: destDir },
        uploadPath: path.join(stagingDir, 'restore-job-1.upload'),
        manifestResult: { manifest: { files: [{ size: 30 }] } },
        manifestBytes: Buffer.alloc(10),
        closure: {
          profileNodes: [{ relativePath: 'resident-profile-authority/t1/r1.json', size: 25 }],
          mediaFiles: []
        },
        job: { categoryFileCheckpoints: {}, categoryCheckpoints: {} },
        fsImpl: fakeFs
      };

      // Upload needs: 10 + 30 = 40 bytes.
      // Dest needs: evidence (10) + profile (25) = 35 bytes.
      // Individually: 40 <= 50 and 35 <= 50.
      // But shared device combines: 40 + 35 = 75 bytes > 50 bytes free!
      expect(() => assertMaterializeCapacity(state, { effectiveUid: () => 10001 }))
        .toThrow(RestoreDiskFullError);

      try {
        assertMaterializeCapacity(state, { effectiveUid: () => 10001 });
      } catch (err) {
        expect(err.code).toBe('RESTORE_DISK_FULL');
        expect(err.phase).toBe('destination');
        expect(err.message).toMatch(/restore \(destination phase\)/);
        expect(err.available_bytes).toBe('50');
      }
    });

    test('separate devices: upload and destination evaluate independently and pass when each fits', () => {
      const stagingDir = makeTempDir('staging-sep-');
      const destDir = makeTempDir('dest-sep-');

      // Separate dev ids: 101 vs 202
      const fakeFs = {
        statSync: (p) => ({ dev: p.includes('staging') ? 101n : 202n, ino: p.includes('staging') ? 1n : 2n, isDirectory: () => true }),
        lstatSync: (p) => {
          if (p === stagingDir || p === destDir) return { isSymbolicLink: () => false, isDirectory: () => true };
          const err = new Error('ENOENT');
          err.code = 'ENOENT';
          throw err;
        },
        // 50 bytes free on both
        statfsSync: () => ({ bsize: 1n, bavail: 50n, blocks: 1000n }),
        readdirSync: () => []
      };

      const state = {
        stagingDir,
        destination: { path: destDir },
        uploadPath: path.join(stagingDir, 'restore-job-1.upload'),
        manifestResult: { manifest: { files: [{ size: 30 }] } },
        manifestBytes: Buffer.alloc(10),
        closure: {
          profileNodes: [{ relativePath: 'resident-profile-authority/t1/r1.json', size: 25 }],
          mediaFiles: []
        },
        job: { categoryFileCheckpoints: {}, categoryCheckpoints: {} },
        fsImpl: fakeFs
      };

      // On separate devices: upload needs 40 <= 50 (OK); dest needs 35 <= 50 (OK).
      // Does NOT throw!
      expect(() => assertMaterializeCapacity(state, { effectiveUid: () => 10001 })).not.toThrow();
    });

    test('separate devices: refuses with phase upload when staging volume is full', () => {
      const stagingDir = makeTempDir('staging-full-');
      const destDir = makeTempDir('dest-full-');

      const fakeFs = {
        statSync: (p) => ({ dev: p.includes('staging') ? 101n : 202n, ino: p.includes('staging') ? 1n : 2n, isDirectory: () => true }),
        lstatSync: (p) => {
          if (p === stagingDir || p === destDir) return { isSymbolicLink: () => false, isDirectory: () => true };
          const err = new Error('ENOENT');
          err.code = 'ENOENT';
          throw err;
        },
        statfsSync: (p) => ({
          bsize: 1n,
          bavail: p.includes('staging') ? 10n : 1000n, // staging only has 10 bytes
          blocks: 1000n
        }),
        readdirSync: () => []
      };

      const state = {
        stagingDir,
        destination: { path: destDir },
        uploadPath: path.join(stagingDir, 'restore-job-1.upload'),
        manifestResult: { manifest: { files: [{ size: 30 }] } },
        manifestBytes: Buffer.alloc(10),
        closure: { profileNodes: [], mediaFiles: [] },
        job: { categoryFileCheckpoints: {}, categoryCheckpoints: {} },
        fsImpl: fakeFs
      };

      // Upload needs 40 bytes > 10 bytes
      expect(() => assertMaterializeCapacity(state, { effectiveUid: () => 10001 }))
        .toThrow(RestoreDiskFullError);

      try {
        assertMaterializeCapacity(state, { effectiveUid: () => 10001 });
      } catch (err) {
        expect(err.code).toBe('RESTORE_DISK_FULL');
        expect(err.phase).toBe('upload');
      }
    });

    test('separate devices: refuses with phase destination when destination volume is full', () => {
      const stagingDir = makeTempDir('staging-ok-');
      const destDir = makeTempDir('dest-full2-');

      const fakeFs = {
        statSync: (p) => ({ dev: p.includes('staging') ? 101n : 202n, ino: p.includes('staging') ? 1n : 2n, isDirectory: () => true }),
        lstatSync: (p) => {
          if (p === stagingDir || p === destDir) return { isSymbolicLink: () => false, isDirectory: () => true };
          const err = new Error('ENOENT');
          err.code = 'ENOENT';
          throw err;
        },
        statfsSync: (p) => ({
          bsize: 1n,
          bavail: p.includes('staging') ? 1000n : 10n, // dest only has 10 bytes
          blocks: 1000n
        }),
        readdirSync: () => []
      };

      const state = {
        stagingDir,
        destination: { path: destDir },
        uploadPath: path.join(stagingDir, 'restore-job-1.upload'),
        manifestResult: { manifest: { files: [] } },
        manifestBytes: Buffer.alloc(10),
        closure: {
          profileNodes: [{ relativePath: 'resident-profile-authority/t1/r1.json', size: 100 }],
          mediaFiles: []
        },
        job: { categoryFileCheckpoints: {}, categoryCheckpoints: {} },
        fsImpl: fakeFs
      };

      // Destination needs evidence + 100 bytes > 10 bytes
      expect(() => assertMaterializeCapacity(state, { effectiveUid: () => 10001 }))
        .toThrow(RestoreDiskFullError);

      try {
        assertMaterializeCapacity(state, { effectiveUid: () => 10001 });
      } catch (err) {
        expect(err.code).toBe('RESTORE_DISK_FULL');
        expect(err.phase).toBe('destination');
      }
    });

    test('existing allocated bytes on resume: already uploaded archive and checkpointed files are not counted anew', () => {
      const stagingDir = makeTempDir('staging-resume-');
      const destDir = makeTempDir('dest-resume-');
      const uploadFile = path.join(stagingDir, 'restore-job-1.upload');
      fs.writeFileSync(uploadFile, 'existing-upload-content');

      const fakeFs = {
        statSync: (p) => ({ dev: 999n, ino: p === stagingDir ? 1n : 2n, isDirectory: () => true }),
        lstatSync: (p) => {
          if (p === uploadFile) return { isSymbolicLink: () => false, isFile: () => true };
          return { isSymbolicLink: () => false, isDirectory: () => true };
        },
        statfsSync: () => ({ bsize: 1n, bavail: 10n, blocks: 1000n }), // only 10 bytes free
        readdirSync: () => []
      };

      const profileRel = 'resident-profile-authority/t1/r1.json';
      const state = {
        stagingDir,
        destination: { path: destDir },
        uploadPath: uploadFile,
        manifestResult: { manifest: { files: [{ size: 10000 }] } }, // large manifest files
        manifestBytes: Buffer.alloc(5000),
        closure: {
          profileNodes: [{ relativePath: profileRel, size: 5000 }],
          mediaFiles: []
        },
        job: {
          categoryFileCheckpoints: {
            'profile:t1/r1.json': { size: 5000, sha256: 'abc' } // already checkpointed!
          },
          categoryCheckpoints: {
            resident_profiles: { phase: 'complete' },
            notes: { phase: 'complete' }
          }
        },
        paths: {
          installationStateDir: path.join(destDir, 'evergreen-installation-state')
        },
        fsImpl: fakeFs
      };

      // Manifest in evidence already exists
      const evidenceDir = path.join(destDir, 'evergreen-installation-state', 'recovery-evidence');
      fs.mkdirSync(evidenceDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(evidenceDir, 'backup-manifest.json'), 'manifest-bytes');

      // Since upload already exists and all category files are checkpointed, future bytes = 0!
      // Even with only 10 bytes free, does NOT throw!
      expect(() => assertMaterializeCapacity(state, { effectiveUid: () => 10001 })).not.toThrow();
    });
  });
});
