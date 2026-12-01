'use strict';

// Centralized Owner/Keeper/Demo capability matrix and deterministic route authorization.
//
// This module is intentionally pure: it knows nothing about Express, sessions, or Arcadia
// workspace state. It exposes a single decision API (`decide`) that accepts a normalized role,
// request method/path, and optional scope flags, and returns a structured authorization result.
// The Express adapter in `lib/middleware/authorization-gate.js` maps runtime context onto
// these pure inputs and translates the result into HTTP responses.
//
// Demo scope behavior is derived from the frozen Project Arcadia contract. The contract already
// declares which routes are reachable in a demo workspace; the gate uses that declaration to
// preserve existing Arcadia responses and denies any route the contract does not declare.

const arcadiaContract = require('./arcadia-contract.json');

const ROLES = Object.freeze({
  OWNER: 'owner',
  KEEPER: 'keeper',
  DEMO: 'demo'
});

const OWNER_ALIASES = new Set(['owner', 'admin']);
const KEEPER_ALIASES = new Set(['keeper']);
const DEMO_ALIASES = new Set(['demo']);

const AUTHORIZATION_REQUIRED_PAYLOAD = Object.freeze({
  error: 'Authorization required',
  code: 'AUTHORIZATION_REQUIRED'
});

const FORBIDDEN_PAYLOAD = Object.freeze({
  error: 'Forbidden',
  code: 'FORBIDDEN'
});

// Role normalization. Local Auth legacy records may store `admin`, a missing role, or an
// explicit `owner`/`keeper`. Missing role defaults to Owner so legacy sessions keep working.
// Any unknown/corrupt non-empty value normalizes to `null` so the gate can fail closed rather
// than silently elevating privileges.
function normalizeRole(rawRole) {
  if (rawRole === undefined || rawRole === null) return ROLES.OWNER;
  const role = String(rawRole).toLowerCase().trim();
  if (role === '') return ROLES.OWNER;
  if (OWNER_ALIASES.has(role)) return ROLES.OWNER;
  if (KEEPER_ALIASES.has(role)) return ROLES.KEEPER;
  if (DEMO_ALIASES.has(role)) return ROLES.DEMO;
  return null;
}

function isActiveOwner(user) {
  return Boolean(user) && normalizeRole(user.role) === ROLES.OWNER &&
    user.disabled !== true && user.removed !== true && user.revocation_pending !== true;
}

function isActiveKeeper(user) {
  return Boolean(user) && normalizeRole(user.role) === ROLES.KEEPER &&
    user.disabled !== true && user.removed !== true && user.revocation_pending !== true;
}

function humanAuthEligible(user) {
  return Boolean(user) && user.disabled !== true && user.removed !== true && user.revocation_pending !== true;
}

// Route classification buckets. A route's classifier determines the least-privileged role
// allowed to proceed in real (non-demo) scope. The policy table is the single source of truth;
// no route should make its own string comparison.
const CLASSIFICATIONS = Object.freeze({
  PUBLIC: 'public',
  DEMO: 'demo',
  KEEPER: 'keeper',
  OWNER: 'owner',
  UNKNOWN: 'unknown'
});

const METHOD_PATTERN = /^([A-Z]+)\s+(.+)$/;

function compileRoutePattern(routePath) {
  const escaped = String(routePath)
    .split('/')
    .map(segment => {
      if (segment === '*') return '.*';
      if (segment.startsWith(':')) return '[^/]+';
      return segment.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
    })
    .join('/');
  return new RegExp(`^${escaped}/?$`, 'i');
}

function buildPolicyEntries(policyGroups) {
  const entries = [];
  for (const group of policyGroups || []) {
    for (const route of group.routes || []) {
      const match = METHOD_PATTERN.exec(route);
      if (!match) continue;
      const [, method, routePath] = match;
      entries.push({
        id: group.id,
        classification: group.classification,
        method,
        routePath,
        matcher: compileRoutePattern(routePath)
      });
    }
  }
  return entries;
}

function methodMatches(policyMethod, requestMethod) {
  return policyMethod === requestMethod || (requestMethod === 'HEAD' && policyMethod === 'GET');
}

function normalizeRequestPath(path) {
  const value = String(path || '/');
  return value.startsWith('/') ? value.toLowerCase() : `/${value.toLowerCase()}`;
}

function classifyRoute(entries, method, path) {
  const normalizedPath = normalizeRequestPath(path);
  const entry = entries.find(e => methodMatches(e.method, method) && e.matcher.test(normalizedPath));
  return entry ? entry.classification : CLASSIFICATIONS.UNKNOWN;
}

// Build the set of routes declared reachable by the Arcadia contract. These are the only
// routes allowed when an active demo workspace is in scope; everything else is an undeclared
// demo route and must fail closed before real side effects.
function buildDemoAllowedEntries(contract) {
  const groups = [
    ...(contract.global_surface_policies || []),
    ...(contract.visible_surface_policies || [])
  ];
  return buildPolicyEntries(groups);
}

function isDemoAllowed(entries, method, path) {
  return entries.some(e => methodMatches(e.method, method) && e.matcher.test(path));
}

const DEMO_ALLOWED_ENTRIES = buildDemoAllowedEntries(arcadiaContract);

// The canonical route policy table. Each entry is a method + path pattern and the minimum
// role required to reach it in real scope. The table is comprehensive: every registered API
// route should be classified here, and the contract test in
// tests/authorization-route-inventory.test.js enforces that.
//
// Classification rules:
//   public  - unauthenticated or pre-authentication surfaces (login, version, auth control plane)
//   demo    - Arcadia-scoped demo workspace routes (synthetic data, never real side effects)
//   keeper  - normal terrarium/care/report/upload/review/observation workflows
//   owner   - system configuration, destructive actions, diagnostics, backup/restore,
//             sensor hardware mapping, and any other privileged surface
const ROUTE_POLICY_TABLE = Object.freeze([
  { id: 'owner_smart_plug_sync', classification: CLASSIFICATIONS.OWNER, routes: [
    'GET /api/smart-plug-sync',
    'POST /api/smart-plug-sync/plugs',
    'PUT /api/smart-plug-sync/binding',
    'DELETE /api/smart-plug-sync/binding'
  ] },
  { id: 'owner_backup_destinations', classification: CLASSIFICATIONS.OWNER, routes: [
    'GET /api/backup/destinations',
    'POST /api/backup/deliveries',
    'GET /api/backup/deliveries/:id',
    'POST /api/backup/deliveries/:id/cancel'
  ] },
  { id: 'owner_backup_keys', classification: CLASSIFICATIONS.OWNER, routes: [
    'GET /api/backup/keys/status',
    'POST /api/backup/keys/confirm',
    'POST /api/backup/keys/operations',
    'POST /api/backup/keys/exports/:exportId/download'
  ] },
  { id: 'keeper_resident_weights', classification: CLASSIFICATIONS.KEEPER, routes: [
    'GET /api/resident-weights', 'POST /api/resident-weights',
    'POST /api/resident-weights/:recordId/corrections', 'PUT /api/resident-weights/preference',
    'PUT /api/resident-weights/target',
    'GET /api/resident-weights/export'
  ] },
  { id: 'keeper_resident_lengths', classification: CLASSIFICATIONS.KEEPER, routes: [
    'GET /api/resident-lengths', 'POST /api/resident-lengths',
    'POST /api/resident-lengths/:recordId/corrections', 'PUT /api/resident-lengths/preference',
    'GET /api/resident-lengths/export'
  ] },
  { id: 'keeper_resident_notes', classification: CLASSIFICATIONS.KEEPER, routes: [
    'GET /api/resident-notes', 'POST /api/resident-notes',
    'POST /api/resident-notes/links',
    'POST /api/resident-notes/:noteId/revisions'
  ] },
  { id: 'keeper_overview_timeline_media', classification: CLASSIFICATIONS.KEEPER,
    routes: ['GET /api/overview', 'GET /api/overview/sensor-summary', 'GET /api/timeline', 'GET /api/media/:id/original', 'GET /api/media/:id/thumbnail'] },
  // ── Public / pre-authentication surfaces ─────────────────────────────────────────────
  {
    id: 'public_version',
    classification: CLASSIFICATIONS.PUBLIC,
    routes: [
      'GET /api/version',
      'GET /api/auth-v2/ok',
      'GET /api/auth-v2/passkey/capability'
    ]
  },
  {
    id: 'public_auth_control_plane',
    classification: CLASSIFICATIONS.PUBLIC,
    routes: [
      'GET /api/auth/status',
      'POST /api/auth/setup',
      'POST /api/auth/login',
      'POST /api/auth/recover',
      'POST /api/auth/logout',
      'POST /api/auth/reset-request',
      'POST /api/auth/reset-complete'
    ]
  },
  {
    id: 'owner_invitation_management',
    classification: CLASSIFICATIONS.OWNER,
    routes: [
      'POST /api/auth/invitations',
      'GET /api/auth/invitations',
      'DELETE /api/auth/invitations/:id'
    ]
  },
  {
    id: 'owner_auth_audit',
    classification: CLASSIFICATIONS.OWNER,
    routes: [
      'GET /api/auth/audit',
      'GET /api/auth/audit/download'
    ]
  },
  {
    id: 'owner_account_management',
    classification: CLASSIFICATIONS.OWNER,
    routes: [
      'GET /api/auth/accounts',
      'PATCH /api/auth/accounts/:id',
      'POST /api/auth/accounts/:id/promote',
      'POST /api/auth/accounts/:id/reenable',
      'POST /api/auth/accounts/:id/demote',
      'DELETE /api/auth/accounts/:id',
      'POST /api/auth/owner-operations/:id/retry',
      'GET /api/auth/owner-operations/:id',
      'POST /api/auth/reauth/password'
    ]
  },
  {
    id: 'owner_passkey_registration',
    classification: CLASSIFICATIONS.OWNER,
    routes: [
      'POST /api/auth-v2/passkey/registration/options',
      'POST /api/auth-v2/passkey/registration/verify',
      'POST /api/auth-v2/passkey/reauth/options',
      'POST /api/auth-v2/passkey/reauth/verify'
    ]
  },
  {
    id: 'public_invitation_acceptance',
    classification: CLASSIFICATIONS.PUBLIC,
    routes: [
      'POST /api/auth/invitations/accept',
      'POST /api/auth/invitations/activate'
    ]
  },
  {
    id: 'public_passkey_signin',
    classification: CLASSIFICATIONS.PUBLIC,
    routes: [
      'POST /api/auth-v2/passkey/signin/options',
      'POST /api/auth-v2/passkey/signin/verify'
    ]
  },
  {
    id: 'public_login_pages',
    classification: CLASSIFICATIONS.PUBLIC,
    routes: [
      'GET /login',
      'GET /recover',
      'GET /accept-invite',
      'GET /reset-password',
      'GET /reset-request'
    ]
  },
  // ── Arcadia Demo Mode workspace routes ───────────────────────────────────────────────
  {
    id: 'demo_lifecycle',
    classification: CLASSIFICATIONS.DEMO,
    routes: [
      'GET /api/demo/status',
      'POST /api/demo/provision',
      'POST /api/demo/reset',
      'DELETE /api/demo',
      'GET /api/demo/fixtures',
      'GET /api/demo/terrariums',
      'GET /api/demo/baseline',
      'GET /api/demo/observations',
      'GET /api/demo/sensors/history',
      'GET /api/demo/setup-checks'
    ]
  },
  // ── Owner-only: system configuration / setup / consent / onboarding ─────────────────
  {
    id: 'owner_camera_config',
    classification: CLASSIFICATIONS.OWNER,
    routes: [
      'GET /api/cameras/:terrariumId/config',
      'PUT /api/cameras/:terrariumId/config',
      'DELETE /api/cameras/:terrariumId/config',
      'POST /api/cameras/:terrariumId/test',
      'PUT /api/live-monitor-mode'
    ]
  },
  {
    id: 'owner_system_config',
    classification: CLASSIFICATIONS.OWNER,
    routes: [
      'GET /api/config',
      'POST /api/config',
      'GET /api/onboarding-checklist',
      'POST /api/onboarding-checklist/dismiss'
    ]
  },
  {
    id: 'keeper_experimental_features_read',
    classification: CLASSIFICATIONS.KEEPER,
    routes: ['GET /api/experimental-features']
  },
  {
    id: 'owner_experimental_features_write',
    classification: CLASSIFICATIONS.OWNER,
    routes: ['PUT /api/experimental-features']
  },
  // ── Owner-only: setup validation / system status ─────────────────────────────────────
  {
    id: 'owner_setup_status',
    classification: CLASSIFICATIONS.OWNER,
    routes: [
      'GET /api/setup-checks',
      'POST /api/setup-checks/retest'
    ]
  },
  // ── Owner-only: sensor hardware mapping / scan / purge / history exists ────────────────
  {
    id: 'owner_sensor_hardware',
    classification: CLASSIFICATIONS.OWNER,
    routes: [
      'GET /api/sensors/map',
      'PUT /api/sensors/map',
      'POST /api/sensors/map/cancel',
      'GET /api/sensors/scan',
      'POST /api/sensors/history/exists',
      'GET /api/sensors/logical-series',
      'POST /api/sensors/logical-series/:seriesId/rename',
      'POST /api/sensors/logical-series/:seriesId/purpose',
      'POST /api/sensors/reassign',
      'POST /api/sensors/assign',
      'POST /api/sensors/move/destination',
      'GET /api/sensors/logical-series/export',
      'POST /api/sensors/logical-series/import/preview',
      'POST /api/sensors/logical-series/import/apply'
    ]
  },
  {
    id: 'owner_sensor_authority_control',
    classification: CLASSIFICATIONS.OWNER,
    routes: [
      'POST /api/sensor-authority/nodes',
      'POST /api/sensor-authority/assignments',
      'POST /api/sensor-authority/assignments/:producerId/staged',
      'POST /api/sensor-authority/assignments/:producerId/:generationId/revisions',
      'GET /api/sensor-authority/progress'
    ]
  },
  { id: 'owner_archive', classification: CLASSIFICATIONS.OWNER,
    routes: ['GET /api/archive', 'GET /api/archive/download'] },
  // ── Owner-only: backup/restore/diagnostics ────────────────────────────────────────────
  {
    id: 'owner_backup_restore',
    classification: CLASSIFICATIONS.OWNER,
    routes: [
      'POST /api/backup/export/jobs',
      'POST /api/backup/export/jobs/protected-resident-profile',
      'POST /api/backup/export/jobs/keeper-continuity',
      'POST /api/backup/export/keeper-continuity',
      'GET /api/backup/export/jobs/:id',
      'GET /api/backup/export/jobs/:id/download',
      'GET /api/backup/export',
      'GET /api/backup/export/options',
      'POST /api/backup/restore/dry-run',
      'POST /api/backup/restore/apply',
      'POST /api/backup/restore/jobs',
      'POST /api/backup/restore/jobs/:id/preview',
      'POST /api/backup/restore/jobs/:id/apply',
      'POST /api/backup/restore/jobs/:id/abort',
      'GET /api/backup/restore/jobs/:id',
      'POST /api/diagnostics/bundle',
      'GET /api/context-dump',
      'GET /api/data-report/progress'
    ]
  },
  { id: 'owner_resident_profile', classification: CLASSIFICATIONS.OWNER, routes: [
    'GET /api/residents/:residentId/profile', 'PUT /api/residents/:residentId/profile',
    'DELETE /api/residents/:residentId/profile', 'GET /api/residents/:residentId/media-catalogue'
  ] },
  // ── Keeper-managed terrarium records; live deletion remains Owner-only ───────────────────
  {
    id: 'keeper_terrarium_records',
    classification: CLASSIFICATIONS.KEEPER,
    routes: [
      'POST /api/terrariums',
      'PATCH /api/terrariums/:id'
    ]
  },
  {
    id: 'owner_terrarium_delete',
    classification: CLASSIFICATIONS.OWNER,
    routes: [
      'DELETE /api/terrariums/:id'
    ]
  },
  // ── Keeper (and Owner) workflows: terrarium/sensor read surfaces ─────────────────────
  {
    id: 'keeper_terrarium_read',
    classification: CLASSIFICATIONS.KEEPER,
    routes: [
      'GET /api/terrariums',
      'GET /api/sensors/latest',
      'GET /api/sensors/history'
    ]
  },
  // ── Keeper workflows: baseline / care / environment targets ──────────────────────────
  {
    id: 'keeper_baseline',
    classification: CLASSIFICATIONS.KEEPER,
    routes: [
      'GET /api/baseline',
      'GET /api/baseline/export',
      'POST /api/baseline',
      'DELETE /api/care-profiles/:profileId',
      'DELETE /api/residents/:residentId/care-profile'
    ]
  },
  // ── Keeper workflows: observations / reports / caretaker notes / uploads ──────────────
  {
    id: 'keeper_observations_reports',
    classification: CLASSIFICATIONS.KEEPER,
    routes: [
      'GET /api/observations',
      'GET /api/caretaker-note',
      'POST /api/caretaker-note',
      'GET /api/reports',
      'GET /api/reports/progress',
      'GET /api/reports/latest',
      'POST /api/reports',
      'POST /api/upload',
      'GET /api/uploads'
    ]
  },
  // ── Keeper workflows: feedback / residents / photos ──────────────────────────────────
  {
    id: 'keeper_feedback_residents',
    classification: CLASSIFICATIONS.KEEPER,
    routes: [
      'POST /api/residents/:residentId/photo',
      'DELETE /api/residents/:residentId/photo',
      'POST /api/residents',
      'POST /api/residents/:residentId/archive',
      'POST /api/residents/:residentId/reactivate',
      'POST /api/residents/succession'
    ]
  },
  // ── Keeper workflows: trends / timelapse / media reads ─────────────────────────────────
  {
    id: 'keeper_trends_media',
    classification: CLASSIFICATIONS.KEEPER,
    routes: [
      'GET /api/sensor-trends',
      'GET /api/environment-events',
      'GET /api/timelapse-candidates/ffmpeg-list',
      'GET /api/timelapse/render-status',
      'POST /api/timelapse/render',
      'POST /api/timelapse/cancel',
      'GET /api/timelapse/videos',
      'DELETE /api/timelapse/videos/:filename',
      'DELETE /api/timelapse/quality-cache',
      'GET /api/images/uploaded/:filename',
      'GET /api/images/timelapse/*',
      'GET /api/images/timelapse/demo-asset/:assetId',
      'GET /timelapse.mp4'
    ]
  },
  // ── Keeper workflows: vision events / learning / review / alerts ─────────────────────
  {
    id: 'keeper_vision',
    classification: CLASSIFICATIONS.KEEPER,
    routes: [
      'GET /api/vision/camera-status',
      'GET /api/cameras/:terrariumId/live',
      'GET /api/live-monitor-mode'
    ]
  }
]);

const POLICY_ENTRIES = buildPolicyEntries(ROUTE_POLICY_TABLE);

function isApiPath(path) {
  return normalizeRequestPath(path).startsWith('/api/');
}

function decide({ role, method = 'GET', path = '/', localAuthEnabled = true, isDemoScope = false }) {
  const normalized = normalizeRole(role);
  const requestMethod = String(method).toUpperCase();
  const requestPath = normalizeRequestPath(path);

  // Local Auth disabled: the product is intentionally wide open, so authorization bypasses.
  if (localAuthEnabled === false) {
    return { allowed: true, role: normalized, classification: CLASSIFICATIONS.PUBLIC, reason: 'local_auth_disabled' };
  }

  const classification = classifyRoute(POLICY_ENTRIES, requestMethod, requestPath);

  // Public surfaces are always allowed.
  if (classification === CLASSIFICATIONS.PUBLIC) {
    return { allowed: true, role: normalized, classification, reason: 'public_surface' };
  }

  // Unknown API routes fail closed.
  if (classification === CLASSIFICATIONS.UNKNOWN) {
    if (isApiPath(requestPath)) {
      return { allowed: false, role: normalized, classification, reason: 'unknown_api_route', status: 403, payload: AUTHORIZATION_REQUIRED_PAYLOAD };
    }
    // Non-API unknowns (static, app shell, etc.) pass through so the normal 404 path handles them.
    return { allowed: true, role: normalized, classification, reason: 'unknown_non_api_route' };
  }

  // Demo scope: effective role is DEMO regardless of the real session role. Allow routes the
  // Arcadia contract declares reachable; deny everything else before it can cause real side
  // effects. Arcadia's own middleware runs before this gate and already intercepts the global
  // surfaces it handles generically.
  if (isDemoScope) {
    // Archive records are real historical data, never a demo capability, even if
    // an older demo surface declaration lists the URL for a blocked response.
    const archivePath = /^\/api\/archive(?:\/download)?\/?$/.test(requestPath);
    if (!archivePath && isDemoAllowed(DEMO_ALLOWED_ENTRIES, requestMethod, requestPath)) {
      return { allowed: true, role: ROLES.DEMO, classification, reason: 'demo_scope' };
    }
    return { allowed: false, role: ROLES.DEMO, classification, reason: 'undeclared_demo_route', status: 403, payload: FORBIDDEN_PAYLOAD };
  }

  // A corrupted or unrecognized role always fails closed outside Demo scope. Demo's effective
  // role is established above from the active Arcadia scope, not from the legacy session record.
  if (normalized === null) {
    return { allowed: false, role: null, classification, reason: 'unrecognized_role', status: 403, payload: FORBIDDEN_PAYLOAD };
  }

  // Real scope: role must satisfy the classification.
  if (normalized === ROLES.OWNER) {
    return { allowed: true, role: ROLES.OWNER, classification, reason: 'owner' };
  }

  if (normalized === ROLES.KEEPER && (classification === CLASSIFICATIONS.KEEPER || classification === CLASSIFICATIONS.DEMO)) {
    return { allowed: true, role: ROLES.KEEPER, classification, reason: 'keeper' };
  }

  if (normalized === ROLES.DEMO && classification === CLASSIFICATIONS.DEMO) {
    return { allowed: true, role: ROLES.DEMO, classification, reason: 'demo' };
  }

  // Explicitly denied role/classification combination.
  return { allowed: false, role: normalized, classification, reason: 'insufficient_privilege', status: 403, payload: FORBIDDEN_PAYLOAD };
}

// Predicate helpers for capability checks outside the gate.
function isOwnerCapability(classification) {
  return classification === CLASSIFICATIONS.OWNER;
}

function isKeeperCapability(classification) {
  return classification === CLASSIFICATIONS.KEEPER || classification === CLASSIFICATIONS.DEMO;
}

function isDemoCapability(classification) {
  return classification === CLASSIFICATIONS.DEMO;
}

module.exports = {
  ROLES,
  CLASSIFICATIONS,
  ROUTE_POLICY_TABLE,
  normalizeRole,
  isActiveOwner,
  isActiveKeeper,
  humanAuthEligible,
  compileRoutePattern,
  buildPolicyEntries,
  classifyRoute,
  buildDemoAllowedEntries,
  isDemoAllowed,
  decide,
  isOwnerCapability,
  isKeeperCapability,
  isDemoCapability,
  isApiPath
};
