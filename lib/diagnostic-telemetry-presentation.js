'use strict';

const { escapeMarkdownText } = require('./sensor-series-adapters');
const { escapeReportTableCell } = require('./data-report-period');
const { heaterActive, climateValues } = require('./report-room-snapshot');
const { probeMetadata } = require('./overview-channels');
const { sensorEvidenceTime, probeClock } = require('./sensor-evidence-time');
const {
  PROBE_SAFETY_DISCLOSURE,
  sanitizeMarkdownInline,
  normalizeSourceExclusionProvenance,
  compareUtf8
} = require('./sensor-report-telemetry');
const { fmtNumber, fmtDuration } = require('./diagnostic-telemetry-tables');
const { reportNumber, formatHumidity, reportDuration } = require('./report-presentation');
const {
  calculateScanRatio,
  combineAcquisitionRatios,
  formatAcquisitionLabel
} = require('./report-work-pipeline');

function jsonSafeTelemetryValue(value, ancestors = new WeakSet()) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (value instanceof Map) {
    if (ancestors.has(value)) return {};
    ancestors.add(value);
    const result = Object.fromEntries([...value.entries()].map(([key, item]) => [String(key), jsonSafeTelemetryValue(item, ancestors)]));
    ancestors.delete(value);
    return result;
  }
  if (value instanceof Set) {
    if (ancestors.has(value)) return [];
    ancestors.add(value);
    const result = [...value.values()].map(item => jsonSafeTelemetryValue(item, ancestors));
    ancestors.delete(value);
    return result;
  }
  if (Array.isArray(value)) {
    if (ancestors.has(value)) return [];
    ancestors.add(value);
    const result = value.map(item => jsonSafeTelemetryValue(item, ancestors));
    ancestors.delete(value);
    return result;
  }
  if (!value || typeof value !== 'object') return undefined;
  if (ancestors.has(value)) return {};
  ancestors.add(value);
  const result = {};
  for (const [key, item] of Object.entries(value)) {
    const safeItem = jsonSafeTelemetryValue(item, ancestors);
    if (safeItem !== undefined) result[key] = safeItem;
  }
  ancestors.delete(value);
  return result;
}

const SAFE_HISTORY_DIAGNOSTIC_CODES = new Set([
  'LIVE_PI_UNAVAILABLE',
  'NO_ROWS',
  'NO_SENSOR_HISTORY',
  'NO_SENSORS',
  'PARTIAL_CACHE',
  'REFERENCE_ZONE',
  'TIMESTAMP_PARSE_FAILURE'
]);

function safeDiagnosticCodes(diagnostics, sensorCode) {
  if (!Array.isArray(diagnostics)) return [];
  return diagnostics.map(diagnostic => {
    const code = diagnostic && typeof diagnostic.code === 'string' ? diagnostic.code : '';
    if (SAFE_HISTORY_DIAGNOSTIC_CODES.has(code)) return code;
    return typeof sensorCode === 'function' ? sensorCode(diagnostic) : 'SENSOR_HISTORY_UNAVAILABLE';
  });
}

function latestRows(latest) {
  if (!latest || !Array.isArray(latest.probe_series)) return [];
  const readings =
    latest.readings && typeof latest.readings === 'object'
      ? latest.readings
      : {};
  const clock = probeClock(latest);
  return latest.probe_series.map(descriptor => {
    const sample = Object.hasOwn(readings, descriptor.series_id) ? readings[descriptor.series_id] : null;
    // An own timestamp opts the structured report into per-probe capture fields.
    // Keep ordinary shared-clock samples unchanged, but mark gaps explicitly.
    const timestamp = clock(sample, descriptor);
    const reading = { ...sample };
    if (timestamp == null || timestamp !== latest.timestamp || Object.hasOwn(descriptor, 'timestamp') || Object.hasOwn(descriptor, 'observed_at')) {
      reading.timestamp = timestamp;
    }
    const metadata = probeMetadata(latest, descriptor, reading);
    const values = climateValues({ ...metadata, temperature_c: reading.temp_c, humidity_pct: reading.humidity_pct });
    const excluded = (reading.temp_c != null && values.temp_c === null) || (reading.humidity_pct != null && values.humidity_pct === null);
    return { descriptor, reading: { ...reading, ...values, ...(metadata.role ? { role: metadata.role } : {}) }, excluded };
  });
}

function readingCapture(latest, reading, reportInstant) {
  return sensorEvidenceTime(Object.hasOwn(reading, 'timestamp') ? reading.timestamp : latest?.timestamp, Date.parse(reportInstant), 30 * 60000);
}

function inventorySection(descriptors, baskingProbes, terrariumId) {
  const baskingSet = require('./basking-probes').baskingLabelSet(baskingProbes, terrariumId);
  let md = `### Probe inventory\n\n`;
  if (!descriptors.length)
    return md + `- *No historical sensor series available.*\n\n`;
  md += `| Name | Purpose / microclimate context |\n|---|---|\n`;
  for (const descriptor of descriptors) {
    const name = (descriptor.name || descriptor.recorded_label || descriptor.series_id) + (baskingSet.has(descriptor.recorded_label) ? ' (Basking)' : '');
    const purpose = descriptor.purpose ? escapeMarkdownText(descriptor.purpose) : 'Unavailable';
    md += `| ${escapeReportTableCell(name)} | ${purpose} |\n`;
  }
  return md + `\n`;
}

function latestSection(latest, roomReference, asOfIso, tempUnit, options) {
  let md = options?.closedPeriod ? '### Latest readings at report generation\n\n' : '### Latest readings\n\n';
  const entries = latestRows(latest).map(entry => ({ ...entry, capture: readingCapture(latest, entry.reading, asOfIso) }));
  const isF = tempUnit === 'f';
  const unitLabel = isF ? '°F' : '°C';
  const cvt = c => (isF ? (Number(c) * 9 / 5) + 32 : Number(c));
  const cvtDelta = c => (isF ? Number(c) * 9 / 5 : Number(c));
  const isStructured = Boolean(options?.structured);
  const feedCapture = readingCapture(latest, {}, asOfIso);
  const individualCaptures = entries.some(({ capture }) => capture.observed_at !== feedCapture.observed_at);

  if (latest?.timestamp) {
    const ageMs = Date.parse(asOfIso) - Date.parse(latest.timestamp);
    const age = Number.isFinite(ageMs) && ageMs >= 0 ? ` (${isStructured ? reportDuration(ageMs) : fmtDuration(ageMs)} before report instant)` : '';
    md += `- ${individualCaptures ? 'Feed timestamp' : 'Captured'}: ${escapeMarkdownText(latest.timestamp)}${age}\n`;
  }
  if (heaterActive(latest)) {
    md += `- *Latest readings withheld because the sensor heater was active; historical ambient evidence remains below.*\n\n`;
  } else if (!entries.length) {
    md += `- *Latest readings unavailable — no live telemetry.*\n\n`;
  } else {
    for (const { descriptor, reading, capture } of entries) {
      let captureNote = '';
      if (individualCaptures || capture.freshness !== 'fresh') {
        captureNote = capture.observed_at ? ` · captured ${capture.observed_at}${capture.freshness === 'stale' ? ' (stale)' : ''}` : ' · capture time unavailable';
      }
      const temperature =
        reading.temp_c != null && Number.isFinite(Number(reading.temp_c))
          ? `${isStructured ? reportNumber(cvt(reading.temp_c)) : fmtNumber(cvt(reading.temp_c))} ${unitLabel}`
          : 'n/a';
      const humidity =
        reading.humidity_pct != null &&
        Number.isFinite(Number(reading.humidity_pct))
          ? (isStructured ? formatHumidity(reading.humidity_pct).replace(/</g, '&lt;').replace(/>/g, '&gt;') : `${fmtNumber(Number(reading.humidity_pct))}% RH`)
          : 'n/a';
      md +=
        `- **${escapeReportTableCell(descriptor.name || descriptor.recorded_label)}**` +
        `${descriptor.purpose ? ` (Purpose: ${escapeMarkdownText(descriptor.purpose)})` : ''} — ` +
        `${temperature}, ${humidity}${captureNote}${reading.role === 'reference' ? ' · reference probe' : ''}\n`;
    }
    md += `\n`;
  }
  const computed = latest?.computed || {};
  const mixedRoles = entries.some(({ reading }) => reading.role === 'reference') && entries.some(({ reading }) => reading.role !== 'reference');
  if (!heaterActive(latest) && !individualCaptures && !mixedRoles && !entries.some(entry => entry.excluded) && (computed.vertical_temp_gradient_c != null || computed.humidity_spread_pct != null)) {
    md += `- Cross-probe air-temperature spread: ${computed.vertical_temp_gradient_c != null ? `${isStructured ? reportNumber(cvtDelta(computed.vertical_temp_gradient_c)) : fmtNumber(cvtDelta(computed.vertical_temp_gradient_c))} ${unitLabel}` : 'n/a'}; ` +
      `humidity spread: ${computed.humidity_spread_pct != null ? `${isStructured ? reportNumber(Number(computed.humidity_spread_pct)) : fmtNumber(Number(computed.humidity_spread_pct))}%` : 'n/a'}\n\n`;
  }
  if (!roomReference) return md;
  const room = roomReference.room;
  const temperature =
    room.temp_c != null && Number.isFinite(Number(room.temp_c))
      ? `${isStructured ? reportNumber(cvt(room.temp_c)) : fmtNumber(cvt(room.temp_c))} ${unitLabel}`
      : 'n/a';
  const humidity =
    room.humidity_pct != null && Number.isFinite(Number(room.humidity_pct))
      ? (isStructured ? formatHumidity(room.humidity_pct).replace(/</g, '&lt;').replace(/>/g, '&gt;') : `${fmtNumber(Number(room.humidity_pct))}% RH`)
      : 'n/a';
  md += `**Room reference (ambient):** ${temperature}, ${humidity}`;
  if (roomReference.enclMean != null && roomReference.roomMean != null) {
    md += ` — enclosure averages ${isStructured ? reportNumber(cvtDelta(roomReference.enclMean - roomReference.roomMean)) : fmtNumber(cvtDelta(roomReference.enclMean - roomReference.roomMean))} ${unitLabel} vs room.`;
  }
  if (roomReference.enclRhMean != null && roomReference.roomRhMean != null) {
    md += isStructured
      ? ` RH delta ${formatHumidity(roomReference.enclRhMean - roomReference.roomRhMean, { delta: true, signed: true }).replace(/</g, '&lt;').replace(/>/g, '&gt;')}.`
      : ` RH delta ${fmtNumber(roomReference.enclRhMean - roomReference.roomRhMean)}%.`;
  }
  md += `\nRoom capture: ${roomReference.capturedAt}.`;
  if (roomReference.enclosureCapturedAt && roomReference.enclosureCapturedAt !== roomReference.capturedAt) {
    md += ` Enclosure capture: ${roomReference.enclosureCapturedAt}.`;
  }
  return md + `\n\n`;
}

function renderTelemetryEvidenceMarkdown(context, { windowSection, renderEventResponseMarkdown, sensorCode }) {
  const reportInstant = context.period?.instantIso || context.asOfIso;
  const selectedPeriod = context.period?.finalDatePartial === false
    ? `${context.timeframe} complete local dates (${context.period.startDate} to ${context.period.endDate})`
    : `${context.timeframe} local dates through the report instant`;
  let md =
    `## 🔌 Sensor Data Evidence Report\n\n` +
    `**Report instant:** ${reportInstant}\n**Timezone:** ${context.timezone}\n` +
    `**Selected period:** ${selectedPeriod}\n` +
    `**History source:** ${context.history.source || 'unavailable'}\n` +
    `**History status:** ${context.historyStatus}\n**Latest status:** ${context.latestStatus}\n`;
  if (context.diagnostics.length) {
    md += `**Diagnostics:** ${safeDiagnosticCodes(context.diagnostics, sensorCode).join(', ')}\n`;
  }
  const rawSourceExclusions = context.evidence?.source_exclusion_provenance ||
    context.history?.envelope?.source_exclusion_provenance || [];
  const sourceExclusions = normalizeSourceExclusionProvenance(rawSourceExclusions);
  const reportLevelExclusions = sourceExclusions.filter(e => e.scope?.type === 'report' && Number.isSafeInteger(e.count) && e.count > 0);
  if (reportLevelExclusions.length > 0) {
    const grouped = new Map();
    for (const entry of reportLevelExclusions) {
      const key = `${entry.reason}::${entry.source_stage}`;
      if (!grouped.has(key)) {
        grouped.set(key, { reason: entry.reason, source_stage: entry.source_stage, count: 0 });
      }
      grouped.get(key).count += entry.count;
    }
    const sortedGroups = Array.from(grouped.values()).sort(
      (a, b) => compareUtf8(a.reason, b.reason) || compareUtf8(a.source_stage, b.source_stage)
    );
    for (const item of sortedGroups) {
      const stage = sanitizeMarkdownInline(item.source_stage);
      const reason = sanitizeMarkdownInline(item.reason);
      if (item.reason === 'unparseable_time') {
        md += `**Source exclusions (load level):** ${item.count} row(s) with unparseable timestamps excluded before window analysis (${stage}).\n`;
      } else {
        md += `**Source exclusions (load level):** ${item.count} reading(s) excluded at ${stage} (reason: ${reason}).\n`;
      }
    }
  }
  const clampedWindow = context.evidence?.windows?.map(w => w.window)?.find(w => w.is_clamped);
  if (clampedWindow) {
    md += `> ℹ️ **Note on Data Window:** Requested window is ${clampedWindow.range_days} days, but data recording began on **${clampedWindow.effective_start_date}**.\n` +
      `> Effective coverage span is **${clampedWindow.effective_days} days** (${clampedWindow.effective_start_date} – ${clampedWindow.end_date}). Aggregate calculations are clamped to this active window.\n\n`;
  }
  md += `> Note: Duplicate or non-finite readings collapsed upstream before ingestion cannot be quantified when source provenance does not supply them.\n\n`;
  md += `> ${PROBE_SAFETY_DISCLOSURE}\n\n`;
  const usedSchedule = context.evidence?.windows?.some(window => window.schedule?.available);
  if (!usedSchedule) {
    md += `> Lights-on/lights-off and lights-on humidity analysis is unavailable because no usable current lighting schedule was found.\n\n`;
  }
  md += inventorySection(context.descriptors, context.baskingProbes, context.terrariumId);
  const tempUnit = context.temperatureUnit === 'f' ? 'f' : 'c';
  const options = { structured: Boolean(context.structured), closedPeriod: context.period?.finalDatePartial === false };
  md += latestSection(context.latest, context.roomReference, reportInstant, tempUnit, options);
  if (
    !context.evidence ||
    !context.evidence.descriptors ||
    !context.evidence.descriptors.length
  ) {
    md +=
      `### Historical evidence\n\n` +
      (context.history.errorCode
        ? `- *History unavailable — ${context.history.errorCode}.*\n\n`
        : `- *No historical sensor series in the selected period.*\n\n`);
    return md + renderEventResponseMarkdown({ ...context.eventResponse, scheduleChanges: context.eventResponse?.scheduleChanges || [] });
  }
  for (const windowEvidence of context.evidence.windows)
    md += windowSection(windowEvidence, tempUnit, options);
  md += renderEventResponseMarkdown({ ...context.eventResponse, scheduleChanges: context.eventResponse?.scheduleChanges || [] });
  return md;
}

function createTelemetryProgressTracker(setProgress, isStructured = false, options = {}) {
  if (!setProgress) return null;
  let enclosureRatio = 0;
  let referenceRatio = 0;
  let enclosureRows = 0;
  let referenceRows = 0;
  let enclosureCursorDate = null;
  let referenceCursorDate = null;
  let referenceFailed = false;
  const hasReference = Boolean(options?.hasReference);
  let lastPct = 0;

  return (payload) => {
    if (!payload || typeof payload !== 'object') return;
    const { rowCount, currentTimestamp, startISO, endISO, hasMore } = payload;
    if (!isStructured) {
      if (payload.target === 'reference' || (options?.referenceZoneId && payload.terrariumId === options.referenceZoneId)) {
        return;
      }
      const startMs = Date.parse(startISO);
      const endMs = Date.parse(endISO);
      const curMs = currentTimestamp ? Date.parse(currentTimestamp) : NaN;
      const ratio = (Number.isFinite(startMs) && Number.isFinite(endMs) && Number.isFinite(curMs) && endMs > startMs)
        ? Math.max(0, Math.min(1, (curMs - startMs) / (endMs - startMs)))
        : 0;
      let step = 1;
      if (ratio >= 0.75) step = 4;
      else if (ratio >= 0.5) step = 3;
      else if (ratio >= 0.25) step = 2;

      const pct = Math.min(89, Math.round(5 + ratio * 84));
      const countMsg = (typeof rowCount === 'number' && rowCount > 0) ? ` (${rowCount.toLocaleString()} readings loaded…)` : '…';
      setProgress(step, `Querying historical sensor telemetry${countMsg}`, pct, 5);
      return;
    }

    const target = payload.target === 'reference' || (options?.referenceZoneId && payload.terrariumId === options.referenceZoneId)
      ? 'reference'
      : 'enclosure';
    const isReference = target === 'reference';
    const failedReference = isReference && payload.failed === true;
    if (failedReference) {
      referenceFailed = true;
      // Discard partial reference rows; the report publishes enclosure data only.
      referenceRows = 0;
    }

    const count = typeof rowCount === 'number' && Number.isFinite(rowCount) ? Math.max(0, rowCount) : 0;
    if (isReference) {
      if (!referenceFailed) referenceRows = Math.max(referenceRows, count);
    } else {
      enclosureRows = Math.max(enclosureRows, count);
    }
    const totalRows = enclosureRows + referenceRows;

    let cursorDate = null;
    if (typeof payload.cursor_date === 'string') {
      cursorDate = payload.cursor_date;
    } else if (typeof currentTimestamp === 'string') {
      cursorDate = currentTimestamp.slice(0, 10);
    }

    if (isReference) {
      if (cursorDate && !referenceFailed) referenceCursorDate = cursorDate;
    } else if (cursorDate) {
      enclosureCursorDate = cursorDate;
    }
    // A failed reference must not publish a stale/partial reference cursor; fall back to the
    // enclosure scan position that continues.
    const activeCursorDate = isReference && !referenceFailed ? referenceCursorDate : enclosureCursorDate;

    const streamRatio = calculateScanRatio(payload);
    if (typeof streamRatio === 'number' && Number.isFinite(streamRatio)) {
      const clamped = Math.max(0, Math.min(1, streamRatio));
      if (isReference) {
        referenceRatio = Math.max(referenceRatio, clamped);
      } else {
        enclosureRatio = Math.max(enclosureRatio, clamped);
      }
    }

    // Once a reference fails mid-scan, continue on enclosure-only so the bar cannot jump by
    // treating the failed stream as instantly complete. The legacy ratio-1 completion is retained
    // only for an isolated reference failure with no enclosure progress yet.
    const combinedRatio = referenceFailed && enclosureRatio > 0
      ? enclosureRatio
      : combineAcquisitionRatios({ enclosureRatio, referenceRatio, hasReference });
    const validatedCombined = (typeof combinedRatio === 'number' && Number.isFinite(combinedRatio))
      ? Math.max(0, Math.min(1, combinedRatio))
      : 0;
    const computedPct = Math.min(80, Math.round(2 + validatedCombined * 78));
    lastPct = Math.max(lastPct, computedPct);
    const action = formatAcquisitionLabel({ target, currentTimestamp, hasMore, failed: payload.failed });

    setProgress(1, action, lastPct, 3, {
      stage: 'acquisition',
      completed_units: totalRows,
      total_units: null,
      unit: 'history_rows',
      cursor_date: activeCursorDate || null
    });
  };
}

module.exports = {
  jsonSafeTelemetryValue,
  safeDiagnosticCodes,
  latestRows,
  readingCapture,
  renderTelemetryEvidenceMarkdown,
  createTelemetryProgressTracker
};
