'use strict';

const { resolveUploadTerrariumScope } = require('../lib/resolve-upload-terrarium-scope');

const INVALID = Symbol('invalid-terrarium-id');

function baseDeps(overrides = {}) {
  return {
    explicitTerrariumId: jest.fn(() => 'demo-arcadia'),
    invalidTerrariumId: INVALID,
    isDemoTerrariumId: jest.fn(id => typeof id === 'string' && id.startsWith('demo-')),
    resolveDemoScope: jest.fn(() => ({ tPaths: { terrariumId: 'demo-arcadia', demo: true } })),
    rejectUnresolvedTerrariumUpload: jest.fn(() => false),
    ...overrides
  };
}

describe('resolveUploadTerrariumScope', () => {
  test('preserves an active Demo workspace even when multipart fields name a real terrarium', () => {
    const deps = baseDeps({ explicitTerrariumId: jest.fn(() => 'primary') });
    const req = {
      tPaths: {
        terrariumId: 'demo-arcadia',
        demo: true,
        workspaceRoot: '/demo/session-a'
      }
    };

    expect(resolveUploadTerrariumScope(req, {}, deps)).toBe(false);
    expect(req.tPaths.terrariumId).toBe('demo-arcadia');
    expect(deps.explicitTerrariumId).toHaveBeenCalledWith(req);
    expect(deps.resolveDemoScope).not.toHaveBeenCalled();
    expect(deps.rejectUnresolvedTerrariumUpload).not.toHaveBeenCalled();
  });

  test('rejects malformed terrarium in multipart body even when an active Demo workspace is present', () => {
    const deps = baseDeps({
      explicitTerrariumId: jest.fn(() => INVALID),
      rejectUnresolvedTerrariumUpload: jest.fn(() => true)
    });
    const req = {
      tPaths: {
        terrariumId: 'demo-arcadia',
        demo: true,
        workspaceRoot: '/demo/session-a'
      }
    };
    const res = {};

    expect(resolveUploadTerrariumScope(req, res, deps)).toBe(true);
    expect(deps.explicitTerrariumId).toHaveBeenCalledWith(req);
    expect(deps.rejectUnresolvedTerrariumUpload).toHaveBeenCalledWith(req, res);
  });

  test('resolves a demo-scoped explicit terrarium id through resolveDemoScope and sets req.tPaths', () => {
    const deps = baseDeps();
    const req = {};
    const res = {};

    expect(resolveUploadTerrariumScope(req, res, deps)).toBe(false);
    expect(deps.resolveDemoScope).toHaveBeenCalledWith(req, res);
    expect(req.tPaths).toEqual({ terrariumId: 'demo-arcadia', demo: true });
    expect(deps.rejectUnresolvedTerrariumUpload).not.toHaveBeenCalled();
  });

  test('reports the request as already handled when resolveDemoScope fails closed (no tPaths)', () => {
    const deps = baseDeps({ resolveDemoScope: jest.fn(() => null) });
    const req = {};
    const res = {};

    expect(resolveUploadTerrariumScope(req, res, deps)).toBe(true);
    expect(req.tPaths).toBeUndefined();
    expect(deps.rejectUnresolvedTerrariumUpload).not.toHaveBeenCalled();
  });

  test('reports the request as already handled when resolveDemoScope returns a result with no tPaths', () => {
    const deps = baseDeps({ resolveDemoScope: jest.fn(() => ({ handled: true })) });
    const req = {};
    const res = {};

    expect(resolveUploadTerrariumScope(req, res, deps)).toBe(true);
    expect(req.tPaths).toBeUndefined();
  });

  test('rejects the invalidTerrariumId sentinel via rejectUnresolvedTerrariumUpload', () => {
    const deps = baseDeps({ explicitTerrariumId: jest.fn(() => INVALID) });
    const req = {};
    const res = {};

    expect(resolveUploadTerrariumScope(req, res, deps)).toBe(false);
    expect(deps.resolveDemoScope).not.toHaveBeenCalled();
    expect(deps.rejectUnresolvedTerrariumUpload).toHaveBeenCalledWith(req, res);
  });

  test('falls through to rejectUnresolvedTerrariumUpload for a real (non-demo) explicit terrarium id', () => {
    const deps = baseDeps({ explicitTerrariumId: jest.fn(() => 'primary') });
    const req = {};
    const res = {};

    expect(resolveUploadTerrariumScope(req, res, deps)).toBe(false);
    expect(deps.resolveDemoScope).not.toHaveBeenCalled();
    expect(deps.rejectUnresolvedTerrariumUpload).toHaveBeenCalledWith(req, res);
  });
});
