'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { ReportProgressLedger } = require('../lib/report-work-pipeline');
const { createDumpProgressHandler, stepRecordProgress } = require('../lib/report-progress');
const { evaluateWindowEvidenceAsync, analyzeSensorTelemetryEvidenceAsync } = require('../lib/sensor-report-telemetry');
const { createDiagnosticTelemetryReport } = require('../lib/diagnostic-telemetry');
const { createService, makePaths } = require('./helpers/report-service-fixture');

const AS_OF = '2026-10-15T12:00:00.000Z';
const emptyHistory = () => ({ contract_version: 'sensor-telemetry-v2', probe_series: [], rows: [] });
const selectedWindow = () => ({ id: 'selected', mode: 'selected_period', start_ms: Date.parse(AS_OF) - 86400000,
  end_ms: Date.parse(AS_OF), duration_ms: 86400000, available: true });

test('ledger rejects invalid acquisition counts and seals its default actual pipeline once', () => {
  const ledger = new ReportProgressLedger();
  for (const value of [undefined, NaN, Infinity, '10', -1]) {
    ledger.recordAcquisitionRows(value);
    expect(ledger.completedUnits).toBe(0);
  }
  ledger.seal();
  expect([...ledger.plannedIds]).toEqual(['pipeline:changes', 'pipeline:sections', 'pipeline:format_markdown']);
  expect(ledger.pct).toBe(0);
});

test('ledger-backed activity without a stage does not invent a stage or advance work', async () => {
  const ledger = new ReportProgressLedger();
  const progress = new Map();
  const handler = createDumpProgressHandler({ reportId: 'activity', structured: true, progressKey: 'k',
    fallbackKey: 'f', startedAt: 0, activeReportProgress: progress, ledger });
  handler(1, 'Reading retained evidence');
  expect(progress.get('k')).toMatchObject({ pct: 0, stage: null, total_units: null, unit: 'history_rows' });
  const legacy = jest.fn();
  await stepRecordProgress(legacy, false, { includeSensors: false });
  expect(legacy).toHaveBeenCalledWith(1, expect.any(String), 50, 5);
});

test.each([false, true])('optional async checkpoints preserve empty metric evidence and labels (ambient=%s)', async isAmbient => {
  const completed = [];
  const result = await evaluateWindowEvidenceAsync({ window: selectedWindow(), history: emptyHistory(),
    descriptors: [{ series_id: 'unlabeled' }, { series_id: 'named', name: 'Named' }], timezone: 'UTC', scheduleInput: null,
    onOperationComplete: event => completed.push(event), ...(isAmbient ? { isAmbient } : {}) });
  expect(result.series.map(series => [series.name, series.recorded_label])).toEqual([
    ['unlabeled', 'unlabeled'], ['Named', 'Named']
  ]);
  expect(result.series[0].metrics.temp_c.sample_stats.count).toBe(0);
  expect(completed).toHaveLength(6);
  expect(completed.every(event => event.action === 'Calculating climate windows: selected')).toBe(true);
  expect(completed.at(-1).id).toContain(isAmbient ? ':ambient_daily_consistency:' : ':daily_consistency:');
});

test('unavailable windows complete their actual checkpoint with or without a callback or yield', async () => {
  const callback = jest.fn();
  for (const isAmbient of [false, true]) {
    const result = await evaluateWindowEvidenceAsync({ window: { id: 'unavailable', available: false }, history: emptyHistory(),
      descriptors: [], timezone: 'UTC', onOperationComplete: callback, isAmbient });
    expect(result.series).toEqual([]);
  }
  expect(callback.mock.calls.map(([event]) => event.id)).toEqual([
    'telemetry:window_unavailable:unavailable', 'telemetry:ambient_window_unavailable:unavailable'
  ]);
  const result = await evaluateWindowEvidenceAsync({ window: { id: 'unavailable', available: false }, history: emptyHistory(),
    descriptors: [], timezone: 'UTC' });
  expect(result.schedule.available).toBe(false);
});

test.each([undefined, 'explicit-series-status'])('a prepared descriptor list retains its status without rediscovery (%s)', async seriesStatus => {
  const history = emptyHistory();
  Object.defineProperty(history, 'probe_series', { get() { throw new Error('unexpected descriptor rediscovery'); } });
  const result = await analyzeSensorTelemetryEvidenceAsync({ asOf: AS_OF, timezone: 'UTC', terrariumHistory: history,
    descriptors: [], seriesStatus, windows: [selectedWindow()] });
  expect(result.descriptors).toEqual([]);
  expect(result.status.series).toBe(seriesStatus || 'ok');
});

test('standalone telemetry ledger accepts absent section selections without fabricating extra source attempts', async () => {
  const ledger = new ReportProgressLedger();
  const source = jest.fn(async () => ({ terrariumHistory: emptyHistory(), diagnostics: [] }));
  const report = createDiagnosticTelemetryReport({ dateFactory: () => new Date(AS_OF), sensorsService: {
    fetchLatest: async () => ({ contract_version: 'sensor-telemetry-v2', probe_series: [], readings: {} }),
    loadSensorHistoryWindow: source
  } });
  await report.buildSensorTelemetryReport({ id: 'synthetic', has_sensors: true }, { asOf: AS_OF, structured: true, ledger });
  expect(source).toHaveBeenCalledTimes(1);
  expect([...ledger.plannedIds].filter(id => id.startsWith('acquire:'))).toEqual(['acquire:latest', 'acquire:history']);
});

test('a real service override has one opaque task, no phantom history credit, and harmless unlabeled activity', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'report-override-contract-'));
  try {
    const progress = new Map();
    let observed;
    const { service } = createService(root, { activeReportProgress: progress,
      buildSensorTelemetryMarkdown: async (_terrarium, options) => {
        observed = options.ledger;
        expect(observed.completedUnits).toBe(0);
        expect([...observed.plannedIds].filter(id => id.startsWith('acquire:'))).toEqual([]);
        options.onOperationComplete({ id: 'unknown:activity', action: 'Inspecting selected evidence' });
        expect(observed.completedUnits).toBe(0);
        return 'Synthetic override evidence';
      } });
    const result = await service.buildReport(makePaths(root), { timeframe: '7', reportId: 'override' });
    expect(result.status).toBeUndefined();
    expect(observed.completedIds.has('telemetry:override')).toBe(true);
    expect(observed.stageTotalUnits('calculation')).toBe(1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
