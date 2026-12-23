'use strict';

const REGISTERED_WEEKLY_SCOPE = Symbol('registered weekly report scope');

// A session may have switched workspaces since the browser loaded its editor.
// The header is a precondition only: it can never select a path or grant access.
function continueInWorkspace(req, res, next) {
  const reviewed = req.headers?.['x-gaia-workspace'];
  if (reviewed !== undefined && !['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
    const paths = req.tPaths;
    const matches = paths.demo ? paths.workspaceGeneration && reviewed === `demo:${paths.workspaceGeneration}`
      : reviewed === 'real';
    if (!matches) return res.status(409).json({ code: 'DEMO_WORKSPACE_STALE', error: 'The workspace changed. Reload before saving.' });
  }
  return next();
}

// Scope demo-* requests to the caller's authenticated Demo workspace. Legacy real registrations
// with this prefix can read their weekly archive only through an explicit real-workspace request,
// an inactive Demo session and an exact registry match. Never accept a default or alias here.
function createTerrariumScopingMiddleware(deps) {
  const {
    explicitTerrariumId,
    invalidTerrariumId,
    getTerrariumPaths,
    rejectUnresolvedTerrariumScope,
    // Defaults to "always scoped" so a caller/test that never wires this dependency (predating
    // it) keeps triggering demo-scope resolution for every demo-* id, exactly like before this
    // path-exemption fix.
    isTerrariumScopedRequestPath = () => true,
    isDemoTerrariumId,
    resolveDemoScope,
    resolveActiveDemoScope
  } = deps;

  return function terrariumScopingMiddleware(req, res, next) {
    const explicit = explicitTerrariumId(req);
    if (isTerrariumScopedRequestPath(req.path) && explicit === invalidTerrariumId) {
      if (rejectUnresolvedTerrariumScope(req, res)) return;
    }
    const terrarium = explicit === invalidTerrariumId ? null : explicit;
    // Only routes that are actually terrarium-scoped (per the same predicate
    // rejectUnresolvedTerrariumScope already uses below) may trigger the authenticated demo
    // workspace resolver. Exempt paths -- e.g. /api/demo/* itself, which has its own
    // independent auth check inside lib/services/demo.js, and legacy fixture-read routes that
    // always 410 regardless of auth -- must never be gated on Local Auth/session state here.
    if (isDemoTerrariumId && resolveDemoScope && isTerrariumScopedRequestPath(req.path) && isDemoTerrariumId(terrarium)) {
      // A real registration can predate the reserved Demo prefix. Its archive and scoped Keeper AI
      // weekly/saved-review endpoints are accessible only from the real fleet after the session
      // and the explicit registry ID are verified.
      const registeredArchive = /^\/api\/reports\/?$/i.test(req.path) && ['GET', 'HEAD'].includes(req.method) &&
        req.query?.archive === 'weekly' && req.query?.workspace === 'registered';
      const registeredKeeperAi = req.query?.workspace === 'registered' &&
        /^\/api\/keeper-ai\/(?:weekly\/(?:scope|retry|enrichments\/[^/]+(?:\/evidence\/[^/]+)?)|saved-reviews(?:\/[^/]+(?:\/evidence\/[^/]+)?)?|reviews\/[^/]+\/save)\/?$/i.test(req.path);
      if ((registeredArchive || registeredKeeperAi) && resolveActiveDemoScope) {
        const session = resolveActiveDemoScope(req, res);
        if (session?.handled) return;
        if (session?.active === false) {
          if (rejectUnresolvedTerrariumScope(req, res)) return;
          const paths = getTerrariumPaths(terrarium);
          if (paths?.terrarium?.id !== terrarium || paths.demo) return res.status(404).json({ code: 'REPORT_SCOPE_UNAVAILABLE' });
          req.tPaths = paths;
          req[REGISTERED_WEEKLY_SCOPE] = true;
          return continueInWorkspace(req, res, next);
        }
      }
      const demoResult = resolveDemoScope(req, res);
      if (!demoResult || !demoResult.tPaths) return; // fail-closed response already sent
      req.tPaths = demoResult.tPaths;
      return continueInWorkspace(req, res, next);
    }
    if (resolveActiveDemoScope && isTerrariumScopedRequestPath(req.path)) {
      const activeDemo = resolveActiveDemoScope(req, res);
      if (activeDemo?.handled) return;
      if (activeDemo?.active) {
        if (!activeDemo.tPaths) return;
        req.tPaths = activeDemo.tPaths;
        return continueInWorkspace(req, res, next);
      }
    }
    const isOptInBackupHealth = ['GET', 'HEAD'].includes(req.method) &&
      /^\/api\/backup\/export\/options\/?$/i.test(req.path) &&
      (req.query?.include_health !== undefined || req.query?.include_camera_status !== undefined);
    if (isOptInBackupHealth && !isTerrariumScopedRequestPath(req.path)) {
      req.tPaths = Object.freeze({ terrarium: null });
      return next();
    }
    req.tPaths = getTerrariumPaths(terrarium);
    if (rejectUnresolvedTerrariumScope(req, res)) return;
    // A registered default can predate the reserved prefix. Only mark the
    // registry result; explicit Demo targets and session policy keep priority.
    if (explicit === null && req.tPaths?.demo === undefined && isDemoTerrariumId?.(req.tPaths?.terrariumId) &&
        req.tPaths.terrarium?.id === req.tPaths.terrariumId) {
      req.tPaths = { ...req.tPaths, demo: false };
    }
    if (!isTerrariumScopedRequestPath(req.path)) return next();
    return continueInWorkspace(req, res, next);
  };
}

module.exports = { createTerrariumScopingMiddleware, REGISTERED_WEEKLY_SCOPE };
