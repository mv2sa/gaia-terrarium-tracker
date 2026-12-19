'use strict';
const { createUploadsRouter } = require('../../routes/uploads');

function createUploadsRouterMountFactory(deps, { arcadiaRouteDeps, demoScopeResolver }) {
  return function mountUploadsRoute(routes) {
    return createUploadsRouter({
      ...deps.routeRuntime,
      runtimeLifecycle: deps.runtimeLifecycle,
      fs: deps.core.fs, path: deps.core.path, notesDir: deps.paths.NOTES_DIR, service: deps.services.uploadsService,
      ...arcadiaRouteDeps,
      rejectUnresolvedTerrariumUpload: deps.registry.rejectUnresolvedTerrariumUpload,
      isDemoTerrariumId: deps.uploads.isDemoTerrariumId,
      resolveDemoScope: demoScopeResolver.resolveDemoScope,
      explicitTerrariumId: deps.registry.explicitTerrariumId,
      invalidTerrariumId: deps.registry.invalidTerrariumId,
      routes, logger: console
    });
  };
}

module.exports = { createUploadsRouterMountFactory };
