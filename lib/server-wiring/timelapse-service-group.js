'use strict';
const { createTimelapseService } = require('../services/timelapse');
const { createTimelapseQualityRunner } = require('../timelapse-quality-runner');
const { createTimelapseFrameStaging } = require('../timelapse-frame-staging');
const { createMediaQualityCache } = require('../media-quality-cache');
const { createTimelapseStabilizationRunner: defaultCreateTimelapseStabilizationRunner } = require('../timelapse-stabilization-runner');
const os = require('os');

// The media quality cache is a disposable, isolated media sidecar (PR #701). It is container-local
// scratch like the timelapse staging root and the overview/timeline thumbnail cache, so it defaults
// under TMPDIR rather than inside a keeper data root. An operator can point
// MEDIA_QUALITY_CACHE_DIR at a dedicated persistent mount; the directory must stay separate from
// NOTES_DIR, every authority store, and the public timelapse output.
function mediaQualityCacheRoot(deps) {
  const configured = deps.mediaQualityCacheDir || deps.env?.MEDIA_QUALITY_CACHE_DIR;
  if (configured) return configured;
  return deps.path.join(deps.os?.tmpdir?.() || os.tmpdir(), 'gaia-media-quality-cache');
}

function createTimelapseServiceGroup(deps) {
  let mediaQualityCache = deps.mediaQualityCache;
  if (!mediaQualityCache && deps.Database) {
    const dbPath = deps.mediaQualityCacheDbPath ||
      deps.path.join(mediaQualityCacheRoot(deps), 'media-quality.sqlite3');
    mediaQualityCache = createMediaQualityCache({
      fs: deps.fs,
      path: deps.path,
      dbPath,
      DatabaseConstructor: deps.Database
    });
  }

  const { scanFrameQuality } = createTimelapseQualityRunner({
    spawn: deps.spawn,
    rootDir: deps.rootDir,
    runtimeLifecycle: deps.runtimeLifecycle,
    mediaQualityCache
  });
  const { stageFrames, createScratchDirectory, probeRenderStorage, checkOutputStorage } = createTimelapseFrameStaging({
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
      stabilizeStagedFrames,
      logger: deps.logger || console
    }),
    createScratchDirectory,
    checkOutputStorage,
    mediaQualityCache
  };
}

module.exports = { createTimelapseServiceGroup };
