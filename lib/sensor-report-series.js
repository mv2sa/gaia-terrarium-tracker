'use strict';

const {
  round,
  median,
  splitIntervalsByBoundaries,
  splitIntervalsByBoundariesAsync
} = require('./sensor-report-daily-evidence');
const PREPARED_SERIES = Symbol.for('keeper.sensor-report.prepared-series');

const TEMP_PHYSICAL_MIN_C = -40;
const TEMP_PHYSICAL_MAX_C = 125;
const HUMIDITY_PHYSICAL_MIN_PCT = 0;
const HUMIDITY_PHYSICAL_MAX_PCT = 100;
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

function compareUtf8(left, right) {
  return Buffer.compare(Buffer.from(String(left), 'utf8'), Buffer.from(String(right), 'utf8'));
}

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

function normalizeSourceExclusionProvenance(entries) {
  if (!Array.isArray(entries)) return [];
  const projectedEntries = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    if (typeof entry.reason !== 'string' || !entry.reason.trim()) continue;
    const reason = entry.reason.trim();
    if (reason.length > 128) continue;
    if (!Number.isSafeInteger(entry.count) || entry.count <= 0) continue;
    const count = entry.count;

    if (!entry.scope || typeof entry.scope !== 'object' || Array.isArray(entry.scope)) continue;
    let validatedScope = null;
    if (entry.scope.type === 'report') {
      validatedScope = { type: 'report' };
    } else if (entry.scope.type === 'series') {
      if (typeof entry.scope.series_id !== 'string' || !entry.scope.series_id.trim()) continue;
      validatedScope = { type: 'series', series_id: entry.scope.series_id.trim() };
    } else if (entry.scope.type === 'series_metric') {
      if (typeof entry.scope.series_id !== 'string' || !entry.scope.series_id.trim()) continue;
      if (typeof entry.scope.metric !== 'string' || !entry.scope.metric.trim()) continue;
      validatedScope = {
        type: 'series_metric',
        series_id: entry.scope.series_id.trim(),
        metric: entry.scope.metric.trim()
      };
    } else {
      continue;
    }

    let sourceStage = 'source';
    if (Object.prototype.hasOwnProperty.call(entry, 'source_stage')) {
      if (typeof entry.source_stage !== 'string' || !entry.source_stage.trim()) continue;
      const trimmed = entry.source_stage.trim();
      if (trimmed.length <= 64 && /^[a-zA-Z0-9_-]+$/.test(trimmed)) {
        sourceStage = trimmed;
      } else {
        continue;
      }
    }

    let firstAt = undefined;
    let lastAt = undefined;
    if (entry.first_at !== undefined && entry.first_at !== null) {
      if (typeof entry.first_at !== 'string') continue;
      const ms = Date.parse(entry.first_at);
      if (!Number.isFinite(ms)) continue;
      firstAt = new Date(ms).toISOString();
    }
    if (entry.last_at !== undefined && entry.last_at !== null) {
      if (typeof entry.last_at !== 'string') continue;
      const ms = Date.parse(entry.last_at);
      if (!Number.isFinite(ms)) continue;
      lastAt = new Date(ms).toISOString();
    }
    if (firstAt && lastAt && Date.parse(firstAt) > Date.parse(lastAt)) continue;

    const projected = {
      reason,
      scope: validatedScope,
      count,
      source_stage: sourceStage
    };
    if (firstAt) projected.first_at = firstAt;
    if (lastAt) projected.last_at = lastAt;
    projectedEntries.push(projected);
  }

  projectedEntries.sort((a, b) => {
    const reasonCmp = compareUtf8(a.reason, b.reason);
    if (reasonCmp !== 0) return reasonCmp;
    const scopeTypeCmp = compareUtf8(a.scope.type, b.scope.type);
    if (scopeTypeCmp !== 0) return scopeTypeCmp;
    const seriesA = a.scope.series_id || '';
    const seriesB = b.scope.series_id || '';
    const seriesCmp = compareUtf8(seriesA, seriesB);
    if (seriesCmp !== 0) return seriesCmp;
    const metricA = a.scope.metric || '';
    const metricB = b.scope.metric || '';
    const metricCmp = compareUtf8(metricA, metricB);
    if (metricCmp !== 0) return metricCmp;
    return compareUtf8(a.source_stage, b.source_stage);
  });

  return projectedEntries;
}

function inWindow(tsMs, window) {
  return tsMs >= window.start_ms && (window.is_rolling ? tsMs <= window.end_ms : tsMs < window.end_ms);
}

function extractGapReason(row, marker = row?.instrumentation_gap) {
  const objReason = marker?.reason;
  if (typeof objReason === 'string' && objReason.trim()) return objReason.trim();
  const gapReason = row?.gap_reason;
  if (typeof gapReason === 'string' && gapReason.trim()) return gapReason.trim();
  if (typeof marker === 'string' && marker.trim()) return marker.trim();
  return 'unspecified';
}

function getInstrumentationGapRows(history) {
  if (history && typeof history === 'object' && history._gapRows) {
    return history._gapRows;
  }
  const rawRows = Array.isArray(history) ? history : (history?.rows || []);
  const gapRows = [];
  for (const row of rawRows) {
    if (row?.instrumentation_gap) gapRows.push(row);
  }
  if (history && typeof history === 'object') {
    Object.defineProperty(history, '_gapRows', {
      value: gapRows,
      enumerable: false,
      writable: true,
      configurable: true
    });
  }
  return gapRows;
}

async function getInstrumentationGapRowsAsync(history, yieldEventLoop, batchSize) {
  if (history && typeof history === 'object' && history._gapRows) {
    return history._gapRows;
  }
  const rawRows = Array.isArray(history) ? history : (history?.rows || []);
  const gapRows = [];
  for (let i = 0; i < rawRows.length; i++) {
    const row = rawRows[i];
    if (row?.instrumentation_gap) gapRows.push(row);
    if ((i + 1) % batchSize === 0 && typeof yieldEventLoop === 'function') {
      await yieldEventLoop();
    }
  }
  if (typeof yieldEventLoop === 'function') await yieldEventLoop();
  if (history && typeof history === 'object') {
    Object.defineProperty(history, '_gapRows', {
      value: gapRows,
      enumerable: false,
      writable: true,
      configurable: true
    });
  }
  return gapRows;
}

function* buildCoverageGapProvenanceSteps(history, window, { batchSize = 1000, gapRows: preparedGapRows } = {}) {
  const gapRows = preparedGapRows || getInstrumentationGapRows(history);
  const byReason = new Map();
  for (let i = 0; i < gapRows.length; i++) {
    if ((i + 1) % batchSize === 0) yield;
    const row = gapRows[i];
    const tsStr = row.timestamp || row.ts || row.observed_at_utc;
    const tsMs = typeof tsStr === 'number' ? tsStr : Date.parse(tsStr);
    if (!Number.isFinite(tsMs)) continue;
    if (window && !inWindow(tsMs, window)) continue;
    const markers = Array.isArray(row.instrumentation_gaps) && row.instrumentation_gaps.length
      ? row.instrumentation_gaps : [row.instrumentation_gap];
    for (const marker of markers) {
      const reason = extractGapReason(row, marker);
      const entry = byReason.get(reason) || { count: 0, minMs: tsMs, maxMs: tsMs };
      entry.count++;
      entry.minMs = Math.min(entry.minMs, tsMs);
      entry.maxMs = Math.max(entry.maxMs, tsMs);
      byReason.set(reason, entry);
    }
  }
  yield;
  const sortedReasons = Array.from(byReason.keys()).sort(compareUtf8);
  return sortedReasons.map(reason => {
    const data = byReason.get(reason);
    return {
      reason,
      count: data.count,
      first_at: new Date(data.minMs).toISOString(),
      last_at: new Date(data.maxMs).toISOString()
    };
  });
}

function buildCoverageGapProvenance(history, window) {
  return drainSteps(buildCoverageGapProvenanceSteps(history, window));
}

async function buildCoverageGapProvenanceAsync(history, window, options = {}) {
  const yieldFn = typeof options === 'function' ? options : (options?.yieldEventLoop || options?.yieldFn);
  const batchSize = (typeof options === 'object' && options?.batchSize) ? options.batchSize : 1000;
  const gapRows = await getInstrumentationGapRowsAsync(history, yieldFn, batchSize);
  return drainStepsAsync(buildCoverageGapProvenanceSteps(history, window, { batchSize, gapRows }), yieldFn);
}

function getParsedMetricRowsCache(history) {
  if (!history || typeof history !== 'object') return null;
  if (!history._parsedMetricRowsCache) {
    Object.defineProperty(history, '_parsedMetricRowsCache', {
      value: new Map(),
      enumerable: false,
      writable: true,
      configurable: true
    });
  }
  return history._parsedMetricRowsCache;
}

function* parseMetricRowsSteps({ history, seriesId, recordedLabel, metric, batchSize = 1000 } = {}) {
  const cache = getParsedMetricRowsCache(history);
  const cacheKey = `${seriesId}::${recordedLabel || ''}::${metric}`;
  if (cache && cache.has(cacheKey)) {
    return cache.get(cacheKey);
  }
  const rawRows = Array.isArray(history) ? history : (history?.rows || []);
  const barrierTimestamps = new Set();
  const records = [];
  const excludedEvents = [];
  for (let i = 0; i < rawRows.length; i++) {
    const row = rawRows[i];
    if (!row || typeof row !== 'object') {
      if ((i + 1) % batchSize === 0) yield;
      continue;
    }
    const tsStr = row.timestamp || row.ts || row.observed_at_utc;
    const tsMs = typeof tsStr === 'number' ? tsStr : Date.parse(tsStr);
    if (!Number.isFinite(tsMs)) {
      if ((i + 1) % batchSize === 0) yield;
      continue;
    }
    if (row.instrumentation_gap && Number.isFinite(tsMs)) {
      barrierTimestamps.add(tsMs);
    }
    const readings = row.readings && typeof row.readings === 'object'
      ? row.readings
      : (row.probes && typeof row.probes === 'object' ? row.probes : {});
    const reading = readings[seriesId] || (recordedLabel ? readings[recordedLabel] : undefined);
    if (row.heater_active) {
      excludedEvents.push({ tsMs, tsIso: new Date(tsMs).toISOString(), reason: 'heater_active' });
      if ((i + 1) % batchSize === 0) yield;
      continue;
    }
    if (!reading || typeof reading !== 'object') {
      if ((i + 1) % batchSize === 0) yield;
      continue;
    }
    const val = reading[metric];
    if (val === null || val === undefined) {
      excludedEvents.push({ tsMs, tsIso: new Date(tsMs).toISOString(), reason: 'missing_reading' });
      if ((i + 1) % batchSize === 0) yield;
      continue;
    }
    if (typeof val !== 'number' || !Number.isFinite(val)) {
      excludedEvents.push({ tsMs, tsIso: new Date(tsMs).toISOString(), reason: 'non_finite' });
      if ((i + 1) % batchSize === 0) yield;
      continue;
    }
    if (metric === 'temp_c' && (val < TEMP_PHYSICAL_MIN_C || val > TEMP_PHYSICAL_MAX_C)) {
      excludedEvents.push({ tsMs, tsIso: new Date(tsMs).toISOString(), reason: 'out_of_range', value: val });
      if ((i + 1) % batchSize === 0) yield;
      continue;
    }
    if (metric === 'humidity_pct' && (val < HUMIDITY_PHYSICAL_MIN_PCT || val > HUMIDITY_PHYSICAL_MAX_PCT)) {
      excludedEvents.push({ tsMs, tsIso: new Date(tsMs).toISOString(), reason: 'out_of_range', value: val });
      if ((i + 1) % batchSize === 0) yield;
      continue;
    }
    records.push({ tsMs, tsIso: new Date(tsMs).toISOString(), value: val });
    if ((i + 1) % batchSize === 0) yield;
  }
  yield;
  records.sort((a, b) => a.tsMs - b.tsMs);
  const result = { records, excludedEvents, barrierTimestamps };
  if (cache) cache.set(cacheKey, result);
  return result;
}

function parseMetricRows(args) {
  return drainSteps(parseMetricRowsSteps(args));
}

async function parseMetricRowsAsync(args = {}) {
  const yieldFn = args?.yieldEventLoop;
  const batchSize = args?.batchSize || 1000;
  return drainStepsAsync(parseMetricRowsSteps({ ...args, batchSize }), yieldFn);
}

function* scopeSamplesToWindowSteps(parsed, window, { batchSize = 1000 } = {}) {
  const inRecords = [];
  const before = [];
  const after = [];
  const isRolling = window.is_rolling;
  const records = parsed.records;
  for (let i = 0; i < records.length; i++) {
    const item = records[i];
    if (item.tsMs < window.start_ms) {
      before.push(item);
    } else if (isRolling ? item.tsMs <= window.end_ms : item.tsMs < window.end_ms) {
      inRecords.push(item);
    } else {
      after.push(item);
    }
    if ((i + 1) % batchSize === 0) yield;
  }
  yield;

  const inExcluded = [];
  const excluded = parsed.excludedEvents;
  for (let i = 0; i < excluded.length; i++) {
    const item = excluded[i];
    if (inWindow(item.tsMs, window)) inExcluded.push(item);
    if ((i + 1) % batchSize === 0) yield;
  }
  yield;

  const predecessorGroup = [];
  if (before.length > 0) {
    const pTs = before[before.length - 1].tsMs;
    let idx = before.length - 1;
    let count = 0;
    while (idx >= 0 && before[idx].tsMs === pTs) {
      predecessorGroup.push(before[idx]);
      idx--;
      count++;
      if (count % batchSize === 0) yield;
    }
    predecessorGroup.reverse();
  }

  const successorGroup = [];
  if (after.length > 0) {
    const sTs = after[0].tsMs;
    let idx = 0;
    let count = 0;
    while (idx < after.length && after[idx].tsMs === sTs) {
      successorGroup.push(after[idx]);
      idx++;
      count++;
      if (count % batchSize === 0) yield;
    }
  }

  return {
    inRecords,
    predecessor: before.at(-1) || null,
    successor: after[0] || null,
    predecessorGroup,
    successorGroup,
    inExcluded
  };
}

function scopeSamplesToWindow(parsed, window) {
  return drainSteps(scopeSamplesToWindowSteps(parsed, window));
}

async function scopeSamplesToWindowAsync(parsed, window, options = {}) {
  const yieldFn = options?.yieldEventLoop;
  const batchSize = options?.batchSize || 1000;
  return drainStepsAsync(scopeSamplesToWindowSteps(parsed, window, { batchSize }), yieldFn);
}

function valuesAgree(records, start, end) {
  for (let index = start + 1; index < end; index++) {
    if (records[index].value !== records[start].value) return false;
  }
  return true;
}

function* acceptedMetricBoundsSteps({ history, seriesId, recordedLabel, metric, startMs, endMs, batchSize = 1000 }) {
  const { records } = yield* parseMetricRowsSteps({ history, seriesId, recordedLabel, metric, batchSize });
  let minTs = null;
  let maxTs = null;
  let start = 0;
  for (let index = 0; index < records.length; index++) {
    if ((index + 1) % batchSize === 0) yield;
    const ts = records[index].tsMs;
    if (ts >= endMs) break;
    if (records[index + 1]?.tsMs === ts) continue;
    if (valuesAgree(records, start, index + 1)) {
      minTs ??= ts;
      if (ts >= startMs) maxTs = ts;
    }
    start = index + 1;
  }
  return { minTs, maxTs };
}

function* deduplicateAndFilterSamplesSteps(rawExtracted, batchSize = 1000) {
  let sorted = true;
  for (let i = 1; i < rawExtracted.length; i++) {
    if (i % batchSize === 0) yield;
    if (!Number.isFinite(rawExtracted[i - 1].tsMs) || !Number.isFinite(rawExtracted[i].tsMs) ||
      rawExtracted[i].tsMs < rawExtracted[i - 1].tsMs) {
      sorted = false;
      break;
    }
  }
  const groups = sorted ? null : new Map();
  if (!sorted) for (let i = 0; i < rawExtracted.length; i++) {
    if ((i + 1) % batchSize === 0) yield;
    const item = rawExtracted[i];
    if (!groups.has(item.tsMs)) groups.set(item.tsMs, []);
    groups.get(item.tsMs).push(item);
  }
  const samples = [], duplicateEvents = [], conflictEvents = [];
  let duplicateCount = 0, conflictCount = 0, index = 0;
  const source = sorted ? rawExtracted : Array.from(groups.values());
  while (index < source.length) {
    if ((index + 1) % batchSize === 0) yield;
    let group = source[index++];
    if (sorted) {
      const start = index - 1;
      while (index < source.length && source[index].tsMs === group.tsMs) {
        if (++index % batchSize === 0) yield;
      }
      if (index === start + 1) {
        samples.push(group);
        continue;
      }
      group = source.slice(start, index);
    }
    if (group.length === 1) {
      samples.push(group[0]);
      continue;
    }
    let agree = true;
    for (let i = 1; i < group.length; i++) {
      if (i % batchSize === 0) yield;
      if (group[i].value !== group[0].value) {
        agree = false;
        break;
      }
    }
    if (agree) {
      samples.push(group[0]);
      duplicateCount += group.length - 1;
    } else {
      conflictCount += group.length;
    }
    const events = agree ? duplicateEvents : conflictEvents;
    const reason = agree ? 'duplicate' : 'conflict';
    for (let i = agree ? 1 : 0; i < group.length; i++) {
      if ((i + 1) % batchSize === 0) yield;
      const item = group[i];
      events.push({ tsMs: item.tsMs, tsIso: item.tsIso, reason, value: item.value });
    }
  }
  if (!sorted) samples.sort((a, b) => a.tsMs - b.tsMs);
  return { samples, duplicateCount, conflictCount, duplicateEvents, conflictEvents };
}

function drainSteps(gen) {
  let result = gen.next();
  while (!result.done) result = gen.next();
  return result.value;
}

async function drainStepsAsync(gen, yieldEventLoop) {
  let result = gen.next();
  while (!result.done) {
    if (typeof yieldEventLoop === 'function') await yieldEventLoop();
    result = gen.next();
  }
  return result.value;
}

function deduplicateAndFilterSamples(rawExtracted) {
  return drainSteps(deduplicateAndFilterSamplesSteps(rawExtracted));
}

async function deduplicateAndFilterSamplesAsync(rawExtracted, { yieldEventLoop, batchSize = 1000 } = {}) {
  return drainStepsAsync(deduplicateAndFilterSamplesSteps(rawExtracted, batchSize), yieldEventLoop);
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
