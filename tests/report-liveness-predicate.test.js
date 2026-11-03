'use strict';

const { evaluateProgressPredicate } = require('./helpers/report-liveness-predicate');

function sample(time, extra = {}) {
  return { valid: true, statusCode: 200, status: 'generating', stage: 'acquisition',
    pct: 2, completedUnits: 0, postMs: time, requestPostMs: time, requestMs: 1, ...extra };
}

describe('meaningful acquisition progress predicate', () => {
  test('rejects the exact prolonged 2% wait before 80% even with healthy polling', () => {
    const samples = Array.from({ length: 76 }, (_, index) => sample((index + 1) * 1000));
    samples.push(sample(77000, { pct: 80, stage: 'calculation' }));
    const result = evaluateProgressPredicate(samples);
    expect(result.passed).toBe(false);
    expect(result.failures).toContain('Actual acquisition work stalled for 77000ms');
  });

  test('accepts true changing scan work while an annual integer percent remains at 2%', () => {
    const samples = Array.from({ length: 10 }, (_, index) => sample((index + 1) * 1000, {
      completedUnits: (index + 1) * 1000, cursorDate: `2026-01-${String(index + 1).padStart(2, '0')}`
    }));
    samples.push(sample(11000, { pct: 80, stage: 'calculation' }));
    const result = evaluateProgressPredicate(samples, { minNonterminalCursors: 3 });
    expect(result.failures).toEqual([]);
    expect(result.metrics.maximumWorkGapMs).toBe(1000);
    expect(result.metrics.firstWorkReceiptMs).toBe(1000);
  });

  test('accepts genuine snapshot-page preparation without inventing a cursor', () => {
    const samples = Array.from({ length: 8 }, (_, index) => sample((index + 1) * 1000, {
      pct: 1, completedUnits: (index + 1) * 256, totalUnits: 4096
    }));
    expect(evaluateProgressPredicate(samples).failures).toEqual([]);
    expect(samples.every(receipt => receipt.cursorDate === undefined)).toBe(true);
  });

  test.each([{ samples: [] }, { samples: [sample(1000, { pct: null })] }, { samples: [sample(1000, { stage: 'invented' })] }])('rejects absent or unusable generating evidence', ({ samples }) => {
    expect(evaluateProgressPredicate(samples).passed).toBe(false);
  });
});
