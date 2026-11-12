'use strict';

const { createEnvironmentEventsService } = require('../lib/services/environment-events');
const { createTrendWindowResolver } = require('../lib/trend-window');
const { buildEnvironmentOccurrencesForWindow, buildEnvironmentEventsResponse } = require('../lib/environment-events');
const { createSensorsService } = require('../lib/services/sensors');

const tPaths = { terrariumId: 'arbitrary-habitat', baselineJsonFile: '/scoped/baseline.json' };
const asOf = '2026-06-19T14:30:00.000Z';
const baseline = { schedules: { main_lights: [{ start_time: '20:00', end_time: '04:00', timing_mode: 'wall_clock_end' }] } };
function setup(value = baseline, overrides = {}) {
  const fs = { readFileSync: jest.fn(() => JSON.stringify(value)) };
  const resolver = createTrendWindowResolver({ timezone: 'Etc/UTC', now: () => Date.parse(asOf) });
  return { fs, resolver, service: createEnvironmentEventsService({ fs, getLocalDateStr: () => '2026-06-19', trendWindowResolver: resolver, ...overrides }) };
}
const v2 = extra => ({ format: 'v2', range: '1d', as_of: asOf, ...extra });

test('legacy responses use the unchanged canonical schedule calculation and local default date', () => {
  const { fs, service } = setup();
  for (const query of [{}, { date: '2026-06-18', range: '7d' }]) {
    expect(service.environmentEvents({ query, tPaths })).toEqual(buildEnvironmentEventsResponse(baseline, {
      date: query.date || '2026-06-19', range: query.range, terrarium: tPaths.terrariumId
    }));
  }
  expect(fs.readFileSync).toHaveBeenCalledWith(tPaths.baselineJsonFile, 'utf8');
});

test('V2 uses captured sensor-window identity, overnight carry-in and canonical comparisons', () => {
  const { service, resolver } = setup();
  const query = v2({ comparison: 'previous_day' });
  const result = service.environmentEvents({ query, tPaths });
  const window = resolver.resolve({ range: '1d', asOf, comparison: 'previous_day' });
  expect(result.events).toEqual(buildEnvironmentOccurrencesForWindow(baseline, window, { terrarium: tPaths.terrariumId }).events);
  const sensors = createSensorsService({ trendWindowResolver: resolver });
  expect(result.window).toEqual(sensors.serializeSensorWindow(window));
  expect(result.comparison.window).toEqual(sensors.serializeSensorWindow(window.comparison));
  expect(result.window).toMatchObject({
    mode: 'rolling_24h',
    is_rolling: true,
    selected_date: '2026-06-19',
    start_at: '2026-06-18T14:30:00.000Z',
    end_at: asOf
  });
  expect(result.events.some(event => event.ends_at === '2026-06-19T04:00:00.000Z')).toBe(true);
  expect(result.comparison.events.length).toBeGreaterThan(0);

  const explicitToday = service.environmentEvents({ query: v2({ date: '2026-06-19', comparison: 'previous_day' }), tPaths });
  expect(explicitToday.window).toEqual(result.window);
  expect(explicitToday.events).toEqual(result.events);
});

test.each([
  ['America/New_York', '2026-11-01', 25],
  ['Australia/Lord_Howe', '2026-10-04', 23.5],
  ['Australia/Lord_Howe', '2026-04-05', 24.5]
])('canonical DST duration for %s %s', (timezone, date, hours) => {
  const resolver = createTrendWindowResolver({ timezone });
  const { service } = setup(baseline, { trendWindowResolver: resolver });
  const result = service.environmentEvents({ query: v2({ date, as_of: '2026-12-01T00:00:00Z' }), tPaths });
  expect(result.window.duration_ms).toBe(hours * 3600000);
  expect(result.events.length).toBeGreaterThan(0);
});

test('spring gap warnings and elapsed-vs-wall-clock timing stay canonical', () => {
  const resolver = createTrendWindowResolver({ timezone: 'America/New_York' });
  const schedules = { schedules: { main_lights: [
    { start_time: '02:30', end_time: '03:30' },
    { start_time: '01:30', end_time: '04:30', timing_mode: 'wall_clock_end' }
  ], fogger: [{ start_time: '01:30', duration_minutes: 180, timing_mode: 'elapsed_duration' }] } };
  const { service } = setup(schedules, { trendWindowResolver: resolver });
  const result = service.environmentEvents({ query: v2({ date: '2026-03-08' }), tPaths });
  const expected = buildEnvironmentOccurrencesForWindow(schedules, resolver.resolve({ range: '1d', date: '2026-03-08', asOf }), { terrarium: tPaths.terrariumId });
  expect(result.events).toEqual(expected.events);
  expect(result.warnings).toEqual(expected.warnings);
  expect(result.warnings.length).toBeGreaterThan(0);
});

test('missing scoped baseline returns empty events without a default baseline read', () => {
  const fs = { readFileSync: jest.fn(() => { throw Object.assign(new Error('/private'), { code: 'ENOENT' }); }) };
  const { service } = setup({}, { fs });
  for (const query of [{}, v2()]) expect(service.environmentEvents({ query, tPaths }).events).toEqual([]);
  expect(fs.readFileSync.mock.calls.every(([file]) => file === tPaths.baselineJsonFile)).toBe(true);
});

test.each([null, [], 4, 'text'])('malformed baseline shape %j is unavailable', value => {
  expect(() => setup(value).service.environmentEvents({ query: {}, tPaths })).toThrow(expect.objectContaining({ status: 503, code: 'ENVIRONMENT_BASELINE_UNAVAILABLE' }));
});
test.each(['EACCES', 'ENOTDIR', 'invalid-json'])('unreadable or corrupt baseline %s fails privately', code => {
  const fs = { readFileSync: () => { if (code === 'invalid-json') return '{'; throw Object.assign(new Error('/private'), { code }); } };
  expect(() => setup({}, { fs }).service.environmentEvents({ query: {}, tPaths })).toThrow('The scoped schedule baseline is unavailable.');
});
test.each([undefined, {}, { terrariumId: 'x' }, { terrariumId: 'x', baselineJsonFile: '' }])('unresolved scope fails without I/O', scope => {
  const { fs, service } = setup();
  expect(() => service.environmentEvents({ query: {}, tPaths: scope })).toThrow(expect.objectContaining({ code: 'ENVIRONMENT_SCOPE_REQUIRED' }));
  expect(fs.readFileSync).not.toHaveBeenCalled();
});
test.each([{ date: '' }, { date: '2026-02-30' }, { date: [] }])('invalid legacy date %j', query => {
  expect(() => setup().service.environmentEvents({ query, tPaths })).toThrow('Invalid event date');
});
test.each([{ as_of: '' }, { as_of: 'bad' }, { date: 'bad' }, { start: '2026-02-30' }, { end: 'bad' },
  { range: '7d', start: '2020-01-01', end: '2026-01-01' }])('invalid V2 query %j is controlled', extra => {
  expect(() => setup().service.environmentEvents({ query: v2(extra), tPaths })).toThrow(expect.objectContaining({ status: 400 }));
});
test.each([undefined, {}])('missing window authority %j fails closed', trendWindowResolver => {
  expect(() => setup({}, { trendWindowResolver }).service.environmentEvents({ query: v2(), tPaths })).toThrow(expect.objectContaining({ status: 503 }));
});
test('asOf alias and numeric captured instant preserve the same window', () => {
  const { service } = setup();
  const first = service.environmentEvents({ query: v2(), tPaths });
  expect(service.environmentEvents({ query: { format: 'v2', range: '1d', asOf: Date.parse(asOf) }, tPaths }).window).toEqual(first.window);
});
