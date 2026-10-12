'use strict';

const { createResidentCareRouteScope } = require('../resident-care-route-scope');

function mountResidentLengthRoutes(deps, registerApp, { createResidentLengthsService, createResidentLengthsRouter }) {
  const { fs, path, crypto } = deps.core;
  const { lifecycleService } = deps.services;
  const { resolveScope, authorize, withDemoFence } = createResidentCareRouteScope({ deps, prefix: 'LENGTH' });

  const service = createResidentLengthsService({
    fs,
    path,
    crypto,
    now: deps.dateFactory,
    loadAuthority: p => lifecycleService.load(p),
    assertRepairClearLocked: p => lifecycleService.assertRepairClearLocked(p),
    resolveScope,
    authorize,
    restoreBlocked: deps.restoreBlocked,
    installationTimezone: deps.constants.INSTALLATION_TIMEZONE,
    withDemoFence
  });
  registerApp(app => app.use(createResidentLengthsRouter({ ...deps.routeRuntime, service })));
  return service;
}

module.exports = { mountResidentLengthRoutes };
