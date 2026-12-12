'use strict';

const { CLASSIFICATIONS, ROLES } = require('../lib/authorization');
const {
  AUTHORIZATION_REQUIRED_PAYLOAD,
  FORBIDDEN_PAYLOAD,
  decideWithKeeperAiPolicies
} = require('../lib/keeper-ai/authorization-policy');

describe('Keeper AI policy decision seams', () => {
  const status = { path: '/api/keeper-ai/status' };
  const settings = { path: '/api/keeper-ai/settings' };

  test('unknown route takes precedence over demo and disabled states', () => {
    expect(decideWithKeeperAiPolicies({
      path: '/api/keeper-ai/unknown', role: 'owner', isDemoScope: true,
      localAuthEnabled: false, disabled: true
    })).toEqual({
      allowed: false, role: ROLES.OWNER, classification: CLASSIFICATIONS.UNKNOWN,
      reason: 'unknown_api_route', status: 403, payload: AUTHORIZATION_REQUIRED_PAYLOAD
    });
  });

  test('demo status takes precedence over real-scope disabled checks', () => {
    expect(decideWithKeeperAiPolicies({
      ...status, role: 'owner', isDemoScope: true, localAuthEnabled: false, disabled: true
    })).toEqual({
      allowed: true, role: ROLES.DEMO, classification: CLASSIFICATIONS.DEMO, reason: 'demo_scope'
    });
  });

  test('local auth denial precedes disabled and unrecognized role', () => {
    expect(decideWithKeeperAiPolicies({
      ...settings, role: 'invalid', localAuthEnabled: false, disabled: true
    })).toEqual({
      allowed: false, role: null, classification: CLASSIFICATIONS.OWNER,
      reason: 'local_auth_disabled', status: 403, payload: FORBIDDEN_PAYLOAD
    });
  });

  test('disabled user precedes unrecognized role', () => {
    expect(decideWithKeeperAiPolicies({
      ...settings, role: 'invalid', user: { role: 'owner', disabled: true }
    })).toEqual({
      allowed: false, role: null, classification: CLASSIFICATIONS.OWNER,
      reason: 'user_disabled', status: 403, payload: FORBIDDEN_PAYLOAD
    });
  });

  test('explicit role overrides user role for real scope', () => {
    expect(decideWithKeeperAiPolicies({
      ...settings, role: 'keeper', user: { role: 'owner' }
    })).toEqual({
      allowed: false, role: ROLES.KEEPER, classification: CLASSIFICATIONS.OWNER,
      reason: 'insufficient_privilege', status: 403, payload: FORBIDDEN_PAYLOAD
    });
  });
});
