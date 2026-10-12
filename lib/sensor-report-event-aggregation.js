'use strict';

const { quantile, median } = require('./sensor-report-daily-evidence');
const { compareUtf8 } = require('./sensor-report-series');
const { RESPONSE_OFFSETS_MINUTES } = require('./sensor-report-event-metrics');

const METRICS = Object.freeze(['temp_c', 'humidity_pct', 'dew_point_c']);

function summarizeValues(values) {
  const finite = values.filter(Number.isFinite);
  if (!finite.length) return { n: 0, median: null, min: null, max: null };
  if (finite.length < 10) {
    return {
      n: finite.length,
      median: median(finite),
      min: Math.min(...finite),
      max: Math.max(...finite)
    };
  }
  return {
    n: finite.length,
    median: median(finite),
    p10: quantile(finite, 0.1),
    p90: quantile(finite, 0.9)
  };
}

function stateCounts(observations, accessor) {
  const counts = {};
  let n = 0;
  for (const observation of observations) {
    const state = accessor(observation);
    if (state) {
      counts[state] = (counts[state] || 0) + 1;
      n += 1;
    }
  }
  return { n, ...Object.fromEntries(Object.entries(counts).sort(([left], [right]) => compareUtf8(left, right))) };
}

function valuesFromQualified(observations, accessor) {
  return observations
    .map(item => item.qualification.qualifies ? accessor(item) : null)
    .filter(Number.isFinite);
}

function allFiniteValues(observations, accessor) {
  return observations.map(accessor).filter(Number.isFinite);
}

function aggregateOffsetChanges(observations, key) {
  return summarizeValues(valuesFromQualified(observations, item => {
    const offset = item.offsets[key];
    return offset.available && Number.isFinite(item.baseline.mean)
      ? offset.value - item.baseline.mean
      : null;
  }));
}

function offsetStateCounts(observations, key) {
  return stateCounts(observations, item => {
    const offset = item.offsets[key];
    return offset.available ? 'available' : (offset.state || offset.reason || 'unavailable');
  });
}

function aggregateMetricObservations(observations) {
  const offsets = Object.fromEntries(RESPONSE_OFFSETS_MINUTES.map(offset => {
    const key = `${offset}m`;
    return [key, summarizeValues(valuesFromQualified(observations,
      item => item.offsets[key].available ? item.offsets[key].value : null))];
  }));
  const offsetStates = Object.fromEntries(RESPONSE_OFFSETS_MINUTES.map(offset => {
    const key = `${offset}m`;
    return [key, offsetStateCounts(observations, key)];
  }));
  const wetThresholds = Object.fromEntries(['80', '70'].map(threshold => [threshold, {
    elapsed_ms: summarizeValues(valuesFromQualified(observations,
      item => item.wet_thresholds?.[threshold]?.available ? item.wet_thresholds[threshold].elapsed_ms : null)),
    states: stateCounts(observations, item => item.wet_thresholds?.[threshold]?.state)
  }]));
  return {
    scheduled_count: observations.length,
    qualifying_count: observations.filter(item => item.qualification.qualifies).length,
    status_counts: stateCounts(observations, item => item.status),
    qualification_counts: stateCounts(observations, item => item.qualification.state ||
      (item.qualification.qualifies ? 'qualified' : item.status)),
    coverage: {
      baseline_pct: summarizeValues(observations.map(item => item.coverage.baseline.coverage_pct)),
      first60_pct: summarizeValues(observations.map(item => item.coverage.first60.coverage_pct)),
      full120_pct: summarizeValues(observations.map(item => item.coverage.full120.coverage_pct)),
      first60_states: stateCounts(observations, item => item.coverage.first60.state),
      full120_states: stateCounts(observations, item => item.coverage.full120.state)
    },
    statistics: {
      baseline_mean: summarizeValues(valuesFromQualified(observations, item => item.baseline.mean)),
      offsets,
      offset_states: offsetStates,
      offset_changes: Object.fromEntries(RESPONSE_OFFSETS_MINUTES.map(offset => {
        const key = `${offset}m`;
        return [key, aggregateOffsetChanges(observations, key)];
      })),
      extrema: {
        states: stateCounts(observations, item => item.extrema.state || item.extrema.reason),
        minimum_value: summarizeValues(valuesFromQualified(observations,
          item => item.extrema.available ? item.extrema.minimum.value : null)),
        minimum_elapsed_ms: summarizeValues(valuesFromQualified(observations,
          item => item.extrema.available ? item.extrema.minimum.elapsed_ms : null)),
        minimum_change: summarizeValues(valuesFromQualified(observations,
          item => item.extrema.available ? item.extrema.minimum.change_from_baseline : null)),
        maximum_value: summarizeValues(valuesFromQualified(observations,
          item => item.extrema.available ? item.extrema.maximum.value : null)),
        maximum_elapsed_ms: summarizeValues(valuesFromQualified(observations,
          item => item.extrema.available ? item.extrema.maximum.elapsed_ms : null)),
        maximum_change: summarizeValues(valuesFromQualified(observations,
          item => item.extrema.available ? item.extrema.maximum.change_from_baseline : null))
      },
      recovery_elapsed_ms: summarizeValues(valuesFromQualified(observations,
        item => item.recovery.state === 'recovered' ? item.recovery.elapsed_ms : null)),
      recovery_states: stateCounts(observations, item => item.recovery.state),
      wet_thresholds: wetThresholds,
      fan: {
        cycle_change: summarizeValues(allFiniteValues(observations, item =>
          item.fan?.cycle_change_eligible
            ? item.fan.cycle_change
            : null)),
        rebound: summarizeValues(allFiniteValues(observations, item =>
          item.fan?.rebound_eligible
            ? item.fan.rebound
            : null)),
        states: stateCounts(observations, item => item.fan?.state)
      },
      event_cycles: Object.fromEntries(['fog', 'mist'].map(system => [system, {
        cycle_change: summarizeValues(valuesFromQualified(observations,
          item => item.event_cycles?.[system]?.cycle_change)),
        states: stateCounts(observations, item => item.event_cycles?.[system]?.state)
      }])),
      lighting: {
        response_rate_per_hour: summarizeValues(valuesFromQualified(observations,
          item => item.lighting?.response_rate_per_hour)),
        target_elapsed_ms: summarizeValues(valuesFromQualified(observations,
          item => item.lighting?.target?.available ? item.lighting.target.elapsed_ms : null)),
        states: stateCounts(observations, item => item.lighting?.state),
        target_states: stateCounts(observations, item => item.lighting?.target?.state)
      }
    }
  };
}

function stableObservationProbeId(observation) {
  return String(observation.probe_id || observation.series_id || observation.recorded_label || '');
}

function aggregateEventResponses(observations) {
  const groups = new Map();
  for (const observation of observations) {
    for (const metric of METRICS) {
      const probeId = stableObservationProbeId(observation);
      const key = JSON.stringify([observation.signature, probeId, metric]);
      if (!groups.has(key)) groups.set(key, {
        signature: observation.signature,
        primary_signature: observation.primary_signature,
        confounded: observation.confounded,
        compound: observation.compound === true,
        probe_id: probeId,
        probe_name: observation.probe_name || observation.name || observation.recorded_label || probeId,
        metric,
        observations: []
      });
      groups.get(key).observations.push(observation.metrics[metric]);
    }
  }
  return Array.from(groups.values())
    .sort((left, right) => compareUtf8(left.signature, right.signature) ||
      compareUtf8(left.probe_id, right.probe_id) || compareUtf8(left.metric, right.metric))
    .map(group => ({
      signature: group.signature,
      primary_signature: group.primary_signature,
      confounded: group.confounded,
      compound: group.compound,
      probe_id: group.probe_id,
      probe_name: group.probe_name,
      metric: group.metric,
      ...aggregateMetricObservations(group.observations)
    }));
}

module.exports = {
  summarizeValues,
  aggregateEventResponses
};
