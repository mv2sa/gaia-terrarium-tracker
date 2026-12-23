'use strict';

// Terrariums, sensors, and sensor-trends route group. `demoScopeResolver`
// (for demo-session terrarium resolution) and sensor authority are
// threaded in from `wireServerRoutes`. Returns `terrariumsService` for the final wireServerRoutes
// return contract.

const { createTerrariumsService } = require('../services/terrariums');
const { createTerrariumsRouter } = require('../../routes/terrariums');
const { createResidentlessPublication } = require('../residentless-creation');
const { createSensorsRouter } = require('../../routes/sensors');
const { createSensorTrendsRouter } = require('../../routes/sensor-trends');
const { formatSensorTrendsExport } = require('../sensor-trends-export');
const { resolveReferenceZoneContext } = require('../report-context');
const { TREND_RANGE_DAYS } = require('../trend-window');
const { createSensorAssignmentBrowserRouter } = require('../../routes/sensor-assignment-browser');

function mountTerrariumSensorRoutes(deps, registerApp, shared) {
  const { demoScopeResolver, machineAuthority } = shared;
  const { fs, path } = deps.core;
  const { NOTES_DIR, REGISTRY_FILE } = deps.paths;
  const {
    REFERENCE_ZONE_ID,
    RESERVED_TERRARIUM_IDS,
    REFERENCE_ROLE,
    SINGLE_EMOJI_PATTERN,
    TERRARIUM_THEMES,
    TERRARIUM_THEME_ERROR
  } = deps.constants;
  const { isReservedOperationalRootName } = deps.infrastructure;
  const {
    loadRegistry,
    saveRegistry,
    getRegistryTerrariums,
    isReferenceZone,
    getTerrariumPaths,
    findPreservedTerrariumByName,
    slugifyTerrariumId,
    terrariumDataExistsOnDisk,
    readTerrariumManifest,
    writeTerrariumManifest,
    getTerrariumTimelapseOutputDir,
    mutateRegistryDurably, mutateRegistryDurablySync
  } = deps.registry;
  const { buildSeedBaseline, writeBaselineFiles, aggregateSensorTrends, formatLocalDateTime } = deps.helpers;
  const { renderStates } = deps.timelapse;
  const { isDemoTerrariumId } = deps.uploads;
  const { piClient, sensorsService } = deps.services;

  const assignmentRouter = createSensorAssignmentBrowserRouter({
    ...deps.routeRuntime,
    service: shared.assignmentBrowserService,
    runtimeSchema: machineAuthority?.config?.enabled === false ? 'v7' : machineAuthority?.runtimeSchema,
    assignmentControlsEnabled: machineAuthority?.assignmentControlsEnabled,
    purposeEditEnabled: machineAuthority?.purposeEditEnabled
  });

  const residentlessPublication = createResidentlessPublication({ fs, path, notesDir: NOTES_DIR, writeFileAtomic: deps.helpers.writeFileAtomic, saveRegistry, loadRegistry, mutateRegistryDurably });
  const terrariumsService = createTerrariumsService({
    fs,
    path,
    notesDir: NOTES_DIR,
    registryFile: REGISTRY_FILE,
    loadRegistry,
    saveRegistry,
    getRegistryTerrariums,
    isReferenceZone,
    findPreservedTerrariumByName,
    slugifyTerrariumId,
    isReservedOperationalRootName,
    reservedTerrariumIds: RESERVED_TERRARIUM_IDS,
    referenceRole: REFERENCE_ROLE,
    terrariumDataExistsOnDisk,
    readTerrariumManifest,
    singleEmojiPattern: SINGLE_EMOJI_PATTERN,
    terrariumThemes: TERRARIUM_THEMES,
    terrariumThemeError: TERRARIUM_THEME_ERROR,
    getTerrariumPaths,
    buildSeedBaseline,
    writeBaselineFiles,
    writeTerrariumManifest,
    getTerrariumTimelapseOutputDir,
    renderStates,
    evergreenCutover: deps.constants.EVERGREEN_CUTOVER || deps.constants.evergreenCutover,
    installationTimezone: deps.constants.INSTALLATION_TIMEZONE || process.env.TZ || 'UTC',
    residentlessPublication,
    mutateRegistryDurably,
    mutateRegistryDurablySync,
    assertTerrariumDeletionAllowed: deps.smartPlugSync?.assertTerrariumDeletionAllowed,
    cameraRetirement: deps.cameraRetirement,
    onBeforeDeleteTerrarium: deps.onBeforeDeleteTerrarium,
    isDemoTerrariumId, getDemoTerrariumForSession: demoScopeResolver.getDemoTerrariumForSession,
    logger: console
  });

  // Recovery is deliberately in the startup lane, before the routes become usable. A failed
  // recovery leaves its marker in place and is surfaced without changing legacy route wiring.
  registerApp(app => app.use(createTerrariumsRouter({ ...deps.routeRuntime, service: terrariumsService })));

  // This exact router must precede the legacy router: V7 GET deliberately falls through to Pi.
  registerApp(app => app.use(assignmentRouter));
  registerApp(app => app.use(createSensorsRouter({
    ...deps.routeRuntime,
    fs,
    path,
    piClient,
    piOfflinePayload: sensorsService.piOfflinePayload,
    getSensorTerrariumParam: sensorsService.getSensorTerrariumParam,
    writeSensorLogAtomic: sensorsService.writeSensorLogAtomic,
    sensorsService,
    sensorHistorySource: sensorsService.historySource || 'pi',
    logger: console
  })));

  // Factual sensor history and reference-zone comparisons share the canonical readers.
  registerApp(app => app.use(createSensorTrendsRouter({
    ...deps.routeRuntime,
    formatSensorTrendsExport,
    loadConfig: deps.helpers.loadConfig,
    explicitTerrariumId: deps.registry.explicitTerrariumId,
    trendRangeDays: TREND_RANGE_DAYS,
    normalizeRange: deps.helpers.normalizeRange,
    rangeDays: deps.helpers.rangeDays,
    isValidTrendDate: deps.helpers.isValidTrendDate,
    readSensorCacheRange: sensorsService.readSensorCacheRange,
    readSensorCacheRangeForTerrariumId: sensorsService.readSensorCacheRangeForTerrariumId,
    sensorCacheDirForTerrariumId: sensorsService.sensorCacheDirForTerrariumId,
    referenceZoneId: REFERENCE_ZONE_ID,
    resolveReferenceContext: tPaths => resolveReferenceZoneContext(tPaths, {
      referenceZoneId: REFERENCE_ZONE_ID, getRegistryTerrariums, loadRegistry, isReferenceZone
    }),
    isReferenceZone,
    aggregateSensorTrends,
    addSensorCacheMetadata: sensorsService.addSensorCacheMetadata,
    formatLocalDateTime,
    fetchPiHistoryRange: sensorsService.fetchPiHistoryRange,
    fetchAllCanonicalHistory: sensorsService.fetchAllCanonicalHistory,
    logicalSeriesResolver: deps.logicalSeriesResolver,
    sensorHistorySource: sensorsService.historySource || 'pi',
    getSensorTerrariumParam: sensorsService.getSensorTerrariumParam,
    piOfflinePayload: sensorsService.piOfflinePayload,
    sensorsService,
    logger: console
  })));

  return { terrariumsService };
}

module.exports = { mountTerrariumSensorRoutes };
