'use strict';

const crypto = require('crypto');
const express = require('express');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { performance } = require('perf_hooks');
const { Worker } = require('worker_threads');
const Database = require('better-sqlite3');
const { createSensorAuthorityGroup } = require('../lib/server-wiring/sensor-authority-group');
const { migrateV9ToV10 } = require('../scripts/sensor-authority-v10-offline-migration');
const { createSensorsService } = require('../lib/services/sensors');
const { createTrendWindowResolver } = require('../lib/trend-window');
const { createReportLatestStore } = require('../lib/report-latest-store');
const { createDiagnosticRouter } = require('../routes/diagnostic');
const { createService, makePaths } = require('./helpers/report-service-fixture');
const { createV9Fixture } = require('./helpers/sensor-authority-v10-fixture');
const { checkpointFor, insertCheckpoint } = require('./helpers/sensor-history-readiness');

const {
  REPORT_SECTION_KEYS,
  PROBES,
  sha256,
  addV7Producer,
  addV7RetiredGeneration,
  seedSyntheticHistory,
  createAuthorityFixture,
  seedV10HistoryReadiness,
  createAuthorityDatabase,
  createProgressSampler,
  listen,
  reportUrl,
  postUrl,
  postReport,
  resetMetrics
} = require('./helpers/report-v10-liveness-fixture');

const TERRARIUM_ID = 'terra-1';
const AS_OF_MS = Date.now();
const AS_OF = new Date(AS_OF_MS).toISOString();
const DAY_MS = 86400000;
const CADENCE_MS = 5 * 60000;
const OBSERVED_REPORT_ID = 'synthetic-server-v10-observed';
const BACKING_HISTORY_DAYS = Number(process.env.REPORT_V10_BACKING_DAYS || 32);
if (![32, 90].includes(BACKING_HISTORY_DAYS)) throw new Error('REPORT_V10_BACKING_DAYS must be 32 or 90.');
// npm test uses Babel coverage with four workers; keep strict timing targets in the opt-in
// REPORT_V10_PROFILE=1 focused --coverage=false --runInBand diagnostic profile.
const RUN_TIMING_PROFILE = process.env.REPORT_V10_PROFILE === '1';

test('exercises a real 30-day V10 server-history report with a pre-POST independent progress sampler', async () => {
  jest.setTimeout(600000);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reports-v10-progress-'));
  fs.chmodSync(root, 0o700);
  let v9Fixture = null;
  let rowsSeeded = 0;
  let server = null;
  let group = null;
  let mainDb = null;
  let sampler = null;
  const metrics = {
    opens: 0,
    closes: 0,
    quickChecks: 0,
    foreignKeyChecks: 0,
    quickCheckMs: 0,
    foreignKeyCheckMs: 0,
    stallNextQuickCheckMs: 0,
    injectedStalls: 0,
    injectedStallMs: 0,
    pages: 0,
    canonicalRows: 0
  };

  try {
    v9Fixture = createAuthorityFixture(BACKING_HISTORY_DAYS);
    rowsSeeded = v9Fixture.eventCount;
    expect(v9Fixture.readinessCheckpoints).toBe(5);
    const notesDir = path.join(root, 'notes');
    const authDir = path.join(notesDir, 'auth');
    fs.mkdirSync(authDir, { recursive: true, mode: 0o700 });
    const paths = makePaths(root, { id: TERRARIUM_ID, name: 'Synthetic V10 enclosure', has_sensors: true, has_camera: false });
    fs.mkdirSync(paths.observationsDir, { recursive: true });
    fs.writeFileSync(paths.baselineJsonFile, JSON.stringify({
      environment_targets: {
        temperature_day: { min_c: 22, max_c: 26 },
        temperature_night: { min_c: 19, max_c: 23 },
        humidity_day: { min_pct: 50, max_pct: 75 },
        humidity_night: { min_pct: 55, max_pct: 80 }
      },
      schedules: { main_lights: [{ id: 'day-cycle', label: 'Day cycle', start_time: '08:00', end_time: '20:00', action: 'ON' }] },
      residents: []
    }));

    const registry = { terrariums: [{ id: TERRARIUM_ID, name: 'Synthetic V10 enclosure', role: 'animal', has_sensors: true, has_camera: false }] };
    const trackedDatabase = createAuthorityDatabase(metrics, v9Fixture.dbPath);
    group = createSensorAuthorityGroup({
      env: {
        SENSOR_AUTHORITY_ENABLED: '1',
        SENSOR_AUTHORITY_DIR: v9Fixture.tempDir,
        SENSOR_AUTHORITY_RUNTIME_SCHEMA: 'v10'
      },
      notesDir,
      authDir,
      loadRegistry: () => registry,
      getRegistryTerrariums: value => value.terrariums,
      fs,
      Database: trackedDatabase,
      now: () => Date.now()
    });
    mainDb = group.service.open();
    expect(mainDb.pragma('user_version', { simple: true })).toBe(10);
    expect(mainDb.prepare('SELECT DISTINCT operation_id FROM sensor_migration_checkpoints').all().map(row => row.operation_id))
      .toEqual(['synthetic-v10-history-operation']);
    group.service.assertHistoryReadReady();

    const trendWindowResolver = createTrendWindowResolver({ timezone: 'Etc/UTC', now: () => Date.now() });
    const latestProbes = Object.fromEntries(PROBES.map(probe => [probe.label, {
      temp_c: 24.2, humidity_pct: 61.5
    }]));
    const sensorsService = createSensorsService({
      fs,
      path,
      notesDir: root,
      terrariumIdPattern: /^[A-Za-z0-9][A-Za-z0-9_-]*$/,
      piClient: {
        getJson: async () => ({ timestamp: AS_OF, probes: latestProbes }),
        postJson: async () => ({ probes: {} })
      },
      getSensorTerrariumParam: terrarium => terrarium.id,
      getLocalDateStr: value => new Date(value).toISOString().slice(0, 10),
      selectedSource: 'server',
      canonicalPageReader: input => {
        metrics.pages++;
        const page = group.service.listEvents(input);
        metrics.canonicalRows += page.rows.length;
        return page;
      },
      sensorAuthority: group.service,
      logicalSeriesResolver: group.logicalProjectionResolver,
      sensorAuthorityRuntimeSchema: 'v10',
      trendWindowResolver
    });
    expect(sensorsService.historySource).toBe('server');

    const store = createReportLatestStore({ fs, path, notesDir: root, dateFactory: () => new Date() });
    const activeReportProgress = new Map();
    const publishedProgress = jest.spyOn(activeReportProgress, 'set');
    const { service } = createService(root, {
      sensorsService,
      activeReportProgress,
      reportLatestStore: store,
      dateFactory: () => new Date(),
      resolveRegisteredReportScope: id => id === TERRARIUM_ID ? { id, kind: 'enclosure' } : null,
      getRegistryTerrariums: () => registry.terrariums,
      referenceZoneId: null
    });
    const app = express();
    app.use((req, _res, next) => { req.tPaths = paths; next(); });
    app.use(createDiagnosticRouter({ service, routes: ['reports', 'progress'] }));
    server = http.createServer(app);
    const baseURL = await listen(server);

    const baselineResponse = await postReport(baseURL, 'synthetic-v10-baseline');
    const baselineBody = await baselineResponse.json();
    expect(baselineResponse.status).toBe(200);
    expect(baselineBody.status).toBe('saved');
    expect(baselineBody.report_id).toBe('synthetic-v10-baseline');
    const baselineSlot = await fetch(reportUrl(baseURL, '/api/reports/latest'));
    const baselineSlotBody = await baselineSlot.json();
    expect(baselineSlot.status).toBe(200);
    expect(baselineSlotBody.status).toBe('saved');
    expect(baselineSlotBody.report_id).toBe('synthetic-v10-baseline');

    resetMetrics(metrics);
    sampler = createProgressSampler({
      url: reportUrl(baseURL, '/api/reports/progress', OBSERVED_REPORT_ID),
      scopeId: TERRARIUM_ID,
      reportId: OBSERVED_REPORT_ID,
      deadlineMs: RUN_TIMING_PROFILE ? 2000 : 60000
    });
    await sampler.ready;
    await sampler.markPostIssued();
    const measuredPostStartedAt = performance.now();
    const postResponse = await postReport(baseURL, OBSERVED_REPORT_ID);
    const samples = await sampler.stop();
    const postBody = await postResponse.json();
    const postFinishedAt = performance.now();
    const latestResponse = await fetch(reportUrl(baseURL, '/api/reports/latest'));
    const latestBody = await latestResponse.json();
    const savedProgressResponse = await fetch(reportUrl(baseURL, '/api/reports/progress', OBSERVED_REPORT_ID));
    const savedProgress = await savedProgressResponse.json();

    const currentReceipts = samples.filter(sample => sample.valid && sample.status === 'generating' && sample.postMs !== null);
    const currentPercentages = currentReceipts.map(sample => sample.pct).filter(Number.isFinite);
    const receiptGaps = currentReceipts.slice(1).map((sample, index) => sample.postMs - currentReceipts[index].postMs);
    const maximumReceiptGapMs = Math.max(0, ...receiptGaps);
    const measuredRequests = samples.filter(sample => sample.requestPostMs !== null && sample.requestPostMs >= 0);
    const timeouts = measuredRequests.filter(sample => sample.error === 'timeout');
    const successfulProgressRequests = measuredRequests.filter(sample => sample.statusCode === 200 && sample.valid === true && !sample.error);
    const maximumSuccessfulProgressRequestMs = Math.max(0, ...successfulProgressRequests.map(sample => sample.requestMs));
    const phases = [...new Set(currentReceipts.map(sample => sample.stage).filter(Boolean))];
    const producerPhases = [...new Set(publishedProgress.mock.calls
      .map(([, entry]) => entry)
      .filter(entry => entry.reportId === OBSERVED_REPORT_ID && entry.stage)
      .map(entry => entry.stage))];
    const cursorReceipts = currentReceipts.filter(sample => sample.stage === 'acquisition' && sample.cursorDate);
    const firstReceiptMs = currentReceipts[0]?.postMs ?? null;
    const profile = {
      timingProfile: RUN_TIMING_PROFILE,
      selectedDays: 30,
      backingHistoryDays: BACKING_HISTORY_DAYS,
      source: sensorsService.historySource,
      probeCount: PROBES.length,
      cadenceMinutes: CADENCE_MS / 60000,
      seededEvents: rowsSeeded,
      historyPages: metrics.pages,
      canonicalRowsRead: metrics.canonicalRows,
      v10RequestOpens: metrics.opens,
      v10RequestCloses: metrics.closes,
      v10QuickChecks: metrics.quickChecks,
      v10ForeignKeyChecks: metrics.foreignKeyChecks,
      v10QuickCheckMs: Number(metrics.quickCheckMs.toFixed(1)),
      v10ForeignKeyCheckMs: Number(metrics.foreignKeyCheckMs.toFixed(1)),
      progressSamples: currentReceipts.length,
      progressTimeouts: timeouts.length,
      progressRequestsAfterPost: measuredRequests.length,
      successfulProgressRequests: successfulProgressRequests.length,
      successfulProgressRequestDurationsMs: successfulProgressRequests.map(sample => Number(sample.requestMs.toFixed(1))),
      maximumSuccessfulProgressRequestMs: Number(maximumSuccessfulProgressRequestMs.toFixed(1)),
      firstCurrentReceiptMs: firstReceiptMs,
      maximumCurrentReceiptGapMs: Number(maximumReceiptGapMs.toFixed(1)),
      currentPhases: phases,
      producerPhases,
      cursorSamples: cursorReceipts.length,
      savedReportBytes: Buffer.byteLength(postBody.report?.markdown || ''),
      reportPeriodDays: postBody.report?.period?.timeframe,
      latestStatus: latestBody.status,
      latestReportId: latestBody.report_id,
      finalProgressStatus: savedProgress.status,
      totalGenerationMs: Number((postFinishedAt - measuredPostStartedAt).toFixed(1))
    };
    // Preserve timing evidence when a deliberately falsifiable acceptance assertion is red.
    console.info(`REPORT_V10_PROGRESS_PROFILE ${JSON.stringify(profile)}`);

    expect(postResponse.status).toBe(200);
    expect(postBody.status).toBe('saved');
    expect(postBody.report_id).toBe(OBSERVED_REPORT_ID);
    expect(latestResponse.status).toBe(200);
    expect(latestBody.status).toBe('saved');
    expect(latestBody.report_id).toBe(OBSERVED_REPORT_ID);
    expect(savedProgressResponse.status).toBe(200);
    expect(savedProgress).toMatchObject({
      contract_version: 'keeper-report-progress-v2',
      scope: { id: TERRARIUM_ID, kind: 'enclosure' },
      report_id: OBSERVED_REPORT_ID,
      status: 'saved'
    });
    expect(savedProgress).not.toHaveProperty('pct');
    expect(postBody.report.period.timeframe).toBe(30);
    expect(postBody.report.sections).toHaveLength(11);
    expect(postBody.report.sections.map(section => section.key)).toEqual(REPORT_SECTION_KEYS);
    expect(postBody.report.sections.every(section => typeof section.markdown === 'string')).toBe(true);
    expect(postBody.report.markdown).toContain('Sensor Data Evidence Report');
    expect(postBody.report.markdown).toContain('### Environmental Target Ranges');
    expect(postBody.report.markdown).toContain('### Environmental Systems & Timers');
    expect(Buffer.byteLength(postBody.report.markdown)).toBeGreaterThan(10000);
    expect(postBody.report.sections.find(section => section.key === 'targets').records.length).toBeGreaterThan(0);
    expect(postBody.report.sections.find(section => section.key === 'schedules').records.length).toBeGreaterThan(0);
    expect(metrics.pages).toBeGreaterThan(10);
    expect(metrics.canonicalRows).toBeGreaterThan(50000);
    expect(metrics.opens).toBeGreaterThan(0);
    expect(metrics.opens).toBe(metrics.closes);
    expect(metrics.quickChecks).toBe(metrics.opens);
    expect(metrics.foreignKeyChecks).toBe(metrics.opens);
    expect(currentReceipts.length).toBeGreaterThan(1);
    expect(cursorReceipts.length).toBeGreaterThan(0);
    expect(phases).toContain('acquisition');
    // HTTP polling can miss a short-lived checkpoint between requests. Verify
    // phase publication directly and retain the independent HTTP liveness checks.
    expect(producerPhases).toContain('calculation');
    expect(phases.every(phase => producerPhases.includes(phase))).toBe(true);
    expect(currentPercentages.length).toBeGreaterThan(1);
    expect(currentPercentages.every((pct, index) => index === 0 || pct >= currentPercentages[index - 1])).toBe(true);
    expect(currentPercentages.every(pct => pct >= 0 && pct < 100)).toBe(true);
    if (RUN_TIMING_PROFILE) {
      expect(timeouts).toHaveLength(0);
      expect(measuredRequests.length).toBeGreaterThan(0);
      expect(successfulProgressRequests.length).toBeGreaterThan(0);
      expect(successfulProgressRequests.length).toBe(measuredRequests.length);
      expect(maximumSuccessfulProgressRequestMs).toBeLessThan(2000);
      expect(firstReceiptMs).not.toBeNull();
      expect(firstReceiptMs).toBeLessThanOrEqual(3500);
      expect(maximumReceiptGapMs).toBeLessThanOrEqual(3500);
    }
    await sampler.terminate();
    sampler = null;

    if (RUN_TIMING_PROFILE && BACKING_HISTORY_DAYS === 32) {
      // Sensitivity control: delay one real V10 quick_check without bypassing it.
      // This proves the independent sampler sees an event-loop stall at the candidate seam;
      // it is not evidence that this injected stall caused the Owner's field observation.
      resetMetrics(metrics);
      metrics.stallNextQuickCheckMs = 2500;
      sampler = createProgressSampler({
        url: reportUrl(baseURL, '/api/reports/progress', 'synthetic-server-v10-stall'),
        scopeId: TERRARIUM_ID,
        reportId: 'synthetic-server-v10-stall',
        intervalMs: 250,
        deadlineMs: 2000
      });
      await sampler.ready;
      await sampler.markPostIssued();
      const sensitivityResponse = await postReport(baseURL, 'synthetic-server-v10-stall');
      const sensitivitySamples = await sampler.stop();
      const sensitivityBody = await sensitivityResponse.json();
      expect(metrics.injectedStalls).toBe(1);
      expect(metrics.injectedStallMs).toBeGreaterThanOrEqual(2500);
      expect(sensitivitySamples.some(sample => sample.error === 'timeout' && sample.requestPostMs >= 0)).toBe(true);
      expect(sensitivityResponse.status).toBe(200);
      expect(sensitivityBody.status).toBe('saved');
      expect(sensitivityBody.report_id).toBe('synthetic-server-v10-stall');
      console.info(`REPORT_V10_PROGRESS_SENSITIVITY ${JSON.stringify({
        scenario: 'one controlled 2500ms post-quick-check main-thread stall',
        injectedStalls: metrics.injectedStalls,
        injectedStallMs: Number(metrics.injectedStallMs.toFixed(1)),
        measuredProgressTimeouts: sensitivitySamples.filter(sample => sample.error === 'timeout' && sample.requestPostMs >= 0).length
      })}`);
    }
  } finally {
    if (sampler) await sampler.terminate();
    if (server?.listening) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    try { if (mainDb?.open) mainDb.close(); } catch (_) {}
    try { group?.close?.(); } catch (_) {}
    if (v9Fixture?.tempDir) fs.rmSync(v9Fixture.tempDir, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 600000);
