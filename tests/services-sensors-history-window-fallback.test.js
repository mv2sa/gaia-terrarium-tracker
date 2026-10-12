'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createSensorsService } = require('../lib/services/sensors');
const { createTrendWindowResolver } = require('../lib/trend-window');
const { CONTRACT_VERSION_V2 } = require('../lib/sensor-series-adapters');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'services-sensors-history-window-fallback-'));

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

describe('sensors service loadSensorHistoryWindow fallback and diagnostics', () => {

  test('reports malformed Pi timestamps once at source level', async () => {
    const service = createSensorsService(sensorDeps({
      selectedSource: 'pi',
      trendFetchPiHistoryRange: jest.fn().mockResolvedValue([
        { timestamp: 'not-a-time', probes: { Upper: { temp_c: 24 } } },
        { timestamp: '2026-06-18T10:00:00.000Z', probes: { Upper: { temp_c: 25 } } }
      ])
    }));
    const result = await service.loadSensorHistoryWindow({
      query: { as_of: '2026-06-19T12:00:00.000Z', range: '7d' },
      tPaths: { terrarium: { id: 'primary', has_sensors: true } }
    });
    expect(result.diagnostics).toContainEqual({
      code: 'TIMESTAMP_PARSE_FAILURE',
      message: 'Sensor rows with invalid timestamps were excluded.'
    });
    expect(result.terrariumHistory.rows).toHaveLength(1);
  });

  test('accepts numeric epoch timestamps without a parse-failure diagnostic', async () => {
    const timestamp = Date.parse('2026-06-18T10:00:00.000Z');
    const service = createSensorsService(sensorDeps({
      selectedSource: 'pi',
      trendFetchPiHistoryRange: jest.fn().mockResolvedValue([
        { timestamp, probes: { Upper: { temp_c: 25 } } }
      ])
    }));
    const result = await service.loadSensorHistoryWindow({
      query: { as_of: '2026-06-19T12:00:00.000Z', range: '7d' },
      tPaths: { terrarium: { id: 'primary', has_sensors: true } }
    });
    expect(result.diagnostics).not.toContainEqual(expect.objectContaining({ code: 'TIMESTAMP_PARSE_FAILURE' }));
    expect(result.terrariumHistory.rows).toHaveLength(1);
  });

  test('pi mode falls back to scoped restored cache on live failure and emits typed diagnostics', async () => {
    const terrDir = path.join(root, 'notes', 'primary', 'sensors');
    const ambientDir = path.join(root, 'notes', 'ambient', 'sensors');
    fs.mkdirSync(terrDir, { recursive: true });
    fs.mkdirSync(ambientDir, { recursive: true });

    // Write 1 day out of 7 expected days (partial cache)
    fs.writeFileSync(
      path.join(terrDir, '2026-06-18-sensors.jsonl'),
      JSON.stringify({ timestamp: 'bad-cache-time', probes: { Canopy: { temp_c: 23 } } }) + '\n' +
      JSON.stringify({ timestamp: '2026-06-18T10:00:00.000Z', probes: { Canopy: { temp_c: 24 } } }) + '\n'
    );
    fs.writeFileSync(
      path.join(ambientDir, '2026-06-18-sensors.jsonl'),
      JSON.stringify({ timestamp: '2026-06-18T10:00:00.000Z', probes: { Room: { temp_c: 20 } } }) + '\n'
    );

    const failingPiService = createSensorsService(sensorDeps({
      selectedSource: 'pi',
      trendFetchPiHistoryRange: jest.fn().mockRejectedValue(new Error('Network connection timeout'))
    }));

    const result = await failingPiService.loadSensorHistoryWindow({
      query: { as_of: '2026-06-19T12:00:00.000Z', range: '7d' },
      tPaths: { terrarium: { id: 'primary', has_sensors: true } },
      referenceZoneId: 'ambient'
    });

    expect(result.source).toBe('restored_sensor_cache');
    expect(result.metadata).toMatchObject({
      source_policy: 'restored_sensor_cache',
      live_pi_unavailable: true,
      cache_available: true,
      cache_partial: true,
      ambient_available: true
    });
    expect(result.metadata.live_pi_error).toBe('SENSOR_HISTORY_UNAVAILABLE');
    expect(JSON.stringify(result)).not.toContain('Network connection timeout');
    expect(result.diagnostics).toEqual([
      { code: 'LIVE_PI_UNAVAILABLE', message: 'Live Pi sensor history fetch failed; using cached telemetry.' },
      { code: 'PARTIAL_CACHE', message: 'Sensor cache is partial for requested window.' },
      { code: 'TIMESTAMP_PARSE_FAILURE', message: 'Sensor rows with invalid timestamps were excluded.' }
    ]);
    expect(result.terrariumHistory.rows).toHaveLength(1);

    // If cache is not available, Pi failure throws 503
    fs.rmSync(terrDir, { recursive: true, force: true });
    await expect(failingPiService.loadSensorHistoryWindow({
      query: { as_of: '2026-06-19T12:00:00.000Z', range: '7d' },
      tPaths: { terrarium: { id: 'primary', has_sensors: true } }
    })).rejects.toMatchObject({
      code: 'SENSOR_HISTORY_UNAVAILABLE',
      status: 503
    });
  });

  test('loadSensorHistoryWindow supports explicit window argument and ambient failure tolerance in Pi mode', async () => {
    const resolver = createTrendWindowResolver({ timezone: 'Etc/UTC', now: () => Date.parse('2026-06-19T12:00:00.000Z') });
    const explicitWindow = resolver.resolve({ range: '1d', asOf: '2026-06-19T12:00:00.000Z' });

    const fetchPiHistory = jest.fn()
      .mockResolvedValueOnce([{ timestamp: '2026-06-19T06:00:00.000Z', probes: { Canopy: { temp_c: 23 } } }])
      .mockRejectedValueOnce(new Error('Ambient Pi probe unreachable'));

    const service = createSensorsService(sensorDeps({
      selectedSource: 'pi',
      trendFetchPiHistoryRange: fetchPiHistory
    }));

    const result = await service.loadSensorHistoryWindow({
      query: { as_of: '2026-06-19T12:00:00.000Z' },
      window: explicitWindow,
      tPaths: { terrarium: { id: 'primary', has_sensors: true } },
      referenceZoneId: 'ambient'
    });

    expect(result.window.id).toBe(explicitWindow.id);
    expect(result.source).toBe('pi_sensor_history');
    expect(result.metadata.ambient_available).toBe(false);
    expect(result.ambientHistory.rows).toEqual([]);
    expect(result.terrariumHistory.rows).toHaveLength(1);
  });

  test('compileSensorTrendWindow handles unavailable comparison window and demo partial cache', async () => {
    const resolver = createTrendWindowResolver({ timezone: 'Etc/UTC', now: () => Date.parse('2026-06-19T12:00:00.000Z') });
    const service = createSensorsService(sensorDeps({ trendWindowResolver: resolver }));

    // Demo with partial cache
    const demoDir = path.join(root, 'demo-partial');
    fs.mkdirSync(demoDir, { recursive: true });
    fs.writeFileSync(
      path.join(demoDir, '2026-06-18-sensors.jsonl'),
      JSON.stringify({ timestamp: '2026-06-18T10:00:00.000Z', probes: { Canopy: { temp_c: 24 } } }) + '\n'
    );
    const demoRes = await service.loadSensorHistoryWindow({
      query: { as_of: '2026-06-19T12:00:00.000Z', range: '7d' },
      tPaths: { demo: true, sensorsDir: demoDir, terrarium: { id: 'demo-arcadia', has_sensors: true } }
    });
    expect(demoRes.metadata.cache_partial).toBe(true);
    expect(demoRes.diagnostics).toContainEqual({
      code: 'PARTIAL_CACHE',
      message: 'Sensor cache is partial for requested window.'
    });

    // compileSensorTrendWindow with comparison where comparison window has no sensors / cache
    const terrDir = service.sensorCacheDirForTerrariumId('secondary');
    fs.mkdirSync(terrDir, { recursive: true });
    // Write only for primary window (2026-06-19)
    fs.writeFileSync(
      path.join(terrDir, '2026-06-19-sensors.jsonl'),
      JSON.stringify({ timestamp: '2026-06-19T06:00:00.000Z', probes: { Canopy: { temp_c: 24 } } }) + '\n'
    );

    const trendService = createSensorsService(sensorDeps({
      selectedSource: 'pi'
    }));
    const trendRes = await trendService.compileSensorTrendWindow({
      query: { as_of: '2026-06-19T12:00:00.000Z', range: '1d', comparison: 'previous_day' },
      tPaths: { terrarium: { id: 'secondary', has_sensors: false } },
      referenceZoneId: 'ambient',
      isReferenceZone: () => false
    });
    expect(trendRes.metadata.source_policy).toBe('restored_sensor_cache');
    expect(trendRes.comparison).toBeDefined();
    expect(trendRes.comparison.metadata.available).toBe(false);

    // camelCase asOf query parameter support
    const asOfCamel = await service.loadSensorHistoryWindow({
      query: { asOf: '2026-06-19T12:00:00.000Z', range: '1d' },
      tPaths: { terrarium: { id: 'primary', has_sensors: false } }
    });
    expect(asOfCamel.window).toBeDefined();
  });

  test('resolves cache timestamps from ts and observed_at_utc fallback fields', async () => {
    const service = createSensorsService(sensorDeps());
    const terrDir = service.sensorCacheDirForTerrariumId('secondary');
    fs.mkdirSync(terrDir, { recursive: true });
    fs.writeFileSync(
      path.join(terrDir, '2026-06-18-sensors.jsonl'),
      JSON.stringify({ ts: '2026-06-18T08:00:00.000Z', probes: { Upper: { temp_c: 22 } } }) + '\n' +
      JSON.stringify({ observed_at_utc: '2026-06-18T09:00:00.000Z', probes: { Lower: { temp_c: 23 } } }) + '\n'
    );

    const result = await service.loadSensorHistoryWindow({
      query: { as_of: '2026-06-19T12:00:00.000Z', range: '7d' },
      tPaths: { terrarium: { id: 'secondary', has_sensors: false } },
      referenceZoneId: 'ambient'
    });

    expect(result.source).toBe('restored_sensor_cache');
    expect(result.terrariumHistory.rows.map(row => row.timestamp)).toEqual([
      '2026-06-18T08:00:00.000Z',
      '2026-06-18T09:00:00.000Z'
    ]);
  });

  test('normalizes a v2 envelope missing probe_series and rows fields', async () => {
    const service = createSensorsService(sensorDeps({
      selectedSource: 'server',
      trendFetchAllCanonicalHistory: jest.fn()
        .mockResolvedValueOnce({ contract_version: CONTRACT_VERSION_V2 })
        .mockResolvedValueOnce({ contract_version: CONTRACT_VERSION_V2, probe_series: [], rows: [] }),
      logicalSeriesResolver: { resolveDescriptor: () => ({ series_id: 's1', name: 'A' }) }
    }));

    const result = await service.loadSensorHistoryWindow({
      query: { as_of: '2026-06-19T12:00:00.000Z', range: '7d' },
      tPaths: { terrarium: { id: 'primary', has_sensors: true } },
      referenceZoneId: 'ambient'
    });

    expect(result.source).toBe('server_sensor_authority');
    expect(result.terrariumHistory.probe_series).toEqual([]);
    expect(result.terrariumHistory.rows).toEqual([]);
    expect(result.diagnostics).toEqual([
      { code: 'NO_ROWS', message: 'No sensor rows found for requested window.' }
    ]);
  });

  test('pi mode uses the internal fetchPiHistoryRange when no trend fetch is injected', async () => {
    const piClient = {
      getJson: jest.fn().mockResolvedValue([
        { timestamp: '2026-06-18T10:00:00.000Z', probes: { Upper: { temp_c: 22 } } }
      ])
    };
    const service = createSensorsService(sensorDeps({ selectedSource: 'pi', piClient }));

    const result = await service.loadSensorHistoryWindow({
      query: { as_of: '2026-06-19T12:00:00.000Z', range: '7d' },
      tPaths: { terrarium: { id: 'primary', has_sensors: true } },
      referenceZoneId: 'ambient'
    });

    expect(result.source).toBe('pi_sensor_history');
    expect(result.terrariumHistory.rows).toHaveLength(1);
    expect(piClient.getJson).toHaveBeenCalled();
  });

  test('pi mode falls back to sensor_id or id when getSensorTerrariumParam is unavailable', async () => {
    const fetchPi = jest.fn().mockResolvedValue([
      { timestamp: '2026-06-18T10:00:00.000Z', probes: { Upper: { temp_c: 22 } } }
    ]);
    const service = createSensorsService(sensorDeps({
      selectedSource: 'pi',
      trendFetchPiHistoryRange: fetchPi,
      getSensorTerrariumParam: null
    }));

    await service.loadSensorHistoryWindow({
      query: { as_of: '2026-06-19T12:00:00.000Z', range: '7d' },
      tPaths: { terrarium: { id: 'primary', sensor_id: 'pi-primary', has_sensors: true } },
      referenceZoneId: 'ambient'
    });
    expect(fetchPi).toHaveBeenCalledWith('pi-primary', expect.any(String), expect.any(String));

    await service.loadSensorHistoryWindow({
      query: { as_of: '2026-06-19T12:00:00.000Z', range: '7d' },
      tPaths: { terrarium: { id: 'secondary', has_sensors: true } },
      referenceZoneId: 'ambient'
    });
    expect(fetchPi).toHaveBeenCalledWith('secondary', expect.any(String), expect.any(String));
  });

  test('pi failure without cache surfaces a coded source error', async () => {
    const service = createSensorsService(sensorDeps({
      selectedSource: 'pi',
      trendFetchPiHistoryRange: jest.fn().mockRejectedValue(Object.assign(new Error('Pi auth failed'), { code: 'PI_AUTH' }))
    }));

    await expect(service.loadSensorHistoryWindow({
      query: { as_of: '2026-06-19T12:00:00.000Z', range: '7d' },
      tPaths: { terrarium: { id: 'primary', has_sensors: true } }
    })).rejects.toMatchObject({ code: 'PI_AUTH', status: 503 });
  });

  test('does not convert Pi normalization failures into cache fallback', async () => {
    const terrDir = path.join(root, 'notes', 'primary', 'sensors');
    fs.mkdirSync(terrDir, { recursive: true });
    fs.writeFileSync(
      path.join(terrDir, '2026-06-18-sensors.jsonl'),
      JSON.stringify({ timestamp: '2026-06-18T10:00:00.000Z', probes: { Cached: { temp_c: 21 } } }) + '\n'
    );
    const resolutionError = Object.assign(new Error('logical identity mismatch'), {
      code: 'SENSOR_LOGICAL_SERIES_UNRESOLVED'
    });
    const service = createSensorsService(sensorDeps({
      selectedSource: 'pi',
      trendFetchPiHistoryRange: jest.fn().mockResolvedValue([
        { timestamp: '2026-06-18T11:00:00.000Z', probes: { Live: { temp_c: 24 } } }
      ]),
      logicalSeriesResolver: { resolveDescriptor: jest.fn(() => { throw resolutionError; }) }
    }));

    await expect(service.loadSensorHistoryWindow({
      query: { as_of: '2026-06-19T12:00:00.000Z', range: '7d' },
      tPaths: { terrarium: { id: 'primary', has_sensors: true } }
    })).rejects.toBe(resolutionError);
  });

  test('pi failure with a message-less error falls back to a safe message', async () => {
    const service = createSensorsService(sensorDeps({
      selectedSource: 'pi',
      trendFetchPiHistoryRange: jest.fn().mockRejectedValue(new Error(''))
    }));

    await expect(service.loadSensorHistoryWindow({
      query: { as_of: '2026-06-19T12:00:00.000Z', range: '7d' },
      tPaths: { terrarium: { id: 'primary', has_sensors: true } }
    })).rejects.toMatchObject({
      code: 'SENSOR_HISTORY_UNAVAILABLE',
      message: 'Sensor history is unavailable.',
      status: 503
    });
  });

  test('cache fallback preserves only a safe SENSOR error code', async () => {
    const terrDir = path.join(root, 'notes', 'coded', 'sensors');
    fs.mkdirSync(terrDir, { recursive: true });
    fs.writeFileSync(
      path.join(terrDir, '2026-06-18-sensors.jsonl'),
      JSON.stringify({ timestamp: '2026-06-18T10:00:00.000Z', probes: { Upper: { temp_c: 24 } } }) + '\n'
    );
    const service = createSensorsService(sensorDeps({
      selectedSource: 'pi',
      trendFetchPiHistoryRange: jest.fn().mockRejectedValue(
        Object.assign(new Error('private host detail'), { code: 'SENSOR_HISTORY_TIMEOUT' })
      )
    }));

    const result = await service.loadSensorHistoryWindow({
      query: { as_of: '2026-06-19T12:00:00.000Z', range: '7d' },
      tPaths: { terrarium: { id: 'coded', has_sensors: true } }
    });
    expect(result.metadata.live_pi_error).toBe('SENSOR_HISTORY_TIMEOUT');
    expect(JSON.stringify(result)).not.toContain('private host detail');
  });

  test('pi fallback with a complete cache does not flag a partial cache', async () => {
    const terrDir = path.join(root, 'notes', 'full', 'sensors');
    fs.mkdirSync(terrDir, { recursive: true });
    for (const date of ['2026-06-13', '2026-06-14', '2026-06-15', '2026-06-16', '2026-06-17', '2026-06-18', '2026-06-19']) {
      fs.writeFileSync(
        path.join(terrDir, `${date}-sensors.jsonl`),
        JSON.stringify({ timestamp: `${date}T06:00:00.000Z`, probes: { Upper: { temp_c: 24 } } }) + '\n'
      );
    }

    const service = createSensorsService(sensorDeps({
      selectedSource: 'pi',
      trendFetchPiHistoryRange: jest.fn().mockRejectedValue(new Error('offline'))
    }));

    const result = await service.loadSensorHistoryWindow({
      query: { as_of: '2026-06-19T12:00:00.000Z', range: '7d' },
      tPaths: { terrarium: { id: 'full', has_sensors: true } },
      referenceZoneId: 'ambient'
    });

    expect(result.source).toBe('restored_sensor_cache');
    expect(result.metadata.cache_partial).toBe(false);
    expect(result.diagnostics).toEqual([
      { code: 'LIVE_PI_UNAVAILABLE', message: 'Live Pi sensor history fetch failed; using cached telemetry.' }
    ]);
  });

  test('validates as_of when called without query or tPaths', async () => {
    const service = createSensorsService(sensorDeps());
    await expect(service.loadSensorHistoryWindow({})).rejects.toMatchObject({
      code: 'INVALID_AS_OF',
      status: 400
    });
  });
});
