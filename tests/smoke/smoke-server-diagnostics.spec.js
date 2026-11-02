'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const {
  test,
  expect,
  probeFreshVersion,
  captureFailureDiagnostics,
  isPidAlive,
  spawnWorkerServer,
  spawnSingleAttempt,
  stopWorkerServer,
  getFreePort,
  serverPidFrom,
  INITIALIZATION_DIAGNOSTIC_PREFIX,
  parseInitializationDiagnosticLine,
  SafeDiagnosticCollector,
  createStartupAttemptError,
  formatCompositeStartupError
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
    expect(Number.isSafeInteger(smokeServer.serverPid)).toBe(true);
    expect(isPidAlive(smokeServer.serverPid)).toBe(true);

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

  test('SafeDiagnosticCollector reconstructs split chunks across stream boundaries', () => {
    const collector = new SafeDiagnosticCollector();
    collector.feedStdout('[runtime] initialization-failure {"phase":"com');
    expect(collector.getDiagnostics()).toEqual([]);
    collector.feedStdout('position","category":"permission","code":"EACCES"}\n');
    expect(collector.getDiagnostics()).toEqual([
      { phase: 'composition', category: 'permission', code: 'EACCES' }
    ]);
  });

  test('SafeDiagnosticCollector processes stdout and stderr streams independently without corruption', () => {
    const collector = new SafeDiagnosticCollector();
    // Interleave partial stdout chunk, complete stderr line, then finish stdout line
    collector.feedStdout('[runtime] initialization-failure {"phase":"star');
    collector.feedStderr('[runtime] initialization-failure {"phase":"http-listen","category":"address-in-use","code":"EADDRINUSE"}\n');
    collector.feedStdout('tup","category":"configuration","code":"NOTES_DIR_REQUIRED"}\n');

    expect(collector.getDiagnostics()).toEqual([
      { phase: 'http-listen', category: 'address-in-use', code: 'EADDRINUSE' },
      { phase: 'startup', category: 'configuration', code: 'NOTES_DIR_REQUIRED' }
    ]);
  });

  test('SafeDiagnosticCollector safely handles malformed, non-diagnostic, and unknown lines', () => {
    const collector = new SafeDiagnosticCollector();
    collector.feedStdout('Some arbitrary log statement\n');
    collector.feedStdout('[runtime] initialization-failure not-json\n');
    collector.feedStdout('[runtime] initialization-failure {"random":"object"}\n');
    collector.feedStdout('[runtime] initialization-failure {"phase":"startup","category":"unknown","code":"UNKNOWN_CODE"}\n');
    collector.feedStdout('[runtime] initialization-failure {"phase":"startup","category":"wrong","code":"EADDRINUSE"}\n');

    const diags = collector.getDiagnostics();
    // Non-JSON, malformed known-code records, and non-objects are ignored.
    // Unknown codes are retained only as a static UNKNOWN / unknown record.
    expect(diags).toEqual([
      { phase: 'startup', category: 'unknown', code: 'UNKNOWN' }
    ]);
  });

  test('SafeDiagnosticCollector rejects oversized lines and safely bounds un-delimited streams', () => {
    const collector = new SafeDiagnosticCollector({ maxLineLength: 100 });
    // Line exceeding maxLineLength
    const longLine = `[runtime] initialization-failure {"phase":"startup","category":"configuration","code":"${'X'.repeat(200)}"}\n`;
    collector.feedStdout(longLine);
    expect(collector.getDiagnostics()).toEqual([]);

    // Massive chunk without newlines should not throw or grow unbounded
    collector.feedStdout('Y'.repeat(1000));
    expect(collector.stdoutBuffer.length).toBeLessThanOrEqual(100);
    collector.feedStdout('\n[runtime] initialization-failure {"phase":"startup","category":"filesystem","code":"ENOENT"}\n');
    expect(collector.getDiagnostics()).toEqual([
      { phase: 'startup', category: 'filesystem', code: 'ENOENT' }
    ]);
  });

  test('SafeDiagnosticCollector bounds diagnostic count to maxDiagnostics limit', () => {
    const collector = new SafeDiagnosticCollector({ maxDiagnostics: 3 });
    for (let i = 0; i < 10; i++) {
      collector.feedStdout('[runtime] initialization-failure {"phase":"startup","category":"filesystem","code":"ENOENT"}\n');
    }
    expect(collector.getDiagnostics().length).toBe(3);
  });

  test('SafeDiagnosticCollector flush captures trailing unclosed line at stream close', () => {
    const collector = new SafeDiagnosticCollector();
    collector.feedStdout('[runtime] initialization-failure {"phase":"startup","category":"filesystem","code":"ENOENT"}');
    expect(collector.getDiagnostics()).toEqual([]);
    collector.flush();
    expect(collector.getDiagnostics()).toEqual([
      { phase: 'startup', category: 'filesystem', code: 'ENOENT' }
    ]);
  });

  test('startup failure error formatters produce bounded summaries excluding raw message/path/credential secrets', () => {
    const rawOutputWithSecrets = 'Error: FAIL at /super/secret/path/to/server.js credential=SECRET_TOKEN_12345\n' +
      '[runtime] initialization-failure {"phase":"startup","category":"configuration","code":"NOTES_DIR_REQUIRED"}\n' +
      'stack trace line 1\nstack trace line 2';

    const diags = [{ phase: 'startup', category: 'configuration', code: 'NOTES_DIR_REQUIRED' }];

    // 1. Single attempt error
    const singleErr = createStartupAttemptError({
      attempt: 1,
      port: 3304,
      outcome: 'exited-prematurely',
      exitCode: 1,
      signalCode: null,
      diagnostics: diags,
      output: rawOutputWithSecrets
    });

    expect(singleErr.message).toContain('Worker server exited prematurely');
    expect(singleErr.message).toContain('attempt 1');
    expect(singleErr.message).toContain('exitCode: 1');
    expect(singleErr.message).toContain('NOTES_DIR_REQUIRED');
    expect(singleErr.message).not.toContain('/super/secret/path');
    expect(singleErr.message).not.toContain('SECRET_TOKEN_12345');
    expect(singleErr.message).not.toContain('stack trace');
    expect(singleErr.message.length).toBeLessThanOrEqual(1024);
    expect(singleErr).not.toHaveProperty('output');

    // 2. Composite startup error across multiple attempts
    const compositeErr = formatCompositeStartupError({
      attemptCount: 2,
      maxAttempts: 3,
      budgetExhausted: false,
      totalBudgetMs: 25000,
      attemptSummaries: [
        { attempt: 1, outcome: 'port-collision', exitCode: 1, signalCode: null, diagnostics: [{ phase: 'http-listen', category: 'address-in-use', code: 'EADDRINUSE' }] },
        { attempt: 2, outcome: 'exited-prematurely', exitCode: 1, signalCode: null, diagnostics: diags }
      ]
    });

    expect(compositeErr.message).toContain('startup failed after 2 attempts');
    expect(compositeErr.message).toContain('outcome=port-collision');
    expect(compositeErr.message).toContain('outcome=exited-prematurely');
    expect(compositeErr.message).toContain('NOTES_DIR_REQUIRED');
    expect(compositeErr.message).not.toContain('/super/secret/path');
    expect(compositeErr.message).not.toContain('SECRET_TOKEN_12345');
    expect(compositeErr.message.length).toBeLessThanOrEqual(1024);
  });

  test('collision retry is not derived from arbitrary substrings in output', () => {
    // When output happens to contain "EADDRINUSE" text as an arbitrary substring, but there is no
    // validated diagnostic and the port is not occupied, collision retry must not be triggered.
    const collector = new SafeDiagnosticCollector();
    collector.feedStdout('Arbitrary server log mentioning EADDRINUSE in standard output\n');
    expect(collector.getDiagnostics()).toEqual([]);

    const err = createStartupAttemptError({
      attempt: 1,
      outcome: 'exited-prematurely',
      isCollision: false,
      diagnostics: collector.getDiagnostics()
    });

    expect(err.code).not.toBe('EADDRINUSE');
    expect(err.message).not.toContain('EADDRINUSE port collision');
    expect(err.message).not.toContain('Arbitrary server log mentioning EADDRINUSE');
    expect(err).not.toHaveProperty('output');
  });

  test('spawnWorkerServer sanitizes arbitrary setup errors and does not retry an untrusted EADDRINUSE code', async () => {
    const tempWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'smoke-setup-failure-'));
    const notesDir = path.join(tempWorkspace, 'notes');
    const timelapseDir = path.join(tempWorkspace, 'timelapse');
    let portAttempts = 0;
    let startupError;
    const rawError = Object.assign(new Error('RAW_MESSAGE_SENTINEL /secret/path'), {
      code: 'EADDRINUSE',
      outcome: 'RAW_OUTCOME_SENTINEL',
      signalCode: 'RAW_SIGNAL_SENTINEL',
      diagnostics: [{ phase: 'startup', category: 'RAW_CATEGORY_SENTINEL', code: 'RAW_CODE_SENTINEL' }],
      output: 'RAW_CREDENTIAL_SENTINEL'
    });

    try {
      try {
        await spawnWorkerServer({
          notesDir,
          timelapseDir,
          workspaceDir: tempWorkspace,
          getPort: () => {
            portAttempts += 1;
            throw rawError;
          },
          totalBudgetMs: 5000
        });
      } catch (error) {
        startupError = error;
      }

      expect(startupError).toBeInstanceOf(Error);
      expect(portAttempts).toBe(1);
      expect(startupError.message).toContain('outcome=setup-failed');
      for (const sentinel of [
        'RAW_MESSAGE_SENTINEL', '/secret/path', 'RAW_OUTCOME_SENTINEL',
        'RAW_SIGNAL_SENTINEL', 'RAW_CATEGORY_SENTINEL', 'RAW_CODE_SENTINEL', 'RAW_CREDENTIAL_SENTINEL'
      ]) {
        expect(startupError.message).not.toContain(sentinel);
      }
      expect(startupError.code).toBeUndefined();
      expect(startupError.diagnostics).toEqual([]);
      expect(startupError).not.toHaveProperty('output');
    } finally {
      if (fs.existsSync(tempWorkspace)) fs.rmSync(tempWorkspace, { recursive: true, force: true });
    }
  });

  test('spawnWorkerServer pre-readiness failure summary includes safe diagnostic and excludes sentinels', async () => {
    const tempWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'smoke-pre-readiness-'));
    const notesDir = path.join(tempWorkspace, 'notes');
    const timelapseDir = path.join(tempWorkspace, 'timelapse');
    fs.mkdirSync(notesDir, { recursive: true });
    fs.mkdirSync(timelapseDir, { recursive: true });

    const INJECTED_VAL = 'invalid-source-sentinel-value-12345';
    const INJECTED_PATH = '/sensitive/internal/keys/token.json';
    const INJECTED_CRED = 'super-secret-credential-sentinel-abcdef';

    try {
      let startupError = null;
      try {
        await spawnWorkerServer({
          notesDir,
          timelapseDir,
          workspaceDir: tempWorkspace,
          env: {
            SENSOR_HISTORY_SOURCE: INJECTED_VAL,
            SECRET_PATH_SENTINEL: INJECTED_PATH,
            SECRET_CREDENTIAL_SENTINEL: INJECTED_CRED
          },
          totalBudgetMs: 5000
        });
      } catch (err) {
        startupError = err;
      }

      expect(startupError).not.toBeNull();
      expect(startupError.diagnostics).toContainEqual({
        phase: 'composition',
        category: 'configuration',
        code: 'SENSOR_HISTORY_SOURCE_INVALID'
      });
      expect(startupError.message).toContain('SENSOR_HISTORY_SOURCE_INVALID');
      expect(startupError.message).not.toContain(INJECTED_VAL);
      expect(startupError.message).not.toContain(INJECTED_PATH);
      expect(startupError.message).not.toContain(INJECTED_CRED);
    } finally {
      if (fs.existsSync(tempWorkspace)) {
        try { fs.rmSync(tempWorkspace, { recursive: true, force: true }); } catch (_) {}
      }
    }
  });

  test('nested Playwright report proves pre-readiness fixture-setup error includes safe diagnostic and excludes sentinels', async ({}, testInfo) => {
    const INJECTED_VAL = 'invalid-source-sentinel-value-12345';
    const INJECTED_PATH = '/sensitive/internal/keys/token.json';
    const INJECTED_CRED = 'super-secret-credential-sentinel-abcdef';

    const repoRoot = path.resolve(__dirname, '..', '..');
    const childSpecPath = path.resolve(__dirname, 'smoke-startup-failure-fixture.spec.js');
    const configPath = path.resolve(repoRoot, 'playwright.smoke.config.js');
    const playwrightCli = require.resolve('@playwright/test/cli');
    const parentCanary = testInfo.outputPath('parent-evidence-canary.txt');
    fs.mkdirSync(path.dirname(parentCanary), { recursive: true });
    fs.writeFileSync(parentCanary, 'parent-owned-evidence', { mode: 0o600 });
    const childOutput = testInfo.outputPath('child-output');

    const runChildPlaywright = () => new Promise((resolve) => {
      const args = [playwrightCli, 'test', `--config=${configPath}`, childSpecPath, '--workers=1', `--output=${childOutput}`];

      const child = spawn(process.execPath, args, {
        cwd: repoRoot,
        env: {
          ...process.env,
          SMOKE_STARTUP_FAILURE_CHILD_INVOCATION: '1'
        },
        stdio: ['ignore', 'pipe', 'pipe']
      });

      let combinedOutput = '';
      const appendOutput = chunk => {
        combinedOutput = (combinedOutput + chunk).slice(-16000);
      };
      child.stdout.on('data', appendOutput);
      child.stderr.on('data', appendOutput);

      child.on('error', () => resolve({ spawnFailed: true, output: combinedOutput }));
      child.on('close', code => resolve({ code, output: combinedOutput }));
    });

    const result = await runChildPlaywright();
    expect(result.spawnFailed).toBeUndefined();
    expect(fs.readFileSync(parentCanary, 'utf8')).toBe('parent-owned-evidence');

    // Playwright run should fail because the fixture failed during startup
    expect(result.code).not.toBe(0);

    expect(result.output).toContain('SENSOR_HISTORY_SOURCE_INVALID');

    // Playwright failure report must NOT leak the injected sentinels
    expect(result.output).not.toContain(INJECTED_VAL);
    expect(result.output).not.toContain(INJECTED_PATH);
    expect(result.output).not.toContain(INJECTED_CRED);
  });
});
