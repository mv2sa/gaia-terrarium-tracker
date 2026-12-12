'use strict';

const {
  TEMP_PHYSICAL_MIN_C, TEMP_PHYSICAL_MAX_C, HUMIDITY_PHYSICAL_MIN_PCT, HUMIDITY_PHYSICAL_MAX_PCT,
  compareUtf8, normalizeSourceExclusionProvenance, inWindow, extractGapReason,
  buildCoverageGapProvenance, buildCoverageGapProvenanceAsync, parseMetricRows, parseMetricRowsAsync,
  acceptedMetricBoundsSteps, scopeSamplesToWindow, scopeSamplesToWindowAsync,
  deduplicateAndFilterSamples, deduplicateAndFilterSamplesAsync, drainSteps, drainStepsAsync
} = require('../lib/sensor-report-series-rows');

test('row helpers preserve public seams and bounded asynchronous results', async () => {
  expect([TEMP_PHYSICAL_MIN_C, TEMP_PHYSICAL_MAX_C, HUMIDITY_PHYSICAL_MIN_PCT, HUMIDITY_PHYSICAL_MAX_PCT])
    .toEqual([-40, 125, 0, 100]);
  expect(compareUtf8('a', 'b')).toBeLessThan(0);
  expect(normalizeSourceExclusionProvenance([{ reason: 'r', count: 1, scope: { type: 'report' } }]))
    .toEqual([{ reason: 'r', count: 1, scope: { type: 'report' }, source_stage: 'source' }]);
  const window = { start_ms: 1000, end_ms: 3000 };
  expect(inWindow(1000, window)).toBe(true);
  expect(extractGapReason({ instrumentation_gap: 'offline' })).toBe('offline');
  const history = { rows: [
    { timestamp: 1000, readings: { p: { temp_c: 20 } } },
    { timestamp: 2000, instrumentation_gap: 'offline', readings: { p: { temp_c: 21 } } }
  ] };
  const args = { history, seriesId: 'p', metric: 'temp_c' };
  const parsed = parseMetricRows(args);
  expect(await parseMetricRowsAsync(args)).toEqual(parsed);
  expect(await buildCoverageGapProvenanceAsync(history, window)).toEqual(buildCoverageGapProvenance(history, window));
  const scoped = scopeSamplesToWindow(parsed, window);
  expect(await scopeSamplesToWindowAsync(parsed, window)).toEqual(scoped);
  expect(await deduplicateAndFilterSamplesAsync(scoped.inRecords))
    .toEqual(deduplicateAndFilterSamples(scoped.inRecords));
  expect(drainSteps(acceptedMetricBoundsSteps({ ...args, startMs: 1000, endMs: 3000 })))
    .toEqual({ minTs: 1000, maxTs: 2000 });
  expect(await drainStepsAsync(acceptedMetricBoundsSteps({ ...args, startMs: 1000, endMs: 3000 })))
    .toEqual({ minTs: 1000, maxTs: 2000 });
});

test('gap markers and alternate timestamp and probe forms survive parsing', () => {
  const rows = [
    { ts: 1000, instrumentation_gap: true, instrumentation_gaps: ['a', 'b'], probes: { label: { temp_c: 20 } } },
    { observed_at_utc: 2000, instrumentation_gap: true, instrumentation_gaps: [], probes: { label: { temp_c: 21 } } }
  ];
  expect(buildCoverageGapProvenance(rows).map(item => item.reason)).toEqual(['a', 'b', 'unspecified']);
  expect(parseMetricRows({ history: rows, seriesId: 'p', recordedLabel: 'label', metric: 'temp_c' })
    .records.map(item => item.value)).toEqual([20, 21]);
});

test('accepted bounds skip conflicts and stop at the exclusive end', () => {
  const rows = [1000, 1000, 2000, 2000, 3000, 4000].map((timestamp, index) => ({
    timestamp, readings: { p: { temp_c: [20, 21, 22, 22, 23, 24][index] } }
  }));
  const args = { history: rows, seriesId: 'p', metric: 'temp_c', startMs: 3000, endMs: 4000, batchSize: 1 };
  expect(drainSteps(acceptedMetricBoundsSteps(args))).toEqual({ minTs: 2000, maxTs: 3000 });
});

test('deduplicates unsorted samples and yields across all group processing paths', async () => {
  const samples = [
    { tsMs: 3000, value: 3 }, { tsMs: 1000, value: 1 }, { tsMs: 2000, value: 2 },
    { tsMs: 1000, value: 1 }, { tsMs: 3000, value: 4 }
  ];
  const yieldEventLoop = jest.fn(async () => {});
  const result = await deduplicateAndFilterSamplesAsync(samples, { batchSize: 1, yieldEventLoop });
  expect(result.samples.map(item => item.tsMs)).toEqual([1000, 2000]);
  expect(result.duplicateCount).toBe(1);
  expect(result.conflictCount).toBe(2);
  expect(yieldEventLoop).toHaveBeenCalled();
  await deduplicateAndFilterSamplesAsync([{ tsMs: NaN, value: 1 }, { tsMs: 1, value: 2 }], { batchSize: 1 });
  await deduplicateAndFilterSamplesAsync([{ tsMs: 1, value: 1 }, { tsMs: NaN, value: 2 }], { batchSize: 1 });
  await deduplicateAndFilterSamplesAsync([{ tsMs: 1, value: 1 }, { tsMs: 1, value: 1 }], { batchSize: 1 });
});
