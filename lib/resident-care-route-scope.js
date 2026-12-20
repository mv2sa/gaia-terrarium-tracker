'use strict';

const { isActiveOwner, isActiveKeeper } = require('./authorization');
const { measurementError } = require('./resident-measurement-core');

function createResidentCareRouteScope({ deps, prefix = 'CARE' }) {
  const { path } = deps.core;
  const { localAuthEnabled, getLocalAuthService } = deps.auth;
  // A browser download is bound to the history it came from. Keep the
  // precondition local to this request, even if the path object is shared.
  const expectedEpoch = Symbol('expectedEpoch');
  function bindRevision(req, p) {
    const epoch = req.query?.context_epoch;
    return epoch === undefined ? p : { ...p, [expectedEpoch]: epoch };
  }
  function loadAuthority(p) {
    // Called by the shared measurement scope fence under the baseline lock,
    // after repair and authorization checks, before any ledger is read.
    const authority = deps.services.lifecycleService.load(p);
    const expected = p[expectedEpoch];
    if (expected !== undefined && (typeof expected !== 'string' || !expected || expected !== authority?.context_epoch)) {
      throw measurementError(prefix, 'EPOCH_CONFLICT', 409);
    }
    return authority;
  }

  function resolveScope(req, terrarium) {
    const p = req.tPaths;
    if (!p || p.terrariumId !== terrarium) {
      throw measurementError(prefix, 'TERRARIUM_NOT_FOUND', 404);
    }
    if (p.demo === true) {
      if (!p.workspaceRoot || !p.workspaceGeneration || !req.auth?.session?.id) {
        throw measurementError(prefix, 'DEMO_SCOPE_REQUIRED', 403);
      }
      deps.infrastructure.assertWorkspaceGeneration(p);
      return bindRevision(req, p);
    }
    const row = deps.registry.loadRegistry({ strict: true }).terrariums.find(item => item.id === terrarium);
    if (!row || row.role === 'reference' || p.notesDir !== path.join(deps.paths.NOTES_DIR, terrarium) ||
        p.baselineJsonFile !== path.join(p.notesDir, 'enclosure_baseline.json')) {
      throw measurementError(prefix, 'TERRARIUM_NOT_FOUND', 404);
    }
    return bindRevision(req, p);
  }

  function authorize(req, p) {
    if (!localAuthEnabled()) {
      if (p.demo) throw measurementError(prefix, 'FORBIDDEN', 403);
      return { kind: 'local', label: 'Local keeper' };
    }
    const auth = getLocalAuthService().sessionFromRequest(req);
    if (!auth?.user || !(isActiveOwner(auth.user) || isActiveKeeper(auth.user))) {
      throw measurementError(prefix, 'FORBIDDEN', 403);
    }
    if (p.demo && auth.session?.id !== req.auth.session.id) {
      throw measurementError(prefix, 'FORBIDDEN', 403);
    }
    return p.demo
      ? { kind: 'demo', label: 'Demo keeper' }
      : { kind: 'keeper', label: isActiveOwner(auth.user) ? 'Owner' : 'Keeper' };
  }

  function withDemoFence(p, work) {
    return deps.infrastructure.withWorkspaceLifecycleLock(p.workspaceRoot, () => {
      deps.infrastructure.assertWorkspaceGeneration(p);
      if (deps.infrastructure.directorySizeBytes(p.workspaceRoot) + 16384 > deps.infrastructure.demoWorkspaceMaxBytes) {
        throw measurementError(prefix, 'DEMO_QUOTA', 413);
      }
      return work();
    });
  }

  return { resolveScope, authorize, withDemoFence, loadAuthority };
}

module.exports = { createResidentCareRouteScope };
