'use strict';

const express = require('express');
const request = require('supertest');
const { createPasskeyReauthRouter } = require('../lib/route-wiring/passkey-reauth-wiring');

function fakeAuth() {
  return { $context: Promise.resolve({}), revokePasskeySession: jest.fn(async () => {}),
    pruneExpiredPasskeyVerifications: jest.fn(), api: {
      generatePasskeyAuthenticationOptions: jest.fn(async () => ({ response: { challenge: 'c' },
        headers: new Map([['set-cookie', 'better-auth.better-auth-passkey=value; Path=/']]) })),
      verifyPasskeyAuthentication: jest.fn(async () => ({ response: { session: { token: 'ba', userId: 'localauth:owner-1' }, user: { id: 'localauth:owner-1' } } }))
    } };
}

describe('passkey re-auth wiring', () => {
  test('is inert unless passkey sign-in is enabled', async () => {
    const router = createPasskeyReauthRouter({ env: {}, notesDir: '/n', authStoragePaths: () => ({}) });
    const app = express(); app.use(express.json()); app.use(router);
    expect((await request(app).post('/api/auth-v2/passkey/reauth/options').send({})).status).toBe(404);
  });

  test('uses the shared grant store and revokes BA session without Local Auth minting', async () => {
    const auth = fakeAuth(); const grants = { issue: jest.fn(() => ({ grant: 'g', expires_at: 'x' })) };
    const local = { sessionFromRequest: () => ({ user: { id: 'owner-1', role: 'owner' }, session: { id: 'session-1' } }),
      listAccounts: () => [{ id: 'keeper-1', role: 'keeper' }], getAuthorityRevision: () => 4,
      startSessionForUser: jest.fn() };
    const router = createPasskeyReauthRouter({ env: { AUTH_V2_ENABLED: '1', AUTH_V2_PASSKEY_SIGNIN: '1',
      AUTH_ALLOWED_ORIGINS: 'https://example.test', BETTER_AUTH_BASE_URL: 'https://example.test' }, notesDir: '/n',
      authStoragePaths: () => ({}), getLocalAuthService: () => local, reauthGrantStore: grants,
      importImpl: async () => ({ createAuthV2Adapter: () => auth }) });
    const app = express(); app.use(express.json()); app.use((req, _res, next) => { req.headers.cookie = 'tt_session=local'; next(); }); app.use(router);
    const body = { target_id: 'keeper-1', action: 'promote_owner', final_role: 'owner', authority_revision: 4 };
    const options = await request(app).post('/api/auth-v2/passkey/reauth/options').set('Origin', 'https://example.test').send(body);
    const result = await request(app).post('/api/auth-v2/passkey/reauth/verify').set('Origin', 'https://example.test')
      .send({ ...body, ceremonyHandle: options.body.ceremonyHandle, response: { id: 'cred' } });
    expect(result).toMatchObject({ status: 200, body: { grant: 'g' } });
    expect(auth.revokePasskeySession).toHaveBeenCalledWith('ba');
    expect(local.startSessionForUser).not.toHaveBeenCalled(); expect(result.headers['set-cookie']).toBeUndefined();
  });
});
