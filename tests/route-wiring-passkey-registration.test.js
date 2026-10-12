'use strict';

const express = require('express');
const request = require('supertest');
const { createPasskeyRegistrationRouter, trustedOriginFrom } = require('../lib/route-wiring/passkey-registration-wiring');

const OPTIONS = '/api/auth-v2/passkey/registration/options';

function fakeAuth() {
  return {
    $context: Promise.resolve({}),
    ensurePasskeyBridgeUser: jest.fn(() => 'localauth:owner-1'),
    api: {
      generatePasskeyRegistrationOptions: jest.fn(async () => ({
        response: { challenge: 'c' },
        headers: new Map([['set-cookie', 'better-auth.better-auth-passkey=v; Path=/']])
      })),
      verifyPasskeyRegistration: jest.fn(async () => ({}))
    }
  };
}

function mount(router) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.auth = { user: { id: 'owner-1', role: 'owner', email: 'admin@example.com' } }; next(); });
  app.use(router);
  return app;
}

describe('trustedOriginFrom', () => {
  test('returns the origin of a valid URL', () => {
    expect(trustedOriginFrom('https://app.example.com:8443/x')).toBe('https://app.example.com:8443');
  });
  test('returns undefined for empty/invalid input', () => {
    expect(trustedOriginFrom('')).toBeUndefined();
    expect(trustedOriginFrom(undefined)).toBeUndefined();
    expect(trustedOriginFrom('not a url')).toBeUndefined();
  });
});

describe('createPasskeyRegistrationRouter', () => {
  test('is inert (503) when the feature flags are off', async () => {
    const router = createPasskeyRegistrationRouter({
      env: { AUTH_ALLOWED_ORIGINS: 'https://ex.com', BETTER_AUTH_BASE_URL: 'https://ex.com' },
      notesDir: '/n',
      authStoragePaths: () => ({})
    });
    const res = await request(mount(router)).post(OPTIONS).set('Origin', 'https://ex.com').send({});
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('PASSKEY_REGISTRATION_UNAVAILABLE');
  });

  test('rejects a non-allow-listed origin regardless of flags', async () => {
    const router = createPasskeyRegistrationRouter({
      env: { AUTH_V2_ENABLED: '1', AUTH_V2_PASSKEY_REGISTRATION: '1', AUTH_ALLOWED_ORIGINS: 'https://ex.com', BETTER_AUTH_BASE_URL: 'https://ex.com' },
      notesDir: '/n',
      authStoragePaths: () => ({}),
      importImpl: async () => ({ createAuthV2Adapter: () => fakeAuth() })
    });
    const res = await request(mount(router)).post(OPTIONS).set('Origin', 'https://evil.com').send({});
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('PASSKEY_ORIGIN_REJECTED');
  });

  test('when enabled, generates options via the injected adapter and relays the challenge cookie', async () => {
    const auth = fakeAuth();
    const router = createPasskeyRegistrationRouter({
      env: { AUTH_V2_ENABLED: '1', AUTH_V2_PASSKEY_REGISTRATION: '1', AUTH_ALLOWED_ORIGINS: 'https://ex.com', BETTER_AUTH_BASE_URL: 'https://ex.com' },
      notesDir: '/n',
      authStoragePaths: () => ({}),
      importImpl: async () => ({ createAuthV2Adapter: () => auth })
    });
    const res = await request(mount(router)).post(OPTIONS).set('Origin', 'https://ex.com').send({});
    expect(res.status).toBe(200);
    expect(res.body.options).toEqual({ challenge: 'c' });
    expect(typeof res.body.ceremonyHandle).toBe('string');
    expect(res.body.ceremonyHandle.length).toBeGreaterThan(0);
    expect(res.headers['set-cookie']).toBeUndefined(); // HttpOnly challenge cookie stays server-side
    expect(auth.ensurePasskeyBridgeUser).toHaveBeenCalledWith({ ownerId: 'owner-1', ownerName: 'admin@example.com' });
    // The trusted origin (from BETTER_AUTH_BASE_URL) is what is passed to Better Auth.
    expect(auth.api.generatePasskeyRegistrationOptions).toHaveBeenCalledWith(expect.objectContaining({ headers: { origin: 'https://ex.com' } }));
  });

  test('serializes registration verification through the Local Auth authority queue', async () => {
    const auth = fakeAuth(); const enqueueAuthority = jest.fn(work => work());
    const isLiveActiveOwnerSession = jest.fn(() => true);
    const router = createPasskeyRegistrationRouter({
      env: { AUTH_V2_ENABLED: '1', AUTH_V2_PASSKEY_REGISTRATION: '1', AUTH_ALLOWED_ORIGINS: 'https://ex.com', BETTER_AUTH_BASE_URL: 'https://ex.com' },
      notesDir: '/n', authStoragePaths: () => ({}), getLocalAuthService: () => ({ enqueueAuthority, isLiveActiveOwnerSession }),
      importImpl: async () => ({ createAuthV2Adapter: () => auth })
    });
    const app = mount(router); const options = await request(app).post(OPTIONS).set('Origin', 'https://ex.com').send({});
    await request(app).post('/api/auth-v2/passkey/registration/verify').set('Origin', 'https://ex.com')
      .send({ ceremonyHandle: options.body.ceremonyHandle, attestation: { id: 'credential' } });
    expect(enqueueAuthority).toHaveBeenCalledTimes(1);
    expect(isLiveActiveOwnerSession).toHaveBeenCalledWith({ ownerId: 'owner-1', sessionId: undefined });
  });

  test('queued verification rejects when revocation wins the queue ordering', async () => {
    const auth = fakeAuth(); const enqueueAuthority = jest.fn(work => Promise.resolve().then(work));
    const router = createPasskeyRegistrationRouter({
      env: { AUTH_V2_ENABLED: '1', AUTH_V2_PASSKEY_REGISTRATION: '1', AUTH_ALLOWED_ORIGINS: 'https://ex.com', BETTER_AUTH_BASE_URL: 'https://ex.com' },
      notesDir: '/n', authStoragePaths: () => ({}),
      getLocalAuthService: () => ({ enqueueAuthority, isLiveActiveOwnerSession: () => false }),
      importImpl: async () => ({ createAuthV2Adapter: () => auth })
    });
    const app = mount(router); const options = await request(app).post(OPTIONS).set('Origin', 'https://ex.com').send({});
    const response = await request(app).post('/api/auth-v2/passkey/registration/verify').set('Origin', 'https://ex.com')
      .send({ ceremonyHandle: options.body.ceremonyHandle, attestation: { id: 'credential' } });
    expect(response.status).toBe(403); expect(auth.api.verifyPasskeyRegistration).not.toHaveBeenCalled();
  });

  test('registration verification remains compatible without an authority queue', async () => {
    const auth = fakeAuth();
    const router = createPasskeyRegistrationRouter({
      env: { AUTH_V2_ENABLED: '1', AUTH_V2_PASSKEY_REGISTRATION: '1', AUTH_ALLOWED_ORIGINS: 'https://ex.com', BETTER_AUTH_BASE_URL: 'https://ex.com' },
      notesDir: '/n', authStoragePaths: () => ({}), importImpl: async () => ({ createAuthV2Adapter: () => auth })
    });
    const app = mount(router); const options = await request(app).post(OPTIONS).set('Origin', 'https://ex.com').send({});
    expect((await request(app).post('/api/auth-v2/passkey/registration/verify').set('Origin', 'https://ex.com')
      .send({ ceremonyHandle: options.body.ceremonyHandle, attestation: { id: 'credential' } })).status).toBe(201);
  });

  test('constructs with default env/deps without throwing', () => {
    expect(typeof createPasskeyRegistrationRouter).toBe('function');
    expect(() => createPasskeyRegistrationRouter()).not.toThrow();
  });
});
