'use strict';

const express = require('express');
const request = require('supertest');
const { createPasskeyRouter } = require('../routes/passkey');

function makeApp(overrides = {}) {
  const service = overrides.service || {
    generateOptions: jest.fn(async () => ({ status: 200, body: { options: { challenge: 'x' }, ceremonyHandle: 'h1' } })),
    verify: jest.fn(async () => ({ status: 201, body: { registered: true } }))
  };
  const isAllowedOrigin = overrides.isAllowedOrigin || jest.fn(() => true);
  const rateLimit = overrides.rateLimit || jest.fn(() => ({ ok: true }));
  const logger = overrides.logger || { error: jest.fn() };
  const user = overrides.user === undefined ? { id: 'owner-1', role: 'owner', email: 'admin@example.com' } : overrides.user;

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.auth = { user }; next(); });
  app.use(createPasskeyRouter({ service, isAllowedOrigin, rateLimit, logger }));
  return { app, service, isAllowedOrigin, rateLimit, logger };
}

const OPTIONS = '/api/auth-v2/passkey/registration/options';
const VERIFY = '/api/auth-v2/passkey/registration/verify';

describe('passkey registration router', () => {
  describe('generate options', () => {
    test('Owner request returns options, relays the challenge Set-Cookie, and sets no-store', async () => {
      const { app, service } = makeApp();
      const res = await request(app).post(OPTIONS).set('Origin', 'https://ex.com').send({});
      expect(res.status).toBe(200);
      expect(res.body.options).toEqual({ challenge: 'x' });
      expect(res.body.ceremonyHandle).toBe('h1');
      expect(res.headers['set-cookie']).toBeUndefined();
      expect(res.headers['cache-control']).toBe('no-store');
      expect(service.generateOptions).toHaveBeenCalledWith({ ownerId: 'owner-1', ownerName: 'admin@example.com' });
    });

    test('propagates a service 503 (e.g. missing challenge) as JSON with no Set-Cookie', async () => {
      const service = {
        generateOptions: jest.fn(async () => ({ status: 503, body: { code: 'PASSKEY_CHALLENGE_MISSING' } })),
        verify: jest.fn()
      };
      const { app } = makeApp({ service });
      const res = await request(app).post(OPTIONS).set('Origin', 'https://ex.com').send({});
      expect(res.status).toBe(503);
      expect(res.headers['set-cookie']).toBeUndefined();
    });

    test('falls back to username then id for the owner name', async () => {
      const { app, service } = makeApp({ user: { id: 'owner-1', role: 'admin', username: 'admin' } });
      await request(app).post(OPTIONS).set('Origin', 'https://ex.com').send({});
      expect(service.generateOptions).toHaveBeenCalledWith({ ownerId: 'owner-1', ownerName: 'admin' });
    });

    test('503 (sanitized) when the service throws', async () => {
      const service = { generateOptions: jest.fn(async () => { throw new Error('boom'); }), verify: jest.fn() };
      const { app, logger } = makeApp({ service });
      const res = await request(app).post(OPTIONS).set('Origin', 'https://ex.com').send({});
      expect(res.status).toBe(503);
      expect(res.body.code).toBe('PASSKEY_REGISTRATION_UNAVAILABLE');
      expect(logger.error).toHaveBeenCalledWith('[passkey] options route failed:', 'Error');
    });

    test('503 with UNKNOWN_ERROR when the thrown value has no code/name', async () => {
      const service = { generateOptions: jest.fn(async () => { throw 'plain-string'; }), verify: jest.fn() };
      const { app, logger } = makeApp({ service });
      const res = await request(app).post(OPTIONS).set('Origin', 'https://ex.com').send({});
      expect(res.status).toBe(503);
      expect(logger.error).toHaveBeenCalledWith('[passkey] options route failed:', 'UNKNOWN_ERROR');
    });
  });

  describe('verify', () => {
    test('Owner request relays the challenge header + attestation to the service', async () => {
      const { app, service } = makeApp();
      const res = await request(app).post(VERIFY).set('Origin', 'https://ex.com').send({ ceremonyHandle: 'h1', attestation: { id: 'c' } });
      expect(res.status).toBe(201);
      expect(service.verify).toHaveBeenCalledWith({ ownerId: 'owner-1', sessionId: undefined, ceremonyHandle: 'h1', attestation: { id: 'c' } });
    });

    test('handles a missing body/attestation', async () => {
      const { app, service } = makeApp();
      await request(app).post(VERIFY).set('Origin', 'https://ex.com').send();
      expect(service.verify).toHaveBeenCalledWith({ ownerId: 'owner-1', sessionId: undefined, ceremonyHandle: undefined, attestation: undefined });
    });

    test('503 (sanitized) when the service throws', async () => {
      const service = { generateOptions: jest.fn(), verify: jest.fn(async () => { throw Object.assign(new Error('x'), { code: 'EIO' }); }) };
      const { app, logger } = makeApp({ service });
      const res = await request(app).post(VERIFY).set('Origin', 'https://ex.com').send({});
      expect(res.status).toBe(503);
      expect(logger.error).toHaveBeenCalledWith('[passkey] verify route failed:', 'EIO');
    });
  });

  describe('guard (applies to both routes)', () => {
    test('403 for a non-Owner (keeper) session', async () => {
      const { app, service } = makeApp({ user: { id: 'k', role: 'keeper' } });
      const res = await request(app).post(OPTIONS).set('Origin', 'https://ex.com').send({});
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('FORBIDDEN');
      expect(service.generateOptions).not.toHaveBeenCalled();
    });

    test('403 when there is no authenticated user', async () => {
      const { app } = makeApp({ user: null });
      const res = await request(app).post(VERIFY).set('Origin', 'https://ex.com').send({});
      expect(res.status).toBe(403);
    });

    test('403 when the owner has no id', async () => {
      const { app } = makeApp({ user: { role: 'owner' } });
      const res = await request(app).post(OPTIONS).set('Origin', 'https://ex.com').send({});
      expect(res.status).toBe(403);
    });

    test('403 when the request Origin is not allow-listed', async () => {
      const { app, service } = makeApp({ isAllowedOrigin: jest.fn(() => false) });
      const res = await request(app).post(OPTIONS).set('Origin', 'https://evil.com').send({});
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('PASSKEY_ORIGIN_REJECTED');
      expect(service.generateOptions).not.toHaveBeenCalled();
    });

    test('429 with Retry-After when rate limited', async () => {
      const { app, service } = makeApp({ rateLimit: jest.fn(() => ({ ok: false, retryAfterSeconds: 30 })) });
      const res = await request(app).post(OPTIONS).set('Origin', 'https://ex.com').send({});
      expect(res.status).toBe(429);
      expect(res.body.code).toBe('PASSKEY_RATE_LIMITED');
      expect(res.headers['retry-after']).toBe('30');
      expect(service.generateOptions).not.toHaveBeenCalled();
    });

    test('429 default Retry-After when the limiter omits a value', async () => {
      const { app } = makeApp({ rateLimit: jest.fn(() => ({ ok: false })) });
      const res = await request(app).post(VERIFY).set('Origin', 'https://ex.com').send({});
      expect(res.status).toBe(429);
      expect(res.headers['retry-after']).toBe('60');
    });
  });

  test('defaults logger to console when not injected', async () => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.auth = { user: { id: 'o', role: 'owner' } }; next(); });
    app.use(createPasskeyRouter({
      service: { generateOptions: jest.fn(async () => ({ status: 200, body: {} })), verify: jest.fn() },
      isAllowedOrigin: () => true,
      rateLimit: () => ({ ok: true })
    }));
    const res = await request(app).post(OPTIONS).set('Origin', 'https://ex.com').send({});
    expect(res.status).toBe(200);
  });

  test('constructs with no deps object and denies requests (no req.auth -> 403)', async () => {
    const bare = express();
    bare.use(express.json());
    // No auth middleware: req.auth is undefined; guard denies before touching the (absent) service.
    bare.use(createPasskeyRouter());
    const res = await request(bare).post(OPTIONS).set('Origin', 'https://ex.com').send({});
    expect(res.status).toBe(403);
  });
});
