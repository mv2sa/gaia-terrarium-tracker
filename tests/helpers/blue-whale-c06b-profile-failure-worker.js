'use strict';

const { qualifyRestoreJob, waitForFdBaseline } = require('./blue-whale-c06b-worker');
const { ownedLoopbackCount } = require('./blue-whale-c06b-profile-http');
const { finalFailureMeasurements } = require('./blue-whale-c06b-profile-memory');
const { BUDGETS } = require('./blue-whale-c05b');

// Fixed test-owned bootstrap. Neither CLI input nor a request selects the
// failure point; it is always after the actual HTTP cancellation proof.
if (require.main === module) {
  const [id, artifactRoot, workspace] = process.argv.slice(2);
  const finish = measurements => {
    process.exitCode = 1;
    process.send({ id, passed: false, code: 'C05_WORKER_REJECTED', measurements }, () => process.disconnect());
  };
  qualifyRestoreJob(id, artifactRoot, workspace, { injectPostCancellationFailure: true }).then(
    () => finish({ diagnosticCode: 'C06B_FAILURE_INJECTION_NOT_TRIGGERED' }),
    async error => {
      const baseline = error.measurements?.fdBaseline;
      const finalFd = Number.isSafeInteger(baseline) ? await waitForFdBaseline(baseline) : null;
      finish(finalFailureMeasurements(error, finalFd, { maxRssBytes: process.resourceUsage().maxRSS * 1024,
        httpServersSettled: ownedLoopbackCount() === 0, rssLimitBytes: BUDGETS.nodeRssBytes,
        fdLimit: BUDGETS.fileDescriptors }));
    }
  );
}
