'use strict';
const { createOverviewService } = require('../lib/services/overview');
const { overviewSensorSummaryKey } = require('../lib/overview-sensor-selection');

const instant = Date.parse('2026-09-07T12:00:00Z');
const scope = { key: 'real-install', generation: 1, demo: false };
const row = (id = 'arbitrary-enclosure', overrides = {}) => ({ id, name: id, has_sensors: true, has_camera: true, has_live_camera: false, ...overrides });
const telemetry = () => ({ contract_version: 'sensor-telemetry-v2', timestamp: '2026-09-07T12:00:00Z',
  probe_series: [{ series_id: 'logical-b', name: 'Canopy', purpose: 'ambient', recorded_label: 'probe-b', metadata_status: 'current' }, { series_id: 'logical-a', name: 'Floor' }],
  readings: { 'logical-b': { temp_c: 0, humidity_pct: 0 }, 'logical-a': { temp_c: '25', humidity_pct: NaN } } });
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const flushRealSetImmediate = (setImmediateFn = setImmediate) => new Promise(resolve => setImmediateFn(resolve));

describe('overview summary service', () => {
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
  it('keeps the fleet latest path independent from history and serves only the freshly saved cohort', async () => {
    const config = { overviewSensor: { mode: 'mean', selectedProbe: null, meanProbes: [{ terrarium: 'arbitrary-enclosure', label: 'probe-b' }] } };
    const key = overviewSensorSummaryKey(config.overviewSensor);
    const readSensorHistory = jest.fn(async (_scope, id, window) => ({
      source: 'server_sensor_authority', metadata: { source_policy: 'server_sensor_authority' }, window,
      terrariumHistory: { probe_series: [{ series_id: 'logical-b', recorded_label: 'probe-b', metadata_status: 'resolved' }], rows: [] }
    }));
    service = createOverviewService({ ...deps, readConfig: jest.fn(() => config), readSensorHistory, historySource: 'server',
      validateScope: jest.fn(() => true) });
    const fleet = await list();
    expect(fleet.status).toBe(200);
    expect(fleet.body.items[0].sensors.overview.summary_key).toBe(key);
    expect(readSensorHistory).not.toHaveBeenCalled();
    const result = await service.sensorSummary({ ...scope, id: 'arbitrary-enclosure' }, { terrarium: 'arbitrary-enclosure', selection: key });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ contract_version: 'overview-sensor-summary-v1', selection_key: key,
      source: 'server_sensor_authority', status: 'unavailable' });
    expect(readSensorHistory).toHaveBeenCalledTimes(1);
    expect(readSensorHistory.mock.calls[0][2]).toMatchObject({ start_ms: instant - 86400000, end_ms: instant, duration_ms: 86400000 });
    expect(JSON.stringify(result.body)).not.toContain('private');
  });

  it('rejects unknown explicit scope and changed saved selections without starting history', async () => {
    const config = { overviewSensor: { mode: 'mean', selectedProbe: null, meanProbes: [{ terrarium: 'arbitrary-enclosure', label: 'probe-b' }] } };
    const readSensorHistory = jest.fn();
    service = createOverviewService({ ...deps, readConfig: () => config, readSensorHistory,
      validateScope: () => true });
    expect((await service.sensorSummary({ ...scope, id: 'unknown' }, { terrarium: 'unknown', selection: 'a'.repeat(64) })).status).toBe(404);
    expect((await service.sensorSummary({ ...scope, id: 'arbitrary-enclosure' }, { terrarium: 'arbitrary-enclosure', selection: 'a'.repeat(64) })).status).toBe(409);
    expect((await service.sensorSummary(scope, { selection: 'a'.repeat(64) })).status).toBe(400);
    expect(readSensorHistory).not.toHaveBeenCalled();
  });

  it('revalidates selection and scope before publication, evicts on scope revoke, and coalesces identical work', async () => {
    const first = { overviewSensor: { mode: 'mean', selectedProbe: null, meanProbes: [{ terrarium: 'arbitrary-enclosure', label: 'probe-b' }] } };
    const second = { overviewSensor: { mode: 'mean', selectedProbe: null, meanProbes: [{ terrarium: 'arbitrary-enclosure', label: 'probe-a' }] } };
    let currentConfig = first, release;
    const readSensorHistory = jest.fn(() => new Promise(resolve => { release = () => resolve({
      source: 'server_sensor_authority', metadata: { source_policy: 'server_sensor_authority' },
      terrariumHistory: { probe_series: [], rows: [] }
    }); }));
    const validateScope = jest.fn(() => true);
    service = createOverviewService({ ...deps, readConfig: () => currentConfig, readSensorHistory, historySource: 'server', validateScope });
    const request = () => service.sensorSummary({ ...scope, id: 'arbitrary-enclosure' }, {
      terrarium: 'arbitrary-enclosure', selection: overviewSensorSummaryKey(first.overviewSensor)
    });
    const a = request(), b = request();
    await new Promise(resolve => setImmediate(resolve));
    expect(readSensorHistory).toHaveBeenCalledTimes(1);
    currentConfig = second;
    release();
    expect((await a).status).toBe(409);
    expect((await b).status).toBe(409);
    expect(readSensorHistory).toHaveBeenCalledTimes(1);

    currentConfig = first;
    readSensorHistory.mockImplementation(async () => ({ source: 'server_sensor_authority',
      metadata: { source_policy: 'server_sensor_authority' }, terrariumHistory: { probe_series: [], rows: [] } }));
    const cached = await request(); expect(cached.status).toBe(200);
    expect((await request()).status).toBe(200);
    expect(readSensorHistory).toHaveBeenCalledTimes(2);
    service.revokeScope({ key: scope.key, generation: scope.generation });
    await request();
    expect(readSensorHistory).toHaveBeenCalledTimes(3);
    service.revokeScope(null);
    service.revokeScope({ key: 4 });
    service.revokeScope({ key: 'other-scope' });
    await request();
    expect(readSensorHistory).toHaveBeenCalledTimes(3);
    service.revokeScope({ key: scope.key });
    await request();
    expect(readSensorHistory).toHaveBeenCalledTimes(4);
  });

  it('fails closed on malformed saved config, config/registry failures, invalid scope, and invalid anchor', async () => {
    const saved = { overviewSensor: { mode: 'mean', selectedProbe: null,
      meanProbes: [{ terrarium: 'arbitrary-enclosure', label: 'probe-b' }] } };
    const key = overviewSensorSummaryKey(saved.overviewSensor);
    const query = { terrarium: 'arbitrary-enclosure', selection: key };
    const explicit = { ...scope, id: 'arbitrary-enclosure' };
    const readSensorHistory = jest.fn();
    expect(() => createOverviewService({ ...deps, limits: { summaryDeadlineMs: 30001 } })).toThrow(/limits/);
    service = createOverviewService({ ...deps, readConfig: () => ({ overviewSensor: { invalid: true } }), readSensorHistory });
    expect((await service.sensorSummary(explicit, query)).status).toBe(409);
    service = createOverviewService({ ...deps, readConfig: () => ({}), readSensorHistory });
    expect(await service.sensorSummary(explicit, query)).toMatchObject({ status: 409,
      body: { error: { code: 'OVERVIEW_SELECTION_CHANGED' } } });
    service = createOverviewService({ ...deps, readConfig: () => { throw new Error('/secret/config'); }, readSensorHistory });
    expect(await service.sensorSummary(explicit, query)).toMatchObject({ status: 503,
      body: { error: { code: 'OVERVIEW_CONFIG_UNAVAILABLE' } } });
    service = createOverviewService({ ...deps, listTerrariums: () => { throw new Error('/secret/registry'); },
      readConfig: () => saved, readSensorHistory });
    expect(await service.sensorSummary(explicit, query)).toMatchObject({ status: 503,
      body: { error: { code: 'OVERVIEW_REGISTRY_UNAVAILABLE' } } });
    service = createOverviewService({ ...deps, readConfig: () => saved, readSensorHistory,
      validateScope: () => false });
    expect(await service.sensorSummary(explicit, query)).toMatchObject({ status: 409,
      body: { error: { code: 'OVERVIEW_SCOPE_CHANGED' } } });
    service = createOverviewService({ ...deps, readConfig: () => saved, readSensorHistory });
    expect(await service.sensorSummary({ ...explicit, generation: NaN }, query)).toMatchObject({ status: 503,
      body: { error: { code: 'OVERVIEW_SCOPE_UNAVAILABLE' } } });
    clock = NaN;
    service = createOverviewService({ ...deps, readConfig: () => saved, readSensorHistory });
    expect(await service.sensorSummary(explicit, query)).toMatchObject({ status: 503,
      body: { error: { code: 'OVERVIEW_UNAVAILABLE' } } });
    expect(readSensorHistory).not.toHaveBeenCalled();
  });

  it('uses the terrariumId alias only when no id is present and redacts malformed query errors', async () => {
    const config = { overviewSensor: { mode: 'mean', selectedProbe: null,
      meanProbes: [{ terrarium: 'arbitrary-enclosure', label: 'probe-b' }] } };
    service = createOverviewService({ ...deps, readConfig: () => config, readSensorHistory: async () => null });
    const query = { terrarium: 'arbitrary-enclosure', selection: overviewSensorSummaryKey(config.overviewSensor) };
    expect((await service.sensorSummary({ ...scope, terrariumId: query.terrarium }, query)).status).toBe(200);
    expect(await service.sensorSummary({ ...scope, id: query.terrarium, terrariumId: 'other' }, query)).toMatchObject({
      status: 400, body: { error: { code: 'OVERVIEW_SCOPE_REQUIRED' } }
    });
    const hostileQuery = new Proxy({}, { ownKeys() { throw new Error('/secret/query'); } });
    expect(await service.sensorSummary(scope, hostileQuery)).toMatchObject({ status: 503,
      body: { error: { code: 'OVERVIEW_SUMMARY_UNAVAILABLE' } } });
  });

  it('rejects malformed current registry rows before any sensor history request', async () => {
    const config = { overviewSensor: { mode: 'mean', selectedProbe: null,
      meanProbes: [{ terrarium: 'arbitrary-enclosure', label: 'probe-b' }] } };
    const readSensorHistory = jest.fn();
    service = createOverviewService({ ...deps, listTerrariums: () => [{ id: 'bad' }], readConfig: () => config, readSensorHistory });
    const result = await service.sensorSummary({ ...scope, id: 'arbitrary-enclosure' }, {
      terrarium: 'arbitrary-enclosure', selection: overviewSensorSummaryKey(config.overviewSensor)
    });
    expect(result).toMatchObject({ status: 503, body: { error: { code: 'OVERVIEW_REGISTRY_UNAVAILABLE' } } });
    expect(readSensorHistory).not.toHaveBeenCalled();
  });

  it('maps a bounded config read timeout to the typed, redacted failure and never starts history', async () => {
    const config = { overviewSensor: { mode: 'mean', selectedProbe: null,
      meanProbes: [{ terrarium: 'arbitrary-enclosure', label: 'probe-b' }] } };
    const configRead = deferred(), configReadStarted = deferred();
    const readConfig = jest.fn(() => { configReadStarted.resolve(); return configRead.promise; });
    const readSensorHistory = jest.fn();
    service = createOverviewService({ ...deps, readConfig, readSensorHistory,
      limits: { timeoutMs: 1, summaryDeadlineMs: 100 } });
    jest.useFakeTimers({ doNotFake: ['setImmediate'] });
    try {
      const pending = service.sensorSummary({ ...scope, id: 'arbitrary-enclosure' }, {
        terrarium: 'arbitrary-enclosure', selection: overviewSensorSummaryKey(config.overviewSensor)
      });
      await configReadStarted.promise;
      await jest.advanceTimersByTimeAsync(1);
      expect(await pending).toMatchObject({ status: 503, body: { error: { code: 'OVERVIEW_TIMEOUT' } } });
      configRead.resolve(config);
      await flushRealSetImmediate();
      expect(readSensorHistory).not.toHaveBeenCalled();
    } finally {
      configRead.resolve(config);
      jest.clearAllTimers(); jest.useRealTimers();
    }
  });

  it('keeps the absolute summary deadline across preflight work before the history queue', async () => {
    const config = { overviewSensor: { mode: 'mean', selectedProbe: null,
      meanProbes: [{ terrarium: 'arbitrary-enclosure', label: 'probe-b' }] } };
    let clockValue = instant;
    const configRead = deferred(), configReadStarted = deferred();
    const readConfig = jest.fn(() => { configReadStarted.resolve(); return configRead.promise; });
    const readSensorHistory = jest.fn();
    service = createOverviewService({ ...deps, now: () => clockValue, readConfig, readSensorHistory,
      limits: { summaryDeadlineMs: 5 } });
    jest.useFakeTimers({ doNotFake: ['setImmediate'] });
    try {
      const pending = service.sensorSummary({ ...scope, id: 'arbitrary-enclosure' }, {
        terrarium: 'arbitrary-enclosure', selection: overviewSensorSummaryKey(config.overviewSensor)
      });
      await configReadStarted.promise;
      await jest.advanceTimersByTimeAsync(5);
      expect(await pending).toMatchObject({ status: 503, body: { error: { code: 'OVERVIEW_TIMEOUT' } } });
      clockValue += 50;
      configRead.resolve(config);
      await jest.advanceTimersByTimeAsync(1);
      await flushRealSetImmediate();
      expect(readSensorHistory).not.toHaveBeenCalled();
    } finally {
      configRead.resolve(config);
      jest.clearAllTimers(); jest.useRealTimers();
    }
  });

  it('rejects a selection changed while the history slot is queued, before acquiring history', async () => {
    const first = { overviewSensor: { mode: 'mean', selectedProbe: null,
      meanProbes: [{ terrarium: 'arbitrary-enclosure', label: 'probe-b' }] } };
    const changed = { overviewSensor: { mode: 'mean', selectedProbe: null,
      meanProbes: [{ terrarium: 'arbitrary-enclosure', label: 'probe-a' }] } };
    let activeConfig = first;
    const validateScope = jest.fn(() => {
      if (validateScope.mock.calls.length === 2) activeConfig = changed;
      return true;
    });
    const readSensorHistory = jest.fn();
    service = createOverviewService({ ...deps, readConfig: () => activeConfig, readSensorHistory, validateScope });
    const result = await service.sensorSummary({ ...scope, id: 'arbitrary-enclosure' }, {
      terrarium: 'arbitrary-enclosure', selection: overviewSensorSummaryKey(first.overviewSensor)
    });
    expect(result).toMatchObject({ status: 409, body: { error: { code: 'OVERVIEW_SELECTION_CHANGED' } } });
    expect(readSensorHistory).not.toHaveBeenCalled();
  });

  it('rechecks trusted scope after queue admission before starting history', async () => {
    const config = { overviewSensor: { mode: 'mean', selectedProbe: null,
      meanProbes: [{ terrarium: 'arbitrary-enclosure', label: 'probe-b' }] } };
    const validateScope = jest.fn(() => validateScope.mock.calls.length === 1);
    const readSensorHistory = jest.fn();
    service = createOverviewService({ ...deps, readConfig: () => config, readSensorHistory, validateScope });
    const result = await service.sensorSummary({ ...scope, id: 'arbitrary-enclosure' }, {
      terrarium: 'arbitrary-enclosure', selection: overviewSensorSummaryKey(config.overviewSensor)
    });
    expect(result).toMatchObject({ status: 409, body: { error: { code: 'OVERVIEW_SCOPE_CHANGED' } } });
    expect(readSensorHistory).not.toHaveBeenCalled();
  });

  it('handles the pre-aborted queued operation without starting the source read', async () => {
    const config = { overviewSensor: { mode: 'mean', selectedProbe: null,
      meanProbes: [{ terrarium: 'arbitrary-enclosure', label: 'probe-b' }] } };
    const readSensorHistory = jest.fn();
    let entered, release;
    const validationEntered = new Promise(resolve => { entered = resolve; });
    const validateScope = jest.fn(() => {
      if (validateScope.mock.calls.length === 2) return new Promise(resolve => { release = () => resolve(true); entered(); });
      return true;
    });
    service = createOverviewService({ ...deps, readConfig: () => config, readSensorHistory, validateScope });
    const query = { terrarium: 'arbitrary-enclosure', selection: overviewSensorSummaryKey(config.overviewSensor) };
    const pending = service.sensorSummary({ ...scope, id: query.terrarium }, query);
    await validationEntered;
    // Revoke between the work's scope check and its next saved-selection read.
    service.revokeScope({ key: scope.key, generation: scope.generation });
    release();
    expect(await pending).toMatchObject({ status: 409,
      body: { error: { code: 'OVERVIEW_SCOPE_CHANGED' } } });
    expect(readSensorHistory).not.toHaveBeenCalled();
  });

  it('uses the default query argument and returns a bounded unavailable projection when history is not wired', async () => {
    const config = { overviewSensor: { mode: 'mean', selectedProbe: null,
      meanProbes: [{ terrarium: 'arbitrary-enclosure', label: 'probe-b' }] } };
    service = createOverviewService({ ...deps, readConfig: () => config, historySource: '/secret/source' });
    expect(await service.sensorSummary({ ...scope, id: 'arbitrary-enclosure' })).toMatchObject({ status: 400,
      body: { error: { code: 'OVERVIEW_SUMMARY_QUERY_INVALID' } } });
    const dto = await service.sensorSummary({ ...scope, id: 'arbitrary-enclosure' }, {
      terrarium: 'arbitrary-enclosure', selection: overviewSensorSummaryKey(config.overviewSensor)
    });
    expect(dto.body).toMatchObject({ status: 'unavailable', source: 'unavailable', reason: 'source_unavailable' });
    expect(JSON.stringify(dto.body)).not.toContain('secret');
  });

  it('retries source errors and never caches them as successful projections', async () => {
    const config = { overviewSensor: { mode: 'mean', selectedProbe: null,
      meanProbes: [{ terrarium: 'arbitrary-enclosure', label: 'probe-b' }] } };
    const readSensorHistory = jest.fn().mockRejectedValueOnce(new Error('/secret/pi')).mockResolvedValueOnce({
      source: 'server_sensor_authority', metadata: { source_policy: 'server_sensor_authority' },
      terrariumHistory: { probe_series: [], rows: [] }
    });
    service = createOverviewService({ ...deps, readConfig: () => config, readSensorHistory, historySource: 'server' });
    const query = { terrarium: 'arbitrary-enclosure', selection: overviewSensorSummaryKey(config.overviewSensor) };
    const first = await service.sensorSummary({ ...scope, id: query.terrarium }, query);
    expect(first.body).toMatchObject({ status: 'unavailable', source: 'unavailable', reason: 'source_unavailable' });
    const second = await service.sensorSummary({ ...scope, id: query.terrarium }, query);
    expect(second.body.source).toBe('server_sensor_authority');
    expect(readSensorHistory).toHaveBeenCalledTimes(2);
  });

  it('revalidates cached projections and coalesced waiters against fresh scope and config authority', async () => {
    const config = { overviewSensor: { mode: 'mean', selectedProbe: null,
      meanProbes: [{ terrarium: 'arbitrary-enclosure', label: 'probe-b' }] } };
    const changed = { overviewSensor: { mode: 'mean', selectedProbe: null,
      meanProbes: [{ terrarium: 'arbitrary-enclosure', label: 'probe-a' }] } };
    let reads = 0, currentConfig = config;
    const readConfig = jest.fn(async () => currentConfig);
    const readSensorHistory = jest.fn(async () => {
      reads++;
      return { source: 'server_sensor_authority', metadata: { source_policy: 'server_sensor_authority' },
        terrariumHistory: { probe_series: [], rows: [] } };
    });
    service = createOverviewService({ ...deps, readConfig, readSensorHistory, historySource: 'server' });
    const query = { terrarium: 'arbitrary-enclosure', selection: overviewSensorSummaryKey(config.overviewSensor) };
    const explicit = { ...scope, id: query.terrarium };
    await service.sensorSummary(explicit, query);
    const cachedReads = readConfig.mock.calls.length;
    readConfig.mockImplementationOnce(async () => config).mockImplementationOnce(async () => changed);
    expect(await service.sensorSummary(explicit, query)).toMatchObject({ status: 409,
      body: { error: { code: 'OVERVIEW_SELECTION_CHANGED' } } });
    currentConfig = config;
    await service.sensorSummary(explicit, query);
    expect(readSensorHistory).toHaveBeenCalledTimes(1);
    expect(readConfig.mock.calls.length).toBeGreaterThan(cachedReads);
    expect(reads).toBe(1);
  });

  it('rechecks a cached window that is future-dated relative to the injected server clock', async () => {
    const config = { overviewSensor: { mode: 'mean', selectedProbe: null,
      meanProbes: [{ terrarium: 'arbitrary-enclosure', label: 'probe-b' }] } };
    let summaryNow = instant + 60000;
    const readSensorHistory = jest.fn(async () => ({
      source: 'server_sensor_authority', metadata: { source_policy: 'server_sensor_authority' },
      terrariumHistory: { probe_series: [], rows: [] }
    }));
    service = createOverviewService({ ...deps, now: () => summaryNow, readConfig: () => config, readSensorHistory, historySource: 'server' });
    const query = { terrarium: 'arbitrary-enclosure', selection: overviewSensorSummaryKey(config.overviewSensor) };
    const explicit = { ...scope, id: query.terrarium };
    expect((await service.sensorSummary(explicit, query)).body.window.end_at).toBe(new Date(summaryNow).toISOString());
    summaryNow = instant; // backward clock step makes the retained end boundary appear future-dated
    expect((await service.sensorSummary(explicit, query)).status).toBe(200);
    expect(readSensorHistory).toHaveBeenCalledTimes(2);
  });

  it('coalesces overlapping identical requests while independently revalidating each waiter before publish', async () => {
    const configFor = id => ({ overviewSensor: { mode: 'mean', selectedProbe: null,
      meanProbes: [{ terrarium: id, label: 'probe-b' }] } });
    const changedTarget = { overviewSensor: { mode: 'mean', selectedProbe: null,
      meanProbes: [{ terrarium: 'target', label: 'probe-a' }] } };
    let releaseBlocker, targetInitialReads = 0;
    const validateScope = jest.fn(() => true);
    const listTerrariums = jest.fn(() => [row('blocker'), row('target')]);
    const secondTargetConfigStarted = deferred(), releaseSecondTargetConfig = deferred();
    const readConfig = jest.fn(async (_scope, id) => {
      if (id === 'target' && ++targetInitialReads === 2) {
        secondTargetConfigStarted.resolve();
        await releaseSecondTargetConfig.promise;
      }
      return id === 'target' && targetInitialReads >= 5 ? changedTarget : configFor(id);
    });
    const historyStarted = new Promise((resolve, reject) => {
      releaseBlocker = () => resolve({ source: 'server_sensor_authority', metadata: { source_policy: 'server_sensor_authority' },
        terrariumHistory: { probe_series: [], rows: [] } });
    });
    const readSensorHistory = jest.fn(async (_scope, id) => id === 'blocker' ? historyStarted : ({
      source: 'server_sensor_authority', metadata: { source_policy: 'server_sensor_authority' },
      terrariumHistory: { probe_series: [], rows: [] }
    }));
    service = createOverviewService({ ...deps, listTerrariums, validateScope,
      readConfig, readSensorHistory, historySource: 'server' });
    const makeRequest = id => {
      const current = configFor(id);
      return service.sensorSummary({ ...scope, id }, { terrarium: id,
        selection: overviewSensorSummaryKey(current.overviewSensor) });
    };
    const blocker = makeRequest('blocker');
    await flushRealSetImmediate();
    expect(readSensorHistory).toHaveBeenCalledTimes(1);
    const requests = [makeRequest('target'), makeRequest('target')];
    await secondTargetConfigStarted.promise;
    await flushRealSetImmediate();
    expect(validateScope).toHaveBeenCalledTimes(4);
    expect(listTerrariums).toHaveBeenCalledTimes(3);
    expect(readSensorHistory).toHaveBeenCalledTimes(1); // target's queued operation has not acquired history
    expect(targetInitialReads).toBe(2);
    releaseSecondTargetConfig.resolve();
    await flushRealSetImmediate();
    releaseBlocker();
    expect((await Promise.all([blocker, ...requests])).map(result => result.status)).toEqual([200, 200, 409]);
    expect(readSensorHistory).toHaveBeenCalledTimes(2); // one blocker acquisition and one shared target acquisition
    expect(targetInitialReads).toBe(5); // two preflight reads plus creator and coalesced waiter rechecks
  });

  it('publishes one successful projection to coalesced waiters whose saved selection remains current', async () => {
    const configFor = id => ({ overviewSensor: { mode: 'mean', selectedProbe: null,
      meanProbes: [{ terrarium: id, label: 'probe-b' }] } });
    let releaseBlocker, targetInitialReads = 0;
    const secondTargetConfigStarted = deferred(), releaseSecondTargetConfig = deferred();
    const readConfig = jest.fn(async (_scope, id) => {
      if (id === 'target' && ++targetInitialReads === 2) {
        secondTargetConfigStarted.resolve();
        await releaseSecondTargetConfig.promise;
      }
      return configFor(id);
    });
    const blockerHistory = new Promise(resolve => {
      releaseBlocker = () => resolve({ source: 'server_sensor_authority', metadata: { source_policy: 'server_sensor_authority' },
        terrariumHistory: { probe_series: [], rows: [] } });
    });
    const readSensorHistory = jest.fn(async (_scope, id) => id === 'blocker' ? blockerHistory : ({
      source: 'server_sensor_authority', metadata: { source_policy: 'server_sensor_authority' },
      terrariumHistory: { probe_series: [], rows: [] }
    }));
    service = createOverviewService({ ...deps, listTerrariums: () => [row('blocker'), row('target')],
      readConfig, readSensorHistory, historySource: 'server' });
    const makeRequest = id => service.sensorSummary({ ...scope, id }, {
      terrarium: id, selection: overviewSensorSummaryKey(configFor(id).overviewSensor)
    });
    const blocker = makeRequest('blocker');
    await flushRealSetImmediate();
    const requests = [makeRequest('target'), makeRequest('target')];
    await secondTargetConfigStarted.promise;
    await flushRealSetImmediate();
    expect(readSensorHistory).toHaveBeenCalledTimes(1);
    releaseSecondTargetConfig.resolve();
    await flushRealSetImmediate();
    releaseBlocker();
    expect((await Promise.all([blocker, ...requests])).map(result => result.status)).toEqual([200, 200, 200]);
    expect(readSensorHistory).toHaveBeenCalledTimes(2);
  });

  it('aborts pending work on scope revocation, fences late results, then allows a fresh retry', async () => {
    const config = { overviewSensor: { mode: 'mean', selectedProbe: null,
      meanProbes: [{ terrarium: 'arbitrary-enclosure', label: 'probe-b' }] } };
    let release, capturedSignal;
    const readSensorHistory = jest.fn((_scope, _id, _window, { signal }) => {
      capturedSignal = signal;
      return new Promise(resolve => { release = () => resolve({ source: 'server_sensor_authority',
        metadata: { source_policy: 'server_sensor_authority' }, terrariumHistory: { probe_series: [], rows: [] } }); });
    });
    service = createOverviewService({ ...deps, readConfig: () => config, readSensorHistory, historySource: 'server' });
    const query = { terrarium: 'arbitrary-enclosure', selection: overviewSensorSummaryKey(config.overviewSensor) };
    const explicit = { ...scope, id: query.terrarium };
    const pending = service.sensorSummary(explicit, query);
    await new Promise(resolve => setImmediate(resolve));
    expect(readSensorHistory).toHaveBeenCalledTimes(1);
    service.revokeScope({ key: 'other-scope' });
    expect(capturedSignal.aborted).toBe(false);
    service.revokeScope({ key: scope.key, generation: scope.generation });
    expect(capturedSignal.aborted).toBe(true);
    release();
    expect(await pending).toMatchObject({ status: 409, body: { error: { code: 'OVERVIEW_SCOPE_CHANGED' } } });
    readSensorHistory.mockImplementation(async () => ({ source: 'server_sensor_authority',
      metadata: { source_policy: 'server_sensor_authority' }, terrariumHistory: { probe_series: [], rows: [] } }));
    expect((await service.sensorSummary(explicit, query)).status).toBe(200);
  });

  it('does not convert a history-port rejection into a normal unavailable projection after cancellation', async () => {
    const config = { overviewSensor: { mode: 'mean', selectedProbe: null,
      meanProbes: [{ terrarium: 'arbitrary-enclosure', label: 'probe-b' }] } };
    let rejectHistory, signal;
    const readSensorHistory = jest.fn((_scope, _id, _window, options) => {
      signal = options.signal;
      return new Promise((_resolve, reject) => { rejectHistory = reject; });
    });
    service = createOverviewService({ ...deps, readConfig: () => config, readSensorHistory, historySource: 'server' });
    const query = { terrarium: 'arbitrary-enclosure', selection: overviewSensorSummaryKey(config.overviewSensor) };
    const pending = service.sensorSummary({ ...scope, id: query.terrarium }, query);
    await new Promise(resolve => setImmediate(resolve));
    expect(readSensorHistory).toHaveBeenCalledTimes(1);
    service.revokeScope({ key: scope.key, generation: scope.generation });
    expect(signal.aborted).toBe(true);
    rejectHistory(new Error('aborted upstream operation'));
    expect(await pending).toMatchObject({ status: 409,
      body: { error: { code: 'OVERVIEW_SCOPE_CHANGED' } } });
  });

  it('aborts between asynchronous projection batches and fences the late DTO', async () => {
    const config = { overviewSensor: { mode: 'mean', selectedProbe: null,
      meanProbes: [{ terrarium: 'arbitrary-enclosure', label: 'probe-b' }] } };
    const descriptor = { series_id: 'series-b', recorded_label: 'probe-b', metadata_status: 'resolved' };
    const rows = Array.from({ length: 8 }, (_, index) => ({
      timestamp: new Date(instant - 8 * 900000 + index * 900000).toISOString(),
      readings: { 'series-b': { temp_c: 24 + index / 10, humidity_pct: 60 } }
    }));
    const historyResult = { source: 'server_sensor_authority', metadata: { source_policy: 'server_sensor_authority' },
      terrariumHistory: { probe_series: [descriptor], rows } };
    const readSensorHistory = jest.fn(async () => {
      setImmediate(() => service.revokeScope({ key: scope.key, generation: scope.generation }));
      return historyResult;
    });
    service = createOverviewService({ ...deps, readConfig: () => config, readSensorHistory, historySource: 'server' });
    const query = { terrarium: 'arbitrary-enclosure', selection: overviewSensorSummaryKey(config.overviewSensor) };
    const explicit = { ...scope, id: query.terrarium };
    expect(await service.sensorSummary(explicit, query)).toMatchObject({ status: 409,
      body: { error: { code: 'OVERVIEW_SCOPE_CHANGED' } } });
    expect(readSensorHistory).toHaveBeenCalledTimes(1);
    readSensorHistory.mockImplementation(async () => historyResult);
    expect((await service.sensorSummary(explicit, query)).status).toBe(200);
    expect(readSensorHistory).toHaveBeenCalledTimes(2);
  });

  it('does not publish an in-flight summary after the absolute deadline expires during final authority refresh', async () => {
    const config = { overviewSensor: { mode: 'mean', selectedProbe: null,
      meanProbes: [{ terrarium: 'arbitrary-enclosure', label: 'probe-b' }] } };
    let configReads = 0;
    const finalConfigStarted = deferred(), finalConfig = deferred();
    const readConfig = jest.fn(() => {
      configReads++;
      if (configReads === 3) { finalConfigStarted.resolve(); return finalConfig.promise; }
      return config;
    });
    const readSensorHistory = jest.fn(async () => ({ source: 'server_sensor_authority',
      metadata: { source_policy: 'server_sensor_authority' }, terrariumHistory: { probe_series: [], rows: [] } }));
    service = createOverviewService({ ...deps, readConfig, readSensorHistory, historySource: 'server',
      limits: { summaryDeadlineMs: 10 } });
    const query = { terrarium: 'arbitrary-enclosure', selection: overviewSensorSummaryKey(config.overviewSensor) };
    const explicit = { ...scope, id: query.terrarium };
    jest.useFakeTimers({ doNotFake: ['setImmediate'] });
    try {
      const pending = service.sensorSummary(explicit, query);
      await finalConfigStarted.promise;
      await jest.advanceTimersByTimeAsync(10);
      expect(await pending).toMatchObject({ status: 503, body: { error: { code: 'OVERVIEW_TIMEOUT' } } });
      finalConfig.resolve(config);
      await flushRealSetImmediate();
      readConfig.mockImplementation(() => config);
      expect((await service.sensorSummary(explicit, query)).status).toBe(200);
      expect(readSensorHistory).toHaveBeenCalledTimes(2);
    } finally {
      finalConfig.resolve(config);
      jest.clearAllTimers(); jest.useRealTimers();
    }
  });

  it('aborts batched metric construction when the absolute history-computation deadline expires', async () => {
    const config = { overviewSensor: { mode: 'mean', selectedProbe: null,
      meanProbes: [{ terrarium: 'arbitrary-enclosure', label: 'probe-b' }] } };
    const historyResult = { source: 'server_sensor_authority', metadata: { source_policy: 'server_sensor_authority' },
      terrariumHistory: { probe_series: [{ series_id: 'series-b', recorded_label: 'probe-b', metadata_status: 'resolved' }],
        rows: [{ timestamp: new Date(instant - 900000).toISOString(),
          readings: { 'series-b': { temp_c: 24, humidity_pct: 60 } } }] } };
    const historyGate = deferred(), historyStarted = deferred(), projectionYield = deferred(), releaseYield = deferred();
    const readSensorHistory = jest.fn(() => { historyStarted.resolve(); return historyGate.promise; });
    service = createOverviewService({ ...deps, readConfig: () => config, readSensorHistory, historySource: 'server',
      limits: { summaryDeadlineMs: 100 } });
    const query = { terrarium: 'arbitrary-enclosure', selection: overviewSensorSummaryKey(config.overviewSensor) };
    const explicit = { ...scope, id: query.terrarium };
    const originalSetImmediate = global.setImmediate;
    jest.useFakeTimers({ doNotFake: ['setImmediate'] });
    global.setImmediate = (callback, ...args) => originalSetImmediate(() => {
      projectionYield.resolve();
      releaseYield.promise.then(() => callback(...args));
    });
    try {
      const pending = service.sensorSummary(explicit, query);
      await historyStarted.promise;
      historyGate.resolve(historyResult);
      await projectionYield.promise;
      await jest.advanceTimersByTimeAsync(100);
      expect(await pending).toMatchObject({ status: 503, body: { error: { code: 'OVERVIEW_TIMEOUT' } } });
      releaseYield.resolve();
      await new Promise(resolve => originalSetImmediate(resolve));
      await Promise.resolve();
      readSensorHistory.mockImplementation(async () => ({ source: 'server_sensor_authority',
        metadata: { source_policy: 'server_sensor_authority' }, terrariumHistory: { probe_series: [], rows: [] } }));
      expect((await service.sensorSummary(explicit, query)).status).toBe(200);
      expect(readSensorHistory).toHaveBeenCalledTimes(2);
    } finally {
      historyGate.resolve(historyResult);
      releaseYield.resolve();
      global.setImmediate = originalSetImmediate;
      jest.clearAllTimers(); jest.useRealTimers();
    }
  });

  it('aborts a yield boundary deterministically when the bounded summary deadline fires', async () => {
    const config = { overviewSensor: { mode: 'mean', selectedProbe: null,
      meanProbes: [{ terrarium: 'arbitrary-enclosure', label: 'probe-b' }] } };
    const historyResult = { source: 'server_sensor_authority', metadata: { source_policy: 'server_sensor_authority' },
      terrariumHistory: { probe_series: [{ series_id: 'series-b', recorded_label: 'probe-b', metadata_status: 'resolved' }],
        rows: [{ timestamp: new Date(instant - 900000).toISOString(),
          readings: { 'series-b': { temp_c: 24, humidity_pct: 60 } } }] } };
    let readerSignal;
    const readSensorHistory = jest.fn((_scope, _id, _window, options) => {
      readerSignal = options.signal;
      return historyResult;
    });
    const yieldReached = deferred(), releaseYield = deferred();
    const originalSetImmediate = global.setImmediate;
    jest.useFakeTimers({ doNotFake: ['setImmediate'] });
    global.setImmediate = (callback, ...args) => originalSetImmediate(() => {
      yieldReached.resolve();
      releaseYield.promise.then(() => callback(...args));
    });
    try {
      service = createOverviewService({ ...deps, readConfig: () => config, readSensorHistory, historySource: 'server',
        limits: { summaryDeadlineMs: 40 } });
      const query = { terrarium: 'arbitrary-enclosure', selection: overviewSensorSummaryKey(config.overviewSensor) };
      const pending = service.sensorSummary({ ...scope, id: query.terrarium }, query);
      await yieldReached.promise;
      expect(readerSignal.aborted).toBe(false);
      await jest.advanceTimersByTimeAsync(40);
      expect(await pending).toMatchObject({ status: 503,
        body: { error: { code: 'OVERVIEW_TIMEOUT' } } });
      expect(readerSignal.aborted).toBe(true);
      releaseYield.resolve();
      await new Promise(resolve => originalSetImmediate(resolve));
    } finally {
      releaseYield.resolve();
      global.setImmediate = originalSetImmediate;
      jest.clearAllTimers(); jest.useRealTimers();
    }
  });

  it('fences scope revocation during batched summary computation and leaves no late projection cache', async () => {
    const config = { overviewSensor: { mode: 'mean', selectedProbe: null,
      meanProbes: [{ terrarium: 'arbitrary-enclosure', label: 'probe-b' }] } };
    const descriptor = { series_id: 'series-b', recorded_label: 'probe-b', metadata_status: 'resolved' };
    const rows = Array.from({ length: 8 }, (_, index) => ({
      timestamp: new Date(instant - 8 * 900000 + index * 900000).toISOString(),
      readings: { 'series-b': { temp_c: 24 + index / 10, humidity_pct: 60 } }
    }));
    const historyResult = { source: 'server_sensor_authority', metadata: { source_policy: 'server_sensor_authority' },
      terrariumHistory: { probe_series: [descriptor], rows } };
    const readSensorHistory = jest.fn(async () => {
      setImmediate(() => service.revokeScope({ key: scope.key, generation: scope.generation }));
      return historyResult;
    });
    service = createOverviewService({ ...deps, readConfig: () => config, readSensorHistory, historySource: 'server' });
    const query = { terrarium: 'arbitrary-enclosure', selection: overviewSensorSummaryKey(config.overviewSensor) };
    const explicit = { ...scope, id: query.terrarium };
    expect(await service.sensorSummary(explicit, query)).toMatchObject({ status: 409,
      body: { error: { code: 'OVERVIEW_SCOPE_CHANGED' } } });
    expect(readSensorHistory).toHaveBeenCalledTimes(1);
    readSensorHistory.mockImplementation(async () => historyResult);
    expect((await service.sensorSummary(explicit, query)).status).toBe(200);
    expect(readSensorHistory).toHaveBeenCalledTimes(2);
  });

  it('expires completed projections, evicts beyond the cache bound, and rejects excess summary admissions', async () => {
    const configFor = id => ({ overviewSensor: { mode: 'mean', selectedProbe: null,
      meanProbes: [{ terrarium: id, label: 'probe-b' }] } });
    const rowsFor = jest.fn(scopeValue => [row(scopeValue.id)]);
    const readConfig = jest.fn((_scope, id) => configFor(id));
    const historyResult = { source: 'server_sensor_authority', metadata: { source_policy: 'server_sensor_authority' },
      terrariumHistory: { probe_series: [], rows: [] } };
    const readSensorHistory = jest.fn(async () => historyResult);
    let summaryNow = instant;
    service = createOverviewService({ ...deps, now: () => summaryNow, listTerrariums: rowsFor, readConfig, readSensorHistory, historySource: 'server' });
    const makeRequest = id => {
      const current = configFor(id), requestScope = { ...scope, id, terrariumId: id };
      return service.sensorSummary(requestScope, { terrarium: id, selection: overviewSensorSummaryKey(current.overviewSensor) });
    };
    expect((await makeRequest('cache-expiry')).status).toBe(200);
    summaryNow += 60001;
    expect((await makeRequest('cache-expiry')).status).toBe(200);
    expect(readSensorHistory).toHaveBeenCalledTimes(2);

    for (let index = 0; index < 129; index += 1) expect((await makeRequest(`cache-${index}`)).status).toBe(200);
    expect(readSensorHistory).toHaveBeenCalledTimes(131);
    expect((await makeRequest('cache-0')).status).toBe(200);
    expect(readSensorHistory).toHaveBeenCalledTimes(132); // the oldest completed entry was evicted

    let release;
    const hangingHistory = jest.fn(() => new Promise(resolve => { release = () => resolve(historyResult); }));
    service = createOverviewService({ ...deps, readConfig: () => configFor('arbitrary-enclosure'),
      readSensorHistory: hangingHistory, historySource: 'server', limits: { summaryDeadlineMs: 100 } });
    const query = { terrarium: 'arbitrary-enclosure', selection: overviewSensorSummaryKey(configFor('arbitrary-enclosure').overviewSensor) };
    const pending = Array.from({ length: 16 }, () => service.sensorSummary({ ...scope, id: query.terrarium }, query));
    const overLimit = await service.sensorSummary({ ...scope, id: query.terrarium }, query);
    expect(overLimit).toMatchObject({ status: 503, retryAfter: 1, body: { error: { code: 'OVERVIEW_BUSY' } } });
    expect((await Promise.all(pending)).every(result => result.status === 503)).toBe(true);
    expect(hangingHistory).toHaveBeenCalledTimes(1);
    release();
  });

  it('times out a hung history operation without freeing its shared slot until actual settlement', async () => {
    const config = { overviewSensor: { mode: 'mean', selectedProbe: null, meanProbes: [{ terrarium: 'arbitrary-enclosure', label: 'probe-b' }] } };
    let settle;
    const readSensorHistory = jest.fn(() => new Promise(resolve => { settle = resolve; }));
    service = createOverviewService({ ...deps, readConfig: () => config, readSensorHistory, historySource: 'pi',
      limits: { summaryDeadlineMs: 20 } });
    const result = await service.sensorSummary({ ...scope, id: 'arbitrary-enclosure' }, {
      terrarium: 'arbitrary-enclosure', selection: overviewSensorSummaryKey(config.overviewSensor)
    });
    expect(result).toMatchObject({ status: 503, body: { error: { code: 'OVERVIEW_TIMEOUT' } } });
    expect(readSensorHistory).toHaveBeenCalledTimes(1);
    const queued = await service.sensorSummary({ ...scope, id: 'arbitrary-enclosure' }, {
      terrarium: 'arbitrary-enclosure', selection: overviewSensorSummaryKey(config.overviewSensor)
    });
    expect(queued).toMatchObject({ status: 503, body: { error: { code: 'OVERVIEW_TIMEOUT' } } });
    expect(readSensorHistory).toHaveBeenCalledTimes(1);
    expect((await service.list(scope)).status).toBe(200);
    expect(deps.readSensors).toHaveBeenCalled();
    // The test transport ignores AbortSignal. It still owns the history slot until it settles.
    settle({ source: 'pi_sensor_history', metadata: { source_policy: 'pi_sensor_history' }, terrariumHistory: { rows: [], probe_series: [] } });
    await new Promise(resolve => setImmediate(resolve));
  });
});
