'use strict';

const { createBaselineRouter } = require('../../routes/baseline');
const { createTimelapseRouter } = require('../../routes/timelapse');
const { createImagesRouter } = require('../../routes/images');
const { createEnvironmentEventsRouter } = require('../../routes/environment-events');
const { cameraOwnersFromRegistry, cameraFrameOwnershipValidation } = require('../camera-filename');

function createImagesRouterMount(deps) {
  return createImagesRouter({ ...deps.routeRuntime, fs: deps.core.fs, path: deps.core.path,
    timelapseDir: deps.paths.TIMELAPSE_DIR, safeUploadedFilename: deps.uploads.safeUploadedFilename,
    pathInsideDir: deps.helpers.pathInsideDir, loadRegistry: deps.registry.loadRegistry,
    cameraOwnersFromRegistry, cameraFrameOwnershipValidation
  });
}

function mountMediaCareRoutes(deps, registerApp) {
  registerApp(app => app.use(createEnvironmentEventsRouter({
    ...deps.routeRuntime,
    fs: deps.core.fs, getLocalDateStr: deps.helpers.getLocalDateStr,
    trendWindowResolver: deps.helpers.trendWindowResolver,
    hardwareCardsEnabled: deps.hardwareCardsEnabled
  })));
  registerApp(app => app.use(createBaselineRouter({
    ...deps.routeRuntime,
    baselineService: deps.services.baselineService, capabilities: deps.constants.evergreenCutover,
    smartPlugSync: deps.smartPlugSync, authorizeSmartPlugOwner: deps.authorizeSmartPlugOwner,
    smartPlugTimingIdsEnabled: deps.smartPlugTimingIdsEnabled,
    fs: deps.core.fs, normalizeBaselineEnclosure: deps.helpers.normalizeBaselineEnclosure,
    normalizeBaselineResidents: deps.helpers.normalizeBaselineResidents,
    canonicalizeBaselineSchedules: deps.helpers.canonicalizeBaselineSchedules,
    emptyBaseline: deps.careAndBaseline.emptyBaseline,
    sanitizeEnvironmentTargets: deps.helpers.sanitizeEnvironmentTargets,
    writeBaselineFiles: deps.helpers.writeBaselineFiles,
    attachEnclosureChangeLog: deps.helpers.attachEnclosureChangeLog,
    syncRegistryPrimaryResident: deps.registry.syncRegistryPrimaryResident,
    getLocalDateStr: deps.helpers.getLocalDateStr,
    observationJsonlPath: deps.observations.observationJsonlPath,
    checkedAt: () => new Date().toISOString(), logger: console
  })));
  registerApp(app => app.use(createTimelapseRouter({
    ...deps.routeRuntime,
    runtimeLifecycle: deps.runtimeLifecycle,
    loadRegistry: deps.registry.loadRegistry,
    fs: deps.core.fs, path: deps.core.path, spawn: deps.core.spawn,
    createScratchDirectory: deps.timelapse.createScratchDirectory,
    timelapseHdScaleFilter: deps.paths.TIMELAPSE_HD_SCALE_FILTER,
    timelapseOutputFps: deps.constants.TIMELAPSE_OUTPUT_FPS,
    allPhotosFrameDurationSeconds: deps.constants.ALL_PHOTOS_FRAME_DURATION_SECONDS,
    selectRenderFrames: deps.timelapse.selectRenderFrames,
    prepareRenderFrames: deps.timelapse.prepareRenderFrames,
    checkOutputStorage: deps.timelapse.checkOutputStorage,
    timelapseImageUrl: deps.timelapse.timelapseImageUrl,
    normalizeTimelapseImagePath: deps.timelapse.normalizeTimelapseImagePath,
    timelapseDir: deps.paths.TIMELAPSE_DIR,
    references: deps.references,
    resolveScope: deps.resolveScope,
    originals: deps.originals,
    parseClockToMinutes: deps.timelapse.parseClockToMinutes,
    buildFfmpegConcatList: deps.timelapse.buildFfmpegConcatList,
    getRenderState: deps.timelapse.getRenderState,
    findLatestGeneratedTimelapseVideo: deps.timelapse.findLatestGeneratedTimelapseVideo,
    listGeneratedTimelapseVideos: deps.timelapse.listGeneratedTimelapseVideos,
    deleteGeneratedTimelapseVideo: deps.timelapse.deleteGeneratedTimelapseVideo,
    getDailyBestFrameDuration: deps.timelapse.getDailyBestFrameDuration,
    getTerrariumTimelapseVideoPath: deps.registry.getTerrariumTimelapseVideoPath,
    getTerrariumTimelapseVideoUrl: deps.registry.getTerrariumTimelapseVideoUrl,
    isDemoTerrariumId: deps.uploads.isDemoTerrariumId,
    clearFrameQualityCache: deps.timelapse.clearFrameQualityCache,
    logger: console
  })));
}

module.exports = { mountMediaCareRoutes, createImagesRouterMount };
