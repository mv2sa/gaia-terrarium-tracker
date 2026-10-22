'use strict';

const {
  resolveInstallationTimezone,
  civilDate,
  civilDateAdd,
  civilDateStartInstant
} = require('./trend-window');
const {
  sortDescriptors,
  CONTRACT_VERSION_V2
} = require('./sensor-series-adapters');
const {
  isFiniteNum,
  mean,
  quantile,
  median,
  minOf,
  maxOf,
  round,
  computePointStats,
  parseTimeStringToMinutes,
  formatMinutesToHHMM,
  normalizeMainLightsSchedule,
  mergeIntervals,
  isLightsOnAt,
  expandMainLightsSchedule,
  findHourBoundaries,
  splitIntervalsByBoundaries,
  TEMPERATURE_BAND_KEYS,
  TEMPERATURE_BAND_LABELS,
  getTemperatureBandKey,
  listWindowCivilDates,
  resolveLocalDateBounds,
  computePhaseTemperatureBands,
  computeWarmOpportunityEvidence
} = require('./sensor-report-daily-evidence');
const {
  computeDailyConsistencyEvidence
} = require('./sensor-report-daily-consistency');
const {
  computeDayNightEvidence,
  computeTemperatureBands,
  computeLightsOnRh,
  computeHourlyProfile
} = require('./sensor-report-telemetry-climate');
const {
  TEMP_PHYSICAL_MIN_C,
  TEMP_PHYSICAL_MAX_C,
  HUMIDITY_PHYSICAL_MIN_PCT,
  HUMIDITY_PHYSICAL_MAX_PCT,
  CADENCE_MIN_MS,
  CADENCE_MAX_MS,
  MIN_CADENCE_INTERVALS,
  compareUtf8,
  sanitizeMarkdownInline,
  normalizeSourceExclusionProvenance,
  buildCoverageGapProvenance,
  parseMetricRows,
  scopeSamplesToWindow,
  deduplicateAndFilterSamples,
  extractMetricRows,
  estimateMetricCadence,
  buildMetricIntervals,
  unavailableMetricDuration,
  availableMetricDuration,
  buildMetricSeries,
  formatExclusionAndGapMarkdown
} = require('./sensor-report-series');

const RETROSPECTIVE_SCHEDULE_DISCLOSURE = 'The current saved lighting schedule was applied retrospectively; historical schedule changes are unavailable.';
const PROBE_SAFETY_DISCLOSURE = 'SHT31 probes measure local air temperature and relative humidity at the probe. They do not measure surface or basking-surface temperature.';

function findMaxValidTimestamp(history) {
  const rawRows = Array.isArray(history) ? history : (history?.rows || []);
  let maxTs = null;
  for (const row of rawRows) {
    if (!row || row.heater_active) continue;
    const tsStr = row.timestamp || row.ts || row.observed_at_utc;
    const ts = typeof tsStr === 'number' ? tsStr : Date.parse(tsStr);
    if (!Number.isFinite(ts)) continue;
    const readings = row.readings && typeof row.readings === 'object'
      ? row.readings
      : (row.probes && typeof row.probes === 'object' ? row.probes : {});
    let hasValid = false;
    for (const probe of Object.values(readings)) {
      if (!probe || typeof probe !== 'object') continue;
      const t = probe.temp_c;
      const h = probe.humidity_pct;
      if (typeof t === 'number' && Number.isFinite(t) && t >= TEMP_PHYSICAL_MIN_C && t <= TEMP_PHYSICAL_MAX_C) {
        hasValid = true;
        break;
      }
      if (typeof h === 'number' && Number.isFinite(h) && h >= HUMIDITY_PHYSICAL_MIN_PCT && h <= HUMIDITY_PHYSICAL_MAX_PCT) {
        hasValid = true;
        break;
      }
    }
    if (hasValid && (maxTs === null || ts > maxTs)) {
      maxTs = ts;
    }
  }
  return maxTs;
}

function findMinValidTimestamp(history) {
  const rawRows = Array.isArray(history) ? history : (history?.rows || []);
  let minTs = null;
  for (const row of rawRows) {
    if (!row || row.heater_active) continue;
    const tsStr = row.timestamp || row.ts || row.observed_at_utc;
    const ts = typeof tsStr === 'number' ? tsStr : Date.parse(tsStr);
    if (!Number.isFinite(ts)) continue;
    const readings = row.readings && typeof row.readings === 'object'
      ? row.readings
      : (row.probes && typeof row.probes === 'object' ? row.probes : {});
    let hasValid = false;
    for (const probe of Object.values(readings)) {
      if (!probe || typeof probe !== 'object') continue;
      const t = probe.temp_c;
      const h = probe.humidity_pct;
      if (typeof t === 'number' && Number.isFinite(t) && t >= TEMP_PHYSICAL_MIN_C && t <= TEMP_PHYSICAL_MAX_C) {
        hasValid = true;
        break;
      }
      if (typeof h === 'number' && Number.isFinite(h) && h >= HUMIDITY_PHYSICAL_MIN_PCT && h <= HUMIDITY_PHYSICAL_MAX_PCT) {
        hasValid = true;
        break;
      }
    }
    if (hasValid && (minTs === null || ts < minTs)) {
      minTs = ts;
    }
  }
  return minTs;
}

function resolveReportWindows({ asOf, selectedDays = 7, timezone, terrariumHistory, rollingAnchorMs }) {
  const tz = resolveInstallationTimezone(timezone);
  const asOfMs = typeof asOf === 'number' ? asOf : Date.parse(asOf);
  if (!Number.isFinite(asOfMs)) {
    throw Object.assign(new Error('Invalid asOf timestamp for report window resolution.'), { code: 'INVALID_AS_OF' });
  }
  const asOfIso = new Date(asOfMs).toISOString();
  const instantCivil = civilDate(asOfMs, tz);
  const finalDatePartial = asOfMs !== civilDateStartInstant(instantCivil, tz);
  const asOfCivil = finalDatePartial ? instantCivil : civilDate(asOfMs - 1, tz);
  const anchorMs = Number.isFinite(rollingAnchorMs)
    ? rollingAnchorMs
    : findMaxValidTimestamp(terrariumHistory);
  const rollingWindow = anchorMs === null ? {
    id: 'rolling_24h',
    label: 'Rolling 24h',
    mode: 'rolling_24h',
    is_rolling: true,
    available: false,
    reason: 'no_rolling_anchor',
    timezone: tz,
    eligible_profile: false
  } : {
    id: 'rolling_24h',
    label: 'Rolling 24h',
    mode: 'rolling_24h',
    is_rolling: true,
    available: true,
    reason: null,
    start_ms: anchorMs - 86400000,
    end_ms: anchorMs,
    start_at: new Date(anchorMs - 86400000).toISOString(),
    end_at: new Date(anchorMs).toISOString(),
    duration_ms: 86400000,
    duration_hours: 24,
    timezone: tz,
    anchor_at: new Date(anchorMs).toISOString(),
    eligible_profile: false
  };
  const daysCount = Math.max(1, Number(selectedDays) || 7);
  const earliestSelectedCivil = civilDateAdd(asOfCivil, -(daysCount - 1));
  const selectedStartMs = civilDateStartInstant(earliestSelectedCivil, tz);
  const selectedDurationMs = asOfMs - selectedStartMs;
  const minSampleMs = findMinValidTimestamp(terrariumHistory);
  const isClamped = Number.isFinite(minSampleMs) && minSampleMs > (selectedStartMs + 86400000);
  const effectiveStartMs = isClamped ? minSampleMs : selectedStartMs;
  const selectedWindow = {
    id: `selected_${daysCount}d`,
    label: `${daysCount}-local-date window`,
    mode: 'selected_period',
    range_days: daysCount,
    is_rolling: false,
    start_ms: selectedStartMs,
    end_ms: asOfMs,
    start_at: new Date(selectedStartMs).toISOString(),
    end_at: asOfIso,
    duration_ms: selectedDurationMs,
    duration_hours: round(selectedDurationMs / 3600000, 2),
    timezone: tz,
    anchor_at: asOfIso,
    eligible_profile: daysCount >= 7,
    start_date: earliestSelectedCivil,
    end_date: asOfCivil,
    final_date_partial: finalDatePartial,
    min_sample_ms: minSampleMs,
    effective_start_ms: effectiveStartMs,
    is_clamped: isClamped,
    effective_start_date: isClamped ? civilDate(effectiveStartMs, tz) : earliestSelectedCivil,
    effective_days: isClamped
      ? Math.max(1, Math.round((Date.parse(`${asOfCivil}T00:00:00Z`) - Date.parse(`${civilDate(effectiveStartMs, tz)}T00:00:00Z`)) / 86400000) + 1)
      : daysCount
  };
  const windows = [rollingWindow];
  if (daysCount > 7) {
    const sevenEarliestCivil = civilDateAdd(asOfCivil, -6);
    const sevenStartMs = civilDateStartInstant(sevenEarliestCivil, tz);
    const sevenDurationMs = asOfMs - sevenStartMs;
    windows.push({
      id: 'recent_7d',
      label: '7-local-date window',
      mode: '7_date',
      range_days: 7,
      is_rolling: false,
      start_ms: sevenStartMs,
      end_ms: asOfMs,
      start_at: new Date(sevenStartMs).toISOString(),
      end_at: asOfIso,
      duration_ms: sevenDurationMs,
      duration_hours: round(sevenDurationMs / 3600000, 2),
      timezone: tz,
      anchor_at: asOfIso,
      eligible_profile: true,
      start_date: sevenEarliestCivil,
      end_date: asOfCivil,
      final_date_partial: finalDatePartial
    });
  }
  windows.push(selectedWindow);
  return windows;
}

function extractSampleBoundaries(windowSamples) {
  const values = windowSamples.map(s => s.value);
  const sampleStats = computePointStats(values);
  const firstSample = windowSamples.length ? {
    timestamp: windowSamples[0].tsIso,
    ts_ms: windowSamples[0].tsMs,
    value: windowSamples[0].value
  } : null;
  const lastSample = windowSamples.length ? {
    timestamp: windowSamples.at(-1).tsIso,
    ts_ms: windowSamples.at(-1).tsMs,
    value: windowSamples.at(-1).value
  } : null;
  return { sampleStats, firstSample, lastSample };
}

function attachMetricSpecificEvidence(metricEvidence, {
  metric, seriesData, window, scheduleAvailable, scheduleReason, totalDayMs, totalNightMs, dayIntervals, timezone
}) {
  if (metric === 'temp_c') {
    metricEvidence.bands = computeTemperatureBands({
      subIntervals: seriesData.subIntervals,
      knownDurationMs: seriesData.duration.known_duration_ms,
      durationAvailable: seriesData.duration.available,
      durationReason: seriesData.duration.reason,
      scheduleAvailable,
      scheduleReason,
      totalDayMs,
      totalNightMs
    });
    if (window.mode === 'selected_period') {
      metricEvidence.warm_opportunity = computeWarmOpportunityEvidence({
        subIntervals: seriesData.subIntervals,
        window,
        dayIntervals,
        scheduleAvailable,
        scheduleReason,
        durationAvailable: seriesData.duration.available,
        durationReason: seriesData.duration.reason,
        timezone
      });
    }
  } else if (metric === 'humidity_pct') {
    metricEvidence.lights_on_rh = computeLightsOnRh({
      subIntervals: seriesData.subIntervals,
      scheduleAvailable,
      scheduleReason,
      durationAvailable: seriesData.duration.available,
      durationReason: seriesData.duration.reason
    });
  }
}

function extractMetricHistoryLineage(history, seriesId, metric) {
  const rows = Array.isArray(history?.rows) ? history.rows : [];
  const entries = [];
  let unlineagedCount = 0;
  for (const row of rows) {
    if (!row || row.heater_active) continue;
    const reading = row.readings?.[seriesId];
    if (reading && reading[metric] !== null && reading[metric] !== undefined && Number.isFinite(Number(reading[metric]))) {
      const ts = Date.parse(row.timestamp);
      const lineageMap = reading._lineage;
      const lineageEntry = lineageMap && typeof lineageMap === 'object' ? lineageMap[metric] : null;
      if (
        lineageEntry &&
        lineageEntry.available === true &&
        !lineageEntry.conflict &&
        typeof lineageEntry.producer_id === 'string' &&
        lineageEntry.producer_id.length > 0 &&
        typeof lineageEntry.calibration_revision_id === 'string' &&
        lineageEntry.calibration_revision_id.length > 0
      ) {
        entries.push({
          tsMs: ts,
          metric,
          producer_id: lineageEntry.producer_id,
          calibration_revision_id: lineageEntry.calibration_revision_id,
          available: true,
          conflict: false
        });
      } else {
        unlineagedCount += 1;
        entries.push({
          tsMs: ts,
          metric,
          producer_id: lineageEntry?.producer_id || null,
          calibration_revision_id: lineageEntry?.calibration_revision_id || null,
          available: false,
          conflict: Boolean(lineageEntry?.conflict)
        });
      }
    }
  }
  return { entries, unlineagedCount };
}

function* evaluateSeriesMetricEvidenceSteps({
  history,
  descriptor,
  metric,
  window,
  timezone,
  dayIntervals,
  pointPhaseIntervals = dayIntervals,
  totalDayMs,
  totalNightMs,
  scheduleAvailable,
  scheduleReason
}) {
  const seriesData = buildMetricSeries({
    history,
    seriesId: descriptor.series_id,
    recordedLabel: descriptor.recorded_label,
    metric,
    window,
    timezone,
      dayIntervals
    });
  yield;
  const windowSamples = seriesData.samples;
  const { sampleStats, firstSample, lastSample } = extractSampleBoundaries(windowSamples);
  const dayNight = computeDayNightEvidence({
    subIntervals: seriesData.subIntervals,
    windowSamples,
    dayIntervals,
    pointPhaseIntervals,
    totalDayMs,
    totalNightMs,
    scheduleAvailable,
    scheduleReason,
    durationAvailable: seriesData.duration.available
  });
  const hourlyProfile = computeHourlyProfile({
    subIntervals: seriesData.subIntervals,
    windowSamples,
    timezone,
    eligibleProfile: Boolean(window.eligible_profile),
    durationAvailable: seriesData.duration.available,
    durationReason: seriesData.duration.reason
  });
  const metricEvidence = {
    metric,
    hygiene: seriesData.hygiene,
    first_sample: firstSample,
    last_sample: lastSample,
    sample_stats: sampleStats,
    cadence: seriesData.cadence,
    duration: seriesData.duration,
    day_night: dayNight,
    local_hourly_profile: hourlyProfile,
    coverage_gap_provenance: seriesData.coverage_gap_provenance
  };
  yield;
  const lineage = extractMetricHistoryLineage(history, descriptor.series_id, metric);
  Object.defineProperty(metricEvidence, '_subIntervals', {
    value: seriesData.subIntervals,
    enumerable: false,
    writable: true,
    configurable: true
  });
  Object.defineProperty(metricEvidence, '_seriesData', {
    value: seriesData,
    enumerable: false,
    writable: true,
    configurable: true
  });
  Object.defineProperty(metricEvidence, '_lineage', {
    value: lineage,
    enumerable: false,
    writable: true,
    configurable: true
  });
  Object.defineProperty(seriesData, '_lineage', {
    value: lineage,
    enumerable: false,
    writable: true,
    configurable: true
  });
  attachMetricSpecificEvidence(metricEvidence, {
    metric,
    seriesData,
    window,
    scheduleAvailable,
    scheduleReason,
    totalDayMs,
    totalNightMs,
    dayIntervals,
    timezone
  });
  return metricEvidence;
}

function evaluateSeriesMetricEvidence(args) {
  const steps = evaluateSeriesMetricEvidenceSteps(args);
  let result = steps.next();
  while (!result.done) result = steps.next();
  return result.value;
}

async function evaluateSeriesMetricEvidenceAsync(args, yieldFn) {
  const steps = evaluateSeriesMetricEvidenceSteps(args);
  let result = steps.next();
  while (!result.done) {
    if (typeof yieldFn === 'function') await yieldFn();
    result = steps.next();
  }
  return result.value;
}

function resolveProbeDescriptors(history) {
  if (!history || history.contract_version !== CONTRACT_VERSION_V2 || !('probe_series' in history)) {
    return { descriptors: [], seriesStatus: 'missing_probe_series' };
  }
  if (!Array.isArray(history.probe_series) || history.probe_series.some(desc => (
    !desc || typeof desc !== 'object' || typeof desc.series_id !== 'string' || !desc.series_id.trim() ||
    typeof desc.recorded_label !== 'string' || !desc.recorded_label.trim()
  ))) {
    return { descriptors: [], seriesStatus: 'malformed_probe_series' };
  }
  return { descriptors: sortDescriptors(history.probe_series), seriesStatus: 'ok' };
}

function evaluateLogicalSeries({
  history,
  descriptor,
  window,
  timezone,
  dayIntervals,
  pointPhaseIntervals = dayIntervals,
  totalDayMs,
  totalNightMs,
  scheduleAvailable,
  scheduleReason
}) {
  const tempEvidence = evaluateSeriesMetricEvidence({
    history,
    descriptor,
    metric: 'temp_c',
    window,
    timezone,
    dayIntervals,
    pointPhaseIntervals,
    totalDayMs,
    totalNightMs,
    scheduleAvailable,
    scheduleReason
  });
  const rhEvidence = evaluateSeriesMetricEvidence({
    history,
    descriptor,
    metric: 'humidity_pct',
    window,
    timezone,
    dayIntervals,
    pointPhaseIntervals,
    totalDayMs,
    totalNightMs,
    scheduleAvailable,
    scheduleReason
  });
  return {
    series_id: descriptor.series_id,
    name: descriptor.name || descriptor.recorded_label || descriptor.series_id,
    purpose: descriptor.purpose ?? null,
    recorded_label: descriptor.recorded_label || descriptor.name || descriptor.series_id,
    metadata_status: descriptor.metadata_status || 'resolved',
    metrics: {
      temp_c: tempEvidence,
      humidity_pct: rhEvidence
    }
  };
}

function prepareWindowScheduleContext({ window, timezone, scheduleInput }) {
  const tz = resolveInstallationTimezone(timezone || window.timezone);
  if (window.available === false) {
    return {
      tz,
      available: false,
      window: { ...window, timezone: tz },
      schedule: { available: false, reason: window.reason, photoperiod_hours: null, night_hours: null, intervals: [] }
    };
  }
  const effectiveStartMs = (window.is_clamped && Number.isFinite(window.effective_start_ms))
    ? Math.max(window.start_ms, window.effective_start_ms)
    : window.start_ms;
  const civilStartMs = (window.is_clamped && window.effective_start_date)
    ? civilDateStartInstant(window.effective_start_date, tz)
    : window.start_ms;
  const effectiveDurationMs = Math.max(0, window.end_ms - effectiveStartMs);
  const expandedSchedule = expandMainLightsSchedule({
    schedule: scheduleInput,
    timezone: tz,
    startMs: civilStartMs,
    endMs: window.end_ms
  });
  const dayIntervals = expandedSchedule.intervals;
  const pointPhaseIntervals = expandedSchedule.fullIntervals || dayIntervals;
  const totalDayMs = dayIntervals.reduce((sum, item) => {
    const s = Math.max(item.start_ms, effectiveStartMs);
    const e = Math.min(item.end_ms, window.end_ms);
    return sum + Math.max(0, e - s);
  }, 0);
  const totalNightMs = Math.max(0, effectiveDurationMs - totalDayMs);
  return {
    tz,
    available: true,
    dayIntervals,
    pointPhaseIntervals,
    totalDayMs,
    totalNightMs,
    expandedSchedule
  };
}

function assembleWindowEvidenceRecord({ window, tz, expandedSchedule, totalDayMs, totalNightMs, history, seriesEvidenceList }) {
  return {
    window: {
      id: window.id,
      label: window.label || window.id,
      mode: window.mode,
      is_rolling: Boolean(window.is_rolling),
      range_days: window.range_days || null,
      start_at: window.start_at,
      end_at: window.end_at,
      start_ms: window.start_ms,
      end_ms: window.end_ms,
      duration_ms: window.duration_ms,
      duration_hours: window.duration_hours,
      timezone: tz,
      anchor_at: window.anchor_at,
      eligible_profile: Boolean(window.eligible_profile),
      start_date: window.start_date || null,
      end_date: window.end_date || null,
      final_date_partial: window.final_date_partial === true,
      is_clamped: window.is_clamped === true,
      min_sample_ms: window.min_sample_ms ?? null,
      effective_start_ms: window.effective_start_ms ?? null,
      effective_start_date: window.effective_start_date ?? null,
      effective_days: window.effective_days ?? null
    },
    schedule: {
      available: expandedSchedule.available,
      reason: expandedSchedule.reason,
      photoperiod_hours: round(totalDayMs / 3600000, 2),
      night_hours: round(totalNightMs / 3600000, 2),
      intervals: expandedSchedule.intervals
    },
    coverage_gap_provenance: buildCoverageGapProvenance(history, window),
    series: seriesEvidenceList
  };
}

function evaluateWindowEvidence({
  window,
  history,
  descriptors,
  timezone,
  scheduleInput
}) {
  const ctx = prepareWindowScheduleContext({ window, timezone, scheduleInput });
  if (!ctx.available) {
    return { window: ctx.window, schedule: ctx.schedule, series: [] };
  }
  const seriesEvidenceList = descriptors.map(desc => evaluateLogicalSeries({
    history,
    descriptor: desc,
    window,
    timezone: ctx.tz,
    dayIntervals: ctx.dayIntervals,
    pointPhaseIntervals: ctx.pointPhaseIntervals,
    totalDayMs: ctx.totalDayMs,
    totalNightMs: ctx.totalNightMs,
    scheduleAvailable: ctx.expandedSchedule.available,
    scheduleReason: ctx.expandedSchedule.reason
  }));
  const windowEvidence = assembleWindowEvidenceRecord({
    window,
    tz: ctx.tz,
    expandedSchedule: ctx.expandedSchedule,
    totalDayMs: ctx.totalDayMs,
    totalNightMs: ctx.totalNightMs,
    history,
    seriesEvidenceList
  });
  if (window.mode === 'selected_period') {
    windowEvidence.daily_consistency = computeDailyConsistencyEvidence({
      window,
      timezone: ctx.tz,
      dayIntervals: ctx.dayIntervals,
      scheduleAvailable: ctx.expandedSchedule.available,
      scheduleReason: ctx.expandedSchedule.reason,
      seriesEvidenceList
    });
  }
  return windowEvidence;
}

async function evaluateWindowSeriesAsync({
  descriptors, history, window, tz, dayIntervals, pointPhaseIntervals,
  totalDayMs, totalNightMs, expandedSchedule, onOperationComplete, yieldFn, isAmbient
}) {
  const seriesEvidenceList = [];
  for (const desc of descriptors) {
    const tempEvidence = await evaluateSeriesMetricEvidenceAsync({
      history, descriptor: desc, metric: 'temp_c', window, timezone: tz,
      dayIntervals, pointPhaseIntervals, totalDayMs, totalNightMs,
      scheduleAvailable: expandedSchedule.available, scheduleReason: expandedSchedule.reason
    }, yieldFn);
    if (onOperationComplete) {
      const metricId = isAmbient
        ? `telemetry:ambient_metric_eval:${window.id}:${desc.series_id}:temp_c`
        : `telemetry:metric_eval:${window.id}:${desc.series_id}:temp_c`;
      onOperationComplete({ id: metricId, action: `Calculating climate windows: ${window.label || window.id}`, step: 2, stage: 'calculation' });
    }
    if (typeof yieldFn === 'function') await yieldFn();

    const rhEvidence = await evaluateSeriesMetricEvidenceAsync({
      history, descriptor: desc, metric: 'humidity_pct', window, timezone: tz,
      dayIntervals, pointPhaseIntervals, totalDayMs, totalNightMs,
      scheduleAvailable: expandedSchedule.available, scheduleReason: expandedSchedule.reason
    }, yieldFn);
    if (onOperationComplete) {
      const metricId = isAmbient
        ? `telemetry:ambient_metric_eval:${window.id}:${desc.series_id}:humidity_pct`
        : `telemetry:metric_eval:${window.id}:${desc.series_id}:humidity_pct`;
      onOperationComplete({ id: metricId, action: `Calculating climate windows: ${window.label || window.id}`, step: 2, stage: 'calculation' });
    }
    if (typeof yieldFn === 'function') await yieldFn();

    seriesEvidenceList.push({
      series_id: desc.series_id,
      name: desc.name || desc.recorded_label || desc.series_id,
      purpose: desc.purpose ?? null,
      recorded_label: desc.recorded_label || desc.name || desc.series_id,
      metadata_status: desc.metadata_status || 'resolved',
      metrics: { temp_c: tempEvidence, humidity_pct: rhEvidence }
    });
  }
  return seriesEvidenceList;
}

async function evaluateWindowEvidenceAsync({
  window,
  history,
  descriptors,
  timezone,
  scheduleInput,
  yieldFn,
  onOperationComplete,
  isAmbient = false
}) {
  const ctx = prepareWindowScheduleContext({ window, timezone, scheduleInput });
  if (!ctx.available) {
    if (onOperationComplete) {
      const id = isAmbient ? `telemetry:ambient_window_unavailable:${window.id}` : `telemetry:window_unavailable:${window.id}`;
      onOperationComplete({ id, action: `Calculating climate windows: ${window.label || window.id}`, step: 2, stage: 'calculation' });
    }
    if (typeof yieldFn === 'function') await yieldFn();
    return { window: ctx.window, schedule: ctx.schedule, series: [] };
  }
  if (onOperationComplete) {
    const setupId = isAmbient ? `telemetry:ambient_window_setup:${window.id}` : `telemetry:window_setup:${window.id}`;
    onOperationComplete({ id: setupId, action: `Calculating climate windows: ${window.label || window.id}`, step: 2, stage: 'calculation' });
  }
  if (typeof yieldFn === 'function') await yieldFn();

  const seriesEvidenceList = await evaluateWindowSeriesAsync({
    descriptors, history, window, tz: ctx.tz, dayIntervals: ctx.dayIntervals,
    pointPhaseIntervals: ctx.pointPhaseIntervals, totalDayMs: ctx.totalDayMs, totalNightMs: ctx.totalNightMs,
    expandedSchedule: ctx.expandedSchedule, onOperationComplete, yieldFn, isAmbient
  });

  const windowEvidence = assembleWindowEvidenceRecord({
    window, tz: ctx.tz, expandedSchedule: ctx.expandedSchedule, totalDayMs: ctx.totalDayMs, totalNightMs: ctx.totalNightMs,
    history, seriesEvidenceList
  });

  if (window.mode === 'selected_period') {
    windowEvidence.daily_consistency = computeDailyConsistencyEvidence({
      window,
      timezone: ctx.tz,
      dayIntervals: ctx.dayIntervals,
      scheduleAvailable: ctx.expandedSchedule.available,
      scheduleReason: ctx.expandedSchedule.reason,
      seriesEvidenceList
    });
    if (onOperationComplete) {
      const dailyId = isAmbient ? `telemetry:ambient_daily_consistency:${window.id}` : `telemetry:daily_consistency:${window.id}`;
      onOperationComplete({ id: dailyId, action: `Calculating climate windows: ${window.label || window.id}`, step: 2, stage: 'calculation' });
    }
    if (typeof yieldFn === 'function') await yieldFn();
  }

  return windowEvidence;
}

function extractTelemetryAnalyzerParams(options) {
  const timezone = resolveInstallationTimezone(options.timezone);
  const terrariumHistory = options.terrariumHistory || options.history || [];
  const descriptorResult = (options.descriptorResult && typeof options.descriptorResult === 'object')
    ? options.descriptorResult
    : (Array.isArray(options.descriptors)
      ? { descriptors: options.descriptors, seriesStatus: options.seriesStatus || 'ok' }
      : resolveProbeDescriptors(terrariumHistory));
  const descriptors = descriptorResult.descriptors;
  const asOfInput = options.asOf ?? options.as_of;
  const asOfMs = typeof asOfInput === 'number' ? asOfInput : Date.parse(asOfInput);
  if (!Number.isFinite(asOfMs)) {
    throw Object.assign(new Error('Invalid or missing asOf timestamp for telemetry evidence.'), { code: 'INVALID_AS_OF' });
  }
  let windows = [];
  if (Array.isArray(options.windows) && options.windows.length > 0) {
    windows = options.windows;
  } else if (options.window && typeof options.window === 'object') {
    windows = [options.window];
  } else {
    windows = resolveReportWindows({
      asOf: asOfMs,
      selectedDays: options.selectedDays || options.selected_days || 7,
      timezone,
      terrariumHistory,
      rollingAnchorMs: options.rollingAnchorMs
    });
  }
  const scheduleInput = options.mainLightsSchedule ||
    options.schedule ||
    options.schedules?.main_lights ||
    options.baseline?.schedules?.main_lights ||
    null;
  return { timezone, terrariumHistory, descriptorResult, descriptors, asOfMs, windows, scheduleInput };
}

function assembleTelemetryAnalyzerResult({ asOfMs, timezone, terrariumHistory, descriptorResult, descriptors, evaluatedWindows }) {
  return {
    contract_version: 'sensor-telemetry-evidence-v1',
    as_of: new Date(asOfMs).toISOString(),
    timezone,
    status: {
      history: Array.isArray(terrariumHistory?.rows) && terrariumHistory.rows.length ? 'available' : 'no_rows',
      series: descriptorResult.seriesStatus
    },
    safety_disclosure: PROBE_SAFETY_DISCLOSURE,
    retrospective_disclosure: RETROSPECTIVE_SCHEDULE_DISCLOSURE,
    descriptors,
    source_exclusion_provenance: normalizeSourceExclusionProvenance(terrariumHistory?.source_exclusion_provenance),
    windows: evaluatedWindows
  };
}

function analyzeSensorTelemetryEvidence(options = {}) {
  const { timezone, terrariumHistory, descriptorResult, descriptors, asOfMs, windows, scheduleInput } = extractTelemetryAnalyzerParams(options);
  const evaluatedWindows = windows.map(win => {
    return evaluateWindowEvidence({
      window: win,
      history: terrariumHistory,
      descriptors,
      timezone,
      scheduleInput
    });
  });
  return assembleTelemetryAnalyzerResult({ asOfMs, timezone, terrariumHistory, descriptorResult, descriptors, evaluatedWindows });
}

async function analyzeSensorTelemetryEvidenceAsync(options = {}) {
  const { timezone, terrariumHistory, descriptorResult, descriptors, asOfMs, windows, scheduleInput } = extractTelemetryAnalyzerParams(options);
  const yieldFn = typeof options.yieldEventLoop === 'function'
    ? options.yieldEventLoop
    : () => new Promise(resolve => setImmediate(resolve));
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;
  const onOperationComplete = typeof options.onOperationComplete === 'function' ? options.onOperationComplete : null;
  const isAmbient = Boolean(options.isAmbient);

  const evaluatedWindows = [];
  for (let i = 0; i < windows.length; i++) {
    const win = windows[i];
    if (onProgress) {
      onProgress({
        windowIndex: i,
        totalWindows: windows.length,
        window: win
      });
    }
    const evaluated = await evaluateWindowEvidenceAsync({
      window: win,
      history: terrariumHistory,
      descriptors,
      timezone,
      scheduleInput,
      yieldFn,
      onOperationComplete,
      isAmbient
    });
    evaluatedWindows.push(evaluated);
  }

  return assembleTelemetryAnalyzerResult({ asOfMs, timezone, terrariumHistory, descriptorResult, descriptors, evaluatedWindows });
}

module.exports = {
  CONTRACT_VERSION_V2,
  TEMP_PHYSICAL_MIN_C,
  TEMP_PHYSICAL_MAX_C,
  HUMIDITY_PHYSICAL_MIN_PCT,
  HUMIDITY_PHYSICAL_MAX_PCT,
  CADENCE_MIN_MS,
  CADENCE_MAX_MS,
  MIN_CADENCE_INTERVALS,
  RETROSPECTIVE_SCHEDULE_DISCLOSURE,
  PROBE_SAFETY_DISCLOSURE,
  TEMPERATURE_BAND_KEYS,
  TEMPERATURE_BAND_LABELS,
  isFiniteNum,
  mean,
  quantile,
  median,
  minOf,
  maxOf,
  round,
  computePointStats,
  parseTimeStringToMinutes,
  formatMinutesToHHMM,
  normalizeMainLightsSchedule,
  mergeIntervals,
  isLightsOnAt,
  expandMainLightsSchedule,
  findMaxValidTimestamp,
  findMinValidTimestamp,
  resolveReportWindows,
  parseMetricRows,
  scopeSamplesToWindow,
  extractMetricRows,
  deduplicateAndFilterSamples,
  estimateMetricCadence,
  buildMetricIntervals,
  unavailableMetricDuration,
  availableMetricDuration,
  buildMetricSeries,
  buildCoverageGapProvenance,
  formatExclusionAndGapMarkdown,
  sanitizeMarkdownInline,
  normalizeSourceExclusionProvenance,
  compareUtf8,
  findHourBoundaries,
  splitIntervalsByBoundaries,
  getTemperatureBandKey,
  computeTemperatureBands,
  computePhaseTemperatureBands,
  computeLightsOnRh,
  computeHourlyProfile,
  computeDayNightEvidence,
  computeWarmOpportunityEvidence,
  computeDailyConsistencyEvidence,
  listWindowCivilDates,
  resolveLocalDateBounds,
  resolveProbeDescriptors,
  evaluateSeriesMetricEvidence,
  evaluateLogicalSeries,
  evaluateWindowEvidence,
  evaluateWindowEvidenceAsync,
  analyzeSensorTelemetryEvidence,
  analyzeTelemetryEvidence: analyzeSensorTelemetryEvidence,
  analyzeSensorTelemetryEvidenceAsync
};
