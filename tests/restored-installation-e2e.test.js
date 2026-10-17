'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const { spawn, spawnSync } = require('child_process');
const { once } = require('events');
const Database = require('better-sqlite3');

const engineDir = process.env.BW_C20_TEST_ENGINE_DIR;
const nativeTest = engineDir ? test : test.skip;

function assertFixturePath(root, candidate) {
  expect(typeof candidate).toBe('string');
  expect(path.resolve(candidate).startsWith(`${path.resolve(root)}${path.sep}`)).toBe(true);
}

function filesUnder(root) {
  const files = [];
  function visit(directory) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const file = path.join(directory, entry.name);
      expect(entry.isSymbolicLink()).toBe(false);
      if (entry.isDirectory()) visit(file);
      else if (entry.isFile()) files.push(file);
    }
  }
  visit(root);
  return files;
}

function sourceExpectations(roots) {
  const registry = JSON.parse(fs.readFileSync(path.join(roots.N, 'terrariums.json'), 'utf8'));
  const profiles = filesUnder(roots.R).filter(file => file.endsWith('.json')).map(file => ({
    relativePath: path.relative(roots.R, file),
    bytes: fs.readFileSync(file),
    value: JSON.parse(fs.readFileSync(file, 'utf8'))
  }));
  const archived = profiles.find(profile => {
    const baseline = JSON.parse(fs.readFileSync(path.join(roots.N, profile.value.terrarium_id, 'enclosure_baseline.json'), 'utf8'));
    return baseline.residents?.some(resident => resident.id === profile.value.resident_id && resident.active === false);
  });
  expect(archived).toBeDefined();
  const care = filesUnder(roots.N).filter(file => file.includes(`${path.sep}care${path.sep}`) && file.endsWith('.jsonl'))
    .map(file => ({ relativePath: path.relative(roots.N, file), bytes: fs.readFileSync(file) }));
  expect(care.length).toBeGreaterThan(0);
  const mediaFile = filesUnder(roots.T).find(file => registry.terrariums.some(terrarium =>
    terrarium.has_camera && terrarium.camera_prefix && path.basename(file).startsWith(terrarium.camera_prefix)));
  expect(mediaFile).toBeDefined();
  const cameraOwner = registry.terrariums.find(terrarium => terrarium.has_camera &&
    terrarium.camera_prefix && path.basename(mediaFile).startsWith(terrarium.camera_prefix));
  const databaseFiles = filesUnder(roots.A).filter(file => /\.(?:sqlite|db)$/.test(file));
  expect(databaseFiles).toHaveLength(1);
  const db = new Database(databaseFiles[0], { readonly: true, fileMustExist: true });
  let reading;
  try {
    reading = db.prepare(`SELECT e.*, m.series_id FROM sensor_canonical_events e
      JOIN sensor_logical_memberships m ON m.producer_id=e.producer_id
      WHERE e.event_type='reading' ORDER BY e.observed_at_utc,e.event_rowid LIMIT 1`).get();
  } finally { db.close(); }
  expect(reading).toBeDefined();
  return {
    registry, profiles, archived, care, reading,
    media: {
      relativePath: path.relative(roots.T, mediaFile), bytes: fs.readFileSync(mediaFile),
      mtimeMs: fs.statSync(mediaFile).mtimeMs, terrariumId: cameraOwner.id
    }
  };
}

async function unusedPort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

async function launchServer(env, session = null) {
  const options = {
    cwd: path.resolve(__dirname, '..'), env, stdio: ['ignore', 'pipe', 'pipe']
  };
  const script = path.resolve(__dirname, '../server.js');
  const child = session ? session.launchWriter('server', [script], options) : spawn(process.execPath, [script], options);
  let outputBytes = 0;
  let tail = '';
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error('Real Gaia startup timed out')), 15000);
    function finish(error) {
      clearTimeout(timer);
      child.removeListener('exit', exited);
      child.removeListener('error', failed);
      child.stdout.removeListener('data', data);
      child.stderr.removeListener('data', data);
      if (error) {
        child.stdout.resume();
        child.stderr.resume();
        const closed = child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : once(child, 'close');
        child.kill('SIGKILL');
        closed.then(() => reject(error), () => reject(error));
      } else resolve();
    }
    function exited(code) {
      finish(Object.assign(new Error(`Real Gaia exited before readiness (${code})`), { exitCode: code }));
    }
    function failed() { finish(new Error('Real Gaia process could not start')); }
    function data(bytes) {
      outputBytes += bytes.length;
      if (outputBytes > 65536) return finish(new Error('Real Gaia startup output exceeded its bound'));
      tail = (tail + bytes.toString()).slice(-4096);
      if (tail.includes(`listening on port ${env.PORT}`)) finish();
    }
    child.once('exit', exited);
    child.once('error', failed);
    child.stdout.on('data', data);
    child.stderr.on('data', data);
  });
  child.stdout.resume();
  child.stderr.resume();
  return child;
}

async function stopServer(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const closed = once(child, 'close');
  const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
  child.kill('SIGTERM');
  try { await closed; } finally { clearTimeout(timer); }
}

function assertLoopbackListener(child, port) {
  const portHex = Number(port).toString(16).toUpperCase().padStart(4, '0');
  const addresses = [];
  for (const table of ['tcp', 'tcp6']) {
    const rows = fs.readFileSync(`/proc/${child.pid}/net/${table}`, 'utf8').trim().split('\n').slice(1);
    for (const row of rows) {
      const fields = row.trim().split(/\s+/);
      const [address, localPort] = fields[1].split(':');
      if (localPort === portHex && fields[3] === '0A') addresses.push(address);
    }
  }
  expect(addresses).toEqual(['0100007F']);
}

nativeTest('native manual recovery serves real authenticated Gaia with source and capture roots absent, including restart', async () => {
  expect(fs.existsSync(path.join(engineDir, 'restic'))).toBe(true);
  const { readCompletedRestoreJob } = require('../lib/backup-recovery/completed-job');
  expect(typeof readCompletedRestoreJob).toBe('function');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gaia-manual-native-http-'));
  fs.chmodSync(root, 0o700);
  let child;
  let sourceChild;
  let fixture;
  let trap;
  const outbound = [];
  try {
    const { setupTestInstallation } = require('./helpers/backup-recovery-installation');
    fixture = setupTestInstallation(root);
    for (const candidate of [fixture.sourceDir, fixture.scratchDir, fixture.destDir, fixture.passwordFile,
      fixture.appRepoDir, fixture.mediaRepoDir, ...Object.values(fixture.roots)]) assertFixturePath(root, candidate);
    const expected = sourceExpectations(fixture.roots);
    trap = http.createServer((req, res) => { outbound.push(req.method); res.writeHead(503); res.end(); });
    await new Promise(resolve => trap.listen(0, '127.0.0.1', resolve));
    const runtimeWork = path.join(root, 'runtime-work');
    fs.mkdirSync(runtimeWork, { mode: 0o700 });
    const { createBackupRecoveryService } = require('../lib/services/backup-recovery');
    const { createKeeperContinuityService } = require('../lib/services/keeper-continuity');
    const { createSensorAuthorityService } = require('../lib/services/sensor-authority');
    const { createApplyContextFactory } = require('../scripts/blue-whale-apply-context');
    const service = createBackupRecoveryService({
      createKeeperContinuityService, createSensorAuthorityService,
      createApplyContext: createApplyContextFactory({ fsImpl: fs, DatabaseImpl: Database })
    });
    const { withCoherentSourceCut } = require('../lib/source-lease');
    const reportRelative = path.join(expected.archived.value.terrarium_id, 'reports', '2026-10-01-daily-report.md');
    const reportPath = path.join(fixture.roots.N, reportRelative);
    const originalReport = Buffer.from('Independent C1 report; must not become the C2 report.\n');
    const repos = {
      binaryPath: path.join(engineDir, 'restic'), appRepoDir: fixture.appRepoDir,
      mediaRepoDir: fixture.mediaRepoDir, passwordFile: fixture.passwordFile, scratchDir: fixture.scratchDir
    };
    const repositoryFlags = [
      '--binary-path', repos.binaryPath, '--app-repo', repos.appRepoDir,
      '--media-repo', repos.mediaRepoDir, '--password-file', repos.passwordFile, '--scratch-dir', repos.scratchDir
    ];
    async function captureThroughOperator(outputPath) {
      const { main } = require('../scripts/blue-whale-backup');
      const log = jest.spyOn(console, 'log').mockImplementation(() => {});
      try {
        const code = await main(['node', 'blue-whale-backup', 'capture',
          '--root-n', fixture.roots.N, '--root-r', fixture.roots.R,
          '--root-t', fixture.roots.T, '--root-a', fixture.roots.A,
          ...repositoryFlags, '--out-point', outputPath
        ], null, { session: fixture.session });
        expect(code).toBe(0);
        return JSON.parse(fs.readFileSync(outputPath, 'utf8'));
      } finally { log.mockRestore(); }
    }
    function restoreCommand(command, extra) {
      const result = spawnSync(process.execPath, [path.resolve(__dirname, '../scripts/blue-whale-backup.js'),
        command, ...repositoryFlags, '--destination', fixture.destDir, ...extra
      ], {
        cwd: path.resolve(__dirname, '..'), timeout: 90000, maxBuffer: 1024 * 1024, encoding: 'utf8',
        env: { PATH: process.env.PATH || '/usr/bin:/bin', HOME: runtimeWork, TMPDIR: runtimeWork, LANG: 'C.UTF-8', TZ: 'Etc/UTC' }
      });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);
      const response = JSON.parse(result.stdout);
      expect(response.ok).toBe(true);
      return response;
    }
    const sourceEnv = {
      PATH: process.env.PATH || '/usr/bin:/bin', HOME: runtimeWork, TMPDIR: runtimeWork, LANG: 'C.UTF-8', TZ: 'Etc/UTC',
      PORT: path.join(root, 'source-running.sock'), LOCAL_AUTH_ENABLED: '1',
      NOTES_DIR: fixture.roots.N, RESIDENT_PROFILE_AUTHORITY_DIR: fixture.roots.R,
      TIMELAPSE_DIR: fixture.roots.T, SENSOR_AUTHORITY_DIR: fixture.roots.A,
      EVERGREEN_INSTALLATION_STATE_DIR: fixture.installationStateDir,
      SENSOR_HISTORY_SOURCE: 'pi', SENSOR_AUTHORITY_ENABLED: '0',
      PI_API_URL: `http://127.0.0.1:${trap.address().port}`,
      UPLOAD_STAGING_DIR: path.join(runtimeWork, 'source-uploads')
    };
    async function writeReport(operation) {
      const writer = fixture.session.launchWriter('server', [
        require.resolve('./helpers/backup-recovery-session-writer'), operation, reportPath
      ], { env: sourceEnv, stdio: ['ignore', 'pipe', 'pipe'] });
      writer.stdout.resume(); writer.stderr.resume();
      const [code] = await once(writer, 'close');
      expect(code).toBe(0);
    }
    await writeReport('create');
    sourceChild = await launchServer(sourceEnv, fixture.session);
    await expect(service.capture({ session: fixture.session, paths: fixture.roots, repos }))
      .rejects.toMatchObject({ code: 'SOURCE_LEASE_BUSY' });
    await stopServer(sourceChild);
    sourceChild = null;
    await withCoherentSourceCut({ session: fixture.session, limits: { maxDurationMs: 20000 } }, async () => {
      await expect(launchServer({ ...sourceEnv, PORT: path.join(root, 'source-refused.sock') }, fixture.session))
        .rejects.toMatchObject({ code: 'SOURCE_LEASE_BUSY' });
      expect(fs.existsSync(path.join(root, 'source-refused.sock'))).toBe(false);
    });
    const pointPath = path.join(root, 'point-c1.json');
    const point = await captureThroughOperator(pointPath);
    expect(point.compatibility).toEqual({ strategy: 'B', appDataFormatVersion: 2 });
    const originalPointJson = JSON.stringify(point);
    await writeReport('append');
    await captureThroughOperator(path.join(root, 'point-c2.json'));
    expect(JSON.stringify(point)).toBe(originalPointJson);
    fixture.session.close();
    fixture.workspace.close();
    fs.rmSync(fixture.sourceDir, { recursive: true });
    const { preview } = restoreCommand('preview', ['--point', pointPath]);
    expect(preview.status).toBe('preview_ready');
    const { job: restoredJob, jobPath, paths: restoredPaths } = restoreCommand('apply', [
      '--point', pointPath, '--confirmation-hash', preview.confirmationHash, '--apply'
    ]);
    expect(restoredJob.status).toBe('applied');
    const completedJob = readCompletedRestoreJob({ jobPath, configuredPaths: restoredPaths, fs, Database });
    expect(completedJob.status).toBe('applied');
    const restoredObservations = fs.readFileSync(path.join(restoredPaths.notesDir, fixture.expectedObservations.relativePath));
    expect(restoredObservations).toEqual(fixture.expectedObservations.bytes);
    expect(restoredObservations.includes(Buffer.from('candidate_only'))).toBe(false);
    for (const file of expected.care) expect(fs.readFileSync(path.join(restoredPaths.notesDir, file.relativePath))).toEqual(file.bytes);
    for (const file of expected.profiles) expect(fs.readFileSync(path.join(restoredPaths.profileDir, file.relativePath))).toEqual(file.bytes);
    expect(fs.readFileSync(path.join(restoredPaths.notesDir, reportRelative))).toEqual(originalReport);
    expect(fs.readFileSync(path.join(restoredPaths.timelapseDir, expected.media.relativePath))).toEqual(expected.media.bytes);
    expect(Math.abs(fs.statSync(path.join(restoredPaths.timelapseDir, expected.media.relativePath)).mtimeMs - expected.media.mtimeMs)).toBeLessThanOrEqual(2000);
    for (const directory of [fixture.scratchDir, fixture.appRepoDir, fixture.mediaRepoDir]) {
      if (fs.existsSync(directory)) fs.rmSync(directory, { recursive: true });
    }
    expect(fs.existsSync(fixture.sourceDir)).toBe(false);
    expect(fs.existsSync(fixture.scratchDir)).toBe(false);

    outbound.length = 0;
    const env = {
      PATH: process.env.PATH || '/usr/bin:/bin', HOME: runtimeWork, TMPDIR: runtimeWork, LANG: 'C.UTF-8', TZ: 'Etc/UTC',
      PORT: String(await unusedPort()), GAIA_RESTORED_JOB: jobPath,
      NOTES_DIR: restoredPaths.notesDir, RESIDENT_PROFILE_AUTHORITY_DIR: restoredPaths.profileDir,
      TIMELAPSE_DIR: restoredPaths.timelapseDir, SENSOR_AUTHORITY_DIR: restoredPaths.authorityDir,
      EVERGREEN_INSTALLATION_STATE_DIR: restoredPaths.installationStateDir,
      GAIA_RESTORED_HISTORY_DB: restoredPaths.historyDbPath,
      LOCAL_AUTH_ENABLED: '1', SENSOR_HISTORY_SOURCE: 'server',
      UPLOAD_STAGING_DIR: path.join(runtimeWork, 'uploads'),
      PI_API_URL: `http://127.0.0.1:${trap.address().port}`
    };
    let cookie = '';
    async function call(relative, { method = 'GET', body, authenticated = true } = {}) {
      const response = await fetch(`http://127.0.0.1:${env.PORT}${relative}`, {
        method, signal: AbortSignal.timeout(5000),
        headers: { ...(authenticated && cookie ? { Cookie: cookie } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {})
      });
      return response;
    }
    async function json(relative, options) {
      const response = await call(relative, options);
      expect(response.status).toBe(200);
      return response.json();
    }
    async function assertRecoveredHttp() {
      const profile = expected.archived.value;
      const scope = `terrarium=${encodeURIComponent(profile.terrarium_id)}`;
      const baseline = await json(`/api/baseline?${scope}`);
      expect(JSON.stringify(baseline)).toContain(profile.resident_id);
      const care = await json(`/api/resident-notes?${scope}&resident_id=${encodeURIComponent(profile.resident_id)}`);
      expect(care.terrarium_id).toBe(profile.terrarium_id);
      expect(care.resident_id).toBe(profile.resident_id);
      const weights = await json(`/api/resident-weights?${scope}&resident_id=${encodeURIComponent(profile.resident_id)}`);
      expect(weights.items.length).toBeGreaterThan(0);
      const profileBody = await json(`/api/residents/${encodeURIComponent(profile.resident_id)}/profile?${scope}`);
      expect(profileBody.profile).toEqual(profile);
      const image = await call(`/api/images/timelapse/${expected.media.relativePath.split(path.sep).map(encodeURIComponent).join('/')}?terrarium=${encodeURIComponent(expected.media.terrariumId)}`);
      expect(image.status).toBe(200);
      expect(Buffer.from(await image.arrayBuffer())).toEqual(expected.media.bytes);
      const sensorScope = `terrarium=${encodeURIComponent(expected.reading.terrarium_id)}`;
      const date = expected.reading.observed_at_utc.slice(0, 10);
      const history = await json(`/api/sensors/history?${sensorScope}&date=${date}`);
      const historicalReading = history.find(row => row.timestamp === expected.reading.observed_at_utc);
      expect(historicalReading).toBeDefined();
      const metric = expected.reading.calibrated_unit === 'C' ? 'temp_c' : 'humidity_pct';
      expect(historicalReading.probes[expected.reading.label][metric]).toBe(expected.reading.calibrated_value);
      const historyV2 = await json(`/api/sensors/history?${sensorScope}&date=${date}&format=v2`);
      expect(historyV2.contract_version).toBe('sensor-telemetry-v2');
      const historicalReadingV2 = historyV2.rows.find(row => row.timestamp === expected.reading.observed_at_utc);
      expect(historicalReadingV2).toBeDefined();
      expect(historicalReadingV2.readings[expected.reading.series_id][metric]).toBe(expected.reading.calibrated_value);
      for (const version of ['v1', 'v2']) {
        const catalogue = await json(`/api/sensors/logical-series?format=${version}`);
        expect(catalogue.contract_version).toBe(`sensor-logical-series-browser-${version}`);
        expect(catalogue.series.some(series => series.series_id === expected.reading.series_id)).toBe(true);
      }
      const trends = await json(`/api/sensor-trends?${sensorScope}&range=1d&start=${date}&end=${date}`);
      expect(trends.metadata.source_policy).toBe('server_sensor_authority');
      const trendsV2 = await json(`/api/sensor-trends?${sensorScope}&format=v2&range=1d&start=${date}&end=${date}&as_of=${encodeURIComponent(`${date}T23:59:59.000Z`)}`);
      expect(trendsV2.source).toBe('sensor_telemetry');
      const checks = await json('/api/setup-checks');
      expect(checks.readiness).toMatchObject({ historicalReadReady: true, liveIngestReady: false, hardwareReady: false });
      expect(checks.backupCutoff).toBe(point.sourceCutoff);
      for (const relative of ['/api/sensor-authority/nodes', '/api/sensors/ingest', '/api/sensors/logical-series/import/apply']) {
        const blocked = await call(relative, { method: 'POST', body: {} });
        expect([403, 503]).toContain(blocked.status);
      }
      const live = await call(`/api/cameras/${encodeURIComponent(expected.media.terrariumId)}/live`);
      expect(live.status).toBe(503);
      expect(outbound).toEqual([]);
    }
    child = await launchServer(env);
    assertLoopbackListener(child, env.PORT);
    expect((await call('/api/baseline', { authenticated: false })).status).toBe(401);
    expect((await json('/api/auth/status', { authenticated: false })).configured).toBe(false);
    const setupTokenPath = path.join(restoredPaths.notesDir, 'setup-token.txt');
    const setupToken = fs.readFileSync(setupTokenPath, 'utf8').trim();
    await json('/api/auth/setup', { method: 'POST', authenticated: false, body: {
      setupToken, username: 'RecoveryOwner', email: 'recovery-owner@example.test',
      password: 'Generated-Recovery-Password-123!', confirmPassword: 'Generated-Recovery-Password-123!'
    } });
    expect((await json('/api/auth/status', { authenticated: false })).configured).toBe(true);
    async function login() {
      const response = await call('/api/auth/login', { method: 'POST', authenticated: false,
        body: { email: 'recovery-owner@example.test', password: 'Generated-Recovery-Password-123!' } });
      expect(response.status).toBe(200);
      cookie = response.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
      expect(cookie.length).toBeGreaterThan(0);
    }
    await login();
    await assertRecoveredHttp();
    await stopServer(child);
    child = null;
    child = await launchServer(env);
    assertLoopbackListener(child, env.PORT);
    // Ordinary bootstrap can recreate a token file; it must not reopen first-owner setup.
    expect((await json('/api/auth/status', { authenticated: false })).configured).toBe(true);
    const restartSetupToken = fs.existsSync(setupTokenPath) ? fs.readFileSync(setupTokenPath, 'utf8').trim() : setupToken;
    const repeatedSetup = await call('/api/auth/setup', { method: 'POST', authenticated: false, body: {
      setupToken: restartSetupToken, username: 'UnexpectedOwner', email: 'unexpected-owner@example.test',
      password: 'Another-Generated-Password-123!', confirmPassword: 'Another-Generated-Password-123!'
    } });
    expect(repeatedSetup.status).toBe(409);
    await login();
    expect((await json('/api/auth/status')).user).toMatchObject({ username: 'recoveryowner', role: 'owner' });
    await assertRecoveredHttp();
    expect(readCompletedRestoreJob({ jobPath, configuredPaths: restoredPaths, fs, Database }).status).toBe('applied');
  } finally {
    await stopServer(sourceChild);
    await stopServer(child);
    if (fixture && fs.existsSync(fixture.sourceDir)) {
      fixture.session.close();
      fixture.workspace.close();
    }
    if (trap) {
      trap.closeAllConnections();
      await new Promise(resolve => trap.close(resolve));
    }
    fs.rmSync(root, { recursive: true });
  }
}, 120000);
