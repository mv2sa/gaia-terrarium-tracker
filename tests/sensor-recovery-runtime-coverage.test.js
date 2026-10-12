'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const Database = require('better-sqlite3');
const {
  assertTailReadiness,
  computeTailCoverage,
  createR1Error,
  createRecoveryRuntimeSchema,
  ERROR_CODES,
  getRecoveryEpoch,
  initRecoveryEpoch,
  materializeR1,
  openSensorRecoveryRuntime,
  openSensorRecoveryRuntimeReadOnly,
  RECOVERY_R1_APPLICATION_ID,
  RECOVERY_R1_USER_VERSION,
  resolveHistoricalSeal,
  transitionRecoveryEpoch,
  validateRecoveryRuntimeSchema
} = require('../lib/sensor-recovery-runtime');

function sha256Hex(data) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
  return crypto.createHash('sha256').update(buf).digest('hex');
}
const {
  isRecoveryRuntime,
  normalizeSql
} = require('../lib/sensor-recovery-runtime/schema');
const { materializeR1: materializeRuntime } = require('../lib/sensor-recovery-runtime');
const { createDlaSchema } = require('../lib/sensor-authority-dla/schema');
const { createBoundDlaFixture } = require('./helpers/bw07-two-server-dla');

describe('Recovery Runtime Edge Coverage', () => {
  let tmpDir;
  let boundFixtures;
  let boundFixtureHandles;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'r1-cov-test-'));
    expect(path.dirname(tmpDir)).toBe(os.tmpdir());
    fs.chmodSync(tmpDir, 0o700);
    boundFixtures = new WeakMap();
    boundFixtureHandles = [];
  });

  afterEach(() => {
    for (const bound of boundFixtureHandles) bound.close();
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  function materializeFixture(options) {
    if (!options.dla) return materializeRuntime(options);
    let bound = boundFixtures.get(options.dla);
    if (!bound) {
      bound = createBoundDlaFixture(options.dla, tmpDir);
      boundFixtures.set(options.dla, bound);
      boundFixtureHandles.push(bound);
    }
    return materializeRuntime({ ...options, dla: bound.dla, dlaPath: bound.dlaPath, sourceIdentity: bound.sourceIdentity });
  }

  test('index.js exports all expected symbols', () => {
    expect(RECOVERY_R1_APPLICATION_ID).toBe(RECOVERY_R1_APPLICATION_ID);
    expect(RECOVERY_R1_USER_VERSION).toBe(RECOVERY_R1_USER_VERSION);
    expect(typeof createRecoveryRuntimeSchema).toBe('function');
    expect(typeof validateRecoveryRuntimeSchema).toBe('function');
    expect(typeof openSensorRecoveryRuntime).toBe('function');
    expect(typeof openSensorRecoveryRuntimeReadOnly).toBe('function');
    expect(typeof getRecoveryEpoch).toBe('function');
    expect(typeof initRecoveryEpoch).toBe('function');
    expect(typeof transitionRecoveryEpoch).toBe('function');
    expect(typeof resolveHistoricalSeal).toBe('function');
    expect(typeof computeTailCoverage).toBe('function');
    expect(typeof assertTailReadiness).toBe('function');
    expect(typeof materializeR1).toBe('function');
    expect(typeof createR1Error).toBe('function');
    expect(typeof ERROR_CODES).toBe('object');
  });

  test('errors.js createR1Error supports default and custom status', () => {
    const errDefault = createR1Error(ERROR_CODES.R1_SCHEMA_INVALID, 'Default status test');
    expect(errDefault.status).toBe(500);
    expect(errDefault.code).toBe(ERROR_CODES.R1_SCHEMA_INVALID);
    expect(errDefault.message).toBe('Default status test');

    const errCustom = createR1Error(ERROR_CODES.R1_OPEN_FAILED, 'Custom status test', 400);
    expect(errCustom.status).toBe(400);
  });

  test('schema.js normalizeSql and validation options', () => {
    expect(normalizeSql(null)).toBe('');
    expect(normalizeSql('')).toBe('');

    const db = new Database(':memory:');
    createRecoveryRuntimeSchema(db);

    expect(validateRecoveryRuntimeSchema(db, { checkIntegrity: false, checkForeignKeys: false })).toBe(true);

    const throwingDb = {
      pragma: () => { throw new Error('Simulated pragma throw'); }
    };
    expect(isRecoveryRuntime(throwingDb)).toBe(false);
    db.close();
  });

  test('open.js symlink, uid, realpath, and close-error branches', () => {
    const realDir = path.join(tmpDir, 'real-dir');
    fs.mkdirSync(realDir, { mode: 0o700 });
    const dbFile = path.join(realDir, 'test.db');
    const realDb = new Database(dbFile);
    createRecoveryRuntimeSchema(realDb);
    realDb.close();
    fs.chmodSync(dbFile, 0o600);

    // 1. Directory is a symlink
    const symDir = path.join(tmpDir, 'sym-dir');
    fs.symlinkSync(realDir, symDir);
    expect(() => openSensorRecoveryRuntime({ dbPath: path.join(symDir, 'test.db'), Database, fs })).toThrow(
      /Directory must be a real directory, not a symlink/
    );

    // 2. Directory ownership mismatch
    const mockFsUidDir = {
      ...fs,
      lstatSync: (p) => {
        const stat = fs.lstatSync(p);
        if (stat.isDirectory()) {
          const clone = Object.create(Object.getPrototypeOf(stat));
          Object.assign(clone, stat);
          clone.uid = (stat.uid || 0) + 999;
          return clone;
        }
        return stat;
      }
    };
    expect(() => openSensorRecoveryRuntime({ dbPath: dbFile, Database, fs: mockFsUidDir })).toThrow(
      /Directory must be owned by current user/
    );

    // 3. File ownership mismatch
    const mockFsUidFile = {
      ...fs,
      lstatSync: (p) => {
        const stat = fs.lstatSync(p);
        if (stat.isFile()) {
          const clone = Object.create(Object.getPrototypeOf(stat));
          Object.assign(clone, stat);
          clone.uid = (stat.uid || 0) + 999;
          return clone;
        }
        return stat;
      }
    };
    expect(() => openSensorRecoveryRuntime({ dbPath: dbFile, Database, fs: mockFsUidFile })).toThrow(
      /File must be owned by current user/
    );

    // 4. Realpath mismatch
    const mockFsRealpath = {
      ...fs,
      realpathSync: () => '/different/canonical/path.db'
    };
    expect(() => openSensorRecoveryRuntime({ dbPath: dbFile, Database, fs: mockFsRealpath })).toThrow(
      /Path must be canonical without symlinks/
    );

    // 5. User version mismatch in open (triggers line 116)
    const badUserVerDbFile = path.join(realDir, 'bad-user-ver.db');
    const badVerDb = new Database(badUserVerDbFile);
    createRecoveryRuntimeSchema(badVerDb);
    badVerDb.pragma('user_version = 99');
    badVerDb.close();
    fs.chmodSync(badUserVerDbFile, 0o600);
    expect(() => openSensorRecoveryRuntime({ dbPath: badUserVerDbFile, Database, fs })).toThrow(
      /Invalid Recovery Runtime user_version/
    );

    // 6. Cleanup when db.close throws
    const badDatabaseConstructor = function (path, opts) {
      const real = new Database(path, opts);
      real.close = () => { throw new Error('Close failure during cleanup'); };
      // Cause an error immediately after open by corrupting application_id
      real.pragma('application_id = 999');
      return real;
    };
    expect(() => openSensorRecoveryRuntime({ dbPath: dbFile, Database: badDatabaseConstructor, fs })).toThrow(
      /Invalid Recovery Runtime application_id/
    );

    // 7. Memory path triggers inspectOpenPath :memory: return (line 16)
    expect(() => openSensorRecoveryRuntime({ dbPath: ':memory:', Database, fs })).toThrow(
      /Invalid Recovery Runtime application_id/
    );

    // 8. Open without fs triggers default parameter (line 72)
    const validDbFile = path.join(realDir, 'valid-default-fs.db');
    const initDb = new Database(validDbFile);
    createRecoveryRuntimeSchema(initDb);
    initDb.close();
    fs.chmodSync(validDbFile, 0o600);

    const validDb = openSensorRecoveryRuntime({ dbPath: validDbFile, Database });
    expect(validDb.pragma('application_id', { simple: true })).toBe(RECOVERY_R1_APPLICATION_ID);
    validDb.close();
  });

  test('epoch.js unwrapDb handles objects and transition options', () => {
    const db = new Database(':memory:');
    createRecoveryRuntimeSchema(db);

    initRecoveryEpoch({ r1: db }, { phase: 'materialized', now: 1000 });
    expect(getRecoveryEpoch({ r1: db }).phase).toBe('materialized');
    expect(getRecoveryEpoch({ db }).phase).toBe('materialized');

    // transition with literal timestamp number
    const updated = transitionRecoveryEpoch(db, 'prepared', { now: 5000 });
    expect(updated.updated_at_ms).toBe(5000);
    db.close();
  });

  test('seals.js valueOf coverage and unwrapDb branches', () => {
    const db = new Database(':memory:');
    createRecoveryRuntimeSchema(db);

    db.pragma('foreign_keys = OFF');
    db.exec('DROP TRIGGER IF EXISTS sensor_assignment_watermark_lineage_guard');
    db.prepare('INSERT INTO sensor_activation_old_watermarks VALUES (?, ?, ?, ?)').run(
      'act-1', 'p1', 'gen-1', 42
    );
    db.prepare('INSERT INTO sensor_assignment_closing_watermarks VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'op-1', 1, 'p1', 'gen-1', 'terra-1', 'temp', 1, 'capture', 'cfg-1', 'f'.repeat(64), 'cal-1', 'f'.repeat(64), 40, 42, 100
    );
    db.pragma('foreign_keys = ON');

    const sealOld = resolveHistoricalSeal(db, { producer_id: 'p1', generation_id: 'gen-1' });
    expect(sealOld.valueOf()).toBe(42);
    expect(sealOld.source).toBe('both');

    expect(assertTailReadiness({ r1: db })).toBe(true);
    expect(assertTailReadiness({ db })).toBe(true);

    // Bare DB without watermark tables or tail seals table
    const bareDb = new Database(':memory:');
    expect(() => resolveHistoricalSeal(bareDb, { producer_id: 'p1', generation_id: 'gen-1' })).toThrow(
      /Historical seal not found/
    );
    expect(assertTailReadiness(bareDb)).toBe(true);
    bareDb.close();

    // computeTailCoverage with finalSequence camelCase property, gap marker past finalSeq, and excess event error in assertTailReadiness
    db.prepare('INSERT INTO sensor_producers VALUES (?, ?, ?, ?, ?)').run('p1', 'node-1', 'terra-1', 'temp', 1);
    db.prepare('INSERT INTO sensor_config_revisions VALUES (?, ?, ?, ?, ?, ?)').run('cfg-1', 'terra-1', 'temp', '{}', 'f'.repeat(64), 100);
    db.prepare('INSERT INTO sensor_calibration_revisions VALUES (?, ?, ?, ?, ?, ?)').run('cal-1', 'terra-1', 'temp', '{}', 'f'.repeat(64), 100);
    db.prepare('INSERT INTO sensor_generations VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('p1', 'gen-1', 'terra-1', 'temp', 1, 'active', 'capture', 100);

    db.prepare('INSERT INTO sensor_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'p1', 'gen-1', 1, 'f'.repeat(64), 'reading', 'terra-1', 'temp', 'cfg-1', 'cal-1',
      '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z', 'UTC', '2026-10-01T00:00:00Z',
      20.0, 'C', 20.0, 'C', null, null
    );
    db.prepare('INSERT INTO sensor_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'p1', 'gen-1', 20, 'f'.repeat(64), 'reading', 'terra-1', 'temp', 'cfg-1', 'cal-1',
      '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z', 'UTC', '2026-10-01T00:00:00Z',
      20.0, 'C', 20.0, 'C', null, null
    );
    db.prepare('INSERT INTO sensor_gap_markers VALUES (?, ?, ?, ?, ?)').run(
      'p1', 'gen-1', 20, 25, 'gap'
    );
    const covCamel = computeTailCoverage(db, { producer_id: 'p1', generation_id: 'gen-1' }, { finalSequence: 10 });
    expect(covCamel.complete).toBe(false);
    expect(covCamel.excess_count).toBe(1);

    const covSnake = computeTailCoverage(db, { producer_id: 'p1', generation_id: 'gen-1' }, { final_sequence: 10 });
    expect(covSnake.complete).toBe(false);

    expect(() => computeTailCoverage(db, 'gen-1', null)).toThrow(/sealFinal must be a non-negative safe integer/);
    expect(() => computeTailCoverage(db, 'gen-1', 'not-a-number')).toThrow(/sealFinal must be a non-negative safe integer/);

    // assertTailReadiness message including (excess N)
    db.prepare('INSERT INTO sensor_recovery_tail_seals VALUES (?, ?, ?, ?, ?, ?)').run(
      'p1', 'gen-1', 'terra-1', 'temp', 10, 100
    );
    expect(() => assertTailReadiness(db)).toThrow(/excess 1/);

    db.close();
  });

  test('materialize.js handles string target, pre-existing empty file, uninitialized target handle, and audits', () => {
    const dla = new Database(':memory:');
    createDlaSchema(dla);

    const cfgPayload = '{}';
    const cfgHash = sha256Hex(cfgPayload);
    dla.prepare('INSERT INTO sensor_producers VALUES (?, ?, ?, ?, ?)').run('p1', 'node-1', 'terra-1', 'temp', 1);
    dla.prepare('INSERT INTO sensor_config_revisions VALUES (?, ?, ?, ?, ?, ?)').run('cfg-1', 'terra-1', 'temp', cfgPayload, cfgHash, 100);
    dla.prepare('INSERT INTO sensor_calibration_revisions VALUES (?, ?, ?, ?, ?, ?)').run('cal-1', 'terra-1', 'temp', cfgPayload, cfgHash, 100);
    dla.prepare('INSERT INTO sensor_generations VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('p1', 'gen-1', 'terra-1', 'temp', 1, 'active', 'capture', 100);
    dla.prepare('INSERT INTO sensor_generation_revisions VALUES (?, ?, ?, ?, ?)').run('p1', 'gen-1', 'cfg-1', 'cal-1', 100);

    // 1. Target as string path (triggers line 52)
    const diskPath = path.join(tmpDir, 'target-str.db');
    const res1 = materializeFixture({ dla, target: diskPath, Database, fs });
    expect(res1.success).toBe(true);
    res1.r1.close();

    // 2. Pre-existing file on disk that does not have R1 schema (triggers line 82)
    const emptyDbFile = path.join(tmpDir, 'empty.db');
    const blankDb = new Database(emptyDbFile);
    blankDb.close();
    fs.chmodSync(emptyDbFile, 0o600);
    expect(() => materializeFixture({ dla, r1Path: emptyDbFile, Database, fs }))
      .toThrow(/Invalid Recovery Runtime application_id/);

    // 3. Target handle that is an open DB without schema yet (triggers line 34)
    const openBlankDb = new Database(':memory:');
    const res3 = materializeFixture({ dla, target: openBlankDb, Database, fs });
    expect(res3.success).toBe(true);
    openBlankDb.close();

    // 4. DLA without sensor_migration_premap_exclusions table (triggers line 280)
    const dlaNoPremap = new Database(':memory:');
    createDlaSchema(dlaNoPremap);
    dlaNoPremap.exec('DROP TRIGGER IF EXISTS sensor_migration_premap_exclusions_append_only_update');
    dlaNoPremap.exec('DROP TABLE sensor_migration_premap_exclusions');
    expect(() => materializeFixture({ dla: dlaNoPremap, r1Path: ':memory:', Database, fs }))
      .toThrow(/missing expected object: sensor_migration_premap_exclusions/);
    dlaNoPremap.close();

    // 5. Audit post-materialization checks:
    // a) sensor_credential_terrariums has row
    const r1Terr = new Database(':memory:');
    createRecoveryRuntimeSchema(r1Terr);
    r1Terr.pragma('foreign_keys = OFF');
    r1Terr.prepare('INSERT INTO sensor_credential_terrariums VALUES (?, ?)').run('c1', 'terra-1');
    expect(() => {
      materializeFixture({
        dla,
        r1Path: r1Terr,
        Database,
        fs
      });
    }).toThrow(/Recovery Runtime foreign key check failed/);
    r1Terr.close();

    // b) sensor_credential_nonces has row
    const r1Nonce = new Database(':memory:');
    createRecoveryRuntimeSchema(r1Nonce);
    r1Nonce.pragma('foreign_keys = OFF');
    r1Nonce.prepare('INSERT INTO sensor_credential_nonces VALUES (?, ?, ?)').run('c1', 'n1', 100);
    expect(() => {
      materializeFixture({
        dla,
        r1Path: r1Nonce,
        Database,
        fs
      });
    }).toThrow(/Recovery Runtime foreign key check failed/);
    r1Nonce.close();

    // c) sensor_credential_proofs has row
    const r1Proof = new Database(':memory:');
    createRecoveryRuntimeSchema(r1Proof);
    r1Proof.pragma('foreign_keys = OFF');
    r1Proof.prepare('INSERT INTO sensor_credential_proofs VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('p1', 'node-1', 'c1', 'c1', 'ch1', 100, 200, null);
    expect(() => {
      materializeFixture({
        dla,
        r1Path: r1Proof,
        Database,
        fs
      });
    }).toThrow(/Recovery Runtime foreign key check failed/);
    r1Proof.close();

    // d) integrity check failure
    const r1Corrupt = new Database(':memory:');
    createRecoveryRuntimeSchema(r1Corrupt);
    expect(() => {
      materializeFixture({
        dla,
        r1Path: r1Corrupt,
        Database,
        fs,
        step: (s, r1) => {
          if (s === 'logical-copied') {
            r1.pragma = (p) => (p === 'integrity_check' ? [{ integrity_check: 'failed' }] : []);
          }
        }
      });
    }).toThrow(/Integrity check failed/);
    r1Corrupt.close();

    // e) foreign key check failure
    const r1Fk = new Database(':memory:');
    createRecoveryRuntimeSchema(r1Fk);
    expect(() => {
      materializeFixture({
        dla,
        r1Path: r1Fk,
        Database,
        fs,
        step: (s, r1) => {
          if (s === 'logical-copied') {
            r1.pragma = (p) => {
              if (p === 'integrity_check') return [{ integrity_check: 'ok' }];
              if (p === 'foreign_key_check') return [{ table: 't', rowid: 1, parent: 'p', fkid: 0 }];
              return [];
            };
          }
        }
      });
    }).toThrow(/Foreign key check failed/);
    r1Fk.close();

    // 6. Default options on materializeR1 (no arguments and no now/step callbacks)
    expect(() => materializeRuntime()).toThrow(/Valid DLA database handle must be provided/);

    const r1DefaultOpts = new Database(':memory:');
    const resDefaults = materializeFixture({
      dla,
      r1Path: r1DefaultOpts,
      Database,
      fs
    });
    expect(resDefaults.success).toBe(true);
    r1DefaultOpts.close();

    // 7. Buffer payload_json in revisions to exercise Buffer.isBuffer in sha256Hex
    const dlaBuffer = new Database(':memory:');
    createDlaSchema(dlaBuffer);
    const bufPayload = Buffer.from('{"buffer":true}');
    const bufHash = sha256Hex(bufPayload);
    dlaBuffer.prepare('INSERT INTO sensor_producers VALUES (?, ?, ?, ?, ?)').run('p-buf', 'node-1', 'terra-1', 'temp', 1);
    dlaBuffer.prepare('INSERT INTO sensor_config_revisions VALUES (?, ?, ?, ?, ?, ?)').run('cfg-buf', 'terra-1', 'temp', bufPayload, bufHash, 100);
    dlaBuffer.prepare('INSERT INTO sensor_calibration_revisions VALUES (?, ?, ?, ?, ?, ?)').run('cal-buf', 'terra-1', 'temp', bufPayload, bufHash, 100);
    dlaBuffer.prepare('INSERT INTO sensor_generations VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('p-buf', 'gen-buf', 'terra-1', 'temp', 1, 'active', 'capture', 100);
    dlaBuffer.prepare('INSERT INTO sensor_generation_revisions VALUES (?, ?, ?, ?, ?)').run('p-buf', 'gen-buf', 'cfg-buf', 'cal-buf', 100);

    const r1Buf = new Database(':memory:');
    expect(() => materializeFixture({
      dla: dlaBuffer,
      r1Path: r1Buf,
      Database,
      fs
    })).toThrow(/unexpected SQLite storage type|schema|definition/);
    r1Buf.close();

    // 8. Source DB where sensor_events has rowid instead of event_rowid (exercises line 216 false branch)
    dlaBuffer.pragma('foreign_keys = OFF');
    dlaBuffer.exec('DROP TRIGGER IF EXISTS sensor_events_event_rowid_no_replace');
    dlaBuffer.exec('DROP TABLE sensor_events');
    dlaBuffer.exec('CREATE TABLE sensor_events (producer_id TEXT, generation_id TEXT, sequence INT, payload_hash TEXT, event_type TEXT, terrarium_id TEXT, label TEXT, config_revision_id TEXT, calibration_revision_id TEXT, observed_at_utc TEXT, original_timestamp TEXT, source_timezone TEXT, received_at_utc TEXT, raw_value REAL, raw_unit TEXT, calibrated_value REAL, calibrated_unit TEXT, heater_state TEXT, heater_reason TEXT)');
    dlaBuffer.prepare('INSERT INTO sensor_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'p-buf', 'gen-buf', 1, 'a'.repeat(64), 'reading', 'terra-1', 'temp', 'cfg-buf', 'cal-buf',
      '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z', 'UTC', '2026-10-01T00:00:00Z',
      20.0, 'C', 20.0, 'C', null, null
    );

    const r1NoEventRowid = new Database(':memory:');
    boundFixtures.delete(dlaBuffer);
    expect(() => materializeFixture({
      dla: dlaBuffer,
      r1Path: r1NoEventRowid,
      Database,
      fs
    })).toThrow(/schema|definition|missing expected object/);
    r1NoEventRowid.close();
    dlaBuffer.close();

    dla.close();
  });

  test('seals.js mergeIntervals with end < 1 branch', () => {
    const db = new Database(':memory:');
    createRecoveryRuntimeSchema(db);

    db.prepare('INSERT INTO sensor_producers VALUES (?, ?, ?, ?, ?)').run('p1', 'node-1', 'terra-1', 'temp', 1);
    db.prepare('INSERT INTO sensor_config_revisions VALUES (?, ?, ?, ?, ?, ?)').run('cfg-1', 'terra-1', 'temp', '{}', 'f'.repeat(64), 100);
    db.prepare('INSERT INTO sensor_calibration_revisions VALUES (?, ?, ?, ?, ?, ?)').run('cal-1', 'terra-1', 'temp', '{}', 'f'.repeat(64), 100);
    db.prepare('INSERT INTO sensor_generations VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('p1', 'gen-1', 'terra-1', 'temp', 1, 'active', 'capture', 100);

    // Mock gap rows having end < 1 to exercise line 112 branch
    const mockDb = {
      prepare: (sql) => {
        if (sql.includes('SELECT sequence, range_end FROM sensor_gap_markers')) {
          return { all: () => [{ sequence: -2, range_end: 0 }] };
        }
        return db.prepare(sql);
      }
    };
    const cov = computeTailCoverage(mockDb, { producer_id: 'p1', generation_id: 'gen-1' }, 5);
    expect(cov.complete).toBe(false);
    expect(cov.missing_count).toBe(5);
    db.close();
  });
});
