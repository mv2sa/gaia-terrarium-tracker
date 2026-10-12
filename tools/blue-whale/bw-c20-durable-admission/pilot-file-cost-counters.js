'use strict';

function createCostCounters() {
  return {
    logicalCountersLimited: true,
    sourceReads: { count: 0, bytes: 0 },
    sourceSeed: { count: 0, bytes: 0 },
    writes: { count: 0, bytes: 0 },
    hash: { count: 0, bytes: 0 },
    meta: { count: 0 },
    journal: { count: 0, bytes: 0 },
    journalMetadata: { count: 0, bytes: 0 },
    startup: { count: 0, bytes: 0 },
    retainedBytes: 0
  };
}

module.exports = { createCostCounters };
