'use strict';

const express = require('express');
const cors = require('cors');
const fs = require('fs');
const { apiMutationGuard } = require('./mutation-guard');
const { createTerrariumScopingMiddleware } = require('./middleware/terrarium-scoping');
const { createLocalAuthGate } = require('./middleware/local-auth-gate');
const { createArcadiaScopePolicyMiddleware } = require('./middleware/arcadia-scope-policy');
const { createAuthorizationGate } = require('./middleware/authorization-gate');
const { createDiagnosticsLogCapture } = require('./middleware/diagnostics-log-capture');
const { isDemoTerrariumId } = require('./demo-mode');
const { createStaticRouter } = require('../routes/static');
const { injectRuntimeHandlers } = require('./runtime-router');
const { createRuntimeRouteDeps } = require('./server-wiring/runtime-route-deps');

function createApp(runtime) {
  const app = express();
  const handler = (label, fn) => runtime.handlers ? runtime.handlers.handler(label, fn) : fn;
  const middleware = (label, fn) => runtime.handlers ? runtime.handlers.middleware(label, fn) : fn;

  // Operator-configured proxy trust (TRUST_PROXY env). Left unset -> Express default (false), so
  // req.ip is the direct socket peer. When set, express interprets req.ip/X-Forwarded-For per the
  // trusted hop count/subnet so per-IP rate limiters see the real client behind Tailscale/Docker/a
  // reverse proxy. Kept out-of-band (undefined) means no behavior change from before this setting.
  if (runtime.trustProxy !== undefined) {
    app.set('trust proxy', runtime.trustProxy);
  }

  // Both authority planes must be fenced before any parser or authentication work.
  if (runtime.lifecycle) app.use(runtime.lifecycle.admission);
  app.use(injectRuntimeHandlers(runtime.handlers));
  if (runtime.middleware && runtime.middleware.restoredInstallationGate) {
    app.use(handler('restored-gate', runtime.middleware.restoredInstallationGate));
  }
  if (typeof runtime.mountMachineRoutes === 'function') runtime.mountMachineRoutes(app, runtime);
  app.use(handler('cors', cors()));
  app.use(handler('diagnostics-capture', createDiagnosticsLogCapture({
    logger: runtime.services.diagnosticsLogger,
    isActiveDemoSession: runtime.services.isActiveDemoSession
  })));
  runtime.mountAuthV2PreParser(app, runtime);
  app.use((req, res, next) => {
    const reportPath = typeof req.path === 'string' ? req.path.toLowerCase().replace(/\/+$/, '') : '';
    if ((reportPath === '/api/reports' && String(req.method).toUpperCase() === 'POST') ||
        (reportPath === '/api/reports/latest' && ['GET', 'HEAD'].includes(String(req.method).toUpperCase())) ||
        reportPath.startsWith('/api/keeper-ai')) {
      res.set('Cache-Control', 'private, no-store');
      const writeHead = res.writeHead;
      res.writeHead = function reportNoStoreWriteHead(...args) {
        this.setHeader('Cache-Control', 'private, no-store');
        const headersIndex = typeof args[1] === 'object' && args[1] !== null ? 1 : 2;
        if (args[headersIndex] && typeof args[headersIndex] === 'object' && !Array.isArray(args[headersIndex])) {
          args[headersIndex] = { ...args[headersIndex], 'Cache-Control': 'private, no-store' };
        }
        return writeHead.apply(this, args);
      };
    }
    if (
      req.path === '/api/sensors/map' ||
      req.path === '/api/sensors/map/cancel' ||
      req.path.startsWith('/api/sensors/logical-series') ||
      req.path === '/api/sensors/reassign' ||
      req.path === '/api/sensors/assign' ||
      req.path === '/api/sensors/move/destination'
    ) {
      res.set('Cache-Control', 'no-store');
    }
    next();
  });
  app.use('/api/backup/restore', middleware('restore-json', express.json({ limit: '200mb' })));
  app.use('/api/sensors/logical-series/import', middleware('logical-series-raw', express.raw({ limit: '1mb', type: () => true })));
  app.use('/api/sensors/logical-series/import', (err, req, res, next) => {
    res.set('Cache-Control', 'no-store');
    return res.status(400).json({ code: 'SENSOR_LOGICAL_IMPORT_SIZE_EXCEEDED' });
  });
  app.use(middleware('json', express.json()));
  app.use(handler('mutation-guard', apiMutationGuard));
  runtime.mountAuthRoutes(app, runtime);
  app.use(handler('local-auth-gate', createLocalAuthGate(runtime.middleware.localAuth)));
  app.use(handler('terrarium-scope', createTerrariumScopingMiddleware(runtime.middleware.terrariumScoping)));
  app.use(handler('arcadia-policy', createArcadiaScopePolicyMiddleware(runtime.middleware.arcadiaScopePolicy)));
  app.use(handler('authorization', createAuthorizationGate(runtime.middleware.authorization)));
  runtime.mountRoutes(app, runtime);
  runtime.mountImageRoutes(app, runtime);
  app.use(createStaticRouter({
    ...createRuntimeRouteDeps(),
    fs,
    publicDir: runtime.publicDir,
    setAppShellNoCacheHeaders: runtime.setAppShellNoCacheHeaders,
    defaultTimelapseVideoPath: runtime.paths.defaultTimelapseVideoPath || '',
    findLatestGeneratedTimelapseVideo: runtime.services.findLatestGeneratedTimelapseVideo || (() => null),
    getRenderState: runtime.services.getRenderState || (() => ({})),
    isDemoTerrariumId
  }));

  return app;
}

module.exports = { createApp };
