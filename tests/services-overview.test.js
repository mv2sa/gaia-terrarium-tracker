'use strict';
const { createOverviewService } = require('../lib/services/overview');

const instant = Date.parse('2026-09-07T12:00:00Z');
const scope = { key: 'real-install', generation: 1, demo: false };
const row = (id = 'arbitrary-enclosure', overrides = {}) => ({ id, name: id, has_sensors: true, has_camera: true, has_live_camera: false, ...overrides });
const telemetry = () => ({ contract_version: 'sensor-telemetry-v2', timestamp: '2026-09-07T12:00:00Z',
  probe_series: [{ series_id: 'logical-b', name: 'Canopy', purpose: 'ambient', recorded_label: 'probe-b', metadata_status: 'current' }, { series_id: 'logical-a', name: 'Floor' }],
  readings: { 'logical-b': { temp_c: 0, humidity_pct: 0 }, 'logical-a': { temp_c: '25', humidity_pct: NaN } } });

describe('overview service', () => {
  let deps, service, clock;
  beforeEach(() => {
    clock = instant;
    deps = { listTerrariums: jest.fn(() => [row()]), readSensors: jest.fn(telemetry), readTargets: jest.fn(() => ({
      temperature_day: { min_c: 0, max_c: 28 }, humidity_night: { min_pct: 50, max_pct: 80 }, private_path: '/secret' })),
    readCameras: jest.fn((_, ids) => Object.fromEntries(ids.map(id => [id, { status: 'available', mtimeMs: instant, path: '/secret/photo.jpg' }]))),
    resolveMedia: jest.fn(() => ({ originalUrl: '/api/media/original?id=opaque', thumbnailUrl: null, path: '/secret' })),
    now: () => clock, timezone: 'America/Los_Angeles' };
    service = createOverviewService(deps);
  });
  const list = query => service.list(scope, query);
  it('keeps all distinct series when the explicitly selected recorded label is ambiguous', async () => {
    const data = telemetry();
    data.probe_series[1].recorded_label = 'probe-b';
    deps.readSensors.mockReturnValue(data);
    service = createOverviewService({ ...deps, readConfig: () => ({ overviewSensor: { mode: 'named', selectedProbe: { terrarium: row().id, label: 'probe-b' } } }) });
    for (const reverse of [false, true]) {
      if (reverse) { data.probe_series.reverse(); data.probe_series[0].name = 'Renamed display'; }
      const sensors = (await list()).body.items[0].sensors;
      expect(sensors.status).toBe('available');
      expect(sensors.probes.map(probe => probe.series_id)).toEqual(data.probe_series.map(probe => probe.series_id));
      expect(sensors.overview).toMatchObject({ status: 'unavailable', probe: null, error: { code: 'OVERVIEW_PROBE_AMBIGUOUS' } });
    }
  });
  it('publishes the saved mean without enrolling new probes or losing individual readings', async () => {
    const meanProbes = [{ terrarium: 'arbitrary-enclosure', label: 'probe-b' }, { terrarium: 'arbitrary-enclosure', label: 'missing-choice' }];
    service = createOverviewService({ ...deps, readConfig: () => ({ overviewSensor: { mode: 'mean', selectedProbe: null, meanProbes } }) });
    const card = (await list()).body.items[0];
    expect(card.sensors.probes).toHaveLength(2);
    expect(card.sensors.overview).toMatchObject({ mode: 'mean', mean_probes: meanProbes, status: 'partial', probe: null,
      mean: { temperature_c: 0, humidity_pct: 0, temperature: { count: 1, expected: 2 }, humidity: { count: 1, expected: 2 } } });
    expect(card.sensors.overview.mean.excluded).toHaveLength(2);
    expect(card.camera.status).toBe('available');
  });
  it('loads named config in the trusted scope and isolates bounded config failure with a successful retry', async () => {
    const readConfig = jest.fn(() => ({ overviewSensor: { mode: 'named', selectedProbe: { terrarium: 'arbitrary-enclosure', label: 'probe-b' } } }));
    service = createOverviewService({ ...deps, readConfig, limits: { timeoutMs: 20 } });
    const demo = { key: 'demo', generation: 1, demo: true };
    expect((await service.list(demo)).body.items[0].sensors.overview).toMatchObject({ status: 'fresh', probe: { recorded_label: 'probe-b' } });
    expect(readConfig).toHaveBeenCalledWith(demo, 'arbitrary-enclosure');
    let release;
    readConfig.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const failed = (await list()).body.items[0];
    expect(failed.sensors.overview).toMatchObject({ status: 'unavailable', mode: null, error: { code: 'OVERVIEW_CONFIG_UNAVAILABLE' } });
    expect(failed.sensors.status).toBe('available'); expect(failed.camera.status).toBe('available');
    release({});
    expect((await list()).body.items[0].sensors.overview.status).toBe('fresh');
    readConfig.mockReturnValue({ overviewSensor: { mode: 'mean', selectedProbe: null } });
    expect((await list()).body.items[0].sensors.overview.status).toBe('unavailable');
  });
  it('returns the frozen DTO with registered icon/theme and cursor identity', async () => {
    deps.listTerrariums.mockReturnValue([{ ...row(), icon: '🦎', theme: 'keeper-theme' }, row('second')]);
    deps.resolveMedia.mockReturnValue({ id: 'opaque-media', originalUrl: '/api/original', thumbnailUrl: '/api/thumb' });
    const result = await list({ limit: 1 });
    expect(Object.keys(result.body).sort()).toEqual(['checked_at', 'items', 'next_cursor', 'scope', 'timezone', 'total']);
    expect(Object.keys(result.body.items[0]).sort()).toEqual(['camera', 'sensors', 'targets', 'terrarium']);
    expect(result.body.items[0].terrarium).toEqual({ id: 'arbitrary-enclosure', name: 'arbitrary-enclosure', icon: '🦎', theme: 'keeper-theme', has_live_camera: false });
    expect(result.body.items[0].camera.media).toEqual({ id: 'opaque-media', original_url: '/api/original', thumbnail_url: '/api/thumb', original_status: 'available', thumbnail_status: 'available' });
    deps.listTerrariums.mockReturnValue([{ ...row(), icon: 'new', theme: 'keeper-theme' }, row('second')]);
    expect((await list({ limit: 1, cursor: result.body.next_cursor })).status).toBe(409);
  });
  it.each([42, 'x'.repeat(257), '\n'])('rejects invalid appearance %j', async icon => {
    deps.listTerrariums.mockReturnValue([{ ...row(), icon }]); expect((await list()).status).toBe(503);
  });
  it('bounds admission and keeps timed-out operations holding concurrency until settlement', async () => {
    const releases = [];
    deps.listTerrariums.mockImplementation(() => new Promise(resolve => releases.push(resolve)));
    service = createOverviewService({ ...deps, limits: { timeoutMs: 10 } });
    const pending = Array.from({ length: 16 }, () => list());
    expect(await list()).toEqual({ status: 503, body: { error: { code: 'OVERVIEW_BUSY' } }, retryAfter: 1 });
    const results = await Promise.all(pending); expect(results.every(result => result.status === 503)).toBe(true);
    expect(deps.listTerrariums).toHaveBeenCalledTimes(4);
    expect((await list()).status).toBe(503); expect(deps.listTerrariums).toHaveBeenCalledTimes(4);
    releases.forEach(resolve => resolve([])); await new Promise(resolve => setImmediate(resolve));
    deps.listTerrariums.mockReturnValue([]); expect((await list()).status).toBe(200);
  });
  it('rejects old-scope publication after a reset and fences failures', async () => {
    const validateScope = jest.fn(() => false);
    service = createOverviewService({ ...deps, validateScope });
    expect((await list()).body.error.code).toBe('OVERVIEW_SCOPE_CHANGED'); expect(validateScope).toHaveBeenCalledWith(scope);
    validateScope.mockRejectedValue(new Error('/secret')); expect((await list()).status).toBe(503);
  });
  it('caps the shared pending operation queue under many simultaneous pages', async () => {
    deps.listTerrariums.mockReturnValue(Array.from({ length: 4 }, (_, index) => row(`row-${index}`)));
    const releases = [];
    deps.readSensors.mockImplementation(() => new Promise(resolve => releases.push(resolve)));
    deps.readTargets.mockImplementation(() => new Promise(resolve => releases.push(resolve)));
    service = createOverviewService({ ...deps, limits: { timeoutMs: 10 } });
    const results = await Promise.all(Array.from({ length: 16 }, () => list()));
    expect(results.every(result => result.status === 503)).toBe(true);
    expect(releases.length).toBeLessThanOrEqual(4);
    releases.forEach(resolve => resolve(null)); await new Promise(resolve => setImmediate(resolve));
  });
  it('uses named canonical v2 readings, preserves zero/order, sanitizes fields and separates channels', async () => {
    const result = await list(); expect(result.status).toBe(200);
    const card = result.body.items[0];
    expect(card.sensors.source).toBe('pi_latest');
    expect(card.sensors.probes.map(p => p.series_id)).toEqual(['logical-b', 'logical-a']);
    expect(card.sensors.probes[0]).toMatchObject({ label: 'Canopy', temperature_c: 0, humidity_pct: 0, freshness: 'fresh', timestamp_basis: 'source_payload' });
    expect(card.sensors.probes[1]).toMatchObject({ label: 'Floor', temperature_c: null, humidity_pct: null });
    expect(card.targets.values.temperature_day).toEqual({ min_c: 0, max_c: 28 });
    expect(card.camera).toMatchObject({ freshness: 'fresh', observed_at: '2026-09-07T12:00:00.000Z', timestamp_basis: 'filesystem_mtime' });
    expect(card.camera.media.original_status).toBe('available'); expect(card.camera.media.thumbnail_status).toBe('unavailable');
    expect(JSON.stringify(result)).not.toContain('/secret'); expect(result.body.next_cursor).toBeNull();
    expect(deps.readCameras).toHaveBeenCalledWith(scope, ['arbitrary-enclosure']);
  });
  it('filters actual registry reference role and supports empty fleets without reads', async () => {
    deps.listTerrariums.mockReturnValue([{ ...row('outside-room'), role: 'reference' }]);
    expect((await list()).body).toMatchObject({ items: [], total: 0, next_cursor: null });
    expect(deps.readCameras).not.toHaveBeenCalled();
  });
  it.each([null, {}, [row(), row()], [{ id: 'bad' }]])('treats malformed registry as unavailable, never empty: %j', value => {
    deps.listTerrariums.mockReturnValue(value);
    return expect(list()).resolves.toEqual({ status: 503, body: { error: { code: 'OVERVIEW_REGISTRY_UNAVAILABLE' } } });
  });
  it('redacts registry exceptions and bounds fleet size', async () => {
    deps.listTerrariums.mockRejectedValue(new Error('/secret')); expect((await list()).status).toBe(503);
    deps.listTerrariums.mockReturnValue([row('a'), row('b')]); service = createOverviewService({ ...deps, limits: { maxRegistry: 1 } });
    expect((await list()).status).toBe(503);
  });
  it('rejects all client scope selectors and invalid trusted scope without touching dependencies', async () => {
    for (const query of [{ terrarium: '' }, { terrarium: 'real' }, { scope: 'demo' }, null, []]) expect((await list(query)).status).toBe(400);
    for (const value of [null, {}, { ...scope, generation: NaN }, { ...scope, generation: '' }, { ...scope, demo: 'true' }]) expect((await service.list(value)).status).toBe(503);
    expect(deps.listTerrariums).not.toHaveBeenCalled();
  });
  it.each([0, 101, '1x', [], 1.2, null])('rejects invalid limit %j', async limit => { expect((await list({ limit })).status).toBe(400); });
  it('paginates registry-bound opaque cursors, refusing query tampering and changed generation', async () => {
    deps.listTerrariums.mockReturnValue([row('z'), row('a'), row('q')]);
    const first = await list({ limit: '1' }), cursor = first.body.next_cursor;
    expect(cursor).not.toContain('real-install');
    const next = await list({ limit: 1, cursor }); expect(next.body.items.map(item => item.terrarium.id)).toEqual(['a']);
    expect((await list({ limit: 1, cursor: next.body.next_cursor })).body.next_cursor).toBeNull();
    expect((await list({ limit: 2, cursor })).status).toBe(409);
    expect((await service.list({ ...scope, generation: 2 }, { limit: 1, cursor })).status).toBe(409);
    expect((await service.list({ key: 'demo-workspace', generation: 1, demo: true }, { limit: 1, cursor })).status).toBe(409);
    deps.listTerrariums.mockReturnValue([row('replacement')]); expect((await list({ limit: 1, cursor })).status).toBe(409);
  });
  it('expires after 15 minutes and evicts beyond sixteen snapshots', async () => {
    deps.listTerrariums.mockReturnValue([row('a'), row('b')]);
    const first = (await list({ limit: 1 })).body.next_cursor;
    clock += 900000; expect((await list({ limit: 1, cursor: first })).status).toBe(409);
    const second = (await list({ limit: 1 })).body.next_cursor;
    for (let index = 0; index < 16; index++) await list({ limit: 1 });
    expect((await list({ limit: 1, cursor: second })).status).toBe(409);
  });
  it('does not revive an older demo cursor after an A→B→A workspace reset', async () => {
    deps.listTerrariums.mockReturnValue([row('a'), row('b')]);
    const cursor = (await service.list({ key: 'A', generation: 1, demo: true }, { limit: 1 })).body.next_cursor;
    await service.list({ key: 'B', generation: 2, demo: true }, { limit: 1 });
    expect((await service.list({ key: 'A', generation: 3, demo: true }, { limit: 1, cursor })).status).toBe(409);
  });
  it.each(['bad', 'a.b.c', [], 'x'.repeat(201)])('rejects malformed cursor %j', async cursor => { expect((await list({ cursor })).status).toBe(400); });
  it('rejects signed cursor offset manipulation', async () => {
    deps.listTerrariums.mockReturnValue([row('a'), row('b')]);
    const cursor = (await list({ limit: 1 })).body.next_cursor.replace('.1.', '.999.');
    expect((await list({ limit: 1, cursor })).status).toBe(400);
  });
  it('delegates only trusted demo scope without real fallback', async () => {
    const demo = { key: 'trusted-workspace', generation: 'epoch-4', demo: true };
    deps.readSensors.mockRejectedValue(new Error('/private/data'));
    const result = await service.list(demo);
    expect(result.body.items[0].sensors.status).toBe('unavailable');
    for (const dependency of ['listTerrariums', 'readSensors', 'readTargets', 'readCameras', 'resolveMedia']) expect(deps[dependency].mock.calls[0][0]).toEqual(demo);
    expect(deps.readSensors).toHaveBeenCalledTimes(1);
  });
  it('bounds all concurrent dependency operations to four, including peer requests', async () => {
    let active = 0, peak = 0;
    const wait = value => async () => { active++; peak = Math.max(peak, active); await new Promise(resolve => setTimeout(resolve, 1)); active--; return value; };
    deps.listTerrariums.mockReturnValue(Array.from({ length: 12 }, (_, i) => row(`enclosure-${i}`)));
    deps.readSensors.mockImplementation(wait(telemetry())); deps.readTargets.mockImplementation(wait(null)); deps.resolveMedia.mockImplementation(wait({}));
    deps.readCameras.mockImplementation(wait(Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`enclosure-${i}`, { status: 'available', mtimeMs: instant }]))));
    await Promise.all([list(), list()]); expect(peak).toBe(4); expect(deps.readCameras).toHaveBeenCalledTimes(2);
  });
  it('isolates peer and channel failures', async () => {
    deps.listTerrariums.mockReturnValue([row('a'), row('b')]);
    deps.readSensors.mockImplementation((_, id) => id === 'a' ? Promise.reject(new Error('secret')) : telemetry());
    deps.readTargets.mockRejectedValue(new Error('secret'));
    deps.readCameras.mockReturnValue({ a: { status: 'unavailable', error: '/secret' }, b: { status: 'available', mtimeMs: instant } });
    deps.resolveMedia.mockRejectedValue(new Error('secret'));
    const [a, b] = (await list()).body.items;
    expect(a.sensors.status).toBe('unavailable'); expect(b.sensors.status).toBe('available');
    expect(a.camera.status).toBe('unavailable'); expect(b.camera.status).toBe('available');
    expect(b.targets.status).toBe('unavailable'); expect(b.camera.media.original_status).toBe('unavailable');
    deps.readCameras.mockRejectedValue(new Error('secret')); expect((await list()).body.items[0].camera.status).toBe('unavailable');
  });
  it('keeps not configured channels distinct and does not read disabled sensors', async () => {
    deps.listTerrariums.mockReturnValue([{ ...row(), has_sensors: false, has_camera: false }]);
    deps.readTargets.mockReturnValue(null);
    const card = (await list()).body.items[0]; expect(card.sensors.status).toBe('not_configured'); expect(card.camera.status).toBe('not_configured'); expect(card.targets.status).toBe('missing');
    expect(deps.readSensors).not.toHaveBeenCalled(); expect(deps.resolveMedia).not.toHaveBeenCalled();
  });
  it.each([
    [undefined, 'unknown'], [null, 'unknown'], ['', 'unknown'], ['not-time', 'invalid'], ['2026-09-07T12:06:00Z', 'invalid'],
    [0, 'invalid'], ['2026-09-07T12:00:00', 'invalid'], ['2026-02-30T12:00:00Z', 'invalid'],
    ['2026-13-01T12:00:00Z', 'invalid'], ['1969-12-31T23:59:59Z', 'invalid'],
    ['2026-09-07T24:00:00Z', 'invalid'], ['2026-09-07T12:00:60Z', 'invalid'], ['2026-09-07T12:00:00+24:00', 'invalid'],
    ['2024-02-29T12:00:00Z', 'stale'], ['2025-02-29T12:00:00Z', 'invalid'],
    ['2026-09-07T14:00:00+02:00', 'fresh'], ['2026-09-07T07:00:00-05:00', 'fresh'],
    ['2026-09-07T12:04:00Z', 'fresh'], ['2026-09-07T11:29:59Z', 'stale'], ['2026-09-07T11:30:00Z', 'fresh']
  ])('reports honest sensor time %j as %s', async (timestamp, status) => {
    const data = telemetry(); data.timestamp = timestamp; data.readings['logical-b'].timestamp = '2026-09-07T12:00:00Z';
    // Floor has no finite metric. Exercise the shared clock on a third, usable probe.
    data.probe_series.push({ series_id: 'logical-c', name: 'Shelf' });
    data.readings['logical-c'] = { humidity_pct: 0 };
    deps.readSensors.mockReturnValue(data); const sensors = (await list()).body.items[0].sensors;
    expect(sensors.freshness).toBe(status);
    expect(sensors.probes[0].freshness).toBe('fresh');
    expect(sensors.probes[1]).toMatchObject({ freshness: 'unknown', observed_at: null, live_basis: 'offline' });
    expect(sensors.probes[2]).toMatchObject({ humidity_pct: 0, freshness: status });
  });
  it.each([null, {}, { ...telemetry(), probe_series: [null] }, { ...telemetry(), probe_series: [{ series_id: 'x' }, { series_id: 'x' }] },
    { ...telemetry(), readings: { 'logical-b': 2 } }])('rejects malformed sensor payload without fallback %j', async data => {
    deps.readSensors.mockReturnValue(data); expect((await list()).body.items[0].sensors.status).toBe('unavailable');
  });
  it('handles empty probes, absent readings and invalid targets/media', async () => {
    deps.readSensors.mockReturnValue({ ...telemetry(), probe_series: [] }); deps.readTargets.mockReturnValue({});
    deps.resolveMedia.mockReturnValue({ originalUrl: '/host/file', thumbnailUrl: '/api/thumb' });
    let card = (await list()).body.items[0]; expect(card.sensors.status).toBe('missing'); expect(card.targets.status).toBe('missing'); expect(card.camera.media.thumbnail_url).toBe('/api/thumb'); expect(card.camera.media.original_url).toBeNull();
    deps.readSensors.mockReturnValue({ ...telemetry(), readings: {} }); deps.readTargets.mockReturnValue('invalid'); deps.resolveMedia.mockReturnValue(null);
    card = (await list()).body.items[0]; expect(card.sensors.probes[0].temperature_c).toBeNull(); expect(card.targets.status).toBe('unavailable'); expect(card.camera.media.thumbnail_status).toBe('unavailable');
  });
  it.each([[null, 'unknown'], [NaN, 'invalid'], [-1, 'invalid'], [instant + 300001, 'invalid'], [instant - 86400001, 'stale']])('camera mtime %j has %s freshness without capture claims', async (mtimeMs, status) => {
    deps.readCameras.mockReturnValue({ 'arbitrary-enclosure': { status: 'available', mtimeMs } });
    const camera = (await list()).body.items[0].camera; expect(camera.freshness).toBe(status); expect(camera.timestamp_basis).toBe('filesystem_mtime');
  });
  it.each(['missing', 'not_configured'])('preserves camera %s state', async status => {
    deps.readCameras.mockReturnValue({ 'arbitrary-enclosure': { status } }); expect((await list()).body.items[0].camera.status).toBe(status);
  });
  it.each([undefined, null, 'true', 1, {}, []])('rejects malformed has_live_camera %j', async has_live_camera => {
    const rawRow = { id: 'bad-row', name: 'Bad Row', has_sensors: false, has_camera: false };
    if (has_live_camera !== undefined) rawRow.has_live_camera = has_live_camera;
    deps.listTerrariums.mockReturnValue([rawRow]);
    expect((await list()).status).toBe(503);
  });
  it('projects has_live_camera boolean accurately for live and non-live enclosures', async () => {
    deps.listTerrariums.mockReturnValue([
      row('live-enclosure', { has_live_camera: true }),
      row('plain-enclosure', { has_live_camera: false })
    ]);
    const result = await list();
    expect(result.status).toBe(200);
    expect(result.body.items[0].terrarium.has_live_camera).toBe(true);
    expect(result.body.items[1].terrarium.has_live_camera).toBe(false);
  });
  it('projects has_live_camera true when FTP has_camera is false', async () => {
    deps.listTerrariums.mockReturnValue([
      row('live-only', { has_camera: false, has_live_camera: true })
    ]);
    const result = await list();
    expect(result.status).toBe(200);
    expect(result.body.items[0].terrarium.has_live_camera).toBe(true);
    expect(result.body.items[0].camera.status).toBe('not_configured');
  });
  it('never exposes host, password, or credential fields in the overview payload', async () => {
    deps.listTerrariums.mockReturnValue([
      row('safe-enclosure', {
        has_live_camera: true,
        host: '192.168.1.100',
        password: 'super-secret-password',
        username: 'admin',
        pinnedFingerprint: 'ab'.repeat(32)
      })
    ]);
    const result = await list();
    expect(result.status).toBe(200);
    expect(result.body.items[0].terrarium).toEqual({
      id: 'safe-enclosure',
      name: 'safe-enclosure',
      icon: null,
      theme: null,
      has_live_camera: true
    });
    const serialized = JSON.stringify(result.body);
    expect(serialized).not.toContain('192.168.1.100');
    expect(serialized).not.toContain('super-secret-password');
    expect(serialized).not.toContain('pinnedFingerprint');
    expect(Object.keys(result.body.items[0].terrarium).sort()).toEqual([
      'has_live_camera',
      'icon',
      'id',
      'name',
      'theme'
    ]);
  });
  it('fails closed for invalid clock and construction dependencies', async () => {
    clock = NaN; expect((await list()).status).toBe(503);
    expect(() => createOverviewService()).toThrow();
    expect(() => createOverviewService({ ...deps, timezone: '' })).toThrow();
    expect(() => createOverviewService({ ...deps, limits: { maxRegistry: 0 } })).toThrow();
    expect(() => createOverviewService({ ...deps, limits: { concurrency: 99 } })).toThrow();
    const query = new Proxy({}, { ownKeys() { throw new Error('secret'); } });
    expect((await list(query)).body.error.code).toBe('OVERVIEW_UNAVAILABLE');
  });
});
