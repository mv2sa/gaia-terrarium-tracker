'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const {
  createBackupRecoveryService,
  verifyExtractedDataset,
  assertInspectedPlannedQuotas
} = require('../lib/services/backup-recovery');

describe('BackupRecoveryService Boundary and Error Edges Suite', () => {
  let tempDirs = [];

  function makeTempDir(prefix = 'svc-edge-') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    fs.chmodSync(dir, 0o700);
    tempDirs.push(dir);
    return fs.realpathSync(dir);
  }

  function setupValidRepos(scratch) {
    const binDir = makeTempDir('bin-');
    const bin = path.join(binDir, 'bin');
    fs.writeFileSync(bin, 'mock-binary');
    fs.chmodSync(bin, 0o755);
    const keyDir = makeTempDir('key-');
    const pass = path.join(keyDir, 'pass');
    fs.writeFileSync(pass, 'secret');
    return {
      binaryPath: bin,
      appRepoDir: makeTempDir('app-'),
      mediaRepoDir: makeTempDir('media-'),
      passwordFile: pass,
      scratchDir: scratch
    };
  }

  function createValidPoint(overrides = {}) {
    return {
      pointId: '11111111-1111-4111-8111-111111111111',
      sourceCutoff: '2026-10-16T12:00:00.000Z',
      nativeIds: {
        app: 'a'.repeat(64),
        media: 'b'.repeat(64)
      },
      manifestSha256: 'c'.repeat(64),
      compatibility: {
        strategy: 'B',
        appDataFormatVersion: 2
      },
      ...overrides
    };
  }

  afterEach(() => {
    for (const dir of tempDirs) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch (_) {}
    }
    tempDirs = [];
  });

  describe('applyRestore boundary quotas and overlap checks', () => {
    test('enforces quotas on planned files and bytes', async () => {
      const scratch = makeTempDir('scratch-');
      const repos = setupValidRepos(scratch);
      const dest = makeTempDir('dest-');
      const point = createValidPoint();
      const cutoffEpochMs = new Date(point.sourceCutoff).getTime();
      const expectedTag = `gaia-b-${point.pointId}-${cutoffEpochMs}`;

      const fakeRepoFiles = () => ({
        inspectSnapshot: async () => ({
          fileCount: 100,
          totalBytes: 1000,
          tags: [expectedTag],
          nodes: Array.from({ length: 100 }, (_, i) => ({ relativePath: `file-${i}.txt`, type: 'file', size: 10 }))
        }),
        readAppManifest: async () => Buffer.from('{}')
      });
      const serviceFiles = createBackupRecoveryService({ createResticRepository: fakeRepoFiles });
      await expect(serviceFiles.applyRestore({
        point,
        destinationRoot: dest,
        confirmationHash: 'hash',
        repos,
        limits: { maxEntries: 10 }
      })).rejects.toThrow('Planned restore payload file count 200 exceeds entry quota of 10');

      const fakeRepoBytes = () => ({
        inspectSnapshot: async () => ({
          fileCount: 1,
          totalBytes: 50 * 1024 * 1024,
          tags: [expectedTag],
          nodes: [{ relativePath: 'big.bin', type: 'file', size: 50 * 1024 * 1024 }]
        }),
        readAppManifest: async () => Buffer.from('{}')
      });
      const serviceBytes = createBackupRecoveryService({ createResticRepository: fakeRepoBytes });
      await expect(serviceBytes.applyRestore({
        point,
        destinationRoot: dest,
        confirmationHash: 'hash',
        repos,
        limits: { maxTotalBytes: 10 * 1024 * 1024 }
      })).rejects.toThrow('Planned restore payload byte size');
    });

    test('rechecked forbidden paths overlap in applyRestore', async () => {
      const scratch = makeTempDir('scratch-');
      const repos = setupValidRepos(scratch);
      const dest = makeTempDir('dest-');
      const point = createValidPoint();

      const serviceDesc = createBackupRecoveryService();
      await expect(serviceDesc.applyRestore({
        point,
        destinationRoot: dest,
        confirmationHash: 'hash',
        repos,
        overlapPaths: [dest]
      })).rejects.toThrow('Destination root overlaps with forbidden path');
    });

    test('previewRestore and applyRestore snapshot tag mismatch edge cases', async () => {
      const scratch = makeTempDir('scratch-');
      const repos = setupValidRepos(scratch);
      const dest = makeTempDir('dest-');
      const point = createValidPoint();
      const cutoffEpochMs = new Date(point.sourceCutoff).getTime();
      const expectedTag = `gaia-b-${point.pointId}-${cutoffEpochMs}`;

      // App snapshot tag mismatch in preview
      const repoAppTagMismatch = () => ({
        inspectSnapshot: async ({ nativeId }) => ({
          fileCount: 0,
          totalBytes: 0,
          tags: nativeId === point.nativeIds.app ? ['wrong-tag'] : [expectedTag],
          nodes: []
        }),
        readAppManifest: async () => Buffer.from('{}')
      });
      const svcAppTagMismatch = createBackupRecoveryService({ createResticRepository: repoAppTagMismatch });
      await expect(svcAppTagMismatch.previewRestore({ point, destinationRoot: dest, repos }))
        .rejects.toThrow('App snapshot missing expected point tag');

      // Media snapshot tag mismatch in preview
      const repoMediaTagMismatch = () => ({
        inspectSnapshot: async ({ nativeId }) => ({
          fileCount: 0,
          totalBytes: 0,
          tags: nativeId === point.nativeIds.media ? ['wrong-tag'] : [expectedTag],
          nodes: []
        }),
        readAppManifest: async () => Buffer.from('{}')
      });
      const svcMediaTagMismatch = createBackupRecoveryService({ createResticRepository: repoMediaTagMismatch });
      await expect(svcMediaTagMismatch.previewRestore({ point, destinationRoot: dest, repos }))
        .rejects.toThrow('Media snapshot missing expected point tag');

      // Manifest hash mismatch in preview
      const repoManifestMismatch = () => ({
        inspectSnapshot: async () => ({ fileCount: 0, totalBytes: 0, tags: [expectedTag], nodes: [] }),
        readAppManifest: async () => Buffer.from('mismatched-content')
      });
      const svcManifestMismatch = createBackupRecoveryService({ createResticRepository: repoManifestMismatch });
      await expect(svcManifestMismatch.previewRestore({ point, destinationRoot: dest, repos }))
        .rejects.toThrow('Snapshot manifest hash mismatch');

      // Extracted manifest missing in preview
      const manifestBytes = Buffer.from('{"manifest":true}');
      const manifestSha256 = crypto.createHash('sha256').update(manifestBytes).digest('hex');
      const validHashPoint = createValidPoint({ manifestSha256 });
      const validHashTag = `gaia-b-${validHashPoint.pointId}-${cutoffEpochMs}`;

      const repoExtractedManifestMissing = () => ({
        inspectSnapshot: async () => ({ fileCount: 0, totalBytes: 0, tags: [validHashTag], nodes: [] }),
        readAppManifest: async () => manifestBytes,
        restore: async () => {} // does not write backup-manifest.json
      });
      const svcExtractedMissing = createBackupRecoveryService({ createResticRepository: repoExtractedManifestMissing });
      await expect(svcExtractedMissing.previewRestore({ point: validHashPoint, destinationRoot: dest, repos }))
        .rejects.toThrow('backup-manifest.json missing in restored app dataset');

      // Extracted manifest hash mismatch in preview
      const repoExtractedHashMismatch = () => ({
        inspectSnapshot: async () => ({ fileCount: 0, totalBytes: 0, tags: [validHashTag], nodes: [] }),
        readAppManifest: async () => manifestBytes,
        restore: async ({ targetDir }) => {
          fs.writeFileSync(path.join(targetDir, 'backup-manifest.json'), 'tampered-data');
        }
      });
      const svcExtractedHashMismatch = createBackupRecoveryService({ createResticRepository: repoExtractedHashMismatch });
      await expect(svcExtractedHashMismatch.previewRestore({ point: validHashPoint, destinationRoot: dest, repos }))
        .rejects.toThrow('Extracted backup-manifest.json hash mismatch');

      // Apply tag mismatch & manifest hash mismatch
      await expect(svcAppTagMismatch.applyRestore({ point, destinationRoot: dest, confirmationHash: 'hash', repos }))
        .rejects.toThrow('App snapshot missing expected point tag');
      await expect(svcMediaTagMismatch.applyRestore({ point, destinationRoot: dest, confirmationHash: 'hash', repos }))
        .rejects.toThrow('Media snapshot missing expected point tag');
      await expect(svcManifestMismatch.applyRestore({ point, destinationRoot: dest, confirmationHash: 'hash', repos }))
        .rejects.toThrow('Snapshot manifest hash mismatch');
      await expect(svcExtractedMissing.applyRestore({ point: validHashPoint, destinationRoot: dest, confirmationHash: 'hash', repos }))
        .rejects.toThrow('backup-manifest.json missing in restored app dataset');
      await expect(svcExtractedHashMismatch.applyRestore({ point: validHashPoint, destinationRoot: dest, confirmationHash: 'hash', repos }))
        .rejects.toThrow('Extracted backup-manifest.json hash mismatch');
    });

    test('applyRestore materializeRestoration result validation and validateReceipt callback', async () => {
      const scratch = makeTempDir('scratch-');
      const repos = setupValidRepos(scratch);
      const dest = makeTempDir('dest-');
      const manifestBytes = Buffer.from('{"manifest":true}');
      const manifestSha256 = crypto.createHash('sha256').update(manifestBytes).digest('hex');
      const point = createValidPoint({ manifestSha256 });
      const cutoffEpochMs = new Date(point.sourceCutoff).getTime();
      const expectedTag = `gaia-b-${point.pointId}-${cutoffEpochMs}`;

      const fakeRepo = () => ({
        inspectSnapshot: async () => ({ fileCount: 0, totalBytes: 0, tags: [expectedTag], nodes: [] }),
        readAppManifest: async () => manifestBytes,
        restore: async ({ targetDir }) => {
          fs.writeFileSync(path.join(targetDir, 'backup-manifest.json'), manifestBytes);
        }
      });

      // jobPath missing or relative
      const svcRelativeJobPath = createBackupRecoveryService({
        createResticRepository: fakeRepo,
        materializeRestoration: async () => ({ job: {}, jobPath: 'relative/path.json' })
      });
      await expect(svcRelativeJobPath.applyRestore({ point, destinationRoot: dest, confirmationHash: 'hash', repos }))
        .rejects.toMatchObject({ code: 'RESTORE_RESULT_INVALID' });

      // Unreleased receipt aliases cannot stand in for a completed restore job.
      let receiptValidated = false;
      const fakeReceipt = { status: 'complete', paths: {} };
      const svcWithReceipt = createBackupRecoveryService({
        createResticRepository: fakeRepo,
        materializeRestoration: async () => ({ receipt: fakeReceipt, receiptPath: '/d/receipt.json' }),
        validateReceipt: () => { receiptValidated = true; }
      });
      await expect(svcWithReceipt.applyRestore({ point, destinationRoot: dest, confirmationHash: 'hash', repos }))
        .rejects.toMatchObject({ code: 'RESTORE_RESULT_INVALID' });
      expect(receiptValidated).toBe(false);
    });

    test('assertInspectedPlannedQuotas exact control accounting and error edge cases', () => {
      const limits = { maxEntries: 10, maxFileBytes: 1000, maxTotalBytes: 5000 };

      // 1. Control file in media repository (forbidden)
      expect(() => assertInspectedPlannedQuotas(
        { nodes: [] },
        { nodes: [{ relativePath: 'backup-manifest.json', type: 'file', size: 10 }] },
        limits
      )).toThrow('Control file forbidden in media repository: backup-manifest.json');

      // 2. Duplicate control file in app repository
      expect(() => assertInspectedPlannedQuotas(
        {
          nodes: [
            { relativePath: 'backup-manifest.json', type: 'file', size: 10 },
            { relativePath: 'backup-manifest.json', type: 'file', size: 10 }
          ]
        },
        { nodes: [] },
        limits
      )).toThrow('Duplicate control file: backup-manifest.json');

      // 3. Control file size exceeds bound (backup-manifest.json bound is limits.maxFileBytes)
      expect(() => assertInspectedPlannedQuotas(
        {
          nodes: [
            { relativePath: 'backup-manifest.json', type: 'file', size: 2 * 1024 * 1024 }
          ]
        },
        { nodes: [] },
        limits
      )).toThrow('Control file backup-manifest.json size exceeds bound');

      // 4. Payload file size exceeds maxFileBytes
      expect(() => assertInspectedPlannedQuotas(
        {
          nodes: [
            { relativePath: 'notes/too-big.txt', type: 'file', size: 2000 }
          ]
        },
        { nodes: [] },
        limits
      )).toThrow('File notes/too-big.txt size 2000 exceeds maximum 1000');

      // 5. Handles null or non-array nodes in inspection
      expect(() => assertInspectedPlannedQuotas(null, null, limits)).not.toThrow();
      expect(() => assertInspectedPlannedQuotas({}, {}, limits)).not.toThrow();
    });
  });

  describe('verifyExtractedDataset unit suite', () => {
    test('validates extracted dataset files and throws on anomalies', () => {
      const appDir = makeTempDir('app-verify-');
      const mediaDir = makeTempDir('media-verify-');

      // 1. Missing backup-manifest.json
      expect(() => verifyExtractedDataset({
        extractedAppDir: appDir,
        extractedMediaDir: mediaDir,
        inventory: [],
        expectedManifestSha256: '1'.repeat(64),
        fsImpl: fs
      })).toThrow('backup-manifest.json missing in restored app dataset');

      // 2. Manifest hash mismatch
      fs.writeFileSync(path.join(appDir, 'backup-manifest.json'), '{"valid":true}');
      expect(() => verifyExtractedDataset({
        extractedAppDir: appDir,
        extractedMediaDir: mediaDir,
        inventory: [],
        expectedManifestSha256: '0'.repeat(64),
        fsImpl: fs
      })).toThrow('Extracted backup-manifest.json SHA256 mismatch');

      const manifestContent = '{"valid":true}';
      const validHash = crypto.createHash('sha256').update(manifestContent).digest('hex');
      fs.writeFileSync(path.join(appDir, 'backup-manifest.json'), manifestContent);

      // 3. Missing inventory file
      const descMissing = {
        inventory: [{ relativePath: 'notes/file.txt', repo: 'app', size: 10, sha256: '1'.repeat(64) }]
      };
      expect(() => verifyExtractedDataset({
        extractedAppDir: appDir,
        extractedMediaDir: mediaDir,
        descriptor: descMissing,
        expectedManifestSha256: validHash,
        fsImpl: fs
      })).toThrow('Extracted file missing: notes/file.txt');

      // 4. Extracted object is a directory, not a regular file
      const notesDir = path.join(appDir, 'notes');
      fs.mkdirSync(notesDir, { recursive: true, mode: 0o700 });
      fs.mkdirSync(path.join(notesDir, 'file.txt'), { recursive: true, mode: 0o700 });
      expect(() => verifyExtractedDataset({
        extractedAppDir: appDir,
        extractedMediaDir: mediaDir,
        descriptor: descMissing,
        expectedManifestSha256: validHash,
        fsImpl: fs
      })).toThrow('Extracted object is not a regular file: notes/file.txt');
      fs.rmSync(path.join(notesDir, 'file.txt'), { recursive: true });

      // 5. File size mismatch
      fs.writeFileSync(path.join(notesDir, 'file.txt'), 'short');
      expect(() => verifyExtractedDataset({
        extractedAppDir: appDir,
        extractedMediaDir: mediaDir,
        descriptor: descMissing,
        expectedManifestSha256: validHash,
        fsImpl: fs
      })).toThrow('Extracted file size mismatch for notes/file.txt: expected 10, got 5');

      // 6. File checksum mismatch
      fs.writeFileSync(path.join(notesDir, 'file.txt'), 'exact-size');
      const descHashMismatch = {
        inventory: [{ relativePath: 'notes/file.txt', repo: 'app', size: 10, sha256: '2'.repeat(64) }]
      };
      expect(() => verifyExtractedDataset({
        extractedAppDir: appDir,
        extractedMediaDir: mediaDir,
        descriptor: descHashMismatch,
        expectedManifestSha256: validHash,
        fsImpl: fs
      })).toThrow(expect.objectContaining({ code: 'CHECKSUM_MISMATCH' }));

      // 7. Media repo item verification
      const mediaSubDir = path.join(mediaDir, 'timelapse');
      fs.mkdirSync(mediaSubDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(mediaSubDir, 'photo.jpg'), 'media-data');
      const descWithMedia = {
        inventory: [{
          relativePath: 'timelapse/photo.jpg',
          repo: 'media',
          size: 10,
          sha256: crypto.createHash('sha256').update('media-data').digest('hex')
        }]
      };
      expect(() => verifyExtractedDataset({
        extractedAppDir: appDir,
        extractedMediaDir: mediaDir,
        descriptor: descWithMedia,
        expectedManifestSha256: validHash,
        fsImpl: fs
      })).not.toThrow();

      // 8. verifyExtractedDataset with expectedSha256, no targetHash, limits undefined, and inventory fallback
      expect(() => verifyExtractedDataset({
        extractedAppDir: appDir,
        extractedMediaDir: mediaDir,
        inventory: [{
          relativePath: 'timelapse/photo.jpg',
          repo: 'media',
          size: 10,
          sha256: crypto.createHash('sha256').update('media-data').digest('hex')
        }],
        expectedSha256: validHash,
        fsImpl: fs
      })).not.toThrow();

      expect(() => verifyExtractedDataset({
        extractedAppDir: appDir,
        extractedMediaDir: mediaDir,
        inventory: []
      })).not.toThrow();
    });

    test('default function arguments when called with no parameters', async () => {
      const service = createBackupRecoveryService();

      await expect(service.capture()).rejects.toThrow('Repository configuration is required');
      await expect(service.previewRestore()).rejects.toThrow();
      await expect(service.applyRestore()).rejects.toThrow();
    });

    test('capture rejects an injected cut that omits verified roots or returns a nonnumeric cutoff', async () => {
      const scratch = makeTempDir('scratch-');
      const repos = setupValidRepos(scratch);
      const manifestBytes = Buffer.from('{"manifest":true}');
      const manifestSha256 = crypto.createHash('sha256').update(manifestBytes).digest('hex');

      let capturedTag = null;
      const fakeRepo = (isApp) => ({
        initialize: async () => {},
        verify: async () => {},
        backup: async ({ tag }) => {
          capturedTag = tag;
          return { nativeId: isApp ? 'a'.repeat(64) : 'b'.repeat(64) };
        },
        inspectSnapshot: async () => ({
          nativeId: isApp ? 'a'.repeat(64) : 'b'.repeat(64),
          tags: [capturedTag],
          nodes: isApp ? [{ relativePath: 'backup-manifest.json', type: 'file', size: manifestBytes.length, inode: '1' }] : [],
          fileCount: isApp ? 1 : 0,
          totalBytes: isApp ? manifestBytes.length : 0
        }),
        readAppManifest: async () => manifestBytes,
        restore: async ({ targetDir }) => {
          if (isApp) fs.writeFileSync(path.join(targetDir, 'backup-manifest.json'), manifestBytes);
        }
      });

      const fakeCutString = async (opts, fn) => {
        return fn({
          cutoff: '2026-10-16T12:00:00.000Z'
        });
      };

      const service = createBackupRecoveryService({
        createResticRepository: ({ repositoryDir }) => fakeRepo(repositoryDir === repos.appRepoDir),
        withCoherentSourceCut: fakeCutString,
        stageApplicationRecoveryDataset: async () => ({
          registry: {},
          manifestSha256,
          authorityManifestSha256: '2'.repeat(64),
          inventory: [{ relativePath: 'backup-manifest.json', repo: 'app', size: manifestBytes.length, sha256: manifestSha256 }]
        })
      });

      await expect(service.capture({
        session: { unitFake: true },
        repos,
        paths: { N: makeTempDir('N-'), R: makeTempDir('R-'), T: makeTempDir('T-'), A: makeTempDir('A-') }
      })).rejects.toMatchObject({ code: 'CAPTURE_CUT_INVALID' });

      // Production cannot fall back to an uncoordinated source cut.
      const serviceNoSession = createBackupRecoveryService({
        createResticRepository: ({ repositoryDir }) => fakeRepo(repositoryDir === repos.appRepoDir),
        stageApplicationRecoveryDataset: async () => ({
          registry: {},
          manifestSha256,
          authorityManifestSha256: '2'.repeat(64),
          inventory: [{ relativePath: 'backup-manifest.json', repo: 'app', size: manifestBytes.length, sha256: manifestSha256 }]
        })
      });

      await expect(serviceNoSession.capture({
        repos,
        paths: { N: makeTempDir('N-'), R: makeTempDir('R-'), T: makeTempDir('T-'), A: makeTempDir('A-') }
      })).rejects.toMatchObject({ code: 'CAPTURE_SESSION_REQUIRED' });
    });
  });

  describe('Cleanup error handling and aggregation', () => {
    test('capture aggregates cleanup errors and throws cleanErr on success', async () => {
      const scratch = makeTempDir('scratch-');
      const repos = setupValidRepos(scratch);

      let throwOnLstat = false;
      const customFs = {
        ...fs,
        lstatSync: (p) => {
          if (throwOnLstat && p.startsWith(scratch)) {
            const err = new Error('Cleanup failed');
            err.code = 'EIO';
            throw err;
          }
          return fs.lstatSync(p);
        }
      };

      const fakeRepoErr = () => ({
        inspectSnapshot: async () => ({ fileCount: 0, totalBytes: 0, tags: [] }),
        readAppManifest: async () => Buffer.from('{}'),
        initialize: async () => {
          throwOnLstat = true;
          throw new Error('Primary repo init failure');
        }
      });

      const protectedSourcePaths = { N: makeTempDir('N-'), R: makeTempDir('R-'), T: makeTempDir('T-'), A: makeTempDir('A-') };
      const fakeCut = async (opts, fn) => fn({
        sourcePaths: protectedSourcePaths,
        cutoff: 1700000000000
      });
      const fakeStage = async () => ({
        registry: {}, manifestSha256: '1'.repeat(64), authorityManifestSha256: '2'.repeat(64), inventory: []
      });

      const service = createBackupRecoveryService({
        fs: customFs,
        createResticRepository: fakeRepoErr,
        withCoherentSourceCut: fakeCut,
        stageApplicationRecoveryDataset: fakeStage
      });

      try {
        await service.capture({
          session: { unitFake: true },
          repos,
          paths: protectedSourcePaths
        });
        throw new Error('Should have failed');
      } catch (err) {
        expect(err).toBeInstanceOf(AggregateError);
        expect(err.cause.message).toBe('Primary repo init failure');
        expect(err.cleanupError).toBeDefined();
        expect(err.cleanupError.message).toBe('Cleanup failed');
      }

      // Cleanup error on success in capture
      let throwCaptureSuccessCleanup = false;
      const customFsCaptureSuccess = {
        ...fs,
        lstatSync: (p) => {
          if (throwCaptureSuccessCleanup && p.startsWith(scratch)) {
            const err = new Error('Capture success cleanup failed');
            err.code = 'EIO';
            throw err;
          }
          return fs.lstatSync(p);
        }
      };

      const manifestBytes = Buffer.from('{"manifest":true}');
      const manifestSha256 = crypto.createHash('sha256').update(manifestBytes).digest('hex');

      let capturedTag = null;
      const fakeRepoSuccess = (isApp) => ({
        initialize: async () => {},
        verify: async () => {},
        backup: async ({ tag }) => {
          capturedTag = tag;
          return { nativeId: isApp ? 'a'.repeat(64) : 'b'.repeat(64) };
        },
        inspectSnapshot: async () => ({
          nativeId: isApp ? 'a'.repeat(64) : 'b'.repeat(64),
          tags: [capturedTag],
          nodes: isApp ? [{ relativePath: 'backup-manifest.json', type: 'file', size: manifestBytes.length, inode: '1' }] : [],
          fileCount: isApp ? 1 : 0, totalBytes: isApp ? manifestBytes.length : 0
        }),
        readAppManifest: async () => manifestBytes,
        restore: async ({ targetDir }) => {
          if (isApp) {
            fs.writeFileSync(path.join(targetDir, 'backup-manifest.json'), manifestBytes);
          }
        }
      });

      const serviceCaptureSuccess = createBackupRecoveryService({
        fs: customFsCaptureSuccess,
        createResticRepository: ({ repositoryDir }) => fakeRepoSuccess(repositoryDir === repos.appRepoDir),
        withCoherentSourceCut: fakeCut,
        stageApplicationRecoveryDataset: async () => ({
          registry: {},
          manifestSha256,
          authorityManifestSha256: '2'.repeat(64),
          inventory: [{ relativePath: 'backup-manifest.json', repo: 'app', size: manifestBytes.length, sha256: manifestSha256 }]
        })
      });

      await expect(serviceCaptureSuccess.capture({
        session: { unitFake: true },
        repos,
        onProgress: event => { if (event.phase === 'capture-complete') throwCaptureSuccessCleanup = true; },
        paths: protectedSourcePaths
      })).rejects.toThrow('Capture success cleanup failed');
    });

    test('previewRestore and applyRestore cleanup error handling', async () => {
      const scratch = makeTempDir('scratch-');
      const repos = setupValidRepos(scratch);
      const manifestBytes = Buffer.from('{"manifest":true}');
      const manifestSha256 = crypto.createHash('sha256').update(manifestBytes).digest('hex');
      const point = createValidPoint({ manifestSha256 });
      const cutoffEpochMs = new Date(point.sourceCutoff).getTime();
      const expectedTag = `gaia-b-${point.pointId}-${cutoffEpochMs}`;

      const fakeRepo = () => ({
        inspectSnapshot: async () => ({ fileCount: 0, totalBytes: 0, tags: [expectedTag], nodes: [] }),
        readAppManifest: async () => manifestBytes,
        restore: async ({ targetDir }) => {
          fs.writeFileSync(path.join(targetDir, 'backup-manifest.json'), manifestBytes);
        }
      });

      // Cleanup error on success in previewRestore
      let throwPreviewCleanup = false;
      const customFsPreview = {
        ...fs,
        lstatSync: (p) => {
          if (throwPreviewCleanup && p.startsWith(scratch)) {
            const err = new Error('Preview cleanup failed');
            err.code = 'EIO';
            throw err;
          }
          return fs.lstatSync(p);
        }
      };

      const servicePreview = createBackupRecoveryService({
        fs: customFsPreview,
        createResticRepository: fakeRepo,
        runPreviewValidation: async () => {
          throwPreviewCleanup = true;
          return { ok: true };
        }
      });

      await expect(servicePreview.previewRestore({
        point, destinationRoot: makeTempDir('dest-'), repos
      })).rejects.toThrow('Preview cleanup failed');

      // Primary error + cleanup error in previewRestore
      let throwPreviewDoubleErr = false;
      const customFsDoublePreview = {
        ...fs,
        lstatSync: (p) => {
          if (throwPreviewDoubleErr && p.startsWith(scratch)) {
            const err = new Error('Preview double cleanup failed');
            err.code = 'EIO';
            throw err;
          }
          return fs.lstatSync(p);
        }
      };

      const serviceDoublePreview = createBackupRecoveryService({
        fs: customFsDoublePreview,
        createResticRepository: fakeRepo,
        runPreviewValidation: async () => {
          throwPreviewDoubleErr = true;
          throw new Error('Primary preview failure');
        }
      });

      try {
        await serviceDoublePreview.previewRestore({
          point, destinationRoot: makeTempDir('dest-'), repos
        });
        throw new Error('Should have failed');
      } catch (err) {
        expect(err).toBeInstanceOf(AggregateError);
        expect(err.cause.message).toBe('Primary preview failure');
        expect(err.cleanupError).toBeDefined();
        expect(err.cleanupError.message).toBe('Preview double cleanup failed');
      }

      // Cleanup error on success in applyRestore
      let throwApplyCleanup = false;
      const customFsApply = {
        ...fs,
        lstatSync: (p) => {
          if (throwApplyCleanup && p.startsWith(scratch)) {
            const err = new Error('Apply cleanup failed');
            err.code = 'EIO';
            throw err;
          }
          return fs.lstatSync(p);
        }
      };

      const fakeJob = {
        id: 'job-1234',
        status: 'applied',
        manualRecovery: { point, paths: {} }
      };

      const serviceApply = createBackupRecoveryService({
        fs: customFsApply,
        createResticRepository: fakeRepo,
        materializeRestoration: async () => {
          throwApplyCleanup = true;
          return { job: fakeJob, jobPath: '/d/restore-job.json', paths: {} };
        }
      });

      await expect(serviceApply.applyRestore({
        point, destinationRoot: makeTempDir('dest-'), confirmationHash: 'hash', repos
      })).rejects.toThrow('Apply cleanup failed');

      // Primary error + cleanup error in applyRestore
      let throwApplyDoubleErr = false;
      const customFsDoubleApply = {
        ...fs,
        lstatSync: (p) => {
          if (throwApplyDoubleErr && p.startsWith(scratch)) {
            const err = new Error('Apply double cleanup failed');
            err.code = 'EIO';
            throw err;
          }
          return fs.lstatSync(p);
        }
      };

      const serviceDoubleApply = createBackupRecoveryService({
        fs: customFsDoubleApply,
        createResticRepository: fakeRepo,
        materializeRestoration: async () => {
          throwApplyDoubleErr = true;
          throw new Error('Primary apply failure');
        }
      });

      try {
        await serviceDoubleApply.applyRestore({
          point, destinationRoot: makeTempDir('dest-'), confirmationHash: 'hash', repos
        });
        throw new Error('Should have failed');
      } catch (err) {
        expect(err).toBeInstanceOf(AggregateError);
        expect(err.cause.message).toBe('Primary apply failure');
        expect(err.cleanupError).toBeDefined();
        expect(err.cleanupError.message).toBe('Apply double cleanup failed');
      }

      // materializeResult returning invalid result
      const serviceInvalidResult = createBackupRecoveryService({
        createResticRepository: fakeRepo,
        materializeRestoration: async () => null
      });

      await expect(serviceInvalidResult.applyRestore({
        point, destinationRoot: makeTempDir('dest-'), confirmationHash: 'hash', repos
      })).rejects.toMatchObject({ code: 'RESTORE_RESULT_INVALID' });
    });
  });
});
