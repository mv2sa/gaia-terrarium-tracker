'use strict';

const express = require('express');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const request = require('supertest');
const { createSensorsRouter } = require('../routes/sensors');
const { createSensorTrendsRouter } = require('../routes/sensor-trends');
const { createSensorsService } = require('../lib/services/sensors');
const { createTrendWindowResolver } = require('../lib/trend-window');
const { piOfflinePayload } = require('../lib/pi-fetch');
const { waitForAllStarted } = require('../lib/runtime-fanout');

const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'routes-sensors-trends-'));
const defaultTPaths = {
  terrariumId: 'primary',
  terrarium: { id: 'primary', sensor_id: 'pi-primary', has_sensors: true },
  observationsDir: path.join(testDir, 'primary', 'observations'),
  baselineJsonFile: path.join(testDir, 'primary', 'enclosure_baseline.json'),
  sensorsDir: path.join(testDir, 'primary', 'sensors')
};

function cleanTestDir() {
  fs.rmSync(testDir, { recursive: true, force: true });
}

function mounted(router, { tPaths = defaultTPaths, parseJson = true } = {}) {
  const app = express();
  if (parseJson) app.use(express.json());
  app.use((req, res, next) => {
    req.tPaths = typeof tPaths === 'function' ? tPaths(req) : tPaths;
    next();
  });
  app.use(router);
  return request(app);
}

function logger() {
  return { error: jest.fn(), log: jest.fn() };
}

function localDate(date) {
  const value = date || new Date('2026-06-19T12:00:00');
  const pad = n => String(n).padStart(2, '0');
  return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`;
}

function isValidTrendDate(dateStr) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateStr || ''))) return false;
  const parsed = new Date(`${dateStr}T12:00:00`);
  return !Number.isNaN(parsed.getTime()) && localDate(parsed) === dateStr;
}

function normalizeRange(range) {
  const value = String(range || '30d').toLowerCase();
  return ['1d', '24h', '7d', '30d', '90d', '1y', '2y'].includes(value)
    ? (value === '24h' ? '1d' : value)
    : '30d';
}

function rangeDays(range) {
  return { '1d': 1, '7d': 7, '30d': 30, '90d': 90, '1y': 365, '2y': 730 }[normalizeRange(range)];
}

function sensorsDeps(overrides = {}) {
  return {
    fs,
    path,
    piClient: {
      getJson: jest.fn(async () => ({ ok: true })),
      putJson: jest.fn(async (url, body) => ({ saved: body })),
      postJson: jest.fn(async (url, body) => ({ checked: body }))
    },
    sensorsService: { checkHistoryPresence: jest.fn(async body => ({ probes: body.probes || [] })) },
    piOfflinePayload,
    getSensorTerrariumParam: jest.fn(terrarium => terrarium.sensor_id || terrarium.id),
    writeSensorLogAtomic: jest.fn((filePath, records) => {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, records.map(row => JSON.stringify(row)).join('\n') + '\n', 'utf8');
    }),
    logger: logger(),
    ...overrides
  };
}

function sensorTrendPayload(rows, ambientRows, { range } = {}) {
  return {
    range,
    aggregation: 'daily averages',
    source: 'sensor_telemetry',
    buckets: [{ rows: rows.length, ambient: ambientRows.length }],
    metadata: { range_days: rangeDays(range), source_policy: 'pi_sensor_history' }
  };
}

function sensorTrendsDeps(overrides = {}) {
  return {
    waitForAllStarted,
    normalizeRange,
    rangeDays,
    isValidTrendDate,
    readSensorCacheRange: jest.fn(() => ({ rows: [], expectedDays: 7, daysWithRows: 0, available: false })),
    readSensorCacheRangeForTerrariumId: jest.fn(() => ({ rows: [], expectedDays: 7, daysWithRows: 0, available: false })),
    referenceZoneId: 'ambient',
    isReferenceZone: jest.fn(terrarium => !!terrarium && (terrarium.id === 'ambient' || terrarium.role === 'reference')),
    aggregateSensorTrends: jest.fn(sensorTrendPayload),
    addSensorCacheMetadata: jest.fn((payload, cacheInfo, ambientCacheInfo, extra = {}) => ({
      ...payload,
      metadata: {
        ...(payload.metadata || {}),
        source_policy: extra.sourcePolicy || 'local_sensor_cache',
        source_detail: extra.sourceDetail || 'restored_local_cache',
        cache_available: cacheInfo.available === true,
        cache_days: cacheInfo.daysWithRows,
        cache_expected_days: cacheInfo.expectedDays,
        live_pi_unavailable: extra.livePiUnavailable === true,
        live_pi_error: extra.livePiError || null,
        ambient_available: ambientCacheInfo.available === true
      }
    })),
    formatLocalDateTime: jest.fn(date => localDate(date) + `T${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}:${String(date.getSeconds()).padStart(2, '0')}`),
    fetchPiHistoryRange: jest.fn(async terrarium => [{ terrarium }]),
    getSensorTerrariumParam: jest.fn(terrarium => terrarium.sensor_id || terrarium.id),
    piOfflinePayload,
    logger: logger(),
    ...overrides
  };
}

beforeEach(() => {
  cleanTestDir();
  fs.mkdirSync(testDir, { recursive: true });
});

afterAll(() => {
  cleanTestDir();
});

describe('v2 period isolation', () => {
  const query = { format: 'v2', range: '7d', date: '2026-03-11', as_of: '2026-03-12T15:04:00Z' };
  const reading = { timestamp: '2026-03-10T01:00:00Z', probes: { Upper: { temp_c: 25.25 } } };
  function requestWindow(read) {
    const sensorsService = createSensorsService({
      fs, path, notesDir: testDir, terrariumIdPattern: /^[a-z0-9_-]+$/,
      trendWindowResolver: createTrendWindowResolver({ timezone: 'America/Los_Angeles' }),
      trendFetchPiHistoryRange: read
    });
    return mounted(createSensorTrendsRouter(sensorTrendsDeps({ sensorsService, referenceZoneId: null })))
      .get('/api/sensor-trends').query(query);
  }

  test('only reports partial cache coverage when serving cached telemetry', async () => {
    fs.mkdirSync(defaultTPaths.sensorsDir, { recursive: true });
    fs.writeFileSync(path.join(defaultTPaths.sensorsDir, '2026-03-09-sensors.jsonl'), JSON.stringify(reading));
    const live = await requestWindow(async () => [reading]).expect(200);
    expect(live.body.metadata).toMatchObject({ source_policy: 'pi_sensor_history', cache_partial: false });
    expect(live.body.metadata.cache_days).toBeUndefined();
    const cached = await requestWindow(async () => { throw new Error('offline'); }).expect(200);
    expect(cached.body.metadata).toMatchObject({
      source_policy: 'restored_sensor_cache', cache_partial: true, cache_days: 1, cache_expected_days: 7
    });
  });
});

describe('sensors router', () => {
  test('proxies latest readings and preserves the Pi-offline 503 payload', async () => {
    const deps = sensorsDeps();
    deps.piClient.getJson.mockResolvedValueOnce({ probes: { Upper: { temp_c: 24.2 } } });
    const ok = await mounted(createSensorsRouter(deps)).get('/api/sensors/latest');

    deps.piClient.getJson.mockRejectedValueOnce(new Error('offline'));
    const failed = await mounted(createSensorsRouter(deps)).get('/api/sensors/latest');

    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ probes: { Upper: { temp_c: 24.2 } } });
    expect(deps.piClient.getJson).toHaveBeenCalledWith('/api/sensors/latest?terrarium=pi-primary');
    expect(failed.status).toBe(503);
    expect(failed.body).toEqual({ error: 'Pi sensors offline', code: 'PI_OFFLINE' });
    expect(deps.logger.error).toHaveBeenCalledWith('Failed to contact Pi sensor API for primary:', 'offline');
  });

  test('proxies map and scan reads and maps their Pi failures', async () => {
    const deps = sensorsDeps();
    deps.piClient.getJson
      .mockResolvedValueOnce({ probes: [] })
      .mockResolvedValueOnce({ channels: [] })
      .mockRejectedValueOnce(new Error('map offline'))
      .mockRejectedValueOnce(new Error('scan offline'));
    const app = mounted(createSensorsRouter(deps));

    expect((await app.get('/api/sensors/map')).body).toEqual({ probes: [] });
    expect((await app.get('/api/sensors/scan')).body).toEqual({ channels: [] });
    expect((await app.get('/api/sensors/map')).status).toBe(503);
    expect((await app.get('/api/sensors/scan')).status).toBe(503);
    expect(deps.logger.error).toHaveBeenCalledWith('Failed to fetch sensor map from Pi:', 'map offline');
    expect(deps.logger.error).toHaveBeenCalledWith('Failed to fetch sensor scan from Pi:', 'scan offline');
  });

  test('thin history-presence route returns success and maps input, malformed, and unavailable service errors', async () => {
    const deps = sensorsDeps();
    const app = mounted(createSensorsRouter(deps));
    const ok = await app.post('/api/sensors/history/exists').send({ probes: [{ channel: 0 }] });
    expect(ok.status).toBe(200);
    expect(deps.sensorsService.checkHistoryPresence).toHaveBeenCalledWith({ probes: [{ channel: 0 }] });
    for (const code of ['SENSOR_HISTORY_PRESENCE_INPUT_INVALID', 'SENSOR_TERRARIUM_UNKNOWN']) {
      const error = new Error(code); error.code = code;
      deps.sensorsService.checkHistoryPresence.mockRejectedValueOnce(error);
      expect((await app.post('/api/sensors/history/exists').send({})).status).toBe(400);
    }
    const malformed = new Error('malformed'); malformed.code = 'SENSOR_MAP_NORMALIZATION_MALFORMED';
    deps.sensorsService.checkHistoryPresence.mockRejectedValueOnce(malformed);
    expect((await app.post('/api/sensors/history/exists').send({})).status).toBe(502);
    const unavailable = new Error('offline'); unavailable.code = 'SENSOR_MAP_NORMALIZATION_UNAVAILABLE';
    deps.sensorsService.checkHistoryPresence.mockRejectedValueOnce(unavailable);
    expect((await app.post('/api/sensors/history/exists').send({})).status).toBe(503);
    const malformedPi = new Error('malformed Pi response'); malformedPi.code = 'SENSOR_HISTORY_PRESENCE_MALFORMED';
    deps.sensorsService.checkHistoryPresence.mockRejectedValueOnce(malformedPi);
    expect((await app.post('/api/sensors/history/exists').send({})).status).toBe(502);

    const unexpected = new Error('unexpected history failure');
    deps.sensorsService.checkHistoryPresence.mockRejectedValueOnce(unexpected);
    const fallback = await app.post('/api/sensors/history/exists').send({});
    expect(fallback.status).toBe(503);
    expect(fallback.body).toEqual({ code: 'SENSOR_HISTORY_UNAVAILABLE', error: 'unexpected history failure' });

    deps.sensorsService.checkHistoryPresence.mockResolvedValueOnce({ probes: [] });
    const emptyBody = await app.post('/api/sensors/history/exists');
    expect(emptyBody.status).toBe(200);
    expect(deps.sensorsService.checkHistoryPresence).toHaveBeenLastCalledWith({});

    deps.sensorsService.checkHistoryPresence.mockResolvedValueOnce({ probes: [] });
    const withoutParser = await mounted(createSensorsRouter(deps), { parseJson: false })
      .post('/api/sensors/history/exists');
    expect(withoutParser.status).toBe(200);
    expect(deps.sensorsService.checkHistoryPresence).toHaveBeenLastCalledWith({});
  });

  test('converts host-local day boundaries to UTC for server history', async () => {
    const fetchHistory = jest.fn().mockResolvedValue({ rows: [], nextCursor: null });
    const deps = sensorsDeps({ sensorHistorySource: 'server', sensorsService: { fetchHistory } });
    const response = await mounted(createSensorsRouter(deps)).get('/api/sensors/history?date=2026-03-08');
    expect(response.status).toBe(200);
    const start = new Date(2026, 2, 8);
    const end = new Date(2026, 2, 9);
    expect(fetchHistory).toHaveBeenCalledWith('primary', start.toISOString(), end.toISOString(), expect.any(Object));
  });

  test('rejects invalid calendar dates without rollover and accepts valid leap days', async () => {
    const fetchHistory = jest.fn().mockResolvedValue({ rows: [], nextCursor: null });
    const serverDeps = sensorsDeps({ sensorHistorySource: 'server', sensorsService: { fetchHistory } });
    const serverApp = mounted(createSensorsRouter(serverDeps));
    const piDeps = sensorsDeps();
    piDeps.piClient.getJson.mockResolvedValue([]);
    const piApp = mounted(createSensorsRouter(piDeps));

    const invalidQueries = [
      'date=2026-02-30',
      'date=2026-02-29',
      'date=2026-04-31',
      'date=2026-13-01',
      'date=2026-00-10',
      'date=2026-01-00',
      'date=9999-12-31',
      'date=2026-06-22&date=2026-06-23'
    ];
    for (const query of invalidQueries) {
      const serverRes = await serverApp.get(`/api/sensors/history?${query}`);
      expect(serverRes.status).toBe(400);
      expect(serverRes.body).toEqual({ error: 'Valid date query param required.' });

      const piRes = await piApp.get(`/api/sensors/history?${query}`);
      expect(piRes.status).toBe(400);
      expect(piRes.body).toEqual({ error: 'Valid date query param required.' });
    }
    expect(fetchHistory).not.toHaveBeenCalled();
    expect(piDeps.piClient.getJson).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(defaultTPaths.sensorsDir, '2026-02-30-sensors.jsonl'))).toBe(false);

    // Valid leap day is accepted in both server and Pi modes.
    const leapServer = await serverApp.get('/api/sensors/history?date=2024-02-29');
    expect(leapServer.status).toBe(200);
    expect(fetchHistory).toHaveBeenCalledWith(
      'primary',
      new Date(2024, 1, 29).toISOString(),
      new Date(2024, 2, 1).toISOString(),
      expect.any(Object)
    );

    const leapPi = await piApp.get('/api/sensors/history?date=2024-02-29');
    expect(leapPi.status).toBe(200);
    expect(piDeps.piClient.getJson).toHaveBeenCalledWith(
      '/api/sensors/history?start=2024-02-29T00:00:00&end=2024-03-01T00:00:00&terrarium=pi-primary'
    );
  });

  test('computes exact daily UTC bounds across midnight DST transitions without including an extra hour', () => {
    const script = [
      "const express = require('express');",
      "const request = require('supertest');",
      "const { createSensorsRouter } = require('./routes/sensors');",
      '(async () => {',
      '  const calls = [];',
      '  const app = express();',
      "  app.use((req, _res, next) => { req.tPaths = { terrarium: { id: 'primary', sensor_id: 'pi-primary' }, sensorsDir: '/tmp/unused' }; next(); });",
      "  app.use(createSensorsRouter({ sensorHistorySource: 'server', sensorsService: { fetchHistory: async (_id, s, e) => { calls.push([s, e]); return { rows: [], nextCursor: null }; } }, logger: { log() {}, error() {} } }));",
      '  const dates = JSON.parse(process.argv[1]);',
      '  for (const date of dates) {',
      '    const res = await request(app).get(`/api/sensors/history?date=${date}`);',
      '    if (res.status !== 200) throw new Error(`unexpected status ${res.status} for ${date}`);',
      '  }',
      '  process.stdout.write(JSON.stringify(calls));',
      '})().catch(err => { console.error(err); process.exit(1); });'
    ].join('\n');

    const runInTz = (tz, dates) => JSON.parse(execFileSync(
      process.execPath,
      ['-e', script, JSON.stringify(dates)],
      { cwd: path.resolve(__dirname, '..'), env: { ...process.env, TZ: tz }, encoding: 'utf8' }
    ));

    // Santiago springs forward at midnight on 2026-09-06 (23-hour day) and falls back on 2026-04-04 (25-hour day).
    const santiago = runInTz('America/Santiago', ['2026-09-05', '2026-09-06', '2026-04-04']);
    expect(santiago).toEqual([
      ['2026-09-05T04:00:00.000Z', '2026-09-06T04:00:00.000Z'],
      ['2026-09-06T04:00:00.000Z', '2026-09-07T03:00:00.000Z'],
      ['2026-04-04T03:00:00.000Z', '2026-04-05T04:00:00.000Z']
    ]);

    // Havana falls back at midnight (repeated 00:00) on 2026-11-01 (25-hour day) and springs forward at midnight on 2026-03-08 (23-hour day).
    const havana = runInTz('America/Havana', ['2026-03-08', '2026-11-01']);
    expect(havana).toEqual([
      ['2026-03-08T05:00:00.000Z', '2026-03-09T04:00:00.000Z'],
      ['2026-11-01T04:00:00.000Z', '2026-11-02T05:00:00.000Z']
    ]);
  });

  test('maps server history page failures and preserves the query cursor', async () => {
    const error = new Error('bad history page');
    error.code = 'SENSOR_QUERY_PAGE_INVALID';
    const fetchHistory = jest.fn().mockRejectedValue(error);
    const deps = sensorsDeps({ sensorHistorySource: 'server', sensorsService: { fetchHistory } });
    const response = await mounted(createSensorsRouter(deps)).get(
      '/api/sensors/history?date=2026-03-08&limit=25&cursor=next-page'
    );

    expect(response.status).toBe(400);
    expect(response.body).toEqual({ code: 'SENSOR_QUERY_PAGE_INVALID', error: 'bad history page' });
    expect(fetchHistory).toHaveBeenCalledWith(
      'primary',
      expect.any(String),
      expect.any(String),
      { limit: 25, cursor: 'next-page' }
    );
  });

  test('returns server history rows with the next-page cursor and maps unavailable failures', async () => {
    const fetchHistory = jest.fn().mockResolvedValue({ rows: [{ timestamp: '2026-03-08T08:00:00' }], nextCursor: 'page-2' });
    const deps = sensorsDeps({ sensorHistorySource: 'server', sensorsService: { fetchHistory } });
    const app = mounted(createSensorsRouter(deps));

    const response = await app.get('/api/sensors/history?date=2026-03-08');
    expect(response.status).toBe(200);
    expect(response.headers['x-tt-history-source']).toBe('server');
    expect(response.headers['x-tt-history-next-cursor']).toBe('page-2');
    expect(response.body).toEqual([{ timestamp: '2026-03-08T08:00:00' }]);

    const v2FetchHistory = jest.fn().mockResolvedValue({
      contract_version: 'sensor-telemetry-v2',
      probe_series: [],
      rows: [],
      next_cursor: 'v2-page-2'
    });
    const v2Deps = sensorsDeps({ sensorHistorySource: 'server', sensorsService: { fetchHistory: v2FetchHistory } });
    const v2Response = await mounted(createSensorsRouter(v2Deps)).get('/api/sensors/history?date=2026-03-08&format=v2');
    expect(v2Response.status).toBe(200);
    expect(v2Response.headers['x-tt-history-next-cursor']).toBe('v2-page-2');
    expect(v2Response.body.contract_version).toBe('sensor-telemetry-v2');

    const unavailable = new Error('history service unavailable');
    unavailable.code = 'SENSOR_HISTORY_UNAVAILABLE';
    const failedDeps = sensorsDeps({
      sensorHistorySource: 'server',
      sensorsService: { fetchHistory: jest.fn().mockRejectedValue(unavailable) }
    });
    const failed = await mounted(createSensorsRouter(failedDeps)).get('/api/sensors/history?date=2026-03-08');
    expect(failed.status).toBe(503);
    expect(failed.body).toEqual({ code: 'SENSOR_HISTORY_UNAVAILABLE', error: 'history service unavailable' });

    const uncodedDeps = sensorsDeps({
      sensorHistorySource: 'server',
      sensorsService: { fetchHistory: jest.fn().mockRejectedValue(new Error('uncoded history failure')) }
    });
    const uncoded = await mounted(createSensorsRouter(uncodedDeps)).get('/api/sensors/history?date=2026-03-08');
    expect(uncoded.status).toBe(503);
    expect(uncoded.body).toEqual({ code: 'SENSOR_HISTORY_UNAVAILABLE', error: 'uncoded history failure' });
  });

  test('reads cached sensor history, rejects bad dates, and reports corrupt cache files', async () => {
    fs.mkdirSync(defaultTPaths.sensorsDir, { recursive: true });
    fs.writeFileSync(path.join(defaultTPaths.sensorsDir, '2026-06-22-sensors.jsonl'), `${JSON.stringify({ timestamp: '2026-06-22T08:00:00' })}\n`, 'utf8');
    fs.writeFileSync(path.join(defaultTPaths.sensorsDir, '2026-06-23-sensors.jsonl'), '{bad json}\n', 'utf8');
    const deps = sensorsDeps();
    const app = mounted(createSensorsRouter(deps));

    const missing = await app.get('/api/sensors/history');
    const malformed = await app.get('/api/sensors/history?date=20260622');
    const cached = await app.get('/api/sensors/history?date=2026-06-22');
    const corrupt = await app.get('/api/sensors/history?date=2026-06-23');

    expect(missing.status).toBe(400);
    expect(malformed.status).toBe(400);
    expect(cached.status).toBe(200);
    expect(cached.body).toEqual([{ timestamp: '2026-06-22T08:00:00' }]);

    // format=v2 on cache hit
    const cachedV2 = await app.get('/api/sensors/history?date=2026-06-22&format=v2');
    expect(cachedV2.status).toBe(200);
    expect(cachedV2.body.contract_version).toBe('sensor-telemetry-v2');

    expect(corrupt.status).toBe(500);
    expect(corrupt.body.error).toMatch(/^Failed to read local sensor logs:/);
    expect(deps.piClient.getJson).not.toHaveBeenCalled();
  });

  test('lazy-loads sensor history, caches non-empty rows, and preserves empty/null/offline responses', async () => {
    const deps = sensorsDeps();
    deps.piClient.getJson
      .mockResolvedValueOnce([{ timestamp: '2026-06-24T08:00:00' }])
      .mockResolvedValueOnce([{ timestamp: '2026-06-28T08:00:00' }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error('history offline'));
    const app = mounted(createSensorsRouter(deps));

    const loaded = await app.get('/api/sensors/history?date=2026-06-24');
    const loadedV2 = await app.get('/api/sensors/history?date=2026-06-28&format=v2');
    const empty = await app.get('/api/sensors/history?date=2026-06-25');
    const emptyV2 = await app.get('/api/sensors/history?date=2026-06-29&format=v2');
    const nullRows = await app.get('/api/sensors/history?date=2026-06-26');
    const offline = await app.get('/api/sensors/history?date=2026-06-27');

    expect(loaded.status).toBe(200);
    expect(loadedV2.status).toBe(200);
    expect(loadedV2.body.contract_version).toBe('sensor-telemetry-v2');
    expect(empty.status).toBe(200);
    expect(emptyV2.status).toBe(200);
    expect(emptyV2.body.contract_version).toBe('sensor-telemetry-v2');
    expect(loaded.body).toEqual([{ timestamp: '2026-06-24T08:00:00' }]);
    expect(deps.writeSensorLogAtomic).toHaveBeenCalledWith(
      path.join(defaultTPaths.sensorsDir, '2026-06-24-sensors.jsonl'),
      [{ timestamp: '2026-06-24T08:00:00' }]
    );
    expect(empty.status).toBe(200);
    expect(empty.body).toEqual([]);
    expect(nullRows.status).toBe(200);
    expect(nullRows.body).toEqual([]);
    expect(offline.status).toBe(503);
    expect(offline.body).toEqual({ error: 'Pi sensors offline and no local cache available', code: 'PI_OFFLINE' });
    expect(deps.piClient.getJson).toHaveBeenNthCalledWith(1, '/api/sensors/history?start=2026-06-24T00:00:00&end=2026-06-25T00:00:00&terrarium=pi-primary');
    expect(deps.logger.log).toHaveBeenCalledWith('Cache miss: Fetching sensor history for primary on 2026-06-24 from Pi...');
    expect(deps.logger.error).toHaveBeenCalledWith('Failed to fetch sensor history from Pi for 2026-06-27 (primary):', 'history offline');
  });
});

describe('sensor trends router', () => {
  test('returns unavailable states for missing, reference, and no-sensor terrariums', async () => {
    const deps = sensorTrendsDeps({
      readSensorCacheRangeForTerrariumId: jest.fn(() => ({ rows: [], expectedDays: 7, daysWithRows: 0, available: false }))
    });
    const router = createSensorTrendsRouter(deps);

    const missing = await mounted(router, { tPaths: { ...defaultTPaths, terrarium: null } }).get('/api/sensor-trends?range=7d');
    const reference = await mounted(router, { tPaths: { ...defaultTPaths, terrarium: { id: 'ambient', role: 'reference', has_sensors: true } } }).get('/api/sensor-trends?range=7d');
    const noSensors = await mounted(router, { tPaths: { ...defaultTPaths, terrarium: { id: 'secondary', has_sensors: false } } }).get('/api/sensor-trends?range=7d');

    expect(missing.body.metadata).toMatchObject({ available: false, reason: 'no_sensors' });
    expect(reference.body.metadata).toMatchObject({ available: false, reason: 'reference_zone' });
    expect(noSensors.body.metadata).toMatchObject({ available: false, reason: 'no_sensors' });
    expect(deps.fetchPiHistoryRange).not.toHaveBeenCalled();
  });

  test('renders restored cached trends when live sensors are disabled', async () => {
    const cacheInfo = { rows: [{ timestamp: '2026-06-20T08:00:00' }], expectedDays: 7, daysWithRows: 1, available: true };
    const ambientInfo = { rows: [{ timestamp: '2026-06-20T08:00:00', ambient: true }], expectedDays: 7, daysWithRows: 1, available: true };
    const deps = sensorTrendsDeps({
      readSensorCacheRangeForTerrariumId: jest.fn(terrariumId => (terrariumId === 'ambient' ? ambientInfo : cacheInfo))
    });

    const response = await mounted(createSensorTrendsRouter(deps), {
      tPaths: { ...defaultTPaths, terrarium: { id: 'primary', has_sensors: false } }
    }).get('/api/sensor-trends?range=7d&start=2026-06-20&end=2026-06-26');

    expect(response.status).toBe(200);
    expect(deps.aggregateSensorTrends).toHaveBeenCalledWith(cacheInfo.rows, ambientInfo.rows, { range: '7d' });
    expect(deps.addSensorCacheMetadata).toHaveBeenCalledWith(expect.any(Object), cacheInfo, ambientInfo, {
      sourcePolicy: 'restored_sensor_cache',
      sourceDetail: 'restored_cache_without_live_sensor_capability',
      livePiUnavailable: true
    });
    expect(deps.fetchPiHistoryRange).not.toHaveBeenCalled();
  });

  test('reads Demo telemetry from the session sensors directory and never contacts either Pi source', async () => {
    const rows = [
      { timestamp: '2026-06-20T08:00:00', label: 'Canopy Probe', temperature: 23.4 },
      { timestamp: '2026-06-20T08:00:00', label: 'Lower Probe', temperature: 22.1 }
    ];
    const cacheInfo = { rows, expectedDays: 7, daysWithRows: 1, available: true };
    const deps = sensorTrendsDeps({
      readSensorCacheRange: jest.fn(() => cacheInfo)
    });
    const tPaths = {
      ...defaultTPaths,
      demo: true,
      sensorsDir: '/demo/session-a/demo-arcadia/sensors',
      terrarium: { id: 'demo-arcadia', has_sensors: true }
    };

    const response = await mounted(createSensorTrendsRouter(deps), { tPaths })
      .get('/api/sensor-trends?range=7d&start=2026-06-20&end=2026-06-26');

    expect(response.status).toBe(200);
    expect(deps.readSensorCacheRange).toHaveBeenCalledWith(
      tPaths.sensorsDir,
      expect.any(Date),
      expect.any(Date)
    );
    const [, start, end] = deps.readSensorCacheRange.mock.calls[0];
    expect(deps.formatLocalDateTime(start)).toBe('2026-06-20T00:00:00');
    expect(deps.formatLocalDateTime(end)).toBe('2026-06-26T23:59:59');
    expect(deps.aggregateSensorTrends).toHaveBeenCalledWith(rows, [], { range: '7d' });
    expect(deps.addSensorCacheMetadata).toHaveBeenCalledWith(
      expect.any(Object),
      cacheInfo,
      expect.objectContaining({ available: false }),
      {
        sourcePolicy: 'demo_session_cache',
        sourceDetail: 'authenticated_demo_workspace',
        livePiUnavailable: true
      }
    );
    expect(deps.readSensorCacheRangeForTerrariumId).not.toHaveBeenCalled();
    expect(deps.fetchPiHistoryRange).not.toHaveBeenCalled();
  });

  test('returns an honest empty Demo result when the session cache has no readings', async () => {
    const deps = sensorTrendsDeps({
      readSensorCacheRange: jest.fn(() => ({
        rows: [],
        expectedDays: 7,
        daysWithRows: 0,
        available: false
      }))
    });
    const response = await mounted(createSensorTrendsRouter(deps), {
      tPaths: {
        ...defaultTPaths,
        demo: true,
        sensorsDir: '/demo/session-a/demo-arcadia/sensors',
        terrarium: { id: 'demo-arcadia', has_sensors: true }
      }
    }).get('/api/sensor-trends?range=7d&start=2026-06-20&end=2026-06-26');

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      aggregation: null,
      buckets: [],
      metadata: {
        source_policy: 'demo_session_cache',
        available: false,
        live_pi_available: false
      }
    });
    expect(deps.fetchPiHistoryRange).not.toHaveBeenCalled();
  });

  test('fetches live sensor trends, preserves cache metadata, and tolerates ambient failures', async () => {
    const cacheInfo = { rows: [], expectedDays: 1, daysWithRows: 0, available: false };
    const deps = sensorTrendsDeps({
      readSensorCacheRangeForTerrariumId: jest.fn(() => cacheInfo)
    });
    deps.fetchPiHistoryRange
      .mockResolvedValueOnce([{ timestamp: '2026-06-22T08:00:00', terrarium: true }])
      .mockResolvedValueOnce([{ timestamp: '2026-06-22T08:00:00', ambient: true }])
      .mockResolvedValueOnce([{ timestamp: '2026-06-22T09:00:00', terrarium: true }])
      .mockRejectedValueOnce(new Error('ambient offline'));
    deps.aggregateSensorTrends
      .mockReturnValueOnce({ range: '1d', buckets: [{ ok: true }] })
      .mockReturnValueOnce({ range: '1d', buckets: [{ ok: true }], metadata: { existing: true } });
    const app = mounted(createSensorTrendsRouter(deps));

    const live = await app.get('/api/sensor-trends?range=1d&start=2026-06-22&end=2026-06-22');
    const ambientFailed = await app.get('/api/sensor-trends?range=24h&end=2026-06-22');

    expect(live.status).toBe(200);
    expect(live.body.metadata).toMatchObject({ live_pi_available: true, live_pi_unavailable: false, cache_expected_days: 1 });
    expect(ambientFailed.status).toBe(200);
    expect(ambientFailed.body.metadata).toMatchObject({ existing: true, live_pi_available: true, cache_available: false });
    expect(deps.fetchPiHistoryRange).toHaveBeenNthCalledWith(1, 'pi-primary', '2026-06-22T00:00:00', '2026-06-22T23:59:59');
    expect(deps.fetchPiHistoryRange).toHaveBeenNthCalledWith(2, 'ambient', '2026-06-22T00:00:00', '2026-06-22T23:59:59');
    expect(deps.fetchPiHistoryRange).toHaveBeenNthCalledWith(4, 'ambient', '2026-06-22T00:00:00', '2026-06-22T23:59:59');
    expect(deps.aggregateSensorTrends).toHaveBeenNthCalledWith(2, [{ timestamp: '2026-06-22T09:00:00', terrarium: true }], [], { range: '1d' });
  });

  test('falls back to restored cache or Pi-offline 503 when live trend history fails', async () => {
    const availableCache = { rows: [{ timestamp: '2026-06-20T08:00:00' }], expectedDays: 7, daysWithRows: 1, available: true };
    const unavailableCache = { rows: [], expectedDays: 7, daysWithRows: 0, available: false };
    const ambientInfo = { rows: [], expectedDays: 7, daysWithRows: 0, available: false };
    const cachedDeps = sensorTrendsDeps({
      readSensorCacheRangeForTerrariumId: jest.fn(terrariumId => (terrariumId === 'ambient' ? ambientInfo : availableCache)),
      fetchPiHistoryRange: jest.fn(async () => { throw new Error('live offline'); })
    });
    const cached = await mounted(createSensorTrendsRouter(cachedDeps)).get('/api/sensor-trends?range=7d');

    const offlineDeps = sensorTrendsDeps({
      readSensorCacheRangeForTerrariumId: jest.fn(terrariumId => (terrariumId === 'ambient' ? ambientInfo : unavailableCache)),
      fetchPiHistoryRange: jest.fn(async () => { throw new Error('live offline'); })
    });
    const offline = await mounted(createSensorTrendsRouter(offlineDeps)).get('/api/sensor-trends?range=7d');

    expect(cached.status).toBe(200);
    expect(cachedDeps.addSensorCacheMetadata).toHaveBeenCalledWith(expect.any(Object), availableCache, ambientInfo, {
      sourcePolicy: 'restored_sensor_cache',
      livePiUnavailable: true,
      livePiError: 'live offline'
    });
    expect(offline.status).toBe(503);
    expect(offline.body).toEqual({ error: 'Pi sensors offline', code: 'PI_OFFLINE' });
    expect(offlineDeps.logger.error).toHaveBeenCalledWith('Sensor trends: Pi history fetch failed for primary:', 'live offline');
  });

  test('serves canonical server trends and maps canonical history failures', async () => {
    const deps = sensorTrendsDeps({
      sensorHistorySource: 'server',
      fetchAllCanonicalHistory: jest.fn()
        .mockResolvedValueOnce([{ timestamp: '2026-06-22T08:00:00', terrarium: true }])
        .mockResolvedValueOnce([{ timestamp: '2026-06-22T08:00:00', ambient: true }])
    });
    const response = await mounted(createSensorTrendsRouter(deps)).get(
      '/api/sensor-trends?range=7d&start=2026-06-20&end=2026-06-26'
    );

    expect(response.status).toBe(200);
    expect(response.body.metadata).toMatchObject({
      source_policy: 'server_sensor_authority',
      live_pi_available: false,
      live_pi_unavailable: false,
      ambient_available: true,
      ambient_source: 'server_sensor_authority'
    });
    expect(deps.fetchAllCanonicalHistory).toHaveBeenNthCalledWith(
      1, 'primary', expect.any(String), expect.any(String), {}
    );
    const tooLarge = await mounted(createSensorTrendsRouter(deps)).get('/api/sensor-trends?range=2y');
    expect(tooLarge.status).toBe(400);
    expect(tooLarge.body).toEqual({ code: 'SENSOR_QUERY_RANGE_INVALID', error: 'Sensor trends support at most 366 days.' });

    const error = new Error('canonical offline');
    error.code = 'SENSOR_HISTORY_UNAVAILABLE';
    const failedDeps = sensorTrendsDeps({
      sensorHistorySource: 'server',
      fetchAllCanonicalHistory: jest.fn().mockRejectedValue(error)
    });
    const failed = await mounted(createSensorTrendsRouter(failedDeps)).get('/api/sensor-trends?range=7d');

    expect(failed.status).toBe(503);
    expect(failed.body).toEqual({ code: 'SENSOR_HISTORY_UNAVAILABLE', error: 'canonical offline' });
    expect(failedDeps.logger.error).toHaveBeenCalledWith(
      'Sensor trends: canonical history fetch failed for primary:', 'canonical offline'
    );
  });

  test('serves server trends without payload metadata and reports un-coded history failures', async () => {
    const deps = sensorTrendsDeps({
      sensorHistorySource: 'server',
      fetchAllCanonicalHistory: jest.fn()
        .mockResolvedValueOnce([{ timestamp: '2026-06-22T08:00:00', terrarium: true }])
        .mockResolvedValueOnce([]),
      aggregateSensorTrends: jest.fn(() => ({ range: '7d', buckets: [] }))
    });
    const response = await mounted(createSensorTrendsRouter(deps)).get(
      '/api/sensor-trends?range=7d&start=2026-06-20&end=2026-06-26'
    );

    expect(response.status).toBe(200);
    expect(response.body.metadata).toEqual({
      source_policy: 'server_sensor_authority',
      live_pi_available: false,
      live_pi_unavailable: false,
      cache_available: false,
      ambient_available: false,
      ambient_source: 'unavailable',
      cache_partial: false
    });

    const failedDeps = sensorTrendsDeps({
      sensorHistorySource: 'server',
      fetchAllCanonicalHistory: jest.fn().mockRejectedValue(new Error('history backend failed'))
    });
    const failed = await mounted(createSensorTrendsRouter(failedDeps)).get('/api/sensor-trends?range=7d');
    expect(failed.status).toBe(503);
    expect(failed.body).toEqual({ code: 'SENSOR_HISTORY_UNAVAILABLE', error: 'history backend failed' });
  });

  test('uses an empty ambient history when canonical ambient history is unavailable', async () => {
    const ambientError = new Error('ambient history unavailable');
    const deps = sensorTrendsDeps({
      sensorHistorySource: 'server',
      fetchAllCanonicalHistory: jest.fn()
        .mockResolvedValueOnce([{ timestamp: '2026-06-22T08:00:00', terrarium: true }])
        .mockRejectedValueOnce(ambientError)
    });

    const response = await mounted(createSensorTrendsRouter(deps)).get(
      '/api/sensor-trends?range=7d&start=2026-06-20&end=2026-06-26'
    );

    expect(response.status).toBe(200);
    expect(deps.aggregateSensorTrends).toHaveBeenCalledWith(
      [{ timestamp: '2026-06-22T08:00:00', terrarium: true }], [], { range: '7d' }
    );
    expect(response.body.metadata).toMatchObject({ ambient_available: false, ambient_source: 'unavailable' });

    // format=v2 with canonical ambient history unavailable
    const v2Deps = sensorTrendsDeps({
      sensorHistorySource: 'server',
      logicalSeriesResolver: { resolveDescriptor: () => ({ series_id: 's1' }) },
      fetchAllCanonicalHistory: jest.fn()
        .mockResolvedValueOnce({ contract_version: 'sensor-telemetry-v2', probe_series: [], rows: [{ timestamp: '2026-06-22T08:00:00', readings: {} }] })
        .mockRejectedValueOnce(ambientError)
    });
    v2Deps.sensorsService = createSensorsService({
      fs, path, notesDir: testDir, terrariumIdPattern: /^[a-z0-9_-]+$/,
      piClient: { getJson: jest.fn() }, piOfflinePayload,
      getSensorTerrariumParam: v2Deps.getSensorTerrariumParam,
      sensorMapTargetsReference: jest.fn(), ensureReferenceZone: jest.fn(), writeSensorLogAtomic: jest.fn(),
      getLocalDateStr: localDate, selectedSource: 'server',
      trendFetchAllCanonicalHistory: v2Deps.fetchAllCanonicalHistory,
      logicalSeriesResolver: v2Deps.logicalSeriesResolver,
      trendWindowResolver: createTrendWindowResolver({ timezone: 'Etc/UTC', now: () => Date.parse('2026-06-26T12:00:00Z') })
    });
    const v2Res = await mounted(createSensorTrendsRouter(v2Deps)).get(
      '/api/sensor-trends?range=7d&start=2026-06-20&end=2026-06-26&format=v2&as_of=2026-06-26T12:00:00.000Z'
    );
    expect(v2Res.status).toBe(200);
    expect(v2Res.body.metadata).toMatchObject({ ambient_available: false, ambient_source: 'unavailable' });
  });

  test('createSensorTrendsRouter and createTrendsRouter handle format=v2 missing service, errors, and default loggers', async () => {
    // 1. sensor trends format=v2 missing service
    const noServiceDeps = sensorTrendsDeps({ sensorsService: null, logger: undefined });
    const noServiceApp = mounted(createSensorTrendsRouter(noServiceDeps));
    const noServiceRes = await noServiceApp.get('/api/sensor-trends?format=v2');
    expect(noServiceRes.status).toBe(500);
    expect(noServiceRes.body).toEqual({ error: 'Trend window authority is unavailable.' });

    // 2. sensor trends format=v2 service error with custom status and code
    const errServiceDeps = sensorTrendsDeps({
      sensorsService: {
        compileSensorTrendWindow: jest.fn(() => {
          const err = new Error('Invalid parameter');
          err.status = 400;
          err.code = 'INVALID_PARAM';
          throw err;
        })
      }
    });
    const errApp = mounted(createSensorTrendsRouter(errServiceDeps));
    const errRes = await errApp.get('/api/sensor-trends?format=v2');
    expect(errRes.status).toBe(400);
    expect(errRes.body).toEqual({ error: 'Invalid parameter', code: 'INVALID_PARAM' });

    // 3. sensor trends format=v2 service error with empty message
    const emptyErrServiceDeps = sensorTrendsDeps({
      sensorsService: {
        compileSensorTrendWindow: jest.fn(() => {
          const err = new Error('');
          throw err;
        })
      }
    });
    const emptyErrApp = mounted(createSensorTrendsRouter(emptyErrServiceDeps));
    const emptyErrRes = await emptyErrApp.get('/api/sensor-trends?format=v2');
    expect(emptyErrRes.status).toBe(500);
    expect(emptyErrRes.body.error).toBe('Failed to compile sensor trends');

    // 4. legacy sensor trends with omitted logger
    const legacyNoLoggerDeps = sensorTrendsDeps({ logger: undefined });
    const legacyApp = mounted(createSensorTrendsRouter(legacyNoLoggerDeps));
    const legacyRes = await legacyApp.get('/api/sensor-trends?range=1d');
    expect(legacyRes.status).toBe(200);

  });
});
