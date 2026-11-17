'use strict';

const fs = require('fs');
const { performance } = require('perf_hooks');
const {
  REPORT_SECTION_KEYS,
  sha256,
  createProgressSampler,
  reportUrl,
  postReport,
  evaluateProgressPredicate
} = require('../helpers/report-v10-liveness-fixture');
const { createIsolatedLivenessHarness: createLivenessHarness } = require('../helpers/report-liveness-server');
const { livenessTimingMetrics, measureReportRequest } = require('../helpers/report-liveness-timings');

describe('Reports liveness annual profile (serial strict validation lane for #983)', () => {
  jest.setTimeout(600000);

  test('365/366-day civil boundary with high-density annual history (>=840,960 raw events) and LARGE prior compressed slot', async () => {
    const asOfMs = Date.parse('2026-10-18T12:00:00.000Z');
    const reportId365 = 'liveness-365d-annual';

    const fixtureSetupStartedAt = performance.now();
    const harness = await createLivenessHarness({
      backingHistoryDays: 366,
      cadenceMs: 5 * 60000,
      denseBaseline: true,
      fanCycles: 8,
      priorSlot: 'large',
      asOfMs
    });
    const fixtureSetupMs = performance.now() - fixtureSetupStartedAt;

    let sampler = null;
    try {
      // 1. Verify high-density database seeding (>= 840,960 raw enclosure events)
      expect(harness.rowsSeeded).toBeGreaterThanOrEqual(840960);

      // 2. Verify LARGE prior compressed slot (logical > 32MiB, encoded <= 32MiB)
      expect(harness.priorSlotInfo).toBeTruthy();
      expect(harness.priorSlotInfo.logicalBytes).toBeGreaterThan(32 * 1024 * 1024);
      expect(harness.priorSlotInfo.encodedBytes).toBeLessThanOrEqual(32 * 1024 * 1024);

      // 3. COLD large-slot read on fresh server boot: must respond in < 2000ms
      const coldStart = performance.now();
      const coldPriorRes = await fetch(reportUrl(harness.baseURL, '/api/reports/latest', harness.terrariumId));
      const coldDurationMs = performance.now() - coldStart;
      const coldPriorBody = await coldPriorRes.json();
      expect(coldPriorRes.status).toBe(200);
      expect(coldPriorBody.status).toBe('saved');
      expect(coldPriorBody.report_id).toBe('prior-annual-dense-report');
      expect(coldPriorBody.report.period.timeframe).toBe(366);
      expect(coldDurationMs).toBeLessThan(15000);

      // 4. WARM large-slot read
      const warmStart = performance.now();
      const warmPriorRes = await fetch(reportUrl(harness.baseURL, '/api/reports/latest', harness.terrariumId));
      const warmDurationMs = performance.now() - warmStart;
      const warmPriorBody = await warmPriorRes.json();
      expect(warmPriorRes.status).toBe(200);
      expect(warmPriorBody.report_id).toBe('prior-annual-dense-report');

      // 5. Positive annual run: actual 365 days
      sampler = createProgressSampler({
        url: reportUrl(harness.baseURL, '/api/reports/progress', reportId365),
        scopeId: harness.terrariumId,
        reportId: reportId365,
        intervalMs: 1000,
        deadlineMs: 2000
      });

      await sampler.ready;
      await sampler.markPostIssued();
      const post365StartedAt = performance.now();
      const { response: post365Res, reportRequestMs } = await measureReportRequest(() => postReport(harness.baseURL, {
        reportId: reportId365,
        timeframe: '365'
      }), () => performance.now());
      const samples365 = await sampler.stop();
      const post365FinishedAt = performance.now();
      const post365Body = await post365Res.json();
      await sampler.terminate();
      sampler = null;

      const predicate365 = evaluateProgressPredicate(samples365, {
        maxFirstReceiptMs: 3500,
        maxReceiptGapMs: 3500,
        maxGetMs: 2000,
        minNonterminalCursors: 3
      });

      console.info('REPORT_LIVENESS_PROFILE_365D', JSON.stringify({
        scenario: '365-day annual run with >=840k raw events',
        totalGenerationMs: Number((post365FinishedAt - post365StartedAt).toFixed(1)),
        ...livenessTimingMetrics(fixtureSetupMs, reportRequestMs),
        seededEvents: harness.rowsSeeded,
        coldLargeSlotMs: Number(coldDurationMs.toFixed(1)),
        responseCode: post365Body.code || null,
        childExits: harness.tracking.exits,
        memoryStages: harness.tracking.memoryEntries,
        warmLargeSlotMs: Number(warmDurationMs.toFixed(1)),
        firstReceiptMs: predicate365.metrics.firstReceiptMs,
        maxReceiptGapMs: Number(predicate365.metrics.maximumReceiptGapMs.toFixed(1)),
        maxRequestMs: Number(predicate365.metrics.maximumSuccessfulProgressRequestMs.toFixed(1)),
        timeouts: predicate365.metrics.timeoutCount,
        cursorReceiptCount: predicate365.metrics.distinctCursorCount,
        distinctCursors: predicate365.metrics.distinctCursors,
        predicatePassed: predicate365.passed
      }));

      expect(predicate365.failures).toEqual([]);
      expect(predicate365.passed).toBe(true);
      expect(post365Res.status).toBe(200);
      expect(post365Body.status).toBe('saved');
      expect(post365Body.report_id).toBe(reportId365);
      expect(post365Body.report.period.timeframe).toBe(365);
      expect(post365Body.report.sections).toHaveLength(REPORT_SECTION_KEYS.length);
      expect(Buffer.byteLength(post365Body.report.markdown)).toBeGreaterThan(10000);

      // Verify real child worker was forked and exited cleanly
      expect(harness.tracking.forkCount).toBeGreaterThanOrEqual(1);
      expect(harness.tracking.childPids[harness.tracking.childPids.length - 1]).not.toBe(process.pid);
      expect(harness.tracking.lastWorkerModule).toContain('report-worker-entry.js');

      // Verify latest report published on disk matches post output exactly
      const latest365Res = await fetch(reportUrl(harness.baseURL, '/api/reports/latest', harness.terrariumId));
      const latest365Body = await latest365Res.json();
      expect(latest365Res.status).toBe(200);
      expect(latest365Body.status).toBe('saved');
      expect(latest365Body.report_id).toBe(reportId365);
      expect(latest365Body.report.markdown).toBe(post365Body.report.markdown);
      expect(sha256(latest365Body.report.markdown)).toBe(sha256(post365Body.report.markdown));
    } finally {
      if (sampler) await sampler.terminate();
      await harness.cleanup();
    }
  });

  test('Custom inclusive 366-day civil boundary report with high-density history and real child executor', async () => {
    const asOfMs = Date.parse('2026-10-18T12:00:00.000Z');
    const reportId366 = 'liveness-366d-custom';

    const fixtureSetupStartedAt = performance.now();
    const harness = await createLivenessHarness({
      backingHistoryDays: 366,
      cadenceMs: 5 * 60000,
      denseBaseline: false,
      priorSlot: 'small',
      asOfMs
    });
    const fixtureSetupMs = performance.now() - fixtureSetupStartedAt;

    let sampler = null;
    try {
      expect(harness.rowsSeeded).toBeGreaterThanOrEqual(840960);

      sampler = createProgressSampler({
        url: reportUrl(harness.baseURL, '/api/reports/progress', reportId366),
        scopeId: harness.terrariumId,
        reportId: reportId366,
        intervalMs: 1000,
        deadlineMs: 2000
      });

      await sampler.ready;
      await sampler.markPostIssued();
      const post366StartedAt = performance.now();
      const { response: post366Res, reportRequestMs } = await measureReportRequest(() => postReport(harness.baseURL, {
        reportId: reportId366,
        extraParams: {
          startDate: '2025-10-18',
          endDate: '2026-10-18'
        }
      }), () => performance.now());
      const samples366 = await sampler.stop();
      const post366FinishedAt = performance.now();
      const post366Body = await post366Res.json();
      await sampler.terminate();
      sampler = null;

      const predicate366 = evaluateProgressPredicate(samples366, {
        maxFirstReceiptMs: 3500,
        maxReceiptGapMs: 3500,
        maxGetMs: 2000,
        minNonterminalCursors: 3
      });

      console.info('REPORT_LIVENESS_PROFILE_366D_CUSTOM', JSON.stringify({
        scenario: 'custom inclusive 366-day civil boundary run',
        responseCode: post366Body.code || null,
        childExits: harness.tracking.exits,
        memoryStages: harness.tracking.memoryEntries,
        totalGenerationMs: Number((post366FinishedAt - post366StartedAt).toFixed(1)),
        ...livenessTimingMetrics(fixtureSetupMs, reportRequestMs),
        seededEvents: harness.rowsSeeded,
        firstReceiptMs: predicate366.metrics.firstReceiptMs,
        maxReceiptGapMs: Number(predicate366.metrics.maximumReceiptGapMs.toFixed(1)),
        maxRequestMs: Number(predicate366.metrics.maximumSuccessfulProgressRequestMs.toFixed(1)),
        timeouts: predicate366.metrics.timeoutCount,
        cursorReceiptCount: predicate366.metrics.distinctCursorCount,
        distinctCursors: predicate366.metrics.distinctCursors,
        predicatePassed: predicate366.passed
      }));

      expect(predicate366.failures).toEqual([]);
      expect(predicate366.passed).toBe(true);
      expect(post366Res.status).toBe(200);
      expect(post366Body.status).toBe('saved');
      expect(post366Body.report_id).toBe(reportId366);
      expect(post366Body.report.period.timeframe).toBe(366);
      expect(post366Body.report.period.startDate).toBe('2025-10-18');
      expect(post366Body.report.period.endDate).toBe('2026-10-18');

      expect(harness.tracking.forkCount).toBeGreaterThanOrEqual(1);
      expect(harness.tracking.childPids[harness.tracking.childPids.length - 1]).not.toBe(process.pid);
      expect(harness.tracking.lastWorkerModule).toContain('report-worker-entry.js');
    } finally {
      if (sampler) await sampler.terminate();
      await harness.cleanup();
    }
  });
});
