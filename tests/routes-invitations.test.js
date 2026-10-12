'use strict';

const express = require('express');
const request = require('supertest');
const { createInvitationAcceptanceRouter, createInvitationManagementRouter } = require('../routes/invitations');

function service(overrides = {}) {
  return {
    issue: jest.fn(() => ({ status: 201, body: { id: 'invite-1' } })),
    list: jest.fn(() => [{ id: 'invite-1' }]),
    revoke: jest.fn(() => ({ status: 200, body: { revoked: true } })),
    accept: jest.fn(() => ({ status: 201, body: { account: { status: 'pending_verification' } } })),
    activate: jest.fn(() => ({ status: 201, body: { activated: true } })),
    ...overrides
  };
}

function appFor({ auth, service: invitationService = service(), activationLimiter } = {}) {
  const app = express();
  app.use(express.json());
  if (auth) app.use((req, _res, next) => { req.auth = { user: auth }; next(); });
  app.use(createInvitationAcceptanceRouter({ service: invitationService, activationLimiter }));
  app.use(createInvitationManagementRouter({ service: invitationService }));
  return { client: request(app), service: invitationService };
}

describe('invitation routes', () => {
  test('keeps acceptance public and passes only token payload', async () => {
    const { client, service: invitationService } = appFor();
    const response = await client.post('/api/auth/invitations/accept').send({ token: 'v1.test' });
    expect(response.status).toBe(201);
    expect(invitationService.accept).toHaveBeenCalledWith({ token: 'v1.test' });
  });

  test('sanitizes unexpected acceptance failures to a 503 without leaking internal detail', async () => {
    const invitationService = service({ accept: jest.fn(() => { throw new Error('storage /notes/auth/auth.db not secure'); }) });
    const { client } = appFor({ service: invitationService });
    const response = await client.post('/api/auth/invitations/accept').send({ token: 'v1.test' });
    expect(response.status).toBe(503);
    expect(response.body).toEqual({ error: 'Invitation service unavailable.', code: 'INVITATION_SERVICE_UNAVAILABLE' });
    expect(JSON.stringify(response.body)).not.toContain('auth.db');
  });

  test('keeps activation public and passes the full payload plus req.ip to the service', async () => {
    const { client, service: invitationService } = appFor();
    const response = await client.post('/api/auth/invitations/activate')
      .send({ token: 'v1.test', password: 'password12345', confirmPassword: 'password12345' });
    expect(response.status).toBe(201);
    expect(response.body).toEqual({ activated: true });
    expect(invitationService.activate).toHaveBeenCalledWith(
      { token: 'v1.test', password: 'password12345', confirmPassword: 'password12345' },
      expect.objectContaining({ ip: expect.any(String) })
    );
  });

  test('rate-limits activation per IP before touching the service', async () => {
    const invitationService = service();
    const activationLimiter = { check: jest.fn(() => ({ allowed: false })) };
    const { client } = appFor({ service: invitationService, activationLimiter });
    const response = await client.post('/api/auth/invitations/activate')
      .send({ token: 'v1.test', password: 'password12345', confirmPassword: 'password12345' });
    expect(response.status).toBe(429);
    expect(response.body.code).toBe('AUTH_RATE_LIMITED');
    expect(invitationService.activate).not.toHaveBeenCalled();
  });

  test('allows activation through when the limiter permits it', async () => {
    const invitationService = service();
    const activationLimiter = { check: jest.fn(() => ({ allowed: true })) };
    const { client } = appFor({ service: invitationService, activationLimiter });
    const response = await client.post('/api/auth/invitations/activate')
      .send({ token: 'v1.test', password: 'password12345', confirmPassword: 'password12345' });
    expect(response.status).toBe(201);
    expect(activationLimiter.check).toHaveBeenCalled();
    expect(invitationService.activate).toHaveBeenCalled();
  });

  test('sanitizes unexpected activation failures to a 503 without leaking internal detail', async () => {
    const invitationService = service({ activate: jest.fn(() => { throw new Error('storage /notes/auth/auth.db not secure'); }) });
    const { client } = appFor({ service: invitationService });
    const response = await client.post('/api/auth/invitations/activate')
      .send({ token: 'v1.test', password: 'password12345', confirmPassword: 'password12345' });
    expect(response.status).toBe(503);
    expect(response.body).toEqual({ error: 'Invitation service unavailable.', code: 'INVITATION_SERVICE_UNAVAILABLE' });
    expect(JSON.stringify(response.body)).not.toContain('auth.db');
  });

  test('allows Owners to manage invitations using req.auth identity', async () => {
    const { client, service: invitationService } = appFor({ auth: { id: 'owner-1', role: 'admin' } });
    expect((await client.post('/api/auth/invitations').send({ email: 'a@example.test', role: 'keeper' })).status).toBe(201);
    expect(invitationService.issue).toHaveBeenCalledWith(expect.objectContaining({ actorId: 'owner-1', actorRole: 'admin' }));
    expect((await client.get('/api/auth/invitations')).body.invitations).toEqual([{ id: 'invite-1' }]);
    expect((await client.delete('/api/auth/invitations/invite-1')).status).toBe(200);
  });

  test('denies missing, Demo, and Keeper identities from management', async () => {
    for (const auth of [undefined, { id: 'keeper', role: 'keeper' }, { id: 'demo', role: 'demo' }]) {
      const { client } = appFor({ auth });
      expect((await client.post('/api/auth/invitations').send({})).status).toBe(403);
    }
  });

  test('handles missing auth/session objects without elevating invitation management', async () => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.auth = null; next(); });
    app.use(createInvitationManagementRouter({ service: service() }));
    expect((await request(app).get('/api/auth/invitations')).status).toBe(403);
  });

  test('sanitizes unexpected issue failures to a 503 without leaking internal detail', async () => {
    const invitationService = service({ issue: jest.fn(() => { throw new Error('internal token /notes/auth/auth.db'); }) });
    const { client } = appFor({ auth: { id: 'owner-1', role: 'owner' }, service: invitationService });
    const response = await client.post('/api/auth/invitations');
    expect(response.status).toBe(503);
    expect(response.body).toEqual({ error: 'Invitation service unavailable.', code: 'INVITATION_SERVICE_UNAVAILABLE' });
    expect(JSON.stringify(response.body)).not.toContain('token');
    expect(JSON.stringify(response.body)).not.toContain('auth.db');
  });

  test('passes a sanitized delivery-failure result through without leaking transport details', async () => {
    const invitationService = service({ issue: jest.fn(() => ({ status: 503, body: { error: 'Invitation service unavailable.', code: 'INVITATION_DELIVERY_FAILED' } })) });
    const { client } = appFor({ auth: { id: 'owner-1', role: 'owner' }, service: invitationService });
    const response = await client.post('/api/auth/invitations').send({ email: 'a@example.test', role: 'keeper' });
    expect(response.status).toBe(503);
    expect(response.body).toEqual({ error: 'Invitation service unavailable.', code: 'INVITATION_DELIVERY_FAILED' });
    expect(JSON.stringify(response.body)).not.toContain('secret');
  });

  test('passes malformed owner issue results through without leaking tokens', async () => {
    const invitationService = service({ issue: jest.fn(() => ({ status: 400, body: { error: 'Invitation request is invalid.', code: 'INVITATION_INVALID' } })) });
    const { client } = appFor({ auth: { id: 'owner-1', role: 'owner' }, service: invitationService });
    const response = await client.post('/api/auth/invitations').send({ email: 'bad', role: 'keeper' });
    expect(response.status).toBe(400);
    expect(response.body).toEqual({ error: 'Invitation request is invalid.', code: 'INVITATION_INVALID' });
    expect(JSON.stringify(response.body)).not.toContain('secret');
  });
});
