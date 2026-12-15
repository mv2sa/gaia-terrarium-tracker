'use strict';

const {
  ROLES,
  CLASSIFICATIONS,
  ROUTE_POLICY_TABLE,
  decide: baselineDecide
} = require('../lib/authorization');
const {
  AUTHORIZATION_REQUIRED_PAYLOAD,
  FORBIDDEN_PAYLOAD,
  KEEPER_AI_ROUTE_POLICY_TABLE,
  KEEPER_AI_WEEKLY_ROUTE_POLICY_TABLE,
  KEEPER_AI_FLEET_ROUTE_POLICY_TABLE,
  KEEPER_AI_TROUBLESHOOTER_ROUTE_POLICY_TABLE,
  COMPOSED_ROUTE_POLICY_TABLE,
  KEEPER_AI_POLICY_ENTRIES,
  isKeeperAiPath,
  decideWithKeeperAiPolicies
} = require('../lib/keeper-ai/authorization-policy');

const OWNER_ROUTES = [
  { method: 'GET', path: '/api/keeper-ai/settings' },
  { method: 'PUT', path: '/api/keeper-ai/settings' },
  { method: 'PUT', path: '/api/keeper-ai/key' },
  { method: 'DELETE', path: '/api/keeper-ai/key' },
  { method: 'GET', path: '/api/keeper-ai/models' },
  { method: 'POST', path: '/api/keeper-ai/models' },
  { method: 'POST', path: '/api/keeper-ai/test' }
];

const KEEPER_WORKFLOW_ROUTES = [
  { method: 'GET', path: '/api/keeper-ai/status' },
  { method: 'POST', path: '/api/keeper-ai/reviews/prepare' },
  { method: 'POST', path: '/api/keeper-ai/reviews/rev-123/turn' },
  { method: 'GET', path: '/api/keeper-ai/reviews/rev-123/evidence/ev-456' },
  { method: 'DELETE', path: '/api/keeper-ai/reviews/rev-123' }
];

const ALL_12_ROUTES = [...OWNER_ROUTES, ...KEEPER_WORKFLOW_ROUTES];

describe('Keeper AI authorization policy composition', () => {
  describe('table and entries composition', () => {
    test('contains all baseline routes and exactly 12 keeper-ai routes', () => {
      expect(COMPOSED_ROUTE_POLICY_TABLE.length).toBeGreaterThan(ROUTE_POLICY_TABLE.length);
      const keeperRoutes = KEEPER_AI_ROUTE_POLICY_TABLE.flatMap(g => g.routes);
      expect(keeperRoutes).toHaveLength(12);
      expect(KEEPER_AI_POLICY_ENTRIES).toHaveLength(12);
    });

    test('classifies owner vs keeper routes correctly in policy groups', () => {
      const ownerGroup = KEEPER_AI_ROUTE_POLICY_TABLE.find(g => g.classification === CLASSIFICATIONS.OWNER);
      const keeperGroup = KEEPER_AI_ROUTE_POLICY_TABLE.find(g => g.classification === CLASSIFICATIONS.KEEPER);
      expect(ownerGroup.routes).toHaveLength(7);
      expect(keeperGroup.routes).toHaveLength(5);
    });

    test('isKeeperAiPath accurately identifies keeper AI paths and misspellings', () => {
      expect(isKeeperAiPath('/api/keeper-ai/status')).toBe(true);
      expect(isKeeperAiPath('/api/keeper-ai/settings')).toBe(true);
      expect(isKeeperAiPath('/api/keeper-ai')).toBe(true);
      expect(isKeeperAiPath('/api/keeper_ai/status')).toBe(true);
      expect(isKeeperAiPath('/api/keeperai/status')).toBe(true);
      expect(isKeeperAiPath('/api/keper-ai/status')).toBe(true);
      expect(isKeeperAiPath('/api/keeper/status')).toBe(true);
      expect(isKeeperAiPath('api/keeper-ai/status')).toBe(true);

      // Baseline routes must not match
      expect(isKeeperAiPath('/api/observations')).toBe(false);
      expect(isKeeperAiPath('/api/config')).toBe(false);
      expect(isKeeperAiPath('/api/backup/export/keeper-continuity')).toBe(false);
      expect(isKeeperAiPath('/api/sensors/history')).toBe(false);
      expect(isKeeperAiPath('/timelapse.mp4')).toBe(false);
    });
  });

  describe('all 12 routes: Owner role access', () => {
    test.each(ALL_12_ROUTES)('owner is allowed on $method $path', ({ method, path }) => {
      const decision = decideWithKeeperAiPolicies({ role: 'owner', method, path });
      expect(decision.allowed).toBe(true);
      expect(decision.role).toBe(ROLES.OWNER);
      expect(decision.reason).toBe('owner');
    });

    test('admin alias normalizes to owner and is allowed', () => {
      const decision = decideWithKeeperAiPolicies({ role: 'admin', method: 'GET', path: '/api/keeper-ai/settings' });
      expect(decision.allowed).toBe(true);
      expect(decision.role).toBe(ROLES.OWNER);
      expect(decision.reason).toBe('owner');
    });

    test('role resolved from user object when role param omitted', () => {
      const decision = decideWithKeeperAiPolicies({
        user: { role: 'owner', disabled: false },
        method: 'GET',
        path: '/api/keeper-ai/settings'
      });
      expect(decision.allowed).toBe(true);
      expect(decision.role).toBe(ROLES.OWNER);
    });
  });

  describe('all 12 routes: Keeper role access', () => {
    test.each(KEEPER_WORKFLOW_ROUTES)('keeper is allowed on workflow route $method $path', ({ method, path }) => {
      const decision = decideWithKeeperAiPolicies({ role: 'keeper', method, path });
      expect(decision.allowed).toBe(true);
      expect(decision.role).toBe(ROLES.KEEPER);
      expect(decision.classification).toBe(CLASSIFICATIONS.KEEPER);
      expect(decision.reason).toBe('keeper');
    });

    test.each(OWNER_ROUTES)('keeper is denied on owner route $method $path', ({ method, path }) => {
      const decision = decideWithKeeperAiPolicies({ role: 'keeper', method, path });
      expect(decision.allowed).toBe(false);
      expect(decision.role).toBe(ROLES.KEEPER);
      expect(decision.classification).toBe(CLASSIFICATIONS.OWNER);
      expect(decision.reason).toBe('insufficient_privilege');
      expect(decision.status).toBe(403);
      expect(decision.payload).toEqual(FORBIDDEN_PAYLOAD);
    });
  });

  describe('all 12 routes: Demo scope and Demo role access', () => {
    test('GET /api/keeper-ai/status allowed with isDemoScope: true', () => {
      const decision = decideWithKeeperAiPolicies({
        isDemoScope: true,
        method: 'GET',
        path: '/api/keeper-ai/status'
      });
      expect(decision.allowed).toBe(true);
      expect(decision.role).toBe(ROLES.DEMO);
      expect(decision.classification).toBe(CLASSIFICATIONS.DEMO);
      expect(decision.reason).toBe('demo_scope');
    });

    test('HEAD /api/keeper-ai/status allowed with isDemoScope: true', () => {
      const decision = decideWithKeeperAiPolicies({
        isDemoScope: true,
        method: 'HEAD',
        path: '/api/keeper-ai/status'
      });
      expect(decision.allowed).toBe(true);
      expect(decision.role).toBe(ROLES.DEMO);
      expect(decision.classification).toBe(CLASSIFICATIONS.DEMO);
      expect(decision.reason).toBe('demo_scope');
    });

    test('GET /api/keeper-ai/status allowed with role: demo (not demo scope)', () => {
      const decision = decideWithKeeperAiPolicies({
        role: 'demo',
        isDemoScope: false,
        method: 'GET',
        path: '/api/keeper-ai/status'
      });
      expect(decision.allowed).toBe(true);
      expect(decision.role).toBe(ROLES.DEMO);
      expect(decision.classification).toBe(CLASSIFICATIONS.DEMO);
      expect(decision.reason).toBe('demo');
    });

    const PROTECTED_11_ROUTES = ALL_12_ROUTES.filter(r => !(r.method === 'GET' && r.path === '/api/keeper-ai/status'));

    test.each(PROTECTED_11_ROUTES)('demo scope denies protected route $method $path', ({ method, path }) => {
      const decision = decideWithKeeperAiPolicies({
        isDemoScope: true,
        method,
        path
      });
      expect(decision.allowed).toBe(false);
      expect(decision.role).toBe(ROLES.DEMO);
      expect(decision.reason).toBe('undeclared_demo_route');
      expect(decision.status).toBe(403);
      expect(decision.payload).toEqual(FORBIDDEN_PAYLOAD);
    });

    test.each(PROTECTED_11_ROUTES)('demo role denies protected route $method $path in real scope', ({ method, path }) => {
      const decision = decideWithKeeperAiPolicies({
        role: 'demo',
        isDemoScope: false,
        method,
        path
      });
      expect(decision.allowed).toBe(false);
      expect(decision.role).toBe(ROLES.DEMO);
      expect(decision.reason).toBe('insufficient_privilege');
      expect(decision.status).toBe(403);
      expect(decision.payload).toEqual(FORBIDDEN_PAYLOAD);
    });
  });

  describe('all 12 routes: Disabled states fail closed', () => {
    test.each(ALL_12_ROUTES)('localAuthEnabled: false denies $method $path even for owner (no dev bypass)', ({ method, path }) => {
      const decision = decideWithKeeperAiPolicies({
        role: 'owner',
        localAuthEnabled: false,
        method,
        path
      });
      expect(decision.allowed).toBe(false);
      expect(decision.reason).toBe('local_auth_disabled');
      expect(decision.status).toBe(403);
      expect(decision.payload).toEqual(FORBIDDEN_PAYLOAD);
    });

    test.each(ALL_12_ROUTES)('disabled: true flag denies $method $path', ({ method, path }) => {
      const decision = decideWithKeeperAiPolicies({
        role: 'owner',
        disabled: true,
        method,
        path
      });
      expect(decision.allowed).toBe(false);
      expect(decision.reason).toBe('user_disabled');
      expect(decision.status).toBe(403);
      expect(decision.payload).toEqual(FORBIDDEN_PAYLOAD);
    });

    test('user.disabled: true denies request', () => {
      const decision = decideWithKeeperAiPolicies({
        user: { role: 'owner', disabled: true },
        method: 'GET',
        path: '/api/keeper-ai/settings'
      });
      expect(decision.allowed).toBe(false);
      expect(decision.reason).toBe('user_disabled');
      expect(decision.status).toBe(403);
    });

    test('user.removed: true denies request', () => {
      const decision = decideWithKeeperAiPolicies({
        user: { role: 'owner', removed: true },
        method: 'GET',
        path: '/api/keeper-ai/settings'
      });
      expect(decision.allowed).toBe(false);
      expect(decision.reason).toBe('user_disabled');
    });

    test('user.revocation_pending: true denies request', () => {
      const decision = decideWithKeeperAiPolicies({
        user: { role: 'keeper', revocation_pending: true },
        method: 'GET',
        path: '/api/keeper-ai/status'
      });
      expect(decision.allowed).toBe(false);
      expect(decision.reason).toBe('user_disabled');
    });

    test('role: disabled normalizes to null and fails closed', () => {
      const decision = decideWithKeeperAiPolicies({
        role: 'disabled',
        method: 'GET',
        path: '/api/keeper-ai/status'
      });
      expect(decision.allowed).toBe(false);
      expect(decision.role).toBeNull();
      expect(decision.reason).toBe('unrecognized_role');
      expect(decision.status).toBe(403);
    });
  });

  describe('all 12 routes: Unknown / corrupt roles', () => {
    const CORRUPT_ROLES = ['superuser', 'root', 'guest', 'viewer', 123, {}, 'invalid_role'];

    test.each(CORRUPT_ROLES)('corrupt role %p is denied on settings', corruptRole => {
      const decision = decideWithKeeperAiPolicies({
        role: corruptRole,
        method: 'GET',
        path: '/api/keeper-ai/settings'
      });
      expect(decision.allowed).toBe(false);
      expect(decision.role).toBeNull();
      expect(decision.reason).toBe('unrecognized_role');
      expect(decision.status).toBe(403);
      expect(decision.payload).toEqual(FORBIDDEN_PAYLOAD);
    });

    test.each(CORRUPT_ROLES)('corrupt role %p is denied on status', corruptRole => {
      const decision = decideWithKeeperAiPolicies({
        role: corruptRole,
        method: 'GET',
        path: '/api/keeper-ai/status'
      });
      expect(decision.allowed).toBe(false);
      expect(decision.role).toBeNull();
      expect(decision.reason).toBe('unrecognized_role');
      expect(decision.status).toBe(403);
      expect(decision.payload).toEqual(FORBIDDEN_PAYLOAD);
    });
  });

  describe('unknown AI paths & misspelled prefixes', () => {
    test('unknown AI path fails closed with unknown_api_route', () => {
      const decision = decideWithKeeperAiPolicies({
        role: 'owner',
        method: 'GET',
        path: '/api/keeper-ai/nonexistent'
      });
      expect(decision.allowed).toBe(false);
      expect(decision.classification).toBe(CLASSIFICATIONS.UNKNOWN);
      expect(decision.reason).toBe('unknown_api_route');
      expect(decision.status).toBe(403);
      expect(decision.payload).toEqual(AUTHORIZATION_REQUIRED_PAYLOAD);
    });

    test('unknown method on valid AI path fails closed', () => {
      const decision = decideWithKeeperAiPolicies({
        role: 'owner',
        method: 'PATCH',
        path: '/api/keeper-ai/settings'
      });
      expect(decision.allowed).toBe(false);
      expect(decision.reason).toBe('unknown_api_route');
      expect(decision.status).toBe(403);
      expect(decision.payload).toEqual(AUTHORIZATION_REQUIRED_PAYLOAD);
    });

    test('misspelled prefix /api/keeper_ai fails closed', () => {
      const decision = decideWithKeeperAiPolicies({
        role: 'owner',
        method: 'GET',
        path: '/api/keeper_ai/status'
      });
      expect(decision.allowed).toBe(false);
      expect(decision.reason).toBe('unknown_api_route');
      expect(decision.status).toBe(403);
    });

    test('misspelled prefix /api/keeperai fails closed', () => {
      const decision = decideWithKeeperAiPolicies({
        role: 'owner',
        method: 'GET',
        path: '/api/keeperai/status'
      });
      expect(decision.allowed).toBe(false);
      expect(decision.reason).toBe('unknown_api_route');
      expect(decision.status).toBe(403);
    });

    test('misspelled prefix /api/keeper fails closed', () => {
      const decision = decideWithKeeperAiPolicies({
        role: 'owner',
        method: 'GET',
        path: '/api/keeper/reviews'
      });
      expect(decision.allowed).toBe(false);
      expect(decision.reason).toBe('unknown_api_route');
      expect(decision.status).toBe(403);
    });

    test('owner does NOT inherit permission for unknown AI paths', () => {
      const decision = decideWithKeeperAiPolicies({
        role: 'owner',
        method: 'POST',
        path: '/api/keeper-ai/arbitrary-unknown-route'
      });
      expect(decision.allowed).toBe(false);
      expect(decision.reason).toBe('unknown_api_route');
    });

    test('localAuthEnabled: false does NOT allow unknown AI paths', () => {
      const decision = decideWithKeeperAiPolicies({
        role: 'owner',
        localAuthEnabled: false,
        method: 'GET',
        path: '/api/keeper-ai/unknown-route'
      });
      expect(decision.allowed).toBe(false);
      expect(decision.reason).toBe('unknown_api_route');
    });
  });

  describe('FULL non-AI delegation to baseline decide()', () => {
    const TEST_CASES = [
      { role: 'owner', method: 'GET', path: '/api/config', localAuthEnabled: true },
      { role: 'keeper', method: 'GET', path: '/api/config', localAuthEnabled: true },
      { role: 'keeper', method: 'GET', path: '/api/observations', localAuthEnabled: true },
      { role: 'owner', method: 'POST', path: '/api/config', localAuthEnabled: true },
      { role: 'keeper', method: 'POST', path: '/api/config', localAuthEnabled: true },
      { role: 'null', method: 'GET', path: '/api/version', localAuthEnabled: true },
      { role: 'demo', method: 'GET', path: '/api/demo/status', localAuthEnabled: true, isDemoScope: true },
      { role: 'demo', method: 'GET', path: '/api/observations', localAuthEnabled: true, isDemoScope: true },
      { role: 'owner', method: 'GET', path: '/api/config', localAuthEnabled: false },
      { role: 'corrupt', method: 'GET', path: '/api/observations', localAuthEnabled: true },
      { role: 'owner', method: 'GET', path: '/api/unknown-non-ai-route', localAuthEnabled: true },
      { role: 'owner', method: 'HEAD', path: '/api/observations', localAuthEnabled: true },
      { role: 'owner', method: 'GET', path: '/login', localAuthEnabled: true },
      { role: 'owner', method: 'GET', path: '/timelapse.mp4', localAuthEnabled: true },
      { role: 'owner', method: 'GET', path: '/api/backup/export/keeper-continuity', localAuthEnabled: true }
    ];

    test.each(TEST_CASES)('delegates identically for %j', opts => {
      const composed = decideWithKeeperAiPolicies(opts);
      const baseline = baselineDecide(opts);
      expect(composed).toEqual(baseline);
    });
  });

  describe('no request body role authority', () => {
    test('body.role is ignored and cannot elevate privileges', () => {
      const decision = decideWithKeeperAiPolicies({
        role: 'keeper',
        body: { role: 'owner' },
        req: { body: { role: 'owner' } },
        method: 'GET',
        path: '/api/keeper-ai/settings'
      });
      expect(decision.allowed).toBe(false);
      expect(decision.reason).toBe('insufficient_privilege');
    });
  });

  describe('default parameters and edge cases', () => {
    test('handles invocation with no arguments', () => {
      const decision = decideWithKeeperAiPolicies();
      expect(decision).toEqual(baselineDecide({}));
    });

    test('handles invocation with empty options object', () => {
      const decision = decideWithKeeperAiPolicies({});
      expect(decision).toEqual(baselineDecide({}));
    });

    test('handles null method and falsy path for keeper AI routes', () => {
      const decision = decideWithKeeperAiPolicies({
        role: 'keeper',
        method: null,
        path: '/api/keeper-ai/status'
      });
      expect(decision.allowed).toBe(true);
      expect(decision.role).toBe(ROLES.KEEPER);
    });

    test('handles null path falling back to root', () => {
      const decision = decideWithKeeperAiPolicies({
        role: 'owner',
        path: null
      });
      expect(decision).toEqual(baselineDecide({ role: 'owner', path: null }));
    });

    test('handles empty string path', () => {
      const decision = decideWithKeeperAiPolicies({
        role: 'owner',
        path: ''
      });
      expect(decision).toEqual(baselineDecide({ role: 'owner', path: '' }));
    });

    test('handles path without leading slash', () => {
      const decision = decideWithKeeperAiPolicies({
        role: 'keeper',
        method: 'GET',
        path: 'api/keeper-ai/status'
      });
      expect(decision.allowed).toBe(true);
      expect(decision.role).toBe(ROLES.KEEPER);
    });
  });

  describe('KA-03 weekly enrichment and saved review routes', () => {
    const weeklyKeeperRoutes = [
      { method: 'GET', path: '/api/keeper-ai/weekly/summary' },
      { method: 'GET', path: '/api/keeper-ai/weekly/scope' },
      { method: 'GET', path: '/api/keeper-ai/weekly/enrichments/weekly-enclosure-2026-12-05-1796475600000' },
      { method: 'GET', path: '/api/keeper-ai/weekly/enrichments/weekly-enclosure-2026-12-05-1796475600000/evidence/ev_1' },
      { method: 'POST', path: '/api/keeper-ai/weekly/retry' },
      { method: 'POST', path: '/api/keeper-ai/reviews/rev-1/save' },
      { method: 'GET', path: '/api/keeper-ai/saved-reviews' },
      { method: 'GET', path: '/api/keeper-ai/saved-reviews/ai-review-1' },
      { method: 'GET', path: '/api/keeper-ai/saved-reviews/ai-review-1/evidence/ev_1' }
    ];

    test('exports KA-03 weekly route table with Owner-only policy update and Keeper workflow routes', () => {
      expect(KEEPER_AI_WEEKLY_ROUTE_POLICY_TABLE.flatMap(g => g.routes)).toHaveLength(10);
      expect(decideWithKeeperAiPolicies({ role: 'owner', method: 'PUT', path: '/api/keeper-ai/weekly/scope' }).allowed).toBe(true);
      expect(decideWithKeeperAiPolicies({ role: 'keeper', method: 'PUT', path: '/api/keeper-ai/weekly/scope' }).allowed).toBe(false);
      expect(decideWithKeeperAiPolicies({ role: 'demo', isDemoScope: true, method: 'PUT', path: '/api/keeper-ai/weekly/scope' }).allowed).toBe(false);
      expect(decideWithKeeperAiPolicies({ role: 'owner', localAuthEnabled: false, method: 'PUT', path: '/api/keeper-ai/weekly/scope' }).allowed).toBe(false);
    });

    test.each(weeklyKeeperRoutes)('allows Owner and Keeper, denies Demo and localAuthDisabled on $method $path', ({ method, path }) => {
      expect(decideWithKeeperAiPolicies({ role: 'owner', method, path }).allowed).toBe(true);
      expect(decideWithKeeperAiPolicies({ role: 'keeper', method, path }).allowed).toBe(true);
      expect(decideWithKeeperAiPolicies({ role: 'demo', isDemoScope: true, method, path }).allowed).toBe(false);
      expect(decideWithKeeperAiPolicies({ role: 'owner', localAuthEnabled: false, method, path }).allowed).toBe(false);
    });

    test('denies early deletion routes on saved reviews and weekly enrichments', () => {
      expect(decideWithKeeperAiPolicies({ role: 'owner', method: 'DELETE', path: '/api/keeper-ai/saved-reviews/ai-review-1' }).allowed).toBe(false);
      expect(decideWithKeeperAiPolicies({ role: 'owner', method: 'DELETE', path: '/api/keeper-ai/weekly/enrichments/rev-1' }).allowed).toBe(false);
    });
  });

  describe('fleet briefing authorization', () => {
    const paths = ['prepare', 'generate', 'evidence', 'close']
      .map(action => `/api/keeper-ai/fleet-briefing/${action}`);

    test('declares precisely four keeper POST routes', () => {
      expect(KEEPER_AI_FLEET_ROUTE_POLICY_TABLE).toEqual([expect.objectContaining({
        classification: CLASSIFICATIONS.KEEPER,
        routes: paths.map(path => `POST ${path}`)
      })]);
    });

    test.each(paths)('enforces real-workspace authority for %s', path => {
      for (const role of ['owner', 'keeper']) {
        expect(decideWithKeeperAiPolicies({ role, method: 'POST', path, localAuthEnabled: true }).allowed).toBe(true);
      }
      for (const overrides of [
        { role: 'owner', localAuthEnabled: false },
        { role: 'owner', isDemoScope: true },
        { role: 'demo' },
        { role: 'owner', disabled: true },
        { role: 'unknown' }
      ]) {
        expect(decideWithKeeperAiPolicies({ method: 'POST', path, ...overrides }))
          .toEqual(expect.objectContaining({ allowed: false, status: 403 }));
      }
      expect(decideWithKeeperAiPolicies({ role: 'owner', method: 'POST', path, localAuthEnabled: false }).reason)
        .toBe('local_auth_disabled');
      expect(decideWithKeeperAiPolicies({ role: 'owner', method: 'GET', path }))
        .toEqual(expect.objectContaining({ allowed: false, status: 403 }));
    });

    test('unknown fleet path fails closed', () => {
      expect(decideWithKeeperAiPolicies({ role: 'owner', method: 'POST', path: '/api/keeper-ai/fleet-briefing/unknown' }))
        .toEqual(expect.objectContaining({ allowed: false, status: 403 }));
    });
  });

  describe('grounded troubleshooter authorization (KA-05)', () => {
    const inspectPath = '/api/keeper-ai/troubleshooter/inspect';
    const aiPaths = ['prepare', 'explain', 'evidence', 'close']
      .map(action => `/api/keeper-ai/troubleshooter/${action}`);

    test('declares precisely five keeper POST routes', () => {
      expect(KEEPER_AI_TROUBLESHOOTER_ROUTE_POLICY_TABLE).toEqual([expect.objectContaining({
        classification: CLASSIFICATIONS.KEEPER,
        routes: [inspectPath, ...aiPaths].map(p => `POST ${p}`)
      })]);
    });

    test('inspect allows Owner, Keeper, Demo synthetic fixture, and read-only localAuthDisabled', () => {
      for (const role of ['owner', 'keeper']) {
        expect(decideWithKeeperAiPolicies({ role, method: 'POST', path: inspectPath, localAuthEnabled: true }).allowed).toBe(true);
      }
      expect(decideWithKeeperAiPolicies({ role: 'demo', isDemoScope: true, method: 'POST', path: inspectPath }).allowed).toBe(true);
      expect(decideWithKeeperAiPolicies({ role: 'owner', localAuthEnabled: false, method: 'POST', path: inspectPath }).allowed).toBe(true);
      expect(decideWithKeeperAiPolicies({ role: 'owner', disabled: true, method: 'POST', path: inspectPath, localAuthEnabled: true }).allowed).toBe(false);
      expect(decideWithKeeperAiPolicies({ role: 'owner', method: 'GET', path: inspectPath }).allowed).toBe(false);
    });

    test.each(aiPaths)('enforces real-workspace authority for %s', path => {
      for (const role of ['owner', 'keeper']) {
        expect(decideWithKeeperAiPolicies({ role, method: 'POST', path, localAuthEnabled: true }).allowed).toBe(true);
      }
      for (const overrides of [
        { role: 'owner', localAuthEnabled: false },
        { role: 'owner', isDemoScope: true },
        { role: 'demo' },
        { role: 'owner', disabled: true },
        { role: 'unknown' }
      ]) {
        expect(decideWithKeeperAiPolicies({ method: 'POST', path, ...overrides }))
          .toEqual(expect.objectContaining({ allowed: false, status: 403 }));
      }
      expect(decideWithKeeperAiPolicies({ role: 'owner', method: 'GET', path }))
        .toEqual(expect.objectContaining({ allowed: false, status: 403 }));
    });

    test('unknown troubleshooter path fails closed', () => {
      expect(decideWithKeeperAiPolicies({ role: 'owner', method: 'POST', path: '/api/keeper-ai/troubleshooter/unknown' }))
        .toEqual(expect.objectContaining({ allowed: false, status: 403 }));
    });
  });
});
