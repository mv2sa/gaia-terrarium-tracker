'use strict';

const express = require('express');
const request = require('supertest');
const { createAuthorizationGate } = require('../lib/middleware/authorization-gate');

test('assignment authorization denial adds no-store',()=>{const gate=createAuthorizationGate({localAuthEnabled:()=>true,getRole:()=> 'keeper'}),res={set:jest.fn(),status:jest.fn(function(){return this;}),json:jest.fn()};gate({path:'/api/sensors/map/cancel',method:'POST'},res,jest.fn());expect(res.set).toHaveBeenCalledWith('Cache-Control','no-store');});
const { ARCADIA_DEMO_ACTIVE } = require('../lib/middleware/arcadia-scope-policy');

// The gate consults the real policy table, so the test app registers handlers for real routes.
function makeApp(deps = {}) {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    if (deps.reqSetup) deps.reqSetup(req);
    next();
  });
  app.use(createAuthorizationGate({
    localAuthEnabled: deps.localAuthEnabled,
    isDemoScope: deps.isDemoScope,
    getRole: deps.getRole
  }));

  // Public surface
  app.get('/api/version', (req, res) => res.json({ version: 'test' }));
  // Keeper surface
  app.get('/api/observations', (req, res) => res.json({ ok: true }));
  app.get('/api/environment-events', (req, res) => res.json({ ok: true }));
  // Owner surface
  app.get('/api/config', (req, res) => res.json({ ok: true }));
  // Demo surface
  app.get('/api/demo/status', (req, res) => res.json({ ok: true }));
  // Unknown API route
  app.get('/api/unknown-test-route', (req, res) => res.json({ ok: true }));
  app.get('/timelapse.mp4', (req, res) => res.send('media'));
  // Non-API route
  app.get('/login', (req, res) => res.send('login'));
  app.get('/static/file', (req, res) => res.send('static'));

  return app;
}

describe('authorization gate middleware', () => {
  test.each(['owner', 'keeper'])('allows only scoped environmental GET for %s and trusted demo scope', async role => {
    const real = makeApp({ localAuthEnabled: () => true, getRole: () => role });
    expect((await request(real).get('/api/environment-events?terrarium=arbitrary')).status).toBe(200);
    expect((await request(real).post('/api/environment-events?terrarium=arbitrary')).status).toBe(403);
    const demo = makeApp({ localAuthEnabled: () => true, getRole: () => role, isDemoScope: () => true });
    expect((await request(demo).get('/api/environment-events?terrarium=demo-arcadia')).status).toBe(200);
  });
  test('passes through non-API routes without checking roles', async () => {
    const app = makeApp({ localAuthEnabled: () => true, getRole: () => null });
    const res = await request(app).get('/login');
    expect(res.status).toBe(200);
    expect(res.text).toBe('login');

    const staticRes = await request(app).get('/static/file');
    expect(staticRes.status).toBe(200);
  });

  test('uses default request path and method when invoked with a minimal request', () => {
    const gate = createAuthorizationGate();
    const next = jest.fn();
    gate({}, {}, next);
    expect(next).toHaveBeenCalledTimes(1);
  });

  test('allows public API routes without a role', async () => {
    const app = makeApp({ localAuthEnabled: () => true, getRole: () => null });
    const res = await request(app).get('/api/version');
    expect(res.status).toBe(200);
    expect(res.body.version).toBe('test');
  });

  test('allows keeper routes for keeper role', async () => {
    const app = makeApp({ localAuthEnabled: () => true, getRole: () => 'keeper' });
    const res = await request(app).get('/api/observations');
    expect(res.status).toBe(200);
  });

  test('denies keeper routes when role is corrupt or unknown', async () => {
    const app = makeApp({ localAuthEnabled: () => true, getRole: () => 'superuser' });
    const res = await request(app).get('/api/observations');
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('FORBIDDEN');
  });

  test('denies owner-only routes for keeper role', async () => {
    const app = makeApp({ localAuthEnabled: () => true, getRole: () => 'keeper' });
    const res = await request(app).get('/api/config');
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('FORBIDDEN');
  });

  test('normalizes API path casing before authorization', async () => {
    const app = makeApp({ localAuthEnabled: () => true, getRole: () => 'keeper' });
    const res = await request(app).get('/API/CONFIG');
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('FORBIDDEN');
  });

  test('allows owner-only routes for owner role', async () => {
    const app = makeApp({ localAuthEnabled: () => true, getRole: () => 'owner' });
    const res = await request(app).get('/api/config');
    expect(res.status).toBe(200);
  });

  test('allows legacy admin role as owner', async () => {
    const app = makeApp({ localAuthEnabled: () => true, getRole: () => 'admin' });
    const res = await request(app).get('/api/config');
    expect(res.status).toBe(200);
  });

  test('bypasses authorization when local auth is disabled', async () => {
    const app = makeApp({ localAuthEnabled: () => false, getRole: () => null });
    const res = await request(app).get('/api/config');
    expect(res.status).toBe(200);
  });

  test('uses default request role and scope resolvers when optional gate dependencies are omitted', async () => {
    const app = makeApp({ localAuthEnabled: () => true, reqSetup: req => { req.auth = { user: { role: 'keeper' } }; } });
    const allowed = await request(app).get('/api/observations');
    expect(allowed.status).toBe(200);

    const deniedOwnerSurface = await request(app).get('/api/config');
    expect(deniedOwnerSurface.status).toBe(403);

    const denied = await request(app).get('/api/unknown-test-route');
    expect(denied.status).toBe(403);
  });

  test('uses the legacy Owner default when the gate has no optional dependencies', async () => {
    const app = makeApp();
    const response = await request(app).get('/api/config');
    expect(response.status).toBe(200);
  });

  test('handles a request with no auth object through the default role resolver', async () => {
    const app = makeApp({ localAuthEnabled: () => true, reqSetup: req => { req.auth = null; } });
    const response = await request(app).get('/api/config');
    expect(response.status).toBe(200);
  });

  test('executes default scope and role resolvers for empty request auth and terrarium paths', async () => {
    const app = makeApp({
      localAuthEnabled: () => true,
      reqSetup: req => {
        req.auth = {};
        req.tPaths = {};
      }
    });
    const response = await request(app).get('/api/observations');
    expect(response.status).toBe(200);
  });

  test('uses the default active Arcadia-session resolver as Demo scope', async () => {
    const app = makeApp({
      localAuthEnabled: () => true,
      reqSetup: req => {
        req.auth = { user: { role: 'owner' } };
        req[ARCADIA_DEMO_ACTIVE] = true;
      }
    });

    const allowed = await request(app).get('/api/observations');
    expect(allowed.status).toBe(200);

    const sandboxed = await request(app).get('/api/config');
    expect(sandboxed.status).toBe(200);

    const denied = await request(app).get('/api/unknown-test-route');
    expect(denied.status).toBe(403);
  });

  test('denies unknown API routes', async () => {
    const app = makeApp({ localAuthEnabled: () => true, getRole: () => 'owner' });
    const res = await request(app).get('/api/unknown-test-route');
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('AUTHORIZATION_REQUIRED');
  });

  test('demo scope allows Arcadia-declared routes', async () => {
    const app = makeApp({
      localAuthEnabled: () => true,
      getRole: () => 'demo',
      isDemoScope: () => true
    });
    const res = await request(app).get('/api/demo/status');
    expect(res.status).toBe(200);

    const observations = await request(app).get('/api/observations');
    expect(observations.status).toBe(200);

    const config = await request(app).get('/api/config');
    expect(config.status).toBe(200);
  });

  test('demo scope denies undeclared routes', async () => {
    const app = makeApp({
      localAuthEnabled: () => true,
      getRole: () => 'owner',
      isDemoScope: () => true
    });
    const res = await request(app).get('/api/unknown-test-route');
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('AUTHORIZATION_REQUIRED');
  });

  test('denies policy-classified timelapse media to a persisted Demo role', async () => {
    const app = makeApp({ localAuthEnabled: () => true, getRole: () => 'demo' });
    const response = await request(app).get('/timelapse.mp4?terrarium=primary');
    expect(response.status).toBe(403);
    expect(response.body.code).toBe('FORBIDDEN');
  });

  test('corrupt role fails closed', async () => {
    const app = makeApp({ localAuthEnabled: () => true, getRole: () => 'superuser' });
    const res = await request(app).get('/api/observations');
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('FORBIDDEN');
  });

});
