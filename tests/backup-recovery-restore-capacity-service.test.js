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

describe('Service Integration: inspectAndExtractRepositories scratch gating', () => {
    function setupServiceWithMockRepo(scratch, { appBytes = 1000, mediaBytes = 500, scratchBavail = 1000000n, effectiveUid } = {}) {
      const binDir = makeTempDir('bin-');
      const bin = path.join(binDir, 'bin');
      fs.writeFileSync(bin, 'bin');
      fs.chmodSync(bin, 0o755);
      const keyDir = makeTempDir('key-');
      const pass = path.join(keyDir, 'pass');
      fs.writeFileSync(pass, 'pass');

      const appRepoDir = makeTempDir('app-repo-');
      const mediaRepoDir = makeTempDir('media-repo-');

      const manifestBytes = Buffer.from('{"manifest":true}');
      const manifestSha256 = crypto.createHash('sha256').update(manifestBytes).digest('hex');

      const point = {
        pointId: '33333333-3333-4333-8333-333333333333',
        sourceCutoff: '2026-10-16T12:00:00.000Z',
        nativeIds: { app: 'a'.repeat(64), media: 'b'.repeat(64) },
        manifestSha256,
        compatibility: { strategy: 'B', appDataFormatVersion: 2 }
      };
      const cutoffEpochMs = new Date(point.sourceCutoff).getTime();
      const expectedTag = `gaia-b-${point.pointId}-${cutoffEpochMs}`;

      const restoreSpy = jest.fn(async () => {});
      const fakeRepo = (isApp) => ({
        inspectSnapshot: async () => ({
          nativeId: isApp ? point.nativeIds.app : point.nativeIds.media,
          tags: [expectedTag],
          fileCount: 1,
          totalBytes: isApp ? appBytes : mediaBytes,
          nodes: [{ relativePath: isApp ? 'app.bin' : 'media.bin', type: 'file', size: isApp ? appBytes : mediaBytes }]
        }),
        readAppManifest: async () => manifestBytes,
        restore: restoreSpy
      });

      const fakeFs = {
        ...fs,
        statfsSync: (p, opts) => {
          if (typeof p === 'string' && p.includes('scratch')) {
            return { bsize: 1n, bavail: scratchBavail, blocks: 1000000n };
          }
          return fs.statfsSync(p, opts);
        }
      };

      const repos = {
        binaryPath: bin,
        appRepoDir,
        mediaRepoDir,
        passwordFile: pass,
        scratchDir: scratch
      };

      const service = createBackupRecoveryService({
        createResticRepository: ({ repositoryDir }) => fakeRepo(repositoryDir === appRepoDir),
        fs: fakeFs,
        effectiveUid
      });

      return { service, point, repos, restoreSpy, fakeFs };
    }

    test('REQUIRED: engine restore not invoked on scratch refusal in previewRestore', async () => {
      const scratch = makeTempDir('scratch-svc-');
      const dest = makeTempDir('dest-svc-');
      const sibling = makeTempDir('sibling-');
      const sentinel = path.join(sibling, 'sentinel.txt');
      fs.writeFileSync(sentinel, 'untouched-sentinel');

      const { service, point, repos, restoreSpy } = setupServiceWithMockRepo(scratch, {
        appBytes: 5000,
        mediaBytes: 2000,
        scratchBavail: 0n, // Insufficient!
        effectiveUid: () => 10001 // non-root
      });

      await expect(service.previewRestore({
        point,
        destinationRoot: dest,
        repos
      })).rejects.toMatchObject({
        code: 'RESTORE_DISK_FULL',
        phase: 'scratch'
      });

      // REQUIRED ASSERTION: engine restore not invoked on scratch refusal
      expect(restoreSpy).not.toHaveBeenCalled();

      // REQUIRED ASSERTION: destination/source/sentinels unchanged on refusal
      expect(fs.readFileSync(sentinel, 'utf8')).toBe('untouched-sentinel');
      expect(fs.readdirSync(dest)).toEqual([]);

      // REQUIRED ASSERTION: owned cleanup
      // scratch directory for the operation is cleaned up
      expect(fs.readdirSync(scratch)).toEqual([]);
    });

    test('REQUIRED: engine restore not invoked on scratch refusal in applyRestore', async () => {
      const scratch = makeTempDir('scratch-apply-');
      const dest = makeTempDir('dest-apply-');
      const sentinel = path.join(dest, 'sentinel.txt');
      fs.writeFileSync(sentinel, 'untouched-sentinel');

      const { service, point, repos, restoreSpy } = setupServiceWithMockRepo(scratch, {
        appBytes: 5000,
        mediaBytes: 2000,
        scratchBavail: 0n,
        effectiveUid: () => 10001
      });

      await expect(service.applyRestore({
        point,
        destinationRoot: dest,
        confirmationHash: 'hash-placeholder',
        repos
      })).rejects.toMatchObject({
        code: 'RESTORE_DISK_FULL',
        phase: 'scratch'
      });

      expect(restoreSpy).not.toHaveBeenCalled();
      expect(fs.readFileSync(sentinel, 'utf8')).toBe('untouched-sentinel');
      expect(fs.readdirSync(dest)).toEqual(['sentinel.txt']);
      expect(fs.readdirSync(scratch)).toEqual([]);
    });

    test('REQUIRED: root user (uid 0) remains advisory and proceeds past scratch check', async () => {
      const scratch = makeTempDir('scratch-root-svc-');
      const dest = makeTempDir('dest-root-svc-');

      const manifestBytes = Buffer.from('{"manifest":true}');
      const manifestSha256 = crypto.createHash('sha256').update(manifestBytes).digest('hex');

      const point = {
        pointId: '55555555-5555-4555-8555-555555555555',
        sourceCutoff: '2026-10-16T12:00:00.000Z',
        nativeIds: { app: 'a'.repeat(64), media: 'b'.repeat(64) },
        manifestSha256,
        compatibility: { strategy: 'B', appDataFormatVersion: 2 }
      };

      const binDir = makeTempDir('bin-');
      const bin = path.join(binDir, 'bin');
      fs.writeFileSync(bin, 'bin');
      fs.chmodSync(bin, 0o755);
      const keyDir = makeTempDir('key-');
      const pass = path.join(keyDir, 'pass');
      fs.writeFileSync(pass, 'pass');

      const repos = {
        binaryPath: bin,
        appRepoDir: makeTempDir('app-repo-'),
        mediaRepoDir: makeTempDir('media-repo-'),
        passwordFile: pass,
        scratchDir: scratch
      };

      const restoreSpy = jest.fn(async ({ targetDir }) => {
        fs.writeFileSync(path.join(targetDir, 'backup-manifest.json'), manifestBytes);
      });

      const fakeFs = {
        ...fs,
        statfsSync: (p, opts) => {
          if (typeof p === 'string' && p.includes('scratch')) {
            return { bsize: 1n, bavail: 0n, blocks: 1000000n }; // bavail 0 for root!
          }
          return fs.statfsSync(p, opts);
        }
      };

      let previewRan = false;
      const previewService = createBackupRecoveryService({
        createResticRepository: ({ repositoryDir }) => ({
          inspectSnapshot: async () => ({
            nativeId: repositoryDir === repos.appRepoDir ? point.nativeIds.app : point.nativeIds.media,
            tags: [`gaia-b-${point.pointId}-${new Date(point.sourceCutoff).getTime()}`],
            fileCount: 1,
            totalBytes: 500,
            nodes: [{ relativePath: 'f.bin', type: 'file', size: 500 }]
          }),
          readAppManifest: async () => manifestBytes,
          restore: restoreSpy
        }),
        runPreviewValidation: async () => { previewRan = true; return { ok: true }; },
        fs: fakeFs,
        effectiveUid: () => 0
      });

      const res = await previewService.previewRestore({
        point,
        destinationRoot: dest,
        repos
      });

      expect(res.ok).toBe(true);
      expect(previewRan).toBe(true);
      expect(restoreSpy).toHaveBeenCalledTimes(2); // app and media restored!
    });
  });

describe('Materialize and Apply Integration: Full E2E Capacity & Resume Flow', () => {
    test('REQUIRED: resumed same ID after capacity recovered preserves bytes and lock while refused', async () => {
      const base = makeTempDir('mat-e2e-');
      const fixture = await createMinimalCaptureFixture(base, LIMITS_INPUT);
      fs.rmSync(fixture.installation.sourceDir, { recursive: true, force: true });

      const createApplyContext = createApplyContextFactory({ fsImpl: fs, DatabaseImpl: Database });
      const destDir = privateDirectory(path.join(base, 'restored-dest'));
      const restoreStagingDir = path.join(base, 'job-store');
      const limits = normalizeRecoveryLimits(LIMITS_INPUT);

      const previewOperation = createOperationContext({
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
          repositories: [path.join(base, 'app-repo'), path.join(base, 'media-repo')],
          scratch: [previewOperation.dir, restoreStagingDir],
          caches: [path.join(base, 'cache')],
          credentials: [path.join(base, 'pass')]
        },
        operationContext: previewOperation,
        appInspection: fixture.appInspection,
        mediaInspection: fixture.mediaInspection,
        check: previewOperation.check
      });
      previewOperation.cleanup();

      // Check capacity report observable on preview without raw path leakage
      expect(preview.capacity).toBeDefined();
      expect(preview.capacity.status).toBeDefined();
      expect(preview.capacity.path).toBeUndefined();

      const jobId = '44444444-4444-4444-8444-444444444444';
      let simulateDiskFull = true;

      const fakeFs = {
        ...fs,
        statfsSync: (p, opts) => {
          if (simulateDiskFull && typeof p === 'string' && p.includes('restored-dest')) {
            // Insufficient free space on destination!
            return { bsize: 1n, bavail: 0n, blocks: 1000n };
          }
          return fs.statfsSync(p, opts);
        }
      };

      const firstApplyOp = createOperationContext({
        scratchParent: privateDirectory(path.join(base, 'apply-scratch-1')),
        limits
      });

      const commonOptions = {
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
        createApplyContext,
        appInspection: fixture.appInspection,
        mediaInspection: fixture.mediaInspection,
        Database,
        effectiveUid: () => 10001
      };

      // First run: fails with RESTORE_DISK_FULL before creating destination output roots or evidence
      await expect(materializeRestoration({
        ...commonOptions,
        operationContext: firstApplyOp,
        fsImpl: fakeFs,
        check: firstApplyOp.check
      })).rejects.toMatchObject({
        code: 'RESTORE_DISK_FULL',
        phase: 'destination'
      });
      firstApplyOp.cleanup();

      // REQUIRED ASSERTION: refusal must not create output root/evidence/payload
      expect(fs.readdirSync(destDir)).toEqual([]);

      // REQUIRED ASSERTION: preserves bytes and lock while refused
      const lockFile = restoreLockPath(restoreStagingDir);
      expect(fs.existsSync(lockFile)).toBe(true);
      const heldLock = readRestoreLock(lockFile);
      expect(heldLock.jobId).toBe(jobId);

      const jobRecord = readRestoreJobRecord(path.join(restoreStagingDir, `restore-job-${jobId}.json`));
      expect(jobRecord.status).toBe('interrupted');
      expect(jobRecord.error.code).toBe('RESTORE_DISK_FULL');

      // REQUIRED ASSERTION: capacity recovered -> resume with SAME job ID succeeds and releases lock
      simulateDiskFull = false; // Capacity recovered!

      const resumeApplyOp = createOperationContext({
        scratchParent: privateDirectory(path.join(base, 'apply-scratch-2')),
        limits
      });

      const result = await materializeRestoration({
        ...commonOptions,
        operationContext: resumeApplyOp,
        fsImpl: fs,
        check: resumeApplyOp.check
      });

      expect(result.job.id).toBe(jobId);
      expect(result.job.status).toBe('applied');
      expect(fs.existsSync(lockFile)).toBe(false); // lock cleanly released on success!
      resumeApplyOp.cleanup();
    });

    test('REQUIRED: late ENOSPC during destination write is handled safely and job is marked interrupted with retained lock', async () => {
      const base = makeTempDir('enospc-dest-');
      const fixture = await createMinimalCaptureFixture(base, LIMITS_INPUT);
      fs.rmSync(fixture.installation.sourceDir, { recursive: true, force: true });

      const createApplyContext = createApplyContextFactory({ fsImpl: fs, DatabaseImpl: Database });
      const destDir = privateDirectory(path.join(base, 'enospc-dest'));
      const restoreStagingDir = path.join(base, 'enospc-job-store');
      const limits = normalizeRecoveryLimits(LIMITS_INPUT);

      const previewOp = createOperationContext({
        scratchParent: privateDirectory(path.join(base, 'prev-enospc')),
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

      const jobId = '55555555-5555-4555-8555-555555555555';
      const applyOp = createOperationContext({
        scratchParent: privateDirectory(path.join(base, 'apply-enospc')),
        limits
      });

      // Inject check that simulates late ENOSPC before category publish
      const checkWithLateEnospc = (phase) => {
        applyOp.check();
        if (phase === 'before-category-publish') {
          const enospc = new Error('ENOSPC: no space left on device');
          enospc.code = 'ENOSPC';
          throw enospc;
        }
      };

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
        operationContext: applyOp,
        check: checkWithLateEnospc,
        fsImpl: fs,
        Database
      })).rejects.toMatchObject({ code: 'ENOSPC' });

      applyOp.cleanup();

      // Lock is retained because ENOSPC is classified as disk full
      const lockFile = restoreLockPath(restoreStagingDir);
      expect(fs.existsSync(lockFile)).toBe(true);

      const jobRecord = readRestoreJobRecord(path.join(restoreStagingDir, `restore-job-${jobId}.json`));
      expect(jobRecord.status).toBe('interrupted');
      expect(jobRecord.error.code).toBe('ENOSPC');

      // Now resume without the error: succeeds!
      const resumeOp = createOperationContext({
        scratchParent: privateDirectory(path.join(base, 'resume-enospc')),
        limits
      });

      const result = await materializeRestoration({
        point: fixture.point,
        confirmationHash: preview.confirmationHash,
        extractedAppDir: fixture.appStagingDir,
        extractedMediaDir: fixture.mediaStagingDir,
        destinationRoot: destDir,
        limits,
        protectedPaths: {
          repositories: [path.join(base, 'app-repo'), path.join(base, 'media-repo')],
          scratch: [resumeOp.dir, restoreStagingDir],
          caches: [path.join(base, 'cache')],
          credentials: [path.join(base, 'pass')]
        },
        restoreStagingDir,
        jobId,
        createApplyContext,
        appInspection: fixture.appInspection,
        mediaInspection: fixture.mediaInspection,
        operationContext: resumeOp,
        check: resumeOp.check,
        fsImpl: fs,
        Database
      });

      expect(result.job.status).toBe('applied');
      expect(fs.existsSync(lockFile)).toBe(false);
      resumeOp.cleanup();
    });
  });
});
