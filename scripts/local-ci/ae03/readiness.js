'use strict';

const { setTimeout: sleep } = require('node:timers/promises');
const { trustedDirectory } = require('../../delivery/admin-store-private');
const { validateScratchParent } = require('../candidate-snapshot');
const { assessResourceReadiness, resourceReadinessRefusal, candidateInodeEstimate } = require('../resource-readiness');

function checkReadiness({ cwd, scratchParent, candidate, estimate = candidateInodeEstimate(candidate) }) {
  trustedDirectory(cwd, { privateMode: true });
  trustedDirectory(scratchParent, { privateMode: true });
  validateScratchParent(scratchParent, { cwd, candidate, checkSpace: false });
  const readiness = assessResourceReadiness({ target: scratchParent,
    requiredBytes: candidate.accounting.bytes, requiredInodes: estimate.requiredInodes });
  const admission = readiness.admission;
  if (admission?.status === 'unknown' || admission?.status === 'unavailable') {
    throw new Error('AE03_ADMISSION_UNKNOWN');
  }
  return admission?.status === 'clear' && admission.lease === 'none' && !resourceReadinessRefusal(readiness);
}

async function waitForReadiness({ eligible, signal, candidate, ...inputs }, {
  monotonic = () => Number(process.hrtime.bigint() / 1000000n),
  check = checkReadiness,
  estimate = candidateInodeEstimate,
  delay = sleep
} = {}) {
  const sample = { ...inputs, candidate, estimate: estimate(candidate) };
  let since = null, previous = null;
  while (eligible()) {
    const ready = check(sample);
    const now = monotonic();
    if (!Number.isSafeInteger(now) || (previous !== null && now < previous)) return false;
    if (!ready || (previous !== null && now - previous > 5000)) since = null;
    previous = now;
    if (ready) {
      since ??= now;
      if (now - since >= 60000) return eligible();
    }
    try { await delay(1000, undefined, { signal }); }
    catch (error) { if (signal?.aborted) return false; throw error; }
  }
  return false;
}

module.exports = { checkReadiness, waitForReadiness };
