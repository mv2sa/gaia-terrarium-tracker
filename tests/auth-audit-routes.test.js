'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const request = require('supertest');
const { readAuditLog } = require('../lib/auth-audit');

// Mock the invitation service to inject a mock delivery hook
const mockInvitationsModule = jest.requireActual('../lib/services/invitations');
jest.mock('../lib/services/invitations', () => {
  return {
    ...mockInvitationsModule,
    createInvitationService: (deps) => {
      const mockHook = jest.fn(() => ({ status: 'sent' }));
      global.mockDeliveryHook = mockHook;
      return mockInvitationsModule.createInvitationService({
        ...deps,
        deliveryHook: mockHook
      });
    }
  };
});

// Mock the auth-audit module to allow throwing read errors
jest.mock('../lib/auth-audit', () => {
  const actual = jest.requireActual('../lib/auth-audit');
  return {
    ...actual,
    readAuditLog: (notesDir) => {
      const mode = global.mockReadAuditLogThrow;
      if (mode === 'code') { const e = new Error('boom'); e.code = 'EIO'; throw e; }
      if (mode === 'null') { throw null; }
      if (mode) { throw new Error('mock read error'); }
      return actual.readAuditLog(notesDir);
    }
  };
});

function makeApp() {
  jest.resetModules();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'auth-audit-routes-'));
  process.env.LOCAL_AUTH_ENABLED = '1';
  process.env.AUTH_V2_ENABLED = '1';
  process.env.NOTES_DIR = path.join(root, 'notes');
  process.env.TIMELAPSE_DIR = path.join(root, 'timelapse');
  process.env.PUBLIC_DIR = path.join(root, 'public');
  fs.mkdirSync(path.join(process.env.NOTES_DIR, 'primary'), { recursive: true });
  fs.mkdirSync(process.env.TIMELAPSE_DIR, { recursive: true });
  fs.mkdirSync(process.env.PUBLIC_DIR, { recursive: true });
  fs.writeFileSync(path.join(process.env.NOTES_DIR, 'terrariums.json'), JSON.stringify({
    default_terrarium: 'primary',
    terrariums: [{ id: 'primary', name: 'Primary', species: 'Example species', theme: 'tropical', has_sensors: false, has_camera: false }]
  }), 'utf8');
  return { app: require('../server'), root };
}

async function readSetupToken(app, root) {
  await request(app).get('/api/auth/status');
  return fs.readFileSync(path.join(root, 'notes', 'setup-token.txt'), 'utf8').trim();
}

function setRole(root, username, role) {
  const filePath = path.join(root, 'notes', 'auth', 'local-auth.json');
  const state = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  const user = state.users.find(u => u.username === username);
  if (user) {
    user.role = role;
  }
  fs.writeFileSync(filePath, JSON.stringify(state, null, 2), 'utf8');
}

afterEach(() => {
  delete process.env.LOCAL_AUTH_ENABLED;
  delete process.env.AUTH_V2_ENABLED;
  if (global.mockDeliveryHook) {
    global.mockDeliveryHook.mockClear();
  }
});

describe('Auth Audit Routes and Invitation Logging', () => {
  test('requires authentication for audit log routes', async () => {
    const { app } = makeApp();
    const res1 = await request(app).get('/api/auth/audit');
    expect(res1.status).toBe(401);

    const res2 = await request(app).get('/api/auth/audit/download');
    expect(res2.status).toBe(401);
  }, 30000);

  test('allows owner/admin and denies keeper/demo roles', async () => {
    const { app, root } = makeApp();
    const setupToken = await readSetupToken(app, root);

    // Setup admin account
    const setup = await request(app).post('/api/auth/setup').send({
      setupToken,
      username: 'Admin',
      email: 'admin@example.com',
      password: 'long-enough-password',
      confirmPassword: 'long-enough-password'
    });
    expect(setup.status).toBe(200);
    const cookie = setup.headers['set-cookie'][0];

    // Owner/admin should be allowed
    const resOwner = await request(app).get('/api/auth/audit').set('Cookie', cookie);
    expect(resOwner.status).toBe(200);
    expect(resOwner.body).toHaveProperty('events');

    // Change role to keeper
    setRole(root, 'admin', 'keeper');
    const resKeeper = await request(app).get('/api/auth/audit').set('Cookie', cookie);
    expect(resKeeper.status).toBe(403);
    const resKeeperDownload = await request(app).get('/api/auth/audit/download').set('Cookie', cookie);
    expect(resKeeperDownload.status).toBe(403);

    // Change role to demo
    setRole(root, 'admin', 'demo');
    const resDemo = await request(app).get('/api/auth/audit').set('Cookie', cookie);
    expect(resDemo.status).toBe(403);
  });

  test('JSON API and JSONL download share export logic and return correct data', async () => {
    const { app, root } = makeApp();
    const setupToken = await readSetupToken(app, root);

    // Setup admin account
    const setup = await request(app).post('/api/auth/setup').send({
      setupToken,
      username: 'Admin',
      email: 'admin@example.com',
      password: 'long-enough-password',
      confirmPassword: 'long-enough-password'
    });
    const cookie = setup.headers['set-cookie'][0];

    // Trigger a recovery attempt to generate an audit log entry
    await request(app).post('/api/auth/recover').send({
      setupToken: 'wrong-token',
      identifier: 'admin@example.com',
      password: 'brand-new-password-456',
      confirmPassword: 'brand-new-password-456'
    });

    // Verify JSON API
    const resJson = await request(app).get('/api/auth/audit').set('Cookie', cookie);
    expect(resJson.status).toBe(200);
    expect(resJson.body.events).toHaveLength(1);
    expect(resJson.body.events[0]).toMatchObject({
      event: 'local_auth_recovery',
      outcome: 'invalid_credentials'
    });

    // Verify JSONL download
    const resJsonl = await request(app).get('/api/auth/audit/download').set('Cookie', cookie);
    expect(resJsonl.status).toBe(200);
    expect(resJsonl.headers['content-type']).toContain('application/x-ndjson');
    expect(resJsonl.headers['cache-control']).toContain('no-store');
    expect(resJsonl.headers['content-disposition']).toContain('attachment; filename="audit-log.jsonl"');

    const lines = resJsonl.text.trim().split('\n');
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0])).toMatchObject({
      event: 'local_auth_recovery',
      outcome: 'invalid_credentials'
    });
  });

  test('records invitation issue, delivery failure, activation, accept, and revoke events', async () => {
    const { app, root } = makeApp();
    const setupToken = await readSetupToken(app, root);

    // Setup admin account
    const setup = await request(app).post('/api/auth/setup').send({
      setupToken,
      username: 'Admin',
      email: 'admin@example.com',
      password: 'long-enough-password',
      confirmPassword: 'long-enough-password'
    });
    const cookie = setup.headers['set-cookie'][0];

    // 1. Issue invitation (delivery success -> activation)
    const issueRes = await request(app)
      .post('/api/auth/invitations')
      .set('Cookie', cookie)
      .send({ email: 'keeper@example.com', role: 'keeper' });
    expect(issueRes.status).toBe(201);
    const invitationId = issueRes.body.id;

    // Verify audit log has invitation_issue and invitation_activation
    let logRes = await request(app).get('/api/auth/audit').set('Cookie', cookie);
    expect(logRes.body.events).toHaveLength(2);
    expect(logRes.body.events[0]).toMatchObject({
      event: 'invitation_issue',
      outcome: 'success',
      invitationId,
      role: 'keeper'
    });
    expect(logRes.body.events[0].recipientEmailHash).toBeUndefined();
    expect(logRes.body.events[1]).toMatchObject({
      event: 'invitation_activation',
      outcome: 'success',
      invitationId,
      role: 'keeper'
    });

    // Get the token from the mock delivery hook
    expect(global.mockDeliveryHook).toHaveBeenCalled();
    const token = global.mockDeliveryHook.mock.calls[0][0].token;

    // 2. Accept invitation
    const acceptRes = await request(app)
      .post('/api/auth/invitations/accept')
      .send({ token });
    expect(acceptRes.status).toBe(201);

    // Verify audit log has invitation_accept
    logRes = await request(app).get('/api/auth/audit').set('Cookie', cookie);
    expect(logRes.body.events).toHaveLength(3);
    expect(logRes.body.events[2]).toMatchObject({
      event: 'invitation_accept',
      outcome: 'success',
      invitationId,
      role: 'keeper'
    });

    // 3. Issue another invitation and revoke it
    const issueRes2 = await request(app)
      .post('/api/auth/invitations')
      .set('Cookie', cookie)
      .send({ email: 'keeper2@example.com', role: 'keeper' });
    expect(issueRes2.status).toBe(201);
    const invitationId2 = issueRes2.body.id;

    const revokeRes = await request(app)
      .delete(`/api/auth/invitations/${invitationId2}`)
      .set('Cookie', cookie);
    expect(revokeRes.status).toBe(200);

    // Verify audit log has invitation_revoke
    logRes = await request(app).get('/api/auth/audit').set('Cookie', cookie);
    expect(logRes.body.events).toHaveLength(6); // 2 from first issue, 1 from accept, 2 from second issue, 1 from revoke
    expect(logRes.body.events[5]).toMatchObject({
      event: 'invitation_revoke',
      outcome: 'success',
      invitationId: invitationId2,
      role: 'keeper'
    });

    // 4. Issue invitation with failed delivery
    global.mockDeliveryHook.mockImplementationOnce(() => {
      throw new Error('delivery failed');
    });
    const issueRes3 = await request(app)
      .post('/api/auth/invitations')
      .set('Cookie', cookie)
      .send({ email: 'keeper3@example.com', role: 'keeper' });
    expect(issueRes3.status).toBe(503);

    // Verify audit log has invitation_delivery_failure
    logRes = await request(app).get('/api/auth/audit').set('Cookie', cookie);
    expect(logRes.body.events).toHaveLength(8); // 6 previous + 2 (issue + delivery_failure)
    expect(logRes.body.events[7]).toMatchObject({
      event: 'invitation_delivery_failure',
      outcome: 'failure',
      role: 'keeper'
    });
  }, 15000);

  test('handles read errors gracefully in routes', async () => {
    const { app, root } = makeApp();
    const setupToken = await readSetupToken(app, root);
    const setup = await request(app).post('/api/auth/setup').send({
      setupToken,
      username: 'Admin',
      email: 'admin@example.com',
      password: 'long-enough-password',
      confirmPassword: 'long-enough-password'
    });
    const cookie = setup.headers['set-cookie'][0];

    for (const mode of [true, 'code', 'null']) {
      global.mockReadAuditLogThrow = mode;

      const res1 = await request(app).get('/api/auth/audit').set('Cookie', cookie);
      expect(res1.status).toBe(500);

      const res2 = await request(app).get('/api/auth/audit/download').set('Cookie', cookie);
      expect(res2.status).toBe(500);
    }

    global.mockReadAuditLogThrow = false;
  });
});

describe('createAuthAuditRouter guard branches (unit)', () => {
  const express = require('express');
  const { createAuthAuditRouter } = require('../routes/auth');

  function unitApp({ localAuthEnabled = () => true, session = { user: { role: 'owner' } }, demo = false }) {
    const app = express();
    app.use((req, _res, next) => { if (demo) { req.tPaths = { demo: true }; } next(); });
    app.use(createAuthAuditRouter({
      notesDir: path.join(os.tmpdir(), 'audit-unit-nonexistent'),
      getLocalAuthService: () => ({ sessionFromRequest: () => session }),
      localAuthEnabled,
      logger: { error: () => {} }
    }));
    return app;
  }

  test('denies both routes with 403 when Local Auth is disabled', async () => {
    const app = unitApp({ localAuthEnabled: () => false });
    expect((await request(app).get('/api/auth/audit')).status).toBe(403);
    expect((await request(app).get('/api/auth/audit/download')).status).toBe(403);
  });

  test('denies both routes with 403 under effective Demo scope even for an Owner session', async () => {
    const app = unitApp({ demo: true, session: { user: { role: 'owner' } } });
    expect((await request(app).get('/api/auth/audit')).status).toBe(403);
    expect((await request(app).get('/api/auth/audit/download')).status).toBe(403);
  });

  test('returns 401 on both routes when there is no Local Auth session', async () => {
    const app = unitApp({ session: null });
    expect((await request(app).get('/api/auth/audit')).status).toBe(401);
    expect((await request(app).get('/api/auth/audit/download')).status).toBe(401);
  });

  test('returns 403 on both routes for an authenticated non-Owner (keeper) session', async () => {
    const app = unitApp({ session: { user: { role: 'keeper' } } });
    expect((await request(app).get('/api/auth/audit')).status).toBe(403);
    expect((await request(app).get('/api/auth/audit/download')).status).toBe(403);
  });

  test('defaults logger to console when no logger is provided', async () => {
    const app = express();
    app.use(createAuthAuditRouter({
      notesDir: path.join(os.tmpdir(), 'audit-unit-nolog'),
      getLocalAuthService: () => ({ sessionFromRequest: () => null }),
      localAuthEnabled: () => true
    }));
    expect((await request(app).get('/api/auth/audit')).status).toBe(401);
  });
});
