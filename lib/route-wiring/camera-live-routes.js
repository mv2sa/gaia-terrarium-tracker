'use strict';

const { createCameraLiveRouter } = require('../../routes/camera-live');
const { createLiveMonitorModeRouter } = require('../../routes/live-monitor-mode');

function mountCameraLiveRoutes(deps, registerApp) {
  registerApp(app => app.use(createCameraLiveRouter({
    ...deps.routeRuntime,
    cameraRetirement: deps.cameraRetirement,
    authDir: deps.cameras?.authDir,
    readConfig: deps.cameras?.readConfig,
    writeConfig: deps.cameras?.writeConfig,
    deleteConfig: deps.cameras?.deleteConfig,
    createClient: deps.cameras?.createClient,
    tlsConnect: deps.cameras?.tlsConnect,
    logger: console
  })));
  registerApp(app => app.use(createLiveMonitorModeRouter({
    ...deps.routeRuntime,
    readLiveMonitorMode: deps.liveMonitorMode?.read,
    writeLiveMonitorMode: deps.liveMonitorMode?.write,
    logger: console
  })));
}

module.exports = { mountCameraLiveRoutes };
