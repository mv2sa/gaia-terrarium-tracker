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
function mount({ tPaths = scope, compile = jest.fn(async () => payload), config = jest.fn(() => ({ temperatureUnit: 'f' })),
  user = { id: 'one', role: 'keeper' }, enabled = true } = {}) {
  const app = express();
  app.use((req, res, next) => { req.tPaths = tPaths; req.auth = { user }; next(); });
  app.use(createAuthorizationGate({ localAuthEnabled: () => enabled }));
  const legacy = jest.fn();
  app.use(createSensorTrendsRouter({ sensorsService: { compileSensorTrendWindow: compile },
    trendRangeDays: TREND_RANGE_DAYS, normalizeRange, isValidTrendDate: value => Boolean(parseDate(value)),
    aggregateSensorTrends: legacy, formatSensorTrendsExport, explicitTerrariumId: registry.explicitTerrariumId,
    loadConfig: config, referenceZoneId: 'room', isReferenceZone: t => t.role === 'reference' }));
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
