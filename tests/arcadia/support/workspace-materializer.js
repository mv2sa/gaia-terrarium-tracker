'use strict';

// Test-only helper that materializes a `buildArcadiaScenario()` result into a throwaway
// filesystem workspace using the exact same production writer every other Arcadia surface uses
// (`lib/demo-workspace.js`'s `demoWorkspacePaths()` + `lib/arcadia/materialize-workspace.js`'s
// `materializeArcadiaScenario()`). Never re-implements materialization -- only wraps it with a
// per-call temp root, timing, and cleanup so tests can provision/inspect/discard a workspace
// without colliding with each other or with the demo-workspace/materializer suites' own fixtures.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { demoWorkspacePaths } = require('../../../lib/demo-workspace');
const { materializeArcadiaScenario } = require('../../../lib/arcadia/materialize-workspace');

function tempWorkspaceRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'arcadia-testkit-workspace-'));
}

// Materializes `scenario` into a fresh temp root and returns everything a test needs to inspect
// it: the resolved `paths`, every absolute file path written, how long materialization took, and
// a `cleanup()` to remove the root afterward. Callers are responsible for calling `cleanup()`
// (typically from `afterEach`) so temp directories never accumulate across a test run.
function materializeToTempWorkspace(scenario) {
  const root = tempWorkspaceRoot();
  const terrariumId = scenario.registry.default_terrarium;
  const paths = demoWorkspacePaths(root, terrariumId);
  const startedAt = Date.now();
  const { files } = materializeArcadiaScenario(paths, scenario);
  const elapsedMs = Date.now() - startedAt;
  return {
    root,
    paths,
    files,
    elapsedMs,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true })
  };
}

// Walks `root` and reports the pristine-workspace stats the contract budgets care about: total
// file count and total byte size. Deliberately counts every file under the root (not just the
// ones `materializeArcadiaScenario` happened to return), so it also catches anything an atomic
// reset left behind.
function workspaceStats(root) {
  let fileCount = 0;
  let totalBytes = 0;
  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const entryPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(entryPath);
      } else if (entry.isFile()) {
        fileCount += 1;
        totalBytes += fs.statSync(entryPath).size;
      }
    }
  }
  return { fileCount, totalBytes };
}

module.exports = {
  materializeToTempWorkspace,
  workspaceStats,
  demoWorkspacePaths
};
