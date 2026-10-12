'use strict';

const {
  occurrenceStart,
  occurrenceEnd,
  occurrenceDurationMinutes,
  compareOccurrences,
  compareBundles,
  provenanceToken,
  stableBundleSignature,
  bundleEventOccurrences,
  annotateBundleConfounding,
  bundleBelongsToWindow
} = require('../lib/sensor-report-event-bundles');
const {
  prepareMetricSeries,
  compareSupportedIntervals,
  measureSupportedWindow,
  supportedValueAt,
  deriveDewPointSeries,
  offsetEvidence,
  extremaEvidence,
  extremaWithBaseline,
  recoveryEvidence,
  wetThresholdEvidence,
  fanEvidence,
  eventSystemEvidence,
  targetCrossingEvidence,
  lightingEvidence
} = require('../lib/sensor-report-event-metrics');

const MINUTE = 60000;
const HOUR = 60 * MINUTE;

function series(intervals, cadenceMinutes = 10) {
  return {
    cadence: { available: true, cadence_ms: cadenceMinutes * MINUTE, cadence_minutes: cadenceMinutes },
    supportedIntervals: intervals.map(([startMs, endMs, value]) => ({ startMs, endMs, value }))
  };
}

function constant(startMs, endMs, value, cadenceMinutes = 10) {
  return series([[startMs, endMs, value]], cadenceMinutes);
}

function event(anchor, durationMinutes = 10, system = 'mist', action = 'run', sourcePath = `schedules.${system}[0]`) {
  return {
    entry_id: sourcePath,
    system,
    type: system,
    source_path: sourcePath,
    action,
    duration_minutes: durationMinutes,
    start_ms: anchor,
    end_ms: anchor + durationMinutes * MINUTE
  };
}

function bundle(anchor, durationMinutes = 10, system = 'mist', action = 'run') {
  return {
    anchor_ms: anchor,
    end_ms: anchor + durationMinutes * MINUTE,
    occurrences: [event(anchor, durationMinutes, system, action)]
  };
}

describe('event response metric primitives', () => {
  test('normalizes ISO occurrence fields and deterministic fallback provenance', () => {
    const first = { starts_at: '1970-01-01T00:01:00.000Z', ends_at: '1970-01-01T00:03:00.000Z' };
    const instant = { starts_at: '1970-01-01T00:02:00.000Z', ends_at: null };
    expect(occurrenceStart(first)).toBe(MINUTE);
    expect(occurrenceEnd(first)).toBe(3 * MINUTE);
    expect(occurrenceEnd(instant)).toBe(2 * MINUTE);
    expect(occurrenceDurationMinutes(first)).toBe(2);
    expect(occurrenceDurationMinutes(instant)).toBe(0);
    expect(provenanceToken({ start_ms: 0 }, 0)).toEqual({ entry_id: '', source_path: '', action: '', duration_minutes: 0, start_offset_minutes: 0 });
    expect(provenanceToken({ start_ms: 0, interval_duration_minutes: 120 })).toEqual({
      entry_id: '', source_path: '', action: '', duration_minutes: 0, interval_duration_minutes: 120
    });
    expect(stableBundleSignature()).toBe('[]');
    expect(compareOccurrences({ start_ms: 0, end_ms: 0, system: 'fan', source_path: 'b', action: 'run' },
      { start_ms: 0, end_ms: 0, type: 'mist', source_path: 'a', action: 'run' })).toBeLessThan(0);
    const tied = { start_ms: 0, end_ms: 0, system: 'fan', source_path: 'p', action: 'a' };
    expect(compareOccurrences(tied, { ...tied, action: 'z' })).toBeLessThan(0);
    expect(compareOccurrences(tied, { ...tied })).toBe(0);
    expect(compareOccurrences({ start_ms: 0, end_ms: 0 }, { start_ms: 0, end_ms: 0 })).toBe(0);
    expect(compareBundles({ anchor_ms: 1, end_ms: 2, primary_signature: 'a' },
      { anchor_ms: 1, end_ms: 2, primary_signature: 'z' })).toBeLessThan(0);
    expect(compareBundles({ anchor_ms: 1, end_ms: 2, primary_signature: 'same' },
      { anchor_ms: 2, end_ms: 2, primary_signature: 'same' })).toBeLessThan(0);
    expect(compareBundles({ anchor_ms: 1, end_ms: 2, primary_signature: 'same' },
      { anchor_ms: 1, end_ms: 3, primary_signature: 'same' })).toBeLessThan(0);
    expect(compareSupportedIntervals({ startMs: 0, endMs: 1 }, { startMs: 0, endMs: 2 })).toBeLessThan(0);
    expect(bundleEventOccurrences(null)).toEqual([]);
    expect(annotateBundleConfounding(null)).toEqual([]);
    expect(bundleBelongsToWindow({}, {})).toBe(false);
  });

  test('uses time-weighted support, zero-order hold offsets, and cadence applicability', () => {
    const metric = series([[0, 10 * MINUTE, 10], [10 * MINUTE, 30 * MINUTE, 20]], 10);
    const prepared = prepareMetricSeries(metric);
    expect(prepareMetricSeries(prepared)).toBe(prepared);
    expect(measureSupportedWindow(metric, 0, 30 * MINUTE)).toEqual({
      duration_ms: 30 * MINUTE,
      supported_ms: 30 * MINUTE,
      coverage_pct: 100,
      mean: 50 / 3
    });
    expect(supportedValueAt(metric, 10 * MINUTE)).toBe(20);
    expect(supportedValueAt(metric, 30 * MINUTE)).toBeNull();
    expect(offsetEvidence(metric, 0, 15)).toMatchObject({ available: true, value: 20 });
    expect(offsetEvidence(metric, 0, 30)).toMatchObject({ available: false, reason: 'unsupported_at_offset' });
    expect(offsetEvidence(series([[0, HOUR, 1]], 20), 0, 15)).toMatchObject({ available: false, reason: 'cadence_exceeds_offset' });
    expect(offsetEvidence({ cadence: { available: false }, supportedIntervals: [] }, 0, 15)).toMatchObject({ available: false, reason: 'cadence_unavailable' });
    const snakeCase = {
      cadence: { available: true, cadence_ms: 5 * MINUTE },
      supportedIntervals: [{ start_ms: 0, end_ms: 10 * MINUTE, value: 4 }]
    };
    expect(measureSupportedWindow(snakeCase, MINUTE, 2 * MINUTE)).toMatchObject({ coverage_pct: 100, mean: 4 });
    expect(measureSupportedWindow(null, 0, 0)).toMatchObject({ coverage_pct: null, mean: null });
    expect(measureSupportedWindow({ supportedIntervals: [
      null,
      { startMs: 0, endMs: 0, value: 1 },
      { startMs: 0, endMs: MINUTE, value: NaN }
    ] }, 0, MINUTE)).toMatchObject({ coverage_pct: 0, mean: null });
    expect(measureSupportedWindow(series([[0, MINUTE, 1]], 5), 2 * MINUTE, 3 * MINUTE))
      .toMatchObject({ coverage_pct: 0, mean: null });
  });

  test('selects earliest extrema ties and cadence-sized timing uncertainty', () => {
    const metric = series([
      [0, 10 * MINUTE, 22],
      [10 * MINUTE, 20 * MINUTE, 20],
      [20 * MINUTE, 30 * MINUTE, 20],
      [30 * MINUTE, 40 * MINUTE, 25]
    ], 10);
    const extrema = extremaEvidence(metric, 0);
    expect(extrema.minimum).toMatchObject({ value: 20, at_ms: 10 * MINUTE, timing_uncertainty_ms: 10 * MINUTE });
    expect(extrema.maximum).toMatchObject({ value: 25, at_ms: 30 * MINUTE });
    expect(extremaEvidence(metric, HOUR)).toMatchObject({ available: false, reason: 'no_supported_response' });
    expect(extremaEvidence({ cadence: { available: false }, supportedIntervals: metric.supportedIntervals }, 0).minimum)
      .toMatchObject({ timing_uncertainty_ms: null });
    expect(extremaWithBaseline(metric, 0, null)).toEqual(extrema);
  });

  test('recovery distinguishes recovered, complete unrecovered, gap, report truncation, and unavailable', () => {
    const targetBundle = bundle(30 * MINUTE, 10);
    const recovered = series([
      [40 * MINUTE, 60 * MINUTE, 25],
      [60 * MINUTE, 80 * MINUTE, 20.4]
    ], 10);
    expect(recoveryEvidence(recovered, targetBundle, 20, 'temp_c', 160 * MINUTE)).toMatchObject({
      available: true, state: 'recovered', elapsed_ms: 20 * MINUTE, tolerance: 0.5
    });
    expect(recoveryEvidence(constant(40 * MINUTE, 160 * MINUTE, 30), targetBundle, 20, 'temp_c', 160 * MINUTE))
      .toMatchObject({ available: true, state: 'unrecovered_within_window' });
    expect(recoveryEvidence(series([[40 * MINUTE, 50 * MINUTE, 30], [60 * MINUTE, 160 * MINUTE, 20]], 10), targetBundle, 20, 'temp_c', 160 * MINUTE))
      .toMatchObject({ available: false, state: 'unknown_gap' });
    expect(recoveryEvidence(series([[40 * MINUTE, 50 * MINUTE, 30], [60 * MINUTE, 160 * MINUTE, 30]], 10), targetBundle, 20, 'temp_c', 160 * MINUTE))
      .toMatchObject({ available: false, state: 'unknown_gap' });
    expect(recoveryEvidence(constant(40 * MINUTE, 160 * MINUTE, 30), targetBundle, 20, 'temp_c', 100 * MINUTE))
      .toMatchObject({ available: false, state: 'report_truncated' });
    expect(recoveryEvidence(series([
      [40 * MINUTE, 55 * MINUTE, 25], [55 * MINUTE, 100 * MINUTE, 20.4]
    ], 5), targetBundle, 20, 'temp_c', 65 * MINUTE)).toMatchObject({
      available: true, state: 'recovered', elapsed_ms: 15 * MINUTE
    });
    expect(recoveryEvidence({ cadence: { available: false }, supportedIntervals: [] }, targetBundle, 20, 'temp_c', 160 * MINUTE))
      .toMatchObject({ available: false, reason: 'cadence_unavailable' });
    expect(recoveryEvidence(recovered, targetBundle, null, 'temp_c', 160 * MINUTE))
      .toMatchObject({ available: false, reason: 'baseline_unavailable' });
    expect(recoveryEvidence(series([[40 * MINUTE, 50 * MINUTE, 30]], 10), targetBundle, 20, 'temp_c', 160 * MINUTE))
      .toMatchObject({ available: false, state: 'unknown_gap' });
    expect(recoveryEvidence(series([
      [40 * MINUTE, 50 * MINUTE, 30], [60 * MINUTE, 70 * MINUTE, 30]
    ], 10), targetBundle, 20, 'temp_c', 160 * MINUTE)).toMatchObject({ available: false, state: 'unknown_gap' });
    expect(recoveryEvidence(constant(30 * MINUTE, 160 * MINUTE, 20), bundle(30 * MINUTE, 0), 20,
      'humidity_pct', 150 * MINUTE)).toMatchObject({ available: true, state: 'recovered', tolerance: 5 });
    expect(recoveryEvidence(series([
      [40 * MINUTE, 45 * MINUTE, 20], [45 * MINUTE, 60 * MINUTE, 20]
    ], 10), targetBundle, 20, 'temp_c', 160 * MINUTE)).toMatchObject({ state: 'recovered', elapsed_ms: 0 });
  });

  test('evaluates wet thresholds independently across all explicit states', () => {
    const wetBundle = bundle(0, 20, 'mist');
    expect(wetThresholdEvidence(constant(0, 140 * MINUTE, 60), wetBundle, 80, 140 * MINUTE))
      .toMatchObject({ available: false, state: 'threshold_not_reached' });
    expect(wetThresholdEvidence(series([[10 * MINUTE, 20 * MINUTE, 60]], 5), wetBundle, 80, 140 * MINUTE))
      .toMatchObject({ available: false, state: 'unknown_gap', reason: 'support_gap_before_threshold_reach' });
    expect(wetThresholdEvidence(series([[0, 10 * MINUTE, 60], [15 * MINUTE, 25 * MINUTE, 85]], 5), wetBundle, 80, 140 * MINUTE))
      .toMatchObject({ available: false, state: 'unknown_gap', reason: 'support_gap_before_threshold_reach' });
    expect(wetThresholdEvidence(series([[0, 10 * MINUTE, 85], [10 * MINUTE, 140 * MINUTE, 65]], 10), wetBundle, 80, 140 * MINUTE))
      .toMatchObject({ available: true, state: 'already_below_at_end', elapsed_ms: 0 });
    expect(wetThresholdEvidence(series([[0, 30 * MINUTE, 85], [30 * MINUTE, 140 * MINUTE, 65]], 10), wetBundle, 80, 140 * MINUTE))
      .toMatchObject({ available: true, state: 'crossed_below', elapsed_ms: 10 * MINUTE });
    expect(wetThresholdEvidence(series([[0, 25 * MINUTE, 85], [30 * MINUTE, 140 * MINUTE, 65]], 10), wetBundle, 80, 140 * MINUTE))
      .toMatchObject({ available: false, state: 'unknown_gap' });
    expect(wetThresholdEvidence(series([[0, 5 * MINUTE, 60], [10 * MINUTE, 30 * MINUTE, 85], [30 * MINUTE, 140 * MINUTE, 65]], 5), wetBundle, 80, 140 * MINUTE))
      .toMatchObject({ available: false, state: 'unknown_gap', reason: 'support_gap_before_threshold_reach' });
    expect(wetThresholdEvidence(series([[0, 10 * MINUTE, 85], [15 * MINUTE, 140 * MINUTE, 85]], 5), wetBundle, 80, 140 * MINUTE))
      .toMatchObject({ available: false, state: 'unknown_gap', reason: 'support_gap_before_crossing' });
    expect(wetThresholdEvidence(constant(0, 140 * MINUTE, 85), wetBundle, 80, 140 * MINUTE))
      .toMatchObject({ available: true, state: 'not_below_within_window' });
    expect(wetThresholdEvidence(constant(0, 140 * MINUTE, 85), wetBundle, 80, 80 * MINUTE))
      .toMatchObject({ available: false, state: 'report_truncated' });
    expect(wetThresholdEvidence(constant(0, 20 * MINUTE, 60), wetBundle, 80, 10 * MINUTE))
      .toMatchObject({ available: false, state: 'report_truncated' });
    expect(wetThresholdEvidence(series([
      [0, 30 * MINUTE, 85], [30 * MINUTE, 50 * MINUTE, 65]
    ], 5), wetBundle, 80, 40 * MINUTE)).toMatchObject({
      available: true, state: 'crossed_below', elapsed_ms: 10 * MINUTE
    });
    expect(wetThresholdEvidence(series([
      [0, 15 * MINUTE, 85], [15 * MINUTE, 140 * MINUTE, 65]
    ], 5), wetBundle, 80, 10 * MINUTE)).toMatchObject({
      available: false, state: 'report_truncated', reached_at_ms: 0
    });
    const activeFutureSupport = series([
      [0, 10 * MINUTE, 85],
      [20 * MINUTE, 30 * MINUTE, 85],
      [30 * MINUTE, 140 * MINUTE, 65]
    ], 5);
    expect(wetThresholdEvidence(activeFutureSupport, wetBundle, 80, 10 * MINUTE)).toEqual({
      available: false,
      state: 'report_truncated',
      reason: 'report_truncated',
      threshold_pct: 80,
      reached_at_ms: 0,
      elapsed_ms: null
    });
    expect(wetThresholdEvidence(series([[0, 10 * MINUTE, 60]], 5), wetBundle, 80, 10 * MINUTE))
      .toMatchObject({ available: false, state: 'report_truncated' });
    expect(wetThresholdEvidence(series([[5 * MINUTE, 10 * MINUTE, 85]], 5), wetBundle, 80, 10 * MINUTE))
      .toMatchObject({ available: false, state: 'report_truncated' });
    expect(wetThresholdEvidence(series([[0, 30 * MINUTE, 85]], 10), wetBundle, 80, 140 * MINUTE))
      .toMatchObject({ available: false, state: 'unknown_gap' });
    expect(wetThresholdEvidence(series([[0, 30 * MINUTE, 85], [40 * MINUTE, 50 * MINUTE, 85]], 10), wetBundle, 80, 140 * MINUTE))
      .toMatchObject({ available: false, state: 'unknown_gap' });
    expect(wetThresholdEvidence(constant(0, MINUTE, 85), bundle(0, 0, 'mist'), 80, 120 * MINUTE))
      .toMatchObject({ state: 'unknown_gap' });
    expect(wetThresholdEvidence(series([], 5), bundle(0, 0, 'mist'), 80, 120 * MINUTE))
      .toMatchObject({ state: 'unknown_gap' });
    expect(wetThresholdEvidence(series([[0, 20 * MINUTE, 60], [20 * MINUTE, 21 * MINUTE, 80]], 5),
      wetBundle, 80, 140 * MINUTE)).toMatchObject({ state: 'unknown_gap', reached_at_ms: 20 * MINUTE });
    expect(wetThresholdEvidence(series([[0, 20 * MINUTE, 60]], 5), wetBundle, 80, 140 * MINUTE))
      .toMatchObject({ state: 'unknown_gap' });
    const exactEnd = series([[0, 20 * MINUTE, 60], [20 * MINUTE, 140 * MINUTE, 85]], 5);
    expect(wetThresholdEvidence(exactEnd, wetBundle, 80, 140 * MINUTE)).toMatchObject({
      state: 'not_below_within_window', reached_at_ms: 20 * MINUTE
    });
    expect(wetThresholdEvidence(exactEnd, wetBundle, 70, 140 * MINUTE)).toMatchObject({
      state: 'not_below_within_window', reached_at_ms: 20 * MINUTE
    });
  });

  test('computes fan cycle/rebound with independent coverage and rejects instant fans', () => {
    expect(fanEvidence(constant(0, 2 * HOUR, 20), bundle(30 * MINUTE, 0, 'fan'), 20))
      .toMatchObject({ available: false, state: 'instant_or_zero_duration' });
    const fanBundle = bundle(30 * MINUTE, 30, 'fan');
    const metric = series([
      [30 * MINUTE, 60 * MINUTE, 18],
      [60 * MINUTE, 120 * MINUTE, 22]
    ], 10);
    expect(fanEvidence(metric, fanBundle, 20)).toMatchObject({
      available: true,
      state: 'available',
      cycle_change: -2,
      rebound: 4,
      cycle: { coverage_pct: 100, qualifies: true },
      rebound_window: { coverage_pct: 100, qualifies: true }
    });
    const sparse = fanEvidence(series([[30 * MINUTE, 45 * MINUTE, 18], [60 * MINUTE, 90 * MINUTE, 22]], 10), fanBundle, 20);
    expect(sparse).toMatchObject({ available: false, state: 'sparse_cycle', cycle_change: null, rebound: null });
    expect(fanEvidence(metric, fanBundle, null)).toMatchObject({
      available: true, state: 'baseline_unavailable', cycle_change: null, rebound: 4,
      cycle_change_eligible: false, rebound_eligible: true
    });
    const overlappingFanBundle = {
      anchor_ms: 30 * MINUTE,
      end_ms: 70 * MINUTE,
      occurrences: [event(30 * MINUTE, 30, 'fan'), event(50 * MINUTE, 20, 'fan')]
    };
    expect(fanEvidence(constant(30 * MINUTE, 130 * MINUTE, 20), overlappingFanBundle, 20).cycle.duration_ms)
      .toBe(40 * MINUTE);
    const sameStartFanBundle = {
      anchor_ms: 30 * MINUTE, end_ms: 70 * MINUTE,
      occurrences: [event(30 * MINUTE, 20, 'fan'), event(30 * MINUTE, 40, 'fan')]
    };
    expect(fanEvidence(constant(30 * MINUTE, 130 * MINUTE, 20), sameStartFanBundle, 20).cycle.duration_ms)
      .toBe(40 * MINUTE);
    expect(fanEvidence(constant(30 * MINUTE, 120 * MINUTE, 20), {
      anchor_ms: 30 * MINUTE, end_ms: 60 * MINUTE,
      occurrences: [{ type: 'fan', start_ms: 30 * MINUTE, end_ms: 60 * MINUTE }]
    }, 20).cycle_change).toBe(0);
    expect(eventSystemEvidence(constant(0, HOUR, 20), {
      occurrences: [{ type: 'mist', start_ms: 0, end_ms: 30 * MINUTE }]
    }, 20, 'mist')).toMatchObject({ available: true, cycle_change: 0 });
    expect(fanEvidence(constant(30 * MINUTE, 120 * MINUTE, 20), fanBundle, 20))
      .toMatchObject({ available: true, state: 'available' });
    expect(eventSystemEvidence(constant(0, HOUR, 20), {
      occurrences: [{ type: 'mist', start_ms: 0, end_ms: 30 * MINUTE }]
    }, 20, 'mist', 10 * MINUTE)).toMatchObject({
      available: false, state: 'report_truncated', cycle: { state: 'report_truncated' }
    });
    expect(fanEvidence(series([[30 * MINUTE, 60 * MINUTE, 18]], 10), fanBundle, 20)).toMatchObject({
      available: true, cycle_change: -2, rebound: null,
      rebound_window: { qualifies: false }
    });
    const ranged = {
      anchor_ms: 0, end_ms: 20 * MINUTE,
      occurrences: [{ type: 'mist', start_ms: 0, end_ms: 20 * MINUTE }]
    };
    expect(eventSystemEvidence(constant(0, 20 * MINUTE, 20), ranged, null, 'mist'))
      .toMatchObject({ available: false, state: 'baseline_unavailable', cycle: { qualifies: true } });
    expect(eventSystemEvidence(series([[0, 10 * MINUTE, 20]], 5), ranged, 20, 'mist'))
      .toMatchObject({ available: false, state: 'sparse_cycle', cycle: { qualifies: false } });
  });

  test('lighting target search requires keeper-saved targets and uninterrupted support', () => {
    const metric = series([[0, 30 * MINUTE, 20], [30 * MINUTE, 2 * HOUR, 23]], 10);
    expect(targetCrossingEvidence(metric, 0, 22, 'at_least', 2 * HOUR)).toMatchObject({
      available: true, state: 'reached', elapsed_ms: 30 * MINUTE, target_kind: 'keeper_saved'
    });
    expect(targetCrossingEvidence(constant(0, 2 * HOUR, 23), 0, 22, 'at_least', 2 * HOUR).elapsed_ms).toBe(0);
    expect(targetCrossingEvidence(metric, 0, NaN, 'at_least', 2 * HOUR)).toMatchObject({
      available: false, reason: 'keeper_saved_target_unavailable'
    });
    expect(targetCrossingEvidence(metric, 0, null, 'at_least', 2 * HOUR)).toMatchObject({
      available: false, reason: 'keeper_saved_target_unavailable'
    });
    expect(targetCrossingEvidence(series([[0, 10 * MINUTE, 20], [20 * MINUTE, 2 * HOUR, 23]], 10), 0, 22, 'at_least', 2 * HOUR))
      .toMatchObject({ available: false, state: 'unknown_gap' });
    expect(targetCrossingEvidence(series([[MINUTE, 2 * HOUR, 23]], 10), 0, 22, 'at_least', 2 * HOUR))
      .toMatchObject({ available: false, state: 'unavailable', reason: 'unsupported_at_anchor' });
    expect(targetCrossingEvidence(constant(0, 2 * HOUR, 20), 0, 22, 'at_least', 2 * HOUR))
      .toMatchObject({ available: false, state: 'target_not_reached' });
    expect(targetCrossingEvidence(constant(0, HOUR, 20), 0, 22, 'at_least', HOUR))
      .toMatchObject({ available: false, state: 'report_truncated' });
    expect(targetCrossingEvidence(series([[0, 15 * MINUTE, 20], [15 * MINUTE, HOUR, 23]], 5),
      0, 22, 'at_least', 20 * MINUTE)).toMatchObject({
      available: true, state: 'reached', elapsed_ms: 15 * MINUTE
    });
    expect(targetCrossingEvidence(series([[0, 10 * MINUTE, 20]], 10), 0, 22, 'at_least', 2 * HOUR))
      .toMatchObject({ available: false, state: 'unknown_gap' });
    expect(targetCrossingEvidence(series([[0, 10 * MINUTE, 20], [20 * MINUTE, 30 * MINUTE, 20]], 10), 0, 22, 'at_least', 2 * HOUR))
      .toMatchObject({ available: false, state: 'unknown_gap' });
    const offsets = { '60m': { available: true, value: 19 } };
    expect(lightingEvidence(constant(0, 2 * HOUR, 20), 'temp_c', bundle(0, 0, 'lights', 'OFF'), 20,
      { temperature_night: { max_c: 20 } }, 2 * HOUR, offsets)).toMatchObject({
      action: 'OFF', response_rate_per_hour: -1, target: { available: true, elapsed_ms: 0 }
    });
    expect(lightingEvidence(constant(0, 2 * HOUR, 20), 'temp_c', bundle(0, 0, 'uvb', 'DIM'), 20,
      {}, 2 * HOUR, offsets)).toMatchObject({ available: false, state: 'action_not_applicable' });
    const mixed = { anchor_ms: 0, end_ms: 0, occurrences: [
      event(0, 0, 'lights', 'ON'), event(0, 0, 'uvb', 'OFF')
    ] };
    expect(lightingEvidence(constant(0, 2 * HOUR, 20), 'temp_c', mixed, 20, {}, 2 * HOUR, offsets))
      .toMatchObject({ available: false, action: null, state: 'ambiguous_transition_actions' });
    expect(lightingEvidence(constant(0, 2 * HOUR, 20), 'temp_c', bundle(0, 0, 'lights', 'ON'), 20,
      {}, 2 * HOUR, { '60m': { available: false } })).toMatchObject({
      available: false, state: 'response_rate_unavailable'
    });
    expect(lightingEvidence(constant(0, 2 * HOUR, 20), 'temp_c', {
      anchor_ms: 0, end_ms: 0, occurrences: [{ type: 'lights', action: 'ON' }]
    }, 20, {}, 2 * HOUR, offsets)).not.toBeNull();
  });

  test('intersects temp/RH support for dew point and uses the slower cadence', () => {
    const dew = deriveDewPointSeries(
      series([[0, 30 * MINUTE, 20], [40 * MINUTE, 60 * MINUTE, 25]], 5),
      series([[10 * MINUTE, 50 * MINUTE, 50]], 15)
    );
    expect(dew.cadence).toMatchObject({ available: true, cadence_ms: 15 * MINUTE });
    expect(dew.supportedIntervals).toHaveLength(2);
    expect(dew.supportedIntervals[0]).toMatchObject({ startMs: 10 * MINUTE, endMs: 30 * MINUTE });
    expect(dew.supportedIntervals[0].value).toBeCloseTo(9.26, 2);
    expect(dew.supportedIntervals[1]).toMatchObject({ startMs: 40 * MINUTE, endMs: 50 * MINUTE });
    expect(deriveDewPointSeries(series([[20 * MINUTE, 30 * MINUTE, 20]], 5),
      series([[0, 10 * MINUTE, 50]], 10)).supportedIntervals).toEqual([]);
    expect(deriveDewPointSeries(null, null)).toMatchObject({ cadence: { available: false }, supportedIntervals: [] });
    expect(deriveDewPointSeries(series([[0, MINUTE, 20]], 5), {
      cadence: { available: true, cadence_ms: 10 * MINUTE },
      supportedIntervals: [{ startMs: 0, endMs: MINUTE, value: 0 }]
    }).supportedIntervals).toEqual([]);
  });
});
