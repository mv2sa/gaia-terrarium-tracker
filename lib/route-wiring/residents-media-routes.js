'use strict';
const { createDiagnosticRouter } = require('../../routes/diagnostic');
const { createResidentsRouter } = require('../../routes/residents');
const { createResidentLifecycleRouter } = require('../../routes/resident-lifecycle');
const { createResidentUploadArtifact } = require('../upload-analysis');

function mountResidentsMediaRoutes(deps, registerApp, { arcadiaRouteDeps, demoScopeResolver, diagnosticService, mountUploadsRoute }) {
  const { fs, path, crypto } = deps.core;
  const { lifecycleService, uploadsService } = deps.services;
  registerApp(app => app.use(createDiagnosticRouter({ ...deps.routeRuntime, routes: ['context'], service: diagnosticService })));
  registerApp(app => app.use(mountUploadsRoute(['upload'])));
  registerApp(app => app.use(createResidentsRouter({
    ...deps.routeRuntime,
    fs, path, crypto, ...arcadiaRouteDeps, ...deps.residents,
    rejectUnresolvedTerrariumUpload: deps.registry.rejectUnresolvedTerrariumUpload,
    explicitTerrariumId: deps.registry.explicitTerrariumId,
    invalidTerrariumId: deps.registry.invalidTerrariumId,
    isLikelyJpeg: uploadsService.isLikelyJpeg,
    pathInsideDir: deps.helpers.pathInsideDir,
    isDemoTerrariumId: deps.uploads.isDemoTerrariumId,
    resolveDemoScope: demoScopeResolver.resolveDemoScope,
    createResidentUploadArtifact: createResidentUploadArtifact({ fs, path, notesDir: deps.paths?.NOTES_DIR,
      getLocalDateStr: deps.helpers.getLocalDateStr,
      moveUploadWithoutOverwrite: uploadsService.moveUploadWithoutOverwrite, logger: console }),
    resolveUploadTakenDate: uploadsService.resolveUploadTakenDate,
    lifecycleRepairFence: (...args) => lifecycleService.assertRepairClearLocked(...args),
    logger: console
  })));
  registerApp(app => app.use(createResidentLifecycleRouter({ ...deps.routeRuntime, service: lifecycleService })));
  registerApp(app => app.use(mountUploadsRoute(['uploads-list'])));
}

module.exports = { mountResidentsMediaRoutes };
