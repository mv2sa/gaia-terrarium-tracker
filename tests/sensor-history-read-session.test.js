'use strict';

const fs = require('fs');
const Database = require('better-sqlite3');
const { createSensorHistoryReadSession } = require('../lib/sensor-history-read-session');
const { openSensorAuthorityStoreSnapshotReadOnlyV10 } = require('../lib/sensor-authority-store-v10');
const { createSensorsService } = require('../lib/services/sensors');
const { createV10Fixture, createSeparateBackupDir } = require('./helpers/sensor-authority-v10-fixture');
const { seedReleasedHistoryReadiness } = require('./helpers/sensor-history-readiness');
const { deterministicSeriesId } = require('../lib/sensor-logical-series-canonical');

describe('Sensor history read session', () => {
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

  describe('createSensorHistoryReadSession constructor & query_only safety', () => {
    test('rejects missing or invalid database handle', () => {
      expect(() => createSensorHistoryReadSession()).toThrow(/Sensor authority database unavailable/);
      expect(() => createSensorHistoryReadSession({ database: {} })).toThrow(/Sensor authority database unavailable/);
      expect(() => createSensorHistoryReadSession({ database: { prepare: () => {} } })).toThrow(/Sensor authority database handle is invalid/);
    });

    test('rejects writable database (query_only=0) and proves no pragma mutated on live handle', () => {
      const dbPath = setupReadyV10Db();
      const liveDb = new Database(dbPath);
      expect(liveDb.pragma('query_only', { simple: true })).toBe(0);

      expect(() => createSensorHistoryReadSession({ database: liveDb, terrariumIds: ['terra-1'] }))
        .toThrow(/Snapshot database is not query_only/);

      // Proves pragma was not mutated into query_only=1 on the live handle
      expect(liveDb.pragma('query_only', { simple: true })).toBe(0);
      liveDb.close();
    });

    test('rejects non-V10 user_version and invalid schema fingerprint', () => {
      const mockDb1 = {
        prepare: jest.fn(),
        pragma: jest.fn((prg, opts) => {
          if (prg === 'query_only' && opts?.simple) return 1;
          if (prg === 'user_version' && opts?.simple) return 9;
          return null;
        })
      };
      expect(() => createSensorHistoryReadSession({ database: mockDb1 }))
        .toThrow(/Sensor authority schema is not V10/);

      const dbPath = setupReadyV10Db();
      const db = new Database(dbPath);
      db.exec('CREATE TABLE extra_tampered_table (id INT)');
      db.pragma('query_only=ON');
      expect(() => createSensorHistoryReadSession({ database: db }))
        .toThrow(/Sensor authority V10 fingerprint is invalid/);
      db.close();
    });

    test('supports iterable terrariumIds, default validateTerrarium, and manages database ownership', () => {
      const dbPath = setupReadyV10Db();
      const db = new Database(dbPath);
      db.pragma('query_only=ON');

      const session = createSensorHistoryReadSession({
        database: db,
        terrariumIds: new Set(['terra-1']),
        ownsDatabase: false
      });

      const res = session.listEvents({
        terrariumId: 'terra-1',
        from: '2026-01-01T00:00:00.000Z',
        to: '2026-01-02T00:00:00.000Z'
      });
      expect(res.rows).toEqual([]);

      session.close();
      expect(() => db.prepare('SELECT 1')).not.toThrow();

      // Fallback for non-iterable terrariumIds
      const session2 = createSensorHistoryReadSession({ database: db, terrariumIds: null, ownsDatabase: false });
      expect(() => session2.listEvents({ terrariumId: 'terra-1', from: '2026-01-01T00:00:00.000Z', to: '2026-01-02T00:00:00.000Z' }))
        .toThrow(expect.objectContaining({ code: 'SENSOR_TERRARIUM_UNKNOWN' }));

      // Failure propagation in close when db.close throws (with FD leak defense)
      const realClose = db.close.bind(db);
      try {
        db.close = () => { throw new Error('simulated close failure'); };
        const session3 = createSensorHistoryReadSession({ database: db, terrariumIds: ['terra-1'], ownsDatabase: true });
        expect(() => session3.close()).toThrow('simulated close failure');
      } finally {
        db.close = realClose;
        try { db.close(); } catch (_) {}
      }
    });
  });

  describe('Real temporary V10 snapshot with production reader & descriptor resolver', () => {
    test('snapshot excludes new live insert, allows live WAL checkpoint, and preserves source rows', async () => {
      const dbPath = setupReadyV10Db();
      const liveDb = new Database(dbPath);
      liveDb.pragma('journal_mode=WAL');

      const insertEvent = liveDb.prepare(`
        INSERT INTO sensor_events (
          producer_id, generation_id, sequence, payload_hash, event_type,
          terrarium_id, label, config_revision_id, calibration_revision_id,
          observed_at_utc, original_timestamp, source_timezone, received_at_utc,
          raw_value, raw_unit, calibrated_value, calibrated_unit, heater_state, heater_reason
        ) VALUES (
          'producer-1', 'gen-1', ?, '0000000000000000000000000000000000000000000000000000000000000000',
          'reading', 'terra-1', 'temp', 'cfg-1', 'cal-1',
          ?, ?, 'Etc/UTC', ?,
          22.0, 'C', 22.0, 'C', null, null
        )
      `);

      for (let i = 1; i <= 10; i++) {
        const ts = new Date(1770000000000 + i * 1000).toISOString();
        insertEvent.run(i, ts, ts, ts);
      }

      const snapParent = createSeparateBackupDir();
      tempDirs.push(snapParent);
      const snapshot = await openSensorAuthorityStoreSnapshotReadOnlyV10({
        dbPath,
        Database,
        fs,
        snapshotParent: snapParent
      });

      const session = createSensorHistoryReadSession({
        database: snapshot,
        terrariumIds: ['terra-1'],
        validateTerrarium: id => id === 'terra-1',
        ownsDatabase: true
      });

      // Insert new row into live DB after snapshot was opened
      const liveRowCountBefore = liveDb.prepare('SELECT COUNT(*) AS count FROM sensor_events').get().count;
      expect(liveRowCountBefore).toBe(10);

      const newTs = new Date(1770000000000 + 11 * 1000).toISOString();
      insertEvent.run(11, newTs, newTs, newTs);

      // Live WAL checkpoint: assert busy === 0 (not blocked by read session)
      const checkpointResult = liveDb.pragma('wal_checkpoint(TRUNCATE)');
      expect(checkpointResult[0].busy).toBe(0);

      const liveRowCountAfter = liveDb.prepare('SELECT COUNT(*) AS count FROM sensor_events').get().count;
      expect(liveRowCountAfter).toBe(11);

      // Snapshot excludes the new live insert
      const page = session.listEvents({
        terrariumId: 'terra-1',
        from: '2026-01-01T00:00:00.000Z',
        to: '2027-01-01T00:00:00.000Z',
        limit: 100
      });

      expect(page.rows.length).toBe(10);
      expect(page.rows.some(r => r.sequence === 11)).toBe(false);

      session.close();
      // Source DB row count matches authorized inserts only
      expect(liveDb.prepare('SELECT COUNT(*) AS count FROM sensor_events').get().count).toBe(11);
      liveDb.close();
    }, 30000);

    test('enforces unknown scope, read-after-close, and idempotent termination', async () => {
      const dbPath = setupReadyV10Db();
      const snapParent = createSeparateBackupDir();
      tempDirs.push(snapParent);
      const snapshot = await openSensorAuthorityStoreSnapshotReadOnlyV10({ dbPath, Database, fs, snapshotParent: snapParent });

      const session = createSensorHistoryReadSession({
        database: snapshot,
        terrariumIds: ['terra-1', 'ambient'],
        validateTerrarium: id => id === 'terra-1' || id === 'ambient',
        ownsDatabase: true
      });

      expect(() => session.listEvents({
        terrariumId: 'unregistered-terra',
        from: '2026-01-01T00:00:00.000Z',
        to: '2026-01-02T00:00:00.000Z'
      })).toThrow(expect.objectContaining({ code: 'SENSOR_TERRARIUM_UNKNOWN' }));

      const refResult = session.listEvents({ terrariumId: 'ambient', from: '2026-01-01T00:00:00.000Z', to: '2026-01-02T00:00:00.000Z' });
      expect(refResult).toEqual({ rows: [], nextCursor: null });

      session.close();
      expect(() => session.close()).not.toThrow();
      expect(() => session.listEvents({ terrariumId: 'terra-1', from: '2026-01-01T00:00:00.000Z', to: '2026-01-02T00:00:00.000Z' }))
        .toThrow(expect.objectContaining({ code: 'SENSOR_HISTORY_SESSION_CLOSED' }));
    }, 30000);

    test('assertEpochUnchanged runs before page and close, and cleans database on throw', async () => {
      const dbPath = setupReadyV10Db();
      const snapParent = createSeparateBackupDir();
      tempDirs.push(snapParent);
      const snapshot = await openSensorAuthorityStoreSnapshotReadOnlyV10({ dbPath, Database, fs, snapshotParent: snapParent });

      let epochThrows = false;
      const assertEpochUnchanged = jest.fn(() => {
        if (epochThrows) throw new Error('epoch changed!');
      });

      const session = createSensorHistoryReadSession({
        database: snapshot,
        terrariumIds: ['terra-1'],
        validateTerrarium: () => true,
        assertEpochUnchanged,
        ownsDatabase: true
      });

      session.listEvents({ terrariumId: 'terra-1', from: '2026-01-01T00:00:00.000Z', to: '2026-01-02T00:00:00.000Z' });
      expect(assertEpochUnchanged).toHaveBeenCalledTimes(1);

      epochThrows = true;
      expect(() => session.close()).toThrow('epoch changed!');
      expect(() => snapshot.prepare('SELECT 1')).toThrow();
    }, 30000);

    test('>= 50 pages single resolver DB open per session with zero per-page integrity pragmas', async () => {
      const dbPath = setupReadyV10Db();
      const liveDb = new Database(dbPath);

      const insertEvent = liveDb.prepare(`
        INSERT INTO sensor_events (
          producer_id, generation_id, sequence, payload_hash, event_type,
          terrarium_id, label, config_revision_id, calibration_revision_id,
          observed_at_utc, original_timestamp, source_timezone, received_at_utc,
          raw_value, raw_unit, calibrated_value, calibrated_unit, heater_state, heater_reason
        ) VALUES (
          'producer-1', 'gen-1', ?, '0000000000000000000000000000000000000000000000000000000000000000',
          'reading', 'terra-1', 'temp', 'cfg-1', 'cal-1',
          ?, ?, 'Etc/UTC', ?,
          21.0, 'C', 21.0, 'C', null, null
        )
      `);

      liveDb.transaction(() => {
        for (let i = 1; i <= 550; i++) {
          const ts = new Date(1770000000000 + i * 1000).toISOString();
          insertEvent.run(i, ts, ts, ts);
        }
      })();
      liveDb.close();

      const snapParent = createSeparateBackupDir();
      tempDirs.push(snapParent);
      const snapshot = await openSensorAuthorityStoreSnapshotReadOnlyV10({ dbPath, Database, fs, snapshotParent: snapParent });
      const pragmaSpy = jest.spyOn(snapshot, 'pragma');

      const session = createSensorHistoryReadSession({
        database: snapshot,
        terrariumIds: ['terra-1'],
        validateTerrarium: id => id === 'terra-1',
        ownsDatabase: true
      });

      let cursor = null;
      let pageCount = 0;
      let rowCount = 0;
      do {
        const page = session.listEvents({
          terrariumId: 'terra-1',
          from: '2026-01-01T00:00:00.000Z',
          to: '2027-01-01T00:00:00.000Z',
          limit: 10,
          cursor
        });
        pageCount++;
        rowCount += page.rows.length;
        cursor = page.nextCursor;
      } while (cursor && pageCount < 60);

      expect(pageCount).toBe(55);
      expect(rowCount).toBe(550);

      const pragmaCalls = pragmaSpy.mock.calls.map(c => c[0]);
      expect(pragmaCalls.filter(p => typeof p === 'string' && p.includes('quick_check'))).toHaveLength(0);
      expect(pragmaCalls.filter(p => typeof p === 'string' && p.includes('foreign_key_check'))).toHaveLength(0);

      session.close();
    }, 30000);

    test('same-timestamp boundary group crossing limit 3, heater suppression, gap, and exclusion parity', async () => {
      const dbPath = setupReadyV10Db();
      const liveDb = new Database(dbPath);

      const sameTs = '2026-06-01T12:00:00.000Z';
      const insertEvent = liveDb.prepare(`
        INSERT INTO sensor_events (
          producer_id, generation_id, sequence, payload_hash, event_type,
          terrarium_id, label, config_revision_id, calibration_revision_id,
          observed_at_utc, original_timestamp, source_timezone, received_at_utc,
          raw_value, raw_unit, calibrated_value, calibrated_unit, heater_state, heater_reason
        ) VALUES (
          'producer-1', 'gen-1', ?, '0000000000000000000000000000000000000000000000000000000000000000',
          ?, 'terra-1', 'temp', 'cfg-1', 'cal-1',
          ?, ?, 'Etc/UTC', ?,
          ?, 'C', ?, 'C', ?, null
        )
      `);

      // Four events at the exact same timestamp to cross limit 3
      insertEvent.run(1, 'reading', sameTs, sameTs, sameTs, 20.0, 20.0, null);
      insertEvent.run(2, 'reading', sameTs, sameTs, sameTs, 20.0, 20.0, null);
      insertEvent.run(3, 'reading', sameTs, sameTs, sameTs, 20.0, 20.0, null);
      insertEvent.run(4, 'reading', sameTs, sameTs, sameTs, 20.0, 20.0, null);

      // Event at next timestamp with heater marker suppressing ambient readings
      const heaterTs = '2026-06-01T12:05:00.000Z';
      insertEvent.run(5, 'reading', heaterTs, heaterTs, heaterTs, 25.0, 25.0, null);
      insertEvent.run(6, 'heater_marker', heaterTs, heaterTs, heaterTs, null, null, 'on');

      // Premap exclusion: sequence 50 in sensor_events AND in sensor_migration_premap_exclusions
      const op = liveDb.prepare('SELECT operation_id FROM sensor_migration_checkpoints LIMIT 1').get().operation_id;
      insertEvent.run(50, 'reading', '2026-06-01T12:10:00.000Z', '2026-06-01T12:10:00.000Z', '2026-06-01T12:10:00.000Z', 30.0, 30.0, null);
      liveDb.prepare(`
        INSERT INTO sensor_migration_premap_exclusions VALUES (
          'producer-1', 'gen-1', 50, '0000000000000000000000000000000000000000000000000000000000000000',
          'reading', ?, 'premap-retired', '0000000000000000000000000000000000000000000000000000000000000000', 100
        )
      `).run(op);

      liveDb.close();

      const snapParent = createSeparateBackupDir();
      tempDirs.push(snapParent);
      const snapshot = await openSensorAuthorityStoreSnapshotReadOnlyV10({ dbPath, Database, fs, snapshotParent: snapParent });

      const session = createSensorHistoryReadSession({
        database: snapshot,
        terrariumIds: ['terra-1'],
        validateTerrarium: id => id === 'terra-1',
        ownsDatabase: true
      });

      const service = createSensorsService({
        selectedSource: 'server',
        canonicalPageReader: session.listEvents,
        logicalSeriesResolver: session.logicalSeriesResolver
      });

      // fetchCanonicalHistory with limit 3: trailing group at sameTs spans across page limit 3
      const page1 = await service.fetchCanonicalHistory('terra-1', '2026-06-01T00:00:00.000Z', '2026-06-02T00:00:00.000Z', {
        format: 'v2',
        limit: 3
      });

      // Page boundary lookahead completed the same-timestamp group: 4 raw events joined into 1 row
      expect(page1.rows).toHaveLength(1);
      expect(page1.rows[0].timestamp).toBe(sameTs);
      expect(page1.next_cursor).toBeTruthy();

      // Read remaining events
      const page2 = await service.fetchCanonicalHistory('terra-1', '2026-06-01T00:00:00.000Z', '2026-06-02T00:00:00.000Z', {
        format: 'v2',
        limit: 10,
        cursor: page1.next_cursor
      });

      // Heater marker suppressed ambient reading at heaterTs
      expect(page2.rows).toHaveLength(1);
      expect(page2.rows[0].timestamp).toBe(heaterTs);
      expect(page2.rows[0].heater_active).toBe(true);
      expect(page2.rows[0].readings).toEqual({});

      // Premap exclusion (sequence 50) is excluded from canonical rows
      const allEvents = session.listEvents({ terrariumId: 'terra-1', from: '2026-06-01T00:00:00.000Z', to: '2026-06-02T00:00:00.000Z', limit: 100 });
      expect(allEvents.rows.some(r => r.sequence === 50)).toBe(false);

      session.close();
    }, 30000);
  });
});
