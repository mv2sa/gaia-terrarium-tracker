'use strict';

const express = require('express');
const request = require('supertest');
const { DemoScopeError, createDemoService } = require('../lib/services/demo');
const { createDemoRouter } = require('../routes/demo');

function serviceDeps(overrides = {}) {
  const scenario = { registry: { default_terrarium: 'demo-arcadia' } };
  return {
    demoNotesDir: '/demo',
    notesDir: '/notes',
    localAuthEnabled: jest.fn(() => true),
    deriveWorkspaceKey: jest.fn(id => `key:${id}`),
    provisionSessionWorkspace: jest.fn(() => ({ provisioned: true })),
    deleteSessionWorkspace: jest.fn(() => ({ deleted: true })),
    sessionWorkspaceStatus: jest.fn(() => ({ provisioned: false })),
    buildDemoFixtures: jest.fn(() => scenario),
    describeArcadiaFixtures: jest.fn(() => ({ identity: { terrarium_id: 'demo-arcadia' } })),
    idleTtlMs: 1000,
    maxBytes: 2000,
    now: jest.fn(() => new Date('2026-03-15T00:00:00Z')),
    ...overrides
  };
}

function authenticatedRequest() {
  return { auth: { session: { id: 'session-a' }, user: { id: 'keeper' } } };
}

function mounted(service, { authenticated = true, errorHandler = false } = {}) {
  const app = express();
  if (authenticated) app.use((req, res, next) => {
    req.auth = authenticatedRequest().auth;
    next();
  });
  app.use(createDemoRouter({ service }));
  if (errorHandler) app.use((err, req, res, next) => res.status(500).json({ error: err.message }));
  return request(app);
}

describe('authenticated Arcadia lifecycle service', () => {
  test('scopes status, provision, reset, delete, and fixture description to the session key', async () => {
    const deps = serviceDeps();
    const service = createDemoService(deps);
    const req = authenticatedRequest();

    expect(service.getDemoStatus(req)).toEqual({ provisioned: false });
    expect(deps.sessionWorkspaceStatus).toHaveBeenCalledWith({
      demoNotesDir: '/demo',
      notesDir: '/notes',
      workspaceKey: 'key:session-a',
      idleTtlMs: 1000,
      maxBytes: 2000,
      now: new Date('2026-03-15T00:00:00Z')
    });

    expect(await service.provisionDemo(req)).toEqual({ provisioned: true });
    expect(await service.resetDemo(req)).toEqual({ provisioned: true });
    expect(deps.provisionSessionWorkspace).toHaveBeenLastCalledWith({
      demoNotesDir: '/demo',
      notesDir: '/notes',
      workspaceKey: 'key:session-a',
      expectedGeneration: null,
      scenario: deps.buildDemoFixtures.mock.results[1].value,
      maxBytes: 2000
    });
    expect(await service.deleteDemo(req)).toEqual({ deleted: true });
    expect(service.getDemoFixtures(req)).toEqual({ identity: { terrarium_id: 'demo-arcadia' } });
  });

  test('fails closed when Local Auth or an authenticated session is unavailable', async () => {
    const disabled = createDemoService(serviceDeps({ localAuthEnabled: jest.fn(() => false) }));
    expect(() => disabled.getDemoStatus(authenticatedRequest())).toThrow(expect.objectContaining({
      status: 403,
      code: 'DEMO_REQUIRES_LOCAL_AUTH'
    }));

    const service = createDemoService(serviceDeps());
    await expect(service.provisionDemo({})).rejects.toThrow(expect.objectContaining({
      status: 401,
      code: 'DEMO_AUTH_REQUIRED'
    }));
  });

  test('maps malformed session ids to the same fail-closed auth error', async () => {
    const deps = serviceDeps({
      deriveWorkspaceKey: jest.fn(() => {
        throw new Error('malformed session');
      })
    });
    const service = createDemoService(deps);
    await expect(service.deleteDemo(authenticatedRequest())).rejects.toThrow(expect.objectContaining({
      status: 401,
      code: 'DEMO_AUTH_REQUIRED'
    }));
  });

  test('defaults `now` to the real current time when the caller does not inject a clock', () => {
    const deps = serviceDeps();
    delete deps.now;
    const service = createDemoService(deps);
    service.getDemoStatus(authenticatedRequest());
    const usedNow = deps.sessionWorkspaceStatus.mock.calls[0][0].now;
    expect(usedNow).toBeInstanceOf(Date);
    expect(usedNow.getTime()).toBeCloseTo(Date.now(), -2);
  });
});

describe('Arcadia lifecycle routes', () => {
  test('passes the authenticated request to every lifecycle method', async () => {
    const service = {
      getDemoStatus: jest.fn(() => ({ provisioned: false })),
      provisionDemo: jest.fn(() => ({ provisioned: true })),
      resetDemo: jest.fn(() => ({ reset: true })),
      deleteDemo: jest.fn(() => ({ deleted: true })),
      getDemoFixtures: jest.fn(() => ({ identity: {} }))
    };
    const client = mounted(service);
    await expect(client.get('/api/demo/status')).resolves.toMatchObject({ status: 200 });
    await expect(client.post('/api/demo/provision')).resolves.toMatchObject({ status: 201 });
    await expect(client.post('/api/demo/reset')).resolves.toMatchObject({ status: 200 });
    await expect(client.delete('/api/demo')).resolves.toMatchObject({ status: 200 });
    await expect(client.get('/api/demo/fixtures')).resolves.toMatchObject({ status: 200 });
    for (const method of Object.values(service)) {
      expect(method).toHaveBeenCalledWith(expect.objectContaining({
        auth: expect.objectContaining({ session: { id: 'session-a' } })
      }));
    }
  });

  test('builds its own service from deps via createDemoService when no service is injected', async () => {
    const app = express();
    app.use((req, res, next) => {
      req.auth = authenticatedRequest().auth;
      next();
    });
    app.use(createDemoRouter(serviceDeps()));

    const response = await request(app).get('/api/demo/status');
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ provisioned: false });
  });

  test('translates lifecycle scope errors for every endpoint', async () => {
    const unavailable = () => {
      throw new DemoScopeError(401, 'DEMO_AUTH_REQUIRED', 'Sign in first.');
    };
    const service = {
      getDemoStatus: unavailable,
      provisionDemo: unavailable,
      resetDemo: unavailable,
      deleteDemo: unavailable,
      getDemoFixtures: unavailable
    };
    const client = mounted(service, { authenticated: false });
    for (const [method, route] of [
      ['get', '/api/demo/status'],
      ['post', '/api/demo/provision'],
      ['post', '/api/demo/reset'],
      ['delete', '/api/demo'],
      ['get', '/api/demo/fixtures']
    ]) {
      const response = await client[method](route);
      expect(response.status).toBe(401);
      expect(response.body).toEqual({
        error: 'Sign in first.',
        code: 'DEMO_AUTH_REQUIRED',
        available: false
      });
    }
  });

  test('retires every fixture-shaped legacy read with 410', async () => {
    const service = {
      getDemoStatus: jest.fn(),
      provisionDemo: jest.fn(),
      resetDemo: jest.fn(),
      deleteDemo: jest.fn(),
      getDemoFixtures: jest.fn()
    };
    const client = mounted(service);
    for (const route of [
      '/api/demo/terrariums',
      '/api/demo/baseline',
      '/api/demo/observations',
      '/api/demo/sensors/history',
      '/api/demo/setup-checks'
    ]) {
      const response = await client.get(route);
      expect(response.status).toBe(410);
      expect(response.body.code).toBe('DEMO_LEGACY_ROUTE_RETIRED');
    }
  });

  test('forwards unknown errors to Express error handling', async () => {
    const service = {
      getDemoStatus: jest.fn(() => {
        throw new Error('disk failed');
      })
    };
    const response = await mounted(service, { errorHandler: true }).get('/api/demo/status');
    expect(response.status).toBe(500);
    expect(response.body.error).toBe('disk failed');
  });

  test('forwards unknown (non-DemoScopeError) errors to Express error handling for every lifecycle endpoint', async () => {
    const unknown = () => {
      throw new Error('disk failed');
    };
    const service = {
      getDemoStatus: unknown,
      provisionDemo: unknown,
      resetDemo: unknown,
      deleteDemo: unknown,
      getDemoFixtures: unknown
    };
    const client = mounted(service, { errorHandler: true });
    for (const [method, route] of [
      ['get', '/api/demo/status'],
      ['post', '/api/demo/provision'],
      ['post', '/api/demo/reset'],
      ['delete', '/api/demo'],
      ['get', '/api/demo/fixtures']
    ]) {
      const response = await client[method](route);
      expect(response.status).toBe(500);
      expect(response.body.error).toBe('disk failed');
    }
  });
});

describe('sendDemoScopeError', () => {
  const { sendDemoScopeError } = require('../routes/demo');

  function fakeRes() {
    const res = {};
    res.status = jest.fn(() => res);
    res.json = jest.fn(() => res);
    return res;
  }

  test('translates a well-formed DemoScopeError into a response and reports it handled', () => {
    const err = new DemoScopeError(401, 'DEMO_AUTH_REQUIRED', 'Sign in first.');
    const res = fakeRes();
    expect(sendDemoScopeError(err, res)).toBe(true);
    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith({
      error: 'Sign in first.',
      code: 'DEMO_AUTH_REQUIRED',
      available: false
    });
  });

  test('reports unhandled for a plain Error (not shaped like a DemoScopeError)', () => {
    const res = fakeRes();
    expect(sendDemoScopeError(new Error('boom'), res)).toBe(false);
    expect(res.status).not.toHaveBeenCalled();
  });

  test('reports unhandled when name matches but status is not a number', () => {
    const malformed = { name: 'DemoScopeError', status: 'nope', code: 'X' };
    const res = fakeRes();
    expect(sendDemoScopeError(malformed, res)).toBe(false);
  });

  test('reports unhandled when name and status match but code is missing', () => {
    const malformed = { name: 'DemoScopeError', status: 500, code: undefined };
    const res = fakeRes();
    expect(sendDemoScopeError(malformed, res)).toBe(false);
  });
});
