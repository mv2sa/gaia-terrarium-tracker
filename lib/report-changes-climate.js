'use strict';

const { resolveInstallationTimezone } = require('./trend-window');
const { listWindowCivilDates, resolveLocalDateBounds } = require('./sensor-report-daily-evidence');
const { measureSupportedWindow, firstIntervalIndex, prepareMetricSeries } = require('./sensor-report-event-metrics');
const { buildMetricSeries, buildMetricSeriesAsync } = require('./sensor-report-series');

function isFiniteNumber(val) {
  return typeof val === 'number' && Number.isFinite(val);
}

function lowerBoundTimestamp(items, atMs, inclusive = false) {
  let low = 0;
  let high = items.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    const timestamp = items[middle].tsMs;
    if (timestamp < atMs || (inclusive && timestamp === atMs)) low = middle + 1;
    else high = middle;
  }
  return low;
}

function evaluateLineageContinuity(lineageData, firstBounds, lastBounds) {
  if (!lineageData) {
    return 'series_continuity_unavailable';
  }

  let entries = [];
  let unlineagedCount = 0;

  if (Array.isArray(lineageData)) {
    for (const item of lineageData) {
      if (!item || typeof item !== 'object') continue;
      if (Array.isArray(item.daySamples)) {
        for (const s of item.daySamples) {
          if (s && s.lineage && typeof s.lineage === 'object' && s.lineage.producer_id && s.lineage.calibration_revision_id) {
            entries.push({
              tsMs: s.tsMs,
              producer_id: s.lineage.producer_id,
              calibration_revision_id: s.lineage.calibration_revision_id,
              available: true,
              conflict: Boolean(s.lineage.conflict)
            });
          } else {
            entries.push({
              tsMs: s?.tsMs,
              producer_id: s?.lineage?.producer_id || null,
              calibration_revision_id: s?.lineage?.calibration_revision_id || null,
              available: false,
              conflict: Boolean(s?.lineage?.conflict)
            });
          }
        }
      } else {
        entries.push(item);
      }
    }
  } else {
    entries = Array.isArray(lineageData.entries) ? lineageData.entries : [];
    unlineagedCount = Number.isInteger(lineageData.unlineagedCount) ? lineageData.unlineagedCount : 0;
  }

  if (!entries.length || (!firstBounds && !lastBounds && unlineagedCount > 0)) {
    return 'series_continuity_unavailable';
  }

  const startMs = firstBounds ? (firstBounds.earliestContributingMs ?? firstBounds.startMs) : -Infinity;
  const endMs = lastBounds ? lastBounds.endMs : Infinity;

  entries = entries.toSorted((a, b) => a.tsMs - b.tsMs);
  const from = lowerBoundTimestamp(entries, startMs);
  const to = lowerBoundTimestamp(entries, endMs);
  const firstIndex = from === to && from > 0 ? from - 1 : from;
  const endIndex = from === to && from > 0 ? from : to;
  if (firstIndex === endIndex) {
    return 'series_continuity_unavailable';
  }

  const firstProducer = entries[firstIndex].producer_id;
  const firstCalib = entries[firstIndex].calibration_revision_id;
  for (let index = firstIndex; index < endIndex; index++) {
    const entry = entries[index];
    if (
      !entry.available ||
      entry.conflict ||
      typeof entry.producer_id !== 'string' ||
      !entry.producer_id.length ||
      typeof entry.calibration_revision_id !== 'string' ||
      !entry.calibration_revision_id.length
    ) {
      return 'series_continuity_unavailable';
    }
    if (entry.producer_id !== firstProducer || entry.calibration_revision_id !== firstCalib) {
      return 'series_changed';
    }
  }

  return 'continuous';
}

function countContributingSamples(prepared, bounds, samples) {
  const contributors = new Set();
  const intervals = prepared.supportedIntervals;
  const first = firstIntervalIndex(intervals, bounds.startMs);
  if (first === intervals.length) return 0;
  let sampleIndex = lowerBoundTimestamp(samples, intervals[first].startMs, true) - 1;
  for (let index = first; index < intervals.length; index++) {
    const interval = intervals[index];
    if (interval.startMs >= bounds.endMs) break;
    while (sampleIndex + 1 < samples.length && samples[sampleIndex + 1].tsMs <= interval.startMs) sampleIndex++;
    if (sampleIndex >= 0) contributors.add(samples[sampleIndex].tsMs);
  }
  return contributors.size;
}

function buildSourcePoints(seriesData, prepared) {
  const samples = Array.isArray(seriesData?.samples) ? seriesData.samples : [];
  const predecessor = seriesData?.predecessor;
  if (!predecessor || !isFiniteNumber(predecessor.tsMs)) {
    return samples;
  }
  const intervals = prepared?.supportedIntervals;
  if (!Array.isArray(intervals) || !intervals.length) {
    return samples;
  }
  const firstInv = intervals[0];
  if (firstInv.value === predecessor.value && predecessor.tsMs < firstInv.endMs) {
    return [predecessor, ...samples];
  }
  return samples;
}

function resolveLineageSource(seriesData, metric) {
  if (seriesData?._lineage) {
    return seriesData._lineage;
  }
  const hasPredLineage = Boolean(seriesData?.predecessor?.lineage);
  if (Array.isArray(seriesData?.samples) && (seriesData.samples.some(s => s.lineage) || hasPredLineage)) {
    const allSamples = hasPredLineage
      ? [seriesData.predecessor, ...seriesData.samples]
      : seriesData.samples;
    return {
      entries: allSamples.map(s => ({
        tsMs: s.tsMs,
        metric,
        producer_id: s.lineage?.producer_id,
        calibration_revision_id: s.lineage?.calibration_revision_id,
        available: Boolean(s.lineage?.producer_id && s.lineage?.calibration_revision_id),
        conflict: Boolean(s.lineage?.conflict)
      })),
      unlineagedCount: allSamples.filter(s => !s.lineage || !s.lineage.producer_id || !s.lineage.calibration_revision_id).length
    };
  }
  return null;
}

function collectDateWindows(period, timezone) {
  const tz = resolveInstallationTimezone(timezone || period?.timezone);
  const startMs = period?.startMs;
  const endMs = period?.endMs;

  if (!isFiniteNumber(startMs) || !isFiniteNumber(endMs) || startMs >= endMs) {
    return { civilDates: [], completeDates: [], dateWindows: [] };
  }

  const civilDates = listWindowCivilDates(startMs, endMs, tz);
  const completeDates = [];
  const dateWindows = [];

  for (const dateStr of civilDates) {
    const localBounds = resolveLocalDateBounds(dateStr, tz);
    const isComplete = localBounds.startMs >= startMs && localBounds.endMs <= endMs;
    if (isComplete) {
      completeDates.push({ dateStr, bounds: localBounds });
    }

    const windowStartMs = Math.max(localBounds.startMs, startMs);
    const windowEndMs = Math.min(localBounds.endMs, endMs);
    dateWindows.push({
      dateStr,
      bounds: localBounds,
      startMs: windowStartMs,
      endMs: windowEndMs,
      durationMs: windowEndMs - windowStartMs,
      partialDate: windowStartMs > localBounds.startMs || windowEndMs < localBounds.endMs
    });
  }

  return { civilDates, completeDates, dateWindows };
}

function measureWindowEndpoint(win, prepared, samples) {
  const measured = measureSupportedWindow(prepared, win.startMs, win.endMs);
  if (measured.supported_ms > 0 && isFiniteNumber(measured.mean)) {
    const first = firstIntervalIndex(prepared.supportedIntervals, win.startMs);
    const sourceIndex = lowerBoundTimestamp(samples, prepared.supportedIntervals[first].startMs, true) - 1;
    const earliestContributingMs = sourceIndex >= 0 ? samples[sourceIndex].tsMs : win.startMs;
    const n = countContributingSamples(prepared, { startMs: win.startMs, endMs: win.endMs }, samples);
    if (n === 0) return null;
    return {
      date: win.dateStr,
      value: measured.mean,
      n,
      supported_ms: measured.supported_ms,
      duration_ms: win.durationMs,
      coverage_pct: measured.coverage_pct,
      start_ms: win.startMs,
      end_ms: win.endMs,
      partial_date: win.partialDate,
      bounds: {
        startMs: win.startMs,
        endMs: win.endMs,
        earliestContributingMs
      }
    };
  }
  return null;
}

function selectComparisonEndpoints(qualifyingComplete, qualifyingWindows) {
  if (qualifyingComplete.length >= 2) {
    return {
      basis: 'complete_dates',
      first: qualifyingComplete[0],
      last: qualifyingComplete[qualifyingComplete.length - 1]
    };
  }
  if (qualifyingWindows.length >= 2) {
    return {
      basis: 'limited_windows',
      first: qualifyingWindows[0],
      last: qualifyingWindows[qualifyingWindows.length - 1]
    };
  }
  if (qualifyingWindows.length === 1) {
    return {
      basis: 'limited_windows',
      first: qualifyingWindows[0],
      last: null
    };
  }
  return { basis: 'limited_windows', first: null, last: null };
}

function toEndpointDto(endpoint) {
  if (!endpoint) return null;
  return {
    date: endpoint.date,
    value: endpoint.value,
    n: endpoint.n,
    supported_ms: endpoint.supported_ms,
    duration_ms: endpoint.duration_ms,
    coverage_pct: endpoint.coverage_pct,
    start_ms: endpoint.start_ms,
    end_ms: endpoint.end_ms,
    partial_date: Boolean(endpoint.partial_date)
  };
}

function evaluateComparisonStatus({ first, last, lineageData }) {
  if (first && last) {
    const continuity = evaluateLineageContinuity(lineageData, first.bounds, last.bounds);
    if (continuity === 'continuous') {
      return { continuity, status: 'available', reason: null, delta: last.value - first.value };
    }
    return { continuity, status: 'unavailable', reason: continuity, delta: null };
  }
  if (first) {
    const continuity = evaluateLineageContinuity(lineageData, first.bounds, first.bounds);
    const reason = continuity === 'series_changed' ? 'series_changed' : 'insufficient_qualifying_dates';
    return { continuity, status: 'unavailable', reason, delta: null };
  }
  return {
    continuity: 'series_continuity_unavailable',
    status: 'unavailable',
    reason: 'insufficient_qualifying_dates',
    delta: null
  };
}

function resolveComparisonLimitations({
  basis,
  from,
  to,
  continuity,
  last,
  expectedCompleteDates,
  comparableCompleteDates,
  qualifyingWindows
}) {
  const relevantWindows = basis === 'complete_dates'
    ? [from, to].filter(Boolean)
    : qualifyingWindows;
  const isSparse = relevantWindows.some(window =>
    window.coverage_pct < 100 || window.supported_ms < window.duration_ms);
  const hasPartialDateWindow = relevantWindows.some(window => window.partial_date);
  const incompleteDateCoverage = comparableCompleteDates < expectedCompleteDates;
  const coverageLimited = basis === 'limited_windows' || isSparse || incompleteDateCoverage || hasPartialDateWindow;
  const limitations = [];

  if (coverageLimited) {
    limitations.push('limited_temporal_coverage');
  }
  if (hasPartialDateWindow) {
    limitations.push('partial_date_window');
  }
  if (!last) {
    limitations.push('insufficient_qualifying_dates');
  }
  if (continuity === 'series_changed') {
    limitations.push('series_changed');
  } else if (continuity === 'series_continuity_unavailable') {
    limitations.push('series_continuity_unavailable');
  }

  return { coverageLimited, limitations };
}

function finalizeComparisonRow({
  seriesId,
  name,
  metric,
  unit,
  deltaUnit,
  expectedCompleteDates,
  qualifyingCompleteEndpoints,
  qualifyingWindows,
  seriesData
}) {
  const { basis, first, last } = selectComparisonEndpoints(qualifyingCompleteEndpoints, qualifyingWindows);
  const from = toEndpointDto(first);
  const to = toEndpointDto(last);

  const lineageData = resolveLineageSource(seriesData, metric);
  const { continuity, status, reason, delta } = evaluateComparisonStatus({ first, last, lineageData });
  const comparableCompleteDates = qualifyingCompleteEndpoints.length;
  const { coverageLimited, limitations } = resolveComparisonLimitations({
    basis,
    from,
    to,
    continuity,
    last,
    expectedCompleteDates,
    comparableCompleteDates,
    qualifyingWindows
  });

  return {
    series_id: seriesId,
    name,
    metric,
    unit,
    delta_unit: deltaUnit,
    continuity,
    status,
    reason,
    expected_complete_dates: expectedCompleteDates,
    comparable_complete_dates: comparableCompleteDates,
    supported_window_count: qualifyingWindows.length,
    comparison_basis: basis,
    coverage_limited: coverageLimited,
    limitations,
    from,
    to,
    delta
  };
}

function buildComparisonRow({
  descriptor,
  metric,
  seriesData,
  period,
  timezone
}) {
  const isTemp = metric === 'temp_c';
  const unit = isTemp ? 'C' : '%RH';
  const deltaUnit = isTemp ? 'C' : 'percentage_points';
  const seriesId = descriptor.series_id;
  const name = descriptor.name || descriptor.recorded_label || descriptor.series_id;

  const { completeDates, dateWindows } = collectDateWindows(period, timezone);
  const expectedCompleteDates = completeDates.length;

  if (!seriesData || !seriesData.cadence || seriesData.cadence.available === false) {
    const reason = !seriesData ? 'no_metric_series' : 'cadence_unavailable';
    return {
      series_id: seriesId,
      name,
      metric,
      unit,
      delta_unit: deltaUnit,
      continuity: 'series_continuity_unavailable',
      status: 'unavailable',
      reason,
      expected_complete_dates: expectedCompleteDates,
      comparable_complete_dates: 0,
      supported_window_count: 0,
      comparison_basis: expectedCompleteDates >= 2 ? 'complete_dates' : 'limited_windows',
      coverage_limited: true,
      limitations: [reason],
      from: null,
      to: null,
      delta: null
    };
  }

  const prepared = prepareMetricSeries(seriesData);
  const samples = buildSourcePoints(seriesData, prepared);

  const qualifyingWindows = [];
  for (const win of dateWindows) {
    const ep = measureWindowEndpoint(win, prepared, samples);
    if (ep) {
      qualifyingWindows.push(ep);
    }
  }

  const qualifyingCompleteEndpoints = qualifyingWindows.filter(w => !w.partial_date);

  return finalizeComparisonRow({
    seriesId,
    name,
    metric,
    unit,
    deltaUnit,
    expectedCompleteDates,
    qualifyingCompleteEndpoints,
    qualifyingWindows,
    seriesData
  });
}

function resolveSeriesData(descriptor, metric, evidence, history, window, timezone) {
  if (evidence && Array.isArray(evidence.windows)) {
    const selected = evidence.windows.find(w => w.window.id.startsWith('selected_')) || evidence.windows[0];
    const series = selected?.series?.find(s => s.series_id === descriptor.series_id);
    const metricEvidence = series?.metrics?.[metric];
    if (metricEvidence?._seriesData) {
      return metricEvidence._seriesData;
    }
  }

  if (history) {
    return buildMetricSeries({
      history,
      seriesId: descriptor.series_id,
      recordedLabel: descriptor.recorded_label,
      metric,
      window: window || { start_ms: -Infinity, end_ms: Infinity, is_rolling: false },
      timezone
    });
  }

  return null;
}

async function resolveSeriesDataAsync(descriptor, metric, evidence, history, window, timezone, yieldFn) {
  if (evidence && Array.isArray(evidence.windows)) {
    const selected = evidence.windows.find(w => w.window.id.startsWith('selected_')) || evidence.windows[0];
    const series = selected?.series?.find(s => s.series_id === descriptor.series_id);
    const metricEvidence = series?.metrics?.[metric];
    if (metricEvidence?._seriesData) {
      return metricEvidence._seriesData;
    }
  }

  if (history) {
    return await buildMetricSeriesAsync({
      history,
      seriesId: descriptor.series_id,
      recordedLabel: descriptor.recorded_label,
      metric,
      window: window || { start_ms: -Infinity, end_ms: Infinity, is_rolling: false },
      timezone,
      yieldEventLoop: yieldFn
    });
  }

  return null;
}

const COMPARISON_METRICS = Object.freeze(['temp_c', 'humidity_pct']);

function* buildComparisonRows({ descriptors, evidence, history, selectedWindow, period, timezone }) {
  for (const desc of descriptors) {
    for (const metric of COMPARISON_METRICS) {
      const seriesData = resolveSeriesData(desc, metric, evidence, history, selectedWindow, timezone);
      yield buildComparisonRow({ descriptor: desc, metric, seriesData, period, timezone });
    }
  }
}

function collectComparisonRows(steps) {
  const comparisons = [];
  for (const row of steps) comparisons.push(row);
  return comparisons;
}

function summarizeComparisonRows(comparisons) {
  const availableCount = comparisons.filter(comparison => comparison.status === 'available').length;
  let status = 'unavailable';
  let reason = comparisons[0]?.reason || 'comparisons_unavailable';

  if (availableCount === comparisons.length && comparisons.length > 0) {
    status = 'available';
    reason = null;
  } else if (availableCount > 0) {
    status = 'partial';
    reason = null;
  }

  return { status, reason };
}

function buildClimateComparisonPlan({ evidence, history, period, timezone, inclusions, terrarium } = {}) {
  if (inclusions && inclusions.includeSensors === false) {
    return {
      result: { status: 'not_included', reason: 'deselected', comparisons: [] }
    };
  }

  if (terrarium?.has_sensors === false && !history && !evidence) {
    return {
      result: { status: 'not_measured', reason: 'not_configured', comparisons: [] }
    };
  }

  const descriptors = evidence?.descriptors || history?.probe_series || [];
  if (!descriptors.length) {
    return {
      result: { status: 'unavailable', reason: 'source_unavailable', comparisons: [] }
    };
  }

  const selectedWindow = evidence?.windows?.find(w => w.window.id.startsWith('selected_'))?.window ||
    { start_ms: period?.startMs, end_ms: period?.endMs, is_rolling: false };

  return {
    descriptors,
    selectedWindow,
    rowCount: descriptors.length * COMPARISON_METRICS.length,
    rows: buildComparisonRows({ descriptors, evidence, history, selectedWindow, period, timezone })
  };
}

function buildClimateComparisonsContainer(args) {
  const plan = buildClimateComparisonPlan(args);
  if (plan.result) return plan.result;
  const comparisons = collectComparisonRows(plan.rows);
  return { ...summarizeComparisonRows(comparisons), comparisons };
}

async function buildClimateComparisonsContainerAsync(args = {}, yieldFn) {
  const plan = buildClimateComparisonPlan(args);
  if (plan.result) return plan.result;

  const { evidence, history, period, timezone } = args;
  const targetDescriptors = plan.descriptors;
  const targetWindow = plan.selectedWindow;
  const comparisons = [];
  const rowCount = plan.rowCount;
  let completed = 0;

  for (const desc of targetDescriptors) {
    for (const metric of COMPARISON_METRICS) {
      const seriesData = await resolveSeriesDataAsync(desc, metric, evidence, history, targetWindow, timezone, yieldFn);
      comparisons.push(buildComparisonRow({ descriptor: desc, metric, seriesData, period, timezone }));
      completed++;
      if (completed < rowCount && typeof yieldFn === 'function') await yieldFn();
    }
  }

  return { ...summarizeComparisonRows(comparisons), comparisons };
}

function buildReferenceComparisonPlan({
  ambientEvidence, ambientHistory, referenceZone, referenceLoadStatus, period, timezone, inclusions, isReference = false
} = {}) {
  if (inclusions && inclusions.includeSensors === false) {
    return {
      result: { status: 'not_included', reason: 'deselected', comparisons: [] }
    };
  }

  if (isReference) {
    return {
      result: { status: 'not_included', reason: 'reference_scope', comparisons: [] }
    };
  }

  if (referenceLoadStatus === 'unavailable') {
    return {
      result: {
        source_id: referenceZone?.id || null,
        source_name: referenceZone?.name || referenceZone?.id || null,
        status: 'unavailable', reason: 'source_unavailable', comparisons: []
      }
    };
  }
  if (!referenceZone || referenceLoadStatus === 'not_configured') {
    return {
      result: { status: 'not_measured', reason: 'not_configured', comparisons: [] }
    };
  }

  const sourceId = referenceZone.id;
  const sourceName = referenceZone.name || referenceZone.id;

  if (referenceLoadStatus === 'empty') {
    return {
      result: { source_id: sourceId, source_name: sourceName, status: 'unavailable', reason: 'no_rows', comparisons: [] }
    };
  }

  const descriptors = ambientEvidence?.descriptors || ambientHistory?.probe_series || [];
  if (!descriptors.length) {
    return {
      result: { source_id: sourceId, source_name: sourceName, status: 'unavailable', reason: 'source_unavailable', comparisons: [] }
    };
  }

  const selectedWindow = ambientEvidence?.windows?.find(w => w.window.id.startsWith('selected_'))?.window ||
    { start_ms: period?.startMs, end_ms: period?.endMs, is_rolling: false };

  return {
    descriptors,
    selectedWindow,
    rowCount: descriptors.length * COMPARISON_METRICS.length,
    rows: buildComparisonRows({
      descriptors,
      evidence: ambientEvidence,
      history: ambientHistory,
      selectedWindow,
      period,
      timezone
    }),
    source_id: sourceId,
    source_name: sourceName
  };
}

function buildReferenceComparisonsContainer(args) {
  const plan = buildReferenceComparisonPlan(args);
  if (plan.result) return plan.result;
  const comparisons = collectComparisonRows(plan.rows);
  return { source_id: plan.source_id, source_name: plan.source_name, ...summarizeComparisonRows(comparisons), comparisons };
}

async function buildReferenceComparisonsContainerAsync(args = {}, yieldFn) {
  const plan = buildReferenceComparisonPlan(args);
  if (plan.result) return plan.result;

  const { ambientEvidence, ambientHistory, period, timezone } = args;
  const targetDescriptors = plan.descriptors;
  const targetWindow = plan.selectedWindow;
  const comparisons = [];
  const rowCount = plan.rowCount;
  let completed = 0;

  for (const desc of targetDescriptors) {
    for (const metric of COMPARISON_METRICS) {
      const seriesData = await resolveSeriesDataAsync(desc, metric, ambientEvidence, ambientHistory, targetWindow, timezone, yieldFn);
      comparisons.push(buildComparisonRow({ descriptor: desc, metric, seriesData, period, timezone }));
      completed++;
      if (completed < rowCount && typeof yieldFn === 'function') await yieldFn();
    }
  }

  return { source_id: plan.source_id, source_name: plan.source_name, ...summarizeComparisonRows(comparisons), comparisons };
}

module.exports = {
  evaluateLineageContinuity,
  countContributingSamples,
  buildComparisonRow,
  resolveSeriesData,
  resolveSeriesDataAsync,
  buildClimateComparisonsContainer,
  buildClimateComparisonsContainerAsync,
  buildReferenceComparisonsContainer,
  buildReferenceComparisonsContainerAsync
};
