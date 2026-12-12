'use strict';

const nodeFs = require('fs');
const nodePath = require('path');
const { createDiagnosticService } = require('../services/diagnostic');
const { createSensorsService } = require('../services/sensors');
const { createRegistryService } = require('../services/registry');
const { createCareService } = require('../services/care');
const { createBaselineService } = require('../services/baseline');
const { createConfigService } = require('../services/config');
const { createBaselineResidentHelpers } = require('../baseline-residents');
const { normalizeResidentReferenceScores } = require('../resident-reference-score');
const { formatScheduleEntry } = require('../environment-events');
const {
  MAX_ACTIVE_RESIDENTS,
  RESIDENT_ID_PATTERN,
  RESIDENT_PHOTO_SLOTS,
  RESIDENT_PHOTO_QUALITY,
  CAMERA_LOCATION_VALUES,
  CAMERA_LOCATION_LABELS
} = require('../resident-baseline-constants');
const { openSensorAuthorityStoreSnapshotReadOnlyV10 } = require('../sensor-authority-store-v10');
const { createBackupHistoryReader } = require('../sensor-backup-history');
const { runChildWorker } = require('../report-executor/child-entry');
const { createResidentContextReader } = require('../resident-context-read');
const { createResidentsService } = require('../services/residents');
const { createExperimentalFeaturesService } = require('../services/experimental-features');
const SILENT_LOGGER = Object.freeze({ info() {}, warn() {}, error() {} });

function buildReadonlyComputeDeps({ fs = nodeFs, path = nodePath, notesDir, registryFile, referenceZoneId, publicDir = nodePath.resolve(__dirname, '../../public'), residentContextEnabled = false }) {
  const careService = createCareService();
  // Retain only the pure formatter; photo-reader and writer dependencies are absent.
  const { residentPhotoRelativePath } = createResidentsService({ residentPhotoSlots: RESIDENT_PHOTO_SLOTS });
  const registryService = createRegistryService({
    fs,
    path,
    notesDir,
    registryFile,
    publicDir,
    referenceZoneId,
    reservedTerrariumIds: new Set(referenceZoneId ? [referenceZoneId] : []),
    terrariumScopeExemptApiPaths: []
  });

  const baselineServiceHolder = {};
  const baselineResidentHelpers = createBaselineResidentHelpers({
    fs,
    path,
    residentIdPattern: RESIDENT_ID_PATTERN,
    residentPhotoSlots: RESIDENT_PHOTO_SLOTS,
    residentPhotoQuality: RESIDENT_PHOTO_QUALITY,
    residentPhotoRelativePath,
    maxActiveResidents: MAX_ACTIVE_RESIDENTS,
    cameraLocationValues: CAMERA_LOCATION_VALUES,
    cameraLocationLabels: CAMERA_LOCATION_LABELS,
    emptyBaseline: (...args) => baselineServiceHolder.instance?.emptyBaseline(...args),
    normalizeBaselineCareProfiles: (...args) => baselineServiceHolder.instance?.normalizeBaselineCareProfiles(...args),
    sanitizeEnvironmentTargets: careService.sanitizeEnvironmentTargets,
    normalizeResidentReferenceScores
  });

  const baselineService = createBaselineService({
    fs,
    path,
    notesDir,
    getTerrariumPaths: registryService.getTerrariumPaths,
    sanitizeEnvironmentTargets: careService.sanitizeEnvironmentTargets,
    ...baselineResidentHelpers,
    residentContextEnabled
  });
  baselineServiceHolder.instance = baselineService;
  const configService = createConfigService({
    fs,
    getTerrariumPaths: registryService.getTerrariumPaths,
    withConfigDefaults: careService.withConfigDefaults,
    logger: SILENT_LOGGER
  });

  const experimentalFeaturesService = notesDir
    ? createExperimentalFeaturesService({ fs, path, notesDir })
    : null;
  return {
    hardwareCardsEnabled: () => experimentalFeaturesService?.isFeatureEnabled('hardware_cards') === true,
    residentContextReader: createResidentContextReader({ capabilities: { resident_context_runtime: residentContextEnabled } }),
    loadRegistry: registryService.loadRegistry,
    getRegistryTerrariums: registryService.getRegistryTerrariums,
    isReferenceZone: registryService.isReferenceZone,
    getSensorTerrariumParam: registryService.getSensorTerrariumParam,
    getTerrariumPaths: registryService.getTerrariumPaths,
    loadConfig: configService.loadConfig,
    withConfigDefaults: careService.withConfigDefaults,
    normalizeBaselineResidents: baselineResidentHelpers.normalizeBaselineResidents,
    formatScheduleEntry,
    formatChangeValue: baselineService.formatChangeValue,
    cameraLocationLabel: baselineResidentHelpers.cameraLocationLabel,
    renderResidentCareOverridesMarkdown: baselineService.renderResidentCareOverridesMarkdown,
    renderUntrustedCareSheetMarkdown: baselineService.renderUntrustedCareSheetMarkdown,
    activeCareProfiles: baselineService.activeCareProfiles,
    careProfileLabel: baselineService.careProfileLabel,
    careSheetHeadingSubject: baselineService.careSheetHeadingSubject,
    markdownHeadingText: baselineService.markdownHeadingText,
    logger: SILENT_LOGGER
  };
}

function createPureCompiler(deps) {
  const pureDeps = buildReadonlyComputeDeps(deps);
  return createDiagnosticService({
    ...pureDeps,
    ...deps
  });
}

function runChildWorkerWithServices(target = process, overrides = {}) {
  return runChildWorker(target, {
    createDiagnosticService: createPureCompiler,
    createSensorsService,
    openSensorAuthorityStoreSnapshotReadOnlyV10,
    createBackupHistoryReader,
    buildReadonlyComputeDeps,
    ...overrides
  });
}

function startReportWorkerIfMain(mainModule, currentModule, target = process) {
  if (mainModule === currentModule) runChildWorkerWithServices(target);
}

startReportWorkerIfMain(require.main, module);

module.exports = {
  buildReadonlyComputeDeps,
  createPureCompiler,
  runChildWorkerWithServices,
  startReportWorkerIfMain
};
