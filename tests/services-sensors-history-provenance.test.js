'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { createSensorsService } = require('../lib/services/sensors');
const { adaptHistoryToV2 } = require('../lib/sensor-series-adapters');
const { filterSensorHistoryForWindow } = require('../lib/sensor-trends');

describe('Sensors Service History Provenance Channel', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sensor-prov-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeDeps(overrides = {}) {
    return {
      fs,
      path,
      notesDir: tmpDir,
      terrariumIdPattern: /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/,
      piClient: { getJson: jest.fn(async () => []), postJson: jest.fn(async () => ({ probes: [] })) },
      piOfflinePayload: jest.fn(message => ({ message })),
      getSensorTerrariumParam: jest.fn(terrarium => terrarium.sensor_id || terrarium.id),
      sensorMapTargetsReference: jest.fn(() => true),
      ensureReferenceZone: jest.fn(() => 'ensured'),
      writeSensorLogAtomic: jest.fn(() => 'written'),
      getLocalDateStr: jest.fn(() => '2026-08-24'),
      trendWindowResolver: {
        civilDate: () => '2026-08-24'
      },
      logicalSeriesResolver: {
        resolveDescriptor: ({ recordedLabel }) => ({
          series_id: recordedLabel || 'p1',
          name: 'Canopy Alpha',
          purpose: 'Basking',
          recorded_label: recordedLabel || 'p1',
          metadata_status: 'resolved'
        })
      },
      ...overrides
    };
  }

  test('loadSensorHistoryWindow records unparseable_time source_exclusion_provenance from restored cache', async () => {
    const terrDir = path.join(tmpDir, 't1', 'sensors');
    fs.mkdirSync(terrDir, { recursive: true });

    // 2 valid rows, 2 unparseable timestamp rows
    const lines = [
      JSON.stringify({ timestamp: '2026-08-24T10:00:00.000Z', readings: { p1: { temp_c: 24, humidity_pct: 60 } } }),
      JSON.stringify({ timestamp: 'not-a-valid-date', readings: { p1: { temp_c: 24, humidity_pct: 60 } } }),
      JSON.stringify({ timestamp: '', readings: { p1: { temp_c: 24, humidity_pct: 60 } } }),
      JSON.stringify({ timestamp: '2026-08-24T11:00:00.000Z', readings: { p1: { temp_c: 25, humidity_pct: 60 } } })
    ];
    fs.writeFileSync(path.join(terrDir, '2026-08-24-sensors.jsonl'), lines.join('\n'));

    const service = createSensorsService(makeDeps({
      selectedSource: 'pi',
      piClient: {
        getJson: jest.fn(async () => {
          const err = new Error('Pi offline');
          err.code = 'SENSOR_PI_OFFLINE';
          throw err;
        })
      }
    }));

    const window = {
      id: 'selected_1d',
      start_ms: Date.parse('2026-08-24T00:00:00.000Z'),
      end_ms: Date.parse('2026-08-24T23:59:59.000Z'),
      start_at: '2026-08-24T00:00:00.000Z',
      end_at: '2026-08-24T23:59:59.000Z',
      intersecting_dates: ['2026-08-24'],
      civil_start_date: '2026-08-24',
      civil_end_date: '2026-08-24'
    };

    const loaded = await service.loadSensorHistoryWindow({
      window,
      tPaths: { terrarium: { id: 't1', has_sensors: true } }
    });

    expect(loaded.source).toBe('restored_sensor_cache');
    const prov = loaded.terrariumHistory.source_exclusion_provenance;
    expect(prov).toBeDefined();
    expect(prov).toEqual([
      expect.objectContaining({
        reason: 'unparseable_time',
        scope: { type: 'report' },
        count: 2,
        source_stage: 'restored_sensor_cache'
      })
    ]);
  });

  test('loadSensorHistoryWindow records unparseable_time source_exclusion_provenance from live Pi', async () => {
    const rawPiRows = [
      { timestamp: '2026-08-24T10:00:00.000Z', probes: { p1: { temp_c: 24, humidity_pct: 60 } } },
      { timestamp: 'corrupt-time', probes: { p1: { temp_c: 24, humidity_pct: 60 } } },
      { timestamp: '2026-08-24T11:00:00.000Z', probes: { p1: { temp_c: 25, humidity_pct: 60 } } }
    ];

    const service = createSensorsService(makeDeps({
      selectedSource: 'pi',
      piClient: {
        getJson: jest.fn(async () => rawPiRows)
      }
    }));

    const window = {
      id: 'selected_1d',
      start_ms: Date.parse('2026-08-24T00:00:00.000Z'),
      end_ms: Date.parse('2026-08-24T23:59:59.000Z'),
      start_at: '2026-08-24T00:00:00.000Z',
      end_at: '2026-08-24T23:59:59.000Z',
      intersecting_dates: ['2026-08-24'],
      civil_start_date: '2026-08-24',
      civil_end_date: '2026-08-24'
    };

    const loaded = await service.loadSensorHistoryWindow({
      window,
      tPaths: { terrarium: { id: 't1', has_sensors: true } }
    });

    expect(loaded.source).toBe('pi_sensor_history');
    const prov = loaded.terrariumHistory.source_exclusion_provenance;
    expect(prov).toEqual([
      expect.objectContaining({
        reason: 'unparseable_time',
        scope: { type: 'report' },
        count: 1,
        source_stage: 'pi_sensor_history'
      })
    ]);
  });

  test('loadSensorHistoryWindow records unparseable_time in cache fallback when Pi is offline', async () => {
    const terrDir = path.join(tmpDir, 't1', 'sensors');
    fs.mkdirSync(terrDir, { recursive: true });
    const lines = [
      JSON.stringify({ timestamp: '2026-08-24T10:00:00.000Z', readings: { p1: { temp_c: 24, humidity_pct: 60 } } }),
      JSON.stringify({ timestamp: 'corrupt-cache', readings: { p1: { temp_c: 24, humidity_pct: 60 } } })
    ];
    fs.writeFileSync(path.join(terrDir, '2026-08-24-sensors.jsonl'), lines.join('\n'));

    const service = createSensorsService(makeDeps({
      selectedSource: 'pi',
      piClient: {
        getJson: jest.fn(async () => {
          const err = new Error('Pi 500');
          err.code = 'SENSOR_PI_UNAVAILABLE';
          throw err;
        })
      }
    }));

    const window = {
      id: 'selected_1d',
      start_ms: Date.parse('2026-08-24T00:00:00.000Z'),
      end_ms: Date.parse('2026-08-24T23:59:59.000Z'),
      start_at: '2026-08-24T00:00:00.000Z',
      end_at: '2026-08-24T23:59:59.000Z',
      intersecting_dates: ['2026-08-24'],
      civil_start_date: '2026-08-24',
      civil_end_date: '2026-08-24'
    };

    const loaded = await service.loadSensorHistoryWindow({
      window,
      tPaths: { terrarium: { id: 't1', has_sensors: true } }
    });

    expect(loaded.source).toBe('restored_sensor_cache');
    expect(loaded.terrariumHistory.source_exclusion_provenance).toEqual([
      expect.objectContaining({
        reason: 'unparseable_time',
        count: 1,
        source_stage: 'restored_sensor_cache'
      })
    ]);
  });

  test('adaptHistoryToV2 and filterSensorHistoryForWindow preserve source_exclusion_provenance', () => {
    const input = {
      contract_version: 'sensor-telemetry-v2',
      probe_series: [{ series_id: 'p1', name: 'p1', recorded_label: 'p1' }],
      rows: [
        { timestamp: '2026-08-24T10:00:00.000Z', readings: { p1: { temp_c: 24 } } }
      ],
      source_exclusion_provenance: [
        { reason: 'unparseable_time', scope: { type: 'report' }, count: 3 }
      ]
    };

    const adapted = adaptHistoryToV2(input);
    expect(adapted.source_exclusion_provenance).toEqual([
      { reason: 'unparseable_time', scope: { type: 'report' }, count: 3, source_stage: 'source' }
    ]);

    // Also test legacy envelope without contract_version
    const legacyInput = {
      rows: [
        { timestamp: '2026-08-24T10:00:00.000Z', probes: { p1: { temp_c: 24 } } }
      ],
      source_exclusion_provenance: [
        { reason: 'unparseable_time', scope: { type: 'report' }, count: 2 }
      ]
    };
    const adaptedLegacy = adaptHistoryToV2(legacyInput, { allowLegacy: true });
    expect(adaptedLegacy.source_exclusion_provenance).toEqual([
      { reason: 'unparseable_time', scope: { type: 'report' }, count: 2, source_stage: 'source' }
    ]);

    const window = {
      start_ms: Date.parse('2026-08-24T00:00:00.000Z'),
      end_ms: Date.parse('2026-08-24T23:00:00.000Z')
    };
    const filtered = filterSensorHistoryForWindow(adapted, window);
    expect(filtered.source_exclusion_provenance).toEqual([
      { reason: 'unparseable_time', scope: { type: 'report' }, count: 3, source_stage: 'source' }
    ]);

    for (const malformed of [false, 0, '']) {
      const malformedEnvelope = adaptHistoryToV2({
        contract_version: 'sensor-telemetry-v2',
        probe_series: [],
        rows: [],
        source_exclusion_provenance: malformed
      });
      expect(malformedEnvelope).not.toHaveProperty('source_exclusion_provenance');
    }
  });

  test('canonical history throws on conflicting series descriptors', async () => {
    const eventsConflict = [
      { observed_at_utc: '2026-08-23T10:00:00.000Z', rowid: 1, event_type: 'reading', label: 'upper', raw_unit: 'C', raw_value: 26.0, producer_id: 'prod-1' },
      { observed_at_utc: '2026-08-23T11:00:00.000Z', rowid: 2, event_type: 'reading', label: 'upper-conflict', raw_unit: 'C', raw_value: 27.0, producer_id: 'prod-conflict' }
    ];
    const conflictingReader = jest.fn(({ cursor }) => {
      const startIndex = cursor ? eventsConflict.findIndex(e => e.observed_at_utc === cursor.observedAtUtc && e.rowid === cursor.rowid) + 1 : 0;
      const rows = eventsConflict.slice(startIndex, startIndex + 1);
      const hasMore = startIndex + 1 < eventsConflict.length;
      const nextCursor = hasMore ? { observedAtUtc: rows[0].observed_at_utc, rowid: rows[0].rowid } : null;
      return { rows, nextCursor };
    });
    const conflictingResolver = {
      resolveDescriptor: jest.fn(({ producerId }) => {
        if (producerId === 'prod-1') return { series_id: 'series-1', name: 'Upper Canopy', purpose: 'Basking', recorded_label: 'upper', metadata_status: 'resolved' };
        return { series_id: 'series-1', name: 'Conflicting Name', purpose: 'Basking', recorded_label: 'upper', metadata_status: 'resolved' };
      })
    };

    const service = createSensorsService(makeDeps({
      selectedSource: 'server',
      canonicalPageReader: conflictingReader,
      logicalSeriesResolver: conflictingResolver
    }));

    await expect(service.fetchAllCanonicalHistory('t1', '2026-08-23T00:00:00.000Z', '2026-08-23T23:59:59.000Z', { format: 'v2' }))
      .rejects.toThrow(expect.objectContaining({ code: 'SENSOR_HISTORY_SERIES_CONFLICT' }));
  });

  test('loadCanonicalWindow preserves source_exclusion_provenance from server', async () => {
    const canonicalPageReader = jest.fn().mockResolvedValue({
      probe_series: [{ series_id: 'p1', name: 'Canopy Alpha', purpose: 'Basking', recorded_label: 'p1' }],
      rows: [{ observed_at_utc: '2026-08-24T10:00:00.000Z', rowid: 1, event_type: 'reading', label: 'p1', raw_unit: 'C', raw_value: 24.0, producer_id: 'prod-1' }],
      nextCursor: null
    });
    const service = createSensorsService(makeDeps({
      selectedSource: 'server',
      canonicalPageReader,
      trendFetchAllCanonicalHistory: jest.fn(async () => ({
        contract_version: 'sensor-telemetry-v2',
        probe_series: [{ series_id: 'p1', name: 'Canopy Alpha', purpose: 'Basking', recorded_label: 'p1' }],
        rows: [{ timestamp: '2026-08-24T10:00:00.000Z', readings: { p1: { temp_c: 24.0 } } }],
        source_exclusion_provenance: [{ reason: 'server_downsample', scope: { type: 'report' }, count: 1 }]
      }))
    }));
    const loaded = await service.loadSensorHistoryWindow({
      window: {
        start_ms: Date.parse('2026-08-24T00:00:00Z'),
        end_ms: Date.parse('2026-08-24T23:59:59Z'),
        start_at: '2026-08-24T00:00:00.000Z',
        end_at: '2026-08-24T23:59:59.000Z',
        intersecting_dates: ['2026-08-24']
      },
      tPaths: { terrarium: { id: 't1', has_sensors: true } }
    });
    expect(loaded.terrariumHistory.source_exclusion_provenance).toEqual([
      { reason: 'server_downsample', scope: { type: 'report' }, count: 1, source_stage: 'source' }
    ]);
  });
});
