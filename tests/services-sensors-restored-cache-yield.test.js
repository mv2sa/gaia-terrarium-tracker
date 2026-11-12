'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createSensorsService } = require('../lib/services/sensors');
const { createTrendWindowResolver } = require('../lib/trend-window');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'services-sensors-restored-cache-'));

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

describe('sensors service loadRestoredCacheWindowAsync and yield pathways', () => {
  test('demo session cache with async yield loop, partial cache, and invalid timestamps', async () => {
    const service = createSensorsService(sensorDeps());
    const demoDir = path.join(root, 'demo-cache');
    fs.mkdirSync(demoDir, { recursive: true });

    // Partial cache (1 day out of 7), with one invalid timestamp row and one valid row
    fs.writeFileSync(
      path.join(demoDir, '2026-06-18-sensors.jsonl'),
      JSON.stringify({ timestamp: 'bad-timestamp', readings: { Canopy: { temp_c: 24 } } }) + '\n' +
      JSON.stringify({ timestamp: '2026-06-18T10:00:00.000Z', readings: { Canopy: { temp_c: 25, humidity_pct: 60 } } }) + '\n'
    );

    let yieldCount = 0;
    const yieldEventLoop = jest.fn(async () => { yieldCount++; });

    const asyncResult = await service.loadSensorHistoryWindow({
      query: { as_of: '2026-06-19T12:00:00.000Z', range: '7d' },
      tPaths: { demo: true, sensorsDir: demoDir, terrarium: { id: 'demo-terrarium', has_sensors: true } },
      yieldEventLoop
    });

    expect(yieldCount).toBeGreaterThan(0);
    expect(asyncResult.source).toBe('demo_session_cache');
    expect(asyncResult.metadata.source_policy).toBe('demo_session_cache');
    expect(asyncResult.metadata.cache_partial).toBe(true);
    expect(asyncResult.metadata.ambient_acquisition).toEqual({ source_id: null, status: 'not_acquired' });
    expect(asyncResult.diagnostics).toEqual(expect.arrayContaining([
      { code: 'PARTIAL_CACHE', message: 'Sensor cache is partial for requested window.' },
      { code: 'TIMESTAMP_PARSE_FAILURE', message: 'Sensor rows with invalid timestamps were excluded.' }
    ]));
    expect(asyncResult.terrariumHistory.source_exclusion_provenance).toEqual(expect.arrayContaining([
      expect.objectContaining({
        reason: 'unparseable_time',
        scope: { type: 'report' },
        count: 1,
        source_stage: 'demo_session_cache'
      })
    ]));
    expect(asyncResult.ambientHistory.rows).toEqual([]);

    // Sync vs async parity on the exact same demo cache input
    const syncResult = await service.loadSensorHistoryWindow({
      query: { as_of: '2026-06-19T12:00:00.000Z', range: '7d' },
      tPaths: { demo: true, sensorsDir: demoDir, terrarium: { id: 'demo-terrarium', has_sensors: true } }
    });
    expect(asyncResult.source).toBe(syncResult.source);
    expect(asyncResult.metadata).toEqual(syncResult.metadata);
    expect(asyncResult.diagnostics).toEqual(syncResult.diagnostics);
    expect(asyncResult.terrariumHistory.rows).toEqual(syncResult.terrariumHistory.rows);
  });

  test('demo session cache with empty/unavailable cache emits NO_SENSOR_HISTORY', async () => {
    const service = createSensorsService(sensorDeps());
    const emptyDemoDir = path.join(root, 'demo-empty');
    fs.mkdirSync(emptyDemoDir, { recursive: true });

    let yieldCount = 0;
    const asyncResult = await service.loadSensorHistoryWindow({
      query: { as_of: '2026-06-19T12:00:00.000Z', range: '7d' },
      tPaths: { demo: true, sensorsDir: emptyDemoDir, terrarium: { id: 'demo-empty-terrarium', has_sensors: true } },
      yieldEventLoop: async () => { yieldCount++; }
    });

    expect(asyncResult.source).toBe('demo_session_cache');
    expect(asyncResult.diagnostics).toContainEqual({
      code: 'NO_SENSOR_HISTORY',
      message: 'No sensor history in demo session cache.'
    });
    expect(asyncResult.terrariumHistory.rows).toEqual([]);
  });

  test('non-demo restored cache with has_sensors: false, ambient reference present vs absent, and yieldEventLoop', async () => {
    const service = createSensorsService(sensorDeps({ selectedSource: 'pi' }));
    const terrDir = service.sensorCacheDirForTerrariumId('no-sensor-encl');
    const ambientDir = service.sensorCacheDirForTerrariumId('ambient-room');
    fs.mkdirSync(terrDir, { recursive: true });
    fs.mkdirSync(ambientDir, { recursive: true });

    fs.writeFileSync(
      path.join(terrDir, '2026-06-19-sensors.jsonl'),
      JSON.stringify({ timestamp: '2026-06-19T10:00:00.000Z', readings: { probe1: { temp_c: 24, humidity_pct: 55 } } }) + '\n'
    );
    fs.writeFileSync(
      path.join(ambientDir, '2026-06-19-sensors.jsonl'),
      JSON.stringify({ timestamp: '2026-06-19T10:00:00.000Z', readings: { room: { temp_c: 21, humidity_pct: 45 } } }) + '\n'
    );

    let yieldCount = 0;
    // 1. With referenceZoneId present
    const withRef = await service.loadSensorHistoryWindow({
      query: { as_of: '2026-06-20T12:00:00.000Z', date: '2026-06-19', range: '1d' },
      tPaths: { terrarium: { id: 'no-sensor-encl', has_sensors: false } },
      referenceZoneId: 'ambient-room',
      yieldEventLoop: async () => { yieldCount++; }
    });

    expect(yieldCount).toBeGreaterThan(0);
    expect(withRef.source).toBe('restored_sensor_cache');
    expect(withRef.metadata.source_policy).toBe('restored_sensor_cache');
    expect(withRef.metadata.ambient_acquisition.source_id).toBe('ambient-room');
    expect(withRef.metadata.ambient_acquisition.status).toBe('available');
    expect(withRef.terrariumHistory.rows).toHaveLength(1);
    expect(withRef.ambientHistory.rows).toHaveLength(1);

    // 2. Without referenceZone (includeReference: false -> !refZoneId on lines 739, 742)
    const withoutRef = await service.loadSensorHistoryWindow({
      query: { as_of: '2026-06-20T12:00:00.000Z', date: '2026-06-19', range: '1d' },
      tPaths: { terrarium: { id: 'no-sensor-encl', has_sensors: false } },
      includeReference: false,
      yieldEventLoop: async () => {}
    });
    expect(withoutRef.metadata.ambient_acquisition).toEqual({ source_id: null, status: 'not_acquired' });

    // 3. Full cache without partial diagnostic
    expect(withRef.diagnostics.some(d => d.code === 'PARTIAL_CACHE')).toBe(false);
  });

  test('loadPiOrCacheWindow multi-batch invalidTimestampCountAsync yield loop (lines 495-496)', async () => {
    // Generate > 1000 rows so that invalidTimestampCountAsync loops through while (!res.done) with batchSize = 1000
    const manyRows = [];
    const baseTime = Date.parse('2026-06-18T00:00:00.000Z');
    for (let i = 0; i < 1005; i++) {
      manyRows.push({
        timestamp: new Date(baseTime + i * 60000).toISOString(),
        probes: { Upper: { temp_c: 24 } }
      });
    }

    const piService = createSensorsService(sensorDeps({
      selectedSource: 'pi',
      trendFetchPiHistoryRange: jest.fn().mockResolvedValue(manyRows)
    }));

    let yieldCount = 0;
    const result = await piService.loadSensorHistoryWindow({
      query: { as_of: '2026-06-19T12:00:00.000Z', range: '2d' },
      tPaths: { terrarium: { id: 'primary', has_sensors: true } },
      yieldEventLoop: async () => { yieldCount++; }
    });

    expect(result.source).toBe('pi_sensor_history');
    expect(yieldCount).toBeGreaterThan(0);
    const withoutYield = await piService.loadSensorHistoryWindow({
      query: { as_of: '2026-06-19T12:00:00.000Z', range: '2d' },
      tPaths: { terrarium: { id: 'primary', has_sensors: true } }
    });
    expect(withoutYield).toEqual(result);
  });

  test('loadServerWindow ambient failure progress notification (line 635)', async () => {
    const fakeReadAll = jest.fn(async (terrariumId) => {
      if (terrariumId === 'ref-zone') {
        throw new Error('Server ambient reference failure');
      }
      return {
        contract_version: 'sensor-telemetry-v2',
        probe_series: [{ series_id: 'p1', recorded_label: 'p1' }],
        rows: [{ timestamp: '2026-06-18T10:00:00Z', readings: { p1: { temp_c: 24 } } }]
      };
    });

    const serverService = createSensorsService(sensorDeps({
      selectedSource: 'server',
      trendFetchAllCanonicalHistory: fakeReadAll
    }));

    const progressCalls = [];
    const onProgress = payload => progressCalls.push(payload);

    const result = await serverService.loadSensorHistoryWindow({
      query: { as_of: '2026-06-19T12:00:00.000Z', range: '1d' },
      tPaths: { terrarium: { id: 'server-encl', has_sensors: true } },
      referenceZoneId: 'ref-zone',
      includeReference: true,
      onProgress
    });

    expect(result.metadata.ambient_acquisition.status).toBe('unavailable');
    const refFail = progressCalls.find(c => c.target === 'reference' && c.failed === true);
    expect(refFail).toBeDefined();
    expect(refFail.hasMore).toBe(false);
  });

  test('server mode loadCanonicalWindow with V2 envelope, provenance, and yieldEventLoop (lines 582-592)', async () => {
    const v2ServerEnvelope = {
      contract_version: 'sensor-telemetry-v2',
      probe_series: [{ series_id: 'p1', recorded_label: 'p1' }],
      rows: [{ timestamp: '2026-06-18T10:00:00Z', readings: { p1: { temp_c: 24 } } }],
      source_exclusion_provenance: [
        { reason: 'heater_active', count: 1, scope: { type: 'report' } }
      ]
    };

    const serverService = createSensorsService(sensorDeps({
      selectedSource: 'server',
      trendFetchAllCanonicalHistory: jest.fn().mockResolvedValue(v2ServerEnvelope)
    }));

    let yieldCount = 0;
    const res = await serverService.loadSensorHistoryWindow({
      query: { as_of: '2026-06-19T12:00:00.000Z', range: '1d' },
      tPaths: { terrarium: { id: 'server-tank', has_sensors: true } },
      yieldEventLoop: async () => { yieldCount++; }
    });

    expect(res.source).toBe('server_sensor_authority');
    expect(res.terrariumHistory.source_exclusion_provenance).toHaveLength(1);
    expect(yieldCount).toBeGreaterThan(0);

    // V2 envelope with missing probe_series and non-array rows fallback (lines 586-587)
    const emptyV2Server = {
      contract_version: 'sensor-telemetry-v2',
      probe_series: null,
      rows: null
    };
    const emptyServerService = createSensorsService(sensorDeps({
      selectedSource: 'server',
      trendFetchAllCanonicalHistory: jest.fn().mockResolvedValue(emptyV2Server)
    }));
    const resEmptyV2 = await emptyServerService.loadSensorHistoryWindow({
      query: { as_of: '2026-06-19T12:00:00.000Z', range: '1d' },
      tPaths: { terrarium: { id: 'server-tank', has_sensors: true } },
      yieldEventLoop: async () => {}
    });
    expect(resEmptyV2.terrariumHistory.probe_series).toEqual([]);
    expect(resEmptyV2.terrariumHistory.rows).toEqual([]);
  });
});
