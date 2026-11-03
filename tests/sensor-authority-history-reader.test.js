'use strict';

const fs = require('fs');
const Database = require('better-sqlite3');
const {
  assertHistoryReadReady,
  historyNotReady,
  utcInstant,
  listCanonicalEvents
} = require('../lib/sensor-authority-history-reader');
const { createV10Fixture } = require('./helpers/sensor-authority-v10-fixture');
const { seedReleasedHistoryReadiness } = require('./helpers/sensor-history-readiness');
const { deterministicSeriesId } = require('../lib/sensor-logical-series-canonical');

describe('sensor-authority-history-reader invariants and pure helpers', () => {
  let tempDirs = [];

  afterEach(() => {
    for (const dir of tempDirs) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch (_) {}
    }
    tempDirs = [];
  });

  function setupReadyV10Db() {
    const { tempDir, dbPath } = createV10Fixture();
    tempDirs.push(tempDir);
    const db = new Database(dbPath);
    for (let i = 0; i < 8; i++) {
      const pId = `history-${i}`;
      const label = `temp-${i}`;
      db.prepare('INSERT OR IGNORE INTO sensor_producers VALUES (?,?,?,?,?)').run(pId, 'node-1', 'terra-1', label, 100);
      db.prepare('INSERT OR IGNORE INTO sensor_generations VALUES (?,?,?,?,?,?,?,?)').run(pId, 'gen-1', 'terra-1', label, 1, 'active', 'capture', 100);
      const sId = deterministicSeriesId('terra-1', label);
      db.prepare('INSERT OR IGNORE INTO sensor_logical_series VALUES (?,?,?,?,?,?,?,?,?,?)').run(sId, 'terra-1', label, label, label, 1, 'active', 100, 100, 1);
      db.prepare('INSERT OR IGNORE INTO sensor_logical_name_reservations VALUES (?,?,?,?)').run('terra-1', label, sId, 100);
      db.prepare('INSERT OR IGNORE INTO sensor_logical_memberships VALUES (?,?,?,?,?,?)').run(sId, pId, 'terra-1', label, 'v9_seed', 100);
    }
    const activationId = 'history-activation-history-operation';
    db.prepare('INSERT INTO sensor_activation_authorizations VALUES (?,?,?,?,?,?,?,?)').run(activationId, 'node-1', 999999, '{}', 'd'.repeat(64), 's'.repeat(64), 'cred-1', 1);
    db.prepare('INSERT INTO sensor_activation_transitions VALUES (?,?,?,?,?,?,?,?,?,?)').run(activationId, 'node-1', 'd'.repeat(64), 1, 1, '{}', 'b'.repeat(64), 's'.repeat(64), 'cred-1', 1);
    seedReleasedHistoryReadiness({ open: () => db }, { setupProducers: false, keepOpen: true });
    db.close();
    return dbPath;
  }

  test('historyNotReady returns structured 503 retryable domain error', () => {
    const err = historyNotReady('store maintenance');
    expect(err.code).toBe('SENSOR_HISTORY_NOT_READY');
    expect(err.statusCode).toBe(503);
    expect(err.retryable).toBe(true);
    expect(err.message).toBe('store maintenance');
  });

  test('utcInstant handles both milliseconds and whole-second UTC representations', () => {
    expect(utcInstant('2026-05-01T12:00:00.000Z')).toEqual(new Date('2026-05-01T12:00:00.000Z'));
    expect(utcInstant('2026-05-01T12:00:00Z')).toEqual(new Date('2026-05-01T12:00:00.000Z'));
    expect(utcInstant(null)).toBeNull();
    expect(utcInstant(undefined)).toBeNull();
    expect(utcInstant(42)).toBeNull();
    expect(utcInstant('2026-05-01')).toBeNull();
    expect(utcInstant('2026-05-01T12:00:00+00:00')).toBeNull();
    expect(utcInstant('2026-02-30T00:00:00.000Z')).toBeNull();
  });

  test('assertHistoryReadReady rejects invalid database handle or active maintenance', () => {
    expect(() => assertHistoryReadReady(null)).toThrow(/Sensor authority database is unavailable/);
    expect(() => assertHistoryReadReady({})).toThrow(/Sensor authority database is unavailable/);

    const { tempDir, dbPath } = createV10Fixture();
    tempDirs.push(tempDir);
    const db = new Database(dbPath);

    db.prepare("INSERT INTO sensor_writer_coordinator (singleton, operation_id, owner, type, scope, phase, started_at_ms, heartbeat_at_ms, recovery_metadata) VALUES (1, 'op-1', 'maint', 'restore', 'all', 'held', 100, 100, '{}')").run();
    expect(() => assertHistoryReadReady(db)).toThrow(/Sensor history read authority is in maintenance/);
    db.prepare('DELETE FROM sensor_writer_coordinator').run();

    expect(() => assertHistoryReadReady(db)).toThrow(/A single completed migration operation is required/);
    db.close();
  });

  test('assertHistoryReadReady enforces strict checkpoint graph, root hash, and watermark parity', () => {
    const dbPath = setupReadyV10Db();
    const db = new Database(dbPath);
    expect(assertHistoryReadReady(db)).toBe(db);
    db.close();

    // Checkpoint graph validation: invalid verification root
    const { tempDir: dirC, dbPath: pathC } = createV10Fixture();
    tempDirs.push(dirC);
    const dbC = new Database(pathC);
    for (let i = 0; i < 8; i++) {
      dbC.prepare('INSERT OR IGNORE INTO sensor_producers VALUES (?,?,?,?,?)').run(`history-${i}`, 'node-1', 'terra-1', `temp-${i}`, 100);
      dbC.prepare('INSERT OR IGNORE INTO sensor_generations VALUES (?,?,?,?,?,?,?,?)').run(`history-${i}`, 'gen-1', 'terra-1', `temp-${i}`, 1, 'active', 'capture', 100);
    }
    seedReleasedHistoryReadiness({ open: () => dbC }, { setupProducers: false, corruptVerificationRoot: true, keepOpen: true });
    expect(() => assertHistoryReadReady(dbC)).toThrow(/Gate verification root is invalid/);
    dbC.close();

    // Incomplete checkpoint graph (4 phases instead of 5)
    const { tempDir: dirO, dbPath: pathO } = createV10Fixture();
    tempDirs.push(dirO);
    const dbO = new Database(pathO);
    for (let i = 0; i < 8; i++) {
      dbO.prepare('INSERT OR IGNORE INTO sensor_producers VALUES (?,?,?,?,?)').run(`history-${i}`, 'node-1', 'terra-1', `temp-${i}`, 100);
      dbO.prepare('INSERT OR IGNORE INTO sensor_generations VALUES (?,?,?,?,?,?,?,?)').run(`history-${i}`, 'gen-1', 'terra-1', `temp-${i}`, 1, 'active', 'capture', 100);
    }
    seedReleasedHistoryReadiness({ open: () => dbO }, {
      setupProducers: false,
      phaseOrder: [
        ['premap-retired', null, 'prefence_rehearsal'],
        ['epoch-transitioned', 'premap-retired', 'prefence_rehearsal'],
        ['pre-apply', 'epoch-transitioned', 'postfence_final'],
        ['import-complete', 'pre-apply', 'postfence_final']
      ],
      keepOpen: true
    });
    expect(() => assertHistoryReadReady(dbO)).toThrow(/Migration checkpoints are not the exact completed five-phase graph/);
    dbO.close();

    // Import and gate identities differ
    const { tempDir: dirD, dbPath: pathD } = createV10Fixture();
    tempDirs.push(dirD);
    const dbD = new Database(pathD);
    for (let i = 0; i < 8; i++) {
      dbD.prepare('INSERT OR IGNORE INTO sensor_producers VALUES (?,?,?,?,?)').run(`history-${i}`, 'node-1', 'terra-1', `temp-${i}`, 100);
      dbD.prepare('INSERT OR IGNORE INTO sensor_generations VALUES (?,?,?,?,?,?,?,?)').run(`history-${i}`, 'gen-1', 'terra-1', `temp-${i}`, 1, 'active', 'capture', 100);
    }
    seedReleasedHistoryReadiness({ open: () => dbD }, { setupProducers: false, verifiedSnapshot: 'f'.repeat(64), keepOpen: true });
    expect(() => assertHistoryReadReady(dbD)).toThrow(/Import and gate identities differ/);
    dbD.close();

    // Watermarks mismatch
    const { tempDir: dirW, dbPath: pathW } = createV10Fixture();
    tempDirs.push(dirW);
    const dbW = new Database(pathW);
    for (let i = 0; i < 8; i++) {
      dbW.prepare('INSERT OR IGNORE INTO sensor_producers VALUES (?,?,?,?,?)').run(`history-${i}`, 'node-1', 'terra-1', `temp-${i}`, 100);
      dbW.prepare('INSERT OR IGNORE INTO sensor_generations VALUES (?,?,?,?,?,?,?,?)').run(`history-${i}`, 'gen-1', 'terra-1', `temp-${i}`, 1, 'active', 'capture', 100);
    }
    seedReleasedHistoryReadiness({ open: () => dbW }, { setupProducers: false, watermarkMismatch: true, keepOpen: true });
    expect(() => assertHistoryReadReady(dbW)).toThrow(/Migration watermarks are not the exact eight-row set/);
    dbW.close();
  });

  test('listCanonicalEvents validates query arguments and handles unconfigured enclosures', () => {
    const dbPath = setupReadyV10Db();
    const db = new Database(dbPath);

    expect(() => listCanonicalEvents(db, { terrariumId: null, from: '2026-01-01T00:00:00.000Z', to: '2026-01-02T00:00:00.000Z' }))
      .toThrow(expect.objectContaining({ code: 'SENSOR_TERRARIUM_REQUIRED' }));

    expect(() => listCanonicalEvents(db, { terrariumId: 'terra-1', from: '2026-01-01T00:00:00.000Z', to: '2026-01-02T00:00:00.000Z' }))
      .toThrow(expect.objectContaining({ code: 'SENSOR_TERRARIUM_UNKNOWN' }));
    expect(() => listCanonicalEvents(db, { terrariumId: 'terra-1', validateTerrarium: () => false, from: '2026-01-01T00:00:00.000Z', to: '2026-01-02T00:00:00.000Z' }))
      .toThrow(expect.objectContaining({ code: 'SENSOR_TERRARIUM_UNKNOWN' }));

    const unconfigured = listCanonicalEvents(db, { terrariumId: 'unconfigured', validateTerrarium: () => true, from: '2026-01-01T00:00:00.000Z', to: '2026-01-02T00:00:00.000Z' });
    expect(unconfigured).toEqual({ rows: [], nextCursor: null });

    expect(() => listCanonicalEvents(db, { terrariumId: 'terra-1', validateTerrarium: () => true, from: 'bad', to: '2026-01-02T00:00:00.000Z' }))
      .toThrow(expect.objectContaining({ code: 'SENSOR_QUERY_RANGE_INVALID' }));
    expect(() => listCanonicalEvents(db, { terrariumId: 'terra-1', validateTerrarium: () => true, from: '2026-01-02T00:00:00.000Z', to: '2026-01-01T00:00:00.000Z' }))
      .toThrow(expect.objectContaining({ code: 'SENSOR_QUERY_RANGE_INVALID' }));
    expect(() => listCanonicalEvents(db, { terrariumId: 'terra-1', validateTerrarium: () => true, from: '2024-01-01T00:00:00.000Z', to: '2026-01-01T00:00:00.000Z' }))
      .toThrow(expect.objectContaining({ code: 'SENSOR_QUERY_RANGE_INVALID' }));

    expect(() => listCanonicalEvents(db, { terrariumId: 'terra-1', validateTerrarium: () => true, from: '2026-01-01T00:00:00.000Z', to: '2026-01-02T00:00:00.000Z', limit: 0 }))
      .toThrow(expect.objectContaining({ code: 'SENSOR_QUERY_PAGE_INVALID' }));
    expect(() => listCanonicalEvents(db, { terrariumId: 'terra-1', validateTerrarium: () => true, from: '2026-01-01T00:00:00.000Z', to: '2026-01-02T00:00:00.000Z', limit: 1001 }))
      .toThrow(expect.objectContaining({ code: 'SENSOR_QUERY_PAGE_INVALID' }));
    expect(() => listCanonicalEvents(db, { terrariumId: 'terra-1', validateTerrarium: () => true, from: '2026-01-01T00:00:00.000Z', to: '2026-01-02T00:00:00.000Z', limit: 2.5 }))
      .toThrow(expect.objectContaining({ code: 'SENSOR_QUERY_PAGE_INVALID' }));

    expect(() => listCanonicalEvents(db, { terrariumId: 'terra-1', validateTerrarium: () => true, from: '2026-01-01T00:00:00.000Z', to: '2026-01-02T00:00:00.000Z', cursor: [] }))
      .toThrow(expect.objectContaining({ code: 'SENSOR_QUERY_PAGE_INVALID' }));
    expect(() => listCanonicalEvents(db, { terrariumId: 'terra-1', validateTerrarium: () => true, from: '2026-01-01T00:00:00.000Z', to: '2026-01-02T00:00:00.000Z', cursor: { observedAtUtc: 'invalid', rowid: 1 } }))
      .toThrow(expect.objectContaining({ code: 'SENSOR_QUERY_PAGE_INVALID' }));
    expect(() => listCanonicalEvents(db, { terrariumId: 'terra-1', validateTerrarium: () => true, from: '2026-01-01T00:00:00.000Z', to: '2026-01-02T00:00:00.000Z', cursor: { observedAtUtc: '2026-01-01T00:00:00.000Z', rowid: -1 } }))
      .toThrow(expect.objectContaining({ code: 'SENSOR_QUERY_PAGE_INVALID' }));

    db.close();
  });

  test('listCanonicalEvents queries events ordered by time and rowid with gap markers', () => {
    const dbPath = setupReadyV10Db();
    const db = new Database(dbPath);

    const insertEvent = db.prepare(`
      INSERT INTO sensor_events (
        producer_id, generation_id, sequence, payload_hash, event_type,
        terrarium_id, label, config_revision_id, calibration_revision_id,
        observed_at_utc, original_timestamp, source_timezone, received_at_utc,
        raw_value, raw_unit, calibrated_value, calibrated_unit, heater_state, heater_reason
      ) VALUES (
        'producer-1', 'gen-1', ?, '0000000000000000000000000000000000000000000000000000000000000000',
        ?, 'terra-1', 'temp', 'cfg-1', 'cal-1',
        ?, ?, 'Etc/UTC', ?,
        ?, 'C', ?, 'C', null, null
      )
    `);

    insertEvent.run(1, 'reading', '2026-06-01T10:00:00.000Z', '2026-06-01T10:00:00.000Z', '2026-06-01T10:00:00.000Z', 22.0, 22.0);
    insertEvent.run(2, 'gap_marker', '2026-06-01T10:05:00.000Z', '2026-06-01T10:05:00.000Z', '2026-06-01T10:05:00.000Z', null, null);
    db.prepare("INSERT INTO sensor_gap_markers VALUES ('producer-1', 'gen-1', 2, 5, 'network_timeout')").run();

    const result = listCanonicalEvents(db, {
      terrariumId: 'terra-1',
      validateTerrarium: () => true,
      from: '2026-06-01T00:00:00.000Z',
      to: '2026-06-02T00:00:00.000Z',
      limit: 10
    });

    expect(result.rows).toHaveLength(2);
    expect(result.rows[0].event_type).toBe('reading');
    expect(result.rows[1].event_type).toBe('gap_marker');
    expect(result.rows[1].gap_range_end).toBe(5);
    expect(result.rows[1].gap_reason).toBe('network_timeout');
    expect(result.nextCursor).toBeNull();

    db.close();
  });

  test('bounded label merge matches SQLite binary order and retains labels absent from producer metadata', () => {
    const db = new Database(setupReadyV10Db());
    try {
      const insert = db.prepare(`INSERT INTO sensor_events (
        producer_id,generation_id,sequence,payload_hash,event_type,terrarium_id,label,
        config_revision_id,calibration_revision_id,observed_at_utc,original_timestamp,
        source_timezone,received_at_utc,raw_value,raw_unit,calibrated_value,calibrated_unit,heater_state,heater_reason
      ) VALUES (?, 'gen-1', ?, ?, 'reading', 'terra-1', ?, 'cfg-1', 'cal-1', ?, ?, 'Etc/UTC', ?, 22, 'C', 22, 'C', NULL, NULL)`);
      const rows = [
        ['history-1', 'temp-1', '2026-01-01T00:00:00.001Z'],
        ['history-0', 'temp-0', '2026-01-01T00:00:00.000Z'],
        ['history-1', 'temp-1', '2026-01-01T00:00:00.000Z'],
        ['history-0', 'retained-label-without-producer', '2026-01-01T00:00:00.000Z'],
        ['history-0', 'temp-0', '2026-01-01T00:00:00.002Z']
      ];
      rows.forEach(([producer, label, timestamp], index) => {
        insert.run(producer, index + 10, 'c'.repeat(64), label, timestamp, timestamp, timestamp);
      });
      const reference = db.prepare('SELECT event_rowid AS rowid,observed_at_utc,label FROM sensor_canonical_events WHERE terrarium_id=? AND observed_at_utc>=? AND observed_at_utc<? ORDER BY observed_at_utc,event_rowid')
        .all('terra-1', '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z');
      const request = { terrariumId: 'terra-1', validateTerrarium: () => true,
        from: '2026-01-01T00:00:00.000Z', to: '2026-01-02T00:00:00.000Z', limit: 2 };
      const first = listCanonicalEvents(db, request);
      const second = listCanonicalEvents(db, { ...request, cursor: first.nextCursor });
      const third = listCanonicalEvents(db, { ...request, cursor: second.nextCursor });
      const actual = [...first.rows, ...second.rows, ...third.rows]
        .map(({ rowid, observed_at_utc, label }) => ({ rowid, observed_at_utc, label }));
      expect(actual).toEqual(reference);
      expect(actual).toHaveLength(5);
      expect(actual.map(row => row.label)).toContain('retained-label-without-producer');
      expect(db.prepare('SELECT COUNT(*) AS count FROM sensor_producers WHERE label=?').get('retained-label-without-producer').count).toBe(0);
      expect(third.nextCursor).toBeNull();
    } finally { db.close(); }
  });
});
