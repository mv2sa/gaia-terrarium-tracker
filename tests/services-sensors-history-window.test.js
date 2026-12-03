'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createSensorsService } = require('../lib/services/sensors');
const { createTrendWindowResolver } = require('../lib/trend-window');
const { CONTRACT_VERSION_V2 } = require('../lib/sensor-series-adapters');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'services-sensors-history-window-'));

function resetRoot() {
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(root, { recursive: true });
}

function localDate(date = new Date('2026-07-10T12:00:00')) {
  const pad = n => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function sensorDeps(overrides = {}) {
  const defaultResolver = createTrendWindowResolver({
    timezone: 'Etc/UTC',
    now: () => Date.parse('2026-06-19T12:00:00.000Z')
  });
  return {
    fs,
    path,
    notesDir: path.join(root, 'notes'),
    terrariumIdPattern: /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/,
    piClient: { getJson: jest.fn(async () => []), postJson: jest.fn(async () => ({ probes: [] })) },
    piOfflinePayload: jest.fn(message => ({ message })),
    getSensorTerrariumParam: jest.fn(terrarium => terrarium.sensor_id || terrarium.id),
    sensorMapTargetsReference: jest.fn(() => true),
    ensureReferenceZone: jest.fn(() => 'ensured'),
    writeSensorLogAtomic: jest.fn(() => 'written'),
    getLocalDateStr: jest.fn(localDate),
    trendWindowResolver: defaultResolver,
    ...overrides
  };
}

beforeEach(resetRoot);
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

describe('sensors service loadSensorHistoryWindow', () => {
  test('requires a valid mandatory as_of parameter in query', async () => {
    const service = createSensorsService(sensorDeps());

    await expect(service.loadSensorHistoryWindow({
      query: {},
      tPaths: { terrarium: { id: 'primary', has_sensors: true } }
    })).rejects.toMatchObject({
      code: 'INVALID_AS_OF',
      status: 400
    });

    await expect(service.loadSensorHistoryWindow({
      query: { as_of: 'invalid-date' },
      tPaths: { terrarium: { id: 'primary', has_sensors: true } }
    })).rejects.toMatchObject({
      code: 'INVALID_AS_OF',
      status: 400
    });

    const noResolverService = createSensorsService({
      ...sensorDeps(),
      trendWindowResolver: null
    });
    await expect(noResolverService.loadSensorHistoryWindow({
      query: { as_of: '2026-06-19T12:00:00.000Z' },
      tPaths: { terrarium: { id: 'primary', has_sensors: true } }
    })).rejects.toMatchObject({
      code: 'TREND_WINDOW_UNAVAILABLE',
      status: 500
    });
  });

  test('fails closed when terrarium is missing or reference zone', async () => {
    const service = createSensorsService(sensorDeps());
    const asOf = '2026-06-19T12:00:00.000Z';

    // 1. Missing terrarium (null / undefined in tPaths)
    const missing = await service.loadSensorHistoryWindow({
      query: { as_of: asOf, range: '7d' },
      tPaths: {}
    });
    expect(missing.metadata).toMatchObject({ available: false, reason: 'no_sensors' });
    expect(missing.diagnostics).toEqual([
      { code: 'NO_SENSORS', message: 'No sensors configured for enclosure.' }
    ]);
    expect(missing.terrariumHistory).toEqual({
      contract_version: CONTRACT_VERSION_V2,
      probe_series: [],
      rows: []
    });
    expect(missing.ambientHistory).toEqual({
      contract_version: CONTRACT_VERSION_V2,
      probe_series: [],
      rows: []
    });

    // 2. Reference zone terrarium
    const refZone = await service.loadSensorHistoryWindow({
      query: { as_of: asOf, range: '7d' },
      tPaths: { terrarium: { id: 'ambient', role: 'reference', has_sensors: true } },
      referenceZoneId: 'ambient',
      isReferenceZone: t => t.id === 'ambient'
    });
    expect(refZone.metadata).toMatchObject({ available: false, reason: 'reference_zone' });
    expect(refZone.diagnostics).toEqual([
      { code: 'REFERENCE_ZONE', message: 'Reference zone terrarium selected.' }
    ]);

    // 3. Reference zone with default isReferenceZone helper
    const refZoneDefault = await service.loadSensorHistoryWindow({
      query: { as_of: asOf, range: '7d' },
      tPaths: { terrarium: { id: 'ambient', has_sensors: true } },
      referenceZoneId: 'ambient'
    });
    expect(refZoneDefault.metadata).toMatchObject({ available: false, reason: 'reference_zone' });
    expect(refZoneDefault.diagnostics).toEqual([
      { code: 'REFERENCE_ZONE', message: 'Reference zone terrarium selected.' }
    ]);
  });

  test('handles terrarium with has_sensors: false with and without cache', async () => {
    const service = createSensorsService(sensorDeps());
    const asOf = '2026-06-19T12:00:00.000Z';

    // Without cache: fails closed with reason no_sensors
    const noCache = await service.loadSensorHistoryWindow({
      query: { as_of: asOf, range: '7d' },
      tPaths: { terrarium: { id: 'secondary', has_sensors: false } }
    });
    expect(noCache.metadata).toMatchObject({ available: false, reason: 'no_sensors' });
    expect(noCache.diagnostics).toEqual([
      { code: 'NO_SENSORS', message: 'Sensors are not enabled for this enclosure.' }
    ]);

    // With restored cache available
    const terrDir = service.sensorCacheDirForTerrariumId('secondary');
    const ambientDir = service.sensorCacheDirForTerrariumId('ambient');
    fs.mkdirSync(terrDir, { recursive: true });
    fs.mkdirSync(ambientDir, { recursive: true });
    fs.writeFileSync(
      path.join(terrDir, '2026-06-18-sensors.jsonl'),
      JSON.stringify({ timestamp: '2026-06-18T10:00:00.000Z', probes: { Canopy: { temp_c: 25.5, humidity_pct: 65 } } }) + '\n'
    );
    fs.writeFileSync(
      path.join(ambientDir, '2026-06-18-sensors.jsonl'),
      JSON.stringify({ timestamp: '2026-06-18T10:00:00.000Z', probes: { Room: { temp_c: 21.0, humidity_pct: 50 } } }) + '\n'
    );

    const withCache = await service.loadSensorHistoryWindow({
      query: { as_of: asOf, range: '7d' },
      tPaths: { terrarium: { id: 'secondary', has_sensors: false } },
      referenceZoneId: 'ambient'
    });

    expect(withCache.source).toBe('restored_sensor_cache');
    expect(withCache.metadata).toMatchObject({
      source_policy: 'restored_sensor_cache',
      source_detail: 'restored_cache_without_live_sensor_capability',
      cache_available: true,
      live_pi_unavailable: true,
      ambient_available: true
    });
    expect(withCache.terrariumHistory.contract_version).toBe(CONTRACT_VERSION_V2);
    expect(withCache.terrariumHistory.rows).toHaveLength(1);
    expect(withCache.ambientHistory.contract_version).toBe(CONTRACT_VERSION_V2);
    expect(withCache.ambientHistory.rows).toHaveLength(1);
  });

  test('demo mode reads exclusively from demo session cache and never calls Pi or server', async () => {
    const piClient = { getJson: jest.fn() };
    const canonicalPageReader = jest.fn();
    const service = createSensorsService(sensorDeps({ piClient, canonicalPageReader }));
    const asOf = '2026-06-19T12:00:00.000Z';
    const demoDir = path.join(root, 'demo-session-sensors');
    fs.mkdirSync(demoDir, { recursive: true });

    // 1. Empty demo cache
    const emptyDemo = await service.loadSensorHistoryWindow({
      query: { as_of: asOf, range: '7d' },
      tPaths: { demo: true, sensorsDir: demoDir, terrarium: { id: 'demo-arcadia', has_sensors: true } }
    });
    expect(emptyDemo.source).toBe('demo_session_cache');
    expect(emptyDemo.metadata).toMatchObject({
      source_policy: 'demo_session_cache',
      source_detail: 'authenticated_demo_workspace',
      cache_available: false,
      live_pi_available: false
    });
    expect(emptyDemo.diagnostics).toEqual([
      { code: 'NO_SENSOR_HISTORY', message: 'No sensor history in demo session cache.' },
      { code: 'NO_ROWS', message: 'No sensor rows found for requested window.' }
    ]);
    expect(piClient.getJson).not.toHaveBeenCalled();
    expect(canonicalPageReader).not.toHaveBeenCalled();

    // 2. Populated demo cache
    fs.writeFileSync(
      path.join(demoDir, '2026-06-18-sensors.jsonl'),
      JSON.stringify({ timestamp: '2026-06-18T08:00:00.000Z', probes: { Canopy: { temp_c: 24.0, humidity_pct: 70 } } }) + '\n'
    );
    const populatedDemo = await service.loadSensorHistoryWindow({
      query: { as_of: asOf, range: '7d' },
      tPaths: { demo: true, sensorsDir: demoDir, terrarium: { id: 'demo-arcadia', has_sensors: true } }
    });
    expect(populatedDemo.source).toBe('demo_session_cache');
    expect(populatedDemo.metadata).toMatchObject({
      source_policy: 'demo_session_cache',
      cache_available: true,
      live_pi_unavailable: true
    });
    expect(populatedDemo.terrariumHistory.rows).toHaveLength(1);
    expect(populatedDemo.ambientHistory.rows).toHaveLength(0);
    expect(piClient.getJson).not.toHaveBeenCalled();
  });

  test('server mode reads exclusively from canonical authority with exact-bound filtering', async () => {
    const pageReader = jest.fn()
      .mockResolvedValueOnce({
        contract_version: 'sensor-canonical-v1',
        probe_series: [{ series_id: 's1', name: 'Canopy' }],
        rows: [
          { rowid: 1, event_type: 'reading', observed_at_utc: '2026-06-18T10:00:00.000Z', producer_id: 's1', label: 'Canopy', calibrated_value: 24, calibrated_unit: 'C' }
        ],
        next_cursor: null
      })
      .mockResolvedValueOnce({
        contract_version: 'sensor-canonical-v1',
        probe_series: [{ series_id: 'a1', name: 'Room' }],
        rows: [
          { rowid: 2, event_type: 'reading', observed_at_utc: '2026-06-18T10:00:00.000Z', producer_id: 'a1', label: 'Room', calibrated_value: 20, calibrated_unit: 'C' }
        ],
        next_cursor: null
      });

    const resolver = { resolveDescriptor: () => ({ series_id: 's1', name: 'Canopy' }) };
    const service = createSensorsService(sensorDeps({
      selectedSource: 'server',
      canonicalPageReader: pageReader,
      logicalSeriesResolver: resolver
    }));

    const result = await service.loadSensorHistoryWindow({
      query: { as_of: '2026-06-19T12:00:00.000Z', range: '7d' },
      tPaths: { terrarium: { id: 'primary', has_sensors: true } },
      referenceZoneId: 'ambient'
    });

    expect(result.source).toBe('server_sensor_authority');
    expect(result.metadata).toMatchObject({
      source_policy: 'server_sensor_authority',
      live_pi_available: false,
      cache_available: false,
      ambient_available: true,
      ambient_source: 'server_sensor_authority'
    });
    expect(result.terrariumHistory.rows).toHaveLength(1);
    expect(result.ambientHistory.rows).toHaveLength(1);

    // Server mode throws 503 on terrarium failure
    const failingService = createSensorsService(sensorDeps({
      selectedSource: 'server',
      canonicalPageReader: jest.fn().mockRejectedValue(new Error('Authority database offline')),
      logicalSeriesResolver: resolver
    }));
    await expect(failingService.loadSensorHistoryWindow({
      query: { as_of: '2026-06-19T12:00:00.000Z', range: '7d' },
      tPaths: { terrarium: { id: 'primary', has_sensors: true } }
    })).rejects.toMatchObject({
      code: 'SENSOR_HISTORY_UNAVAILABLE',
      status: 503
    });

    // Server mode tolerates ambient failure
    const ambientFailingService = createSensorsService(sensorDeps({
      selectedSource: 'server',
      trendFetchAllCanonicalHistory: jest.fn()
        .mockResolvedValueOnce({
          contract_version: CONTRACT_VERSION_V2,
          probe_series: [{ series_id: 's1', name: 'Canopy' }],
          rows: [{ timestamp: '2026-06-18T10:00:00.000Z', readings: { s1: { temp_c: 24 } } }]
        })
        .mockRejectedValueOnce(new Error('Ambient authority down')),
      logicalSeriesResolver: resolver
    }));
    const ambientFailRes = await ambientFailingService.loadSensorHistoryWindow({
      query: { as_of: '2026-06-19T12:00:00.000Z', range: '7d' },
      tPaths: { terrarium: { id: 'primary', has_sensors: true } },
      referenceZoneId: 'ambient'
    });
    expect(ambientFailRes.source).toBe('server_sensor_authority');
    expect(ambientFailRes.metadata.ambient_available).toBe(false);
    expect(ambientFailRes.metadata.ambient_source).toBe('unavailable');
    expect(ambientFailRes.ambientHistory.rows).toEqual([]);
  });

  test('report-only canonical loading widens source acquisition by one second for endpoint support', async () => {
    const readAll = jest.fn().mockResolvedValue({
      contract_version: CONTRACT_VERSION_V2,
      probe_series: [],
      rows: []
    });
    const service = createSensorsService(sensorDeps({
      selectedSource: 'server',
      trendFetchAllCanonicalHistory: readAll,
      logicalSeriesResolver: { resolveDescriptor: () => ({ series_id: 's1', name: 'Canopy' }) }
    }));
    const explicitWindow = {
      id: 'report-window', mode: 'evidence_load', range: '7d', range_days: 7, is_rolling: false,
      start_at: '2026-06-13T00:00:00.000Z', end_at: '2026-06-20T00:00:00.000Z',
      start_ms: Date.parse('2026-06-13T00:00:00.000Z'), end_ms: Date.parse('2026-06-20T00:00:00.000Z'),
      duration_ms: 7 * 86400000, anchor_at: '2026-06-20T00:00:00.000Z', timezone: 'Etc/UTC',
      selected_date: '2026-06-19', civil_start_date: '2026-06-13', civil_end_date: '2026-06-19',
      intersecting_dates: ['2026-06-13', '2026-06-14', '2026-06-15', '2026-06-16', '2026-06-17', '2026-06-18', '2026-06-19']
    };

    await service.loadSensorHistoryWindow({
      query: { as_of: explicitWindow.end_at }, window: explicitWindow,
      tPaths: { terrarium: { id: 'primary', has_sensors: true } },
      referenceZoneId: 'ambient', includeEndBoundary: true
    });
    expect(readAll).toHaveBeenNthCalledWith(
      1, 'primary', explicitWindow.start_at, '2026-06-20T00:00:01.000Z', expect.any(Object)
    );
    expect(readAll).toHaveBeenNthCalledWith(
      2, 'ambient', explicitWindow.start_at, '2026-06-20T00:00:01.000Z', expect.any(Object)
    );
  });

  test('pi mode succeeds, filters widened range to exact bounds, and handles successful empty Pi', async () => {
    // Widened range may include samples before window start and at/after window end.
    // For 7d with asOf 2026-06-19T12:00:00Z: start is 2026-06-13T00:00:00Z and end is 2026-06-20T00:00:00Z.
    const rawPiRows = [
      { timestamp: '2026-06-12T23:59:59.000Z', probes: { BeforeWindow: { temp_c: 20 } } }, // Before start
      { timestamp: '2026-06-13T00:00:00.000Z', probes: { Canopy: { temp_c: 22 } } }, // Inside (start boundary)
      { timestamp: '2026-06-18T12:00:00.000Z', probes: { Canopy: { temp_c: 25 } } }, // Inside
      { timestamp: '2026-06-19T12:00:00.000Z', probes: { Canopy: { temp_c: 26 } } }, // Inside partial final day
      { timestamp: '2026-06-20T00:00:00.000Z', probes: { AtWindowEnd: { temp_c: 27 } } } // Exact end, excluded
    ];
    const rawAmbientRows = [
      { timestamp: '2026-06-18T10:00:00.000Z', probes: { Room: { temp_c: 19 } } }
    ];

    const fetchPiHistory = jest.fn()
      .mockResolvedValueOnce(rawPiRows)
      .mockResolvedValueOnce(rawAmbientRows);

    const service = createSensorsService(sensorDeps({
      selectedSource: 'pi',
      trendFetchPiHistoryRange: fetchPiHistory
    }));

    const result = await service.loadSensorHistoryWindow({
      query: { as_of: '2026-06-19T12:00:00.000Z', range: '7d' },
      tPaths: { terrarium: { id: 'primary', sensor_id: 'pi-primary', has_sensors: true } },
      referenceZoneId: 'ambient'
    });

    expect(result.source).toBe('pi_sensor_history');
    expect(result.metadata).toMatchObject({
      source_policy: 'pi_sensor_history',
      live_pi_available: true,
      ambient_available: true
    });
    // Exact bound filtering: only samples strictly in [start_ms, end_ms) are kept
    expect(result.terrariumHistory.rows).toHaveLength(3);
    expect(result.terrariumHistory.rows.map(r => r.timestamp)).toEqual([
      '2026-06-13T00:00:00.000Z',
      '2026-06-18T12:00:00.000Z',
      '2026-06-19T12:00:00.000Z'
    ]);
    expect(result.terrariumHistory.probe_series.map(series => series.recorded_label)).toEqual(['Canopy']);
    expect(fetchPiHistory).toHaveBeenCalledWith(
      'pi-primary',
      '2026-06-13T00:00:00',
      '2026-06-20T00:00:00'
    );

    // Successful empty Pi stays empty and produces NO_ROWS diagnostic
    const emptyPiService = createSensorsService(sensorDeps({
      selectedSource: 'pi',
      trendFetchPiHistoryRange: jest.fn().mockResolvedValue([])
    }));
    const emptyRes = await emptyPiService.loadSensorHistoryWindow({
      query: { as_of: '2026-06-19T12:00:00.000Z', range: '7d' },
      tPaths: { terrarium: { id: 'primary', has_sensors: true } }
    });
    expect(emptyRes.source).toBe('pi_sensor_history');
    expect(emptyRes.metadata.live_pi_available).toBe(true);
    expect(emptyRes.terrariumHistory.rows).toEqual([]);
    expect(emptyRes.diagnostics).toEqual([
      { code: 'NO_ROWS', message: 'No sensor rows found for requested window.' }
    ]);
  });

  test('Pi reports resolve recorded offsets and retain midnight coverage support in live and cached history', async () => {
    const asOf = '2026-06-20T00:00:00.000Z';
    const explicitWindow = {
      id: 'report-window', mode: 'evidence_load', range: '7d', range_days: 7, is_rolling: false,
      start_at: '2026-06-13T00:00:00.000Z', end_at: asOf,
      start_ms: Date.parse('2026-06-13T00:00:00.000Z'), end_ms: Date.parse(asOf),
      duration_ms: 7 * 86400000, anchor_at: asOf, timezone: 'Etc/UTC',
      selected_date: '2026-06-19', civil_start_date: '2026-06-13', civil_end_date: '2026-06-19',
      intersecting_dates: ['2026-06-13', '2026-06-14', '2026-06-15', '2026-06-16', '2026-06-17', '2026-06-18', '2026-06-19']
    };
    const startRow = { timestamp: '2026-06-12T12:00:00-12:00', probes: { Floor: { temp_c: 20 } } };
    const endpointRow = { timestamp: '2026-06-20T14:00:00+14:00', probes: { Canopy: { temp_c: 25 } } };
    const beforeRow = { timestamp: '2026-06-19T23:45:00.000Z', probes: { Canopy: { temp_c: 24 } } };
    const afterRow = { timestamp: '2026-06-19T12:01:00-12:00', probes: { Future: { temp_c: 27 } } };
    const fetchPi = jest.fn(async (_id, start, end) => [startRow, beforeRow, endpointRow, afterRow]
      .filter(row => row.timestamp >= start && row.timestamp < end));
    const piService = createSensorsService(sensorDeps({ selectedSource: 'pi', trendFetchPiHistoryRange: fetchPi }));

    const piReport = await piService.loadSensorHistoryWindow({
      query: { as_of: asOf, range: '7d' },
      window: explicitWindow,
      tPaths: { terrarium: { id: 'primary', sensor_id: 'pi-primary', has_sensors: true } },
      referenceZoneId: 'ambient',
      includeEndBoundary: true
    });
    const reportTimestamps = [startRow.timestamp, beforeRow.timestamp, endpointRow.timestamp];
    expect(piReport.terrariumHistory.rows.map(row => row.timestamp)).toEqual(reportTimestamps);
    expect(piReport.ambientHistory.rows.map(row => row.timestamp)).toEqual(reportTimestamps);

    const exclusiveRead = await piService.loadSensorHistoryWindow({
      query: { as_of: asOf, range: '7d' },
      window: explicitWindow,
      tPaths: { terrarium: { id: 'primary', sensor_id: 'pi-primary', has_sensors: true } },
      referenceZoneId: 'ambient'
    });
    expect(exclusiveRead.terrariumHistory.rows.map(row => row.timestamp)).toEqual([startRow.timestamp, beforeRow.timestamp]);

    const restoredDir = path.join(root, 'notes', 'restored', 'sensors');
    fs.mkdirSync(restoredDir, { recursive: true });
    fs.writeFileSync(path.join(restoredDir, '2026-06-12-sensors.jsonl'), JSON.stringify(startRow));
    fs.writeFileSync(path.join(restoredDir, '2026-06-19-sensors.jsonl'), `${JSON.stringify(beforeRow)}\n`);
    fs.writeFileSync(path.join(restoredDir, '2026-06-20-sensors.jsonl'), `${JSON.stringify(endpointRow)}\n`);
    const restoredService = createSensorsService(sensorDeps());
    const restored = await restoredService.loadSensorHistoryWindow({
      query: { as_of: asOf, range: '7d' },
      window: explicitWindow,
      tPaths: { terrarium: { id: 'restored', has_sensors: false } },
      includeEndBoundary: true
    });
    expect(restored.terrariumHistory.rows.map(row => row.timestamp)).toEqual(reportTimestamps);
    expect(restored.metadata.cache_expected_days).toBe(7);
    expect(restored.metadata.cache_days).toBe(2);

    const demoDir = path.join(root, 'demo-endpoint-cache');
    fs.mkdirSync(demoDir, { recursive: true });
    fs.writeFileSync(path.join(demoDir, '2026-06-19-sensors.jsonl'), `${JSON.stringify(beforeRow)}\n`);
    fs.writeFileSync(path.join(demoDir, '2026-06-20-sensors.jsonl'), `${JSON.stringify(endpointRow)}\n`);
    const demo = await restoredService.loadSensorHistoryWindow({
      query: { as_of: asOf, range: '7d' },
      window: explicitWindow,
      tPaths: { demo: true, sensorsDir: demoDir, terrarium: { id: 'demo-arcadia', has_sensors: true } },
      includeEndBoundary: true
    });
    expect(demo.terrariumHistory.rows.map(row => row.timestamp)).toEqual([beforeRow.timestamp, endpointRow.timestamp]);
    expect(demo.metadata.cache_expected_days).toBe(7);
    expect(demo.metadata.cache_days).toBe(1);
  });

});
