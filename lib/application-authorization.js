'use strict';

const { CLASSIFICATIONS, buildPolicyEntries, classifyRoute, isActiveKeeper, isActiveOwner } = require('./authorization');
const { COMPOSED_ROUTE_POLICY_TABLE, decideWithKeeperAiPolicies } = require('./keeper-ai/authorization-policy');

const monitoring = [
  { id: 'keeper_monitoring_incidents', classification: CLASSIFICATIONS.KEEPER, routes: [
    'GET /api/buzz', 'POST /api/buzz/review'
  ] },
  { id: 'owner_monitoring_incidents', classification: CLASSIFICATIONS.OWNER, routes: [
    'POST /api/buzz/monitoring', 'POST /api/buzz/mute', 'POST /api/buzz/unmute'
  ] }
];
const APPLICATION_ROUTE_POLICY_TABLE = Object.freeze([...COMPOSED_ROUTE_POLICY_TABLE, ...monitoring]);
const monitoringEntries = buildPolicyEntries(monitoring);

function canAccessMonitoring(user, ownerOnly) {
  return typeof user?.id === 'string' && Boolean(user.id.trim()) &&
    (isActiveOwner(user) || (!ownerOnly && isActiveKeeper(user)));
}

function decideApplicationAccess(options) {
  const classification = classifyRoute(monitoringEntries, options.method, options.path);
  if (classification === CLASSIFICATIONS.UNKNOWN) return decideWithKeeperAiPolicies(options);
  const allowed = options.localAuthEnabled === true && !options.isDemoScope &&
    canAccessMonitoring(options.user, classification === CLASSIFICATIONS.OWNER);
  return allowed ? { allowed, classification } : { allowed, classification, monitoring: true,
    status: 403, payload: { error: 'Forbidden', code: 'FORBIDDEN' } };
}

module.exports = { APPLICATION_ROUTE_POLICY_TABLE, canAccessMonitoring, decideApplicationAccess };
