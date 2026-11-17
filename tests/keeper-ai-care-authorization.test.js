'use strict';

const {
  ROLES,
  CLASSIFICATIONS
} = require('../lib/authorization');
const {
  AUTHORIZATION_REQUIRED_PAYLOAD,
  FORBIDDEN_PAYLOAD,
  KEEPER_AI_CARE_ROUTE_POLICY_TABLE,
  decideWithKeeperAiPolicies,
  isKeeperAiPath
} = require('../lib/keeper-ai/authorization-policy');

describe('Keeper AI Care Authorization Policy', () => {
  const CARE_ROUTES = [
    { method: 'POST', path: '/api/keeper-ai/care/draft', classification: CLASSIFICATIONS.KEEPER },
    { method: 'POST', path: '/api/keeper-ai/care/compare', classification: CLASSIFICATIONS.KEEPER },
    { method: 'POST', path: '/api/keeper-ai/care/test', classification: CLASSIFICATIONS.OWNER }
  ];

  describe('Table definition', () => {
    test('defines owner and keeper care routes with proper classifications', () => {
      const ownerGroup = KEEPER_AI_CARE_ROUTE_POLICY_TABLE.find(g => g.classification === CLASSIFICATIONS.OWNER);
      const keeperGroup = KEEPER_AI_CARE_ROUTE_POLICY_TABLE.find(g => g.classification === CLASSIFICATIONS.KEEPER);

      expect(ownerGroup).toBeDefined();
      expect(ownerGroup.routes).toEqual(['POST /api/keeper-ai/care/test']);

      expect(keeperGroup).toBeDefined();
      expect(keeperGroup.routes).toEqual([
        'POST /api/keeper-ai/care/draft',
        'POST /api/keeper-ai/care/compare'
      ]);
    });

    test('isKeeperAiPath recognizes care paths', () => {
      expect(isKeeperAiPath('/api/keeper-ai/care/draft')).toBe(true);
      expect(isKeeperAiPath('/api/keeper-ai/care/compare')).toBe(true);
      expect(isKeeperAiPath('/api/keeper-ai/care/test')).toBe(true);
    });
  });

  describe('Owner role authorization', () => {
    test.each(CARE_ROUTES)('Owner is allowed on %s %s', ({ method, path, classification }) => {
      const decision = decideWithKeeperAiPolicies({
        role: ROLES.OWNER,
        user: { id: 'u_owner', role: ROLES.OWNER },
        method,
        path
      });

      expect(decision.allowed).toBe(true);
      expect(decision.role).toBe(ROLES.OWNER);
      expect(decision.classification).toBe(classification);
      expect(decision.reason).toBe('owner');
    });
  });

  describe('Keeper role authorization', () => {
    test('Keeper is allowed on POST /api/keeper-ai/care/draft', () => {
      const decision = decideWithKeeperAiPolicies({
        role: ROLES.KEEPER,
        user: { id: 'u_keeper', role: ROLES.KEEPER },
        method: 'POST',
        path: '/api/keeper-ai/care/draft'
      });

      expect(decision.allowed).toBe(true);
      expect(decision.role).toBe(ROLES.KEEPER);
      expect(decision.classification).toBe(CLASSIFICATIONS.KEEPER);
      expect(decision.reason).toBe('keeper');
    });

    test('Keeper is allowed on POST /api/keeper-ai/care/compare', () => {
      const decision = decideWithKeeperAiPolicies({
        role: ROLES.KEEPER,
        user: { id: 'u_keeper', role: ROLES.KEEPER },
        method: 'POST',
        path: '/api/keeper-ai/care/compare'
      });

      expect(decision.allowed).toBe(true);
      expect(decision.role).toBe(ROLES.KEEPER);
      expect(decision.classification).toBe(CLASSIFICATIONS.KEEPER);
      expect(decision.reason).toBe('keeper');
    });

    test('Keeper is forbidden on POST /api/keeper-ai/care/test (Owner only)', () => {
      const decision = decideWithKeeperAiPolicies({
        role: ROLES.KEEPER,
        user: { id: 'u_keeper', role: ROLES.KEEPER },
        method: 'POST',
        path: '/api/keeper-ai/care/test'
      });

      expect(decision.allowed).toBe(false);
      expect(decision.role).toBe(ROLES.KEEPER);
      expect(decision.status).toBe(403);
      expect(decision.reason).toBe('insufficient_privilege');
      expect(decision.payload).toEqual(FORBIDDEN_PAYLOAD);
    });
  });

  describe('Viewer and unauthorized roles', () => {
    test.each(CARE_ROUTES)('Viewer role is forbidden on $method $path', ({ method, path }) => {
      const decision = decideWithKeeperAiPolicies({
        role: 'viewer',
        user: { id: 'u_viewer', role: 'viewer' },
        method,
        path
      });

      expect(decision.allowed).toBe(false);
      expect(decision.status).toBe(403);
      expect(decision.reason).toBe('unrecognized_role');
      expect(decision.payload).toEqual(FORBIDDEN_PAYLOAD);
    });

    test.each(CARE_ROUTES)('Guest role is denied on $method $path', ({ method, path }) => {
      const decision = decideWithKeeperAiPolicies({
        role: 'guest',
        user: { id: 'u_guest', role: 'guest' },
        method,
        path
      });

      expect(decision.allowed).toBe(false);
      expect(decision.status).toBe(403);
      expect(decision.reason).toBe('unrecognized_role');
      expect(decision.payload).toEqual(FORBIDDEN_PAYLOAD);
    });
  });

  describe('Demo scope handling', () => {
    test.each(CARE_ROUTES)('Demo scope denies %s %s', ({ method, path }) => {
      const decision = decideWithKeeperAiPolicies({
        role: ROLES.OWNER,
        user: { id: 'u_owner', role: ROLES.OWNER },
        method,
        path,
        isDemoScope: true
      });

      expect(decision.allowed).toBe(false);
      expect(decision.status).toBe(403);
      expect(decision.reason).toBe('undeclared_demo_route');
      expect(decision.payload).toEqual(FORBIDDEN_PAYLOAD);
    });

    test.each(CARE_ROUTES)('Demo role denies %s %s even without isDemoScope flag', ({ method, path }) => {
      const decision = decideWithKeeperAiPolicies({
        role: ROLES.DEMO,
        user: { id: 'u_demo', role: ROLES.DEMO },
        method,
        path,
        isDemoScope: false
      });

      expect(decision.allowed).toBe(false);
      expect(decision.status).toBe(403);
      expect(decision.reason).toBe('insufficient_privilege');
      expect(decision.payload).toEqual(FORBIDDEN_PAYLOAD);
    });
  });

  describe('Local auth disabled and user disabled states', () => {
    test.each(CARE_ROUTES)('localAuthEnabled false denies %s %s', ({ method, path }) => {
      const decision = decideWithKeeperAiPolicies({
        role: ROLES.OWNER,
        user: { id: 'u_owner', role: ROLES.OWNER },
        method,
        path,
        localAuthEnabled: false
      });

      expect(decision.allowed).toBe(false);
      expect(decision.status).toBe(403);
      expect(decision.reason).toBe('local_auth_disabled');
      expect(decision.payload).toEqual(FORBIDDEN_PAYLOAD);
    });

    test.each(CARE_ROUTES)('disabled user denies %s %s', ({ method, path }) => {
      const decision = decideWithKeeperAiPolicies({
        role: ROLES.OWNER,
        user: { id: 'u_owner', role: ROLES.OWNER, disabled: true },
        method,
        path,
        disabled: true
      });

      expect(decision.allowed).toBe(false);
      expect(decision.status).toBe(403);
      expect(decision.reason).toBe('user_disabled');
      expect(decision.payload).toEqual(FORBIDDEN_PAYLOAD);
    });
  });

  describe('Unknown or misspelled Keeper routes', () => {
    test.each([
      ['POST', '/api/keeper-ai/care/unknown'],
      ['POST', '/api/keeper-ai/care_draft'],
      ['GET', '/api/keeper-ai/care/draft'] // Wrong method
    ])('fails closed on unknown or invalid care route %s %s', (method, path) => {
      const decision = decideWithKeeperAiPolicies({
        role: ROLES.OWNER,
        user: { id: 'u_owner', role: ROLES.OWNER },
        method,
        path
      });

      expect(decision.allowed).toBe(false);
      expect(decision.status).toBe(403);
      expect(decision.reason).toBe('unknown_api_route');
      expect(decision.payload).toEqual(AUTHORIZATION_REQUIRED_PAYLOAD);
    });
  });
});
