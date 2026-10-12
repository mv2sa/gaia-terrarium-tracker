'use strict';

// Focused unit coverage for lib/server-wiring/sensor-recovery-config.js. This module owns the
// default-off sensor-history recovery capability and the server-side assembly of the trusted
// recovery port. Strict 100% line/branch coverage is required; every guard is exercised directly.

const path = require('path');
const {
  recoveryConfigError,
  parseTernaryFlag,
  parseRecoveryRoot,
  resolveSensorRecoveryConfig,
  createSensorRecoveryConfig,
  buildProtectedRoots
} = require('../lib/server-wiring/sensor-recovery-config');

describe('sensor-recovery-config', () => {
  describe('parseTernaryFlag', () => {
    test('treats unset/empty as false and only exact 0/1 as booleans', () => {
      expect(parseTernaryFlag(undefined, 'F')).toBe(false);
      expect(parseTernaryFlag(null, 'F')).toBe(false);
      expect(parseTernaryFlag('', 'F')).toBe(false);
      expect(parseTernaryFlag('0', 'F')).toBe(false);
      expect(parseTernaryFlag('1', 'F')).toBe(true);
    });

    test('fails closed on any other spelled value', () => {
      expect(() => parseTernaryFlag('true', 'F')).toThrow(expect.objectContaining({ code: 'SENSOR_RECOVERY_FLAG_INVALID' }));
      expect(() => parseTernaryFlag('2', 'F')).toThrow(expect.objectContaining({ code: 'SENSOR_RECOVERY_FLAG_INVALID' }));
    });
  });

  describe('parseRecoveryRoot', () => {
    test('returns null for unset/empty roots', () => {
      expect(parseRecoveryRoot(undefined)).toBeNull();
      expect(parseRecoveryRoot(null)).toBeNull();
      expect(parseRecoveryRoot('')).toBeNull();
    });

    test('accepts an absolute canonical path', () => {
      expect(parseRecoveryRoot('/data/sensor-recovery')).toBe('/data/sensor-recovery');
    });

    test('rejects whitespace, relative, and non-canonical spellings', () => {
      expect(() => parseRecoveryRoot('/data/recovery\0')).toThrow(expect.objectContaining({ code: 'SENSOR_RECOVERY_ROOT_INVALID' }));
      expect(() => parseRecoveryRoot('   ')).toThrow(expect.objectContaining({ code: 'SENSOR_RECOVERY_ROOT_INVALID' }));
      expect(() => parseRecoveryRoot(' /data/r ')).toThrow(expect.objectContaining({ code: 'SENSOR_RECOVERY_ROOT_INVALID' }));
      expect(() => parseRecoveryRoot('data/recovery')).toThrow(expect.objectContaining({ code: 'SENSOR_RECOVERY_ROOT_INVALID' }));
      expect(() => parseRecoveryRoot(`${path.sep}data${path.sep}${path.sep}recovery`)).toThrow(expect.objectContaining({ code: 'SENSOR_RECOVERY_ROOT_INVALID' }));
      expect(() => parseRecoveryRoot(`${path.sep}data${path.sep}recovery${path.sep}`)).toThrow(expect.objectContaining({ code: 'SENSOR_RECOVERY_ROOT_INVALID' }));
    });

    test('rejects a non-string root', () => {
      expect(() => parseRecoveryRoot(42)).toThrow(expect.objectContaining({ code: 'SENSOR_RECOVERY_ROOT_INVALID' }));
    });
  });

  describe('recoveryConfigError', () => {
    test('carries code and 500 status', () => {
      const error = recoveryConfigError('CODE', 'message');
      expect(error).toMatchObject({ code: 'CODE', status: 500, message: 'message' });
    });
  });

  describe('resolveSensorRecoveryConfig', () => {
    test('defaults fully off with an unset root', () => {
      expect(resolveSensorRecoveryConfig({ env: {} })).toEqual({
        archiveEnabled: false,
        recoveryRoot: null,
        restoreDla: null,
        databaseConfigured: false,
        protectedRoots: null
      });
    });

    test('reflects the flag and root independently', () => {
      expect(resolveSensorRecoveryConfig({ env: { SENSOR_AUTHORITY_ARCHIVE_ENABLED: '1' } }).archiveEnabled).toBe(true);
      expect(resolveSensorRecoveryConfig({ env: { SENSOR_RECOVERY_ROOT: '/data/r' } }).recoveryRoot).toBe('/data/r');
    });

    test('propagates invalid flag/root errors', () => {
      expect(() => resolveSensorRecoveryConfig({ env: { SENSOR_AUTHORITY_ARCHIVE_ENABLED: 'yes' } }))
        .toThrow(expect.objectContaining({ code: 'SENSOR_RECOVERY_FLAG_INVALID' }));
      expect(() => resolveSensorRecoveryConfig({ env: { SENSOR_RECOVERY_ROOT: 'relative' } }))
        .toThrow(expect.objectContaining({ code: 'SENSOR_RECOVERY_ROOT_INVALID' }));
    });

    test('defaults the whole options argument to an empty object', () => {
      expect(resolveSensorRecoveryConfig()).toMatchObject({ archiveEnabled: false, recoveryRoot: null });
    });
  });

  describe('buildProtectedRoots', () => {
    test('derives notes/auth/live roots and returns null when a required one is missing', () => {
      const roots = buildProtectedRoots({
        machineAuthority: { config: { authorityDir: '/data/authority', dbPath: '/data/authority/sensor-authority.db' } },
        notesDir: '/data/notes'
      });
      expect(roots).toMatchObject({
        authorityDir: '/data/authority',
        liveDir: '/data/authority',
        notesDir: '/data/notes',
        authDir: path.join('/data/notes', 'auth')
      });
      expect(roots.mediaDir).toBeUndefined();

      expect(buildProtectedRoots({ machineAuthority: {}, notesDir: '/data/notes' })).toBeNull();
    });

    test('falls back to runtimeConstants.NOTES_DIR and uses liveDir from dbPath dirname', () => {
      const roots = buildProtectedRoots({
        machineAuthority: { config: { authorityDir: '/data/authority', dbPath: '/data/live/authority.db' } },
        runtimeConstants: { NOTES_DIR: '/rt/notes' },
        mediaDir: '/data/media'
      });
      expect(roots.notesDir).toBe('/rt/notes');
      expect(roots.authDir).toBe(path.join('/rt/notes', 'auth'));
      expect(roots.liveDir).toBe('/data/live');
      expect(roots.mediaDir).toBe('/data/media');
    });

    test('defaults every optional argument and returns null when no roots resolve', () => {
      expect(buildProtectedRoots({})).toBeNull();
    });

    test('resolves authDir to null when no notes root exists, and liveDir falls back to authorityDir', () => {
      const roots = buildProtectedRoots({
        machineAuthority: { config: { authorityDir: '/data/authority' } },
        notesDir: '/data/notes'
      });
      expect(roots.liveDir).toBe('/data/authority');

      const noNotes = buildProtectedRoots({
        machineAuthority: { config: { authorityDir: '/data/authority' } },
        authDir: '/explicit/auth'
      });
      // No notes root at all: the function fails closed with null rather than fabricating one.
      expect(noNotes).toBeNull();
    });
  });

  describe('createSensorRecoveryConfig', () => {
    const baseCaps = () => ({
      machineAuthority: {
        service: {},
        runtimeSchema: 'v10',
        snapshotLogicalAuthorityForExport: () => {},
        config: { enabled: true, authorityDir: '/data/authority', dbPath: '/data/authority/sensor-authority.db' }
      },
      Database: function FakeDatabase() {},
      notesDir: '/data/notes',
      authDir: '/data/notes/auth',
      stagingDir: '/data/staging'
    });

    test('flag OFF yields no operational port even with all capabilities present', () => {
      const config = createSensorRecoveryConfig({ env: {}, ...baseCaps() });
      expect(config.archiveEnabled).toBe(false);
      expect(config.portOperational).toBe(false);
      expect(config.sourceOperational).toBe(true);
      expect(config.recoveryPort).toBeNull();
    });

    test('flag ON with a root, Database and protected roots exposes a frozen trusted port', () => {
      const config = createSensorRecoveryConfig({
        env: { SENSOR_AUTHORITY_ARCHIVE_ENABLED: '1', SENSOR_RECOVERY_ROOT: '/data/sensor-recovery' },
        ...baseCaps()
      });
      expect(config.recoveryPort).toMatchObject({
        enabled: true,
        recoveryRoot: '/data/sensor-recovery',
        Database: expect.any(Function)
      });
      expect(Object.isFrozen(config.recoveryPort)).toBe(true);
      expect(typeof config.snapshotProvider).toBe('function');
    });

    test('flag ON without a recovery root stays non-operational (no implicit root)', () => {
      const config = createSensorRecoveryConfig({
        env: { SENSOR_AUTHORITY_ARCHIVE_ENABLED: '1' },
        ...baseCaps()
      });
      expect(config.portOperational).toBe(false);
      expect(config.recoveryPort).toBeNull();
    });

    test('flag ON with a root but no SQLite constructor stays non-operational', () => {
      const config = createSensorRecoveryConfig({
        env: { SENSOR_AUTHORITY_ARCHIVE_ENABLED: '1', SENSOR_RECOVERY_ROOT: '/data/sensor-recovery' },
        ...baseCaps(),
        Database: null
      });
      expect(config.portOperational).toBe(false);
      expect(config.recoveryPort).toBeNull();
      expect(config.Database).toBeNull();
    });

    test('missing source service or snapshot provider degrades sourceOperational to false', () => {
      const noService = createSensorRecoveryConfig({
        env: { SENSOR_AUTHORITY_ARCHIVE_ENABLED: '1', SENSOR_RECOVERY_ROOT: '/data/sensor-recovery' },
        ...baseCaps(),
        machineAuthority: { runtimeSchema: 'v10' }
      });
      expect(noService.sourceOperational).toBe(false);
      expect(noService.snapshotProvider).toBeNull();
      expect(noService.recoveryPort).toBeNull();

      const noSchema = createSensorRecoveryConfig({
        env: { SENSOR_AUTHORITY_ARCHIVE_ENABLED: '1', SENSOR_RECOVERY_ROOT: '/data/sensor-recovery' },
        ...baseCaps(),
        machineAuthority: { ...baseCaps().machineAuthority, runtimeSchema: 'v7' }
      });
      expect(noSchema.sourceOperational).toBe(false);

      const noAuthority = createSensorRecoveryConfig({
        env: { SENSOR_AUTHORITY_ARCHIVE_ENABLED: '1', SENSOR_RECOVERY_ROOT: '/data/sensor-recovery' },
        ...baseCaps(),
        machineAuthority: { ...baseCaps().machineAuthority, config: {} }
      });
      expect(noAuthority.protectedRoots).toBeNull();
      expect(noAuthority.recoveryPort).toBeNull();
    });

    test('accepts a default empty capability object and a null authority', () => {
      const empty = createSensorRecoveryConfig({});
      expect(empty.sourceOperational).toBe(false);
      expect(empty.protectedRoots).toBeNull();
      expect(empty.recoveryPort).toBeNull();

      const nullAuth = createSensorRecoveryConfig({ machineAuthority: null });
      expect(nullAuth.snapshotProvider).toBeNull();

      const noArgs = createSensorRecoveryConfig();
      expect(noArgs.archiveEnabled).toBe(false);
    });

    test('derives protected roots from runtimeConstants.NOTES_DIR when notesDir/authDir are omitted', () => {
      const config = createSensorRecoveryConfig({
        env: { SENSOR_AUTHORITY_ARCHIVE_ENABLED: '1', SENSOR_RECOVERY_ROOT: '/data/sensor-recovery' },
        machineAuthority: {
          service: {},
          runtimeSchema: 'v10',
          snapshotLogicalAuthorityForExport: () => {},
          config: { enabled: true, authorityDir: '/data/authority', dbPath: '/data/authority/sensor-authority.db' }
        },
        Database: function FakeDatabase() {},
        runtimeConstants: { NOTES_DIR: '/rt/notes' }
      });
      expect(config.protectedRoots).toMatchObject({ notesDir: '/rt/notes', authDir: path.join('/rt/notes', 'auth') });
      expect(config.recoveryPort).not.toBeNull();
    });
  });
});
