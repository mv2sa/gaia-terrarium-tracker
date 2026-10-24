'use strict';

const fs = require('fs');
const { createHash } = require('crypto');
const os = require('os');
const path = require('path');
const { createDiagnosticTelemetryReport } = require('../lib/diagnostic-telemetry');
const { createPiClient } = require('../lib/pi-fetch');
const { createRuntimeLifecycle } = require('../lib/runtime-lifecycle');
const { createSensorsService } = require('../lib/services/sensors');
const { createTrendWindowResolver } = require('../lib/trend-window');

const AS_OF = '2026-07-10T12:00:00.000Z';
const TERRARIUM = { id: 'primary', has_sensors: true };
const LATEST = {
  contract_version: 'sensor-telemetry-v2',
  probe_series: [{
    series_id: 'upper', name: 'Upper', recorded_label: 'Upper', metadata_status: 'resolved'
  }],
  readings: { upper: { temp_c: 24.5, humidity_pct: 60 } },
  timestamp: AS_OF,
  heater_active: false
};
const HISTORY = [{
  timestamp: '2026-07-09T12:00:00.000Z',
  heater_active: false,
  probes: { Upper: { temp_c: 24, humidity_pct: 59 } }
}];

const response = body => ({ ok: true, json: async () => body });
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const flush = async () => { for (let i = 0; i < 8; i += 1) await Promise.resolve(); };

function createHarness({ fetchImpl = async () => response(LATEST), runtimeLifecycle } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'report-live-acquisition-stall-'));
  const notesDir = path.join(root, 'notes');
  fs.mkdirSync(path.join(notesDir, TERRARIUM.id, 'sensors'), { recursive: true });
  const resolver = createTrendWindowResolver({ timezone: 'Etc/UTC', now: () => Date.parse(AS_OF) });
  const piClient = createPiClient({ baseUrl: 'http://pi.test', fetchImpl, runtimeLifecycle });
  const readHistory = jest.fn(async (_terrariumId, startISO, endISO) => HISTORY.filter(row => {
    const at = Date.parse(row.timestamp);
    return at >= Date.parse(`${startISO}Z`) && at < Date.parse(`${endISO}Z`);
  }));
  const sensorsService = createSensorsService({
    fs,
    path,
    notesDir,
    terrariumIdPattern: /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/,
    piClient,
    piOfflinePayload: message => ({ message }),
    getSensorTerrariumParam: terrarium => terrarium.sensor_id || terrarium.id,
    sensorMapTargetsReference: () => true,
    ensureReferenceZone: () => {},
    writeSensorLogAtomic: () => {},
    getLocalDateStr: () => '2026-07-10',
    selectedSource: 'pi',
    trendWindowResolver: resolver,
    trendFetchPiHistoryRange: readHistory
  });
  const report = createDiagnosticTelemetryReport({
    sensorsService,
    piClient,
    logicalSeriesResolver: null,
    isReferenceZone: terrarium => terrarium?.role === 'reference',
    getRegistryTerrariums: () => [],
    loadRegistry: () => ({ terrariums: [] }),
    referenceZoneId: null,
    getSensorTerrariumParam: terrarium => terrarium.id,
    dateFactory: () => new Date(AS_OF)
  });
  const cleanup = () => fs.rmSync(root, { recursive: true, force: true });
  return { report, sensorsService, piClient, readHistory, cleanup };
}

function reportOptions(setProgress = jest.fn()) {
  return {
    structured: true,
    timeframe: 30,
    asOf: AS_OF,
    tPaths: { terrarium: TERRARIUM },
    referenceContext: { referenceZone: null, registered: false },
    setProgress,
    yieldEventLoop: async () => {}
  };
}

test('normal latest acquisition forwards the existing report deadline through the real factories', async () => {
  const fetchImpl = jest.fn(async () => response(LATEST));
  const harness = createHarness({ fetchImpl });
  const spy = jest.spyOn(harness.sensorsService, 'fetchLatest');
  const progress = jest.fn();
  try {
    const result = await harness.report.buildSensorTelemetryReport(TERRARIUM, reportOptions(progress));
    expect(spy).toHaveBeenCalledWith(TERRARIUM, {
      format: 'v2', noCache: true, timeoutMs: 15000
    });
    expect(result.summary).toMatchObject({ latest_status: 'ok', history_status: 'ok' });
    expect(result.details.latest).toMatchObject({ status: 'ok', heater_active: false });
    expect(result.details.latest.readings[0]).toMatchObject({ temp_c: 24.5, humidity_pct: 60 });
    expect(result.details.history).toMatchObject({ status: 'ok', source: 'pi_sensor_history' });
    expect(result.markdown).toContain('24.5 °C');
    expect(result.markdown).toContain('60% RH');
    // Frozen synthetic 30-day bytes from the pre-correction 8c9bb42a source.
    // Preserve the full model (including Maps), not only representative fields.
    const model = JSON.stringify(result, (_key, value) => value instanceof Map ? Object.fromEntries(value) : value);
    expect(createHash('sha256').update(model).digest('hex'))
      .toBe('ffbbac08e32a6679aa73102c0aa66a46872ad3e8429035ffc42d7a3aab41f370');
    expect(createHash('sha256').update(result.markdown).digest('hex'))
      .toBe('f1560d5d20a741268652cc653df296d992d83cbebe45b8594eea7f90e47891a5');
    expect(progress.mock.calls.map(call => call[2])).toEqual(expect.arrayContaining([2, 5, 80]));
    expect(progress.mock.calls.some(([, action, pct, , work]) =>
      /^Reading enclosure history/.test(action) && Number.isFinite(pct)
      && work?.stage === 'acquisition' && /^2026-07-/.test(work.cursor_date))).toBe(true);
    expect(fetchImpl).toHaveBeenCalledWith(
      expect.stringContaining('/api/sensors/latest?terrarium=primary'),
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    );
    expect(harness.readHistory).toHaveBeenCalledWith(
      'primary', expect.any(String), expect.any(String), { timeoutMs: 15000 }
    );
  } finally {
    harness.cleanup();
  }
});

test.each(['fetch', 'body', 'honors-abort'])(
  'a stalled %s transport is bounded before history starts and late settlement is isolated',
  async phase => {
    jest.useFakeTimers();
    const gate = deferred();
    let latestInit;
    let call = 0;
    const fetchImpl = jest.fn((_url, init) => {
      latestInit = init;
      call += 1;
      if (call > 1) return Promise.resolve(response(LATEST));
      if (phase === 'honors-abort') {
        init.signal.addEventListener('abort', () => gate.reject(
          Object.assign(new Error('synthetic transport aborted'), { name: 'AbortError' })
        ), { once: true });
      }
      return phase === 'fetch'
        || phase === 'honors-abort' ? gate.promise
        : Promise.resolve({ ok: true, json: () => gate.promise });
    });
    const harness = createHarness({ fetchImpl });
    const progress = jest.fn();
    try {
      let settled = false;
      const work = harness.report.buildSensorTelemetryReport(TERRARIUM, reportOptions(progress))
        .then(value => { settled = true; return value; });
      await flush();
      expect(progress.mock.calls.at(-1)[2]).toBe(2);
      expect(harness.readHistory).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(14999);
      expect(settled).toBe(false);
      expect(progress.mock.calls.at(-1)[2]).toBe(2);
      expect(harness.readHistory).not.toHaveBeenCalled();
      expect(latestInit.signal.aborted).toBe(false);
      await jest.advanceTimersByTimeAsync(1);
      const result = await work;
      expect(latestInit.signal.aborted).toBe(true);
      expect(result.summary).toMatchObject({ latest_status: 'unavailable', history_status: 'ok' });
      expect(result.details.latest).toMatchObject({ status: 'unavailable', readings: [] });
      expect(result.details.history).toMatchObject({ status: 'ok', source: 'pi_sensor_history' });
      expect(progress.mock.calls.map(entry => entry[2])).toEqual(expect.arrayContaining([2, 5, 80]));
      expect(harness.readHistory).toHaveBeenCalled();
      const callsBeforeLateSettlement = fetchImpl.mock.calls.length;
      const progressBeforeLateSettlement = progress.mock.calls.length;
      if (phase === 'fetch') gate.resolve(response(LATEST));
      else gate.resolve(LATEST);
      await flush();
      expect(fetchImpl).toHaveBeenCalledTimes(callsBeforeLateSettlement);
      expect(progress).toHaveBeenCalledTimes(progressBeforeLateSettlement);
      expect(result.summary.latest_status).toBe('unavailable');
      const next = await harness.report.buildSensorTelemetryReport(TERRARIUM, reportOptions());
      expect(next.summary).toMatchObject({ latest_status: 'ok', history_status: 'ok' });
      expect(fetchImpl).toHaveBeenCalledTimes(callsBeforeLateSettlement + 1);
    } finally {
      gate.resolve(phase === 'fetch' ? response(LATEST) : LATEST);
      harness.cleanup();
      jest.useRealTimers();
    }
  }
);

test('a slow latest success before the deadline preserves fresh evidence before history begins', async () => {
  jest.useFakeTimers();
  const gate = deferred();
  const harness = createHarness({ fetchImpl: () => gate.promise });
  const progress = jest.fn();
  try {
    const work = harness.report.buildSensorTelemetryReport(TERRARIUM, reportOptions(progress));
    await flush();
    await jest.advanceTimersByTimeAsync(800);
    expect(progress.mock.calls.at(-1)[2]).toBe(2);
    expect(harness.readHistory).not.toHaveBeenCalled();
    gate.resolve(response(LATEST));
    const result = await work;
    expect(result.summary).toMatchObject({ latest_status: 'ok', history_status: 'ok' });
    expect(result.details.latest).toMatchObject({ status: 'ok', captured_at: AS_OF, heater_active: false });
    expect(result.details.latest.readings[0]).toMatchObject({ temp_c: 24.5, humidity_pct: 60 });
    expect(progress.mock.calls.slice(0, 2).map(entry => entry[2])).toEqual([2, 5]);
    expect(harness.readHistory).toHaveBeenCalled();
  } finally {
    gate.resolve(response(LATEST));
    harness.cleanup();
    jest.useRealTimers();
  }
});

test('late rejection after the deadline is observed and does not poison the next real acquisition', async () => {
  jest.useFakeTimers();
  const gate = deferred();
  let call = 0;
  const fetchImpl = jest.fn(() => {
    call += 1;
    return call === 1 ? gate.promise : Promise.resolve(response(LATEST));
  });
  const harness = createHarness({ fetchImpl });
  try {
    const work = harness.report.buildSensorTelemetryReport(TERRARIUM, reportOptions());
    await flush();
    await jest.advanceTimersByTimeAsync(15000);
    const first = await work;
    expect(first.summary).toMatchObject({ latest_status: 'unavailable', history_status: 'ok' });
    gate.reject(new Error('late private upstream failure'));
    await flush();
    expect(first.summary.latest_status).toBe('unavailable');
    const second = await harness.report.buildSensorTelemetryReport(TERRARIUM, reportOptions());
    expect(second.summary).toMatchObject({ latest_status: 'ok', history_status: 'ok' });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  } finally {
    gate.resolve(response(LATEST));
    harness.cleanup();
    jest.useRealTimers();
  }
});

test('an explicit latest failure remains unavailable while independent history succeeds', async () => {
  const harness = createHarness({ fetchImpl: async () => { throw new Error('synthetic offline'); } });
  const progress = jest.fn();
  try {
    const result = await harness.report.buildSensorTelemetryReport(TERRARIUM, reportOptions(progress));
    expect(result.summary).toMatchObject({ latest_status: 'unavailable', history_status: 'ok' });
    expect(result.details.latest).toMatchObject({ status: 'unavailable', readings: [] });
    expect(result.details.history).toMatchObject({ status: 'ok', source: 'pi_sensor_history' });
    expect(progress.mock.calls.map(entry => entry[2])).toEqual(expect.arrayContaining([2, 5, 80]));
    expect(harness.readHistory).toHaveBeenCalled();
  } finally {
    harness.cleanup();
  }
});

test('shutdown retains an ignored latest transport until actual late settlement', async () => {
  jest.useFakeTimers();
  const gate = deferred();
  const lifecycle = createRuntimeLifecycle({ timeoutMs: 1000, cancelReserveMs: 200 });
  const harness = createHarness({ runtimeLifecycle: lifecycle, fetchImpl: () => gate.promise });
  try {
    const work = harness.report.buildSensorTelemetryReport(TERRARIUM, reportOptions());
    await flush();
    await jest.advanceTimersByTimeAsync(15000);
    const result = await work;
    expect(result.summary).toMatchObject({ latest_status: 'unavailable', history_status: 'ok' });
    const done = jest.fn();
    const stop = lifecycle.shutdown('SIGTERM');
    void stop.then(done);
    await flush();
    expect(done).not.toHaveBeenCalled();
    gate.resolve(response(LATEST));
    await flush();
    expect(await stop).toMatchObject({ status: 'drained', pending: [] });
  } finally {
    gate.resolve(response(LATEST));
    harness.cleanup();
    jest.useRealTimers();
  }
});
