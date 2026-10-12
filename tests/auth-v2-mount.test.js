'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const request = require('supertest');
const { createApp } = require('../lib/create-app');
const {
  AUTH_V2_PROBE_PATH,
  AUTH_V2_PASSKEY_CAPABILITY_PATH,
  AUTH_V2_LEGACY_MIGRATION_BLOCKED_CODE,
  isAuthV2Enabled,
  isLegacyMigrationReady,
  createMountAuthV2PreParser
} = require('../lib/auth-v2/auth-v2-mount');

function makeApp(deps = {}) {
  const app = express();
  createMountAuthV2PreParser({
    importImpl: () => Promise.resolve({ createAuthV2Adapter: () => ({ kind: 'adapter' }) }),
    stageLegacyMigration: () => Promise.resolve({ status: 'AUTH_V2_LEGACY_MIGRATION_SKIPPED' }),
    notesDir: '/tmp/notes',
    ...deps
  })(app, deps.runtime);
  app.use((req, res) => res.status(200).json({ fallthrough: true }));
  return app;
}

describe('isAuthV2Enabled', () => {
  test('only the exact string "1" enables the flag', () => {
    expect(isAuthV2Enabled({ AUTH_V2_ENABLED: '1' })).toBe(true);
    expect(isAuthV2Enabled({ AUTH_V2_ENABLED: 'true' })).toBe(false);
    expect(isAuthV2Enabled({ AUTH_V2_ENABLED: 'yes' })).toBe(false);
    expect(isAuthV2Enabled({ AUTH_V2_ENABLED: ' 1' })).toBe(false);
    expect(isAuthV2Enabled({ AUTH_V2_ENABLED: '0' })).toBe(false);
    expect(isAuthV2Enabled({ AUTH_V2_ENABLED: '' })).toBe(false);
    expect(isAuthV2Enabled({})).toBe(false);
    expect(isAuthV2Enabled(null)).toBe(false);
    expect(isAuthV2Enabled(undefined)).toBe(false);
  });
});

describe('createMountAuthV2PreParser', () => {
  test('disabled flag returns a no-op and does not register the probe', async () => {
    const importImpl = jest.fn(() => Promise.resolve({
      createAuthV2Adapter: () => ({ kind: 'adapter' })
    }));
    const app = makeApp({ env: { AUTH_V2_ENABLED: '0' }, importImpl });
    const response = await request(app).get(AUTH_V2_PROBE_PATH);
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ fallthrough: true });
    expect(importImpl).not.toHaveBeenCalled();
  });

  test('default deps disable the probe without an env object', () => {
    const mount = createMountAuthV2PreParser();
    expect(() => mount(express())).not.toThrow();
  });

  test('enabled flag registers a GET/HEAD readiness probe', async () => {
    const importImpl = jest.fn(() => Promise.resolve({
      createAuthV2Adapter: () => ({ kind: 'adapter' })
    }));
    const app = makeApp({ env: { AUTH_V2_ENABLED: '1' }, importImpl });

    const get = await request(app).get(AUTH_V2_PROBE_PATH);
    expect(get.status).toBe(200);
    expect(get.body).toEqual({ ok: true });
    expect(get.headers['cache-control']).toBe('no-store');

    const head = await request(app).head(AUTH_V2_PROBE_PATH);
    expect(head.status).toBe(200);
    expect(head.headers['cache-control']).toBe('no-store');
    expect(head.text || '').toBe('');

    expect(importImpl).toHaveBeenCalledTimes(1);
    expect(importImpl).toHaveBeenCalledWith('./auth-v2-adapter.mjs');
  });

  test('non-GET/HEAD requests fail closed with a sanitized 405', async () => {
    const app = makeApp({ env: { AUTH_V2_ENABLED: '1' } });
    const disallowed = ['POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'];

    for (const method of disallowed) {
      const response = await request(app)[method.toLowerCase()](AUTH_V2_PROBE_PATH);
      expect(response.status).toBe(405);
      expect(response.body).toEqual({
        error: 'Method not allowed',
        code: 'AUTH_V2_METHOD_NOT_ALLOWED'
      });
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.headers['allow']).toBe('GET, HEAD');
    }
  });

  test('adapter import failures return a sanitized 503 without stack or path data', async () => {
    const sensitiveError = new Error('sensitive native module path /tmp/native.node');
    sensitiveError.code = 'MODULE_NOT_FOUND';
    const logger = { error: jest.fn() };
    const importImpl = jest.fn(() => Promise.reject(sensitiveError));
    const app = makeApp({
      env: { AUTH_V2_ENABLED: '1' },
      importImpl,
      logger
    });

    const response = await request(app).get(AUTH_V2_PROBE_PATH);
    expect(response.status).toBe(503);
    expect(response.body).toEqual({
      error: 'Auth v2 unavailable',
      code: 'AUTH_V2_UNAVAILABLE'
    });
    expect(response.headers['cache-control']).toBe('no-store');
    expect(JSON.stringify(response.body)).not.toContain('/tmp/native');
    expect(JSON.stringify(response.body)).not.toContain('MODULE_NOT_FOUND');
    expect(logger.error).toHaveBeenCalledWith('[auth-v2] adapter load failed:', 'MODULE_NOT_FOUND');

    const retry = await request(app).get(AUTH_V2_PROBE_PATH);
    expect(retry.status).toBe(503);
    expect(retry.body).toEqual({
      error: 'Auth v2 unavailable',
      code: 'AUTH_V2_UNAVAILABLE'
    });
    expect(importImpl).toHaveBeenCalledTimes(1);
  });

  test('logs UNKNOWN_ERROR when the adapter failure carries no identifiable code', async () => {
    const logger = { error: jest.fn() };
    const app = makeApp({
      env: { AUTH_V2_ENABLED: '1' },
      importImpl: () => Promise.reject({ weird: true }),
      logger
    });

    const response = await request(app).get(AUTH_V2_PROBE_PATH);
    expect(response.status).toBe(503);
    expect(logger.error).toHaveBeenCalledWith('[auth-v2] adapter load failed:', 'UNKNOWN_ERROR');
  });

  test('logs the error name when the adapter failure has no code', async () => {
    const logger = { error: jest.fn() };
    const app = makeApp({
      env: { AUTH_V2_ENABLED: '1' },
      importImpl: () => Promise.reject({ name: 'ValidationError' }),
      logger
    });

    const response = await request(app).get(AUTH_V2_PROBE_PATH);
    expect(response.status).toBe(503);
    expect(logger.error).toHaveBeenCalledWith('[auth-v2] adapter load failed:', 'ValidationError');
  });

  test('only the exact probe path is intercepted; other paths fall through', async () => {
    const app = makeApp({ env: { AUTH_V2_ENABLED: '1' } });
    const response = await request(app).get('/api/auth-v2/other');
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ fallthrough: true });
  });

  test('does not interfere with Local Auth public paths', async () => {
    const app = makeApp({ env: { AUTH_V2_ENABLED: '1' } });
    const response = await request(app).get('/api/auth/status');
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ fallthrough: true });
  });

  test('concurrent probe requests share one adapter load attempt', async () => {
    const deferred = { resolve: null };
    const importImpl = jest.fn(() => new Promise((resolve) => { deferred.resolve = resolve; }));
    const app = makeApp({ env: { AUTH_V2_ENABLED: '1' }, importImpl });

    const pending = Promise.all([
      request(app).get(AUTH_V2_PROBE_PATH),
      request(app).get(AUTH_V2_PROBE_PATH)
    ]);

    while (typeof deferred.resolve !== 'function') {
      await new Promise(resolve => setImmediate(resolve));
    }
    deferred.resolve({ createAuthV2Adapter: () => ({ kind: 'adapter' }) });
    const [first, second] = await pending;
    expect(importImpl).toHaveBeenCalledTimes(1);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
  });

  test('logs and returns 503 when legacy migration staging throws after adapter init', async () => {
    const logger = { error: jest.fn(), info: jest.fn() };
    const stageLegacyMigration = () => { throw new Error('staging crashed'); };
    const app = makeApp({
      env: { AUTH_V2_ENABLED: '1' },
      logger,
      stageLegacyMigration
    });

    const response = await request(app).get(AUTH_V2_PROBE_PATH);
    expect(response.status).toBe(503);
    expect(response.body).toEqual({
      error: 'Auth v2 unavailable',
      code: AUTH_V2_LEGACY_MIGRATION_BLOCKED_CODE
    });
    expect(logger.error).toHaveBeenCalledWith('[auth-v2] legacy migration staging failed:', 'Error');
  });

  test('logs UNKNOWN_ERROR when staging throws an unidentifiable error', async () => {
    const logger = { error: jest.fn(), info: jest.fn() };
    const stageLegacyMigration = () => { throw {}; };
    const app = makeApp({
      env: { AUTH_V2_ENABLED: '1' },
      logger,
      stageLegacyMigration
    });

    const response = await request(app).get(AUTH_V2_PROBE_PATH);
    expect(response.status).toBe(503);
    expect(response.body).toEqual({
      error: 'Auth v2 unavailable',
      code: AUTH_V2_LEGACY_MIGRATION_BLOCKED_CODE
    });
    expect(logger.error).toHaveBeenCalledWith('[auth-v2] legacy migration staging failed:', 'UNKNOWN_ERROR');
  });

  test('returns 503 AUTH_V2_LEGACY_MIGRATION_BLOCKED when staging reports STAGED', async () => {
    const app = makeApp({
      env: { AUTH_V2_ENABLED: '1' },
      stageLegacyMigration: () => Promise.resolve({
        status: 'AUTH_V2_LEGACY_MIGRATION_STAGED',
        migrationStatus: AUTH_V2_LEGACY_MIGRATION_BLOCKED_CODE
      })
    });

    const response = await request(app).get(AUTH_V2_PROBE_PATH);
    expect(response.status).toBe(503);
    expect(response.body).toEqual({
      error: 'Auth v2 unavailable',
      code: AUTH_V2_LEGACY_MIGRATION_BLOCKED_CODE
    });
    expect(response.headers['cache-control']).toBe('no-store');
  });

  test('returns 503 AUTH_V2_LEGACY_MIGRATION_BLOCKED when staging reports BLOCKED', async () => {
    const app = makeApp({
      env: { AUTH_V2_ENABLED: '1' },
      stageLegacyMigration: () => Promise.resolve({
        status: AUTH_V2_LEGACY_MIGRATION_BLOCKED_CODE,
        reason: 'Migration blocked.'
      })
    });

    const response = await request(app).get(AUTH_V2_PROBE_PATH);
    expect(response.status).toBe(503);
    expect(response.body).toEqual({
      error: 'Auth v2 unavailable',
      code: AUTH_V2_LEGACY_MIGRATION_BLOCKED_CODE
    });
    expect(response.headers['cache-control']).toBe('no-store');
  });

  test('returns 200 when staging reports SOURCE_ABSENT', async () => {
    const app = makeApp({
      env: { AUTH_V2_ENABLED: '1' },
      stageLegacyMigration: () => Promise.resolve({
        status: 'AUTH_V2_LEGACY_MIGRATION_SOURCE_ABSENT',
        reason: 'No local-auth.json state exists.'
      })
    });

    const response = await request(app).get(AUTH_V2_PROBE_PATH);
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ ok: true });
  });

  test('returns 503 when staging reports BLOCKED from current staging', async () => {
    const app = makeApp({
      env: { AUTH_V2_ENABLED: '1' },
      stageLegacyMigration: () => Promise.resolve({
        status: AUTH_V2_LEGACY_MIGRATION_BLOCKED_CODE,
        reason: 'Source fingerprint unchanged; staged legacy migration remains blocked.'
      })
    });

    const response = await request(app).get(AUTH_V2_PROBE_PATH);
    expect(response.status).toBe(503);
    expect(response.body).toEqual({
      error: 'Auth v2 unavailable',
      code: AUTH_V2_LEGACY_MIGRATION_BLOCKED_CODE
    });
  });

  test('isLegacyMigrationReady recognizes only safe migration statuses', () => {
    expect(isLegacyMigrationReady({ status: 'AUTH_V2_LEGACY_MIGRATION_SOURCE_ABSENT' })).toBe(true);
    expect(isLegacyMigrationReady({ status: 'AUTH_V2_LEGACY_MIGRATION_SKIPPED' })).toBe(true);
    expect(isLegacyMigrationReady({ status: 'AUTH_V2_LEGACY_MIGRATION_STAGED' })).toBe(false);
    expect(isLegacyMigrationReady({ status: AUTH_V2_LEGACY_MIGRATION_BLOCKED_CODE })).toBe(false);
    expect(isLegacyMigrationReady({ status: 'AUTH_V2_LEGACY_MIGRATION_NOOP' })).toBe(false);
    expect(isLegacyMigrationReady({ status: 'unknown' })).toBe(false);
    expect(isLegacyMigrationReady(null)).toBe(false);
    expect(isLegacyMigrationReady(undefined)).toBe(false);
  });

  test('waits for async $context before returning 200 and caches the adapter', async () => {
    let resolveContext;
    const contextPromise = new Promise((resolve) => { resolveContext = resolve; });
    const adapter = { kind: 'adapter', $context: contextPromise };
    const createAuthV2Adapter = jest.fn(() => adapter);
    const importImpl = jest.fn(() => Promise.resolve({ createAuthV2Adapter }));
    const app = makeApp({ env: { AUTH_V2_ENABLED: '1' }, importImpl });

    const pending = request(app).get(AUTH_V2_PROBE_PATH);
    pending.then(() => {});
    let ticks = 0;
    while (importImpl.mock.calls.length === 0 && ticks < 20) {
      await new Promise(resolve => setImmediate(resolve));
      ticks++;
    }
    if (importImpl.mock.calls.length === 0) {
      resolveContext({ initialized: true });
    }
    expect(importImpl).toHaveBeenCalledTimes(1);
    resolveContext({ initialized: true });
    const response = await pending;

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ ok: true });

    const cached = await request(app).get(AUTH_V2_PROBE_PATH);
    expect(cached.status).toBe(200);
    expect(importImpl).toHaveBeenCalledTimes(1);
  });

  test('async $context rejection is caught by sanitized 503 with no unhandled rejection', async () => {
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);

    let rejectContext;
    const contextPromise = new Promise((_resolve, reject) => { rejectContext = reject; });
    try {
      const logger = { error: jest.fn() };
      const importImpl = jest.fn(() => Promise.resolve({
        createAuthV2Adapter: () => ({ kind: 'adapter', $context: contextPromise })
      }));
      const app = makeApp({ env: { AUTH_V2_ENABLED: '1' }, importImpl, logger });

      const pending = request(app).get(AUTH_V2_PROBE_PATH);
      pending.then(() => {});
      let ticks = 0;
      while (importImpl.mock.calls.length === 0 && ticks < 20) {
        await new Promise(resolve => setImmediate(resolve));
        ticks++;
      }
      if (importImpl.mock.calls.length === 0) {
        rejectContext(new Error('init failed'));
      }
      rejectContext(new Error('init failed'));
      const response = await pending;

      expect(response.status).toBe(503);
      expect(response.body).toEqual({ error: 'Auth v2 unavailable', code: 'AUTH_V2_UNAVAILABLE' });
      expect(logger.error).toHaveBeenCalledWith('[auth-v2] adapter load failed:', expect.any(String));

      const retry = await request(app).get(AUTH_V2_PROBE_PATH);
      expect(retry.status).toBe(503);
      expect(importImpl).toHaveBeenCalledTimes(1);

      await new Promise(resolve => setImmediate(resolve));
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

describe('createApp auth v2 integration', () => {
  let integrationPublicDir;

  beforeAll(() => {
    integrationPublicDir = fs.mkdtempSync(path.join(os.tmpdir(), 'auth-v2-mount-public-'));
    fs.writeFileSync(path.join(integrationPublicDir, 'index.html'), '<!doctype html><title>App Shell</title>', 'utf8');
  });

  afterAll(() => {
    if (integrationPublicDir) {
      fs.rmSync(integrationPublicDir, { recursive: true, force: true });
    }
  });

  function makeIntegrationRuntime(overrides = {}) {
    return {
      publicDir: integrationPublicDir,
      paths: { defaultTimelapseVideoPath: '' },
      setAppShellNoCacheHeaders: () => {},
      mountAuthRoutes: (app) => {
        app.get('/api/auth/status', (req, res) => res.json({ localAuth: true }));
      },
      mountRoutes: (app) => {
        app.post('/api/echo', (req, res) => res.json({ body: req.body }));
      },
      mountImageRoutes: () => {},
      services: {
        diagnosticsLogger: { info: jest.fn() },
        isActiveDemoSession: () => false,
        findLatestGeneratedTimelapseVideo: () => null,
        getRenderState: () => ({})
      },
      middleware: {
        terrariumScoping: {
          explicitTerrariumId: () => 'primary',
          invalidTerrariumId: 'INVALID',
          getTerrariumPaths: terrarium => ({ scoped: terrarium }),
          rejectUnresolvedTerrariumScope: () => false
        },
        localAuth: {
          getLocalAuthService: () => ({ sessionFromRequest: () => null }),
          localAuthEnabled: () => false,
          localAuthApiPaths: new Set(),
          localAuthStyleguideBypass: () => false,
          localAuthStyleguidePaths: new Set()
        },
        aiExecutionPolicy: {
          evaluateAiExecutionPolicy: () => ({
            allowed: true,
            reason: null,
            safety: { accepted: true },
            betaPrivacyConsent: { accepted: true }
          }),
          safetyAcceptancePayload: acceptance => ({ accepted: acceptance.accepted }),
          betaPrivacyConsentPayload: consent => ({ accepted: consent.accepted })
        },
        arcadiaScopePolicy: {
          explicitTerrariumId: () => 'primary',
          invalidTerrariumId: 'INVALID',
          isDemoTerrariumId: () => false,
          resolveDemoScope: () => ({}),
          resolveDemoSessionPolicy: () => ({})
        }
      },
      ...overrides
    };
  }

  test('AUTH_V2_ENABLED=1 preserves Local Auth behavior while v2 probe works', async () => {
    const runtime = makeIntegrationRuntime({
      mountAuthV2PreParser: createMountAuthV2PreParser({
        env: { AUTH_V2_ENABLED: '1' },
        importImpl: () => Promise.resolve({
          createAuthV2Adapter: () => ({ kind: 'adapter' })
        })
      })
    });
    const app = createApp(runtime);

    const status = await request(app).get('/api/auth/status');
    expect(status.status).toBe(200);
    expect(status.body).toEqual({ localAuth: true });

    const probe = await request(app).get(AUTH_V2_PROBE_PATH);
    expect(probe.status).toBe(200);
    expect(probe.body).toEqual({ ok: true });
    expect(probe.headers['cache-control']).toBe('no-store');
  });

  test('the v2 pre-parser seam sees req.body undefined before JSON parsing', async () => {
    const observed = [];
    const runtime = makeIntegrationRuntime({
      mountAuthV2PreParser: (app) => {
        app.use((req, res, next) => {
          if (req.path === AUTH_V2_PROBE_PATH) {
            observed.push({ method: req.method, body: req.body });
          }
          next();
        });
        createMountAuthV2PreParser({
          env: { AUTH_V2_ENABLED: '1' },
          importImpl: () => Promise.resolve({
            createAuthV2Adapter: () => ({ kind: 'adapter' })
          })
        })(app);
      }
    });
    const app = createApp(runtime);

    await request(app).post(AUTH_V2_PROBE_PATH).send({ ok: true }).expect(405);
    expect(observed).toEqual([{ method: 'POST', body: undefined }]);
  });
});

describe('passkey capability endpoint', () => {
  test('disabled flag does not register the capability path', async () => {
    const app = makeApp({ env: { AUTH_V2_ENABLED: '0' } });
    const response = await request(app).get(AUTH_V2_PASSKEY_CAPABILITY_PATH);
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ fallthrough: true });
  });

  test('reports passkeys eligible on a secure HTTPS origin without touching the adapter', async () => {
    const importImpl = jest.fn(() => Promise.resolve({ createAuthV2Adapter: () => ({ kind: 'adapter' }) }));
    const app = makeApp({ env: { AUTH_V2_ENABLED: '1', BETTER_AUTH_BASE_URL: 'https://terrarium.example.com' }, importImpl });

    const get = await request(app).get(AUTH_V2_PASSKEY_CAPABILITY_PATH);
    expect(get.status).toBe(200);
    expect(get.headers['cache-control']).toBe('no-store');
    expect(get.body).toMatchObject({ secureContextEligible: true, code: 'PASSKEY_SECURE_CONTEXT_ELIGIBLE' });
    // Registration flag is off by default -> registrationEnabled false.
    expect(get.body.registrationEnabled).toBe(false);
    // Sign-in flag is off by default -> signinEnabled false.
    expect(get.body.signinEnabled).toBe(false);
    // Capability is a pure, pre-adapter check: no Better Auth import happens.
    expect(importImpl).not.toHaveBeenCalled();

    const head = await request(app).head(AUTH_V2_PASSKEY_CAPABILITY_PATH);
    expect(head.status).toBe(200);
    expect(head.headers['cache-control']).toBe('no-store');
  });

  test('reports registrationEnabled true only when AUTH_V2_PASSKEY_REGISTRATION is exactly "1"', async () => {
    const on = makeApp({ env: { AUTH_V2_ENABLED: '1', AUTH_V2_PASSKEY_REGISTRATION: '1', BETTER_AUTH_BASE_URL: 'https://terrarium.example.com' } });
    expect((await request(on).get(AUTH_V2_PASSKEY_CAPABILITY_PATH)).body.registrationEnabled).toBe(true);
    const off = makeApp({ env: { AUTH_V2_ENABLED: '1', AUTH_V2_PASSKEY_REGISTRATION: '0', BETTER_AUTH_BASE_URL: 'https://terrarium.example.com' } });
    expect((await request(off).get(AUTH_V2_PASSKEY_CAPABILITY_PATH)).body.registrationEnabled).toBe(false);
  });

  test('reports signinEnabled true only when AUTH_V2_PASSKEY_SIGNIN is exactly "1"', async () => {
    const on = makeApp({ env: { AUTH_V2_ENABLED: '1', AUTH_V2_PASSKEY_SIGNIN: '1', BETTER_AUTH_BASE_URL: 'https://terrarium.example.com' } });
    expect((await request(on).get(AUTH_V2_PASSKEY_CAPABILITY_PATH)).body.signinEnabled).toBe(true);
    const off = makeApp({ env: { AUTH_V2_ENABLED: '1', AUTH_V2_PASSKEY_SIGNIN: '0', BETTER_AUTH_BASE_URL: 'https://terrarium.example.com' } });
    expect((await request(off).get(AUTH_V2_PASSKEY_CAPABILITY_PATH)).body.signinEnabled).toBe(false);
  });

  test('eligibility ignores a hostile request Host/Origin and uses only the configured base URL', async () => {
    const app = makeApp({ env: { AUTH_V2_ENABLED: '1', BETTER_AUTH_BASE_URL: 'http://192.168.1.50:3003' } });
    const response = await request(app)
      .get(AUTH_V2_PASSKEY_CAPABILITY_PATH)
      .set('Host', 'evil.example.com')
      .set('X-Forwarded-Host', 'evil.example.com')
      .set('Origin', 'https://evil.example.com');
    // Spoofed HTTPS host must NOT flip the plain-HTTP LAN config to eligible.
    expect(response.body).toMatchObject({ secureContextEligible: false, code: 'PASSKEY_REQUIRES_SECURE_CONTEXT' });
  });

  test('reports capability messaging on a plain-HTTP LAN origin', async () => {
    const app = makeApp({ env: { AUTH_V2_ENABLED: '1', BETTER_AUTH_BASE_URL: 'http://192.168.1.50:3003' } });
    const response = await request(app).get(AUTH_V2_PASSKEY_CAPABILITY_PATH);
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ secureContextEligible: false, code: 'PASSKEY_REQUIRES_SECURE_CONTEXT' });
    expect(response.body.message).toMatch(/Passkeys require HTTPS or a localhost origin/);
  });

  test('non-GET/HEAD capability requests fail closed with a sanitized 405', async () => {
    const app = makeApp({ env: { AUTH_V2_ENABLED: '1', BETTER_AUTH_BASE_URL: 'https://terrarium.example.com' } });
    for (const method of ['post', 'put', 'delete', 'patch', 'options']) {
      const response = await request(app)[method](AUTH_V2_PASSKEY_CAPABILITY_PATH);
      expect(response.status).toBe(405);
      expect(response.body).toEqual({ error: 'Method not allowed', code: 'AUTH_V2_METHOD_NOT_ALLOWED' });
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.headers['allow']).toBe('GET, HEAD');
    }
  });
});
