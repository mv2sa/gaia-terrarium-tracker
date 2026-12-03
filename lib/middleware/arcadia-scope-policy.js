'use strict';

const { REGISTERED_WEEKLY_SCOPE } = require('./terrarium-scoping');

// Reads the frozen Project Arcadia contract (lib/arcadia-contract.json, owned by another
// workstream and never edited here) as the single source of truth for which "global surface"
// routes must be intercepted for demo-scoped requests, and how. This keeps the runtime policy
// table and the machine-readable contract from drifting apart.
const contract = require('../arcadia-contract.json');
const { isDemoTerrariumId } = require('../demo-mode');
const { buildDemoReport } = require('../report-demo');
const { parseReportId } = require('../report-progress');

const ARCADIA_DEMO_ACTIVE = Symbol('arcadiaDemoActive');

const METHOD_PATTERN = /^([A-Z]+)\s+(.+)$/;

function normalizePath(rawPath) {
  if (typeof rawPath !== 'string') return '';
  const lower = rawPath.toLowerCase();
  const trimmed = lower.replace(/\/+$/, '');
  return trimmed || '/';
}

function compileRoutePattern(routePath) {
  const escaped = routePath
    .split('/')
    .map(segment => {
      if (segment === '*') return '.*';
      if (segment.startsWith(':')) return '[^/]+';
      return segment.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
    })
    .join('/');
  return new RegExp(`^${escaped}/?$`, 'i');
}

function methodMatches(policyMethod, requestMethod) {
  return policyMethod === requestMethod || (requestMethod === 'HEAD' && policyMethod === 'GET');
}

function buildPolicyEntries(policyGroups) {
  const entries = [];
  for (const group of policyGroups) {
    for (const route of group.routes || []) {
      const match = METHOD_PATTERN.exec(route);
      if (!match) continue;
      const [, method, routePath] = match;
      entries.push({
        id: group.id,
        policy: group.policy,
        method,
        routePath,
        matcher: compileRoutePattern(routePath)
      });
    }
  }
  return entries;
}

// Policies enforced generically by this middleware. Policies not listed here are handled
// elsewhere by design:
// - session_sandbox (config/safety/onboarding): must actually work against the session
//   workspace, not be blocked -- handled by each route reading req.tPaths directly.
// - session_augmented_read (terrarium registry list): handled by the terrarium service's
//   current-session Arcadia overlay.
// - demo_asset_resolver (timelapse image assets): implemented directly in routes/images.js,
//   which resolves demo:// asset ids through lib/arcadia/asset-resolver.js and falls back to
//   normal static serving for non-demo scope.
// - simulate_committed_clip (timelapse render/status/video): implemented directly in the owned
//   routes/timelapse.js and routes/static.js handlers, which serve the committed demo clip and a
//   deterministic render/render-status payload instead of a blanket "unavailable" stub.
// - authenticated_session_workspace: handled inside the reworked demo lifecycle routes.
// - reject_after_normal_route_convergence: handled directly in routes/demo.js.
// - unchanged_local_auth_control_plane / delete_session_workspace_then_logout: auth routes,
//   handled directly in routes/auth.js.
const GENERIC_POLICY_HANDLERS = new Set([
  'explain_unavailable',
  'reject',
  'simulate_safe_session_output',
  'simulate_safe_report',
  'explain_unavailable_and_reject_mutation',
  'demo_simulator_status',
  'static_catalog_read'
]);

const DEMO_UNAVAILABLE_PAYLOAD = Object.freeze({
  error: 'This action is not available in Demo Mode.',
  code: 'ARCADIA_UNAVAILABLE',
  available: false
});

const DEMO_REJECT_PAYLOAD = Object.freeze({
  error: 'This action is disabled in Demo Mode.',
  code: 'ARCADIA_REJECTED',
  available: false
});

function demoSimulatorStatusPayload(req) {
  return {
    demo: true,
    status: 'ok',
    engine: 'arcadia-demo-simulator',
    model: 'deterministic fixtures',
    message: 'Simulated status for Demo Mode; no live check was performed.'
  };
}

function simulateSafeSessionOutput(req) {
  return {
    demo: true,
    available: false,
    message: 'Diagnostics are simulated in Demo Mode and never touch real notes, backups, or the Pi.'
  };
}

function explicitReportScopeId(req) {
  const scopeId = req.query?.terrarium;
  return typeof scopeId === 'string' && scopeId && scopeId === scopeId.trim() &&
    scopeId === req.tPaths?.terrarium?.id ? scopeId : null;
}

function trustedReportScope(id) {
  return id ? { id, name: 'Arcadia', kind: 'enclosure' } : null;
}

function demoWeeklyHistory(req, res) {
  res.setHeader?.('Cache-Control', 'private, no-store');
  const id = explicitReportScopeId(req);
  if (!id || !isDemoTerrariumId(id)) res.status(403).json(DEMO_REJECT_PAYLOAD);
  else if (req.query.archive !== 'weekly') res.status(400).json({ code: 'REPORT_ARCHIVE_INVALID', error: 'Unknown report archive.' });
  else if (req.query.revision !== undefined) res.status(404).json({ code: 'REPORT_WEEKLY_ABSENT', error: 'Weekly report unavailable.' });
  else res.status(200).json({ scope: { id, kind: 'enclosure' }, timezone: 'Etc/UTC', revisions: [], failed_week: null });
  return true;
}

function applyPolicy(policy, req, res) {
  switch (policy) {
    case 'explain_unavailable':
      res.status(409).json(DEMO_UNAVAILABLE_PAYLOAD);
      return true;
    case 'reject':
      res.status(403).json(DEMO_REJECT_PAYLOAD);
      return true;
    case 'simulate_safe_session_output':
      res.status(200).json(simulateSafeSessionOutput(req));
      return true;
    case 'simulate_safe_report': {
      const normPath = normalizePath(req.path);
      if (normPath === '/api/reports' && ['GET', 'HEAD'].includes(req.method) && req.query?.archive !== undefined) return demoWeeklyHistory(req, res);
      if (normPath === '/api/reports/latest' || (normPath === '/api/reports' && req.method === 'POST')) {
        res.setHeader?.('Cache-Control', 'private, no-store');
        const scopeId = explicitReportScopeId(req);
        if (!scopeId) {
          res.status(400).json({ error: 'An explicit valid report scope is required.', code: 'REPORT_SCOPE_REQUIRED' });
          return true;
        }
        const parsed = parseReportId(req.query, { allowMissing: true });
        if (!parsed.valid) {
          res.status(400).json({ error: 'An explicit valid report identifier is required.', code: 'REPORT_GENERATION_FAILED' });
          return true;
        }
        const reportId = parsed.reportId;
        const scope = { id: scopeId, kind: 'enclosure' };
        if (normPath === '/api/reports/latest') {
          res.status(200).json({
            contract_version: 'keeper-report-latest-v1', scope, status: 'absent', saved_at: null, report: null
          });
          return true;
        }
        const trustedScope = trustedReportScope(scopeId);
        const result = buildDemoReport(req.query, undefined, trustedScope);
        if (result.status) {
          res.status(result.status).json(result.body);
          return true;
        }
        if (result.body?.scope?.id !== scopeId || result.body?.scope?.kind !== scope.kind) {
          res.status(503).json({ error: 'Synthetic report unavailable.', code: 'REPORT_DEMO_UNAVAILABLE' });
          return true;
        }
        res.status(200).json({
          contract_version: 'keeper-report-latest-v1',
          scope,
          status: 'synthetic',
          saved_at: null,
          report: result.body,
          ...(reportId ? { report_id: reportId } : {})
        });
        return true;
      }
      if (normPath === '/api/reports/progress') {
        res.setHeader?.('Cache-Control', 'private, no-store');
        const scopeId = explicitReportScopeId(req);
        if (!scopeId) {
          res.status(400).json({ error: 'An explicit valid report scope is required.', code: 'REPORT_SCOPE_REQUIRED' });
          return true;
        }
        const scope = { id: scopeId, kind: 'enclosure' };
        const parsed = parseReportId(req.query, { allowMissing: true });
        if (!parsed.valid) {
          res.status(200).json({
            contract_version: 'keeper-report-progress-v2',
            scope,
            status: 'unknown',
            report_id: '',
            synthetic: true
          });
          return true;
        }
        const reportId = parsed.reportId;
        if (reportId) {
          res.status(200).json({
            contract_version: 'keeper-report-progress-v2',
            scope,
            status: 'unknown',
            report_id: reportId,
            synthetic: true
          });
          return true;
        }
        res.status(200).json({ status: 'idle', report_id: null, synthetic: true });
        return true;
      }
      {
        const terrariumId = req.tPaths?.terrarium?.id;
        const trustedScope = trustedReportScope(terrariumId);
        const result = buildDemoReport(req.query || {}, undefined, trustedScope);
        res.status(result.status || 200).json(result.body);
        return true;
      }
    }
    case 'explain_unavailable_and_reject_mutation':
      if (req.method === 'GET' || req.method === 'HEAD') {
        res.status(409).json(DEMO_UNAVAILABLE_PAYLOAD);
      } else {
        res.status(403).json(DEMO_REJECT_PAYLOAD);
      }
      return true;
    case 'demo_simulator_status':
      res.status(200).json(demoSimulatorStatusPayload(req));
      return true;
    case 'static_catalog_read':
      return false; // no-op: safe to serve normally, nothing to intercept
    /* istanbul ignore next -- defense-in-depth: buildPolicyEntries() is always pre-filtered to
       GENERIC_POLICY_HANDLERS before applyPolicy() is ever called, so every reachable policy
       value already has an explicit case above; this guards only against a future mismatch
       between that set and this switch. */
    default:
      return false;
  }
}

function createArcadiaScopePolicyMiddleware(deps = {}) {
  const policyGroups = deps.globalSurfacePolicies || contract.global_surface_policies || [];
  const entries = buildPolicyEntries(policyGroups).filter(entry => GENERIC_POLICY_HANDLERS.has(entry.policy));
  const isDemoId = deps.isDemoTerrariumId || isDemoTerrariumId;
  const explicitTerrariumId = deps.explicitTerrariumId || (() => null);
  const invalidTerrariumId = deps.invalidTerrariumId;
  const resolveDemoScope = deps.resolveDemoScope;
  const resolveDemoSessionPolicy = deps.resolveDemoSessionPolicy;

  return function arcadiaScopePolicyMiddleware(req, res, next) {
    if (!req.tPaths) return next();
    const policyEntry = entries.find(entry => (
      methodMatches(entry.method, req.method) && entry.matcher.test(req.path)
    ));
    const normPath = normalizePath(req.path);
    if (normPath === '/api/reports/latest' || (normPath === '/api/reports' && req.method === 'POST')) {
      res.setHeader?.('Cache-Control', 'private, no-store');
    }
    const explicit = explicitTerrariumId(req);
    if (
      policyEntry &&
      req.tPaths.demo !== true &&
      !req[REGISTERED_WEEKLY_SCOPE] &&
      explicit !== invalidTerrariumId &&
      isDemoId(explicit) &&
      resolveDemoScope
    ) {
      const demoResult = resolveDemoScope(req, res);
      if (!demoResult || !demoResult.tPaths) return;
      req.tPaths = demoResult.tPaths;
    }
    // terrarium-scoping already tags demo-scoped tPaths with `demo: true` (it resolves demo-*
    // explicit ids through lib/services/demo-scope.js before this middleware ever runs). This
    // is a defense-in-depth fallback for any tPaths that reaches here without that flag set --
    // e.g. a caller that builds tPaths directly -- so every downstream route/middleware can
    // still read req.tPaths.demo directly. Only ever assign `true`: leaving a non-demo tPaths
    // object untouched (rather than explicitly writing `demo: false`) keeps it byte-for-byte
    // identical to its pre-Arcadia shape for any consumer -- including existing tests -- that
    // serializes req.tPaths directly.
    if (!req[REGISTERED_WEEKLY_SCOPE] && req.tPaths.demo === undefined && isDemoId(req.tPaths.terrariumId)) {
      req.tPaths.demo = true;
    }
    let demoPolicyActive = req.tPaths.demo === true;
    if (policyEntry && !demoPolicyActive && resolveDemoSessionPolicy) {
      const sessionPolicy = resolveDemoSessionPolicy(req, res) || {};
      if (sessionPolicy.handled || sessionPolicy.active === true) {
        req[ARCADIA_DEMO_ACTIVE] = true;
      }
      if (sessionPolicy.handled) return;
      demoPolicyActive = sessionPolicy.active === true;
    }
    if (!demoPolicyActive) return next();
    req[ARCADIA_DEMO_ACTIVE] = true;
    if (policyEntry && applyPolicy(policyEntry.policy, req, res)) return;
    next();
  };
}

module.exports = {
  ARCADIA_DEMO_ACTIVE,
  createArcadiaScopePolicyMiddleware,
  buildPolicyEntries,
  compileRoutePattern
};
