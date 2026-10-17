'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const {
  createBackupRecoveryService,
  serviceError,
  verifyExtractedDataset,
  normalizeInspection,
  buildProtectedPaths,
  assertInspectedPlannedQuotas,
  resolveStageDataset
} = require('../lib/services/backup-recovery');

describe('BackupRecoveryService Unit and Integration Suite', () => {
  let tempDirs = [];

  function makeTempDir(prefix = 'svc-test-') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    fs.chmodSync(dir, 0o700);
    tempDirs.push(dir);
    return fs.realpathSync(dir);
  }

  function createValidPoint(overrides = {}) {
    return {
      pointId: '11111111-1111-4111-8111-111111111111',
      sourceCutoff: '2026-10-16T12:00:00.000Z',
      nativeIds: { app: 'a'.repeat(64), media: 'b'.repeat(64) },
      manifestSha256: 'c'.repeat(64),
      compatibility: { strategy: 'B', appDataFormatVersion: 2 },
      ...overrides
    };
  }

  function makeValidInventory() {
    return [
      { relativePath: 'backup-manifest.json', repo: 'app', category: 'manifest', size: 10, sha256: 'c'.repeat(64), mtime: '2026-10-16T12:00:00.000Z' },
      { relativePath: 'sensor-authority/manifest.json', repo: 'app', category: 'sensor_authority', size: 10, sha256: crypto.createHash('sha256').update(Buffer.alloc(10, 0x32)).digest('hex'), mtime: '2026-10-16T12:00:00.000Z' },
      { relativePath: 'keeper-continuity/events.json', repo: 'app', category: 'keeper_continuity', size: 10, sha256: crypto.createHash('sha256').update(Buffer.alloc(10, 0x33)).digest('hex'), mtime: '2026-10-16T12:00:00.000Z' },
      { relativePath: 'notes/test.txt', repo: 'app', category: 'notes', size: 4, sha256: crypto.createHash('sha256').update('data').digest('hex'), mtime: '2026-10-16T12:00:00.000Z' }
    ];
  }

  function setupValidRepos(scratch) {
    const binDir = makeTempDir('bin-');
    const bin = path.join(binDir, 'bin');
    fs.writeFileSync(bin, 'binary-mock-content');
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

  afterEach(() => {
    for (const dir of tempDirs) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
    }
    tempDirs = [];
  });

  describe('Service factory & helpers', () => {
    test('serviceError creates an Error with code', () => {
      const err = serviceError('test message', 'TEST_CODE');
      expect(err.message).toBe('test message');
      expect(err.code).toBe('TEST_CODE');

      const defaultErr = serviceError('default code');
      expect(defaultErr.code).toBe('BACKUP_RECOVERY_ERROR');
    });

    test('resolveStageDataset returns injected function or loads capture module', () => {
      const custom = () => {};
      expect(resolveStageDataset({ stageApplicationRecoveryDataset: custom })).toBe(custom);
      const resolved = resolveStageDataset({});
      expect(typeof resolved).toBe('function');
    });

    test('normalizeInspection strips size from dir nodes and handles invalid inputs', () => {
      expect(normalizeInspection(null)).toBeNull();
      expect(normalizeInspection({})).toEqual({});

      const input = {
        nodes: [
          { relativePath: 'notes', type: 'dir', size: 0, mtime: '2026-10-16T12:00:00Z', inode: '1' },
          { relativePath: 'file.txt', type: 'file', size: 10, mtime: '2026-10-16T12:00:00Z', inode: '2' }
        ]
      };
      const normalized = normalizeInspection(input);
      expect(normalized.nodes[0].size).toBeUndefined();
      expect(normalized.nodes[1].size).toBe(10);
    });

    test('buildProtectedPaths falls back to resolved path on realpath failure', () => {
      const scratch = makeTempDir('prot-paths-');
      const repos = {
        appRepoDir: path.join(scratch, 'app'),
        mediaRepoDir: path.join(scratch, 'media'),
        passwordFile: path.join(scratch, 'pass'),
        scratchDir: scratch
      };
      const opCtx = { dir: scratch, repoScratchDir: path.join(scratch, 'cache') };

      const fakeFs = {
        realpathSync: (p) => {
          if (p.includes('app')) throw new Error('realpath error');
          return p;
        }
      };

      const protectedPaths = buildProtectedPaths(repos, opCtx, fakeFs);
      expect(protectedPaths.repositories).toContain(path.resolve(repos.appRepoDir));
      expect(protectedPaths.scratch).toContain(path.resolve(repos.scratchDir));
      expect(buildProtectedPaths({ ...repos, appRepoDir: null }, opCtx, fakeFs).repositories[0]).toBe('');
    });
  });

  describe('capture preflight and validation', () => {
    test('rejects missing or incomplete repository configuration', async () => {
      const service = createBackupRecoveryService();
      await expect(service.capture({ repos: null })).rejects.toThrow('Repository configuration is required');
      await expect(service.capture({ repos: { binaryPath: 'restic' } })).rejects.toThrow("field 'appRepoDir' is required");
    });

    test('rejects missing source paths', async () => {
      const scratch = makeTempDir('scratch-');
      const service = createBackupRecoveryService();
      const repos = setupValidRepos(scratch);

      await expect(service.capture({ repos, paths: null })).rejects.toThrow('Source paths N, R, T, A are required');
      await expect(service.capture({ repos, paths: { N: '/N', R: '/R', T: '/T' } })).rejects.toThrow("Source root 'A' is required");
    });

    test('rejects overlapping source/repo/scratch paths', async () => {
      const scratch = makeTempDir('scratch-');
      const service = createBackupRecoveryService();
      const repos = setupValidRepos(scratch);

      await expect(service.capture({
        session: { unitFake: true },
        repos,
        paths: { N: scratch, R: makeTempDir('R-'), T: makeTempDir('T-'), A: makeTempDir('A-') }
      })).rejects.toThrow('overlaps with');
    });

    test('rejects engine repositories missing inspectSnapshot or readAppManifest', async () => {
      const scratch = makeTempDir('scratch-');
      const fakeCreateRestic = () => ({
        initialize: async () => {},
        backup: async () => ({ nativeId: 'a'.repeat(64) }),
        verify: async () => {},
        inspectSnapshot: async () => ({})
      });

      const service = createBackupRecoveryService({ createResticRepository: fakeCreateRestic });
      const repos = setupValidRepos(scratch);

      await expect(service.capture({
        session: { unitFake: true },
        repos,
        paths: { N: makeTempDir('N-'), R: makeTempDir('R-'), T: makeTempDir('T-'), A: makeTempDir('A-') }
      })).rejects.toThrow('missing required inspectSnapshot or readAppManifest methods');
    });
  });

  describe('capture execution, quotas, and verification', () => {
    test('enforces maxEntries quota on capture inventory', async () => {
      const scratch = makeTempDir('scratch-');
      const repos = setupValidRepos(scratch);
      const [nDir, rDir, tDir, aDir] = [makeTempDir('N-'), makeTempDir('R-'), makeTempDir('T-'), makeTempDir('A-')];

      const fakeRepo = () => ({
        initialize: async () => {},
        verify: async () => {},
        backup: async () => ({ nativeId: 'a'.repeat(64) }),
        inspectSnapshot: async () => ({ fileCount: 0, totalBytes: 0, tags: [] }),
        readAppManifest: async () => Buffer.from('{}')
      });

      const fakeCut = async (opts, fn) => fn({
        sourcePaths: { N: nDir, R: rDir, T: tDir, A: aDir },
        cutoff: 1700000000000
      });

      const fakeStage = async () => ({
        registry: {},
        manifestSha256: '1'.repeat(64),
        authorityManifestSha256: '2'.repeat(64),
        inventory: Array.from({ length: 20 }, (_, i) => ({
          relativePath: `file-${i}.txt`, repo: 'app', category: 'notes', size: 10, sha256: '3'.repeat(64), mtime: '2026-10-16T12:00:00.000Z'
        }))
      });

      const service = createBackupRecoveryService({
        createResticRepository: fakeRepo,
        withCoherentSourceCut: fakeCut,
        stageApplicationRecoveryDataset: fakeStage
      });

      await expect(service.capture({
        session: { unitFake: true },
        repos,
        paths: { N: nDir, R: rDir, T: tDir, A: aDir },
        limits: { maxEntries: 10 }
      })).rejects.toThrow('Capture entry count 20 exceeds quota 10');
    });

    test('enforces maxTotalBytes quota on capture inventory', async () => {
      const scratch = makeTempDir('scratch-');
      const repos = setupValidRepos(scratch);
      const [nDir, rDir, tDir, aDir] = [makeTempDir('N-'), makeTempDir('R-'), makeTempDir('T-'), makeTempDir('A-')];

      const fakeRepo = () => ({
        initialize: async () => {},
        verify: async () => {},
        backup: async () => ({ nativeId: 'a'.repeat(64) }),
        inspectSnapshot: async () => ({ fileCount: 0, totalBytes: 0, tags: [] }),
        readAppManifest: async () => Buffer.from('{}')
      });

      const fakeCut = async (opts, fn) => fn({
        sourcePaths: { N: nDir, R: rDir, T: tDir, A: aDir },
        cutoff: 1700000000000
      });

      const fakeStage = async () => ({
        registry: {},
        manifestSha256: '1'.repeat(64),
        authorityManifestSha256: '2'.repeat(64),
        inventory: [{ relativePath: 'big.bin', repo: 'app', category: 'notes', size: 5000, sha256: '3'.repeat(64), mtime: '2026-10-16T12:00:00.000Z' }]
      });

      const service = createBackupRecoveryService({
        createResticRepository: fakeRepo,
        withCoherentSourceCut: fakeCut,
        stageApplicationRecoveryDataset: fakeStage
      });

      await expect(service.capture({
        session: { unitFake: true },
        repos,
        paths: { N: nDir, R: rDir, T: tDir, A: aDir },
        limits: { maxTotalBytes: 1000 }
      })).rejects.toThrow('Capture total bytes 5000 exceeds quota 1000');
    });

    test('executes capture, distinguishes fresh vs existing repo, and performs verification', async () => {
      const scratch = makeTempDir('scratch-');
      const repos = setupValidRepos(scratch);
      const [nDir, rDir, tDir, aDir] = [makeTempDir('N-'), makeTempDir('R-'), makeTempDir('T-'), makeTempDir('A-')];

      fs.writeFileSync(path.join(repos.appRepoDir, 'config'), 'existing-config');

      let appInited = false;
      let appVerified = false;
      let mediaInited = false;
      let capturedTag = null;

      const manifestContent = Buffer.from('{"manifest":true}');
      const manifestSha256 = crypto.createHash('sha256').update(manifestContent).digest('hex');

      const fakeRepo = (isApp) => ({
        initialize: async () => { if (isApp) appInited = true; else mediaInited = true; },
        verify: async () => { if (isApp) appVerified = true; },
        backup: async ({ tag }) => {
          capturedTag = tag;
          return { nativeId: isApp ? 'a'.repeat(64) : 'b'.repeat(64) };
        },
        inspectSnapshot: async () => ({
          nativeId: isApp ? 'a'.repeat(64) : 'b'.repeat(64),
          tags: [capturedTag],
          nodes: isApp ? [
            { relativePath: 'backup-manifest.json', type: 'file', size: manifestContent.length, inode: '2' },
            { relativePath: 'sensor-authority', type: 'dir', inode: '3' },
            { relativePath: 'sensor-authority/manifest.json', type: 'file', size: 10, inode: '4' },
            { relativePath: 'keeper-continuity', type: 'dir', inode: '5' },
            { relativePath: 'keeper-continuity/events.json', type: 'file', size: 10, inode: '6' },
            { relativePath: 'notes', type: 'dir', inode: '7' },
            { relativePath: 'notes/test.txt', type: 'file', size: 4, inode: '8' }
          ] : [],
          fileCount: isApp ? 4 : 0,
          totalBytes: isApp ? (manifestContent.length + 24) : 0
        }),
        readAppManifest: async () => manifestContent,
        restore: async ({ targetDir }) => {
          if (isApp) {
            fs.writeFileSync(path.join(targetDir, 'backup-manifest.json'), manifestContent);
            const saDir = path.join(targetDir, 'sensor-authority');
            fs.mkdirSync(saDir, { recursive: true, mode: 0o700 });
            fs.writeFileSync(path.join(saDir, 'manifest.json'), Buffer.alloc(10, 0x32));
            const kcDir = path.join(targetDir, 'keeper-continuity');
            fs.mkdirSync(kcDir, { recursive: true, mode: 0o700 });
            fs.writeFileSync(path.join(kcDir, 'events.json'), Buffer.alloc(10, 0x33));
            const notesDir = path.join(targetDir, 'notes');
            fs.mkdirSync(notesDir, { recursive: true, mode: 0o700 });
            fs.writeFileSync(path.join(notesDir, 'test.txt'), 'data');
          }
        }
      });

      const fakeCut = async (opts, fn) => fn({
        sourcePaths: { N: nDir, R: rDir, T: tDir, A: aDir },
        cutoff: 1700000000000
      });

      const validInventory = makeValidInventory();
      validInventory[0].sha256 = manifestSha256;
      validInventory[0].size = manifestContent.length;

      const fakeStage = async () => ({
        registry: {},
        manifestSha256,
        authorityManifestSha256: validInventory[1].sha256,
        inventory: validInventory
      });

      const progressPhases = [];
      const service = createBackupRecoveryService({
        createResticRepository: ({ repositoryDir }) => fakeRepo(repositoryDir === repos.appRepoDir),
        withCoherentSourceCut: fakeCut,
        stageApplicationRecoveryDataset: fakeStage
      });

      const point = await service.capture({
        session: { unitFake: true },
        repos,
        paths: { N: nDir, R: rDir, T: tDir, A: aDir },
        onProgress: (p) => progressPhases.push(p.phase)
      });

      expect(appInited).toBe(false);
      expect(appVerified).toBe(true);
      expect(mediaInited).toBe(true);
      expect(point.nativeIds.app).toBe('a'.repeat(64));
      expect(point.nativeIds.media).toBe('b'.repeat(64));
      expect(point.manifestSha256).toBe(manifestSha256);
      expect(point.compatibility.strategy).toBe('B');
      expect(point.compatibility.appDataFormatVersion).toBe(2);
      expect(capturedTag).toBe(`gaia-b-${point.pointId}-1700000000000`);
      expect(progressPhases).toContain('source-cut-acquired');
      expect(progressPhases).toContain('capture-complete');
    });

    test('rejects non-64-hex nativeId returned from backup', async () => {
      const scratch = makeTempDir('scratch-');
      const repos = setupValidRepos(scratch);
      const [nDir, rDir, tDir, aDir] = [makeTempDir('N-'), makeTempDir('R-'), makeTempDir('T-'), makeTempDir('A-')];

      const fakeRepo = () => ({
        initialize: async () => {},
        verify: async () => {},
        backup: async () => ({ nativeId: 'invalid-id' }),
        inspectSnapshot: async () => ({ fileCount: 0, totalBytes: 0, tags: [] }),
        readAppManifest: async () => Buffer.from('{}')
      });

      const fakeCut = async (opts, fn) => fn({
        sourcePaths: { N: nDir, R: rDir, T: tDir, A: aDir },
        cutoff: 1700000000000
      });

      const validInventory = makeValidInventory();
      const fakeStage = async () => ({
        registry: {},
        manifestSha256: validInventory[0].sha256,
        authorityManifestSha256: validInventory[1].sha256,
        inventory: validInventory
      });

      const service = createBackupRecoveryService({
        createResticRepository: fakeRepo,
        withCoherentSourceCut: fakeCut,
        stageApplicationRecoveryDataset: fakeStage
      });

      await expect(service.capture({
        session: { unitFake: true },
        repos,
        paths: { N: nDir, R: rDir, T: tDir, A: aDir }
      })).rejects.toThrow('Snapshot native ID must be 64 lowercase hex');
    });

    test('rejects snapshot tag mismatch or manifest hash mismatch during capture', async () => {
      const scratch = makeTempDir('scratch-');
      const repos = setupValidRepos(scratch);
      const [nDir, rDir, tDir, aDir] = [makeTempDir('N-'), makeTempDir('R-'), makeTempDir('T-'), makeTempDir('A-')];

      const fakeRepoTagMismatch = () => ({
        initialize: async () => {},
        verify: async () => {},
        backup: async () => ({ nativeId: 'a'.repeat(64) }),
        inspectSnapshot: async () => ({
          nativeId: 'a'.repeat(64),
          tags: ['gaia-b-wrong-tag-12345'],
          nodes: []
        }),
        readAppManifest: async () => Buffer.from('{}')
      });

      const fakeCut = async (opts, fn) => fn({
        sourcePaths: { N: nDir, R: rDir, T: tDir, A: aDir },
        cutoff: 1700000000000
      });

      const validInventory = makeValidInventory();
      const fakeStage = async () => ({
        registry: {},
        manifestSha256: validInventory[0].sha256,
        authorityManifestSha256: validInventory[1].sha256,
        inventory: validInventory
      });

      const serviceTagMismatch = createBackupRecoveryService({
        createResticRepository: fakeRepoTagMismatch,
        withCoherentSourceCut: fakeCut,
        stageApplicationRecoveryDataset: fakeStage
      });

      await expect(serviceTagMismatch.capture({
        session: { unitFake: true },
        repos,
        paths: { N: nDir, R: rDir, T: tDir, A: aDir }
      })).rejects.toThrow('App snapshot missing expected point tag');

      // Media snapshot tag mismatch during capture
      const fakeRepoMediaTag = ({ repositoryDir }) => {
        const isApp = repositoryDir === repos.appRepoDir;
        let myTag = null;
        return {
          initialize: async () => {},
          verify: async () => {},
          backup: async ({ tag }) => {
            myTag = tag;
            return { nativeId: isApp ? 'a'.repeat(64) : 'b'.repeat(64) };
          },
          inspectSnapshot: async () => ({
            nativeId: isApp ? 'a'.repeat(64) : 'b'.repeat(64),
            tags: isApp ? [myTag] : ['wrong-tag'],
            nodes: []
          }),
          readAppManifest: async () => Buffer.from('{}')
        };
      };

      const serviceMediaTagMismatch = createBackupRecoveryService({
        createResticRepository: fakeRepoMediaTag,
        withCoherentSourceCut: fakeCut,
        stageApplicationRecoveryDataset: fakeStage
      });

      await expect(serviceMediaTagMismatch.capture({
        session: { unitFake: true },
        repos,
        paths: { N: nDir, R: rDir, T: tDir, A: aDir }
      })).rejects.toThrow('Media snapshot missing expected point tag');

      // Manifest hash mismatch during capture
      const fakeRepoManifestMismatch = ({ repositoryDir }) => {
        const isApp = repositoryDir === repos.appRepoDir;
        let myTag = null;
        return {
          initialize: async () => {},
          verify: async () => {},
          backup: async ({ tag }) => {
            myTag = tag;
            return { nativeId: isApp ? 'a'.repeat(64) : 'b'.repeat(64) };
          },
          inspectSnapshot: async () => ({
            nativeId: isApp ? 'a'.repeat(64) : 'b'.repeat(64),
            tags: [myTag],
            nodes: []
          }),
          readAppManifest: async () => Buffer.from('different-manifest-bytes')
        };
      };

      const serviceManifestMismatch = createBackupRecoveryService({
        createResticRepository: fakeRepoManifestMismatch,
        withCoherentSourceCut: fakeCut,
        stageApplicationRecoveryDataset: fakeStage
      });

      await expect(serviceManifestMismatch.capture({
        session: { unitFake: true },
        repos,
        paths: { N: nDir, R: rDir, T: tDir, A: aDir }
      })).rejects.toThrow('Snapshot manifest hash mismatch');
    });
  });

  describe('previewRestore and applyRestore', () => {
    test('previewRestore enforces quotas on planned files and planned bytes', async () => {
      const scratch = makeTempDir('scratch-');
      const repos = setupValidRepos(scratch);
      const dest = makeTempDir('dest-');
      const point = createValidPoint();
      const cutoffEpochMs = new Date(point.sourceCutoff).getTime();
      const expectedTag = `gaia-b-${point.pointId}-${cutoffEpochMs}`;

      const fakeRepo = () => ({
        inspectSnapshot: async () => ({
          fileCount: 100,
          totalBytes: 1000,
          tags: [expectedTag],
          nodes: Array.from({ length: 100 }, (_, i) => ({ relativePath: `file-${i}.txt`, type: 'file', size: 10 }))
        }),
        readAppManifest: async () => Buffer.from('{}'),
        restore: async () => {}
      });

      const service = createBackupRecoveryService({ createResticRepository: fakeRepo });

      await expect(service.previewRestore({
        point, destinationRoot: dest, repos, limits: { maxEntries: 10 }
      })).rejects.toThrow('Planned restore payload file count 200 exceeds entry quota of 10');

      const fakeRepoBytes = () => ({
        inspectSnapshot: async () => ({
          fileCount: 1,
          totalBytes: 50 * 1024 * 1024,
          tags: [expectedTag],
          nodes: [{ relativePath: 'big.bin', type: 'file', size: 50 * 1024 * 1024 }]
        }),
        readAppManifest: async () => Buffer.from('{}'),
        restore: async () => {}
      });

      const serviceBytes = createBackupRecoveryService({ createResticRepository: fakeRepoBytes });

      await expect(serviceBytes.previewRestore({
        point, destinationRoot: dest, repos, limits: { maxTotalBytes: 10 * 1024 * 1024 }
      })).rejects.toThrow('Planned restore payload byte size');
    });

    test('previewRestore checks destination root overlap with forbidden paths', async () => {
      const scratch = makeTempDir('scratch-');
      const repos = setupValidRepos(scratch);
      const point = createValidPoint();

      const service = createBackupRecoveryService();
      const emptyInScratch = path.join(scratch, 'nested-empty');
      fs.mkdirSync(emptyInScratch, { mode: 0o700 });

      await expect(service.previewRestore({
        point, destinationRoot: emptyInScratch, repos
      })).rejects.toThrow('overlaps with');
    });

    test('previewRestore executes successful preview', async () => {
      const scratch = makeTempDir('scratch-');
      const repos = setupValidRepos(scratch);
      const dest = makeTempDir('dest-');
      const point = createValidPoint();

      const cutoffEpochMs = new Date(point.sourceCutoff).getTime();
      const expectedTag = `gaia-b-${point.pointId}-${cutoffEpochMs}`;

      const manifestBytes = Buffer.from('{"manifest":true}');
      const manifestSha256 = crypto.createHash('sha256').update(manifestBytes).digest('hex');
      const pointWithValidHash = createValidPoint({ manifestSha256 });

      const fakeRepo = () => ({
        inspectSnapshot: async () => ({ fileCount: 0, totalBytes: 0, tags: [expectedTag], nodes: [] }),
        readAppManifest: async () => manifestBytes,
        restore: async ({ targetDir }) => {
          fs.writeFileSync(path.join(targetDir, 'backup-manifest.json'), manifestBytes);
        }
      });

      let previewRan = false;
      const fakePreview = async () => {
        previewRan = true;
        return { ok: true, previewStatus: 'valid' };
      };

      const service = createBackupRecoveryService({
        createResticRepository: fakeRepo,
        runPreviewValidation: fakePreview
      });

      const res = await service.previewRestore({
        point: pointWithValidHash,
        destinationRoot: dest,
        repos
      });

      expect(previewRan).toBe(true);
      expect(res.ok).toBe(true);
    });

    test('applyRestore enforces confirmationHash requirement', async () => {
      const service = createBackupRecoveryService();
      const point = createValidPoint();
      const repos = setupValidRepos(makeTempDir('scratch-'));

      await expect(service.applyRestore({
        point, destinationRoot: makeTempDir('dest-'), confirmationHash: null, repos
      })).rejects.toThrow('confirmationHash is required to apply restoration');

      await expect(service.applyRestore({
        point, destinationRoot: makeTempDir('dest-'), confirmationHash: '   ', repos
      })).rejects.toThrow('confirmationHash is required to apply restoration');
    });

    test('applyRestore executes materialization and returns job, jobPath, and paths', async () => {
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

      const fakeJob = {
        id: 'job-1234',
        status: 'applied',
        manualRecovery: {
          point,
          paths: {
            notesDir: path.join(dest, 'notes'),
            profileDir: path.join(dest, 'resident-profile-authority'),
            timelapseDir: path.join(dest, 'timelapse'),
            authorityDir: path.join(dest, 'sensor-authority'),
            installationStateDir: path.join(dest, 'installation-state'),
            historyDbPath: path.join(dest, 'sensor-authority', 'sensor-authority.db')
          }
        }
      };

      const jobFile = path.join(dest, 'restore-job.json');

      let materializeRan = false;
      let materializeArguments;
      const fakeMaterialize = async args => {
        materializeArguments = args;
        materializeRan = true;
        return {
          job: fakeJob,
          jobPath: jobFile,
          paths: fakeJob.manualRecovery.paths
        };
      };

      const service = createBackupRecoveryService({
        createResticRepository: fakeRepo,
        materializeRestoration: fakeMaterialize
      });

      const customJobRoot = makeTempDir('custom-jobs-');
      const result = await service.applyRestore({
        point,
        destinationRoot: dest,
        confirmationHash: 'valid-hash-1234',
        repos,
        jobRoot: customJobRoot,
        jobId: '22222222-2222-4222-8222-222222222222'
      });

      expect(materializeRan).toBe(true);
      expect(result.job).toBe(fakeJob);
      expect(result.jobPath).toBe(jobFile);
      expect(result.paths).toEqual(fakeJob.manualRecovery.paths);
      expect(materializeArguments.jobId).toBe('22222222-2222-4222-8222-222222222222');
      expect(Object.keys(result).sort()).toEqual(['job', 'jobPath', 'paths']);
      for (const jobId of ['not-a-job', true, 123]) {
        await expect(service.applyRestore({ point, destinationRoot: dest, confirmationHash: 'hash', repos, jobId }))
          .rejects.toMatchObject({ code: 'RESTORE_JOB_ID_INVALID' });
      }
    });
  });
});
