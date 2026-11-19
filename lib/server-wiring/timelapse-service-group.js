'use strict';
const { createTimelapseService } = require('../services/timelapse');
const { createTimelapseQualityRunner } = require('../timelapse-quality-runner');
const { createTimelapseFrameStaging } = require('../timelapse-frame-staging');
const { createMediaQualityCache } = require('../media-quality-cache');
const { createTimelapseStabilizationRunner: defaultCreateTimelapseStabilizationRunner } = require('../timelapse-stabilization-runner');
const os = require('os');
const { mediaQualityCacheLocation } = require('../media-quality-cache-location');

// Native installations get a stable private sibling of NOTES_DIR; container deployments may
// retain the image's legacy scratch default or explicitly mount MEDIA_QUALITY_CACHE_DIR.
function createTimelapseServiceGroup(deps) {
  let mediaQualityCache = deps.mediaQualityCache;
  if (!mediaQualityCache && deps.Database) {
    let instance;
    const getCache = () => {
      if (!instance) {
        const location = mediaQualityCacheLocation({ fs: deps.fs, path: deps.path, os: deps.os || os, notesDir: deps.notesDir,
          env: { ...deps.env, ...(deps.mediaQualityCacheDir ? { MEDIA_QUALITY_CACHE_DIR: deps.mediaQualityCacheDir } : {}) },
          protectedRoots: deps.mediaQualityCacheForbiddenRoots || [], dbPath: deps.mediaQualityCacheDbPath });
        instance = createMediaQualityCache({ fs: deps.fs, path: deps.path,
          dbPath: location.dbPath,
          DatabaseConstructor: deps.Database });
      }
      return instance;
    };
    mediaQualityCache = {
      get: (...args) => getCache().get(...args),
      getBatch: (...args) => getCache().getBatch(...args),
      putBatch: (...args) => getCache().putBatch(...args),
      clear: (...args) => getCache().clear(...args),
      close() { instance?.close(); instance = undefined; }
    };
    deps.runtimeLifecycle?.registerResource?.('timelapse-quality-cache', mediaQualityCache.close);
  }

  const { scanFrameQuality, clearFrameQualityCache } = createTimelapseQualityRunner({
    spawn: deps.spawn,
    rootDir: deps.rootDir,
    runtimeLifecycle: deps.runtimeLifecycle,
    mediaQualityCache
  });
  const { stageFrames, createScratchDirectory, probeRenderStorage, checkOutputStorage, checkSelectedScratchBytes } = createTimelapseFrameStaging({
    fs: deps.fs, path: deps.path, stagingRoot: os.tmpdir(), forbiddenRoots: deps.stagingForbiddenRoots,
    maxStagingBytes: deps.maxStagingBytes || deps.constants?.TIMELAPSE_MAX_STAGING_BYTES || (4 * 1024 * 1024 * 1024)
  });

  const runnerFactory = deps.createTimelapseStabilizationRunner || defaultCreateTimelapseStabilizationRunner;
  let stabilizeStagedFrames = deps.stabilizeStagedFrames;
  if (!stabilizeStagedFrames && typeof runnerFactory === 'function') {
    const stabilizationRunner = runnerFactory({
      fs: deps.fs,
      path: deps.path,
      spawn: deps.spawn,
      rootDir: deps.rootDir,
      runtimeLifecycle: deps.runtimeLifecycle,
      logger: deps.logger || console
    });
    stabilizeStagedFrames = stabilizationRunner?.stabilizeStagedFrames;
  }

  return {
    ...createTimelapseService({
      ...deps,
      scanFrameQuality,
      stageFrames,
      probeRenderStorage,
      checkSelectedScratchBytes,
      stabilizeStagedFrames,
      logger: deps.logger || console
    }),
    createScratchDirectory,
    checkOutputStorage,
    clearFrameQualityCache,
    mediaQualityCache
  };
}

module.exports = { createTimelapseServiceGroup };
