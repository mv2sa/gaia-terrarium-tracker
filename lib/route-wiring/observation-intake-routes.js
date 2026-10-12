'use strict';
const { createObservationsRouter } = require('../../routes/observations');
const { createCaretakerNoteRouter } = require('../../routes/caretaker-note');
const { createVisionCameraStatusRouter } = require('../../routes/vision-camera-status');

function mountObservationIntakeRoutes(deps, registerApp, { arcadiaRouteDeps }) {
  registerApp(app => app.use(createObservationsRouter({ ...deps.routeRuntime, service: deps.services.observationsService })));
  registerApp(app => app.use(createVisionCameraStatusRouter({
    ...deps.routeRuntime,
    fs: deps.core.fs, findLatestImage: deps.timelapse.findLatestImage, loadRegistry: deps.registry.loadRegistry,
    timelapseDir: deps.paths.TIMELAPSE_DIR, cameraFreshMs: deps.constants.SETUP_CAMERA_FRESH_MS, logger: console
  })));
  registerApp(app => app.use(createCaretakerNoteRouter({
    ...deps.routeRuntime,
    fs: deps.core.fs, observationJsonlPath: deps.observations.observationJsonlPath,
    ...arcadiaRouteDeps, dateFactory: () => new Date(), logger: console
  })));
}

module.exports = { mountObservationIntakeRoutes };
