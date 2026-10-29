'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  test: base,
  expect,
  spawnWorkerServer,
  stopWorkerServer,
  safeRemoveWorkspace
} = require('./smoke-server-fixture');

// Child spec for nested Playwright runner diagnostic and sanitization proof.
// Must be guarded so it skips during ordinary smoke runs when not explicitly invoked by parent test.
const isInvokedByParent = Boolean(process.env.SMOKE_STARTUP_FAILURE_CHILD_INVOCATION);

const INJECTED_INVALID_SOURCE_VALUE = 'invalid-source-sentinel-value-12345';
const INJECTED_SECRET_PATH = '/sensitive/internal/keys/token.json';
const INJECTED_SECRET_CREDENTIAL = 'super-secret-credential-sentinel-abcdef';

// Test-local fixture extending the base smoke test that launches the standard server
// configured with fixed invalid configuration (SENSOR_HISTORY_SOURCE) and secret sentinels.
const test = base.extend({
  smokeServer: [async ({}, use, workerInfo) => {
    const tmpBase = os.tmpdir();
    const workspaceDir = fs.mkdtempSync(path.join(tmpBase, `smoke-child-worker-${workerInfo?.workerIndex || 0}-`));
    const notesDir = path.join(workspaceDir, 'notes');
    const timelapseDir = path.join(workspaceDir, 'timelapse');
    fs.mkdirSync(notesDir, { recursive: true });
    fs.mkdirSync(timelapseDir, { recursive: true });

    let serverInfo;
    try {
      serverInfo = await spawnWorkerServer({
        notesDir,
        timelapseDir,
        workspaceDir,
        env: {
          SENSOR_HISTORY_SOURCE: INJECTED_INVALID_SOURCE_VALUE,
          SECRET_PATH_SENTINEL: INJECTED_SECRET_PATH,
          SECRET_CREDENTIAL_SENTINEL: INJECTED_SECRET_CREDENTIAL
        },
        totalBudgetMs: 5000
      });
    } catch (err) {
      safeRemoveWorkspace(workspaceDir, 'smoke-');
      throw err;
    }

    try {
      await use(serverInfo);
    } finally {
      await stopWorkerServer(serverInfo.child, workspaceDir, serverInfo.serverPid);
    }
  }, { scope: 'worker', auto: true }]
});

test.describe('Smoke startup failure child fixture test', () => {
  test.skip(!isInvokedByParent, 'Skipped outside parent nested failure diagnostic proof test');

  test('fails during fixture setup with sanitized diagnostic and without leaking sentinels', async ({ smokeServer }) => {
    // When invoked by parent, fixed invalid configuration causes startup failure before ready.
    // The test-local smokeServer worker fixture throws during setup, so test body is never reached.
    expect(smokeServer).toBeDefined();
  });
});
