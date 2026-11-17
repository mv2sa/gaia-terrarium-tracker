'use strict';

const fs = require('fs');
const Database = require('better-sqlite3');
const { createSensorHistoryReadSession } = require('../lib/sensor-history-read-session');
const { openSensorAuthorityStoreSnapshotReadOnlyV10 } = require('../lib/sensor-authority-store-v10');
const { listCanonicalEvents } = require('../lib/sensor-authority-history-reader');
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

  function addAlignedHistory(dbPath, {
    groups = 313, eventsPerGroup = 8, terrariumId = 'terra-1', producerPrefix = 'history-'
  } = {}) {
    const db = new Database(dbPath);
    const insert = db.prepare(`
      INSERT INTO sensor_events (
        producer_id,generation_id,sequence,payload_hash,event_type,terrarium_id,label,
        config_revision_id,calibration_revision_id,observed_at_utc,original_timestamp,
        source_timezone,received_at_utc,raw_value,raw_unit,calibrated_value,calibrated_unit,
        heater_state,heater_reason
      ) VALUES (?,?,?,?,'reading',?,?, 'cfg-1','cal-1',?,?, 'Etc/UTC',?, ?, 'C', ?, 'C',null,null)
    `);
    const transaction = db.transaction(() => {
      for (let group = 0; group < groups; group += 1) {
        const timestamp = new Date(Date.parse('2026-06-01T00:00:00.000Z') + group * 60000).toISOString();
        for (let probe = 0; probe < eventsPerGroup; probe += 1) {
          const rowIdentity = `${terrariumId}-${group}-${probe}`;
          const hash = require('node:crypto').createHash('sha256').update(rowIdentity).digest('hex');
          const value = 20 + probe + group / 1000;
          insert.run(`${producerPrefix}${probe}`, 'gen-1', group + 1, hash,
            terrariumId, `temp-${probe}`, timestamp, timestamp, timestamp, value, value);
        }
      }
    });
    transaction();
    db.close();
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
    test('aligned 2504-event service history reuses only exact pages with complete public parity', async () => {
      const dbPath = setupReadyV10Db();
      addAlignedHistory(dbPath);
      const snapParent = createSeparateBackupDir();
      tempDirs.push(snapParent);
      const snapshot = await openSensorAuthorityStoreSnapshotReadOnlyV10({ dbPath, Database, fs, snapshotParent: snapParent });
      const prepare = snapshot.prepare.bind(snapshot);
      let cachedPhysicalReads = 0;
      snapshot.prepare = sql => {
        if (typeof sql === 'string' && sql.includes('SELECT DISTINCT label FROM sensor_events')) cachedPhysicalReads += 1;
        return prepare(sql);
      };
      const validateTerrarium = id => id === 'terra-1';
      let baselinePhysicalReads = 0;
      const baselineService = createSensorsService({
        selectedSource: 'server',
        canonicalPageReader: request => {
          baselinePhysicalReads += 1;
          return listCanonicalEvents(snapshot, { ...request, validateTerrarium });
        },
        logicalSeriesResolver: createSensorHistoryReadSession({
          database: snapshot, terrariumIds: ['terra-1'], validateTerrarium,
          ownsDatabase: false
        }).logicalSeriesResolver
      });
      const baselineEvents = [];
      const baselineProgress = [];
      const baseline = await baselineService.fetchAllCanonicalHistory('terra-1',
        '2026-06-01T00:00:00.000Z', '2026-06-02T00:00:00.000Z', {
          format: 'v2',
          envelope: {
            trackRows: count => baselineEvents.push(['rows', count]),
            trackBytes: count => baselineEvents.push(['bytes', count])
          },
          onProgress: value => baselineProgress.push(value)
        });
      expect(baselinePhysicalReads).toBe(5);
      const baselineReadCount = cachedPhysicalReads;
      cachedPhysicalReads = 0;

      const session = createSensorHistoryReadSession({
        database: snapshot, terrariumIds: ['terra-1'], validateTerrarium,
        ownsDatabase: false
      });
      const optimizedRequests = [];
      const optimizedService = createSensorsService({
        selectedSource: 'server', canonicalPageReader: request => {
          optimizedRequests.push(request.cursor);
          return session.listEvents(request);
        },
        logicalSeriesResolver: session.logicalSeriesResolver
      });
      const optimizedEvents = [];
      const optimizedProgress = [];
      const optimized = await optimizedService.fetchAllCanonicalHistory('terra-1',
        '2026-06-01T00:00:00.000Z', '2026-06-02T00:00:00.000Z', {
          format: 'v2',
          envelope: {
            trackRows: count => optimizedEvents.push(['rows', count]),
            trackBytes: count => optimizedEvents.push(['bytes', count])
          },
          onProgress: value => optimizedProgress.push(value)
        });
      expect(cachedPhysicalReads).toBe(3);
      expect(optimizedRequests).toEqual([
        null,
        { observedAtUtc: '2026-06-01T02:04:00.000Z', rowid: 1000 },
        { observedAtUtc: '2026-06-01T02:04:00.000Z', rowid: 1000 },
        { observedAtUtc: '2026-06-01T04:09:00.000Z', rowid: 2000 },
        { observedAtUtc: '2026-06-01T04:09:00.000Z', rowid: 2000 }
      ]);
      expect(baselineReadCount).toBe(5);
      expect(optimized.rows).toHaveLength(313);
      expect(optimized).toEqual(baseline);
      expect(optimizedEvents).toEqual(baselineEvents);
      expect(optimizedProgress).toEqual(baselineProgress);
      session.close();
    }, 30000);

    test('partial timestamp group spanning a page boundary preserves cursors and service progress', async () => {
      const dbPath = setupReadyV10Db();
      addAlignedHistory(dbPath, { groups: 144, eventsPerGroup: 7 });
      const snapParent = createSeparateBackupDir();
      tempDirs.push(snapParent);
      const snapshot = await openSensorAuthorityStoreSnapshotReadOnlyV10({ dbPath, Database, fs, snapshotParent: snapParent });
      const prepare = snapshot.prepare.bind(snapshot);
      let physicalReads = 0;
      snapshot.prepare = sql => {
        if (typeof sql === 'string' && sql.includes('SELECT DISTINCT label FROM sensor_events')) physicalReads += 1;
        return prepare(sql);
      };
      const validateTerrarium = id => id === 'terra-1';
      const resolverSession = createSensorHistoryReadSession({
        database: snapshot, terrariumIds: ['terra-1'], validateTerrarium, ownsDatabase: false
      });
      const baselineService = createSensorsService({
        selectedSource: 'server',
        canonicalPageReader: request => listCanonicalEvents(snapshot, { ...request, validateTerrarium }),
        logicalSeriesResolver: resolverSession.logicalSeriesResolver
      });
      const baselinePage = await baselineService.fetchCanonicalHistory('terra-1',
        '2026-06-01T00:00:00.000Z', '2026-06-02T00:00:00.000Z', { format: 'v2' });
      const baselinePageReads = physicalReads;
      physicalReads = 0;
      const session = createSensorHistoryReadSession({
        database: snapshot, terrariumIds: ['terra-1'], validateTerrarium, ownsDatabase: false
      });
      const optimizedService = createSensorsService({
        selectedSource: 'server', canonicalPageReader: session.listEvents,
        logicalSeriesResolver: session.logicalSeriesResolver
      });
      const optimizedPage = await optimizedService.fetchCanonicalHistory('terra-1',
        '2026-06-01T00:00:00.000Z', '2026-06-02T00:00:00.000Z', { format: 'v2' });
      expect(baselinePage.rows).toHaveLength(143);
      expect(optimizedPage).toEqual(baselinePage);
      expect(optimizedPage.next_cursor).toBeTruthy();
      expect(physicalReads).toBe(2);
      expect(baselinePageReads).toBe(2);

      const baselineEnvelope = [];
      const baselineProgress = [];
      const baselineAll = await baselineService.fetchAllCanonicalHistory('terra-1',
        '2026-06-01T00:00:00.000Z', '2026-06-02T00:00:00.000Z', {
          format: 'v2',
          envelope: {
            trackRows: count => baselineEnvelope.push(['rows', count]),
            trackBytes: count => baselineEnvelope.push(['bytes', count])
          },
          onProgress: value => baselineProgress.push(value)
        });
      physicalReads = 0;
      const optimizedEnvelope = [];
      const optimizedProgress = [];
      const optimizedAll = await optimizedService.fetchAllCanonicalHistory('terra-1',
        '2026-06-01T00:00:00.000Z', '2026-06-02T00:00:00.000Z', {
          format: 'v2',
          envelope: {
            trackRows: count => optimizedEnvelope.push(['rows', count]),
            trackBytes: count => optimizedEnvelope.push(['bytes', count])
          },
          onProgress: value => optimizedProgress.push(value)
        });
      expect(optimizedAll).toEqual(baselineAll);
      expect(optimizedEnvelope).toEqual(baselineEnvelope);
      expect(optimizedProgress).toEqual(baselineProgress);
      session.close();
      resolverSession.close();
    }, 30000);

    test('two-entry page retention evicts the oldest of three allowed terrariums', async () => {
      const dbPath = setupReadyV10Db();
      addAlignedHistory(dbPath, { groups: 1 });
      const snapParent = createSeparateBackupDir();
      tempDirs.push(snapParent);
      const snapshot = await openSensorAuthorityStoreSnapshotReadOnlyV10({ dbPath, Database, fs, snapshotParent: snapParent });
      const prepare = snapshot.prepare.bind(snapshot);
      let physicalReads = 0;
      snapshot.prepare = sql => {
        if (typeof sql === 'string' && sql.includes('SELECT 1 FROM sensor_producers WHERE terrarium_id=?')) physicalReads += 1;
        return prepare(sql);
      };
      const allowed = new Set(['terra-1', 'ambient', 'other']);
      const session = createSensorHistoryReadSession({
        database: snapshot, terrariumIds: allowed, validateTerrarium: id => allowed.has(id), ownsDatabase: false
      });
      const requests = ['terra-1', 'ambient', 'other', 'terra-1'].map(terrariumId => ({
        terrariumId, from: '2026-06-01T00:00:00.000Z', to: '2026-06-02T00:00:00.000Z'
      }));
      const actual = requests.map(request => session.listEvents(request));
      expect(actual[0].rows).toHaveLength(8);
      expect(physicalReads).toBe(4);
      const expected = requests.map(request => listCanonicalEvents(snapshot, {
        ...request, validateTerrarium: id => allowed.has(id)
      }));
      expect(actual).toEqual(expected);
      session.close();
      snapshot.close();
    }, 30000);

    test.each(['same-connection', 'external-connection'])('held page detects callback writes through %s before returning data', async mode => {
      const dbPath = setupReadyV10Db();
      addAlignedHistory(dbPath, { groups: 1 });
      const snapParent = createSeparateBackupDir();
      tempDirs.push(snapParent);
      const snapshot = await openSensorAuthorityStoreSnapshotReadOnlyV10({ dbPath, Database, fs, snapshotParent: snapParent });
      const writer = mode === 'external-connection' ? new Database(snapshot.name) : snapshot;
      const prepare = snapshot.prepare.bind(snapshot);
      let physicalReads = 0;
      snapshot.prepare = sql => {
        if (typeof sql === 'string' && sql.includes('SELECT DISTINCT label FROM sensor_events')) physicalReads += 1;
        return prepare(sql);
      };
      let armed = false;
      const validateTerrarium = jest.fn(() => {
        if (armed) {
          armed = false;
          if (writer === snapshot) writer.pragma('query_only=OFF');
          writer.prepare('UPDATE sensor_events SET calibrated_value=? WHERE producer_id=? AND sequence=?')
            .run(22.5, 'history-0', 1);
          if (writer === snapshot) writer.pragma('query_only=ON');
        }
        return true;
      });
      const session = createSensorHistoryReadSession({
        database: snapshot, terrariumIds: ['terra-1'], validateTerrarium, ownsDatabase: false
      });
      const query = { terrariumId: 'terra-1', from: '2026-06-01T00:00:00.000Z',
        to: '2026-06-02T00:00:00.000Z', limit: 2, cursor: null };
      try {
        expect(session.listEvents(query).rows[0].calibrated_value).toBe(20);
        armed = true;
        const callsBefore = validateTerrarium.mock.calls.length;
        const actual = session.listEvents(query);
        expect(validateTerrarium.mock.calls.length - callsBefore).toBe(1);
        expect(physicalReads).toBe(2);
        expect(actual.rows[0].calibrated_value).toBe(22.5);
        expect(actual).toEqual(listCanonicalEvents(snapshot, { ...query, validateTerrarium: () => true }));
      } finally {
        session.close();
        if (writer !== snapshot) writer.close();
        snapshot.close();
      }
    }, 30000);

    test('held page preserves callback error and mutable cursor ordering without duplicate validation', async () => {
      const dbPath = setupReadyV10Db();
      addAlignedHistory(dbPath, { groups: 1 });
      const snapParent = createSeparateBackupDir();
      tempDirs.push(snapParent);
      const snapshot = await openSensorAuthorityStoreSnapshotReadOnlyV10({ dbPath, Database, fs, snapshotParent: snapParent });
      const prepare = snapshot.prepare.bind(snapshot);
      let physicalReads = 0;
      snapshot.prepare = sql => {
        if (typeof sql === 'string' && sql.includes('SELECT DISTINCT label FROM sensor_events')) physicalReads += 1;
        return prepare(sql);
      };
      let callbackError = null;
      let mutateCursor = false;
      const query = { terrariumId: 'terra-1', from: '2026-06-01T00:00:00.000Z',
        to: '2026-06-02T00:00:00.000Z', limit: 2,
        cursor: { observedAtUtc: '2026-06-01T00:00:00.000Z', rowid: 0 } };
      const validateTerrarium = jest.fn(() => {
        if (callbackError) throw callbackError;
        if (mutateCursor) {
          mutateCursor = false;
          query.cursor.rowid = 2;
          query.limit = 1; // Reader arguments were already copied before validation.
        }
        return true;
      });
      const session = createSensorHistoryReadSession({
        database: snapshot, terrariumIds: ['terra-1'], validateTerrarium, ownsDatabase: false
      });
      try {
        session.listEvents(query);
        callbackError = new Error('callback refuses before SQL');
        const callsBeforeError = validateTerrarium.mock.calls.length;
        expect(() => session.listEvents(query)).toThrow(callbackError);
        expect(validateTerrarium.mock.calls.length - callsBeforeError).toBe(1);
        expect(physicalReads).toBe(1);
        callbackError = null;
        expect(() => session.listEvents({ ...query, limit: null }))
          .toThrow(expect.objectContaining({ code: 'SENSOR_QUERY_PAGE_INVALID' }));
        session.listEvents(query); // Re-establish a held page after the callback failure.
        mutateCursor = true;
        const callsBeforeMutation = validateTerrarium.mock.calls.length;
        const actual = session.listEvents(query);
        expect(validateTerrarium.mock.calls.length - callsBeforeMutation).toBe(1);
        expect(actual.rows.map(row => row.rowid)).toEqual([3, 4]);
        expect(actual).toEqual(listCanonicalEvents(snapshot, { ...query, limit: 2, validateTerrarium: () => true }));
      } finally { session.close(); snapshot.close(); }
    }, 30000);

    test('native write and schema probes suppress reuse across changes, races, and unavailable states', async () => {
      const dbPath = setupReadyV10Db();
      addAlignedHistory(dbPath, { groups: 1 });
      const snapParent = createSeparateBackupDir();
      tempDirs.push(snapParent);
      const snapshot = await openSensorAuthorityStoreSnapshotReadOnlyV10({ dbPath, Database, fs, snapshotParent: snapParent });
      const prepare = snapshot.prepare.bind(snapshot);
      let physicalReads = 0;
      snapshot.prepare = sql => {
        if (typeof sql === 'string' && sql.includes('SELECT DISTINCT label FROM sensor_events')) physicalReads += 1;
        return prepare(sql);
      };
      let allowed = true;
      let validationError = null;
      const session = createSensorHistoryReadSession({
        database: snapshot, terrariumIds: ['terra-1'],
        validateTerrarium: () => {
          if (validationError) throw validationError;
          return allowed;
        }, ownsDatabase: false
      });
      const query = {
        terrariumId: 'terra-1', from: '2026-06-01T00:00:00.000Z',
        to: '2026-06-02T00:00:00.000Z', limit: 2, cursor: null
      };
      const first = session.listEvents(query);
      expect(session.listEvents(query)).toEqual(first);
      expect(physicalReads).toBe(1);

      snapshot.pragma('query_only=OFF');
      snapshot.exec('CREATE TABLE main.page_reuse_schema_probe (value INTEGER)');
      snapshot.pragma('query_only=ON');
      expect(session.listEvents(query)).toEqual(first);
      expect(physicalReads).toBe(2);
      snapshot.pragma('query_only=OFF');
      snapshot.exec('CREATE TEMP VIEW sensor_canonical_events AS SELECT * FROM main.sensor_canonical_events');
      snapshot.pragma('query_only=ON');
      expect(session.listEvents(query)).toEqual(first);
      expect(physicalReads).toBe(3);

      snapshot.pragma('query_only=OFF');
      snapshot.exec('DROP VIEW temp.sensor_canonical_events');
      snapshot.pragma('query_only=ON');
      const nativePragma = snapshot.pragma.bind(snapshot);
      let changeDuringProbe = true;
      snapshot.pragma = (name, ...args) => {
        const result = nativePragma(name, ...args);
        if (name === 'temp.schema_version' && changeDuringProbe) {
          changeDuringProbe = false;
          nativePragma('query_only=OFF');
          snapshot.exec('CREATE TEMP TABLE page_reuse_race_probe (value INTEGER)');
          nativePragma('query_only=ON');
        }
        return result;
      };
      expect(session.listEvents(query)).toEqual(first);
      expect(physicalReads).toBe(4);
      expect(session.listEvents(query)).toEqual(first);
      expect(physicalReads).toBe(5);

      snapshot.pragma = (name, ...args) => name === 'data_version' ? 'malformed' : nativePragma(name, ...args);
      const beforeMalformedProbe = physicalReads;
      expect(session.listEvents(query)).toEqual(first);
      expect(session.listEvents(query)).toEqual(first);
      expect(physicalReads).toBe(beforeMalformedProbe + 2);
      snapshot.pragma = (name, ...args) => {
        if (name === 'data_version') throw new Error('probe unavailable');
        return nativePragma(name, ...args);
      };
      const beforeThrownProbe = physicalReads;
      expect(session.listEvents(query)).toEqual(first);
      expect(session.listEvents(query)).toEqual(first);
      expect(physicalReads).toBe(beforeThrownProbe + 2);

      const originalError = new Error('actual reader validation error');
      validationError = originalError;
      expect(() => session.listEvents({ ...query, from: '2026-06-03T00:00:00.000Z' })).toThrow(originalError);
      validationError = null;
      snapshot.pragma = nativePragma;
      session.listEvents(query);
      const beforeFailure = physicalReads;
      validationError = originalError;
      expect(() => session.listEvents({ ...query, from: '2026-06-04T00:00:00.000Z' })).toThrow(originalError);
      validationError = null;
      session.listEvents(query);
      expect(physicalReads).toBe(beforeFailure + 1);
      session.close();
      snapshot.close();
    }, 30000);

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
      expect(() => session.listEvents({
        terrariumId: 'terra-1', from: '2026-01-01T00:00:00.000Z', to: '2026-01-02T00:00:00.000Z'
      })).toThrow('epoch changed!');
      expect(assertEpochUnchanged).toHaveBeenCalledTimes(2);
      expect(() => session.close()).toThrow('epoch changed!');
      expect(() => snapshot.prepare('SELECT 1')).toThrow();
    }, 30000);

    test('reuses one detached exact page only while native database state and session authority match', async () => {
      const dbPath = setupReadyV10Db();
      const live = new Database(dbPath);
      const insert = live.prepare(`
        INSERT INTO sensor_events (
          producer_id,generation_id,sequence,payload_hash,event_type,terrarium_id,label,
          config_revision_id,calibration_revision_id,observed_at_utc,original_timestamp,
          source_timezone,received_at_utc,raw_value,raw_unit,calibrated_value,calibrated_unit,
          heater_state,heater_reason
        ) VALUES ('producer-1','gen-1',?,'${'0'.repeat(64)}','reading','terra-1','temp',
          'cfg-1','cal-1',?,?, 'Etc/UTC',?,21,'C',21,'C',null,null)
      `);
      for (let index = 1; index <= 3; index += 1) {
        const timestamp = new Date(Date.parse('2026-06-01T00:00:00.000Z') + index * 1000).toISOString();
        insert.run(index, timestamp, timestamp, timestamp);
      }
      live.close();

      const snapParent = createSeparateBackupDir();
      tempDirs.push(snapParent);
      const snapshot = await openSensorAuthorityStoreSnapshotReadOnlyV10({ dbPath, Database, fs, snapshotParent: snapParent });
      let validationCalls = 0;
      let terrariumAllowed = true;
      let validationError = null;
      const validateTerrarium = id => {
        validationCalls += 1;
        if (validationError) throw validationError;
        return terrariumAllowed && id === 'terra-1';
      };
      const session = createSensorHistoryReadSession({
        database: snapshot, terrariumIds: ['terra-1'],
        validateTerrarium, ownsDatabase: true
      });
      const prepare = snapshot.prepare.bind(snapshot);
      let canonicalReads = 0;
      snapshot.prepare = sql => {
        if (typeof sql === 'string' && sql.includes('SELECT DISTINCT label FROM sensor_events')) canonicalReads += 1;
        return prepare(sql);
      };
      const query = {
        terrariumId: 'terra-1', from: '2026-01-01T00:00:00.000Z',
        to: '2027-01-01T00:00:00.000Z', limit: 2, cursor: null
      };
      const original = session.listEvents(query);
      const expectedNextCursor = structuredClone(original.nextCursor);
      original.rows[0].calibrated_value = 999;
      original.rows.length = 0;
      original.nextCursor.rowid = 999999;
      const reused = session.listEvents(query);
      expect(reused.rows).toHaveLength(2);
      expect(reused.rows[0].calibrated_value).toBe(21);
      expect(reused.nextCursor).toEqual(expectedNextCursor);
      expect(canonicalReads).toBe(1);
      expect(validationCalls).toBe(2);

      const defaultLimitQuery = { ...query, limit: undefined, cursor: undefined };
      expect(session.listEvents(defaultLimitQuery).rows).toHaveLength(3);
      expect(session.listEvents(defaultLimitQuery).rows).toHaveLength(3);
      expect(canonicalReads).toBe(2);
      const invalidLimit = { ...query, limit: null };
      const beforeInvalidLimit = validationCalls;
      expect(() => session.listEvents(invalidLimit)).toThrow(expect.objectContaining({ code: 'SENSOR_QUERY_PAGE_INVALID' }));
      expect(validationCalls).toBe(beforeInvalidLimit + 1);
      expect(() => session.listEvents({ ...query, limit: '2' })).toThrow(expect.objectContaining({ code: 'SENSOR_QUERY_PAGE_INVALID' }));
      const reorderedCursor = { ...query, cursor: { rowid: 1, observedAtUtc: '2026-06-01T00:00:01.000Z' } };
      expect(() => session.listEvents(reorderedCursor)).toThrow(expect.objectContaining({ code: 'SENSOR_QUERY_PAGE_INVALID' }));
      const extraCursor = { ...query, cursor: { observedAtUtc: '2026-06-01T00:00:01.000Z', rowid: 1, extra: true } };
      expect(() => session.listEvents(extraCursor)).toThrow(expect.objectContaining({ code: 'SENSOR_QUERY_PAGE_INVALID' }));
      const malformedCursor = { ...query, cursor: { observedAtUtc: 'not-an-instant', rowid: 1 } };
      expect(() => session.listEvents(malformedCursor)).toThrow(expect.objectContaining({ code: 'SENSOR_QUERY_PAGE_INVALID' }));
      expect(session.listEvents({ ...query, unrelated: true }).rows).toHaveLength(2);
      let accessorCalls = 0;
      const accessorQuery = { ...query };
      Object.defineProperty(accessorQuery, 'limit', {
        enumerable: true,
        get() { accessorCalls += 1; return 2; }
      });
      expect(session.listEvents(accessorQuery).rows).toHaveLength(2);
      expect(accessorCalls).toBe(1);

      snapshot.pragma('query_only=OFF');
      snapshot.prepare('INSERT INTO sensor_events (producer_id,generation_id,sequence,payload_hash,event_type,terrarium_id,label,config_revision_id,calibration_revision_id,observed_at_utc,original_timestamp,source_timezone,received_at_utc,raw_value,raw_unit,calibrated_value,calibrated_unit,heater_state,heater_reason) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run('producer-1', 'gen-1', 4, '1'.repeat(64), 'reading', 'terra-1', 'temp', 'cfg-1', 'cal-1',
          '2026-06-01T00:00:01.500Z', '2026-06-01T00:00:01.500Z', 'Etc/UTC',
          '2026-06-01T00:00:01.500Z', 22, 'C', 22, 'C', null, null);
      snapshot.pragma('query_only=ON');
      const afterWrite = session.listEvents(query);
      expect(afterWrite.rows.map(row => row.sequence)).toEqual([1, 4]);
      expect(afterWrite).toEqual(listCanonicalEvents(snapshot, { ...query, validateTerrarium }));
      expect(session.listEvents({ ...query, cursor: { observedAtUtc: '2026-06-01T00:00:02.000Z', rowid: 2 } }).rows[0].sequence).toBe(3);
      const beforeRevocation = validationCalls;
      terrariumAllowed = false;
      expect(() => session.listEvents({ ...query, cursor: { observedAtUtc: '2026-06-01T00:00:02.000Z', rowid: 2 } }))
        .toThrow(expect.objectContaining({ code: 'SENSOR_TERRARIUM_UNKNOWN' }));
      expect(validationCalls).toBe(beforeRevocation + 1);
      terrariumAllowed = true;
      const throwKey = { ...query, limit: 1 };
      session.listEvents(throwKey);
      validationError = new Error('terrarium validation failed');
      const beforeValidationThrow = validationCalls;
      expect(() => session.listEvents(throwKey)).toThrow(validationError);
      expect(validationCalls).toBe(beforeValidationThrow + 1);
      validationError = null;

      session.close();
      expect(() => session.listEvents(query)).toThrow(expect.objectContaining({ code: 'SENSOR_HISTORY_SESSION_CLOSED' }));
    }, 30000);

    test('external commit invalidates a held page and exposes a newly inserted in-range row', async () => {
      const dbPath = setupReadyV10Db();
      const live = new Database(dbPath);
      const insert = live.prepare(`
        INSERT INTO sensor_events (
          producer_id,generation_id,sequence,payload_hash,event_type,terrarium_id,label,
          config_revision_id,calibration_revision_id,observed_at_utc,original_timestamp,
          source_timezone,received_at_utc,raw_value,raw_unit,calibrated_value,calibrated_unit,
          heater_state,heater_reason
        ) VALUES ('producer-1','gen-1',? ,?,'reading','terra-1','temp','cfg-1','cal-1',
          ?,?,'Etc/UTC',?,21,'C',21,'C',null,null)
      `);
      for (const [sequence, timestamp] of [
        [1, '2026-06-01T00:00:01.000Z'],
        [2, '2026-06-01T00:00:03.000Z']
      ]) insert.run(sequence, String(sequence).repeat(64), timestamp, timestamp, timestamp);
      live.close();

      const snapParent = createSeparateBackupDir();
      tempDirs.push(snapParent);
      const snapshot = await openSensorAuthorityStoreSnapshotReadOnlyV10({ dbPath, Database, fs, snapshotParent: snapParent });
      const session = createSensorHistoryReadSession({
        database: snapshot, terrariumIds: ['terra-1'], validateTerrarium: () => true, ownsDatabase: false
      });
      let physicalReads = 0;
      const prepare = snapshot.prepare.bind(snapshot);
      snapshot.prepare = sql => {
        if (typeof sql === 'string' && sql.includes('SELECT DISTINCT label FROM sensor_events')) physicalReads += 1;
        return prepare(sql);
      };
      const query = {
        terrariumId: 'terra-1', from: '2026-06-01T00:00:00.000Z',
        to: '2026-06-02T00:00:00.000Z', limit: 2, cursor: null
      };
      session.listEvents(query);
      session.listEvents(query);
      expect(physicalReads).toBe(1);

      const external = new Database(snapshot.name);
      external.prepare(`
        INSERT INTO sensor_events (
          producer_id,generation_id,sequence,payload_hash,event_type,terrarium_id,label,
          config_revision_id,calibration_revision_id,observed_at_utc,original_timestamp,
          source_timezone,received_at_utc,raw_value,raw_unit,calibrated_value,calibrated_unit,
          heater_state,heater_reason
        ) VALUES ('producer-1','gen-1',3,?,'reading','terra-1','temp','cfg-1','cal-1',
          ?,?,'Etc/UTC',?,22,'C',22,'C',null,null)
      `).run('3'.repeat(64), '2026-06-01T00:00:02.000Z', '2026-06-01T00:00:02.000Z',
        '2026-06-01T00:00:02.000Z');
      external.close();
      const updated = session.listEvents(query);
      expect(physicalReads).toBe(2);
      const fresh = listCanonicalEvents(snapshot, { ...query, validateTerrarium: () => true });
      expect(updated).toEqual(fresh);
      expect(updated.rows.map(row => row.sequence)).toEqual([1, 3]);
      session.close();
      snapshot.close();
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
