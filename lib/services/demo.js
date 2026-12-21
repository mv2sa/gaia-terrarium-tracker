'use strict';

class DemoScopeError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'DemoScopeError';
    this.status = status;
    this.code = code;
  }
}

function createDemoService(deps) {
  const {
    demoNotesDir,
    notesDir,
    localAuthEnabled,
    deriveWorkspaceKey,
    provisionSessionWorkspace,
    deleteSessionWorkspace,
    sessionWorkspaceStatus,
    buildDemoFixtures,
    describeArcadiaFixtures,
    idleTtlMs,
    maxBytes,
    now = () => new Date()
  } = deps;

  function requireSessionWorkspaceKey(req) {
    if (!localAuthEnabled()) {
      throw new DemoScopeError(403, 'DEMO_REQUIRES_LOCAL_AUTH', 'Demo Mode requires Local Auth to be enabled.');
    }
    const sessionId = req?.auth?.session?.id;
    if (!sessionId) {
      throw new DemoScopeError(401, 'DEMO_AUTH_REQUIRED', 'An authenticated session is required to use Demo Mode.');
    }
    try {
      return deriveWorkspaceKey(sessionId);
    } catch (_) {
      throw new DemoScopeError(401, 'DEMO_AUTH_REQUIRED', 'An authenticated session is required to use Demo Mode.');
    }
  }

  function getDemoStatus(req) {
    const workspaceKey = requireSessionWorkspaceKey(req);
    return sessionWorkspaceStatus({
      demoNotesDir,
      notesDir,
      workspaceKey,
      idleTtlMs,
      maxBytes,
      now: now()
    });
  }

  async function provisionDemo(req) {
    const workspaceKey = requireSessionWorkspaceKey(req);
    return provisionSessionWorkspace({
      demoNotesDir,
      notesDir,
      workspaceKey,
      expectedGeneration: req.headers?.['x-gaia-demo-generation'] ?? null,
      scenario: buildDemoFixtures({ anchorDate: req?.body?.anchorDate }),
      maxBytes
    });
  }

  function resetDemo(req) {
    return provisionDemo(req);
  }

  async function deleteDemo(req) {
    const workspaceKey = requireSessionWorkspaceKey(req);
    return deleteSessionWorkspace({ demoNotesDir, notesDir, workspaceKey,
      expectedGeneration: req.headers?.['x-gaia-demo-generation'] ?? null });
  }

  function getDemoFixtures(req) {
    requireSessionWorkspaceKey(req);
    return describeArcadiaFixtures();
  }

  return {
    getDemoStatus,
    provisionDemo,
    resetDemo,
    deleteDemo,
    getDemoFixtures
  };
}

module.exports = { DemoScopeError, createDemoService };
