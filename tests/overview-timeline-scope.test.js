'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { createOverviewTimelineScope } = require('../lib/overview-timeline-scope');
const { buildDemoTPaths } = require('../lib/services/demo-scope');
const { demoWorkspacePaths } = require('../lib/demo-workspace');

describe('overview/timeline trusted scope adapters', () => {
  let root, raw, deps, scopes, status;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'overview-scope-'));
    raw = { terrariums: [{ id: 'odd-id', name: 'Real' }] };
    status = { provisioned: false };
    deps = { fs, path, crypto, paths: { NOTES_DIR: root, DEMO_NOTES_DIR: root }, now: () => 1, restoreBlocked: () => false,
      auth: { localAuthEnabled: () => true }, buildDemoTPaths,
      registry: { loadRegistry: jest.fn(() => raw), getTerrariumPaths: jest.fn(id => ({ terrariumId: id, photosDir: path.join(root, id) })) },
      infrastructure: { deriveWorkspaceKey: value => value, sessionWorkspaceStatus: () => status, demoWorkspacePaths } };
    scopes = createOverviewTimelineScope(deps);
  });
  afterEach(() => { scopes.close(); fs.rmSync(root, { recursive: true, force: true }); });
  test('membership precedes any fallback-prone path resolver', () => {
    expect(() => scopes.request({ query: { terrarium: 'unknown' } })).toThrow();
    expect(deps.registry.getTerrariumPaths).not.toHaveBeenCalled();
    const scope = scopes.request({ query: { terrarium: 'odd-id' } });
    expect(scopes.hydrate({ key: scope.key, generation: scope.generation, terrariumId: scope.id }).uploadRoot).toBe(path.join(root, 'odd-id'));
    raw.terrariums[0].name = 'changed'; expect(scopes.validate(scope)).toBe(false);
  });
  test('strict registry corruption and restore lock cannot degrade to a default fleet', () => {
    raw = {}; expect(() => scopes.request({}, true)).toThrow();
    scopes = createOverviewTimelineScope({ ...deps, restoreBlocked: () => true });
    expect(() => scopes.request({}, true)).toThrow();
  });
  test('demo generation/expiry/logout rechecks never consult real registry', () => {
    status = { provisioned: true, generation: 'one', workspaceRoot: root };
    fs.writeFileSync(path.join(root, 'terrariums.json'), JSON.stringify({ terrariums: [{ id: 'session-only', name: 'Demo' }] }));
    const req = { auth: { session: { id: 'trusted-session' } }, query: { terrarium: 'session-only' } };
    const scope = scopes.request(req);
    expect(scopes.hydrate(scope).tPaths.demo).toBe(true); expect(deps.registry.loadRegistry).not.toHaveBeenCalled();
    status.generation = 'two'; expect(scopes.validate(scope)).toBe(false);
    const second = scopes.request(req); scopes.logout(req); expect(scopes.validate(second)).toBe(false);
    status.expired = true; expect(() => scopes.request(req)).toThrow();
    expect(deps.registry.loadRegistry).not.toHaveBeenCalled();
  });
  test('rejects every invalid registry shape and reference membership without path fallback', () => {
    for (const invalid of [null, { terrariums: {} }, { terrariums: Array(10001).fill({}) },
      { terrariums: [null] }, { terrariums: [{ id: 3 }] }, { terrariums: [{ id: '../outside' }] },
      { terrariums: [{ id: 'duplicate' }, { id: 'duplicate' }] }]) {
      raw = invalid; expect(() => scopes.request({}, true)).toThrow();
    }
    raw = { terrariums: [{ id: 'reference', role: 'reference' }] };
    expect(() => scopes.request({ query: { terrarium: 'reference' } })).toThrow();
    expect(() => scopes.request({ query: {} })).toThrow();
    const fleet = scopes.request({}, true);
    expect(() => scopes.hydrate({ ...fleet, id: 'missing' })).toThrow();
    expect(deps.registry.getTerrariumPaths).not.toHaveBeenCalled();
  });
  test('validates returned paths and closes/revokes already observed scopes', () => {
    const onRevoke = jest.fn(); scopes.onRevoke(onRevoke);
    const current = scopes.request({ query: { terrarium: 'odd-id' } });
    deps.registry.getTerrariumPaths.mockReturnValue({ terrariumId: 'fallback' });
    expect(() => scopes.hydrate(current)).toThrow();
    scopes.revokeAll(); expect(onRevoke).toHaveBeenCalledTimes(1); expect(scopes.validate(current)).toBe(false);
    scopes.logout({}); scopes.logout({ auth: {} }); scopes.logout({ auth: { session: {} } });
    scopes.logout({ auth: { session: { id: 'not-observed' } } });
    scopes.close(); expect(() => scopes.request({}, true)).toThrow();
  });
  test('demo unavailable states never consult real data and authentication loss revokes context', () => {
    const req = { auth: { session: { id: 'session' } }, tPaths: { demo: true }, query: { terrarium: 'only-demo' } };
    for (const bad of [{ provisioned: false }, { provisioned: true, expired: true },
      { provisioned: true, oversized: true }, { provisioned: true, generation: 1 }]) {
      status = bad; expect(() => scopes.request(req)).toThrow();
    }
    status = { provisioned: true, generation: 'one', workspaceRoot: root };
    fs.writeFileSync(path.join(root, 'terrariums.json'), JSON.stringify({ terrariums: [{ id: 'only-demo' }] }));
    const current = scopes.request(req); expect(scopes.validate(current)).toBe(true);
    deps.auth.localAuthEnabled = () => false;
    expect(scopes.validate(current)).toBe(false); expect(() => scopes.request(req)).toThrow();
    expect(deps.registry.loadRegistry).not.toHaveBeenCalled();
    deps.auth.localAuthEnabled = () => true;
    expect(() => scopes.request({ tPaths: { demo: true } })).toThrow();
    scopes.close(); expect(scopes.validate(current)).toBe(false);
  });
  test('inactive authenticated session uses real scope and demo admissions are bounded', () => {
    const req = { auth: { session: { id: 'inactive' } } };
    expect(scopes.request(req, true).demo).toBe(false);
    status = { provisioned: true, generation: 'one', workspaceRoot: root };
    fs.writeFileSync(path.join(root, 'terrariums.json'), JSON.stringify({ terrariums: [{ id: 'only-demo' }] }));
    for (let n = 0; n < 256; n++) scopes.request({ auth: { session: { id: `session-${n}` } } }, true);
    expect(scopes.request({ auth: { session: { id: 'session-0' } } }, true).demo).toBe(true);
    expect(() => scopes.request({ auth: { session: { id: 'over-cap' } } }, true)).toThrow();
  });
});
