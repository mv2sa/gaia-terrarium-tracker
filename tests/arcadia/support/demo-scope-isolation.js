'use strict';

// Test-only helper that exercises the *real* per-session workspace isolation stack end to end
// against real files on disk: `lib/demo-workspace.js`'s real `deriveWorkspaceKey` /
// `provisionSessionWorkspace` / `sessionWorkspaceStatus` / `touchWorkspaceActivity` (all real,
// stable, independently unit-tested in `tests/demo-workspace-session.test.js`), composed through
// the real `lib/services/demo-scope.js` resolver (`createDemoScopeResolver`, independently
// unit-tested with mocked deps in `tests/services-demo-scope.test.js`). This file supplies real
// production functions as the resolver's deps -- not test doubles -- so the isolation this suite
// proves is the actual current on-disk contract, not a hypothetical one.
//
// Session-keyed roots are hashed and nested under `demoNotesDir` (a real sha256 of `session id`,
// per `deriveWorkspaceKey`), so callers never need to know or construct the exact on-disk path
// themselves -- only the `sessionId` they chose.

const fs = require('fs');
const {
  deriveWorkspaceKey,
  provisionSessionWorkspace: realProvisionSessionWorkspace,
  sessionWorkspaceStatus,
  sessionWorkspaceRoot,
  touchWorkspaceActivity,
  demoWorkspacePaths
} = require('../../../lib/demo-workspace');
const { createDemoScopeResolver } = require('../../../lib/services/demo-scope');
const contract = require('../../../lib/arcadia-contract.json');

// Provisions a real, independent workspace for `sessionId` under `demoNotesDir`, using the exact
// production writer (`provisionSessionWorkspace`) and the exact production key derivation
// (`deriveWorkspaceKey`). `notesDir` must be a real directory genuinely separate from
// `demoNotesDir` -- `assertDemoRootIsSeparate` (lib/demo-workspace.js) fail-closed rejects a
// call where they collide, exactly as production does. Returns the resolved workspace root.
async function provisionSessionWorkspace({ demoNotesDir, notesDir, sessionId, scenario }) {
  const workspaceKey = deriveWorkspaceKey(sessionId);
  const result = await realProvisionSessionWorkspace({ demoNotesDir, notesDir, workspaceKey, scenario });
  return result.workspaceRoot;
}

function makeResStub() {
  const res = { statusCode: null, body: null };
  res.status = code => { res.statusCode = code; return res; };
  res.json = payload => { res.body = payload; return res; };
  return res;
}

// Resolves `tPaths` for `sessionId` through the real `resolveDemoScope`, wired to the real
// session-store primitives from `lib/demo-workspace.js` (not mocks), against a workspace
// previously provisioned under `demoNotesDir` by `provisionSessionWorkspace` above.
function resolveIsolatedDemoScope({ demoNotesDir, notesDir, sessionId }) {
  const resolver = createDemoScopeResolver({
    demoNotesDir,
    notesDir,
    localAuthEnabled: () => true,
    deriveWorkspaceKey,
    sessionWorkspaceStatus,
    touchWorkspaceActivity,
    demoWorkspacePaths,
    fs,
    idleTtlMs: contract.runtime.workspace_idle_ttl_seconds * 1000,
    maxBytes: contract.runtime.workspace_max_bytes,
    now: () => new Date(),
    logger: { error: () => {} }
  });
  const req = { auth: { session: { id: sessionId } } };
  const res = makeResStub();
  const result = resolver.resolveDemoScope(req, res);
  return { ...result, statusCode: res.statusCode, body: res.body };
}

// The real, deterministic workspace root for `sessionId` under `demoNotesDir`, without
// provisioning anything -- useful for asserting isolation before a workspace exists.
function workspaceRootForSession(demoNotesDir, sessionId) {
  return sessionWorkspaceRoot(demoNotesDir, deriveWorkspaceKey(sessionId));
}

module.exports = {
  provisionSessionWorkspace,
  resolveIsolatedDemoScope,
  workspaceRootForSession
};
