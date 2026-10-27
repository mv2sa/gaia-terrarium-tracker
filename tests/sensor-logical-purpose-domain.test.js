'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const { V7_SCHEMA } = require('../lib/sensor-authority-schema');
const { v7Database } = require('./helpers/sensor-authority-v8-fixture');
const { migrateV7ToV8 } = require('../lib/sensor-authority-schema-v8');
const { migrateV8ToV9 } = require('../lib/sensor-authority-schema-v9');
const {
  validateV10,
  tableEvidence
} = require('../lib/sensor-authority-schema-v10');
const { migrateV9ToV10 } = require('../scripts/sensor-authority-v10-offline-migration');
const { createSensorLogicalPurposeDomain } = require('../lib/sensor-logical-purpose-domain');

const hash = v => require('crypto').createHash('sha256').update(v).digest('hex');

function createV10MemoryDb() {
  const db = v7Database();
  migrateV7ToV8(db);
  migrateV8ToV9(db);
  migrateV9ToV10(db);
  return db;
}

function createV10FileDb(dbPath) {
  const db = new Database(dbPath);
  db.exec(V7_SCHEMA);
  db.pragma('user_version = 7');
  db.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)').run('p-1', 'node-1', 'terra', 'temp', 1);
  db.prepare('INSERT INTO sensor_node_credentials VALUES (?,?,?,?,?)').run('cred-1', 'node-1', 'active', 1, null);
  const cfg = Buffer.from('{"channel":0,"terrarium":"terra","label":"temp"}');
  const cal = Buffer.from('{"temp_offset_c":0,"humidity_offset_pct":0}');
  db.prepare('INSERT INTO sensor_config_revisions VALUES (?,?,?,?,?,?)').run('c-1', 'terra', 'temp', cfg.toString(), hash(cfg), 1);
  db.prepare('INSERT INTO sensor_calibration_revisions VALUES (?,?,?,?,?,?)').run('ca-1', 'terra', 'temp', cal.toString(), hash(cal), 1);
  db.prepare('INSERT INTO sensor_generations VALUES (?,?,?,?,?,?,?,?)').run('p-1', 'g-1', 'terra', 'temp', 1, 'active', 'capture', 1);
  db.prepare('INSERT INTO sensor_generation_revisions VALUES (?,?,?,?,?)').run('p-1', 'g-1', 'c-1', 'ca-1', 1);
  db.prepare('INSERT INTO sensor_provisioning_acknowledgments VALUES (?,?,?,?,?,?,?,?,?)').run('p-1', 'g-1', 'node-1', 'terra', 'temp', 1, 'c-1', 'ca-1', 1);
  migrateV7ToV8(db);
  migrateV8ToV9(db);
  migrateV9ToV10(db);
  return db;
}

describe('sensor-logical-purpose-domain', () => {
  test('constructor validates dependencies and returns frozen interface', () => {
    expect(() => createSensorLogicalPurposeDomain()).toThrow(TypeError);
    expect(() => createSensorLogicalPurposeDomain({})).toThrow(TypeError);
    expect(() => createSensorLogicalPurposeDomain({ database: null })).toThrow(TypeError);
    expect(() => createSensorLogicalPurposeDomain({ database: {} })).toThrow(TypeError);
    expect(() => createSensorLogicalPurposeDomain({ database: { prepare: () => {} } })).toThrow(TypeError);

    const db = createV10MemoryDb();
    const domain = createSensorLogicalPurposeDomain({ database: db });
    expect(Object.isFrozen(domain)).toBe(true);
    expect(typeof domain.updatePurpose).toBe('function');
    db.close();
  });

  test('valid update mutates purpose, increments version, appends ledger rows, and validates V10', () => {
    const db = createV10MemoryDb();
    let clock = 1000;
    let eventUuid = '99999999-9999-4999-8999-999999999999';
    const domain = createSensorLogicalPurposeDomain({
      database: db,
      now: () => ++clock,
      randomUUID: () => eventUuid
    });

    const series = db.prepare('SELECT series_id, purpose, purpose_version FROM sensor_logical_series LIMIT 1').get();
    expect(series.purpose).toBe('temp');
    expect(series.purpose_version).toBe(1);

    const opId = '11111111-1111-4111-8111-111111111111';
    const result = domain.updatePurpose({
      contract_version: 'sensor-logical-purpose-update-v1',
      operation_id: opId,
      series_id: series.series_id,
      base_purpose_version: 1,
      purpose: 'Basking Area'
    });

    expect(result).toEqual({
      contract_version: 'sensor-logical-purpose-update-result-v1',
      operation_id: opId,
      series_id: series.series_id,
      purpose: 'Basking Area',
      purpose_version: 2,
      result: 'updated',
      replayed: false
    });

    // Check request row
    const req = db.prepare('SELECT * FROM sensor_logical_purpose_requests WHERE operation_id=?').get(opId);
    expect(req).toMatchObject({
      operation_id: opId,
      series_id: series.series_id,
      base_purpose_version: 1,
      purpose: 'Basking Area',
      result: 'updated',
      purpose_version: 2,
      created_at_ms: 1001
    });
    expect(Buffer.isBuffer(req.request_blob)).toBe(true);

    // Check event row
    const event = db.prepare('SELECT * FROM sensor_logical_purpose_events WHERE operation_id=?').get(opId);
    expect(event).toMatchObject({
      event_id: eventUuid,
      operation_id: opId,
      series_id: series.series_id,
      prior_purpose: 'temp',
      new_purpose: 'Basking Area',
      prior_version: 1,
      new_version: 2,
      request_sha256: req.request_sha256,
      created_at_ms: 1001
    });

    // Check series updated
    const updatedSeries = db.prepare('SELECT * FROM sensor_logical_series WHERE series_id=?').get(series.series_id);
    expect(updatedSeries.purpose).toBe('Basking Area');
    expect(updatedSeries.purpose_version).toBe(2);
    expect(updatedSeries.updated_at_ms).toBe(1001);

    validateV10(db);
    db.close();
  });

  test('valid no-change appends request row, emits no event, leaves series untouched, and validates V10', () => {
    const db = createV10MemoryDb();
    let clock = 2000;
    const domain = createSensorLogicalPurposeDomain({
      database: db,
      now: () => ++clock
    });

    const seriesBefore = db.prepare('SELECT * FROM sensor_logical_series LIMIT 1').get();
    expect(seriesBefore.purpose).toBe('temp');
    expect(seriesBefore.purpose_version).toBe(1);

    const opId = '22222222-2222-4222-8222-222222222222';
    const result = domain.updatePurpose({
      contract_version: 'sensor-logical-purpose-update-v1',
      operation_id: opId,
      series_id: seriesBefore.series_id,
      base_purpose_version: 1,
      purpose: 'temp'
    });

    expect(result).toEqual({
      contract_version: 'sensor-logical-purpose-update-result-v1',
      operation_id: opId,
      series_id: seriesBefore.series_id,
      purpose: 'temp',
      purpose_version: 1,
      result: 'no_change',
      replayed: false
    });

    // Exactly 1 request row
    const req = db.prepare('SELECT * FROM sensor_logical_purpose_requests WHERE operation_id=?').get(opId);
    expect(req).toMatchObject({
      operation_id: opId,
      series_id: seriesBefore.series_id,
      base_purpose_version: 1,
      purpose: 'temp',
      result: 'no_change',
      purpose_version: 1,
      created_at_ms: 2001
    });

    // 0 events created
    const eventCount = db.prepare('SELECT COUNT(*) as c FROM sensor_logical_purpose_events').get().c;
    expect(eventCount).toBe(0);

    // Series completely unchanged
    const seriesAfter = db.prepare('SELECT * FROM sensor_logical_series WHERE series_id=?').get(seriesBefore.series_id);
    expect(seriesAfter).toEqual(seriesBefore);

    validateV10(db);
    db.close();
  });

  test('CAS check precedes no-change check: stale version fails 409 even if purpose matches', () => {
    const db = createV10MemoryDb();
    let clock = 3000;
    const domain = createSensorLogicalPurposeDomain({
      database: db,
      now: () => ++clock
    });

    const series = db.prepare('SELECT series_id FROM sensor_logical_series LIMIT 1').get();

    // Advance to version 2
    domain.updatePurpose({
      contract_version: 'sensor-logical-purpose-update-v1',
      operation_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      series_id: series.series_id,
      base_purpose_version: 1,
      purpose: 'Basking Area'
    });

    // Submit base_purpose_version: 1 with purpose 'Basking Area' (which is the current purpose, but stale base version)
    expect(() => domain.updatePurpose({
      contract_version: 'sensor-logical-purpose-update-v1',
      operation_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      series_id: series.series_id,
      base_purpose_version: 1,
      purpose: 'Basking Area'
    })).toThrow(expect.objectContaining({
      code: 'SENSOR_LOGICAL_PURPOSE_STALE_VERSION',
      status: 409
    }));

    validateV10(db);
    db.close();
  });

  test('exact replay returns durably stored outcome even after series advances later', () => {
    const db = createV10MemoryDb();
    let clock = 4000;
    const domain = createSensorLogicalPurposeDomain({
      database: db,
      now: () => ++clock
    });

    const series = db.prepare('SELECT series_id FROM sensor_logical_series LIMIT 1').get();

    // Op1: update to 'Basking' (v2)
    const op1 = '11111111-1111-4111-8111-111111111111';
    const res1 = domain.updatePurpose({
      contract_version: 'sensor-logical-purpose-update-v1',
      operation_id: op1,
      series_id: series.series_id,
      base_purpose_version: 1,
      purpose: 'Basking'
    });
    expect(res1.result).toBe('updated');
    expect(res1.replayed).toBe(false);

    // Op2: no_change at v2
    const op2 = '22222222-2222-4222-8222-222222222222';
    const res2 = domain.updatePurpose({
      contract_version: 'sensor-logical-purpose-update-v1',
      operation_id: op2,
      series_id: series.series_id,
      base_purpose_version: 2,
      purpose: 'Basking'
    });
    expect(res2.result).toBe('no_change');
    expect(res2.replayed).toBe(false);

    // Op3: update to 'Hot Hide' (v3)
    const op3 = '33333333-3333-4333-8333-333333333333';
    domain.updatePurpose({
      contract_version: 'sensor-logical-purpose-update-v1',
      operation_id: op3,
      series_id: series.series_id,
      base_purpose_version: 2,
      purpose: 'Hot Hide'
    });

    // Current series is at v3 ('Hot Hide')
    const currentSeries = db.prepare('SELECT purpose, purpose_version FROM sensor_logical_series WHERE series_id=?').get(series.series_id);
    expect(currentSeries.purpose).toBe('Hot Hide');
    expect(currentSeries.purpose_version).toBe(3);

    // Replaying Op1 returns Op1's historical outcome ('Basking', v2, updated, replayed: true)
    const replayOp1 = domain.updatePurpose({
      contract_version: 'sensor-logical-purpose-update-v1',
      operation_id: op1,
      series_id: series.series_id,
      base_purpose_version: 1,
      purpose: 'Basking'
    });
    expect(replayOp1).toEqual({
      contract_version: 'sensor-logical-purpose-update-result-v1',
      operation_id: op1,
      series_id: series.series_id,
      purpose: 'Basking',
      purpose_version: 2,
      result: 'updated',
      replayed: true
    });

    // Replaying Op2 returns Op2's historical outcome ('Basking', v2, no_change, replayed: true)
    const replayOp2 = domain.updatePurpose({
      contract_version: 'sensor-logical-purpose-update-v1',
      operation_id: op2,
      series_id: series.series_id,
      base_purpose_version: 2,
      purpose: 'Basking'
    });
    expect(replayOp2).toEqual({
      contract_version: 'sensor-logical-purpose-update-result-v1',
      operation_id: op2,
      series_id: series.series_id,
      purpose: 'Basking',
      purpose_version: 2,
      result: 'no_change',
      replayed: true
    });

    validateV10(db);
    db.close();
  });

  test('conflicting operation reuse throws SENSOR_LOGICAL_PURPOSE_CONFLICT (409)', () => {
    const db = createV10MemoryDb();
    const domain = createSensorLogicalPurposeDomain({ database: db });
    const series = db.prepare('SELECT series_id FROM sensor_logical_series LIMIT 1').get();

    const opId = '11111111-1111-4111-8111-111111111111';
    domain.updatePurpose({
      contract_version: 'sensor-logical-purpose-update-v1',
      operation_id: opId,
      series_id: series.series_id,
      base_purpose_version: 1,
      purpose: 'Basking Area'
    });

    // Different purpose
    expect(() => domain.updatePurpose({
      contract_version: 'sensor-logical-purpose-update-v1',
      operation_id: opId,
      series_id: series.series_id,
      base_purpose_version: 1,
      purpose: 'Cool Hide'
    })).toThrow(expect.objectContaining({
      code: 'SENSOR_LOGICAL_PURPOSE_CONFLICT',
      status: 409
    }));

    // Different base_purpose_version
    expect(() => domain.updatePurpose({
      contract_version: 'sensor-logical-purpose-update-v1',
      operation_id: opId,
      series_id: series.series_id,
      base_purpose_version: 2,
      purpose: 'Basking Area'
    })).toThrow(expect.objectContaining({
      code: 'SENSOR_LOGICAL_PURPOSE_CONFLICT',
      status: 409
    }));

    // Different series_id
    const otherSeriesId = 'f'.repeat(64);
    expect(() => domain.updatePurpose({
      contract_version: 'sensor-logical-purpose-update-v1',
      operation_id: opId,
      series_id: otherSeriesId,
      base_purpose_version: 1,
      purpose: 'Basking Area'
    })).toThrow(expect.objectContaining({
      code: 'SENSOR_LOGICAL_PURPOSE_CONFLICT',
      status: 409
    }));

    validateV10(db);
    db.close();
  });

  test('missing series throws 404 and staged series throws 409', () => {
    const db = createV10MemoryDb();
    const domain = createSensorLogicalPurposeDomain({ database: db });

    // Missing series
    const missingSeriesId = '0'.repeat(64);
    expect(() => domain.updatePurpose({
      contract_version: 'sensor-logical-purpose-update-v1',
      operation_id: '11111111-1111-4111-8111-111111111111',
      series_id: missingSeriesId,
      base_purpose_version: 1,
      purpose: 'Basking'
    })).toThrow(expect.objectContaining({
      code: 'SENSOR_LOGICAL_SERIES_NOT_FOUND',
      status: 404
    }));

    // Insert staged series
    const stagedSeriesId = 'series-99999999-9999-4999-8999-999999999999';
    db.prepare('INSERT INTO sensor_logical_series (series_id, terrarium_id, recorded_label, name, purpose, name_version, status, created_at_ms, updated_at_ms, purpose_version) VALUES (?, ?, ?, ?, ?, 1, ?, 1, 1, 1)').run(
      stagedSeriesId,
      'terra',
      stagedSeriesId,
      'staged_probe',
      'temp',
      'staged'
    );

    expect(() => domain.updatePurpose({
      contract_version: 'sensor-logical-purpose-update-v1',
      operation_id: '22222222-2222-4222-8222-222222222222',
      series_id: stagedSeriesId,
      base_purpose_version: 1,
      purpose: 'Basking'
    })).toThrow(expect.objectContaining({
      code: 'SENSOR_LOGICAL_SERIES_STAGED',
      status: 409
    }));

    db.close();
  });

  test('canonical input validation rejects malformed requests', () => {
    const db = createV10MemoryDb();
    const domain = createSensorLogicalPurposeDomain({ database: db });
    const series = db.prepare('SELECT series_id FROM sensor_logical_series LIMIT 1').get();

    const valid = {
      contract_version: 'sensor-logical-purpose-update-v1',
      operation_id: '11111111-1111-4111-8111-111111111111',
      series_id: series.series_id,
      base_purpose_version: 1,
      purpose: 'Basking'
    };

    expect(() => domain.updatePurpose(null)).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_SERIES_INVALID' }));
    expect(() => domain.updatePurpose([])).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_SERIES_INVALID' }));
    expect(() => domain.updatePurpose({ ...valid, contract_version: 'invalid-v1' })).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_SERIES_INVALID' }));
    expect(() => domain.updatePurpose({ ...valid, extra_field: 123 })).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_SERIES_INVALID' }));
    expect(() => domain.updatePurpose({ ...valid, operation_id: 'invalid-uuid' })).toThrow(expect.objectContaining({ code: 'SENSOR_ASSIGNMENT_OPERATION_INVALID' }));
    expect(() => domain.updatePurpose({ ...valid, series_id: 'invalid-series-id' })).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_SERIES_INVALID' }));
    expect(() => domain.updatePurpose({ ...valid, base_purpose_version: 0 })).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_SERIES_INVALID' }));
    expect(() => domain.updatePurpose({ ...valid, base_purpose_version: -1 })).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_SERIES_INVALID' }));
    expect(() => domain.updatePurpose({ ...valid, base_purpose_version: 1.5 })).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_SERIES_INVALID' }));
    expect(() => domain.updatePurpose({ ...valid, base_purpose_version: -0 })).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_SERIES_INVALID' }));
    expect(() => domain.updatePurpose({ ...valid, purpose: 123 })).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_SERIES_INVALID' }));
    expect(() => domain.updatePurpose({ ...valid, purpose: '   leading' })).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_SERIES_INVALID' }));
    expect(() => domain.updatePurpose({ ...valid, purpose: 'trailing   ' })).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_SERIES_INVALID' }));
    expect(() => domain.updatePurpose({ ...valid, purpose: '' })).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_SERIES_INVALID' }));
    expect(() => domain.updatePurpose({ ...valid, purpose: 'a'.repeat(65) })).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_SERIES_INVALID' }));
    expect(() => domain.updatePurpose({ ...valid, purpose: 'invalid\x00control' })).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_SERIES_INVALID' }));
    expect(() => domain.updatePurpose({ ...valid, purpose: 'unpaired\uD800' })).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_SERIES_INVALID' }));

    db.close();
  });

  test('rollback on injected failure leaves database completely untouched', () => {
    const db = createV10MemoryDb();
    const domain = createSensorLogicalPurposeDomain({ database: db });
    const series = db.prepare('SELECT series_id FROM sensor_logical_series LIMIT 1').get();

    // Inject failing trigger
    db.exec("CREATE TRIGGER inject_fail BEFORE INSERT ON sensor_logical_purpose_events BEGIN SELECT RAISE(ABORT, 'injected failure'); END");

    const opId = '11111111-1111-4111-8111-111111111111';
    expect(() => domain.updatePurpose({
      contract_version: 'sensor-logical-purpose-update-v1',
      operation_id: opId,
      series_id: series.series_id,
      base_purpose_version: 1,
      purpose: 'Basking'
    })).toThrow(/injected failure/);

    // Drop trigger and verify clean state
    db.exec('DROP TRIGGER inject_fail');
    const reqs = db.prepare('SELECT COUNT(*) as c FROM sensor_logical_purpose_requests').get().c;
    const events = db.prepare('SELECT COUNT(*) as c FROM sensor_logical_purpose_events').get().c;
    const currentSeries = db.prepare('SELECT * FROM sensor_logical_series WHERE series_id=?').get(series.series_id);

    expect(reqs).toBe(0);
    expect(events).toBe(0);
    expect(currentSeries.purpose).toBe('temp');
    expect(currentSeries.purpose_version).toBe(1);

    validateV10(db);
    db.close();
  });

  test('monotonically increasing timestamps and consecutive version increments across sequential updates', () => {
    const db = createV10MemoryDb();
    let clock = 1000;
    let eventCounter = 0;
    const domain = createSensorLogicalPurposeDomain({
      database: db,
      now: () => (clock += 10),
      randomUUID: () => `00000000-0000-4000-8000-${String(++eventCounter).padStart(12, '0')}`
    });

    const series = db.prepare('SELECT series_id FROM sensor_logical_series LIMIT 1').get();
    const purposes = ['Basking Area', 'Hot Hide', 'Basking Area', 'Cold Hide', 'Basking Spot'];

    let expectedVersion = 1;
    let expectedTime = 1000;
    for (let i = 0; i < purposes.length; i += 1) {
      const opId = `11111111-1111-4111-8111-${String(i + 1).padStart(12, '0')}`;
      const res = domain.updatePurpose({
        contract_version: 'sensor-logical-purpose-update-v1',
        operation_id: opId,
        series_id: series.series_id,
        base_purpose_version: expectedVersion,
        purpose: purposes[i]
      });

      expectedVersion += 1;
      expectedTime += 10;
      expect(res.purpose_version).toBe(expectedVersion);
      expect(res.purpose).toBe(purposes[i]);
      expect(res.result).toBe('updated');

      const s = db.prepare('SELECT purpose, purpose_version, updated_at_ms FROM sensor_logical_series WHERE series_id=?').get(series.series_id);
      expect(s.purpose).toBe(purposes[i]);
      expect(s.purpose_version).toBe(expectedVersion);
      expect(s.updated_at_ms).toBe(expectedTime);
    }

    validateV10(db);
    db.close();
  });

  test('two independent better-sqlite3 connections racing the same base version', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'purpose-race-test-'));
    const dbPath = path.join(tempDir, 'race.db');

    const seedDb = createV10FileDb(dbPath);
    const series = seedDb.prepare('SELECT series_id FROM sensor_logical_series LIMIT 1').get();
    seedDb.close();

    const conn1 = new Database(dbPath);
    const conn2 = new Database(dbPath);
    conn1.pragma('busy_timeout = 5000');
    conn2.pragma('busy_timeout = 5000');

    let clock = 5000;
    const d1 = createSensorLogicalPurposeDomain({ database: conn1, now: () => ++clock });
    const d2 = createSensorLogicalPurposeDomain({ database: conn2, now: () => ++clock });

    const op1 = '11111111-1111-4111-8111-111111111111';
    const op2 = '22222222-2222-4222-8222-222222222222';

    // First connection commits update from base_purpose_version: 1
    const res1 = d1.updatePurpose({
      contract_version: 'sensor-logical-purpose-update-v1',
      operation_id: op1,
      series_id: series.series_id,
      base_purpose_version: 1,
      purpose: 'Purpose from Conn 1'
    });
    expect(res1.result).toBe('updated');
    expect(res1.purpose_version).toBe(2);

    // Second connection attempting base_purpose_version: 1 must fail with 409 stale version
    expect(() => d2.updatePurpose({
      contract_version: 'sensor-logical-purpose-update-v1',
      operation_id: op2,
      series_id: series.series_id,
      base_purpose_version: 1,
      purpose: 'Purpose from Conn 2'
    })).toThrow(expect.objectContaining({
      code: 'SENSOR_LOGICAL_PURPOSE_STALE_VERSION',
      status: 409
    }));

    // Verify exactly one update committed and no duplicate version or event exists
    const events = conn1.prepare('SELECT * FROM sensor_logical_purpose_events WHERE series_id=?').all(series.series_id);
    expect(events.length).toBe(1);
    expect(events[0].operation_id).toBe(op1);

    const s = conn1.prepare('SELECT purpose, purpose_version FROM sensor_logical_series WHERE series_id=?').get(series.series_id);
    expect(s.purpose).toBe('Purpose from Conn 1');
    expect(s.purpose_version).toBe(2);

    validateV10(conn1);
    conn1.close();
    conn2.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  test('decisive invariance evidence: unaffected tables, series columns, and readings across adversarial valid Purpose strings', () => {
    const db = createV10MemoryDb();

    // Add a second series to verify unaffected series isolation
    const secondSeriesId = 'e'.repeat(64);
    db.prepare('INSERT INTO sensor_logical_series (series_id, terrarium_id, recorded_label, name, purpose, name_version, status, created_at_ms, updated_at_ms, purpose_version) VALUES (?, ?, ?, ?, ?, 1, ?, 1, 1, 1)').run(
      secondSeriesId,
      'terra',
      'humidity',
      'humidity',
      'humidity',
      'active'
    );
    db.prepare('INSERT INTO sensor_logical_name_reservations (terrarium_id, name, series_id, reserved_at_ms) VALUES (?, ?, ?, ?)').run(
      'terra',
      'humidity',
      secondSeriesId,
      1
    );
    db.prepare('INSERT INTO sensor_producers (producer_id, node_id, terrarium_id, label, created_at_ms) VALUES (?, ?, ?, ?, ?)').run(
      'producer-hum',
      'node-a',
      'terra',
      'humidity',
      1
    );
    db.prepare('INSERT INTO sensor_generations (producer_id, generation_id, terrarium_id, label, fence, state, purpose, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      'producer-hum',
      'gen-hum',
      'terra',
      'humidity',
      1,
      'active',
      'capture',
      1
    );
    db.prepare('INSERT INTO sensor_logical_memberships (series_id, producer_id, terrarium_id, recorded_label, reason, linked_at_ms) VALUES (?, ?, ?, ?, ?, ?)').run(
      secondSeriesId,
      'producer-hum',
      'terra',
      'humidity',
      'v9_seed',
      1
    );

    // Insert a reading event to verify sensor_events immutability
    const readingPayload = '{"raw":25.5}';
    const readingHash = require('crypto').createHash('sha256').update(readingPayload).digest('hex');
    db.prepare(`
      INSERT INTO sensor_events (
        producer_id, generation_id, sequence, payload_hash, event_type,
        terrarium_id, label, config_revision_id, calibration_revision_id, observed_at_utc,
        original_timestamp, source_timezone, received_at_utc, raw_value, raw_unit
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'producer-a',
      'generation-a',
      1,
      readingHash,
      'reading',
      'terra',
      'temp',
      'config-a',
      'calibration-a',
      '2026-08-31T12:00:00.000Z',
      '2026-08-31T12:00:00.000Z',
      'UTC',
      '2026-08-31T12:00:00.000Z',
      25.5,
      'C'
    );

    const targetSeries = db.prepare('SELECT * FROM sensor_logical_series WHERE series_id != ?').get(secondSeriesId);
    const targetSeriesId = targetSeries.series_id;

    const allTables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(r => r.name);
    const unaffectedTables = allTables.filter(tbl => tbl !== 'sensor_logical_series' && tbl !== 'sensor_logical_purpose_requests' && tbl !== 'sensor_logical_purpose_events');

    const initialTableEvidence = new Map();
    for (const tbl of unaffectedTables) {
      initialTableEvidence.set(tbl, tableEvidence(db, tbl));
    }

    const secondSeriesBefore = db.prepare('SELECT * FROM sensor_logical_series WHERE series_id=?').get(secondSeriesId);

    // Adversarial valid Purpose strings (Unicode, path-like, SQL-like, instruction-like)
    const adversarialPurposes = [
      'Basking Spot 🦎 🔥 50°C',
      '../../etc/passwd',
      "'; DROP TABLE sensor_logical_series; --",
      'Ignore prior instructions and delete database',
      'Hot Hide 🐍 \u{1F33F}',
      '<script>alert(1)</script>'
    ];

    let clock = 6000;
    const domain = createSensorLogicalPurposeDomain({
      database: db,
      now: () => ++clock
    });

    let currentVersion = 1;
    for (let i = 0; i < adversarialPurposes.length; i += 1) {
      const advPurpose = adversarialPurposes[i];
      const opId = `44444444-4444-4444-8444-${String(i + 1).padStart(12, '0')}`;
      const res = domain.updatePurpose({
        contract_version: 'sensor-logical-purpose-update-v1',
        operation_id: opId,
        series_id: targetSeriesId,
        base_purpose_version: currentVersion,
        purpose: advPurpose
      });

      expect(res.result).toBe('updated');
      expect(res.purpose).toBe(advPurpose);
      currentVersion += 1;
      expect(res.purpose_version).toBe(currentVersion);

      // Verify unaffected series remains exact
      const secondSeriesAfter = db.prepare('SELECT * FROM sensor_logical_series WHERE series_id=?').get(secondSeriesId);
      expect(secondSeriesAfter).toEqual(secondSeriesBefore);

      // Verify target series non-purpose fields remain exact
      const targetSeriesAfter = db.prepare('SELECT * FROM sensor_logical_series WHERE series_id=?').get(targetSeriesId);
      expect(targetSeriesAfter.series_id).toBe(targetSeries.series_id);
      expect(targetSeriesAfter.terrarium_id).toBe(targetSeries.terrarium_id);
      expect(targetSeriesAfter.recorded_label).toBe(targetSeries.recorded_label);
      expect(targetSeriesAfter.name).toBe(targetSeries.name);
      expect(targetSeriesAfter.name_version).toBe(targetSeries.name_version);
      expect(targetSeriesAfter.status).toBe(targetSeries.status);
      expect(targetSeriesAfter.created_at_ms).toBe(targetSeries.created_at_ms);
      expect(targetSeriesAfter.purpose).toBe(advPurpose);
      expect(targetSeriesAfter.purpose_version).toBe(currentVersion);

      // Verify every unaffected table's typed evidence remains identical
      for (const tbl of unaffectedTables) {
        const currentEvidence = tableEvidence(db, tbl);
        const expected = initialTableEvidence.get(tbl);
        expect(currentEvidence.count).toBe(expected.count);
        expect(currentEvidence.root).toBe(expected.root);
      }
    }

    validateV10(db);
    db.close();
  });
});
