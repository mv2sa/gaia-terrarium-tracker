'use strict';
const { createSetupService } = require('../services/setup');
const { createSetupChecksRouter } = require('../../routes/setup-checks');
const { createOnboardingRouter } = require('../../routes/onboarding');

function mountSetupSafetyRoutes(deps, registerApp) {
  const setupService = createSetupService({
    fs: deps.core.fs, path: deps.core.path, env: deps.env || process.env,
    notesDir: deps.paths.NOTES_DIR, timelapseDir: deps.paths.TIMELAPSE_DIR,
    publicDir: deps.paths.PUBLIC_DIR, registryFile: deps.paths.REGISTRY_FILE,
    setupLiveSensorTimeoutMs: deps.constants.SETUP_LIVE_SENSOR_TIMEOUT_MS,
    setupRetestWindowMs: deps.constants.SETUP_RETEST_WINDOW_MS,
    setupCameraFreshMs: deps.constants.SETUP_CAMERA_FRESH_MS,
    setupSensorFreshMs: deps.constants.SETUP_SENSOR_FRESH_MS,
    sensorContextTimeoutMs: deps.constants.SENSOR_CONTEXT_TIMEOUT_MS,
    buildSetupChecks: deps.infrastructure.buildSetupChecks,
    smtpValidationCheck: deps.infrastructure.smtpValidationCheck,
    ...deps.registry, findLatestImage: deps.timelapse.findLatestImage,
    piClient: deps.services.piClient, nowMs: () => Date.now(), dateFactory: () => new Date(),
    restoredInstallationContext: deps.restoredInstallationContext || null,
    backupCutoff: deps.restoredInstallationContext?.readiness?.backupCutoff || null,
    readiness: deps.restoredInstallationContext?.readiness || null
  });
  registerApp(app => app.use(createSetupChecksRouter({ ...deps.routeRuntime, ...setupService, logger: console })));
  registerApp(app => app.use(createOnboardingRouter({
    ...deps.routeRuntime,
    notesDir: deps.paths.NOTES_DIR,
    currentSetupValidationSnapshot: setupService.currentSetupValidationSnapshot,
    demoSetupValidationSnapshot: deps.infrastructure.demoSetupValidationSnapshot,
    checklistFilePath: deps.infrastructure.checklistFilePath,
    loadChecklistState: deps.infrastructure.loadChecklistState,
    saveChecklistState: deps.infrastructure.saveChecklistState,
    buildOnboardingChecklist: deps.infrastructure.buildOnboardingChecklist,
    dismissChecklistItem: deps.infrastructure.dismissChecklistItem,
    logger: console
  })));
  return { setupRetestBuckets: setupService.setupRetestBuckets };
}

module.exports = { mountSetupSafetyRoutes };
