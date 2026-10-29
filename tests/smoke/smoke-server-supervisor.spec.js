'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawn } = require('child_process');
const { test, expect } = require('@playwright/test');
const { getFreePort } = require('./smoke-server-fixture');

const repoRoot = path.resolve(__dirname, '..', '..');
const supervisorScript = require.resolve('./smoke-server-supervisor');

async function waitForPidGone(pid, timeoutMs = 10000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      process.kill(pid, 0);
      await new Promise(r => setTimeout(r, 50));
    } catch (err) {
      if (err.code === 'ESRCH') return true;
      throw err;
    }
  }
  throw new Error(`Process ${pid} did not exit within ${timeoutMs}ms`);
}

async function waitForPathGone(filePath, timeoutMs = 10000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (!fs.existsSync(filePath)) return true;
    await new Promise(r => setTimeout(r, 50));
  }
  throw new Error(`Path ${filePath} was not removed within ${timeoutMs}ms`);
}

async function waitForCondition(conditionFn, timeoutMs = 10000, intervalMs = 50) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await conditionFn()) return true;
    await new Promise(r => setTimeout(r, intervalMs));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

test.describe('Smoke server supervisor orphan prevention and lifecycle', () => {
  let spawnedPids;
  let tempWorkspace;
  let notesDir;
  let timelapseDir;

  test.beforeEach(() => {
    spawnedPids = [];
    const tmpBase = os.tmpdir();
    tempWorkspace = fs.mkdtempSync(path.join(tmpBase, 'smoke-sup-test-'));
    notesDir = path.join(tempWorkspace, 'notes');
    timelapseDir = path.join(tempWorkspace, 'timelapse');
    fs.mkdirSync(notesDir, { recursive: true });
    fs.mkdirSync(timelapseDir, { recursive: true });
  });

  test.afterEach(() => {
    // A failed assertion must never leave a parent, supervisor or server behind.
    for (const pid of spawnedPids) {
      try { process.kill(pid, 'SIGKILL'); } catch (_) { /* already gone */ }
    }
    if (tempWorkspace && fs.existsSync(tempWorkspace)) {
      try {
        fs.rmSync(tempWorkspace, { recursive: true, force: true });
      } catch (_) {}
    }
  });

  test('abrupt worker death (SIGKILL parent) cleans up child server and removes workspace', async () => {
    const port = await getFreePort();
    const token = `sup-test-${Date.now()}`;

    // Throwaway parent process that spawns the supervisor with stdio pipe
    const parentCode = `
      const { spawn } = require('child_process');
      const supervisor = spawn(process.execPath, [
        ${JSON.stringify(supervisorScript)},
        ${JSON.stringify(`--workspace-dir=${tempWorkspace}`)}
      ], {
        cwd: ${JSON.stringify(repoRoot)},
        env: {
          ...process.env,
          PORT: String(${port}),
          TZ: 'Etc/UTC',
          LOCAL_AUTH_ENABLED: '0',
          EVERGREEN_CUTOVER: '1',
          NOTES_DIR: ${JSON.stringify(notesDir)},
          TIMELAPSE_DIR: ${JSON.stringify(timelapseDir)},
          PUBLIC_DIR: ${JSON.stringify(path.resolve(repoRoot, 'public'))},
          IMAGE_REVISION: ${JSON.stringify(token)}
        },
        stdio: ['pipe', 'pipe', 'pipe']
      });

      supervisor.stdout.pipe(process.stdout);
      supervisor.stderr.pipe(process.stderr);

      setInterval(() => {}, 1000);
    `;

    const parent = spawn(process.execPath, ['-e', parentCode], {
      stdio: ['ignore', 'pipe', 'pipe']
    });
    spawnedPids.push(parent.pid);

    let serverPid = null;
    let parentOutput = '';

    parent.stdout.on('data', chunk => {
      parentOutput += chunk;
      const match = parentOutput.match(/\[supervisor\] spawned server pid=(\d+)/);
      if (match && !serverPid) {
        serverPid = parseInt(match[1], 10);
        spawnedPids.push(serverPid);
      }
    });

    parent.stderr.on('data', chunk => {
      parentOutput += chunk;
    });

    // Handshake 1: wait until supervisor emitted the server pid
    await waitForCondition(() => serverPid !== null, 10000);
    expect(serverPid).toBeGreaterThan(0);

    // Handshake 2: wait until server is listening and ready on HTTP
    await waitForCondition(async () => {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/version`, { signal: AbortSignal.timeout(1000) });
        if (res.status === 200) {
          const data = await res.json();
          return data.revision === token;
        }
      } catch (_) {}
      return false;
    }, 15000);

    // Verify both server and workspace exist
    expect(() => process.kill(serverPid, 0)).not.toThrow();
    expect(fs.existsSync(tempWorkspace)).toBe(true);

    // SIGKILL the parent process
    process.kill(parent.pid, 'SIGKILL');

    // Assert server pid is terminated and workspace is removed
    await waitForPidGone(serverPid, 10000);
    await waitForPathGone(tempWorkspace, 10000);
  });

  test('startup failure cleans up half-started workspace and exits non-zero', async () => {
    // Occupy a port to cause EADDRINUSE on startup. Track sockets so close() cannot hang.
    const blocker = net.createServer(socket => socket.destroy());
    await new Promise(resolve => blocker.listen(0, '127.0.0.1', resolve));
    const occupiedPort = blocker.address().port;

    try {
      const supervisor = spawn(process.execPath, [
        supervisorScript,
        `--workspace-dir=${tempWorkspace}`
      ], {
        cwd: repoRoot,
        env: {
          ...process.env,
          PORT: String(occupiedPort),
          TZ: 'Etc/UTC',
          LOCAL_AUTH_ENABLED: '0',
          EVERGREEN_CUTOVER: '1',
          NOTES_DIR: notesDir,
          TIMELAPSE_DIR: timelapseDir,
          PUBLIC_DIR: path.resolve(repoRoot, 'public'),
          IMAGE_REVISION: 'startup-failure-token'
        },
        stdio: ['pipe', 'pipe', 'pipe']
      });
      spawnedPids.push(supervisor.pid);
      supervisor.stdout.resume();
      supervisor.stderr.resume();

      const code = await new Promise(resolve => supervisor.once('exit', resolve));
      expect(code).not.toBe(0);

      // Workspace must be cleaned up by supervisor on startup failure
      await waitForPathGone(tempWorkspace, 5000);
    } finally {
      await new Promise(resolve => blocker.close(() => resolve()));
    }
  });

  test('cancellation during startup cleans up half-started server and workspace', async () => {
    const port = await getFreePort();

    const supervisor = spawn(process.execPath, [
      supervisorScript,
      `--workspace-dir=${tempWorkspace}`
    ], {
      cwd: repoRoot,
      env: {
        ...process.env,
        PORT: String(port),
        TZ: 'Etc/UTC',
        LOCAL_AUTH_ENABLED: '0',
        EVERGREEN_CUTOVER: '1',
        NOTES_DIR: notesDir,
        TIMELAPSE_DIR: timelapseDir,
        PUBLIC_DIR: path.resolve(repoRoot, 'public'),
        IMAGE_REVISION: 'cancellation-token'
      },
      stdio: ['pipe', 'pipe', 'pipe']
    });
    spawnedPids.push(supervisor.pid);
    supervisor.stderr.resume();

    let serverPid = null;
    let output = '';

    supervisor.stdout.on('data', chunk => {
      output += chunk;
      const match = output.match(/\[supervisor\] spawned server pid=(\d+)/);
      if (match && !serverPid) {
        serverPid = parseInt(match[1], 10);
        spawnedPids.push(serverPid);
      }
    });

    // Handshake: wait until server is spawned
    await waitForCondition(() => serverPid !== null, 10000);

    // Cancel immediately by closing stdin pipe from parent
    const exited = new Promise(resolve => supervisor.once('exit', resolve));
    supervisor.stdin.end();
    await exited;

    // Both server and workspace must be gone
    await waitForPidGone(serverPid, 10000);
    await waitForPathGone(tempWorkspace, 10000);
  });

  test('supervisor flushes child output completely on child crash without discarding final diagnostic', async () => {
    const supervisor = spawn(process.execPath, [
      supervisorScript,
      `--workspace-dir=${tempWorkspace}`
    ], {
      cwd: repoRoot,
      env: {
        ...process.env,
        PORT: '0',
        SENSOR_HISTORY_SOURCE: 'invalid-source-flushing-test'
      },
      stdio: ['pipe', 'pipe', 'pipe']
    });
    spawnedPids.push(supervisor.pid);

    let collectedOutput = '';
    supervisor.stdout.on('data', chunk => { collectedOutput += chunk; });
    supervisor.stderr.on('data', chunk => { collectedOutput += chunk; });

    const code = await new Promise(resolve => supervisor.once('close', resolve));
    expect(code).not.toBe(0);
    expect(collectedOutput).toContain('[runtime] initialization-failure');
    expect(collectedOutput).toContain('SENSOR_HISTORY_SOURCE_INVALID');
    await waitForPathGone(tempWorkspace, 5000);
  });
});
