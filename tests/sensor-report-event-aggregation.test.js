'use strict';

const { buildEnvironmentAnalysisOccurrences } = require('../lib/environment-events');
const {
  summarizeValues,
  aggregateEventResponses
} = require('../lib/sensor-report-event-aggregation');
const {
  analyzeMetricResponse,
  analyzeBundleForProbe
} = require('../lib/sensor-report-event-metrics');
const { buildEventResponseEvidence } = require('../lib/sensor-report-event-response');
const { buildMetricSeries } = require('../lib/sensor-report-series');
const {
  bundleEventOccurrences,
  compareConfounderProvenance
} = require('../lib/sensor-report-event-bundles');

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

describe('event response analysis and aggregation', () => {
  test('orders equal-time confounder provenance by stable identity fields', () => {
    const base = { start_offset_minutes: 1, entry_id: 'same', source_path: 'same', action: 'same' };
    expect(compareConfounderProvenance(
      { ...base, entry_id: 'a', duration_minutes: 2 },
      { ...base, entry_id: 'z', duration_minutes: 1 }
    )).toBeLessThan(0);
    expect(compareConfounderProvenance(
      { ...base, source_path: 'a', duration_minutes: 2 },
      { ...base, source_path: 'z', duration_minutes: 1 }
    )).toBeLessThan(0);
    expect(compareConfounderProvenance(
      { ...base, action: 'a', duration_minutes: 2 },
      { ...base, action: 'z', duration_minutes: 1 }
    )).toBeLessThan(0);
    expect(compareConfounderProvenance(
      { ...base, duration_minutes: 1 },
      { ...base, duration_minutes: 2 }
    )).toBeLessThan(0);
    expect(bundleEventOccurrences([event(HOUR), { type: 'unknown', start_ms: HOUR, end_ms: HOUR }], {
      max_gap_ms: MINUTE
    })).toHaveLength(1);
  });

  test('qualifies each metric independently and keeps baseline/first60/full120 distinct', () => {
    const anchor = HOUR;
    const temp = series([
      [anchor - 30 * MINUTE, anchor, 20],
      [anchor, anchor + 70 * MINUTE, 22],
      [anchor + 100 * MINUTE, anchor + 120 * MINUTE, 23]
    ], 10);
    const humidity = series([
      [anchor - 20 * MINUTE, anchor, 60],
      [anchor, anchor + 60 * MINUTE, 85]
    ], 10);
    const analyzedTemp = analyzeMetricResponse({
      metricSeries: temp,
      metric: 'temp_c',
      bundle: bundle(anchor, 10, 'lights', 'ON'),
      evidenceEndMs: anchor + 130 * MINUTE,
      environmentTargets: { temperature_day: { min_c: 21 } }
    });
    expect(analyzedTemp).toMatchObject({
      status: 'partial',
      qualification: { qualifies: true },
      coverage: { baseline: { coverage_pct: 100 }, first60: { coverage_pct: 100 }, full120: { coverage_pct: 75 } },
      extrema: { minimum: { change_from_baseline: 2 }, maximum: { change_from_baseline: 3 } },
      lighting: { available: true, response_rate_per_hour: 2, target: { target_kind: 'keeper_saved' } }
    });
    const analyzedHumidity = analyzeMetricResponse({
      metricSeries: humidity,
      metric: 'humidity_pct',
      bundle: bundle(anchor),
      evidenceEndMs: anchor + 130 * MINUTE
    });
    expect(analyzedHumidity.qualification).toMatchObject({ qualifies: false, state: 'sparse_baseline' });
    expect(analyzedHumidity.baseline.mean).toBeNull();
    expect(analyzedHumidity.wet_thresholds['80']).toMatchObject({
      available: false, state: 'unavailable', reason: 'metric_not_qualified'
    });
    expect(analyzedHumidity.offsets['15m']).toMatchObject({ available: false, reason: 'metric_not_qualified' });
    const lightHumidity = analyzeMetricResponse({
      metricSeries: constant(anchor - 30 * MINUTE, anchor + 120 * MINUTE, 60, 10),
      metric: 'humidity_pct',
      bundle: bundle(anchor, 10, 'lights', 'ON'),
      evidenceEndMs: anchor + 130 * MINUTE
    });
    expect(lightHumidity.lighting).toMatchObject({
      available: false, state: 'metric_not_applicable', response_rate_per_hour: null
    });
    expect(analyzeBundleForProbe({
      bundle: { ...bundle(anchor), signature: 's', primary_signature: 's', confounded: false },
      probe: { probe_id: 'pid', recorded_label: 'Recorded', metrics: {} },
      evidenceEndMs: anchor + HOUR
    })).toMatchObject({ probe_id: 'pid', probe_name: 'Recorded' });
    expect(analyzeBundleForProbe({
      bundle: { ...bundle(anchor), signature: 's', primary_signature: 's', confounded: false },
      probe: { recorded_label: 'recorded-only', metrics: {} }, evidenceEndMs: anchor + HOUR
    })).toMatchObject({ probe_id: 'recorded-only', probe_name: 'recorded-only' });
    expect(analyzeBundleForProbe({
      bundle: { ...bundle(anchor), signature: 's', primary_signature: 's', confounded: false },
      probe: { metrics: {} }, evidenceEndMs: anchor + HOUR
    })).toMatchObject({ probe_id: '', probe_name: '' });

    const firstSparse = analyzeMetricResponse({
      metricSeries: series([[anchor - 30 * MINUTE, anchor + 30 * MINUTE, 20]], 10),
      metric: 'temp_c', bundle: bundle(anchor), evidenceEndMs: anchor + 130 * MINUTE
    });
    expect(firstSparse.qualification.state).toBe('sparse_first60');
    const bothSparse = analyzeMetricResponse({
      metricSeries: series([[anchor - 10 * MINUTE, anchor + 10 * MINUTE, 20]], 10),
      metric: 'temp_c', bundle: bundle(anchor), evidenceEndMs: anchor + 130 * MINUTE
    });
    expect(bothSparse.qualification.state).toBe('sparse_baseline_and_first60');
    expect(analyzeMetricResponse({
      metricSeries: series([[anchor - 10 * MINUTE, anchor + 10 * MINUTE, 20]], 10),
      metric: 'temp_c', bundle: bundle(anchor, 10, 'lights', 'ON'), evidenceEndMs: anchor + 130 * MINUTE
    }).lighting).toMatchObject({ state: 'metric_not_qualified' });
    expect(analyzeMetricResponse({
      metricSeries: series([[anchor - 10 * MINUTE, anchor + 10 * MINUTE, 20]], 10),
      metric: 'temp_c', bundle: bundle(anchor, 10, 'fan'), evidenceEndMs: anchor + HOUR
    }).fan).not.toBeNull();
    const sparseWet = analyzeMetricResponse({
      metricSeries: series([[anchor - 10 * MINUTE, anchor + 10 * MINUTE, 85]], 10),
      metric: 'humidity_pct', bundle: bundle(anchor, 10, 'mist'), evidenceEndMs: anchor + 130 * MINUTE
    });
    expect(sparseWet.wet_thresholds).toMatchObject({
      '80': { state: 'unavailable', reason: 'metric_not_qualified' },
      '70': { state: 'unavailable', reason: 'metric_not_qualified' }
    });
    const sparseLight = analyzeMetricResponse({
      metricSeries: series([[anchor - 10 * MINUTE, anchor + 10 * MINUTE, 20]], 10),
      metric: 'temp_c', bundle: bundle(anchor, 10, 'lights', 'ON'), evidenceEndMs: anchor + HOUR
    });
    expect(sparseLight).toMatchObject({
      status: 'report_truncated',
      lighting: { state: 'report_truncated', target: { reason: 'keeper_saved_target_unavailable' } }
    });
    const baselineTruncatedWet = analyzeMetricResponse({
      metricSeries: constant(anchor - 30 * MINUTE, anchor + 120 * MINUTE, 85, 10),
      metric: 'humidity_pct', bundle: bundle(anchor + HOUR, 10, 'mist'), evidenceEndMs: anchor
    });
    expect(baselineTruncatedWet).toMatchObject({
      status: 'report_truncated',
      wet_thresholds: {
        '80': { state: 'report_truncated' }, '70': { state: 'report_truncated' }
      },
      lighting: null
    });
    const baselineTruncatedLightHumidity = analyzeMetricResponse({
      metricSeries: constant(anchor - 30 * MINUTE, anchor + 120 * MINUTE, 60, 10),
      metric: 'humidity_pct', bundle: bundle(anchor + HOUR, 0, 'lights', 'ON'), evidenceEndMs: anchor
    });
    expect(baselineTruncatedLightHumidity).toMatchObject({
      status: 'report_truncated', wet_thresholds: null,
      lighting: { state: 'report_truncated', target: null }
    });
    const baselineTruncatedLightTemperature = analyzeMetricResponse({
      metricSeries: constant(anchor - 30 * MINUTE, anchor + 120 * MINUTE, 20, 10),
      metric: 'temp_c', bundle: bundle(anchor + HOUR, 0, 'lights', 'ON'), evidenceEndMs: anchor,
      environmentTargets: { temperature_day: { min_c: 25 } }
    });
    expect(baselineTruncatedLightTemperature).toMatchObject({
      status: 'report_truncated',
      lighting: { state: 'report_truncated', target: { state: 'report_truncated', target_c: 25 } }
    });
    const baselineTruncatedMissingTarget = analyzeMetricResponse({
      metricSeries: constant(anchor - 30 * MINUTE, anchor + 120 * MINUTE, 20, 10),
      metric: 'temp_c', bundle: bundle(anchor + HOUR, 0, 'lights', 'ON'), evidenceEndMs: anchor
    });
    expect(baselineTruncatedMissingTarget).toMatchObject({
      status: 'report_truncated',
      lighting: { state: 'report_truncated', target: { reason: 'keeper_saved_target_unavailable' } }
    });
    expect(analyzeMetricResponse({
      metricSeries: constant(anchor - 30 * MINUTE, anchor + 60 * MINUTE, 20, 10),
      metric: 'temp_c',
      bundle: { anchor_ms: anchor, end_ms: anchor + 10 * MINUTE,
        occurrences: [{ type: 'fan', start_ms: anchor, end_ms: anchor + 10 * MINUTE }] },
      evidenceEndMs: anchor + HOUR
    }).fan).not.toBeNull();
    const complete = analyzeMetricResponse({
      metricSeries: constant(anchor - 30 * MINUTE, anchor + 120 * MINUTE, 20, 10),
      metric: 'temp_c', bundle: bundle(anchor), evidenceEndMs: anchor + 130 * MINUTE
    });
    expect(complete.status).toBe('complete');
  });

  test('pure API consumes composites, uses half-open membership, and emits per-probe metrics', () => {
    const anchor = 2 * HOUR;
    const temp = constant(anchor - 30 * MINUTE, anchor + 130 * MINUTE, 25, 10);
    const humidity = constant(anchor - 30 * MINUTE, anchor + 130 * MINUTE, 80, 10);
    const result = buildEventResponseEvidence({
      occurrences: [event(anchor, 10), event(anchor + 3 * HOUR, 10)],
      windows: [
        { id: 'first', start_ms: anchor, end_ms: anchor + 3 * HOUR, evidence_end_ms: anchor + 130 * MINUTE },
        { id: 'second', start_ms: anchor + 3 * HOUR, end_ms: anchor + 4 * HOUR, evidence_end_ms: anchor + 4 * HOUR }
      ],
      series_by_window: {
        first: [{ series_id: 'probe-z', name: 'Arbitrary probe', metrics: { temp_c: temp, humidity_pct: humidity } }],
        second: []
      }
    });
    expect(result.contract_version).toBe('sensor-report-event-response-v1');
    expect(result.windows[0].window.id).toBe('first');
    expect(result.windows.map(item => item.scheduled_bundle_count)).toEqual([1, 1]);
    expect(result.windows[0].observations).toHaveLength(1);
    expect(Object.keys(result.windows[0].observations[0].metrics)).toEqual(['temp_c', 'humidity_pct', 'dew_point_c']);
    expect(result.windows[0].signatures).toHaveLength(3);
    expect(result.windows[1].observations).toEqual([]);
    const directProbes = [{ series_id: 'direct', metrics: { temp_c: temp, humidity_pct: humidity } }];
    const objectInput = buildEventResponseEvidence({
      occurrences: [event(anchor, 10)],
      windows: [{ id: 'object', start_ms: anchor, end_ms: anchor + HOUR, metric_series: {
        p2: { temp_c: temp, humidity_pct: humidity }
      } }]
    });
    expect(objectInput.windows[0].observations[0].probe_id).toBe('p2');
    const metricSeriesArray = buildEventResponseEvidence({
      occurrences: [event(anchor, 10)], metric_series: directProbes,
      windows: [{ id: 'metric-array', start_ms: anchor, end_ms: anchor + HOUR }]
    });
    expect(metricSeriesArray.windows[0].observations[0].probe_id).toBe('direct');
    const metricSeriesWrapped = buildEventResponseEvidence({
      occurrences: [event(anchor, 10)], metric_series: {
        wrapped: { name: 'Wrapped', metrics: { temp_c: temp, humidity_pct: humidity } }
      },
      windows: [{ id: 'metric-wrapped', start_ms: anchor, end_ms: anchor + HOUR }]
    });
    expect(metricSeriesWrapped.windows[0].observations[0]).toMatchObject({
      probe_id: 'wrapped', probe_name: 'Wrapped'
    });
    const noProbes = buildEventResponseEvidence({
      occurrences: [event(anchor, 10)], windows: [{ id: 'none', start_ms: anchor, end_ms: anchor + HOUR }]
    });
    expect(noProbes.windows[0].observations).toEqual([]);
    const precedence = buildEventResponseEvidence({
      occurrences: [event(anchor, 10)],
      probes: [{ series_id: 'options', metrics: { temp_c: temp, humidity_pct: humidity } }],
      windows: [{ id: 'precedence', start_ms: anchor, end_ms: anchor + HOUR,
        probes: [{ series_id: 'window', metrics: { temp_c: temp, humidity_pct: humidity } }] }]
    });
    expect(precedence.windows[0].observations[0].probe_id).toBe('window');
    const sortedProbes = buildEventResponseEvidence({
      occurrences: [event(anchor, 10)],
      probes: [
        { series_id: 'z', metrics: { temp_c: temp, humidity_pct: humidity } },
        { series_id: 'a', metrics: { temp_c: temp, humidity_pct: humidity } }
      ],
      windows: [{ id: 'sorted', start_ms: anchor, end_ms: anchor + HOUR }]
    });
    expect(sortedProbes.windows[0].observations.map(item => item.probe_id)).toEqual(['a', 'z']);
    const optionsProbes = buildEventResponseEvidence({
      occurrences: [event(anchor, 10)], probes: directProbes,
      windows: [{ id: 'options-probes', start_ms: anchor, end_ms: anchor + HOUR }],
      evidence_end_ms: anchor + 120 * MINUTE
    });
    expect(optionsProbes.windows[0].observations[0].probe_id).toBe('direct');
    expect(buildEventResponseEvidence({
      occurrences: [event(anchor, 10)], probes: directProbes,
      windows: [{ start_ms: anchor, end_ms: anchor + HOUR }]
    }).windows[0].window.id).toBeNull();
    expect(() => buildEventResponseEvidence({
      occurrences: [event(anchor, 10)], probes: [{ metrics: { temp_c: temp, humidity_pct: humidity } }],
      windows: [{ start_ms: anchor, end_ms: anchor + HOUR }]
    })).toThrow('non-empty stable probe identity');
    expect(() => buildEventResponseEvidence({
      occurrences: [event(anchor, 10)],
      probes: [{ recorded_label: 'display-only', metrics: { temp_c: temp, humidity_pct: humidity } }],
      windows: [{ start_ms: anchor, end_ms: anchor + HOUR }]
    })).toThrow('non-empty stable probe identity');
    expect(() => buildEventResponseEvidence({
      occurrences: [event(anchor, 10)], probes: [directProbes[0], { ...directProbes[0] }],
      windows: [{ start_ms: anchor, end_ms: anchor + HOUR }]
    })).toThrow('Duplicate event-response probe identity');
    expect(buildEventResponseEvidence()).toEqual({ contract_version: 'sensor-report-event-response-v1', windows: [] });
  });

  test('every aggregate statistic carries its own n and threshold switches at ten', () => {
    expect(summarizeValues([1, 2, 3])).toEqual({ n: 3, median: 2, min: 1, max: 3 });
    expect(summarizeValues(Array.from({ length: 10 }, (_, index) => index + 1))).toEqual({
      n: 10, median: 5.5, p10: 1.9, p90: 9.1
    });

    const metricObservation = (value, qualifies = true) => ({
      status: qualifies ? 'complete' : 'sparse_first60',
      qualification: { qualifies },
      coverage: {
        baseline: { coverage_pct: 100 }, first60: { coverage_pct: qualifies ? 100 : 50 }, full120: { coverage_pct: 100 }
      },
      baseline: { mean: value },
      offsets: {
        '15m': { available: true, value },
        '30m': { available: value % 2 === 0, value },
        '60m': { available: false, value: null },
        '120m': { available: true, value }
      },
      extrema: { available: true, minimum: { value, elapsed_ms: 0 }, maximum: { value: value + 1, elapsed_ms: MINUTE } },
      recovery: { state: value % 2 ? 'unknown_gap' : 'recovered', elapsed_ms: value * MINUTE },
      wet_thresholds: null,
      fan: null,
      lighting: null
    });
    const observations = Array.from({ length: 11 }, (_, index) => ({
      signature: 'same', primary_signature: 'same', confounded: false, probe_id: 'p', probe_name: 'P',
      metrics: {
        temp_c: metricObservation(index + 1, index < 10),
        humidity_pct: metricObservation(index + 1, index < 10),
        dew_point_c: metricObservation(index + 1, index < 10)
      }
    }));
    const aggregate = aggregateEventResponses(observations).find(item => item.metric === 'temp_c');
    expect(aggregate).toMatchObject({ scheduled_count: 11, qualifying_count: 10 });
    expect(aggregate.qualification_counts).toEqual({ n: 11, qualified: 10, sparse_first60: 1 });
    expect(aggregate.coverage.baseline_pct.n).toBe(11);
    expect(aggregate.statistics.baseline_mean.n).toBe(10);
    expect(aggregate.statistics.offsets['30m'].n).toBe(5);
    expect(aggregate.statistics.offset_changes['30m']).toMatchObject({ n: 5, median: 0 });
    expect(aggregate.statistics.offsets['60m'].n).toBe(0);
    expect(aggregate.statistics.offsets['15m']).toMatchObject({ n: 10, p10: 1.9, p90: 9.1 });
    expect(aggregate.statistics.offset_states['15m']).toEqual({ n: 11, available: 11 });
    expect(aggregate.statistics.recovery_elapsed_ms.n).toBe(5);
    expect(aggregate.statistics.extrema.minimum_change.n).toBe(0);
    expect(aggregate.statistics.recovery_states).toEqual({ n: 11, recovered: 5, unknown_gap: 6 });
    expect(aggregate.statistics.offset_states['60m']).toEqual({ n: 11, unavailable: 11 });
    expect(aggregate.statistics.extrema.states).toEqual({ n: 0 });
    const optionalNulls = aggregateEventResponses([{
      signature: 'optional', series_id: 'series-fallback', name: 'Name fallback', confounded: false,
      metrics: {
        temp_c: { ...metricObservation(1), extrema: { available: false }, recovery: { state: null },
          lighting: { state: null, target: { available: false } } },
        humidity_pct: metricObservation(1), dew_point_c: metricObservation(1)
      }
    }]).find(item => item.metric === 'temp_c');
    expect(optionalNulls.probe_id).toBe('series-fallback');
    expect(optionalNulls.statistics.extrema.minimum_value.n).toBe(0);
    expect(optionalNulls.statistics.lighting.target_elapsed_ms.n).toBe(0);
    const emptyIdentityAggregate = aggregateEventResponses([{
      signature: 'empty-id', confounded: false,
      metrics: { temp_c: metricObservation(1), humidity_pct: metricObservation(1), dew_point_c: metricObservation(1) }
    }])[0];
    expect(emptyIdentityAggregate).toMatchObject({ probe_id: '', probe_name: '' });
    const recordedFallback = aggregateEventResponses([{
      signature: 'recorded', recorded_label: 'recorded-only', confounded: false,
      metrics: { temp_c: metricObservation(1), humidity_pct: metricObservation(1), dew_point_c: metricObservation(1) }
    }])[0];
    expect(recordedFallback).toMatchObject({ probe_id: 'recorded-only', probe_name: 'recorded-only' });
    const targetAggregateObservation = metricObservation(1);
    targetAggregateObservation.lighting = {
      state: 'available', response_rate_per_hour: 1,
      target: { available: true, elapsed_ms: MINUTE, state: 'reached' }
    };
    const targetAggregate = aggregateEventResponses([{
      signature: 'target', probe_id: 'p', probe_name: 'P', confounded: false,
      metrics: { temp_c: targetAggregateObservation, humidity_pct: metricObservation(1), dew_point_c: metricObservation(1) }
    }]).find(item => item.metric === 'temp_c');
    expect(targetAggregate.statistics.lighting.target_elapsed_ms).toMatchObject({ n: 1, median: MINUTE });
  });

  test('fan aggregates use fan-specific cycle and rebound qualification', () => {
    const fanMetric = ({ baseline = null, cycle = null, rebound = null, qualifies = false }) => ({
      status: qualifies ? 'complete' : 'sparse_first60',
      qualification: { qualifies },
      coverage: { baseline: { coverage_pct: 20 }, first60: { coverage_pct: 20 }, full120: { coverage_pct: 20 } },
      baseline: { mean: baseline },
      offsets: Object.fromEntries(['15m', '30m', '60m', '120m'].map(key => [key, { available: false }])),
      extrema: { available: false }, recovery: { state: 'unavailable' }, wet_thresholds: null,
      event_cycles: {}, lighting: null,
      fan: { state: 'available', cycle_change: cycle, rebound }
    });
    const observations = [{
      signature: 'fan', probe_id: 'p', probe_name: 'P', confounded: false,
      metrics: {
        temp_c: { ...fanMetric({ baseline: null, cycle: null, rebound: 4, qualifies: false }),
          fan: { state: 'available', cycle_change: null, rebound: 4,
            cycle_change_eligible: false, rebound_eligible: true,
            cycle: { qualifies: true }, rebound_window: { qualifies: true } } },
        humidity_pct: { ...fanMetric({ baseline: 60, cycle: -2, rebound: 3, qualifies: false }),
          fan: { state: 'available', cycle_change: -2, rebound: 3,
            cycle_change_eligible: true, rebound_eligible: true,
            cycle: { qualifies: true }, rebound_window: { qualifies: true } } },
        dew_point_c: { ...fanMetric({ baseline: 10, cycle: -1, rebound: null, qualifies: true }),
          fan: { state: 'available', cycle_change: -1, rebound: null,
            cycle_change_eligible: true, rebound_eligible: false,
            cycle: { qualifies: true }, rebound_window: { qualifies: false } } }
      }
    }];
    const aggregates = aggregateEventResponses(observations);
    expect(aggregates.find(item => item.metric === 'temp_c').statistics.fan.rebound.n).toBe(1);
    expect(aggregates.find(item => item.metric === 'temp_c').statistics.fan.cycle_change.n).toBe(0);
    expect(aggregates.find(item => item.metric === 'humidity_pct').statistics.fan.cycle_change.n).toBe(1);
    expect(aggregates.find(item => item.metric === 'humidity_pct').statistics.fan.rebound.n).toBe(1);
  });

  test('accepts canonical environment occurrences and buildMetricSeries-compatible composites end to end', () => {
    const start = Date.parse('2026-06-19T00:00:00Z');
    const occurrences = buildEnvironmentAnalysisOccurrences({ schedules: {
      mist_king: [{ id: 'rain', start_time: '08:00', duration_minutes: 10 }]
    } }, { start_ms: start, end_ms: start + 24 * HOUR, timezone: 'UTC' }).occurrences;
    const anchor = start + 8 * HOUR;
    const rows = [];
    for (let atMs = anchor - 40 * MINUTE; atMs <= anchor + 140 * MINUTE; atMs += 10 * MINUTE) {
      rows.push({ timestamp: new Date(atMs).toISOString(), readings: {
        'air-probe': { temp_c: 25, humidity_pct: 80 }
      } });
    }
    const build = metric => buildMetricSeries({
      history: { rows }, seriesId: 'air-probe', metric,
      window: { start_ms: anchor - 40 * MINUTE, end_ms: anchor + 140 * MINUTE,
        duration_ms: 180 * MINUTE, is_rolling: false }, timezone: 'UTC'
    });
    const result = buildEventResponseEvidence({
      occurrences,
      windows: [{ id: 'day', start_ms: start, end_ms: start + 24 * HOUR,
        evidence_end_ms: anchor + 130 * MINUTE }],
      probes: [{ series_id: 'air-probe', metrics: {
        temp_c: build('temp_c'), humidity_pct: build('humidity_pct')
      } }]
    });
    expect(result.windows[0]).toMatchObject({ scheduled_bundle_count: 1 });
    expect(result.windows[0].observations[0].probe_id).toBe('air-probe');
  });

  test('handles a moderate 30-day workload with bounded output', () => {
    const start = Date.parse('2026-01-01T00:00:00Z');
    const end = start + 30 * 24 * HOUR;
    const intervals = [];
    for (let atMs = start - 30 * MINUTE; atMs < end + 120 * MINUTE; atMs += 10 * MINUTE) {
      intervals.push([atMs, atMs + 10 * MINUTE, 25]);
    }
    const probes = Array.from({ length: 4 }, (_, index) => ({
      series_id: `probe-${index}`,
      metrics: { temp_c: series(intervals, 10), humidity_pct: series(intervals.map(item => [item[0], item[1], 75]), 10) }
    }));
    const occurrences = Array.from({ length: 30 }, (_, day) => event(
      start + day * 24 * HOUR + 8 * HOUR, 10, 'mist', 'run', `schedules.mist_king[${day % 2}]`
    ));
    const started = Date.now();
    const result = buildEventResponseEvidence({
      occurrences,
      windows: [{ id: '30d', start_ms: start, end_ms: end, evidence_end_ms: end + 120 * MINUTE }],
      probes
    });
    expect(Date.now() - started).toBeLessThan(5000);
    expect(result.windows[0].observations).toHaveLength(120);
    expect(result.windows[0].signatures.length).toBeLessThanOrEqual(24);
  });
});
