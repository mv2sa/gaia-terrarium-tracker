'use strict';

const {
  round,
  median,
  splitIntervalsByBoundaries,
  splitIntervalsByBoundariesAsync
} = require('./sensor-report-daily-evidence');
const {
  TEMP_PHYSICAL_MIN_C,
  TEMP_PHYSICAL_MAX_C,
  HUMIDITY_PHYSICAL_MIN_PCT,
  HUMIDITY_PHYSICAL_MAX_PCT,
  compareUtf8,
  normalizeSourceExclusionProvenance,
  inWindow,
  extractGapReason,
  buildCoverageGapProvenance,
  buildCoverageGapProvenanceAsync,
  parseMetricRows,
  parseMetricRowsAsync,
  acceptedMetricBoundsSteps,
  scopeSamplesToWindow,
  scopeSamplesToWindowAsync,
  deduplicateAndFilterSamples,
  deduplicateAndFilterSamplesAsync,
  drainSteps,
  drainStepsAsync
} = require('./sensor-report-series-rows');
const PREPARED_SERIES = Symbol.for('keeper.sensor-report.prepared-series');

const CADENCE_MIN_MS = 60 * 1000;
const CADENCE_MAX_MS = 2 * 60 * 60 * 1000;
const MIN_CADENCE_INTERVALS = 3;

const KNOWN_EXCLUSION_REASONS = Object.freeze([
  'heater_active',
  'missing_reading',
  'non_finite',
  'out_of_range',
  'duplicate',
  'conflict'
]);

const EXCLUSION_PAIRING_SEMANTICS = Object.freeze({
  heater_active: 'shared_row',
  unparseable_time: 'shared_row',
  missing_reading: 'metric_independent',
  non_finite: 'metric_independent',
  out_of_range: 'metric_independent',
  duplicate: 'metric_independent',
  conflict: 'metric_independent'
});

const EXCLUSION_DESCRIPTIONS = Object.freeze({
  heater_active: 'Sensor heater active on row; readings omitted for all metrics on probe.',
  missing_reading: 'Target series reading object present on row, but metric field is absent, null, or undefined.',
  non_finite: 'Metric value present but non-numeric, NaN, or infinite.',
  out_of_range: 'Reading exceeded physical sensor bounds.',
  duplicate: 'Redundant reading with identical timestamp and value; one sample retained.',
  conflict: 'Multiple readings at identical timestamp with conflicting values; all omitted.',
  unparseable_time: 'Timestamp could not be parsed; excluded at source/load level before window analysis.'
});

const CALCULATION_IMPACT_DISCLOSURE = 'Excluded values do not directly contribute to point statistics, cadence, bands, spread, daily consistency, or event evidence. Equal duplicates retain one representative sample.';
const COVERAGE_HOLD_DISCLOSURE = 'An isolated excluded timestamp can lie inside a supported neighboring hold only when the interval between valid neighboring samples is within two observed cadences (<= 2x cadence) and crosses no instrumentation gap barrier.';
const PAIRING_SEMANTICS_DISCLOSURE = 'Heater active is a shared row exclusion (both temperature and relative humidity are omitted); all other categories are metric-independent. Derived dew point requires supported temperature and relative humidity at the same timestamp.';

function sanitizeMarkdownCodeSpan(text) {
  if (text === null || text === undefined) return '';
  return String(text)
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/`/g, "'")
    .trim();
}

function sanitizeMarkdownInline(text) {
  if (text === null || text === undefined) return '';
  return String(text)
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/`/g, "'")
    .replace(/[*_~|\[\]]/g, '\\$&')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .trim();
}

function matchingSourceExclusions(sourceExclusionProvenance, seriesId, metric) {
  if (!Array.isArray(sourceExclusionProvenance)) return [];
  return sourceExclusionProvenance.filter(entry => {
    if (!entry || typeof entry !== 'object') return false;
    const scope = entry.scope;
    if (scope && typeof scope === 'object') {
      if (scope.type === 'report') return false;
      if (scope.type === 'series') return scope.series_id === seriesId;
      if (scope.type === 'series_metric') return scope.series_id === seriesId && scope.metric === metric;
    }
    return false;
  });
}

function buildReasonSummary(reason, events = [], defaultScope = 'series_metric', defaultStage = 'analyzer', defaultPairing = 'metric_independent') {
  const count = events.length;
  let minMs = null;
  let maxMs = null;
  for (const ev of events) {
    if (Number.isFinite(ev.tsMs)) {
      minMs = minMs === null ? ev.tsMs : Math.min(minMs, ev.tsMs);
      maxMs = maxMs === null ? ev.tsMs : Math.max(maxMs, ev.tsMs);
    }
  }
  return {
    reason,
    count,
    first_at: minMs !== null ? new Date(minMs).toISOString() : null,
    last_at: maxMs !== null ? new Date(maxMs).toISOString() : null,
    scope: defaultScope,
    source_stage: defaultStage,
    pairing: EXCLUSION_PAIRING_SEMANTICS[reason] || defaultPairing,
    description: EXCLUSION_DESCRIPTIONS[reason] || `Exclusion reason: ${sanitizeMarkdownInline(reason)}`
  };
}

function buildExclusionDetails({ scoped, deduped, seriesId: _seriesId, metric: _metric }) {
  const inExcluded = scoped?.inExcluded || [];
  const eventsByReason = new Map();
  for (const ev of inExcluded) {
    if (!eventsByReason.has(ev.reason)) eventsByReason.set(ev.reason, []);
    eventsByReason.get(ev.reason).push(ev);
  }
  const duplicateEvents = deduped?.duplicateEvents || [];
  const conflictEvents = deduped?.conflictEvents || [];

  const categories = {
    heater_active: buildReasonSummary('heater_active', eventsByReason.get('heater_active') || [], 'report', 'analyzer', 'shared_row'),
    missing_reading: buildReasonSummary('missing_reading', eventsByReason.get('missing_reading') || [], 'series_metric', 'analyzer', 'metric_independent'),
    non_finite: buildReasonSummary('non_finite', eventsByReason.get('non_finite') || [], 'series_metric', 'analyzer', 'metric_independent'),
    out_of_range: buildReasonSummary('out_of_range', eventsByReason.get('out_of_range') || [], 'series_metric', 'analyzer', 'metric_independent'),
    duplicate: buildReasonSummary('duplicate', duplicateEvents, 'series_metric', 'analyzer', 'metric_independent'),
    conflict: buildReasonSummary('conflict', conflictEvents, 'series_metric', 'analyzer', 'metric_independent')
  };

  const byReason = {};
  for (const [key, val] of Object.entries(categories)) {
    byReason[key] = val;
  }

  const unknownReasons = [];
  for (const [reason, events] of eventsByReason.entries()) {
    if (!KNOWN_EXCLUSION_REASONS.includes(reason)) {
      const summary = buildReasonSummary(reason, events, 'series_metric', 'analyzer', 'metric_independent');
      byReason[reason] = summary;
      unknownReasons.push(summary);
    }
  }

  const sortedByReason = {};
  for (const key of Object.keys(byReason).sort(compareUtf8)) {
    sortedByReason[key] = byReason[key];
  }
  unknownReasons.sort((a, b) => compareUtf8(a.reason, b.reason));

  const totalExcluded = Object.values(sortedByReason).reduce((sum, item) => sum + item.count, 0);

  return {
    categories,
    by_reason: sortedByReason,
    unknown_reasons: unknownReasons,
    total_excluded: totalExcluded,
    pairing_semantics: PAIRING_SEMANTICS_DISCLOSURE,
    calculation_impact: CALCULATION_IMPACT_DISCLOSURE,
    coverage_semantics: COVERAGE_HOLD_DISCLOSURE
  };
}

function buildHygiene(scoped, deduped, exclusionDetails) {
  const countHeater = exclusionDetails.categories.heater_active.count;
  const countMissing = exclusionDetails.categories.missing_reading.count;
  const countNonFinite = exclusionDetails.categories.non_finite.count;
  const countOutOfRange = exclusionDetails.categories.out_of_range.count;
  const countDuplicate = deduped.duplicateCount;
  const countConflict = deduped.conflictCount;

  const excluded = {
    heater_active: countHeater,
    non_finite: countMissing + countNonFinite,
    out_of_range: countOutOfRange,
    conflict: countConflict,
    duplicate: countDuplicate,
    total_excluded: 0
  };
  excluded.total_excluded = Object.entries(excluded)
    .filter(([key]) => key !== 'total_excluded')
    .reduce((sum, [, value]) => sum + value, 0);

  return {
    total_rows: scoped.inRecords.length + scoped.inExcluded.length,
    valid_samples: deduped.samples.length,
    excluded,
    exclusion_details: exclusionDetails
  };
}

function extractMetricRows({ history, seriesId, recordedLabel, metric, window }) {
  const parsed = parseMetricRows({ history, seriesId, recordedLabel, metric });
  const scoped = scopeSamplesToWindow(parsed, window || { start_ms: -Infinity, end_ms: Infinity, is_rolling: false });
  const deduped = deduplicateAndFilterSamples(scoped.inRecords);
  const exclusionDetails = buildExclusionDetails({ scoped, deduped, seriesId, metric });
  if (!window) {
    return {
      samples: deduped.samples,
      barrierTimestamps: parsed.barrierTimestamps,
      hygiene: buildHygiene(scoped, deduped, exclusionDetails)
    };
  }
  const predecessor = (scoped.predecessorGroup && scoped.predecessorGroup.length > 0)
    ? deduplicateAndFilterSamples(scoped.predecessorGroup).samples[0] || null
    : null;
  const successor = (scoped.successorGroup && scoped.successorGroup.length > 0)
    ? deduplicateAndFilterSamples(scoped.successorGroup).samples[0] || null
    : null;
  return {
    samples: deduped.samples,
    predecessor,
    successor,
    barrierTimestamps: parsed.barrierTimestamps,
    hygiene: buildHygiene(scoped, deduped, exclusionDetails)
  };
}

async function extractMetricRowsAsync({ history, seriesId, recordedLabel, metric, window, yieldEventLoop, batchSize = 1000 }) {
  const parsed = await parseMetricRowsAsync({ history, seriesId, recordedLabel, metric, yieldEventLoop, batchSize });
  const scoped = await scopeSamplesToWindowAsync(parsed, window || { start_ms: -Infinity, end_ms: Infinity, is_rolling: false }, { yieldEventLoop, batchSize });
  const deduped = await deduplicateAndFilterSamplesAsync(scoped.inRecords, { yieldEventLoop, batchSize });
  const exclusionDetails = buildExclusionDetails({ scoped, deduped, seriesId, metric });
  if (!window) {
    return {
      samples: deduped.samples,
      barrierTimestamps: parsed.barrierTimestamps,
      hygiene: buildHygiene(scoped, deduped, exclusionDetails)
    };
  }
  const predecessor = (scoped.predecessorGroup && scoped.predecessorGroup.length > 0)
    ? deduplicateAndFilterSamples(scoped.predecessorGroup).samples[0] || null
    : null;
  const successor = (scoped.successorGroup && scoped.successorGroup.length > 0)
    ? deduplicateAndFilterSamples(scoped.successorGroup).samples[0] || null
    : null;
  return {
    samples: deduped.samples,
    predecessor,
    successor,
    barrierTimestamps: parsed.barrierTimestamps,
    hygiene: buildHygiene(scoped, deduped, exclusionDetails)
  };
}

function estimateMetricCadence(samples) {
  if (!samples || samples.length < 2) {
    return {
      available: false,
      cadence_ms: null,
      cadence_minutes: null,
      cadence_status: 'insufficient_intervals',
      interval_count: 0,
      reason: 'insufficient_intervals'
    };
  }
  const intervals = [];
  for (let i = 1; i < samples.length; i++) {
    const diff = samples[i].tsMs - samples[i - 1].tsMs;
    if (diff > 0) intervals.push(diff);
  }
  if (intervals.length < MIN_CADENCE_INTERVALS) {
    return {
      available: false,
      cadence_ms: null,
      cadence_minutes: null,
      cadence_status: 'insufficient_intervals',
      interval_count: intervals.length,
      reason: 'insufficient_intervals'
    };
  }
  const med = median(intervals);
  if (med < CADENCE_MIN_MS || med > CADENCE_MAX_MS) {
    return {
      available: false,
      cadence_ms: med,
      cadence_minutes: round(med / 60000, 2),
      cadence_status: 'out_of_range',
      interval_count: intervals.length,
      reason: 'cadence_out_of_range'
    };
  }
  return {
    available: true,
    cadence_ms: med,
    cadence_minutes: round(med / 60000, 2),
    cadence_status: 'ok',
    interval_count: intervals.length,
    reason: null
  };
}

function sortBarriers(barrierTimestamps) {
  if (!barrierTimestamps) return null;
  if (Array.isArray(barrierTimestamps)) {
    return barrierTimestamps.length === 0 ? null : barrierTimestamps.slice().sort((a, b) => a - b);
  }
  if (barrierTimestamps instanceof Set || typeof barrierTimestamps[Symbol.iterator] === 'function') {
    if (barrierTimestamps.size === 0) return null;
    return Array.from(barrierTimestamps).sort((a, b) => a - b);
  }
  return null;
}

function hasBarrierInRange(sortedBarriers, t1, t2) {
  if (!sortedBarriers) return false;
  let low = 0;
  let high = sortedBarriers.length - 1;
  let firstIdx = -1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (sortedBarriers[mid] >= t1) {
      firstIdx = mid;
      high = mid - 1;
    } else {
      low = mid + 1;
    }
  }
  return firstIdx !== -1 && sortedBarriers[firstIdx] < t2;
}

function* buildMetricIntervalsSteps({ samples, chain, cadenceMs, barrierTimestamps, windowStartMs, windowEndMs, batchSize = 1000 }) {
  const intervalSamples = chain || samples || [];
  const supportedIntervals = [];
  const internalGaps = [];
  const maxHoldMs = cadenceMs * 2;
  const sortedBarriers = sortBarriers(barrierTimestamps);
  let minPairMs = null;
  let maxPairMs = null;
  for (let i = 0; i < intervalSamples.length - 1; i++) {
    if ((i + 1) % batchSize === 0) yield;
    const t1 = intervalSamples[i].tsMs;
    const t2 = intervalSamples[i + 1].tsMs;
    const val = intervalSamples[i].value;
    const delta = t2 - t1;
    if (t2 <= windowStartMs || t1 >= windowEndMs) continue;
    const clipStart = Math.max(t1, windowStartMs);
    const clipEnd = Math.min(t2, windowEndMs);
    if (clipStart >= clipEnd) continue;
    minPairMs = minPairMs === null ? clipStart : Math.min(minPairMs, clipStart);
    maxPairMs = maxPairMs === null ? clipEnd : Math.max(maxPairMs, clipEnd);
    const hasBarrier = hasBarrierInRange(sortedBarriers, t1, t2);
    if (delta <= maxHoldMs && !hasBarrier) {
      supportedIntervals.push({
        startMs: clipStart,
        endMs: clipEnd,
        durationMs: clipEnd - clipStart,
        value: val
      });
    } else {
      internalGaps.push({
        startMs: clipStart,
        endMs: clipEnd,
        durationMs: clipEnd - clipStart
      });
    }
  }
  yield;
  const windowDurationMs = windowEndMs - windowStartMs;
  let leadingGapMs = 0;
  let trailingGapMs = 0;
  if (minPairMs === null) {
    leadingGapMs = windowDurationMs;
    trailingGapMs = 0;
  } else {
    leadingGapMs = Math.max(0, minPairMs - windowStartMs);
    trailingGapMs = Math.max(0, windowEndMs - maxPairMs);
  }
  const knownDurationMs = supportedIntervals.reduce((sum, item) => sum + item.durationMs, 0);
  const internalGapsTotalMs = internalGaps.reduce((sum, g) => sum + g.durationMs, 0);
  const internalGapsMaxMs = internalGaps.reduce((max, g) => (g.durationMs > max ? g.durationMs : max), 0);
  return {
    supportedIntervals,
    internalGaps,
    knownDurationMs,
    leadingGapMs,
    trailingGapMs,
    internalGapsTotalMs,
    internalGapsMaxMs
  };
}

function buildMetricIntervals(args) {
  return drainSteps(buildMetricIntervalsSteps(args));
}

async function buildMetricIntervalsAsync(args) {
  const yieldFn = args?.yieldEventLoop;
  const batchSize = args?.batchSize || 1000;
  return drainStepsAsync(buildMetricIntervalsSteps({ ...args, batchSize }), yieldFn);
}

function unavailableMetricDuration(window, cadence) {
  return {
    duration: {
      available: false,
      reason: cadence.reason,
      known_duration_ms: 0,
      known_duration_hours: 0,
      coverage_pct: null,
      leading_gap_ms: window.duration_ms,
      leading_gap_hours: round(window.duration_ms / 3600000, 2),
      trailing_gap_ms: 0,
      trailing_gap_hours: 0,
      internal_gaps: { count: 0, total_ms: 0, total_hours: 0, max_ms: 0, max_hours: 0 }
    },
    supportedIntervals: [],
    internalGaps: [],
    subIntervals: []
  };
}

function availableMetricDuration({ samples, predecessor, successor, barrierTimestamps, cadence, window, dayIntervals, timezone }) {
  const intervalData = buildMetricIntervals({
    chain: [predecessor, ...samples, successor].filter(Boolean),
    cadenceMs: cadence.cadence_ms,
    barrierTimestamps,
    windowStartMs: window.start_ms,
    windowEndMs: window.end_ms
  });
  const effectiveStartMs = Number.isFinite(window?.effective_start_ms)
    ? Math.max(window.start_ms, window.effective_start_ms)
    : window.start_ms;
  const effectiveDurationMs = Math.max(0, window.end_ms - effectiveStartMs);
  const leadingGap = Math.max(0, intervalData.leadingGapMs - (effectiveStartMs - window.start_ms));
  return {
    supportedIntervals: intervalData.supportedIntervals,
    internalGaps: intervalData.internalGaps,
    subIntervals: splitIntervalsByBoundaries({
      supportedIntervals: intervalData.supportedIntervals,
      dayIntervals,
      timezone
    }),
    duration: {
      available: true,
      reason: null,
      known_duration_ms: intervalData.knownDurationMs,
      known_duration_hours: round(intervalData.knownDurationMs / 3600000, 2),
      coverage_pct: intervalData.knownDurationMs > 0 && effectiveDurationMs > 0
        ? round((intervalData.knownDurationMs / effectiveDurationMs) * 100, 2)
        : null,
      leading_gap_ms: leadingGap,
      leading_gap_hours: round(leadingGap / 3600000, 2),
      trailing_gap_ms: intervalData.trailingGapMs,
      trailing_gap_hours: round(intervalData.trailingGapMs / 3600000, 2),
      internal_gaps: {
        count: intervalData.internalGaps.length,
        total_ms: intervalData.internalGapsTotalMs,
        total_hours: round(intervalData.internalGapsTotalMs / 3600000, 2),
        max_ms: intervalData.internalGapsMaxMs,
        max_hours: round(intervalData.internalGapsMaxMs / 3600000, 2)
      }
    }
  };
}

function buildMetricSeries({
  history,
  seriesId,
  recordedLabel,
  metric,
  window,
  timezone,
  dayIntervals = []
}) {
  const extracted = extractMetricRows({
    history,
    seriesId,
    recordedLabel,
    metric,
    window
  });
  const cadence = estimateMetricCadence(extracted.samples);
  const durationResult = cadence.available
    ? availableMetricDuration({
      samples: extracted.samples,
      predecessor: extracted.predecessor,
      successor: extracted.successor,
      barrierTimestamps: extracted.barrierTimestamps,
      cadence,
      window,
      dayIntervals,
      timezone
    })
    : unavailableMetricDuration(window, cadence);

  const coverageGapProvenance = buildCoverageGapProvenance(history, window);

  durationResult.supportedIntervals[PREPARED_SERIES] = true;

  return {
    samples: extracted.samples,
    predecessor: extracted.predecessor,
    successor: extracted.successor,
    cadence,
    barrierTimestamps: extracted.barrierTimestamps,
    barriers: extracted.barrierTimestamps,
    supportedIntervals: durationResult.supportedIntervals,
    internalGaps: durationResult.internalGaps,
    edgeGaps: {
      leadingGapMs: durationResult.duration.leading_gap_ms,
      trailingGapMs: durationResult.duration.trailing_gap_ms,
      leading_gap_ms: durationResult.duration.leading_gap_ms,
      trailing_gap_ms: durationResult.duration.trailing_gap_ms
    },
    duration: durationResult.duration,
    subIntervals: durationResult.subIntervals,
    hygiene: extracted.hygiene,
    exclusion_details: extracted.hygiene.exclusion_details,
    coverage_gap_provenance: coverageGapProvenance,
    [PREPARED_SERIES]: true
  };
}

async function availableMetricDurationAsync({ samples, predecessor, successor, barrierTimestamps, cadence, window, dayIntervals, timezone, yieldEventLoop, batchSize }) {
  const intervalData = await buildMetricIntervalsAsync({
    chain: [predecessor, ...samples, successor].filter(Boolean),
    cadenceMs: cadence.cadence_ms,
    barrierTimestamps,
    windowStartMs: window.start_ms,
    windowEndMs: window.end_ms,
    yieldEventLoop,
    batchSize
  });
  const effectiveStartMs = Number.isFinite(window?.effective_start_ms)
    ? Math.max(window.start_ms, window.effective_start_ms)
    : window.start_ms;
  const effectiveDurationMs = Math.max(0, window.end_ms - effectiveStartMs);
  const leadingGap = Math.max(0, intervalData.leadingGapMs - (effectiveStartMs - window.start_ms));
  const subIntervals = await splitIntervalsByBoundariesAsync({
    supportedIntervals: intervalData.supportedIntervals,
    dayIntervals,
    timezone,
    yieldEventLoop,
    batchSize
  });
  return {
    supportedIntervals: intervalData.supportedIntervals,
    internalGaps: intervalData.internalGaps,
    subIntervals,
    duration: {
      available: true,
      reason: null,
      known_duration_ms: intervalData.knownDurationMs,
      known_duration_hours: round(intervalData.knownDurationMs / 3600000, 2),
      coverage_pct: intervalData.knownDurationMs > 0 && effectiveDurationMs > 0
        ? round((intervalData.knownDurationMs / effectiveDurationMs) * 100, 2)
        : null,
      leading_gap_ms: leadingGap,
      leading_gap_hours: round(leadingGap / 3600000, 2),
      trailing_gap_ms: intervalData.trailingGapMs,
      trailing_gap_hours: round(intervalData.trailingGapMs / 3600000, 2),
      internal_gaps: {
        count: intervalData.internalGaps.length,
        total_ms: intervalData.internalGapsTotalMs,
        total_hours: round(intervalData.internalGapsTotalMs / 3600000, 2),
        max_ms: intervalData.internalGapsMaxMs,
        max_hours: round(intervalData.internalGapsMaxMs / 3600000, 2)
      }
    }
  };
}

async function buildMetricSeriesAsync({
  history,
  seriesId,
  recordedLabel,
  metric,
  window,
  timezone,
  dayIntervals = [],
  yieldEventLoop,
  batchSize = 1000
}) {
  const extracted = await extractMetricRowsAsync({
    history,
    seriesId,
    recordedLabel,
    metric,
    window,
    yieldEventLoop,
    batchSize
  });
  if (typeof yieldEventLoop === 'function') await yieldEventLoop();
  const cadence = estimateMetricCadence(extracted.samples);
  if (typeof yieldEventLoop === 'function') await yieldEventLoop();
  const durationResult = cadence.available
    ? await availableMetricDurationAsync({
      samples: extracted.samples,
      predecessor: extracted.predecessor,
      successor: extracted.successor,
      barrierTimestamps: extracted.barrierTimestamps,
      cadence,
      window,
      dayIntervals,
      timezone,
      yieldEventLoop,
      batchSize
    })
    : unavailableMetricDuration(window, cadence);

  const coverageGapProvenance = await buildCoverageGapProvenanceAsync(history, window, { yieldEventLoop, batchSize });

  durationResult.supportedIntervals[PREPARED_SERIES] = true;

  return {
    samples: extracted.samples,
    predecessor: extracted.predecessor,
    successor: extracted.successor,
    cadence,
    barrierTimestamps: extracted.barrierTimestamps,
    barriers: extracted.barrierTimestamps,
    supportedIntervals: durationResult.supportedIntervals,
    internalGaps: durationResult.internalGaps,
    edgeGaps: {
      leadingGapMs: durationResult.duration.leading_gap_ms,
      trailingGapMs: durationResult.duration.trailing_gap_ms,
      leading_gap_ms: durationResult.duration.leading_gap_ms,
      trailing_gap_ms: durationResult.duration.trailing_gap_ms
    },
    duration: durationResult.duration,
    subIntervals: durationResult.subIntervals,
    hygiene: extracted.hygiene,
    exclusion_details: extracted.hygiene.exclusion_details,
    coverage_gap_provenance: coverageGapProvenance,
    [PREPARED_SERIES]: true
  };
}

function formatExclusionAndGapMarkdown(windowEvidence) {
  let md = `##### Reading exclusions and coverage gaps\n\n`;
  const exclusionLines = [];

  for (const series of (windowEvidence?.series || [])) {
    const probe = series.name || series.recorded_label || series.series_id;
    const sanitizedProbe = sanitizeMarkdownInline(probe);
    for (const metric of ['temp_c', 'humidity_pct']) {
      const metricLabel = metric === 'temp_c' ? 'Temp °C' : 'RH %';
      const details = series.metrics?.[metric]?.hygiene?.exclusion_details;
      if (!details?.by_reason) continue;
      for (const item of Object.values(details.by_reason)) {
        if (item.count > 0) {
          const timeRange = item.first_at && item.last_at
            ? (item.first_at === item.last_at
                ? ` at ${sanitizeMarkdownInline(item.first_at)}`
                : ` from ${sanitizeMarkdownInline(item.first_at)} to ${sanitizeMarkdownInline(item.last_at)}`)
            : '';
          const escapedReason = sanitizeMarkdownCodeSpan(item.reason);
          const sanitizedDesc = sanitizeMarkdownInline(item.description);
          exclusionLines.push(
            `- **${sanitizedProbe}** (${metricLabel}) — \`${escapedReason}\`: ${item.count} reading(s)${timeRange}. ${sanitizedDesc}`
          );
        }
      }
    }
  }

  if (exclusionLines.length > 0) {
    md += `- **Reading exclusions:**\n${exclusionLines.join('\n')}\n`;
  } else {
    md += `- **Reading exclusions:** None; every candidate reading in this window was valid.\n`;
  }

  md += `- **Calculation impact:** ${CALCULATION_IMPACT_DISCLOSURE}\n`;
  md += `- **Coverage hold semantics:** ${COVERAGE_HOLD_DISCLOSURE}\n`;
  md += `- **Pairing semantics:** ${PAIRING_SEMANTICS_DISCLOSURE}\n`;

  const gapLines = [];
  const gaps = windowEvidence?.coverage_gap_provenance || [];
  for (const gap of gaps) {
    const timeRange = gap.first_at && gap.last_at
      ? (gap.first_at === gap.last_at
          ? ` at ${sanitizeMarkdownInline(gap.first_at)}`
          : ` from ${sanitizeMarkdownInline(gap.first_at)} to ${sanitizeMarkdownInline(gap.last_at)}`)
      : '';
    const escapedReason = sanitizeMarkdownCodeSpan(gap.reason);
    gapLines.push(
      `- \`${escapedReason}\`: ${gap.count} barrier(s)${timeRange}. Instrumentation gaps represent unknown-duration source-declared barriers where historical readings are unavailable; intervals crossing them are not bridged.`
    );
  }

  if (gapLines.length > 0) {
    md += `- **Coverage gap provenance (instrumentation barriers):**\n${gapLines.join('\n')}\n\n`;
  } else {
    md += `- **Coverage gap provenance:** No instrumentation gap barriers recorded in this window.\n\n`;
  }

  return md;
}

module.exports = {
  TEMP_PHYSICAL_MIN_C,
  TEMP_PHYSICAL_MAX_C,
  HUMIDITY_PHYSICAL_MIN_PCT,
  HUMIDITY_PHYSICAL_MAX_PCT,
  CADENCE_MIN_MS,
  CADENCE_MAX_MS,
  MIN_CADENCE_INTERVALS,
  KNOWN_EXCLUSION_REASONS,
  compareUtf8,
  sanitizeMarkdownCodeSpan,
  sanitizeMarkdownInline,
  normalizeSourceExclusionProvenance,
  inWindow,
  extractGapReason,
  buildCoverageGapProvenance,
  buildCoverageGapProvenanceAsync,
  parseMetricRows,
  parseMetricRowsAsync,
  acceptedMetricBoundsSteps,
  scopeSamplesToWindow,
  scopeSamplesToWindowAsync,
  deduplicateAndFilterSamples,
  deduplicateAndFilterSamplesAsync,
  matchingSourceExclusions,
  buildReasonSummary,
  buildExclusionDetails,
  buildHygiene,
  extractMetricRows,
  extractMetricRowsAsync,
  estimateMetricCadence,
  buildMetricIntervals,
  buildMetricIntervalsAsync,
  unavailableMetricDuration,
  availableMetricDuration,
  availableMetricDurationAsync,
  buildMetricSeries,
  buildMetricSeriesAsync,
  formatExclusionAndGapMarkdown
};
