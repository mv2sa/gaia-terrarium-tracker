'use strict';

const { createSensorsService } = require('../lib/services/sensors');
const { analyzeSensorTelemetryEvidence } = require('../lib/sensor-report-telemetry');
const { detectRapidChanges } = require('../lib/sensor-report-rapid-changes');

const MINUTE = 60_000;
const START = Date.parse('2026-10-12T00:00:00Z');
const at = minute => START + minute * MINUTE;
const iso = minute => new Date(at(minute)).toISOString();
const project = createSensorsService({ selectedSource: 'server', logicalSeriesResolver: {
  resolveDescriptor: ({ recordedLabel }) => ({ series_id: recordedLabel.toLowerCase(), name: recordedLabel })
} }).projectCanonicalRows;

function readings(points, unit = 'C', label = 'Upper') {
  return points.map(([minute, value, lineage = {}]) => ({
    observed_at_utc: iso(minute), event_type: 'reading', label, raw_unit: unit, raw_value: value,
    producer_id: 'synthetic-producer', calibration_revision_id: 'synthetic-calibration', ...lineage
  }));
}

function seriesFor(history, { start = 0, end = 360, label = 'Upper' } = {}) {
  const id = history.probe_series.find(probe => probe.recorded_label === label)?.series_id;
  const evidence = analyzeSensorTelemetryEvidence({
    asOf: at(end), timezone: 'Etc/UTC', terrariumHistory: history,
    windows: [{ id: 'selected', mode: 'selected_period', start_ms: at(start), end_ms: at(end) }]
  });
  return evidence.windows[0].series.find(probe => probe.series_id === id).metrics;
}

function canonicalMetrics(events, options) {
  return seriesFor(project(events, { terrariumId: 'habitat', format: 'v2' }), options);
}

const detect = (metrics, metric = 'temp_c', yieldEventLoop) => detectRapidChanges(metrics[metric]._seriesData, metric, yieldEventLoop);
const event = (start, end, before, after, count) => ({
  start_ms: at(start), end_ms: at(end), start_value: before, end_value: after,
  delta: after - before, elapsed_ms: (end - start) * MINUTE, reading_count: count
});

test.each([
  ['temp_c', 'C', [20, 24], [21.5, 22.5]],
  ['humidity_pct', '%', [50, 65], [55, 60]]
])('finds a rapid %s rise and drop but no change in a gradual series with the same extrema', async (metric, unit, [low, high], [rising, falling]) => {
  const gradual = Array.from({ length: 49 }, (_, i) => [i * 5, low + (high - low) * (1 - Math.abs(i - 24) / 24)]);
  const rapid = [[0, low], [5, low], [10, rising], [15, high], [20, high], [25, falling], [30, low], [35, low]];
  const gradualMetrics = canonicalMetrics(readings(gradual, unit));
  const rapidMetrics = canonicalMetrics(readings(rapid, unit));
  expect(gradualMetrics[metric].sample_stats).toMatchObject({ min: low, max: high });
  expect(rapidMetrics[metric].sample_stats).toMatchObject({ min: low, max: high });
  await expect(detect(gradualMetrics, metric)).resolves.toEqual({ status: 'no_qualifying_changes', evaluated_ms: 240 * MINUTE, changes: [] });
  await expect(detect(rapidMetrics, metric)).resolves.toEqual({
    status: 'detected', evaluated_ms: 35 * MINUTE,
    changes: [event(5, 15, low, high, 3), event(20, 30, high, low, 3)]
  });
});

test('includes exact thresholds and a 40-minute window, with unrounded endpoint values', async () => {
  const metrics = canonicalMetrics(readings([[0, 16.7], [20, 17.3], [40, 18.7], [60, 18.7]]));
  expect((await detect(metrics)).changes).toEqual([event(0, 40, 16.7, 18.7, 3)]);

  const justOver = canonicalMetrics(readings([[0, 16.7], [10, 17.3], [20, 17.8], [30, 18.1], [41, 18.7], [50, 18.7]]));
  expect((await detect(justOver)).status).toBe('no_qualifying_changes');
});

test('supports nominal 15-minute recording with drift and breaks at a missed sample', async () => {
  const nominal = canonicalMetrics(readings([[0, 20], [15.1, 21], [30.2, 24], [45.3, 24], [60.4, 24]]));
  const [change] = (await detect(nominal)).changes;
  expect(change).toMatchObject({ delta: 4, elapsed_ms: 30.2 * MINUTE, reading_count: 3 });
  const missed = canonicalMetrics(readings([[0, 20], [15, 20], [45, 24], [60, 24], [75, 24]]));
  expect(missed.temp_c._seriesData.supportedIntervals).toContainEqual(expect.objectContaining({ startMs: at(15), endMs: at(45) }));
  expect(await detect(missed)).toEqual({ status: 'no_qualifying_changes', evaluated_ms: 30 * MINUTE, changes: [] });
});

test('uses only selected-period samples even when canonical duration has carry-in and end-boundary support', async () => {
  const metrics = canonicalMetrics(readings([[-5, 16], [0, 20], [5, 20], [10, 20], [15, 20.2], [20, 20.4], [25, 20], [30, 21.9], [35, 28]]), { end: 35 });
  expect(metrics.temp_c._seriesData.predecessor.tsMs).toBe(at(-5));
  expect(metrics.temp_c._seriesData.successor.tsMs).toBe(at(35));
  expect(await detect(metrics)).toEqual({ status: 'no_qualifying_changes', evaluated_ms: 30 * MINUTE, changes: [] });
});

test.each([12, 15])('respects an instrumentation gap at minute %s even when the cadence is regular', async minute => {
  const metrics = canonicalMetrics([
    ...readings([[0, 20], [5, 20], [10, 20], [15, 25], [20, 25], [25, 25], [30, 25]]),
    { event_type: 'gap_marker', observed_at_utc: iso(minute), gap_range_end: 99, gap_reason: 'synthetic_gap' }
  ]);
  expect(await detect(metrics)).toEqual({ status: 'no_qualifying_changes', evaluated_ms: (minute === 15 ? 20 : 25) * MINUTE, changes: [] });
});

test('respects both the canonical 2x cadence limit and the detector 20-minute spacing limit', async () => {
  const irregular = canonicalMetrics(readings([[0, 20], [2, 20], [4, 20], [10, 25], [12, 25], [14, 25]]));
  expect((await detect(irregular)).changes).toEqual([]);
  expect((await detect(irregular)).evaluated_ms).toBe(8 * MINUTE);

  const sparse = canonicalMetrics(readings([[0, 20], [21, 22], [42, 24], [63, 24]]));
  expect(sparse.temp_c.cadence.available).toBe(true);
  expect(await detect(sparse)).toEqual({ status: 'insufficient_evidence', evaluated_ms: 0, changes: [] });
});

test.each([
  { producer_id: 'replacement-producer' },
  { calibration_revision_id: 'new-calibration' },
  { calibration_revision_id: null }
])('splits a metric at a recorded identity change or unknown lineage %j and resumes with comparable readings', async lineage => {
  // The two probes and the two metrics remain separate, even when measured at the same times.
  const metrics = canonicalMetrics([
    ...readings([[0, 20], [5, 20], [10, 20], [15, 25, lineage], [20, 25], [25, 25], [30, 24], [35, 22]]),
    ...readings([[0, 50], [5, 50], [10, 50], [15, 55], [20, 62], [25, 62], [30, 62], [35, 62]], '%'),
    ...readings([[0, 22], [5, 22], [10, 29], [15, 29], [20, 29]], 'C', 'Lower')
  ]);
  expect(await detect(metrics)).toEqual({ status: 'detected', evaluated_ms: 25 * MINUTE, changes: [event(25, 35, 25, 22, 3)] });
  expect((await detect(metrics, 'humidity_pct')).changes).toEqual([event(10, 20, 50, 62, 3)]);
});

test('withholds contradictory same-time lineage and splits at intervening recorded lineage changes on excluded readings', async () => {
  const base = [[0, 20], [5, 20], [10, 20], [15, 20], [20, 25], [25, 25], [30, 25]];
  const conflict = canonicalMetrics([...readings(base), ...readings([[15, 20, { calibration_revision_id: 'ambiguous' }]])]);
  expect((await detect(conflict)).changes).toEqual([]);

  const invalid = base.filter(([minute]) => minute !== 15).concat([[15, 500, { calibration_revision_id: 'intervening' }]]);
  const excluded = canonicalMetrics(readings(invalid));
  expect((await detect(excluded)).changes).toEqual([]);
  expect(excluded.temp_c._seriesData.supportedIntervals.some(i => i.startMs === at(10) && i.endMs === at(20))).toBe(true);
});

test('treats an ambiguous duplicate split across history rows as a continuity boundary', async () => {
  const options = { terrariumId: 'habitat', format: 'v2' };
  const history = project(readings([[0, 20], [5, 20], [10, 20], [15, 20], [20, 25], [25, 25], [30, 25]]), options);
  const duplicate = project(readings([[15, 20, { calibration_revision_id: 'ambiguous' }]]), options);
  history.rows.push(...duplicate.rows);
  const result = await detect(seriesFor(history));
  expect(result).toEqual({ status: 'no_qualifying_changes', evaluated_ms: 20 * MINUTE, changes: [] });
});

test('equal duplicates count once and an isolated metric exclusion within canonical support can be skipped', async () => {
  const metrics = canonicalMetrics(readings([[0, 20], [5, 20], [5, 20], [10, 500], [15, 21], [20, 22], [25, 22]]));
  expect((await detect(metrics)).changes).toEqual([event(5, 20, 20, 22, 3)]);
});

test('insufficient evidence is explicit for missing cadence, missing lineage or two-reading runs', async () => {
  const noCadence = canonicalMetrics(readings([[0, 20], [5, 23], [10, 24]]));
  const unknown = [[0, 20], [5, 21], [10, 22], [15, 23]].map(([time, value]) => [time, value, { calibration_revision_id: null }]);
  const noLineage = canonicalMetrics(readings(unknown));
  const twoPerRun = canonicalMetrics(readings([[0, 20], [5, 23], [30, 20], [35, 23], [60, 20], [65, 23], [90, 20], [95, 23]]));
  for (const metrics of [noCadence, noLineage, twoPerRun]) {
    expect(await detect(metrics)).toEqual({ status: 'insufficient_evidence', evaluated_ms: 0, changes: [] });
  }
});

test('merges overlapping same-direction windows while retaining separate later swings and yielding in long scans', async () => {
  const prefix = Array.from({ length: 1100 }, (_, i) => [i, 19 + i / 1100]);
  const oscillation = [[20, 5], [21, 5], [24, 10], [23, 5], [20, 65], [21, 5], [23, 5]];
  const points = [...prefix];
  for (const [value, minutes] of oscillation) {
    for (let i = 0; i < minutes; i++) points.push([points.length, value]);
  }
  const metrics = canonicalMetrics(readings(points), { end: 1300 });
  const yieldEventLoop = jest.fn(async () => {});
  const result = await detect(metrics, 'temp_c', yieldEventLoop);
  expect(result.changes).toMatchObject([
    { start_ms: at(1070), end_ms: at(1110), end_value: 24 },
    { start_ms: at(1119), end_ms: at(1125), delta: -4 },
    { start_ms: at(1189), end_ms: at(1195), delta: 3 }
  ]);
  expect(yieldEventLoop).toHaveBeenCalled();
});
