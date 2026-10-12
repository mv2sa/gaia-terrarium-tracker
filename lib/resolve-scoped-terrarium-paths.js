'use strict';

// Shared, stateless helper for services that historically accepted a bare terrarium id string
// and re-derived paths by calling the real registry's getTerrariumPaths(id) internally. That
// pattern silently breaks per-session demo isolation: a demo-* id is never registered in the
// real registry, so re-deriving from just the id falls through to the real default terrarium
// and reads/writes real NOTES_DIR data (see docs/projects/project-arcadia.md, PR 3).
//
// Call sites that already hold a resolved tPaths object (req.tPaths, including the demo-scoped
// tPaths built by lib/services/demo-scope.js) must pass that object straight through instead of
// re-deriving from `.terrariumId`. This helper lets a function accept either shape: a resolved
// tPaths object is detected (it always carries configFile + notesDir) and returned as-is; a bare
// id string/undefined falls back to the injected real getTerrariumPaths(), preserving existing
// non-request-scoped callers (background schedulers, terrarium CRUD seeding a brand-new real id,
// and existing unit tests that pass plain ids).
//
// Pure module (like lib/demo-mode.js / lib/llm/provenance.js) — required directly rather than
// injected; see lib/services/timelapse.js's identical precedent for lib/arcadia/asset-resolver.js.

function isResolvedTerrariumPaths(value) {
  return !!value && typeof value === 'object' &&
    typeof value.configFile === 'string' &&
    typeof value.notesDir === 'string';
}

function resolveScopedTerrariumPaths(terrariumIdOrTPaths, getTerrariumPaths) {
  if (isResolvedTerrariumPaths(terrariumIdOrTPaths)) return terrariumIdOrTPaths;
  return getTerrariumPaths(terrariumIdOrTPaths);
}

module.exports = { resolveScopedTerrariumPaths };
