'use strict';

const { isActiveOwner, isActiveKeeper } = require('../authorization');
const { noteError } = require('../resident-note-ledger');

function mountResidentNoteRoutes(deps, registerApp, { createResidentNotesService, createResidentNotesRouter }) {
  const { fs, path, crypto } = deps.core;
  const { localAuthEnabled, getLocalAuthService } = deps.auth;
  const { lifecycleService } = deps.services;

  function resolveScope(req, terrarium) {
    const p = req.tPaths;
    if (!p || p.terrariumId !== terrarium) throw noteError('NOTE_TERRARIUM_NOT_FOUND', 404);
    if (p.demo === true) {
      if (!p.workspaceRoot || !p.workspaceGeneration || !req.auth?.session?.id) throw noteError('NOTE_DEMO_SCOPE_REQUIRED', 403);
      deps.infrastructure.assertWorkspaceGeneration(p);
      return p;
    }
    const row = deps.registry.loadRegistry({ strict: true }).terrariums.find(item => item.id === terrarium);
    if (!row || row.role === 'reference' || p.notesDir !== path.join(deps.paths.NOTES_DIR, terrarium) ||
        p.baselineJsonFile !== path.join(p.notesDir, 'enclosure_baseline.json')) throw noteError('NOTE_TERRARIUM_NOT_FOUND', 404);
    return p;
  }

  function authorize(req, p) {
    if (!localAuthEnabled()) {
      if (p.demo) throw noteError('NOTE_FORBIDDEN', 403);
      return { kind: 'local', label: 'Local keeper' };
    }
    const auth = getLocalAuthService().sessionFromRequest(req);
    if (!auth?.user || !(isActiveOwner(auth.user) || isActiveKeeper(auth.user))) throw noteError('NOTE_FORBIDDEN', 403);
    if (p.demo && auth.session?.id !== req.auth?.session?.id) throw noteError('NOTE_FORBIDDEN', 403);
    return p.demo ? { kind: 'demo', label: 'Demo keeper' } : { kind: 'keeper', label: isActiveOwner(auth.user) ? 'Owner' : 'Keeper' };
  }

  const service = createResidentNotesService({
    fs,
    path,
    crypto,
    now: deps.dateFactory,
    loadAuthority: p => lifecycleService.load(p),
    assertRepairClearLocked: p => lifecycleService.assertRepairClearLocked(p),
    resolveScope,
    authorize,
    restoreBlocked: deps.restoreBlocked,
    installationTimezone: deps.constants.INSTALLATION_TIMEZONE,
    withDemoFence: (p, work) => deps.infrastructure.withWorkspaceLifecycleLock(p.workspaceRoot, () => {
      deps.infrastructure.assertWorkspaceGeneration(p);
      return work();
    }),
    assertWorkspaceGeneration: p => deps.infrastructure.assertWorkspaceGeneration(p),
    assertDemoQuota: (p, appendBytes) => {
      if (p.demo) {
        deps.infrastructure.assertWorkspaceGeneration(p);
        if (deps.infrastructure.directorySizeBytes(p.workspaceRoot) + appendBytes > deps.infrastructure.demoWorkspaceMaxBytes) {
          throw noteError('NOTE_DEMO_QUOTA', 413);
        }
      }
    }
  });

  registerApp(app => app.use(createResidentNotesRouter({ ...deps.routeRuntime, service })));
  return service;
}

module.exports = { mountResidentNoteRoutes };
