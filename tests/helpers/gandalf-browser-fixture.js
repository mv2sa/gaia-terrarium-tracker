'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { test: base, expect } = require('@playwright/test');

const repoRoot = path.resolve(__dirname, '..', '..');
const supervisorScript = path.resolve(repoRoot, 'tests', 'smoke', 'smoke-server-supervisor.js');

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

function checkPortOccupied(port) {
  return new Promise(resolve => {
    const num = Number(port);
    if (!Number.isInteger(num) || num < 1 || num > 65535) return resolve(false);
    const s = net.createServer();
    s.once('error', err => {
      resolve(err.code === 'EADDRINUSE');
    });
    s.listen(num, '127.0.0.1', () => {
      s.close(() => resolve(false));
    });
  });
}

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

async function terminateSupervisor(child, serverPid, graceMs = 5000) {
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

function safeRemoveWorkspace(workspaceDir, prefix = 'gandalf-') {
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

function buildInertIsolatedEnv({
  port,
  instanceToken,
  notesDir,
  timelapseDir,
  demoNotesDir,
  residentProfileAuthorityDir,
  evergreenInstallationStateDir,
  sensorAuthorityDir,
  uploadStagingDir,
  backupExportStagingDir,
  backupRestoreStagingDir,
  workspaceDir,
  localAuthEnabled = '1',
  authV2Enabled = '0',
  envOverrides = {}
}) {
  const effectiveWorkspace = workspaceDir || (notesDir ? path.dirname(notesDir) : null);

  if (effectiveWorkspace) {
    if (backupExportStagingDir && !isWithinWorkspace(effectiveWorkspace, backupExportStagingDir)) {
      throw new Error(`Cannot override BACKUP_EXPORT_STAGING_DIR to path outside workspace: ${backupExportStagingDir}`);
    }
    if (backupRestoreStagingDir && !isWithinWorkspace(effectiveWorkspace, backupRestoreStagingDir)) {
      throw new Error(`Cannot override BACKUP_RESTORE_STAGING_DIR to path outside workspace: ${backupRestoreStagingDir}`);
    }
    if (envOverrides.BACKUP_EXPORT_STAGING_DIR && !isWithinWorkspace(effectiveWorkspace, envOverrides.BACKUP_EXPORT_STAGING_DIR)) {
      throw new Error(`Cannot override BACKUP_EXPORT_STAGING_DIR to path outside workspace: ${envOverrides.BACKUP_EXPORT_STAGING_DIR}`);
    }
    if (envOverrides.BACKUP_RESTORE_STAGING_DIR && !isWithinWorkspace(effectiveWorkspace, envOverrides.BACKUP_RESTORE_STAGING_DIR)) {
      throw new Error(`Cannot override BACKUP_RESTORE_STAGING_DIR to path outside workspace: ${envOverrides.BACKUP_RESTORE_STAGING_DIR}`);
    }
  }

  const exportStagingDir = envOverrides.BACKUP_EXPORT_STAGING_DIR ||
    backupExportStagingDir ||
    (effectiveWorkspace ? path.join(effectiveWorkspace, 'backup-export-staging') : '');
  const restoreStagingDir = envOverrides.BACKUP_RESTORE_STAGING_DIR ||
    backupRestoreStagingDir ||
    (effectiveWorkspace ? path.join(effectiveWorkspace, 'backup-restore-staging') : '');

  return {
    ...process.env,
    PORT: String(port),
    TZ: 'Etc/UTC',
    LOCAL_AUTH_ENABLED: String(localAuthEnabled),
    LOCAL_AUTH_COOKIE_SECURE: '0',
    AUTH_V2_ENABLED: String(authV2Enabled),
    EVERGREEN_CUTOVER: '1',
    // Complete isolated state roots (exclusive to this workspace)
    NOTES_DIR: notesDir,
    TIMELAPSE_DIR: timelapseDir,
    DEMO_NOTES_DIR: demoNotesDir,
    RESIDENT_PROFILE_AUTHORITY_DIR: residentProfileAuthorityDir,
    EVERGREEN_INSTALLATION_STATE_DIR: evergreenInstallationStateDir,
    SENSOR_AUTHORITY_DIR: sensorAuthorityDir,
    UPLOAD_STAGING_DIR: uploadStagingDir,
    BACKUP_EXPORT_STAGING_DIR: exportStagingDir,
    BACKUP_RESTORE_STAGING_DIR: restoreStagingDir,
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
    ...envOverrides,
    BACKUP_EXPORT_STAGING_DIR: exportStagingDir,
    BACKUP_RESTORE_STAGING_DIR: restoreStagingDir
  };
}

async function spawnSingleServerAttempt({
  port,
  baseURL,
  workspaceDir,
  notesDir,
  timelapseDir,
  demoNotesDir,
  residentProfileAuthorityDir,
  evergreenInstallationStateDir,
  sensorAuthorityDir,
  uploadStagingDir,
  backupExportStagingDir,
  backupRestoreStagingDir,
  setupToken,
  localAuthEnabled = '1',
  authV2Enabled = '0',
  envOverrides = {},
  timeoutMs = 15000
}) {
  return new Promise((resolve, reject) => {
    const instanceToken = `gandalf-${crypto.randomUUID()}`;

    const childEnv = buildInertIsolatedEnv({
      port,
      instanceToken,
      workspaceDir,
      notesDir,
      timelapseDir,
      demoNotesDir,
      residentProfileAuthorityDir,
      evergreenInstallationStateDir,
      sensorAuthorityDir,
      uploadStagingDir,
      backupExportStagingDir,
      backupRestoreStagingDir,
      localAuthEnabled,
      authV2Enabled,
      envOverrides
    });

    const child = spawn(process.execPath, [
      supervisorScript,
      `--workspace-dir=${workspaceDir}`
    ], {
      cwd: repoRoot,
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe']
    });

    let output = '';
    let serverPid = null;

    child.stdout.on('data', chunk => {
      output = (output + chunk).slice(-16000);
      if (!serverPid) {
        serverPid = serverPidFrom(output);
      }
    });
    child.stderr.on('data', chunk => {
      output = (output + chunk).slice(-16000);
    });

    let resolved = false;
    let pollInFlight = false;

    const timeout = setTimeout(() => {
      cleanup();
      terminateSupervisor(child, serverPid || serverPidFrom(output)).finally(() => {
        reject(new Error(`Isolated server on port ${port} timed out after ${timeoutMs}ms. Output:\n${output}`));
      });
    }, timeoutMs);

    const onExitBeforeReady = async code => {
      cleanup();
      const outputCollision = output.includes('EADDRINUSE') || output.includes('address already in use');
      const occupiedCollision = outputCollision ? true : await checkPortOccupied(port);
      const isCollision = outputCollision || occupiedCollision;
      const err = new Error(
        `Isolated server on port ${port} exited prematurely with code ${code}${isCollision ? ' (EADDRINUSE port collision)' : ''}. Output:\n${output}`
      );
      if (isCollision) {
        err.code = 'EADDRINUSE';
      }
      reject(err);
    };
    child.once('exit', onExitBeforeReady);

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
                      setupToken,
                      workspaceDir,
                      notesDir,
                      timelapseDir,
                      demoNotesDir,
                      residentProfileAuthorityDir,
                      evergreenInstallationStateDir,
                      sensorAuthorityDir,
                      uploadStagingDir,
                      backupExportStagingDir,
                      backupRestoreStagingDir,
                      getOutput: () => output
                    });
                    return;
                  }
                }
              } catch (_) {
                // Retry on next interval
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
      child.removeListener('exit', onExitBeforeReady);
    }
  });
}

function initializeWorkspaceDirectories(workspaceDir, setupToken, customPaths = {}) {
  const {
    backupExportStagingDir: requestedExportDir,
    backupRestoreStagingDir: requestedRestoreDir
  } = customPaths;

  const backupExportStagingDir = requestedExportDir || path.join(workspaceDir, 'backup-export-staging');
  const backupRestoreStagingDir = requestedRestoreDir || path.join(workspaceDir, 'backup-restore-staging');

  if (!isWithinWorkspace(workspaceDir, backupExportStagingDir)) {
    throw new Error(`Cannot override BACKUP_EXPORT_STAGING_DIR to path outside workspace: ${backupExportStagingDir}`);
  }
  if (!isWithinWorkspace(workspaceDir, backupRestoreStagingDir)) {
    throw new Error(`Cannot override BACKUP_RESTORE_STAGING_DIR to path outside workspace: ${backupRestoreStagingDir}`);
  }

  const notesDir = path.join(workspaceDir, 'notes');
  const timelapseDir = path.join(workspaceDir, 'timelapse');
  const demoNotesDir = path.join(workspaceDir, 'demo-notes');
  const residentProfileAuthorityDir = path.join(workspaceDir, 'resident-profile-authority');
  const evergreenInstallationStateDir = path.join(workspaceDir, 'evergreen-installation-state');
  const sensorAuthorityDir = path.join(workspaceDir, 'sensor-authority');
  const uploadStagingDir = path.join(workspaceDir, 'upload-staging');

  fs.mkdirSync(notesDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(timelapseDir, { recursive: true });
  fs.mkdirSync(demoNotesDir, { recursive: true });
  fs.mkdirSync(residentProfileAuthorityDir, { recursive: true });
  fs.mkdirSync(evergreenInstallationStateDir, { recursive: true });
  fs.mkdirSync(sensorAuthorityDir, { recursive: true });
  fs.mkdirSync(uploadStagingDir, { recursive: true });

  fs.mkdirSync(backupExportStagingDir, { recursive: true, mode: 0o700 });
  const exportLstat = fs.lstatSync(backupExportStagingDir);
  if (exportLstat.isSymbolicLink() || !exportLstat.isDirectory()) {
    throw new Error(`Cannot override BACKUP_EXPORT_STAGING_DIR to symlink or non-directory: ${backupExportStagingDir}`);
  }
  fs.chmodSync(backupExportStagingDir, 0o700);

  fs.mkdirSync(backupRestoreStagingDir, { recursive: true, mode: 0o700 });
  const restoreLstat = fs.lstatSync(backupRestoreStagingDir);
  if (restoreLstat.isSymbolicLink() || !restoreLstat.isDirectory()) {
    throw new Error(`Cannot override BACKUP_RESTORE_STAGING_DIR to symlink or non-directory: ${backupRestoreStagingDir}`);
  }
  fs.chmodSync(backupRestoreStagingDir, 0o700);

  if (typeof setupToken === 'string') {
    fs.writeFileSync(path.join(notesDir, 'setup-token.txt'), `${setupToken}\n`, { encoding: 'utf8', mode: 0o600 });
  }

  return {
    notesDir,
    timelapseDir,
    demoNotesDir,
    residentProfileAuthorityDir,
    evergreenInstallationStateDir,
    sensorAuthorityDir,
    uploadStagingDir,
    backupExportStagingDir,
    backupRestoreStagingDir
  };
}

async function spawnIsolatedServer(options = {}) {
  const tmpBase = os.tmpdir();
  const workspaceDir = options.workspaceDir || fs.mkdtempSync(path.join(tmpBase, 'gandalf-browser-'));
  const setupToken = options.setupToken || `gandalf-token-${crypto.randomBytes(8).toString('hex')}`;
  const allocatePort = options.allocatePort || getFreePort;

  const customPaths = {};
  if (options.env?.BACKUP_EXPORT_STAGING_DIR) {
    if (!isWithinWorkspace(workspaceDir, options.env.BACKUP_EXPORT_STAGING_DIR)) {
      throw new Error(`Cannot override BACKUP_EXPORT_STAGING_DIR to path outside workspace: ${options.env.BACKUP_EXPORT_STAGING_DIR}`);
    }
    customPaths.backupExportStagingDir = options.env.BACKUP_EXPORT_STAGING_DIR;
  }
  if (options.env?.BACKUP_RESTORE_STAGING_DIR) {
    if (!isWithinWorkspace(workspaceDir, options.env.BACKUP_RESTORE_STAGING_DIR)) {
      throw new Error(`Cannot override BACKUP_RESTORE_STAGING_DIR to path outside workspace: ${options.env.BACKUP_RESTORE_STAGING_DIR}`);
    }
    customPaths.backupRestoreStagingDir = options.env.BACKUP_RESTORE_STAGING_DIR;
  }

  const dirs = initializeWorkspaceDirectories(workspaceDir, setupToken, customPaths);

  let activeChild = null;
  let activeServerPid = null;

  async function bootServer(currentSetupToken = setupToken, currentEnv = options.env || {}) {
    if (currentEnv.BACKUP_EXPORT_STAGING_DIR && !isWithinWorkspace(workspaceDir, currentEnv.BACKUP_EXPORT_STAGING_DIR)) {
      throw new Error(`Cannot override BACKUP_EXPORT_STAGING_DIR to path outside workspace: ${currentEnv.BACKUP_EXPORT_STAGING_DIR}`);
    }
    if (currentEnv.BACKUP_RESTORE_STAGING_DIR && !isWithinWorkspace(workspaceDir, currentEnv.BACKUP_RESTORE_STAGING_DIR)) {
      throw new Error(`Cannot override BACKUP_RESTORE_STAGING_DIR to path outside workspace: ${currentEnv.BACKUP_RESTORE_STAGING_DIR}`);
    }

    let lastError;
    const maxAttempts = 3;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const port = await allocatePort();
        const baseURL = `http://127.0.0.1:${port}`;
        const info = await spawnSingleServerAttempt({
          port,
          baseURL,
          workspaceDir,
          notesDir: dirs.notesDir,
          timelapseDir: dirs.timelapseDir,
          demoNotesDir: dirs.demoNotesDir,
          residentProfileAuthorityDir: dirs.residentProfileAuthorityDir,
          evergreenInstallationStateDir: dirs.evergreenInstallationStateDir,
          sensorAuthorityDir: dirs.sensorAuthorityDir,
          uploadStagingDir: dirs.uploadStagingDir,
          backupExportStagingDir: dirs.backupExportStagingDir,
          backupRestoreStagingDir: dirs.backupRestoreStagingDir,
          setupToken: currentSetupToken,
          localAuthEnabled: options.localAuthEnabled !== undefined ? options.localAuthEnabled : '1',
          authV2Enabled: options.authV2Enabled !== undefined ? options.authV2Enabled : '0',
          envOverrides: currentEnv,
          timeoutMs: options.timeoutMs || 15000
        });

        activeChild = info.child;
        activeServerPid = info.serverPid;

        return {
          port: info.port,
          baseURL: info.baseURL,
          child: info.child,
          serverPid: info.serverPid,
          instanceToken: info.instanceToken,
          setupToken: currentSetupToken,
          workspaceDir,
          notesDir: dirs.notesDir,
          timelapseDir: dirs.timelapseDir,
          demoNotesDir: dirs.demoNotesDir,
          residentProfileAuthorityDir: dirs.residentProfileAuthorityDir,
          evergreenInstallationStateDir: dirs.evergreenInstallationStateDir,
          sensorAuthorityDir: dirs.sensorAuthorityDir,
          uploadStagingDir: dirs.uploadStagingDir,
          backupExportStagingDir: dirs.backupExportStagingDir,
          backupRestoreStagingDir: dirs.backupRestoreStagingDir,
          getOutput: info.getOutput
        };
      } catch (err) {
        lastError = err;
        if (err.code !== 'EADDRINUSE') {
          throw err;
        }
        // The failed supervisor removes its isolated workspace before exit. Recreate the exact
        // requested roots/token only after that attempt has settled, before the next boot.
        initializeWorkspaceDirectories(workspaceDir, currentSetupToken, customPaths);
      }
    }
    throw lastError || new Error(`Failed to boot isolated server after ${maxAttempts} attempts`);
  }

  let serverInfo = await bootServer(setupToken, options.env);

  const serverHandle = {
    get port() { return serverInfo.port; },
    get baseURL() { return serverInfo.baseURL; },
    get child() { return serverInfo.child; },
    get serverPid() { return serverInfo.serverPid; },
    get setupToken() { return serverInfo.setupToken; },
    get workspaceDir() { return workspaceDir; },
    get notesDir() { return dirs.notesDir; },
    get backupExportStagingDir() { return dirs.backupExportStagingDir; },
    get backupRestoreStagingDir() { return dirs.backupRestoreStagingDir; },
    get getOutput() { return serverInfo.getOutput; },

    // Coherent reset / restart: stops server cleanly before rewriting storage, no live wipes
    reset: async ({ setupToken: nextToken = serverInfo.setupToken, env: nextEnv = options.env } = {}) => {
      if (nextEnv?.BACKUP_EXPORT_STAGING_DIR && !isWithinWorkspace(workspaceDir, nextEnv.BACKUP_EXPORT_STAGING_DIR)) {
        throw new Error(`Cannot override BACKUP_EXPORT_STAGING_DIR to path outside workspace: ${nextEnv.BACKUP_EXPORT_STAGING_DIR}`);
      }
      if (nextEnv?.BACKUP_RESTORE_STAGING_DIR && !isWithinWorkspace(workspaceDir, nextEnv.BACKUP_RESTORE_STAGING_DIR)) {
        throw new Error(`Cannot override BACKUP_RESTORE_STAGING_DIR to path outside workspace: ${nextEnv.BACKUP_RESTORE_STAGING_DIR}`);
      }
      if (activeChild) {
        await terminateSupervisor(activeChild, activeServerPid);
        activeChild = null;
        activeServerPid = null;
      }
      fs.rmSync(dirs.notesDir, { recursive: true, force: true });
      fs.mkdirSync(dirs.notesDir, { recursive: true, mode: 0o700 });
      if (typeof nextToken === 'string') {
        fs.writeFileSync(path.join(dirs.notesDir, 'setup-token.txt'), `${nextToken}\n`, { encoding: 'utf8', mode: 0o600 });
      }
      serverInfo = await bootServer(nextToken, nextEnv);
      return serverHandle;
    },

    stop: async () => {
      if (activeChild) {
        await terminateSupervisor(activeChild, activeServerPid);
        activeChild = null;
        activeServerPid = null;
      }
      safeRemoveWorkspace(workspaceDir, 'gandalf-browser-');
    }
  };

  return serverHandle;
}

const test = base.extend({
  authServer: [async ({}, use) => {
    const server = await spawnIsolatedServer();
    try {
      await use(server);
    } finally {
      await server.stop();
    }
  }, { scope: 'test' }],

  baseURL: async ({ authServer }, use) => {
    await use(authServer.baseURL);
  }
});

module.exports = {
  test,
  expect,
  getFreePort,
  checkPortOccupied,
  terminateSupervisor,
  serverPidFrom,
  signalPid,
  safeRemoveWorkspace,
  buildInertIsolatedEnv,
  spawnIsolatedServer,
  createIsolatedAuthServer: spawnIsolatedServer,
  initializeWorkspaceDirectories,
  isWithinWorkspace
};
