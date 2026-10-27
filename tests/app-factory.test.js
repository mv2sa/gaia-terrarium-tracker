'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const request = require('supertest');
const { createApp } = require('../lib/create-app');
const { createRuntimeContext } = require('../lib/runtime-context');
const { createRuntimeLifecycle } = require('../lib/runtime-lifecycle');
const { createDiagnosticsLogRing } = require('../lib/diagnostics-log-ring');
const { createDiagnosticsLogger } = require('../lib/diagnostics-logger');
const { createRuntimeConstants } = require('../lib/server-wiring/runtime-constants');
const { createTerrariumScopingMiddleware } = require('../lib/middleware/terrarium-scoping');
const {
  AUTH_REQUIRED_PAYLOAD,
  wantsHtml,
  isLocalAuthExempt,
  createLocalAuthGate
} = require('../lib/middleware/local-auth-gate');

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'app-factory-'));
const publicDir = path.join(tempRoot, 'public');
const PRE_AUTH_ASSET_PATHS = new Set([
  '/app/domain/passkey-signin.js',
  '/vendor/simplewebauthn-browser/index.js',
  '/vendor/simplewebauthn-browser/helpers/base64URLStringToBuffer.js',
  '/vendor/simplewebauthn-browser/helpers/bufferToBase64URLString.js',
  '/vendor/simplewebauthn-browser/helpers/browserSupportsWebAuthn.js',
  '/vendor/simplewebauthn-browser/helpers/browserSupportsWebAuthnAutofill.js',
  '/vendor/simplewebauthn-browser/helpers/identifyAuthenticationError.js',
  '/vendor/simplewebauthn-browser/helpers/identifyRegistrationError.js',
  '/vendor/simplewebauthn-browser/helpers/isValidDomain.js',
  '/vendor/simplewebauthn-browser/helpers/platformAuthenticatorIsAvailable.js',
  '/vendor/simplewebauthn-browser/helpers/toAuthenticatorAttachment.js',
  '/vendor/simplewebauthn-browser/helpers/toPublicKeyCredentialDescriptor.js',
  '/vendor/simplewebauthn-browser/helpers/webAuthnAbortService.js',
  '/vendor/simplewebauthn-browser/helpers/webAuthnError.js',
  '/vendor/simplewebauthn-browser/methods/startAuthentication.js',
  '/vendor/simplewebauthn-browser/methods/startRegistration.js',
  '/vendor/simplewebauthn-browser/types/index.js'
]);

test('runtimeLifecycle alias installs explicit parser accounting and exposes wrappers to mounts', async () => {
  const lifecycle = createRuntimeLifecycle();
  const next = jest.fn();
  const runtime = createRuntimeContext({ runtimeLifecycle: lifecycle, publicDir: __dirname,
    middleware: { localAuth: {}, terrariumScoping: {}, arcadiaScopePolicy: {}, authorization: {} },
    mountAuthRoutes: (app, context) => {
      app.post('/api/example', context.handlers.handler('example', next));
    }
  });
  expect(runtime.lifecycle).toBe(lifecycle);
  expect(runtime.handlers).toBeDefined();
  const app = createApp(runtime);
  const response = await request(app).post('/api/example').set('Content-Type', 'application/json').send('{');
  expect(response.status).toBe(400);
  expect(next).not.toHaveBeenCalled();
  expect((await lifecycle.shutdown('SIGTERM')).status).toBe('drained');
});

function resetPublicDir() {
  fs.rmSync(publicDir, { recursive: true, force: true });
  fs.mkdirSync(publicDir, { recursive: true });
  fs.writeFileSync(path.join(publicDir, 'index.html'), '<!doctype html><title>App Shell</title>', 'utf8');
  fs.writeFileSync(path.join(publicDir, 'style-guide.html'), '<!doctype html><title>Style Guide</title>', 'utf8');
  fs.writeFileSync(path.join(publicDir, 'components.js'), 'window.componentsLoaded = true;', 'utf8');
}

function makeRes() {
  const res = {
    statusCode: null,
    body: null,
    redirectedTo: null,
    headers: {},
    set(name, value) { res.headers[name.toLowerCase()] = value; return res; },
    status(code) {
      res.statusCode = code;
      return res;
    },
    json(payload) {
      res.body = payload;
      return res;
    },
    redirect(target) {
      res.redirectedTo = target;
      return res;
    }
  };
  return res;
}

function authDeps(overrides = {}) {
  return {
    getLocalAuthService: () => ({ sessionFromRequest: () => null }),
    localAuthEnabled: () => true,
    localAuthApiPaths: new Set(['/api/auth/status', '/api/auth/setup', '/api/auth/login', '/api/auth/logout']),
    localAuthPreAuthAssetPaths: PRE_AUTH_ASSET_PATHS,
    localAuthStyleguideBypass: () => false,
    localAuthStyleguidePaths: new Set(['/style-guide', '/components.js']),
    ...overrides
  };
}

function makeRuntime(overrides = {}) {
  const headersSeen = [];
  const runtime = createRuntimeContext({
    publicDir,
    setAppShellNoCacheHeaders: (res, filePath) => {
      headersSeen.push(path.basename(filePath));
      if (/\.(?:html|js|css)$/i.test(filePath)) res.setHeader('Cache-Control', 'no-store, max-age=0');
    },
    mountAuthRoutes: (app) => {
      app.get('/login', (req, res) => res.status(200).send('login page'));
    },
    mountRoutes: (app) => {
      app.post('/api/echo', (req, res) => res.json({ body: req.body, tPaths: req.tPaths }));
      app.get('/api/order', (req, res) => res.json({ scoped: req.tPaths.scoped }));
      app.post('/api/care-sheet/generate', (req, res) => res.json({ generated: true }));
    },
    mountImageRoutes: (app) => {
      app.get('/api/images/ping', (req, res) => res.json({ imageRoute: true }));
    },
    middleware: {
      terrariumScoping: {
        explicitTerrariumId: req => req.query.terrarium || 'primary',
        invalidTerrariumId: 'INVALID',
        getTerrariumPaths: terrarium => ({ scoped: terrarium || 'none' }),
        rejectUnresolvedTerrariumScope: () => false
      },
      localAuth: authDeps({ localAuthEnabled: () => false }),
      authorization: { localAuthEnabled: () => false },
      aiExecutionPolicy: {
        evaluateAiExecutionPolicy: (notesDirOverride) => ({
          allowed: true,
          reason: null,
          safety: { accepted: true },
          betaPrivacyConsent: { accepted: true },
          notesDirOverride
        }),
        safetyAcceptancePayload: acceptance => ({ accepted: acceptance.accepted }),
        betaPrivacyConsentPayload: consent => ({ accepted: consent.accepted })
      }
    },
    ...overrides
  });
  return { runtime, headersSeen };
}

afterAll(() => {
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

describe('createRuntimeContext', () => {
  test('provides frozen default buckets and callable no-op hooks', () => {
    const runtime = createRuntimeContext();
    expect(Object.isFrozen(runtime)).toBe(true);
    expect(runtime.paths).toEqual({});
    expect(runtime.state).toEqual({});
    expect(runtime.services).toEqual({});
    expect(runtime.middleware).toEqual({});
    expect(runtime.routers).toEqual({});
    expect(runtime.schedulers).toEqual({});
    expect(runtime.publicDir).toBe('');
    expect(() => runtime.setAppShellNoCacheHeaders({}, 'index.html')).not.toThrow();
    expect(() => runtime.mountAuthRoutes({})).not.toThrow();
    expect(() => runtime.mountAuthV2PreParser({})).not.toThrow();
    expect(() => runtime.mountRoutes({})).not.toThrow();
    expect(() => runtime.mountImageRoutes({})).not.toThrow();
  });

  test('preserves provided singleton references', () => {
    const state = { backupExportJobs: new Map([['job', {}]]) };
    const services = { piClient: { getJson: jest.fn() } };
    const middleware = { localAuth: authDeps() };
    const runtime = createRuntimeContext({
      paths: { notesDir: 'notes' },
      state,
      services,
      middleware,
      routers: { backup: 'router' },
      schedulers: { startSchedulers: jest.fn() },
      publicDir: 'public',
      setAppShellNoCacheHeaders: jest.fn(),
      mountAuthRoutes: jest.fn(),
      mountAuthV2PreParser: jest.fn(),
      mountRoutes: jest.fn(),
      mountImageRoutes: jest.fn()
    });
    expect(runtime.state).toBe(state);
    expect(runtime.services).toBe(services);
    expect(runtime.middleware).toBe(middleware);
    expect(runtime.paths.notesDir).toBe('notes');
    expect(runtime.routers.backup).toBe('router');
    expect(runtime.schedulers.startSchedulers).toEqual(expect.any(Function));
    expect(runtime.publicDir).toBe('public');
  });

  test('leaves trustProxy undefined by default and preserves a provided value', () => {
    expect(createRuntimeContext().trustProxy).toBeUndefined();
    expect(createRuntimeContext({ trustProxy: 2 }).trustProxy).toBe(2);
    expect(createRuntimeContext({ trustProxy: 'loopback' }).trustProxy).toBe('loopback');
    expect(createRuntimeContext({ trustProxy: false }).trustProxy).toBe(false);
  });
});

describe('sensor authority group wiring', () => {
  test('lazily delegates credential deletion with the authority filesystem context', () => {
    const deleteNodeCredentialSecret = jest.fn();
    const createSensorAuthorityService = jest.fn(options => ({ options }));
    const fsImpl = {};
    let group;

    jest.isolateModules(() => {
      const actualConfig = jest.requireActual('../lib/sensor-authority-config');
      jest.doMock('../lib/sensor-authority-config', () => ({
        ...actualConfig,
        resolveSensorAuthorityConfig: jest.fn(() => ({ enabled: true, dbPath: '/auth/sensor-authority.db' }))
      }));
      jest.doMock('../lib/sensor-authority-store-v10', () => ({
        initSensorAuthorityStoreV10: jest.fn(() => ({ close: jest.fn() })),
        openSensorAuthorityRequestV10: jest.fn(() => ({
          prepare: jest.fn(() => ({ get: jest.fn(), run: jest.fn() })),
          transaction: jest.fn(() => () => ({})),
          close: jest.fn()
        }))
      }));
      jest.doMock('../lib/sensor-logical-authority-export-recovery', () => ({
        createSensorLogicalAuthorityExportRecovery: jest.fn(() => ({ recoverStartupCoordinator: jest.fn() }))
      }));
      jest.doMock('../lib/sensor-authority-store', () => ({ openSensorAuthorityStore: jest.fn() }));
      jest.doMock('../lib/services/sensor-authority', () => ({ createSensorAuthorityService }));
      jest.doMock('../lib/sensor-authority-canonical', () => ({ hashSensorPayload: jest.fn() }));
      jest.doMock('../lib/sensor-authority-credentials', () => ({ deleteNodeCredentialSecret }));
      const { createSensorAuthorityGroup } = require('../lib/server-wiring/sensor-authority-group');
      group = createSensorAuthorityGroup({ env: {}, notesDir: '/notes', authDir: '/auth', fs: fsImpl, Database: function Database() {} });
    });

    expect(deleteNodeCredentialSecret).not.toHaveBeenCalled();
    // The service always calls this with `{ credentialId }`; asserting the bare-string shape would
    // re-admit the wiring bug where every composed abort stranded its secret file on disk.
    group.service.options.deleteCredentialSecret({ credentialId: 'pending' });
    expect(deleteNodeCredentialSecret).toHaveBeenCalledWith({ authDir: '/auth', credentialId: 'pending', fs: fsImpl });
  });
});

describe('terrarium scoping middleware', () => {
  test('attaches scoped paths for explicit terrariums', () => {
    const next = jest.fn();
    const middleware = createTerrariumScopingMiddleware({
      explicitTerrariumId: () => 'primary',
      invalidTerrariumId: 'INVALID',
      getTerrariumPaths: terrarium => ({ terrarium }),
      rejectUnresolvedTerrariumScope: () => false
    });
    const req = {};
    middleware(req, makeRes(), next);
    expect(req.tPaths).toEqual({ terrarium: 'primary' });
    expect(next).toHaveBeenCalledTimes(1);
  });

  test('rejects invalid terrarium ids before resolving any scope and stops', () => {
    const next = jest.fn();
    const res = makeRes();
    const getTerrariumPaths = jest.fn(terrarium => ({ terrarium }));
    const middleware = createTerrariumScopingMiddleware({
      explicitTerrariumId: () => 'INVALID',
      invalidTerrariumId: 'INVALID',
      getTerrariumPaths,
      rejectUnresolvedTerrariumScope: (req, response) => {
        response.status(400).json({ code: 'TERRARIUM_INVALID' });
        return true;
      }
    });
    const req = {};
    middleware(req, res, next);
    // Malformed selectors are rejected before default or demo scope resolution (LB-08).
    expect(getTerrariumPaths).not.toHaveBeenCalled();
    expect(req.tPaths).toBeUndefined();
    expect(res.statusCode).toBe(400);
    expect(next).not.toHaveBeenCalled();
  });
});

describe('local auth gate middleware', () => {
  test('detects html requests and auth exemptions', () => {
    expect(wantsHtml({ headers: { accept: 'text/html,application/xhtml+xml' } })).toBe(true);
    expect(wantsHtml({ headers: {} })).toBe(false);
    expect(isLocalAuthExempt({ path: '/api/config' }, authDeps({ localAuthEnabled: () => false }))).toBe(true);
    expect(isLocalAuthExempt({ path: '/login' }, authDeps())).toBe(true);
    expect(isLocalAuthExempt({ path: '/recover' }, authDeps())).toBe(true);
    expect(isLocalAuthExempt({ path: '/accept-invite' }, authDeps())).toBe(true);
    expect(isLocalAuthExempt({ path: '/favicon.ico' }, authDeps())).toBe(true);
    expect(isLocalAuthExempt({ path: '/favicon.svg' }, authDeps())).toBe(true);
    expect(isLocalAuthExempt({ path: '/favicon-32x32.png' }, authDeps())).toBe(false);
    expect(isLocalAuthExempt({ path: '/assets/brand/gaia-compact.svg' }, authDeps())).toBe(false);
    expect(isLocalAuthExempt({ path: '/api/auth/status' }, authDeps())).toBe(true);
    expect(isLocalAuthExempt({ path: '/api/auth/invitations/accept' }, authDeps({
      localAuthApiPaths: new Set(['/api/auth/invitations/accept'])
    }))).toBe(true);
    expect(isLocalAuthExempt({ path: '/style-guide' }, authDeps({ localAuthStyleguideBypass: () => true }))).toBe(true);
    expect(isLocalAuthExempt({ path: '/style-guide' }, authDeps())).toBe(false);
  });

  test('always exposes only the passkey sign-in module tree to unauthenticated GET and HEAD', () => {
    const constants = createRuntimeConstants({ rootDir: path.join(__dirname, '..'), env: { NOTES_DIR: '/tmp/ui-review-auth-test-notes' } });
    expect(constants.LOCAL_AUTH_PRE_AUTH_ASSET_PATHS).toEqual(PRE_AUTH_ASSET_PATHS);
    for (const assetPath of PRE_AUTH_ASSET_PATHS) {
      expect(isLocalAuthExempt({ path: assetPath, method: 'GET' }, authDeps())).toBe(true);
      expect(isLocalAuthExempt({ path: assetPath, method: 'HEAD' }, authDeps())).toBe(true);
      expect(isLocalAuthExempt({ path: assetPath, method: 'POST' }, authDeps())).toBe(false);
    }
    for (const unrelatedPath of [
      '/app.js',
      '/app/domain/passkey-registration.js',
      '/vendor/simplewebauthn-browser/unlisted.js',
      '/assets/brand/gaia-compact.svg'
    ]) {
      expect(isLocalAuthExempt({ path: unrelatedPath, method: 'GET' }, authDeps())).toBe(false);
    }
    const missingAssetSet = authDeps();
    delete missingAssetSet.localAuthPreAuthAssetPaths;
    expect(isLocalAuthExempt({ path: '/app/domain/passkey-signin.js', method: 'GET' }, missingAssetSet)).toBe(false);
    expect(isLocalAuthExempt({ path: '/app/domain/passkey-signin.js', method: 'GET' }, authDeps({
      localAuthPreAuthAssetPaths: null
    }))).toBe(false);
  });

  test('allows disabled auth and attaches authenticated sessions', () => {
    const disabledNext = jest.fn();
    createLocalAuthGate(authDeps({ localAuthEnabled: () => false }))({ path: '/api/config', headers: {}, method: 'GET' }, makeRes(), disabledNext);
    expect(disabledNext).toHaveBeenCalledTimes(1);

    const next = jest.fn();
    const session = { user: { id: 'u1' }, session: { id: 's1' } };
    const req = { path: '/api/config', headers: {}, method: 'GET' };
    createLocalAuthGate(authDeps({ getLocalAuthService: () => ({ sessionFromRequest: () => session }) }))(req, makeRes(), next);
    expect(req.auth).toEqual(session);
    expect(next).toHaveBeenCalledTimes(1);
  });

  test('marks only the exact unauthenticated SVG favicon response no-store', () => {
    const next = jest.fn();
    const faviconRes = makeRes();
    createLocalAuthGate(authDeps())({ path: '/favicon.svg', headers: {}, method: 'GET' }, faviconRes, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(faviconRes.headers['cache-control']).toBe('no-store, max-age=0');

    const icoRes = makeRes();
    createLocalAuthGate(authDeps())({ path: '/favicon.ico', headers: {}, method: 'GET' }, icoRes, next);
    expect(icoRes.headers['cache-control']).toBeUndefined();
  });

  test('returns JSON auth failures for API and non-browser unsafe requests', () => {
    const apiRes = makeRes();
    createLocalAuthGate(authDeps())({ path: '/api/config', headers: {}, method: 'GET' }, apiRes, jest.fn());
    expect(apiRes.statusCode).toBe(401);
    expect(apiRes.body).toEqual(AUTH_REQUIRED_PAYLOAD);

    const postRes = makeRes();
    createLocalAuthGate(authDeps())({ path: '/settings', headers: {}, method: 'POST' }, postRes, jest.fn());
    expect(postRes.statusCode).toBe(401);
    expect(postRes.body).toEqual(AUTH_REQUIRED_PAYLOAD);
    const assignmentRes=makeRes();createLocalAuthGate(authDeps())({path:'/api/sensors/map',headers:{},method:'PUT'},assignmentRes,jest.fn());expect(assignmentRes.headers['cache-control']).toBe('no-store');
  });

  test('returns readiness-aware 503 before protected auth routes reach session lookup', () => {
    const service = { humanAuthAvailable: () => false, sessionFromRequest: jest.fn() };
    const apiRes = makeRes();
    createLocalAuthGate(authDeps({ getLocalAuthService: () => service }))(
      { path: '/api/auth-v2/passkey/registration/options', headers: {}, method: 'POST' }, apiRes, jest.fn());
    expect(apiRes.statusCode).toBe(503); expect(apiRes.body.code).toBe('AUTH_RECOVERY_REQUIRED');
    expect(service.sessionFromRequest).not.toHaveBeenCalled();
    const htmlRes = makeRes();
    createLocalAuthGate(authDeps({ getLocalAuthService: () => service }))(
      { path: '/settings', headers: { accept: 'text/html' }, method: 'GET' }, htmlRes, jest.fn());
    expect(htmlRes.redirectedTo).toBe('/login');
  });

  test('redirects unauthenticated browser document requests to login', () => {
    for (const req of [
      { path: '/', headers: {}, method: 'GET' },
      { path: '/', headers: {}, method: 'HEAD' },
      { path: '/settings', headers: { accept: 'text/html' }, method: 'POST' }
    ]) {
      const res = makeRes();
      createLocalAuthGate(authDeps())(req, res, jest.fn());
      expect(res.redirectedTo).toBe('/login');
    }
  });
});

test('assignment paths receive no-store before JSON parsing and mutation guards',async()=>{const {runtime}=makeRuntime(),app=createApp(runtime);let response=await request(app).put('/api/sensors/map').set('Content-Type','application/json').send('{');expect(response.status).toBe(400);expect(response.headers['cache-control']).toBe('no-store');response=await request(app).put('/api/sensors/map').set('Content-Type','application/json').set('Origin','https://evil.example').send('{}');expect(response.status).toBe(403);expect(response.headers['cache-control']).toBe('no-store');});

test('logical-series import route handles parser size errors and invalid input with no-store in createApp', async () => {
  const { runtime } = makeRuntime();
  const app = createApp(runtime);

  // Oversized payload (> 1MB) on apply route
  const bigBuffer = Buffer.alloc(1048577, 0x20);
  let res = await request(app)
    .post('/api/sensors/logical-series/import/apply')
    .set('Content-Type', 'application/json')
    .send(bigBuffer);
  expect(res.status).toBe(400);
  expect(res.headers['cache-control']).toBe('no-store');
  expect(res.body.code).toBe('SENSOR_LOGICAL_IMPORT_SIZE_EXCEEDED');

  // Oversized payload on base raw import route with octet-stream
  const rawRes = await request(app)
    .post('/api/sensors/logical-series/import')
    .set('Content-Type', 'application/octet-stream')
    .send(bigBuffer);
  expect(rawRes.status).toBe(400);
  expect(rawRes.headers['cache-control']).toBe('no-store');
  expect(rawRes.body.code).toBe('SENSOR_LOGICAL_IMPORT_SIZE_EXCEEDED');
});

describe('createApp', () => {
  beforeEach(resetPublicDir);

  test('serves only the exact SVG favicon through enabled Local Auth', async () => {
    const { runtime } = makeRuntime({ middleware: {
      terrariumScoping: { explicitTerrariumId: () => null, invalidTerrariumId: 'INVALID', getTerrariumPaths: () => ({}), rejectUnresolvedTerrariumScope: () => false },
      localAuth: authDeps(), authorization: { localAuthEnabled: () => true }, aiExecutionPolicy: {}
    } });
    fs.writeFileSync(path.join(publicDir, 'favicon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
    fs.writeFileSync(path.join(publicDir, 'favicon.ico'), 'ico');
    fs.writeFileSync(path.join(publicDir, 'favicon-32x32.png'), 'png');
    const app = createApp(runtime);

    const svg = await request(app).get('/favicon.svg');
    expect(svg.status).toBe(200);
    expect(svg.headers['cache-control']).toBe('no-store, max-age=0');
    expect((await request(app).get('/favicon.ico')).status).toBe(200);
    expect((await request(app).get('/favicon-32x32.png')).headers.location).toBe('/login');
    expect((await request(app).get('/assets/brand/gaia-compact.svg')).headers.location).toBe('/login');
  });

  test('serves the exact pre-auth passkey module assets while protecting unrelated static files', async () => {
    const { runtime } = makeRuntime({ middleware: {
      terrariumScoping: { explicitTerrariumId: () => null, invalidTerrariumId: 'INVALID', getTerrariumPaths: () => ({}), rejectUnresolvedTerrariumScope: () => false },
      localAuth: authDeps(), authorization: { localAuthEnabled: () => true }, aiExecutionPolicy: {}
    } });
    const modulePath = path.join(publicDir, 'app', 'domain', 'passkey-signin.js');
    const vendorPath = path.join(publicDir, 'vendor', 'simplewebauthn-browser', 'index.js');
    fs.mkdirSync(path.dirname(modulePath), { recursive: true });
    fs.mkdirSync(path.dirname(vendorPath), { recursive: true });
    fs.writeFileSync(modulePath, 'export const publicModule = true;', 'utf8');
    fs.writeFileSync(vendorPath, 'export const publicVendorModule = true;', 'utf8');
    fs.writeFileSync(path.join(publicDir, 'app.js'), 'export const protectedShell = true;', 'utf8');
    const app = createApp(runtime);

    expect((await request(app).get('/app/domain/passkey-signin.js')).status).toBe(200);
    expect((await request(app).get('/vendor/simplewebauthn-browser/index.js')).status).toBe(200);
    expect((await request(app).get('/app.js')).headers.location).toBe('/login');
    expect((await request(app).head('/app/domain/passkey-signin.js')).status).toBe(200);
    expect((await request(app).post('/app/domain/passkey-signin.js')).status).toBe(401);
  });

  test('does not require an optional machine-route mount and supports null', async () => {
    const { runtime } = makeRuntime({ mountMachineRoutes: undefined });
    const response = await request(createApp(runtime)).get('/login');
    expect(response.status).toBe(200);
    expect(response.text).toBe('login page');

    const noMachineRuntime = Object.assign({}, makeRuntime().runtime, { mountMachineRoutes: null });
    expect(createApp(noMachineRuntime)).toBeDefined();
  });

  test('mounts machine routes before browser middleware and passes app and runtime', async () => {
    const calls = [];
    const mountMachineRoutes = jest.fn(app => app.use('/api/node', (_req, res) => { calls.push('machine'); res.status(200).json({ machine: true }); }));
    const { runtime } = makeRuntime({
      mountMachineRoutes,
      mountRoutes: app => app.use((_req, _res, next) => { calls.push('browser'); next(); })
    });
    const app = createApp(runtime);
    expect(mountMachineRoutes).toHaveBeenCalledWith(app, runtime);
    const response = await request(app).get('/api/node/v1/sensor-batches');
    expect(response.status).toBe(200); expect(response.body).toEqual({ machine: true }); expect(calls).toEqual(['machine']);
  });

  test('falls back to default static router video and render-state callbacks when services are omitted', async () => {
    const { runtime } = makeRuntime({
      services: {
        diagnosticsLogger: { info: jest.fn(), error: jest.fn() },
        isActiveDemoSession: jest.fn(() => false),
        findLatestGeneratedTimelapseVideo: undefined,
        getRenderState: undefined
      }
    });
    const app = createApp(runtime);
    expect(app).toBeDefined();

    const tlRes = await request(app).get('/timelapse.mp4');
    expect(tlRes.status).toBe(404);
  });

  test('leaves Express trust proxy at its default (false) when runtime.trustProxy is undefined', () => {
    const { runtime } = makeRuntime();
    expect(runtime.trustProxy).toBeUndefined();
    const app = createApp(runtime);
    expect(app.get('trust proxy fn')(undefined, 0)).toBe(false);
  });

  test('applies runtime.trustProxy to the Express trust proxy setting when defined', () => {
    const numeric = createApp(makeRuntime({ trustProxy: 1 }).runtime);
    expect(numeric.get('trust proxy')).toBe(1);

    const preset = createApp(makeRuntime({ trustProxy: 'loopback' }).runtime);
    expect(preset.get('trust proxy')).toBe('loopback');

    const enabled = createApp(makeRuntime({ trustProxy: true }).runtime);
    expect(enabled.get('trust proxy fn')(undefined, 0)).toBe(true);
  });

  test('applies shared middleware before mounted routes and preserves JSON handling', async () => {
    const { runtime } = makeRuntime();
    const app = createApp(runtime);
    const response = await request(app)
      .post('/api/echo?terrarium=secondary')
      .send({ ok: true });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ body: { ok: true }, tPaths: { scoped: 'secondary' } });
    expect((await request(app).get('/login')).text).toBe('login page');
  });

  test('mounts the auth v2 pre-parser before JSON parsing so the probe never reads a body', async () => {
    const preParserCalls = [];
    const { runtime } = makeRuntime({
      mountAuthV2PreParser: (app) => {
        app.use((req, res, next) => {
          preParserCalls.push({ path: req.path, method: req.method });
          next();
        });
      }
    });
    const app = createApp(runtime);

    await request(app).post('/api/echo').send({ ok: true }).expect(200);
    expect(preParserCalls).toEqual([{ path: '/api/echo', method: 'POST' }]);
  });

  test('captures scoped HTTP metadata but drops requests that finish before demo scope is known', async () => {
    const ring = createDiagnosticsLogRing();
    const diagnosticsLogger = createDiagnosticsLogger({
      ring,
      underlying: { info: jest.fn() }
    });
    const { runtime } = makeRuntime({ services: { diagnosticsLogger } });
    const app = createApp(runtime);

    await request(app).post('/api/echo').send({ ok: true }).expect(200);
    expect(ring.snapshot()).toEqual([
      expect.objectContaining({
        scope: 'http',
        message: expect.stringMatching(/^POST \/api\/echo -> 200 \(\d+ms\)$/)
      })
    ]);

    await request(app)
      .post('/api/echo')
      .set('Host', 'terrarium.local')
      .set('Origin', 'https://evil.example')
      .send({ ok: true })
      .expect(403);
    expect(ring.stats().count).toBe(1);
  });

  test('keeps apiMutationGuard app-level before mounted mutating API routes', async () => {
    const { runtime } = makeRuntime();
    const response = await request(createApp(runtime))
      .post('/api/echo')
      .set('Host', 'terrarium.local')
      .set('Origin', 'https://evil.example')
      .send({ ok: true });

    expect(response.status).toBe(403);
    expect(response.body.error).toMatch(/Cross-origin/);
  });

  test('retired safety policy does not intercept routes; image routes still precede static assets', async () => {
    const blockedRuntime = makeRuntime({
      middleware: {
        terrariumScoping: {
          explicitTerrariumId: () => 'primary',
          invalidTerrariumId: 'INVALID',
          getTerrariumPaths: terrarium => ({ scoped: terrarium }),
          rejectUnresolvedTerrariumScope: () => false
        },
        localAuth: authDeps({ localAuthEnabled: () => false }),
        authorization: { localAuthEnabled: () => false },
        aiExecutionPolicy: {
          evaluateAiExecutionPolicy: () => ({
            allowed: false,
            reason: 'safety_acceptance_required',
            safety: { accepted: false },
            betaPrivacyConsent: { accepted: true }
          }),
          safetyAcceptancePayload: acceptance => ({ accepted: acceptance.accepted }),
          betaPrivacyConsentPayload: consent => ({ accepted: consent.accepted })
        }
      }
    }).runtime;
    const app = createApp(blockedRuntime);

    const blocked = await request(app).post('/api/care-sheet/generate').send({ species: 'Example' });
    expect(blocked.status).toBe(200);
    expect(blocked.body).toEqual({ generated: true });

    const image = await request(app).get('/api/images/ping');
    expect(image.status).toBe(200);
    expect(image.body).toEqual({ imageRoute: true });
  });

  test('retired beta privacy consent policy does not intercept routes', async () => {
    const blockedRuntime = makeRuntime({
      middleware: {
        terrariumScoping: {
          explicitTerrariumId: () => 'primary',
          invalidTerrariumId: 'INVALID',
          getTerrariumPaths: terrarium => ({ scoped: terrarium }),
          rejectUnresolvedTerrariumScope: () => false
        },
        localAuth: authDeps({ localAuthEnabled: () => false }),
        authorization: { localAuthEnabled: () => false },
        aiExecutionPolicy: {
          evaluateAiExecutionPolicy: () => ({
            allowed: false,
            reason: 'beta_privacy_consent_required',
            safety: { accepted: true },
            betaPrivacyConsent: { accepted: false, withdrawn_at: '2026-01-01T00:00:00.000Z' }
          }),
          safetyAcceptancePayload: acceptance => ({ accepted: acceptance.accepted }),
          betaPrivacyConsentPayload: consent => ({ accepted: consent.accepted, withdrawn_at: consent.withdrawn_at })
        }
      }
    }).runtime;
    const app = createApp(blockedRuntime);

    const blocked = await request(app).post('/api/care-sheet/generate').send({ species: 'Example' });
    expect(blocked.status).toBe(200);
    expect(blocked.body).toEqual({ generated: true });

    const image = await request(app).get('/api/images/ping');
    expect(image.status).toBe(200);
  });

  test('serves static assets, style guide, and SPA fallback with app-shell cache headers', async () => {
    const { runtime, headersSeen } = makeRuntime();
    const app = createApp(runtime);

    const staticAsset = await request(app).get('/components.js');
    expect(staticAsset.status).toBe(200);
    expect(staticAsset.headers['cache-control']).toBe('no-store, max-age=0');

    const styleGuide = await request(app).get('/style-guide');
    expect(styleGuide.status).toBe(200);
    expect(styleGuide.text).toContain('Style Guide');
    expect(styleGuide.headers['cache-control']).toBe('no-store, max-age=0');

    const spa = await request(app).get('/unknown/client/path');
    expect(spa.status).toBe(200);
    expect(spa.text).toContain('App Shell');
    expect(spa.headers['cache-control']).toBe('no-store, max-age=0');
    expect(headersSeen).toEqual(expect.arrayContaining(['components.js', 'style-guide.html', 'index.html']));
  });
});
