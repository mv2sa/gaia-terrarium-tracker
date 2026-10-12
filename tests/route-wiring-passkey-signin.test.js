'use strict';

const express = require('express');
const request = require('supertest');
const { createPasskeySigninRouter } = require('../lib/route-wiring/passkey-signin-wiring');

const OPTIONS = '/api/auth-v2/passkey/signin/options';

function fakeAuth() {
  return {
    $context: Promise.resolve({}),
    revokePasskeySession: jest.fn(async () => {}),
    pruneExpiredPasskeyVerifications: jest.fn(() => {}),
    api: {
      generatePasskeyAuthenticationOptions: jest.fn(async () => ({
        response: { challenge: 'c_signin' },
        headers: new Map([['set-cookie', 'better-auth.better-auth-passkey=v_signin; Path=/']])
      })),
      verifyPasskeyAuthentication: jest.fn(async () => ({
        response: {
          session: { token: 'ba-token', userId: 'localauth:owner-1' },
          user: { id: 'localauth:owner-1' }
        }
      }))
    }
  };
}

function mount(router) {
  const app = express();
  app.use(express.json());
  app.use(router);
  return app;
}

describe('createPasskeySigninRouter wiring', () => {
  test('is an empty router (no sign-in route exists) when the feature flags are off', async () => {
    const router = createPasskeySigninRouter({
      env: { AUTH_ALLOWED_ORIGINS: 'https://ex.com', BETTER_AUTH_BASE_URL: 'https://ex.com' },
      notesDir: '/n',
      authStoragePaths: () => ({}),
      getLocalAuthService: () => ({})
    });
    // No route is registered at all — the request falls through to a 404 in this bare app,
    // and (crucially) the Better Auth adapter is never constructed.
    const res = await request(mount(router)).post(OPTIONS).set('Origin', 'https://ex.com').send({});
    expect(res.status).toBe(404);
  });

  test('rejects a non-allow-listed origin regardless of flags', async () => {
    const router = createPasskeySigninRouter({
      env: { AUTH_V2_ENABLED: '1', AUTH_V2_PASSKEY_SIGNIN: '1', AUTH_ALLOWED_ORIGINS: 'https://ex.com', BETTER_AUTH_BASE_URL: 'https://ex.com' },
      notesDir: '/n',
      authStoragePaths: () => ({}),
      getLocalAuthService: () => ({}),
      importImpl: async () => ({ createAuthV2Adapter: () => fakeAuth() })
    });
    const res = await request(mount(router)).post(OPTIONS).set('Origin', 'https://evil.com').send({});
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('PASSKEY_ORIGIN_REJECTED');
  });

  test('when enabled, generates options via the injected adapter', async () => {
    const auth = fakeAuth();
    const router = createPasskeySigninRouter({
      env: { AUTH_V2_ENABLED: '1', AUTH_V2_PASSKEY_SIGNIN: '1', AUTH_ALLOWED_ORIGINS: 'https://ex.com', BETTER_AUTH_BASE_URL: 'https://ex.com' },
      notesDir: '/n',
      authStoragePaths: () => ({}),
      getLocalAuthService: () => ({ setSessionCookie: () => {} }),
      importImpl: async () => ({ createAuthV2Adapter: () => auth })
    });
    const res = await request(mount(router)).post(OPTIONS).set('Origin', 'https://ex.com').send({});
    expect(res.status).toBe(200);
    expect(res.body.options).toEqual({ challenge: 'c_signin' });
    expect(typeof res.body.ceremonyHandle).toBe('string');
    expect(res.body.ceremonyHandle.length).toBeGreaterThan(0);
  });

  test('when enabled, verifies authentication and sets session cookie', async () => {
    const auth = fakeAuth();
    auth.api.verifyPasskeyAuthentication = jest.fn(async () => ({
      response: {
        session: { token: 'ba-token', userId: 'localauth:owner-1' },
        user: { id: 'localauth:owner-1' }
      }
    }));
    auth.revokePasskeySession = jest.fn();

    const setSessionCookie = jest.fn();
    const startSessionForUser = jest.fn(() => ({
      status: 200,
      token: 'local-token',
      body: { user: {} }
    }));

    const router = createPasskeySigninRouter({
      env: { AUTH_V2_ENABLED: '1', AUTH_V2_PASSKEY_SIGNIN: '1', AUTH_ALLOWED_ORIGINS: 'https://ex.com', BETTER_AUTH_BASE_URL: 'https://ex.com' },
      notesDir: '/n',
      authStoragePaths: () => ({}),
      getLocalAuthService: () => ({ setSessionCookie, startSessionForUser }),
      importImpl: async () => ({ createAuthV2Adapter: () => auth })
    });

    const app = mount(router);
    const optionsRes = await request(app).post(OPTIONS).set('Origin', 'https://ex.com').send({});
    expect(optionsRes.status).toBe(200);
    const ceremonyHandle = optionsRes.body.ceremonyHandle;

    const verifyRes = await request(app)
      .post('/api/auth-v2/passkey/signin/verify')
      .set('Origin', 'https://ex.com')
      .send({ ceremonyHandle, response: { id: 'cred' } });

    expect(verifyRes.status).toBe(200);
    expect(verifyRes.body).toEqual({ authenticated: true });
    expect(setSessionCookie).toHaveBeenCalledWith(expect.any(Object), 'local-token');
  });

  test('rejects verify when the returned Better Auth session lacks a matching userId', async () => {
    const auth = fakeAuth();
    auth.api.verifyPasskeyAuthentication = jest.fn(async () => ({
      response: {
        session: { token: 'ba-token', userId: 'localauth:someone-else' },
        user: { id: 'localauth:owner-1' }
      }
    }));
    const setSessionCookieMock = jest.fn();
    const startSessionForUserMock = jest.fn(() => ({ status: 200, token: 'local-token', body: { user: { id: 'owner-1' } } }));
    const router = createPasskeySigninRouter({
      env: { AUTH_V2_ENABLED: '1', AUTH_V2_PASSKEY_SIGNIN: '1', AUTH_ALLOWED_ORIGINS: 'https://ex.com', BETTER_AUTH_BASE_URL: 'https://ex.com' },
      notesDir: '/n',
      authStoragePaths: () => ({}),
      getLocalAuthService: () => ({
        setSessionCookie: setSessionCookieMock,
        startSessionForUser: startSessionForUserMock
      }),
      importImpl: async () => ({ createAuthV2Adapter: () => auth })
    });

    const app = mount(router);
    const resOptions = await request(app).post(OPTIONS).set('Origin', 'https://ex.com').send({});
    const handle = resOptions.body.ceremonyHandle;

    const resVerify = await request(app)
      .post('/api/auth-v2/passkey/signin/verify')
      .set('Origin', 'https://ex.com')
      .send({ ceremonyHandle: handle, response: { id: 'cred' } });

    expect(resVerify.status).toBe(401);
    expect(resVerify.body).toEqual({ error: 'Authentication failed.', code: 'PASSKEY_AUTH_FAILED' });
    expect(startSessionForUserMock).not.toHaveBeenCalled();
    expect(setSessionCookieMock).not.toHaveBeenCalled();
    expect(auth.revokePasskeySession).toHaveBeenCalledWith('ba-token');
  });

  test('constructs with default env/deps without throwing', () => {
    expect(typeof createPasskeySigninRouter).toBe('function');
    expect(() => createPasskeySigninRouter()).not.toThrow();
  });

  test('falls back to the base URL origin when AUTH_ALLOWED_ORIGINS is unset', async () => {
    const auth = fakeAuth();
    const router = createPasskeySigninRouter({
      // No AUTH_ALLOWED_ORIGINS — the allow-list must derive from BETTER_AUTH_BASE_URL.
      env: { AUTH_V2_ENABLED: '1', AUTH_V2_PASSKEY_SIGNIN: '1', BETTER_AUTH_BASE_URL: 'https://ex.com' },
      notesDir: '/n',
      authStoragePaths: () => ({}),
      getLocalAuthService: () => ({ setSessionCookie: () => {} }),
      importImpl: async () => ({ createAuthV2Adapter: () => auth })
    });
    const allowed = await request(mount(router)).post(OPTIONS).set('Origin', 'https://ex.com').send({});
    expect(allowed.status).toBe(200);
    const rejected = await request(mount(router)).post(OPTIONS).set('Origin', 'https://evil.com').send({});
    expect(rejected.status).toBe(403);
  });
});
