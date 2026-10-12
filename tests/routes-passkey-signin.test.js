'use strict';

const express = require('express');
const request = require('supertest');
const { createPasskeySigninRouter } = require('../routes/passkey');

function makeApp(overrides = {}) {
  const service = overrides.service || {
    generateOptions: jest.fn(async () => ({ status: 200, body: { options: { challenge: 'y' }, ceremonyHandle: 'h1' } })),
    verify: jest.fn(async () => ({ status: 200, body: { authenticated: true }, sessionToken: 'local-token' }))
  };
  const isAllowedOrigin = overrides.isAllowedOrigin || jest.fn(() => true);
  const rateLimit = overrides.rateLimit || jest.fn(() => ({ ok: true }));
  const setSessionCookie = overrides.setSessionCookie || jest.fn();
  const logger = overrides.logger || { error: jest.fn() };

  const app = express();
  app.use(express.json());
  app.use(createPasskeySigninRouter({ service, isAllowedOrigin, rateLimit, setSessionCookie, logger }));
  return { app, service, isAllowedOrigin, rateLimit, setSessionCookie, logger };
}

const OPTIONS = '/api/auth-v2/passkey/signin/options';
const VERIFY = '/api/auth-v2/passkey/signin/verify';

describe('passkey sign-in router', () => {
  describe('guard (applies to both routes)', () => {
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

  describe('generate options', () => {
    test('returns options and sets no-store', async () => {
      const { app, service } = makeApp();
      const res = await request(app).post(OPTIONS).set('Origin', 'https://ex.com').send({});
      expect(res.status).toBe(200);
      expect(res.body.options).toEqual({ challenge: 'y' });
      expect(res.body.ceremonyHandle).toBe('h1');
      expect(res.headers['cache-control']).toBe('no-store');
      expect(service.generateOptions).toHaveBeenCalledWith({ origin: 'https://ex.com' });
    });

    test('503 (sanitized) when the service throws', async () => {
      const service = { generateOptions: jest.fn(async () => { throw new Error('boom'); }), verify: jest.fn() };
      const { app, logger } = makeApp({ service });
      const res = await request(app).post(OPTIONS).set('Origin', 'https://ex.com').send({});
      expect(res.status).toBe(503);
      expect(res.body.code).toBe('PASSKEY_SIGNIN_UNAVAILABLE');
      expect(logger.error).toHaveBeenCalledWith('[passkey] signin options route failed:', 'Error');
    });
  });

  describe('verify', () => {
    test('calls setSessionCookie and returns body without sessionToken', async () => {
      const { app, service, setSessionCookie } = makeApp();
      const res = await request(app).post(VERIFY).set('Origin', 'https://ex.com').send({ ceremonyHandle: 'h1', response: { id: 'c' } });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ authenticated: true });
      expect(res.body.sessionToken).toBeUndefined();
      expect(setSessionCookie).toHaveBeenCalledWith(expect.any(Object), 'local-token');
      expect(service.verify).toHaveBeenCalledWith({ origin: 'https://ex.com', ceremonyHandle: 'h1', response: { id: 'c' } });
    });

    test('does not call setSessionCookie when result has no sessionToken', async () => {
      const service = {
        generateOptions: jest.fn(),
        verify: jest.fn(async () => ({ status: 401, body: { error: 'failed' } }))
      };
      const { app, setSessionCookie } = makeApp({ service });
      const res = await request(app).post(VERIFY).set('Origin', 'https://ex.com').send({});
      expect(res.status).toBe(401);
      expect(res.body).toEqual({ error: 'failed' });
      expect(setSessionCookie).not.toHaveBeenCalled();
    });

    test('503 (sanitized) when the service throws', async () => {
      const service = { generateOptions: jest.fn(), verify: jest.fn(async () => { throw new Error('boom'); }) };
      const { app, logger } = makeApp({ service });
      const res = await request(app).post(VERIFY).set('Origin', 'https://ex.com').send({});
      expect(res.status).toBe(503);
      expect(res.body.code).toBe('PASSKEY_SIGNIN_UNAVAILABLE');
      expect(logger.error).toHaveBeenCalledWith('[passkey] signin verify route failed:', 'Error');
    });
  });

  test('defaults logger to console when not injected', async () => {
    const app = express();
    app.use(express.json());
    app.use(createPasskeySigninRouter({
      service: { generateOptions: jest.fn(async () => ({ status: 200, body: {} })), verify: jest.fn() },
      isAllowedOrigin: () => true,
      rateLimit: () => ({ ok: true }),
      setSessionCookie: () => {}
    }));
    const res = await request(app).post(OPTIONS).set('Origin', 'https://ex.com').send({});
    expect(res.status).toBe(200);
  });

  test('constructs with no deps object and denies requests (isAllowedOrigin undefined -> 403)', async () => {
    const bare = express();
    bare.use(express.json());
    bare.use(createPasskeySigninRouter());
    const res = await request(bare).post(OPTIONS).set('Origin', 'https://ex.com').send({});
    expect(res.status).toBe(403);
  });

  test('uses default rateLimit when omitted', async () => {
    const app = express();
    app.use(express.json());
    app.use(createPasskeySigninRouter({
      isAllowedOrigin: () => true
    }));
    const res = await request(app).post(OPTIONS).set('Origin', 'https://ex.com').send({});
    expect(res.status).toBe(429);
  });
});
