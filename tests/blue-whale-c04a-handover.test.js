'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { run } = require('../scripts/initialize-source-install-marker');
const { initializeRestoreMarker } = require('../lib/app-data-format-marker-core');
const crypto = require('crypto');
const http = require('http');
const Database = require('better-sqlite3');
const { createBlueWhaleC02aFixture } = require('./helpers/blue-whale-c02a-fixture');
const { createSelectiveBackupArchiveToFile } = require('../lib/backup-selective-export');
const { readZipEntryBuffer } = require('../lib/archive-helper');
const { restoreDla } = require('../lib/sensor-authority-dla');
const { createPointIndex } = require('../lib/backup-recovery/descriptor');
const { REQUIRED_CATEGORIES, readCompletedRestoreJob } = require('../lib/backup-recovery/completed-job');
const { restoreJobPaths, writeRestoreJobRecord } = require('../lib/restore-jobs');
const { WIRE_FORMAT, AUTHORITY_FORMAT } = require('../lib/keeper-continuity-schema');
const { resolveRestoredInstallationContext } = require('../lib/server-wiring/restored-installation-group');
const { unusedPort, launchServer, stopServer, assertLoopbackListener } = require('./helpers/gaia-http-process');

const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const jobId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const recoveryId = 'c'.repeat(32);

function privateDirectory(directory) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  return directory;
}

function privateFile(file, data) {
  privateDirectory(path.dirname(file));
  fs.writeFileSync(file, data, { mode: 0o600 });
}

async function restoredFixture() {
  const source = await createBlueWhaleC02aFixture();
  try {
    const root = privateDirectory(path.join(source.root, 'installation'));
    const paths = Object.fromEntries(Object.entries({
      notesDir: 'notes', profileDir: 'resident-profile-authority', timelapseDir: 'timelapse',
      authorityDir: 'sensor-authority', installationStateDir: 'evergreen-installation-state'
    }).map(([key, name]) => [key, privateDirectory(path.join(root, name))]));
    const historyRoot = privateDirectory(path.join(root, 'sensor-history'));
    privateDirectory(path.join(paths.notesDir, 'auth'));
    const baseline = { schema_version: 2, terrarium_id: 'terra', bioactive: false, plants: [], equipment: [],
      installation_timezone: 'Etc/UTC', provenance: { source: 'seed' }, residents: [],
      primary_resident_id: null, periods: [] };
    baseline.context_epoch = require('../lib/occupancy-authority').contextEpoch(baseline);
    privateFile(path.join(source.notesDir, 'terra', 'enclosure_baseline.json'), JSON.stringify(baseline));
    const observation = { id: 'c04a-observation', timestamp: '2026-10-01T11:00:00.000Z',
      type: 'caretaker_note', note: 'historical c04a note', resident_sighted: true };
    privateFile(path.join(source.notesDir, 'terra', 'observations', '2026-10-01-observations.jsonl'),
      `${JSON.stringify(observation)}\n`);
    fs.cpSync(source.notesDir, paths.notesDir, { recursive: true });
    const cutoff = new Date().toISOString();
    const destination = path.join(source.root, 'handover.zip');
    const exported = await createSelectiveBackupArchiveToFile({
      notesDir: source.notesDir, registry: source.registry, generatedAt: cutoff,
      selection: { format_version: 2, categories: ['core', 'observations', 'sensor_authority'],
        terrariums: source.registry.terrariums.map(item => item.id) },
      tmpPath: `${destination}.tmp`, destPath: destination, scratchDir: path.join(source.root, 'handover-scratch'),
      ports: { sensorAuthorityArchiveEnabled: true, snapshotLogicalAuthorityForExport: source.snapshotProvider,
        Database, fs, snapshotBaselineFiles: async files => files }
    });
    const zip = fs.readFileSync(destination);
    const manifest = exported.manifest;
    const archiveSha256 = hash(zip);
    await restoreDla({
      manifest, readChunk: entry => readZipEntryBuffer(zip, entry), recoveryRoot: historyRoot,
      recoveryId, archiveSha256, jobId, fs, Database,
      protectedRoots: { authorityDir: paths.authorityDir, liveDir: paths.authorityDir,
        notesDir: paths.notesDir, authDir: path.join(paths.notesDir, 'auth'), mediaDir: paths.timelapseDir }
    });
    paths.historyDbPath = path.join(historyRoot, recoveryId, 'dla.sqlite');
    const authorityBytes = await readZipEntryBuffer(zip, 'sensor-authority/manifest.json');
    const manifestBytes = await readZipEntryBuffer(zip, 'backup-manifest.json');
    const continuityBytes = Buffer.from(JSON.stringify({ format: WIRE_FORMAT, version: 2,
      archive_scope: 'keeper_continuity', generated_at: cutoff, events: [] }));
    privateFile(path.join(paths.notesDir, 'keeper-continuity', 'events.json'),
      JSON.stringify({ format: AUTHORITY_FORMAT, version: 1, events: [] }));
    const evidence = path.join(paths.installationStateDir, 'recovery-evidence');
    for (const [name, bytes] of [['backup-manifest.json', manifestBytes],
      ['sensor-authority-manifest.json', authorityBytes], ['keeper-continuity-events.json', continuityBytes]]) {
      privateFile(path.join(evidence, name), bytes);
    }
    initializeRestoreMarker({ stateDir: paths.installationStateDir, restoreOperationId: jobId,
      pointBinding: archiveSha256, restoreInstant: cutoff });
    const rootIdentity = Object.fromEntries(Object.entries({
      notes: paths.notesDir, profile: paths.profileDir, timelapse: paths.timelapseDir,
      authority: paths.authorityDir, installationState: paths.installationStateDir
    }).map(([key, directory]) => {
      const stat = fs.statSync(directory, { bigint: true });
      return [key, { dev: String(stat.dev), ino: String(stat.ino) }];
    }));
    const dlaRoot = manifest.sensor_authority.dla_root;
    const point = createPointIndex({ pointId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', sourceCutoff: cutoff,
      nativeIds: { app: 'a'.repeat(64), media: 'b'.repeat(64) }, manifestSha256: hash(manifestBytes) });
    const job = {
      id: jobId, sha256: archiveSha256, status: 'applied', recoveryId, dlaPublished: true,
      dlaCheckpoint: { phase: 'published', recoveryId, dlaRoot },
      sensorAuthorityResult: { recovery_id: recoveryId, dla_root: dlaRoot },
      sensorAuthorityManifestSha256: hash(authorityBytes), continuityEvidenceSha256: hash(continuityBytes),
      continuityPlan: { archive_scope: 'keeper_continuity', archive_sha256: hash(continuityBytes), event_count: 0 },
      categoryCheckpoints: Object.fromEntries(REQUIRED_CATEGORIES.map(category => [category, { phase: 'complete' }])),
      manualRecovery: { point, paths, completedCategories: [...REQUIRED_CATEGORIES], rootIdentity,
        historySha256: hash(fs.readFileSync(paths.historyDbPath)) }
    };
    const store = privateDirectory(path.join(source.root, 'jobs'));
    const jobPath = restoreJobPaths(store, jobId).recordPath;
    writeRestoreJobRecord(jobPath, job);
    expect(readCompletedRestoreJob({ jobPath, configuredPaths: paths, fs, Database }).status).toBe('applied');
    return { source, paths, cutoff, jobPath, observation };
  } catch (error) {
    await source.cleanup();
    throw error;
  }
}

const nativeRoots = {
  NOTES_DIR: 'notes',
  RESIDENT_PROFILE_AUTHORITY_DIR: 'resident-profile-authority',
  DEMO_NOTES_DIR: 'demo-notes',
  TIMELAPSE_DIR: 'timelapse',
  SENSOR_AUTHORITY_DIR: 'sensor-authority',
  EVERGREEN_INSTALLATION_STATE_DIR: 'evergreen-installation-state',
  MEDIA_QUALITY_CACHE_DIR: 'media-quality-cache',
  BACKUP_EXPORT_STAGING_DIR: 'backup-export-staging',
  BACKUP_RESTORE_STAGING_DIR: 'backup-restore-staging',
  UPLOAD_STAGING_DIR: 'upload-staging',
  TMPDIR: 'tmp'
};

function nativeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'c04a-native-'));
  const data = path.join(root, 'data');
  fs.mkdirSync(data, { mode: 0o700 });
  const environment = Object.fromEntries(Object.entries(nativeRoots).map(([key, name]) => {
    const directory = path.join(data, name);
    fs.mkdirSync(directory, { mode: 0o700 });
    return [key, directory];
  }));
  return { root, environment, markerPath: path.join(environment.EVERGREEN_INSTALLATION_STATE_DIR, 'app-data-format.json') };
}

test('native fresh bootstrap publishes format 2 with private permissions', () => {
  const fixture = nativeFixture();
  try {
    const marker = run({ argv: ['--native', '--apply'], environment: fixture.environment });
    expect(marker).toMatchObject({ app_data_format_version: 2, initialized_from: 'fresh_source_install' });
    expect(JSON.parse(fs.readFileSync(fixture.markerPath, 'utf8'))).toEqual(marker);
    expect(fs.statSync(fixture.markerPath).mode & 0o777).toBe(0o600);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('native fresh bootstrap refuses populated restored roots without changing their marker', () => {
  const fixture = nativeFixture();
  try {
    initializeRestoreMarker({
      stateDir: fixture.environment.EVERGREEN_INSTALLATION_STATE_DIR,
      restoreOperationId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      pointBinding: 'e'.repeat(64),
      restoreInstant: '2026-10-16T12:00:00.000Z'
    });
    fs.writeFileSync(path.join(fixture.environment.NOTES_DIR, 'terrariums.json'), '{}', { mode: 0o600 });
    const before = fs.readFileSync(fixture.markerPath);
    expect(() => run({ argv: ['--native', '--apply'], environment: fixture.environment })).toThrow();
    expect(fs.readFileSync(fixture.markerPath)).toEqual(before);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('fresh format-2 provenance cannot impersonate a completed restore', async () => {
  const fixture = await restoredFixture();
  try {
    const { paths, jobPath, cutoff } = fixture;
    privateFile(path.join(paths.installationStateDir, 'app-data-format.json'), JSON.stringify({
      schema_version: 1, app_data_format_version: 2, initialized_from: 'fresh_source_install', initialized_at: cutoff
    }));
    expect(() => readCompletedRestoreJob({ jobPath, configuredPaths: paths, fs, Database })).toThrow();
    expect(() => resolveRestoredInstallationContext({
      env: { GAIA_RESTORED_JOB: jobPath, GAIA_RESTORED_HISTORY_DB: paths.historyDbPath, LOCAL_AUTH_ENABLED: '1' },
      configuredPaths: paths, fs, Database
    })).toThrow();
  } finally {
    await fixture.source.cleanup();
  }
}, 60000);

test('real restored server hands historical data to a fresh owner and remains read-only after restart', async () => {
  const fixture = await restoredFixture();
  const { source, paths, cutoff, jobPath } = fixture;
  let child, trap;
  const outbound = [];
  try {
    trap = http.createServer((req, res) => { outbound.push(req.url); res.writeHead(503); res.end(); });
    await new Promise(resolve => trap.listen(0, '127.0.0.1', resolve));
    const env = {
      PATH: process.env.PATH, NODE_PATH: process.env.NODE_PATH, HOME: source.root, TMPDIR: source.root,
      LANG: 'C.UTF-8', TZ: 'Etc/UTC', PORT: String(await unusedPort()), BIND_HOST: '0.0.0.0',
      NOTES_DIR: paths.notesDir, RESIDENT_PROFILE_AUTHORITY_DIR: paths.profileDir,
      TIMELAPSE_DIR: paths.timelapseDir, SENSOR_AUTHORITY_DIR: paths.authorityDir,
      EVERGREEN_INSTALLATION_STATE_DIR: paths.installationStateDir, GAIA_RESTORED_JOB: jobPath,
      GAIA_RESTORED_HISTORY_DB: paths.historyDbPath, LOCAL_AUTH_ENABLED: '1',
      SENSOR_HISTORY_SOURCE: 'server', UPLOAD_STAGING_DIR: path.join(source.root, 'uploads'),
      PI_API_URL: `http://127.0.0.1:${trap.address().port}`
    };
    let cookie = '';
    async function call(url, { method = 'GET', body, authenticated = true } = {}) {
      return fetch(`http://127.0.0.1:${env.PORT}${url}`, {
        method, signal: AbortSignal.timeout(5000),
        headers: { ...(authenticated && cookie ? { Cookie: cookie } : {}),
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) })
      });
    }
    async function json(url, options) {
      const response = await call(url, options);
      expect(response.status).toBe(200);
      return response.json();
    }
    const password = `C04a-${crypto.randomBytes(16).toString('hex')}!`;
    const credentials = { email: 'c04a-owner@example.test', password };
    async function login() {
      const response = await call('/api/auth/login', { method: 'POST', authenticated: false, body: credentials });
      expect(response.status).toBe(200);
      cookie = response.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
      expect(cookie).not.toBe('');
    }
    async function historicalReads() {
      const checks = await json('/api/setup-checks');
      expect(checks.readiness).toMatchObject({ historicalReadReady: true, liveIngestReady: false, hardwareReady: false });
      expect(checks.backupCutoff).toBe(cutoff);
      expect(checks.backup_cutoff).toBe(cutoff);
      const checksText = JSON.stringify(checks);
      expect(checksText).toContain('HISTORICAL_RESTORED');
      expect(checksText).toContain('"check_state":"historical"');
      const history = await json('/api/sensors/history?terrarium=terra&date=2026-09-30');
      expect(history.some(row => row.timestamp === '2026-09-30T23:59:00.000Z' && row.probes.temp.temp_c === 22.25)).toBe(true);
      const excluded = await json('/api/sensors/history?terrarium=terra&date=2026-10-01');
      expect(excluded.some(row => row.timestamp === '2026-10-01T12:00:00.000Z')).toBe(false);
      const historyV2 = await json('/api/sensors/history?terrarium=terra&date=2026-09-30&format=v2');
      expect(historyV2.contract_version).toBe('sensor-telemetry-v2');
      expect(historyV2.rows.some(row => row.readings[source.generated.seriesId]?.temp_c === 22.25)).toBe(true);
      for (const version of ['v1', 'v2']) {
        const catalogue = await json(`/api/sensors/logical-series?format=${version}`);
        expect(catalogue.contract_version).toBe(`sensor-logical-series-browser-${version}`);
        expect(catalogue.series.some(series => series.series_id === source.generated.seriesId)).toBe(true);
        const trends = await json(`/api/sensor-trends?terrarium=terra&format=${version}&range=1d&start=2026-09-30&end=2026-09-30&as_of=2026-09-30T23%3A59%3A59.000Z`);
        expect(trends.source).toBe('sensor_telemetry');
        if (version === 'v1') {
          expect(trends.metadata.source_policy).toBe('server_sensor_authority');
          expect(trends.buckets).toEqual(expect.arrayContaining([
            expect.objectContaining({ samples: 1, temp_c: 22.25 })
          ]));
        } else {
          expect(trends.buckets.some(bucket => bucket.samples === 1 &&
            bucket.probes[source.generated.seriesId]?.temp_c === 22.25)).toBe(true);
        }
      }
      const observations = await json('/api/observations?terrarium=terra&date=2026-10-01');
      expect(observations).toContainEqual(expect.objectContaining({ note: fixture.observation.note }));
      for (const endpoint of ['/api/sensors/history?terrarium=unknown-c04a-habitat&date=2026-09-30',
        '/api/observations?terrarium=unknown-c04a-habitat']) {
        expect([400, 404]).toContain((await call(endpoint)).status);
      }
      const report = await json('/api/reports?terrarium=terra&start=2026-09-30&end=2026-10-01');
      expect(JSON.stringify(report)).toContain('22.25');
      expect(JSON.stringify(report)).toContain(fixture.observation.note);
      expect((await json('/api/reports/latest?terrarium=terra')).status).toBe('absent');
      expect((await call('/api/reports/latest?terrarium=terra')).headers.get('x-gaia-restored-mode')).toBe('read-only');
    }
    ({ child } = await launchServer(env));
    assertLoopbackListener(child, env.PORT);
    expect((await call('/api/baseline', { authenticated: false })).status).toBe(401);
    expect((await json('/api/auth/status', { authenticated: false })).configured).toBe(false);
    const tokenFile = path.join(paths.notesDir, 'setup-token.txt');
    const setup = { setupToken: fs.readFileSync(tokenFile, 'utf8').trim(), username: 'RecoveryOwner',
      ...credentials, confirmPassword: password };
    await json('/api/auth/setup', { method: 'POST', authenticated: false, body: setup });
    await login();
    await historicalReads();
    for (const [url, method, status, code] of [
      ['/api/node/v1/sensor-batches', 'POST', 503, 'RESTORED_MACHINE_UNAVAILABLE'],
      ['/api/sensors/ingest', 'POST', 503, 'RESTORED_MACHINE_UNAVAILABLE'],
      ['/api/sensor-authority/nodes', 'POST', 503, 'RESTORED_MACHINE_UNAVAILABLE'],
      ['/api/cameras/terra/live', 'GET', 503, 'RESTORED_HARDWARE_UNAVAILABLE'],
      ['/api/reports?terrarium=terra', 'POST', 403, 'RESTORED_INSTALLATION_READ_ONLY'],
      ['/api/setup-checks/retest', 'POST', 403, 'RESTORED_INSTALLATION_READ_ONLY'],
      ['/api/observations', 'POST', 403, 'RESTORED_INSTALLATION_READ_ONLY']
    ]) {
      const response = await call(url, { method, ...(method === 'POST' ? { body: {} } : {}) });
      expect(response.status).toBe(status);
      expect((await response.json()).code).toBe(code);
    }
    expect(outbound).toEqual([]);
    await stopServer(child);
    child = null;
    ({ child } = await launchServer(env));
    assertLoopbackListener(child, env.PORT);
    expect((await json('/api/auth/status', { authenticated: false })).configured).toBe(true);
    expect((await call('/api/auth/setup', { method: 'POST', authenticated: false, body: setup })).status).toBe(409);
    await login();
    await historicalReads();
    expect(outbound).toEqual([]);
  } finally {
    await stopServer(child);
    if (trap) {
      trap.closeAllConnections();
      await new Promise(resolve => trap.close(resolve));
    }
    await source.cleanup();
  }
}, 60000);
