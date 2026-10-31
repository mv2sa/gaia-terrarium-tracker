'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { createTimelapseService } = require('../lib/services/timelapse');
const { createTimelapseServiceGroup } = require('../lib/server-wiring/timelapse-service-group');

describe('Timelapse stabilization backend integration', () => {
  let root;
  let timelapseDir;
  let tPaths;
  let baseDeps;
  const arbitraryTerrariumId = 'enclosure-arb-887';

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'timelapse-stabilize-integ-'));
    timelapseDir = path.join(root, 'frames');
    fs.mkdirSync(timelapseDir, { recursive: true });

    tPaths = {
      terrariumId: arbitraryTerrariumId,
      timelapseOutputDir: path.join(root, 'output'),
      observationsDir: path.join(root, 'observations'),
      terrarium: { camera_prefix: 'CamX' }
    };

    // Wiring tests must not depend on the host's fluctuating storage reserve.
    // Real filesystem operations remain intact; capacity is a controlled input.
    const fixtureFs = Object.create(fs);
    fixtureFs.statfsSync = jest.fn(() => ({ blocks: 16 * 1024 ** 2, bsize: 4096, bavail: 12 * 1024 ** 2 }));
    baseDeps = {
      fs: fixtureFs,
      path,
      timelapseDir,
      legacyTimelapseDirs: [],
      skippedTimelapseImageCache: new Map(),
      renderStates: new Map(),
      isWithinPath: (parent, child) => {
        const rel = path.relative(parent, child);
        return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
      },
      observationJsonlPath: (dir, date) => path.join(dir, `${date}-observations.jsonl`),
      getTerrariumPaths: () => tPaths,
      resolveTerrarium: id => ({ id }),
      getTerrariumTimelapseOutputDir: () => path.join(root, 'output'),
      getTerrariumTimelapseVideoPath: (_, fn = 'timelapse.mp4') => path.join(root, 'output', fn),
      getTerrariumTimelapseVideoUrl: (_, fn = 'timelapse.mp4') => `/timelapse/${fn}`,
      loadRegistry: () => ({ terrariums: [{ id: arbitraryTerrariumId, camera_prefix: 'CamX' }] }),
      logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() }
    };
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function createMockFrames(count = 2) {
    const photos = [];
    const year = '2026', month = '06', day = '15';
    const dayDir = path.join(timelapseDir, year, month, day);
    fs.mkdirSync(dayDir, { recursive: true });
    for (let i = 0; i < count; i++) {
      const file = path.join(dayDir, `CamX_${year}${month}${day}120${i}00.jpg`);
      fs.writeFileSync(file, `photo-bytes-${i}`);
      photos.push(file);
    }
    return photos;
  }

  describe('createTimelapseServiceGroup wiring', () => {
    test('uses default named require runner when createTimelapseStabilizationRunner is omitted in deps', async () => {
      createMockFrames(2);
      const group = createTimelapseServiceGroup({
        ...baseDeps,
        spawn: jest.fn(),
        rootDir: root
      });
      expect(group.prepareRenderFrames).toBeDefined();
    });

    test('constructs runner and stages frames when createTimelapseStabilizationRunner is injected via DI', async () => {
      createMockFrames(2);
      const stabilizeStagedFrames = jest.fn(async staged => ({
        encodingPhotos: staged.photos.map(p => p.replace('.jpg', '-aligned.jpg')),
        stabilization: { status: 'aligned', alignedFrames: 2, retainedArea: 0.95 },
        verifyEncodingPhotos: jest.fn(async () => {})
      }));

      const createRunner = jest.fn(() => ({
        stabilizeStagedFrames
      }));

      const group = createTimelapseServiceGroup({
        ...baseDeps,
        spawn: jest.fn(),
        rootDir: root,
        createTimelapseStabilizationRunner: createRunner
      });

      expect(createRunner).toHaveBeenCalledWith(expect.objectContaining({
        fs: baseDeps.fs,
        path: baseDeps.path,
        rootDir: root
      }));

      const prepared = await group.prepareRenderFrames(tPaths, {
        stabilize: true,
        darkEnabled: false,
        blurEnabled: false,
        fogEnabled: false
      });

      expect(stabilizeStagedFrames).toHaveBeenCalled();
      expect(prepared.stabilization).toEqual({ status: 'aligned', alignedFrames: 2, retainedArea: 0.95 });
      expect(prepared.encodingPhotos[0]).toContain('-aligned.jpg');

      await prepared.cleanup();
    });

    test('still rejects staging when the injected capacity is below the reserve', async () => {
      createMockFrames(2);
      baseDeps.fs.statfsSync.mockReturnValue({ blocks: 16 * 1024 ** 2, bsize: 4096, bavail: 0 });
      const group = createTimelapseServiceGroup({ ...baseDeps, spawn: jest.fn(), rootDir: root });
      await expect(group.prepareRenderFrames(tPaths, {
        stabilize: false, darkEnabled: false, blurEnabled: false, fogEnabled: false
      })).rejects.toMatchObject({ code: 'TIMELAPSE_STAGING_SPACE' });
    });

    test('uses existing stabilizeStagedFrames when passed directly in deps', () => {
      const customStabilize = jest.fn();
      const customRunner = jest.fn();
      const customLogger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };

      const group = createTimelapseServiceGroup({
        ...baseDeps,
        spawn: jest.fn(),
        rootDir: root,
        stabilizeStagedFrames: customStabilize,
        createTimelapseStabilizationRunner: customRunner,
        logger: customLogger
      });

      expect(customRunner).not.toHaveBeenCalled();
      expect(group.prepareRenderFrames).toBeDefined();
    });

    test('falls back to default console logger when deps.logger is omitted', () => {
      const depsNoLogger = { ...baseDeps };
      delete depsNoLogger.logger;

      const group = createTimelapseServiceGroup({
        ...depsNoLogger,
        spawn: jest.fn(),
        rootDir: root,
        createTimelapseStabilizationRunner: () => ({
          stabilizeStagedFrames: jest.fn()
        })
      });
      expect(group.prepareRenderFrames).toBeDefined();
    });

    test('configures media quality cache with mediaQualityCacheDir, env, os.tmpdir, and constants fallback', () => {
      const Database = require('better-sqlite3');

      // 1. mediaQualityCacheDir configured
      const cacheDir1 = path.join(root, 'explicit-cache-dir');
      fs.mkdirSync(cacheDir1, { recursive: true, mode: 0o700 });
      const g1 = createTimelapseServiceGroup({
        ...baseDeps,
        spawn: jest.fn(),
        rootDir: root,
        Database,
        mediaQualityCacheDir: cacheDir1,
        constants: { TIMELAPSE_MAX_STAGING_BYTES: 1024 * 1024 }
      });
      expect(g1.mediaQualityCache).toBeDefined();
      g1.mediaQualityCache.close();

      // 2. env.MEDIA_QUALITY_CACHE_DIR configured
      const cacheDir2 = path.join(root, 'env-cache-dir');
      fs.mkdirSync(cacheDir2, { recursive: true, mode: 0o700 });
      const g2 = createTimelapseServiceGroup({
        ...baseDeps,
        spawn: jest.fn(),
        rootDir: root,
        Database,
        env: { MEDIA_QUALITY_CACHE_DIR: cacheDir2 }
      });
      expect(g2.mediaQualityCache).toBeDefined();
      g2.mediaQualityCache.close();

      // 3. deps.os.tmpdir configured
      const customTmp = path.join(root, 'custom-tmp');
      fs.mkdirSync(customTmp, { recursive: true, mode: 0o700 });
      const g3 = createTimelapseServiceGroup({
        ...baseDeps,
        spawn: jest.fn(),
        rootDir: root,
        Database,
        os: { tmpdir: () => customTmp },
        mediaQualityCacheDbPath: path.join(customTmp, 'explicit.sqlite3')
      });
      expect(g3.mediaQualityCache).toBeDefined();
      g3.mediaQualityCache.close();

      // 4. Default tmpdir fallback and runner returning empty object
      const g4 = createTimelapseServiceGroup({
        ...baseDeps,
        spawn: jest.fn(),
        rootDir: root,
        Database,
        createTimelapseStabilizationRunner: () => ({})
      });
      expect(g4.mediaQualityCache).toBeDefined();
      g4.mediaQualityCache.close();
    });
  });

  describe('prepareRenderFrames service flow', () => {
    test('bypasses runner and returns status: off when options.stabilize is false', async () => {
      const rawPhotos = createMockFrames(2);
      const stagedPhotos = rawPhotos.map((_, i) => path.join(root, `stage-${i}.jpg`));
      const stagedCleanup = jest.fn();
      const stageFrames = jest.fn(async () => ({ photos: stagedPhotos, cleanup: stagedCleanup }));
      const stabilizeStagedFrames = jest.fn();

      const service = createTimelapseService({
        ...baseDeps,
        scanFrameQuality: jest.fn(),
        stageFrames,
        stabilizeStagedFrames
      });

      const res = await service.prepareRenderFrames(tPaths, {
        stabilize: false,
        darkEnabled: false,
        blurEnabled: false,
        fogEnabled: false
      });

      expect(res.stabilization).toEqual({ status: 'off', alignedFrames: 0, retainedArea: 1 });
      expect(res.encodingPhotos).toEqual(stagedPhotos);
      expect(stabilizeStagedFrames).not.toHaveBeenCalled();

      await res.cleanup();
      expect(stagedCleanup).toHaveBeenCalledTimes(1);
    });

    test('render preparation opts into archive availability; direct selection keeps it off and never fails on null metadata', async () => {
      createMockFrames(2);
      const stagedCleanup = jest.fn();
      const service = createTimelapseService({
        ...baseDeps,
        scanFrameQuality: jest.fn(),
        stageFrames: jest.fn(async () => ({ photos: ['/stage/0.jpg', '/stage/1.jpg'], cleanup: stagedCleanup }))
      });
      const range = { startDate: '2026-06-15', endDate: '2026-06-15' };
      const flags = { darkEnabled: false, blurEnabled: false, fogEnabled: false, range };

      const direct = await service.selectRenderFrames(tPaths, flags);
      expect(direct.photos).toHaveLength(2);
      expect(direct.coverage).toMatchObject({ available: null, excludedRange: null, availabilityReason: 'unavailable' });

      for (const stabilize of [false, true]) {
        const prepared = await service.prepareRenderFrames(tPaths, { ...flags, stabilize });
        expect(prepared.photos).toHaveLength(2);
        expect(prepared.coverage).toMatchObject({
          available: { count: 2 }, excludedRange: 0, availabilityReason: null, encodedFrameCount: null
        });
        await prepared.cleanup();
      }
    });

    test('falls back to worker_unavailable when stabilizeStagedFrames is not injected', async () => {
      const rawPhotos = createMockFrames(2);
      const stagedPhotos = rawPhotos.map((_, i) => path.join(root, `stage-${i}.jpg`));
      const stageFrames = jest.fn(async () => ({ photos: stagedPhotos, cleanup: jest.fn() }));

      const service = createTimelapseService({
        ...baseDeps,
        scanFrameQuality: jest.fn(),
        stageFrames
      });

      const res = await service.prepareRenderFrames(tPaths, {
        stabilize: true,
        darkEnabled: false,
        blurEnabled: false,
        fogEnabled: false
      });

      expect(res.stabilization).toEqual({
        status: 'bypassed',
        reason: 'worker_unavailable',
        alignedFrames: 0,
        retainedArea: 1
      });
      expect(res.encodingPhotos).toEqual(stagedPhotos);
    });

    test('forwards bounded progress updates to options.onProgress', async () => {
      createMockFrames(2);
      let capturedOnProgress;
      const stabilizeStagedFrames = jest.fn(async (staged, opts) => {
        capturedOnProgress = opts.onProgress;
        opts.onProgress({ pct: 15 });
        opts.onProgress(25);
        opts.onProgress({ pct: 90 });
        opts.onProgress({});
        return {
          encodingPhotos: staged.photos,
          stabilization: { status: 'aligned', alignedFrames: 2, retainedArea: 0.98 }
        };
      });

      const service = createTimelapseService({
        ...baseDeps,
        scanFrameQuality: jest.fn(),
        stageFrames: async () => ({ photos: ['/s1.jpg', '/s2.jpg'], cleanup: jest.fn() }),
        stabilizeStagedFrames
      });

      const onProgress = jest.fn();
      await service.prepareRenderFrames(tPaths, {
        stabilize: true,
        onProgress,
        darkEnabled: false,
        blurEnabled: false,
        fogEnabled: false
      });

      expect(typeof capturedOnProgress).toBe('function');
      const stabilizingCalls = onProgress.mock.calls.filter(([arg]) => arg.phase === 'stabilizing');
      expect(stabilizingCalls.length).toBe(4);

      for (const [callArg] of stabilizingCalls) {
        expect(callArg.phase).toBe('stabilizing');
        expect(callArg.action).toBe('Stabilizing camera frames…');
        expect(callArg.pct).toBeGreaterThanOrEqual(5);
        expect(callArg.pct).toBeLessThanOrEqual(35);
      }
    });

    test('unknown error from runner cleans up staged lease and rethrows without unverified fallback', async () => {
      createMockFrames(2);
      const stagedPhotos = ['/staged/1.jpg', '/staged/2.jpg'];
      const stagedCleanup = jest.fn();
      const stageFrames = jest.fn(async () => ({ photos: stagedPhotos, cleanup: stagedCleanup }));
      const workerError = new Error('Worker process exited with code 1');
      const stabilizeStagedFrames = jest.fn(async () => {
        throw workerError;
      });

      const service = createTimelapseService({
        ...baseDeps,
        scanFrameQuality: jest.fn(),
        stageFrames,
        stabilizeStagedFrames
      });

      await expect(service.prepareRenderFrames(tPaths, {
        stabilize: true,
        darkEnabled: false,
        blurEnabled: false,
        fogEnabled: false
      })).rejects.toThrow(workerError);

      expect(stagedCleanup).toHaveBeenCalledTimes(1);
    });

    test('late abort or runner error with failing staging cleanup attaches err.cleanup and retains space code', async () => {
      createMockFrames(2);
      const stagingSpaceError = Object.assign(new Error('no space during staging cleanup'), { code: 'TIMELAPSE_STAGING_SPACE' });
      const stagedCleanup = jest.fn(async () => {
        throw stagingSpaceError;
      });
      const stageFrames = jest.fn(async () => ({ photos: ['/staged/1.jpg'], cleanup: stagedCleanup }));
      const runnerError = new Error('worker failed before cleanup');
      const stabilizeStagedFrames = jest.fn(async () => {
        throw runnerError;
      });

      const service = createTimelapseService({
        ...baseDeps,
        scanFrameQuality: jest.fn(),
        stageFrames,
        stabilizeStagedFrames
      });

      let thrownErr;
      try {
        await service.prepareRenderFrames(tPaths, {
          stabilize: true,
          darkEnabled: false,
          blurEnabled: false,
          fogEnabled: false
        });
      } catch (err) {
        thrownErr = err;
      }

      expect(thrownErr).toBe(runnerError);
      expect(thrownErr.cleanup).toBe(stagedCleanup);
      expect(thrownErr.code).toBe('TIMELAPSE_STAGING_SPACE');
      expect(stagedCleanup).toHaveBeenCalledTimes(1);
    });

    test('rethrows cancellation instead of swallowing abort', async () => {
      createMockFrames(2);
      const abortController = new AbortController();
      abortController.abort();

      const service = createTimelapseService({
        ...baseDeps,
        scanFrameQuality: jest.fn(),
        stageFrames: async () => ({ photos: ['/s1.jpg'], cleanup: jest.fn() }),
        stabilizeStagedFrames: async () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          throw err;
        }
      });

      await expect(service.prepareRenderFrames(tPaths, {
        stabilize: true,
        signal: abortController.signal,
        darkEnabled: false,
        blurEnabled: false,
        fogEnabled: false
      })).rejects.toThrow();
    });

    test('rethrows staging space / isolation errors instead of bypassing', async () => {
      createMockFrames(2);
      const spaceError = Object.assign(new Error('no space'), { code: 'TIMELAPSE_STAGING_SPACE' });
      const service = createTimelapseService({
        ...baseDeps,
        scanFrameQuality: jest.fn(),
        stageFrames: async () => ({ photos: ['/s1.jpg'], cleanup: jest.fn() }),
        stabilizeStagedFrames: async () => {
          throw spaceError;
        }
      });

      await expect(service.prepareRenderFrames(tPaths, {
        stabilize: true,
        darkEnabled: false,
        blurEnabled: false,
        fogEnabled: false
      })).rejects.toMatchObject({ code: 'TIMELAPSE_STAGING_SPACE' });
    });

    test('cleanup calls both runner cleanup and staged lease cleanup', async () => {
      createMockFrames(2);
      const stagedCleanup = jest.fn();
      const runnerCleanup = jest.fn();

      const service = createTimelapseService({
        ...baseDeps,
        scanFrameQuality: jest.fn(),
        stageFrames: async () => ({ photos: ['/s1.jpg'], cleanup: stagedCleanup }),
        stabilizeStagedFrames: async () => ({
          encodingPhotos: ['/s1.jpg'],
          stabilization: { status: 'aligned', alignedFrames: 1, retainedArea: 1 },
          cleanup: runnerCleanup
        })
      });

      const res = await service.prepareRenderFrames(tPaths, {
        stabilize: true,
        darkEnabled: false,
        blurEnabled: false,
        fogEnabled: false
      });

      await res.cleanup();
      expect(runnerCleanup).toHaveBeenCalledTimes(1);
      expect(stagedCleanup).toHaveBeenCalledTimes(1);
    });

    test('rethrows TIMELAPSE_CANCELLED, TIMELAPSE_STAGING_ISOLATION, and TIMELAPSE_STAGING_LIMIT', async () => {
      createMockFrames(2);
      for (const code of ['TIMELAPSE_CANCELLED', 'TIMELAPSE_STAGING_ISOLATION', 'TIMELAPSE_STAGING_LIMIT']) {
        const error = Object.assign(new Error(code), { code });
        const service = createTimelapseService({
          ...baseDeps,
          scanFrameQuality: jest.fn(),
          stageFrames: async () => ({ photos: ['/s1.jpg'], cleanup: jest.fn() }),
          stabilizeStagedFrames: async () => {
            throw error;
          }
        });

        await expect(service.prepareRenderFrames(tPaths, {
          stabilize: true,
          darkEnabled: false,
          blurEnabled: false,
          fogEnabled: false
        })).rejects.toMatchObject({ code });
      }
    });

    test('rethrows when signal is marked aborted without AbortError name', async () => {
      createMockFrames(2);
      const controller = new AbortController();

      const service = createTimelapseService({
        ...baseDeps,
        scanFrameQuality: jest.fn(),
        stageFrames: async () => ({ photos: ['/s1.jpg'], cleanup: jest.fn() }),
        stabilizeStagedFrames: async () => {
          controller.abort();
          throw new Error('generic error while aborted');
        }
      });

      await expect(service.prepareRenderFrames(tPaths, {
        stabilize: true,
        signal: controller.signal,
        darkEnabled: false,
        blurEnabled: false,
        fogEnabled: false
      })).rejects.toThrow('generic error while aborted');
    });

    test('getRenderState initializes default stabilize: true and returns cached state on second call', () => {
      const service = createTimelapseService({
        ...baseDeps,
        scanFrameQuality: jest.fn(),
        stageFrames: jest.fn()
      });

      const state1 = service.getRenderState('custom-enclosure-id');
      expect(state1.stabilize).toBe(true);
      expect(state1.stabilization).toBeNull();
      expect(state1.status).toBe('idle');

      const state2 = service.getRenderState('custom-enclosure-id');
      expect(state2).toBe(state1);
    });

    test('prepareRenderFrames accepts omitted options parameter and falls back to staged.photos when encodingPhotos is omitted (Test 643)', async () => {
      createMockFrames(2);
      const stagedPhotos = ['/s1.jpg', '/s2.jpg'];
      const service = createTimelapseService({
        ...baseDeps,
        scanFrameQuality: jest.fn(),
        stageFrames: async () => ({ photos: stagedPhotos }),
        stabilizeStagedFrames: async () => ({
          stabilization: { status: 'aligned', alignedFrames: 0, retainedArea: 1 }
        })
      });

      const res = await service.prepareRenderFrames(tPaths);
      expect(res.encodingPhotos).toEqual(stagedPhotos);
      expect(res.stabilization).toEqual({ status: 'bypassed', reason: 'worker_failed', alignedFrames: 0, retainedArea: 1 });
    });

    test('cleanup handles cases where runner cleanup or staged cleanup is undefined', async () => {
      createMockFrames(2);
      const service = createTimelapseService({
        ...baseDeps,
        scanFrameQuality: jest.fn(),
        stageFrames: async () => ({ photos: ['/s1.jpg'] }),
        stabilizeStagedFrames: async () => ({
          encodingPhotos: ['/s1.jpg'],
          stabilization: { status: 'aligned', alignedFrames: 1, retainedArea: 1 }
        })
      });

      const res = await service.prepareRenderFrames(tPaths, {
        stabilize: true,
        darkEnabled: false,
        blurEnabled: false,
        fogEnabled: false
      });

      await expect(res.cleanup()).resolves.toBeUndefined();
    });
  });
});
