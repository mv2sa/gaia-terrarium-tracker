'use strict';

const {
  createProgressSampler,
  reportUrl,
  postReport,
  evaluateProgressPredicate
} = require('../helpers/report-v10-liveness-fixture');
const { createIsolatedLivenessHarness: createLivenessHarness } = require('../helpers/report-liveness-server');

describe('Reports liveness sensitivity profile (serial strict validation lane for #983)', () => {
  jest.setTimeout(600000);

  test('Deliberate failure-sensitivity control demonstrates falsifiable acceptance predicate', async () => {
    // Sub-case A: Controlled >2s MAIN thread stall makes same acceptance predicate RED
    const stallHarness = await createLivenessHarness({
      backingHistoryDays: 14,
      cadenceMs: 15 * 60000,
      denseBaseline: false,
      priorSlot: 'absent',
      useRealExecutor: false // Run inline on main thread to demonstrate sensitivity to main thread stall
    });

    let stallSampler = null;
    try {
      stallHarness.metrics.stallNextQuickCheckMs = 2500;
      stallSampler = createProgressSampler({
        url: reportUrl(stallHarness.baseURL, '/api/reports/progress', 'liveness-stall-control'),
        scopeId: stallHarness.terrariumId,
        reportId: 'liveness-stall-control',
        intervalMs: 250,
        deadlineMs: 2000
      });

      await stallSampler.ready;
      await stallSampler.markPostIssued();
      const stallResponse = await postReport(stallHarness.baseURL, {
        reportId: 'liveness-stall-control',
        timeframe: '14'
      });
      const stallSamples = await stallSampler.stop();
      const stallBody = await stallResponse.json();

      expect(stallHarness.metrics.injectedStalls).toBe(1);
      expect(stallHarness.metrics.injectedStallMs).toBeGreaterThanOrEqual(2500);
      expect(stallResponse.status).toBe(200);
      expect(stallBody.status).toBe('saved');

      const stallPredicate = evaluateProgressPredicate(stallSamples, {
        maxFirstReceiptMs: 3500,
        maxReceiptGapMs: 3500,
        maxGetMs: 2000
      });

      console.info('REPORT_LIVENESS_SENSITIVITY_CONTROL', JSON.stringify({
        scenario: 'controlled >2s main-thread stall makes predicate RED',
        injectedStalls: stallHarness.metrics.injectedStalls,
        injectedStallMs: Number(stallHarness.metrics.injectedStallMs.toFixed(1)),
        measuredProgressTimeouts: stallPredicate.metrics.timeoutCount,
        predicatePassed: stallPredicate.passed,
        failures: stallPredicate.failures
      }));

      // Verifies deliberate sensitivity: main-thread stall triggers predicate failure
      expect(stallPredicate.passed).toBe(false);
      expect(stallPredicate.failures.length).toBeGreaterThan(0);
      expect(stallPredicate.metrics.timeoutCount).toBeGreaterThan(0);
    } finally {
      if (stallSampler) await stallSampler.terminate();
      await stallHarness.cleanup();
    }

    // Sub-case B: Real supervised worker off-process block leaves GET responsive
    const offprocessHarness = await createLivenessHarness({
      backingHistoryDays: 32,
      cadenceMs: 5 * 60000,
      denseBaseline: true,
      priorSlot: 'absent'
    });

    let responsiveSampler = null;
    try {
      const reportId = 'offprocess-responsive';
      responsiveSampler = createProgressSampler({
        url: reportUrl(offprocessHarness.baseURL, '/api/reports/progress', reportId),
        scopeId: offprocessHarness.terrariumId,
        reportId,
        intervalMs: 250,
        deadlineMs: 2000
      });

      await responsiveSampler.ready;
      await responsiveSampler.markPostIssued();
      const offprocessResponse = await postReport(offprocessHarness.baseURL, {
        reportId,
        timeframe: '30'
      });
      const responsiveSamples = await responsiveSampler.stop();
      const offprocessBody = await offprocessResponse.json();

      const measured = responsiveSamples.filter(s => s.statusCode === 200 && s.valid === true);
      const maxMs = Math.max(0, ...measured.map(s => s.requestMs));
      const timeouts = responsiveSamples.filter(s => s.error === 'timeout');

      console.info('REPORT_LIVENESS_OFFPROCESS_CONTROL', JSON.stringify({
        scenario: 'supervised child worker execution leaves main HTTP GET responsive',
        forkCount: offprocessHarness.tracking.forkCount,
        measuredGetCount: measured.length,
        timeouts: timeouts.length,
        maxRequestMs: Number(maxMs.toFixed(1)),
        status: offprocessBody.status,
        responseCode: offprocessBody.code || null,
        childExits: offprocessHarness.tracking.exits
      }));

      expect(offprocessResponse.status).toBe(200);
      expect(offprocessBody.status).toBe('saved');
      expect(offprocessHarness.tracking.forkCount).toBeGreaterThanOrEqual(1);
      expect(offprocessHarness.tracking.childPids[0]).not.toBe(process.pid);
      expect(timeouts).toHaveLength(0);
      expect(measured.length).toBeGreaterThan(0);
      expect(maxMs).toBeLessThan(2000);
    } finally {
      if (responsiveSampler) await responsiveSampler.terminate();
      await offprocessHarness.cleanup();
    }
  });
});
