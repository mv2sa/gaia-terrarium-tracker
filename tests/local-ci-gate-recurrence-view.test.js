'use strict';

const { projectGateRecurrence } = require('../scripts/local-ci/gate-recurrence-view');
const { safeResult } = require('../scripts/delivery/cli-results');

const id = 'a'.repeat(64);
function run(n, status, overrides = {}) {
  return { runId: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    candidateTree: 'b'.repeat(40), comparisonBase: 'a'.repeat(40), sourceDigest: '1'.repeat(64), dependencyDigest: '2'.repeat(64),
    policyDigest: '3'.repeat(64), toolchainDigest: 'c'.repeat(64), environmentDigest: 'd'.repeat(64),
    startedAt: n * 100, endedAt: n * 100 + 50, outcome: status === 'failed' ? 'failed' : 'passed',
    commands: [], jest: { seed: '42', observed: 1, omitted: 0, omittedFailures: 0, omittedWatchedPasses: 0,
      cases: [{ id, file: 'tests/example.test.js', status }] }, ...overrides };
}
const evidence = runs => ({ status: 'observed', history: { version: 1, runs } });
const base = { run: null, lastPhase: 'none', terminal: false, ownerLiveness: 'none', cleanupUnknown: false };

test('retains repeats across candidates without inferring a flip and shows later explicit matching pass', () => {
  const first = run(1, 'failed');
  const second = run(2, 'failed', { candidateTree: 'e'.repeat(40) });
  let view = projectGateRecurrence(evidence([first, second]));
  expect(view.cases[0]).toMatchObject({ id, failures: 2, passes: 0, passFailSuspicion: false });
  view = projectGateRecurrence(evidence([first, second, run(3, 'passed')]));
  expect(view.cases[0]).toMatchObject({ failures: 2, passes: 1, passFailSuspicion: true });
  expect(view.cases[0].history.map(row => row.runId)).toEqual([first.runId, second.runId, run(3, 'passed').runId]);
  expect(view.window.outcomes).toEqual({ failed: 2, passed: 1, aborted: 0 });
});

test('different identity and missing observations never imply a pass/fail flip', () => {
  const first = run(1, 'failed'), second = run(2, 'failed');
  const different = run(3, 'passed', { toolchainDigest: 'f'.repeat(64) });
  const missing = run(4, 'passed', { jest: null });
  const view = projectGateRecurrence(evidence([first, second, different, missing]));
  expect(view.cases[0].passFailSuspicion).toBe(false);
  expect(view.coverage).toMatchObject({ jestAvailableRuns: 3, jestMissingRuns: 1, vitest: 'command-only' });
});

test.each(['dependencyDigest', 'policyDigest', 'sourceDigest', 'environmentDigest', 'candidateTree', 'comparisonBase'])(
  '%s mismatch does not imply nondeterminism', key => {
    const value = key === 'candidateTree' ? 'f'.repeat(40) : 'f'.repeat(64);
    const view = projectGateRecurrence(evidence([run(1, 'failed'), run(2, 'passed', { [key]: value })]));
    expect(view.cases[0]).toMatchObject({ recurring: false, passFailSuspicion: false, failures: 1, passes: 1 });
  });

test('one compatible failure and pass is suspicious, not recurring, and watched passes remain visible', () => {
  const view = projectGateRecurrence(evidence([run(1, 'failed'), run(2, 'passed')]));
  expect(view).toMatchObject({ scope: 'local-observed-full-gates',
    counts: { cases: 1, recurringCases: 0, suspectedNondeterminism: 1 } });
  expect(view.cases[0]).toMatchObject({ recurring: false, passFailSuspicion: true,
    history: [{ sourceDigest: '1'.repeat(64), dependencyDigest: '2'.repeat(64), policyDigest: '3'.repeat(64) }, {}] });
  const watched = projectGateRecurrence(evidence([run(2, 'passed'), run(3, 'passed')]));
  expect(watched.cases[0]).toMatchObject({ recurring: false, passFailSuspicion: false, failures: 0, passes: 2 });
});

test('reports full row totals and omitted rows when case visibility is bounded', () => {
  const rows = Array.from({ length: 25 }, (_, index) => ({
    id: index.toString(16).padStart(64, '0'), file: 'tests/example.test.js', status: 'failed'
  }));
  const first = run(1, 'failed', { jest: { seed: '42', observed: 25, omitted: 0,
    omittedFailures: 0, omittedWatchedPasses: 0, cases: rows } });
  const view = projectGateRecurrence(evidence([first]));
  expect(view).toMatchObject({ counts: { cases: 25, recurringCases: 0 }, omittedCases: 5 });
  expect(view.cases).toHaveLength(20);
});

test('separates repeated commands by status and accounts for partial Jest evidence', () => {
  const partial = { seed: '42', observed: 3, omitted: 1, omittedFailures: 1, omittedWatchedPasses: 0,
    cases: [{ id, file: 'tests/example.test.js', status: 'failed' }] };
  const runs = [run(1, 'failed', { jest: partial, commands: [{ id: 'test', status: 'failed' }] }),
    run(2, 'failed', { commands: [{ id: 'test', status: 'infrastructure' }] }),
    run(3, 'failed', { commands: [{ id: 'test', status: 'failed' }] })];
  const view = projectGateRecurrence(evidence(runs));
  expect(view.coverage).toMatchObject({ jestPartialRuns: 1, omitted: 1, omittedFailures: 1 });
  expect(view.commands).toEqual([{ id: 'test', status: 'failed', runs: [runs[0].runId, runs[2].runId] }]);
});

test('closed boundary distinguishes absent and unavailable, rejects malformed and accessors, and preserves legacy results', () => {
  expect(projectGateRecurrence({ status: 'no-history' })).toEqual({ status: 'no-history' });
  expect(projectGateRecurrence({ status: 'unavailable' })).toEqual({ status: 'unavailable' });
  const malformed = evidence([run(1, 'failed')]);
  malformed.history.runs[0].secret = 'DO_NOT_LEAK';
  expect(projectGateRecurrence(malformed)).toEqual({ status: 'unavailable' });
  const legacy = safeResult(base, 'gate status');
  expect(legacy).not.toHaveProperty('recurrence');
  const injected = { ...base };
  Object.defineProperty(injected, 'recurrenceEvidence', { get() { throw Error('DO_NOT_LEAK'); } });
  expect(safeResult(injected, 'gate status')).toEqual({ ...legacy, recurrence: { status: 'unavailable' } });
  expect(JSON.stringify(safeResult({ ...base, recurrenceEvidence: malformed }, 'gate status'))).not.toContain('DO_NOT_LEAK');
});
