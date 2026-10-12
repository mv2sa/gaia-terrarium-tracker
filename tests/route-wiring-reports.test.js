'use strict';

test('resident/media wiring mounts the shared Reports context router and injects the singleton repair fence', async () => {
  jest.resetModules();
  const mockDiagnosticRouter = jest.fn(() => ({ route: 'diagnostic' }));
  const mockResidentsRouter = jest.fn(() => ({ route: 'residents' }));
  const mockLifecycleRouter = jest.fn(() => ({ route: 'lifecycle' }));
  const mockCreateArtifact = jest.fn(() => ({ artifact: 'synthetic-test-adapter' }));
  jest.doMock('../routes/diagnostic', () => ({ createDiagnosticRouter: mockDiagnosticRouter }));
  jest.doMock('../routes/residents', () => ({ createResidentsRouter: mockResidentsRouter }));
  jest.doMock('../routes/resident-lifecycle', () => ({ createResidentLifecycleRouter: mockLifecycleRouter }));
  jest.doMock('../lib/upload-analysis', () => ({ createResidentUploadArtifact: mockCreateArtifact }));

  const { mountResidentsMediaRoutes } = require('../lib/route-wiring/residents-media-routes');
  const registerApp = jest.fn();
  const diagnosticService = { singleton: 'diagnostic-service' };
  const assertRepairClearLocked = jest.fn(async () => ({ clear: true }));
  const deps = {
    core: { fs: {}, path: require('path'), crypto: {} },
    services: { lifecycleService: { assertRepairClearLocked }, uploadsService: {
      isLikelyJpeg: jest.fn(), moveUploadWithoutOverwrite: jest.fn(), resolveUploadTakenDate: jest.fn()
    } },
    routeRuntime: {},
    registry: { rejectUnresolvedTerrariumUpload: jest.fn(), explicitTerrariumId: jest.fn(), invalidTerrariumId: Symbol('invalid') },
    helpers: { pathInsideDir: jest.fn(), getLocalDateStr: jest.fn() },
    residents: {}, uploads: { isDemoTerrariumId: jest.fn() }
  };
  const mountUploadsRoute = jest.fn(() => ({ route: 'uploads' }));
  mountResidentsMediaRoutes(deps, registerApp, {
    arcadiaRouteDeps: {}, demoScopeResolver: { resolveDemoScope: jest.fn() }, diagnosticService, mountUploadsRoute
  });

  const app = { use: jest.fn() };
  for (const [registration] of registerApp.mock.calls) registration(app);
  expect(mockDiagnosticRouter).toHaveBeenCalledWith(expect.objectContaining({ routes: ['context'], service: diagnosticService }));
  expect(mockDiagnosticRouter).toHaveBeenCalledTimes(1);
  expect(mockResidentsRouter).toHaveBeenCalledTimes(1);
  const residentDeps = mockResidentsRouter.mock.calls[0][0];
  expect(await residentDeps.lifecycleRepairFence({ terrarium: { id: 'arbitrary-enclosure' } })).toEqual({ clear: true });
  expect(assertRepairClearLocked).toHaveBeenCalledWith({ terrarium: { id: 'arbitrary-enclosure' } });
  expect(mockCreateArtifact).toHaveBeenCalledTimes(1);
  expect(mockLifecycleRouter).toHaveBeenCalledWith(expect.objectContaining({ service: deps.services.lifecycleService }));
  expect(app.use).toHaveBeenCalledTimes(5);
});
