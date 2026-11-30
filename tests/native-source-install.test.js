'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { FILE, readMarker } = require('../lib/app-data-format-marker-core');
const { run } = require('../scripts/initialize-source-install-marker');
const { launchServer, stopServer, assertLoopbackListener } = require('./helpers/gaia-http-process');

let root, environment, options;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'gaia-native-install-'));
  const data = path.join(root, 'state');
  fs.mkdirSync(data, { mode: 0o700 });
  const dirs = {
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
  environment = { PATH: '', NODE_ENV: 'production', PI_API_URL: '', TZ: 'Etc/UTC',
    PORT: '0', BIND_HOST: '127.0.0.1' };
  for (const [key, name] of Object.entries(dirs)) {
    environment[key] = path.join(data, name);
    fs.mkdirSync(environment[key], { mode: 0o700 });
  }
  options = { argv: ['--native', '--apply'], cwd: root, environment };
});

afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

test.each([['--native'], ['--native --apply'], ['--native', '--apply', '--other']].map(argv => [argv]))(
  'refuses native initialization without the exact write flags (%p)', argv => {
    expect(() => run({ ...options, argv })).toThrow('Fresh source initialization refused');
    expect(fs.readdirSync(environment.EVERGREEN_INSTALLATION_STATE_DIR)).toEqual([]);
  }
);

test.each([
  ['GAIA_RESTORED_JOB', 'restored-job.json'],
  ['PI_API_URL', 'http://pi.example.test'],
  ['NODE_ENV', 'test'],
  ['NOTES_DIR', 'state/notes'],
  ['DEMO_NOTES_DIR', undefined],
  ['UPLOAD_STAGING_DIR', '/tmp'],
  ['PUBLIC_DIR', 'unexpected-public']
])('refuses unsupported manual-only configuration for %s', (key, value) => {
  expect(() => run({ ...options, environment: { ...environment, [key]: value } })).toThrow();
  expect(fs.readdirSync(environment.EVERGREEN_INSTALLATION_STATE_DIR)).toEqual([]);
});

test('refuses aliased configuration paths', () => {
  environment.DEMO_NOTES_DIR = environment.NOTES_DIR;
  expect(() => run(options)).toThrow();
  expect(fs.readdirSync(environment.EVERGREEN_INSTALLATION_STATE_DIR)).toEqual([]);
});

test('refuses a symlinked parent even when all roots otherwise match', () => {
  const parent = path.dirname(environment.NOTES_DIR);
  const alias = path.join(root, 'alias');
  fs.symlinkSync(parent, alias);
  const aliased = Object.fromEntries(Object.entries(environment).map(([key, value]) =>
    [key, value.replace(`${parent}/`, `${alias}/`)]));
  expect(() => run({ ...options, environment: aliased })).toThrow();
  expect(fs.readdirSync(environment.EVERGREEN_INSTALLATION_STATE_DIR)).toEqual([]);
});

test('refuses a nonprivate native root', () => {
  fs.chmodSync(environment.BACKUP_EXPORT_STAGING_DIR, 0o750);
  expect(() => run(options)).toThrow();
  expect(fs.readdirSync(environment.EVERGREEN_INSTALLATION_STATE_DIR)).toEqual([]);
});

test('refuses a writable staging ancestor before installing the marker', () => {
  fs.chmodSync(root, 0o770);
  expect(() => run(options)).toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_STAGING_UNSAFE' }));
  expect(fs.readdirSync(environment.EVERGREEN_INSTALLATION_STATE_DIR)).toEqual([]);
});

test('refuses unexpected entries beside the native roots', () => {
  fs.mkdirSync(path.join(root, 'state', 'old-install'));
  expect(() => run(options)).toThrow();
  expect(fs.readdirSync(environment.EVERGREEN_INSTALLATION_STATE_DIR)).toEqual([]);
});

test.each([
  ['NOTES_DIR', 'terrariums.json'],
  ['EVERGREEN_INSTALLATION_STATE_DIR', FILE],
  ['TMPDIR', '.leftover']
])('preserves preexisting %s data (%s)', (key, name) => {
  const file = path.join(environment[key], name);
  fs.writeFileSync(file, 'preexisting');
  expect(() => run(options)).toThrow();
  expect(fs.readFileSync(file, 'utf8')).toBe('preexisting');
  expect(fs.existsSync(path.join(environment.EVERGREEN_INSTALLATION_STATE_DIR, FILE)))
    .toBe(key === 'EVERGREEN_INSTALLATION_STATE_DIR');
});

function request(port, route, { body, cookie } = {}) {
  return fetch(`http://127.0.0.1:${port}${route}`, {
    method: body ? 'POST' : 'GET',
    signal: AbortSignal.timeout(5000),
    headers: { ...(body && { 'Content-Type': 'application/json' }), ...(cookie && { Cookie: cookie }) },
    body: body && JSON.stringify(body)
  });
}

test('native command, Owner setup, and manual enclosure survive a loopback-only restart', async () => {
  const script = path.resolve(__dirname, '../scripts/initialize-source-install-marker.js');
  const initialized = spawnSync(process.execPath, [script, '--native', '--apply'], {
    cwd: root, env: environment, encoding: 'utf8', timeout: 5000
  });
  expect(initialized.error).toBeUndefined();
  expect(initialized.stderr).toBe('');
  expect(initialized.status).toBe(0);
  const stateDir = environment.EVERGREEN_INSTALLATION_STATE_DIR;
  const marker = readMarker({ stateDir });
  expect(marker).toMatchObject({ app_data_format_version: 2, initialized_from: 'fresh_source_install' });
  expect(fs.statSync(path.join(stateDir, FILE)).mode & 0o777).toBe(0o600);

  let server;
  try {
    server = await launchServer(environment);
    assertLoopbackListener(server.child, server.port);

    const status = await request(server.port, '/api/auth/status');
    expect(await status.json()).toMatchObject({ configured: false, authenticated: false });
    const setupToken = fs.readFileSync(path.join(environment.NOTES_DIR, 'setup-token.txt'), 'utf8').trim();
    const password = 'Synthetic-Owner-Password-123!';
    const setup = await request(server.port, '/api/auth/setup', { body: {
      setupToken, email: 'native-owner@example.test', username: 'NativeOwner', password, confirmPassword: password
    } });
    expect(setup.status).toBe(200);
    expect(await setup.json()).toMatchObject({ configured: true, user: { role: 'owner' } });
    const cookie = setup.headers.getSetCookie()[0].split(';')[0];

    const created = await request(server.port, '/api/terrariums', { cookie, body: {
      name: 'Native enclosure', species: 'Synthetic species', has_camera: false, has_sensors: false
    } });
    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({ created: 'native-enclosure' });

    expect(await stopServer(server.child)).toEqual([0, null]);
    server = await launchServer(environment);
    assertLoopbackListener(server.child, server.port);
    const login = await request(server.port, '/api/auth/login', {
      body: { email: 'native-owner@example.test', password }
    });
    expect(login.status).toBe(200);
    const restartedCookie = login.headers.getSetCookie()[0].split(';')[0];
    const registry = await request(server.port, '/api/terrariums', { cookie: restartedCookie });
    expect(registry.status).toBe(200);
    expect(await registry.json()).toMatchObject({
      needs_setup: false,
      default_terrarium: 'native-enclosure',
      terrariums: [{ id: 'native-enclosure', name: 'Native enclosure', has_camera: false, has_sensors: false }]
    });
    expect(readMarker({ stateDir })).toEqual(marker);
    expect(await stopServer(server.child)).toEqual([0, null]);
  } finally {
    await stopServer(server?.child);
  }
}, 45000);
