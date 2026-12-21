'use strict';

const express = require('express');
const request = require('supertest');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { createSensorTrendsRouter } = require('../routes/sensor-trends');
const { createRegistryService } = require('../lib/services/registry');
const { createSensorsService } = require('../lib/services/sensors');
const { createConfigService } = require('../lib/services/config');
const { createAuthorizationGate } = require('../lib/middleware/authorization-gate');
const { decideApplicationAccess } = require('../lib/application-authorization');
const { formatSensorTrendsExport } = require('../lib/sensor-trends-export');
const { createTrendWindowResolver, TREND_RANGE_DAYS, parseDate, normalizeRange } = require('../lib/trend-window');
const { trackTempDir, cleanupTempDirs } = require('./temp-dir-cleanup')(fs);

afterAll(cleanupTempDirs);
const endpoint = '/api/sensor-trends/export';
const query = { terrarium: 'tank-42', format: 'json', date: '2026-11-01', range: '1d', as_of: '2026-11-10T12:34:56.789Z' };
const scope = { terrariumId: query.terrarium, terrarium: { id: query.terrarium }, notesDir: '/fixture',
  configFile: '/fixture/config.json', sensorsDir: '/fixture/sensors' };
const resolver = createTrendWindowResolver({ timezone: 'America/New_York' });
const registry = createRegistryService({ fs, path, notesDir: '/fixture', registryFile: '/fixture/registry.json' });
const payload = { contract_version: 'sensor-telemetry-v2', range: '1d', probe_series: [], buckets: [],
  window: resolver.resolve({ ...query, asOf: query.as_of }), metadata: { source_policy: 'server_sensor_authority' } };
function mount({ tPaths = scope, compile = jest.fn(async () => payload), resolveReferenceContext, config = jest.fn(() => ({ temperatureUnit: 'f' })),
  user = { id: 'one', role: 'keeper' }, enabled = true } = {}) {
  const app = express();
  app.use((req, res, next) => { req.tPaths = tPaths; req.auth = { user }; next(); });
  app.use(createAuthorizationGate({ localAuthEnabled: () => enabled }));
  const legacy = jest.fn();
  app.use(createSensorTrendsRouter({ sensorsService: { compileSensorTrendWindow: compile },
    trendRangeDays: TREND_RANGE_DAYS, normalizeRange, isValidTrendDate: value => Boolean(parseDate(value)),
    aggregateSensorTrends: legacy, formatSensorTrendsExport, explicitTerrariumId: registry.explicitTerrariumId,
    loadConfig: config, resolveReferenceContext, referenceZoneId: 'room', isReferenceZone: t => t.role === 'reference' }));
  return { agent: request(app), compile, config, legacy };
}

test.each(['1d', '24h', '7d', '30d', '90d', '1y'])('compiles exactly one scoped primary v2 window for %s', async range => {
  const { agent, compile, config, legacy } = mount();
  const res = await agent.get(endpoint).query({ ...query, range }).expect(200);
  expect(compile).toHaveBeenCalledTimes(1);
  expect(compile).toHaveBeenCalledWith({ tPaths: scope, referenceZoneId: 'room', isReferenceZone: expect.any(Function),
    query: { format: 'v2', range: range === '24h' ? '1d' : range, date: query.date, as_of: query.as_of } });
  expect(config).toHaveBeenCalledWith(scope, { strict: true });
  expect(legacy).not.toHaveBeenCalled();
  expect(res.body.telemetry).toEqual(payload);
  expect(res.body.units.display_temperature).toBe('f');
  expect(res.headers['cache-control']).toBe('private, no-store');
  expect(res.headers['content-disposition']).toBe('attachment; filename="gaia-sensor-trends-tank-42-1d-2026-11-01.json"');
  expect(res.headers['x-content-type-options']).toBe('nosniff');
});

test.each([
  { terrarium: undefined }, { terrarium: '' }, { terrarium: ' ' }, { terrarium: 'tank-42\r\n' },
  { terrarium: ['tank-42', 'tank-42'] }, { terrarium: '../tank-42' }, { format: undefined }, { format: 'v2' },
  { format: ['csv', 'json'] }, { range: '2y' }, { range: '367d' }, { range: 'constructor' }, { range: undefined },
  { range: ['1d', '2y'] }, { start: '2022-01-01' }, { end: query.date }, { comparison: 'previous_year' },
  { date: '2026-02-29' }, { date: '9999-12-31' }, { date: undefined }, { date: [query.date, query.date] }, { as_of: undefined },
  { as_of: '2026-02-31T01:01:01Z' }, { as_of: '2026-12-01T01:01:01' }, { as_of: '2026-01-01T12:30:00+33:99' }
])('rejects bad request %j before any acquisition', async bad => {
  const { agent, compile, config } = mount();
  const res = await agent.get(endpoint).query({ ...query, ...bad }).expect(400);
  expect(res.headers['cache-control']).toBe('private, no-store');
  expect(res.headers['content-disposition']).toBeUndefined();
  expect(config).not.toHaveBeenCalled();
  expect(compile).not.toHaveBeenCalled();
});

test.each([[{ terrariumId: 'other' }, 404], [{ terrarium: { id: 'other' } }, 404],
  [{ terrarium: { id: query.terrarium, role: 'reference' } }, 400], [{ demo: true }, 503],
  [{ notesDir: null }, 503], [{ configFile: {} }, 503], [{ sensorsDir: '' }, 503]])('rejects inconsistent scope %j', async (overrides, status) => {
  const { agent, compile, config } = mount({ tPaths: { ...scope, ...overrides } });
  await agent.get(endpoint).query(query).expect(status);
  expect(config).not.toHaveBeenCalled();
  expect(compile).not.toHaveBeenCalled();
});

test.each([400, 503, 500])('redacts compiler errors %i before attachment headers', async status => {
  const { agent } = mount({ compile: async () => { throw Object.assign(new Error('PRIVATE'), { status, code: 'PRIVATE' }); } });
  const res = await agent.get(endpoint).query({ ...query, format: 'csv' }).expect(status);
  expect(res.headers['content-disposition']).toBeUndefined();
  expect(res.text).not.toContain('PRIVATE');
});

test('configuration and telemetry failures never masquerade as empty downloads', async () => {
  const badConfig = mount({ config: () => { throw new Error('PRIVATE'); } });
  const res = await badConfig.agent.get(endpoint).query(query).expect(503);
  expect(res.text).not.toContain('PRIVATE');
  expect(badConfig.compile).not.toHaveBeenCalled();
  const unavailable = mount({ compile: async () => ({ metadata: { available: false } }) });
  await unavailable.agent.get(endpoint).query(query).expect(409);
  const wrongSource = mount({ tPaths: { ...scope, demo: true, workspaceKey: 'synthetic' } });
  await wrongSource.agent.get(endpoint).query(query).expect(503);
});

test.each([{ role: 'other' }, { role: 'demo' }, { disabled: true }, { removed: true }, { revocation_pending: true }, { id: '' }])(
  'denies unauthorized account %j for GET and HEAD', async invalid => {
    const { agent, compile } = mount({ user: { id: 'member', role: 'keeper', ...invalid } });
    await agent.get(endpoint).query(query).expect(403);
    await agent.head(endpoint).query(query).expect(403);
    expect(compile).not.toHaveBeenCalled();
  });

test('only active invited demo readers with trusted sandbox scope have the scoped GET capability', () => {
  const policy = { method: 'GET', path: endpoint, localAuthEnabled: true, isDemoScope: true };
  const user = { id: 'demo-reader', role: 'demo' };
  expect(decideApplicationAccess({ ...policy, user })).toMatchObject({ classification: 'keeper', allowed: true });
  for (const invalid of [null, {}, { ...user, id: ' ' }, { ...user, role: 'invalid' }, { ...user, disabled: true }]) {
    expect(decideApplicationAccess({ ...policy, user: invalid }).allowed).toBe(false);
  }
  expect(decideApplicationAccess({ ...policy, user, method: 'POST' }).allowed).toBe(false);
});

test('owner and development mode retain read access; CSV and HEAD carry download headers', async () => {
  const { agent } = mount({ user: { id: 'two', role: 'owner' } });
  const params = { ...query, format: 'csv' };
  const res = await agent.get(endpoint).query(params).expect(200);
  expect(res.headers['content-type']).toContain('text/csv; charset=utf-8');
  expect(res.text).toMatch(/^terrarium_id,.*\r\n$/);
  const head = await agent.head(endpoint).query(params).expect(200);
  expect(head.headers['content-disposition']).toEqual(res.headers['content-disposition']);
  expect(head.text).toBeUndefined();
  await mount({ enabled: false, user: null }).agent.get(endpoint).query(query).expect(200);
});

test.each(['pi', 'server'])('Demo on %s reads only synthetic workspace even with real sentinels', async selectedSource => {
  const root = trackTempDir(path.join(os.tmpdir(), 'trends-export-'));
  const dir = path.join(root, 'session');
  const tPaths = { ...scope, demo: true, workspaceKey: 'demo-key', notesDir: dir,
    configFile: path.join(dir, 'config.json'), sensorsDir: path.join(dir, 'sensors') };
  const forbidden = jest.fn(() => { throw new Error('Real authority accessed'); });
  for (const target of [dir, path.join(root, query.terrarium), path.join(root, 'room')]) {
    fs.mkdirSync(path.join(target, 'sensors'), { recursive: true });
    fs.writeFileSync(path.join(target, 'config.json'), JSON.stringify({ temperatureUnit: target === dir ? 'f' : 'c' }));
    const row = { timestamp: '2026-11-01T06:05:00Z', probes: { [target === dir ? 'Synthetic' : 'PRIVATE']: { temp_c: 21.5 } } };
    fs.writeFileSync(path.join(target, 'sensors', '2026-11-01-sensors.jsonl'), JSON.stringify(row) + '\n');
  }
  const service = createSensorsService({ fs, path, notesDir: root, selectedSource, trendWindowResolver: resolver,
    terrariumIdPattern: /^[\w-]+$/, trendFetchPiHistoryRange: forbidden, trendFetchAllCanonicalHistory: forbidden,
    logicalSeriesResolver: forbidden });
  const { loadConfig } = createConfigService({ fs, getTerrariumPaths: forbidden, withConfigDefaults: config => config });
  const { agent } = mount({ tPaths, compile: service.compileSensorTrendWindow, config: loadConfig,
    user: { id: 'invited', role: 'demo' } });
  await agent.get(endpoint).query({ ...query, terrarium: 'room' }).expect(404);
  const json = await agent.get(endpoint).query(query).expect(200);
  const csv = await agent.get(endpoint).query({ ...query, format: 'csv' }).expect(200);
  expect(json.body.units.display_temperature).toBe('f');
  for (const res of [csv, json]) {
    expect(res.text).toContain('Synthetic');
    expect(res.text).toContain('demo_session_cache');
    expect(res.text).not.toMatch(/PRIVATE|demo-key/);
  }
  expect(forbidden).not.toHaveBeenCalled();
});

test.each([['2026-11-10', 24], ['2026-11-01', 25], ['2026-03-08', 23]])('v2 parity on %s (%i slots)', async (date, slots) => {
  const service = createSensorsService({ fs, path, notesDir: trackTempDir(path.join(os.tmpdir(), 'trend-parity-')),
    trendWindowResolver: resolver, terrariumIdPattern: /^[\w-]+$/, trendFetchPiHistoryRange: async () => [] });
  const { agent } = mount({ compile: service.compileSensorTrendWindow });
  const api = await agent.get('/api/sensor-trends').query({ ...query, date, format: 'v2' }).expect(200);
  const res = await agent.get(endpoint).query({ ...query, date }).expect(200);
  expect(res.body.telemetry).toEqual(api.body);
  expect(res.body.telemetry.buckets).toHaveLength(slots);
  expect(res.body.telemetry.buckets.every(b => b.temp_c === null)).toBe(true);
});

describe('v2 period isolation', () => {
  const reading = { timestamp: '2026-03-10T01:00:00Z', probes: { Upper: { temp_c: 25.25 } } };
  function requestWindow(read, changes = {}, now = Date.now) {
    const service = createSensorsService({
      fs, path, notesDir: trackTempDir(path.join(os.tmpdir(), 'trend-window-')), terrariumIdPattern: /^[\w-]+$/,
      trendWindowResolver: createTrendWindowResolver({ timezone: 'America/Los_Angeles' }), now,
      trendFetchPiHistoryRange: (id, ...args) => id === 'room' ? [] : read(id, ...args), trendComparisonTimeoutMs: 100
    });
    return mount({ compile: service.compileSensorTrendWindow }).agent.get('/api/sensor-trends').query({
      ...query, format: 'v2', range: '7d', date: '2026-03-11', comparison: 'previous_week', ...changes
    });
  }

  test.each(['offline', 'timeout'])('keeps the current plots when only the comparison is %s', async failure => {
    const read = jest.fn().mockResolvedValueOnce([reading]).mockImplementationOnce(async (_id, _from, _to, { signal }) => {
      if (failure === 'offline') throw new Error('private diagnostics');
      return new Promise(resolve => signal.addEventListener('abort', () => resolve([]), { once: true }));
    });
    const res = await requestWindow(read).expect(200);
    expect(res.body.buckets[4].temp_c).toBe(25.25);
    expect(res.body.comparison).toMatchObject({
      window: res.body.window.comparison, buckets: [], metadata: { available: false, reason: 'comparison_unavailable' }
    });
    expect(res.text).not.toContain('private diagnostics');
    expect(read.mock.calls[1][3].signal.aborted).toBe(failure === 'timeout');
  });

  test('a primary read that uses the comparison budget keeps its readings and starts no comparison', async () => {
    let elapsed = 0;
    const read = jest.fn(async () => { elapsed = 24000; return [reading]; });
    const res = await requestWindow(read, {}, () => elapsed).expect(200);
    expect(res.body.buckets[4].temp_c).toBe(25.25);
    expect(res.body.comparison.metadata).toMatchObject({ available: false, reason: 'comparison_unavailable' });
    expect(read).toHaveBeenCalledTimes(1);
  });

  test.each(['disabled', 'failed', 'damaged', 'failed-damaged', 'empty', 'live'])('chart, comparison and downloads use the correct registered reference (%s)', async mode => {
    const notesDir = trackTempDir(path.join(os.tmpdir(), 'trend-room-'));
    const sensors = path.join(notesDir, 'room', 'sensors');
    fs.mkdirSync(sensors, { recursive: true });
    const readings = [reading, { ...reading, timestamp: '2026-03-03T01:00:00Z' }];
    for (const { timestamp } of readings) {
      const row = { timestamp, probes: { Air: { temp_c: 21 } } };
      const extra = mode.endsWith('damaged') ? 'invalid line\n' : '';
      fs.writeFileSync(path.join(sensors, `${resolver.civilDate(Date.parse(timestamp))}-sensors.jsonl`), JSON.stringify(row) + '\n' + extra);
    }
    const read = jest.fn(async id => {
      if (id === query.terrarium) return readings;
      if (mode.startsWith('failed')) throw new Error('offline');
      if (mode === 'live') return readings.map(({ timestamp }) => ({ timestamp, probes: { Air: { temp_c: 23 } } }));
      return [];
    });
    const service = createSensorsService({ fs, path, notesDir, terrariumIdPattern: /^[\w-]+$/,
      trendWindowResolver: resolver, trendFetchPiHistoryRange: read });
    const enabled = !['disabled', 'damaged'].includes(mode);
    const resolveReferenceContext = jest.fn(() => ({ referenceZone: { id: 'room', role: 'reference', has_sensors: enabled } }));
    const { agent } = mount({ compile: service.compileSensorTrendWindow, resolveReferenceContext });
    const params = { ...query, range: '7d', date: '2026-03-11' };
    const chart = await agent.get('/api/sensor-trends').query({ ...params, format: 'v2', comparison: 'previous_week' }).expect(200);
    const download = await agent.get(endpoint).query(params).expect(200);
    const csv = await agent.get(endpoint).query({ ...params, format: 'csv' }).expect(200);
    const restored = ['disabled', 'failed'].includes(mode);
    const expected = restored ? 4.25 : mode === 'live' ? 2.25 : null;
    for (const period of [chart.body, chart.body.comparison, download.body.telemetry]) {
      expect(period.metadata).toMatchObject({ source_policy: 'pi_sensor_history', ambient_available: expected !== null, cache_partial: false });
      expect(period.metadata.ambient_cache_partial).toBe(restored);
      expect(period.metadata.ambient_cache_days).toBe(restored ? 1 : undefined);
      expect(period.metadata.ambient_cache_expected_days).toBe(restored ? 7 : undefined);
      expect(period.metadata.ambient_source).toBe(restored ? 'restored_sensor_cache' : mode === 'live' ? 'pi_sensor_history' : 'unavailable');
      expect(period.buckets[4]).toMatchObject({ temp_c: 25.25, ambient_temp_delta_c: expected });
    }
    const [header, ...lines] = csv.text.trimEnd().split('\r\n');
    const fields = lines[8].split(',').map(value => value.replace(/^"|"$/g, ''));
    const result = Object.fromEntries(header.split(',').map((key, index) => [key, fields[index]]));
    expect(result).toMatchObject({ temp_c: '25.25', ambient_temp_delta_c: String(expected ?? ''),
      ambient_source: chart.body.metadata.ambient_source, ambient_cache_partial: String(restored),
      ambient_cache_days: restored ? '1' : '', ambient_cache_expected_days: restored ? '7' : '' });
    expect(resolveReferenceContext).toHaveBeenCalledTimes(3);
    expect(read.mock.calls.map(([id]) => id)).toEqual(Array(4).fill(enabled ? [query.terrarium, 'room'] : [query.terrarium]).flat());
  });

  test.each([['90d', 'previous_day'], ['90d', 'previous_month'], ['1y', 'previous_week'], ['1y', 'previous_year']])(
    '%s averages use the primary civil boundaries shifted to %s', async (range, comparison) => {
      const { body } = await requestWindow(async () => [reading], { range, comparison }).expect(200);
      const prior = body.comparison;
      expect(prior.buckets).toHaveLength(body.buckets.length);
      const offset = (period, bucket) => Date.parse(bucket.local_date) - Date.parse(period.window.intersecting_dates[0]);
      for (const [i, bucket] of prior.buckets.entries()) {
        expect(offset(prior, bucket)).toBe(offset(body, body.buckets[i]));
        expect(bucket.starts_at).toBe(i === 0 ? prior.window.start_at : prior.buckets[i - 1].ends_at);
        expect(bucket.starts_at).not.toBe(body.buckets[i].starts_at);
      }
      expect(prior.buckets.at(-1).ends_at).toBe(prior.window.end_at);
    }
  );

  test('a weekly comparison moves the measurements as well as its labels', async () => {
    const rows = ['2025-12-13T12:00:00Z', '2025-12-14T12:00:00Z', '2025-12-20T12:00:00Z'].map((timestamp, i) =>
      ({ timestamp, probes: { Upper: { temp_c: 20 + 2 * i } } }));
    const { body } = await requestWindow(async () => rows, { range: '90d', comparison: 'previous_day' }).expect(200);
    expect(body.buckets[1]).toMatchObject({ local_date: '2025-12-14', temp_c: 23 });
    expect(body.comparison.buckets[1]).toMatchObject({ local_date: '2025-12-13', temp_c: 21 });
  });

  function requestApia(range, date, comparison, rows) {
    const service = createSensorsService({ fs, path, notesDir: trackTempDir(path.join(os.tmpdir(), 'trend-skipped-')),
      terrariumIdPattern: /^[\w-]+$/, trendWindowResolver: createTrendWindowResolver({ timezone: 'Pacific/Apia' }),
      trendFetchPiHistoryRange: async () => rows });
    const { agent } = mount({ compile: service.compileSensorTrendWindow });
    return agent.get('/api/sensor-trends').query({ ...query, date, range, comparison, format: 'v2' }).expect(200);
  }

  test.each(['90d', '1y'])('%s shifts January 1 to December 25 across Apia’s skipped date', async range => {
    const rows = ['2011-12-24T22:00:00Z', '2011-12-25T22:00:00Z'].map((timestamp, i) =>
      ({ timestamp, probes: { Upper: { temp_c: 20 + 2 * i } } }));
    const { body } = await requestApia(range, '2012-01-10', 'previous_week', rows);
    const prior = body.comparison;
    expect(prior.window.intersecting_dates).toHaveLength(body.window.intersecting_dates.length);
    const index = body.buckets.findIndex(bucket => bucket.local_date === '2012-01-01');
    expect(prior.buckets[index - 1]).toMatchObject({ temp_c: 20, ends_at: '2011-12-25T10:00:00.000Z' });
    expect(prior.buckets[index]).toMatchObject({ local_date: '2011-12-25', temp_c: 22 });
  });

  test('a skipped day inside a week does not remove a comparison with valid boundaries', async () => {
    const { body } = await requestApia('90d', '2012-01-10', 'previous_month', []);
    expect(body.window.intersecting_dates).toHaveLength(89);
    expect(body.comparison.window.intersecting_dates).toHaveLength(90);
    const index = body.buckets.findIndex(bucket => bucket.local_date === '2012-01-01');
    expect(body.comparison.buckets[index].local_date).toBe('2011-12-02');
  });

  test.each([
    ['7d', '2012-01-06', 'previous_week', 7],
    ['7d', '2012-01-02', 'previous_week', 6],
    ['30d', '2012-01-10', 'previous_week', 29],
    ['90d', '2012-02-28', 'previous_month', 14]
  ])('%s ending %s preserves the main period when a comparison boundary is missing', async (range, date, shift, count) => {
    const { body } = await requestApia(range, date, shift, [{ ...reading, timestamp: '2012-01-02T02:00:00Z' }]);
    expect(body.buckets).toHaveLength(count);
    expect(body.buckets.some(row => row.temp_c === 25.25)).toBe(true);
    expect(body.comparison.metadata).toMatchObject({ available: false, reason: 'comparison_unavailable' });
  });

  test('prior only: no replacement of missing primary measurements', async () => {
    const prior = { ...reading, timestamp: '2026-03-03T01:00:00Z' };
    const read = jest.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([prior]);
    const res = await requestWindow(read).expect(200);
    expect(res.body.buckets.map(b => b.temp_c)).toEqual(Array(7).fill(null));
    expect(res.body.comparison.buckets[4].temp_c).toBe(25.25);
    await requestWindow(jest.fn().mockRejectedValue(new Error('offline'))).expect(503);
  });

  test('missing reference registration never uses a default room or prevents the primary chart', async () => {
    const read = jest.fn(async () => [reading]);
    const service = createSensorsService({ fs, path, notesDir: trackTempDir(path.join(os.tmpdir(), 'trend-no-room-')),
      terrariumIdPattern: /^[\w-]+$/, trendWindowResolver: resolver, trendFetchPiHistoryRange: read });
    const { agent } = mount({ compile: service.compileSensorTrendWindow,
      resolveReferenceContext: () => ({ referenceZone: null, configurationError: new Error('private detail') }) });
    const chart = await agent.get('/api/sensor-trends').query({ ...query, range: '7d', date: '2026-03-11', format: 'v2' }).expect(200);
    expect(chart.body.buckets[4]).toMatchObject({ temp_c: 25.25, ambient_temp_delta_c: null });
    expect(chart.body.metadata).toMatchObject({ ambient_available: false, ambient_acquisition: { source_id: null, status: 'not_acquired' } });
    expect(chart.text).not.toContain('private detail');
    expect(read.mock.calls.map(([id]) => id)).toEqual([query.terrarium]);
  });

  test.each(['90d', '1y'])('includes empty calendar intervals in %s', async range => {
    const res = await requestWindow(async () => [], { range, comparison: 'none' }).expect(200);
    const { buckets, window } = res.body;
    expect(buckets[0].starts_at).toBe(window.start_at);
    expect(buckets.at(-1).ends_at).toBe(window.end_at);
    expect(buckets.slice(1).every((b, i) => b.starts_at === buckets[i].ends_at)).toBe(true);
    expect(buckets.map(b => b.label)).toEqual(range === '1y'
      ? ['2025-03', '2025-04', '2025-05', '2025-06', '2025-07', '2025-08', '2025-09',
        '2025-10', '2025-11', '2025-12', '2026-01', '2026-02', '2026-03']
      : ['2025-12-07', '2025-12-14', '2025-12-21', '2025-12-28', '2026-01-04', '2026-01-11',
        '2026-01-18', '2026-01-25', '2026-02-01', '2026-02-08', '2026-02-15', '2026-02-22',
        '2026-03-01', '2026-03-08']);
  });
});

test('CSV and JSON keep all Celsius series and explicit civil gaps across the fall clock change', async () => {
  const rows = ['2026-11-01T03:30:00Z', '2026-11-03T04:30:00Z'].map(timestamp => ({
    timestamp, probes: { Upper: { temp_c: 25.002 }, Lower: { temp_c: 25, humidity_pct: 0 } }
  }));
  const service = createSensorsService({ fs, path, notesDir: trackTempDir(path.join(os.tmpdir(), 'trend-civil-')),
    trendWindowResolver: resolver, terrariumIdPattern: /^[\w-]+$/, trendFetchPiHistoryRange: async id => id === 'room' ? [] : rows });
  const { agent } = mount({ compile: service.compileSensorTrendWindow });
  const params = { ...query, date: '2026-11-04', range: '7d' };
  const api = await agent.get('/api/sensor-trends').query({ ...params, format: 'v2', comparison: 'previous_week' }).expect(200);
  const json = await agent.get(endpoint).query(params).expect(200);
  const csv = await agent.get(endpoint).query({ ...params, format: 'csv' }).expect(200);
  const { telemetry, units } = json.body;
  expect(units).toMatchObject({ temperature: 'c', display_temperature: 'f' });
  expect(telemetry.buckets).toEqual(api.body.buckets);
  expect(telemetry.window.id).toBe(api.body.window.id);
  expect(telemetry.window.anchor_at).toBe(query.as_of);
  expect(telemetry.buckets.map(b => b.local_date)).toEqual([
    '2026-10-29', '2026-10-30', '2026-10-31', '2026-11-01', '2026-11-02', '2026-11-03', '2026-11-04'
  ]);
  expect(telemetry.buckets[3]).toMatchObject({ starts_at: '2026-11-01T04:00:00.000Z',
    ends_at: '2026-11-02T05:00:00.000Z', samples: 0, temp_c: null, humidity_pct: null });
  expect(telemetry.buckets[2].temp_c).toBeCloseTo(25.001, 5);
  expect(telemetry.buckets[2].temp_gradient_c).toBeCloseTo(0.002, 5);
  expect(telemetry.buckets[4].humidity_pct).toBe(0);
  expect(telemetry.probe_series).toHaveLength(2);
  for (const res of [json, csv]) expect(res.text).not.toMatch(/comparison|previous_week/);
  // These fixture labels and values contain no commas or embedded quotes.
  const [, ...records] = csv.text.trimEnd().split('\r\n');
  expect(records).toHaveLength(21);
  for (const [i, text] of records.entries()) {
    const fields = text.split(',').map(field => field.replace(/^"|"$/g, ''));
    const bucket = telemetry.buckets[Math.floor(i / 3)];
    const id = telemetry.probe_series[i % 3 - 1]?.series_id;
    const values = id ? bucket.probes[id] : bucket;
    expect(fields[4]).toBe(telemetry.window.id);
    expect(fields[7]).toBe(query.as_of);
    expect(fields[13]).toBe(bucket.local_date);
    expect(fields[18]).toBe(id || '');
    expect(fields.slice(22, 24)).toEqual([String(values.temp_c ?? ''), String(values.humidity_pct ?? '')]);
    expect(fields[29]).toBe(String(values.temp_c === null && values.humidity_pct === null));
  }
});
