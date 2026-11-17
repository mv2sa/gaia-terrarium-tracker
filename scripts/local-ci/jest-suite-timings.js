'use strict';

const { createHash } = require('crypto');
const path = require('path');

const MAX_SUITES = 500;
const MAX_BYTES = 32 * 1024;
const ENVELOPE_BYTES = Buffer.byteLength(JSON.stringify({ version: 1, source: 'native-jest-report.json', timings: {} })) - 2;

function projectJestSuiteTimings(suites, root) {
  if (!Array.isArray(suites)) suites = [];
  const eligible = suites.map(suite => {
    const name = typeof suite?.name === 'string' ? suite.name : '';
    let identity = '';
    if (name && root) {
      const relative = path.relative(root, path.resolve(root, name)).split(path.sep).join('/');
      if (relative && relative !== '..' && !relative.startsWith('../')) identity = relative;
    } else if (name && !path.isAbsolute(name) && !name.split(/[\\/]/).includes('..')) identity = name;
    const start = suite?.startTime;
    const end = suite?.endTime;
    const durationMs = Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && end >= start
      ? end - start : null;
    return { identity, durationMs };
  });
  const counts = new Map();
  for (const item of eligible) if (item.identity) counts.set(item.identity, (counts.get(item.identity) || 0) + 1);
  const valid = eligible.filter(item => item.identity && counts.get(item.identity) === 1);
  valid.sort((a, b) => (b.durationMs ?? -1) - (a.durationMs ?? -1) || a.identity.localeCompare(b.identity));
  const records = valid.slice(0, MAX_SUITES).map(item => ({
    suiteId: item.identity ? `jest-suite:${createHash('sha256').update(`jest-suite:${item.identity}`).digest('hex')}` : null,
    durationMs: item.durationMs
  }));
  const truncation = () => ({ observedSuites: suites.length, omittedSuites: suites.length - records.length,
    invalidIdentityCount: eligible.filter(item => !item.identity).length,
    invalidTimingCount: eligible.filter(item => item.identity && item.durationMs === null).length,
    duplicateIdentityCount: eligible.filter(item => item.identity && counts.get(item.identity) > 1).length });
  while (records.length && Buffer.byteLength(JSON.stringify({ version: 1, unit: 'ms', suites: records, truncation: truncation() })) > MAX_BYTES - ENVELOPE_BYTES) {
    records.pop();
  }
  const result = { version: 1, unit: 'ms', suites: records, truncation: truncation() };
  while (Buffer.byteLength(JSON.stringify(result)) > MAX_BYTES - ENVELOPE_BYTES && records.length) {
    records.pop();
    result.truncation = truncation();
  }
  return result;
}

function suiteTimingEnvelope(timings) {
  const value = { version: 1, source: 'native-jest-report.json', timings };
  if (!isSuiteTimingEnvelope(value)) throw new Error('INVALID_SUITE_TIMINGS');
  return value;
}

function isSuiteTimingEnvelope(value) {
  const keys = (record, expected) => record && typeof record === 'object' && !Array.isArray(record) &&
    Object.keys(record).sort().join(',') === expected.sort().join(',');
  if (!keys(value, ['version', 'source', 'timings']) || value.version !== 1 ||
      value.source !== 'native-jest-report.json' || Buffer.byteLength(JSON.stringify(value)) > MAX_BYTES) return false;
  const timing = value.timings;
  if (!keys(timing, ['version', 'unit', 'suites', 'truncation']) || timing.version !== 1 ||
      timing.unit !== 'ms' || !Array.isArray(timing.suites) || timing.suites.length > MAX_SUITES) return false;
  const ids = new Set();
  for (const suite of timing.suites) {
    if (!keys(suite, ['suiteId', 'durationMs']) || typeof suite.suiteId !== 'string' ||
        !/^jest-suite:[a-f0-9]{64}$/.test(suite.suiteId) ||
        ids.has(suite.suiteId) || suite.durationMs !== null && (!Number.isSafeInteger(suite.durationMs) || suite.durationMs < 0)) return false;
    ids.add(suite.suiteId);
  }
  const counts = timing.truncation;
  return keys(counts, ['observedSuites', 'omittedSuites', 'invalidIdentityCount', 'invalidTimingCount', 'duplicateIdentityCount']) &&
    Object.values(counts).every(count => Number.isSafeInteger(count) && count >= 0 && count <= counts.observedSuites) &&
    counts.omittedSuites === counts.observedSuites - timing.suites.length &&
    counts.invalidIdentityCount + counts.duplicateIdentityCount <= counts.omittedSuites &&
    counts.invalidTimingCount <= counts.observedSuites - counts.invalidIdentityCount &&
    counts.duplicateIdentityCount !== 1 &&
    timing.suites.filter(suite => suite.durationMs === null).length <= counts.invalidTimingCount;
}

module.exports = { projectJestSuiteTimings, suiteTimingEnvelope, isSuiteTimingEnvelope, MAX_SUITES, MAX_BYTES };
