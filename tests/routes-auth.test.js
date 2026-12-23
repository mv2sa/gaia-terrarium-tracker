'use strict';

const express = require('express');
const request = require('supertest');
const { createAuthRouter } = require('../routes/auth');
const { clearSessionCookie } = require('../lib/local-auth');
const { apiMutationGuard } = require('../lib/mutation-guard');

function authService(overrides = {}) {
  return {
    configured: jest.fn(() => false),
    sessionFromRequest: jest.fn(() => null),
    setup: jest.fn(() => ({
      status: 200,
      token: 'setup-session-token',
      body: { configured: true, user: { username: 'routekeeper', role: 'admin' } }
    })),
    login: jest.fn(() => ({
      status: 200,
      token: 'login-session-token',
      body: { configured: true, user: { username: 'routekeeper', role: 'admin' } }
    })),
    recover: jest.fn(() => ({
      status: 200,
      body: { success: true }
    })),
    requestPasswordReset: jest.fn(() => ({ status: 200, body: { requested: true } })),
    completePasswordReset: jest.fn(() => ({ status: 200, body: { success: true } })),
    logout: jest.fn(() => ({ status: 200, body: { success: true } })),
    setSessionCookie: jest.fn((res, token) => {
      res.setHeader('Set-Cookie', `tt_session=${token}; Max-Age=2592000; Path=/; HttpOnly; SameSite=Lax`);
    }),
    ...overrides
  };
}

test('human auth API returns sanitized 503 when startup recovery is closed', async () => {
  const { client } = mounted({ service: authService({ humanAuthAvailable: () => false }) });
  expect(await client.post('/api/auth/login').send({})).toMatchObject({ status: 503, body: { code: 'AUTH_RECOVERY_REQUIRED' } });
});

function mounted({
  service = authService(),
  localAuthEnabled = true,
  renderLocalAuthPage = (req, res) => res.type('html').send('<!doctype html><title>Local Auth</title>'),
  renderLocalAuthRecoveryPage = (req, res) => res.type('html').send('<!doctype html><title>Reset password</title>'),
  renderPasswordResetPage = (req, res) => res.type('html').send('<!doctype html><title>Reset password page</title>'),
  renderPasswordResetRequestPage = (req, res) => res.type('html').send('<!doctype html><title>Reset request page</title>'),
  deriveWorkspaceKey,
  deleteSessionWorkspace,
  logger = { error: jest.fn() },
  guard = false,
  parseJson = true
} = {}) {
  const app = express();
  if (parseJson) app.use(express.json());
  if (guard) app.use(apiMutationGuard);
  app.use(createAuthRouter({
    getLocalAuthService: () => service,
    renderLocalAuthPage,
    renderLocalAuthRecoveryPage,
    renderPasswordResetPage,
    renderPasswordResetRequestPage,
    localAuthEnabled: () => localAuthEnabled,
    clearSessionCookie,
    deriveWorkspaceKey,
    deleteSessionWorkspace,
    demoNotesDir: '/demo',
    notesDir: '/notes',
    logger
  }));
  return { client: request(app), service };
}

describe('auth route factory', () => {
  test('renders the injected local auth page', async () => {
    const renderLocalAuthPage = jest.fn((req, res) => {
      res.setHeader('Cache-Control', 'no-store, max-age=0');
      res.type('html').send('<!doctype html><h1>Sign in</h1>');
    });
    const { client } = mounted({ renderLocalAuthPage });

    const response = await client.get('/login');

    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store, max-age=0');
    expect(response.text).toContain('Sign in');
    expect(renderLocalAuthPage).toHaveBeenCalledTimes(1);
  });

  test('renders the injected local auth recovery page', async () => {
    const renderLocalAuthRecoveryPage = jest.fn((req, res) => {
      res.setHeader('Cache-Control', 'no-store, max-age=0');
      res.type('html').send('<!doctype html><h1>Reset password</h1>');
    });
    const { client } = mounted({ renderLocalAuthRecoveryPage });

    const response = await client.get('/recover');

    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store, max-age=0');
    expect(response.text).toContain('Reset password');
    expect(renderLocalAuthRecoveryPage).toHaveBeenCalledTimes(1);
  });

  test('reports unauthenticated auth status', async () => {
    const service = authService({
      configured: jest.fn(() => false),
      sessionFromRequest: jest.fn(() => null)
    });
    const { client } = mounted({ service, localAuthEnabled: false });

    const response = await client.get('/api/auth/status');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      enabled: false,
      configured: false,
      authenticated: false,
      user: null
    });
    expect(service.sessionFromRequest).toHaveBeenCalledTimes(1);
    expect(service.configured).toHaveBeenCalledTimes(1);
  });

  test('reports authenticated status with explicit and default admin roles', async () => {
    const explicitRole = authService({
      configured: jest.fn(() => true),
      sessionFromRequest: jest.fn(() => ({
        user: { id: 'user-1', username: 'routekeeper', role: 'maintainer' },
        session: { id: 'session-1' }
      }))
    });
    const explicit = await mounted({ service: explicitRole }).client.get('/api/auth/status');
    expect(explicit.status).toBe(200);
    expect(explicit.body).toEqual({
      enabled: true,
      configured: true,
      authenticated: true,
      user: { id: 'user-1', username: 'routekeeper', role: 'maintainer' }
    });

    const defaultRole = authService({
      configured: jest.fn(() => true),
      sessionFromRequest: jest.fn(() => ({
        user: { id: 'user-2', username: 'fallbackkeeper' },
        session: { id: 'session-2' }
      }))
    });
    const fallback = await mounted({ service: defaultRole }).client.get('/api/auth/status');
    expect(fallback.status).toBe(200);
    expect(fallback.body.user).toEqual({ id: 'user-2', username: 'fallbackkeeper', role: 'admin' });
  });

  test('sets the service session cookie after successful setup', async () => {
    const service = authService();
    const body = {
      setupToken: 'valid-setup-token',
      username: 'routekeeper',
      email: 'routekeeper@example.test',
      password: 'route-password-123',
      confirmPassword: 'route-password-123'
    };
    const response = await mounted({ service }).client.post('/api/auth/setup').send(body);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ configured: true, user: { username: 'routekeeper', role: 'admin' } });
    expect(service.setup).toHaveBeenCalledWith(body);
    expect(service.setSessionCookie).toHaveBeenCalledWith(expect.anything(), 'setup-session-token');
    expect(response.headers['set-cookie']).toEqual(expect.arrayContaining([
      expect.stringContaining('tt_session=setup-session-token; Max-Age=2592000; Path=/; HttpOnly; SameSite=Lax')
    ]));
  });

  test('returns setup 400/401 client errors without setting a session cookie', async () => {
    const invalidTokenService = authService({
      setup: jest.fn(() => ({
        status: 401,
        body: { error: 'Invalid setup token.', code: 'INVALID_SETUP_TOKEN' }
      }))
    });
    const invalidToken = await mounted({ service: invalidTokenService })
      .client.post('/api/auth/setup')
      .send({ setupToken: 'wrong-token' });
    expect(invalidToken.status).toBe(401);
    expect(invalidToken.body.code).toBe('INVALID_SETUP_TOKEN');
    expect(invalidTokenService.setSessionCookie).not.toHaveBeenCalled();

    const invalidEmailService = authService({
      setup: jest.fn(() => ({
        status: 400,
        body: { error: 'A valid email address is required.', code: 'INVALID_EMAIL' }
      }))
    });
    const invalidEmail = await mounted({ service: invalidEmailService })
      .client.post('/api/auth/setup')
      .send({ setupToken: 'valid-token', email: 'not-email' });
    expect(invalidEmail.status).toBe(400);
    expect(invalidEmail.body.code).toBe('INVALID_EMAIL');
    expect(invalidEmailService.setSessionCookie).not.toHaveBeenCalled();
  });

  test('passes an empty object to setup, login, and recover when no JSON body was parsed', async () => {
    const setupService = authService({
      setup: jest.fn(() => ({
        status: 400,
        body: { error: 'A valid email address is required.', code: 'INVALID_EMAIL' }
      }))
    });
    const setup = await mounted({ service: setupService, parseJson: false }).client.post('/api/auth/setup');
    expect(setup.status).toBe(400);
    expect(setupService.setup).toHaveBeenCalledWith({});
    expect(setupService.setSessionCookie).not.toHaveBeenCalled();

    const loginService = authService({
      login: jest.fn(() => ({
        status: 401,
        body: { error: 'Invalid email or password.', code: 'INVALID_CREDENTIALS' }
      }))
    });
    const login = await mounted({ service: loginService, parseJson: false }).client.post('/api/auth/login');
    expect(login.status).toBe(401);
    expect(loginService.login).toHaveBeenCalledWith({});
    expect(loginService.setSessionCookie).not.toHaveBeenCalled();

    const recoverService = authService({
      recover: jest.fn(() => ({
        status: 401,
        body: { error: 'Invalid recovery token or account.', code: 'INVALID_RECOVERY_REQUEST' }
      }))
    });
    const recover = await mounted({ service: recoverService, parseJson: false }).client.post('/api/auth/recover');
    expect(recover.status).toBe(401);
    expect(recoverService.recover).toHaveBeenCalledWith({});
  });

  test('sets the service session cookie after login and maps invalid credentials', async () => {
    const successService = authService();
    const loginBody = { email: 'routekeeper@example.test', password: 'route-password-123' };
    const success = await mounted({ service: successService }).client.post('/api/auth/login').send(loginBody);

    expect(success.status).toBe(200);
    expect(success.body).toEqual({ configured: true, user: { username: 'routekeeper', role: 'admin' } });
    expect(successService.login).toHaveBeenCalledWith(loginBody);
    expect(successService.setSessionCookie).toHaveBeenCalledWith(expect.anything(), 'login-session-token');
    expect(success.headers['set-cookie']).toEqual(expect.arrayContaining([
      expect.stringContaining('tt_session=login-session-token; Max-Age=2592000; Path=/; HttpOnly; SameSite=Lax')
    ]));

    const invalidService = authService({
      login: jest.fn(() => ({
        status: 401,
        body: { error: 'Invalid email or password.', code: 'INVALID_CREDENTIALS' }
      }))
    });
    const invalid = await mounted({ service: invalidService })
      .client.post('/api/auth/login')
      .send({ email: 'routekeeper@example.test', password: 'wrong-password' });
    expect(invalid.status).toBe(401);
    expect(invalid.body.code).toBe('INVALID_CREDENTIALS');
    expect(invalidService.setSessionCookie).not.toHaveBeenCalled();
  });

  test('completes recovery without ever setting a session cookie', async () => {
    const service = authService();
    const recoverBody = {
      setupToken: 'current-setup-token',
      identifier: 'routekeeper@example.test',
      password: 'new-route-password-123',
      confirmPassword: 'new-route-password-123'
    };
    const response = await mounted({ service }).client.post('/api/auth/recover').send(recoverBody);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ success: true });
    expect(service.recover).toHaveBeenCalledWith(recoverBody);
    expect(service.setSessionCookie).not.toHaveBeenCalled();
    expect(response.headers['set-cookie']).toBeUndefined();
  });

  test('returns a generic JSON 500 and sanitized log code when recovery throws', async () => {
    const error = new Error('sensitive path /private/auth/setup-token.txt');
    error.code = 'EIO';
    const service = authService({
      recover: jest.fn(() => { throw error; })
    });
    const logger = { error: jest.fn() };

    const response = await mounted({ service, logger }).client
      .post('/api/auth/recover')
      .send({ setupToken: 'current-token' });

    expect(response.status).toBe(500);
    expect(response.body).toEqual({
      error: 'Recovery could not be confirmed safely. Try signing in with the new password before retrying.',
      code: 'RECOVERY_FAILED'
    });
    expect(logger.error).toHaveBeenCalledWith('[auth/recover] Recovery failed safely:', 'EIO');
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain('/private/auth');

    const namedLogger = { error: jest.fn() };
    const named = await mounted({
      service: authService({ recover: jest.fn(() => { throw new Error('failed'); }) }),
      logger: namedLogger
    }).client.post('/api/auth/recover').send({});
    expect(named.status).toBe(500);
    expect(namedLogger.error).toHaveBeenCalledWith('[auth/recover] Recovery failed safely:', 'Error');

    const unknownLogger = { error: jest.fn() };
    const unknown = await mounted({
      service: authService({ recover: jest.fn(() => { throw null; }) }),
      logger: unknownLogger
    }).client.post('/api/auth/recover').send({});
    expect(unknown.status).toBe(500);
    expect(unknownLogger.error).toHaveBeenCalledWith('[auth/recover] Recovery failed safely:', 'UNKNOWN_ERROR');
  });

  test('passes through recovery error responses (invalid request, confirmation mismatch, rate limit)', async () => {
    const invalidService = authService({
      recover: jest.fn(() => ({
        status: 401,
        body: { error: 'Invalid recovery token or account.', code: 'INVALID_RECOVERY_REQUEST' }
      }))
    });
    const invalid = await mounted({ service: invalidService })
      .client.post('/api/auth/recover')
      .send({ setupToken: 'wrong', identifier: 'routekeeper@example.test', password: 'x', confirmPassword: 'x' });
    expect(invalid.status).toBe(401);
    expect(invalid.body.code).toBe('INVALID_RECOVERY_REQUEST');
    expect(invalidService.setSessionCookie).not.toHaveBeenCalled();

    const rateLimitedService = authService({
      recover: jest.fn(() => ({
        status: 429,
        body: { error: 'Too many recovery attempts. Try again later.', code: 'AUTH_RATE_LIMITED' }
      }))
    });
    const rateLimited = await mounted({ service: rateLimitedService })
      .client.post('/api/auth/recover')
      .send({ setupToken: 'current-setup-token', identifier: 'routekeeper@example.test', password: 'x', confirmPassword: 'x' });
    expect(rateLimited.status).toBe(429);
    expect(rateLimited.body.code).toBe('AUTH_RATE_LIMITED');
  });

  test('logs out through the service and clears the session cookie', async () => {
    const service = authService();
    const response = await mounted({ service })
      .client.post('/api/auth/logout')
      .set('Cookie', 'tt_session=login-session-token');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ success: true });
    expect(service.logout).toHaveBeenCalledTimes(1);
    expect(service.logout.mock.calls[0][0].headers.cookie).toBe('tt_session=login-session-token');
    expect(response.headers['set-cookie']).toEqual([clearSessionCookie()]);
    expect(response.headers['set-cookie'][0]).toContain('Max-Age=0');
  });

  test('deletes only the authenticated session demo workspace before logout', async () => {
    const service = authService({
      sessionFromRequest: jest.fn(() => ({
        user: { id: 'keeper' },
        session: { id: 'session-a' }
      }))
    });
    const deriveWorkspaceKey = jest.fn(() => 'workspace-a');
    const deleteSessionWorkspace = jest.fn(() => ({ deleted: true }));
    const response = await mounted({ service, deriveWorkspaceKey, deleteSessionWorkspace })
      .client.post('/api/auth/logout');

    expect(response.status).toBe(200);
    expect(deleteSessionWorkspace).toHaveBeenCalledWith({
      demoNotesDir: '/demo',
      notesDir: '/notes',
      workspaceKey: 'workspace-a'
    });
    expect(service.logout).toHaveBeenCalledTimes(1);
  });

  test('falls back to the console logger when the caller does not inject one', async () => {
    const service = authService({
      sessionFromRequest: jest.fn(() => ({
        user: { id: 'keeper' },
        session: { id: 'session-a' }
      }))
    });
    const app = express();
    app.use(express.json());
    // Deliberately omit `logger` entirely so createAuthRouter exercises its own
    // `logger = console` default rather than a test-injected mock.
    app.use(createAuthRouter({
      getLocalAuthService: () => service,
      renderLocalAuthPage: (req, res) => res.type('html').send('<!doctype html><title>Local Auth</title>'),
      renderLocalAuthRecoveryPage: (req, res) => res.type('html').send('<!doctype html><title>Reset password</title>'),
      renderPasswordResetPage: (req, res) => res.type('html').send('<!doctype html><title>Reset password page</title>'),
      renderPasswordResetRequestPage: (req, res) => res.type('html').send('<!doctype html><title>Reset request page</title>'),
      localAuthEnabled: () => true,
      clearSessionCookie,
      deriveWorkspaceKey: () => 'workspace-a',
      deleteSessionWorkspace: () => ({ deleted: true }),
      demoNotesDir: '/demo',
      notesDir: '/notes'
    }));

    const response = await request(app).post('/api/auth/logout');
    expect(response.status).toBe(200);
    expect(service.logout).toHaveBeenCalledTimes(1);
  });

  test('fails logout explicitly when current-session workspace cleanup fails', async () => {
    const service = authService({
      sessionFromRequest: jest.fn(() => ({
        user: { id: 'keeper' },
        session: { id: 'session-a' }
      }))
    });
    const logger = { error: jest.fn() };
    const response = await mounted({
      service,
      deriveWorkspaceKey: () => 'workspace-a',
      deleteSessionWorkspace: () => {
        throw new Error('disk failed');
      },
      logger
    }).client.post('/api/auth/logout');

    expect(response.status).toBe(500);
    expect(response.body.code).toBe('DEMO_WORKSPACE_CLEANUP_FAILED');
    expect(service.logout).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('Failed to delete'),
      'Error'
    );
  });

  test('logout cleanup failure logs the sanitized error code when present', async () => {
    const service = authService({
      sessionFromRequest: jest.fn(() => ({
        user: { id: 'keeper' },
        session: { id: 'session-a' }
      }))
    });
    const logger = { error: jest.fn() };
    const response = await mounted({
      service,
      deriveWorkspaceKey: () => 'workspace-a',
      deleteSessionWorkspace: () => {
        throw Object.assign(new Error('disk failed'), { code: 'EIO' });
      },
      logger
    }).client.post('/api/auth/logout');

    expect(response.status).toBe(500);
    expect(response.body.code).toBe('DEMO_WORKSPACE_CLEANUP_FAILED');
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('Failed to delete'),
      'EIO'
    );
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain('disk failed');
  });

  test('logout cleanup failure logs UNKNOWN_ERROR when a falsy value is thrown', async () => {
    const service = authService({
      sessionFromRequest: jest.fn(() => ({
        user: { id: 'keeper' },
        session: { id: 'session-a' }
      }))
    });
    const logger = { error: jest.fn() };
    const response = await mounted({
      service,
      deriveWorkspaceKey: () => 'workspace-a',
      deleteSessionWorkspace: () => {
        throw null;
      },
      logger
    }).client.post('/api/auth/logout');

    expect(response.status).toBe(500);
    expect(response.body.code).toBe('DEMO_WORKSPACE_CLEANUP_FAILED');
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('Failed to delete'),
      'UNKNOWN_ERROR'
    );
  });

  test('renders the injected password reset page', async () => {
    const renderPasswordResetPage = jest.fn((req, res) => {
      res.setHeader('Cache-Control', 'no-store, max-age=0');
      res.type('html').send('<!doctype html><h1>Reset password page</h1>');
    });
    const { client } = mounted({ renderPasswordResetPage });

    const response = await client.get('/reset-password');

    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store, max-age=0');
    expect(response.text).toContain('Reset password page');
    expect(renderPasswordResetPage).toHaveBeenCalledTimes(1);
  });

  test.each([['setup', 'email'], ['login', 'email'], ['login', 'username'], ['recover', 'identifier'],
    ['reset-request', 'identifier']])('bounds %s %s before normalization', async (route, key) => {
    const service = authService();
    const { client } = mounted({ service });
    const result = await client.post(`/api/auth/${route}`).send({ [key]: 'a'.repeat(321) }).expect(400);
    expect(result.body.code).toBe('INVALID_IDENTIFIER');
    for (const fun of ['setup', 'login', 'recover', 'requestPasswordReset']) expect(service[fun]).not.toHaveBeenCalled();
  });

  test('handles reset-request route successfully', async () => {
    const service = authService({
      requestPasswordReset: jest.fn(() => ({
        status: 200,
        body: { requested: true }
      }))
    });
    const response = await mounted({ service }).client
      .post('/api/auth/reset-request')
      .send({ identifier: 'owner@example.com' });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ requested: true });
    expect(service.requestPasswordReset).toHaveBeenCalledWith({ identifier: 'owner@example.com' }, { ip: expect.any(String) });

    // Test with no body
    const noBodyResponse = await mounted({ service, parseJson: false }).client
      .post('/api/auth/reset-request');
    expect(noBodyResponse.status).toBe(200);
    expect(service.requestPasswordReset).toHaveBeenCalledWith({}, { ip: expect.any(String) });
  });

  test('handles reset-request route error safely', async () => {
    const service = authService({
      requestPasswordReset: jest.fn(() => {
        throw new Error('SMTP failed');
      })
    });
    const logger = { error: jest.fn() };
    const response = await mounted({ service, logger }).client
      .post('/api/auth/reset-request')
      .send({ identifier: 'owner@example.com' });

    expect(response.status).toBe(503);
    expect(response.body).toEqual({ error: 'Could not confirm the request. Try again later.', code: 'RESET_UNAVAILABLE' });
    expect(logger.error).toHaveBeenCalledWith('[auth/reset-request] Reset request failed safely:', 'Error');

    const unknownLogger = { error: jest.fn() };
    await mounted({
      service: authService({ requestPasswordReset: jest.fn(() => { throw null; }) }),
      logger: unknownLogger
    }).client.post('/api/auth/reset-request').send({});
    expect(unknownLogger.error).toHaveBeenCalledWith('[auth/reset-request] Reset request failed safely:', 'UNKNOWN_ERROR');
  });

  test('handles reset-complete route successfully', async () => {
    const service = authService({
      completePasswordReset: jest.fn(() => ({
        status: 200,
        body: { success: true }
      }))
    });
    const response = await mounted({ service }).client
      .post('/api/auth/reset-complete')
      .send({ token: 'token123', password: 'new-password-123', confirmPassword: 'new-password-123' });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ success: true });
    expect(service.completePasswordReset).toHaveBeenCalledWith({
      token: 'token123',
      password: 'new-password-123',
      confirmPassword: 'new-password-123'
    });

    // Test with no body
    const noBodyResponse = await mounted({ service, parseJson: false }).client
      .post('/api/auth/reset-complete');
    expect(noBodyResponse.status).toBe(200);
    expect(service.completePasswordReset).toHaveBeenCalledWith({});
  });

  test('handles reset-complete route error safely', async () => {
    const service = authService({
      completePasswordReset: jest.fn(() => {
        throw new Error('Invalid token');
      })
    });
    const logger = { error: jest.fn() };
    const response = await mounted({ service, logger }).client
      .post('/api/auth/reset-complete')
      .send({ token: 'token123', password: 'new-password-123', confirmPassword: 'new-password-123' });

    expect(response.status).toBe(503);
    expect(response.body).toEqual({
      error: 'Could not confirm the change. Try signing in with the new password before retrying.',
      code: 'RESET_UNAVAILABLE'
    });
    expect(logger.error).toHaveBeenCalledWith('[auth/reset-complete] Reset complete failed safely:', 'Error');

    const unknownLogger = { error: jest.fn() };
    await mounted({
      service: authService({ completePasswordReset: jest.fn(() => { throw null; }) }),
      logger: unknownLogger
    }).client.post('/api/auth/reset-complete').send({});
    expect(unknownLogger.error).toHaveBeenCalledWith('[auth/reset-complete] Reset complete failed safely:', 'UNKNOWN_ERROR');
  });

  test.each([
    ['/api/auth/setup', 'setup'],
    ['/api/auth/login', 'login'],
    ['/api/auth/recover', 'recover'],
    ['/api/auth/logout', 'logout'],
    ['/api/auth/reset-request', 'requestPasswordReset'],
    ['/api/auth/reset-complete', 'completePasswordReset']
  ])('keeps the app-level mutation guard ahead of POST %s', async (routePath, serviceMethod) => {
    const service = authService();
    const response = await mounted({ service, guard: true })
      .client.post(routePath)
      .set('Origin', 'https://evil.example')
      .send({});

    expect(response.status).toBe(403);
    expect(response.body.error).toBe('Cross-origin requests are not allowed for this operation');
    expect(service[serviceMethod]).not.toHaveBeenCalled();
  });
});
