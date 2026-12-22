'use strict';

const { CLASSIFICATIONS, buildPolicyEntries, classifyRoute, isActiveKeeper, isActiveOwner,
  humanAuthEligible, normalizeRole, ROLES } = require('./authorization');
const { COMPOSED_ROUTE_POLICY_TABLE, decideWithKeeperAiPolicies } = require('./keeper-ai/authorization-policy');

const monitoring = [
  { id: 'keeper_monitoring_incidents', classification: CLASSIFICATIONS.KEEPER, routes: [
    'GET /api/buzz', 'POST /api/buzz/review',
    'GET /api/buzz/push', 'POST /api/buzz/push/intent', 'POST /api/buzz/push/subscribe',
    'POST /api/buzz/push/unsubscribe', 'DELETE /api/buzz/push/subscriptions'
  ] },
  { id: 'owner_monitoring_incidents', classification: CLASSIFICATIONS.OWNER, routes: [
    'POST /api/buzz/monitoring', 'POST /api/buzz/mute', 'POST /api/buzz/unmute'
  ] }
];
// Classified here rather than lib/authorization.js to keep the frozen BW-C20-BABYLON-SOURCE-01
// authContractDigest untouched while still enforcing active local Owner authorization at the gate.
const smartPlugSync = [
  { id: 'owner_smart_plug_sync_remove', classification: CLASSIFICATIONS.OWNER, routes: [
    'DELETE /api/smart-plug-sync/plugs',
    'POST /api/smart-plug-sync/plugs/probe',
    'PATCH /api/smart-plug-sync/binding',
    'POST /api/smart-plug-sync/override',
    'DELETE /api/smart-plug-sync/override',
    'GET /api/smart-plug-sync/audit',
    'GET /api/smart-plug-sync/audit/download'
  ] }
];
const telemetry = [{ id: 'keeper_client_telemetry', classification: CLASSIFICATIONS.KEEPER,
  routes: ['GET /api/diagnostics/client-telemetry'] }];
const backupRetention = [
  { id: 'owner_backup_retention_preview', classification: CLASSIFICATIONS.OWNER,
    routes: ['POST /api/backup/retention/preview', 'POST /api/backup/retention/sensor-preview'] },
  { id: 'owner_backup_retention_apply', classification: CLASSIFICATIONS.OWNER,
    routes: ['POST /api/backup/retention/apply', 'POST /api/backup/retention/reconcile'] }
];
const fleetReview = [{ id: 'keeper_fleet_review', classification: CLASSIFICATIONS.KEEPER,
  routes: ['GET /api/fleet-review', 'POST /api/fleet-review/review'] }];
const trendExport = [{ id: 'keeper_sensor_trends_export', classification: CLASSIFICATIONS.KEEPER,
  routes: ['GET /api/sensor-trends/export'] }];
const APPLICATION_ROUTE_POLICY_TABLE = Object.freeze([...COMPOSED_ROUTE_POLICY_TABLE, ...monitoring, ...smartPlugSync,
  ...telemetry, ...backupRetention, ...fleetReview, ...trendExport]);
const fleetReviewEntries = buildPolicyEntries(fleetReview);
const monitoringEntries = buildPolicyEntries(monitoring);
const smartPlugEntries = buildPolicyEntries(smartPlugSync);
const telemetryEntries = buildPolicyEntries(telemetry);
const trendExportEntries = buildPolicyEntries(trendExport);
const backupRetentionEntries = buildPolicyEntries(backupRetention);

function canAccessMonitoring(user, ownerOnly) {
  return typeof user?.id === 'string' && Boolean(user.id.trim()) &&
    (isActiveOwner(user) || (!ownerOnly && isActiveKeeper(user)));
}

function decideApplicationAccess(options) {
  const exportClass = classifyRoute(trendExportEntries, options.method, options.path);
  if (exportClass !== CLASSIFICATIONS.UNKNOWN) {
    const { user, isDemoScope, localAuthEnabled } = options;
    const demoReader = isDemoScope === true && humanAuthEligible(user) && typeof user.id === 'string' &&
      Boolean(user.id.trim()) && normalizeRole(user.role) === ROLES.DEMO;
    const allowed = localAuthEnabled === false || demoReader || canAccessMonitoring(user, false);
    return allowed ? { allowed, classification: exportClass } : { allowed, classification: exportClass,
      noStore: true, status: 403, payload: { error: 'Forbidden', code: 'FORBIDDEN' } };
  }
  const backupRetentionClass = classifyRoute(backupRetentionEntries, options.method, options.path);
  if (backupRetentionClass !== CLASSIFICATIONS.UNKNOWN) {
    const allowed = options.localAuthEnabled === true && !options.isDemoScope && canAccessMonitoring(options.user, true);
    return allowed ? { allowed, classification: backupRetentionClass } : { allowed, classification: backupRetentionClass,
      noStore: true, status: 403, payload: { error: 'Forbidden', code: 'FORBIDDEN' } };
  }
  const fleetClass = classifyRoute(fleetReviewEntries, options.method, options.path);
  if (fleetClass !== CLASSIFICATIONS.UNKNOWN) {
    const allowed = ['GET', 'HEAD'].includes(options.method.toUpperCase())
      ? options.isDemoScope === true || options.localAuthEnabled !== true || canAccessMonitoring(options.user, false)
      : options.localAuthEnabled === true && !options.isDemoScope && canAccessMonitoring(options.user, false);
    return allowed ? { allowed, classification: fleetClass } : { allowed, classification: fleetClass,
      noStore: true, status: 403, payload: { error: 'Forbidden', code: 'FORBIDDEN' } };
  }
  const telemetryClass = classifyRoute(telemetryEntries, options.method, options.path);
  if (telemetryClass !== CLASSIFICATIONS.UNKNOWN) {
    const allowed = options.localAuthEnabled !== true || canAccessMonitoring(options.user, false);
    return allowed ? { allowed, classification: telemetryClass } : { allowed, classification: telemetryClass,
      noStore: true, status: 403, payload: { error: 'Forbidden', code: 'FORBIDDEN' } };
  }
  const smartPlugClass = classifyRoute(smartPlugEntries, options.method, options.path);
  if (smartPlugClass !== CLASSIFICATIONS.UNKNOWN) {
    const allowed = options.localAuthEnabled === true && !options.isDemoScope &&
      canAccessMonitoring(options.user, true);
    return allowed ? { allowed, classification: smartPlugClass } : { allowed, classification: smartPlugClass,
      noStore: true, status: 403, payload: { error: 'Forbidden', code: 'FORBIDDEN' } };
  }
  const classification = classifyRoute(monitoringEntries, options.method, options.path);
  if (classification === CLASSIFICATIONS.UNKNOWN) return decideWithKeeperAiPolicies(options);
  const allowed = options.localAuthEnabled === true && !options.isDemoScope &&
    canAccessMonitoring(options.user, classification === CLASSIFICATIONS.OWNER);
  return allowed ? { allowed, classification } : { allowed, classification, monitoring: true,
    status: 403, payload: { error: 'Forbidden', code: 'FORBIDDEN' } };
}

module.exports = { APPLICATION_ROUTE_POLICY_TABLE, canAccessMonitoring, decideApplicationAccess };
