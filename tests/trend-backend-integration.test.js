'use strict';

const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');
const request = require('supertest');
const { createSensorTrendsRouter } = require('../routes/sensor-trends');
const { createSensorsService } = require('../lib/services/sensors');
const { createTrendWindowResolver } = require('../lib/trend-window');
const { buildEnvironmentOccurrencesForWindow } = require('../lib/environment-events');
const { aggregateSensorTrends, aggregateSensorTrendsForWindow } = require('../lib/sensor-trends');
const { piOfflinePayload } = require('../lib/pi-fetch');
const { buildArcadiaScenario } = require('../lib/arcadia/scenario-engine');
const { materializeToTempWorkspace } = require('./arcadia/support/workspace-materializer');

const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trend-backend-integration-'));
const observationsDir = path.join(testDir, 'primary', 'observations');
const sensorsDir = path.join(testDir, 'primary', 'sensors');
const baselineJsonFile = path.join(testDir, 'primary', 'enclosure_baseline.json');

const defaultTPaths = {
  terrariumId: 'primary',
  terrarium: { id: 'primary', sensor_id: 'pi-primary', has_sensors: true },
  observationsDir,
  baselineJsonFile,
  sensorsDir
};

function cleanTestDir() {
  fs.rmSync(testDir, { recursive: true, force: true });
}

function mountRouter(router, tPaths = defaultTPaths) {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.tPaths = typeof tPaths === 'function' ? tPaths(req) : tPaths;
    next();
  });
  app.use(router);
  return request(app);
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function localDate(date = new Date('2026-06-19T14:30:00.000Z')) {
  return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`;
}

function isValidTrendDate(dateStr) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateStr || ''))) return false;
  const parsed = new Date(`${dateStr}T12:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && localDate(parsed) === dateStr;
}

function normalizeRange(range) {
  const val = String(range || '30d').toLowerCase();
  return ['1d', '24h', '7d', '30d', '90d', '1y', '2y'].includes(val) ? (val === '24h' ? '1d' : val) : '30d';
}

function rangeDays(range) {
  return { '1d': 1, '7d': 7, '30d': 30, '90d': 90, '1y': 365, '2y': 730 }[normalizeRange(range)];
}

const fixedNowMs = Date.parse('2026-06-19T14:30:00.000Z');
const boundResolverUtc = createTrendWindowResolver({ timezone: 'Etc/UTC', now: () => fixedNowMs });

function setupSensorTrendsRouter(overrides = {}) {
  const base = {
    fs,
    path,
    notesDir: testDir,
    terrariumIdPattern: /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/,
    piClient: { getJson: jest.fn(async () => []), postJson: jest.fn() },
    sensorMapTargetsReference: jest.fn(),
    ensureReferenceZone: jest.fn(),
    writeSensorLogAtomic: jest.fn(),
    getLocalDateStr: () => '2026-06-19',
    normalizeRange,
    rangeDays,
    isValidTrendDate,
    readSensorCacheRange: () => ({ rows: [], expectedDays: 1, daysWithRows: 0, available: false }),
    readSensorCacheRangeForTerrariumId: () => ({ rows: [], expectedDays: 1, daysWithRows: 0, available: false }),
    sensorCacheDirForTerrariumId: (id) => path.join(testDir, id, 'sensors'),
    referenceZoneId: 'ambient',
    isReferenceZone: (t) => t && (t.id === 'ambient' || t.role === 'reference'),
    aggregateSensorTrends,
    aggregateSensorTrendsForWindow,
    addSensorCacheMetadata: (payload, cacheInfo, ambientCacheInfo, extra = {}) => {
      const expectedDays = cacheInfo?.expectedDays || 0;
      const daysWithRows = cacheInfo?.daysWithRows || 0;
      return {
        ...payload,
        source: payload.source || 'sensor_telemetry',
        metadata: {
          ...(payload.metadata || {}),
          source_policy: extra.sourcePolicy || extra.source_policy || 'local_sensor_cache',
          source_detail: extra.sourceDetail || extra.source_detail || 'restored_local_cache',
          cache_available: cacheInfo?.available === true,
          cache_days: daysWithRows,
          cache_expected_days: expectedDays,
          cache_partial: expectedDays > 0 && daysWithRows > 0 && daysWithRows < expectedDays,
          live_pi_available: extra.livePiAvailable === true || extra.live_pi_available === true,
          live_pi_unavailable: extra.livePiUnavailable === true || extra.live_pi_unavailable === true,
          live_pi_error: extra.livePiError || extra.live_pi_error || null,
          ambient_available: ambientCacheInfo?.available === true,
          ambient_source: ambientCacheInfo?.available ? 'local_sensor_cache' : 'unavailable'
        }
      };
    },
    formatLocalDateTime: (d) => d.toISOString().replace(/\.\d{3}Z$/, ''),
    fetchPiHistoryRange: jest.fn(async () => []),
    fetchAllCanonicalHistory: jest.fn(async () => ({ contract_version: 'sensor-telemetry-v2', probe_series: [], rows: [] })),
    logicalSeriesResolver: null,
    sensorHistorySource: 'pi',
    getSensorTerrariumParam: (t) => t?.sensor_id || t?.id,
    piOfflinePayload,
    trendWindowResolver: boundResolverUtc,
    logger: { error: jest.fn(), log: jest.fn() },
    ...overrides
  };
  if (overrides.fetchPiHistoryRange) {
    base.piClient.getJson = jest.fn(async url => {
      const start = decodeURIComponent(new URL(`http://x${url}`).searchParams.get('start'));
      const end = decodeURIComponent(new URL(`http://x${url}`).searchParams.get('end'));
      return overrides.fetchPiHistoryRange(overrides.getSensorTerrariumParam?.(defaultTPaths.terrarium) || 'pi-primary', start, end);
    });
  }
  const sensorsService = createSensorsService({
    ...base,
    selectedSource: overrides.sensorHistorySource || 'pi',
    canonicalPageReader: overrides.canonicalPageReader,
    sensorAuthority: overrides.sensorAuthority || overrides.canonicalPageReader,
    logicalSeriesResolver: overrides.logicalSeriesResolver,
    trendFetchPiHistoryRange: overrides.fetchPiHistoryRange,
    trendFetchAllCanonicalHistory: overrides.fetchAllCanonicalHistory,
    trendWindowResolver: base.trendWindowResolver
  });
  return createSensorTrendsRouter({ ...base, sensorsService, waitForAllStarted: require('../lib/runtime-fanout').waitForAllStarted });
}

function sensorDepsForMaterializedDemo(notesDir) {
  return {
    fs,
    path,
    notesDir,
    terrariumIdPattern: /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/,
    piClient: { getJson: jest.fn(async () => []), postJson: jest.fn() },
    piOfflinePayload,
    getSensorTerrariumParam: terrarium => terrarium?.sensor_id || terrarium?.id,
    sensorMapTargetsReference: jest.fn(),
    ensureReferenceZone: jest.fn(),
    writeSensorLogAtomic: jest.fn(),
    getLocalDateStr: localDate,
    selectedSource: 'pi',
    logicalSeriesResolver: null,
    trendWindowResolver: createTrendWindowResolver({
      timezone: 'America/Los_Angeles', now: () => Date.parse('2026-03-08T20:00:00.000Z')
    })
  };
}

beforeEach(() => {
  cleanTestDir();
  fs.mkdirSync(observationsDir, { recursive: true });
  fs.mkdirSync(sensorsDir, { recursive: true });
});

afterAll(cleanTestDir);

describe('Trend backend integration: sensor sources in V2', () => {
  test('server authority uses exact UTC half-open bounds and passes format=v2 options', async () => {
    const fetchAllCanonicalHistory = jest.fn().mockResolvedValue({
      contract_version: 'sensor-telemetry-v2',
      probe_series: [{ series_id: 'probe-top', name: 'Top Basking', recorded_label: 'Top' }],
      rows: [
        { observed_at_utc: '2026-06-18T14:29:59.999Z', readings: { 'probe-top': { temp_c: 20 } } },
        { observed_at_utc: '2026-06-18T14:30:00.000Z', readings: { 'probe-top': { temp_c: 24 } } },
        { observed_at_utc: '2026-06-19T14:29:59.999Z', readings: { 'probe-top': { temp_c: 26, humidity_pct: 55 } } },
        { observed_at_utc: '2026-06-19T14:30:00.000Z', readings: { 'probe-top': { temp_c: 30 } } }
      ]
    });

    const app = mountRouter(setupSensorTrendsRouter({
      sensorHistorySource: 'server',
      fetchAllCanonicalHistory,
      logicalSeriesResolver: { resolveDescriptor: () => ({ series_id: 'probe-top' }) }
    }));

    const res = await app.get('/api/sensor-trends?format=v2&range=24h&date=2026-06-19&as_of=2026-06-19T14:30:00.000Z');

    expect(res.status).toBe(200);
    expect(res.body.contract_version).toBe('sensor-telemetry-v2');
    expect(res.body.metadata.source_policy).toBe('server_sensor_authority');
    expect(fetchAllCanonicalHistory).toHaveBeenCalledWith(
      'primary',
      '2026-06-18T14:30:00.000Z',
      '2026-06-19T14:30:00.000Z',
      expect.objectContaining({ format: 'v2' })
    );
    expect(res.body.window).toMatchObject({
      mode: 'rolling_24h',
      is_rolling: true,
      selected_date: '2026-06-19',
      start_at: '2026-06-18T14:30:00.000Z',
      end_at: '2026-06-19T14:30:00.000Z'
    });
    expect(res.body.buckets.reduce((count, bucket) => count + (bucket.samples || 0), 0)).toBe(2);
  }, 15000);

  test('Pi history request widens civil-date envelope and Node exact-filters telemetry', async () => {
    const piRows = [
      { timestamp: '2026-06-18T14:29:59.999Z', probes: { Top: { temp_c: 20 } } }, // before window
      { timestamp: '2026-06-18T14:30:00.000Z', probes: { Top: { temp_c: 25 } } }, // exact start
      { timestamp: '2026-06-19T14:29:59.999Z', probes: { Top: { temp_c: 27 } } }, // in
      { timestamp: '2026-06-19T14:30:00.000Z', probes: { Top: { temp_c: 30 } } }  // exact end
    ];

    const fetchPiHistoryRange = jest.fn().mockResolvedValue(piRows);
    const app = mountRouter(setupSensorTrendsRouter({ fetchPiHistoryRange }));

    const res = await app.get('/api/sensor-trends?format=v2&range=1d&as_of=2026-06-19T14:30:00.000Z');

    expect(res.status).toBe(200);
    expect(fetchPiHistoryRange).toHaveBeenCalledWith('pi-primary', '2026-06-18T00:00:00', '2026-06-20T00:00:00');

    const inWindowSamples = res.body.buckets.reduce((acc, b) => acc + (b.samples || 0), 0);
    expect(inWindowSamples).toBe(2);
  }, 15000);

  test('restored cache reads all intersecting dates and exact-filters aliases', async () => {
    fs.writeFileSync(path.join(sensorsDir, '2026-06-18-sensors.jsonl'), [
      JSON.stringify({ observed_at_utc: '2026-06-18T14:29:59.999Z', probes: { Top: { temp_c: 22 } } }), // before window
      JSON.stringify({ observed_at_utc: '2026-06-18T14:30:00.000Z', probes: { Top: { temp_c: 24 } } }) // exact start
    ].join('\n') + '\n');
    fs.writeFileSync(path.join(sensorsDir, '2026-06-19-sensors.jsonl'), [
      JSON.stringify({ timestamp: '2026-06-19T08:00:00.000Z', probes: { Top: { temp_c: 28 } } }),
      JSON.stringify({ timestamp: '2026-06-19T14:30:00.000Z', probes: { Top: { temp_c: 30 } } }) // exact end
    ].join('\n') + '\n');

    const app = mountRouter(setupSensorTrendsRouter(), {
      ...defaultTPaths,
      terrarium: { id: 'primary', has_sensors: false }
    });

    const res = await app.get('/api/sensor-trends?format=v2&range=1d&as_of=2026-06-19T14:30:00.000Z');

    expect(res.status).toBe(200);
    expect(res.body.contract_version).toBe('sensor-telemetry-v2');
    expect(res.body.metadata.source_policy).toBe('restored_sensor_cache');
    const inWindowSamples = res.body.buckets.reduce((acc, b) => acc + (b.samples || 0), 0);
    expect(inWindowSamples).toBe(2);
  }, 15000);

  test('demo scope preserves descriptors and reads session cache across window', async () => {
    fs.writeFileSync(path.join(sensorsDir, '2026-06-18-sensors.jsonl'), [
      JSON.stringify({ timestamp: '2026-06-18T20:00:00.000Z', probes: { Canopy: { temp_c: 24, humidity_pct: 61 } } })
    ].join('\n') + '\n');
    fs.writeFileSync(path.join(sensorsDir, '2026-06-19-sensors.jsonl'), [
      JSON.stringify({ timestamp: '2026-06-19T10:00:00.000Z', probes: { Canopy: { temp_c: 25, humidity_pct: 60 } } })
    ].join('\n') + '\n');

    const app = mountRouter(setupSensorTrendsRouter(), {
      ...defaultTPaths,
      demo: true,
      terrarium: { id: 'demo-arcadia', has_sensors: true }
    });

    const res = await app.get('/api/sensor-trends?format=v2&range=1d&as_of=2026-06-19T14:30:00.000Z');

    expect(res.status).toBe(200);
    expect(res.body.contract_version).toBe('sensor-telemetry-v2');
    expect(res.body.metadata.source_policy).toBe('demo_session_cache');
    expect(res.body.buckets).toBeDefined();
    expect(res.body.buckets.reduce((count, bucket) => count + (bucket.samples || 0), 0)).toBe(2);
  }, 15000);

  test('reference zone or missing terrarium returns empty V2 envelope with matching window', async () => {
    const app = mountRouter(setupSensorTrendsRouter(), {
      ...defaultTPaths,
      terrarium: { id: 'ambient', role: 'reference', has_sensors: true }
    });

    const res = await app.get('/api/sensor-trends?format=v2&range=1d&as_of=2026-06-19T14:30:00.000Z');

    expect(res.status).toBe(200);
    expect(res.body.contract_version).toBe('sensor-telemetry-v2');
    expect(res.body.window.id).toBeDefined();
    expect(res.body.metadata.available).toBe(false);
    expect(res.body.metadata.reason).toBe('reference_zone');
    expect(res.body.metadata.source_policy).toBe('pi_sensor_history');
    expect(res.body.buckets).toEqual([]);

    const serverApp = mountRouter(setupSensorTrendsRouter({ sensorHistorySource: 'server' }), {
      ...defaultTPaths,
      terrarium: { id: 'ambient', role: 'reference', has_sensors: true }
    });
    const serverRes = await serverApp.get('/api/sensor-trends?format=v2&range=1d&as_of=2026-06-19T14:30:00.000Z');
    expect(serverRes.status).toBe(200);
    expect(serverRes.body.metadata.source_policy).toBe('server_sensor_authority');
    expect(serverRes.body.metadata.reason).toBe('reference_zone');
  }, 15000);

  test('live Pi failure falls back to restored cache with sanitized error metadata', async () => {
    fs.writeFileSync(path.join(sensorsDir, '2026-06-18-sensors.jsonl'), [
      JSON.stringify({ timestamp: '2026-06-18T20:00:00.000Z', probes: { Top: { temp_c: 24 } } })
    ].join('\n') + '\n');
    fs.writeFileSync(path.join(sensorsDir, '2026-06-19-sensors.jsonl'), [
      JSON.stringify({ timestamp: '2026-06-19T10:00:00.000Z', probes: { Top: { temp_c: 25 } } })
    ].join('\n') + '\n');

    const app = mountRouter(setupSensorTrendsRouter({
      fetchPiHistoryRange: jest.fn().mockRejectedValue(new Error('hub unreachable'))
    }));

    const res = await app.get('/api/sensor-trends?format=v2&range=1d&as_of=2026-06-19T14:30:00.000Z');
    expect(res.status).toBe(200);
    expect(res.body.metadata.source_policy).toBe('restored_sensor_cache');
    expect(res.body.metadata.live_pi_unavailable).toBe(true);
    expect(res.body.metadata.live_pi_error).toBe('SENSOR_HISTORY_UNAVAILABLE');
    expect(res.body.buckets.reduce((count, bucket) => count + (bucket.samples || 0), 0)).toBe(2);
    expect(JSON.stringify(res.body)).not.toContain('hub unreachable');
  }, 15000);
});

describe('Trend backend integration: environment events overnight & timing mode', () => {
  test('overnight schedule carry-in expands into window and respects timing_mode', async () => {
    const baseline = {
      schedules: {
        main_lights: [{ start_time: '20:00', end_time: '04:00', timing_mode: 'wall_clock_end' }]
      }
    };
    fs.writeFileSync(baselineJsonFile, JSON.stringify(baseline));

    const window = boundResolverUtc.resolve({ range: '1d', asOf: '2026-06-19T14:30:00.000Z' });
    const result = buildEnvironmentOccurrencesForWindow(baseline, window);
    expect(result.events.length).toBeGreaterThan(0);
    const morningCarryIn = result.events.find(e => e.starts_at === '2026-06-18T14:30:00.000Z' || e.ends_at === '2026-06-19T04:00:00.000Z');
    expect(morningCarryIn).toBeDefined();
  });
});

describe('Trend backend integration: DST and zoned time transitions', () => {
  test('New York fall-back marks repeated wall hours distinctly with UTC offsets', () => {
    const resolverNy = createTrendWindowResolver({ timezone: 'America/New_York' });
    const win = resolverNy.resolve({
      range: '1d',
      date: '2026-11-01',
      asOf: '2026-11-02T12:00:00Z'
    });
    const slots = resolverNy.generateHourlyBucketSlots(win);
    expect(slots).toHaveLength(25);
    const oneAmSlots = slots.filter(s => s.local_time === '01:00');
    expect(oneAmSlots).toHaveLength(2);
    expect(oneAmSlots[0].repeated_hour).toBe(true);
    expect(oneAmSlots[0].utc_offset).toBe('-04:00');
    expect(oneAmSlots[1].repeated_hour).toBe(true);
    expect(oneAmSlots[1].utc_offset).toBe('-05:00');
  });

  test('Lord Howe 23.5h and 24.5h transition days resolve exact slot counts', () => {
    const resolverLh = createTrendWindowResolver({ timezone: 'Australia/Lord_Howe' });
    const springWin = resolverLh.resolve({ range: '1d', date: '2026-10-04', asOf: '2026-10-05T12:00:00Z' });
    const springSlots = resolverLh.generateHourlyBucketSlots(springWin);
    expect(springSlots).toHaveLength(24); // 23 1h slots + 1 30m slot = 24 slots
    expect(springWin.duration_ms).toBe(23.5 * 3600000);

    const fallWin = resolverLh.resolve({ range: '1d', date: '2026-04-05', asOf: '2026-04-06T12:00:00Z' });
    const fallSlots = resolverLh.generateHourlyBucketSlots(fallWin);
    expect(fallSlots).toHaveLength(25);
    expect(fallWin.duration_ms).toBe(24.5 * 3600000);
  });

  test('Antarctica/Troll 2-hour transition resolves earlier and later disambiguation and handles spring gap', () => {
    const resolverTroll = createTrendWindowResolver({ timezone: 'Antarctica/Troll' });
    const earlier = resolverTroll.zonedWallTimeToInstant('2026-10-25', '01:30', { disambiguation: 'earlier' });
    const later = resolverTroll.zonedWallTimeToInstant('2026-10-25', '01:30', { disambiguation: 'later' });
    expect(earlier).toBe(Date.parse('2026-10-24T23:30:00.000Z'));
    expect(later).toBe(Date.parse('2026-10-25T01:30:00.000Z'));
    expect(Number.isFinite(earlier)).toBe(true);
    expect(Number.isFinite(later)).toBe(true);
    expect(later - earlier).toBe(2 * 3600000);

    const springGap = resolverTroll.zonedWallTimeToInstant('2026-03-29', '01:30');
    expect(springGap).toBeNaN();
  });
});

describe('Trend backend integration: validation and error handling', () => {
  test('rejects invalid as_of timestamp on all V2 endpoints with 400', async () => {
    const sensorsApp = mountRouter(setupSensorTrendsRouter());

    const sRes = await sensorsApp.get('/api/sensor-trends?format=v2&range=1d&as_of=bad-date');

    expect(sRes.status).toBe(400);
    expect(sRes.body.error).toBe('Invalid as_of timestamp.');
  }, 15000);

  test('rejects missing as_of on dependent rolling V2 requests with 400', async () => {
    const sensorsApp = mountRouter(setupSensorTrendsRouter());

    const sRes = await sensorsApp.get('/api/sensor-trends?format=v2&range=1d');

    expect(sRes.status).toBe(400);
    expect(sRes.body.code).toBe('INVALID_AS_OF');
  }, 15000);

  test('bound resolver rejects per-call timezone override with TIMEZONE_OVERRIDE_FORBIDDEN', () => {
    expect(() => boundResolverUtc.resolve({ timezone: 'America/New_York' })).toThrow('Trend window resolver timezone is bound to "Etc/UTC" and cannot be overridden per-call.');
  });

  test.each(['1d&date=2026-06-10', '7d&date=2026-06-19', '30d&date=2026-06-19'])(
    'requires as_of for every dependent V2 request (%s)', async query => {
      const sensorsApp = mountRouter(setupSensorTrendsRouter());
      expect((await sensorsApp.get(`/api/sensor-trends?format=v2&range=${query}`)).status).toBe(400);
    }, 15000
  );

  test('rejects explicit spans that exceed the selected range', async () => {
    const app = mountRouter(setupSensorTrendsRouter());
    const res = await app.get('/api/sensor-trends?format=v2&range=7d&start=2020-01-01&end=2026-01-01&as_of=2026-01-01T12:00:00.000Z');
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('TREND_WINDOW_RANGE_INVALID');
  }, 15000);

  test('maps asynchronous V2 sensor failures through Express', async () => {
    const app = mountRouter(setupSensorTrendsRouter({
      fetchAllCanonicalHistory: jest.fn().mockRejectedValue(Object.assign(new Error('authority down'), { code: 'SENSOR_HISTORY_UNAVAILABLE' })),
      sensorHistorySource: 'server'
    }));
    const res = await app.get('/api/sensor-trends?format=v2&range=1d&as_of=2026-06-19T14:30:00.000Z');
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ code: 'SENSOR_HISTORY_UNAVAILABLE', error: 'authority down' });
  }, 15000);
});

describe('Trend backend integration: descriptors, exact cache availability, and Arcadia timestamps', () => {
  test('preserves known descriptors when no V2 rows fall inside the window', () => {
    const window = boundResolverUtc.resolve({ range: '1d', asOf: '2026-06-19T14:30:00.000Z' });
    const payload = aggregateSensorTrendsForWindow({
      contract_version: 'sensor-telemetry-v2',
      probe_series: [{ series_id: 'series-top', name: 'Top', recorded_label: 'Top', purpose: 'basking' }],
      rows: [{ observed_at_utc: '2026-06-18T14:29:59.999Z', readings: { 'series-top': { temp_c: 24 } } }]
    }, [], window, { format: 'v2', terrariumId: 'primary', allowLegacy: true });
    expect(payload.probe_series).toEqual([expect.objectContaining({ series_id: 'series-top', name: 'Top' })]);
    expect(payload.buckets.every(bucket => bucket.samples === 0)).toBe(true);
  });

  test('preserves the complete descriptor envelope when only one series has in-window rows', () => {
    const window = boundResolverUtc.resolve({ range: '1d', asOf: '2026-06-19T14:30:00.000Z' });
    const payload = aggregateSensorTrendsForWindow({
      contract_version: 'sensor-telemetry-v2',
      probe_series: [
        { series_id: 'series-top', name: 'Top', recorded_label: 'Top', purpose: 'basking' },
        { series_id: 'series-low', name: 'Low', recorded_label: 'Low', purpose: 'cool side' }
      ],
      rows: [{ observed_at_utc: '2026-06-19T10:00:00.000Z', readings: { 'series-top': { temp_c: 24 } } }]
    }, [], window, { format: 'v2', terrariumId: 'primary', allowLegacy: true });
    expect(payload.probe_series.map(item => item.series_id)).toEqual(['series-low', 'series-top']);
  });

  test('does not advertise cache availability when file rows are outside exact bounds', async () => {
    fs.writeFileSync(path.join(sensorsDir, '2026-06-18-sensors.jsonl'), `${JSON.stringify({ timestamp: '2026-06-18T12:00:00.000Z', probes: { Top: { temp_c: 24 } } })}\n`);
    const app = mountRouter(setupSensorTrendsRouter({ fetchPiHistoryRange: jest.fn().mockRejectedValue(new Error('offline')) }));
    const res = await app.get('/api/sensor-trends?format=v2&range=1d&as_of=2026-06-19T14:30:00.000Z');
    expect(res.status).toBe(503);
  }, 15000);

  test.each([
    ['2026-03-08', '03:30:00', '-07:00'],
    ['2026-11-01', '01:30:00', '-07:00']
  ])('materializes Arcadia %s %s sensor wall time with authoritative offset %s', (anchorDate, clock, offset) => {
    const scenario = buildArcadiaScenario({ anchorDate, seed: 'trend-window' });
    const workspace = materializeToTempWorkspace(scenario);
    try {
      const file = path.join(workspace.paths.sensorsDir, `${anchorDate}-sensors.jsonl`);
      const rows = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(JSON.parse);
      const row = rows.find(item => item.timestamp.includes(`T${clock}`));
      expect(row.timestamp).toBe(`${anchorDate}T${clock}${offset}`);
      expect(Number.isFinite(Date.parse(row.timestamp))).toBe(true);
    } finally { workspace.cleanup(); }
  });

  test('omits every nonexistent spring-forward quarter-hour and compiles the real Demo workspace', async () => {
    const anchorDate = '2026-03-08';
    const scenario = buildArcadiaScenario({ anchorDate, seed: 'trend-window-gap' });
    expect(scenario.sensor_history.rows.some(row => row.timestamp.startsWith(`${anchorDate}T02:`))).toBe(false);
    expect(scenario.sensor_history.omissions.filter(item => item.timestamp.startsWith(`${anchorDate}T02:`))).toHaveLength(4);
    const workspace = materializeToTempWorkspace(scenario);
    try {
      const file = path.join(workspace.paths.sensorsDir, `${anchorDate}-sensors.jsonl`);
      const rows = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(JSON.parse);
      expect(rows.every(row => /[+-]\d{2}:\d{2}$/.test(row.timestamp))).toBe(true);
      expect(rows.some(row => row.timestamp.includes('T02:'))).toBe(false);

      const service = createSensorsService(sensorDepsForMaterializedDemo(workspace.root));
      const payload = await service.compileSensorTrendWindow({
        query: { range: '1d', as_of: '2026-03-08T20:00:00.000Z' },
        tPaths: { ...defaultTPaths, demo: true, sensorsDir: workspace.paths.sensorsDir,
          terrarium: { id: 'demo-arcadia', has_sensors: true } },
        referenceZoneId: 'ambient',
        isReferenceZone: () => false
      });
      expect(payload.metadata.source_policy).toBe('demo_session_cache');
      expect(payload.buckets.some(bucket => bucket.samples > 0)).toBe(true);
    } finally { workspace.cleanup(); }
  });
});

describe('Trend backend integration: successful sensor comparison envelopes', () => {
  test('empty/reference responses include an empty nested comparison envelope', async () => {
    const app = mountRouter(setupSensorTrendsRouter(), {
      ...defaultTPaths, terrarium: { id: 'ambient', role: 'reference', has_sensors: true }
    });
    const res = await app.get('/api/sensor-trends?format=v2&range=1d&comparison=previous_day&as_of=2026-06-19T14:30:00.000Z');
    expect(res.status).toBe(200);
    expect(res.body.comparison).toMatchObject({ contract_version: 'sensor-telemetry-v2', buckets: [] });
    expect(res.body.comparison.window.key).toBe('previous_day');
  }, 15000);

  test('Pi failure cache fallback exact-filters and returns nested comparison data', async () => {
    for (const [date, timestamp] of [['2026-06-18', '2026-06-18T14:00:00.000Z'], ['2026-06-19', '2026-06-19T14:00:00.000Z']]) {
      fs.writeFileSync(path.join(sensorsDir, `${date}-sensors.jsonl`), `${JSON.stringify({ timestamp, probes: { Top: { temp_c: 24 } } })}\n`);
    }
    const app = mountRouter(setupSensorTrendsRouter({ fetchPiHistoryRange: jest.fn().mockRejectedValue(new Error('offline')) }));
    const res = await app.get('/api/sensor-trends?format=v2&range=1d&comparison=previous_day&as_of=2026-06-19T14:30:00.000Z');
    expect(res.status).toBe(200);
    expect(res.body.metadata.source_policy).toBe('restored_sensor_cache');
    expect(res.body.comparison).toBeDefined();
    expect(res.body.comparison.window.key).toBe('previous_day');
    expect(res.body.comparison.buckets.some(bucket => bucket.samples > 0)).toBe(true);
  }, 15000);
});
