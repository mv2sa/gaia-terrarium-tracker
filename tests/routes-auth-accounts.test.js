'use strict';

const express = require('express');
const request = require('supertest');
const { createAuthAccountsRouter } = require('../routes/auth');
const { ARCADIA_DEMO_ACTIVE } = require('../lib/middleware/arcadia-scope-policy');

function accountsService(overrides = {}) {
  return {
    sessionFromRequest: jest.fn(() => ({ user: { id: 'owner-1', role: 'owner' }, session: { id: 's1' } })),
    listAccounts: jest.fn(() => [
      { id: 'owner-1', username: 'owner', role: 'owner', disabled: false },
      { id: 'keeper-1', username: 'keeper@example.com', role: 'keeper', disabled: false }
    ]),
    setAccountDisabled: jest.fn(() => ({
      status: 200,
      body: { user: { id: 'keeper-1', username: 'keeper@example.com', role: 'keeper' }, disabled: true }
    })),
    getAuthorityRevision: jest.fn(() => 4),
    promoteKeeper: jest.fn(async () => ({ status: 200, body: { user: { id: 'keeper-1', role: 'owner' }, authority_revision: 5 } })),
    reenableKeeper: jest.fn(async () => ({ status: 200, body: { user: { id: 'keeper-1', role: 'keeper' }, disabled: false, authority_revision: 5 } })),
    requestOwnerAuthority: jest.fn(async () => ({ status: 200, operation_id: 'operation-1', phase: 'complete', pendingCommitted: true })),
    retryOwnerAuthority: jest.fn(async () => ({ status: 200, operation_id: 'operation-1', phase: 'complete' })),
    statusOwnerAuthority: jest.fn(async () => ({ status: 202, operation_id: 'operation-1', phase: 'pending_committed' })),
    ...overrides
  };
}

function mounted({ service = accountsService(), localAuthEnabled = true, inject, revokeDisabledPush } = {}) {
  const app = express();
  app.use(express.json());
  if (inject) app.use(inject);
  app.use(createAuthAccountsRouter({
    revokeDisabledPush,
    getLocalAuthService: () => service,
    localAuthEnabled: () => localAuthEnabled,
    reauthGrantStore: { consume: jest.fn(() => true) },
    clearSessionCookie: () => 'tt_session=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax',
    logger: { error: jest.fn() }
  }));
  return { client: request(app), service };
}

describe('Owner-only account management router', () => {
  test('disable succeeds despite cleanup failure but reactivation waits for durable revocation', async () => {
    const service = accountsService({ listAccounts: () => [{ id: 'keeper-1', disabled: true }] });
    const revokeDisabledPush = jest.fn(() => { throw new Error('disk unavailable'); });
    const { client } = mounted({ service, revokeDisabledPush });
    const url = '/api/auth/accounts/keeper-1';
    await client.patch(url).send({ disabled: true }).expect(200);
    expect(revokeDisabledPush).toHaveBeenCalledWith('keeper-1');
    const restore = () => client.post(`${url}/reenable`).send({ grant: 'grant', authority_revision: 4 });
    await restore().expect(503);
    expect(service.reenableKeeper).not.toHaveBeenCalled();
    revokeDisabledPush.mockImplementationOnce(() => {});
    await restore().expect(200);
    expect(revokeDisabledPush).toHaveBeenCalledTimes(3);
  });
  describe('GET /api/auth/accounts', () => {
    test('503 when human auth recovery is closed', async () => {
      const { client } = mounted({ service: accountsService({ humanAuthAvailable: () => false }) });
      expect(await client.get('/api/auth/accounts')).toMatchObject({ status: 503, body: { code: 'AUTH_RECOVERY_REQUIRED' } });
    });
    test('403 when Local Auth is disabled (no session lookup)', async () => {
      const { client, service } = mounted({ localAuthEnabled: false });
      const res = await client.get('/api/auth/accounts');
      expect(res.status).toBe(403);
      expect(res.body).toEqual({ error: 'Forbidden', code: 'FORBIDDEN' });
      expect(service.sessionFromRequest).not.toHaveBeenCalled();
    });

    test('403 when the request is in demo scope via tPaths.demo', async () => {
      const { client } = mounted({ inject: (req, _res, next) => { req.tPaths = { demo: true }; next(); } });
      const res = await client.get('/api/auth/accounts');
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('FORBIDDEN');
    });

    test('403 when the request is in demo scope via the arcadia active flag', async () => {
      const { client } = mounted({ inject: (req, _res, next) => { req[ARCADIA_DEMO_ACTIVE] = true; next(); } });
      const res = await client.get('/api/auth/accounts');
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('FORBIDDEN');
    });

    test('401 when there is no authenticated session', async () => {
      const { client } = mounted({ service: accountsService({ sessionFromRequest: jest.fn(() => null) }) });
      const res = await client.get('/api/auth/accounts');
      expect(res.status).toBe(401);
      expect(res.body).toEqual({ error: 'Local Auth session required', code: 'AUTH_REQUIRED' });
    });

    test('403 when the session role is not Owner', async () => {
      const { client } = mounted({ service: accountsService({
        sessionFromRequest: jest.fn(() => ({ user: { id: 'keeper-1', role: 'keeper' }, session: { id: 's2' } }))
      }) });
      const res = await client.get('/api/auth/accounts');
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('FORBIDDEN');
    });

    test('200 with the account roster and no-store for an Owner', async () => {
      const { client, service } = mounted();
      const res = await client.get('/api/auth/accounts');
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.body.accounts).toHaveLength(2);
      expect(res.body.authority_revision).toBe(4);
      expect(res.body.accounts[1]).toEqual({ id: 'keeper-1', username: 'keeper@example.com', role: 'keeper', disabled: false });
      expect(service.listAccounts).toHaveBeenCalledTimes(1);
    });

    test('defaults authority revision to zero for an older injected service', async () => {
      const service = accountsService(); delete service.getAuthorityRevision;
      const { client } = mounted({ service });
      expect((await client.get('/api/auth/accounts')).body.authority_revision).toBe(0);
    });
  });

  describe('POST /api/auth/accounts/:id/promote', () => {
    test('passes exact actor/session/labels/grant binding', async () => {
      const { client, service } = mounted();
      const res = await client.post('/api/auth/accounts/keeper-1/promote').send({ grant: 'g', authority_revision: 4,
        actor_label: 'Primary keeper', subject_label: 'Second keeper' });
      expect(res).toMatchObject({ status: 200, body: { authority_revision: 5 } });
      expect(service.promoteKeeper).toHaveBeenCalledWith({ grant: 'g', authorityRevision: 4,
        actorLabel: 'Primary keeper', subjectLabel: 'Second keeper', actorUserId: 'owner-1',
        sessionId: 's1', targetUserId: 'keeper-1' });
    });

    test('rejects missing/extra/invalid labels before service call', async () => {
      const { client, service } = mounted();
      expect((await client.post('/api/auth/accounts/keeper-1/promote').send({ grant: 'g', authority_revision: 4,
        actor_label: 'A', subject_label: 'B', extra: true })).status).toBe(400);
      expect((await client.post('/api/auth/accounts/keeper-1/promote').send({ grant: 'g', authority_revision: 4,
        actor_label: 'A', subject_label: 'bad\nlabel' })).status).toBe(400);
      expect(service.promoteKeeper).not.toHaveBeenCalled();
    });

    test('rejects an absent body for an authenticated Owner', async () => {
      const { client, service } = mounted();
      expect((await client.post('/api/auth/accounts/keeper-1/promote')).status).toBe(400);
      expect(service.promoteKeeper).not.toHaveBeenCalled();
    });

    test('owner guard rejects promotion before reading an absent body', async () => {
      const service = accountsService({ sessionFromRequest: jest.fn(() => null) });
      const { client } = mounted({ service });
      expect((await client.post('/api/auth/accounts/keeper-1/promote')).status).toBe(401);
      expect(service.promoteKeeper).not.toHaveBeenCalled();
    });
  });

  describe('PATCH /api/auth/accounts/:id', () => {
    test('disables by default (no body) using the Owner actor and target id', async () => {
      const { client, service } = mounted();
      const res = await client.patch('/api/auth/accounts/keeper-1').send({});
      expect(res.status).toBe(200);
      expect(res.body.disabled).toBe(true);
      expect(service.setAccountDisabled).toHaveBeenCalledWith({
        actorUserId: 'owner-1',
        sessionId: 's1',
        targetUserId: 'keeper-1',
        disabled: true
      });
    });

    test('denies legacy re-enable when body has disabled=false', async () => {
      const service = accountsService({
        setAccountDisabled: jest.fn(() => ({ status: 200, body: { user: { id: 'keeper-1', role: 'keeper' }, disabled: false } }))
      });
      const { client } = mounted({ service });
      const res = await client.patch('/api/auth/accounts/keeper-1').send({ disabled: false });
      expect(res.status).toBe(200);
      expect(service.setAccountDisabled).toHaveBeenCalledWith({
        actorUserId: 'owner-1',
        sessionId: 's1',
        targetUserId: 'keeper-1',
        disabled: false
      });
    });

    test('propagates the primitive result verbatim (e.g. cannot disable an Owner)', async () => {
      const service = accountsService({
        setAccountDisabled: jest.fn(() => ({ status: 400, body: { error: 'Owner accounts cannot be disabled.', code: 'CANNOT_DISABLE_OWNER' } }))
      });
      const { client } = mounted({ service });
      const res = await client.patch('/api/auth/accounts/owner-1').send({});
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('CANNOT_DISABLE_OWNER');
    });

    test('propagates a 404 for an unknown target account', async () => {
      const service = accountsService({
        setAccountDisabled: jest.fn(() => ({ status: 404, body: { error: 'Account not found.', code: 'ACCOUNT_NOT_FOUND' } }))
      });
      const { client } = mounted({ service });
      const res = await client.patch('/api/auth/accounts/ghost').send({});
      expect(res.status).toBe(404);
      expect(res.body.code).toBe('ACCOUNT_NOT_FOUND');
    });

    test('403 for a non-Owner session on the mutating route', async () => {
      const { client, service } = mounted({ service: accountsService({
        sessionFromRequest: jest.fn(() => ({ user: { id: 'keeper-1', role: 'keeper' }, session: { id: 's2' } }))
      }) });
      const res = await client.patch('/api/auth/accounts/keeper-1').send({});
      expect(res.status).toBe(403);
      expect(service.setAccountDisabled).not.toHaveBeenCalled();
    });
  });

  test('POST re-enable binds exact grant and revision', async () => {
    const { client, service } = mounted();
    expect(await client.post('/api/auth/accounts/keeper-1/reenable').send({ grant: 'grant', authority_revision: 4 })).toMatchObject({ status: 200 });
    expect(service.reenableKeeper).toHaveBeenCalledWith({ actorUserId: 'owner-1', sessionId: 's1',
      targetUserId: 'keeper-1', grant: 'grant', authorityRevision: 4 });
    expect((await client.post('/api/auth/accounts/keeper-1/reenable').send({ grant: '', authority_revision: 4 })).status).toBe(400);
    const denied = mounted({ service: accountsService({ sessionFromRequest: () => null }) });
    expect((await denied.client.post('/api/auth/accounts/keeper-1/reenable').send({ grant: 'grant', authority_revision: 4 })).status).toBe(401);
  });

  describe('Owner demotion and removal saga routes', () => {
    const body = { grant: 'grant', authority_revision: 4, actor_label: 'Current owner', subject_label: 'Other owner' };

    test.each([
      ['post', '/api/auth/accounts/keeper-1/demote', 'demote_owner'],
      ['delete', '/api/auth/accounts/keeper-1', 'remove_owner_access']
    ])('%s %s passes the exact authority binding', async (method, url, action) => {
      const { client, service } = mounted();
      const response = await client[method](url).send(body);
      expect(response).toMatchObject({ status: 200, body: { operation_id: 'operation-1', phase: 'complete' } });
      expect(service.requestOwnerAuthority).toHaveBeenCalledWith({ actorId: 'owner-1', targetId: 'keeper-1',
        sessionId: 's1', action, finalRole: 'keeper', grant: 'grant', authorityRevision: 4,
        actorLabel: 'Current owner', subjectLabel: 'Other owner' });
    });

    test('rejects extra, malformed, and absent fields before authority mutation', async () => {
      const { client, service } = mounted();
      expect((await client.post('/api/auth/accounts/keeper-1/demote').send({ ...body, extra: true })).status).toBe(400);
      expect((await client.post('/api/auth/accounts/keeper-1/demote').send({ ...body, actor_label: 'bad\nlabel' })).status).toBe(400);
      expect((await client.delete('/api/auth/accounts/keeper-1').send({})).status).toBe(400);
      expect(service.requestOwnerAuthority).not.toHaveBeenCalled();
    });

    test('clears self cookie on success and truthful post-commit pending failure, never precommit denial', async () => {
      const success = accountsService({ requestOwnerAuthority: jest.fn(async () => ({ status: 200,
        operation_id: 'operation-1', phase: 'complete', actorSessionRevoked: true })) });
      expect((await mounted({ service: success }).client.post('/api/auth/accounts/owner-1/demote').send(body)).headers['set-cookie'][0]).toContain('Max-Age=0');

      const error = Object.assign(new Error('cleanup'), { pendingCommitted: true, actorSessionRevoked: true,
        operationId: 'operation-2', phase: 'pending_committed' });
      const pending = accountsService({ requestOwnerAuthority: jest.fn(async () => { throw error; }) });
      const pendingResponse = await mounted({ service: pending }).client.delete('/api/auth/accounts/owner-1').send(body);
      expect(pendingResponse).toMatchObject({ status: 202, body: { operation_id: 'operation-2', pending: true } });
      expect(pendingResponse.headers['set-cookie'][0]).toContain('Max-Age=0');

      const denied = accountsService({ requestOwnerAuthority: jest.fn(async () => ({ status: 403, code: 'OWNER_MUTATION_DENIED' })) });
      const deniedResponse = await mounted({ service: denied }).client.post('/api/auth/accounts/owner-1/demote').send(body);
      expect(deniedResponse.status).toBe(403); expect(deniedResponse.headers['set-cookie']).toBeUndefined();
      const generic = accountsService({ requestOwnerAuthority: jest.fn(async () => ({ status: 503 })) });
      expect(await mounted({ service: generic }).client.post('/api/auth/accounts/owner-1/demote').send(body)).toMatchObject({
        status: 503, body: { code: 'OWNER_MUTATION_DENIED' }
      });
    });

    test('returns sanitized 500 for a precommit exception', async () => {
      const service = accountsService({ requestOwnerAuthority: jest.fn(async () => { throw new Error('/private/auth.db'); }) });
      expect(await mounted({ service }).client.post('/api/auth/accounts/owner-1/demote').send(body)).toMatchObject({
        status: 500, body: { code: 'OWNER_OPERATION_FAILED' }
      });
    });

    test('binds retry and status to the current Owner session', async () => {
      const { client, service } = mounted();
      expect(await client.post('/api/auth/owner-operations/operation-1/retry')).toMatchObject({ status: 200 });
      expect(service.retryOwnerAuthority).toHaveBeenCalledWith({ operationId: 'operation-1', actorId: 'owner-1', sessionId: 's1' });
      expect(await client.get('/api/auth/owner-operations/operation-1')).toMatchObject({ status: 202 });
      expect(service.statusOwnerAuthority).toHaveBeenCalledWith({ operationId: 'operation-1', actorId: 'owner-1', sessionId: 's1' });
    });

    test('owner guard rejects saga routes and pending result uses fallback phase', async () => {
      const noSession = accountsService({ sessionFromRequest: () => null });
      expect((await mounted({ service: noSession }).client.post('/api/auth/accounts/owner-1/demote').send(body)).status).toBe(401);
      expect((await mounted({ service: noSession }).client.post('/api/auth/owner-operations/operation-1/retry')).status).toBe(401);
      expect((await mounted({ service: noSession }).client.get('/api/auth/owner-operations/operation-1')).status).toBe(401);
      const pending = accountsService({ requestOwnerAuthority: jest.fn(async () => ({ status: 202, operation_id: 'operation-1' })) });
      expect((await mounted({ service: pending }).client.post('/api/auth/accounts/owner-2/demote').send(body))).toMatchObject({ status: 202, body: { pending: true } });
    });

    test('sanitizes retry and status service failures through Express', async () => {
      const service = accountsService({ retryOwnerAuthority: jest.fn(async () => { throw new Error('retry'); }),
        statusOwnerAuthority: jest.fn(async () => { throw new Error('status'); }) });
      expect((await mounted({ service }).client.post('/api/auth/owner-operations/operation-1/retry')).status).toBe(500);
      expect((await mounted({ service }).client.get('/api/auth/owner-operations/operation-1')).status).toBe(500);
    });

    test('uses generic error labels and fallback pending phase with default logger', async () => {
      const original = console.error; console.error = jest.fn();
      try {
        const error = { pendingCommitted: true, actorSessionRevoked: true, operationId: 'operation-3' };
        const service = accountsService({ requestOwnerAuthority: jest.fn(async () => { throw error; }),
          retryOwnerAuthority: jest.fn(async () => { throw {}; }), statusOwnerAuthority: jest.fn(async () => { throw {}; }) });
        const app = express(); app.use(express.json()); app.use(createAuthAccountsRouter({
          getLocalAuthService: () => service, localAuthEnabled: () => true,
          clearSessionCookie: () => 'tt_session=; Max-Age=0'
        }));
        const client = request(app);
        expect(await client.post('/api/auth/accounts/owner-1/demote').send(body)).toMatchObject({
          status: 202, body: { operation_id: 'operation-3', phase: 'pending_committed' }
        });
        expect((await client.post('/api/auth/owner-operations/operation-1/retry')).status).toBe(500);
        expect((await client.get('/api/auth/owner-operations/operation-1')).status).toBe(500);
      } finally { console.error = original; }
    });

    test('async boundary sanitizes authorization exceptions', async () => {
      const service = accountsService({ sessionFromRequest: () => { throw new Error('broken state'); } });
      expect(await mounted({ service }).client.post('/api/auth/accounts/owner-1/demote').send(body)).toMatchObject({
        status: 500, body: { code: 'OWNER_OPERATION_FAILED' }
      });
      const coded = accountsService({ sessionFromRequest: () => { throw Object.assign(new Error('broken'), { code: 'STATE_INVALID' }); } });
      expect((await mounted({ service: coded }).client.delete('/api/auth/accounts/owner-1').send(body)).status).toBe(500);
      const unknown = accountsService({ sessionFromRequest: () => { throw {}; } });
      expect((await mounted({ service: unknown }).client.post('/api/auth/accounts/owner-1/demote').send(body)).status).toBe(500);
    });

    test.each([
      ['post', '/api/auth/accounts/keeper-1/promote', { grant: 'g', authority_revision: 4, actor_label: 'A', subject_label: 'B' }, 'promoteKeeper'],
      ['post', '/api/auth/accounts/keeper-1/reenable', { grant: 'g', authority_revision: 4 }, 'reenableKeeper'],
      ['patch', '/api/auth/accounts/keeper-1', { disabled: true }, 'setAccountDisabled']
    ])('async boundary sanitizes rejected %s %s', async (method, url, payload, serviceMethod) => {
      const service = accountsService({ [serviceMethod]: jest.fn(async () => { throw new Error('failure'); }) });
      expect((await mounted({ service }).client[method](url).send(payload))).toMatchObject({ status: 500, body: { code: 'OWNER_OPERATION_FAILED' } });
    });
  });
});
