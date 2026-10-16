'use strict';

// Express adapter for the centralized authorization matrix composed with Keeper AI policies.
// Uses decideWithKeeperAiPolicies from lib/keeper-ai/authorization-policy to evaluate
// baseline capability matrix alongside strict Keeper AI route, demo, and fail-closed rules.
// Mounted after arcadiaScopePolicy and before aiExecutionGate so that Arcadia demo scope is
// resolved first and unknown demo routes are denied before any real side-effect gate runs.

const { decideWithKeeperAiPolicies } = require('../keeper-ai/authorization-policy');
const { ARCADIA_DEMO_ACTIVE } = require('./arcadia-scope-policy');

function createAuthorizationGate(deps = {}) {
  const {
    localAuthEnabled = () => true,
    isDemoScope = req => Boolean(req.tPaths && req.tPaths.demo === true),
    isActiveDemoSession = req => req[ARCADIA_DEMO_ACTIVE] === true,
    getRole = req => req.auth?.user?.role,
    decide = decideWithKeeperAiPolicies
  } = deps;

  return function authorizationGate(req, res, next) {
    const path = req.path || '/';
    const method = req.method || 'GET';

    const localAuthDisabled = !localAuthEnabled();
    const demoScope = isDemoScope(req) || isActiveDemoSession(req);
    const role = getRole(req);

    const decision = decide({
      role,
      user: req.auth?.user,
      method,
      path,
      localAuthEnabled: !localAuthDisabled,
      isDemoScope: demoScope,
      isAppPath: false
    });

    if (decision.allowed) {
      return next();
    }

    if (
      path === '/api/sensors/map' ||
      path === '/api/sensors/map/cancel' ||
      path.startsWith('/api/sensors/logical-series') ||
      path === '/api/sensors/reassign' ||
      path === '/api/sensors/assign' ||
      path === '/api/sensors/move/destination'
    ) {
      res.set('Cache-Control', 'no-store');
    }
    return res.status(decision.status).json(decision.payload);
  };
}

module.exports = { createAuthorizationGate };
