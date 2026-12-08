'use strict';

const config = require('../lib/backup-schedule-config');

const base = { version: 1, hour: 2, minute: 30, destinationId: 'main', encryptionMode: 'plain',
  scriptMode: 'module', camera: { dest: '/camera-backup', sourceMode: 'local' } };
const options = raw => ({ env: { BACKUP_SCHEDULE_ENABLED: '1', BACKUP_SCHEDULE_JSON: JSON.stringify(raw) },
  notesDir: '/notes', timelapseDir: '/frames' });

test('disabled and invalid environment fails closed', () => {
  expect(config.parseBackupScheduleConfig().state).toBe('disabled');
  expect(config.parseBackupScheduleConfig({ env: { BACKUP_SCHEDULE_ENABLED: '0' } }).state).toBe('disabled');
  for (const env of [null, new Proxy({}, {}), { BACKUP_SCHEDULE_ENABLED: 'yes' }, { BACKUP_SCHEDULE_ENABLED: '1' }]) {
    expect(config.parseBackupScheduleConfig({ env }).code).toBe('BACKUP_SCHEDULE_CONFIG_INVALID');
  }
});

test('normalizes configurations and enforces paths and destination', () => {
  const result = config.parseBackupScheduleConfig(options(base));
  expect(result.state).toBe('available');
  expect(result.schedule.camera.sourceDir).toBe('/frames');
  expect(Object.isFrozen(result.schedule.camera)).toBe(true);
  expect(result.configRevision).toHaveLength(64);
  expect(config.parseBackupScheduleConfig({ ...options(base), destinationConfigSnapshot: { enabled: false } }).code)
    .toBe('BACKUP_SCHEDULE_DESTINATION_UNCONFIGURED');
  expect(config.parseBackupScheduleConfig(options({ ...base, camera: { ...base.camera, dest: '/notes/backups' } })).code)
    .toBe('BACKUP_SCHEDULE_PATH_OVERLAP');
  expect(config.parseBackupScheduleConfig(options({ ...base, encryptionMode: 'encrypted' })).code)
    .toBe('BACKUP_SCHEDULE_ENCRYPTION_ACK_REQUIRED');
  expect(config.parseBackupScheduleConfig(options({ ...base, hour: 24 })).state).toBe('invalid-configuration');
});

test('resolves state and camera exclusion safely', () => {
  expect(config.resolveScheduleStateDir({ notesDir: '/a/notes' })).toBe('/a/backup-scheduler-state');
  expect(config.resolveScheduleStateDir({ env: { BACKUP_SCHEDULE_STATE_DIR: '/state' } })).toBe('/state');
  expect(config.resolveScheduleStateDir({ env: { BACKUP_SCHEDULE_STATE_DIR: 'relative' } })).toBeNull();
  expect(config.resolveScheduleStateDir()).toBeNull();
  expect(config.extractCameraDestForExclusion(options(base).env)).toBe('/camera-backup');
  expect(config.extractCameraDestForExclusion({ BACKUP_SCHEDULE_ENABLED: '0', BACKUP_SCHEDULE_JSON: JSON.stringify(base) })).toBeNull();
  expect(config.extractCameraDestForExclusion({ BACKUP_SCHEDULE_ENABLED: '1', BACKUP_SCHEDULE_JSON: '{"camera":{"dest":"/a"},"camera":{}}' })).toBeNull();
  expect(config.extractCameraDestForExclusion(new Proxy({}, {}))).toBeNull();
  expect(config.extractScheduleStateDirForExclusion(options(base).env, '/a/notes')).toBe('/a/backup-scheduler-state');
  expect(config.extractScheduleStateDirForExclusion({ BACKUP_SCHEDULE_ENABLED: '0', BACKUP_SCHEDULE_STATE_DIR: '/state' }, '/a/notes')).toBeNull();
  expect(config.extractScheduleStateDirForExclusion({ BACKUP_SCHEDULE_ENABLED: '1', BACKUP_SCHEDULE_STATE_DIR: 'relative' }, '/a/notes')).toBeNull();
  expect(config.extractScheduleStateDirForExclusion(new Proxy({}, {}), '/a/notes')).toBeNull();
  expect(config.extractScheduleStateDirForExclusion(options(base).env, '/a/notes', { isAbsolute() { throw Error(); } })).toBeNull();
  expect(config.parseBackupScheduleConfig(options({ ...base, pythonBin: '/bin/sh' })).state).toBe('invalid-configuration');
});

test('ssh, zipapp, and malformed configuration validation', () => {
  const ssh = { ...base, camera: { dest: '/camera-backup', sourceMode: 'ssh',
    sourceSsh: 'user@host', remoteCommand: 'backup' } };
  expect(config.parseBackupScheduleConfig(options(ssh)).state).toBe('available');
  expect(config.parseBackupScheduleConfig(options({ ...ssh, camera: { ...ssh.camera, forcedCommand: true } })).state)
    .toBe('invalid-configuration');
  expect(config.parseBackupScheduleConfig(options({ ...base, scriptMode: 'zipapp', zipappPath: '/app.pyz' })).state)
    .toBe('available');
  expect(config.parseBackupScheduleConfig(options({ ...base, scriptMode: 'zipapp' })).state).toBe('invalid-configuration');
});

test('environment descriptors and dependency failures are contained', () => {
  const getter = Object.defineProperty({}, 'BACKUP_SCHEDULE_STATE_DIR', { get() { throw Error(); } });
  expect(config.resolveScheduleStateDir({ env: getter })).toBeNull();
  expect(config.resolveScheduleStateDir({ env: new Proxy({}, {}) })).toBeNull();
  expect(config.resolveScheduleStateDir({ notesDir: '/notes', path: { resolve() { throw Error(); } } })).toBeNull();
  const jsonGetter = Object.defineProperty({}, 'BACKUP_SCHEDULE_JSON', { get() { throw Error(); } });
  expect(config.extractCameraDestForExclusion(jsonGetter)).toBeNull();
  expect(config.extractCameraDestForExclusion()).toBeNull();
  expect(config.extractCameraDestForExclusion(options(base).env, { isAbsolute() { throw Error(); } })).toBeNull();
  const enabledGetter = Object.defineProperty({}, 'BACKUP_SCHEDULE_ENABLED', { get() { throw Error(); } });
  expect(config.parseBackupScheduleConfig({ env: enabledGetter }).state).toBe('invalid-configuration');
  expect(config.parseBackupScheduleConfig({ ...options(base), crypto: { createHash() { throw Error(); } } }).state)
    .toBe('invalid-configuration');
});

test('invalid camera shapes, options, and absent local defaults fail closed', () => {
  const invalidCameras = [
    null, { ...base.camera, sourceMode: 'other' }, { ...base.camera, dest: 'relative' },
    { ...base.camera, checkQuota: null }, { ...base.camera, allowUnknownQuota: 'yes' },
    { ...base.camera, minFreeBytes: -1 }, { ...base.camera, minFreeBytes: 1 },
    { ...base.camera, mountWitnessFile: 'relative' }, { ...base.camera, sourceSsh: 'host' },
    { ...base.camera, sourceDir: null }, { ...base.camera, registryFile: null }
  ];
  for (const camera of invalidCameras) {
    const result = config.parseBackupScheduleConfig(options({ ...base, camera }));
    expect(result.state).toBe(camera?.minFreeBytes === 1 ? 'available' : 'invalid-configuration');
  }
  expect(config.parseBackupScheduleConfig({ ...options(base), notesDir: null, env: {
    ...options(base).env, BACKUP_SCHEDULE_STATE_DIR: '/state'
  } }).state).toBe('invalid-configuration');
  expect(config.parseBackupScheduleConfig({ ...options(base), timelapseDir: null }).state).toBe('invalid-configuration');
  expect(config.parseBackupScheduleConfig(options({ ...base, timezone: 'Etc/UTC' })).state).toBe('available');
  expect(config.parseBackupScheduleConfig(options({ ...base, scriptMode: 'no' })).state).toBe('invalid-configuration');
  expect(config.parseBackupScheduleConfig(options({ ...base, zipappPath: '/app.pyz' })).state).toBe('invalid-configuration');
  expect(config.parseBackupScheduleConfig(options({ ...base, scriptMode: 'zipapp', zipappPath: '/app.pyz',
    zipappSha256: 'bad' })).state).toBe('invalid-configuration');
});

test('SSH options and destination snapshots are checked', () => {
  const camera = { dest: '/camera-backup', sourceMode: 'ssh', sourceSsh: 'host', forcedCommand: true,
    identityFile: '/id', knownHosts: '/known', hostKeyAlias: 'host', port: 22 };
  expect(config.parseBackupScheduleConfig(options({ ...base, camera })).state).toBe('available');
  expect(config.parseBackupScheduleConfig({ ...options({ ...base, camera }), notesDir: null, timelapseDir: null,
    env: { ...options({ ...base, camera }).env, BACKUP_SCHEDULE_STATE_DIR: '/state' } }).state).toBe('available');
  for (const change of [{ sourceDir: '/frames' }, { sourceSsh: '-host' }, { hostKeyAlias: '-bad' },
    { port: 0 }, { forcedCommand: null }, { remoteCommand: '' }, { connectTimeout: 0 }]) {
    expect(config.parseBackupScheduleConfig(options({ ...base, camera: { ...camera, ...change } })).state)
      .toBe('invalid-configuration');
  }
  const snapshot = { enabled: true, state: 'available', destinations: [{ id: 'main', root: '/app-backup' }] };
  expect(config.parseBackupScheduleConfig({ ...options(base), destinationConfigSnapshot: snapshot }).state).toBe('available');
  for (const destinations of [[], [{ id: 'main', root: 'relative' }]]) {
    expect(config.parseBackupScheduleConfig({ ...options(base), destinationConfigSnapshot: { ...snapshot, destinations } }).code)
      .toBe('BACKUP_SCHEDULE_DESTINATION_UNCONFIGURED');
  }
  expect(config.parseBackupScheduleConfig({ ...options(base), excludedRoots: [''] }).code).toBe('BACKUP_SCHEDULE_PATH_OVERLAP');
});

test('canonical aliases, identical identities, and unresolvable comparisons fail closed', () => {
  const stat = { dev: 1, ino: 2, uid: 1, mode: 448 };
  const fakeFs = { lstatSync: () => stat, statSync: () => stat, realpathSync: value => value };
  expect(config.parseBackupScheduleConfig({ ...options(base), fs: fakeFs }).code).toBe('BACKUP_SCHEDULE_PATH_OVERLAP');
  const inaccessible = { lstatSync() { throw Error('unavailable'); } };
  expect(config.parseBackupScheduleConfig({ ...options(base), fs: inaccessible }).code).toBe('BACKUP_SCHEDULE_PATH_OVERLAP');
  const aliasFs = { ...fakeFs, statSync: value => ({ ...stat, ino: value === '/notes' ? 3 : 2 }),
    realpathSync: value => value === '/camera-backup' ? '/notes' : value };
  expect(config.parseBackupScheduleConfig({ ...options(base), fs: aliasFs }).code).toBe('BACKUP_SCHEDULE_PATH_OVERLAP');
});

test('parser exceptions are caught', () => {
  jest.isolateModules(() => {
    jest.doMock('jsonc-parser', () => ({ parseTree() { throw Error('parser'); } }));
    const isolated = require('../lib/backup-schedule-config');
    expect(isolated.extractCameraDestForExclusion(options(base).env)).toBeNull();
  });
  jest.dontMock('jsonc-parser');
});
