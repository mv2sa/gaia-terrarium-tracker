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

describe('Managed Lock and Lifecycle', () => {
    test('acquireManagedLock returns lock and tracks in-flight job', () => {
      const stagingDir = makeTempDir('lock-test-');
      const lockFile = restoreLockPath(stagingDir);
      const jobId = '11111111-1111-4111-8111-111111111111';

      const lock = acquireManagedLock({
        lockPath: lockFile,
        jobId,
        readRestoreLock,
        acquireRestoreLock: require('../lib/restore-jobs').acquireRestoreLock
      });
      expect(lock.jobId).toBe(jobId);
      expect(inFlightLocks.has(buildLockKey(lockFile, jobId))).toBe(true);

      // Same process concurrent call with same jobId throws RestoreLockedError
      expect(() => acquireManagedLock({
        lockPath: lockFile,
        jobId,
        readRestoreLock,
        acquireRestoreLock: require('../lib/restore-jobs').acquireRestoreLock
      })).toThrow();
    });

    test('acquireManagedLock generates new token when existing lock is for another job or PID', () => {
      const lock1 = acquireManagedLock({
        lockPath: '/tmp/lock-test-1',
        jobId: 'my-job-1',
        readRestoreLock: () => ({ jobId: 'other-job', pid: process.pid, operationToken: 'op-token' }),
        acquireRestoreLock: (_path, id, token) => ({ jobId: id, token })
      });
      expect(lock1.jobId).toBe('my-job-1');

      const lock2 = acquireManagedLock({
        lockPath: '/tmp/lock-test-2',
        jobId: 'my-job-2',
        readRestoreLock: () => ({ jobId: 'my-job-2', pid: 99999999, operationToken: 'op-token' }),
        acquireRestoreLock: (_path, id, token) => ({ jobId: id, token })
      });
      expect(lock2.jobId).toBe('my-job-2');
    });

    test('releaseManagedLock throws defaultMaterializeError when releaseRestoreLock fails and materializeError omitted', () => {
      expect(() => releaseManagedLock({
        lockPath: '/tmp/lock-fail',
        jobId: 'fail-job',
        token: 'fail-token',
        hasPrimaryError: false,
        primaryError: null,
        releaseRestoreLock: () => false
      })).toThrow('Owned restore operation lock was not present during release');
    });

    test('releaseManagedLock retains lock on capacity-dependent failure and releases on non-capacity failure', () => {
      const stagingDir = makeTempDir('lock-rel-');
      const lockFile = restoreLockPath(stagingDir);
      const jobId = '22222222-2222-4222-8222-222222222222';

      const lock = acquireManagedLock({
        lockPath: lockFile,
        jobId,
        readRestoreLock,
        acquireRestoreLock: require('../lib/restore-jobs').acquireRestoreLock
      });

      // Capacity failure: retain lock!
      const diskFullErr = new RestoreDiskFullError('no space');
      diskFullErr.code = 'RESTORE_DISK_FULL';
      const retained = releaseManagedLock({
        lockPath: lockFile,
        jobId,
        token: lock.token,
        operationToken: lock.operationToken,
        hasPrimaryError: true,
        primaryError: diskFullErr,
        releaseRestoreLock: require('../lib/restore-jobs').releaseRestoreLock
      });
      expect(retained).toBe(true);
      expect(fs.existsSync(lockFile)).toBe(true); // lock still on disk!
      expect(inFlightLocks.has(buildLockKey(lockFile, jobId))).toBe(false); // cleared from in-flight

      // Resumed call can now reuse the retained lock!
      const resumedLock = acquireManagedLock({
        lockPath: lockFile,
        jobId,
        readRestoreLock,
        acquireRestoreLock: require('../lib/restore-jobs').acquireRestoreLock
      });
      expect(resumedLock.jobId).toBe(jobId);

      // Success: release lock!
      const released = releaseManagedLock({
        lockPath: lockFile,
        jobId,
        token: resumedLock.token,
        hasPrimaryError: false,
        primaryError: null,
        releaseRestoreLock: require('../lib/restore-jobs').releaseRestoreLock
      });
      expect(released).toBe(true);
      expect(fs.existsSync(lockFile)).toBe(false); // lock removed!
    });
  });

describe('asErrorRecord and restoreFailureWithCleanup', () => {
    test('asErrorRecord handles null, Error, and strings', () => {
      expect(asErrorRecord(null)).toEqual({ code: 'RESTORE_FAILED', message: 'Restore failed.' });
      expect(asErrorRecord(new Error('err msg'))).toEqual({ code: 'RESTORE_FAILED', message: 'err msg' });
      const custom = new Error('custom');
      custom.code = 'CUSTOM_CODE';
      expect(asErrorRecord(custom)).toEqual({ code: 'CUSTOM_CODE', message: 'custom' });
    });

    test('restoreFailureWithCleanup handles empty cleanup, single error, and aggregate errors', () => {
      const primary = new Error('primary');
      primary.code = 'PRIMARY_CODE';
      expect(restoreFailureWithCleanup(primary, true, [])).toBe(primary);

      const cleanup1 = new Error('cleanup 1');
      expect(restoreFailureWithCleanup(null, false, [cleanup1])).toBe(cleanup1);

      const agg = restoreFailureWithCleanup(primary, true, [cleanup1]);
      expect(agg).toBeInstanceOf(AggregateError);
      expect(agg.code).toBe('PRIMARY_CODE');
      expect(agg.cleanupErrors).toEqual([cleanup1]);
    });

    test('asErrorRecord and restoreFailureWithCleanup edge cases', () => {
      expect(asErrorRecord('raw-string')).toEqual({ code: 'RESTORE_FAILED', message: 'raw-string' });
      expect(asErrorRecord(undefined)).toEqual({ code: 'RESTORE_FAILED', message: 'Restore failed.' });

      const agg = restoreFailureWithCleanup(new Error('no code'), true, [new Error('cleanup')]);
      expect(agg.code).toBe('RESTORE_FAILED');
    });

    test('calculateFutureUploadBytes and calculateFutureDestinationBytes branches', () => {
      // calculateFutureUploadBytes with null manifestResult
      expect(calculateFutureUploadBytes({ uploadPath: '/tmp/upload', fsImpl: { lstatSync: () => { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; } } })).toBe(0n);

      // calculateFutureUploadBytes with null files
      expect(calculateFutureUploadBytes({
        uploadPath: '/tmp/upload',
        manifestResult: { manifest: { files: null } },
        fsImpl: { lstatSync: () => { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; } }
      })).toBe(1n);

      // calculateFutureUploadBytes fallback to 1n when total is 0n
      expect(calculateFutureUploadBytes({
        uploadPath: '/tmp/upload',
        manifestResult: { manifest: { files: [] } },
        manifestBytes: Buffer.alloc(0),
        fsImpl: { lstatSync: () => { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; } }
      })).toBe(1n);

      // calculateFutureUploadBytes with valid sensor_authority inventory
      const authManifest = {
        files: [{ size: 10 }],
        sensor_authority: {
          format: 'sensor-authority-history-v1',
          archives: [{
            filename: 'archive-1.tar',
            size: 500,
            sha256: 'a'.repeat(64),
            range: { start: 1, end: 2 }
          }]
        }
      };
      const uploadBytes = calculateFutureUploadBytes({
        uploadPath: '/tmp/upload',
        manifestResult: { manifest: authManifest },
        manifestBytes: Buffer.alloc(10),
        fsImpl: { lstatSync: () => { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; } }
      });
      expect(uploadBytes).toBe(218n);

      // calculateFutureDestinationBytes with evidence statSync succeeding, notes incomplete, and timelapse
      const fakeFs = {
        statSync: () => ({ size: 50, dev: 1n }),
        lstatSync: () => { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; }
      };
      const destBytes = calculateFutureDestinationBytes({
        paths: { installationStateDir: '/tmp/state' },
        destination: { path: '/tmp/dest' },
        extractedAppDir: '/tmp/app',
        manifestBytes: Buffer.alloc(20),
        manifestResult: {
          manifest: {
            files: [
              { path: 'notes/1.json', size: 100 },
              { path: 'notes/checkpointed.json', size: 50 },
              { path: 'other/ignored.json', size: 70 },
              { path: null, size: 10 }
            ]
          }
        },
        closure: {
          profileNodes: [{ relativePath: 'resident-profile-authority/t/r.json', size: 200 }],
          mediaFiles: [
            { relativePath: 'timelapse/cam/1.jpg', size: 300 },
            { relativePath: 'timelapse/cam/checkpointed.jpg', size: 400 }
          ]
        },
        job: {
          categoryFileCheckpoints: {
            'notes:checkpointed.json': { size: 50 },
            'timelapse:cam/checkpointed.jpg': { size: 400 }
          },
          categoryCheckpoints: {}
        },
        fsImpl: fakeFs
      });
      // Evidence: 20 + 50 (auth) + 50 (cont) = 120
      // Marker: 1 (proven min)
      // Profile: 200
      // Timelapse: 300
      // Notes: 1 (proven min for uncheckpointed note)
      // Total proven min = 623
      expect(destBytes).toBe(623n);
    });

    test('assertMaterializeCapacity and assessDestinationCapacity edge cases', () => {
      // assessDestinationCapacity with 0 and non-zero bytes
      const assess0 = assessDestinationCapacity({ destinationRoot: '/tmp', destinationBytes: 0n });
      expect(assess0.demand.proven_minimum_bytes).toBe('0');
      const assess100 = assessDestinationCapacity({ destinationRoot: '/tmp', destinationBytes: 100n });
      expect(assess100.demand.proven_minimum_bytes).toBe('100');

      // assertMaterializeCapacity: isShared true and combinedBytes === 0n
      const stateSharedZero = {
        stagingDir: '/tmp/st',
        destination: { path: '/tmp/dst' },
        uploadPath: '/tmp/st/upload',
        manifestResult: { manifest: { files: [] } },
        closure: { profileNodes: [], mediaFiles: [] },
        job: {
          categoryCheckpoints: {
            resident_profiles: { phase: 'complete' },
            timelapse: { phase: 'complete' },
            notes: { phase: 'complete' }
          }
        },
        fsImpl: {
          statSync: (p) => ({ dev: 999n, ino: p === '/tmp/dst' ? 1n : 2n, isDirectory: () => true }),
          lstatSync: () => ({ isSymbolicLink: () => false, isFile: () => true })
        }
      };
      expect(() => assertMaterializeCapacity(stateSharedZero)).not.toThrow();

      // assertMaterializeCapacity: isShared true and combinedBytes > 0n and sufficient space
      const stateSharedOk = {
        stagingDir: '/tmp/st',
        destination: { path: '/tmp/dst' },
        uploadPath: '/tmp/st/upload',
        manifestResult: { manifest: { files: [] } },
        closure: { profileNodes: [{ relativePath: 'resident-profile-authority/t/r.json', size: 10 }], mediaFiles: [] },
        job: { categoryFileCheckpoints: {}, categoryCheckpoints: {} },
        fsImpl: {
          statSync: () => ({ dev: 999n }),
          lstatSync: (p) => {
            if (p === '/tmp/dst' || p === '/tmp/st') return { isSymbolicLink: () => false, isDirectory: () => true };
            const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e;
          },
          statfsSync: () => ({ bsize: 4096n, bavail: 1000n, blocks: 10000n }),
          readdirSync: () => []
        }
      };
      expect(() => assertMaterializeCapacity(stateSharedOk, { effectiveUid: () => 10001 })).not.toThrow();

      // assertMaterializeCapacity: isShared false (unknown dev) and future bytes = 0
      const stateSepZero = {
        stagingDir: '/tmp/st',
        destination: { path: '/tmp/dst' },
        uploadPath: '/tmp/st/upload',
        manifestResult: { manifest: { files: [] } },
        closure: { profileNodes: [], mediaFiles: [] },
        job: {
          categoryCheckpoints: {
            resident_profiles: { phase: 'complete' },
            timelapse: { phase: 'complete' },
            notes: { phase: 'complete' }
          }
        },
        fsImpl: {
          statSync: () => null,
          lstatSync: () => ({ isSymbolicLink: () => false, isFile: () => true })
        }
      };
      expect(() => assertMaterializeCapacity(stateSepZero)).not.toThrow();

      // assessDestinationCapacity with default options
      const assessDefault = assessDestinationCapacity();
      expect(assessDefault).toBeDefined();

      // assertScratchCapacity with default fsImpl and pathImpl
      const scratchDefDir = makeTempDir('scratch-def-');
      const assessScratchDef = assertScratchCapacity({ scratchDir: scratchDefDir, requiredBytes: 0n });
      expect(assessScratchDef).toBeDefined();

      // assertMaterializeCapacity with default fsImpl and default options
      const stateDefaults = {
        stagingDir: scratchDefDir,
        destination: { path: scratchDefDir },
        uploadPath: path.join(scratchDefDir, 'upload'),
        manifestResult: { manifest: { files: [{ size: 0 }, {}] } },
        manifestBytes: Buffer.alloc(0),
        closure: {
          profileNodes: [{ relativePath: 'resident-profile-authority/t/r.json' }], // size undefined
          mediaFiles: [{ relativePath: 'timelapse/cam/1.jpg' }] // size undefined
        },
        job: {
          categoryFileCheckpoints: {
            'profile:t/r.json': { size: 10 }, // already checkpointed!
            'timelapse:cam/1.jpg': { size: 10 }, // already checkpointed!
            'notes:n.json': { size: 10 } // already checkpointed!
          }
        }
      };
      // Test uncheckpointed nodes with zero/undefined size and null job
      const stateZeroSizes = {
        destination: { path: scratchDefDir },
        extractedAppDir: scratchDefDir,
        job: null, // tests state.job || {} falsy branch!
        closure: {
          profileNodes: [{ relativePath: 'resident-profile-authority/t/zero.json' }], // uncheckpointed zero size
          mediaFiles: [{ relativePath: 'timelapse/cam/zero.jpg' }] // uncheckpointed zero size
        },
        manifestResult: {
          manifest: {
            files: [{ path: 'notes/zero.json' }] // uncheckpointed zero size
          }
        },
        fsImpl: {
          statSync: () => ({ dev: 999n }),
          lstatSync: (p) => {
            if (p.includes('app-data-format.json')) return { isSymbolicLink: () => false, isFile: () => true };
            const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e;
          }
        }
      };
      expect(calculateFutureDestinationBytes(stateZeroSizes)).toBe(0n);

      // Test with empty closure and empty manifestResult (covers || [] fallback branches)
      const stateEmptyClosure = {
        destination: { path: scratchDefDir },
        extractedAppDir: scratchDefDir,
        closure: {}, // profileNodes and mediaFiles undefined
        manifestResult: {}, // manifest undefined
        fsImpl: {
          statSync: () => ({ dev: 999n }),
          lstatSync: () => ({ isSymbolicLink: () => false, isDirectory: () => true })
        }
      };
      expect(calculateFutureDestinationBytes(stateEmptyClosure)).toBe(0n);

      // Check calculateFutureUploadBytes with falsy file size
      expect(calculateFutureUploadBytes({
        uploadPath: path.join(scratchDefDir, 'nonexistent'),
        manifestResult: { manifest: { files: [{ size: 0 }, {}] } },
        manifestBytes: Buffer.alloc(0),
        fsImpl: fs
      })).toBe(1n);

      // Check assertMaterializeCapacity with default options and defaults
      expect(() => assertMaterializeCapacity(stateDefaults)).not.toThrow();

      // calculateFutureDestinationDemand with prepared contextResult files
      const stateWithPreparedFiles = {
        destination: { path: scratchDefDir },
        extractedAppDir: scratchDefDir,
        contextResult: {
          preview: {
            files: [
              { path: 'notes/unwritten.json', size: 150 },
              { path: 'notes/unwritten_zerosize.json' },
              { path: 'notes/written.json', size: 50 }
            ]
          }
        },
        job: {
          filesWritten: ['notes/written.json'],
          categoryCheckpoints: {},
          categoryFileCheckpoints: {}
        },
        fsImpl: {
          statSync: () => ({ dev: 999n }),
          lstatSync: (p) => {
            if (p.includes('app-data-format.json')) return { isSymbolicLink: () => false, isFile: () => true };
            const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e;
          }
        }
      };
      const preparedDemand = calculateFutureDestinationDemand(stateWithPreparedFiles);
      // A preview file size is not a prepared output length (baseline normalization
      // and legacy-path correction happen later). It cannot establish this minimum.
      expect(preparedDemand.provenMinBytes).toBe(0n);

      // calculateFutureScratchDemand when statSync throws and continuityBytes is null
      const scratchDemandFallback = calculateFutureScratchDemand({
        extractedAppDir: scratchDefDir,
        fsImpl: {
          statSync: () => { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; }
        }
      });
      expect(scratchDemandFallback).toBe(1n);

      // assertAdmissionGating when scratch and destination share volume, but staging is separate
      const stateScratchDestShared = {
        stagingDir: '/tmp/staging-sep',
        destination: { path: '/tmp/dest-shared' },
        operationContext: { dir: '/tmp/dest-shared/scratch' },
        uploadPath: '/tmp/staging-sep/upload',
        manifestResult: { manifest: { files: [] } },
        closure: { profileNodes: [], mediaFiles: [] },
        job: { categoryCheckpoints: { resident_profiles: { phase: 'complete' }, timelapse: { phase: 'complete' }, notes: { phase: 'complete' } } },
        fsImpl: {
          statSync: (p) => {
            if (p.includes('staging-sep')) return { dev: 100n, ino: 1n, isDirectory: () => true };
            return { dev: 200n, ino: p === '/tmp/dest-shared' ? 2n : 3n, isDirectory: () => true }; // dest and scratch share 200n
          },
          lstatSync: (p) => {
            if (p === '/tmp/dest-shared' || p === '/tmp/staging-sep') return { isSymbolicLink: () => false, isDirectory: () => true };
            if (p.includes('app-data-format.json')) return { isSymbolicLink: () => false, isFile: () => true };
            const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e;
          },
          statfsSync: () => ({ bsize: 4096n, bavail: 1000n, blocks: 10000n }),
          readdirSync: () => []
        }
      };
      expect(() => assertPreUploadCapacity(stateScratchDestShared, { effectiveUid: () => 10001 })).not.toThrow();
      expect(() => assertPostUploadCapacity(stateScratchDestShared)).not.toThrow();
      expect(() => assertAdmissionGating(stateScratchDestShared)).not.toThrow();
    });

    test('resolveDeviceIdentity and createRestoreDiskFullError edge cases', () => {
      // stat returning null
      expect(resolveDeviceIdentity('/some/path', { fsImpl: { statSync: () => null } })).toBeNull();

      // dirname returning empty string
      expect(resolveDeviceIdentity('/some/path', {
        fsImpl: { statSync: () => { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; } },
        pathImpl: { dirname: () => '' }
      })).toBeNull();

      // formatCapacityAssessment with null probe
      expect(formatCapacityAssessment(null)).toMatchObject({ status: CAPACITY_STATUS.UNKNOWN, available_bytes: null });

      // createRestoreDiskFullError with requiredBytes null and no availableBytes
      const err = createRestoreDiskFullError('test', { phase: 'scratch', requiredBytes: null });
      expect(err.available_bytes).toBeNull();
      expect(err.required_bytes).toBeNull();

      // isRestoreDiskFull comprehensive branch matrix
      expect(isRestoreDiskFull(null)).toBe(false);
      expect(isRestoreDiskFull('RESTORE_DISK_FULL')).toBe(true);
      expect(isRestoreDiskFull('ENOSPC')).toBe(true);
      expect(isRestoreDiskFull('SQLITE_FULL')).toBe(true);
      expect(isRestoreDiskFull('OTHER_CODE')).toBe(false);

      expect(isRestoreDiskFull({ code: 'RESTORE_DISK_FULL' })).toBe(true);
      expect(isRestoreDiskFull({ code: 'ENOSPC' })).toBe(true);
      expect(isRestoreDiskFull({ code: 'SQLITE_FULL' })).toBe(true);
      expect(isRestoreDiskFull({ errno: 'ENOSPC' })).toBe(true);
      expect(isRestoreDiskFull({ errno: 'SQLITE_FULL' })).toBe(true);
      expect(isRestoreDiskFull({ errno: 13 })).toBe(false); // POSIX EACCES is not SQLite FULL
      expect(isRestoreDiskFull({ code: 13 })).toBe(false);
      expect(isRestoreDiskFull({ errcode: 13 })).toBe(true);
      expect(isRestoreDiskFull({ errcode: 13 | 0x100 })).toBe(true);
      expect(isRestoreDiskFull({ errcode: 42 })).toBe(false);
      expect(isRestoreDiskFull({ cause: { code: 'ENOSPC' } })).toBe(true);
      expect(isRestoreDiskFull({ cause: null })).toBe(false);
      expect(isRestoreDiskFull(new RestoreDiskFullError('test'))).toBe(true);
      expect(isRestoreDiskFull(new Error('general error'))).toBe(false);

      // calculateFutureScratchDemand remaining branches
      expect(calculateFutureScratchDemand({
        job: { categoryCheckpoints: { keeper_continuity: { phase: 'complete' } } }
      })).toBe(0n);

      expect(calculateFutureScratchDemand({
        continuityBytes: Buffer.alloc(45)
      })).toBe(45n);

      expect(calculateFutureScratchDemand({
        extractedAppDir: '/tmp/app-stat',
        fsImpl: { statSync: () => ({ size: 60 }) }
      })).toBe(60n);

      expect(calculateFutureScratchDemand({
        extractedAppDir: '/tmp/app-stat-zero',
        fsImpl: { statSync: () => ({ size: 0 }) }
      })).toBe(1n);

      // assessPreviewCapacity remaining branches
      const prevNoArgs = assessPreviewCapacity();
      expect(prevNoArgs.status).toBeDefined();

      const prevNoScratch = assessPreviewCapacity({
        destinationPath: '/tmp/dst',
        scratchDir: null,
        closure: null
      });
      expect(prevNoScratch.scratch).toBeUndefined();

      const prevWithEmptyClosure = assessPreviewCapacity({
        destinationPath: '/tmp/dst',
        scratchDir: '/tmp/sc',
        closure: {
          app: { files: [{}], totalBytes: 0 },
          media: { files: [{}], totalBytes: 0 },
          payloadFiles: 0
        }
      });
      expect(prevWithEmptyClosure.demand.proven_minimum_bytes).toBe('0');
      expect(prevWithEmptyClosure.scratch.demand.proven_minimum_bytes).toBe('0');

      // releaseManagedLock throwing when releaseRestoreLock returns false
      expect(() => releaseManagedLock({
        lockPath: '/tmp/lock-fail-check',
        jobId: 'fail-id',
        token: 'tok',
        operationToken: 'op',
        hasPrimaryError: false,
        primaryError: null,
        releaseRestoreLock: () => false
      })).toThrow('Owned restore operation lock was not present during release');

      // Missing lock ownership cannot manufacture retained retry authority.
      expect(() => releaseManagedLock({
        lockPath: '/tmp/lock-no-op',
        jobId: 'no-op-job',
        token: 'fallback-token',
        hasPrimaryError: true,
        primaryError: new RestoreDiskFullError('full'),
        readRestoreLock: () => null
      })).toThrow(expect.objectContaining({ code: 'RESTORE_LOCKED' }));

      // isRestoreDiskFull fallback to isRestoreDiskFullError for BACKUP_EXPORT_DISK_FULL
      expect(isRestoreDiskFull({ code: 'BACKUP_EXPORT_DISK_FULL' })).toBe(true);
    });
  });
});
