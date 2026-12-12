'use strict';

const { createSensorWindowLoader } = require('../lib/sensors-window-loader');
const { createTrendWindowResolver } = require('../lib/trend-window');

const resolver = createTrendWindowResolver({ timezone: 'Etc/UTC' });
const window = resolver.resolve({ range: '7d', asOf: '2026-06-19T12:00:00.000Z' });
const cache = { rows: [], available: false, expectedDays: 7, daysWithRows: 0 };

function loader(read) {
  return createSensorWindowLoader({
    piSensorId: terrarium => terrarium.id, fetchPiHistoryRange: read,
    sensorTrendError: (code, message, status) => Object.assign(new Error(message), { code, status })
  });
}

function args(overrides = {}) {
  return { terrarium: { id: 'tank' }, window, refZoneId: null, cache, ambientCache: cache,
    adapterOpts: { terrariumId: 'tank', allowLegacy: true }, diagnostics: [], ...overrides };
}

test('live Pi rows preserve invalid timestamp provenance', async () => {
  const read = jest.fn(async () => [{ timestamp: 'bad', probes: {} }]);
  const input = args();
  const result = await loader(read).loadPiOrCacheWindow(input);
  expect(result.source).toBe('pi_sensor_history');
  expect(result.terrariumV2.source_exclusion_provenance).toEqual(
    expect.arrayContaining([expect.objectContaining({ reason: 'unparseable_time', count: 1 })])
  );
  expect(input.diagnostics).toContainEqual(expect.objectContaining({ code: 'TIMESTAMP_PARSE_FAILURE' }));
});

test('failed Pi read falls back to available cache and fails closed without it', async () => {
  const error = Object.assign(new Error('offline'), { code: 'SENSOR_OFFLINE' });
  const instance = loader(async () => { throw error; });
  const result = await instance.loadPiOrCacheWindow(args({ cache: { ...cache, available: true } }));
  expect(result.source).toBe('restored_sensor_cache');
  await expect(instance.loadPiOrCacheWindow(args())).rejects.toMatchObject({ code: 'SENSOR_OFFLINE', cause: error });
});

test('source overflow is never converted to cache fallback', async () => {
  const error = Object.assign(new Error('overflow'), { code: 'SENSOR_HISTORY_SOURCE_OVERFLOW' });
  await expect(loader(async () => { throw error; }).loadPiOrCacheWindow(args({ cache: { ...cache, available: true } })))
    .rejects.toBe(error);
});

test('empty demo cache reports missing history', () => {
  const diagnostics = [];
  loader().loadRestoredCacheWindow({ demo: true, cache, ambientCache: cache,
    adapterOpts: { terrariumId: 'tank', allowLegacy: true }, diagnostics });
  expect(diagnostics).toContainEqual(expect.objectContaining({ code: 'NO_SENSOR_HISTORY' }));
});

test('bounded canonical history uses its injected reader', async () => {
  const read = jest.fn(async () => ({ contract_version: 'sensor-telemetry-v2', rows: [], probe_series: [] }));
  const instance = createSensorWindowLoader({
    fetchAllCanonicalHistory: read, historyLimits: { maxProjectedBytes: 1000 },
    resolveCanonicalAllowLegacy: () => false,
    sensorTrendError: (code, message, status) => Object.assign(new Error(message), { code, status })
  });
  const result = await instance.loadCanonicalWindow({ terrarium: { id: 'tank' }, window, refZoneId: null });
  expect(result.source).toBe('server_sensor_authority');
  expect(read).toHaveBeenCalledTimes(1);
});
