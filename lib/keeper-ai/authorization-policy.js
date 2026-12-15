'use strict';

// Centralized authorization policy for Keeper AI capabilities.
// Composes baseline authorization table with explicit Keeper AI route definitions and
// enforces deterministic access control:
// - Real AI requires authenticated Keeper or Owner role (no dev localAuthDisabled bypass).
// - Owner routes (settings, key management, model catalog, validation test) require Owner role.
// - Workflow routes (status, reviews prepare/turn/evidence/delete) require Keeper or Owner role.
// - Demo scope permits GET /api/keeper-ai/status (synthetic fixture only, no real keys/network).
// - All other Keeper AI calls in demo scope are forbidden.
// - Unknown / misspelled Keeper prefix routes fail closed (never inherit owner allow-unknown).
// - Non-Keeper AI requests delegate to baseline authorization decide() unchanged.

const {
  ROLES,
  CLASSIFICATIONS,
  ROUTE_POLICY_TABLE,
  normalizeRole,
  humanAuthEligible,
  buildPolicyEntries,
  decide: baselineDecide
} = require('../authorization');

const AUTHORIZATION_REQUIRED_PAYLOAD = Object.freeze({
  error: 'Authorization required',
  code: 'AUTHORIZATION_REQUIRED'
});

const FORBIDDEN_PAYLOAD = Object.freeze({
  error: 'Forbidden',
  code: 'FORBIDDEN'
});

const KEEPER_AI_ROUTE_POLICY_TABLE = Object.freeze([
  {
    id: 'owner_keeper_ai_configuration',
    classification: CLASSIFICATIONS.OWNER,
    routes: [
      'GET /api/keeper-ai/settings',
      'PUT /api/keeper-ai/settings',
      'PUT /api/keeper-ai/key',
      'DELETE /api/keeper-ai/key',
      'GET /api/keeper-ai/models',
      'POST /api/keeper-ai/models',
      'POST /api/keeper-ai/test'
    ]
  },
  {
    id: 'keeper_keeper_ai_review',
    classification: CLASSIFICATIONS.KEEPER,
    routes: [
      'GET /api/keeper-ai/status',
      'POST /api/keeper-ai/reviews/prepare',
      'POST /api/keeper-ai/reviews/:id/turn',
      'GET /api/keeper-ai/reviews/:id/evidence/:evidenceId',
      'DELETE /api/keeper-ai/reviews/:id'
    ]
  }
]);

const KEEPER_AI_CARE_ROUTE_POLICY_TABLE = Object.freeze([
  {
    id: 'owner_keeper_ai_care',
    classification: CLASSIFICATIONS.OWNER,
    routes: [
      'POST /api/keeper-ai/care/test'
    ]
  },
  {
    id: 'keeper_keeper_ai_care',
    classification: CLASSIFICATIONS.KEEPER,
    routes: [
      'POST /api/keeper-ai/care/draft',
      'POST /api/keeper-ai/care/compare'
    ]
  }
]);

const KEEPER_AI_WEEKLY_ROUTE_POLICY_TABLE = Object.freeze([
  {
    id: 'owner_keeper_ai_weekly',
    classification: CLASSIFICATIONS.OWNER,
    routes: [
      'PUT /api/keeper-ai/weekly/scope'
    ]
  },
  {
    id: 'keeper_keeper_ai_weekly',
    classification: CLASSIFICATIONS.KEEPER,
    routes: [
      'GET /api/keeper-ai/weekly/summary',
      'GET /api/keeper-ai/weekly/scope',
      'GET /api/keeper-ai/weekly/enrichments/:revisionId',
      'GET /api/keeper-ai/weekly/enrichments/:revisionId/evidence/:evidenceId',
      'POST /api/keeper-ai/weekly/retry',
      'POST /api/keeper-ai/reviews/:id/save',
      'GET /api/keeper-ai/saved-reviews',
      'GET /api/keeper-ai/saved-reviews/:saveId',
      'GET /api/keeper-ai/saved-reviews/:saveId/evidence/:evidenceId'
    ]
  }
]);

const KEEPER_AI_FLEET_ROUTE_POLICY_TABLE = Object.freeze([{
  id: 'keeper_keeper_ai_fleet_briefing',
  classification: CLASSIFICATIONS.KEEPER,
  routes: [
    'POST /api/keeper-ai/fleet-briefing/prepare',
    'POST /api/keeper-ai/fleet-briefing/generate',
    'POST /api/keeper-ai/fleet-briefing/evidence',
    'POST /api/keeper-ai/fleet-briefing/close'
  ]
}]);

const KEEPER_AI_TROUBLESHOOTER_ROUTE_POLICY_TABLE = Object.freeze([{
  id: 'keeper_keeper_ai_troubleshooter',
  classification: CLASSIFICATIONS.KEEPER,
  routes: [
    'POST /api/keeper-ai/troubleshooter/inspect',
    'POST /api/keeper-ai/troubleshooter/prepare',
    'POST /api/keeper-ai/troubleshooter/explain',
    'POST /api/keeper-ai/troubleshooter/evidence',
    'POST /api/keeper-ai/troubleshooter/close'
  ]
}]);

const COMPOSED_ROUTE_POLICY_TABLE = Object.freeze([
  ...ROUTE_POLICY_TABLE,
  ...KEEPER_AI_ROUTE_POLICY_TABLE,
  ...KEEPER_AI_CARE_ROUTE_POLICY_TABLE,
  ...KEEPER_AI_WEEKLY_ROUTE_POLICY_TABLE,
  ...KEEPER_AI_FLEET_ROUTE_POLICY_TABLE,
  ...KEEPER_AI_TROUBLESHOOTER_ROUTE_POLICY_TABLE
]);

const KEEPER_AI_POLICY_ENTRIES = buildPolicyEntries(KEEPER_AI_ROUTE_POLICY_TABLE);
const KEEPER_AI_CARE_POLICY_ENTRIES = buildPolicyEntries(KEEPER_AI_CARE_ROUTE_POLICY_TABLE);
const KEEPER_AI_WEEKLY_POLICY_ENTRIES = buildPolicyEntries(KEEPER_AI_WEEKLY_ROUTE_POLICY_TABLE);
const KEEPER_AI_FLEET_POLICY_ENTRIES = buildPolicyEntries(KEEPER_AI_FLEET_ROUTE_POLICY_TABLE);
const KEEPER_AI_TROUBLESHOOTER_POLICY_ENTRIES = buildPolicyEntries(KEEPER_AI_TROUBLESHOOTER_ROUTE_POLICY_TABLE);

const KEEPER_AI_PREFIX_PATTERN = /^\/api\/(?:keeper[-_]?ai|keeperai|keper[-_]?ai|keeper)(?:[\/-]|$)/i;

function normalizeRequestPath(path) {
  const value = String(path || '/');
  return value.startsWith('/') ? value.toLowerCase() : `/${value.toLowerCase()}`;
}

function methodMatches(policyMethod, requestMethod) {
  return policyMethod === requestMethod || (requestMethod === 'HEAD' && policyMethod === 'GET');
}

function isKeeperAiPath(path) {
  return KEEPER_AI_PREFIX_PATTERN.test(normalizeRequestPath(path));
}

function decideWithKeeperAiPolicies(options = {}) {
  const {
    role,
    user,
    method = 'GET',
    path = '/',
    localAuthEnabled = true,
    isDemoScope = false,
    disabled = false
  } = options;

  const normalizedPath = normalizeRequestPath(path);

  // For every non-Keeper AI path/method, delegate baseline.decide unchanged.
  if (!isKeeperAiPath(normalizedPath)) {
    return baselineDecide(options);
  }

  const requestMethod = String(method || 'GET').toUpperCase();

  // Match against exact Keeper AI routes compiled via baseline matcher.
  const entry = KEEPER_AI_POLICY_ENTRIES.find(e =>
    methodMatches(e.method, requestMethod) && e.matcher.test(normalizedPath)
  ) || KEEPER_AI_CARE_POLICY_ENTRIES.find(e =>
    methodMatches(e.method, requestMethod) && e.matcher.test(normalizedPath)
  ) || KEEPER_AI_WEEKLY_POLICY_ENTRIES.find(e =>
    methodMatches(e.method, requestMethod) && e.matcher.test(normalizedPath)
  ) || KEEPER_AI_FLEET_POLICY_ENTRIES.find(e =>
    methodMatches(e.method, requestMethod) && e.matcher.test(normalizedPath)
  ) || KEEPER_AI_TROUBLESHOOTER_POLICY_ENTRIES.find(e =>
    methodMatches(e.method, requestMethod) && e.matcher.test(normalizedPath)
  );

  const rawRole = role !== undefined ? role : user?.role;
  const normalizedRole = normalizeRole(rawRole);

  // Unknown or misspelled Keeper prefix fails closed — must not inherit owner allow-unknown.
  if (!entry) {
    return {
      allowed: false,
      role: normalizedRole,
      classification: CLASSIFICATIONS.UNKNOWN,
      reason: 'unknown_api_route',
      status: 403,
      payload: AUTHORIZATION_REQUIRED_PAYLOAD
    };
  }

  const classification = entry.classification;
  const isStatusRoute = entry.routePath === '/api/keeper-ai/status';
  const isDeterministicInspectRoute = entry.routePath === '/api/keeper-ai/troubleshooter/inspect';
  const isDemoActive = Boolean(isDemoScope) || normalizedRole === ROLES.DEMO;

  // Demo scope / Demo role handling:
  // ONLY GET /api/keeper-ai/status and deterministic POST /api/keeper-ai/troubleshooter/inspect
  // are allowed as local synthetic fixtures (zero real reads, zero provider calls).
  if (isDemoActive) {
    return decideDemoCapability(isStatusRoute || isDeterministicInspectRoute, classification, isDemoScope);
  }

  // Deterministic read-only inspection (no provider key or outbound call) remains available in
  // local dev/smoke when Local Auth is disabled; real AI routes continue to deny localAuthDisabled.
  if (isDeterministicInspectRoute && localAuthEnabled === false) {
    return {
      allowed: true,
      role: normalizedRole || ROLES.OWNER,
      classification,
      reason: 'deterministic_read_only'
    };
  }

  return decideRealCapability(normalizedRole, classification, localAuthEnabled, disabled, user);
}

function decideRealCapability(normalizedRole, classification, localAuthEnabled, disabled, user) {
  // Real scope:
  // No dev localAuthDisabled implicit owner permission for real AI.
  if (localAuthEnabled === false) {
    return {
      allowed: false,
      role: normalizedRole,
      classification,
      reason: 'local_auth_disabled',
      status: 403,
      payload: FORBIDDEN_PAYLOAD
    };
  }

  // Disabled user / disabled flag.
  if (disabled === true || (user && !humanAuthEligible(user))) {
    return {
      allowed: false,
      role: normalizedRole,
      classification,
      reason: 'user_disabled',
      status: 403,
      payload: FORBIDDEN_PAYLOAD
    };
  }

  // Unknown / corrupt roles deny.
  if (normalizedRole === null) {
    return {
      allowed: false,
      role: null,
      classification,
      reason: 'unrecognized_role',
      status: 403,
      payload: FORBIDDEN_PAYLOAD
    };
  }

  // Owner role is allowed for both OWNER and KEEPER classifications.
  if (normalizedRole === ROLES.OWNER) {
    return {
      allowed: true,
      role: ROLES.OWNER,
      classification,
      reason: 'owner'
    };
  }

  // Keeper role is allowed ONLY for KEEPER classification.
  if (normalizedRole === ROLES.KEEPER && classification === CLASSIFICATIONS.KEEPER) {
    return {
      allowed: true,
      role: ROLES.KEEPER,
      classification,
      reason: 'keeper'
    };
  }

  // Insufficient privilege for Keeper role attempting Owner classification or any other combination.
  return {
    allowed: false,
    role: normalizedRole,
    classification,
    reason: 'insufficient_privilege',
    status: 403,
    payload: FORBIDDEN_PAYLOAD
  };
}

function decideDemoCapability(isStatusRoute, classification, isDemoScope) {
  if (isStatusRoute) {
    return {
      allowed: true,
      role: ROLES.DEMO,
      classification: CLASSIFICATIONS.DEMO,
      reason: isDemoScope ? 'demo_scope' : 'demo'
    };
  }
  return {
    allowed: false,
    role: ROLES.DEMO,
    classification,
    reason: isDemoScope ? 'undeclared_demo_route' : 'insufficient_privilege',
    status: 403,
    payload: FORBIDDEN_PAYLOAD
  };
}

module.exports = {
  AUTHORIZATION_REQUIRED_PAYLOAD,
  FORBIDDEN_PAYLOAD,
  KEEPER_AI_ROUTE_POLICY_TABLE,
  KEEPER_AI_CARE_ROUTE_POLICY_TABLE,
  KEEPER_AI_WEEKLY_ROUTE_POLICY_TABLE,
  KEEPER_AI_FLEET_ROUTE_POLICY_TABLE,
  KEEPER_AI_TROUBLESHOOTER_ROUTE_POLICY_TABLE,
  COMPOSED_ROUTE_POLICY_TABLE,
  KEEPER_AI_POLICY_ENTRIES,
  isKeeperAiPath,
  decideWithKeeperAiPolicies
};
