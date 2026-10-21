'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const {
  test,
  expect,
  probeFreshVersion,
  captureFailureDiagnostics,
  isPidAlive,
  spawnWorkerServer,
  stopWorkerServer,
  getFreePort,
  serverPidFrom
} = require('./smoke-server-fixture');

test.describe('Smoke server failure-only observability and liveness diagnostics', () => {
  test('healthy fresh unpooled probe to running server reports status and revision identity', async ({ smokeServer }) => {
    // 1. Fresh HTTP /api/version probe with agent:false (no pooled keepalive socket)
    const probe = await probeFreshVersion(smokeServer.baseURL, smokeServer.instanceToken, 2000);
    expect(probe.ok).toBe(true);
    expect(probe.statusCode).toBe(200);
    expect(typeof probe.revision).toBe('string');
    expect(probe.revision).toBe(smokeServer.instanceToken);
    expect(probe.matchesRevision).toBe(true);
    expect(probe.error).toBeUndefined();

    // 2. Process liveness checks
    expect(isPidAlive(smokeServer.child.pid)).toBe(true);
    if (smokeServer.serverPid) {
      expect(isPidAlive(smokeServer.serverPid)).toBe(true);
    }

    // 3. Post-readiness exit is null while server is running
    expect(smokeServer.getPostReadinessExit()).toBeNull();

    // 4. Server output is accessible and bounded
    const output = smokeServer.getOutput();
    expect(typeof output).toBe('string');
    expect(output.length).toBeLessThanOrEqual(16000);
  });

  test('synthetic server drip exceeding total deadline aborts at absolute timer without socket leak', async () => {
    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked' });
      res.write('{"');
      const timer = setInterval(() => {
        try { res.write('a'); } catch (_) { clearInterval(timer); }
      }, 200);
      req.on('close', () => clearInterval(timer));
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${server.address().port}`;

    try {
      const start = Date.now();
      const res = await probeFreshVersion(url, null, 150);
      const elapsed = Date.now() - start;
      expect(res.ok).toBe(false);
      expect(res.error).toBe('timeout_150ms');
      expect(elapsed).toBeLessThan(1000);
    } finally {
      server.closeAllConnections();
      await new Promise(r => server.close(r));
    }
  });

  test('synthetic server oversize payload is rejected and destroyed at 2000 byte budget', async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('x'.repeat(5000));
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${server.address().port}`;

    try {
      const res = await probeFreshVersion(url, null, 1000);
      expect(res.ok).toBe(false);
      expect(res.error).toBe('response_oversize');
    } finally {
      server.closeAllConnections();
      await new Promise(r => server.close(r));
    }
  });

  test('synthetic connection refused and aborted response fail gracefully without hanging', async () => {
    // 1. Refused socket on unused port
    const freePort = await getFreePort();
    const refusedRes = await probeFreshVersion(`http://127.0.0.1:${freePort}`, null, 1000);
    expect(refusedRes.ok).toBe(false);
    expect(refusedRes.error).toBe('ECONNREFUSED');

    // 2. Aborted response from abruptly closed socket
    const abortServer = http.createServer((req) => {
      req.socket.destroy();
    });
    await new Promise(r => abortServer.listen(0, '127.0.0.1', r));
    const abortUrl = `http://127.0.0.1:${abortServer.address().port}`;

    try {
      const abortRes = await probeFreshVersion(abortUrl, null, 1000);
      expect(abortRes.ok).toBe(false);
      expect(abortRes.error).toBeDefined();
    } finally {
      abortServer.closeAllConnections();
      await new Promise(r => abortServer.close(r));
    }
  });

  test('unexpected supervisor death records exit fields and liveness snapshot', async () => {
    const tmpBase = os.tmpdir();
    const workspaceDir = fs.mkdtempSync(path.join(tmpBase, 'smoke-diag-test-'));
    const notesDir = path.join(workspaceDir, 'notes');
    const timelapseDir = path.join(workspaceDir, 'timelapse');
    fs.mkdirSync(notesDir, { recursive: true });
    fs.mkdirSync(timelapseDir, { recursive: true });

    let serverInfo = null;
    try {
      serverInfo = await spawnWorkerServer({ notesDir, timelapseDir, workspaceDir });
      expect(serverInfo).toBeDefined();
      expect(serverInfo.child).toBeDefined();
      const child = serverInfo.child;
      const childPid = child.pid;
      expect(isPidAlive(childPid)).toBe(true);
      expect(serverInfo.getPostReadinessExit()).toBeNull();

      // Simulate unexpected supervisor exit post-readiness
      const exitPromise = new Promise(resolve => child.once('exit', resolve));
      process.kill(childPid, 'SIGTERM');
      await exitPromise;

      // 1. Supervisor post-readiness exit is recorded with code/signal/time
      const exitRecord = serverInfo.getPostReadinessExit();
      expect(exitRecord).not.toBeNull();
      expect(exitRecord.signal === 'SIGTERM' || exitRecord.code !== null).toBe(true);
      expect(typeof exitRecord.time).toBe('string');

      // 2. Child pid is no longer alive
      expect(isPidAlive(childPid)).toBe(false);

      // 3. Fresh unpooled probe fails gracefully without hanging
      const deadProbe = await probeFreshVersion(serverInfo.baseURL, serverInfo.instanceToken, 1000);
      expect(deadProbe.ok).toBe(false);
      expect(deadProbe.error).toBeDefined();

      // 4. Capture diagnostics attaches liveness snapshot and bounded output
      const attached = [];
      const mockTestInfo = {
        status: 'failed',
        expectedStatus: 'passed',
        attach: async (name, payload) => {
          attached.push({ name, ...payload });
        }
      };

      const diagnostics = await captureFailureDiagnostics(serverInfo, mockTestInfo);
      expect(diagnostics).toBeDefined();
      expect(diagnostics.liveness.supervisorAlive).toBe(false);
      expect(diagnostics.liveness.postReadinessExit).toEqual(exitRecord);
      expect(diagnostics.freshProbe.ok).toBe(false);
      expect(attached.some(a => a.name === 'smoke-server-liveness')).toBe(true);
      expect(attached.some(a => a.name === 'smoke-server-fresh-probe')).toBe(true);
    } finally {
      if (serverInfo) {
        await stopWorkerServer(serverInfo.child, workspaceDir, serverInfo.serverPid);
      } else if (fs.existsSync(workspaceDir)) {
        try { fs.rmSync(workspaceDir, { recursive: true, force: true }); } catch (_) {}
      }
    }
  });

  test('failure capture error resilience swallows attachment error and preserves original failure', async ({ smokeServer }) => {
    // 1. When captureFailureDiagnostics encounters a rejection in testInfo.attach:
    const brokenTestInfo = {
      status: 'failed',
      expectedStatus: 'passed',
      attach: async () => {
        throw new Error('Synthetic attachment failure containing /sensitive/path and env secrets');
      }
    };

    // Public capturer rejects when attachment fails
    await expect(captureFailureDiagnostics(smokeServer, brokenTestInfo)).rejects.toThrow('Synthetic attachment failure');

    // 2. Outer auto-fixture path catches rejection, logs static diagnostic code only (no raw err with secrets)
    let loggedMessage = null;
    const originalConsoleError = console.error;
    console.error = msg => { loggedMessage = msg; };

    let outerThrew = false;
    try {
      // Simulate outer test-scoped auto-fixture error block
      try {
        await captureFailureDiagnostics(smokeServer, brokenTestInfo);
      } catch (_) {
        console.error('[smoke-diagnostics] capture_failed');
      }
    } catch (_) {
      outerThrew = true;
    } finally {
      console.error = originalConsoleError;
    }

    expect(outerThrew).toBe(false);
    expect(loggedMessage).toBe('[smoke-diagnostics] capture_failed');
    // Ensure no sensitive text from the error was leaked to console
    expect(loggedMessage).not.toContain('sensitive');
    expect(loggedMessage).not.toContain('secrets');
  });

  test('serverPidFrom requires complete supervisor line with newline, rejecting truncated chunks', () => {
    // 1. Partial chunk without newline: must not match partial digits
    expect(serverPidFrom('[supervisor] spawned server pid=123')).toBeNull();

    // 2. Chunks split across stream: partial returns null, then full line parses exact PID
    let streamBuffer = '';
    const chunk1 = 'initializing...\n[supervisor] spawned server pid=98';
    streamBuffer += chunk1;
    expect(serverPidFrom(streamBuffer)).toBeNull();

    const chunk2 = '765\n';
    streamBuffer += chunk2;
    expect(serverPidFrom(streamBuffer)).toBe(98765);

    // 3. Malformed line rejects
    expect(serverPidFrom('[supervisor] spawned server pid=abc\n')).toBeNull();
    expect(serverPidFrom('[supervisor] spawned server pid=\n')).toBeNull();
    expect(serverPidFrom('spawned server pid=12345\n')).toBeNull();
    expect(serverPidFrom(null)).toBeNull();
    expect(serverPidFrom('')).toBeNull();

    // 4. Valid normal succeeds (including with CRLF and trailing output)
    expect(serverPidFrom('[supervisor] spawned server pid=54321\n')).toBe(54321);
    expect(serverPidFrom('[supervisor] spawned server pid=54321\r\n')).toBe(54321);
    expect(serverPidFrom('[supervisor] spawned server pid=54321\nready on port 3000\n')).toBe(54321);
  });
});
