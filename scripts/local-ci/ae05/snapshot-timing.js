'use strict';

function monotonicMs() {
  return Number(process.hrtime.bigint() / 1000000n);
}

function validateExecutionTiming(timing, lower, upper) {
  if (!timing || typeof timing !== 'object' || Array.isArray(timing) ||
      Object.keys(timing).sort().join(',') !== 'executionEndAt,startAt' ||
      !Number.isSafeInteger(timing.startAt) || !Number.isSafeInteger(timing.executionEndAt) ||
      !Number.isSafeInteger(lower) || !Number.isSafeInteger(upper) ||
      timing.startAt < lower || timing.executionEndAt < timing.startAt || timing.executionEndAt > upper) {
    throw new Error('Invalid AE05 execution timing.');
  }
  return timing;
}

module.exports = { monotonicMs, validateExecutionTiming };
