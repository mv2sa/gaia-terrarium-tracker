'use strict';

const { ReportProgressLedger } = require('../lib/report-work-pipeline');
const { createDiagnosticTelemetryReport } = require('../lib/diagnostic-telemetry');
const AS_OF = '2026-10-15T12:00:00.000Z';
const empty = () => ({ contract_version: 'sensor-telemetry-v2', probe_series: [], rows: [] });

test.each(['demo', 'missing-history', 'failed-history', 'pi-latest', 'missing-latest', 'invalid-pi-latest', 'invalid-latest-path'])
('source credits match actual invoked calls: %s', async scenario => {
  const latest = jest.fn(async () => empty());
  const history = jest.fn(async () => {
    if (scenario === 'failed-history') throw Object.assign(new Error('synthetic reader failure'), { code: 'SENSOR_HISTORY_UNAVAILABLE' });
    return { terrariumHistory: empty(), diagnostics: [] };
  });
  const piLatest = jest.fn(async () => null);
  const hasLatest = !['pi-latest', 'missing-latest', 'invalid-pi-latest', 'invalid-latest-path'].includes(scenario);
  const sensorsService = { ...(hasLatest ? { fetchLatest: latest } : {}),
    ...(scenario === 'missing-history' ? {} : { loadSensorHistoryWindow: history }) };
  const piClient = scenario === 'missing-latest' ? undefined
    : scenario === 'invalid-pi-latest' ? { getJson: null } : { getJson: piLatest };
  const ledger = new ReportProgressLedger();
  const telemetry = createDiagnosticTelemetryReport({ sensorsService, piClient, dateFactory: () => new Date(AS_OF),
    getSensorTerrariumParam: terrarium => {
      if (scenario === 'invalid-latest-path') throw new Error('synthetic unavailable path');
      return terrarium.id;
    } });
  const terrarium = { id: 'synthetic-source-contract', has_sensors: true };
  await telemetry.buildSensorTelemetryReport(terrarium, { asOf: AS_OF, structured: true, ledger,
    tPaths: { terrarium, demo: scenario === 'demo' } });
  const actualCalls = latest.mock.calls.length + piLatest.mock.calls.length;
  const ids = [...ledger.plannedIds].filter(id => id.startsWith('acquire:'));
  expect(ids).toEqual([
    ...(actualCalls ? ['acquire:latest'] : []),
    ...(history.mock.calls.length ? ['acquire:history'] : [])
  ]);
  expect(ledger.completedIds.has('acquire:latest')).toBe(actualCalls > 0);
  expect(ledger.completedIds.has('acquire:history')).toBe(history.mock.calls.length > 0);
  if (scenario === 'demo') expect(latest).not.toHaveBeenCalled();
  if (scenario === 'missing-history') expect(history).not.toHaveBeenCalled();
  if (scenario === 'failed-history') expect(history).toHaveBeenCalledTimes(1);
});

test('structured and legacy ambient analysis reuse the same once-prepared inputs and produce equal evidence', async () => {
  await jest.isolateModulesAsync(async () => {
    const preparedWindows = jest.fn();
    const preparedDescriptors = jest.fn();
    const executed = [];
    jest.doMock('../lib/sensor-report-telemetry', () => {
      const actual = jest.requireActual('../lib/sensor-report-telemetry');
      return { ...actual,
        resolveReportWindows: options => {
          const result = actual.resolveReportWindows(options);
          preparedWindows(options.terrariumHistory, result);
          return result;
        },
        resolveReportWindowsAsync: async options => {
          const result = await actual.resolveReportWindowsAsync(options);
          preparedWindows(options.terrariumHistory, result);
          return result;
        },
        resolveProbeDescriptors: history => {
          const result = actual.resolveProbeDescriptors(history);
          preparedDescriptors(history, result);
          return result;
        },
        analyzeSensorTelemetryEvidence: options => { executed.push(options); return actual.analyzeSensorTelemetryEvidence(options); },
        analyzeSensorTelemetryEvidenceAsync: options => { executed.push(options); return actual.analyzeSensorTelemetryEvidenceAsync(options); }
      };
    });
    try {
      const factory = require('../lib/diagnostic-telemetry').createDiagnosticTelemetryReport;
      const makeHistory = id => ({ contract_version: 'sensor-telemetry-v2',
        probe_series: [{ series_id: id, name: id, recorded_label: id }], rows: Array.from({ length: 4 }, (_, i) => ({
          timestamp: new Date(Date.parse(AS_OF) - (4 - i) * 3600000).toISOString(),
          readings: { [id]: { temp_c: 24, humidity_pct: 65 } }
        })) });
      const primary = makeHistory('primary');
      const ambient = makeHistory('ambient');
      const source = jest.fn(async () => ({ terrariumHistory: primary, ambientHistory: ambient, diagnostics: [] }));
      const telemetry = factory({ dateFactory: () => new Date(AS_OF), sensorsService: {
        fetchLatest: async () => empty(), loadSensorHistoryWindow: source
      } });
      const results = [];
      for (const structured of [true, false]) {
        preparedWindows.mockClear();
        preparedDescriptors.mockClear();
        executed.length = 0;
        const result = await telemetry.buildSensorTelemetryReport({ id: 'synthetic', has_sensors: true }, { asOf: AS_OF, structured });
        results.push(result.ambientEvidence);
        for (const history of [primary, ambient]) {
          const windows = preparedWindows.mock.calls.filter(([input]) => input === history);
          const descriptors = preparedDescriptors.mock.calls.filter(([input]) => input === history);
          expect(windows).toHaveLength(1);
          expect(descriptors).toHaveLength(1);
          const options = executed.find(options => options.terrariumHistory === history);
          expect(options.windows).toBe(windows[0][1]);
          expect(options.descriptorResult).toBe(descriptors[0][1]);
        }
      }
      expect(results[0]).not.toBeNull();
      expect(results[1]).toEqual(results[0]);
      expect(source).toHaveBeenCalledTimes(2);
    } finally {
      jest.dontMock('../lib/sensor-report-telemetry');
    }
  });
});

test('a legacy ambient execution failure preserves primary evidence and never repeats acquisition', async () => {
  await jest.isolateModulesAsync(async () => {
    const primary = { contract_version: 'sensor-telemetry-v2', probe_series: [{ series_id: 'primary', name: 'Primary' }],
      rows: [{ timestamp: AS_OF, readings: { primary: { temp_c: 24, humidity_pct: 65 } } }] };
    const ambient = { contract_version: 'sensor-telemetry-v2', probe_series: [], rows: [{ timestamp: AS_OF, readings: {} }] };
    jest.doMock('../lib/sensor-report-telemetry', () => {
      const actual = jest.requireActual('../lib/sensor-report-telemetry');
      return { ...actual, analyzeSensorTelemetryEvidence: options => {
        if (options.terrariumHistory === ambient) throw new Error('private ambient execution sentinel');
        return actual.analyzeSensorTelemetryEvidence(options);
      } };
    });
    try {
      const source = jest.fn(async () => ({ terrariumHistory: primary, ambientHistory: ambient, diagnostics: [] }));
      const factory = require('../lib/diagnostic-telemetry').createDiagnosticTelemetryReport;
      const telemetry = factory({ dateFactory: () => new Date(AS_OF), sensorsService: {
        fetchLatest: async () => empty(), loadSensorHistoryWindow: source
      } });
      const result = await telemetry.buildSensorTelemetryReport({ id: 'synthetic', has_sensors: true }, { asOf: AS_OF, structured: false });
      expect(result.ambientEvidence).toBeNull();
      expect(result.evidence.status.history).toBe('available');
      expect(result.summary.history_status).toBe('ok');
      expect(result.markdown).not.toContain('private ambient execution sentinel');
      expect(source).toHaveBeenCalledTimes(1);
    } finally {
      jest.dontMock('../lib/sensor-report-telemetry');
    }
  });
});
