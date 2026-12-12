'use strict';

const { calculateDewPointC } = require('./psychrometrics');
const {
  MINUTE_MS,
  BASELINE_MS,
  RESPONSE_HORIZON_MS,
  occurrenceStart,
  occurrenceEnd
} = require('./sensor-report-event-bundles');

const FIRST_RESPONSE_MS = 60 * MINUTE_MS;
const MIN_COVERAGE_PCT = 80;
const RESPONSE_OFFSETS_MINUTES = Object.freeze([15, 30, 60, 120]);
const PREPARED_SERIES = Symbol.for('keeper.sensor-report.prepared-series');
const REPORT_TRUNCATED = 'report_truncated';

function isReportTruncated(evidenceEndMs, requiredEndMs) {
  return Number.isFinite(evidenceEndMs) && evidenceEndMs < requiredEndMs;
}

function reportTruncated(fields) {
  return { available: false, state: REPORT_TRUNCATED, reason: REPORT_TRUNCATED, ...fields };
}

function truncateMetricResult(result, metric, wet, lighting) {
  const truncated = reportTruncated({ elapsed_ms: null });
  const missingTarget = lighting?.target?.reason === 'keeper_saved_target_unavailable';
  return {
    ...result,
    status: REPORT_TRUNCATED,
    extrema: { ...truncated, minimum: null, maximum: null },
    recovery: truncated,
    wet_thresholds: wet && metric === 'humidity_pct' ? {
      '80': { ...truncated, threshold_pct: 80 },
      '70': { ...truncated, threshold_pct: 70 }
    } : null,
    lighting: lighting ? {
      ...lighting,
      available: false,
      state: REPORT_TRUNCATED,
      response_rate_per_hour: null,
      target: metric === 'temp_c' && lighting.target
        ? (missingTarget ? lighting.target : { ...lighting.target, ...truncated })
        : null
    } : null
  };
}

function intervalStart(interval) {
  return Number.isFinite(interval?.startMs) ? interval.startMs : interval?.start_ms;
}

function intervalEnd(interval) {
  return Number.isFinite(interval?.endMs) ? interval.endMs : interval?.end_ms;
}

function compareSupportedIntervals(left, right) {
  return intervalStart(left) - intervalStart(right) || intervalEnd(left) - intervalEnd(right);
}

function isAlreadyPreparedIntervals(intervals) {
  if (!Array.isArray(intervals) || intervals.length === 0) return true;
  for (let i = 0; i < intervals.length; i++) {
    const item = intervals[i];
    if (!item || typeof item !== 'object') return false;
    const s = item.startMs;
    const e = item.endMs;
    if (typeof s !== 'number' || !Number.isFinite(s)) return false;
    if (typeof e !== 'number' || !Number.isFinite(e) || e <= s) return false;
    if (typeof item.durationMs !== 'number' || item.durationMs !== e - s) return false;
    if (typeof item.value !== 'number' || !Number.isFinite(item.value)) return false;
    if (i > 0) {
      const prev = intervals[i - 1];
      if (prev.startMs > s || (prev.startMs === s && prev.endMs > e)) return false;
    }
  }
  return true;
}

function prepareMetricSeries(metricSeries) {
  if (metricSeries?.[PREPARED_SERIES]) return metricSeries;
  const rawIntervals = Array.isArray(metricSeries?.supportedIntervals) ? metricSeries.supportedIntervals : [];
  if (rawIntervals[PREPARED_SERIES] || isAlreadyPreparedIntervals(rawIntervals)) {
    return {
      ...(metricSeries || {}),
      supportedIntervals: rawIntervals,
      [PREPARED_SERIES]: true
    };
  }
  const supportedIntervals = rawIntervals
    .filter(interval => Number.isFinite(intervalStart(interval)) &&
      Number.isFinite(intervalEnd(interval)) && intervalEnd(interval) > intervalStart(interval) &&
      Number.isFinite(interval.value))
    .map(interval => ({
      startMs: intervalStart(interval),
      endMs: intervalEnd(interval),
      durationMs: intervalEnd(interval) - intervalStart(interval),
      value: interval.value
    }))
    .sort(compareSupportedIntervals);
  return {
    ...metricSeries,
    supportedIntervals,
    [PREPARED_SERIES]: true
  };
}

function firstIntervalIndex(intervals, atMs) {
  let low = 0;
  let high = intervals.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (intervals[middle].endMs <= atMs) low = middle + 1;
    else high = middle;
  }
  return low;
}

function measureSupportedWindow(metricSeries, startMs, endMs, evidenceEndMs = Infinity) {
  const prepared = prepareMetricSeries(metricSeries);
  const durationMs = Math.max(0, endMs - startMs);
  const supportedEndMs = Math.max(startMs, Math.min(endMs, evidenceEndMs));
  let supportedMs = 0;
  let weighted = 0;
  for (let index = firstIntervalIndex(prepared.supportedIntervals, startMs);
    index < prepared.supportedIntervals.length; index += 1) {
    const interval = prepared.supportedIntervals[index];
    if (interval.startMs >= supportedEndMs) break;
    const start = Math.max(startMs, interval.startMs);
    const end = Math.min(supportedEndMs, interval.endMs);
    const overlap = end - start;
    supportedMs += overlap;
    weighted += overlap * interval.value;
  }
  return {
    duration_ms: durationMs,
    supported_ms: supportedMs,
    coverage_pct: durationMs > 0 ? (supportedMs / durationMs) * 100 : null,
    ...(isReportTruncated(evidenceEndMs, endMs) ? { state: REPORT_TRUNCATED } : {}),
    mean: supportedMs > 0 ? weighted / supportedMs : null
  };
}

function intervalCoveringPrepared(prepared, atMs) {
  const index = firstIntervalIndex(prepared.supportedIntervals, atMs);
  const interval = prepared.supportedIntervals[index];
  return interval && interval.startMs <= atMs && atMs < interval.endMs ? interval : null;
}

function supportedValueAt(metricSeries, atMs) {
  return intervalCoveringPrepared(prepareMetricSeries(metricSeries), atMs)?.value ?? null;
}

function metricCadenceMs(metricSeries) {
  const cadenceMs = metricSeries?.cadence?.cadence_ms;
  return metricSeries?.cadence?.available === true && Number.isFinite(cadenceMs) && cadenceMs > 0
    ? cadenceMs
    : null;
}

function deriveDewPointSeries(tempSeries, humiditySeries) {
  const temperature = prepareMetricSeries(tempSeries);
  const humidity = prepareMetricSeries(humiditySeries);
  const tempCadence = metricCadenceMs(temperature);
  const humidityCadence = metricCadenceMs(humidity);
  const cadenceMs = tempCadence && humidityCadence ? Math.max(tempCadence, humidityCadence) : null;
  const supportedIntervals = [];
  let tempIndex = 0;
  let humidityIndex = 0;
  while (tempIndex < temperature.supportedIntervals.length && humidityIndex < humidity.supportedIntervals.length) {
    const temp = temperature.supportedIntervals[tempIndex];
    const rh = humidity.supportedIntervals[humidityIndex];
    const startMs = Math.max(temp.startMs, rh.startMs);
    const endMs = Math.min(temp.endMs, rh.endMs);
    if (endMs > startMs) {
      const value = calculateDewPointC(temp.value, rh.value);
      if (value !== null) supportedIntervals.push({ startMs, endMs, durationMs: endMs - startMs, value });
    }
    if (temp.endMs <= rh.endMs) tempIndex += 1;
    if (rh.endMs <= temp.endMs) humidityIndex += 1;
  }
  return prepareMetricSeries({
    cadence: {
      available: cadenceMs !== null,
      cadence_ms: cadenceMs,
      cadence_minutes: cadenceMs === null ? null : cadenceMs / MINUTE_MS,
      reason: cadenceMs === null ? 'paired_cadence_unavailable' : null
    },
    supportedIntervals,
    derived_from: ['temp_c', 'humidity_pct'],
    pairing: 'co_temporal_supported_intersection'
  });
}

function offsetEvidence(metricSeries, anchorMs, offsetMinutes, evidenceEndMs = Infinity) {
  const cadenceMs = metricCadenceMs(metricSeries);
  const offsetMs = offsetMinutes * MINUTE_MS;
  if (isReportTruncated(evidenceEndMs, anchorMs + offsetMs)) {
    return reportTruncated({ value: null });
  }
  if (cadenceMs === null) return { available: false, reason: 'cadence_unavailable', value: null };
  if (cadenceMs > offsetMs) return { available: false, reason: 'cadence_exceeds_offset', value: null };
  const value = supportedValueAt(metricSeries, anchorMs + offsetMs);
  return value === null
    ? { available: false, reason: 'unsupported_at_offset', value: null }
    : { available: true, reason: null, value, at_ms: anchorMs + offsetMs };
}

function extremaEvidence(metricSeries, anchorMs, evidenceEndMs = Infinity) {
  const prepared = prepareMetricSeries(metricSeries);
  const cadenceMs = metricCadenceMs(prepared);
  const candidates = [];
  const horizonEndMs = anchorMs + RESPONSE_HORIZON_MS;
  const truncated = isReportTruncated(evidenceEndMs, horizonEndMs);
  const endMs = Math.min(horizonEndMs, evidenceEndMs);
  for (let index = firstIntervalIndex(prepared.supportedIntervals, anchorMs);
    index < prepared.supportedIntervals.length; index += 1) {
    const interval = prepared.supportedIntervals[index];
    if (interval.startMs >= endMs) break;
    const startMs = Math.max(anchorMs, interval.startMs);
    candidates.push({ value: interval.value, at_ms: startMs });
  }
  if (!candidates.length) {
    return truncated
      ? reportTruncated({ minimum: null, maximum: null })
      : { available: false, reason: 'no_supported_response', minimum: null, maximum: null };
  }
  let minimum = candidates[0];
  let maximum = candidates[0];
  for (const candidate of candidates.slice(1)) {
    if (candidate.value < minimum.value) minimum = candidate;
    if (candidate.value > maximum.value) maximum = candidate;
  }
  const decorate = point => ({
    value: point.value,
    at_ms: point.at_ms,
    elapsed_ms: point.at_ms - anchorMs,
    timing_uncertainty_ms: cadenceMs
  });
  if (truncated) {
    return reportTruncated({ minimum: null, maximum: null });
  }
  return { available: true, reason: null, minimum: decorate(minimum), maximum: decorate(maximum) };
}

function extremaWithBaseline(metricSeries, anchorMs, baselineMean, evidenceEndMs) {
  const extrema = extremaEvidence(metricSeries, anchorMs, evidenceEndMs);
  if (!extrema.available || !Number.isFinite(baselineMean)) return extrema;
  return {
    ...extrema,
    minimum: { ...extrema.minimum, change_from_baseline: extrema.minimum.value - baselineMean },
    maximum: { ...extrema.maximum, change_from_baseline: extrema.maximum.value - baselineMean }
  };
}

function nextSupportedStart(prepared, cursorMs, limitMs) {
  const index = firstIntervalIndex(prepared.supportedIntervals, cursorMs);
  const startMs = prepared.supportedIntervals[index]?.startMs;
  return Number.isFinite(startMs) && startMs > cursorMs && startMs < limitMs ? startMs : null;
}

function recoveryEvidence(metricSeries, bundle, baselineMean, metric, evidenceEndMs) {
  const prepared = prepareMetricSeries(metricSeries);
  const startMs = bundle.end_ms > bundle.anchor_ms ? bundle.end_ms : bundle.anchor_ms;
  const capMs = startMs + RESPONSE_HORIZON_MS;
  const truncated = isReportTruncated(evidenceEndMs, capMs);
  const cadenceMs = metricCadenceMs(prepared);
  if (cadenceMs === null || !Number.isFinite(baselineMean)) {
    return { available: false, state: 'unavailable', reason: cadenceMs === null ? 'cadence_unavailable' : 'baseline_unavailable', elapsed_ms: null };
  }
  const tolerance = metric === 'humidity_pct' ? 5 : 0.5;
  const limitMs = Math.min(capMs, evidenceEndMs);
  let cursorMs = startMs;
  let runStartMs = null;
  let hadGap = false;
  let recoveredAtMs = null;
  while (cursorMs < limitMs) {
    const interval = intervalCoveringPrepared(prepared, cursorMs);
    if (!interval) {
      const nextStart = nextSupportedStart(prepared, cursorMs, limitMs);
      if (!Number.isFinite(nextStart)) { hadGap = true; break; }
      hadGap = true;
      runStartMs = null;
      cursorMs = nextStart;
      continue;
    }
    const segmentEnd = Math.min(interval.endMs, limitMs);
    if (Math.abs(interval.value - baselineMean) <= tolerance) {
      if (runStartMs === null) runStartMs = cursorMs;
      if (segmentEnd - runStartMs >= cadenceMs) { recoveredAtMs = runStartMs; break; }
    } else {
      runStartMs = null;
    }
    cursorMs = segmentEnd;
  }
  if (recoveredAtMs !== null) {
    if (hadGap) return { available: false, state: 'unknown_gap', reason: 'support_gap_before_resolution', elapsed_ms: null };
    return { available: true, state: 'recovered', reason: null, elapsed_ms: recoveredAtMs - startMs, tolerance };
  }
  if (hadGap) return { available: false, state: 'unknown_gap', reason: 'support_gap_before_resolution', elapsed_ms: null };
  if (truncated) return reportTruncated({ elapsed_ms: null });
  return { available: true, state: 'unrecovered_within_window', reason: null, elapsed_ms: null, tolerance };
}

function thresholdReachedWithoutGap(prepared, startMs, endMs, threshold) {
  if (startMs === endMs) {
    const interval = intervalCoveringPrepared(prepared, endMs);
    return { reached_at_ms: interval && interval.value >= threshold ? endMs : null, gap: !interval };
  }
  let cursorMs = startMs;
  while (cursorMs < endMs) {
    const interval = intervalCoveringPrepared(prepared, cursorMs);
    if (!interval) return { reached_at_ms: null, gap: true };
    if (interval.value >= threshold) return { reached_at_ms: cursorMs, gap: false };
    cursorMs = Math.min(interval.endMs, endMs);
  }
  const endInterval = intervalCoveringPrepared(prepared, endMs);
  if (!endInterval) return { reached_at_ms: null, gap: true };
  return { reached_at_ms: endInterval.value >= threshold ? endMs : null, gap: false };
}

function firstSupportGap(prepared, startMs, endMs) {
  let cursorMs = startMs;
  while (cursorMs < endMs) {
    const interval = intervalCoveringPrepared(prepared, cursorMs);
    if (!interval) return cursorMs;
    cursorMs = Math.min(interval.endMs, endMs);
  }
  return null;
}

function wetThresholdEvidence(metricSeries, bundle, threshold, evidenceEndMs) {
  const prepared = prepareMetricSeries(metricSeries);
  const capMs = bundle.end_ms + RESPONSE_HORIZON_MS;
  const truncated = isReportTruncated(evidenceEndMs, capMs);
  const observedBundleEndMs = Math.min(bundle.end_ms, evidenceEndMs);
  const reach = thresholdReachedWithoutGap(prepared, bundle.anchor_ms, observedBundleEndMs, threshold);
  const reachedAt = reach.reached_at_ms;
  if (reach.gap) {
    if (isReportTruncated(evidenceEndMs, bundle.end_ms)) {
      return reportTruncated({ threshold_pct: threshold, elapsed_ms: null });
    }
    return { available: false, state: 'unknown_gap', reason: 'support_gap_before_threshold_reach', threshold_pct: threshold, elapsed_ms: null };
  }
  if (reachedAt === null) {
    if (isReportTruncated(evidenceEndMs, bundle.end_ms)) {
      return reportTruncated({ threshold_pct: threshold, elapsed_ms: null });
    }
    return { available: false, state: 'threshold_not_reached', reason: 'threshold_not_reached', threshold_pct: threshold, elapsed_ms: null };
  }
  if (isReportTruncated(evidenceEndMs, bundle.end_ms)) {
    return reportTruncated({ threshold_pct: threshold, reached_at_ms: reachedAt, elapsed_ms: null });
  }
  const gapBeforeEnd = firstSupportGap(prepared, reachedAt, bundle.end_ms);
  if (gapBeforeEnd !== null) {
    return { available: false, state: 'unknown_gap', reason: 'support_gap_before_crossing', threshold_pct: threshold, reached_at_ms: reachedAt, elapsed_ms: null };
  }
  const atEnd = supportedValueAt(prepared, bundle.end_ms);
  if (atEnd !== null && atEnd < threshold) {
    return { available: true, state: 'already_below_at_end', reason: null, threshold_pct: threshold, reached_at_ms: reachedAt, elapsed_ms: 0 };
  }
  const limitMs = Math.min(capMs, evidenceEndMs);
  let cursorMs = bundle.end_ms;
  let hadGap = false;
  let crossedAtMs = null;
  while (cursorMs < limitMs) {
    const interval = intervalCoveringPrepared(prepared, cursorMs);
    if (!interval) {
      const nextStart = nextSupportedStart(prepared, cursorMs, limitMs);
      if (!Number.isFinite(nextStart)) { hadGap = true; break; }
      hadGap = true;
      cursorMs = nextStart;
      continue;
    }
    if (interval.value < threshold) { crossedAtMs = cursorMs; break; }
    cursorMs = Math.min(interval.endMs, limitMs);
  }
  if (crossedAtMs !== null) {
    if (hadGap) {
      return { available: false, state: 'unknown_gap', reason: 'support_gap_before_crossing', threshold_pct: threshold, reached_at_ms: reachedAt, elapsed_ms: null };
    }
    return { available: true, state: 'crossed_below', reason: null, threshold_pct: threshold, reached_at_ms: reachedAt, elapsed_ms: crossedAtMs - bundle.end_ms };
  }
  if (hadGap) {
    return { available: false, state: 'unknown_gap', reason: 'support_gap_before_crossing', threshold_pct: threshold, reached_at_ms: reachedAt, elapsed_ms: null };
  }
  if (truncated) {
    return reportTruncated({ threshold_pct: threshold, reached_at_ms: reachedAt, elapsed_ms: null });
  }
  return { available: true, state: 'not_below_within_window', reason: null, threshold_pct: threshold, reached_at_ms: reachedAt, elapsed_ms: null };
}

function mergeRanges(ranges) {
  const ordered = ranges.slice().sort((left, right) => left.start_ms - right.start_ms || left.end_ms - right.end_ms);
  const merged = [];
  for (const range of ordered) {
    const current = merged.at(-1);
    if (!current || range.start_ms > current.end_ms) merged.push({ ...range });
    else current.end_ms = Math.max(current.end_ms, range.end_ms);
  }
  return merged;
}

function measureRanges(metricSeries, ranges, evidenceEndMs) {
  const measurements = ranges.map(range =>
    measureSupportedWindow(metricSeries, range.start_ms, range.end_ms, evidenceEndMs));
  const durationMs = measurements.reduce((sum, item) => sum + item.duration_ms, 0);
  const supportedMs = measurements.reduce((sum, item) => sum + item.supported_ms, 0);
  const weighted = measurements.reduce((sum, item) => sum + (item.mean === null ? 0 : item.mean * item.supported_ms), 0);
  return {
    duration_ms: durationMs,
    supported_ms: supportedMs,
    coverage_pct: (supportedMs / durationMs) * 100,
    mean: supportedMs > 0 ? weighted / supportedMs : null
  };
}

function fanEvidence(metricSeries, bundle, baselineMean, evidenceEndMs = Infinity) {
  const fanRanges = mergeRanges(bundle.occurrences
    .filter(item => (item.system || item.type) === 'fan' && occurrenceEnd(item) > occurrenceStart(item))
    .map(item => ({ start_ms: occurrenceStart(item), end_ms: occurrenceEnd(item) })));
  if (!fanRanges.length) {
    return { available: false, state: 'instant_or_zero_duration', cycle_change: null, rebound: null };
  }
  const fanEndMs = Math.max(...fanRanges.map(range => range.end_ms));
  const cycleTruncated = isReportTruncated(evidenceEndMs, fanEndMs);
  const reboundTruncated = isReportTruncated(evidenceEndMs, fanEndMs + FIRST_RESPONSE_MS);
  const cycle = measureRanges(metricSeries, fanRanges, evidenceEndMs);
  const reboundWindow = fanEndMs < evidenceEndMs
    ? measureSupportedWindow(metricSeries, fanEndMs, fanEndMs + FIRST_RESPONSE_MS, evidenceEndMs)
    : { duration_ms: FIRST_RESPONSE_MS, supported_ms: 0, coverage_pct: 0, mean: null };
  const cycleQualified = !cycleTruncated && cycle.coverage_pct >= MIN_COVERAGE_PCT;
  const reboundQualified = !reboundTruncated && reboundWindow.coverage_pct >= MIN_COVERAGE_PCT;
  const baselineAvailable = Number.isFinite(baselineMean);
  const cycleChangeEligible = cycleQualified && baselineAvailable;
  const reboundEligible = cycleQualified && reboundQualified;
  return {
    available: cycleChangeEligible || reboundEligible,
    state: cycleTruncated || reboundTruncated
      ? REPORT_TRUNCATED
      : (cycleQualified ? (baselineAvailable ? 'available' : 'baseline_unavailable') : 'sparse_cycle'),
    cycle: { ...cycle, qualifies: cycleQualified, ...(cycleTruncated ? { state: REPORT_TRUNCATED } : {}) },
    rebound_window: { ...reboundWindow, qualifies: reboundQualified,
      ...(reboundTruncated ? { state: REPORT_TRUNCATED } : {}) },
    cycle_change_eligible: cycleChangeEligible,
    rebound_eligible: reboundEligible,
    cycle_change: cycleChangeEligible ? cycle.mean - baselineMean : null,
    rebound: reboundEligible ? reboundWindow.mean - cycle.mean : null
  };
}

function eventSystemEvidence(metricSeries, bundle, baselineMean, system, evidenceEndMs = Infinity) {
  const ranges = mergeRanges(bundle.occurrences
    .filter(item => (item.system || item.type) === system && occurrenceEnd(item) > occurrenceStart(item))
    .map(item => ({ start_ms: occurrenceStart(item), end_ms: occurrenceEnd(item) })));
  if (!ranges.length) return null;
  const cycle = measureRanges(metricSeries, ranges, evidenceEndMs);
  const cycleTruncated = isReportTruncated(evidenceEndMs, Math.max(...ranges.map(range => range.end_ms)));
  const cycleQualified = !cycleTruncated && cycle.coverage_pct >= MIN_COVERAGE_PCT;
  return {
    system,
    available: cycleQualified && Number.isFinite(baselineMean),
    state: cycleTruncated
      ? REPORT_TRUNCATED
      : cycleQualified
      ? (Number.isFinite(baselineMean) ? 'available' : 'baseline_unavailable')
      : 'sparse_cycle',
    cycle: { ...cycle, qualifies: cycleQualified, ...(cycleTruncated ? { state: REPORT_TRUNCATED } : {}) },
    cycle_change: cycleQualified && Number.isFinite(baselineMean) ? cycle.mean - baselineMean : null
  };
}

function cycleEvidenceBySystem(metricSeries, bundle, baselineMean, evidenceEndMs) {
  return Object.fromEntries(['fog', 'mist'].map(system => [
    system,
    eventSystemEvidence(metricSeries, bundle, baselineMean, system, evidenceEndMs)
  ]).filter(([, value]) => value !== null));
}

function targetCrossingEvidence(metricSeries, anchorMs, target, direction, evidenceEndMs) {
  const prepared = prepareMetricSeries(metricSeries);
  if (!Number.isFinite(target)) {
    return { available: false, state: 'unavailable', reason: 'keeper_saved_target_unavailable', elapsed_ms: null, target_c: null, target_kind: 'keeper_saved' };
  }
  const horizonEndMs = anchorMs + RESPONSE_HORIZON_MS;
  const truncated = isReportTruncated(evidenceEndMs, horizonEndMs);
  const matches = direction === 'at_least' ? value => value >= target : value => value <= target;
  if (supportedValueAt(prepared, anchorMs) === null) {
    if (evidenceEndMs <= anchorMs) {
      return reportTruncated({ elapsed_ms: null, target_c: target, target_kind: 'keeper_saved' });
    }
    return { available: false, state: 'unavailable', reason: 'unsupported_at_anchor', elapsed_ms: null, target_c: target, target_kind: 'keeper_saved' };
  }
  let cursorMs = anchorMs;
  const limitMs = Math.min(horizonEndMs, evidenceEndMs);
  let hadGap = false;
  let candidateAt = null;
  while (cursorMs < limitMs) {
    const interval = intervalCoveringPrepared(prepared, cursorMs);
    if (!interval) {
      const nextStart = nextSupportedStart(prepared, cursorMs, limitMs);
      if (!Number.isFinite(nextStart)) { hadGap = true; break; }
      hadGap = true;
      cursorMs = nextStart;
      continue;
    }
    if (matches(interval.value)) { candidateAt = cursorMs; break; }
    cursorMs = Math.min(interval.endMs, limitMs);
  }
  if (candidateAt !== null) {
    if (hadGap) {
      return { available: false, state: 'unknown_gap', reason: 'support_gap_before_target', elapsed_ms: null, target_c: target, target_kind: 'keeper_saved' };
    }
    return { available: true, state: 'reached', reason: null, elapsed_ms: candidateAt - anchorMs, target_c: target, target_kind: 'keeper_saved' };
  }
  if (hadGap) {
    return { available: false, state: 'unknown_gap', reason: 'support_gap_before_target', elapsed_ms: null, target_c: target, target_kind: 'keeper_saved' };
  }
  if (truncated) {
    return reportTruncated({ elapsed_ms: null, target_c: target, target_kind: 'keeper_saved' });
  }
  return { available: false, state: 'target_not_reached', reason: 'target_not_reached', elapsed_ms: null, target_c: target, target_kind: 'keeper_saved' };
}

function lightingTargetForAction(targets, action) {
  if (action === 'ON') return { value: targets?.temperature_day?.min_c, direction: 'at_least' };
  if (action === 'OFF') return { value: targets?.temperature_night?.max_c, direction: 'at_most' };
  return null;
}

function lightingEvidence(metricSeries, metric, bundle, baselineMean, targets, evidenceEndMs, offsets) {
  const transitions = bundle.occurrences.filter(item => ['lights', 'uvb'].includes(item.system || item.type));
  if (!transitions.length) return null;
  const actions = Array.from(new Set(transitions.map(item => item.action)));
  const at60 = offsets['60m'];
  const responseRate = Number.isFinite(baselineMean) && at60.available ? at60.value - baselineMean : null;
  const responseTruncated = at60.state === REPORT_TRUNCATED;
  const result = {
    available: metric === 'temp_c' && actions.length === 1 && responseRate !== null,
    action: actions.length === 1 ? actions[0] : null,
    state: actions.length !== 1
      ? 'ambiguous_transition_actions'
      : (metric !== 'temp_c' ? 'metric_not_applicable'
        : (responseTruncated ? REPORT_TRUNCATED : (responseRate !== null ? 'available' : 'response_rate_unavailable'))),
    response_rate_per_hour: metric === 'temp_c' ? responseRate : null,
    target: null
  };
  if (metric !== 'temp_c' || actions.length !== 1) return result;
  const target = lightingTargetForAction(targets, actions[0]);
  if (!target) return { ...result, available: false, state: 'action_not_applicable', response_rate_per_hour: null };
  result.target = targetCrossingEvidence(
    metricSeries,
    bundle.anchor_ms,
    target.value,
    target.direction,
    evidenceEndMs
  );
  return result.target.state === REPORT_TRUNCATED
    ? { ...result, available: false, state: REPORT_TRUNCATED, response_rate_per_hour: null }
    : result;
}

function qualificationState(baselineCoverage, firstCoverage) {
  const baselineOk = baselineCoverage >= MIN_COVERAGE_PCT;
  const firstOk = firstCoverage >= MIN_COVERAGE_PCT;
  if (baselineOk && firstOk) return 'qualified';
  if (!baselineOk && !firstOk) return 'sparse_baseline_and_first60';
  return baselineOk ? 'sparse_first60' : 'sparse_baseline';
}

function analyzeMetricResponse({ metricSeries, metric, bundle, evidenceEndMs, environmentTargets = {} }) {
  const prepared = prepareMetricSeries(metricSeries);
  const anchorMs = bundle.anchor_ms;
  const baseline = measureSupportedWindow(prepared, anchorMs - BASELINE_MS, anchorMs, evidenceEndMs);
  const first60 = measureSupportedWindow(prepared, anchorMs, anchorMs + FIRST_RESPONSE_MS, evidenceEndMs);
  const full120 = measureSupportedWindow(prepared, anchorMs, anchorMs + RESPONSE_HORIZON_MS, evidenceEndMs);
  const baselineTruncated = isReportTruncated(evidenceEndMs, anchorMs);
  const first60Truncated = isReportTruncated(evidenceEndMs, anchorMs + FIRST_RESPONSE_MS);
  const responseTruncated = isReportTruncated(
    evidenceEndMs,
    Math.max(anchorMs + RESPONSE_HORIZON_MS, bundle.end_ms + RESPONSE_HORIZON_MS)
  );
  const state = baselineTruncated || first60Truncated
    ? REPORT_TRUNCATED
    : qualificationState(baseline.coverage_pct, first60.coverage_pct);
  const qualifies = state === 'qualified';
  const baselineMean = baseline.coverage_pct >= MIN_COVERAGE_PCT ? baseline.mean : null;
  const offsets = Object.fromEntries(RESPONSE_OFFSETS_MINUTES.map(offset => [
    `${offset}m`, offsetEvidence(prepared, anchorMs, offset, evidenceEndMs)
  ]));
  const systems = new Set(bundle.occurrences.map(item => item.system || item.type));
  const wet = systems.has('fog') || systems.has('mist');
  const fan = systems.has('fan') ? fanEvidence(prepared, bundle, baselineMean, evidenceEndMs) : null;
  const eventCycles = cycleEvidenceBySystem(prepared, bundle, baselineMean, evidenceEndMs);
  const lighting = lightingEvidence(prepared, metric, bundle, baselineMean, environmentTargets, evidenceEndMs, offsets);
  const extrema = extremaWithBaseline(prepared, anchorMs, baselineMean, evidenceEndMs);
  const recovery = recoveryEvidence(prepared, bundle, baselineMean, metric, evidenceEndMs);
  const wetThresholds = wet && metric === 'humidity_pct' ? {
    '80': wetThresholdEvidence(prepared, bundle, 80, evidenceEndMs),
    '70': wetThresholdEvidence(prepared, bundle, 70, evidenceEndMs)
  } : null;
  const baseResult = {
    metric,
    qualification: { qualifies, state, minimum_coverage_pct: MIN_COVERAGE_PCT },
    coverage: { baseline, first60, full120 },
    baseline: {
      available: baselineMean !== null,
      reason: baselineMean === null ? 'insufficient_baseline_coverage' : null,
      mean: baselineMean
    },
    offsets,
    fan,
    event_cycles: eventCycles,
    lighting
  };
  if (baselineTruncated) return truncateMetricResult(baseResult, metric, wet, lighting);
  if (state === REPORT_TRUNCATED) {
    return {
      ...baseResult,
      status: REPORT_TRUNCATED,
      extrema,
      recovery,
      wet_thresholds: wetThresholds
    };
  }
  if (!qualifies) {
    const unavailableOffsets = Object.fromEntries(RESPONSE_OFFSETS_MINUTES.map(offset => {
      const key = `${offset}m`;
      return [key, offsets[key].state === REPORT_TRUNCATED
        ? offsets[key]
        : { available: false, reason: 'metric_not_qualified', value: null }];
    }));
    const unresolved = responseTruncated
      ? reportTruncated({ elapsed_ms: null })
      : { available: false, state: 'unavailable', reason: 'metric_not_qualified', elapsed_ms: null };
    return {
      ...baseResult,
      status: responseTruncated ? REPORT_TRUNCATED : state,
      offsets: unavailableOffsets,
      extrema: responseTruncated
        ? { available: false, state: REPORT_TRUNCATED, reason: REPORT_TRUNCATED, minimum: null, maximum: null }
        : { available: false, reason: 'metric_not_qualified', minimum: null, maximum: null },
      recovery: unresolved,
      wet_thresholds: wet && metric === 'humidity_pct' ? {
        '80': { ...unresolved, threshold_pct: 80 },
        '70': { ...unresolved, threshold_pct: 70 }
      } : null,
      lighting: lighting ? {
        ...lighting,
        available: false,
        state: responseTruncated ? REPORT_TRUNCATED : 'metric_not_qualified',
        response_rate_per_hour: null,
        target: responseTruncated ? lighting.target : null
      } : null
    };
  }
  return {
    ...baseResult,
    status: responseTruncated ? REPORT_TRUNCATED : (full120.coverage_pct === 100 ? 'complete' : 'partial'),
    extrema,
    recovery,
    wet_thresholds: wetThresholds
  };
}

function prepareProbe(probe) {
  const tempSeries = prepareMetricSeries(probe?.metrics?.temp_c);
  const humiditySeries = prepareMetricSeries(probe?.metrics?.humidity_pct);
  return {
    ...probe,
    metrics: {
      temp_c: tempSeries,
      humidity_pct: humiditySeries,
      dew_point_c: deriveDewPointSeries(tempSeries, humiditySeries)
    },
    prepared_event_probe: true
  };
}

function analyzeBundleForProbe({ bundle, probe, evidenceEndMs, environmentTargets = {} }) {
  const preparedProbe = probe?.prepared_event_probe ? probe : prepareProbe(probe);
  const metrics = Object.fromEntries(['temp_c', 'humidity_pct', 'dew_point_c'].map(metric => [metric,
    analyzeMetricResponse({
      metricSeries: preparedProbe.metrics[metric], metric, bundle, evidenceEndMs,
      environmentTargets: preparedProbe.is_basking ? {} : environmentTargets
    })]));
  if (preparedProbe.is_basking && metrics.temp_c.lighting) {
    metrics.temp_c.lighting.target = { available: false, state: 'not_applicable', reason: 'basking_probe_excluded',
      elapsed_ms: null, target_c: null, target_kind: 'keeper_saved' };
  }
  return {
    signature: bundle.signature,
    primary_signature: bundle.primary_signature,
    compound: bundle.compound === true,
    confounded: bundle.confounded,
    anchor_ms: bundle.anchor_ms,
    bundle_end_ms: bundle.end_ms,
    probe_id: String(preparedProbe.series_id || preparedProbe.probe_id || preparedProbe.recorded_label || ''),
    probe_name: String(preparedProbe.name || preparedProbe.recorded_label || preparedProbe.series_id || preparedProbe.probe_id || ''),
    metrics
  };
}

module.exports = {
  RESPONSE_OFFSETS_MINUTES,
  prepareMetricSeries,
  firstIntervalIndex,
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
  lightingEvidence,
  analyzeMetricResponse,
  prepareProbe,
  analyzeBundleForProbe
};
