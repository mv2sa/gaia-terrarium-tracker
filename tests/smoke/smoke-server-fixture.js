'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { test: base, expect, chromium } = require('@playwright/test');

const repoRoot = path.resolve(__dirname, '..', '..');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(err => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

function spawnSingleAttempt({ port, baseURL, notesDir, timelapseDir, workspaceDir }) {
  return new Promise((resolve, reject) => {
    const instanceToken = `smoke-${crypto.randomUUID()}`;
    const supervisorScript = require.resolve('./smoke-server-supervisor');
    const child = spawn(process.execPath, [
      supervisorScript,
      `--workspace-dir=${workspaceDir || ''}`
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
        IMAGE_REVISION: instanceToken
      },
      stdio: ['pipe', 'pipe', 'pipe']
    });

    let output = '';
    child.stdout.on('data', chunk => {
      output = (output + chunk).slice(-16000);
    });
    child.stderr.on('data', chunk => {
      output = (output + chunk).slice(-16000);
    });

    let resolved = false;
    let pollInFlight = false;

    const timeout = setTimeout(() => {
      cleanup();
      // Let the supervisor stop its server and remove the workspace before rejecting.
      terminateSupervisor(child, serverPidFrom(output)).finally(() => {
        reject(new Error(`Worker server on port ${port} timed out after 20s. Output:\n${output}`));
      });
    }, 20000);

    const onExit = code => {
      cleanup();
      const isCollision = output.includes('EADDRINUSE') || output.includes('address already in use');
      const err = new Error(
        `Worker server on port ${port} exited prematurely with code ${code}${isCollision ? ' (EADDRINUSE port collision)' : ''}. Output:\n${output}`
      );
      if (isCollision) {
        err.code = 'EADDRINUSE';
      }
      reject(err);
    };
    child.once('exit', onExit);

    const versionURL = `${baseURL}/api/version`;

    const interval = setInterval(() => {
      if (child.exitCode !== null || pollInFlight || resolved) {
        return;
      }
      pollInFlight = true;

      const req = http.get(versionURL, res => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', chunk => { body += chunk; });
        res.on('end', () => {
          pollInFlight = false;
          if (resolved) return;

          if (res.statusCode === 200) {
            try {
              const data = JSON.parse(body);
              if (data && data.revision === instanceToken) {
                // Identity verified! Child must still be alive.
                if (child.exitCode === null && !child.killed) {
                  resolved = true;
                  cleanup();
                  resolve({ port, baseURL, child, serverPid: serverPidFrom(output) });
                  return;
                }
              }
            } catch (_) {
              // Body was not JSON yet; continue polling
            }
          }
        });
      });

      req.on('error', () => {
        pollInFlight = false;
      });

      req.setTimeout(2000, () => {
        req.destroy();
        pollInFlight = false;
      });

      req.end();
    }, 50);

    function cleanup() {
      clearTimeout(timeout);
      clearInterval(interval);
      child.removeListener('exit', onExit);
    }
  });
}

async function spawnWorkerServer({ notesDir, timelapseDir, workspaceDir, getPort = getFreePort }) {
  let lastError;
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      if (workspaceDir && !fs.existsSync(workspaceDir)) {
        fs.mkdirSync(workspaceDir, { recursive: true });
      }
      if (notesDir && !fs.existsSync(notesDir)) {
        fs.mkdirSync(notesDir, { recursive: true });
      }
      if (timelapseDir && !fs.existsSync(timelapseDir)) {
        fs.mkdirSync(timelapseDir, { recursive: true });
      }

      const port = await getPort();
      const baseURL = `http://127.0.0.1:${port}`;
      return await spawnSingleAttempt({ port, baseURL, notesDir, timelapseDir, workspaceDir });
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError || new Error('Failed to start worker server after 5 attempts');
}

function serverPidFrom(output) {
  const match = /\[supervisor\] spawned server pid=(\d+)/.exec(output);
  return match ? Number(match[1]) : null;
}

function signalPid(pid, signal) {
  try { process.kill(pid, signal); } catch (_) { /* already gone */ }
}

// Ask the supervisor to stop (stdin EOF, then SIGTERM). It stops server.js (escalating to
// SIGKILL itself after 3 s) and removes the workspace. Only if the supervisor is still alive
// after that budget do we kill it and the server it reported, so nothing is left running.
async function terminateSupervisor(child, serverPid, graceMs = 8000) {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    if (serverPid) signalPid(serverPid, 'SIGKILL');
    return;
  }
  const exited = new Promise(resolve => child.once('exit', resolve));
  try { if (child.stdin && !child.stdin.destroyed) child.stdin.end(); } catch (_) { /* closed */ }
  signalPid(child.pid, 'SIGTERM');
  let timer;
  const expired = new Promise(resolve => { timer = setTimeout(() => resolve('timeout'), graceMs); });
  const outcome = await Promise.race([exited, expired]);
  clearTimeout(timer);
  if (outcome === 'timeout') {
    if (serverPid) signalPid(serverPid, 'SIGKILL');
    signalPid(child.pid, 'SIGKILL');
    await exited;
  }
}

async function stopWorkerServer(child, workspaceDir, serverPid = null) {
  await terminateSupervisor(child, serverPid);
  if (workspaceDir) fs.rmSync(workspaceDir, { recursive: true, force: true });
}

function getSmokeTempDir() {
  return process.env.SMOKE_TEMP_DIR || path.join(__dirname, '..', '.tmp', 'smoke');
}

function getSmokeNotesDir() {
  return process.env.SMOKE_NOTES_DIR || path.join(getSmokeTempDir(), 'notes');
}

function getSmokeTimelapseDir() {
  return process.env.SMOKE_TIMELAPSE_DIR || path.join(getSmokeTempDir(), 'timelapse');
}

function getSmokeBaseURL() {
  return process.env.SMOKE_BASE_URL || 'http://127.0.0.1:3304';
}

const test = base.extend({
  smokeServer: [async ({}, use, workerInfo) => {
    const tmpBase = os.tmpdir();
    const workspaceDir = fs.mkdtempSync(path.join(tmpBase, `smoke-worker-${workerInfo.workerIndex}-`));
    const notesDir = path.join(workspaceDir, 'notes');
    const timelapseDir = path.join(workspaceDir, 'timelapse');
    fs.mkdirSync(notesDir, { recursive: true });
    fs.mkdirSync(timelapseDir, { recursive: true });

    const serverInfo = await spawnWorkerServer({ notesDir, timelapseDir, workspaceDir });
    const { port, baseURL, child, serverPid } = serverInfo;

    process.env.SMOKE_TEMP_DIR = workspaceDir;
    process.env.SMOKE_NOTES_DIR = notesDir;
    process.env.SMOKE_TIMELAPSE_DIR = timelapseDir;
    process.env.SMOKE_BASE_URL = baseURL;
    process.env.SMOKE_PORT = String(port);

    if (workerInfo.project && workerInfo.project.use) {
      workerInfo.project.use.baseURL = baseURL;
    }

    try {
      await use({
        port,
        baseURL,
        workspaceDir,
        notesDir,
        timelapseDir,
        child
      });
    } finally {
      await stopWorkerServer(child, workspaceDir, serverPid);
    }
  }, { scope: 'worker', auto: true }],

  baseURL: async ({ smokeServer }, use) => {
    await use(smokeServer.baseURL);
  }
});

module.exports = {
  test,
  expect,
  chromium,
  getSmokeWorkspace: () => ({
    workspaceDir: getSmokeTempDir(),
    notesDir: getSmokeNotesDir(),
    timelapseDir: getSmokeTimelapseDir(),
    baseURL: getSmokeBaseURL()
  }),
  getSmokeTempDir,
  getSmokeNotesDir,
  getSmokeTimelapseDir,
  getSmokeBaseURL,
  getFreePort,
  spawnSingleAttempt,
  spawnWorkerServer,
  stopWorkerServer,
  terminateSupervisor
};
