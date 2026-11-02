'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { test: base, expect, chromium } = require('@playwright/test');

const repoRoot = path.resolve(__dirname, '..', '..');

const {
  INITIALIZATION_FAILURE_PREFIX,
  INITIALIZATION_DIAGNOSTIC_PREFIX,
  parseInitializationDiagnostic,
  parseInitializationDiagnosticLine,
  SafeDiagnosticCollector,
  createStartupAttemptError,
  getStartupAttemptMetadata,
  formatCompositeStartupError,
  getFreePort,
  checkPortOccupied
} = require('./smoke-server-startup-diagnostics');

function serverPidFrom(output) {
  if (typeof output !== 'string') return null;
  const match = /(?:^|\r?\n)\[supervisor\] spawned server pid=(\d+)\r?\n/.exec(output);
  return match ? Number(match[1]) : null;
}

function signalPid(pid, signal) {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 1 || pid === process.pid || pid === process.ppid) {
    return;
  }
  try { process.kill(pid, signal); } catch (_) { /* already gone */ }
}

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

function safeRemoveWorkspace(workspaceDir, prefix = 'smoke-') {
  if (!workspaceDir || typeof workspaceDir !== 'string') return;
  const resolved = path.resolve(workspaceDir);
  const tmpRoot = path.resolve(os.tmpdir());
  if (resolved.startsWith(tmpRoot) && resolved !== tmpRoot && path.basename(resolved).startsWith(prefix)) {
    try {
      fs.rmSync(resolved, { recursive: true, force: true });
    } catch (_) {}
  }
}

function isWithinWorkspace(workspaceDir, targetPath) {
  if (!workspaceDir || !targetPath || typeof targetPath !== 'string') return false;

  const resolvedWorkspace = path.resolve(workspaceDir);
  const resolvedTarget = path.resolve(targetPath);

  // The filesystem follows symlinks before interpreting `..`; do not validate a
  // normalized spelling and then use a different, unresolved spelling later.
  if (targetPath !== resolvedTarget) return false;

  const rel = path.relative(resolvedWorkspace, resolvedTarget);
  if (rel !== '' && (rel.startsWith('..') || path.isAbsolute(rel))) {
    return false;
  }

  let realWorkspace = resolvedWorkspace;
  try {
    if (fs.existsSync(resolvedWorkspace)) {
      realWorkspace = fs.realpathSync(resolvedWorkspace);
    }
  } catch (_) {
    return false;
  }

  const segments = rel === '' ? [] : rel.split(path.sep);
  let current = resolvedWorkspace;

  for (const segment of segments) {
    current = path.join(current, segment);
    try {
      const lstat = fs.lstatSync(current);
      if (lstat.isSymbolicLink()) {
        return false;
      }
      const realCurrent = fs.realpathSync(current);
      const physicalRel = path.relative(realWorkspace, realCurrent);
      if (physicalRel !== '' && (physicalRel.startsWith('..') || path.isAbsolute(physicalRel))) {
        return false;
      }
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        break;
      }
      return false;
    }
  }

  return true;
}

async function stopWorkerServer(child, workspaceDir, serverPid = null) {
  await terminateSupervisor(child, serverPid);
  safeRemoveWorkspace(workspaceDir, 'smoke-');
}

function isPidAlive(pid) {
  if (!pid || typeof pid !== 'number') return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

function spawnSingleAttempt({ port, baseURL, notesDir, timelapseDir, workspaceDir, env = {}, timeoutMs = 12000, attemptNumber = 1 }) {
  return new Promise((resolve, reject) => {
    const instanceToken = `smoke-${crypto.randomUUID()}`;
    const supervisorScript = require.resolve('./smoke-server-supervisor');

    const backupExportStagingDir = env.BACKUP_EXPORT_STAGING_DIR || path.join(workspaceDir, 'backup-export-staging');
    const backupRestoreStagingDir = env.BACKUP_RESTORE_STAGING_DIR || path.join(workspaceDir, 'backup-restore-staging');
    const mediaQualityCacheDir = env.MEDIA_QUALITY_CACHE_DIR || path.join(workspaceDir, 'media-quality-cache');

    if (!isWithinWorkspace(workspaceDir, backupExportStagingDir)) {
      return reject(new Error(`Cannot override BACKUP_EXPORT_STAGING_DIR to path outside workspace: ${backupExportStagingDir}`));
    }
    if (!isWithinWorkspace(workspaceDir, backupRestoreStagingDir)) {
      return reject(new Error(`Cannot override BACKUP_RESTORE_STAGING_DIR to path outside workspace: ${backupRestoreStagingDir}`));
    }
    if (!isWithinWorkspace(workspaceDir, mediaQualityCacheDir)) {
      return reject(new Error(`Cannot override MEDIA_QUALITY_CACHE_DIR to path outside workspace: ${mediaQualityCacheDir}`));
    }

    // Sibling authority and installation roots must be explicitly isolated inside workspaceDir
    const residentProfileAuthorityDir = path.join(workspaceDir, 'resident-profile-authority');
    const demoNotesDir = path.join(workspaceDir, 'demo-notes');
    const evergreenInstallationStateDir = path.join(workspaceDir, 'evergreen-installation-state');
    const sensorAuthorityDir = path.join(workspaceDir, 'sensor-authority');
    const uploadStagingDir = path.join(workspaceDir, 'upload-staging');

    fs.mkdirSync(residentProfileAuthorityDir, { recursive: true });
    fs.mkdirSync(demoNotesDir, { recursive: true });
    fs.mkdirSync(evergreenInstallationStateDir, { recursive: true });
    fs.mkdirSync(sensorAuthorityDir, { recursive: true });
    fs.mkdirSync(uploadStagingDir, { recursive: true });

    fs.mkdirSync(backupExportStagingDir, { recursive: true, mode: 0o700 });
    const exportLstat = fs.lstatSync(backupExportStagingDir);
    if (exportLstat.isSymbolicLink() || !exportLstat.isDirectory()) {
      return reject(new Error(`Cannot override BACKUP_EXPORT_STAGING_DIR to symlink or non-directory: ${backupExportStagingDir}`));
    }
    fs.chmodSync(backupExportStagingDir, 0o700);

    fs.mkdirSync(backupRestoreStagingDir, { recursive: true, mode: 0o700 });
    const restoreLstat = fs.lstatSync(backupRestoreStagingDir);
    if (restoreLstat.isSymbolicLink() || !restoreLstat.isDirectory()) {
      return reject(new Error(`Cannot override BACKUP_RESTORE_STAGING_DIR to symlink or non-directory: ${backupRestoreStagingDir}`));
    }
    fs.chmodSync(backupRestoreStagingDir, 0o700);

    const childEnv = {
      ...process.env,
      PORT: String(port),
      TZ: 'Etc/UTC',
      LOCAL_AUTH_ENABLED: '0',
      EVERGREEN_CUTOVER: '1',
      // Complete isolated state roots (exclusive to this workspace)
      NOTES_DIR: notesDir,
      TIMELAPSE_DIR: timelapseDir,
      RESIDENT_PROFILE_AUTHORITY_DIR: residentProfileAuthorityDir,
      DEMO_NOTES_DIR: demoNotesDir,
      EVERGREEN_INSTALLATION_STATE_DIR: evergreenInstallationStateDir,
      SENSOR_AUTHORITY_DIR: sensorAuthorityDir,
      UPLOAD_STAGING_DIR: uploadStagingDir,
      BACKUP_EXPORT_STAGING_DIR: backupExportStagingDir,
      BACKUP_RESTORE_STAGING_DIR: backupRestoreStagingDir,
      PUBLIC_DIR: path.resolve(repoRoot, 'public'),
      IMAGE_REVISION: instanceToken,
      // Invalidate host mounting paths
      NOTES_HOST_DIR: '',
      DEMO_NOTES_HOST_DIR: '',
      TIMELAPSE_HOST_DIR: '',
      PUBLIC_TIMELAPSE_HOST_DIR: '',
      SENSOR_AUTHORITY_HOST_DIR: '',
      // Deliberately disabled external / hardware / notification / AI planes
      PI_API_URL: '',
      PI_URL: '',
      TERRARIUM_SENSORS_DIR: '',
      SMTP_HOST: '',
      SMTP_PORT: '',
      SMTP_USER: '',
      SMTP_PASSWORD: '',
      SMTP_FROM: '',
      SMTP_SECURE: 'false',
      NOTIFICATION_WEBHOOK_URL: '',
      DISCORD_WEBHOOK_URL: '',
      SLACK_WEBHOOK_URL: '',
      KEEPER_AI_ENABLED: '0',
      GEMINI_API_KEY: '',
      GOOGLE_API_KEY: '',
      OPENROUTER_API_KEY: '',
      GITHUB_TOKEN: '',
      GITHUB_MODELS_TOKEN: '',
      ...env,
      BACKUP_EXPORT_STAGING_DIR: backupExportStagingDir,
      BACKUP_RESTORE_STAGING_DIR: backupRestoreStagingDir,
      MEDIA_QUALITY_CACHE_DIR: mediaQualityCacheDir
    };

    const child = spawn(process.execPath, [
      supervisorScript,
      `--workspace-dir=${workspaceDir || ''}`
    ], {
      cwd: repoRoot,
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe']
    });

    const diagnosticCollector = new SafeDiagnosticCollector({ maxDiagnostics: 10 });
    let output = '';
    let serverPid = null;
    let postReadinessExit = null;

    child.stdout.on('data', chunk => {
      output = (output + chunk).slice(-16000);
      diagnosticCollector.feedStdout(chunk);
      if (!serverPid) {
        serverPid = serverPidFrom(output);
      }
    });
    child.stderr.on('data', chunk => {
      output = (output + chunk).slice(-16000);
      diagnosticCollector.feedStderr(chunk);
    });

    let resolved = false;
    let pollInFlight = false;
    let childClosed = false;
    let prematureExitHandled = false;

    const timeout = setTimeout(() => {
      cleanup();
      diagnosticCollector.flush();
      const diagnostics = diagnosticCollector.getDiagnostics();
      terminateSupervisor(child, serverPid || serverPidFrom(output)).finally(() => {
        reject(createStartupAttemptError({
          attempt: attemptNumber,
          port,
          outcome: 'timeout',
          isCollision: false,
          exitCode: null,
          signalCode: null,
          diagnostics,
          output,
          timeoutMs
        }));
      });
    }, timeoutMs);

    const onExitBeforeReady = async (code, signal) => {
      if (prematureExitHandled || resolved) return;
      prematureExitHandled = true;
      cleanup();
      diagnosticCollector.flush();
      const diagnostics = diagnosticCollector.getDiagnostics();

      const hasEaddrinuseDiag = diagnostics.some(d => d.code === 'EADDRINUSE' || d.category === 'address-in-use');
      const occupiedCollision = hasEaddrinuseDiag ? true : await checkPortOccupied(port);
      const isCollision = hasEaddrinuseDiag || occupiedCollision;

      const effectiveExitCode = typeof code === 'number' ? code : (child ? child.exitCode : null);
      const effectiveSignal = typeof signal === 'string' ? signal : (child ? child.signalCode : null);

      const err = createStartupAttemptError({
        attempt: attemptNumber,
        port,
        outcome: isCollision ? 'EADDRINUSE' : 'exited-prematurely',
        isCollision,
        exitCode: effectiveExitCode,
        signalCode: effectiveSignal,
        diagnostics,
        output
      });

      reject(err);
    };

    const handleChildClose = (code, signal) => {
      if (childClosed) return;
      childClosed = true;
      void onExitBeforeReady(code, signal);
    };

    child.once('close', (code, signal) => {
      handleChildClose(code, signal);
    });

    child.once('exit', (code, signal) => {
      const fallbackTimer = setTimeout(() => {
        if (!childClosed) {
          handleChildClose(code, signal);
        }
      }, 500);
      fallbackTimer.unref();
    });

    // Track supervisor post-readiness exit
    child.on('exit', (code, signal) => {
      if (resolved && !postReadinessExit) {
        postReadinessExit = {
          code: code !== null ? code : null,
          signal: signal !== null ? signal : null,
          time: new Date().toISOString()
        };
      }
    });

    const versionURL = `${baseURL}/api/version`;

    const interval = setInterval(() => {
      if (child.exitCode !== null || pollInFlight || resolved) {
        return;
      }
      pollInFlight = true;

      try {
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
                    serverPid = serverPid || serverPidFrom(output);
                    resolve({
                      port,
                      baseURL,
                      child,
                      serverPid,
                      instanceToken,
                      workspaceDir,
                      notesDir,
                      timelapseDir,
                      backupExportStagingDir,
                      backupRestoreStagingDir,
                      mediaQualityCacheDir,
                      getOutput: () => output,
                      getPostReadinessExit: () => postReadinessExit,
                      getDiagnostics: () => diagnosticCollector.getDiagnostics()
                    });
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
      } catch (_) {
        pollInFlight = false;
      }
    }, 50);

    function cleanup() {
      clearTimeout(timeout);
      clearInterval(interval);
      child.removeListener('close', handleChildClose);
      child.removeListener('exit', handleChildClose);
    }
  });
}

async function spawnWorkerServer({ notesDir, timelapseDir, workspaceDir, getPort = getFreePort, totalBudgetMs = 25000, env = {} }) {
  const exportDir = env.BACKUP_EXPORT_STAGING_DIR || (workspaceDir ? path.join(workspaceDir, 'backup-export-staging') : null);
  const restoreDir = env.BACKUP_RESTORE_STAGING_DIR || (workspaceDir ? path.join(workspaceDir, 'backup-restore-staging') : null);
  const cacheDir = env.MEDIA_QUALITY_CACHE_DIR || (workspaceDir ? path.join(workspaceDir, 'media-quality-cache') : null);

  if (exportDir && !isWithinWorkspace(workspaceDir, exportDir)) {
    throw new Error('Cannot override BACKUP_EXPORT_STAGING_DIR to path outside workspace.');
  }
  if (restoreDir && !isWithinWorkspace(workspaceDir, restoreDir)) {
    throw new Error('Cannot override BACKUP_RESTORE_STAGING_DIR to path outside workspace.');
  }
  if (cacheDir && !isWithinWorkspace(workspaceDir, cacheDir)) {
    throw new Error('Cannot override MEDIA_QUALITY_CACHE_DIR to path outside workspace.');
  }

  const budgetMs = Number.isSafeInteger(totalBudgetMs) && totalBudgetMs > 0 ? Math.min(25000, totalBudgetMs) : 25000;
  const deadline = Date.now() + budgetMs;
  const maxAttempts = 3;
  const attemptSummaries = [];

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const remainingBudget = deadline - Date.now();
    if (remainingBudget <= 1000) {
      throw formatCompositeStartupError({
        attemptCount: attempt - 1,
        maxAttempts,
        budgetExhausted: true,
        totalBudgetMs: budgetMs,
        attemptSummaries
      });
    }

    let attemptPort = null;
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

      attemptPort = await getPort();
      const baseURL = `http://127.0.0.1:${attemptPort}`;
      const attemptTimeout = Math.min(12000, remainingBudget);
      return await spawnSingleAttempt({
        port: attemptPort,
        baseURL,
        notesDir,
        timelapseDir,
        workspaceDir,
        env,
        timeoutMs: attemptTimeout,
        attemptNumber: attempt
      });
    } catch (error) {
      const metadata = getStartupAttemptMetadata(error);
      attemptSummaries.push(metadata || {
        attempt,
        outcome: 'setup-failed',
        exitCode: null,
        signalCode: null,
        diagnostics: []
      });
      let occupiedCollision = false;
      if (attemptPort !== null) {
        try {
          occupiedCollision = await checkPortOccupied(attemptPort);
        } catch {
          occupiedCollision = false;
        }
      }
      if (!metadata?.isCollision && !occupiedCollision) {
        throw formatCompositeStartupError({
          attemptCount: attempt,
          maxAttempts,
          budgetExhausted: false,
          totalBudgetMs: budgetMs,
          attemptSummaries
        });
      }
    }
  }
  throw formatCompositeStartupError({
    attemptCount: maxAttempts,
    maxAttempts,
    budgetExhausted: false,
    totalBudgetMs: budgetMs,
    attemptSummaries
  });
}

function probeFreshVersion(baseURL, instanceToken = null, timeoutMs = 2000) {
  const clampTimeout = Math.max(50, Math.min(Number(timeoutMs) || 2000, 2000));
  const MAX_BYTES = 2000;

  return new Promise(resolve => {
    let settled = false;
    let clientReq = null;
    let clientRes = null;

    const deadlineTimer = setTimeout(() => {
      finish({
        ok: false,
        error: `timeout_${clampTimeout}ms`
      });
    }, clampTimeout);

    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(deadlineTimer);
      if (clientRes) {
        try { clientRes.destroy(); } catch (_) {}
      }
      if (clientReq) {
        try { clientReq.destroy(); } catch (_) {}
      }
      resolve(result);
    };

    try {
      const url = `${baseURL}/api/version`;
      clientReq = http.get(url, { agent: false }, res => {
        clientRes = res;
        let bytesReceived = 0;
        let body = '';
        res.setEncoding('utf8');

        res.on('data', chunk => {
          bytesReceived += Buffer.byteLength(chunk, 'utf8');
          if (bytesReceived > MAX_BYTES) {
            finish({
              ok: false,
              error: 'response_oversize'
            });
            return;
          }
          body += chunk;
        });

        res.on('end', () => {
          let revision = null;
          try {
            const parsed = JSON.parse(body);
            if (parsed && typeof parsed.revision === 'string' && parsed.revision.length <= 128) {
              revision = parsed.revision;
            }
          } catch (_) {}
          const isExpectedRevision = instanceToken ? revision === instanceToken : typeof revision === 'string';
          finish({
            ok: res.statusCode === 200 && isExpectedRevision,
            statusCode: res.statusCode,
            revision,
            matchesRevision: instanceToken ? revision === instanceToken : null
          });
        });

        res.on('error', () => {
          finish({
            ok: false,
            error: 'response_error'
          });
        });

        res.on('aborted', () => {
          finish({
            ok: false,
            error: 'response_aborted'
          });
        });
      });

      clientReq.on('error', err => {
        finish({
          ok: false,
          error: err.code || 'request_error'
        });
      });

      clientReq.end();
    } catch (_) {
      finish({
        ok: false,
        error: 'dispatch_error'
      });
    }
  });
}

async function captureFailureDiagnostics(smokeServer, testInfo) {
  if (!smokeServer || !testInfo) return null;

  const child = smokeServer.child;
  const childPid = child ? child.pid : null;
  const supervisorAlive = isPidAlive(childPid);
  const serverPid = smokeServer.serverPid || null;
  const serverAlive = isPidAlive(serverPid);
  const postReadinessExit = smokeServer.getPostReadinessExit ? smokeServer.getPostReadinessExit() : null;
  const diagnostics = smokeServer.getDiagnostics ? smokeServer.getDiagnostics() : [];

  const livenessSnapshot = {
    supervisorPid: childPid,
    supervisorAlive,
    childExitCode: child ? child.exitCode : null,
    childSignalCode: child ? child.signalCode : null,
    serverPid,
    serverAlive,
    postReadinessExit
  };

  const output = (smokeServer.getOutput ? smokeServer.getOutput() : '').slice(-16000);

  const freshProbe = await probeFreshVersion(smokeServer.baseURL, smokeServer.instanceToken, 2000);

  if (typeof testInfo.attach === 'function') {
    await testInfo.attach('smoke-server-liveness', {
      body: JSON.stringify(livenessSnapshot, null, 2),
      contentType: 'application/json'
    });

    await testInfo.attach('smoke-server-fresh-probe', {
      body: JSON.stringify(freshProbe, null, 2),
      contentType: 'application/json'
    });

    if (diagnostics && diagnostics.length > 0) {
      await testInfo.attach('smoke-server-diagnostics', {
        body: JSON.stringify(diagnostics, null, 2),
        contentType: 'application/json'
      });
    }

    if (output) {
      await testInfo.attach('smoke-server-output', {
        body: output,
        contentType: 'text/plain'
      });
    }
  }

  return { liveness: livenessSnapshot, freshProbe, output, diagnostics };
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

async function smokeServerWorkerFixture({}, use, workerInfo) {
  const tmpBase = os.tmpdir();
  const workspaceDir = fs.mkdtempSync(path.join(tmpBase, `smoke-worker-${workerInfo?.workerIndex || 0}-`));
  const notesDir = path.join(workspaceDir, 'notes');
  const timelapseDir = path.join(workspaceDir, 'timelapse');
  fs.mkdirSync(notesDir, { recursive: true });
  fs.mkdirSync(timelapseDir, { recursive: true });

  let serverInfo;
  try {
    serverInfo = await spawnWorkerServer({ notesDir, timelapseDir, workspaceDir });
  } catch (err) {
    safeRemoveWorkspace(workspaceDir, 'smoke-');
    throw err;
  }
  const { port, baseURL, child, serverPid } = serverInfo;

  // Snapshot previous environment variables and baseURL for clean restoration in finally
  const prevEnv = {
    SMOKE_TEMP_DIR: process.env.SMOKE_TEMP_DIR,
    SMOKE_NOTES_DIR: process.env.SMOKE_NOTES_DIR,
    SMOKE_TIMELAPSE_DIR: process.env.SMOKE_TIMELAPSE_DIR,
    SMOKE_BASE_URL: process.env.SMOKE_BASE_URL,
    SMOKE_PORT: process.env.SMOKE_PORT
  };
  const prevBaseURL = workerInfo?.project?.use?.baseURL;

  process.env.SMOKE_TEMP_DIR = workspaceDir;
  process.env.SMOKE_NOTES_DIR = notesDir;
  process.env.SMOKE_TIMELAPSE_DIR = timelapseDir;
  process.env.SMOKE_BASE_URL = baseURL;
  process.env.SMOKE_PORT = String(port);

  if (workerInfo?.project && workerInfo.project.use) {
    workerInfo.project.use.baseURL = baseURL;
  }

  try {
    await use({
      port,
      baseURL,
      workspaceDir,
      notesDir,
      timelapseDir,
      backupExportStagingDir: serverInfo.backupExportStagingDir,
      backupRestoreStagingDir: serverInfo.backupRestoreStagingDir,
      mediaQualityCacheDir: serverInfo.mediaQualityCacheDir,
      child,
      serverPid,
      instanceToken: serverInfo.instanceToken,
      getOutput: serverInfo.getOutput,
      getPostReadinessExit: serverInfo.getPostReadinessExit,
      getDiagnostics: serverInfo.getDiagnostics
    });
  } finally {
    // Restore previous environment variables and worker baseURL
    for (const [key, val] of Object.entries(prevEnv)) {
      if (val === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = val;
      }
    }
    if (workerInfo?.project && workerInfo.project.use) {
      workerInfo.project.use.baseURL = prevBaseURL;
    }
    await stopWorkerServer(child, workspaceDir, serverPid);
  }
}

const test = base.extend({
  smokeServer: [smokeServerWorkerFixture, { scope: 'worker', auto: true }],

  smokeFailureDiagnostics: [async ({ smokeServer }, use, testInfo) => {
    await use();
    if (testInfo.status !== testInfo.expectedStatus) {
      try {
        await captureFailureDiagnostics(smokeServer, testInfo);
      } catch (_) {
        console.error('[smoke-diagnostics] capture_failed');
      }
    }
  }, { scope: 'test', auto: true }],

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
  checkPortOccupied,
  spawnSingleAttempt,
  spawnWorkerServer,
  stopWorkerServer,
  terminateSupervisor,
  signalPid,
  safeRemoveWorkspace,
  smokeServerWorkerFixture,
  isPidAlive,
  probeFreshVersion,
  captureFailureDiagnostics,
  serverPidFrom,
  isWithinWorkspace,
  INITIALIZATION_FAILURE_PREFIX,
  INITIALIZATION_DIAGNOSTIC_PREFIX,
  parseInitializationDiagnostic,
  parseInitializationDiagnosticLine,
  SafeDiagnosticCollector,
  createStartupAttemptError,
  formatCompositeStartupError
};
