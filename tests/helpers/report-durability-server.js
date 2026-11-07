'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const { fork } = require('child_process');
const { createReportExecutionGroup } = require('../../lib/server-wiring/report-execution-group');
const { buildReadonlyComputeDeps } = require('../../lib/server-wiring/report-worker-entry');
const { createDiagnosticService } = require('../../lib/services/diagnostic');
const { createReportLatestStore } = require('../../lib/report-latest-store');
const { createDiagnosticRouter } = require('../../routes/diagnostic');

async function serve(options, target) {
  const express = require('express');
  let compilerFault = false, syncFault = false, replacementVisible = false, dropPost = false, postCount = 0;
  const failures = [];
  const scope = { id: options.terrariumId, kind: 'enclosure' };
  const deps = buildReadonlyComputeDeps({ fs, path, notesDir: options.notesDir, registryFile: options.registryFile, residentContextEnabled: true });
  const paths = deps.getTerrariumPaths(scope.id);
  const storeFs = { ...fs,
    renameSync(from, to) { fs.renameSync(from, to); if (path.basename(to) === 'latest.json') replacementVisible = true; },
    promises: { ...fs.promises, async open(...args) {
      const handle = await fs.promises.open(...args);
      if ((await handle.stat()).isDirectory()) {
        const sync = handle.sync.bind(handle);
        handle.sync = async () => {
          if (syncFault && replacementVisible) throw Object.assign(new Error('controlled directory sync failure'), { code: 'EIO' });
          return sync();
        };
      }
      return handle;
    } }
  };
  const store = createReportLatestStore({ fs: storeFs, path, notesDir: options.notesDir });
  const executor = createReportExecutionGroup({ fs, path, notesDir: options.notesDir, registryFile: options.registryFile,
    spoolRoot: options.spoolRoot, sensorHistorySource: 'server', dbPath: options.dbPath,
    installationTimezone: 'America/Los_Angeles', env: { TZ: 'America/Los_Angeles' }, residentContextEnabled: true,
    fork: (entry, args, forkOptions) => fork(compilerFault ? require.resolve('./report-durability-fault-worker') : entry, args, forkOptions),
    logger: { error: line => { failures.push(JSON.parse(line.slice('[reports] generation-failure '.length))); } }
  });
  const service = createDiagnosticService({ ...deps, fs, path, notesDir: options.notesDir, reportLatestStore: store,
    reportExecutor: executor, dateFactory: () => new Date(options.asOf),
    resolveRegisteredReportScope: id => id === scope.id ? scope : null,
    reportRestoreFence: { isBlocked: () => false, epoch: () => 0 }
  });
  const app = express();
  app.use(express.static(path.resolve(__dirname, '../../public')));
  app.get('/api/auth/status', (_req, res) => res.json({ enabled: false, authenticated: true, configured: false, role: 'owner' }));
  app.get('/api/demo/status', (_req, res) => res.json({ provisioned: false, terrariumId: scope.id }));
  app.get('/api/terrariums', (_req, res) => res.json({ scope: 'real', default_terrarium: scope.id, terrariums: [paths.terrarium] }));
  app.get('/api/config', (_req, res) => res.json({ temperatureUnit: 'c' }));
  app.get('/api/onboarding-checklist', (_req, res) => res.json({ summary: { status: 'complete' }, items: [] }));
  app.get('/api/overview', (_req, res) => res.json({ scope: 'installation', checked_at: options.asOf, timezone: 'America/Los_Angeles',
    items: [{ terrarium: paths.terrarium, sensors: { status: 'available', probes: [] }, camera: { status: 'not_configured' }, targets: { status: 'empty' } }], next_cursor: null }));
  app.use((req, res, next) => {
    req.tPaths = paths;
    if (req.method === 'POST' && req.path === '/api/reports') {
      postCount++;
      if (dropPost) { dropPost = false; res.write = () => { res.destroy(); return false; }; }
    }
    next();
  });
  app.use(createDiagnosticRouter({ service, routes: ['reports', 'progress'] }));
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  target.send({ type: 'ready', baseURL: `http://127.0.0.1:${server.address().port}`, pid: process.pid });
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await executor.stop();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    target.exit(0);
  };
  target.on('message', async message => {
    if (message.type === 'control') {
      compilerFault = message.compilerFault === true; syncFault = message.syncFault === true; replacementVisible = false; dropPost = message.dropPost === true;
      target.send({ type: 'reply', token: message.token, postCount, failures });
    } else if (message.type === 'stats') target.send({ type: 'reply', token: message.token, postCount, failures });
    else if (message.type === 'stop') await stop();
  });
  target.once('SIGTERM', stop);
}

async function startReportDurabilityServer(options, { forkImpl = fork, killGroup = (pid, signal) => process.kill(-pid, signal), startupMs = 20000 } = {}) {
  const child = forkImpl(__filename, [], { detached: true, execArgv: [],
    env: { PATH: '/usr/bin:/bin', NODE_ENV: 'test', TZ: 'America/Los_Angeles', TMPDIR: options.spoolRoot },
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  const pending = new Map();
  let sequence = 0, resolveExit, terminal = false;
  const exited = new Promise(resolve => { resolveExit = resolve; });
  const settle = (code, signal) => {
    if (terminal) return;
    terminal = true;
    for (const entry of pending.values()) { clearTimeout(entry.timer); entry.reject(new Error('Durability server stopped before its reply.')); }
    pending.clear(); resolveExit({ code, signal });
  };
  child.once('exit', settle); child.once('close', settle);
  const terminate = signal => { if (Number.isSafeInteger(child.pid) && child.pid > 0) { try { killGroup(child.pid, signal); } catch (_) {} } };
  let stopPromise;
  const stop = () => {
    if (!stopPromise) stopPromise = (async () => {
      if (!terminal && child.connected && child.exitCode === null && child.signalCode === null) {
        try { child.send({ type: 'stop' }); } catch (_) { terminate('SIGTERM'); }
      }
      const deadline = setTimeout(() => terminate('SIGKILL'), 15000);
      try { return await exited; } finally { clearTimeout(deadline); }
    })();
    return stopPromise;
  };
  let rejectReady;
  const ready = new Promise((resolve, reject) => {
    rejectReady = reject;
    child.once('error', () => reject(new Error('Durability server failed to start.')));
    child.once('exit', () => reject(new Error('Durability server exited before readiness.')));
    child.once('close', () => reject(new Error('Durability server closed before readiness.')));
    child.on('message', message => {
      if (message.type === 'ready') resolve(message);
      else if (message.type === 'reply') {
        const entry = pending.get(message.token);
        if (entry) { clearTimeout(entry.timer); entry.resolve(message); pending.delete(message.token); }
      }
      else if (message.type === 'error') reject(new Error('Durability server setup failed.'));
    });
  });
  const { notesDir, registryFile, spoolRoot, dbPath, terrariumId, asOf } = options;
  const readinessDeadline = setTimeout(() => rejectReady(new Error('Durability server readiness deadline exceeded.')), startupMs);
  let data;
  try {
    child.send({ type: 'start', options: { notesDir, registryFile, spoolRoot, dbPath, terrariumId, asOf } });
    data = await ready;
  } catch (error) {
    terminate('SIGTERM');
    await stop();
    throw error;
  } finally { clearTimeout(readinessDeadline); }
  const request = (type, values = {}) => {
    const { promise, resolve, reject } = Promise.withResolvers();
    const token = `${++sequence}`;
    const timer = setTimeout(() => { pending.delete(token); reject(new Error('Durability control reply deadline exceeded.')); }, 10000);
    pending.set(token, { resolve, reject, timer });
    try { child.send({ type, token, ...values }); } catch (_) { clearTimeout(timer); pending.delete(token); reject(new Error('Durability control channel unavailable.')); }
    return promise;
  };
  return { ...data, control: values => request('control', values), stats: () => request('stats'),
    async stop() {
      const outcome = await stop();
      if (outcome.code !== 0 || outcome.signal !== null) throw new Error('Durability server did not settle cleanly; preserve fixtures.');
    }
  };
}

if (require.main === module) {
  process.once('message', message => {
    if (message.type === 'start') void serve(message.options, process).catch(() => process.send({ type: 'error' }, () => process.exit(1)));
  });
}

module.exports = { startReportDurabilityServer };
