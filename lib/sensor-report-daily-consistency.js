'use strict';

const {
  resolveInstallationTimezone,
  civilDateStartInstant
} = require('./trend-window');
const {
  median,
  mergeIntervals,
  listWindowCivilDates,
  resolveLocalDateBounds,
  findSubIntervalsInRange
} = require('./sensor-report-daily-evidence');

function computeComplementIntervals(startMs, endMs, intervals = []) {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs >= endMs) {
    return [];
  }
  const complement = [];
  let curr = startMs;
  for (const interval of intervals) {
    const s = Math.max(interval.startMs, startMs);
    const e = Math.min(interval.endMs, endMs);
    if (s >= e) continue;
    if (s > curr) {
      complement.push({ startMs: curr, endMs: s });
    }
    curr = Math.max(curr, e);
  }
  if (curr < endMs) {
    complement.push({ startMs: curr, endMs: endMs });
  }
  return complement;
}

function sweepCrossProbeSpreadForDate({
  dayIntervalsForDate,
  probeIntervals,
  dateWindowStartMs,
  dateWindowEndMs,
  scheduledDayMs,
  validTempProbesCount
}) {
  if (validTempProbesCount < 2) {
    return { available: false, reason: 'insufficient_supported_probes' };
  }

  const eventsByTime = new Map();
  function getEventGroup(time) {
    const t = Math.max(dateWindowStartMs, Math.min(dateWindowEndMs, time));
    let group = eventsByTime.get(t);
    if (!group) {
      group = { dayStarts: 0, dayEnds: 0, probeStarts: [], probeEnds: [] };
      eventsByTime.set(t, group);
    }
    return group;
  }

  getEventGroup(dateWindowStartMs);
  getEventGroup(dateWindowEndMs);

  for (const d of dayIntervalsForDate) {
    getEventGroup(d.startMs).dayStarts++;
    getEventGroup(d.endMs).dayEnds++;
  }

  for (const p of probeIntervals) {
    getEventGroup(p.startMs).probeStarts.push(p);
    getEventGroup(p.endMs).probeEnds.push(p);
  }

  const sortedTimes = Array.from(eventsByTime.keys()).sort((a, b) => a - b);

  let overlapDurationMs = 0;
  let maxSpreadValue = null;
  let inDay = false;
  const activeProbes = new Map();

  for (let i = 0; i < sortedTimes.length - 1; i++) {
    const t = sortedTimes[i];
    const nextT = sortedTimes[i + 1];
    const eventGroup = eventsByTime.get(t);

    if (eventGroup.dayEnds > 0) inDay = false;
    for (const p of eventGroup.probeEnds) {
      activeProbes.delete(p.seriesId);
    }

    if (eventGroup.dayStarts > 0) inDay = true;
    for (const p of eventGroup.probeStarts) {
      activeProbes.set(p.seriesId, p.temp);
    }

    const duration = nextT - t;
    if (duration > 0 && inDay && activeProbes.size >= 2) {
      overlapDurationMs += duration;

      let minT = Infinity;
      let maxT = -Infinity;
      for (const temp of activeProbes.values()) {
        if (temp < minT) minT = temp;
        if (temp > maxT) maxT = temp;
      }
      const spread = maxT - minT;
      if (maxSpreadValue === null || spread > maxSpreadValue) {
        maxSpreadValue = spread;
      }
    }
  }

  if (overlapDurationMs === 0) {
    return {
      available: true,
      has_covered_data: false,
      overlap_duration_ms: 0,
      overlap_coverage_pct: scheduledDayMs > 0 ? 0 : null,
      max_spread_c: null
    };
  }

  return {
    available: true,
    has_covered_data: true,
    overlap_duration_ms: overlapDurationMs,
    overlap_coverage_pct: (overlapDurationMs / scheduledDayMs) * 100,
    max_spread_c: maxSpreadValue
  };
}

function computeHumidityDateEvidence({ rhMetric, dateWindowStartMs, dateWindowEndMs, scheduledDayMs }) {
  if (!rhMetric?.duration?.available) {
    return {
      available: false,
      reason: rhMetric?.duration?.reason || 'duration_unavailable'
    };
  }
  const rhSubs = findSubIntervalsInRange(
    rhMetric._subIntervals || [],
    dateWindowStartMs,
    dateWindowEndMs
  ).filter(sub => sub.startMs >= dateWindowStartMs && sub.endMs <= dateWindowEndMs);
  const daySubs = rhSubs.filter(sub => sub.isDay);
  const dayCoveredMs = daySubs.reduce((sum, sub) => sum + sub.durationMs, 0);

  if (dayCoveredMs === 0) {
    return {
      available: true,
      has_covered_data: false,
      covered_duration_ms: 0,
      coverage_pct: scheduledDayMs > 0 ? 0 : null,
      min_rh: null,
      duration_lt_80_ms: null
    };
  }

  const minRh = Math.min(...daySubs.map(sub => sub.value));
  const lt80Subs = daySubs.filter(sub => sub.value < 80.0);
  const lt80Ms = lt80Subs.reduce((sum, sub) => sum + sub.durationMs, 0);

  return {
    available: true,
    has_covered_data: true,
    covered_duration_ms: dayCoveredMs,
    coverage_pct: (dayCoveredMs / scheduledDayMs) * 100,
    min_rh: minRh,
    duration_lt_80_ms: lt80Ms
  };
}

function computeTemperatureDateEvidence({
  tempMetric,
  dateWindowStartMs,
  dateWindowEndMs,
  scheduledDayMs,
  scheduledNightMs
}) {
  if (!tempMetric?.duration?.available) {
    return {
      available: false,
      reason: tempMetric?.duration?.reason || 'duration_unavailable'
    };
  }
  const tempSubs = findSubIntervalsInRange(
    tempMetric._subIntervals || [],
    dateWindowStartMs,
    dateWindowEndMs
  ).filter(sub => sub.startMs >= dateWindowStartMs && sub.endMs <= dateWindowEndMs);
  const daySubs = tempSubs.filter(sub => sub.isDay);
  const nightSubs = tempSubs.filter(sub => !sub.isDay);
  const dayCoveredMs = daySubs.reduce((sum, sub) => sum + sub.durationMs, 0);
  const nightCoveredMs = nightSubs.reduce((sum, sub) => sum + sub.durationMs, 0);

  let lightsOn;
  if (dayCoveredMs === 0) {
    lightsOn = {
      available: true,
      has_covered_data: false,
      covered_duration_ms: 0,
      coverage_pct: scheduledDayMs > 0 ? 0 : null,
      max_temp_c: null
    };
  } else {
    const maxTemp = Math.max(...daySubs.map(sub => sub.value));
    lightsOn = {
      available: true,
      has_covered_data: true,
      covered_duration_ms: dayCoveredMs,
      coverage_pct: (dayCoveredMs / scheduledDayMs) * 100,
      max_temp_c: maxTemp
    };
  }

  let lightsOff;
  if (scheduledNightMs === 0) {
    lightsOff = {
      available: false,
      reason: 'no_lights_off_scheduled',
      has_covered_data: false,
      covered_duration_ms: 0,
      coverage_pct: null,
      min_temp_c: null
    };
  } else if (nightCoveredMs === 0) {
    lightsOff = {
      available: true,
      has_covered_data: false,
      covered_duration_ms: 0,
      coverage_pct: 0,
      min_temp_c: null
    };
  } else {
    const minTemp = Math.min(...nightSubs.map(sub => sub.value));
    lightsOff = {
      available: true,
      has_covered_data: true,
      covered_duration_ms: nightCoveredMs,
      coverage_pct: (nightCoveredMs / scheduledNightMs) * 100,
      min_temp_c: minTemp
    };
  }

  return {
    available: true,
    lights_on: lightsOn,
    lights_off: lightsOff
  };
}

function summarizeHumidityConsistency({ completeDates, expectedCompleteDates, seriesId }) {
  const compRh = completeDates.map(d => d.probes[seriesId]?.humidity).filter(Boolean);
  const unavail = compRh.find(r => r.available === false);
  if (unavail) {
    return {
      available: false,
      reason: unavail.reason || 'unavailable',
      expected_complete_dates: expectedCompleteDates,
      covered_complete_dates: 0,
      dates_with_any_lt_80: 0,
      median_coverage_pct: null,
      median_min_rh: null,
      min_min_rh: null,
      max_min_rh: null,
      median_duration_lt_80_ms: null,
      min_duration_lt_80_ms: null,
      max_duration_lt_80_ms: null
    };
  }

  const coveredCompRh = compRh.filter(r => r.has_covered_data);
  const coveredCount = coveredCompRh.length;
  const coverageList = coveredCompRh.map(r => r.coverage_pct);
  const medianCoveragePct = coveredCount > 0 ? median(coverageList) : null;
  const datesWithAnyLt80 = coveredCompRh.filter(r => r.duration_lt_80_ms > 0).length;

  let medianMinRh = null;
  let minMinRh = null;
  let maxMinRh = null;
  let medianDurationLt80Ms = null;
  let minDurationLt80Ms = null;
  let maxDurationLt80Ms = null;

  if (coveredCount > 0) {
    const minRhList = coveredCompRh.map(r => r.min_rh);
    medianMinRh = median(minRhList);
    minMinRh = Math.min(...minRhList);
    maxMinRh = Math.max(...minRhList);

    const lt80List = coveredCompRh.map(r => r.duration_lt_80_ms);
    medianDurationLt80Ms = median(lt80List);
    minDurationLt80Ms = Math.min(...lt80List);
    maxDurationLt80Ms = Math.max(...lt80List);
  }

  return {
    available: true,
    reason: null,
    expected_complete_dates: expectedCompleteDates,
    covered_complete_dates: coveredCount,
    dates_with_any_lt_80: datesWithAnyLt80,
    median_coverage_pct: medianCoveragePct,
    median_min_rh: medianMinRh,
    min_min_rh: minMinRh,
    max_min_rh: maxMinRh,
    median_duration_lt_80_ms: medianDurationLt80Ms,
    min_duration_lt_80_ms: minDurationLt80Ms,
    max_duration_lt_80_ms: maxDurationLt80Ms
  };
}

function summarizeTemperatureConsistency({ completeDates, expectedCompleteDates, seriesId }) {
  const compTemp = completeDates.map(d => d.probes[seriesId]?.temperature).filter(Boolean);
  const unavail = compTemp.find(r => r.available === false);
  if (unavail) {
    return {
      available: false,
      reason: unavail.reason || 'unavailable',
      expected_complete_dates: expectedCompleteDates,
      covered_complete_dates: 0,
      lights_on: {
        available: false,
        reason: unavail.reason || 'unavailable',
        covered_complete_dates: 0,
        median_coverage_pct: null,
        median_max_temp_c: null,
        min_max_temp_c: null,
        max_max_temp_c: null
      },
      lights_off: {
        available: false,
        reason: unavail.reason || 'unavailable',
        covered_complete_dates: 0,
        median_coverage_pct: null,
        median_min_temp_c: null,
        min_min_temp_c: null,
        max_min_temp_c: null
      }
    };
  }

  const coveredLo = compTemp.filter(r => r.lights_on?.has_covered_data);
  const coveredLf = compTemp.filter(r => r.lights_off?.has_covered_data);
  const coveredLoCount = coveredLo.length;
  const coveredLfCount = coveredLf.length;
  const coveredCount = compTemp.filter(
    r => r.lights_on?.has_covered_data || r.lights_off?.has_covered_data
  ).length;

  const loCoverageList = coveredLo.map(r => r.lights_on.coverage_pct);
  const medianLoCoveragePct = coveredLoCount > 0 ? median(loCoverageList) : null;

  let loMedianMax = null;
  let loMinMax = null;
  let loMaxMax = null;

  if (coveredLoCount > 0) {
    const loMaxList = coveredLo.map(r => r.lights_on.max_temp_c);
    loMedianMax = median(loMaxList);
    loMinMax = Math.min(...loMaxList);
    loMaxMax = Math.max(...loMaxList);
  }

  let lightsOffSummary;
  const allNoNight = expectedCompleteDates > 0 && compTemp.every(r => r.lights_off?.reason === 'no_lights_off_scheduled');
  if (allNoNight) {
    lightsOffSummary = {
      available: false,
      reason: 'no_lights_off_scheduled',
      covered_complete_dates: 0,
      median_coverage_pct: null,
      median_min_temp_c: null,
      min_min_temp_c: null,
      max_min_temp_c: null
    };
  } else {
    const lfCoverageList = coveredLf.map(r => r.lights_off.coverage_pct);
    const medianLfCoveragePct = coveredLfCount > 0 ? median(lfCoverageList) : null;
    let lfMedianMin = null;
    let lfMinMin = null;
    let lfMaxMin = null;

    if (coveredLfCount > 0) {
      const lfMinList = coveredLf.map(r => r.lights_off.min_temp_c);
      lfMedianMin = median(lfMinList);
      lfMinMin = Math.min(...lfMinList);
      lfMaxMin = Math.max(...lfMinList);
    }

    lightsOffSummary = {
      available: true,
      reason: null,
      covered_complete_dates: coveredLfCount,
      median_coverage_pct: medianLfCoveragePct,
      median_min_temp_c: lfMedianMin,
      min_min_temp_c: lfMinMin,
      max_min_temp_c: lfMaxMin
    };
  }

  return {
    available: true,
    reason: null,
    expected_complete_dates: expectedCompleteDates,
    covered_complete_dates: coveredCount,
    lights_on: {
      available: true,
      reason: null,
      covered_complete_dates: coveredLoCount,
      median_coverage_pct: medianLoCoveragePct,
      median_max_temp_c: loMedianMax,
      min_max_temp_c: loMinMax,
      max_max_temp_c: loMaxMax
    },
    lights_off: lightsOffSummary
  };
}

function summarizeCrossProbeSpread({ completeDates, expectedCompleteDates, totalProbesCount, validTempProbesCount }) {
  if (totalProbesCount < 2) {
    return {
      available: false,
      reason: 'insufficient_probes',
      expected_complete_dates: expectedCompleteDates,
      covered_complete_dates: 0,
      median_overlap_coverage_pct: null,
      median_max_spread_c: null,
      min_max_spread_c: null,
      max_max_spread_c: null
    };
  }
  if (validTempProbesCount < 2) {
    return {
      available: false,
      reason: 'insufficient_supported_probes',
      expected_complete_dates: expectedCompleteDates,
      covered_complete_dates: 0,
      median_overlap_coverage_pct: null,
      median_max_spread_c: null,
      min_max_spread_c: null,
      max_max_spread_c: null
    };
  }

  const compSpread = completeDates.map(d => d.cross_probe_spread).filter(Boolean);
  const coveredCompSpread = compSpread.filter(r => r.has_covered_data);
  const coveredCount = coveredCompSpread.length;
  const coverageList = coveredCompSpread.map(r => r.overlap_coverage_pct);
  const medianOverlapCoveragePct = coveredCount > 0 ? median(coverageList) : null;

  let medianSpread = null;
  let minSpread = null;
  let maxSpread = null;

  if (coveredCount > 0) {
    const spreadList = coveredCompSpread.map(r => r.max_spread_c);
    medianSpread = median(spreadList);
    minSpread = Math.min(...spreadList);
    maxSpread = Math.max(...spreadList);
  }

  return {
    available: true,
    reason: null,
    expected_complete_dates: expectedCompleteDates,
    covered_complete_dates: coveredCount,
    median_overlap_coverage_pct: medianOverlapCoveragePct,
    median_max_spread_c: medianSpread,
    min_max_spread_c: minSpread,
    max_max_spread_c: maxSpread
  };
}

function evaluateProbeIntervalsForDate({
  seriesEvidenceList,
  baskingLabels = new Set(),
  dateWindowStartMs,
  dateWindowEndMs,
  scheduledDayMs,
  scheduledNightMs
}) {
  const probeDateResults = {};
  const tempProbeIntervals = [];

  for (const s of seriesEvidenceList) {
    const seriesId = s.series_id;
    const rhResult = computeHumidityDateEvidence({
      rhMetric: s.metrics?.humidity_pct,
      dateWindowStartMs,
      dateWindowEndMs,
      scheduledDayMs
    });
    const tempResult = computeTemperatureDateEvidence({
      tempMetric: s.metrics?.temp_c,
      dateWindowStartMs,
      dateWindowEndMs,
      scheduledDayMs,
      scheduledNightMs
    });

    probeDateResults[seriesId] = {
      humidity: rhResult,
      temperature: tempResult
    };

    if (!baskingLabels.has(s.recorded_label) && s.metrics?.temp_c?.duration?.available && Array.isArray(s.metrics.temp_c._subIntervals)) {
      const candidateSubs = findSubIntervalsInRange(s.metrics.temp_c._subIntervals, dateWindowStartMs, dateWindowEndMs);
      for (const sub of candidateSubs) {
        if (sub.isDay && sub.startMs >= dateWindowStartMs && sub.endMs <= dateWindowEndMs && sub.startMs < sub.endMs) {
          tempProbeIntervals.push({
            seriesId: s.series_id,
            startMs: sub.startMs,
            endMs: sub.endMs,
            temp: sub.value
          });
        }
      }
    }
  }

  return { probeDateResults, tempProbeIntervals };
}

function computeDateConsistencyEntry({
  dateStr,
  tz,
  wStart,
  wEnd,
  dayIntervals,
  seriesEvidenceList,
  validTempProbesCount,
  baskingLabels = new Set()
}) {
  const dateBounds = resolveLocalDateBounds(dateStr, tz);
  const dateStartMs = dateBounds.startMs;
  const dateEndMs = dateBounds.endMs;

  const dateWindowStartMs = Math.max(dateStartMs, wStart);
  const dateWindowEndMs = Math.min(dateEndMs, wEnd);
  const isPartial = (dateWindowStartMs > dateStartMs) || (dateWindowEndMs < dateEndMs);

  const rawDayInDate = [];
  for (const d of dayIntervals) {
    const s = Math.max(d.start_ms, dateWindowStartMs);
    const e = Math.min(d.end_ms, dateWindowEndMs);
    if (s < e) {
      rawDayInDate.push({ startMs: s, endMs: e });
    }
  }
  const dayIntervalsForDate = mergeIntervals(rawDayInDate);
  const scheduledDayMs = dayIntervalsForDate.reduce((sum, item) => sum + (item.endMs - item.startMs), 0);

  const nightIntervalsForDate = computeComplementIntervals(dateWindowStartMs, dateWindowEndMs, dayIntervalsForDate);
  const scheduledNightMs = nightIntervalsForDate.reduce((sum, item) => sum + (item.endMs - item.startMs), 0);

  const { probeDateResults, tempProbeIntervals } = evaluateProbeIntervalsForDate({
    seriesEvidenceList,
    baskingLabels,
    dateWindowStartMs,
    dateWindowEndMs,
    scheduledDayMs,
    scheduledNightMs
  });

  let spreadDateResult;
  if (seriesEvidenceList.filter(s => !baskingLabels.has(s.recorded_label)).length < 2) {
    spreadDateResult = { available: false, reason: 'insufficient_probes' };
  } else {
    spreadDateResult = sweepCrossProbeSpreadForDate({
      dayIntervalsForDate,
      probeIntervals: tempProbeIntervals,
      dateWindowStartMs,
      dateWindowEndMs,
      scheduledDayMs,
      validTempProbesCount
    });
  }

  return {
    date: dateStr,
    is_partial: isPartial,
    scheduled_day_duration_ms: scheduledDayMs,
    scheduled_day_duration_hours: scheduledDayMs / 3600000,
    scheduled_night_duration_ms: scheduledNightMs,
    scheduled_night_duration_hours: scheduledNightMs / 3600000,
    probes: probeDateResults,
    cross_probe_spread: spreadDateResult
  };
}

function buildProbeConsistencySummaries({
  seriesEvidenceList,
  completeDates,
  expectedCompleteDates
}) {
  const probeSummaries = {};
  for (const s of seriesEvidenceList) {
    const seriesId = s.series_id;
    probeSummaries[seriesId] = {
      series_id: seriesId,
      name: s.name || s.recorded_label || seriesId,
      recorded_label: s.recorded_label || s.name || seriesId,
      humidity: summarizeHumidityConsistency({ completeDates, expectedCompleteDates, seriesId }),
      temperature: summarizeTemperatureConsistency({ completeDates, expectedCompleteDates, seriesId })
    };
  }
  return probeSummaries;
}

function prepareDailyConsistencyContext(options) {
  const {
    window,
    timezone,
    scheduleAvailable = false,
    scheduleReason = null,
    seriesEvidenceList = []
  } = options;
  if (window?.mode !== 'selected_period') {
    return { status: 'not_applicable', result: undefined };
  }
  if (!scheduleAvailable) {
    return { status: 'unavailable', result: { available: false, reason: scheduleReason || 'schedule_unavailable' } };
  }
  if (!Array.isArray(seriesEvidenceList) || seriesEvidenceList.length === 0) {
    return { status: 'unavailable', result: { available: false, reason: 'no_probes' } };
  }

  const tz = resolveInstallationTimezone(timezone || window?.timezone);
  const wStart = (window?.is_clamped && window?.effective_start_date)
    ? civilDateStartInstant(window.effective_start_date, tz)
    : window.start_ms;
  const wEnd = window.end_ms;
  const civilDates = listWindowCivilDates(wStart, wEnd, tz);

  if (!civilDates.length) {
    return { status: 'unavailable', result: { available: false, reason: 'no_dates' } };
  }

  const baskingLabels = new Set((Array.isArray(options.baskingProbes) ? options.baskingProbes : [])
    .filter(p => p && (!options.terrariumId || p.terrarium === options.terrariumId)).map(p => p.label));
  const ambientSeries = seriesEvidenceList.filter(s => !baskingLabels.has(s.recorded_label));
  const validTempProbes = ambientSeries.filter(s => s.metrics?.temp_c?.duration?.available === true);
  return {
    status: 'ready',
    tz,
    wStart,
    wEnd,
    civilDates,
    validTempProbes,
    baskingLabels,
    ambientSeries
  };
}

function assembleDailyConsistencyResult({
  dates,
  seriesEvidenceList,
  validTempProbesCount,
  ambientProbesCount = seriesEvidenceList.length
}) {
  const completeDates = dates.filter(d => !d.is_partial);
  const expectedCompleteDates = completeDates.length;

  const probeSummaries = buildProbeConsistencySummaries({
    seriesEvidenceList,
    completeDates,
    expectedCompleteDates
  });

  const crossProbeSpreadSummary = summarizeCrossProbeSpread({
    completeDates,
    expectedCompleteDates,
    totalProbesCount: ambientProbesCount,
    validTempProbesCount
  });

  return {
    available: true,
    reason: null,
    expected_dates: dates.length,
    expected_complete_dates: expectedCompleteDates,
    has_partial_final_date: dates.some(d => d.is_partial),
    probes: probeSummaries,
    cross_probe_spread: crossProbeSpreadSummary,
    dates
  };
}

function* computeDailyConsistencyEvidenceSteps(options = {}, batchSize = 5) {
  const prep = prepareDailyConsistencyContext(options);
  if (prep.status !== 'ready') return prep.result;

  const dates = [];
  for (let i = 0; i < prep.civilDates.length; i++) {
    dates.push(
      computeDateConsistencyEntry({
        dateStr: prep.civilDates[i],
        tz: prep.tz,
        wStart: prep.wStart,
        wEnd: prep.wEnd,
        dayIntervals: options.dayIntervals || [],
        seriesEvidenceList: options.seriesEvidenceList,
        baskingLabels: prep.baskingLabels,
        validTempProbesCount: prep.validTempProbes.length
      })
    );
    if ((i + 1) % batchSize === 0) yield;
  }
  return assembleDailyConsistencyResult({
    dates,
    seriesEvidenceList: options.seriesEvidenceList,
    ambientProbesCount: prep.ambientSeries.length,
    validTempProbesCount: prep.validTempProbes.length
  });
}

function computeDailyConsistencyEvidence(options) {
  const gen = computeDailyConsistencyEvidenceSteps(options);
  let res = gen.next();
  while (!res.done) res = gen.next();
  return res.value;
}

async function computeDailyConsistencyEvidenceAsync(options = {}) {
  const yieldFn = options?.yieldEventLoop || options?.yieldFn;
  const batchSize = Math.max(1, options?.batchSize || 1);
  const gen = computeDailyConsistencyEvidenceSteps(options, batchSize);
  let res = gen.next();
  while (!res.done) {
    if (typeof yieldFn === 'function') await yieldFn();
    res = gen.next();
  }
  return res.value;
}

module.exports = {
  computeComplementIntervals,
  sweepCrossProbeSpreadForDate,
  computeHumidityDateEvidence,
  computeTemperatureDateEvidence,
  summarizeHumidityConsistency,
  summarizeTemperatureConsistency,
  summarizeCrossProbeSpread,
  computeDailyConsistencyEvidence,
  computeDailyConsistencyEvidenceAsync
};
