'use strict';

const { createTerrariumScopingMiddleware, REGISTERED_WEEKLY_SCOPE } = require('../lib/middleware/terrarium-scoping');

const INVALID = Symbol('invalid-terrarium-id');

function baseDeps(overrides = {}) {
  return {
    explicitTerrariumId: jest.fn(() => null),
    invalidTerrariumId: INVALID,
    getTerrariumPaths: jest.fn(terrarium => ({ terrariumId: terrarium || 'primary', demo: false })),
    rejectUnresolvedTerrariumScope: jest.fn(() => false),
    isTerrariumScopedRequestPath: jest.fn(() => true),
    isDemoTerrariumId: jest.fn(id => typeof id === 'string' && id.startsWith('demo-')),
    resolveDemoScope: jest.fn(() => ({ tPaths: { terrariumId: 'demo-arcadia', demo: true } })),
    resolveActiveDemoScope: jest.fn(() => ({ active: false })),
    ...overrides
  };
}

function run(middleware, req = {}, res = {}) {
  return new Promise((resolve, reject) => {
    let nextCalled = false;
    middleware(req, res, (err) => {
      nextCalled = true;
      if (err) reject(err); else resolve({ req, res, nextCalled });
    });
    // For requests the middleware itself finishes synchronously without calling next()
    // (a fail-closed response already sent), resolve on the next microtask tick instead.
    if (!nextCalled) setImmediate(() => resolve({ req, res, nextCalled }));
  });
}

describe('createTerrariumScopingMiddleware', () => {
  const archiveRequest = () => ({ method: 'GET', path: '/api/reports', query: { archive: 'weekly', workspace: 'registered' } });
  const realPaths = { terrarium: { id: 'demo-fern' }, demo: false };
  const archiveDeps = overrides => baseDeps({
    explicitTerrariumId: jest.fn(() => 'demo-fern'), getTerrariumPaths: jest.fn(() => realPaths), ...overrides
  });

  test.each(['GET', 'HEAD'])('reads an exact real registration for an explicitly qualified weekly %s', async method => {
    const deps = archiveDeps();
    const req = { ...archiveRequest(), method };
    expect((await run(createTerrariumScopingMiddleware(deps), req)).nextCalled).toBe(true);
    expect(req.tPaths).toBe(realPaths);
    expect(req[REGISTERED_WEEKLY_SCOPE]).toBe(true);
    expect(deps.resolveDemoScope).not.toHaveBeenCalled();
  });

  test.each([{ active: true }, null, { handled: true }])('a registered archive request respects the session resolver (%j)', async session => {
    const deps = archiveDeps({ resolveActiveDemoScope: jest.fn(() => session) });
    const req = archiveRequest();
    const { nextCalled } = await run(createTerrariumScopingMiddleware(deps), req);
    expect(nextCalled).toBe(!session?.handled);
    expect(req.tPaths?.demo).toBe(session?.handled ? undefined : true);
    expect(req[REGISTERED_WEEKLY_SCOPE]).toBeUndefined();
    expect(deps.getTerrariumPaths).not.toHaveBeenCalled();
  });

  test('a rejected registry lookup ends the archive request before the default path resolver', async () => {
    const deps = archiveDeps({ rejectUnresolvedTerrariumScope: jest.fn(() => true) });
    expect((await run(createTerrariumScopingMiddleware(deps), archiveRequest())).nextCalled).toBe(false);
    expect(deps.getTerrariumPaths).not.toHaveBeenCalled();
  });

  test.each([{ terrarium: { id: 'primary' } }, { ...realPaths, demo: true }, null])('rejects mismatched or missing real archive paths (%j)', async paths => {
    const deps = archiveDeps({ getTerrariumPaths: jest.fn(() => paths) });
    const req = archiveRequest();
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    expect((await run(createTerrariumScopingMiddleware(deps), req, res)).nextCalled).toBe(false);
    expect(res.status).toHaveBeenCalledWith(404);
    expect(req.tPaths).toBeUndefined();
    expect(req[REGISTERED_WEEKLY_SCOPE]).toBeUndefined();
  });

  test('resolves an explicit demo-* terrarium id through resolveDemoScope and skips the real registry entirely', async () => {
    const deps = baseDeps({ explicitTerrariumId: jest.fn(() => 'demo-arcadia') });
    const middleware = createTerrariumScopingMiddleware(deps);
    const req = { path: '/api/config' };
    const res = {};

    const { nextCalled } = await run(middleware, req, res);
    expect(nextCalled).toBe(true);
    expect(deps.resolveDemoScope).toHaveBeenCalledWith(req, res);
    expect(req.tPaths).toEqual({ terrariumId: 'demo-arcadia', demo: true });
    expect(deps.getTerrariumPaths).not.toHaveBeenCalled();
    expect(deps.rejectUnresolvedTerrariumScope).not.toHaveBeenCalled();
  });

  test('stops the request (no next()) when resolveDemoScope fails closed with no tPaths', async () => {
    const deps = baseDeps({
      explicitTerrariumId: jest.fn(() => 'demo-arcadia'),
      resolveDemoScope: jest.fn(() => null)
    });
    const middleware = createTerrariumScopingMiddleware(deps);
    const req = { path: '/api/config' };

    const { nextCalled } = await run(middleware, req, {});
    expect(nextCalled).toBe(false);
    expect(req.tPaths).toBeUndefined();
  });

  test('never triggers demo-scope resolution for a path exempt from terrarium scoping (e.g. /api/demo/*)', async () => {
    const deps = baseDeps({
      explicitTerrariumId: jest.fn(() => 'demo-arcadia'),
      isTerrariumScopedRequestPath: jest.fn(() => false)
    });
    const middleware = createTerrariumScopingMiddleware(deps);
    const req = { path: '/api/demo/status' };

    const { nextCalled } = await run(middleware, req, {});
    expect(nextCalled).toBe(true);
    expect(deps.resolveDemoScope).not.toHaveBeenCalled();
    expect(deps.getTerrariumPaths).toHaveBeenCalledWith('demo-arcadia');
  });

  test('treats the invalidTerrariumId sentinel as no explicit terrarium and falls through to the real registry', async () => {
    const deps = baseDeps({ explicitTerrariumId: jest.fn(() => INVALID) });
    const middleware = createTerrariumScopingMiddleware(deps);
    const req = { path: '/api/config' };

    const { nextCalled } = await run(middleware, req, {});
    expect(nextCalled).toBe(true);
    expect(deps.resolveDemoScope).not.toHaveBeenCalled();
    expect(deps.getTerrariumPaths).toHaveBeenCalledWith(null);
  });

  test('rejects the invalidTerrariumId sentinel on scoped paths before active demo resolution', async () => {
    const deps = baseDeps({
      explicitTerrariumId: jest.fn(() => INVALID),
      rejectUnresolvedTerrariumScope: jest.fn(() => true),
      resolveActiveDemoScope: jest.fn(() => ({ active: true, tPaths: { terrariumId: 'demo-arcadia', demo: true } }))
    });
    const middleware = createTerrariumScopingMiddleware(deps);
    const req = { path: '/api/config' };
    const res = {};

    const { nextCalled } = await run(middleware, req, res);
    expect(nextCalled).toBe(false);
    expect(deps.rejectUnresolvedTerrariumScope).toHaveBeenCalledWith(req, res);
    expect(deps.resolveActiveDemoScope).not.toHaveBeenCalled();
    expect(deps.resolveDemoScope).not.toHaveBeenCalled();
    expect(deps.getTerrariumPaths).not.toHaveBeenCalled();
  });

  test('falls through to the real registry for a real (non-demo) explicit terrarium id', async () => {
    const deps = baseDeps({ explicitTerrariumId: jest.fn(() => 'primary') });
    const middleware = createTerrariumScopingMiddleware(deps);
    const req = { path: '/api/config' };

    const { nextCalled } = await run(middleware, req, {});
    expect(nextCalled).toBe(true);
    expect(deps.resolveDemoScope).not.toHaveBeenCalled();
    expect(req.tPaths).toEqual({ terrariumId: 'primary', demo: false });
  });

  test('binds every scoped request to the active authenticated Demo workspace', async () => {
    const deps = baseDeps({
      explicitTerrariumId: jest.fn(() => 'primary'),
      resolveActiveDemoScope: jest.fn(() => ({
        active: true,
        tPaths: { terrariumId: 'demo-arcadia', demo: true, workspaceKey: 'session-a' }
      }))
    });
    const middleware = createTerrariumScopingMiddleware(deps);
    const req = { path: '/api/config' };

    const { nextCalled } = await run(middleware, req, {});

    expect(nextCalled).toBe(true);
    expect(req.tPaths).toEqual({
      terrariumId: 'demo-arcadia',
      demo: true,
      workspaceKey: 'session-a'
    });
    expect(deps.getTerrariumPaths).not.toHaveBeenCalled();
    expect(deps.rejectUnresolvedTerrariumScope).not.toHaveBeenCalled();
  });

  test('stops when active Demo workspace resolution fails closed', async () => {
    const deps = baseDeps({
      resolveActiveDemoScope: jest.fn(() => ({ handled: true }))
    });
    const req = { path: '/api/config' };

    const { nextCalled } = await run(createTerrariumScopingMiddleware(deps), req, {});

    expect(nextCalled).toBe(false);
    expect(req.tPaths).toBeUndefined();
    expect(deps.getTerrariumPaths).not.toHaveBeenCalled();
  });

  test('stops when an active Demo resolver returns no scoped paths', async () => {
    const deps = baseDeps({
      resolveActiveDemoScope: jest.fn(() => ({ active: true }))
    });
    const req = { path: '/api/config' };

    const { nextCalled } = await run(createTerrariumScopingMiddleware(deps), req, {});

    expect(nextCalled).toBe(false);
    expect(req.tPaths).toBeUndefined();
    expect(deps.getTerrariumPaths).not.toHaveBeenCalled();
  });

  test('does not bind scope-exempt lifecycle routes to an active Demo workspace', async () => {
    const deps = baseDeps({
      isTerrariumScopedRequestPath: jest.fn(() => false),
      resolveActiveDemoScope: jest.fn(() => ({
        active: true,
        tPaths: { terrariumId: 'demo-arcadia', demo: true }
      }))
    });
    const req = { path: '/api/demo/status' };

    const { nextCalled } = await run(createTerrariumScopingMiddleware(deps), req, {});

    expect(nextCalled).toBe(true);
    expect(deps.resolveActiveDemoScope).not.toHaveBeenCalled();
    expect(deps.getTerrariumPaths).toHaveBeenCalledWith(null);
  });

  test('stops the request when rejectUnresolvedTerrariumScope rejects an unresolved/invalid terrarium', async () => {
    const deps = baseDeps({ rejectUnresolvedTerrariumScope: jest.fn(() => true) });
    const middleware = createTerrariumScopingMiddleware(deps);
    const { nextCalled } = await run(middleware, { path: '/api/config' }, {});
    expect(nextCalled).toBe(false);
  });

  test('defaults isTerrariumScopedRequestPath to "always scoped" for callers that never inject it (backward compatibility)', async () => {
    const deps = baseDeps({ explicitTerrariumId: jest.fn(() => 'demo-arcadia') });
    delete deps.isTerrariumScopedRequestPath;
    const middleware = createTerrariumScopingMiddleware(deps);
    const req = { path: '/api/demo/status' };

    const { nextCalled } = await run(middleware, req, {});
    expect(nextCalled).toBe(true);
    // Without an injected predicate, every path (even /api/demo/*) is treated as scoped, so the
    // demo resolver still runs -- exactly the pre-path-exemption-fix behavior this default
    // preserves for any caller/test that hasn't wired the new dependency yet.
    expect(deps.resolveDemoScope).toHaveBeenCalledWith(req, {});
  });
});
