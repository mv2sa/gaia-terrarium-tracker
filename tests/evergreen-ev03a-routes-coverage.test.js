'use strict';

const express = require('express');
const request = require('supertest');
const { createAuthRouter } = require('../routes/auth');
const { createPasskeyReauthRouter } = require('../routes/passkey');
const { createPasskeyReauthRouter: createWiredPasskeyReauthRouter } = require('../lib/route-wiring/passkey-reauth-wiring');
const { createAuthService } = require('../lib/services/auth');

const BODY = { password: 'long-enough-password', target_id: 'keeper-1', action: 'promote_owner',
  final_role: 'owner', authority_revision: 4 };

function authApp(overrides = {}) {
  const service = { configured: () => true,
    sessionFromRequest: jest.fn(() => ({ user: { id: 'owner-1', role: 'owner' }, session: { id: 'session-1' } })),
    listAccounts: jest.fn(() => [{ id: 'keeper-1', role: 'keeper', disabled: false }]),
    verifyCurrentPassword: jest.fn(() => ({ authorityRevision: 4 })), ...overrides.service };
  const app = express(); app.use(express.json());
  const deps = { getLocalAuthService: () => service, localAuthEnabled: () => true,
    renderLocalAuthPage: () => {}, renderLocalAuthRecoveryPage: () => {}, renderPasswordResetPage: () => {},
    renderPasswordResetRequestPage: () => {}, clearSessionCookie: () => '',
    reauthGrantStore: overrides.store === undefined ? { issue: jest.fn(() => ({ grant: 'g', expires_at: 'x' })) } : overrides.store,
    reauthRateLimit: overrides.rate || (() => ({ allowed: true, retryAfterMs: 0 })) };
  if (overrides.useDefaultRate) delete deps.reauthRateLimit;
  app.use(createAuthRouter(deps));
  return { client: request(app), service };
}

describe('EV-03A password re-auth HTTP contract', () => {
  test('returns a bound grant with no-store', async () => {
    const { client, service } = authApp(); const response = await client.post('/api/auth/reauth/password').send(BODY);
    expect(response).toMatchObject({ status: 200, body: { grant: 'g', expires_at: 'x' } });
    expect(response.headers['cache-control']).toBe('no-store');
    expect(service.verifyCurrentPassword).toHaveBeenCalledWith({ password: BODY.password, sessionId: 'session-1' });
  });

  test.each([['demote_owner'], ['remove_owner_access']])('issues %s grant only for an active Owner target', async action => {
    const body = { ...BODY, target_id: 'owner-2', action, final_role: 'keeper' };
    const { client } = authApp({ service: { listAccounts: () => [{ id: 'owner-2', role: 'owner', disabled: false, removed: false, revocation_pending: false }] } });
    expect((await client.post('/api/auth/reauth/password').send(body)).status).toBe(200);
    for (const target of [
      { id: 'owner-2', role: 'owner', disabled: true },
      { id: 'owner-2', role: 'owner', removed: true },
      { id: 'owner-2', role: 'owner', revocation_pending: true },
      { id: 'owner-2', role: 'keeper' }
    ]) {
      expect((await authApp({ service: { listAccounts: () => [target] } }).client.post('/api/auth/reauth/password').send(body)).status).toBe(401);
    }
  });

  test('issues re-enable grant only for a removed disabled Keeper', async () => {
    const body = { ...BODY, target_id: 'keeper-1', action: 'reenable_keeper', final_role: 'keeper' };
    const active = { id: 'keeper-1', role: 'keeper', disabled: true, removed: true, revocation_pending: false };
    expect((await authApp({ service: { listAccounts: () => [active] } }).client.post('/api/auth/reauth/password').send(body)).status).toBe(200);
    expect((await authApp({ service: { listAccounts: () => [{ ...active, removed: false }] } }).client.post('/api/auth/reauth/password').send(body)).status).toBe(200);
    for (const target of [{ ...active, disabled: false }, { ...active, revocation_pending: true }]) {
      expect((await authApp({ service: { listAccounts: () => [target] } }).client.post('/api/auth/reauth/password').send(body)).status).toBe(401);
    }
  });

  test('rejects an absent body for an authenticated Owner', async () => {
    expect((await authApp().client.post('/api/auth/reauth/password')).status).toBe(401);
  });

  test.each([
    ['no session', { service: { sessionFromRequest: () => null } }, BODY, 401],
    ['keeper actor', { service: { sessionFromRequest: () => ({ user: { id: 'k', role: 'keeper' }, session: { id: 's' } }) } }, BODY, 401],
    ['unknown field', {}, { ...BODY, extra: true }, 401],
    ['bad action', {}, { ...BODY, action: 'remove' }, 401],
    ['missing target', {}, { ...BODY, target_id: '' }, 401],
    ['stale revision', { service: { verifyCurrentPassword: () => ({ authorityRevision: 5 }) } }, BODY, 401],
    ['bad password', { service: { verifyCurrentPassword: () => null } }, BODY, 401],
    ['missing target account', { service: { listAccounts: () => [] } }, BODY, 401],
    ['disabled target', { service: { listAccounts: () => [{ id: 'keeper-1', role: 'keeper', disabled: true }] } }, BODY, 401],
    ['pending target', { service: { listAccounts: () => [{ id: 'keeper-1', role: 'keeper', revocation_pending: true }] } }, BODY, 401],
    ['removed target', { service: { listAccounts: () => [{ id: 'keeper-1', role: 'keeper', removed: true }] } }, BODY, 401],
    ['demo target', { service: { listAccounts: () => [{ id: 'keeper-1', role: 'demo' }] } }, BODY, 401],
    ['rate limited', { rate: () => ({ allowed: false, retryAfterMs: 1 }) }, BODY, 429],
    ['default rate limiter', { useDefaultRate: true }, BODY, 429],
    ['store unavailable', { store: null }, BODY, 429]
  ])('rejects %s', async (_name, options, body, status) => {
    expect((await authApp(options).client.post('/api/auth/reauth/password').send(body)).status).toBe(status);
  });
});

describe('EV-03A defensive passkey route/wiring defaults', () => {
  test('bare route defaults deny and verify exceptions are sanitized', async () => {
    const bare = express(); bare.use(express.json()); bare.use(createPasskeyReauthRouter());
    expect((await request(bare).post('/api/auth-v2/passkey/reauth/options').send({})).status).toBe(403);

    const local = { sessionFromRequest: () => ({ user: { id: 'owner-1', role: 'owner' }, session: { id: 's' } }),
      listAccounts: () => [{ id: 'keeper-1', role: 'keeper' }], getAuthorityRevision: () => 4 };
    const app = express(); app.use(express.json()); app.use(createPasskeyReauthRouter({
      service: { generateOptions: async () => ({ status: 200, body: {} }), verify: async () => { throw new Error('/private'); } },
      getLocalAuthService: () => local, isAllowedOrigin: () => true, rateLimit: () => ({ ok: true }), logger: { error: jest.fn() } }));
    const body = { target_id: 'keeper-1', action: 'promote_owner', final_role: 'owner', authority_revision: 4,
      ceremonyHandle: 'h', response: { id: 'c' } };
    expect((await request(app).post('/api/auth-v2/passkey/reauth/verify').set('Origin', 'x').send(body))).toMatchObject({
      status: 503, body: { code: 'PASSKEY_REAUTH_UNAVAILABLE' }
    });
    expect((await request(app).post('/api/auth-v2/passkey/reauth/verify').set('Origin', 'x').send({ ...body, extra: true })).status).toBe(400);
  });

  test('wiring default is inert and enabled fallback origin is enforced', async () => {
    expect(typeof createWiredPasskeyReauthRouter()).toBe('function');
    const router = createWiredPasskeyReauthRouter({ env: { AUTH_V2_ENABLED: '1', AUTH_V2_PASSKEY_SIGNIN: '1',
      BETTER_AUTH_BASE_URL: 'https://example.test' }, notesDir: '/n', authStoragePaths: () => ({}),
      getLocalAuthService: () => ({ sessionFromRequest: () => null }), reauthGrantStore: {} });
    const app = express(); app.use(express.json()); app.use(router);
    expect((await request(app).post('/api/auth-v2/passkey/reauth/options').set('Origin', 'https://evil.test').send({})).status).toBe(403);
  });
});

test('auth composition exports the exact shared re-auth dependencies', () => {
  const store = {}; const limit = jest.fn();
  const service = createAuthService({ notesDir: '/n', env: {}, authStoragePaths: () => ({ authDir: '/a', setupTokenFile: '/t' }),
    localAuthRuntime: {}, createLocalAuthService: jest.fn(() => ({})), localAuthEnabled: () => true,
    reauthGrantStore: store, reauthRateLimit: limit });
  expect(service.reauthGrantStore).toBe(store); expect(service.reauthRateLimit).toBe(limit);
});
