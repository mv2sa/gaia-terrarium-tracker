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

describe('Oracle and Security Review Regressions (Items 1-7)', () => {
    test('Item 1: acquireManagedLock refuses to adopt foreign same-PID lock not retained by this module', () => {
      const stagingDir = makeTempDir('foreign-lock-');
      const lockFile = restoreLockPath(stagingDir);
      const foreignJobId = '77777777-7777-4777-8777-777777777777';

      // Foreign process or container PID 1 wrote the lock file on disk:
      const foreignLock = {
        jobId: foreignJobId,
        pid: process.pid, // same PID!
        token: 'foreign-token-abc',
        operationToken: 'foreign-op-token-xyz',
        startedAt: Date.now()
      };
      fs.writeFileSync(lockFile, JSON.stringify(foreignLock), { mode: 0o600 });

      // Because this module never retained this lock in memory, it must NOT adopt the foreign operationToken!
      // Instead, it must generate a new token and acquireRestoreLock must throw RestoreLockedError.
      expect(() => acquireManagedLock({
        lockPath: lockFile,
        jobId: foreignJobId
      })).toThrow();
    });

    test('Item 1: dual stores for same jobId are strictly namespaced; completing store A does not unlock store B', () => {
      const storeA = makeTempDir('store-A-');
      const storeB = makeTempDir('store-B-');
      const lockA = restoreLockPath(storeA);
      const lockB = restoreLockPath(storeB);
      const jobId = '88888888-8888-4888-8888-888888888888';

      // Both stores acquire locks for the same jobId
      const managedA = acquireManagedLock({ lockPath: lockA, jobId });
      const managedB = acquireManagedLock({ lockPath: lockB, jobId });

      expect(inFlightLocks.has(buildLockKey(lockA, jobId))).toBe(true);
      expect(inFlightLocks.has(buildLockKey(lockB, jobId))).toBe(true);

      // Store A completes successfully and releases its lock
      releaseManagedLock({
        lockPath: lockA,
        jobId,
        token: managedA.token,
        operationToken: managedA.operationToken,
        hasPrimaryError: false,
        primaryError: null
      });

      expect(fs.existsSync(lockA)).toBe(false); // store A lock released
      expect(inFlightLocks.has(buildLockKey(lockA, jobId))).toBe(false);

      // Store B's guard MUST NOT be cleared while B is active!
      expect(inFlightLocks.has(buildLockKey(lockB, jobId))).toBe(true);
      expect(fs.existsSync(lockB)).toBe(true);

      // A competitor trying to acquire store B must be refused with RestoreLockedError
      expect(() => acquireManagedLock({ lockPath: lockB, jobId })).toThrow();

      // Store B lock must STILL be present and untouched by competitor
      expect(fs.existsSync(lockB)).toBe(true);
      const bContent = JSON.parse(fs.readFileSync(lockB, 'utf8'));
      expect(bContent.token).toBe(managedB.token);

      // Finally, store B finishes and releases cleanly
      releaseManagedLock({
        lockPath: lockB,
        jobId,
        token: managedB.token,
        operationToken: managedB.operationToken,
        hasPrimaryError: false,
        primaryError: null
      });
      expect(fs.existsSync(lockB)).toBe(false);
    });

    test('Item 2: real notes write pipeline failure {ok:false, body:{code:RESTORE_DISK_FULL}} preserves RESTORE_DISK_FULL, retains lock, and resumes safely', async () => {
      const base = makeTempDir('notes-df-');
      const fixture = await createMinimalCaptureFixture(base, LIMITS_INPUT);
      fs.rmSync(fixture.installation.sourceDir, { recursive: true, force: true });

      const destDir = privateDirectory(path.join(base, 'dest'));
      const restoreStagingDir = path.join(base, 'job-store');
      const limits = normalizeRecoveryLimits(LIMITS_INPUT);

      const previewOp = createOperationContext({
        scratchParent: privateDirectory(path.join(base, 'prev')),
        limits
      });
      const preview = await runPreviewValidation({
        point: fixture.point,
        extractedAppDir: fixture.appStagingDir,
        extractedMediaDir: fixture.mediaStagingDir,
        destinationRoot: destDir,
        limits,
        protectedPaths: {
          repositories: [path.join(base, 'app-repo'), path.join(base, 'media-repo')],
          scratch: [previewOp.dir, restoreStagingDir],
          caches: [path.join(base, 'cache')],
          credentials: [path.join(base, 'pass')]
        },
        operationContext: previewOp,
        appInspection: fixture.appInspection,
        mediaInspection: fixture.mediaInspection,
        check: previewOp.check
      });
      previewOp.cleanup();

      const jobId = '99999999-9999-4999-8999-999999999999';
      let failNotesWithDiskFull = true;

      const baseFactory = createApplyContextFactory({ fsImpl: fs, DatabaseImpl: Database });
      const customFactory = async (args) => {
        const ctx = await baseFactory(args);
        // Intercept notes apply pipeline to return disk-full response
        const origEngine = ctx.context.restoreApplyEngine;
        ctx.context.restoreApplyEngine = {
          ...origEngine,
          writeRestoreFiles: async (...wArgs) => {
            if (failNotesWithDiskFull) {
              const diskErr = new Error('ENOSPC: no space left on device');
              diskErr.code = 'ENOSPC';
              throw diskErr;
            }
            return origEngine.writeRestoreFiles(...wArgs);
          }
        };
        return ctx;
      };

      const firstApplyOp = createOperationContext({
        scratchParent: privateDirectory(path.join(base, 'apply-1')),
        limits
      });

      const common = {
        point: fixture.point,
        confirmationHash: preview.confirmationHash,
        extractedAppDir: fixture.appStagingDir,
        extractedMediaDir: fixture.mediaStagingDir,
        destinationRoot: destDir,
        limits,
        protectedPaths: {
          repositories: [path.join(base, 'app-repo'), path.join(base, 'media-repo')],
          scratch: [firstApplyOp.dir, restoreStagingDir],
          caches: [path.join(base, 'cache')],
          credentials: [path.join(base, 'pass')]
        },
        restoreStagingDir,
        jobId,
        createApplyContext: customFactory,
        appInspection: fixture.appInspection,
        mediaInspection: fixture.mediaInspection,
        Database,
        effectiveUid: () => 10001
      };

      await expect(materializeRestoration({
        ...common,
        operationContext: firstApplyOp,
        check: firstApplyOp.check
      })).rejects.toMatchObject({
        code: 'RESTORE_DISK_FULL'
      });
      firstApplyOp.cleanup();

      // Lock MUST be retained!
      const lockFile = restoreLockPath(restoreStagingDir);
      expect(fs.existsSync(lockFile)).toBe(true);

      const record = readRestoreJobRecord(path.join(restoreStagingDir, `restore-job-${jobId}.json`));
      expect(record.status).toBe('interrupted');
      expect(record.error.code).toBe('RESTORE_DISK_FULL');

      // Safe same-ID retry after capacity/write recovers
      failNotesWithDiskFull = false;

      const resumeOp = createOperationContext({
        scratchParent: privateDirectory(path.join(base, 'apply-2')),
        limits
      });

      const res = await materializeRestoration({
        ...common,
        operationContext: resumeOp,
        check: resumeOp.check
      });

      expect(res.job.id).toBe(jobId);
      expect(res.job.status).toBe('applied');
      expect(fs.existsSync(lockFile)).toBe(false);
      resumeOp.cleanup();
    });

    test('Item 2: structured DLA storage error SQLITE_FULL is classified as RESTORE_DISK_FULL with retained lock', async () => {
      const base = makeTempDir('dla-sqlite-full-');
      const fixture = await createMinimalCaptureFixture(base, LIMITS_INPUT);
      fs.rmSync(fixture.installation.sourceDir, { recursive: true, force: true });

      const destDir = privateDirectory(path.join(base, 'dest'));
      const restoreStagingDir = path.join(base, 'job-store');
      const limits = normalizeRecoveryLimits(LIMITS_INPUT);

      const previewOp = createOperationContext({
        scratchParent: privateDirectory(path.join(base, 'prev')),
        limits
      });
      const preview = await runPreviewValidation({
        point: fixture.point,
        extractedAppDir: fixture.appStagingDir,
        extractedMediaDir: fixture.mediaStagingDir,
        destinationRoot: destDir,
        limits,
        protectedPaths: {
          repositories: [path.join(base, 'app-repo'), path.join(base, 'media-repo')],
          scratch: [previewOp.dir, restoreStagingDir],
          caches: [path.join(base, 'cache')],
          credentials: [path.join(base, 'pass')]
        },
        operationContext: previewOp,
        appInspection: fixture.appInspection,
        mediaInspection: fixture.mediaInspection,
        check: previewOp.check
      });
      previewOp.cleanup();

      const jobId = 'aaaaaaaa-1111-4111-8111-111111111111';
      let failDlaSqliteFull = true;

      const baseFactory = createApplyContextFactory({ fsImpl: fs, DatabaseImpl: Database });
      const customFactory = async (args) => {
        const ctx = await baseFactory(args);
        const origDla = ctx.context.recoveryPort.restoreDla;
        ctx.context.recoveryPort.restoreDla = async (dlaArgs) => {
          if (failDlaSqliteFull) {
            const sqliteFullErr = new Error('SQLite disk full');
            sqliteFullErr.code = 'SQLITE_FULL';
            sqliteFullErr.errno = 13;
            throw sqliteFullErr;
          }
          return origDla(dlaArgs);
        };
        return ctx;
      };

      const applyOp = createOperationContext({
        scratchParent: privateDirectory(path.join(base, 'apply-dla')),
        limits
      });

      await expect(materializeRestoration({
        point: fixture.point,
        confirmationHash: preview.confirmationHash,
        extractedAppDir: fixture.appStagingDir,
        extractedMediaDir: fixture.mediaStagingDir,
        destinationRoot: destDir,
        limits,
        protectedPaths: {
          repositories: [path.join(base, 'app-repo'), path.join(base, 'media-repo')],
          scratch: [applyOp.dir, restoreStagingDir],
          caches: [path.join(base, 'cache')],
          credentials: [path.join(base, 'pass')]
        },
        restoreStagingDir,
        jobId,
        createApplyContext: customFactory,
        appInspection: fixture.appInspection,
        mediaInspection: fixture.mediaInspection,
        Database,
        operationContext: applyOp,
        check: applyOp.check
      })).rejects.toMatchObject({
        code: 'RESTORE_DISK_FULL'
      });
      applyOp.cleanup();

      // Lock retained on SQLITE_FULL
      const lockFile = restoreLockPath(restoreStagingDir);
      expect(fs.existsSync(lockFile)).toBe(true);

      const record = readRestoreJobRecord(path.join(restoreStagingDir, `restore-job-${jobId}.json`));
      expect(record.status).toBe('interrupted');
      expect(record.error.code).toBe('RESTORE_DISK_FULL');
    });

    test('Item 2: non-disk-full DLA storage error rethrows as generic error and releases lock', async () => {
      const base = makeTempDir('dla-corrupt-');
      const fixture = await createMinimalCaptureFixture(base, LIMITS_INPUT);
      fs.rmSync(fixture.installation.sourceDir, { recursive: true, force: true });

      const destDir = privateDirectory(path.join(base, 'dest'));
      const restoreStagingDir = path.join(base, 'job-store');
      const limits = normalizeRecoveryLimits(LIMITS_INPUT);

      const previewOp = createOperationContext({
        scratchParent: privateDirectory(path.join(base, 'prev')),
        limits
      });
      const preview = await runPreviewValidation({
        point: fixture.point,
        extractedAppDir: fixture.appStagingDir,
        extractedMediaDir: fixture.mediaStagingDir,
        destinationRoot: destDir,
        limits,
        protectedPaths: {
          repositories: [path.join(base, 'app-repo'), path.join(base, 'media-repo')],
          scratch: [previewOp.dir, restoreStagingDir],
          caches: [path.join(base, 'cache')],
          credentials: [path.join(base, 'pass')]
        },
        operationContext: previewOp,
        appInspection: fixture.appInspection,
        mediaInspection: fixture.mediaInspection,
        check: previewOp.check
      });
      previewOp.cleanup();

      const jobId = 'cccccccc-3333-4333-8333-333333333333';
      const baseFactory = createApplyContextFactory({ fsImpl: fs, DatabaseImpl: Database });
      const customFactory = async (args) => {
        const ctx = await baseFactory(args);
        ctx.context.recoveryPort.restoreDla = async () => {
          const corruptErr = new Error('corrupt dla payload');
          corruptErr.code = 'CORRUPT_DLA';
          throw corruptErr;
        };
        return ctx;
      };

      const applyOp = createOperationContext({
        scratchParent: privateDirectory(path.join(base, 'apply-corrupt')),
        limits
      });

      await expect(materializeRestoration({
        point: fixture.point,
        confirmationHash: preview.confirmationHash,
        extractedAppDir: fixture.appStagingDir,
        extractedMediaDir: fixture.mediaStagingDir,
        destinationRoot: destDir,
        limits,
        protectedPaths: {
          repositories: [path.join(base, 'app-repo'), path.join(base, 'media-repo')],
          scratch: [applyOp.dir, restoreStagingDir],
          caches: [path.join(base, 'cache')],
          credentials: [path.join(base, 'pass')]
        },
        restoreStagingDir,
        jobId,
        createApplyContext: customFactory,
        appInspection: fixture.appInspection,
        mediaInspection: fixture.mediaInspection,
        Database,
        operationContext: applyOp,
        check: applyOp.check
      })).rejects.toMatchObject({
        code: 'RESTORE_APPLY_INCOMPLETE'
      });
      applyOp.cleanup();

      // Lock is released on non-capacity failure!
      const lockFile = restoreLockPath(restoreStagingDir);
      expect(fs.existsSync(lockFile)).toBe(false);
    });

    test('Item 3: 2MiB source baseline is treated as advisory estimate; does NOT refuse with 1MiB free, but DOES refuse with 0 free', () => {
      const stagingDir = makeTempDir('baseline-staging-');
      const destDir = makeTempDir('baseline-dest-');
      const uploadFile = path.join(stagingDir, 'restore-job-1.upload');
      fs.writeFileSync(uploadFile, 'already-uploaded');

      // 1MiB free (1,000,000 bytes)
      let freeBytes = 1000000n;
      const fakeFs = {
        statSync: (p) => ({ dev: 101n, ino: p === stagingDir ? 1n : 2n, isDirectory: () => true }),
        lstatSync: (p) => {
          if (p === uploadFile) return { isSymbolicLink: () => false, isFile: () => true };
          if (p === stagingDir || p === destDir) return { isSymbolicLink: () => false, isDirectory: () => true };
          const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e;
        },
        statfsSync: () => ({ bsize: 1n, bavail: freeBytes, blocks: 10000000n }),
        readdirSync: () => []
      };

      const state = {
        stagingDir,
        destination: { path: destDir },
        uploadPath: uploadFile,
        extractedAppDir: stagingDir,
        manifestResult: {
          manifest: {
            files: [
              // 2MiB source baseline!
              { path: 'notes/terra-1/enclosure_baseline.json', size: 2 * 1024 * 1024 }
            ]
          }
        },
        manifestBytes: Buffer.alloc(10),
        closure: { profileNodes: [], mediaFiles: [] },
        job: { categoryFileCheckpoints: {}, categoryCheckpoints: {} },
        fsImpl: fakeFs
      };

      // With 1MiB free: transformed baseline size is an estimate (kind: 'plan_metadata');
      // Proven min is 1 byte, so with 1MiB free, it does NOT refuse!
      expect(() => assertPostUploadCapacity(state, { effectiveUid: () => 10001 })).not.toThrow();

      // With 0 free bytes: available (0) < proven min (1) -> it DOES refuse with RESTORE_DISK_FULL!
      freeBytes = 0n;
      expect(() => assertPostUploadCapacity(state, { effectiveUid: () => 10001 })).toThrow(RestoreDiskFullError);
    });

    test('Item 4: public service regression statfs ample before upload, 0 after upload: refuses with no destination roots/payload', async () => {
      const base = makeTempDir('dynamic-upload-');
      const fixture = await createMinimalCaptureFixture(base, LIMITS_INPUT);
      fs.rmSync(fixture.installation.sourceDir, { recursive: true, force: true });

      const destDir = privateDirectory(path.join(base, 'dest-dyn'));
      const restoreStagingDir = path.join(base, 'job-store');
      const limits = normalizeRecoveryLimits(LIMITS_INPUT);

      const previewOp = createOperationContext({
        scratchParent: privateDirectory(path.join(base, 'prev')),
        limits
      });
      const preview = await runPreviewValidation({
        point: fixture.point,
        extractedAppDir: fixture.appStagingDir,
        extractedMediaDir: fixture.mediaStagingDir,
        destinationRoot: destDir,
        limits,
        protectedPaths: {
          repositories: [path.join(base, 'app-repo'), path.join(base, 'media-repo')],
          scratch: [previewOp.dir, restoreStagingDir],
          caches: [path.join(base, 'cache')],
          credentials: [path.join(base, 'pass')]
        },
        operationContext: previewOp,
        appInspection: fixture.appInspection,
        mediaInspection: fixture.mediaInspection,
        check: previewOp.check
      });
      previewOp.cleanup();

      const jobId = 'bbbbbbbb-2222-4222-8222-222222222222';
      const uploadFile = restoreJobPaths(restoreStagingDir, jobId).uploadPath;
      const fakeFs = {
        ...fs,
        statfsSync: (p, opts) => {
          if (fs.existsSync(uploadFile) && typeof p === 'string' && p.includes('dest-dyn')) {
            // After upload: destination disk is 0 bytes!
            return { bsize: 1n, bavail: 0n, blocks: 1000n };
          }
          // Before upload: ample space!
          return { bsize: 1n, bavail: 10000000n, blocks: 20000000n };
        }
      };

      const applyOp = createOperationContext({
        scratchParent: privateDirectory(path.join(base, 'apply-dyn')),
        limits
      });
      const createApplyContext = createApplyContextFactory({ fsImpl: fakeFs, DatabaseImpl: Database });

      await expect(materializeRestoration({
        point: fixture.point,
        confirmationHash: preview.confirmationHash,
        extractedAppDir: fixture.appStagingDir,
        extractedMediaDir: fixture.mediaStagingDir,
        destinationRoot: destDir,
        limits,
        protectedPaths: {
          repositories: [path.join(base, 'app-repo'), path.join(base, 'media-repo')],
          scratch: [applyOp.dir, restoreStagingDir],
          caches: [path.join(base, 'cache')],
          credentials: [path.join(base, 'pass')]
        },
        restoreStagingDir,
        jobId,
        createApplyContext,
        appInspection: fixture.appInspection,
        mediaInspection: fixture.mediaInspection,
        Database,
        operationContext: applyOp,
        check: applyOp.check,
        fsImpl: fakeFs,
        effectiveUid: () => 10001
      })).rejects.toMatchObject({
        code: 'RESTORE_DISK_FULL',
        phase: 'destination'
      });

      applyOp.cleanup();

      // REQUIRED: Destination root MUST NOT have any output roots or evidence files created!
      expect(fs.readdirSync(destDir)).toEqual([]);

      // Staging upload was written, lock is retained
      const lockFile = restoreLockPath(restoreStagingDir);
      expect(fs.existsSync(lockFile)).toBe(true);
      expect(fs.existsSync(restoreJobPaths(restoreStagingDir, jobId).uploadPath)).toBe(true);
    });

    test('Item 5: all category checkpoints complete but app-data-format.json marker absent with free=0 refuses before writing marker', () => {
      const destDir = makeTempDir('marker-dest-');
      const stagingDir = makeTempDir('marker-staging-');
      const uploadFile = path.join(stagingDir, 'restore-job-1.upload');
      fs.writeFileSync(uploadFile, 'uploaded');

      const fakeFs = {
        statSync: (p) => ({ dev: 101n, ino: p === stagingDir ? 1n : 2n, isDirectory: () => true }),
        lstatSync: (p) => {
          if (p === uploadFile || p === stagingDir || p === destDir) return { isSymbolicLink: () => false, isFile: () => p === uploadFile, isDirectory: () => p !== uploadFile };
          // app-data-format.json does not exist!
          const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e;
        },
        statfsSync: () => ({ bsize: 1n, bavail: 0n, blocks: 1000n }), // 0 bytes free!
        readdirSync: () => []
      };

      const state = {
        stagingDir,
        destination: { path: destDir },
        uploadPath: uploadFile,
        extractedAppDir: stagingDir,
        manifestResult: { manifest: { files: [] } },
        closure: { profileNodes: [], mediaFiles: [] },
        job: {
          categoryCheckpoints: {
            notes: { phase: 'complete' },
            resident_profiles: { phase: 'complete' },
            keeper_continuity: { phase: 'complete' },
            sensor_authority: { phase: 'complete' },
            timelapse: { phase: 'complete' }
          }
        },
        fsImpl: fakeFs
      };

      // Even though all 5 categories are complete, marker is missing and free=0, so it must refuse!
      expect(() => assertPostUploadCapacity(state, { effectiveUid: () => 10001 })).toThrow(RestoreDiskFullError);
    });

    test('Item 6: resume notes use job.filesWritten to avoid double-counting already committed note files', () => {
      const demand = calculateFutureDestinationDemand({
        paths: { installationStateDir: '/tmp/state' },
        destination: { path: '/tmp/dest' },
        extractedAppDir: '/tmp/app',
        manifestBytes: Buffer.alloc(10),
        manifestResult: {
          manifest: {
            files: [
              { path: 'notes/t1/config.json', size: 100 },
              { path: 'notes/t1/already_written.json', size: 500 }
            ]
          }
        },
        closure: { profileNodes: [], mediaFiles: [] },
        job: {
          filesWritten: ['t1/already_written.json'], // Already written!
          categoryCheckpoints: {},
          categoryFileCheckpoints: {}
        },
        fsImpl: {
          lstatSync: () => { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; },
          statSync: () => ({ size: 0, dev: 1n })
        }
      });

      // The unwritten config.json contributes 1 byte proven min + 100 byte estimate.
      // already_written.json is NOT counted!
      // Plus 1 byte for marker + 10 bytes for manifest evidence.
      expect(demand.estimateBytes).toBe(10n + 1n + 100n);
    });

    test('Item 7: preview capacity reports actual justified byte demand and observable scratch capacity without raw path leak', async () => {
      const base = makeTempDir('prev-rep-');
      const fixture = await createMinimalCaptureFixture(base, LIMITS_INPUT);

      const destDir = privateDirectory(path.join(base, 'dest'));
      const limits = normalizeRecoveryLimits(LIMITS_INPUT);
      const previewOp = createOperationContext({
        scratchParent: privateDirectory(path.join(base, 'prev-scratch')),
        limits
      });

      const preview = await runPreviewValidation({
        point: fixture.point,
        extractedAppDir: fixture.appStagingDir,
        extractedMediaDir: fixture.mediaStagingDir,
        destinationRoot: destDir,
        limits,
        protectedPaths: {
          repositories: [path.join(base, 'app'), path.join(base, 'media')],
          scratch: [previewOp.dir],
          caches: [path.join(base, 'cache')],
          credentials: [path.join(base, 'pass')]
        },
        operationContext: previewOp,
        appInspection: fixture.appInspection,
        mediaInspection: fixture.mediaInspection,
        check: previewOp.check
      });
      previewOp.cleanup();

      // Observable destination capacity
      expect(preview.capacity).toBeDefined();
      expect(preview.capacity.status).toBe(CAPACITY_STATUS.ADVISORY); // advisory because plan metadata estimate
      expect(BigInt(preview.capacity.demand.estimate_bytes)).toBeGreaterThan(100n); // actual justified bytes, NOT file count!
      expect(preview.capacity.demand.proven_minimum_bytes).toBe('1');
      expect(preview.capacity.path).toBeUndefined();

      // Observable scratch capacity
      expect(preview.capacity.scratch).toBeDefined();
      expect(preview.capacity.scratch.status).toBeDefined();
      expect(preview.capacity.scratch.demand.estimate_bytes).toBe('0');
      expect(preview.capacity.scratch.demand.proven_minimum_bytes).toBe('0');
      expect(BigInt(preview.capacity.scratch.extracted_payload_bytes)).toBe(
        BigInt(fixture.appInspection.totalBytes) + BigInt(fixture.mediaInspection.totalBytes)
      );
      expect(preview.capacity.scratch.path).toBeUndefined();
      expect(preview.capacity.scratch.scratchDir).toBeUndefined();
    });
  });
});
