'use strict';

const {
  ROLES,
  CLASSIFICATIONS,
  normalizeRole,
  isActiveOwner,
  isActiveKeeper,
  humanAuthEligible,
  decide,
  compileRoutePattern,
  buildPolicyEntries,
  classifyRoute,
  buildDemoAllowedEntries,
  isDemoAllowed,
  isOwnerCapability,
  isKeeperCapability,
  isDemoCapability,
  isApiPath
} = require('../lib/authorization');

describe('role normalization', () => {
  test('normalizes owner aliases', () => {
    expect(normalizeRole('owner')).toBe(ROLES.OWNER);
    expect(normalizeRole('admin')).toBe(ROLES.OWNER);
    expect(normalizeRole('ADMIN')).toBe(ROLES.OWNER);
  });

  test('normalizes keeper aliases', () => {
    expect(normalizeRole('keeper')).toBe(ROLES.KEEPER);
    expect(normalizeRole('KEEPER')).toBe(ROLES.KEEPER);
  });

  test('normalizes demo', () => {
    expect(normalizeRole('demo')).toBe(ROLES.DEMO);
    expect(normalizeRole('DEMO')).toBe(ROLES.DEMO);
  });

  test('null, undefined, empty, and whitespace-only roles normalize to Owner (legacy default)', () => {
    expect(normalizeRole(null)).toBe(ROLES.OWNER);
    expect(normalizeRole(undefined)).toBe(ROLES.OWNER);
    expect(normalizeRole('')).toBe(ROLES.OWNER);
    expect(normalizeRole('   ')).toBe(ROLES.OWNER);
  });

  test('unknown or corrupt roles normalize to null', () => {
    expect(normalizeRole('superuser')).toBeNull();
    expect(normalizeRole('root')).toBeNull();
    expect(normalizeRole('administrator')).toBeNull();
    expect(normalizeRole('user')).toBeNull();
    expect(normalizeRole({})).toBeNull();
    expect(normalizeRole(42)).toBeNull();
  });
});

describe('user active and eligibility helpers', () => {
  test('isActiveOwner validates active owner state and flags', () => {
    expect(isActiveOwner({ role: 'owner' })).toBe(true);
    expect(isActiveOwner({ role: 'admin' })).toBe(true);
    expect(isActiveOwner({ role: 'keeper' })).toBe(false);
    expect(isActiveOwner(null)).toBe(false);
    expect(isActiveOwner(undefined)).toBe(false);
    expect(isActiveOwner({ role: 'owner', disabled: true })).toBe(false);
    expect(isActiveOwner({ role: 'owner', removed: true })).toBe(false);
    expect(isActiveOwner({ role: 'owner', revocation_pending: true })).toBe(false);
  });

  test('isActiveKeeper validates active keeper state and flags', () => {
    expect(isActiveKeeper({ role: 'keeper' })).toBe(true);
    expect(isActiveKeeper({ role: 'owner' })).toBe(false);
    expect(isActiveKeeper(null)).toBe(false);
    expect(isActiveKeeper(undefined)).toBe(false);
    expect(isActiveKeeper({ role: 'keeper', disabled: true })).toBe(false);
    expect(isActiveKeeper({ role: 'keeper', removed: true })).toBe(false);
    expect(isActiveKeeper({ role: 'keeper', revocation_pending: true })).toBe(false);
  });

  test('humanAuthEligible validates human eligibility and flags', () => {
    expect(humanAuthEligible({ role: 'keeper' })).toBe(true);
    expect(humanAuthEligible(null)).toBe(false);
    expect(humanAuthEligible(undefined)).toBe(false);
    expect(humanAuthEligible({ role: 'owner', disabled: true })).toBe(false);
    expect(humanAuthEligible({ role: 'owner', removed: true })).toBe(false);
    expect(humanAuthEligible({ role: 'owner', revocation_pending: true })).toBe(false);
  });
});

describe('route pattern compilation', () => {
  test('matches literal segments, case, and trailing slash', () => {
    const matcher = compileRoutePattern('/api/config');
    expect(matcher.test('/api/config')).toBe(true);
    expect(matcher.test('/API/CONFIG')).toBe(true);
    expect(matcher.test('/api/config/')).toBe(true);
    expect(matcher.test('/api/config/extra')).toBe(false);
    expect(matcher.test('/api/configs')).toBe(false);
  });

  test('matches :param segments', () => {
    const matcher = compileRoutePattern('/api/diagnostic/:id');
    expect(matcher.test('/api/diagnostic/abc-123')).toBe(true);
    expect(matcher.test('/api/diagnostic/abc-123/extra')).toBe(false);
  });

  test('matches wildcard segments', () => {
    const matcher = compileRoutePattern('/api/images/timelapse/*');
    expect(matcher.test('/api/images/timelapse/demo/frame.jpg')).toBe(true);
    expect(matcher.test('/api/images/timelapse/')).toBe(true);
  });

  test('escapes regex-special literal characters', () => {
    const matcher = compileRoutePattern('/timelapse.mp4');
    expect(matcher.test('/timelapse.mp4')).toBe(true);
    expect(matcher.test('/timelapseXmp4')).toBe(false);
  });
});

describe('policy entry building', () => {
  test('flattens groups and skips malformed routes', () => {
    const entries = buildPolicyEntries([
      { id: 'a', classification: CLASSIFICATIONS.OWNER, routes: ['GET /api/one', 'bad-route'] },
      { id: 'b', classification: CLASSIFICATIONS.KEEPER, routes: ['POST /api/two'] },
      { id: 'c', classification: CLASSIFICATIONS.PUBLIC }
    ]);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({ id: 'a', classification: CLASSIFICATIONS.OWNER, method: 'GET', routePath: '/api/one' });
    expect(entries[1]).toMatchObject({ id: 'b', classification: CLASSIFICATIONS.KEEPER, method: 'POST', routePath: '/api/two' });
  });

  test('handles missing route groups and Arcadia policy arrays safely', () => {
    expect(buildPolicyEntries()).toEqual([]);
    expect(buildDemoAllowedEntries({})).toEqual([]);
    expect(isDemoAllowed([], 'GET', '/api/demo/status')).toBe(false);
  });
});

describe('route classification', () => {
  test('classifies public routes', () => {
    expect(classifyRouteFor('GET', '/api/version')).toBe(CLASSIFICATIONS.PUBLIC);
    expect(classifyRouteFor('POST', '/api/auth/login')).toBe(CLASSIFICATIONS.PUBLIC);
    expect(classifyRouteFor('GET', '/api/auth-v2/passkey/capability')).toBe(CLASSIFICATIONS.PUBLIC);
  });

  test('classifies demo routes', () => {
    expect(classifyRouteFor('GET', '/api/demo/status')).toBe(CLASSIFICATIONS.DEMO);
    expect(classifyRouteFor('POST', '/api/demo/provision')).toBe(CLASSIFICATIONS.DEMO);
  });

  test('classifies keeper routes', () => {
    expect(classifyRouteFor('GET', '/api/terrariums')).toBe(CLASSIFICATIONS.KEEPER);
    expect(classifyRouteFor('POST', '/api/upload')).toBe(CLASSIFICATIONS.KEEPER);
    expect(classifyRouteFor('GET', '/api/observations')).toBe(CLASSIFICATIONS.KEEPER);
    expect(classifyRouteFor('GET', '/api/environment-events')).toBe(CLASSIFICATIONS.KEEPER);
  });

  test('environment timing is a scoped read, not a new mutation or wildcard capability', () => {
    for (const role of ['owner', 'keeper']) {
      expect(decide({ role, method: 'GET', path: '/api/environment-events' }).allowed).toBe(true);
      expect(decide({ role, method: 'HEAD', path: '/api/environment-events' }).allowed).toBe(true);
      expect(decide({ role, method: 'GET', path: '/api/environment-events', isDemoScope: true }).allowed).toBe(true);
      expect(decide({ role, method: 'POST', path: '/api/environment-events' }).allowed).toBe(false);
      expect(decide({ role, method: 'GET', path: '/api/environment-events/private' }).allowed).toBe(false);
    }
    expect(decide({ role: 'invalid', path: '/api/environment-events' }).allowed).toBe(false);
  });

  test('classifies owner routes', () => {
    expect(classifyRouteFor('GET', '/api/config')).toBe(CLASSIFICATIONS.OWNER);
    expect(classifyRouteFor('POST', '/api/backup/restore/apply')).toBe(CLASSIFICATIONS.OWNER);
    expect(classifyRouteFor('GET', '/api/archive')).toBe(CLASSIFICATIONS.OWNER);
    expect(classifyRouteFor('GET', '/api/archive/download')).toBe(CLASSIFICATIONS.OWNER);
    expect(classifyRouteFor('POST', '/api/oracle/providers/openai/key')).toBe(CLASSIFICATIONS.UNKNOWN);
    for (const [method, route] of [
      ['POST', '/api/identity-shadow'], ['POST', '/api/feedback'],
      ['GET', '/api/report'], ['POST', '/api/catch-up'], ['GET', '/api/vision/events'],
      ['POST', '/api/care-sheet/generate'], ['POST', '/api/safety/acceptance']
    ]) expect(classifyRouteFor(method, route)).toBe(CLASSIFICATIONS.UNKNOWN);
    expect(classifyRouteFor('GET', '/api/sensors/scan')).toBe(CLASSIFICATIONS.OWNER);
    expect(classifyRouteFor('DELETE', '/api/terrariums/primary')).toBe(CLASSIFICATIONS.OWNER);
  });

  test('classifies terrarium create and update as keeper workflows', () => {
    expect(classifyRouteFor('POST', '/api/terrariums')).toBe(CLASSIFICATIONS.KEEPER);
    expect(classifyRouteFor('PATCH', '/api/terrariums/primary')).toBe(CLASSIFICATIONS.KEEPER);
  });

  test('classifies camera live as keeper and camera config and test as owner', () => {
    expect(classifyRouteFor('GET', '/api/cameras/x/live')).toBe(CLASSIFICATIONS.KEEPER);
    expect(classifyRouteFor('GET', '/api/cameras/x/config')).toBe(CLASSIFICATIONS.OWNER);
    expect(classifyRouteFor('PUT', '/api/cameras/x/config')).toBe(CLASSIFICATIONS.OWNER);
    expect(classifyRouteFor('DELETE', '/api/cameras/x/config')).toBe(CLASSIFICATIONS.OWNER);
    expect(classifyRouteFor('POST', '/api/cameras/x/test')).toBe(CLASSIFICATIONS.OWNER);
  });

  test('classifies live monitor mode routes (GET is keeper, PUT is owner)', () => {
    expect(classifyRouteFor('GET', '/api/live-monitor-mode')).toBe(CLASSIFICATIONS.KEEPER);
    expect(classifyRouteFor('PUT', '/api/live-monitor-mode')).toBe(CLASSIFICATIONS.OWNER);
  });

  test('classifies experimental feature visibility routes (GET is keeper, PUT is owner)', () => {
    expect(classifyRouteFor('GET', '/api/experimental-features')).toBe(CLASSIFICATIONS.KEEPER);
    expect(classifyRouteFor('PUT', '/api/experimental-features')).toBe(CLASSIFICATIONS.OWNER);
  });

  test('classifies dynamic restore job routes as owner', () => {
    expect(classifyRouteFor('POST', '/api/backup/restore/jobs')).toBe(CLASSIFICATIONS.OWNER);
    expect(classifyRouteFor('POST', '/api/backup/restore/jobs/job-123/preview')).toBe(CLASSIFICATIONS.OWNER);
    expect(classifyRouteFor('POST', '/api/backup/restore/jobs/job-123/apply')).toBe(CLASSIFICATIONS.OWNER);
    expect(classifyRouteFor('POST', '/api/backup/restore/jobs/job-123/abort')).toBe(CLASSIFICATIONS.OWNER);
    expect(classifyRouteFor('GET', '/api/backup/restore/jobs/job-123')).toBe(CLASSIFICATIONS.OWNER);
  });

  test('returns unknown for unregistered routes', () => {
    expect(classifyRouteFor('GET', '/api/unknown')).toBe(CLASSIFICATIONS.UNKNOWN);
    expect(classifyRouteFor('DELETE', '/api/config')).toBe(CLASSIFICATIONS.UNKNOWN);
  });

  function classifyRouteFor(method, path) {
    const { ROUTE_POLICY_TABLE } = require('../lib/authorization');
    const entries = buildPolicyEntries(ROUTE_POLICY_TABLE);
    return classifyRoute(entries, method, path);
  }
});

describe('authorization decisions', () => {
  test('allows everything when local auth is disabled', () => {
    const result = decide({ role: null, method: 'GET', path: '/api/config', localAuthEnabled: false });
    expect(result.allowed).toBe(true);
    expect(result.reason).toBe('local_auth_disabled');
  });

  test('allows public surfaces for any role or no role', () => {
    expect(decide({ role: null, method: 'GET', path: '/api/version' }).allowed).toBe(true);
    expect(decide({ role: 'keeper', method: 'POST', path: '/api/auth/login' }).allowed).toBe(true);
  });

  test('owner can reach owner, keeper, and demo surfaces', () => {
    expect(decide({ role: 'owner', method: 'POST', path: '/api/config' }).allowed).toBe(true);
    expect(decide({ role: 'owner', method: 'POST', path: '/api/onboarding-checklist/dismiss' }).allowed).toBe(true);
    expect(decide({ role: 'admin', method: 'POST', path: '/api/upload' }).allowed).toBe(true);
    expect(decide({ role: 'owner', method: 'GET', path: '/api/demo/status' }).allowed).toBe(true);
  });

  test('keeper can reach keeper and demo surfaces but not owner surfaces', () => {
    expect(decide({ role: 'keeper', method: 'GET', path: '/api/observations' }).allowed).toBe(true);
    expect(decide({ role: 'keeper', method: 'GET', path: '/api/demo/status' }).allowed).toBe(true);

    const denied = decide({ role: 'keeper', method: 'POST', path: '/api/config' });
    expect(denied.allowed).toBe(false);
    expect(denied.reason).toBe('insufficient_privilege');
    expect(denied.status).toBe(403);
    expect(decide({ role: 'keeper', method: 'POST', path: '/api/onboarding-checklist/dismiss' }).allowed).toBe(false);

    expect(decide({ role: 'keeper', method: 'POST', path: '/api/backup/restore/apply' }).allowed).toBe(false);
    expect(decide({ role: 'keeper', method: 'GET', path: '/api/sensors/scan' }).allowed).toBe(false);
    expect(decide({ role: 'keeper', method: 'POST', path: '/api/terrariums' }).allowed).toBe(true);
    expect(decide({ role: 'keeper', method: 'PATCH', path: '/api/terrariums/primary' }).allowed).toBe(true);
    expect(decide({ role: 'keeper', method: 'DELETE', path: '/api/terrariums/primary' }).allowed).toBe(false);
    expect(decide({ role: 'keeper', method: 'GET', path: '/api/cameras/x/live' }).allowed).toBe(true);
    expect(decide({ role: 'keeper', method: 'GET', path: '/api/cameras/x/config' }).allowed).toBe(false);
    expect(decide({ role: 'keeper', method: 'PUT', path: '/api/cameras/x/config' }).allowed).toBe(false);
    expect(decide({ role: 'keeper', method: 'DELETE', path: '/api/cameras/x/config' }).allowed).toBe(false);
    expect(decide({ role: 'keeper', method: 'POST', path: '/api/cameras/x/test' }).allowed).toBe(false);
    expect(decide({ role: 'owner', method: 'PUT', path: '/api/cameras/x/config' }).allowed).toBe(true);
    expect(decide({ role: 'keeper', method: 'GET', path: '/api/live-monitor-mode' }).allowed).toBe(true);
    expect(decide({ role: 'keeper', method: 'PUT', path: '/api/live-monitor-mode' }).allowed).toBe(false);
    expect(decide({ role: 'owner', method: 'PUT', path: '/api/live-monitor-mode' }).allowed).toBe(true);
    expect(decide({ role: 'keeper', method: 'GET', path: '/api/experimental-features' }).allowed).toBe(true);
    expect(decide({ role: 'keeper', method: 'PUT', path: '/api/experimental-features' }).allowed).toBe(false);
    expect(decide({ role: 'owner', method: 'PUT', path: '/api/experimental-features' }).allowed).toBe(true);
  });

  test('unknown or corrupt role fails closed on all non-public routes', () => {
    for (const badRole of ['superuser', 'root', 42, {}]) {
      expect(decide({ role: badRole, method: 'GET', path: '/api/observations' }).allowed).toBe(false);
      expect(decide({ role: badRole, method: 'POST', path: '/api/config' }).allowed).toBe(false);
    }
  });

  test('missing role (legacy local auth default) is treated as Owner', () => {
    const result = decide({ role: null, method: 'GET', path: '/api/observations' });
    expect(result.allowed).toBe(true);
    expect(result.role).toBe(ROLES.OWNER);
    expect(result.reason).toBe('owner');
  });

  test('demo scope allows Arcadia-declared routes', () => {
    expect(decide({ role: 'demo', method: 'GET', path: '/api/demo/status', isDemoScope: true }).allowed).toBe(true);
    expect(decide({ role: 'demo', method: 'POST', path: '/api/demo/provision', isDemoScope: true }).allowed).toBe(true);
    expect(decide({ role: 'demo', method: 'GET', path: '/api/observations', isDemoScope: true }).allowed).toBe(true);
    expect(decide({ role: 'owner', method: 'POST', path: '/api/upload', isDemoScope: true }).allowed).toBe(true);
    expect(decide({ role: 'keeper', method: 'GET', path: '/api/observations', isDemoScope: true }).allowed).toBe(true);
    // session_sandbox config is declared in Arcadia and allowed in demo scope.
    expect(decide({ role: 'owner', method: 'GET', path: '/api/config', isDemoScope: true }).allowed).toBe(true);
  });

  test('demo scope denies undeclared routes before real side effects', () => {
    // Vision routes are registered but not declared by the Arcadia contract, so they are
    // undeclared in demo scope and must fail closed.
    const denied = decide({ role: 'owner', method: 'GET', path: '/api/archive', isDemoScope: true });
    expect(denied.allowed).toBe(false);
    expect(denied.reason).toBe('undeclared_demo_route');
    expect(denied.status).toBe(403);
    expect(decide({ role: 'owner', method: 'GET', path: '/api/experimental-features', isDemoScope: true })).toMatchObject({
      allowed: false,
      reason: 'undeclared_demo_route',
      status: 403
    });
    expect(decide({ role: 'owner', method: 'PUT', path: '/api/experimental-features', isDemoScope: true })).toMatchObject({
      allowed: false,
      reason: 'undeclared_demo_route',
      status: 403
    });
  });

  test('a persisted demo role can reach only declared Demo lifecycle routes outside a scoped workspace', () => {
    expect(decide({ role: 'demo', method: 'GET', path: '/api/demo/status' })).toMatchObject({
      allowed: true,
      role: ROLES.DEMO,
      reason: 'demo'
    });
    expect(decide({ role: 'demo', method: 'GET', path: '/api/observations' })).toMatchObject({
      allowed: false,
      reason: 'insufficient_privilege'
    });
  });

  test('demo scope uses the effective Demo role even when the legacy role is corrupt', () => {
    expect(decide({ role: 'stale-legacy-role', method: 'GET', path: '/api/observations', isDemoScope: true })).toMatchObject({
      allowed: true,
      role: ROLES.DEMO,
      reason: 'demo_scope'
    });
  });

  test('unknown API routes fail closed', () => {
    const result = decide({ role: 'owner', method: 'GET', path: '/api/unknown' });
    expect(result.allowed).toBe(false);
    expect(result.reason).toBe('unknown_api_route');
    expect(result.status).toBe(403);
  });

  test('unknown non-API routes pass through', () => {
    const result = decide({ role: null, method: 'GET', path: '/some-static-file' });
    expect(result.allowed).toBe(true);
    expect(result.reason).toBe('unknown_non_api_route');
  });

  test('uses default method and path values for a direct policy decision', () => {
    expect(decide({ role: 'owner' })).toMatchObject({
      allowed: true,
      classification: CLASSIFICATIONS.UNKNOWN,
      reason: 'unknown_non_api_route'
    });
  });

  test('normalizes a path supplied without a leading slash', () => {
    expect(decide({ role: 'keeper', method: 'GET', path: 'api/observations' })).toMatchObject({
      allowed: true,
      classification: CLASSIFICATIONS.KEEPER
    });
  });

  test(' HEAD requests match GET policy entries', () => {
    expect(decide({ role: 'keeper', method: 'HEAD', path: '/api/observations' }).allowed).toBe(true);
    expect(decide({ role: 'owner', method: 'HEAD', path: '/api/config' }).allowed).toBe(true);
  });

  test('capability predicates report classification buckets', () => {
    expect(isOwnerCapability(CLASSIFICATIONS.OWNER)).toBe(true);
    expect(isOwnerCapability(CLASSIFICATIONS.KEEPER)).toBe(false);
    expect(isKeeperCapability(CLASSIFICATIONS.KEEPER)).toBe(true);
    expect(isKeeperCapability(CLASSIFICATIONS.DEMO)).toBe(true);
    expect(isDemoCapability(CLASSIFICATIONS.DEMO)).toBe(true);
  });

  test('isApiPath identifies /api routes', () => {
    expect(isApiPath('/api/config')).toBe(true);
    expect(isApiPath('/api/')).toBe(true);
    expect(isApiPath('/API/CONFIG')).toBe(true);
    expect(isApiPath('/login')).toBe(false);
    expect(isApiPath('')).toBe(false);
  });
});
