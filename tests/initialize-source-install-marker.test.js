'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { BINDS, run } = require('../scripts/initialize-source-install-marker');
const { DEFAULT_DEVELOPMENT_IMAGE } = require('../scripts/check-compose-env');
const { readMarker, validateMarker } = require('../lib/app-data-format-marker-core');

let root, config, options;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'gaia-fresh-'));
  const uid = process.getuid(), gid = process.getgid();
  fs.mkdirSync(path.join(root, 'data'), { mode: 0o700 });
  for (const [name] of BINDS) fs.mkdirSync(path.join(root, 'data', name), { mode: 0o700 });
  fs.writeFileSync(path.join(root, '.env'), `TERRARIUM_UID=${uid}\nTERRARIUM_GID=${gid}\n`);
  fs.writeFileSync(path.join(root, 'docker-compose.yml'), '');
  config = { services: { app: {
    image: DEFAULT_DEVELOPMENT_IMAGE, pull_policy: 'build',
    user: `${uid}:${gid}`, build: { context: root, target: 'development' },
    environment: {
      NOTES_DIR: '/data/notes', RESIDENT_PROFILE_AUTHORITY_DIR: '/data/resident-profile-authority',
      DEMO_NOTES_DIR: '/data/demo-notes', TIMELAPSE_DIR: '/data/timelapse', PUBLIC_DIR: '/app/public',
      SENSOR_AUTHORITY_DIR: '/data/sensor-authority',
      EVERGREEN_INSTALLATION_STATE_DIR: '/data/evergreen-installation-state',
      BACKUP_RETENTION_AUDIT_DIR: '/data/backup-retention-audit',
      BACKUP_SCHEDULE_STATE_DIR: '/data/backup-scheduler-state',
      MEDIA_QUALITY_CACHE_DIR: '/data/media-quality-cache'
    },
    volumes: BINDS.map(([name, target]) => ({ type: 'bind', source: path.join(root, 'data', name), target }))
  } } };
  options = { argv: ['--apply'], cwd: root, environment: {}, execFile: jest.fn(() => JSON.stringify(config)) };
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

test('publishes a private marker once, using one render', () => {
  const marker = run(options);
  expect(marker.initialized_from).toBe('fresh_source_install');
  const stateDir = path.join(root, 'data', 'evergreen-installation-state');
  expect(readMarker({ stateDir })).toEqual(marker);
  expect(fs.statSync(path.join(stateDir, 'app-data-format.json')).mode & 0o777).toBe(0o600);
  expect(options.execFile).toHaveBeenCalledTimes(1);
  expect(options.execFile).toHaveBeenCalledWith('docker',
    ['compose', 'config', '--format', 'json'],
    { cwd: root, encoding: 'utf8', env: {} });
  expect(() => run(options)).toThrow();
  expect(readMarker({ stateDir })).toEqual(marker);
});

test.each(['compose.yaml', 'compose.yml', 'docker-compose.yaml', 'compose.override.yml',
  'compose.override.yaml', 'docker-compose.override.yml', 'docker-compose.override.yaml'])(
  'refuses discovered Compose alternative %s before rendering', name => {
    fs.writeFileSync(path.join(root, name), '');
    expect(() => run(options)).toThrow();
    expect(options.execFile).not.toHaveBeenCalled();
    expect(fs.readdirSync(path.join(root, 'data', 'evergreen-installation-state'))).toEqual([]);
  }
);

test.each(['COMPOSE_FILE=alternate.yml', 'COMPOSE_FILE: alternate.yml', 'export COMPOSE_FILE: alternate.yml', 'COMPOSE_FILE'])(
  'refuses a Compose selection declaration %s before rendering', declaration => {
    fs.appendFileSync(path.join(root, '.env'), `${declaration}\n`);
    expect(() => run(options)).toThrow();
    expect(options.execFile).not.toHaveBeenCalled();
    expect(fs.readdirSync(path.join(root, 'data', 'evergreen-installation-state'))).toEqual([]);
  }
);

test.each([
  ['EVERGREEN_CUTOVER', '0'], ['EVERGREEN_CUTOVER', 'invalid'],
  ['LOCAL_AUTH_ENABLED', '0'], ['TERRARIUM_HELPERS_ONLY', '1'], ['JEST_WORKER_ID', '1']
])('refuses rendered %s=%s before publication', (key, value) => {
  config.services.app.environment[key] = value;
  expect(() => run(options)).toThrow();
  expect(fs.readdirSync(path.join(root, 'data', 'evergreen-installation-state'))).toEqual([]);
});

test.each([undefined, null, '', '1'])('accepts enabled/default cutover value %j', value => {
  if (value !== undefined) config.services.app.environment.EVERGREEN_CUTOVER = value;
  expect(run(options).initialized_from).toBe('fresh_source_install');
});

test.each([[[]], [['--unknown']], [['--apply', '--apply']]])('requires the exact apply flag: %j', argv => {
  expect(() => run({ ...options, argv })).toThrow();
  expect(options.execFile).not.toHaveBeenCalled();
});

test('publication collision never replaces the existing marker', () => {
  const original = fs.linkSync;
  const spy = jest.spyOn(fs, 'linkSync').mockImplementation((source, target) => {
    fs.writeFileSync(target, 'foreign', { mode: 0o600 });
    return original(source, target);
  });
  try {
    expect(() => run(options)).toThrow();
    const state = path.join(root, 'data', 'evergreen-installation-state');
    expect(fs.readdirSync(state)).toEqual(['app-data-format.json']);
    expect(fs.readFileSync(path.join(state, 'app-data-format.json'), 'utf8')).toBe('foreign');
  } finally { spy.mockRestore(); }
});

test('an interrupted unlink leaves the hardlink for manual investigation', () => {
  const spy = jest.spyOn(fs, 'unlinkSync').mockImplementation(() => { throw new Error('interrupted'); });
  try {
    expect(() => run(options)).toThrow();
  } finally { spy.mockRestore(); }
  const state = path.join(root, 'data', 'evergreen-installation-state');
  expect(fs.readdirSync(state)).toHaveLength(2);
  expect(fs.statSync(path.join(state, 'app-data-format.json')).nlink).toBe(2);
  expect(() => readMarker({ stateDir: state })).toThrow();
  expect(() => run(options)).toThrow();
});

test.each([
  ['empty registry', 'notes/terrariums.json'],
  ['auth', 'notes/auth.json'],
  ['orphan', 'timelapse/orphan'],
  ['marker', 'evergreen-installation-state/app-data-format.json'],
  ['interrupted temp', 'evergreen-installation-state/.fresh-source-interrupted.tmp'],
  ['pending', 'evergreen-installation-state/pending.json']
])('refuses occupied state: %s', (_, file) => {
  fs.writeFileSync(path.join(root, 'data', file), '{}');
  expect(() => run(options)).toThrow();
  expect(fs.readFileSync(path.join(root, 'data', file), 'utf8')).toBe('{}');
});

test.each(['missing', 'extra', 'alias', 'named', 'readonly', 'uid', 'authority', 'sensor', 'profile'])(
  'refuses unsafe configuration: %s', kind => {
    const app = config.services.app;
    if (kind === 'missing') app.volumes.pop();
    if (kind === 'extra') app.volumes.push({ type: 'volume', target: '/extra' });
    if (kind === 'alias') app.volumes[0].source = app.volumes[1].source;
    if (kind === 'named') app.volumes[0].type = 'volume';
    if (kind === 'readonly') app.volumes[0].read_only = true;
    if (kind === 'uid') app.user = '1:1';
    if (kind === 'authority') app.environment.SENSOR_AUTHORITY_ENABLED = '1';
    if (kind === 'sensor') app.environment.PI_API_URL = 'http://example.invalid';
    if (kind === 'profile') options.environment.COMPOSE_PROFILES = 'restore';
    expect(() => run(options)).toThrow();
    expect(fs.readdirSync(path.join(root, 'data', 'evergreen-installation-state'))).toEqual([]);
  }
);

test('refuses symlinks and nonprivate data roots', () => {
  const dir = path.join(root, 'data', 'notes');
  fs.rmdirSync(dir);
  fs.symlinkSync(path.join(root, 'data', 'timelapse'), dir);
  expect(() => run(options)).toThrow();
  fs.unlinkSync(dir);
  fs.mkdirSync(dir, { mode: 0o755 });
  expect(() => run(options)).toThrow();
});

test('fresh provenance requires exact keys and format 2', () => {
  const value = { schema_version: 1, app_data_format_version: 2, initialized_from: 'fresh_source_install',
    initialized_at: '2026-01-01T00:00:00.000Z' };
  expect(validateMarker(value)).toEqual(value);
  expect(() => validateMarker({ ...value, app_data_format_version: 1 })).toThrow();
  expect(() => validateMarker({ ...value, migration_operation_id: 'x' })).toThrow();
  expect(() => validateMarker({ ...value, initialized_at: 'bad' })).toThrow();
});

test('safely resumes fresh-install publication after a crash between app-data-format marker and schedule journal', () => {
  const originalLink = fs.linkSync;
  let links = 0;
  const spy = jest.spyOn(fs, 'linkSync').mockImplementation((source, target) => {
    links++;
    if (links === 2) throw Object.assign(new Error('interrupted during schedule journal'), { code: 'EIO' });
    return originalLink(source, target);
  });
  try {
    expect(() => run(options)).toThrow();
  } finally { spy.mockRestore(); }
  const stateDir = path.join(root, 'data', 'evergreen-installation-state');
  const schedDir = path.join(root, 'data', 'backup-scheduler-state');
  expect(fs.readdirSync(stateDir)).toEqual(['app-data-format.json']);
  expect(fs.readdirSync(schedDir)).toEqual([]);

  // Retry cleanly resumes without duplicating marker and completes schedule journal publication!
  const resumed = run(options);
  expect(resumed).toEqual(readMarker({ stateDir }));
  expect(fs.readdirSync(schedDir)).toEqual(['.backup-schedule-journal.json']);

  // Once both publications are complete, a subsequent run still refuses!
  expect(() => run(options)).toThrow();
});

test('recovers interrupted fresh-install temp-only and temp-plus-journal crash artifacts on disk', () => {
  const { JOURNAL_FILE, JOURNAL_VERSION, validateState } = require('../lib/backup-schedule-journal-schema');
  const uid = process.getuid(), gid = process.getgid();
  const stateDir = path.join(root, 'data', 'evergreen-installation-state');
  const schedDir = path.join(root, 'data', 'backup-scheduler-state');

  // Seed committed fresh_source_install marker + leave .fresh-schedule-<32hex>.tmp (temp-only crash!)
  const marker = {
    schema_version: 1, app_data_format_version: 2,
    initialized_from: 'fresh_source_install', initialized_at: '2026-01-01T00:00:00.000Z'
  };
  fs.writeFileSync(path.join(stateDir, 'app-data-format.json'), `${JSON.stringify(marker)}\n`, { mode: 0o600 });
  const schedStat = fs.lstatSync(schedDir);
  const expectedJournal = `${JSON.stringify(validateState({
    version: JOURNAL_VERSION,
    rootIdentity: { dev: schedStat.dev, ino: schedStat.ino, uid: schedStat.uid, mode: schedStat.mode & 0o7777 },
    latestVerifiedCycle: null, activeCycle: null, retryState: null,
    reconciliationLatched: null, restoreFenced: false, runs: []
  }, uid))}\n`;
  const tempLeaf1 = `.fresh-schedule-${'a'.repeat(32)}.tmp`;
  fs.writeFileSync(path.join(schedDir, tempLeaf1), expectedJournal.slice(0, 20), { mode: 0o600 });
  const res1 = run(options);
  expect(res1).toEqual(marker);
  expect(fs.readdirSync(schedDir)).toEqual([JOURNAL_FILE]);
  expect(fs.statSync(path.join(schedDir, JOURNAL_FILE)).nlink).toBe(1);

  // Simulate crash between linkSync and unlinkSync (temp + hardlinked journal, nlink === 2)!
  const tempLeaf2 = `.fresh-schedule-${'b'.repeat(32)}.tmp`;
  fs.linkSync(path.join(schedDir, JOURNAL_FILE), path.join(schedDir, tempLeaf2));
  expect(fs.statSync(path.join(schedDir, JOURNAL_FILE)).nlink).toBe(2);
  const res2 = run(options);
  expect(res2).toEqual(marker);
  expect(fs.readdirSync(schedDir)).toEqual([JOURNAL_FILE]);
  expect(fs.statSync(path.join(schedDir, JOURNAL_FILE)).nlink).toBe(1);
  expect(uid).toBe(process.getuid());
  expect(gid).toBe(process.getgid());
});
