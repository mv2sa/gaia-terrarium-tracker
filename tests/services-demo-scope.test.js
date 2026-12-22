'use strict';

const { createDemoScopeResolver, buildDemoTPaths } = require('../lib/services/demo-scope');

function makeRes() {
  const res = { statusCode: null, body: null };
  res.status = jest.fn(code => { res.statusCode = code; return res; });
  res.json = jest.fn(payload => { res.body = payload; return res; });
  return res;
}

function makeDeps(overrides = {}) {
  return {
    demoNotesDir: '/demo-notes',
    notesDir: '/notes',
    localAuthEnabled: () => true,
    deriveWorkspaceKey: jest.fn(sessionId => `key-for-${sessionId}`),
    sessionWorkspaceStatus: jest.fn(() => ({
      workspaceKey: 'key-for-session-a',
      workspaceRoot: '/demo-notes/key-for-session-a',
      provisioned: true,
      expired: false,
      oversized: false,
      generation: 'generation-a',
      terrariumId: 'demo-tropical'
    })),
    touchWorkspaceActivity: jest.fn(() => ({ generation: 'generation-a' })),
    // Runs the guarded activity write synchronously (a rejected fn becomes a rejected promise), so
    // tests observe the touch immediately; production injects the real async lifecycle lock.
    withWorkspaceLifecycleLock: (_workspaceRoot, fn) => { try { return Promise.resolve(fn()); } catch (err) { return Promise.reject(err); } },
    demoWorkspacePaths: jest.fn((root, terrariumId) => ({
      registryFile: `${root}/terrariums.json`,
      terrariumDir: `${root}/${terrariumId || 'demo-tropical'}`,
      baselineJsonFile: `${root}/${terrariumId || 'demo-tropical'}/enclosure_baseline.json`,
      observationsDir: `${root}/${terrariumId || 'demo-tropical'}/observations`,
      sensorsDir: `${root}/${terrariumId || 'demo-tropical'}/sensors`
    })),
    fs: {
      readFileSync: jest.fn(() => JSON.stringify({
        terrariums: [{ id: 'demo-tropical', name: 'Demo Tropical', demo: true }]
      }))
    },
    idleTtlMs: 24 * 60 * 60 * 1000,
    maxBytes: 100 * 1024 * 1024,
    now: () => new Date('2026-01-01T00:00:00.000Z'),
    logger: { error: jest.fn() },
    ...overrides
  };
}

describe('createDemoScopeResolver / resolveDemoScope', () => {
  test.each([
    ['POST', false, 'session-a', 403, 'DEMO_REQUIRES_LOCAL_AUTH'],
    ['POST', true, null, 401, 'DEMO_AUTH_REQUIRED'],
    ['GET', true, 'session-a', 404, 'DEMO_WORKSPACE_NOT_PROVISIONED'],
    ...['POST', 'PUT', 'PATCH', 'DELETE'].map(method => [method, true, 'session-a', 409, 'DEMO_WORKSPACE_STALE'])
  ])('missing workspace with a reviewed generation: %s, auth=%s, session=%s returns %i', (method, enabled, id, status, code) => {
    const deps = makeDeps({ localAuthEnabled: () => enabled, sessionWorkspaceStatus: () => ({ provisioned: false }) });
    const req = { method, auth: { session: { id } }, headers: { 'x-gaia-workspace': `demo:${'a'.repeat(32)}` } };
    const res = makeRes();
    expect(createDemoScopeResolver(deps).resolveDemoScope(req, res)).toEqual({ handled: true });
    expect(res).toMatchObject({ statusCode: status, body: { code, available: false } });
    expect(deps.touchWorkspaceActivity).not.toHaveBeenCalled();
  });

  test('fails closed with 403 when Local Auth is disabled, before touching the session at all', () => {
    const deps = makeDeps({ localAuthEnabled: () => false });
    const { resolveDemoScope } = createDemoScopeResolver(deps);
    const req = { auth: { session: { id: 'session-a' } } };
    const res = makeRes();
    const result = resolveDemoScope(req, res);
    expect(result).toEqual({ handled: true });
    expect(res.statusCode).toBe(403);
    expect(res.body.code).toBe('DEMO_REQUIRES_LOCAL_AUTH');
    expect(res.body.available).toBe(false);
    expect(deps.deriveWorkspaceKey).not.toHaveBeenCalled();
    expect(deps.sessionWorkspaceStatus).not.toHaveBeenCalled();
  });

  test('fails closed with 401 when the request has no authenticated session', () => {
    const deps = makeDeps();
    const { resolveDemoScope } = createDemoScopeResolver(deps);
    const res = makeRes();
    const result = resolveDemoScope({}, res);
    expect(result).toEqual({ handled: true });
    expect(res.statusCode).toBe(401);
    expect(res.body.code).toBe('DEMO_AUTH_REQUIRED');
    expect(deps.deriveWorkspaceKey).not.toHaveBeenCalled();
  });

  test('fails closed with 401 when req.auth.session exists but has no id', () => {
    const deps = makeDeps();
    const { resolveDemoScope } = createDemoScopeResolver(deps);
    const res = makeRes();
    const result = resolveDemoScope({ auth: { session: {} } }, res);
    expect(result).toEqual({ handled: true });
    expect(res.statusCode).toBe(401);
    expect(res.body.code).toBe('DEMO_AUTH_REQUIRED');
  });

  test('fails closed with 401 when deriveWorkspaceKey throws for a malformed session id', () => {
    const deps = makeDeps({
      deriveWorkspaceKey: jest.fn(() => { throw new Error('bad session id'); })
    });
    const { resolveDemoScope } = createDemoScopeResolver(deps);
    const req = { auth: { session: { id: 'session-a' } } };
    const res = makeRes();
    const result = resolveDemoScope(req, res);
    expect(result).toEqual({ handled: true });
    expect(res.statusCode).toBe(401);
    expect(res.body.code).toBe('DEMO_AUTH_REQUIRED');
  });

  test('fails closed with 500 and logs when sessionWorkspaceStatus itself throws', () => {
    const deps = makeDeps({
      sessionWorkspaceStatus: jest.fn(() => { throw new Error('disk error'); })
    });
    const { resolveDemoScope } = createDemoScopeResolver(deps);
    const req = { auth: { session: { id: 'session-a' } } };
    const res = makeRes();
    const result = resolveDemoScope(req, res);
    expect(result).toEqual({ handled: true });
    expect(res.statusCode).toBe(500);
    expect(res.body.code).toBe('DEMO_WORKSPACE_ERROR');
    expect(deps.logger.error).toHaveBeenCalled();
  });

  test('fails closed with 404 when no workspace has been provisioned', () => {
    const deps = makeDeps({
      sessionWorkspaceStatus: jest.fn(() => ({ provisioned: false }))
    });
    const { resolveDemoScope } = createDemoScopeResolver(deps);
    const req = { auth: { session: { id: 'session-a' } } };
    const res = makeRes();
    const result = resolveDemoScope(req, res);
    expect(result).toEqual({ handled: true });
    expect(res.statusCode).toBe(404);
    expect(res.body.code).toBe('DEMO_WORKSPACE_NOT_PROVISIONED');
    expect(deps.touchWorkspaceActivity).not.toHaveBeenCalled();
  });

  test('fails closed with 410 when the workspace has expired from inactivity', () => {
    const deps = makeDeps({
      sessionWorkspaceStatus: jest.fn(() => ({ provisioned: true, expired: true, terrariumId: 'demo-tropical' }))
    });
    const { resolveDemoScope } = createDemoScopeResolver(deps);
    const req = { auth: { session: { id: 'session-a' } } };
    const res = makeRes();
    const result = resolveDemoScope(req, res);
    expect(result).toEqual({ handled: true });
    expect(res.statusCode).toBe(410);
    expect(res.body.code).toBe('DEMO_WORKSPACE_EXPIRED');
  });

  test('fails closed with 413 when the workspace exceeds its storage quota', () => {
    const deps = makeDeps({
      sessionWorkspaceStatus: jest.fn(() => ({ provisioned: true, expired: false, oversized: true, terrariumId: 'demo-tropical' }))
    });
    const { resolveDemoScope } = createDemoScopeResolver(deps);
    const req = { auth: { session: { id: 'session-a' } } };
    const res = makeRes();
    const result = resolveDemoScope(req, res);
    expect(result).toEqual({ handled: true });
    expect(res.statusCode).toBe(413);
    expect(res.body.code).toBe('DEMO_WORKSPACE_OVERSIZED');
  });

  test('fails closed with 404 when the workspace is provisioned but has no registered terrarium', () => {
    const deps = makeDeps({
      sessionWorkspaceStatus: jest.fn(() => ({ provisioned: true, expired: false, oversized: false, terrariumId: null }))
    });
    const { resolveDemoScope } = createDemoScopeResolver(deps);
    const req = { auth: { session: { id: 'session-a' } } };
    const res = makeRes();
    const result = resolveDemoScope(req, res);
    expect(result).toEqual({ handled: true });
    expect(res.statusCode).toBe(404);
    expect(res.body.code).toBe('DEMO_WORKSPACE_NOT_PROVISIONED');
  });

  test('on success: touches activity, loads the terrarium record, and builds demo tPaths scoped to the workspace root', () => {
    const deps = makeDeps();
    const { resolveDemoScope } = createDemoScopeResolver(deps);
    const req = { auth: { session: { id: 'session-a' } } };
    const res = makeRes();
    const result = resolveDemoScope(req, res);
    expect(result.handled).toBe(true);
    expect(res.status).not.toHaveBeenCalled();
    expect(deps.touchWorkspaceActivity).toHaveBeenCalledWith('/demo-notes/key-for-session-a', expect.any(Date));
    expect(result.tPaths).toMatchObject({
      terrariumId: 'demo-tropical',
      terrarium: { id: 'demo-tropical', name: 'Demo Tropical', demo: true },
      demo: true,
      workspaceKey: 'key-for-session-a',
      workspaceGeneration: 'generation-a',
      workspaceRoot: '/demo-notes/key-for-session-a'
    });
    expect(result.tPaths.notesDir).toBe('/demo-notes/key-for-session-a/demo-tropical');
  });

  test('defaults the workspace lifecycle lock to a pass-through activity touch when one is not injected', async () => {
    const deps = makeDeps({ withWorkspaceLifecycleLock: undefined });
    const { resolveDemoScope } = createDemoScopeResolver(deps);
    const res = makeRes();
    resolveDemoScope({ auth: { session: { id: 'session-a' } } }, res);
    await new Promise(resolve => setImmediate(resolve));
    expect(deps.touchWorkspaceActivity).toHaveBeenCalledWith('/demo-notes/key-for-session-a', expect.any(Date));
  });

  test('swallows a failed activity write without a logger error method, never failing the request', async () => {
    const deps = makeDeps({ logger: {}, touchWorkspaceActivity: jest.fn(() => { throw new Error('disk full'); }) });
    const { resolveDemoScope } = createDemoScopeResolver(deps);
    const res = makeRes();
    expect(() => resolveDemoScope({ auth: { session: { id: 'session-a' } } }, res)).not.toThrow();
    await new Promise(resolve => setImmediate(resolve));
    expect(res.status).not.toHaveBeenCalled();
  });

  test('on success: falls back to a synthetic {id, demo:true} terrarium record if the registry file is unreadable', () => {
    const deps = makeDeps({
      fs: { readFileSync: jest.fn(() => { throw new Error('ENOENT'); }) }
    });
    const { resolveDemoScope } = createDemoScopeResolver(deps);
    const req = { auth: { session: { id: 'session-a' } } };
    const res = makeRes();
    const result = resolveDemoScope(req, res);
    expect(result.tPaths.terrarium).toEqual({ id: 'demo-tropical', demo: true });
  });

  test('on success: falls back to a synthetic terrarium record if the registry has no matching entry', () => {
    const deps = makeDeps({
      fs: { readFileSync: jest.fn(() => JSON.stringify({ terrariums: [{ id: 'some-other-id' }] })) }
    });
    const { resolveDemoScope } = createDemoScopeResolver(deps);
    const req = { auth: { session: { id: 'session-a' } } };
    const res = makeRes();
    const result = resolveDemoScope(req, res);
    expect(result.tPaths.terrarium).toEqual({ id: 'demo-tropical', demo: true });
  });

  test('on success: falls back to a synthetic terrarium record if the registry has no terrariums array at all', () => {
    const deps = makeDeps({
      fs: { readFileSync: jest.fn(() => JSON.stringify({ default_terrarium: 'demo-tropical' })) }
    });
    const { resolveDemoScope } = createDemoScopeResolver(deps);
    const req = { auth: { session: { id: 'session-a' } } };
    const res = makeRes();
    const result = resolveDemoScope(req, res);
    expect(result.tPaths.terrarium).toEqual({ id: 'demo-tropical', demo: true });
  });

  test('on success: still builds tPaths and logs, without failing the request, if touchWorkspaceActivity throws', async () => {
    const deps = makeDeps({
      touchWorkspaceActivity: jest.fn(() => { throw new Error('disk full'); })
    });
    const { resolveDemoScope } = createDemoScopeResolver(deps);
    const req = { auth: { session: { id: 'session-a' } } };
    const res = makeRes();
    const result = resolveDemoScope(req, res);
    expect(res.status).not.toHaveBeenCalled();
    expect(result.tPaths).toBeDefined();
    // The lock-guarded activity bump is fire-and-forget; its failure is logged on a later microtask.
    await new Promise(resolve => setImmediate(resolve));
    expect(deps.logger.error).toHaveBeenCalled();
  });

  test('returns only the current session demo terrarium for registry augmentation', () => {
    const deps = makeDeps();
    const { getDemoTerrariumForSession } = createDemoScopeResolver(deps);
    expect(getDemoTerrariumForSession('session-a')).toEqual({
      id: 'demo-tropical',
      name: 'Demo Tropical',
      demo: true
    });
    expect(deps.deriveWorkspaceKey).toHaveBeenCalledWith('session-a');
    expect(deps.touchWorkspaceActivity).toHaveBeenCalledWith(
      '/demo-notes/key-for-session-a',
      expect.any(Date)
    );
  });

  test('reports an active session policy only for a valid provisioned Demo workspace', () => {
    const deps = makeDeps();
    const { resolveDemoSessionPolicy } = createDemoScopeResolver(deps);
    const res = makeRes();
    expect(resolveDemoSessionPolicy({
      auth: { session: { id: 'session-a' } }
    }, res)).toEqual({ active: true });
    expect(res.status).not.toHaveBeenCalled();
    expect(deps.touchWorkspaceActivity).toHaveBeenCalledWith(
      '/demo-notes/key-for-session-a',
      expect.any(Date)
    );
  });

  test('detects active Demo sessions without touching activity and fails closed for invalid provisioned workspaces', () => {
    const deps = makeDeps();
    const active = createDemoScopeResolver(deps);
    const req = { auth: { session: { id: 'session-a' } } };

    expect(active.isActiveDemoSession(req)).toBe(true);
    expect(deps.touchWorkspaceActivity).not.toHaveBeenCalled();

    const inactive = createDemoScopeResolver(makeDeps({
      sessionWorkspaceStatus: jest.fn(() => ({ provisioned: false }))
    }));
    expect(inactive.isActiveDemoSession(req)).toBe(false);

    const invalidProvisioned = createDemoScopeResolver(makeDeps({
      sessionWorkspaceStatus: jest.fn(() => ({
        provisioned: true,
        expired: true,
        oversized: false,
        terrariumId: 'demo-tropical'
      }))
    }));
    expect(invalidProvisioned.isActiveDemoSession(req)).toBe(true);
  });

  test('resolves an active workspace to Demo paths and treats inactive policy errors as inactive', () => {
    const deps = makeDeps();
    const active = createDemoScopeResolver(deps);
    expect(active.resolveActiveDemoScope({
      auth: { session: { id: 'session-a' } }
    }, makeRes())).toMatchObject({
      active: true,
      tPaths: { terrariumId: 'demo-tropical', demo: true }
    });

    const inactive = createDemoScopeResolver(makeDeps({ localAuthEnabled: () => false }));
    expect(inactive.resolveActiveDemoScope({}, makeRes())).toEqual({ active: false });
  });

  test('fails active workspace resolution closed for provisioned policy errors', () => {
    const resolver = createDemoScopeResolver(makeDeps({
      sessionWorkspaceStatus: jest.fn(() => ({
        provisioned: true,
        expired: false,
        oversized: true,
        terrariumId: 'demo-tropical'
      }))
    }));
    const res = makeRes();
    expect(resolver.resolveActiveDemoScope({
      auth: { session: { id: 'session-a' } }
    }, res)).toEqual({ handled: true });
    expect(res.statusCode).toBe(413);
  });

  test('treats disabled auth, missing sessions, and unprovisioned workspaces as inactive policies', () => {
    const disabled = createDemoScopeResolver(makeDeps({ localAuthEnabled: () => false }));
    expect(disabled.resolveDemoSessionPolicy({}, makeRes())).toEqual({ active: false });

    const missingSession = createDemoScopeResolver(makeDeps());
    expect(missingSession.resolveDemoSessionPolicy({}, makeRes())).toEqual({ active: false });

    const unprovisioned = createDemoScopeResolver(makeDeps({
      sessionWorkspaceStatus: jest.fn(() => ({ provisioned: false }))
    }));
    expect(unprovisioned.resolveDemoSessionPolicy({
      auth: { session: { id: 'session-a' } }
    }, makeRes())).toEqual({ active: false });
  });

  test('fails global session policy checks closed for an invalid provisioned workspace', () => {
    const resolver = createDemoScopeResolver(makeDeps({
      sessionWorkspaceStatus: jest.fn(() => ({
        provisioned: true,
        expired: true,
        oversized: false,
        terrariumId: 'demo-tropical'
      }))
    }));
    const res = makeRes();
    expect(resolver.resolveDemoSessionPolicy({
      auth: { session: { id: 'session-a' } }
    }, res)).toEqual({ handled: true });
    expect(res.statusCode).toBe(410);
    expect(res.body.code).toBe('DEMO_WORKSPACE_EXPIRED');
  });

  test('omits unavailable workspaces from registry augmentation and surfaces status I/O failures', () => {
    const unavailableDeps = makeDeps({
      sessionWorkspaceStatus: jest.fn(() => ({ provisioned: false }))
    });
    const unavailable = createDemoScopeResolver(unavailableDeps);
    expect(unavailable.getDemoTerrariumForSession('session-a')).toBeNull();
    expect(unavailable.getDemoTerrariumForSession()).toBeNull();

    const error = new Error('disk error');
    const failingDeps = makeDeps({
      sessionWorkspaceStatus: jest.fn(() => { throw error; })
    });
    const failing = createDemoScopeResolver(failingDeps);
    expect(() => failing.getDemoTerrariumForSession('session-a')).toThrow(error);
  });

  test('defaults to console as the logger when none is supplied', () => {
    const deps = makeDeps({
      sessionWorkspaceStatus: jest.fn(() => { throw new Error('disk error'); })
    });
    delete deps.logger;
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const { resolveDemoScope } = createDemoScopeResolver(deps);
    const req = { auth: { session: { id: 'session-a' } } };
    const res = makeRes();
    resolveDemoScope(req, res);
    expect(consoleSpy).toHaveBeenCalled();
    consoleSpy.mockRestore();
  });
  test('defaults now() to the current time when not supplied', () => {
    const deps = makeDeps();
    delete deps.now;
    const { resolveDemoScope } = createDemoScopeResolver(deps);
    const req = { auth: { session: { id: 'session-a' } } };
    const res = makeRes();
    const before = Date.now();
    const result = resolveDemoScope(req, res);
    const after = Date.now();
    expect(result.tPaths).toBeDefined();
    const touchedAt = deps.touchWorkspaceActivity.mock.calls[0][1];
    expect(touchedAt).toBeInstanceOf(Date);
    expect(touchedAt.getTime()).toBeGreaterThanOrEqual(before);
    expect(touchedAt.getTime()).toBeLessThanOrEqual(after);
  });
});

describe('buildDemoTPaths', () => {
  test('shapes a tPaths object scoped entirely under the session workspace root', () => {
    const demoWorkspacePaths = (root, terrariumId) => ({
      terrariumDir: `${root}/${terrariumId}`,
      baselineJsonFile: `${root}/${terrariumId}/enclosure_baseline.json`,
      observationsDir: `${root}/${terrariumId}/observations`,
      sensorsDir: `${root}/${terrariumId}/sensors`
    });
    const tPaths = buildDemoTPaths({
      workspaceRoot: '/demo-notes/abc123',
      terrariumId: 'demo-tropical',
      terrarium: { id: 'demo-tropical', demo: true },
      workspaceKey: 'abc123',
      workspaceGeneration: 'generation-a',
      demoWorkspacePaths
    });
    expect(tPaths).toMatchObject({
      terrariumId: 'demo-tropical',
      demo: true,
      workspaceKey: 'abc123',
      workspaceGeneration: 'generation-a',
      workspaceRoot: '/demo-notes/abc123',
      notesDir: '/demo-notes/abc123/demo-tropical',
      timelapseOutputDir: null
    });
    expect(tPaths.configFile).toBe('/demo-notes/abc123/demo-tropical/config.json');
    expect(tPaths.photosDir).toBe('/demo-notes/abc123/demo-tropical/photos');
  });
});
