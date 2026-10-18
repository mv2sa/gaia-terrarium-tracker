'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const express = require('express');
const request = require('supertest');

const { createDiagnosticService } = require('../lib/services/diagnostic');
const { createDiagnosticRouter } = require('../routes/diagnostic');
const { createReportLatestStore } = require('../lib/report-latest-store');
const {
  computePointStats,
  minOf,
  maxOf,
  quantile,
  median
} = require('../lib/sensor-report-daily-evidence');
const {
  availableMetricDuration
} = require('../lib/sensor-report-series');

const { createService, makePaths: makeFixturePaths } = require('./helpers/report-service-fixture');

describe('Reports Reliability Generation & Envelopes Suite', () => {
  jest.setTimeout(60000);
  let root;
  const REPORT_INSTANT = '2026-10-17T12:00:00.000Z';

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'rep-rel-gen-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function makeEnclosurePaths(terrariumId = 'encl-1') {
    const encDir = path.join(root, terrariumId);
    fs.mkdirSync(encDir, { recursive: true });
    const baselineJsonFile = path.join(encDir, 'enclosure_baseline.json');
    fs.writeFileSync(baselineJsonFile, JSON.stringify({
      resident: { id: 'test-resident', name: 'Test Resident' },
      residents: [{ id: 'test-resident', name: 'Test Resident' }],
      schedules: { main_lights: [{ start_time: '08:00', end_time: '20:00' }] }
    }));
    return {
      notesDir: encDir,
      observationsDir: path.join(encDir, 'observations'),
      baselineJsonFile,
      terrarium: { id: terrariumId, name: 'Reliability Habitat', has_sensors: true }
    };
  }

  function makeSingleMetricEnvelope({ metric = 'temp_c', count = 30, startIso = '2026-08-01T00:00:00.000Z' } = {}) {
    const startMs = Date.parse(startIso);
    const rows = [];
    for (let i = 0; i < count; i++) {
      const ts = new Date(startMs + i * 3600000).toISOString();
      const readings = {};
      readings['probe-single'] = metric === 'temp_c'
        ? { temp_c: 24.0 + (i % 5) * 0.5 }
        : { humidity_pct: 60.0 + (i % 10) * 0.5 };
      rows.push({ timestamp: ts, readings });
    }
    return {
      contract_version: 'sensor-telemetry-v2',
      probe_series: [{ series_id: 'probe-single', name: 'Single Metric Probe', recorded_label: 'Single' }],
      rows
    };
  }

  function createTestService(tPaths, { envelope, storeOverrides = {} } = {}) {
    const store = createReportLatestStore({
      fs,
      path,
      notesDir: root,
      maxReportBytes: 2 * 1024 * 1024,
      ...storeOverrides
    });

    const sensorsService = {
      trendWindowResolver: { getTimezone: () => 'UTC' },
      fetchLatest: jest.fn(async () => ({
        contract_version: 'sensor-telemetry-v2',
        timestamp: REPORT_INSTANT,
        probe_series: envelope.probe_series,
        readings: { 'probe-single': { temp_c: 25.0, humidity_pct: 65.0 } }
      })),
      loadSensorHistoryWindow: jest.fn(async () => ({
        terrariumHistory: envelope,
        diagnostics: []
      }))
    };

    const { service } = createService(root, {
      sensorsService,
      reportLatestStore: store,
      dateFactory: () => new Date(REPORT_INSTANT),
      resolveRegisteredReportScope: id => ({ id, kind: 'enclosure' })
    });

    return { service, store, sensorsService };
  }

  describe('1. Finite historical timestamp null dereference with absent metric (30d vs 90d parent repro)', () => {
    test('temperature-only historical probe Aug 1-2 succeeds on both 30d and 90d without null.ts_ms crash', async () => {
      const tPaths = makeEnclosurePaths('temp-only-encl');
      const tempEnvelope = makeSingleMetricEnvelope({ metric: 'temp_c', count: 30, startIso: '2026-08-01T00:00:00.000Z' });
      const { service, store } = createTestService(tPaths, { envelope: tempEnvelope });

      // 30-day report: Aug 1-2 is outside 30-day window from Oct 17 -> probe has 0 samples in window
      const report30 = await service.buildReport(tPaths, { timeframe: '30' });
      expect(report30.body).toBeDefined();
      expect(report30.body.telemetry).toBeDefined();

      // 90-day report: Aug 1-2 IS inside 90-day window -> probe has 30 samples, humidity has 0 samples (last_sample: null)
      // Must NOT throw TypeError reading null ts_ms!
      const report90 = await service.buildReport(tPaths, { timeframe: '90' });
      expect(report90.body).toBeDefined();
      expect(report90.body.telemetry).toBeDefined();

      const sel90Window = report90.body.telemetry.details.evidence.windows.find(w => w.window.mode === 'selected_period');
      expect(sel90Window).toBeDefined();
      const probeEv = sel90Window.series.find(s => s.series_id === 'probe-single');
      expect(probeEv).toBeDefined();
      expect(probeEv.metrics.temp_c.sample_stats.count).toBe(30);
      expect(probeEv.metrics.temp_c.last_sample).not.toBeNull();
      expect(probeEv.metrics.temp_c.last_sample.ts_ms).toBeGreaterThan(0);
      expect(probeEv.metrics.humidity_pct.sample_stats.count).toBe(0);
      expect(probeEv.metrics.humidity_pct.last_sample).toBeNull();

      // Generate and save latest report, then read back byte-exact evidence
      const genResult = await service.generateLatestReport(tPaths, { timeframe: '90', reportId: 'temp-90d-save' }, 'temp-only-encl');
      expect(genResult.body.status).toBe('saved');
      const readBack = await service.getLatestReport(tPaths, 'temp-only-encl');
      expect(readBack.status).toBe('saved');
      expect(readBack.report.telemetry.summary).toEqual(report90.body.telemetry.summary);
      expect(readBack.report.telemetry.details.evidence.windows[0].series[0].series_id).toBe('probe-single');
    });

    test('humidity-only historical probe Aug 1-2 succeeds on both 30d and 90d without null.ts_ms crash', async () => {
      const tPaths = makeEnclosurePaths('rh-only-encl');
      const rhEnvelope = makeSingleMetricEnvelope({ metric: 'humidity_pct', count: 30, startIso: '2026-08-01T00:00:00.000Z' });
      const { service } = createTestService(tPaths, { envelope: rhEnvelope });

      // 30-day report succeeds
      const report30 = await service.buildReport(tPaths, { timeframe: '30' });
      expect(report30.body).toBeDefined();

      // 90-day report succeeds without null.ts_ms crash
      const report90 = await service.buildReport(tPaths, { timeframe: '90' });
      expect(report90.body).toBeDefined();

      const sel90Window = report90.body.telemetry.details.evidence.windows.find(w => w.window.mode === 'selected_period');
      expect(sel90Window).toBeDefined();
      const probeEv = sel90Window.series.find(s => s.series_id === 'probe-single');
      expect(probeEv).toBeDefined();
      expect(probeEv.metrics.humidity_pct.sample_stats.count).toBe(30);
      expect(probeEv.metrics.humidity_pct.last_sample).not.toBeNull();
      expect(probeEv.metrics.temp_c.sample_stats.count).toBe(0);
      expect(probeEv.metrics.temp_c.last_sample).toBeNull();
    });

    test('recent vs stale historical coverage boundaries and archived partition decisions', async () => {
      const tPaths = makeEnclosurePaths('archive-test-encl');
      const recentStartMs = Date.parse(REPORT_INSTANT) - 2 * 86400000;
      const staleStartMs = Date.parse('2026-08-01T00:00:00.000Z');

      const rows = [];
      for (let i = 0; i < 25; i++) {
        // active probe readings 2 days ago
        rows.push({
          timestamp: new Date(recentStartMs + i * 3600000).toISOString(),
          readings: { 'probe-active': { temp_c: 24.5, humidity_pct: 60.0 } }
        });
        // stale probe readings 75 days ago
        rows.push({
          timestamp: new Date(staleStartMs + i * 3600000).toISOString(),
          readings: { 'probe-stale': { temp_c: 22.0 } }
        });
      }

      const dualEnvelope = {
        contract_version: 'sensor-telemetry-v2',
        probe_series: [
          { series_id: 'probe-active', name: 'Active Probe', recorded_label: 'Active' },
          { series_id: 'probe-stale', name: 'Stale Probe', recorded_label: 'Stale' }
        ],
        rows
      };

      const { service } = createTestService(tPaths, { envelope: dualEnvelope });
      const report90 = await service.buildReport(tPaths, { timeframe: '90' });
      expect(report90.body.telemetry).toBeDefined();

      // Markdown partitions stale probe into Archived section
      expect(report90.body.markdown).toContain('Archived / Decommissioned Probes (1)');
      expect(report90.body.markdown).toContain('Active Probe');
      expect(report90.body.markdown).toContain('Stale Probe');
    });
  });

  describe('2. Argument-spread extrema and 129,600 samples robustness', () => {
    test('computePointStats processes 43,200 and 129,600 samples accurately without stack exhaustion', () => {
      const samples43k = Array(43200).fill(24.5);
      const stats43k = computePointStats(samples43k);
      expect(stats43k).toEqual({
        count: 43200,
        mean: 24.5,
        median: 24.5,
        min: 24.5,
        max: 24.5,
        iqr: 0
      });

      // 129,600 samples with varying extrema
      const samples129k = new Array(129600);
      for (let i = 0; i < 129600; i++) {
        samples129k[i] = 20.0 + (i % 100) * 0.1;
      }
      samples129k[0] = 15.2; // absolute min
      samples129k[129599] = 38.7; // absolute max

      const stats129k = computePointStats(samples129k);
      expect(stats129k.count).toBe(129600);
      expect(stats129k.min).toBe(15.2);
      expect(stats129k.max).toBe(38.7);
      expect(Number.isFinite(stats129k.mean)).toBe(true);
      expect(Number.isFinite(stats129k.median)).toBe(true);
      expect(Number.isFinite(stats129k.iqr)).toBe(true);
    });

    test('minOf, maxOf, quantile, and median handle empty and non-finite arrays safely', () => {
      expect(minOf([])).toBeNull();
      expect(maxOf([])).toBeNull();
      expect(quantile([], 0.5)).toBeNull();
      expect(median([])).toBeNull();
      expect(computePointStats([])).toEqual({
        count: 0, mean: null, median: null, min: null, max: null, iqr: null
      });

      const nonFinite = [NaN, Infinity, -Infinity, 'invalid', null, undefined];
      expect(minOf(nonFinite)).toBeNull();
      expect(maxOf(nonFinite)).toBeNull();
      expect(quantile(nonFinite, 0.5)).toBeNull();
    });

    test('genuinely large non-empty internal gap array computes exact count and maximum without stack overflow', () => {
      const cadence = { available: true, cadence_ms: 60000, reason: null };
      const gapCount = 130000;
      const samples = [];
      let t = 1000000;
      let expectedTotalGapMs = 0;
      const expectedMaxGapMs = 900000;

      for (let i = 0; i < gapCount; i++) {
        samples.push({ tsMs: t, value: 24.0 });
        const gap = i === 2500 ? expectedMaxGapMs : 600000;
        t += gap;
        expectedTotalGapMs += gap;
        samples.push({ tsMs: t, value: 24.0 });
        t += 60000; // 1-minute valid step
      }

      const window = {
        start_ms: 1000000,
        end_ms: t,
        duration_ms: t - 1000000
      };

      const durationResult = availableMetricDuration({
        samples,
        predecessor: null,
        successor: null,
        barrierTimestamps: new Set(),
        cadence,
        window,
        dayIntervals: [],
        timezone: 'UTC'
      });

      expect(durationResult.duration.available).toBe(true);
      expect(durationResult.internalGaps.length).toBe(gapCount);
      expect(durationResult.duration.internal_gaps.count).toBe(gapCount);
      expect(durationResult.duration.internal_gaps.max_ms).toBe(expectedMaxGapMs);
      expect(durationResult.duration.internal_gaps.total_ms).toBe(expectedTotalGapMs);
    });

    test('populated 129,600-sample 90-day report: generation -> validation -> durable publication -> readback', async () => {
      const tPaths = makeEnclosurePaths('pop-129k-encl');
      const instant90d = '2026-10-17T00:00:00.000Z';
      const startMs = Date.parse('2026-07-19T00:00:00.000Z');
      const rows = new Array(129600);
      for (let i = 0; i < 129600; i++) {
        const ts = new Date(startMs + i * 60000).toISOString();
        let temp = 20.0 + (i % 100) * 0.1;
        if (i === 0) temp = 18.2;
        if (i === 129599) temp = 38.6;
        rows[i] = { timestamp: ts, readings: { 'probe-pop': { temp_c: temp, humidity_pct: 65.0 } } };
      }
      const envelope = {
        contract_version: 'sensor-telemetry-v2',
        probe_series: [{ series_id: 'probe-pop', name: 'Populated Probe', recorded_label: 'Pop' }],
        rows
      };

      const store = createReportLatestStore({
        fs,
        path,
        notesDir: root,
        maxReportBytes: 10 * 1024 * 1024
      });

      const sensorsService = {
        trendWindowResolver: { getTimezone: () => 'UTC' },
        fetchLatest: jest.fn(async () => ({
          contract_version: 'sensor-telemetry-v2',
          timestamp: instant90d,
          probe_series: envelope.probe_series,
          readings: { 'probe-pop': { temp_c: 25.0, humidity_pct: 65.0 } }
        })),
        loadSensorHistoryWindow: jest.fn(async () => ({
          terrariumHistory: envelope,
          diagnostics: []
        }))
      };

      const { service } = createService(root, {
        sensorsService,
        reportLatestStore: store,
        dateFactory: () => new Date(instant90d),
        resolveRegisteredReportScope: id => ({ id, kind: 'enclosure' })
      });

      const genResult = await service.generateLatestReport(tPaths, { timeframe: '90', reportId: 'pop-129k-rep' }, 'pop-129k-encl');
      expect(genResult.body.status).toBe('saved');

      const readBack = await service.getLatestReport(tPaths, 'pop-129k-encl');
      expect(readBack.status).toBe('saved');
      expect(readBack.report.telemetry.summary.history_status).toBe('ok');

      const sel90Window = readBack.report.telemetry.details.evidence.windows.find(w => w.window.mode === 'selected_period');
      expect(sel90Window).toBeDefined();
      const probeEv = sel90Window.series.find(s => s.series_id === 'probe-pop');
      expect(probeEv).toBeDefined();
      expect(probeEv.metrics.temp_c.sample_stats.count).toBe(129600);
      expect(probeEv.metrics.temp_c.sample_stats.min).toBe(18.2);
      expect(probeEv.metrics.temp_c.sample_stats.max).toBe(38.6);
      expect(probeEv.metrics.temp_c.duration.available).toBe(true);
      expect(readBack.report.markdown).toContain('Populated Probe');
      expect(readBack.report.markdown).not.toContain('unavailable (calculation_failed)');
    });
  });

  describe('3. Safe exact status/code envelopes and pre-publication validation catch', () => {
    test('pre-publication validateReport rejection emits 500 REPORT_VALIDATION_FAILED and does not publish', async () => {
      const tPaths = makeEnclosurePaths('val-fail-encl');
      const envelope = makeSingleMetricEnvelope({ metric: 'temp_c', count: 10 });

      await jest.isolateModulesAsync(async () => {
        jest.doMock('../lib/report-response-validation', () => {
          const actual = jest.requireActual('../lib/report-response-validation');
          return {
            ...actual,
            validateReport: jest.fn(() => {
              throw new Error('Structural contract validation rejected report');
            })
          };
        });

        try {
          const { createService: createIsolatedService } = require('./helpers/report-service-fixture');
          const store = {
            withGeneration: async (_id, op) => op(),
            publish: jest.fn(),
            read: jest.fn()
          };
          const { service } = createIsolatedService(root, {
            sensorsService: {
              trendWindowResolver: { getTimezone: () => 'UTC' },
              fetchLatest: async () => ({ contract_version: 'sensor-telemetry-v2', timestamp: REPORT_INSTANT, readings: {} }),
              loadSensorHistoryWindow: async () => ({ terrariumHistory: envelope, diagnostics: [] })
            },
            reportLatestStore: store,
            dateFactory: () => new Date(REPORT_INSTANT),
            resolveRegisteredReportScope: id => ({ id, kind: 'enclosure' })
          });

          const result = await service.generateLatestReport(tPaths, { reportId: 'val-fail-test' }, 'val-fail-encl');
          expect(result).toEqual({
            status: 500,
            body: { error: 'Failed to validate report.', code: 'REPORT_VALIDATION_FAILED' }
          });
          expect(store.publish).not.toHaveBeenCalled();
          expect(service.reportProgressExact('val-fail-encl', 'val-fail-test')).toEqual({ status: 'idle' });
        } finally {
          jest.dontMock('../lib/report-response-validation');
        }
      });
    });

    test('POST /api/reports normalizes resident context failures to static public envelopes', async () => {
      const app = express();
      app.use(express.json());

      const mockService = {
        generateLatestReport: jest.fn(async () => ({
          status: 503,
          body: { outcome: 'unavailable', code: 'RESIDENT_CONTEXT_UNAVAILABLE' }
        })),
        getLatestReport: jest.fn()
      };

      app.use((req, _res, next) => {
        req.tPaths = { terrarium: { id: 'ctx-encl', name: 'Context Encl' }, demo: false };
        next();
      });
      app.use(createDiagnosticRouter({ routes: ['reports'], service: mockService }));

      // 1. Context unavailable normalized on POST
      const resUnavailable = await request(app).post('/api/reports?terrarium=ctx-encl');
      expect(resUnavailable.status).toBe(503);
      expect(resUnavailable.body).toEqual({
        error: 'Saved enclosure context is unavailable.',
        code: 'RESIDENT_CONTEXT_UNAVAILABLE'
      });
      expect(resUnavailable.headers['cache-control']).toBe('private, no-store');

      // 2. Context ambiguous normalized on POST
      mockService.generateLatestReport.mockResolvedValueOnce({
        status: 503,
        body: { outcome: 'ambiguous', code: 'RESIDENT_CONTEXT_AMBIGUOUS' }
      });
      const resAmbiguous = await request(app).post('/api/reports?terrarium=ctx-encl');
      expect(resAmbiguous.status).toBe(503);
      expect(resAmbiguous.body).toEqual({
        error: 'Saved enclosure context is ambiguous.',
        code: 'RESIDENT_CONTEXT_AMBIGUOUS'
      });

      // 3. REPORT_VALIDATION_FAILED forwarded cleanly on POST
      mockService.generateLatestReport.mockResolvedValueOnce({
        status: 500,
        body: { error: 'Failed to validate report.', code: 'REPORT_VALIDATION_FAILED' }
      });
      const resValFailed = await request(app).post('/api/reports?terrarium=ctx-encl');
      expect(resValFailed.status).toBe(500);
      expect(resValFailed.body).toEqual({
        error: 'Failed to validate report.',
        code: 'REPORT_VALIDATION_FAILED'
      });

      // 4. Unknown exception thrown in POST maps to 503 REPORT_LATEST_UNAVAILABLE (no definite no-save claim)
      mockService.generateLatestReport.mockRejectedValueOnce(new Error('Internal unexpected socket drop'));
      const resUnknown = await request(app).post('/api/reports?terrarium=ctx-encl');
      expect(resUnknown.status).toBe(503);
      expect(resUnknown.body).toEqual({
        error: 'The latest report is unavailable.',
        code: 'REPORT_LATEST_UNAVAILABLE'
      });
    });
  });
});
