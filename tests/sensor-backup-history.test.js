'use strict';

const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const { createBackupHistoryReader, utcInstant } = require('../lib/sensor-backup-history');
const { DLA_APPLICATION_ID, DLA_USER_VERSION } = require('../lib/sensor-authority-dla/schema');
const { createBackupHistoryTestFixture } = require('./helpers/sensor-backup-history-fixture');

jest.setTimeout(60000);

describe('sensor-backup-history validation and lifecycle', () => {
  let fixture;
  let tmpRoot;
  let dlaPath;
  let sampleRegistry;

  beforeAll(async () => {
    fixture = await createBackupHistoryTestFixture('sensor-backup-hist-val-');
    tmpRoot = fixture.tmpRoot;
    dlaPath = fixture.dlaPath;
    sampleRegistry = fixture.sampleRegistry;
  });

  afterAll(() => {
    if (fixture) {
      fixture.cleanup();
    }
  });

  describe('utcInstant', () => {
    test('parses and canonicalizes valid ISO strings with and without milliseconds', () => {
      const d1 = utcInstant('2026-10-01T12:00:00.000Z');
      expect(d1).toBeInstanceOf(Date);
      expect(d1.toISOString()).toBe('2026-10-01T12:00:00.000Z');

      const d2 = utcInstant('2026-10-01T12:00:00Z');
      expect(d2).toBeInstanceOf(Date);
      expect(d2.toISOString()).toBe('2026-10-01T12:00:00.000Z');
    });

    test('returns null for non-string, malformed, or invalid dates', () => {
      expect(utcInstant(null)).toBeNull();
      expect(utcInstant(12345)).toBeNull();
      expect(utcInstant({})).toBeNull();
      expect(utcInstant('')).toBeNull();
      expect(utcInstant('2026-10-01')).toBeNull();
      expect(utcInstant('invalid-date')).toBeNull();
      expect(utcInstant('2026-02-31T12:00:00.000Z')).toBeNull(); // invalid day
      expect(utcInstant('9999-99-99T99:99:99.999Z')).toBeNull(); // non-finite date
    });
  });

  describe('createBackupHistoryReader validation', () => {
    test('rejects when called with no arguments', () => {
      expect(() => createBackupHistoryReader()).toThrow(
        expect.objectContaining({ code: 'SENSOR_BACKUP_DB_PATH_INVALID' })
      );
    });

    test('rejects missing or invalid dbPath', () => {
      expect(() => createBackupHistoryReader({
        dbPath: '',
        registry: sampleRegistry,
        backupCutoff: '2026-10-01T12:00:00Z',
        Database
      })).toThrow(expect.objectContaining({ code: 'SENSOR_BACKUP_DB_PATH_INVALID' }));

      expect(() => createBackupHistoryReader({
        dbPath: null,
        registry: sampleRegistry,
        backupCutoff: '2026-10-01T12:00:00Z',
        Database
      })).toThrow(expect.objectContaining({ code: 'SENSOR_BACKUP_DB_PATH_INVALID' }));

      expect(() => createBackupHistoryReader({
        dbPath: '/non/existent/path/to/dla.sqlite',
        registry: sampleRegistry,
        backupCutoff: '2026-10-01T12:00:00Z',
        Database
      })).toThrow(expect.objectContaining({ code: 'SENSOR_BACKUP_DB_PATH_INVALID' }));
    });

    test('rejects missing or invalid registry', () => {
      expect(() => createBackupHistoryReader({
        dbPath: dlaPath,
        registry: null,
        backupCutoff: '2026-10-01T12:00:00Z',
        Database
      })).toThrow(expect.objectContaining({ code: 'SENSOR_BACKUP_REGISTRY_INVALID' }));

      expect(() => createBackupHistoryReader({
        dbPath: dlaPath,
        registry: { terrariums: [] },
        backupCutoff: '2026-10-01T12:00:00Z',
        Database
      })).toThrow(expect.objectContaining({ code: 'SENSOR_BACKUP_REGISTRY_INVALID' }));

      expect(() => createBackupHistoryReader({
        dbPath: dlaPath,
        registry: { terrariums: [{ id: '' }] },
        backupCutoff: '2026-10-01T12:00:00Z',
        Database
      })).toThrow(expect.objectContaining({ code: 'SENSOR_BACKUP_REGISTRY_INVALID' }));
    });

    test('rejects missing or invalid backupCutoff', () => {
      expect(() => createBackupHistoryReader({
        dbPath: dlaPath,
        registry: sampleRegistry,
        backupCutoff: 'invalid-cutoff',
        Database
      })).toThrow(expect.objectContaining({ code: 'SENSOR_BACKUP_CUTOFF_INVALID' }));

      expect(() => createBackupHistoryReader({
        dbPath: dlaPath,
        registry: sampleRegistry,
        backupCutoff: null,
        Database
      })).toThrow(expect.objectContaining({ code: 'SENSOR_BACKUP_CUTOFF_INVALID' }));
    });

    test('rejects missing Database constructor', () => {
      expect(() => createBackupHistoryReader({
        dbPath: dlaPath,
        registry: sampleRegistry,
        backupCutoff: '2026-10-01T12:00:00Z',
        Database: null
      })).toThrow(expect.objectContaining({ code: 'SENSOR_BACKUP_DATABASE_INVALID' }));
    });

    test('rejects when Database constructor throws on open', () => {
      const failingDbConstructor = () => {
        throw new Error('Database open failed simulated');
      };
      expect(() => createBackupHistoryReader({
        dbPath: dlaPath,
        registry: sampleRegistry,
        backupCutoff: '2026-10-01T12:00:00Z',
        Database: failingDbConstructor
      })).toThrow(expect.objectContaining({ code: 'SENSOR_BACKUP_DLA_INVALID' }));

      // Also test falsey throws on Database open
      function FalseyDbConstructor() {
        throw false;
      }
      expect(() => createBackupHistoryReader({
        dbPath: dlaPath,
        registry: sampleRegistry,
        backupCutoff: '2026-10-01T12:00:00Z',
        Database: FalseyDbConstructor
      })).toThrow(expect.objectContaining({ code: 'SENSOR_BACKUP_DLA_INVALID' }));

      function NullDbConstructor() {
        throw null;
      }
      expect(() => createBackupHistoryReader({
        dbPath: dlaPath,
        registry: sampleRegistry,
        backupCutoff: '2026-10-01T12:00:00Z',
        Database: NullDbConstructor
      })).toThrow(expect.objectContaining({ code: 'SENSOR_BACKUP_DLA_INVALID' }));

      function UndefinedDbConstructor() {
        throw undefined;
      }
      expect(() => createBackupHistoryReader({
        dbPath: dlaPath,
        registry: sampleRegistry,
        backupCutoff: '2026-10-01T12:00:00Z',
        Database: UndefinedDbConstructor
      })).toThrow(expect.objectContaining({ code: 'SENSOR_BACKUP_DLA_INVALID' }));

      function ObjectDbConstructor() {
        throw { message: 'Injected object error', code: 'INJECTED_OBJECT_CODE' };
      }
      expect(() => createBackupHistoryReader({
        dbPath: dlaPath,
        registry: sampleRegistry,
        backupCutoff: '2026-10-01T12:00:00Z',
        Database: ObjectDbConstructor
      })).toThrow(expect.objectContaining({ code: 'INJECTED_OBJECT_CODE' }));

      function ObjectNoMessageDbConstructor() {
        throw { code: 'INJECTED_CODE_ONLY' };
      }
      expect(() => createBackupHistoryReader({
        dbPath: dlaPath,
        registry: sampleRegistry,
        backupCutoff: '2026-10-01T12:00:00Z',
        Database: ObjectNoMessageDbConstructor
      })).toThrow(expect.objectContaining({ code: 'INJECTED_CODE_ONLY' }));

      function StringDbConstructor() {
        throw 'Injected string error';
      }
      expect(() => createBackupHistoryReader({
        dbPath: dlaPath,
        registry: sampleRegistry,
        backupCutoff: '2026-10-01T12:00:00Z',
        Database: StringDbConstructor
      })).toThrow(expect.objectContaining({ code: 'SENSOR_BACKUP_DLA_INVALID' }));
    });

    test('rejects non-DLA database (plain SQLite or V10 live DB)', () => {
      const plainDbPath = path.join(tmpRoot, 'plain.sqlite');
      const plainDb = new Database(plainDbPath);
      plainDb.prepare('CREATE TABLE t (x INT)').run();
      plainDb.close();
      fs.chmodSync(plainDbPath, 0o600);

      expect(() => createBackupHistoryReader({
        dbPath: plainDbPath,
        registry: sampleRegistry,
        backupCutoff: '2026-10-01T12:00:00Z',
        Database
      })).toThrow(expect.objectContaining({ code: 'DLA_SCHEMA_INVALID' }));
    });

    test('rejects DLA database missing required tables', () => {
      const partialDbPath = path.join(tmpRoot, 'partial-dla.sqlite');
      const partialDb = new Database(partialDbPath);
      partialDb.prepare('CREATE TABLE sensor_events (x INT)').run();
      partialDb.pragma(`application_id = ${DLA_APPLICATION_ID}`);
      partialDb.pragma(`user_version = ${DLA_USER_VERSION}`);
      partialDb.close();
      fs.chmodSync(partialDbPath, 0o600);

      expect(() => createBackupHistoryReader({
        dbPath: partialDbPath,
        registry: sampleRegistry,
        backupCutoff: '2026-10-01T12:00:00Z',
        Database
      })).toThrow(expect.objectContaining({ code: 'DLA_SCHEMA_INVALID' }));
    });

    test('closes database handle if resolver construction fails and preserves secondary close error', () => {
      let openedDb = null;
      function SpyDatabase(...args) {
        openedDb = new Database(...args);
        return openedDb;
      }

      const projModule = require('../lib/sensor-logical-series-projection');
      const origCreate = projModule.createSensorLogicalProjectionResolver;
      projModule.createSensorLogicalProjectionResolver = () => {
        throw new Error('SIMULATED_RESOLVER_CONSTRUCTION_FAILURE');
      };

      try {
        expect(() => createBackupHistoryReader({
          dbPath: dlaPath,
          registry: sampleRegistry,
          backupCutoff: '2026-10-01T12:00:00Z',
          Database: SpyDatabase
        })).toThrow(/SIMULATED_RESOLVER_CONSTRUCTION_FAILURE/);

        expect(openedDb).not.toBeNull();
        expect(openedDb.open).toBe(false);

        // Also test when db.close() throws during resolver cleanup: cleanupError is preserved
        function FailingCloseSpyDb(...args) {
          openedDb = new Database(...args);
          openedDb.close = () => {
            throw new Error('SECONDARY_CLOSE_FAILURE');
          };
          return openedDb;
        }

        let caughtErr = null;
        try {
          createBackupHistoryReader({
            dbPath: dlaPath,
            registry: sampleRegistry,
            backupCutoff: '2026-10-01T12:00:00Z',
            Database: FailingCloseSpyDb
          });
        } catch (err) {
          caughtErr = err;
        }

        expect(caughtErr).not.toBeNull();
        expect(caughtErr.message).toContain('SIMULATED_RESOLVER_CONSTRUCTION_FAILURE');
        expect(caughtErr.cleanupError).toBeDefined();
        expect(caughtErr.cleanupError.message).toContain('SECONDARY_CLOSE_FAILURE');
      } finally {
        projModule.createSensorLogicalProjectionResolver = origCreate;
      }
    });

    test('rejects whitespace-altered, duplicate, malformed or invalid terrarium IDs in registry', () => {
      // 1. Whitespace-altered ID: ' terra'
      expect(() => createBackupHistoryReader({
        dbPath: dlaPath,
        registry: { terrariums: [{ id: ' terra' }] },
        backupCutoff: '2026-10-01T12:00:00Z',
        Database
      })).toThrow(expect.objectContaining({ code: 'SENSOR_BACKUP_REGISTRY_INVALID' }));

      // 2. Whitespace-altered ID: 'terra '
      expect(() => createBackupHistoryReader({
        dbPath: dlaPath,
        registry: { terrariums: [{ id: 'terra ' }] },
        backupCutoff: '2026-10-01T12:00:00Z',
        Database
      })).toThrow(expect.objectContaining({ code: 'SENSOR_BACKUP_REGISTRY_INVALID' }));

      // 3. Duplicate IDs
      expect(() => createBackupHistoryReader({
        dbPath: dlaPath,
        registry: { terrariums: [{ id: 'terra' }, { id: 'terra' }] },
        backupCutoff: '2026-10-01T12:00:00Z',
        Database
      })).toThrow(expect.objectContaining({ code: 'SENSOR_BACKUP_REGISTRY_INVALID' }));

      // 4. Invalid characters not matching TERRARIUM_ID
      expect(() => createBackupHistoryReader({
        dbPath: dlaPath,
        registry: { terrariums: [{ id: 'terra$#@!' }] },
        backupCutoff: '2026-10-01T12:00:00Z',
        Database
      })).toThrow(expect.objectContaining({ code: 'SENSOR_BACKUP_REGISTRY_INVALID' }));

      // 5. Malformed null in array
      expect(() => createBackupHistoryReader({
        dbPath: dlaPath,
        registry: { terrariums: [{ id: 'terra' }, null] },
        backupCutoff: '2026-10-01T12:00:00Z',
        Database
      })).toThrow(expect.objectContaining({ code: 'SENSOR_BACKUP_REGISTRY_INVALID' }));

      // 6. Malformed non-object in array
      expect(() => createBackupHistoryReader({
        dbPath: dlaPath,
        registry: { terrariums: [{ id: 'terra' }, 123] },
        backupCutoff: '2026-10-01T12:00:00Z',
        Database
      })).toThrow(expect.objectContaining({ code: 'SENSOR_BACKUP_REGISTRY_INVALID' }));
    });
  });

  describe('readiness and close lifecycle', () => {
    test('readiness is frozen with canonical cutoff and historical read ready true', () => {
      const reader = createBackupHistoryReader({
        dbPath: dlaPath,
        registry: sampleRegistry,
        backupCutoff: '2026-10-01T12:00:00Z',
        Database
      });

      expect(reader.readiness).toEqual({
        historicalReadReady: true,
        liveIngestReady: false,
        hardwareReady: false,
        backupCutoff: '2026-10-01T12:00:00.000Z'
      });
      expect(Object.isFrozen(reader.readiness)).toBe(true);

      reader.close();
    });

    test('close is verified and idempotent; methods fail cleanly after close', () => {
      const reader = createBackupHistoryReader({
        dbPath: dlaPath,
        registry: sampleRegistry,
        backupCutoff: '2026-10-01T12:00:00Z',
        Database
      });

      reader.close();
      // Idempotent close
      expect(() => reader.close()).not.toThrow();

      // Calling methods after close fails cleanly
      expect(() => reader.listEvents({ terrariumId: 'terra', from: '2026-10-01T00:00:00Z', to: '2026-10-02T00:00:00Z' })).toThrow(
        expect.objectContaining({ code: 'SENSOR_BACKUP_READER_CLOSED', status: 503 })
      );

      expect(() => reader.historyPresence({ probes: [] })).toThrow(
        expect.objectContaining({ code: 'SENSOR_BACKUP_READER_CLOSED', status: 503 })
      );

      expect(() => reader.listLogicalSeries()).toThrow(
        expect.objectContaining({ code: 'SENSOR_BACKUP_READER_CLOSED', status: 503 })
      );

      expect(() => reader.logicalSeriesResolver.resolveDescriptor({ producerId: 'producer-a' })).toThrow(
        expect.objectContaining({ code: 'SENSOR_BACKUP_READER_CLOSED', status: 503 })
      );

      expect(() => reader.logicalSeriesResolver.listLogicalSeries()).toThrow(
        expect.objectContaining({ code: 'SENSOR_BACKUP_READER_CLOSED', status: 503 })
      );
    });

    test('close propagates genuine error or falsey throw', () => {
      function FailingCloseDb(...args) {
        const real = new Database(...args);
        real.close = () => {
          throw new Error('GENUINE_DB_CLOSE_ERROR');
        };
        return real;
      }

      const reader = createBackupHistoryReader({
        dbPath: dlaPath,
        registry: sampleRegistry,
        backupCutoff: '2026-10-01T12:00:00Z',
        Database: FailingCloseDb
      });

      expect(() => reader.close()).toThrow(/GENUINE_DB_CLOSE_ERROR/);

      // Falsey throw
      function FalseyCloseDb(...args) {
        const real = new Database(...args);
        real.close = () => {
          throw false;
        };
        return real;
      }

      const readerFalsey = createBackupHistoryReader({
        dbPath: dlaPath,
        registry: sampleRegistry,
        backupCutoff: '2026-10-01T12:00:00Z',
        Database: FalseyCloseDb
      });
      expect(() => readerFalsey.close()).toThrow(/Database close failed/);

      // Incomplete close (db.open remains true)
      function IncompleteCloseDb(...args) {
        const real = new Database(...args);
        real.close = () => {
          // leaves real.open = true
        };
        return real;
      }

      const readerIncomplete = createBackupHistoryReader({
        dbPath: dlaPath,
        registry: sampleRegistry,
        backupCutoff: '2026-10-01T12:00:00Z',
        Database: IncompleteCloseDb
      });
      expect(() => readerIncomplete.close()).toThrow(/remained open after close/);
    });
  });
});
