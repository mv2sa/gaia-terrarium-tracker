'use strict';

const TEMP_PHYSICAL_MIN_C = -40;
const TEMP_PHYSICAL_MAX_C = 125;
const HUMIDITY_PHYSICAL_MIN_PCT = 0;
const HUMIDITY_PHYSICAL_MAX_PCT = 100;
function compareUtf8(left, right) {
  return Buffer.compare(Buffer.from(String(left), 'utf8'), Buffer.from(String(right), 'utf8'));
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

module.exports = {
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
};
