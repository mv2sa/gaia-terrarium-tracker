'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const { createBackupHistoryReader } = require('../lib/sensor-backup-history');
const { createSensorsService } = require('../lib/services/sensors');
const { createBackupHistoryTestFixture } = require('./helpers/sensor-backup-history-fixture');

jest.setTimeout(60000);

describe('sensor-backup-history query, presence, projection, and service integration', () => {
  let fixture;
  let tmpRoot;
  let dlaPath;
  let sampleRegistry;

  beforeAll(async () => {
    fixture = await createBackupHistoryTestFixture('sensor-backup-hist-queries-');
    tmpRoot = fixture.tmpRoot;
    dlaPath = fixture.dlaPath;
    sampleRegistry = fixture.sampleRegistry;
  });

  afterAll(() => {
    if (fixture) {
      fixture.cleanup();
    }
  });

  describe('listEvents query semantics', () => {
    let reader;

    beforeAll(() => {
      reader = createBackupHistoryReader({
        dbPath: dlaPath,
        registry: sampleRegistry,
        backupCutoff: '2026-10-01T12:00:00Z',
        Database
      });
    });

    afterAll(() => {
      reader.close();
    });

    test('rejects when called with no arguments', () => {
      expect(() => reader.listEvents()).toThrow(
        expect.objectContaining({ code: 'SENSOR_TERRARIUM_REQUIRED' })
      );
    });

    test('validates terrariumId: required and unknown without fallback', () => {
      expect(() => reader.listEvents({
        terrariumId: '',
        from: '2026-10-01T00:00:00Z',
        to: '2026-10-02T00:00:00Z'
      })).toThrow(expect.objectContaining({ code: 'SENSOR_TERRARIUM_REQUIRED' }));

      expect(() => reader.listEvents({
        terrariumId: 'unknown-terrarium',
        from: '2026-10-01T00:00:00Z',
        to: '2026-10-02T00:00:00Z'
      })).toThrow(expect.objectContaining({ code: 'SENSOR_TERRARIUM_UNKNOWN' }));
    });

    test('known registered terrarium with no producer validates range, pagination, and cursor before returning empty', () => {
      // Invalid range throws SENSOR_QUERY_RANGE_INVALID even with no producer
      expect(() => reader.listEvents({
        terrariumId: 'desert-2',
        from: '2026-10-02T00:00:00Z',
        to: '2026-10-01T00:00:00Z' // end <= start
      })).toThrow(expect.objectContaining({ code: 'SENSOR_QUERY_RANGE_INVALID' }));

      // Invalid limit throws SENSOR_QUERY_PAGE_INVALID even with no producer
      expect(() => reader.listEvents({
        terrariumId: 'desert-2',
        from: '2026-10-01T00:00:00Z',
        to: '2026-10-02T00:00:00Z',
        limit: 0
      })).toThrow(expect.objectContaining({ code: 'SENSOR_QUERY_PAGE_INVALID' }));

      // Invalid cursor throws SENSOR_QUERY_PAGE_INVALID even with no producer
      expect(() => reader.listEvents({
        terrariumId: 'desert-2',
        from: '2026-10-01T00:00:00Z',
        to: '2026-10-02T00:00:00Z',
        cursor: { observedAtUtc: 'invalid', rowid: 1 }
      })).toThrow(expect.objectContaining({ code: 'SENSOR_QUERY_PAGE_INVALID' }));

      // Valid parameters on terrarium with no producer returns empty rows
      const res = reader.listEvents({
        terrariumId: 'desert-2',
        from: '2026-10-01T00:00:00Z',
        to: '2026-10-02T00:00:00Z'
      });
      expect(res).toEqual({ rows: [], nextCursor: null });
    });

    test('validates query range: invalid from/to, inverted range, range exceeding 366 days', () => {
      expect(() => reader.listEvents({
        terrariumId: 'terra',
        from: 'invalid',
        to: '2026-10-02T00:00:00Z'
      })).toThrow(expect.objectContaining({ code: 'SENSOR_QUERY_RANGE_INVALID' }));

      expect(() => reader.listEvents({
        terrariumId: 'terra',
        from: '2026-10-02T00:00:00Z',
        to: '2026-10-01T00:00:00Z' // end <= start
      })).toThrow(expect.objectContaining({ code: 'SENSOR_QUERY_RANGE_INVALID' }));

      expect(() => reader.listEvents({
        terrariumId: 'terra',
        from: '2025-01-01T00:00:00Z',
        to: '2026-02-01T00:00:00Z' // > 366 days
      })).toThrow(expect.objectContaining({ code: 'SENSOR_QUERY_RANGE_INVALID' }));
    });

    test('validates pagination limit: non-integer, < 1, > 1000', () => {
      expect(() => reader.listEvents({
        terrariumId: 'terra',
        from: '2026-10-01T00:00:00Z',
        to: '2026-10-02T00:00:00Z',
        limit: 0
      })).toThrow(expect.objectContaining({ code: 'SENSOR_QUERY_PAGE_INVALID' }));

      expect(() => reader.listEvents({
        terrariumId: 'terra',
        from: '2026-10-01T00:00:00Z',
        to: '2026-10-02T00:00:00Z',
        limit: 1001
      })).toThrow(expect.objectContaining({ code: 'SENSOR_QUERY_PAGE_INVALID' }));

      expect(() => reader.listEvents({
        terrariumId: 'terra',
        from: '2026-10-01T00:00:00Z',
        to: '2026-10-02T00:00:00Z',
        limit: '10'
      })).toThrow(expect.objectContaining({ code: 'SENSOR_QUERY_PAGE_INVALID' }));
    });

    test('validates cursor: shape, keys, timestamp, rowid', () => {
      expect(() => reader.listEvents({
        terrariumId: 'terra',
        from: '2026-10-01T00:00:00Z',
        to: '2026-10-02T00:00:00Z',
        cursor: 'invalid'
      })).toThrow(expect.objectContaining({ code: 'SENSOR_QUERY_PAGE_INVALID' }));

      expect(() => reader.listEvents({
        terrariumId: 'terra',
        from: '2026-10-01T00:00:00Z',
        to: '2026-10-02T00:00:00Z',
        cursor: { observedAtUtc: '2026-10-01T12:00:00Z' } // missing rowid
      })).toThrow(expect.objectContaining({ code: 'SENSOR_QUERY_PAGE_INVALID' }));

      expect(() => reader.listEvents({
        terrariumId: 'terra',
        from: '2026-10-01T00:00:00Z',
        to: '2026-10-02T00:00:00Z',
        cursor: { observedAtUtc: 'invalid', rowid: 1 }
      })).toThrow(expect.objectContaining({ code: 'SENSOR_QUERY_PAGE_INVALID' }));

      expect(() => reader.listEvents({
        terrariumId: 'terra',
        from: '2026-10-01T00:00:00Z',
        to: '2026-10-02T00:00:00Z',
        cursor: { observedAtUtc: '2026-10-01T12:00:00Z', rowid: -5 }
      })).toThrow(expect.objectContaining({ code: 'SENSOR_QUERY_PAGE_INVALID' }));
    });

    test('executes query and verifies preserved rowid, gap join, premap exclusion, and pagination', () => {
      // Sequence 1 reading was excluded by premap exclusion in materialization!
      // Sequence 2 (gap marker) and Sequence 5 (heater marker) remain canonical.
      const resPage1 = reader.listEvents({
        terrariumId: 'terra',
        from: '2026-10-01T00:00:00Z',
        to: '2026-10-02T00:00:00Z',
        limit: 1
      });

      expect(resPage1.rows.length).toBe(1);
      const row1 = resPage1.rows[0];
      expect(row1.sequence).toBe(2);
      expect(row1.event_type).toBe('gap_marker');
      expect(row1.gap_range_end).toBe(4);
      expect(row1.gap_reason).toBe('outbox_quota');
      expect(row1.rowid).toBe(2);
      expect(resPage1.nextCursor).toEqual({
        observedAtUtc: row1.observed_at_utc,
        rowid: row1.rowid
      });

      // Page 2 using cursor
      const resPage2 = reader.listEvents({
        terrariumId: 'terra',
        from: '2026-10-01T00:00:00Z',
        to: '2026-10-02T00:00:00Z',
        limit: 1,
        cursor: resPage1.nextCursor
      });

      expect(resPage2.rows.length).toBe(1);
      const row2 = resPage2.rows[0];
      expect(row2.sequence).toBe(5);
      expect(row2.event_type).toBe('heater_marker');
      expect(row2.heater_state).toBe('active');
      expect(resPage2.nextCursor).toBeNull();
    });

    test('safe integer rowid conversion: handles BigInt within safe range and rejects overflow or invalid rowids', () => {
      // 1. Safe BigInt: query on real DLA converts to safe number rowid
      const res = reader.listEvents({
        terrariumId: 'terra',
        from: '2026-10-01T00:00:00Z',
        to: '2026-10-02T00:00:00Z'
      });
      expect(typeof res.rows[0].rowid).toBe('number');
      expect(res.rows[0].rowid).toBe(2);

      // 2. Negative rowid rejected
      const negDlaPath = path.join(tmpRoot, 'neg-rowid.sqlite');
      fs.copyFileSync(dlaPath, negDlaPath);
      const negDb = new Database(negDlaPath);
      negDb.prepare(`
        INSERT INTO sensor_events (
          event_rowid, producer_id, generation_id, sequence, payload_hash, event_type,
          terrarium_id, label, config_revision_id, calibration_revision_id,
          observed_at_utc, original_timestamp, source_timezone, received_at_utc,
          raw_value, raw_unit, calibrated_value, calibrated_unit, heater_state, heater_reason
        ) VALUES (
          -1, 'producer-a', 'generation-a', 20, '${'d'.repeat(64)}', 'reading',
          'terra', 'temp', 'config-a', 'calibration-a',
          '2026-10-01T12:06:00.000Z', '2026-10-01T12:06:00.000Z', 'UTC', '2026-10-01T12:06:00.000Z',
          23.0, 'C', 23.0, 'C', null, null
        )
      `).run();
      negDb.close();
      fs.chmodSync(negDlaPath, 0o600);

      const readerNeg = createBackupHistoryReader({
        dbPath: negDlaPath,
        registry: sampleRegistry,
        backupCutoff: '2026-10-01T12:00:00Z',
        Database
      });
      expect(() => readerNeg.listEvents({
        terrariumId: 'terra',
        from: '2026-10-01T00:00:00Z',
        to: '2026-10-02T00:00:00Z'
      })).toThrow(expect.objectContaining({ code: 'SENSOR_HISTORY_INVALID_ROW' }));
      readerNeg.close();
    });

    test('cursor key order is not semantically significant, rejects extra or missing fields', () => {
      // 1. Reversed key order { rowid, observedAtUtc } works identically
      const resReversedCursor = reader.listEvents({
        terrariumId: 'terra',
        from: '2026-10-01T00:00:00Z',
        to: '2026-10-02T00:00:00Z',
        limit: 1,
        cursor: { rowid: 2, observedAtUtc: '2026-10-01T12:01:00.000Z' }
      });
      expect(resReversedCursor.rows.length).toBe(1);
      expect(resReversedCursor.rows[0].sequence).toBe(5);

      // 2. Extra keys rejected
      expect(() => reader.listEvents({
        terrariumId: 'terra',
        from: '2026-10-01T00:00:00Z',
        to: '2026-10-02T00:00:00Z',
        cursor: { observedAtUtc: '2026-10-01T12:01:00.000Z', rowid: 2, extra: true }
      })).toThrow(expect.objectContaining({ code: 'SENSOR_QUERY_PAGE_INVALID' }));

      // 3. Missing keys rejected
      expect(() => reader.listEvents({
        terrariumId: 'terra',
        from: '2026-10-01T00:00:00Z',
        to: '2026-10-02T00:00:00Z',
        cursor: { observedAtUtc: '2026-10-01T12:01:00.000Z' }
      })).toThrow(expect.objectContaining({ code: 'SENSOR_QUERY_PAGE_INVALID' }));
    });

    test('safeIntegers: proves explicit event_rowid > MAX_SAFE_INTEGER is rejected', () => {
      const tmpDlaPath = path.join(tmpRoot, 'huge-rowid.sqlite');
      fs.copyFileSync(dlaPath, tmpDlaPath);
      const modDb = new Database(tmpDlaPath);
      modDb.prepare(`
        INSERT INTO sensor_events (
          event_rowid, producer_id, generation_id, sequence, payload_hash, event_type,
          terrarium_id, label, config_revision_id, calibration_revision_id,
          observed_at_utc, original_timestamp, source_timezone, received_at_utc,
          raw_value, raw_unit, calibrated_value, calibrated_unit, heater_state, heater_reason
        ) VALUES (
          9007199254740992, 'producer-a', 'generation-a', 15, '${'c'.repeat(64)}', 'reading',
          'terra', 'temp', 'config-a', 'calibration-a',
          '2026-10-01T12:05:00.000Z', '2026-10-01T12:05:00.000Z', 'UTC', '2026-10-01T12:05:00.000Z',
          22.0, 'C', 22.0, 'C', null, null
        )
      `).run();
      modDb.close();
      fs.chmodSync(tmpDlaPath, 0o600);

      const r = createBackupHistoryReader({
        dbPath: tmpDlaPath,
        registry: sampleRegistry,
        backupCutoff: '2026-10-01T12:00:00Z',
        Database
      });

      expect(() => r.listEvents({
        terrariumId: 'terra',
        from: '2026-10-01T00:00:00Z',
        to: '2026-10-02T00:00:00Z'
      })).toThrow(expect.objectContaining({ code: 'SENSOR_HISTORY_INVALID_ROW' }));

      r.close();
    });

    test('safeIntegers precision: proves explicit gap_range_end > MAX_SAFE_INTEGER is rejected rather than rounded', () => {
      const tmpDlaPath = path.join(tmpRoot, 'gap-overflow-owned.sqlite');
      fs.copyFileSync(dlaPath, tmpDlaPath);
      const modDb = new Database(tmpDlaPath);
      modDb.pragma('foreign_keys = ON');

      // Insert new event with safe rowid (200)
      modDb.prepare(`
        INSERT INTO sensor_events (
          event_rowid, producer_id, generation_id, sequence, payload_hash, event_type,
          terrarium_id, label, config_revision_id, calibration_revision_id,
          observed_at_utc, original_timestamp, source_timezone, received_at_utc,
          raw_value, raw_unit, calibrated_value, calibrated_unit, heater_state, heater_reason
        ) VALUES (
          200, 'producer-a', 'generation-a', 25, '${'a'.repeat(64)}', 'gap_marker',
          'terra', 'temp', 'config-a', 'calibration-a',
          '2026-10-01T12:05:30.000Z', '2026-10-01T12:05:30.000Z', 'UTC', '2026-10-01T12:05:30.000Z',
          null, null, null, null, null, null
        )
      `).run();

      // Insert matching gap marker with range_end = 9007199254740993n (Number.MAX_SAFE_INTEGER + 2)
      modDb.prepare(`
        INSERT INTO sensor_gap_markers (
          producer_id, generation_id, sequence, range_end, reason
        ) VALUES (
          'producer-a', 'generation-a', 25, 9007199254740993, 'outbox_quota'
        )
      `).run();

      modDb.close();
      fs.chmodSync(tmpDlaPath, 0o600);

      const r = createBackupHistoryReader({
        dbPath: tmpDlaPath,
        registry: sampleRegistry,
        backupCutoff: '2026-10-01T12:00:00Z',
        Database
      });

      // Proves that range_end > MAX_SAFE_INTEGER fails with SENSOR_HISTORY_INVALID_ROW rather than silently rounding
      expect(() => r.listEvents({
        terrariumId: 'terra',
        from: '2026-10-01T00:00:00Z',
        to: '2026-10-02T00:00:00Z'
      })).toThrow(expect.objectContaining({ code: 'SENSOR_HISTORY_INVALID_ROW' }));

      r.close();
    });

    test('safeIntegers precision: accepts boundary safe integer values without precision loss', () => {
      const tmpDlaPath = path.join(tmpRoot, 'gap-safe-boundary.sqlite');
      fs.copyFileSync(dlaPath, tmpDlaPath);
      const modDb = new Database(tmpDlaPath);
      modDb.pragma('foreign_keys = ON');

      // Insert new event with boundary MAX_SAFE_INTEGER rowid: 9007199254740991
      modDb.prepare(`
        INSERT INTO sensor_events (
          event_rowid, producer_id, generation_id, sequence, payload_hash, event_type,
          terrarium_id, label, config_revision_id, calibration_revision_id,
          observed_at_utc, original_timestamp, source_timezone, received_at_utc,
          raw_value, raw_unit, calibrated_value, calibrated_unit, heater_state, heater_reason
        ) VALUES (
          9007199254740991, 'producer-a', 'generation-a', 26, '${'b'.repeat(64)}', 'gap_marker',
          'terra', 'temp', 'config-a', 'calibration-a',
          '2026-10-01T12:05:40.000Z', '2026-10-01T12:05:40.000Z', 'UTC', '2026-10-01T12:05:40.000Z',
          null, null, null, null, null, null
        )
      `).run();

      // Insert matching gap marker with boundary MAX_SAFE_INTEGER range_end: 9007199254740991
      modDb.prepare(`
        INSERT INTO sensor_gap_markers (
          producer_id, generation_id, sequence, range_end, reason
        ) VALUES (
          'producer-a', 'generation-a', 26, 9007199254740991, 'outbox_quota'
        )
      `).run();

      modDb.close();
      fs.chmodSync(tmpDlaPath, 0o600);

      const r = createBackupHistoryReader({
        dbPath: tmpDlaPath,
        registry: sampleRegistry,
        backupCutoff: '2026-10-01T12:00:00Z',
        Database
      });

      const res = r.listEvents({
        terrariumId: 'terra',
        from: '2026-10-01T12:05:35.000Z',
        to: '2026-10-01T12:05:45.000Z'
      });

      expect(res.rows.length).toBe(1);
      expect(res.rows[0].rowid).toBe(Number.MAX_SAFE_INTEGER);
      expect(res.rows[0].gap_range_end).toBe(Number.MAX_SAFE_INTEGER);
      r.close();
    });
  });

  describe('historyPresence probe semantics', () => {
    let reader;

    beforeAll(() => {
      reader = createBackupHistoryReader({
        dbPath: dlaPath,
        registry: sampleRegistry,
        backupCutoff: '2026-10-01T12:00:00Z',
        Database
      });
    });

    afterAll(() => {
      reader.close();
    });

    test('rejects when called with no arguments', () => {
      expect(() => reader.historyPresence()).toThrow(
        expect.objectContaining({ code: 'SENSOR_HISTORY_PRESENCE_INPUT_INVALID' })
      );
    });

    test('validates probes input: array, max 8 probes', () => {
      expect(() => reader.historyPresence({ probes: 'not-array' })).toThrow(
        expect.objectContaining({ code: 'SENSOR_HISTORY_PRESENCE_INPUT_INVALID' })
      );

      const tooManyProbes = Array.from({ length: 9 }, (_, i) => ({
        channel: i % 8,
        terrarium: 'terra',
        label: `label-${i}`
      }));
      expect(() => reader.historyPresence({ probes: tooManyProbes })).toThrow(
        expect.objectContaining({ code: 'SENSOR_HISTORY_PRESENCE_INPUT_INVALID' })
      );
    });

    test('validates probe items: channels 0..7, valid strings, unknown terrarium, duplicates', () => {
      expect(() => reader.historyPresence({
        probes: [{ channel: 8, terrarium: 'terra', label: 'temp' }]
      })).toThrow(expect.objectContaining({ code: 'SENSOR_HISTORY_PRESENCE_INPUT_INVALID' }));

      expect(() => reader.historyPresence({
        probes: [{ channel: 0, terrarium: '', label: 'temp' }]
      })).toThrow(expect.objectContaining({ code: 'SENSOR_HISTORY_PRESENCE_INPUT_INVALID' }));

      expect(() => reader.historyPresence({
        probes: [{ channel: 0, terrarium: 123, label: 'temp' }]
      })).toThrow(expect.objectContaining({ code: 'SENSOR_HISTORY_PRESENCE_INPUT_INVALID' }));

      expect(() => reader.historyPresence({
        probes: [{ channel: 0, terrarium: 'terra', label: 123 }]
      })).toThrow(expect.objectContaining({ code: 'SENSOR_HISTORY_PRESENCE_INPUT_INVALID' }));

      expect(() => reader.historyPresence({
        probes: [{ channel: 0, terrarium: 'unknown-terrarium', label: 'temp' }]
      })).toThrow(expect.objectContaining({ code: 'SENSOR_TERRARIUM_UNKNOWN' }));

      // Duplicate channel
      expect(() => reader.historyPresence({
        probes: [
          { channel: 0, terrarium: 'terra', label: 'temp' },
          { channel: 0, terrarium: 'terra', label: 'humidity' }
        ]
      })).toThrow(expect.objectContaining({ code: 'SENSOR_HISTORY_PRESENCE_INPUT_INVALID' }));

      // Duplicate scope
      expect(() => reader.historyPresence({
        probes: [
          { channel: 0, terrarium: 'terra', label: 'temp' },
          { channel: 1, terrarium: 'terra', label: 'temp' }
        ]
      })).toThrow(expect.objectContaining({ code: 'SENSOR_HISTORY_PRESENCE_INPUT_INVALID' }));
    });

    test('checks history presence against canonical reading events and respects premap exclusion', () => {
      // In materialization, the reading on (terra, temp) was excluded by premap exclusion.
      // So has_history is false for temp!
      const presence = reader.historyPresence({
        probes: [
          { channel: 0, terrarium: 'terra', label: 'temp' },
          { channel: 1, terrarium: 'desert-2', label: 'humidity' }
        ]
      });

      expect(presence.probes).toEqual([
        {
          channel: 0,
          terrarium: 'terra',
          label: 'temp',
          has_history: false,
          last: null
        },
        {
          channel: 1,
          terrarium: 'desert-2',
          label: 'humidity',
          has_history: false,
          last: null
        }
      ]);
    });

    test('historyPresence returns has_history true and last timestamp when unexcluded reading exists', () => {
      const tmpDlaPath = path.join(tmpRoot, 'probe-hist.sqlite');
      fs.copyFileSync(dlaPath, tmpDlaPath);
      const modDb = new Database(tmpDlaPath);
      modDb.prepare(`
        INSERT INTO sensor_events (
          event_rowid, producer_id, generation_id, sequence, payload_hash, event_type,
          terrarium_id, label, config_revision_id, calibration_revision_id,
          observed_at_utc, original_timestamp, source_timezone, received_at_utc,
          raw_value, raw_unit, calibrated_value, calibrated_unit, heater_state, heater_reason
        ) VALUES (6, 'producer-a', 'generation-a', 6, '${'b'.repeat(64)}', 'reading',
          'terra', 'temp', 'config-a', 'calibration-a',
          '2026-10-01T12:03:00.000Z', '2026-10-01T12:03:00.000Z', 'UTC', '2026-10-01T12:03:00.000Z',
          21.5, 'C', 21.5, 'C', null, null)
      `).run();
      modDb.close();
      fs.chmodSync(tmpDlaPath, 0o600);

      const r = createBackupHistoryReader({
        dbPath: tmpDlaPath,
        registry: sampleRegistry,
        backupCutoff: '2026-10-01T12:00:00Z',
        Database
      });

      const presence = r.historyPresence({
        probes: [{ channel: 0, terrarium: 'terra', label: 'temp' }]
      });
      expect(presence.probes[0]).toEqual({
        channel: 0,
        terrarium: 'terra',
        label: 'temp',
        has_history: true,
        last: '2026-10-01T12:03:00.000Z'
      });
      r.close();
    });
  });

  describe('logical series projection V1 and V2', () => {
    let reader;

    beforeAll(() => {
      reader = createBackupHistoryReader({
        dbPath: dlaPath,
        registry: sampleRegistry,
        backupCutoff: '2026-10-01T12:00:00Z',
        Database
      });
    });

    afterAll(() => {
      reader.close();
    });

    test('resolves descriptors and lists series in both V1 and V2 projection formats', () => {
      // 1. Resolve descriptor by producerId V1 and V2
      const descV1 = reader.logicalSeriesResolver.resolveDescriptor({ producerId: 'producer-a', version: 1 });
      expect(descV1.metadata_status).toBe('resolved');
      expect('purpose_version' in descV1).toBe(false);

      const descV2 = reader.logicalSeriesResolver.resolveDescriptor({ producerId: 'producer-a', version: 2 });
      expect(descV2.metadata_status).toBe('resolved');
      expect(descV2.purpose_version).toBe(2);

      // 2. Resolve descriptor by scope V1 and V2
      const scopeV1 = reader.logicalSeriesResolver.resolveDescriptor({ terrariumId: 'terra', recordedLabel: 'temp', version: 1 });
      expect(scopeV1.metadata_status).toBe('resolved');
      expect('purpose_version' in scopeV1).toBe(false);

      const scopeV2 = reader.logicalSeriesResolver.resolveDescriptor({ terrariumId: 'terra', recordedLabel: 'temp', version: 2 });
      expect(scopeV2.metadata_status).toBe('resolved');
      expect(scopeV2.purpose_version).toBe(2);

      // 3. listLogicalSeries V1 and V2
      const listV1 = reader.listLogicalSeries({ version: 1 });
      expect(listV1.contract_version).toBe('sensor-logical-series-browser-v1');
      expect(listV1.series.length).toBeGreaterThan(0);

      const listV2 = reader.listLogicalSeries({ version: 2 });
      expect(listV2.contract_version).toBe('sensor-logical-series-browser-v2');
      expect(listV2.series.length).toBeGreaterThan(0);
      expect(listV2.series[0].purpose_version).toBe(2);
    });

    test('logical series resolver wrappers reject unknown or empty explicit terrarium IDs', () => {
      // 1. Unknown explicit terrariumId in resolveDescriptor
      expect(() => reader.logicalSeriesResolver.resolveDescriptor({
        terrariumId: 'unknown-terrarium',
        recordedLabel: 'temp'
      })).toThrow(expect.objectContaining({ code: 'SENSOR_TERRARIUM_UNKNOWN' }));

      // 2. Empty explicit terrariumId in resolveDescriptor
      expect(() => reader.logicalSeriesResolver.resolveDescriptor({
        terrariumId: '',
        recordedLabel: 'temp'
      })).toThrow(expect.objectContaining({ code: 'SENSOR_TERRARIUM_REQUIRED' }));

      // 3. Non-string explicit terrariumId in resolveDescriptor
      expect(() => reader.logicalSeriesResolver.resolveDescriptor({
        terrariumId: 123,
        recordedLabel: 'temp'
      })).toThrow(expect.objectContaining({ code: 'SENSOR_TERRARIUM_REQUIRED' }));

      // 4. Unknown explicit terrariumId in listLogicalSeries
      expect(() => reader.logicalSeriesResolver.listLogicalSeries({
        terrariumId: 'unknown-terrarium'
      })).toThrow(expect.objectContaining({ code: 'SENSOR_TERRARIUM_UNKNOWN' }));

      expect(() => reader.listLogicalSeries({
        terrariumId: 'unknown-terrarium'
      })).toThrow(expect.objectContaining({ code: 'SENSOR_TERRARIUM_UNKNOWN' }));

      // 5. Non-string explicit terrariumId in listLogicalSeries
      expect(() => reader.logicalSeriesResolver.listLogicalSeries({
        terrariumId: 123
      })).toThrow(expect.objectContaining({ code: 'SENSOR_TERRARIUM_UNKNOWN' }));

      expect(() => reader.listLogicalSeries({
        terrariumId: 123
      })).toThrow(expect.objectContaining({ code: 'SENSOR_TERRARIUM_UNKNOWN' }));

      // 6. Valid registered terrariumId in listLogicalSeries succeeds
      const validList = reader.listLogicalSeries({
        terrariumId: 'terra',
        version: 2
      });
      expect(validList.contract_version).toBe('sensor-logical-series-browser-v2');

      const validListResolver = reader.logicalSeriesResolver.listLogicalSeries({
        terrariumId: 'terra',
        version: 2
      });
      expect(validListResolver.contract_version).toBe('sensor-logical-series-browser-v2');
    });
  });

  describe('positive integration with createSensorsService', () => {
    test('createSensorsService successfully queries canonical history through the DLA backup reader in V1 and V2 formats', async () => {
      const reader = createBackupHistoryReader({
        dbPath: dlaPath,
        registry: sampleRegistry,
        backupCutoff: '2026-10-01T12:00:00Z',
        Database
      });

      const sensorsService = createSensorsService({
        canonicalPageReader: reader,
        selectedSource: 'server',
        logicalSeriesResolver: reader.logicalSeriesResolver,
        getSensorTerrariumParam: (t) => t
      });

      const history = await sensorsService.fetchCanonicalHistory(
        'terra',
        '2026-10-01T00:00:00.000Z',
        '2026-10-02T00:00:00.000Z'
      );
      expect(history.rows.length).toBe(2);
      expect(history.rows[0].timestamp).toBe('2026-10-01T12:01:00.000Z');

      const historyV2 = await sensorsService.fetchCanonicalHistory(
        'terra',
        '2026-10-01T00:00:00.000Z',
        '2026-10-02T00:00:00.000Z',
        { format: 'v2' }
      );
      expect(historyV2.contract_version).toBe('sensor-telemetry-v2');
      expect(historyV2.rows.length).toBe(2);

      reader.close();
    });
  });

  describe('data immutability and credential exclusion verification', () => {
    test('DLA database bytes remain completely unchanged after queries and contain zero credentials', () => {
      const hashBefore = crypto.createHash('sha256').update(fs.readFileSync(dlaPath)).digest('hex');

      const reader = createBackupHistoryReader({
        dbPath: dlaPath,
        registry: sampleRegistry,
        backupCutoff: '2026-10-01T12:00:00Z',
        Database
      });

      // Run multiple reads
      reader.listEvents({ terrariumId: 'terra', from: '2026-10-01T00:00:00Z', to: '2026-10-02T00:00:00Z' });
      reader.historyPresence({ probes: [{ channel: 0, terrarium: 'terra', label: 'temp' }] });
      reader.listLogicalSeries({ version: 2 });
      reader.close();

      const hashAfter = crypto.createHash('sha256').update(fs.readFileSync(dlaPath)).digest('hex');
      expect(hashAfter).toBe(hashBefore);

      // Verify raw credentials table is NOT present in DLA
      const checkDb = new Database(dlaPath, { readonly: true });
      const tableNames = checkDb.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name);
      expect(tableNames).not.toContain('sensor_node_credentials');
      expect(tableNames).not.toContain('sensor_credential_proofs');
      checkDb.close();
    });
  });
});
