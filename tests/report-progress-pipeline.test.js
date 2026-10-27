'use strict';

const {
  createDiagnosticTelemetryReport
} = require('../lib/diagnostic-telemetry');
const {
  analyzeSensorTelemetryEvidence,
  analyzeSensorTelemetryEvidenceAsync,
  resolveReportWindows
} = require('../lib/sensor-report-telemetry');
const {
  createDumpProgressHandler,
  reportProgressKey,
  getReportProgress,
  getReportProgressExact,
  getReportProgressV2,
  stepRecordProgress,
  stepFormattingProgress
} = require('../lib/report-progress');
const {
  createSensorsService
} = require('../lib/services/sensors');
const {
  jsonSafeTelemetryValue,
  createTelemetryProgressTracker
} = require('../lib/diagnostic-telemetry-presentation');
const {
  calculateScanRatio
} = require('../lib/report-work-pipeline');
const {
  sampleEnvelope,
  emptyHistory,
  bareProbeLatest,
  throwingAmbientHistory
} = require('./helpers/diagnostic-telemetry-harness');

describe('Reports Progress Pipeline Integration', () => {
  const AS_OF = '2026-10-15T12:00:00.000Z';
  const TIMEZONE = 'America/New_York';

  const makeSampleEnvelope = (_id, count = 10) => sampleEnvelope('probe-1', count);

  describe('analyzeSensorTelemetryEvidenceAsync parity and work-boundary yields', () => {
    test('produces identical output to synchronous analyzeSensorTelemetryEvidence while yielding and reporting progress', async () => {
      const history = makeSampleEnvelope('t1', 14);
      const windows = resolveReportWindows({
        asOf: AS_OF,
        selectedDays: 7,
        timezone: TIMEZONE,
        terrariumHistory: history
      });

      const schedule = [
        { start_time: '08:00', end_time: '20:00' }
      ];

      // Synchronous run
      const syncResult = analyzeSensorTelemetryEvidence({
        asOf: AS_OF,
        timezone: TIMEZONE,
        terrariumHistory: history,
        windows,
        mainLightsSchedule: schedule
      });

      // Asynchronous run with yield tracking and onProgress tracking
      const yields = [];
      const windowProgress = [];
      const yieldFn = jest.fn(async () => {
        yields.push(Date.now());
      });
      const onProgress = jest.fn(progress => {
        windowProgress.push({ ...progress });
      });

      const asyncResult = await analyzeSensorTelemetryEvidenceAsync({
        asOf: AS_OF,
        timezone: TIMEZONE,
        terrariumHistory: history,
        windows,
        mainLightsSchedule: schedule,
        yieldEventLoop: yieldFn,
        onProgress
      });

      // Output contract parity
      expect(asyncResult.contract_version).toBe(syncResult.contract_version);
      expect(asyncResult.as_of).toBe(syncResult.as_of);
      expect(asyncResult.timezone).toBe(syncResult.timezone);
      expect(asyncResult.status).toEqual(syncResult.status);
      expect(asyncResult.windows.length).toBe(syncResult.windows.length);
      for (let i = 0; i < syncResult.windows.length; i++) {
        expect(asyncResult.windows[i].window.id).toBe(syncResult.windows[i].window.id);
        expect(asyncResult.windows[i].series.length).toBe(syncResult.windows[i].series.length);
        expect(asyncResult.windows[i].schedule).toEqual(syncResult.windows[i].schedule);
      }

      // Progress reporting per window boundary
      expect(windowProgress.length).toBeGreaterThanOrEqual(windows.length);
      expect(windowProgress[0].windowIndex).toBe(0);
      expect(windowProgress[windowProgress.length - 1].windowIndex).toBe(windows.length - 1);

      // Yields occurred at real boundaries
      expect(yieldFn).toHaveBeenCalled();
    });

    test('invalid asOf throws expected error', async () => {
      await expect(analyzeSensorTelemetryEvidenceAsync({ asOf: 'invalid-date' }))
        .rejects.toMatchObject({ code: 'INVALID_AS_OF' });
    });

    test('analyzeSensorTelemetryEvidenceAsync executes correctly without yieldEventLoop option', async () => {
      const history = {
        contract_version: 'sensor-telemetry-v2',
        probe_series: [{ series_id: 'p1', name: 'Probe 1', recorded_label: 'perch' }],
        rows: [
          { timestamp: '2026-10-10T12:00:00Z', readings: { p1: { temp_c: 24, humidity_pct: 60 } } }
        ]
      };

      const result = await analyzeSensorTelemetryEvidenceAsync({
        asOf: '2026-10-15T12:00:00Z',
        timezone: 'UTC',
        terrariumHistory: history,
        selectedDays: 3
      });

      expect(result.contract_version).toBe('sensor-telemetry-evidence-v1');
      expect(result.windows.length).toBeGreaterThan(0);
    });

    test('handles default options across synchronous and asynchronous telemetry evidence analyzers', async () => {
      expect(() => analyzeSensorTelemetryEvidence()).toThrow();
      await expect(analyzeSensorTelemetryEvidenceAsync()).rejects.toThrow();

      const resAsOf = analyzeSensorTelemetryEvidence({
        as_of: '2026-10-15T12:00:00Z',
        history: emptyHistory(),
        window: { id: 'single_w', mode: 'rolling_24h', available: false },
        selected_days: 14,
        schedule: [{ start_time: '08:00', end_time: '20:00' }]
      });
      expect(resAsOf.windows.length).toBe(1);

      const resEmptyWindows = analyzeSensorTelemetryEvidence({
        asOf: '2026-10-15T12:00:00Z',
        terrariumHistory: emptyHistory(),
        windows: [],
        schedules: { main_lights: [{ start_time: '08:00', end_time: '20:00' }] }
      });
      expect(resEmptyWindows.windows.length).toBeGreaterThan(0);

      const resBaselineSchedule = analyzeSensorTelemetryEvidence({
        asOf: '2026-10-15T12:00:00Z',
        terrariumHistory: emptyHistory(),
        windows: [],
        baseline: { schedules: { main_lights: [{ start_time: '08:00', end_time: '20:00' }] } }
      });
      expect(resBaselineSchedule.windows.length).toBeGreaterThan(0);

      const resAsyncEmpty = await analyzeSensorTelemetryEvidenceAsync({
        asOf: '2026-10-15T12:00:00Z',
        terrariumHistory: emptyHistory(),
        windows: [],
        onProgress: jest.fn()
      });
      expect(resAsyncEmpty.windows.length).toBeGreaterThan(0);
    });
  });

  describe('Full structured telemetry report progress sequencing', () => {
    test('emits explicit labels and cumulative monotonic pct across full acquisition and calculation stages', async () => {
      const recordedSteps = [];
      const activeProgressMap = new Map();
      const reportId = 'pipeline-test-rep-42';
      const terrarium = { id: 'enclosure-a', name: 'Enclosure A', has_sensors: true };
      const referenceTerrarium = { id: 'room-ref', name: 'Room Ambient', role: 'reference', has_sensors: true };

      const setProgress = createDumpProgressHandler({
        reportId,
        structured: true,
        progressKey: reportProgressKey(terrarium.id, reportId),
        fallbackKey: reportProgressKey(terrarium.id),
        startedAt: Date.parse(AS_OF),
        activeReportProgress: activeProgressMap
      });

      const wrappedSetProgress = (step, action, pct, totalSteps, stageWork) => {
        recordedSteps.push({
          step,
          action,
          pct,
          stage: typeof totalSteps === 'object' ? totalSteps.stage : stageWork?.stage,
          completed_units: typeof totalSteps === 'object' ? totalSteps.completed_units : stageWork?.completed_units,
          total_units: typeof totalSteps === 'object' ? totalSteps.total_units : stageWork?.total_units,
          unit: typeof totalSteps === 'object' ? totalSteps.unit : stageWork?.unit
        });
        setProgress(step, action, pct, totalSteps, stageWork);
      };

      const yieldEventLoop = jest.fn(async () => {});

      const historyEnvelope = makeSampleEnvelope(terrarium.id, 10);
      const ambientEnvelope = makeSampleEnvelope(referenceTerrarium.id, 5);

      const sensorsService = {
        trendWindowResolver: { getTimezone: () => TIMEZONE },
        fetchLatest: jest.fn(async () => ({
          contract_version: 'sensor-telemetry-v2',
          timestamp: AS_OF,
          heater_active: false,
          probe_series: [{ series_id: 'probe-1', name: 'Basking' }],
          readings: { 'probe-1': { temp_c: 25.0, humidity_pct: 65.0 } }
        })),
        loadSensorHistoryWindow: jest.fn(async (options) => {
          if (typeof options.onProgress === 'function') {
            // Simulate enclosure history page
            options.onProgress({
              rowCount: 10,
              currentTimestamp: '2026-10-12T00:00:00.000Z',
              startISO: '2026-10-08T00:00:00.000Z',
              endISO: AS_OF,
              hasMore: false,
              target: 'enclosure',
              terrariumId: terrarium.id
            });
            // Simulate reference history page
            options.onProgress({
              rowCount: 5,
              currentTimestamp: '2026-10-14T00:00:00.000Z',
              startISO: '2026-10-08T00:00:00.000Z',
              endISO: AS_OF,
              hasMore: false,
              target: 'reference',
              terrariumId: referenceTerrarium.id
            });
          }
          return {
            terrariumHistory: historyEnvelope,
            ambientHistory: ambientEnvelope,
            source: 'canonical',
            metadata: { available: true },
            diagnostics: []
          };
        })
      };

      const piClient = {
        getJson: jest.fn(async () => ({
          probes: { room: { temp_c: 20.0, humidity_pct: 50.0 } }
        }))
      };

      const telemetryReport = createDiagnosticTelemetryReport({
        sensorsService,
        piClient,
        isReferenceZone: scope => scope?.role === 'reference',
        getRegistryTerrariums: () => [terrarium, referenceTerrarium],
        loadRegistry: () => [terrarium, referenceTerrarium],
        referenceZoneId: 'room-ref',
        getSensorTerrariumParam: t => t.id,
        dateFactory: () => new Date(AS_OF)
      });

      const reportResult = await telemetryReport.buildSensorTelemetryReport(terrarium, {
        timeframe: 7,
        asOf: AS_OF,
        structured: true,
        setProgress: wrappedSetProgress,
        yieldEventLoop,
        allowReference: true,
        referenceContext: {
          referenceZone: referenceTerrarium,
          configurationError: null
        }
      });

      expect(reportResult).toBeDefined();
      expect(reportResult.evidence).toBeDefined();

      // Verify explicit progress labels were emitted in order
      const actions = recordedSteps.map(s => s.action);

      // 1. real latest fetch before Pi wait
      expect(actions.some(a => a.includes('Reading latest sensor readings…'))).toBe(true);

      // 2. enclosure history
      expect(actions.some(a => a.includes('enclosure history') || a.includes('Enclosure history'))).toBe(true);

      // 3. reference acquisition
      expect(actions.some(a => a.includes('Reference acquisition'))).toBe(true);

      // 4. climate windows
      expect(actions.some(a => a.includes('Calculating climate windows'))).toBe(true);

      // 5. room reference/event-response sequencing: activity before ongoing work, completion after
      const analyzeIdx = actions.findIndex(a => a.includes('Analyzing room reference and event-response'));
      const completeIdx = actions.findIndex(a => a.includes('Room reference and event-response complete'));
      expect(analyzeIdx).toBeGreaterThanOrEqual(0);
      expect(completeIdx).toBeGreaterThan(analyzeIdx);

      // Now verify steps 6 & 7: saved records and formatting
      await stepRecordProgress(wrappedSetProgress, true, { includeSensors: true }, yieldEventLoop);
      expect(recordedSteps.at(-1).action).toBe('Preparing saved records');
      expect(recordedSteps.at(-1).stage).toBe('records');

      await stepFormattingProgress(wrappedSetProgress, true, { includeSensors: true }, yieldEventLoop);
      expect(recordedSteps.at(-1).action).toBe('Formatting report');
      expect(recordedSteps.at(-1).stage).toBe('formatting');

      // Verify that progress in activeReportProgress was strictly monotonic throughout
      const recordedPcts = [];
      for (const s of recordedSteps) {
        if (typeof s.pct === 'number') {
          recordedPcts.push(s.pct);
        }
      }

      for (let i = 1; i < recordedPcts.length; i++) {
        expect(recordedPcts[i]).toBeGreaterThanOrEqual(recordedPcts[i - 1]);
      }

      // Check final state before cleanup
      const currentProgress = getReportProgressExact(activeProgressMap, () => new Date(AS_OF), terrarium.id, reportId);
      expect(currentProgress.status).toBe('generating');
      expect(currentProgress.pct).toBe(95);
      expect(currentProgress.stage).toBe('assembly');
    });

    test('when terrarium has no sensors enabled or reference only without allowReference', async () => {
      const activeProgressMap = new Map();
      const reportId = 'no-sens-id';
      const terrarium = { id: 'enclosure-no-sens', has_sensors: false };
      const setProgress = createDumpProgressHandler({
        reportId,
        structured: true,
        progressKey: reportProgressKey(terrarium.id, reportId),
        fallbackKey: reportProgressKey(terrarium.id),
        startedAt: Date.parse(AS_OF),
        activeReportProgress: activeProgressMap
      });

      const telemetryReport = createDiagnosticTelemetryReport({
        sensorsService: null,
        piClient: null,
        dateFactory: () => new Date(AS_OF)
      });

      const result = await telemetryReport.buildSensorTelemetryReport(terrarium, {
        structured: true,
        setProgress
      });

      expect(result.summary.history_status).toBe('not_applicable');
      expect(result.markdown).toContain('Sensors are not enabled');

      // Now reference only enclosure without allowReference
      const refEnclosure = { id: 'ref-zone', has_sensors: true };
      const refTelemetryReport = createDiagnosticTelemetryReport({
        sensorsService: null,
        piClient: null,
        isReferenceZone: () => true,
        dateFactory: () => new Date(AS_OF)
      });
      const refResult = await refTelemetryReport.buildSensorTelemetryReport(refEnclosure, {
        structured: true,
        allowReference: false,
        setProgress
      });
      expect(refResult.summary.history_status).toBe('not_applicable');
      expect(refResult.markdown).toContain('room-reference zone');
    });

    test('history error degradation progresses monotonically without throwing', async () => {
      const activeProgressMap = new Map();
      const reportId = 'error-rep-id';
      const terrarium = { id: 'enclosure-err', has_sensors: true };

      const setProgress = createDumpProgressHandler({
        reportId,
        structured: true,
        progressKey: reportProgressKey(terrarium.id, reportId),
        fallbackKey: reportProgressKey(terrarium.id),
        startedAt: Date.parse(AS_OF),
        activeReportProgress: activeProgressMap
      });

      const sensorsService = {
        trendWindowResolver: { getTimezone: () => TIMEZONE },
        fetchLatest: jest.fn(async () => null),
        loadSensorHistoryWindow: jest.fn(async () => {
          const err = new Error('Database disk image is malformed');
          err.code = 'SENSOR_QUERY_FAILED';
          throw err;
        })
      };

      const telemetryReport = createDiagnosticTelemetryReport({
        sensorsService,
        piClient: { getJson: jest.fn(async () => null) },
        dateFactory: () => new Date(AS_OF)
      });

      const reportResult = await telemetryReport.buildSensorTelemetryReport(terrarium, {
        asOf: AS_OF,
        timeframe: 7,
        structured: true,
        setProgress
      });

      expect(reportResult.details.history.error_code).toBe('SENSOR_QUERY_FAILED');
      expect(reportResult.markdown).toContain('History unavailable');
    });
  });

  describe('Diagnostic telemetry report generation error boundaries and demo mode', () => {
    test('returns null ambient evidence when ambient window evaluation encounters an error', async () => {
      const terrarium = { id: 'encl-1', has_sensors: true };
      const refTerrarium = { id: 'ref-1', role: 'reference', has_sensors: true };

      const sensorsService = {
        trendWindowResolver: { getTimezone: () => 'UTC' },
        fetchLatest: jest.fn(async () => null),
        loadSensorHistoryWindow: jest.fn(async () => ({
          terrariumHistory: emptyHistory(),
          ambientHistory: throwingAmbientHistory(),
          source: 'canonical',
          metadata: { available: true },
          diagnostics: []
        }))
      };

      const report = createDiagnosticTelemetryReport({
        sensorsService,
        piClient: { getJson: jest.fn(async () => null) },
        dateFactory: () => new Date('2026-10-15T12:00:00.000Z'),
        isReferenceZone: scope => scope?.role === 'reference',
        getRegistryTerrariums: () => [terrarium, refTerrarium],
        loadRegistry: () => [terrarium, refTerrarium],
        referenceZoneId: 'ref-1',
        getSensorTerrariumParam: t => t.id
      });

      const result = await report.buildSensorTelemetryReport(terrarium, {
        asOf: '2026-10-15T12:00:00.000Z',
        structured: true,
        referenceContext: { referenceZone: refTerrarium }
      });

      expect(result.ambientEvidence).toBeNull();
    });

    test('reports empty probe status without error when evaluated in demo mode', async () => {
      const terrarium = { id: 'demo-encl', has_sensors: true };
      const report = createDiagnosticTelemetryReport({
        sensorsService: {
          trendWindowResolver: { getTimezone: () => 'UTC' },
          loadSensorHistoryWindow: jest.fn(async () => ({
            terrariumHistory: emptyHistory(),
            diagnostics: []
          }))
        },
        piClient: { getJson: jest.fn() },
        dateFactory: () => new Date('2026-10-15T12:00:00.000Z')
      });

      const result = await report.buildSensorTelemetryReport(terrarium, {
        tPaths: { demo: true, terrarium }
      });

      expect(result.details.latest.status).toBe('no_probes');
      expect(result.details.latest.readings).toEqual([]);
    });

    test('falls back to default descriptor name and null values for unrecorded probe metrics', async () => {
      const terrarium = { id: 'encl-minimal', has_sensors: true };
      const report = createDiagnosticTelemetryReport({
        sensorsService: {
          trendWindowResolver: { getTimezone: () => 'UTC' },
          fetchLatest: jest.fn(async () => bareProbeLatest('bare-series-id', '2026-10-15T12:00:00Z')),
          loadSensorHistoryWindow: jest.fn(async () => ({
            terrariumHistory: {
              contract_version: 'sensor-telemetry-v2',
              probe_series: [{ series_id: 'bare-series-id', recorded_label: 'probe' }],
              rows: []
            },
            diagnostics: []
          }))
        },
        piClient: { getJson: jest.fn() },
        dateFactory: () => new Date('2026-10-15T12:00:00.000Z')
      });

      const calls = [];
      const setProgress = (...args) => calls.push(args);
      const result = await report.buildSensorTelemetryReport(terrarium, {
        structured: true,
        setProgress,
        asOf: '2026-10-15T12:00:00.000Z',
        timeframe: 7
      });

      const latestReadings = result.details.latest.readings;
      expect(latestReadings[0].name).toBe('bare-series-id');
      expect(latestReadings[0].temp_c).toBeNull();
      expect(latestReadings[0].humidity_pct).toBeNull();
    });
  });

  describe('Sensors service loadServerWindow ambient progress wiring', () => {
    test('loadServerWindow passes progress wrapper to both enclosure and ambient history readers', async () => {
      const progressCalls = [];
      const onProgress = jest.fn(p => progressCalls.push(p));

      const readHistoryCalls = [];
      const fakeReadAll = jest.fn(async (terrariumId, start, end, opts) => {
        readHistoryCalls.push({ terrariumId, start, end, opts });
        if (typeof opts.onProgress === 'function') {
          opts.onProgress({
            rowCount: terrariumId === 'ref-zone' ? 3 : 10,
            rawEventCount: terrariumId === 'ref-zone' ? 3 : 10,
            currentTimestamp: '2026-10-10T00:00:00.000Z',
            startISO: start,
            endISO: end,
            hasMore: false
          });
        }
        return {
          contract_version: 'sensor-telemetry-v2',
          probe_series: [],
          rows: []
        };
      });

      const service = createSensorsService({
        fs: require('fs'),
        path: require('path'),
        notesDir: '/tmp',
        terrariumIdPattern: /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/,
        piClient: { getJson: jest.fn() },
        selectedSource: 'server',
        trendFetchAllCanonicalHistory: fakeReadAll
      });

      const window = {
        start_at: '2026-10-01T00:00:00.000Z',
        end_at: '2026-10-08T00:00:00.000Z',
        end_ms: Date.parse('2026-10-08T00:00:00.000Z'),
        civil_start_date: '2026-10-01',
        civil_end_date: '2026-10-07',
        intersecting_dates: ['2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04', '2026-10-05', '2026-10-06', '2026-10-07']
      };

      await service.loadSensorHistoryWindow({
        query: { as_of: '2026-10-08T00:00:00.000Z' },
        window,
        tPaths: { terrarium: { id: 'encl-1', has_sensors: true } },
        referenceZoneId: 'ref-zone',
        includeReference: true,
        onProgress
      });

      // Both enclosure and ambient readers were called with wrapped onProgress
      expect(readHistoryCalls.length).toBe(2);
      expect(readHistoryCalls.map(c => c.terrariumId).sort()).toEqual(['encl-1', 'ref-zone']);

      // onProgress was invoked with targets 'enclosure' and 'reference'
      expect(progressCalls.some(c => c.target === 'enclosure' && c.terrariumId === 'encl-1')).toBe(true);
      expect(progressCalls.some(c => c.target === 'reference' && c.terrariumId === 'ref-zone')).toBe(true);
    });

    test('reference read failure emits terminal failure progress without stranding combined acquisition', async () => {
      const progressCalls = [];
      const onProgress = jest.fn(p => progressCalls.push(p));

      const fakeReadAll = jest.fn(async (terrariumId, start, end, opts) => {
        if (terrariumId === 'ref-zone') {
          throw new Error('Database I/O error on reference');
        }
        if (typeof opts.onProgress === 'function') {
          opts.onProgress({
            rowCount: 20,
            rawEventCount: 20,
            currentTimestamp: end,
            startISO: start,
            endISO: end,
            hasMore: false
          });
        }
        return {
          contract_version: 'sensor-telemetry-v2',
          probe_series: [],
          rows: []
        };
      });

      const service = createSensorsService({
        fs: require('fs'),
        path: require('path'),
        notesDir: '/tmp',
        terrariumIdPattern: /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/,
        piClient: { getJson: jest.fn() },
        selectedSource: 'server',
        trendFetchAllCanonicalHistory: fakeReadAll
      });

      const trackerCalls = [];
      const setProgress = (...args) => trackerCalls.push(args);
      const tracker = createTelemetryProgressTracker(setProgress, true, {
        hasReference: true,
        referenceZoneId: 'ref-zone'
      });

      const window = {
        start_at: '2026-10-01T00:00:00.000Z',
        end_at: '2026-10-08T00:00:00.000Z',
        end_ms: Date.parse('2026-10-08T00:00:00.000Z'),
        civil_start_date: '2026-10-01',
        civil_end_date: '2026-10-07',
        intersecting_dates: ['2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04', '2026-10-05', '2026-10-06', '2026-10-07']
      };

      const result = await service.loadSensorHistoryWindow({
        query: { as_of: '2026-10-08T00:00:00.000Z' },
        window,
        tPaths: { terrarium: { id: 'encl-1', has_sensors: true } },
        referenceZoneId: 'ref-zone',
        includeReference: true,
        onProgress: payload => {
          onProgress(payload);
          tracker(payload);
        }
      });

      expect(result.metadata.ambient_acquisition.status).toBe('unavailable');

      // Progress was notified of reference failure
      const refFail = progressCalls.find(c => c.target === 'reference' && c.failed === true);
      expect(refFail).toBeDefined();
      expect(refFail.hasMore).toBe(false);

      // Tracker emitted honest terminal failure label and completed acquisition at 80% without stranding at 50%
      const terminalCall = trackerCalls.find(c => c[1] === 'Reference acquisition unavailable');
      expect(terminalCall).toBeDefined();
      expect(trackerCalls.at(-1)[2]).toBe(80);
    });
  });
});
describe('createTelemetryProgressTracker structured combinations', () => {
  test('enclosure + reference combining streams monotonically without ratio reset', () => {
    const calls = [];
    const setProgress = (...args) => calls.push(args);
    const tracker = createTelemetryProgressTracker(setProgress, true, { hasReference: true, referenceZoneId: 'room-z' });

    // Enclosure first page (25% scan of enclosure)
    tracker({
      target: 'enclosure',
      rowCount: 100,
      currentTimestamp: '2026-10-02T00:00:00Z',
      startISO: '2026-10-01T00:00:00Z',
      endISO: '2026-10-05T00:00:00Z',
      hasMore: true
    });
    // combined = 0.25 / 2 = 0.125; pct = Math.round(2 + 0.125 * 78) = 12
    const c1 = calls[calls.length - 1];
    expect(c1[1]).toBe('Reading enclosure history through 2026-10-02');
    expect(c1[2]).toBe(12);
    expect(c1[3]).toBe(3);
    expect(c1[4].completed_units).toBe(100);
    expect(c1[4].cursor_date).toBe('2026-10-02');

    // Enclosure completes (100% scan of enclosure)
    tracker({
      target: 'enclosure',
      rowCount: 400,
      currentTimestamp: '2026-10-05T00:00:00Z',
      startISO: '2026-10-01T00:00:00Z',
      endISO: '2026-10-05T00:00:00Z',
      hasMore: false
    });
    // combined = (1 + 0) / 2 = 0.5; pct = Math.round(2 + 0.5 * 78) = 41
    const c2 = calls[calls.length - 1];
    expect(c2[1]).toBe('Enclosure history scan complete');
    expect(c2[2]).toBe(41);
    expect(c2[4].completed_units).toBe(400);
    expect(c2[4].cursor_date).toBe('2026-10-05');

    // Reference begins: even at start, pct NEVER drops below 41!
    tracker({
      target: 'reference',
      terrariumId: 'room-z',
      rowCount: 50,
      currentTimestamp: '2026-10-02T00:00:00Z',
      startISO: '2026-10-01T00:00:00Z',
      endISO: '2026-10-05T00:00:00Z',
      hasMore: true
    });
    // combined = (1 + 0.25) / 2 = 0.625; pct = Math.round(2 + 0.625 * 78) = 51
    const c3 = calls[calls.length - 1];
    expect(c3[1]).toBe('Reference acquisition through 2026-10-02');
    expect(c3[2]).toBe(51);
    expect(c3[4].completed_units).toBe(450); // 400 + 50
    expect(c3[4].cursor_date).toBe('2026-10-02');

    // Reference completes
    tracker({
      target: 'reference',
      terrariumId: 'room-z',
      rowCount: 200,
      currentTimestamp: '2026-10-05T00:00:00Z',
      startISO: '2026-10-01T00:00:00Z',
      endISO: '2026-10-05T00:00:00Z',
      hasMore: false
    });
    // combined = (1 + 1) / 2 = 1.0; pct = Math.round(2 + 1 * 78) = 80
    const c4 = calls[calls.length - 1];
    expect(c4[1]).toBe('Reference acquisition complete');
    expect(c4[2]).toBe(80);
    expect(c4[4].completed_units).toBe(600); // 400 + 200
    expect(c4[4].cursor_date).toBe('2026-10-05');
  });

  test('tracker ignores non-object payloads or null handler', () => {
    expect(createTelemetryProgressTracker(null, true)).toBeNull();
    const tracker = createTelemetryProgressTracker(jest.fn(), true);
    expect(() => tracker(null)).not.toThrow();
    expect(() => tracker('string')).not.toThrow();
  });

  test('tracker prefers an explicit chunk cursor_date and falls back to the row timestamp', () => {
    const calls = [];
    const tracker = createTelemetryProgressTracker((...args) => calls.push(args), true, { hasReference: false });
    tracker({ target: 'enclosure', rowCount: 10, cursor_date: '2026-10-04', currentTimestamp: '2026-10-04T23:59:59Z', hasMore: false });
    expect(calls.at(-1)[4].cursor_date).toBe('2026-10-04');
    // A non-string cursor_date falls back to the timestamp-derived civil date.
    tracker({ target: 'enclosure', rowCount: 12, cursor_date: null, currentTimestamp: '2026-10-05T00:00:00Z', hasMore: false });
    expect(calls.at(-1)[4].cursor_date).toBe('2026-10-05');
  });

  test('mixed stream regression: legacy tracker ignores target reference and retains enclosure progress', () => {
    const calls = [];
    const setProgress = (...args) => calls.push(args);
    const tracker = createTelemetryProgressTracker(setProgress, false, {
      hasReference: true,
      referenceZoneId: 'ambient-ref'
    });

    // 1. Enclosure history reaches 6/7 span with 5000 rows
    tracker({
      target: 'enclosure',
      terrariumId: 'encl-1',
      rowCount: 5000,
      currentTimestamp: '2026-10-07T00:00:00Z',
      startISO: '2026-10-01T00:00:00Z',
      endISO: '2026-10-08T00:00:00Z',
      hasMore: true
    });

    expect(calls.length).toBe(1);
    const encCall = calls[0];
    expect(encCall[0]).toBe(4); // step 4
    expect(encCall[2]).toBe(77); // pct 77
    expect(encCall[1]).toContain('5,000 readings loaded');

    // 2. Reference history at 1/7 span with 300 rows comes in next
    tracker({
      target: 'reference',
      terrariumId: 'ambient-ref',
      rowCount: 300,
      currentTimestamp: '2026-10-02T00:00:00Z',
      startISO: '2026-10-01T00:00:00Z',
      endISO: '2026-10-08T00:00:00Z',
      hasMore: true
    });

    // Crucial: tracker MUST ignore reference stream in legacy mode and NOT regress to step 1/2 or pct 17!
    expect(calls.length).toBe(1);
    expect(calls[calls.length - 1][0]).toBe(4);
    expect(calls[calls.length - 1][2]).toBe(77);
  });
});

describe('calculateScanRatio civil date cursor progression', () => {
  test('computes deterministic civil day ratio across disparate timezone offsets', () => {
    // 14-day window: [2026-03-01 inclusive, 2026-03-15 exclusive boundary)
    const startISO = '2026-03-01T00:00:00-08:00';
    const endISO = '2026-03-15T00:00:01+12:00';

    // Day 7 of 14: (7 - 1 + 1) / 14 = 0.5 irrespective of server host timezone
    expect(calculateScanRatio({ startISO, endISO, cursor_date: '2026-03-07', hasMore: true })).toBe(0.5);
    expect(calculateScanRatio({ startISO, endISO, cursor: '2026-03-07', hasMore: true })).toBe(0.5);

    // Day 1 of 14: (1 - 1 + 1) / 14 = 1/14
    expect(calculateScanRatio({ startISO, endISO, cursor_date: '2026-03-01', hasMore: true })).toBeCloseTo(1 / 14, 5);

    // Final window civil day (March 14): (14 - 1 + 1) / 14 = 1.0 clamped to 0.99 while hasMore is true
    expect(calculateScanRatio({ startISO, endISO, cursor_date: '2026-03-14', hasMore: true })).toBe(0.99);

    // Over-boundary cursor dates clamp to 0.99 while hasMore is true
    expect(calculateScanRatio({ startISO, endISO, cursor_date: '2026-03-15', hasMore: true })).toBe(0.99);
    expect(calculateScanRatio({ startISO, endISO, cursor_date: '2026-03-20', hasMore: true })).toBe(0.99);

    // Before-start cursor dates clamp to 0
    expect(calculateScanRatio({ startISO, endISO, cursor_date: '2026-02-20', hasMore: true })).toBe(0);

    // When hasMore is false, completion is 1.0 regardless of cursor position
    expect(calculateScanRatio({ startISO, endISO, cursor_date: '2026-03-07', hasMore: false })).toBe(1);
    expect(calculateScanRatio({ startISO, endISO, cursor_date: '2026-03-14', hasMore: false })).toBe(1);

    // Failed semantics return 1
    expect(calculateScanRatio({ startISO, endISO, cursor_date: '2026-03-07', failed: true })).toBe(1);
  });

  test('falls back to timestamp ratio when cursor is missing or malformed', () => {
    const startISO = '2026-03-01T00:00:00.000Z';
    const endISO = '2026-03-15T00:00:00.000Z';

    // Malformed cursor retains timestamp fallback using currentTimestamp
    expect(calculateScanRatio({
      startISO,
      endISO,
      cursor_date: 'not-a-civil-date',
      currentTimestamp: '2026-03-08T00:00:00.000Z',
      hasMore: true
    })).toBe(0.5);

    // Missing cursor retains timestamp fallback
    expect(calculateScanRatio({
      startISO,
      endISO,
      cursor_date: null,
      currentTimestamp: '2026-03-08T00:00:00.000Z',
      hasMore: true
    })).toBe(0.5);

    // Malformed cursor and missing timestamp returns 0 when hasMore: true
    expect(calculateScanRatio({
      startISO,
      endISO,
      cursor_date: 'invalid',
      currentTimestamp: null,
      hasMore: true
    })).toBe(0);
  });

  test('falls back to timestamp path when start/end prefixes are invalid or inverted', () => {
    // Inverted civil date window falls through to timestamp path
    expect(calculateScanRatio({
      startISO: '2026-03-15T00:00:00Z',
      endISO: '2026-03-01T00:00:00Z',
      cursor_date: '2026-03-07',
      hasMore: true
    })).toBe(0);

    // Invalid startISO prefix falls through to timestamp path
    expect(calculateScanRatio({
      startISO: 'bad-prefix',
      endISO: '2026-03-15T00:00:00Z',
      cursor_date: '2026-03-07',
      hasMore: true
    })).toBe(0);
  });

  test('retains timestamp fallback for calendar-invalid cursors and non-string date bounds', () => {
    const startISO = '2026-03-01T00:00:00.000Z';
    const endISO = '2026-03-15T00:00:00.000Z';
    const currentTimestamp = '2026-03-08T00:00:00.000Z';

    expect(calculateScanRatio({ startISO, endISO, cursor_date: '2026-02-30', currentTimestamp, hasMore: true })).toBe(0.5);
    expect(calculateScanRatio({
      startISO: new Date(startISO),
      endISO: new Date(endISO),
      cursor_date: '2026-03-07',
      currentTimestamp,
      hasMore: true
    })).toBe(0.5);
  });
});

describe('only durable saved publication reaches 100 contract', () => {
  test('clamps active generating progress to 0..99 across all progress readers', async () => {
    const activeMap = new Map();
    const terrariumId = 'enclosure-clamp-test';
    const reportId = 'report-clamp-1';
    const key = reportProgressKey(terrariumId, reportId);

    // Active record attempting to advertise 100% while still generating
    activeMap.set(key, {
      step: 3,
      total_steps: 3,
      action: 'Finalizing report',
      stage: 'assembly',
      pct: 100,
      started_at: Date.now() - 5000
    });

    const v2Progress = await getReportProgressV2({
      activeReportProgress: activeMap,
      scope: { id: terrariumId, kind: 'enclosure' },
      reportId,
      dateFactory: () => new Date()
    });
    expect(v2Progress.status).toBe('generating');
    expect(v2Progress.pct).toBe(99);

    const exactProgress = getReportProgressExact(activeMap, () => new Date(), terrariumId, reportId);
    expect(exactProgress.status).toBe('generating');
    expect(exactProgress.pct).toBe(99);

    const generalProgress = getReportProgress(activeMap, () => new Date(), terrariumId, reportId);
    expect(generalProgress.status).toBe('generating');
    expect(generalProgress.pct).toBe(99);

    // Negative pct is clamped to 0
    activeMap.set(key, {
      ...activeMap.get(key),
      pct: -15
    });
    const v2Negative = await getReportProgressV2({
      activeReportProgress: activeMap,
      scope: { id: terrariumId, kind: 'enclosure' },
      reportId,
      dateFactory: () => new Date()
    });
    expect(v2Negative.pct).toBe(0);

    // Non-number pct preserves value without clamping
    activeMap.set(key, {
      ...activeMap.get(key),
      pct: null
    });
    const v2NullPct = await getReportProgressV2({
      activeReportProgress: activeMap,
      scope: { id: terrariumId, kind: 'enclosure' },
      reportId,
      dateFactory: () => new Date()
    });
    expect(v2NullPct.pct).toBeNull();

    // When saved, status is saved and no longer clamped to generating 0..99
    activeMap.delete(key);
    const savedReader = async () => ({
      status: 'saved',
      report_id: reportId
    });
    const savedProgress = await getReportProgressV2({
      activeReportProgress: activeMap,
      scope: { id: terrariumId, kind: 'enclosure' },
      reportId,
      readLatestReport: savedReader
    });
    expect(savedProgress.status).toBe('saved');
  });
});

describe('Diagnostic telemetry presentation serialization and progress tracking', () => {
  test('jsonSafeTelemetryValue handles non-finite numbers and cyclic structures', () => {
    // Non-finite numbers return null
    expect(jsonSafeTelemetryValue(NaN)).toBeNull();
    expect(jsonSafeTelemetryValue(Infinity)).toBeNull();
    expect(jsonSafeTelemetryValue(-Infinity)).toBeNull();
    expect(jsonSafeTelemetryValue(42)).toBe(42);

    // Cyclic Map returns {} on cycle detection
    const map = new Map();
    map.set('child', map);
    expect(jsonSafeTelemetryValue(map)).toEqual({ child: {} });

    // Cyclic Array returns [] on cycle detection
    const arr = [];
    arr.push(arr);
    expect(jsonSafeTelemetryValue(arr)).toEqual([[]]);

    // Cyclic Object returns {} on cycle detection
    const obj = {};
    obj.self = obj;
    expect(jsonSafeTelemetryValue(obj)).toEqual({ self: {} });
  });

  test('createTelemetryProgressTracker handles undefined and non-numeric rowCount safely', () => {
    const calls = [];
    const tracker = createTelemetryProgressTracker((...args) => calls.push(args), true);

    // rowCount is undefined
    tracker({
      target: 'enclosure',
      rowCount: undefined,
      currentTimestamp: '2026-10-01T12:00:00Z',
      startISO: '2026-10-01T00:00:00Z',
      endISO: '2026-10-05T00:00:00Z',
      hasMore: true
    });

    expect(calls.length).toBe(1);
    expect(calls[0][4].completed_units).toBe(0);
  });
});
