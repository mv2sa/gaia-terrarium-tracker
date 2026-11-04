'use strict';

const { createOverviewService } = require('../lib/services/overview');
const { overviewSensorSummaryKey } = require('../lib/overview-sensor-selection');

const instant = Date.parse('2026-10-28T12:00:00Z');
const scope = { key: 'summary-pressure-install', generation: 1, demo: false };
const enclosureId = 'pressure-enclosure-0';
const configFor = id => ({ overviewSensor: { mode: 'mean', selectedProbe: null,
  meanProbes: [{ terrarium: id, label: 'recorded-probe' }] } });
const query = { terrarium: enclosureId, selection: overviewSensorSummaryKey(configFor(enclosureId).overviewSensor) };

function deferred() {
  let resolve;
  const promise = new Promise(settle => { resolve = settle; });
  return { promise, resolve };
}

function makeDependencies() {
  const rows = Array.from({ length: 4 }, (_, index) => ({ id: `pressure-enclosure-${index}`,
    name: `Synthetic enclosure ${index}`, has_sensors: true, has_camera: true, has_live_camera: false }));
  return {
    listTerrariums: () => rows,
    readSensors: () => ({ contract_version: 'sensor-telemetry-v2', timestamp: new Date(instant).toISOString(),
      probe_series: [{ series_id: 'logical-probe', name: 'Probe', recorded_label: 'recorded-probe' }],
      readings: { 'logical-probe': { temp_c: 24, humidity_pct: 60 } } }),
    readTargets: () => null,
    readCameras: jest.fn((_scope, ids) => Object.fromEntries(ids.map(id => [id, { status: 'available', mtimeMs: instant }]))),
    resolveMedia: () => ({ originalUrl: null, thumbnailUrl: null }),
    readConfig: (_scope, id) => configFor(id),
    readSensorHistory: jest.fn(async (_scope, _id, window) => ({
      source: 'server_sensor_authority', metadata: { source_policy: 'server_sensor_authority' }, window,
      terrariumHistory: { probe_series: [], rows: [] }
    })),
    historySource: 'server_sensor_authority',
    validateScope: () => true,
    now: () => instant,
    timezone: 'UTC'
  };
}

describe('Overview summary shared pressure and final publication', () => {
  test('shared queue saturation returns retryable summary pressure and recovers after actual port settlement', async () => {
    const deps = makeDependencies();
    const gate = deferred();
    let released = false, activePorts = 0, maximumActivePorts = 0;
    const hold = async value => {
      activePorts++;
      maximumActivePorts = Math.max(maximumActivePorts, activePorts);
      try {
        if (!released) await gate.promise;
        return value;
      } finally { activePorts--; }
    };
    const readSensors = deps.readSensors;
    deps.readSensors = jest.fn(() => hold(readSensors()));
    deps.readTargets = jest.fn(() => hold(null));
    deps.readConfig = jest.fn((_scope, id) => hold(configFor(id)));
    const service = createOverviewService(deps);
    // Fleet callers schedule data and media work for four cards each. Exactly sixteen
    // summaries then enter the shared scheduler; none can hit the separate guard that
    // rejects a seventeenth summary. The pressure response must come from the full queue.
    const fleetRequests = Array.from({ length: 16 }, () => service.list(scope));
    const summaryRequests = [];
    try {
      await new Promise(resolve => setImmediate(resolve));
      expect(activePorts).toBe(4);
      expect(maximumActivePorts).toBe(4);
      let pressure;
      for (let index = 0; index < 16; index++) {
        summaryRequests.push(service.sensorSummary({ ...scope, id: enclosureId }, query).then(result => {
          pressure ||= result;
          return result;
        }));
      }
      await new Promise(resolve => setImmediate(resolve));
      expect(pressure).toEqual({ status: 503, retryAfter: 1, body: { error: { code: 'OVERVIEW_BUSY' } } });
      expect(deps.readSensorHistory).not.toHaveBeenCalled();
      expect(activePorts).toBe(4);
    } finally {
      released = true;
      gate.resolve();
      await Promise.all([...fleetRequests, ...summaryRequests]);
    }

    expect(activePorts).toBe(0);
    expect(maximumActivePorts).toBe(4);
    expect((await service.sensorSummary({ ...scope, id: enclosureId }, query)).status).toBe(200);
    expect(deps.readSensorHistory).toHaveBeenCalledTimes(1);
    const latest = await service.list(scope);
    expect(latest.status).toBe(200);
    expect(latest.body.items).toHaveLength(4);
    expect(latest.body.items.every(item => item.sensors.status === 'available')).toBe(true);
  });

  test('revocation during the last awaited validation rejects publication and cannot repopulate cache', async () => {
    const deps = makeDependencies();
    const finalValidation = deferred(), validationEntered = deferred();
    let validationCalls = 0;
    deps.validateScope = jest.fn(() => {
      validationCalls++;
      // Initial authority, pre-acquisition authority, then the final publication authority.
      if (validationCalls === 3) {
        validationEntered.resolve();
        return finalValidation.promise;
      }
      return true;
    });
    let firstSignal;
    const readHistory = deps.readSensorHistory;
    deps.readSensorHistory = jest.fn((trusted, id, window, options) => {
      firstSignal ||= options.signal;
      return readHistory(trusted, id, window, options);
    });
    const service = createOverviewService(deps);
    const first = service.sensorSummary({ ...scope, id: enclosureId }, query);
    await validationEntered.promise;
    expect(deps.readSensorHistory).toHaveBeenCalledTimes(1);
    expect(firstSignal.aborted).toBe(false);
    service.revokeScope({ key: scope.key, generation: scope.generation });
    expect(firstSignal.aborted).toBe(true);
    finalValidation.resolve(true);
    expect(await first).toEqual({ status: 409, body: { error: { code: 'OVERVIEW_SCOPE_CHANGED' } } });

    // The injected authority re-admits the same identity, exposing any forbidden late cache
    // entry. A new generation is separately verified to require its own acquisition.
    expect((await service.sensorSummary({ ...scope, id: enclosureId }, query)).status).toBe(200);
    expect(deps.readSensorHistory).toHaveBeenCalledTimes(2);
    expect((await service.sensorSummary({ ...scope, generation: 2, id: enclosureId }, query)).status).toBe(200);
    expect(deps.readSensorHistory).toHaveBeenCalledTimes(3);
  });
});
