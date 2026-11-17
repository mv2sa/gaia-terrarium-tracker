'use strict';

const { livenessTimingMetrics, measureReportRequest } = require('./helpers/report-liveness-timings');

test('liveness metrics distinguish fixture setup from report request duration in milliseconds', () => {
  expect(livenessTimingMetrics(1234.56, 987.66)).toEqual({
    fixtureSetupMs: 1234.6, reportRequestMs: 987.7, unit: 'ms'
  });
  expect(livenessTimingMetrics(null, NaN)).toEqual({
    fixtureSetupMs: null, reportRequestMs: null, unit: 'ms'
  });
});

test('request timing ends at response completion and excludes delayed sampler teardown', async () => {
  let clock = 100;
  const response = { ok: true };
  const { response: observed, reportRequestMs } = await measureReportRequest(async () => {
    clock += 25;
    return response;
  }, () => clock);
  const sampler = { stop: async () => { clock += 2000; } };
  await sampler.stop();
  expect(observed).toBe(response);
  expect(reportRequestMs).toBe(25);
  expect(clock - 100).toBe(2025);
  expect(livenessTimingMetrics(3, reportRequestMs).reportRequestMs).toBe(25);
});
