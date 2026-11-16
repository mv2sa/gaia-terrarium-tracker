'use strict';
const { createDemoService } = require('../services/demo');
const { createDemoScopeResolver } = require('../services/demo-scope');
const { createDemoRouter } = require('../../routes/demo');
const { createConfigRouter } = require('../../routes/config');
const { createExperimentalFeaturesService } = require('../services/experimental-features');
const { createExperimentalFeaturesRouter } = require('../../routes/experimental-features');

function mountDemoConfigRoutes(deps, registerApp) {
  const common = {
    demoNotesDir: deps.paths.DEMO_NOTES_DIR, notesDir: deps.paths.NOTES_DIR,
    localAuthEnabled: deps.auth.localAuthEnabled,
    deriveWorkspaceKey: deps.infrastructure.deriveWorkspaceKey,
    sessionWorkspaceStatus: deps.infrastructure.sessionWorkspaceStatus,
    idleTtlMs: deps.infrastructure.demoWorkspaceIdleTtlMs,
    maxBytes: deps.infrastructure.demoWorkspaceMaxBytes
  };
  const demoService = createDemoService({ ...common,
    provisionSessionWorkspace: deps.infrastructure.provisionSessionWorkspace,
    deleteSessionWorkspace: deps.infrastructure.deleteSessionWorkspace,
    buildDemoFixtures: deps.infrastructure.buildDemoFixtures,
    describeArcadiaFixtures: deps.infrastructure.describeArcadiaFixtures
  });
  const demoScopeResolver = createDemoScopeResolver({ ...common, fs: deps.core.fs,
    touchWorkspaceActivity: deps.infrastructure.touchWorkspaceActivity,
    withWorkspaceLifecycleLock: deps.infrastructure.withWorkspaceLifecycleLock,
    demoWorkspacePaths: deps.infrastructure.demoWorkspacePaths, logger: console
  });
  registerApp(app => app.use(createDemoRouter({ ...deps.routeRuntime, service: demoService })));
  registerApp(app => app.use(createConfigRouter({ ...deps.routeRuntime, loadConfig: deps.helpers.loadConfig, saveConfig: deps.helpers.saveConfig })));
  const experimentalFeaturesService = createExperimentalFeaturesService({
    fs: deps.core.fs,
    path: deps.core.path,
    notesDir: deps.paths.NOTES_DIR
  });
  registerApp(app => app.use(createExperimentalFeaturesRouter({
    ...deps.routeRuntime,
    service: experimentalFeaturesService
  })));
  return { demoScopeResolver, experimentalFeaturesService };
}

module.exports = { mountDemoConfigRoutes };
