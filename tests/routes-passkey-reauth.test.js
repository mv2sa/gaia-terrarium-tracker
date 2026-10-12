'use strict';

const express = require('express');
const request = require('supertest');
const { createPasskeyReauthRouter } = require('../routes/passkey');

const OPTIONS = '/api/auth-v2/passkey/reauth/options';
const VERIFY = '/api/auth-v2/passkey/reauth/verify';
const BASE = { target_id: 'keeper-1', action: 'promote_owner', final_role: 'owner', authority_revision: 4 };

function mounted(overrides = {}) {
  const service = overrides.service || { generateOptions: jest.fn(async () => ({ status: 200, body: { options: {}, ceremonyHandle: 'h' } })),
    verify: jest.fn(async () => ({ status: 200, body: { grant: 'g', expires_at: '2026-01-01T00:05:00.000Z' } })) };
  const local = overrides.local || { sessionFromRequest: jest.fn(() => ({ user: { id: 'owner-1', role: 'owner' }, session: { id: 'session-1' } })),
    listAccounts: jest.fn(() => [{ id: 'keeper-1', role: 'keeper', disabled: false }]), getAuthorityRevision: jest.fn(() => 4) };
  const app = express(); app.use(express.json());
  app.use(createPasskeyReauthRouter({ service, getLocalAuthService: () => local,
    isAllowedOrigin: overrides.isAllowedOrigin || (() => true), rateLimit: overrides.rateLimit || (() => ({ ok: true })),
    logger: overrides.logger || { error: jest.fn() } }));
  return { client: request(app), service, local };
}

describe('passkey re-auth router', () => {
  test('passes exact authenticated binding and never sets a session cookie', async () => {
    const { client, service } = mounted();
    const options = await client.post(OPTIONS).set('Origin', 'https://example.test').send(BASE);
    expect(options.status).toBe(200);
    expect(service.generateOptions).toHaveBeenCalledWith({ actorUserId: 'owner-1', sessionId: 'session-1',
      targetId: 'keeper-1', action: 'promote_owner', finalRole: 'owner', authorityRevision: 4,
      origin: 'https://example.test' });
    const verify = await client.post(VERIFY).set('Origin', 'https://example.test').send({ ...BASE,
      ceremonyHandle: 'h', response: { id: 'credential' } });
    expect(verify.status).toBe(200); expect(verify.headers['set-cookie']).toBeUndefined();
    expect(service.verify).toHaveBeenCalledWith(expect.objectContaining({ actorUserId: 'owner-1',
      sessionId: 'session-1', ceremonyHandle: 'h', response: { id: 'credential' } }));
  });

  test.each([['demote_owner', 'keeper'], ['remove_owner_access', 'keeper']])
  ('accepts active Owner target binding %s', async (action, final_role) => {
    const local = { sessionFromRequest: () => ({ user: { id: 'owner-1', role: 'owner' }, session: { id: 'session-1' } }),
      listAccounts: () => [{ id: 'owner-2', role: 'owner', disabled: false, removed: false, revocation_pending: false }],
      getAuthorityRevision: () => 4 };
    const { client, service } = mounted({ local });
    expect((await client.post(OPTIONS).set('Origin', 'https://example.test').send({ target_id: 'owner-2', action, final_role, authority_revision: 4 })).status).toBe(200);
    expect(service.generateOptions).toHaveBeenCalledWith(expect.objectContaining({ targetId: 'owner-2', action, finalRole: 'keeper' }));
  });

  test('accepts re-enable only for a removed disabled Keeper', async () => {
    const local = { sessionFromRequest: () => ({ user: { id: 'owner-1', role: 'owner' }, session: { id: 'session-1' } }),
      listAccounts: () => [{ id: 'keeper-1', role: 'keeper', disabled: true, removed: true, revocation_pending: false }],
      getAuthorityRevision: () => 4 };
    expect((await mounted({ local }).client.post(OPTIONS).set('Origin', 'https://example.test').send({
      target_id: 'keeper-1', action: 'reenable_keeper', final_role: 'keeper', authority_revision: 4 })).status).toBe(200);
  });

  test.each([['promote_owner', 'keeper'], ['demote_owner', 'owner'], ['remove_owner_access', 'owner']])
  ('rejects invalid transition pair %s -> %s', async (action, final_role) => {
    const { client } = mounted();
    expect((await client.post(OPTIONS).set('Origin', 'https://example.test').send({ ...BASE, action, final_role })).status).toBe(400);
  });

  test.each([
    ['no session', { local: { sessionFromRequest: () => null } }, 403],
    ['keeper actor', { local: { sessionFromRequest: () => ({ user: { id: 'k', role: 'keeper' }, session: { id: 's' } }) } }, 403],
    ['pending owner', { local: { sessionFromRequest: () => ({ user: { id: 'owner-1', role: 'owner', revocation_pending: true }, session: { id: 's' } }) } }, 403],
    ['auth recovery closed', { local: { humanAuthAvailable: () => false } }, 503],
    ['bad origin', { isAllowedOrigin: () => false }, 403],
    ['rate limited', { rateLimit: () => ({ ok: false, retryAfterSeconds: 7 }) }, 429],
    ['rate limited default retry', { rateLimit: () => ({ ok: false }) }, 429],
    ['stale revision', { local: { sessionFromRequest: () => ({ user: { id: 'owner-1', role: 'owner' }, session: { id: 's' } }), listAccounts: () => [{ id: 'keeper-1', role: 'keeper' }], getAuthorityRevision: () => 5 } }, 401],
    ['demo target', { local: { sessionFromRequest: () => ({ user: { id: 'owner-1', role: 'owner' }, session: { id: 's' } }), listAccounts: () => [{ id: 'keeper-1', role: 'demo' }], getAuthorityRevision: () => 4 } }, 401]
    ,['pending target', { local: { sessionFromRequest: () => ({ user: { id: 'owner-1', role: 'owner' }, session: { id: 's' } }), listAccounts: () => [{ id: 'keeper-1', role: 'keeper', revocation_pending: true }], getAuthorityRevision: () => 4 } }, 401]
    ,['removed target', { local: { sessionFromRequest: () => ({ user: { id: 'owner-1', role: 'owner' }, session: { id: 's' } }), listAccounts: () => [{ id: 'keeper-1', role: 'keeper', removed: true }], getAuthorityRevision: () => 4 } }, 401]
  ])('rejects %s', async (_name, options, status) => {
    const { client } = mounted(options);
    expect((await client.post(OPTIONS).set('Origin', 'https://example.test').send(BASE)).status).toBe(status);
  });

  test('rejects unknown request fields and sanitizes service exceptions', async () => {
    const { client } = mounted({ service: { generateOptions: async () => { throw new Error('/private'); } } });
    expect((await client.post(OPTIONS).set('Origin', 'https://example.test').send({ ...BASE, extra: true })).status).toBe(400);
    expect((await client.post(OPTIONS).set('Origin', 'https://example.test').send(BASE))).toMatchObject({
      status: 503, body: { code: 'PASSKEY_REAUTH_UNAVAILABLE' }
    });
  });

  test('bare defaults deny without throwing and verify guard short-circuits', async () => {
    const app = express(); app.use(express.json()); app.use(createPasskeyReauthRouter({
      getLocalAuthService: () => ({ sessionFromRequest: () => ({ user: { id: 'owner-1', role: 'owner' }, session: { id: 's' } }) })
    }));
    expect((await request(app).post(OPTIONS).send(BASE)).status).toBe(403);
    const { client, service } = mounted({ local: { sessionFromRequest: () => null } });
    expect((await client.post(VERIFY).send({})).status).toBe(403);
    expect(service.verify).not.toHaveBeenCalled();
    const rateDefault = express(); rateDefault.use(express.json()); rateDefault.use(createPasskeyReauthRouter({
      getLocalAuthService: () => ({ sessionFromRequest: () => ({ user: { id: 'owner-1', role: 'owner' }, session: { id: 's' } }) }),
      isAllowedOrigin: () => true
    }));
    expect((await request(rateDefault).post(OPTIONS).set('Origin', 'x').send(BASE)).status).toBe(429);
    expect((await mounted().client.post(OPTIONS).set('Origin', 'x')).status).toBe(400);
  });
});
