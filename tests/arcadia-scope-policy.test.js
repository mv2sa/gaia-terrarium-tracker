'use strict';

const {
  createArcadiaScopePolicyMiddleware,
  buildPolicyEntries,
  compileRoutePattern
} = require('../lib/middleware/arcadia-scope-policy');

function makeRes() {
  const res = { statusCode: null, body: null };
  res.status = jest.fn(code => { res.statusCode = code; return res; });
  res.json = jest.fn(payload => { res.body = payload; return res; });
  return res;
}

describe('compileRoutePattern', () => {
  test('matches literal segments exactly', () => {
    const matcher = compileRoutePattern('/api/config');
    expect(matcher.test('/api/config')).toBe(true);
    expect(matcher.test('/API/CONFIG')).toBe(true);
    expect(matcher.test('/api/config/')).toBe(true);
    expect(matcher.test('/api/config/extra')).toBe(false);
    expect(matcher.test('/api/configs')).toBe(false);
  });

  test('matches :param segments against any single path segment', () => {
    const matcher = compileRoutePattern('/api/diagnostic/:id');
    expect(matcher.test('/api/diagnostic/abc-123')).toBe(true);
    expect(matcher.test('/api/diagnostic/abc-123/extra')).toBe(false);
  });

  test('matches * segments against anything (including nested paths)', () => {
    const matcher = compileRoutePattern('/api/images/timelapse/*');
    expect(matcher.test('/api/images/timelapse/demo-tropical/frame-1.jpg')).toBe(true);
    expect(matcher.test('/api/images/timelapse/')).toBe(true);
  });

  test('escapes regex-special characters in literal segments', () => {
    const matcher = compileRoutePattern('/timelapse.mp4');
    expect(matcher.test('/timelapse.mp4')).toBe(true);
    expect(matcher.test('/timelapseXmp4')).toBe(false);
  });
});

describe('buildPolicyEntries', () => {
  test('flattens policy groups into per-route entries and skips malformed route strings', () => {
    const entries = buildPolicyEntries([
      { id: 'a', policy: 'reject', routes: ['GET /api/one', 'malformed-route-no-method'] },
      { id: 'b', policy: 'explain_unavailable', routes: ['POST /api/two'] },
      { id: 'c', policy: 'no_routes' }
    ]);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({ id: 'a', policy: 'reject', method: 'GET', routePath: '/api/one' });
    expect(entries[1]).toMatchObject({ id: 'b', policy: 'explain_unavailable', method: 'POST', routePath: '/api/two' });
    expect(entries[0].matcher.test('/api/one')).toBe(true);
  });
});

describe('createArcadiaScopePolicyMiddleware', () => {
  function middlewareFor(policy, routes) {
    return createArcadiaScopePolicyMiddleware({
      globalSurfacePolicies: [{ id: 'test-group', policy, routes }]
    });
  }

  test('passes through immediately when the request has no tPaths at all', () => {
    const next = jest.fn();
    const middleware = middlewareFor('reject', ['POST /api/backup/restore/apply']);
    const req = { method: 'POST', path: '/api/backup/restore/apply' };
    middleware(req, makeRes(), next);
    expect(next).toHaveBeenCalledTimes(1);
  });

  test('computes req.tPaths.demo from the resolved terrariumId when nothing upstream set it yet', () => {
    const next = jest.fn();
    const res = makeRes();
    const middleware = middlewareFor('reject', ['POST /api/backup/restore/apply']);
    const req = { method: 'POST', path: '/api/backup/restore/apply', tPaths: { terrariumId: 'demo-arcadia' } };
    middleware(req, res, next);
    expect(req.tPaths.demo).toBe(true);
    expect(res.statusCode).toBe(403);
    expect(next).not.toHaveBeenCalled();
  });

  test('resolves an explicit demo id before applying policy to a scope-exempt global route', () => {
    const next = jest.fn();
    const res = makeRes();
    const resolveDemoScope = jest.fn(() => ({
      handled: true,
      tPaths: { terrariumId: 'demo-arcadia', demo: true }
    }));
    const resolveDemoSessionPolicy = jest.fn(() => ({ active: true }));
    const middleware = createArcadiaScopePolicyMiddleware({
      globalSurfacePolicies: [{
        id: 'sensor-hardware',
        policy: 'explain_unavailable_and_reject_mutation',
        routes: ['GET /api/sensors/scan']
      }],
      explicitTerrariumId: req => req.query.terrarium,
      invalidTerrariumId: Symbol('invalid'),
      resolveDemoScope,
      resolveDemoSessionPolicy
    });
    const req = {
      method: 'GET',
      path: '/api/sensors/scan',
      query: { terrarium: 'demo-arcadia' },
      tPaths: { terrariumId: 'primary' }
    };

    middleware(req, res, next);

    expect(resolveDemoScope).toHaveBeenCalledWith(req, res);
    expect(req.tPaths).toMatchObject({ terrariumId: 'demo-arcadia', demo: true });
    expect(resolveDemoSessionPolicy).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(409);
    expect(next).not.toHaveBeenCalled();
  });

  test('stops when scope-exempt demo resolution fails closed', () => {
    const next = jest.fn();
    const res = makeRes();
    const middleware = createArcadiaScopePolicyMiddleware({
      globalSurfacePolicies: [{
        id: 'sensor-hardware',
        policy: 'explain_unavailable_and_reject_mutation',
        routes: ['GET /api/sensors/scan']
      }],
      explicitTerrariumId: req => req.query.terrarium,
      resolveDemoScope: jest.fn(() => ({ handled: true }))
    });
    middleware({
      method: 'GET',
      path: '/api/sensors/scan',
      query: { terrarium: 'demo-arcadia' },
      tPaths: { terrariumId: 'primary' }
    }, res, next);
    expect(next).not.toHaveBeenCalled();
  });

  test('applies global policies from authenticated session Demo state without an explicit terrarium id', () => {
    const next = jest.fn();
    const res = makeRes();
    const resolveDemoSessionPolicy = jest.fn(() => ({ active: true }));
    const middleware = createArcadiaScopePolicyMiddleware({
      globalSurfacePolicies: [{
        id: 'backup',
        policy: 'explain_unavailable',
        routes: ['POST /api/backup/export/jobs']
      }],
      explicitTerrariumId: () => null,
      resolveDemoSessionPolicy
    });
    const req = {
      method: 'POST',
      path: '/api/backup/export/jobs',
      tPaths: { terrariumId: 'primary' }
    };

    middleware(req, res, next);

    expect(resolveDemoSessionPolicy).toHaveBeenCalledWith(req, res);
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe('ARCADIA_UNAVAILABLE');
    expect(next).not.toHaveBeenCalled();
  });

  test('allows global policies through when the authenticated session has no Demo workspace', () => {
    const next = jest.fn();
    const res = makeRes();
    const middleware = createArcadiaScopePolicyMiddleware({
      globalSurfacePolicies: [{
        id: 'backup',
        policy: 'explain_unavailable',
        routes: ['POST /api/backup/export/jobs']
      }],
      resolveDemoSessionPolicy: jest.fn(() => ({ active: false }))
    });

    middleware({
      method: 'POST',
      path: '/api/backup/export/jobs',
      tPaths: { terrariumId: 'primary' }
    }, res, next);

    expect(res.status).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
  });

  test('treats an empty Demo-session policy result as inactive', () => {
    const next = jest.fn();
    const middleware = createArcadiaScopePolicyMiddleware({
      globalSurfacePolicies: [{
        id: 'backup',
        policy: 'explain_unavailable',
        routes: ['POST /api/backup/export/jobs']
      }],
      resolveDemoSessionPolicy: jest.fn(() => undefined)
    });

    middleware({
      method: 'POST',
      path: '/api/backup/export/jobs',
      tPaths: { terrariumId: 'primary' }
    }, makeRes(), next);

    expect(next).toHaveBeenCalledTimes(1);
  });

  test('stops when authenticated session Demo-state resolution fails closed', () => {
    const next = jest.fn();
    const res = makeRes();
    const middleware = createArcadiaScopePolicyMiddleware({
      globalSurfacePolicies: [{
        id: 'backup',
        policy: 'explain_unavailable',
        routes: ['POST /api/backup/export/jobs']
      }],
      resolveDemoSessionPolicy: jest.fn((_req, response) => {
        response.status(410).json({ code: 'DEMO_WORKSPACE_EXPIRED' });
        return { handled: true };
      })
    });

    middleware({
      method: 'POST',
      path: '/api/backup/export/jobs',
      tPaths: { terrariumId: 'primary' }
    }, res, next);

    expect(res.statusCode).toBe(410);
    expect(next).not.toHaveBeenCalled();
  });

  test('marks a handled Demo policy response before stopping so later finish middleware excludes it', () => {
    const next = jest.fn();
    const res = makeRes();
    const middleware = createArcadiaScopePolicyMiddleware({
      globalSurfacePolicies: [{
        id: 'backup',
        policy: 'explain_unavailable',
        routes: ['POST /api/backup/export/jobs']
      }],
      resolveDemoSessionPolicy: jest.fn((_req, response) => {
        response.status(410).json({ code: 'DEMO_WORKSPACE_EXPIRED' });
        return { handled: true };
      })
    });
    const req = {
      method: 'POST',
      path: '/api/backup/export/jobs',
      tPaths: { terrariumId: 'primary' }
    };

    middleware(req, res, next);

    expect(Object.getOwnPropertySymbols(req)).toHaveLength(1);
    expect(req[Object.getOwnPropertySymbols(req)[0]]).toBe(true);
    expect(next).not.toHaveBeenCalled();
  });

  test('leaves req.tPaths.demo unset (never writes an explicit false) for a real, non-demo terrariumId', () => {
    const next = jest.fn();
    const middleware = middlewareFor('reject', ['POST /api/backup/restore/apply']);
    const req = { method: 'POST', path: '/api/backup/restore/apply', tPaths: { terrariumId: 'primary' } };
    middleware(req, makeRes(), next);
    // Deliberately not `false`: leaving a non-demo tPaths object untouched keeps it
    // byte-for-byte identical to its pre-Arcadia shape for any consumer that serializes it
    // directly (e.g. a route that echoes req.tPaths back in a JSON response).
    expect(req.tPaths.demo).toBeUndefined();
    expect(next).toHaveBeenCalledTimes(1);
  });

  test('never overwrites an already-computed req.tPaths.demo (e.g. set by the session demo-scope resolver)', () => {
    const next = jest.fn();
    const middleware = middlewareFor('reject', ['POST /api/backup/restore/apply']);
    const req = { method: 'POST', path: '/api/backup/restore/apply', tPaths: { terrariumId: 'primary', demo: true } };
    middleware(req, makeRes(), next);
    expect(req.tPaths.demo).toBe(true);
    expect(next).not.toHaveBeenCalled();
  });

  test('uses an injected isDemoTerrariumId predicate instead of the real lib/demo-mode default', () => {
    const next = jest.fn();
    const middleware = createArcadiaScopePolicyMiddleware({
      globalSurfacePolicies: [{ id: 'test-group', policy: 'reject', routes: ['POST /api/x'] }],
      isDemoTerrariumId: id => id === 'custom-demo-marker'
    });
    const req = { method: 'POST', path: '/api/x', tPaths: { terrariumId: 'demo-arcadia' } };
    middleware(req, makeRes(), next);
    // Real prefix-based detection would mark this demo; the injected predicate says it is not,
    // so req.tPaths.demo is left unset entirely (never explicitly written as false).
    expect(req.tPaths.demo).toBeUndefined();
    expect(next).toHaveBeenCalledTimes(1);
  });

  test('passes through immediately when req.tPaths.demo is not exactly true', () => {
    const next = jest.fn();
    const middleware = middlewareFor('reject', ['POST /api/backup/restore/apply']);
    const req = { method: 'POST', path: '/api/backup/restore/apply', tPaths: { demo: 'yes' } };
    middleware(req, makeRes(), next);
    expect(next).toHaveBeenCalledTimes(1);
  });

  test('applies the "reject" policy with 403 ARCADIA_REJECTED and stops the chain', () => {
    const next = jest.fn();
    const res = makeRes();
    const middleware = middlewareFor('reject', ['POST /api/backup/restore/apply']);
    const req = { method: 'POST', path: '/api/backup/restore/apply', tPaths: { demo: true } };
    middleware(req, res, next);
    expect(res.statusCode).toBe(403);
    expect(res.body).toMatchObject({ code: 'ARCADIA_REJECTED', available: false });
    expect(next).not.toHaveBeenCalled();
  });

  test('applies the "explain_unavailable" policy with 409 ARCADIA_UNAVAILABLE and stops the chain', () => {
    const next = jest.fn();
    const res = makeRes();
    const middleware = middlewareFor('explain_unavailable', ['GET /api/backup/export']);
    const req = { method: 'GET', path: '/api/backup/export', tPaths: { demo: true } };
    middleware(req, res, next);
    expect(res.statusCode).toBe(409);
    expect(res.body).toMatchObject({ code: 'ARCADIA_UNAVAILABLE', available: false });
    expect(next).not.toHaveBeenCalled();
  });

  test('matches Express-equivalent case, trailing-slash, and HEAD variants', () => {
    const middleware = middlewareFor('explain_unavailable', ['GET /api/backup/export']);
    for (const [method, routePath] of [
      ['GET', '/API/BACKUP/EXPORT'],
      ['GET', '/api/backup/export/'],
      ['HEAD', '/api/backup/export']
    ]) {
      const next = jest.fn();
      const res = makeRes();
      middleware({ method, path: routePath, tPaths: { demo: true } }, res, next);
      expect(res.statusCode).toBe(409);
      expect(next).not.toHaveBeenCalled();
    }
  });

  test.each([
    ['demo-arcadia', {}, 200, { revisions: [], failed_week: null }],
    ['demo-arcadia', { revision: 'private-revision' }, 404, { code: 'REPORT_WEEKLY_ABSENT' }],
    ['demo-arcadia', { archive: 'unknown' }, 400, { code: 'REPORT_ARCHIVE_INVALID' }],
    ['real-enclosure', {}, 403, { code: 'ARCADIA_REJECTED' }]
  ])('isolates weekly Demo history for %s with %j', (terrarium, selection, expectedStatus, body) => {
    const middleware = middlewareFor('simulate_safe_report', ['GET /api/reports']);
    const res = makeRes();
    res.setHeader = jest.fn();
    const next = jest.fn();
    middleware({ method: 'GET', path: '/api/reports', query: { archive: 'weekly', terrarium, ...selection },
      tPaths: { demo: true, terrarium: { id: terrarium } } }, res, next);
    expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'private, no-store');
    expect(res.statusCode).toBe(expectedStatus);
    expect(res.body).toMatchObject(body);
    expect(next).not.toHaveBeenCalled();
  });

  test('applies "simulate_safe_session_output" with 200 and a demo-labeled payload, never touching diagnostics', () => {
    const next = jest.fn();
    const res = makeRes();
    const middleware = middlewareFor('simulate_safe_session_output', ['POST /api/diagnostics/bundle']);
    const req = { method: 'POST', path: '/api/diagnostics/bundle', tPaths: { demo: true } };
    middleware(req, res, next);
    expect(res.statusCode).toBe(200);
    expect(res.body.demo).toBe(true);
    expect(res.body.available).toBe(false);
    expect(next).not.toHaveBeenCalled();
  });

  test('"explain_unavailable_and_reject_mutation" replies 409 for GET/HEAD and 403 for mutating methods', () => {
    const middleware = middlewareFor('explain_unavailable_and_reject_mutation', [
      'GET /api/sensors/map',
      'PUT /api/sensors/map',
      'HEAD /api/sensors/map'
    ]);

    const getRes = makeRes();
    middleware({ method: 'GET', path: '/api/sensors/map', tPaths: { demo: true } }, getRes, jest.fn());
    expect(getRes.statusCode).toBe(409);
    expect(getRes.body.code).toBe('ARCADIA_UNAVAILABLE');

    const headRes = makeRes();
    middleware({ method: 'HEAD', path: '/api/sensors/map', tPaths: { demo: true } }, headRes, jest.fn());
    expect(headRes.statusCode).toBe(409);

    const putRes = makeRes();
    middleware({ method: 'PUT', path: '/api/sensors/map', tPaths: { demo: true } }, putRes, jest.fn());
    expect(putRes.statusCode).toBe(403);
    expect(putRes.body.code).toBe('ARCADIA_REJECTED');
  });

  test('applies "demo_simulator_status" with a deterministic 200 status payload', () => {
    const next = jest.fn();
    const res = makeRes();
    const middleware = middlewareFor('demo_simulator_status', ['GET /api/synthetic-status']);
    const req = { method: 'GET', path: '/api/synthetic-status', tPaths: { demo: true } };
    middleware(req, res, next);
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ demo: true, status: 'ok' });
    expect(next).not.toHaveBeenCalled();
  });

  test('does not intercept "simulate_committed_clip": timelapse render/status/video is handled by the owned route files, not generically here', () => {
    const next = jest.fn();
    const res = makeRes();
    const middleware = middlewareFor('simulate_committed_clip', ['POST /api/timelapse/render']);
    const req = { method: 'POST', path: '/api/timelapse/render', tPaths: { demo: true } };
    middleware(req, res, next);
    expect(res.status).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
  });

  test('"static_catalog_read" is a recognized no-op: the request continues normally', () => {
    const next = jest.fn();
    const res = makeRes();
    const middleware = middlewareFor('static_catalog_read', ['GET /api/auth-v2/passkey/capability']);
    const req = { method: 'GET', path: '/api/auth-v2/passkey/capability', tPaths: { demo: true } };
    middleware(req, res, next);
    expect(res.status).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
  });

  test('does not intercept a route/method combination that is not in the policy table', () => {
    const next = jest.fn();
    const res = makeRes();
    const middleware = middlewareFor('reject', ['POST /api/backup/restore/apply']);
    const req = { method: 'GET', path: '/api/backup/restore/apply', tPaths: { demo: true } };
    middleware(req, res, next);
    expect(res.status).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
  });

  test('ignores policies not in the generic handler set (e.g. session_sandbox, session_augmented_read)', () => {
    const next = jest.fn();
    const res = makeRes();
    const middleware = createArcadiaScopePolicyMiddleware({
      globalSurfacePolicies: [
        { id: 'config', policy: 'session_sandbox', routes: ['GET /api/config'] },
        { id: 'registry_read', policy: 'session_augmented_read', routes: ['GET /api/terrariums'] }
      ]
    });
    middleware({ method: 'GET', path: '/api/config', tPaths: { demo: true } }, res, next);
    expect(res.status).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
  });

  test('defaults to reading policies straight from the frozen lib/arcadia-contract.json when no deps are given', () => {
    const next = jest.fn();
    const res = makeRes();
    const middleware = createArcadiaScopePolicyMiddleware();
    // restore, a real contract-defined "reject" route, must be blocked using the real contract
    const req = { method: 'POST', path: '/api/backup/restore/apply', tPaths: { demo: true } };
    middleware(req, res, next);
    expect(res.statusCode).toBe(403);
    expect(res.body.code).toBe('ARCADIA_REJECTED');
    expect(next).not.toHaveBeenCalled();
  });

  test('the real contract blocks backup, restore, archive and sensor hardware while preserving protected media/SMTP policies', () => {
    const middleware = createArcadiaScopePolicyMiddleware();
    const cases = [
      ['POST', '/api/backup/export/jobs', 409],
      ['POST', '/api/backup/restore/dry-run', 403],
      ['GET', '/api/archive', 403],
      ['GET', '/api/archive/download', 403],
      ['GET', '/api/sensors/map', 409],
      ['PUT', '/api/sensors/map', 403]
    ];
    for (const [method, routePath, expectedStatus] of cases) {
      const res = makeRes();
      const next = jest.fn();
      middleware({ method, path: routePath, tPaths: { demo: true } }, res, next);
      expect(res.statusCode).toBe(expectedStatus);
      expect(next).not.toHaveBeenCalled();
    }
    const contract = require('../lib/arcadia-contract.json');
    expect(contract.global_surface_policies.find(policy => policy.id === 'smtp_configuration'))
      .toMatchObject({ policy: 'explain_unavailable', routes: [], visibility: 'not_arcadia_visible' });
    expect(contract.global_surface_policies.find(policy => policy.id === 'camera_media'))
      .toMatchObject({ policy: 'demo_asset_resolver', routes: ['GET /api/images/timelapse/*'] });
    expect(contract.global_surface_policies.flatMap(policy => policy.routes)).not.toContain('GET /api/oracle/providers');
  });

  test('falls back to an empty policy table (allowing every request through) if the contract has no policies at all', () => {
    jest.isolateModules(() => {
      jest.doMock('../lib/arcadia-contract.json', () => ({}));
      const { createArcadiaScopePolicyMiddleware: createWithEmptyContract } = require('../lib/middleware/arcadia-scope-policy');
      const next = jest.fn();
      const res = makeRes();
      const middleware = createWithEmptyContract();
      middleware({ method: 'POST', path: '/api/backup/restore/apply', tPaths: { demo: true } }, res, next);
      expect(res.status).not.toHaveBeenCalled();
      expect(next).toHaveBeenCalledTimes(1);
    });
    jest.dontMock('../lib/arcadia-contract.json');
  });
});
