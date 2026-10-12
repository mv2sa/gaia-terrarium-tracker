'use strict';

const { createResidentCareRouteScope } = require('../resident-care-route-scope');

function mountResidentWeightRoutes(deps, registerApp, { createResidentWeightsService, createResidentWeightsRouter }) {
  const { fs, path, crypto } = deps.core;
  const { lifecycleService } = deps.services;
  const { resolveScope, authorize, withDemoFence } = createResidentCareRouteScope({ deps, prefix: 'WEIGHT' });

  const service = createResidentWeightsService({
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
  registerApp(app => app.use(createResidentWeightsRouter({ ...deps.routeRuntime, service })));
  return service;
}

module.exports = { mountResidentWeightRoutes };
