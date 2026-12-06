'use strict';

const { evaluateTrials } = require('../scripts/local-ci/ae05/trial-evidence');

function records() {
  return Array.from({ length: 3 }, (_, n) => {
    const arm = (i, kind, readyAt, startAt, settledAt) => ({
      candidate: `candidate${i}`, runner: 'runner1', boot: 'boot1', slot: i,
      manifest: 'manifest1', nativeRunId: `run${n}${kind}${i}`, comparisonBase: 'base',
      outcome: 'passed', retry: false, reused: false, processSettled: true,
      leaseSettled: true, scratchSettled: true, pressureCovered: true, resourceBreach: false,
      readyAt, startAt, executionEndAt: settledAt, settledAt,
    });
    return { comparisonBase: 'base', serial: [arm(1, 's', 0, 1, 50), arm(2, 's', 0, 50, 100)],
      paired: [arm(1, 'p', 0, 1, 85), arm(2, 'p', 0, 2, 80)] };
  });
}

test('accepts exactly 15 percent improvement, rejects slower', () => {
  const r = records();
  expect(evaluateTrials(r)).toEqual({ accepted: true });
  r[0].paired[0].settledAt = 86;
  expect(evaluateTrials(r).accepted).toBe(false);
});

test('rejects overlap solely during cleanup and runner changes across comparisons', () => {
  const cleanupOnly = records();
  cleanupOnly[0].paired[0].executionEndAt = 2;
  expect(evaluateTrials(cleanupOnly).accepted).toBe(false);
  const differentRunner = records();
  [...differentRunner[1].serial, ...differentRunner[1].paired].forEach(arm => { arm.runner = 'runner2'; });
  expect(evaluateTrials(differentRunner).accepted).toBe(false);
});

test.each([
  r => { r.pop(); },
  r => { r[0].paired[0].nativeRunId = r[1].serial[0].nativeRunId; },
  r => { r[0].paired[0].comparisonBase = 'other'; },
  r => { r[0].paired[0].runner = 'runner2'; },
  r => { r[0].paired[0].runner = 'runner2'; r[0].serial[0].runner = 'runner2'; },
  r => { r[0].paired[0].retry = true; },
  r => { r[0].paired[0].reused = true; },
  r => { r[0].paired[0].outcome = 'unknown'; },
  r => { r[0].paired[0].scratchSettled = false; },
  r => { r[0].paired[0].leaseSettled = false; },
  r => { r[0].paired[0].processSettled = false; },
  r => { r[0].paired[0].pressureCovered = false; },
  r => { r[0].paired[0].resourceBreach = true; },
  r => { r[0].serial[1].startAt = 49; },
  r => { r[0].paired[1].startAt = 85; r[0].paired[1].settledAt = 86; },
  r => { r[0].paired[0].readyAt = 2; },
  r => { r[0].paired[0].executionEndAt = r[0].paired[0].startAt; },
  r => { r[0].paired[0].executionEndAt = r[0].paired[0].settledAt + 1; },
])('rejects forged or incomplete evidence %#', mutate => {
  const r = records();
  mutate(r);
  expect(evaluateTrials(r).accepted).toBe(false);
});
