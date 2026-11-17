'use strict';

async function measureReportRequest(request, now) {
  const startedAt = now();
  const response = await request();
  return { response, reportRequestMs: now() - startedAt };
}

function livenessTimingMetrics(fixtureSetupMs, reportRequestMs) {
  return {
    fixtureSetupMs: Number.isFinite(fixtureSetupMs) && fixtureSetupMs >= 0 ? Number(fixtureSetupMs.toFixed(1)) : null,
    reportRequestMs: Number.isFinite(reportRequestMs) && reportRequestMs >= 0 ? Number(reportRequestMs.toFixed(1)) : null,
    unit: 'ms'
  };
}

module.exports = { livenessTimingMetrics, measureReportRequest };
