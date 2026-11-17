'use strict';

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

describe('Reports liveness profile (serial strict validation lane for #983)', () => {
  jest.setTimeout(600000);

  test('Fast small report (14-day history, absent prior slot) allows validated saved without artificial delay', async () => {
    const reportId = 'liveness-14d-fast';
    const fixtureSetupStartedAt = performance.now();
    const harness = await createLivenessHarness({
      backingHistoryDays: 14,
      cadenceMs: 15 * 60000,
      denseBaseline: false,
      priorSlot: 'absent'
    });
    const fixtureSetupMs = performance.now() - fixtureSetupStartedAt;

    let sampler = null;
    try {
      sampler = createProgressSampler({
        url: reportUrl(harness.baseURL, '/api/reports/progress', reportId),
        scopeId: harness.terrariumId,
        reportId,
        intervalMs: 1000,
        deadlineMs: 2000
      });

      await sampler.ready;
      await sampler.markPostIssued();
      const postStartedAt = performance.now();
      const { response: postResponse, reportRequestMs } = await measureReportRequest(() => postReport(harness.baseURL, {
        reportId,
        timeframe: '14'
      }), () => performance.now());
      const samples = await sampler.stop();
      const postFinishedAt = performance.now();
      const postBody = await postResponse.json();

      const latestResponse = await fetch(reportUrl(harness.baseURL, '/api/reports/latest', harness.terrariumId));
      const latestBody = await latestResponse.json();
      const savedProgressResponse = await fetch(reportUrl(harness.baseURL, '/api/reports/progress', reportId));
      const savedProgress = await savedProgressResponse.json();

      const measuredRequests = samples.filter(s => s.requestPostMs !== null && s.requestPostMs >= 0);
      const timeouts = measuredRequests.filter(s => s.error === 'timeout');
      const successfulRequests = measuredRequests.filter(s => s.statusCode === 200 && s.valid === true && !s.error);
      const maxRequestMs = Math.max(0, ...successfulRequests.map(s => s.requestMs));

      console.info('REPORT_LIVENESS_PROFILE_14D', JSON.stringify({
        scenario: '14-day fast small report',
        totalGenerationMs: Number((postFinishedAt - postStartedAt).toFixed(1)),
        ...livenessTimingMetrics(fixtureSetupMs, reportRequestMs),
        samplesCount: samples.length,
        measuredRequests: measuredRequests.length,
        timeouts: timeouts.length,
        maxRequestMs: Number(maxRequestMs.toFixed(1)),
        savedStatus: postBody.status,
        reportId: postBody.report_id
      }));

      expect(postResponse.status).toBe(200);
      expect(postBody.status).toBe('saved');
      expect(postBody.report_id).toBe(reportId);
      expect(postBody.report.period.timeframe).toBe(14);
      expect(postBody.report.sections).toHaveLength(REPORT_SECTION_KEYS.length);
      expect(Buffer.byteLength(postBody.report.markdown)).toBeGreaterThan(1000);

      expect(latestResponse.status).toBe(200);
      expect(latestBody.status).toBe('saved');
      expect(latestBody.report_id).toBe(reportId);
      expect(latestBody.report.markdown).toBe(postBody.report.markdown);

      expect(savedProgress.status).toBe('saved');
      expect(savedProgress.report_id).toBe(reportId);
      expect(savedProgress).not.toHaveProperty('pct');

      expect(timeouts).toHaveLength(0);
      expect(maxRequestMs).toBeLessThan(2000);

      expect(harness.tracking.forkCount).toBeGreaterThanOrEqual(1);
      expect(harness.tracking.childPids[0]).not.toBe(process.pid);
      expect(harness.tracking.lastWorkerModule).toContain('report-worker-entry.js');
    } finally {
      if (sampler) await sampler.terminate();
      await harness.cleanup();
    }
  });

  test('30-day dense V10 server-history report verifies early acquisition liveness and >=3 distinct cursor checkpoints', async () => {
    const reportId = 'liveness-30d-dense';
    const samplerIntervalMs = 250;
    const fixtureSetupStartedAt = performance.now();
    const harness = await createLivenessHarness({
      backingHistoryDays: 32,
      cadenceMs: 5 * 60000,
      denseBaseline: true,
      fanCycles: 8,
      priorSlot: 'absent'
    });
    const fixtureSetupMs = performance.now() - fixtureSetupStartedAt;

    let sampler = null;
    try {
      sampler = createProgressSampler({
        url: reportUrl(harness.baseURL, '/api/reports/progress', reportId),
        scopeId: harness.terrariumId,
        reportId,
        intervalMs: samplerIntervalMs,
        deadlineMs: 2000
      });

      await sampler.ready;
      await sampler.markPostIssued();
      const postStartedAt = performance.now();
      const { response: postResponse, reportRequestMs } = await measureReportRequest(() => postReport(harness.baseURL, {
        reportId,
        timeframe: '30'
      }), () => performance.now());
      const samples = await sampler.stop();
      const postFinishedAt = performance.now();
      const postBody = await postResponse.json();

      const latestResponse = await fetch(reportUrl(harness.baseURL, '/api/reports/latest', harness.terrariumId));
      const latestBody = await latestResponse.json();
      const savedProgressResponse = await fetch(reportUrl(harness.baseURL, '/api/reports/progress', reportId));
      const savedProgress = await savedProgressResponse.json();

      const currentReceipts = samples.filter(s => s.valid && s.status === 'generating' && s.postMs !== null);
      const phases = [...new Set(currentReceipts.map(s => s.stage).filter(Boolean))];
      const producerCheckpoints = harness.tracking.progressEntries;
      const producerCursors = [...new Set(harness.tracking.progressEntries.filter(c => c.stage === 'acquisition' && typeof c.cursor_date === 'string').map(c => c.cursor_date))];
      const producerPhases = [...new Set(producerCheckpoints.map(checkpoint => checkpoint.stage))];
      const cursorReceipts = currentReceipts.filter(s => s.stage === 'acquisition' && s.cursorDate);
      const distinctCursors = [...new Set(cursorReceipts.map(s => s.cursorDate))];
      const measuredRequests = samples.filter(s => s.requestPostMs !== null && s.requestPostMs >= 0);
      const timeouts = measuredRequests.filter(s => s.error === 'timeout');
      const successfulRequests = measuredRequests.filter(s => s.statusCode === 200 && s.valid === true && !s.error);
      const maxRequestMs = Math.max(0, ...successfulRequests.map(s => s.requestMs));
      const receiptGaps = currentReceipts.slice(1).map((s, idx) => s.postMs - currentReceipts[idx].postMs);
      const maxReceiptGapMs = Math.max(0, ...receiptGaps);
      const firstReceiptMs = currentReceipts[0]?.postMs ?? null;

      const predicate = evaluateProgressPredicate(samples, {
        maxFirstReceiptMs: 3500,
        maxReceiptGapMs: 3500,
        maxGetMs: 2000,
        minNonterminalCursors: 3
      });

      console.info('REPORT_LIVENESS_PROFILE_30D', JSON.stringify({
        scenario: '30-day dense history report',
        totalGenerationMs: Number((postFinishedAt - postStartedAt).toFixed(1)),
        ...livenessTimingMetrics(fixtureSetupMs, reportRequestMs),
        seededEvents: harness.rowsSeeded,
        firstReceiptMs,
        maxReceiptGapMs: Number(maxReceiptGapMs.toFixed(1)),
        maxRequestMs: Number(maxRequestMs.toFixed(1)),
        timeouts: timeouts.length,
        currentReceiptCount: currentReceipts.length,
        phases,
        producerPhases,
        producerDistinctCursorCount: producerCursors.length,
        samplerIntervalMs,
        distinctCursorCount: distinctCursors.length,
        distinctCursors,
        predicatePassed: predicate.passed,
        predicateFailures: predicate.failures
      }));

      expect(predicate.failures).toEqual([]);
      expect(predicate.passed).toBe(true);

      expect(postResponse.status).toBe(200);
      expect(postBody.status).toBe('saved');
      expect(postBody.report_id).toBe(reportId);
      expect(postBody.report.period.timeframe).toBe(30);
      expect(postBody.report.sections).toHaveLength(REPORT_SECTION_KEYS.length);
      expect(postBody.report.sections.map(s => s.key)).toEqual(REPORT_SECTION_KEYS);
      expect(Buffer.byteLength(postBody.report.markdown)).toBeGreaterThan(10000);

      expect(latestResponse.status).toBe(200);
      expect(latestBody.status).toBe('saved');
      expect(latestBody.report_id).toBe(reportId);
      expect(latestBody.report.markdown).toBe(postBody.report.markdown);
      expect(sha256(latestBody.report.markdown)).toBe(sha256(postBody.report.markdown));

      expect(savedProgress.status).toBe('saved');
      expect(savedProgress.report_id).toBe(reportId);
      expect(savedProgress).not.toHaveProperty('pct');

      expect(phases).toContain('acquisition');
      // Dense 30/90-day qualification samples at 250ms to observe short phases.
      // Annual profiles retain the browser's ~1s cadence; real work is not slowed.
      expect(producerPhases).toEqual(['acquisition', 'calculation', 'assembly']);
      expect(phases.every(phase => producerPhases.includes(phase))).toBe(true);
      expect(producerCheckpoints.findIndex(checkpoint => checkpoint.stage === 'calculation'))
        .toBeGreaterThan(producerCheckpoints.findLastIndex(checkpoint => checkpoint.stage === 'acquisition'));
      expect(cursorReceipts.length).toBeGreaterThanOrEqual(3);
      expect(distinctCursors.length).toBeGreaterThanOrEqual(3);
      expect(producerCursors.length).toBeGreaterThanOrEqual(3);
      expect(timeouts).toHaveLength(0);
      expect(firstReceiptMs).toBeLessThanOrEqual(3500);
      expect(maxReceiptGapMs).toBeLessThanOrEqual(3500);
      expect(maxRequestMs).toBeLessThan(2000);

      expect(harness.tracking.forkCount).toBeGreaterThanOrEqual(1);
      expect(harness.tracking.childPids[0]).not.toBe(process.pid);
      expect(harness.tracking.lastWorkerModule).toContain('report-worker-entry.js');
      expect(harness.tracking.exits[0].code).toBe(0);
    } finally {
      if (sampler) await sampler.terminate();
      await harness.cleanup();
    }
  });

  test('90-day dense schedule with 4 probes + registered reference and small prior compressed slot', async () => {
    const reportId = 'liveness-90d-reference';
    const samplerIntervalMs = 250;
    const fixtureSetupStartedAt = performance.now();
    const harness = await createLivenessHarness({
      backingHistoryDays: 90,
      cadenceMs: 15 * 60000,
      includeReference: true,
      denseBaseline: false,
      priorSlot: 'small'
    });
    const fixtureSetupMs = performance.now() - fixtureSetupStartedAt;

    let sampler = null;
    try {
      const priorResponse = await fetch(reportUrl(harness.baseURL, '/api/reports/latest', harness.terrariumId));
      const priorBody = await priorResponse.json();
      expect(priorResponse.status).toBe(200);
      expect(priorBody.status).toBe('saved');

      sampler = createProgressSampler({
        url: reportUrl(harness.baseURL, '/api/reports/progress', reportId),
        scopeId: harness.terrariumId,
        reportId,
        intervalMs: samplerIntervalMs,
        deadlineMs: 2000
      });

      await sampler.ready;
      await sampler.markPostIssued();
      const postStartedAt = performance.now();
      const { response: postResponse, reportRequestMs } = await measureReportRequest(() => postReport(harness.baseURL, {
        reportId,
        timeframe: '90'
      }), () => performance.now());
      const samples = await sampler.stop();
      const postFinishedAt = performance.now();
      const postBody = await postResponse.json();

      const latestResponse = await fetch(reportUrl(harness.baseURL, '/api/reports/latest', harness.terrariumId));
      const latestBody = await latestResponse.json();

      const currentReceipts = samples.filter(s => s.valid && s.status === 'generating' && s.postMs !== null);
      const producerCursors = [...new Set(harness.tracking.progressEntries.filter(c => c.stage === 'acquisition' && typeof c.cursor_date === 'string').map(c => c.cursor_date))];
      const cursorReceipts = currentReceipts.filter(s => s.stage === 'acquisition' && s.cursorDate);
      const distinctCursors = [...new Set(cursorReceipts.map(s => s.cursorDate))];
      const measuredRequests = samples.filter(s => s.requestPostMs !== null && s.requestPostMs >= 0);
      const timeouts = measuredRequests.filter(s => s.error === 'timeout');
      const successfulRequests = measuredRequests.filter(s => s.statusCode === 200 && s.valid === true && !s.error);
      const maxRequestMs = Math.max(0, ...successfulRequests.map(s => s.requestMs));
      const receiptGaps = currentReceipts.slice(1).map((s, idx) => s.postMs - currentReceipts[idx].postMs);
      const maxReceiptGapMs = Math.max(0, ...receiptGaps);
      const firstReceiptMs = currentReceipts[0]?.postMs ?? null;

      const predicate = evaluateProgressPredicate(samples, {
        maxFirstReceiptMs: 3500,
        maxReceiptGapMs: 3500,
        maxGetMs: 2000,
        minNonterminalCursors: 3
      });

      console.info('REPORT_LIVENESS_PROFILE_90D', JSON.stringify({
        scenario: '90-day dense schedule with reference and prior slot',
        totalGenerationMs: Number((postFinishedAt - postStartedAt).toFixed(1)),
        ...livenessTimingMetrics(fixtureSetupMs, reportRequestMs),
        seededEvents: harness.rowsSeeded,
        firstReceiptMs,
        maxReceiptGapMs: Number(maxReceiptGapMs.toFixed(1)),
        maxRequestMs: Number(maxRequestMs.toFixed(1)),
        timeouts: timeouts.length,
        cursorReceiptCount: cursorReceipts.length,
        producerDistinctCursorCount: producerCursors.length,
        samplerIntervalMs,
        distinctCursorCount: distinctCursors.length,
        distinctCursors,
        predicatePassed: predicate.passed
      }));

      expect(predicate.failures).toEqual([]);
      expect(predicate.passed).toBe(true);

      expect(postResponse.status).toBe(200);
      expect(postBody.status).toBe('saved');
      expect(postBody.report_id).toBe(reportId);
      expect(postBody.report.period.timeframe).toBe(90);

      expect(latestResponse.status).toBe(200);
      expect(latestBody.status).toBe('saved');
      expect(latestBody.report_id).toBe(reportId);
      expect(latestBody.report.markdown).toBe(postBody.report.markdown);

      expect(cursorReceipts.length).toBeGreaterThanOrEqual(3);
      expect(distinctCursors.length).toBeGreaterThanOrEqual(3);
      expect(producerCursors.length).toBeGreaterThanOrEqual(3);
      expect(timeouts).toHaveLength(0);
      expect(firstReceiptMs).toBeLessThanOrEqual(3500);
      expect(maxReceiptGapMs).toBeLessThanOrEqual(3500);
      expect(maxRequestMs).toBeLessThan(2000);

      expect(harness.tracking.forkCount).toBeGreaterThanOrEqual(1);
      expect(harness.tracking.childPids[0]).not.toBe(process.pid);
      expect(harness.tracking.lastWorkerModule).toContain('report-worker-entry.js');
    } finally {
      if (sampler) await sampler.terminate();
      await harness.cleanup();
    }
  });
});
