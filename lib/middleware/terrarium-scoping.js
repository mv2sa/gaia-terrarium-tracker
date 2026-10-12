'use strict';

// Project Arcadia PR 3: a request whose explicit terrarium id is demo-* prefixed must NEVER
// fall through to the real registry's getTerrariumPaths()/resolveTerrarium() below -- that
// fallback resolves any unregistered id (every demo-* id) to the real default terrarium, which
// would silently read/write real NOTES_DIR data for what looks like a demo request. So the
// demo-scope resolver (lib/services/demo-scope.js) is consulted first and, when the explicit id
// is demo-*, owns the entire outcome: on success it returns an already-scoped, already
// `demo: true`-tagged tPaths object built from the caller's authenticated session workspace; on
// any failure (missing auth, missing/expired/oversized workspace, ...) it writes the fail-closed
// HTTP response itself and this middleware must stop right there, before ever calling the real
// getTerrariumPaths().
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
      const demoResult = resolveDemoScope(req, res);
      if (!demoResult || !demoResult.tPaths) return; // fail-closed response already sent
      req.tPaths = demoResult.tPaths;
      return next();
    }
    if (resolveActiveDemoScope && isTerrariumScopedRequestPath(req.path)) {
      const activeDemo = resolveActiveDemoScope(req, res);
      if (activeDemo?.handled) return;
      if (activeDemo?.active) {
        if (!activeDemo.tPaths) return;
        req.tPaths = activeDemo.tPaths;
        return next();
      }
    }
    req.tPaths = getTerrariumPaths(terrarium);
    if (rejectUnresolvedTerrariumScope(req, res)) return;
    next();
  };
}

module.exports = { createTerrariumScopingMiddleware };
