'use strict';

// Counts and memory sizes only. Heap snapshots are deliberately excluded: they
// would persist the operation's transient passphrase and derived-key material.
function installMemoryObservation(currentStage) {
  const saved = { alloc: Buffer.alloc, allocUnsafe: Buffer.allocUnsafe, allocUnsafeSlow: Buffer.allocUnsafeSlow };
  const checkpoints = [], allocations = {};
  let observing = false;
  function record(stage) {
    if (checkpoints.length >= 128) return;
    const memory = process.memoryUsage();
    checkpoints.push({ stage, rss: memory.rss, heapUsed: memory.heapUsed, heapTotal: memory.heapTotal,
      external: memory.external, arrayBuffers: memory.arrayBuffers, maxRssBytes: process.resourceUsage().maxRSS * 1024 });
  }
  for (const [name, original] of Object.entries(saved)) {
    Buffer[name] = function (size, ...args) {
      const buffer = original.call(Buffer, size, ...args);
      if (!observing && Number.isSafeInteger(size) && size >= 1024 * 1024) {
        observing = true;
        try {
          const stack = String(new Error().stack);
          const role = /\b(readBufferInChunks|restoredFileMatches|preparedRestoreFile|readBuffer|writeOne)\b/.exec(stack)?.[1] || 'other';
          const stage = currentStage(), key = `${stage}:${role}`;
          const count = allocations[key] || { count: 0, bytes: 0, maxAllocationBytes: 0 };
          count.count += 1; count.bytes += size; count.maxAllocationBytes = Math.max(count.maxAllocationBytes, size);
          allocations[key] = count;
          record(`${stage}:${role}:${name}`);
        } finally { observing = false; }
      }
      return buffer;
    };
  }
  return { record, report: () => ({ checkpoints: checkpoints.map(row => ({ ...row })),
    largeBufferAllocations: Object.fromEntries(Object.entries(allocations).map(([key, value]) => [key, { ...value }])),
    units: 'bytes; arrayBuffers is included in external and must not be added to it' }),
  restore() { Object.assign(Buffer, saved); } };
}

function finalFailureMeasurements(error, finalFd, { maxRssBytes, httpServersSettled, rssLimitBytes, fdLimit }) {
  const baseline = error.measurements?.fdBaseline;
  const peakNodeRssBytes = Math.max(error.measurements?.peakNodeRssBytes || 0, maxRssBytes);
  const peakFdSample = error.measurements?.peakFdSample;
  return { diagnosticCode: error.code, intentionalFailureObserved: error.code === 'C06B_INTENTIONAL_POST_CANCEL_FAILURE',
    httpServersSettled, fdBaseline: baseline, fdEnd: finalFd,
    fdEndEqualsBaseline: Number.isSafeInteger(baseline) && finalFd === baseline,
    peakNodeRssBytes, peakFdSample, finalKernelMaxRssBytes: maxRssBytes,
    resourceBudgetsSatisfied: Number.isSafeInteger(maxRssBytes) && maxRssBytes > 0 && peakNodeRssBytes <= rssLimitBytes &&
      Number.isSafeInteger(peakFdSample) && peakFdSample <= fdLimit };
}

module.exports = { installMemoryObservation, finalFailureMeasurements };
