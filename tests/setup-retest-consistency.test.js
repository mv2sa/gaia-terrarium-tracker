'use strict';

const { fs, testTempDir, app, request, writeRegistry } = require('./server/helpers');

// Synthetic examples of datetime.now().astimezone().isoformat(): six fractional
// digits and an explicit local offset, including both sides of a DST fold.
const SUMMER_NOW = Date.parse('2026-07-10T19:00:00Z');
const cases = [
  ['producer summer offset', SUMMER_NOW, '2026-07-10T20:59:00.123456+02:00', 'fresh', 'PI_LATEST_FRESH'],
  ['producer negative offset', SUMMER_NOW, '2026-07-10T15:59:00.654321-03:00', 'fresh', 'PI_LATEST_FRESH'],
  ['DST first occurrence', Date.parse('2026-11-01T05:40:00Z'), '2026-11-01T01:30:00.123456-04:00', 'fresh', 'PI_LATEST_FRESH'],
  ['DST second occurrence', Date.parse('2026-11-01T06:40:00Z'), '2026-11-01T01:30:00.123456-05:00', 'fresh', 'PI_LATEST_FRESH'],
  ['DST earlier occurrence is stale', Date.parse('2026-11-01T06:40:00Z'), '2026-11-01T01:30:00.123456-04:00', 'stale', 'PI_LATEST_STALE'],
  ['stale probe despite fresh envelope', SUMMER_NOW, '2026-07-10T20:29:59.999000+02:00', 'stale', 'PI_LATEST_STALE'],
  ['future probe despite fresh envelope', SUMMER_NOW, '2026-07-10T21:05:00.001000+02:00', 'unavailable', 'PI_LATEST_TIMESTAMP_INVALID'],
  ['invalid probe despite fresh envelope', SUMMER_NOW, '2026-02-30T21:00:00.123456+02:00', 'unavailable', 'PI_LATEST_TIMESTAMP_INVALID'],
  ['missing probe timestamp despite fresh envelope', SUMMER_NOW, null, 'missing', 'PI_LATEST_TIMESTAMP_MISSING']
];

function payloadFor(format, now, reading) {
  const timestamp = new Date(now).toISOString();
  return format === 'legacy'
    ? { timestamp, probes: { canopy: reading } }
    : { contract_version: 'sensor-telemetry-v2', timestamp,
      probe_series: [{ series_id: 'fixture-canopy', recorded_label: 'canopy' }],
      readings: { 'fixture-canopy': reading } };
}

function evidence(check) {
  const { status, check_state, code, summary } = check;
  return { status, check_state, code, summary };
}

describe('manual setup retest and refresh use the same sensor evidence', () => {
  let serial = 0;
  let id;
  let originalPiUrl;
  let originalFetch;
  beforeEach(() => {
    id = `fixture-${++serial}`;
    originalPiUrl = process.env.PI_API_URL;
    originalFetch = global.fetch;
    process.env.PI_API_URL = 'http://fixture.invalid';
    writeRegistry({ default_terrarium: 'default-fixture', terrariums: [
      { id: 'default-fixture', has_sensors: false, has_camera: false },
      { id, sensor_id: `${id}-pi`, has_sensors: true, has_camera: false }
    ] });
    global.fetch = jest.fn(async () => { throw new Error('Unexpected Pi request'); });
  });
  afterEach(() => {
    jest.restoreAllMocks();
    global.fetch = originalFetch;
    if (originalPiUrl === undefined) delete process.env.PI_API_URL;
    else process.env.PI_API_URL = originalPiUrl;
  });
  afterAll(() => fs.rmSync(testTempDir, { recursive: true, force: true }));

  async function retestThenRefresh(expected) {
    const manual = await request(app).post(`/api/setup-checks/retest?terrarium=${id}`).send({ checkId: 'sensors' });
    expect(manual.status).toBe(200);
    expect(manual.body).toMatchObject(expected);
    const refreshed = await request(app).get(`/api/setup-checks?terrarium=${id}`);
    expect(refreshed.status).toBe(200);
    const check = refreshed.body.terrariums.find(item => item.terrarium_id === id).capability_checks.find(item => item.id === 'sensors');
    expect(evidence(manual.body)).toEqual(evidence(check));
    return manual.body;
  }

  describe.each(['legacy', 'v2'])('%s producer payload', format => {
    test('producer envelope fallback and partial evidence retain the GET projection', async () => {
      jest.spyOn(Date, 'now').mockReturnValue(SUMMER_NOW);
      const payload = payloadFor(format, SUMMER_NOW, { temp_c: 24 });
      payload.timestamp = '2026-07-10T20:59:00.123456+02:00';
      global.fetch.mockResolvedValue({ ok: true, json: async () => payload });
      await retestThenRefresh({ status: 'ok', check_state: 'fresh', code: 'PI_LATEST_FRESH' });
      const stale = { humidity_pct: 78, timestamp: '2026-07-10T20:00:00.123456+02:00' };
      if (format === 'legacy') payload.probes.floor = stale;
      else {
        payload.probe_series.push({ series_id: 'fixture-floor', recorded_label: 'floor' });
        payload.readings['fixture-floor'] = stale;
      }
      jest.spyOn(Date, 'now').mockReturnValue(SUMMER_NOW + 60000);
      const manual = await retestThenRefresh({ status: 'warning', check_state: 'partial', code: 'PI_LATEST_PARTIAL' });
      expect(manual.summary).toContain('1 stale');
    });

    test.each(cases)('%s', async (_label, now, timestamp, check_state, code) => {
      jest.spyOn(Date, 'now').mockReturnValue(now);
      const payload = payloadFor(format, now, { temp_c: 24.2, humidity_pct: 78, timestamp });
      global.fetch.mockResolvedValue({ ok: true, json: async () => payload });
      await retestThenRefresh({ status: check_state === 'fresh' ? 'ok' : 'warning', check_state, code, live_check_performed: true });
      expect(global.fetch).toHaveBeenCalledTimes(2);
      for (const [url] of global.fetch.mock.calls) {
        expect(String(url).endsWith(`/api/sensors/latest?terrarium=${id}-pi`)).toBe(true);
      }
    });

    test('scan OK cannot make stale or unusable latest evidence green', async () => {
      jest.spyOn(Date, 'now').mockReturnValue(SUMMER_NOW);
      let reading = { temp_c: 24, timestamp: '2026-07-10T20:00:00.123456+02:00' };
      global.fetch.mockImplementation(async url => ({ ok: true, json: async () =>
        String(url).endsWith('/scan') ? { devices: [{ address: '0x44' }] } : payloadFor(format, SUMMER_NOW, reading) }));
      // The separate scan feature remains successful; it is not freshness evidence.
      const scan = await request(app).get(`/api/sensors/scan?terrarium=${id}`);
      expect(scan.status).toBe(200);
      global.fetch.mockClear();
      await retestThenRefresh({ status: 'warning', check_state: 'stale', code: 'PI_LATEST_STALE' });
      expect(global.fetch.mock.calls.every(([url]) => !String(url).endsWith('/scan'))).toBe(true);
      reading = { timestamp: '2026-07-10T20:59:00.123456+02:00' };
      jest.spyOn(Date, 'now').mockReturnValue(SUMMER_NOW + 60000);
      await retestThenRefresh({ status: 'warning', check_state: 'unavailable', code: 'PI_LATEST_MALFORMED' });
    });
  });

  test('a successful retest is not persisted over subsequent stale evidence; throttle remains scoped', async () => {
    jest.spyOn(Date, 'now').mockReturnValue(SUMMER_NOW);
    let payload = payloadFor('legacy', SUMMER_NOW, { temp_c: 24 });
    global.fetch.mockImplementation(async () => ({ ok: true, json: async () => payload }));
    await retestThenRefresh({ status: 'ok', check_state: 'fresh' });
    payload = payloadFor('legacy', SUMMER_NOW, { temp_c: 24, timestamp: '2026-07-10T16:00:00Z' });
    const limited = await request(app).post(`/api/setup-checks/retest?terrarium=${id}`).send({ checkId: 'sensors' });
    expect(limited.status).toBe(429);
    expect(limited.body.code).toBe('SETUP_RETEST_RATE_LIMITED');
    const refreshed = await request(app).get('/api/setup-checks');
    expect(refreshed.body.terrariums.find(item => item.terrarium_id === id).capability_checks.find(item => item.id === 'sensors'))
      .toMatchObject({ status: 'warning', code: 'PI_LATEST_STALE' });
    expect(global.fetch).toHaveBeenCalledTimes(3);
  });

  test('unavailable latest remains a sanitized warning after scan success', async () => {
    global.fetch.mockImplementation(async url => {
      if (String(url).endsWith('/scan')) return { ok: true, json: async () => ({ devices: [] }) };
      throw new Error('private network detail');
    });
    expect((await request(app).get(`/api/sensors/scan?terrarium=${id}`)).status).toBe(200);
    const manual = await retestThenRefresh({ status: 'warning', check_state: 'unavailable', code: 'PI_CONNECT_FAILED' });
    expect(manual.summary).not.toMatch(/private|scan|connectivity/);
  });

  test('missing configuration agrees with passive GET without contacting Pi', async () => {
    delete process.env.PI_API_URL;
    await retestThenRefresh({ status: 'warning', check_state: 'configuration_incomplete', code: 'PI_NOT_CONFIGURED', live_check_performed: false });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test.each([false, undefined])('disabled or unspecified sensors (%s) make no Pi calls', async has_sensors => {
    writeRegistry({ default_terrarium: id, terrariums: [{ id, has_sensors, has_camera: false }] });
    await retestThenRefresh({ status: 'info', live_check_performed: false });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('reference scope is skipped and absent from the GET fleet', async () => {
    writeRegistry({ default_terrarium: 'default-fixture', terrariums: [
      { id: 'default-fixture', has_sensors: false }, { id, role: 'reference', has_sensors: true }
    ] });
    const manual = await request(app).post(`/api/setup-checks/retest?terrarium=${id}`).send({ checkId: 'sensors' });
    expect(manual.body).toMatchObject({ status: 'info', live_check_performed: false });
    const refreshed = await request(app).get('/api/setup-checks');
    expect(refreshed.body.terrariums.some(item => item.terrarium_id === id)).toBe(false);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test.each(['not-registered', 'demo-unowned'])('unknown or unowned demo scope %s never falls back to real data', async terrarium => {
    const manual = await request(app).post(`/api/setup-checks/retest?terrarium=${terrarium}`).send({ checkId: 'sensors' });
    expect(manual.status).toBeGreaterThanOrEqual(400);
    expect(global.fetch).not.toHaveBeenCalled();
  });
});
