'use strict';

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { test, expect } = require('@playwright/test');
const {
  getFreePort,
  spawnSingleAttempt,
  spawnWorkerServer,
  stopWorkerServer
} = require('./smoke-server-fixture');

test.describe('Smoke server port collision and identity verification', () => {
  let competingServer;
  let competingPort;
  let tempWorkspace;
  let notesDir;
  let timelapseDir;

  test.beforeEach(async () => {
    competingServer = http.createServer((req, res) => {
      if (req.url === '/api/version') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ revision: 'competing-foreign-token' }));
      } else {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('foreign server');
      }
    });

    await new Promise(resolve => competingServer.listen(0, '127.0.0.1', resolve));
    competingPort = competingServer.address().port;

    const tmpBase = os.tmpdir();
    tempWorkspace = fs.mkdtempSync(path.join(tmpBase, 'smoke-collision-test-'));
    notesDir = path.join(tempWorkspace, 'notes');
    timelapseDir = path.join(tempWorkspace, 'timelapse');
    fs.mkdirSync(notesDir, { recursive: true });
    fs.mkdirSync(timelapseDir, { recursive: true });
  });

  test.afterEach(async () => {
    if (competingServer) {
      competingServer.closeAllConnections();
      await new Promise(resolve => competingServer.close(resolve));
      competingServer = null;
    }
    if (tempWorkspace && fs.existsSync(tempWorkspace)) {
      try {
        fs.rmSync(tempWorkspace, { recursive: true, force: true });
      } catch (_) {}
    }
  });

  test('spawnSingleAttempt rejects on port collision and does not accept competing server', async () => {
    const baseURL = `http://127.0.0.1:${competingPort}`;

    await expect(
      spawnSingleAttempt({
        port: competingPort,
        baseURL,
        notesDir,
        timelapseDir,
        workspaceDir: tempWorkspace
      })
    ).rejects.toThrow(/exited prematurely|EADDRINUSE/);
  });

  test('spawnWorkerServer retries after a forced collision and binds to a different port', async () => {
    const offered = [];
    const getPort = async () => {
      // First attempt is forced onto the competing server's port.
      const port = offered.length === 0 ? competingPort : await getFreePort();
      offered.push(port);
      return port;
    };
    const serverInfo = await spawnWorkerServer({
      notesDir,
      timelapseDir,
      workspaceDir: tempWorkspace,
      getPort
    });

    try {
      expect(offered[0]).toBe(competingPort);
      expect(offered.length).toBeGreaterThanOrEqual(2);
      expect(serverInfo.port).not.toBe(competingPort);
      expect(serverInfo.child.exitCode).toBeNull();

      const versionRes = await fetch(`${serverInfo.baseURL}/api/version`, { signal: AbortSignal.timeout(2000) });
      expect(versionRes.status).toBe(200);
      const data = await versionRes.json();
      expect(data.revision).toMatch(/^smoke-/);
    } finally {
      await stopWorkerServer(serverInfo.child, tempWorkspace, serverInfo.serverPid);
    }
  });
});
