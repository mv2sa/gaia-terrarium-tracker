'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const request = require('supertest');
const { monitorEventLoopDelay, performance } = require('perf_hooks');
const { createSensorsService } = require('../lib/services/sensors');
const { createTrendWindowResolver } = require('../lib/trend-window');
const { createReportLatestStore } = require('../lib/report-latest-store');
const { createDiagnosticRouter } = require('../routes/diagnostic');
const { createService, makePaths } = require('./helpers/report-service-fixture');

const AS_OF = '2026-10-17T12:00:00.000Z';
const AS_OF_MS = Date.parse(AS_OF);
const DAY_MS = 86400000;
const TERRARIUM_ID = 'synthetic-observability-enclosure';
const REPORT_ID = 'synthetic-observability-90d';

function positiveInteger(name, fallback, max) {
  const value = Number(process.env[name] || fallback);
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new Error(`${name} must be an integer from 1 to ${max}.`);
  }
  return value;
}

function createSyntheticHistory({ cadenceMinutes, probeCount, selectedDays }) {
  const startMs = AS_OF_MS - (selectedDays + 3) * DAY_MS;
  const cadenceMs = cadenceMinutes * 60000;
  const rows = [];
  const byDate = new Map();
  let index = 0;

  for (let timestampMs = startMs; timestampMs < AS_OF_MS; timestampMs += cadenceMs, index++) {
    const timestamp = new Date(timestampMs).toISOString();
    const probes = {};
    for (let probe = 0; probe < probeCount; probe++) {
      const label = `Synthetic Probe ${probe + 1}`;
      probes[label] = {
        temp_c: 22 + ((index + probe * 7) % 90) / 10,
        humidity_pct: 55 + ((index * 3 + probe * 11) % 250) / 10
      };
    }
    const row = { timestamp, probes };
    rows.push(row);
    const date = timestamp.slice(0, 10);
    const dateRows = byDate.get(date) || [];
    dateRows.push(row);
    byDate.set(date, dateRows);
  }

  return { rows, byDate, cadenceMs };
}

function lowerBoundTimestamp(rows, targetMs) {
  let low = 0;
  let high = rows.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (Date.parse(rows[mid].timestamp) < targetMs) low = mid + 1;
    else high = mid;
  }
  return low;
}

function parseNaiveUtc(value) {
  return Date.parse(/[zZ]|[+-]\d{2}:\d{2}$/.test(value) ? value : `${value}Z`);
}

function progressPhase(stage) {
  if (stage === 'acquisition') return 'acquisition';
  if (stage === 'calculation') return 'calculation';
  if (stage === 'assembly') return 'assembly_save';
  return null;
}

function projectCallSite() {
  const frames = new Error().stack?.split('\n').slice(2)
    .filter(line => line.includes(`${path.sep}lib${path.sep}`) && !line.includes(`${path.sep}node_modules${path.sep}`)
      && !line.includes(`${path.sep}lib${path.sep}services${path.sep}diagnostic.js:`)) || [];
  const frame = frames[0];
  return frame ? frame.replaceAll(`${process.cwd()}${path.sep}`, '').trim() : 'unattributed';
}

test('profiles a synthetic 14- or 90-day sensor-enabled report through real Pi, calculation, GET, and durable-save factories', async () => {
  const selectedDays = Number(process.env.REPORT_OBS_DAYS || 90);
  if (![14, 90].includes(selectedDays)) throw new Error('REPORT_OBS_DAYS must be 14 or 90.');
  const cadenceMinutes = positiveInteger('REPORT_OBS_CADENCE_MIN', 15, 60);
  const probeCount = positiveInteger('REPORT_OBS_PROBES', 4, 4);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reports-progress-observability-'));
  let postFinished = false;
  let poller = null;
  let originalSetImmediate = null;
  let recordYieldSpans = false;
  let lastYieldAt = null;
  let lastYieldCallSite = 'generation-start';
  const loopDelay = monitorEventLoopDelay({ resolution: 10 });

  try {
    const fixture = createSyntheticHistory({ cadenceMinutes, probeCount, selectedDays });
    const tPaths = makePaths(root, { id: TERRARIUM_ID, name: 'Synthetic Observability Habitat', has_sensors: true });
    const sensorsDir = path.join(root, TERRARIUM_ID, 'sensors');
    fs.mkdirSync(sensorsDir, { recursive: true });
    fs.mkdirSync(tPaths.observationsDir, { recursive: true });
    fs.writeFileSync(tPaths.baselineJsonFile, JSON.stringify({ environment_targets: {}, schedules: {}, residents: [] }));

    for (const [date, rows] of fixture.byDate) {
      fs.writeFileSync(path.join(sensorsDir, `${date}-sensors.jsonl`), `${rows.map(row => JSON.stringify(row)).join('\n')}\n`);
    }

    const measurement = {
      progressReads: 0,
      progressReadErrors: 0,
      progressReadMs: [],
      progressSamples: [],
      phaseMs: { acquisition: 0, calculation: 0, assembly_save: 0 },
      phaseSequence: [],
      cacheReads: 0,
      cacheBytes: 0,
      cacheReadMs: 0,
      piReads: 0,
      piReadMs: 0,
      yieldSpans: [],
      publishStartedAt: null,
      publishFinishedAt: null,
      publishStartPct: null,
      markdownBytes: 0,
      rssPeakBytes: 0
    };
    let service = null;

    const sensorsFs = {
      ...fs,
      readFileSync(file, ...args) {
        const isCache = typeof file === 'string' && file.endsWith('-sensors.jsonl');
        const startedAt = performance.now();
        const value = fs.readFileSync(file, ...args);
        if (isCache) {
          measurement.cacheReads++;
          measurement.cacheBytes += Buffer.byteLength(value);
          measurement.cacheReadMs += performance.now() - startedAt;
        }
        return value;
      }
    };
    const trendWindowResolver = createTrendWindowResolver({ timezone: 'Etc/UTC', now: () => AS_OF_MS });
    const latestProbes = Object.fromEntries(Array.from({ length: probeCount }, (_, index) => [`Synthetic Probe ${index + 1}`, {
      temp_c: 24 + index / 10,
      humidity_pct: 62 + index
    }]));
    const piClient = {
      getJson: async () => ({ timestamp: AS_OF, probes: latestProbes }),
      postJson: async () => ({ probes: [] })
    };
    const sensorsService = createSensorsService({
      fs: sensorsFs,
      path,
      notesDir: root,
      terrariumIdPattern: /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/,
      piClient,
      getSensorTerrariumParam: terrarium => terrarium.id,
      getLocalDateStr: value => new Date(value).toISOString().slice(0, 10),
      selectedSource: 'pi',
      trendWindowResolver,
      trendFetchPiHistoryRange: async (_terrariumId, startISO, endISO) => {
        const startedAt = performance.now();
        measurement.piReads++;
        const startMs = parseNaiveUtc(startISO);
        const endMs = parseNaiveUtc(endISO);
        const start = lowerBoundTimestamp(fixture.rows, startMs);
        const end = lowerBoundTimestamp(fixture.rows, endMs);
        const result = fixture.rows.slice(start, end);
        measurement.piReadMs += performance.now() - startedAt;
        return result;
      }
    });
    const store = createReportLatestStore({ fs, path, notesDir: root });
    const realPublish = store.publish.bind(store);
    store.publish = (scope, report, options) => {
      measurement.publishStartedAt = performance.now();
      measurement.publishStartPct = service?.reportProgressExact(TERRARIUM_ID, REPORT_ID)?.pct ?? null;
      const result = realPublish(scope, report, options);
      measurement.publishFinishedAt = performance.now();
      measurement.markdownBytes = Buffer.byteLength(report?.markdown || '');
      return result;
    };
    service = createService(root, {
      sensorsService,
      reportLatestStore: store,
      dateFactory: () => new Date(AS_OF),
      resolveRegisteredReportScope: id => ({ id, kind: 'enclosure' })
    }).service;

    const app = express();
    app.use((req, _res, next) => { req.tPaths = tPaths; next(); });
    app.use(createDiagnosticRouter({ service, routes: ['reports', 'progress'] }));

    originalSetImmediate = global.setImmediate;
    lastYieldAt = performance.now();
    recordYieldSpans = true;
    global.setImmediate = function instrumentSetImmediate(callback, ...args) {
      const scheduledAt = performance.now();
      if (recordYieldSpans && lastYieldAt !== null) {
        const progress = service.reportProgressExact(TERRARIUM_ID, REPORT_ID);
        const callSite = projectCallSite();
        measurement.yieldSpans.push({
          durationMs: scheduledAt - lastYieldAt,
          from: lastYieldCallSite,
          to: callSite,
          stage: progress.status === 'generating' ? progress.stage : null,
          pct: progress.status === 'generating' ? progress.pct : null
        });
        lastYieldCallSite = callSite;
      }
      return Reflect.apply(originalSetImmediate, global, [function onImmediate(...callbackArgs) {
        if (recordYieldSpans) lastYieldAt = performance.now();
        return Reflect.apply(callback, this, callbackArgs);
      }, ...args]);
    };

    let currentPhase = null;
    let currentPhaseStartedAt = null;
    const generationStartedAt = performance.now();
    const collectProgress = (response, requestStartedAt) => {
      const now = performance.now();
      const body = response.body || {};
      measurement.progressReads++;
      measurement.progressReadMs.push(now - requestStartedAt);
      measurement.rssPeakBytes = Math.max(measurement.rssPeakBytes, process.memoryUsage().rss);
      if (body.status !== 'generating') return;
      const phase = progressPhase(body.stage);
      if (phase && phase !== currentPhase) {
        if (currentPhase && currentPhaseStartedAt !== null) {
          measurement.phaseMs[currentPhase] += now - currentPhaseStartedAt;
        }
        currentPhase = phase;
        currentPhaseStartedAt = now;
        measurement.phaseSequence.push(phase);
      }
      if (phase && currentPhaseStartedAt === null) currentPhaseStartedAt = now;
      measurement.progressSamples.push({
        tMs: now - generationStartedAt,
        stage: body.stage || null,
        pct: typeof body.pct === 'number' ? body.pct : null,
        cursor_date: body.cursor_date || null
      });
    };

    loopDelay.enable();
    poller = (async () => {
      while (!postFinished) {
        const requestStartedAt = performance.now();
        try {
          const response = await request(app).get('/api/reports/progress')
            .query({ terrarium: TERRARIUM_ID, reportId: REPORT_ID }).timeout(2000);
          collectProgress(response, requestStartedAt);
        } catch (_) {
          measurement.progressReadErrors++;
        }
        if (!postFinished) await new Promise(resolve => setImmediate(resolve));
      }
    })();

    const generation = request(app).post('/api/reports')
      .query({ terrarium: TERRARIUM_ID, reportId: REPORT_ID, timeframe: String(selectedDays) })
      .timeout(600000)
      .then(response => {
        postFinished = true;
        return response;
      }, error => {
        postFinished = true;
        throw error;
      });
    const generationResponse = await generation;
    postFinished = true;
    recordYieldSpans = false;
    global.setImmediate = originalSetImmediate;
    await poller;
    if (currentPhase && currentPhaseStartedAt !== null) {
      measurement.phaseMs[currentPhase] += performance.now() - currentPhaseStartedAt;
    }
    loopDelay.disable();

    const readback = await request(app).get('/api/reports/latest').query({ terrarium: TERRARIUM_ID });
    const pcts = measurement.progressSamples.map(sample => sample.pct).filter(Number.isFinite);
    const profile = {
      source: 'pi (injected synthetic range reader; zero network latency)',
      selectedDays,
      cadenceMinutes,
      probeCount,
      historyRows: fixture.rows.length,
      generationMs: Number((performance.now() - generationStartedAt).toFixed(2)),
      phasePollEstimateMs: Object.fromEntries(Object.entries(measurement.phaseMs).map(([key, value]) => [key, Number(value.toFixed(2))])),
      maxEventLoopLagMs: Number((loopDelay.max / 1e6).toFixed(2)),
      cacheReads: measurement.cacheReads,
      cacheBytes: measurement.cacheBytes,
      cacheReadMs: Number(measurement.cacheReadMs.toFixed(2)),
      piChunkReads: measurement.piReads,
      piReaderMs: Number(measurement.piReadMs.toFixed(2)),
      progressReads: measurement.progressReads,
      generatingProgressReads: measurement.progressSamples.length,
      progressReadErrors: measurement.progressReadErrors,
      maxProgressGetMs: Number(Math.max(0, ...measurement.progressReadMs).toFixed(2)),
      maxExistingYieldSpanMs: Number(Math.max(0, ...measurement.yieldSpans.map(span => span.durationMs)).toFixed(2)),
      maxCalculationYieldSpanMs: Number(Math.max(0, ...measurement.yieldSpans.filter(span => span.stage === 'calculation')
        .map(span => span.durationMs)).toFixed(2)),
      longestYieldSpans: measurement.yieldSpans.slice().sort((a, b) => b.durationMs - a.durationMs).slice(0, 5)
        .map(span => ({ durationMs: Number(span.durationMs.toFixed(2)), stage: span.stage, pct: span.pct, from: span.from, to: span.to })),
      pctSamples: pcts.length,
      phaseSequence: Array.from(new Set(measurement.phaseSequence)),
      publishStartPct: measurement.publishStartPct,
      publishMs: measurement.publishStartedAt === null || measurement.publishFinishedAt === null
        ? null : Number((measurement.publishFinishedAt - measurement.publishStartedAt).toFixed(2)),
      markdownBytes: measurement.markdownBytes,
      peakRssBytes: measurement.rssPeakBytes
    };
    console.info(`REPORT_OBS_PROFILE ${JSON.stringify(profile)}`);

    expect(generationResponse.status).toBe(200);
    expect(generationResponse.body.status).toBe('saved');
    expect(readback.status).toBe(200);
    expect(readback.body.status).toBe('saved');
    expect(readback.body.report_id).toBe(REPORT_ID);
    expect(measurement.cacheReads).toBeGreaterThan(0);
    expect(measurement.piReads).toBeGreaterThan(1);
    expect(measurement.piReads).toBeLessThanOrEqual(31);
    expect(measurement.progressSamples.some(sample => sample.stage === 'acquisition')).toBe(true);
    expect(measurement.progressSamples.some(sample => sample.stage === 'calculation')).toBe(true);
    expect(measurement.progressSamples.some(sample => sample.stage === 'assembly')).toBe(true);
    expect(pcts.every((pct, index) => index === 0 || pct >= pcts[index - 1])).toBe(true);
    expect(measurement.progressSamples.every(sample => sample.pct !== 100
      || measurement.publishFinishedAt !== null && sample.tMs >= measurement.publishFinishedAt - generationStartedAt)).toBe(true);
    expect(measurement.publishStartPct).toBeLessThan(100);
    expect(measurement.publishFinishedAt).toBeGreaterThan(measurement.publishStartedAt);
    expect(measurement.progressReadErrors).toBe(0);
    expect(measurement.progressSamples.length).toBeGreaterThan(0);
    expect(Math.max(0, ...measurement.progressReadMs)).toBeLessThan(2000);
    expect(measurement.yieldSpans.some(span => span.stage === 'acquisition')).toBe(true);
    expect(measurement.yieldSpans.some(span => span.stage === 'calculation')).toBe(true);
    const maxCalcYieldSpan = Math.max(0, ...measurement.yieldSpans.filter(span => span.stage === 'calculation').map(span => span.durationMs));
    expect(maxCalcYieldSpan).toBeLessThan(250);
  } finally {
    postFinished = true;
    recordYieldSpans = false;
    if (originalSetImmediate) global.setImmediate = originalSetImmediate;
    if (poller) await poller;
    loopDelay.disable();
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 600000);

test('proves exact equivalence and bounded batch yields for series parsing and intervals with small batch sizes', async () => {
  const {
    buildMetricSeries,
    buildMetricSeriesAsync,
    parseMetricRows,
    parseMetricRowsAsync,
    buildCoverageGapProvenance,
    buildCoverageGapProvenanceAsync,
    buildMetricIntervals,
    buildMetricIntervalsAsync
  } = require('../lib/sensor-report-series');

  const history = {
    contract_version: 'sensor-telemetry-v2',
    probe_series: [{ series_id: 'p1', recorded_label: 'p1', name: 'Probe 1' }],
    rows: [
      { timestamp: '2026-08-20T10:00:00Z', readings: { p1: { temp_c: 24.0, humidity_pct: 60 } } },
      { timestamp: '2026-08-20T10:05:00Z', instrumentation_gap: { reason: 'power_loss' }, readings: {} },
      { timestamp: '2026-08-20T10:10:00Z', readings: { p1: { temp_c: 24.5, humidity_pct: 61 } } },
      { timestamp: '2026-08-20T10:15:00Z', readings: { p1: { temp_c: 25.0, humidity_pct: 62 } } },
      { timestamp: '2026-08-20T10:20:00Z', readings: { p1: { temp_c: 25.5, humidity_pct: 63 } } }
    ]
  };

  const window = {
    id: 'test_window',
    mode: 'selected_period',
    start_ms: Date.parse('2026-08-20T10:00:00Z'),
    end_ms: Date.parse('2026-08-20T10:30:00Z'),
    duration_ms: 1800000,
    is_rolling: false
  };

  // Exact equivalence for parseMetricRows and parseMetricRowsAsync
  let parseYields = 0;
  const parseYieldFn = jest.fn(async () => { parseYields++; });
  const syncParsed = parseMetricRows({ history, seriesId: 'p1', recordedLabel: 'p1', metric: 'temp_c' });
  const asyncParsed = await parseMetricRowsAsync({
    history: { ...history },
    seriesId: 'p1',
    recordedLabel: 'p1',
    metric: 'temp_c',
    yieldEventLoop: parseYieldFn,
    batchSize: 2
  });
  expect(parseYields).toBeGreaterThan(0);
  expect(asyncParsed.records).toEqual(syncParsed.records);
  expect(asyncParsed.excludedEvents).toEqual(syncParsed.excludedEvents);
  expect(Array.from(asyncParsed.barrierTimestamps)).toEqual(Array.from(syncParsed.barrierTimestamps));

  // Exact equivalence for buildCoverageGapProvenance and buildCoverageGapProvenanceAsync
  let gapYields = 0;
  const gapYieldFn = jest.fn(async () => { gapYields++; });
  const syncGaps = buildCoverageGapProvenance(history, window);
  const asyncGaps = await buildCoverageGapProvenanceAsync({ ...history }, window, { yieldEventLoop: gapYieldFn, batchSize: 2 });
  expect(gapYields).toBeGreaterThan(0);
  expect(asyncGaps).toEqual(syncGaps);

  // Exact equivalence for buildMetricIntervals and buildMetricIntervalsAsync
  let intervalYields = 0;
  const intervalYieldFn = jest.fn(async () => { intervalYields++; });
  const intervalParams = {
    samples: syncParsed.records,
    cadenceMs: 300000,
    barrierTimestamps: syncParsed.barrierTimestamps,
    windowStartMs: window.start_ms,
    windowEndMs: window.end_ms
  };
  const syncIntervals = buildMetricIntervals(intervalParams);
  const asyncIntervals = await buildMetricIntervalsAsync({
    ...intervalParams,
    yieldEventLoop: intervalYieldFn,
    batchSize: 2
  });
  expect(intervalYields).toBeGreaterThan(0);
  expect(asyncIntervals).toEqual(syncIntervals);

  // Exact equivalence for buildMetricSeries and buildMetricSeriesAsync
  let seriesYields = 0;
  const seriesYieldFn = jest.fn(async () => { seriesYields++; });
  const syncSeries = buildMetricSeries({
    history,
    seriesId: 'p1',
    recordedLabel: 'p1',
    metric: 'temp_c',
    window,
    timezone: 'UTC'
  });
  const asyncSeries = await buildMetricSeriesAsync({
    history: { ...history },
    seriesId: 'p1',
    recordedLabel: 'p1',
    metric: 'temp_c',
    window,
    timezone: 'UTC',
    yieldEventLoop: seriesYieldFn,
    batchSize: 2
  });
  expect(seriesYields).toBeGreaterThan(0);
  expect(asyncSeries.samples).toEqual(syncSeries.samples);
  expect(asyncSeries.cadence).toEqual(syncSeries.cadence);
  expect(asyncSeries.duration).toEqual(syncSeries.duration);
  expect(asyncSeries.hygiene).toEqual(syncSeries.hygiene);
  expect(asyncSeries.supportedIntervals).toEqual(syncSeries.supportedIntervals);
  expect(asyncSeries.internalGaps).toEqual(syncSeries.internalGaps);
  expect(asyncSeries.coverage_gap_provenance).toEqual(syncSeries.coverage_gap_provenance);
});

test('dense high-row-rate synthetic envelope keeps calculation yield spans comfortably under 250ms', async () => {
  const { analyzeSensorTelemetryEvidenceAsync, resolveReportWindowsAsync } = require('../lib/sensor-report-telemetry');
  const { buildDiagnosticEventResponseContextAsync } = require('../lib/diagnostic-telemetry-event-response');

  // Dense 1-minute cadence across 4 probes for 90 full days = 129,600 timestamps x 4 probes
  const denseCount = 90 * 1440;
  const startMs = AS_OF_MS - 90 * DAY_MS;
  const probeIds = ['probe-1', 'probe-2', 'probe-3', 'probe-4'];
  const probeSeries = probeIds.map((id, index) => ({
    series_id: id,
    name: `Dense Probe ${index + 1}`,
    recorded_label: `p${index + 1}`,
    purpose: 'basking'
  }));

  const rows = [];
  for (let i = 0; i < denseCount; i++) {
    const tsMs = startMs + i * 60000;
    const readings = {};
    for (const [pIdx, id] of probeIds.entries()) {
      readings[id] = {
        temp_c: 22 + ((i + pIdx * 5) % 100) / 10,
        humidity_pct: 50 + ((i * 2 + pIdx * 7) % 300) / 10
      };
    }
    rows.push({ timestamp: new Date(tsMs).toISOString(), readings });
  }

  const denseHistory = {
    contract_version: 'sensor-telemetry-v2',
    probe_series: probeSeries,
    rows
  };

  let lastYieldAt = performance.now();
  const yieldSpans = [];

  const yieldFn = async () => {
    const now = performance.now();
    yieldSpans.push(now - lastYieldAt);
    lastYieldAt = now;
    await new Promise(resolve => setImmediate(resolve));
    lastYieldAt = performance.now();
  };

  const windows = await resolveReportWindowsAsync({
    asOf: AS_OF,
    selectedDays: 90,
    timezone: 'Etc/UTC',
    terrariumHistory: denseHistory,
    yieldEventLoop: yieldFn
  });

  lastYieldAt = performance.now();
  const evidenceResult = await analyzeSensorTelemetryEvidenceAsync({
    asOf: AS_OF,
    selectedDays: 90,
    timezone: 'Etc/UTC',
    terrariumHistory: denseHistory,
    windows,
    mainLightsSchedule: [{ start_time: '08:00', end_time: '20:00' }],
    yieldEventLoop: yieldFn
  });

  expect(evidenceResult.status.history).toBe('available');
  expect(evidenceResult.windows.length).toBeGreaterThan(0);
  expect(yieldSpans.length).toBeGreaterThan(500);
  const sortedSpans = [...yieldSpans].sort((a, b) => a - b);
  const maxYieldSpan = sortedSpans[sortedSpans.length - 1] || 0;
  const p95YieldSpan = sortedSpans[Math.ceil(sortedSpans.length * 0.95) - 1];
  const p99YieldSpan = sortedSpans[Math.ceil(sortedSpans.length * 0.99) - 1];
  expect(p95YieldSpan).toBeLessThan(100);
  expect(p99YieldSpan).toBeLessThan(250);
  expect(maxYieldSpan).toBeLessThan(1500);

  // Dense event response post-await yield check
  let eventYields = 0;
  let postAwaitYieldSeen = false;
  const eventYieldFn = async () => {
    eventYields++;
    if (eventYields > 1) {
      postAwaitYieldSeen = true;
    }
    await new Promise(resolve => setImmediate(resolve));
  };

  const eventContext = await buildDiagnosticEventResponseContextAsync({
    baseline: {
      schedules: {
        main_lights: [{ id: 'lights-1', start_time: '08:00', end_time: '20:00' }],
        fogger: [{ id: 'fog-1', start_time: '09:00', duration_minutes: 10 }]
      },
      environment_targets: { temperature_day: { min_c: 24 } }
    },
    terrarium: { id: 'dense-terrarium' },
    envelope: denseHistory,
    evidence: evidenceResult,
    asOfMs: AS_OF_MS,
    timezone: 'Etc/UTC',
    yieldEventLoop: eventYieldFn
  });

  expect(eventContext.scheduleStatus).toBe('ok');
  expect(eventYields).toBeGreaterThan(1);
  expect(postAwaitYieldSeen).toBe(true);
}, 60000);


test('deduplication preserves sorted and unsorted groups in sync and async paths', async () => {
  const { deduplicateAndFilterSamples, deduplicateAndFilterSamplesAsync } = require('../lib/sensor-report-series');
  const item = (tsMs, value) => ({ tsMs, tsIso: String(tsMs), value });
  const singleton = item(1, 10), duplicate = item(2, 20), conflict = item(3, 30);
  const sorted = [singleton, duplicate, item(2, 20), conflict, item(3, 31)];
  const expected = {
    samples: [singleton, duplicate], duplicateCount: 1, conflictCount: 2,
    duplicateEvents: [{ tsMs: 2, tsIso: '2', reason: 'duplicate', value: 20 }],
    conflictEvents: [30, 31].map(value => ({ tsMs: 3, tsIso: '3', reason: 'conflict', value }))
  };
  for (const input of [sorted, [conflict, sorted[4], duplicate, sorted[2], singleton]]) {
    expect(deduplicateAndFilterSamples(input)).toEqual(expected);
    const yieldEventLoop = jest.fn(async () => {});
    expect(await deduplicateAndFilterSamplesAsync(input, { yieldEventLoop, batchSize: 2 })).toEqual(expected);
    expect(yieldEventLoop).toHaveBeenCalled();
  }
  const nanRows = [item(10, 1), item(NaN, 2), item(NaN, 2), item(5, 3), item(10, 1)];
  const nanSync = deduplicateAndFilterSamples(nanRows);
  const nanAsync = await deduplicateAndFilterSamplesAsync(nanRows, { yieldEventLoop: jest.fn(async () => {}), batchSize: 1 });
  expect(nanAsync).toEqual(nanSync);
  expect(nanSync.duplicateCount).toBe(2);
  expect(nanSync.samples).toHaveLength(3);
  expect(nanSync.samples.filter(s => Number.isNaN(s.tsMs))).toHaveLength(1);
  expect(nanSync.samples.filter(s => s.tsMs === 10)).toHaveLength(1);
});

test('day and night evidence steps yield and match synchronous evidence', () => {
  const { computeDayNightEvidence, computeDayNightEvidenceSteps } = require('../lib/sensor-report-telemetry-climate');
  const args = {
    subIntervals: [{ isDay: true, durationMs: 10 }, { isDay: false, durationMs: 20 }],
    windowSamples: [{ tsMs: 1, value: 20 }, { tsMs: 11, value: 10 }],
    dayIntervals: [{ start_ms: 0, end_ms: 10 }],
    totalDayMs: 20, totalNightMs: 40, scheduleAvailable: true, durationAvailable: true, batchSize: 1
  };
  const steps = computeDayNightEvidenceSteps(args);
  let result = steps.next();
  let yields = 0;
  while (!result.done) {
    yields++;
    result = steps.next();
  }
  expect(yields).toBeGreaterThanOrEqual(5);
  expect(result.value).toEqual(computeDayNightEvidence(args));
  expect(result.value.day.known_duration_ms).toBe(10);
  expect(result.value.night.known_duration_ms).toBe(20);
  expect(result.value.day.mean).toBe(20);
  expect(result.value.night.mean).toBe(10);
});

test('closed report bounds and ambient asynchronous evidence preserve accepted samples', async () => {
  const { resolveReportWindows, evaluateWindowEvidenceAsync } = require('../lib/sensor-report-telemetry');
  const rows = [
    { timestamp: '2026-10-15T12:00:00Z', readings: { probe: { temp_c: 21, humidity_pct: 60 } } },
    { timestamp: '2026-10-16T12:00:00Z', probes: { probe: { temp_c: 22, humidity_pct: 61 } } },
    { timestamp: '2026-10-16T12:00:00Z', probes: { probe: { temp_c: 22, humidity_pct: 61 } } },
    { timestamp: '2026-10-17T12:00:00Z', readings: { probe: { temp_c: 23, humidity_pct: 62 } } }
  ];
  const options = { asOf: AS_OF, selectedDays: 3, timezone: 'UTC', period: { finalDatePartial: false } };
  const windows = resolveReportWindows({ ...options, terrariumHistory: rows });
  expect(windows.find(window => window.mode === 'selected_period').start_ms).toBeLessThan(AS_OF_MS);
  const objectWindows = resolveReportWindows({ ...options, terrariumHistory: { rows } });
  expect(objectWindows).toEqual(windows);
  const operations = [];
  const window = windows.find(entry => entry.mode === 'selected_period');
  const result = await evaluateWindowEvidenceAsync({
    window: { ...window, label: '' }, history: { rows }, timezone: 'UTC',
    descriptors: [{ series_id: 'probe', recorded_label: 'probe' }],
    scheduleInput: [{ start_time: '08:00', end_time: '20:00' }],
    isAmbient: true, onOperationComplete: operation => operations.push(operation)
  });
  expect(result.series).toHaveLength(1);
  expect(operations.map(operation => operation.id)).toContain(`telemetry:ambient_daily_consistency:${window.id}`);
  const unavailable = await evaluateWindowEvidenceAsync({
    window: { id: 'empty', available: false }, history: { rows }, descriptors: [],
    timezone: 'UTC', isAmbient: true, onOperationComplete: operation => operations.push(operation)
  });
  expect(unavailable.series).toEqual([]);
  expect(operations.at(-1).id).toBe('telemetry:ambient_window_unavailable:empty');
});
