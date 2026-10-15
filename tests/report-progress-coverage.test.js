'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

const {
  createDiagnosticTelemetryReport
} = require('../lib/diagnostic-telemetry');
const {
  jsonSafeTelemetryValue,
  createTelemetryProgressTracker
} = require('../lib/diagnostic-telemetry-presentation');
const {
  analyzeSensorTelemetryEvidence,
  analyzeSensorTelemetryEvidenceAsync
} = require('../lib/sensor-report-telemetry');
const {
  createSensorsService
} = require('../lib/services/sensors');

describe('Full 100% Owned Source Coverage Verification', () => {
  let root;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'report-progress-coverage-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  describe('diagnostic-telemetry-presentation branches 20, 22, 36, 43, 264', () => {
    test('jsonSafeTelemetryValue handles non-finite numbers and cyclic structures', () => {
      // Branch 20: non-finite numbers return null
      expect(jsonSafeTelemetryValue(NaN)).toBeNull();
      expect(jsonSafeTelemetryValue(Infinity)).toBeNull();
      expect(jsonSafeTelemetryValue(-Infinity)).toBeNull();
      expect(jsonSafeTelemetryValue(42)).toBe(42);

      // Branch 22: cyclic Map returns {} on cycle detection
      const map = new Map();
      map.set('child', map);
      expect(jsonSafeTelemetryValue(map)).toEqual({ child: {} });

      // Branch 36: cyclic Array returns [] on cycle detection
      const arr = [];
      arr.push(arr);
      expect(jsonSafeTelemetryValue(arr)).toEqual([[]]);

      // Branch 43: cyclic Object returns {} on cycle detection
      const obj = {};
      obj.self = obj;
      expect(jsonSafeTelemetryValue(obj)).toEqual({ self: {} });
    });

    test('createTelemetryProgressTracker handles undefined/non-numeric rowCount (branch 264)', () => {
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

  describe('diagnostic-telemetry line 540/549 and demo branch 111', () => {
    test('analyzeAmbientEvidence returns null when ambient window evaluation encounters error (line 549)', async () => {
      const terrarium = { id: 'encl-1', has_sensors: true };
      const refTerrarium = { id: 'ref-1', role: 'reference', has_sensors: true };

      const throwingAmbientHistory = {
        contract_version: 'sensor-telemetry-v2',
        rows: [{ timestamp: '2026-10-10T12:00:00.000Z', readings: { 'ambient-p': { temp_c: 20 } } }],
        get probe_series() {
          throw new Error('synthetic ambient descriptor failure');
        }
      };

      const sensorsService = {
        trendWindowResolver: { getTimezone: () => 'UTC' },
        fetchLatest: jest.fn(async () => null),
        loadSensorHistoryWindow: jest.fn(async () => ({
          terrariumHistory: { contract_version: 'sensor-telemetry-v2', probe_series: [], rows: [] },
          ambientHistory: throwingAmbientHistory,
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

    test('latestEvidence returns null and no error when tPaths.demo is true (line 111)', async () => {
      const terrarium = { id: 'demo-encl', has_sensors: true };
      const report = createDiagnosticTelemetryReport({
        sensorsService: {
          trendWindowResolver: { getTimezone: () => 'UTC' },
          loadSensorHistoryWindow: jest.fn(async () => ({
            terrariumHistory: { contract_version: 'sensor-telemetry-v2', probe_series: [], rows: [] },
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

    test('diagnostic-telemetry fallback descriptor name and unrecorded reading metrics (lines 392, 396-397, 472-474)', async () => {
      const terrarium = { id: 'encl-minimal', has_sensors: true };
      const report = createDiagnosticTelemetryReport({
        sensorsService: {
          trendWindowResolver: { getTimezone: () => 'UTC' },
          fetchLatest: jest.fn(async () => ({
            contract_version: 'sensor-telemetry-v2',
            timestamp: '2026-10-15T12:00:00Z',
            probe_series: [{ series_id: 'bare-series-id' }],
            readings: { 'bare-series-id': {} }
          })),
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

  describe('sensor-report-telemetry line 660 (default yieldEventLoop in analyzeSensorTelemetryEvidenceAsync)', () => {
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
        // options.yieldEventLoop omitted to test line 660 default
      });

      expect(result.contract_version).toBe('sensor-telemetry-evidence-v1');
      expect(result.windows.length).toBeGreaterThan(0);
    });

    test('lines 593 and 656: default options = {} in analyzeSensorTelemetryEvidence and analyzeSensorTelemetryEvidenceAsync', async () => {
      expect(() => analyzeSensorTelemetryEvidence()).toThrow();
      await expect(analyzeSensorTelemetryEvidenceAsync()).rejects.toThrow();

      // Test as_of parameter, single window object option, selected_days, and schedule variants
      const resAsOf = analyzeSensorTelemetryEvidence({
        as_of: '2026-10-15T12:00:00Z',
        history: { contract_version: 'sensor-telemetry-v2', probe_series: [], rows: [] },
        window: { id: 'single_w', mode: 'rolling_24h', available: false },
        selected_days: 14,
        schedule: [{ start_time: '08:00', end_time: '20:00' }]
      });
      expect(resAsOf.windows.length).toBe(1);

      // Test options.windows = [] and schedules / baseline schedule variants
      const resEmptyWindows = analyzeSensorTelemetryEvidence({
        asOf: '2026-10-15T12:00:00Z',
        terrariumHistory: { contract_version: 'sensor-telemetry-v2', probe_series: [], rows: [] },
        windows: [],
        schedules: { main_lights: [{ start_time: '08:00', end_time: '20:00' }] }
      });
      expect(resEmptyWindows.windows.length).toBeGreaterThan(0);

      const resBaselineSchedule = analyzeSensorTelemetryEvidence({
        asOf: '2026-10-15T12:00:00Z',
        terrariumHistory: { contract_version: 'sensor-telemetry-v2', probe_series: [], rows: [] },
        windows: [],
        baseline: { schedules: { main_lights: [{ start_time: '08:00', end_time: '20:00' }] } }
      });
      expect(resBaselineSchedule.windows.length).toBeGreaterThan(0);

      // Test analyzeSensorTelemetryEvidenceAsync with empty windows array
      const resAsyncEmpty = await analyzeSensorTelemetryEvidenceAsync({
        asOf: '2026-10-15T12:00:00Z',
        terrariumHistory: { contract_version: 'sensor-telemetry-v2', probe_series: [], rows: [] },
        windows: [],
        onProgress: jest.fn()
      });
      expect(resAsyncEmpty.windows.length).toBeGreaterThan(0);
    });
  });

  describe('services/sensors.js lines 109-111, 329-333, 350, 356-357', () => {
    function makeSensorsService(overrides = {}) {
      return createSensorsService({
        fs,
        path,
        notesDir: path.join(root, 'notes'),
        terrariumIdPattern: /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/,
        piClient: { getJson: jest.fn(async () => ({})) },
        clock: () => 1000,
        ...overrides
      });
    }

    test('lines 109-111: canonical row lineage conflict on differing calibration_revision_id or producer_id', async () => {
      // Two rows for same timestamp and series, but second row has differing calibration_revision_id
      const canonicalPageReader = jest.fn(async () => ({
        rows: [
          {
            rowid: 1,
            event_type: 'reading',
            observed_at_utc: '2026-10-10T12:00:00.000Z',
            terrarium_id: 't1',
            label: 'temp',
            raw_value: 24.0,
            raw_unit: 'C',
            producer_id: 'sensor-node-1',
            calibration_revision_id: 'calib-rev-A'
          },
          {
            rowid: 2,
            event_type: 'reading',
            observed_at_utc: '2026-10-10T12:00:00.000Z',
            terrarium_id: 't1',
            label: 'temp',
            raw_value: 24.0,
            raw_unit: 'C',
            producer_id: 'sensor-node-1',
            calibration_revision_id: 'calib-rev-B' // conflicting revision!
          }
        ],
        nextCursor: null
      }));

      const resolver = {
        resolveDescriptor: ({ producerId, recordedLabel, label }) => ({
          series_id: 'series-temp',
          name: 'Temp Probe',
          recorded_label: recordedLabel || label
        })
      };

      const service = makeSensorsService({
        selectedSource: 'server',
        logicalSeriesResolver: resolver,
        canonicalPageReader
      });

      const result = await service.fetchCanonicalHistory('t1', '2026-10-01T00:00:00.000Z', '2026-10-15T00:00:00.000Z', {
        format: 'v2'
      });

      expect(result.rows.length).toBe(1);
      const lineage = result.rows[0].readings['series-temp']._lineage.temp_c;
      expect(lineage.conflict).toBe(true);
      expect(lineage.available).toBe(false);
    });

    test('lines 329-333: fetchLatest in-flight deduplication and cache hit within TTL', async () => {
      let resolvePi;
      const piPromise = new Promise(resolve => {
        resolvePi = resolve;
      });

      const piClient = {
        getJson: jest.fn(async () => piPromise)
      };

      let time = 1000;
      const service = makeSensorsService({
        piClient,
        clock: () => time,
        latestCacheTtlMs: 30000
      });

      // 1. First call starts in-flight fetch
      const call1 = service.fetchLatest('t1');

      // 2. Second call while in-flight -> line 330: returns cached.inFlight
      const call2 = service.fetchLatest('t1');

      expect(piClient.getJson).toHaveBeenCalledTimes(1);

      // Resolve in-flight fetch
      resolvePi({ timestamp: '2026-10-15T12:00:00Z', probes: { temp: { temp_c: 25 } } });
      const [res1, res2] = await Promise.all([call1, call2]);
      expect(res1).toEqual(res2);

      // 3. Third call within TTL -> line 333: returns cached.value
      time = 5000; // < 1000 + 30000
      const call3 = await service.fetchLatest('t1');
      expect(call3).toEqual(res1);
      expect(piClient.getJson).toHaveBeenCalledTimes(1);
    });

    test('line 350: fetchLatest with latestCacheTtlMs = 0 deletes cache immediately', async () => {
      const piClient = {
        getJson: jest.fn(async () => ({ timestamp: '2026-10-15T12:00:00Z' }))
      };

      const service = makeSensorsService({
        piClient,
        latestCacheTtlMs: 0
      });

      await service.fetchLatest('t1');
      // Second call must make new fetch because cache was deleted
      await service.fetchLatest('t1');
      expect(piClient.getJson).toHaveBeenCalledTimes(2);
    });

    test('lines 356-357: fetchLatest rejection deletes cache and rethrows', async () => {
      const piClient = {
        getJson: jest.fn(async () => {
          throw new Error('Network timeout');
        })
      };

      const service = makeSensorsService({ piClient });

      await expect(service.fetchLatest('t1')).rejects.toThrow('Network timeout');

      // Should be allowed to retry (cache was deleted)
      await expect(service.fetchLatest('t1')).rejects.toThrow('Network timeout');
      expect(piClient.getJson).toHaveBeenCalledTimes(2);
    });

    test('line 76: row lacking producer_id in V2 throws SENSOR_LOGICAL_SERIES_UNRESOLVED', async () => {
      const canonicalPageReader = jest.fn(async () => ({
        rows: [
          {
            rowid: 1,
            event_type: 'reading',
            observed_at_utc: '2026-10-10T12:00:00.000Z',
            terrarium_id: 't1',
            label: 'temp',
            raw_value: 24.0,
            raw_unit: 'C',
            producer_id: ''
          }
        ],
        nextCursor: null
      }));

      const service = makeSensorsService({
        selectedSource: 'server',
        canonicalPageReader
      });

      await expect(
        service.fetchCanonicalHistory('t1', '2026-10-01T00:00:00Z', '2026-10-15T00:00:00Z', { format: 'v2' })
      ).rejects.toMatchObject({ code: 'SENSOR_LOGICAL_SERIES_UNRESOLVED' });
    });

    test('line 87: contradictory duplicate metric in same group throws SENSOR_HISTORY_DUPLICATE', async () => {
      const canonicalPageReader = jest.fn(async () => ({
        rows: [
          {
            rowid: 1,
            event_type: 'reading',
            observed_at_utc: '2026-10-10T12:00:00.000Z',
            terrarium_id: 't1',
            label: 'temp',
            raw_value: 24.0,
            raw_unit: 'C',
            producer_id: 'sensor-node-1'
          },
          {
            rowid: 2,
            event_type: 'reading',
            observed_at_utc: '2026-10-10T12:00:00.000Z',
            terrarium_id: 't1',
            label: 'temp',
            raw_value: 26.0, // different value for same series and metric!
            raw_unit: 'C',
            producer_id: 'sensor-node-1'
          }
        ],
        nextCursor: null
      }));

      const resolver = {
        resolveDescriptor: ({ recordedLabel, label }) => ({
          series_id: 'series-temp',
          name: 'Temp Probe',
          recorded_label: recordedLabel || label
        })
      };

      const service = makeSensorsService({
        selectedSource: 'server',
        logicalSeriesResolver: resolver,
        canonicalPageReader
      });

      await expect(
        service.fetchCanonicalHistory('t1', '2026-10-01T00:00:00Z', '2026-10-15T00:00:00Z', { format: 'v2' })
      ).rejects.toMatchObject({ code: 'SENSOR_HISTORY_DUPLICATE' });
    });

    test('line 109: differing producer_id on existingEntry marks lineage conflict', async () => {
      const canonicalPageReader = jest.fn(async () => ({
        rows: [
          {
            rowid: 1,
            event_type: 'reading',
            observed_at_utc: '2026-10-10T12:00:00.000Z',
            terrarium_id: 't1',
            label: 'temp',
            raw_value: 24.0,
            raw_unit: 'C',
            producer_id: 'sensor-node-A',
            calibration_revision_id: 'cal-1'
          },
          {
            rowid: 2,
            event_type: 'reading',
            observed_at_utc: '2026-10-10T12:00:00.000Z',
            terrarium_id: 't1',
            label: 'temp',
            raw_value: 24.0,
            raw_unit: 'C',
            producer_id: 'sensor-node-B', // differing producer ID!
            calibration_revision_id: 'cal-1'
          }
        ],
        nextCursor: null
      }));

      const resolver = {
        resolveDescriptor: ({ recordedLabel, label }) => ({
          series_id: 'series-temp',
          name: 'Temp Probe',
          recorded_label: recordedLabel || label
        })
      };

      const service = makeSensorsService({
        selectedSource: 'server',
        logicalSeriesResolver: resolver,
        canonicalPageReader
      });

      const result = await service.fetchCanonicalHistory('t1', '2026-10-01T00:00:00Z', '2026-10-15T00:00:00Z', {
        format: 'v2'
      });

      expect(result.rows[0].readings['series-temp']._lineage.temp_c.conflict).toBe(true);
      expect(result.rows[0].readings['series-temp']._lineage.temp_c.available).toBe(false);
    });

    test('lines 137-138: legacy and v2 formats reset probes/readings when heater_active is true', async () => {
      const canonicalPageReader = jest.fn(async () => ({
        rows: [
          {
            rowid: 1,
            event_type: 'heater_marker',
            observed_at_utc: '2026-10-10T12:00:00.000Z',
            terrarium_id: 't1',
            heater_state: 'on'
          },
          {
            rowid: 2,
            event_type: 'reading',
            observed_at_utc: '2026-10-10T12:00:00.000Z',
            terrarium_id: 't1',
            label: 'temp',
            raw_value: 24.0,
            raw_unit: 'C',
            producer_id: 'sensor-node-1'
          }
        ],
        nextCursor: null
      }));

      const resolver = {
        resolveDescriptor: ({ recordedLabel, label }) => ({
          series_id: 'series-temp',
          name: 'Temp Probe',
          recorded_label: recordedLabel || label
        })
      };

      const service = makeSensorsService({
        selectedSource: 'server',
        logicalSeriesResolver: resolver,
        canonicalPageReader
      });

      const result = await service.fetchCanonicalHistory('t1', '2026-10-01T00:00:00Z', '2026-10-15T00:00:00Z', {
        format: 'legacy'
      });

      expect(result.rows[0].heater_active).toBe(true);
      expect(result.rows[0].probes).toEqual({});

      const resultV2 = await service.fetchCanonicalHistory('t1', '2026-10-01T00:00:00Z', '2026-10-15T00:00:00Z', {
        format: 'v2'
      });
      expect(resultV2.rows[0].heater_active).toBe(true);
      expect(resultV2.rows[0].readings).toEqual({});
    });

    test('line 109: identical producer and calibration revision does not mark conflict', async () => {
      const canonicalPageReader = jest.fn(async () => ({
        rows: [
          {
            rowid: 1,
            event_type: 'reading',
            observed_at_utc: '2026-10-10T12:00:00.000Z',
            terrarium_id: 't1',
            label: 'temp',
            raw_value: 24.0,
            raw_unit: 'C',
            producer_id: 'sensor-node-A',
            calibration_revision_id: 'cal-1'
          },
          {
            rowid: 2,
            event_type: 'reading',
            observed_at_utc: '2026-10-10T12:00:00.000Z',
            terrarium_id: 't1',
            label: 'temp',
            raw_value: 24.0,
            raw_unit: 'C',
            producer_id: 'sensor-node-A', // same producer!
            calibration_revision_id: 'cal-1' // same calibration revision!
          }
        ],
        nextCursor: null
      }));

      const resolver = {
        resolveDescriptor: ({ recordedLabel, label }) => ({
          series_id: 'series-temp',
          name: 'Temp Probe',
          recorded_label: recordedLabel || label
        })
      };

      const service = makeSensorsService({
        selectedSource: 'server',
        logicalSeriesResolver: resolver,
        canonicalPageReader
      });

      const result = await service.fetchCanonicalHistory('t1', '2026-10-01T00:00:00Z', '2026-10-15T00:00:00Z', {
        format: 'v2'
      });

      expect(result.rows[0].readings['series-temp']._lineage.temp_c.conflict).toBe(false);
      expect(result.rows[0].readings['series-temp']._lineage.temp_c.available).toBe(true);
    });
  });
});
