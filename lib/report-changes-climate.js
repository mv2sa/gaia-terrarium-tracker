'use strict';

const { resolveInstallationTimezone } = require('./trend-window');
const { listWindowCivilDates, resolveLocalDateBounds } = require('./sensor-report-daily-evidence');
const { measureSupportedWindow, firstIntervalIndex, prepareMetricSeries } = require('./sensor-report-event-metrics');
const { buildMetricSeries } = require('./sensor-report-series');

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

function collectQualifyingEndpoints(completeDates, prepared, samples) {
  const qualifyingEndpoints = [];
  for (const { dateStr, bounds } of completeDates) {
    const measured = measureSupportedWindow(prepared, bounds.startMs, bounds.endMs);
    if (measured.supported_ms > 0 && isFiniteNumber(measured.mean)) {
      const first = firstIntervalIndex(prepared.supportedIntervals, bounds.startMs);
      const sourceIndex = lowerBoundTimestamp(samples, prepared.supportedIntervals[first].startMs, true) - 1;
      const earliestContributingMs = sourceIndex >= 0 ? samples[sourceIndex].tsMs : bounds.startMs;
      const n = countContributingSamples(prepared, bounds, samples);
      if (n === 0) continue;
      qualifyingEndpoints.push({
        date: dateStr,
        value: measured.mean,
        n,
        supported_ms: measured.supported_ms,
        duration_ms: bounds.durationMs,
        coverage_pct: measured.coverage_pct,
        bounds: {
          startMs: bounds.startMs,
          endMs: bounds.endMs,
          earliestContributingMs
        }
      });
    }
  }
  return qualifyingEndpoints;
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

function resolveCompleteDates(period, timezone) {
  const tz = resolveInstallationTimezone(timezone || period?.timezone);
  const startMs = period?.startMs;
  const endMs = period?.endMs;

  const civilDates = isFiniteNumber(startMs) && isFiniteNumber(endMs)
    ? listWindowCivilDates(startMs, endMs, tz)
    : [];

  const completeDates = [];
  for (const dateStr of civilDates) {
    const bounds = resolveLocalDateBounds(dateStr, tz);
    if (bounds.startMs >= startMs && bounds.endMs <= endMs) {
      completeDates.push({ dateStr, bounds });
    }
  }
  return completeDates;
}

function finalizeComparisonRow({
  seriesId,
  name,
  metric,
  unit,
  deltaUnit,
  expectedCompleteDates,
  qualifyingEndpoints,
  seriesData
}) {
  const comparableCompleteDates = qualifyingEndpoints.length;

  if (comparableCompleteDates < 2) {
    return {
      series_id: seriesId,
      name,
      metric,
      unit,
      delta_unit: deltaUnit,
      continuity: 'series_continuity_unavailable',
      status: 'unavailable',
      reason: 'insufficient_qualifying_dates',
      expected_complete_dates: expectedCompleteDates,
      comparable_complete_dates: comparableCompleteDates,
      from: null,
      to: null,
      delta: null
    };
  }

  const firstQ = qualifyingEndpoints[0];
  const lastQ = qualifyingEndpoints[qualifyingEndpoints.length - 1];

  const from = {
    date: firstQ.date,
    value: firstQ.value,
    n: firstQ.n,
    supported_ms: firstQ.supported_ms,
    duration_ms: firstQ.duration_ms,
    coverage_pct: firstQ.coverage_pct
  };

  const to = {
    date: lastQ.date,
    value: lastQ.value,
    n: lastQ.n,
    supported_ms: lastQ.supported_ms,
    duration_ms: lastQ.duration_ms,
    coverage_pct: lastQ.coverage_pct
  };

  const lineageData = resolveLineageSource(seriesData, metric);
  const continuity = evaluateLineageContinuity(lineageData, firstQ.bounds, lastQ.bounds);

  if (continuity === 'series_changed') {
    return {
      series_id: seriesId,
      name,
      metric,
      unit,
      delta_unit: deltaUnit,
      continuity: 'series_changed',
      status: 'unavailable',
      reason: 'series_changed',
      expected_complete_dates: expectedCompleteDates,
      comparable_complete_dates: comparableCompleteDates,
      from,
      to,
      delta: null
    };
  }

  if (continuity === 'series_continuity_unavailable') {
    return {
      series_id: seriesId,
      name,
      metric,
      unit,
      delta_unit: deltaUnit,
      continuity: 'series_continuity_unavailable',
      status: 'unavailable',
      reason: 'series_continuity_unavailable',
      expected_complete_dates: expectedCompleteDates,
      comparable_complete_dates: comparableCompleteDates,
      from,
      to,
      delta: null
    };
  }

  return {
    series_id: seriesId,
    name,
    metric,
    unit,
    delta_unit: deltaUnit,
    continuity: 'continuous',
    status: 'available',
    reason: null,
    expected_complete_dates: expectedCompleteDates,
    comparable_complete_dates: comparableCompleteDates,
    from,
    to,
    delta: to.value - from.value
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

  const completeDates = resolveCompleteDates(period, timezone);
  const expectedCompleteDates = completeDates.length;

  if (!seriesData) {
    return {
      series_id: seriesId,
      name,
      metric,
      unit,
      delta_unit: deltaUnit,
      continuity: 'series_continuity_unavailable',
      status: 'unavailable',
      reason: 'no_metric_series',
      expected_complete_dates: expectedCompleteDates,
      comparable_complete_dates: 0,
      from: null,
      to: null,
      delta: null
    };
  }

  if (!seriesData.cadence || seriesData.cadence.available === false) {
    return {
      series_id: seriesId,
      name,
      metric,
      unit,
      delta_unit: deltaUnit,
      continuity: 'series_continuity_unavailable',
      status: 'unavailable',
      reason: 'cadence_unavailable',
      expected_complete_dates: expectedCompleteDates,
      comparable_complete_dates: 0,
      from: null,
      to: null,
      delta: null
    };
  }

  const prepared = prepareMetricSeries(seriesData);
  const samples = buildSourcePoints(seriesData, prepared);
  const qualifyingEndpoints = collectQualifyingEndpoints(completeDates, prepared, samples);

  return finalizeComparisonRow({
    seriesId,
    name,
    metric,
    unit,
    deltaUnit,
    expectedCompleteDates,
    qualifyingEndpoints,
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

function buildClimateComparisonsContainer({
  evidence,
  history,
  period,
  timezone,
  inclusions,
  terrarium
}) {
  if (inclusions && inclusions.includeSensors === false) {
    return {
      status: 'not_included',
      reason: 'deselected',
      comparisons: []
    };
  }

  if (terrarium && terrarium.has_sensors === false) {
    return {
      status: 'not_measured',
      reason: 'not_configured',
      comparisons: []
    };
  }

  const descriptors = evidence?.descriptors || history?.probe_series || [];
  if (!descriptors.length) {
    return {
      status: 'unavailable',
      reason: 'source_unavailable',
      comparisons: []
    };
  }

  const comparisons = [];
  const selectedWindow = evidence?.windows?.find(w => w.window.id.startsWith('selected_'))?.window ||
    { start_ms: period?.startMs, end_ms: period?.endMs, is_rolling: false };

  for (const desc of descriptors) {
    for (const metric of ['temp_c', 'humidity_pct']) {
      const seriesData = resolveSeriesData(desc, metric, evidence, history, selectedWindow, timezone);
      const row = buildComparisonRow({
        descriptor: desc,
        metric,
        seriesData,
        period,
        timezone
      });
      comparisons.push(row);
    }
  }

  const availableCount = comparisons.filter(c => c.status === 'available').length;
  let status = 'unavailable';
  let reason = comparisons[0]?.reason || 'comparisons_unavailable';

  if (availableCount === comparisons.length && comparisons.length > 0) {
    status = 'available';
    reason = null;
  } else if (availableCount > 0) {
    status = 'partial';
    reason = null;
  }

  return {
    status,
    reason,
    comparisons
  };
}

function buildReferenceComparisonsContainer({
  ambientEvidence,
  ambientHistory,
  referenceZone,
  referenceLoadStatus,
  period,
  timezone,
  inclusions,
  isReference = false
}) {
  if (inclusions && inclusions.includeSensors === false) {
    return {
      status: 'not_included',
      reason: 'deselected',
      comparisons: []
    };
  }

  if (isReference) {
    return {
      status: 'not_included',
      reason: 'reference_scope',
      comparisons: []
    };
  }

  if (referenceLoadStatus === 'unavailable') {
    return {
      source_id: referenceZone?.id || null,
      source_name: referenceZone?.name || referenceZone?.id || null,
      status: 'unavailable',
      reason: 'source_unavailable',
      comparisons: []
    };
  }
  if (!referenceZone || referenceLoadStatus === 'not_configured') {
    return {
      status: 'not_measured',
      reason: 'not_configured',
      comparisons: []
    };
  }

  const sourceId = referenceZone.id;
  const sourceName = referenceZone.name || referenceZone.id;

  if (referenceLoadStatus === 'empty') {
    return {
      source_id: sourceId,
      source_name: sourceName,
      status: 'unavailable',
      reason: 'no_rows',
      comparisons: []
    };
  }

  const descriptors = ambientEvidence?.descriptors || ambientHistory?.probe_series || [];
  if (!descriptors.length) {
    return {
      source_id: sourceId,
      source_name: sourceName,
      status: 'unavailable',
      reason: 'source_unavailable',
      comparisons: []
    };
  }

  const comparisons = [];
  const selectedWindow = ambientEvidence?.windows?.find(w => w.window.id.startsWith('selected_'))?.window ||
    { start_ms: period?.startMs, end_ms: period?.endMs, is_rolling: false };

  for (const desc of descriptors) {
    for (const metric of ['temp_c', 'humidity_pct']) {
      const seriesData = resolveSeriesData(desc, metric, ambientEvidence, ambientHistory, selectedWindow, timezone);
      const row = buildComparisonRow({
        descriptor: desc,
        metric,
        seriesData,
        period,
        timezone
      });
      comparisons.push(row);
    }
  }

  const availableCount = comparisons.filter(c => c.status === 'available').length;
  let status = 'unavailable';
  let reason = comparisons[0]?.reason || 'comparisons_unavailable';

  if (availableCount === comparisons.length && comparisons.length > 0) {
    status = 'available';
    reason = null;
  } else if (availableCount > 0) {
    status = 'partial';
    reason = null;
  }

  return {
    source_id: sourceId,
    source_name: sourceName,
    status,
    reason,
    comparisons
  };
}

module.exports = {
  evaluateLineageContinuity,
  countContributingSamples,
  buildComparisonRow,
  resolveSeriesData,
  buildClimateComparisonsContainer,
  buildReferenceComparisonsContainer
};
