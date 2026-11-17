'use strict';

const { projectJestSuiteTimings, suiteTimingEnvelope, isSuiteTimingEnvelope,
  MAX_BYTES, MAX_SUITES } = require('../scripts/local-ci/jest-suite-timings');

test.each([
  [{ startTime: 1, endTime: 3 }, 2],
  [{ startTime: -1, endTime: 3 }, null],
  [{ startTime: 3, endTime: 1 }, null],
  [{ startTime: 1, endTime: Infinity }, null],
  [{ startTime: 1, endTime: Number.MAX_VALUE }, null],
  [null, null]
])('projects valid Jest timing data only (%j)', (perfStats, durationMs) => {
  const result = projectJestSuiteTimings([{ name: 'tests/secret-name.test.js', ...perfStats }], process.cwd());
  expect(result.suites[0].durationMs).toBe(durationMs);
  expect(result.suites[0].suiteId).toMatch(/^jest-suite:[a-f0-9]{64}$/);
  expect(JSON.stringify(result)).not.toContain('secret-name');
});

test('missing/malformed reports remain explicitly empty; output obeys count and byte budgets', () => {
  expect(projectJestSuiteTimings(null).suites).toEqual([]);
  const bounded = projectJestSuiteTimings(Array.from({ length: MAX_SUITES + 4 }, (_, index) => ({
    name: `suite-${index}`, startTime: 0, endTime: 1
  })), process.cwd());
  expect(bounded.suites.length).toBeLessThanOrEqual(MAX_SUITES);
  expect(Buffer.byteLength(JSON.stringify(bounded))).toBeLessThan(MAX_BYTES);
  expect(bounded.truncation.omittedSuites).toBeGreaterThan(0);
});

test('the complete envelope respects the byte budget with exact omitted counts and longest safe durations', () => {
  const suites = Array.from({ length: MAX_SUITES }, (_, index) => ({
    name: `suite-${index}.test.js`, startTime: 0, endTime: Number.MAX_SAFE_INTEGER - index
  }));
  const projected = projectJestSuiteTimings(suites, process.cwd());
  const envelope = suiteTimingEnvelope(projected);
  expect(Buffer.byteLength(JSON.stringify(envelope))).toBeLessThanOrEqual(MAX_BYTES);
  expect(projected.truncation.omittedSuites).toBe(MAX_SUITES - projected.suites.length);
  expect(projected.suites[0].durationMs).toBe(Number.MAX_SAFE_INTEGER);
  expect(projected.suites.at(-1).durationMs).toBe(Number.MAX_SAFE_INTEGER - projected.suites.length + 1);
  expect(isSuiteTimingEnvelope(envelope)).toBe(true);
  expect(isSuiteTimingEnvelope({ ...envelope, private: '/private/path' })).toBe(false);
});

test('normalized duplicate identities are excluded and root changes do not change pseudonyms or ordering', () => {
  const fixtures = root => [
    { name: `${root}/tests/same.test.js`, startTime: 0, endTime: 9 },
    { name: `${root}/tests/../tests/same.test.js`, startTime: 0, endTime: 8 },
    { name: `${root}/tests/slow.test.js`, startTime: 0, endTime: 10 },
    { name: `${root}/tests/unknown.test.js`, startTime: -1, endTime: 10 },
    { name: `${root}/tests/fast.test.js`, startTime: 0, endTime: 1 },
    { name: `${root}/../outside.test.js`, startTime: 0, endTime: 100 }
  ];
  const a = projectJestSuiteTimings(fixtures('/snapshot-one'), '/snapshot-one');
  const b = projectJestSuiteTimings(fixtures('/snapshot-two'), '/snapshot-two');
  expect(a).toEqual(b);
  expect(a.suites.map(suite => suite.durationMs)).toEqual([10, 1, null]);
  expect(a.truncation).toEqual({ observedSuites: 6, omittedSuites: 3,
    invalidIdentityCount: 1, invalidTimingCount: 1, duplicateIdentityCount: 2 });
  expect(isSuiteTimingEnvelope(suiteTimingEnvelope(a))).toBe(true);
});
test('closed timing validation rejects array-coerced identities and impossible exclusion counters', () => {
  const timing = projectJestSuiteTimings([{ name: 'tests/one.test.js', startTime: 0, endTime: 3 }], process.cwd());
  const original = suiteTimingEnvelope(timing);
  const arrayIdentity = JSON.parse(JSON.stringify(original));
  arrayIdentity.timings.suites[0].suiteId = [arrayIdentity.timings.suites[0].suiteId];
  expect(isSuiteTimingEnvelope(arrayIdentity)).toBe(false);
  const duplicateArrays = JSON.parse(JSON.stringify(arrayIdentity));
  duplicateArrays.timings.suites.push(JSON.parse(JSON.stringify(duplicateArrays.timings.suites[0])));
  duplicateArrays.timings.truncation.observedSuites = 2;
  expect(isSuiteTimingEnvelope(duplicateArrays)).toBe(false);
  for (const counts of [{ duplicateIdentityCount: 1 }, { invalidIdentityCount: 1 },
    { observedSuites: 3, omittedSuites: 2, invalidIdentityCount: 1, duplicateIdentityCount: 2 }]) {
    const envelope = JSON.parse(JSON.stringify(original));
    Object.assign(envelope.timings.truncation, counts);
    expect(isSuiteTimingEnvelope(envelope)).toBe(false);
  }
});
