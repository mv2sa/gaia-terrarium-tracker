'use strict';

const path = require('path');

// Builds a tPaths object matching the shape produced by lib/services/registry.js's
// getTerrariumPaths(), scoped to a single session's demo workspace directory instead of the
// real NOTES_DIR. Consuming services/routes that were refactored to accept a resolved tPaths
// object (see docs/projects/project-arcadia.md's "resolved context refactors") work unmodified
// against this object; they never re-derive through the real registry.
function buildDemoTPaths({ workspaceRoot, terrariumId, terrarium, workspaceKey, workspaceGeneration, demoWorkspacePaths }) {
  const workspacePaths = demoWorkspacePaths(workspaceRoot, terrariumId);
  const tDir = workspacePaths.terrariumDir;
  return {
    terrariumId,
    terrarium,
    notesDir: tDir,
    configFile: path.join(tDir, 'config.json'),
    baselineFile: path.join(tDir, 'enclosure_baseline.txt'),
    baselineJsonFile: workspacePaths.baselineJsonFile,
    observationsDir: workspacePaths.observationsDir,
    photosDir: path.join(tDir, 'photos'),
    sensorsDir: workspacePaths.sensorsDir,
    timelapseOutputDir: null,
    demo: true,
    workspaceKey,
    workspaceGeneration,
    workspaceRoot
  };
}

function createDemoScopeResolver(deps) {
  const {
    demoNotesDir,
    notesDir,
    localAuthEnabled,
    deriveWorkspaceKey,
    sessionWorkspaceStatus,
    touchWorkspaceActivity,
    withWorkspaceLifecycleLock = (_workspaceRoot, fn) => Promise.resolve().then(fn),
    demoWorkspacePaths,
    fs,
    idleTtlMs,
    maxBytes,
    now = () => new Date(),
    logger = console
  } = deps;

  function failClosed(res, status, code, message) {
    res.status(status).json({ error: message, code, available: false });
    return { handled: true };
  }

  function loadTerrariumRecord(workspaceRoot, terrariumId) {
    try {
      const registryFile = demoWorkspacePaths(workspaceRoot, terrariumId).registryFile;
      const registry = JSON.parse(fs.readFileSync(registryFile, 'utf8'));
      const record = Array.isArray(registry.terrariums)
        ? registry.terrariums.find(t => t && t.id === terrariumId)
        : null;
      return record || { id: terrariumId, demo: true };
    } catch (_) {
      return { id: terrariumId, demo: true };
    }
  }

  function inspectSessionWorkspace(sessionId) {
    if (!localAuthEnabled()) {
      return {
        error: {
          status: 403,
          code: 'DEMO_REQUIRES_LOCAL_AUTH',
          message: 'Demo Mode requires Local Auth to be enabled.'
        }
      };
    }
    if (!sessionId) {
      return {
        error: {
          status: 401,
          code: 'DEMO_AUTH_REQUIRED',
          message: 'An authenticated session is required to use Demo Mode.'
        }
      };
    }

    let workspaceKey;
    try {
      workspaceKey = deriveWorkspaceKey(sessionId);
    } catch (_) {
      return {
        error: {
          status: 401,
          code: 'DEMO_AUTH_REQUIRED',
          message: 'An authenticated session is required to use Demo Mode.'
        }
      };
    }

    let status;
    try {
      status = sessionWorkspaceStatus({
        demoNotesDir,
        notesDir,
        workspaceKey,
        idleTtlMs,
        maxBytes,
        now: now()
      });
    } catch (cause) {
      logger.error && logger.error('[arcadia] Failed to resolve demo workspace status:', cause);
      return {
        error: {
          status: 500,
          code: 'DEMO_WORKSPACE_ERROR',
          message: 'Unable to resolve the demo workspace for this session.',
          cause
        }
      };
    }

    if (!status.provisioned) {
      return {
        error: {
          status: 404,
          code: 'DEMO_WORKSPACE_NOT_PROVISIONED',
          message: 'No demo workspace has been provisioned for this session. Provision one first.'
        }
      };
    }
    if (status.expired) {
      return {
        error: {
          status: 410,
          code: 'DEMO_WORKSPACE_EXPIRED',
          message: 'This demo workspace expired from inactivity. Provision a new one.'
        }
      };
    }
    if (status.oversized) {
      return {
        error: {
          status: 413,
          code: 'DEMO_WORKSPACE_OVERSIZED',
          message: 'This demo workspace exceeded its storage quota.'
        }
      };
    }
    if (!status.terrariumId) {
      return {
        error: {
          status: 404,
          code: 'DEMO_WORKSPACE_NOT_PROVISIONED',
          message: 'The demo workspace for this session has no registered terrarium.'
        }
      };
    }
    return { workspaceKey, status };
  }

  function touchResolvedWorkspace(workspaceRoot) {
    const nowDate = now();
    // Record activity UNDER the workspace lifecycle lock so it is mutually exclusive with the idle
    // sweep: the lock linearizes this bump against the sweep's own locked expiry re-check, so a sweep
    // can never delete a workspace whose fresh activity has already committed, and a bump that loses
    // the race to a delete simply fails on the removed tree. Deliberately NOT awaited by callers (the
    // request path stays synchronous); the returned promise lets tests assert the exclusion. Because
    // touchWorkspaceActivity preserves the generation, callers safely fall back to status.generation.
    return withWorkspaceLifecycleLock(workspaceRoot, () => touchWorkspaceActivity(workspaceRoot, nowDate))
      .catch(err => {
        if (logger.error) logger.error('[arcadia] Failed to record demo workspace activity:', err);
        return null;
      });
  }

  function getDemoTerrariumForSession(sessionId) {
    const inspected = inspectSessionWorkspace(sessionId);
    if (inspected.error) {
      if (inspected.error.cause) throw inspected.error.cause;
      return null;
    }
    touchResolvedWorkspace(inspected.status.workspaceRoot);
    return loadTerrariumRecord(inspected.status.workspaceRoot, inspected.status.terrariumId);
  }

  function resolvedDemoTPaths(inspected) {
    const { workspaceKey, status } = inspected;
    const { terrariumId, workspaceRoot } = status;
    const meta = touchResolvedWorkspace(workspaceRoot);
    const terrarium = loadTerrariumRecord(workspaceRoot, terrariumId);
    return buildDemoTPaths({
      workspaceRoot,
      terrariumId,
      terrarium,
      workspaceKey,
      workspaceGeneration: meta?.generation || status.generation,
      demoWorkspacePaths
    });
  }

  function inactiveSessionPolicyError(error) {
    return error.code === 'DEMO_REQUIRES_LOCAL_AUTH' ||
      error.code === 'DEMO_AUTH_REQUIRED' ||
      error.code === 'DEMO_WORKSPACE_NOT_PROVISIONED';
  }

  function resolveDemoSessionPolicy(req, res) {
    const sessionId = req.auth && req.auth.session && req.auth.session.id;
    const inspected = inspectSessionWorkspace(sessionId);
    if (inspected.error) {
      const { status, code, message } = inspected.error;
      if (inactiveSessionPolicyError(inspected.error)) return { active: false };
      return failClosed(res, status, code, message);
    }
    touchResolvedWorkspace(inspected.status.workspaceRoot);
    return { active: true };
  }

  function isActiveDemoSession(req) {
    const sessionId = req.auth && req.auth.session && req.auth.session.id;
    const inspected = inspectSessionWorkspace(sessionId);
    return !inspected.error || !inactiveSessionPolicyError(inspected.error);
  }

  function resolveActiveDemoScope(req, res) {
    const sessionId = req.auth && req.auth.session && req.auth.session.id;
    const inspected = inspectSessionWorkspace(sessionId);
    if (inspected.error) {
      const { status, code, message } = inspected.error;
      if (inactiveSessionPolicyError(inspected.error)) return { active: false };
      return failClosed(res, status, code, message);
    }
    return { active: true, tPaths: resolvedDemoTPaths(inspected) };
  }

  // Called by the terrarium-scoping middleware whenever the request's explicit terrarium id is
  // demo-* prefixed, BEFORE the real registry's resolveTerrarium()/getTerrariumPaths() fallback
  // ever runs. Every failure path here calls failClosed and returns { handled: true } with no
  // tPaths -- the caller must stop the request there. It never falls through to real storage.
  function resolveDemoScope(req, res) {
    const sessionId = req.auth && req.auth.session && req.auth.session.id;
    const inspected = inspectSessionWorkspace(sessionId);
    if (inspected.error) {
      const { status, code, message } = inspected.error;
      // A late Exit leaves the editor holding the old Demo ID. There are no
      // paths left for the scoping middleware to check against its generation.
      if (code === 'DEMO_WORKSPACE_NOT_PROVISIONED' && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) &&
          /^demo:[a-f0-9]{32}$/.test(req.headers?.['x-gaia-workspace'])) {
        return failClosed(res, 409, 'DEMO_WORKSPACE_STALE', 'The workspace changed. Reload before saving.');
      }
      return failClosed(res, status, code, message);
    }
    return { handled: true, tPaths: resolvedDemoTPaths(inspected) };
  }

  return {
    resolveDemoScope,
    resolveActiveDemoScope,
    resolveDemoSessionPolicy,
    isActiveDemoSession,
    getDemoTerrariumForSession
  };
}

module.exports = { createDemoScopeResolver, buildDemoTPaths };
