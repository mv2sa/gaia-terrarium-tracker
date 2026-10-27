'use strict';

const { migrateV9ToV10 } = require('../scripts/sensor-authority-v10-offline-migration');

const Database = require('better-sqlite3');
const crypto = require('crypto');
const {
  createCurrentSensorAuthoritySchema,
  CURRENT_V10_OBJECTS,
  TABLE_NAMES,
  VIEW_NAMES,
  INDEX_NAMES,
  TRIGGER_NAMES,
  schemaFingerprint,
  expectedV10Fingerprint,
  isCurrentSchema,
  TARGET_FINGERPRINT_SHA256
} = require('../lib/sensor-authority-current-schema');
const {
  expectedV10Objects: oldExpectedV10Objects,
  expectedV10Fingerprint: oldExpectedV10Fingerprint,
  schemaFingerprint: oldSchemaFingerprint,
  validateV10
} = require('../lib/sensor-authority-schema-v10');
const { V7_SCHEMA } = require('../lib/sensor-authority-schema');
const { migrateV7ToV8 } = require('../lib/sensor-authority-schema-v8');
const { migrateV8ToV9 } = require('../lib/sensor-authority-schema-v9');
const { createRealV10Database, createSyntheticDlaDatabase } = require('./helpers/dla-fixture');
const { createV10Fixture, createV9Fixture } = require('./helpers/sensor-authority-v10-fixture');
const { createPilotCalibrationFixture, seedPristineV7, canonicalCalibrationPayload } = require('./helpers/bw-native-calibration-fixture');
const fs = require('fs');
const os = require('os');
const path = require('path');

function sha256Json(obj) {
  return crypto.createHash('sha256').update(JSON.stringify(obj)).digest('hex');
}

describe('Current Sensor Authority Schema (lib/sensor-authority-current-schema.js)', () => {
  test('source-stable baseline SHA matches canonical old chain before edits', () => {
    const oldFp = oldExpectedV10Fingerprint();
    const currentFp = expectedV10Fingerprint();

    expect(currentFp).toEqual(oldFp);
    expect(currentFp).toHaveLength(168);

    const calculatedSha = sha256Json(currentFp);
    expect(calculatedSha).toBe(TARGET_FINGERPRINT_SHA256);
    expect(calculatedSha).toBe('6e81fc1996e97c6d48e55705b157c40911c385f5f86730538ffea420f889145f');
  });

  test('contains exactly 168 declared objects: 47 tables, 1 view, 22 indexes, 98 triggers', () => {
    expect(CURRENT_V10_OBJECTS.size).toBe(168);
    expect(TABLE_NAMES).toHaveLength(47);
    expect(VIEW_NAMES).toHaveLength(1);
    expect(INDEX_NAMES).toHaveLength(22);
    expect(TRIGGER_NAMES).toHaveLength(98);

    // Verify all 7 sensor_migration evidence tables are preserved
    const migrationTables = [
      'sensor_migration_checkpoints',
      'sensor_migration_checkpoint_watermarks',
      'sensor_migration_premap_exclusions',
      'sensor_migration_allocations',
      'sensor_migration_lineage',
      'sensor_migration_chunk_checkpoints',
      'sensor_migration_mapped_baseline'
    ];
    for (const t of migrationTables) {
      expect(TABLE_NAMES).toContain(t);
      expect(CURRENT_V10_OBJECTS.has(t)).toBe(true);
    }
  });

  test('DB A (migrated old chain) vs DB B (direct current builder) exact deep equality', () => {
    // DB A: migrated through V7 -> V8 -> V9 -> V10
    const dbA = new Database(':memory:');
    dbA.exec(V7_SCHEMA);
    dbA.pragma('user_version = 7');
    migrateV7ToV8(dbA);
    migrateV8ToV9(dbA);
    migrateV9ToV10(dbA);

    // DB B: created directly
    const dbB = new Database(':memory:');
    createCurrentSensorAuthoritySchema(dbB);

    expect(dbA.pragma('user_version', { simple: true })).toBe(10);
    expect(dbB.pragma('user_version', { simple: true })).toBe(10);
    expect(isCurrentSchema(dbB)).toBe(true);

    const fpA = oldSchemaFingerprint(dbA);
    const fpB = schemaFingerprint(dbB);
    const expectedFp = expectedV10Fingerprint();

    expect(fpB).toEqual(fpA);
    expect(fpB).toEqual(expectedFp);
    expect(sha256Json(fpB)).toBe(TARGET_FINGERPRINT_SHA256);

    // Verify all 168 individual statements match the old expected objects
    const oldObjects = oldExpectedV10Objects();
    for (const [name, sql] of CURRENT_V10_OBJECTS) {
      expect(oldObjects.has(name)).toBe(true);
      expect(sql).toBe(oldObjects.get(name));
    }
  });

  test('createCurrentSensorAuthoritySchema succeeds and passes validateV10', () => {
    const db = new Database(':memory:');
    createCurrentSensorAuthoritySchema(db, { validate: validateV10 });
    expect(db.pragma('user_version', { simple: true })).toBe(10);
  });

  describe('Fail-closed refusal without mutating database', () => {
    test('refuses non-zero user_version (e.g. v7, v9, v11)', () => {
      const db = new Database(':memory:');
      db.pragma('user_version = 9');

      expect(() => createCurrentSensorAuthoritySchema(db)).toThrow('SCHEMA_INITIALIZATION_REFUSED');
      expect(db.pragma('user_version', { simple: true })).toBe(9);
      expect(db.prepare("SELECT count(*) as c FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").get().c).toBe(0);
    });

    test('refuses non-zero application_id', () => {
      const db = new Database(':memory:');
      db.pragma('application_id = 999');

      expect(() => createCurrentSensorAuthoritySchema(db)).toThrow('SCHEMA_INITIALIZATION_REFUSED');
      expect(db.pragma('application_id', { simple: true })).toBe(999);
      expect(db.prepare("SELECT count(*) as c FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").get().c).toBe(0);
    });

    test('refuses non-empty database with existing foreign tables without mutating them', () => {
      const db = new Database(':memory:');
      db.exec('CREATE TABLE foreign_payload (id TEXT PRIMARY KEY, value INT);');
      db.prepare('INSERT INTO foreign_payload VALUES (?, ?)').run('key1', 42);

      expect(() => createCurrentSensorAuthoritySchema(db)).toThrow('SCHEMA_INITIALIZATION_REFUSED');
      expect(db.prepare("SELECT count(*) as c FROM foreign_payload").get().c).toBe(1);
      expect(db.prepare("SELECT count(*) as c FROM sqlite_master WHERE name='sensor_producers'").get().c).toBe(0);
      expect(db.pragma('user_version', { simple: true })).toBe(0);
    });

    test('refuses synthetic DLA database without mutation', () => {
      const db = createSyntheticDlaDatabase();
      const objCountBefore = db.prepare("SELECT count(*) as c FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").get().c;

      expect(() => createCurrentSensorAuthoritySchema(db)).toThrow('SCHEMA_INITIALIZATION_REFUSED');
      const objCountAfter = db.prepare("SELECT count(*) as c FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").get().c;
      expect(objCountAfter).toBe(objCountBefore);
    });

    test('transaction rollback fault proof on failure', () => {
      const db = new Database(':memory:');
      // Create a scenario where DDL sequence throws by tampering or mocking
      const originalExec = db.exec.bind(db);
      let callCount = 0;
      db.exec = (sql) => {
        callCount++;
        if (callCount === 3) {
          throw new Error('SIMULATED_DDL_FAULT');
        }
        return originalExec(sql);
      };

      expect(() => createCurrentSensorAuthoritySchema(db)).toThrow('SIMULATED_DDL_FAULT');
      db.exec = originalExec;

      expect(db.inTransaction).toBe(false);
      expect(db.pragma('user_version', { simple: true })).toBe(0);
      expect(db.prepare("SELECT count(*) as c FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").get().c).toBe(0);
    });

    test.each([null, undefined, {}, { prepare: () => {} }, { pragma: () => {} }])('refuses invalid database handle %p and reports isCurrentSchema false', handle => {
      expect(() => createCurrentSensorAuthoritySchema(handle)).toThrow(
        new TypeError('SCHEMA_INITIALIZATION_REFUSED: valid database handle required')
      );
      expect(isCurrentSchema(handle)).toBe(false);
    });

    test('preserves disabled foreign_keys pragma and avoids rollback when failure leaves no active transaction', () => {
      const db = new Database(':memory:');
      db.pragma('foreign_keys = OFF');
      const originalExec = db.exec.bind(db);
      let calls = 0;
      db.exec = sql => {
        calls++;
        if (calls === 2) {
          originalExec('ROLLBACK');
          throw new Error('SIMULATED_EXTERNAL_ROLLBACK_FAULT');
        }
        return originalExec(sql);
      };

      expect(() => createCurrentSensorAuthoritySchema(db)).toThrow('SIMULATED_EXTERNAL_ROLLBACK_FAULT');
      db.exec = originalExec;
      expect(db.pragma('foreign_keys', { simple: true })).toBe(0);
    });
  });

  describe('Rewired fixture parity proof', () => {
    test('dla-fixture createRealV10Database builds valid direct V10 with exact rows and passes validateV10', () => {
      const db = createRealV10Database({ terrariumId: 'my-terra' });
      validateV10(db);
      expect(db.pragma('user_version', { simple: true })).toBe(10);
      expect(schemaFingerprint(db)).toEqual(expectedV10Fingerprint());

      expect(db.prepare("SELECT count(*) as c FROM sensor_producers WHERE terrarium_id='my-terra'").get().c).toBe(1);
      expect(db.prepare("SELECT count(*) as c FROM sensor_logical_series WHERE terrarium_id='my-terra'").get().c).toBe(1);
      expect(db.prepare("SELECT count(*) as c FROM sensor_assignment_node_maps").get().c).toBe(1);
    });

    test('sensor-authority-v10-fixture createV10Fixture builds direct V10 with exact parity vs createV9Fixture migrated', () => {
      // Direct
      const v10Direct = createV10Fixture();
      const dbDirect = new Database(v10Direct.dbPath);

      // Migrated V9
      const v9 = createV9Fixture();
      const dbMigrated = new Database(v9.dbPath);
      migrateV9ToV10(dbMigrated);

      const tables = dbMigrated.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(r => r.name);
      for (const t of tables) {
        const rowsMigrated = dbMigrated.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all();
        const rowsDirect = dbDirect.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all();
        expect(rowsDirect).toEqual(rowsMigrated);
      }

      expect(schemaFingerprint(dbDirect)).toEqual(schemaFingerprint(dbMigrated));
      validateV10(dbDirect);

      dbDirect.close();
      dbMigrated.close();
      fs.rmSync(v10Direct.tempDir, { recursive: true, force: true });
      fs.rmSync(v9.tempDir, { recursive: true, force: true });
    });

    test('bw-native-calibration-fixture seedPristineV7 builds valid direct V10 with nondefault calibration and passes validateV10', () => {
      const offsets = { temp_offset_c: 2.0, humidity_offset_pct: -3.5 };
      const calPayload = canonicalCalibrationPayload(offsets);
      const calHash = crypto.createHash('sha256').update(Buffer.from(calPayload, 'utf8')).digest('hex');

      const db = seedPristineV7({
        terrariumId: 'terra-bw',
        calibrationPayload: calPayload,
        calibrationHash: calHash
      });

      expect(db.pragma('user_version', { simple: true })).toBe(10);
      expect(schemaFingerprint(db)).toEqual(expectedV10Fingerprint());
      validateV10(db);
      db.close();
    });

    test('bw-native-calibration-fixture createPilotCalibrationFixture builds valid V10 with nondefault calibration', () => {
      const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-cal-test-'));
      try {
        const fixture = createPilotCalibrationFixture({
          scratchRoot: scratch,
          terrariumId: 'terra-bw',
          calibrationOffsets: { temp_offset_c: 2.0, humidity_offset_pct: -3.5 }
        });
        expect(fixture).toBeDefined();
        expect(fixture.seedRows).toBeGreaterThan(0);
        fixture.close();
      } finally {
        fs.rmSync(scratch, { recursive: true, force: true });
      }
    });
  });
});
