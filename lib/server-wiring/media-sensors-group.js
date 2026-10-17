'use strict';

const { createUploadsService } = require('../services/uploads');
const { createObservationsService } = require('../services/observations');
const { createSensorsService } = require('../services/sensors');
const { createDemoCameraHistory } = require('../arcadia/demo-camera-history');
const { assertWorkspaceGeneration } = require('../demo-workspace');

function createMediaSensorsGroup(deps) {
  const uploadsService = createUploadsService({ fs: deps.fs, path: deps.path, spawn: deps.spawn, logger: console, runtimeLifecycle: deps.runtimeLifecycle });
  const { demoCameraFramesForDate } = createDemoCameraHistory({ fs: deps.fs, path: deps.path, assertWorkspaceGeneration });
  const observationsService = createObservationsService({
    fs: deps.fs, path: deps.path, getLocalDateStr: deps.getLocalDateStr,
    cameraFramesForDate: deps.cameraFramesForDate, timelapseImageUrl: deps.timelapseImageUrl,
    demoCameraFramesForDate,
    pathInsideDir: deps.pathInsideDir
  });
  const sensorsService = createSensorsService({
    fs: deps.fs, path: deps.path, notesDir: deps.notesDir, terrariumIdPattern: deps.terrariumIdPattern,
    piClient: deps.piClient, piOfflinePayload: deps.piOfflinePayload,
    getSensorTerrariumParam: deps.getSensorTerrariumParam, sensorMapTargetsReference: deps.sensorMapTargetsReference,
    ensureReferenceZone: deps.ensureReferenceZone, writeSensorLogAtomic: deps.writeSensorLogAtomic,
    getLocalDateStr: deps.getLocalDateStr, selectedSource: deps.sensorHistorySource,
    canonicalPageReader: deps.canonicalPageReader || deps.sensorAuthority, sensorAuthority: deps.sensorAuthority,
    sensorAuthorityRuntimeSchema: deps.sensorAuthorityRuntimeSchema,
    logicalSeriesResolver: deps.logicalSeriesResolver,
    trendWindowResolver: deps.trendWindowResolver
  });
  return { ...uploadsService, ...observationsService, uploadsService, observationsService, sensorsService,
    trendWindowResolver: deps.trendWindowResolver };
}

module.exports = { createMediaSensorsGroup };
