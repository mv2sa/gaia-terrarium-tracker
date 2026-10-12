'use strict';

const {
  TEMPERATURE_BAND_KEYS,
  TEMPERATURE_BAND_LABELS,
  computePointStats,
  round,
  isLightsOnAt,
  getTemperatureBandKey,
  computePhaseTemperatureBands
} = require('./sensor-report-daily-evidence');
const { partsAt } = require('./trend-window');

function computeDayNightEvidence({
  subIntervals,
  windowSamples,
  dayIntervals,
  pointPhaseIntervals = dayIntervals,
  totalDayMs,
  totalNightMs,
  scheduleAvailable,
  scheduleReason,
  durationAvailable
}) {
  if (!scheduleAvailable) {
    return { available: false, reason: scheduleReason || 'schedule_unavailable' };
  }
  if (!durationAvailable) {
    return { available: false, reason: 'duration_unavailable' };
  }
  const daySub = subIntervals.filter(item => item.isDay);
  const nightSub = subIntervals.filter(item => !item.isDay);
  const daySamples = windowSamples.filter(s => isLightsOnAt(s.tsMs, pointPhaseIntervals)).map(s => s.value);
  const nightSamples = windowSamples.filter(s => !isLightsOnAt(s.tsMs, pointPhaseIntervals)).map(s => s.value);
  const dayKnownMs = daySub.reduce((sum, item) => sum + item.durationMs, 0);
  const nightKnownMs = nightSub.reduce((sum, item) => sum + item.durationMs, 0);
  const dayStats = computePointStats(daySamples);
  const nightStats = computePointStats(nightSamples);
  return {
    available: true,
    reason: null,
    day: {
      ...dayStats,
      known_duration_ms: dayKnownMs,
      known_duration_hours: round(dayKnownMs / 3600000, 2),
      coverage_pct: totalDayMs > 0 && dayKnownMs > 0 ? round((dayKnownMs / totalDayMs) * 100, 2) : null
    },
    night: {
      ...nightStats,
      known_duration_ms: nightKnownMs,
      known_duration_hours: round(nightKnownMs / 3600000, 2),
      coverage_pct: totalNightMs > 0 && nightKnownMs > 0 ? round((nightKnownMs / totalNightMs) * 100, 2) : null
    },
    diurnal_delta: {
      day_mean_minus_night_mean: (dayStats.mean !== null && nightStats.mean !== null) ? round(dayStats.mean - nightStats.mean, 2) : null,
      day_median_minus_night_median: (dayStats.median !== null && nightStats.median !== null) ? round(dayStats.median - nightStats.median, 2) : null
    }
  };
}

function computeTemperatureBands({
  subIntervals = [],
  knownDurationMs = 0,
  durationAvailable = false,
  durationReason = null,
  scheduleAvailable = false,
  scheduleReason = null,
  totalDayMs = 0,
  totalNightMs = 0
} = {}) {
  const phaseBands = computePhaseTemperatureBands({
    subIntervals,
    scheduleAvailable,
    scheduleReason,
    durationAvailable,
    durationReason,
    totalDayMs,
    totalNightMs
  });
  if (!durationAvailable) {
    return {
      available: false,
      reason: durationReason || 'duration_unavailable',
      lights_on: phaseBands.lights_on,
      lights_off: phaseBands.lights_off,
      day: phaseBands.day,
      night: phaseBands.night
    };
  }
  if (knownDurationMs === 0) {
    return {
      available: false,
      reason: 'no_covered_duration',
      bands: null,
      total_covered_hours: 0,
      lights_on: phaseBands.lights_on,
      lights_off: phaseBands.lights_off,
      day: phaseBands.day,
      night: phaseBands.night
    };
  }
  const bandTotals = {
    lt_20: 0,
    from_20_to_22: 0,
    from_22_to_24: 0,
    from_24_to_27: 0,
    from_27_to_29: 0,
    gt_29: 0
  };
  for (const item of subIntervals) {
    const key = getTemperatureBandKey(item.value);
    bandTotals[key] += item.durationMs;
  }
  const bands = {};
  for (const key of TEMPERATURE_BAND_KEYS) {
    const ms = bandTotals[key];
    bands[key] = {
      label: TEMPERATURE_BAND_LABELS[key],
      duration_ms: ms,
      duration_hours: round(ms / 3600000, 2),
      pct: round((ms / knownDurationMs) * 100, 1)
    };
  }
  return {
    available: true,
    bands,
    total_covered_hours: round(knownDurationMs / 3600000, 2),
    lights_on: phaseBands.lights_on,
    lights_off: phaseBands.lights_off,
    day: phaseBands.day,
    night: phaseBands.night
  };
}

function computeLightsOnRh({ subIntervals, scheduleAvailable, scheduleReason, durationAvailable, durationReason }) {
  if (!scheduleAvailable) {
    return { available: false, reason: scheduleReason || 'schedule_unavailable' };
  }
  if (!durationAvailable) {
    return { available: false, reason: durationReason || 'duration_unavailable' };
  }
  let dayRhMs = 0;
  let lt80Ms = 0;
  let lt70Ms = 0;
  for (const item of subIntervals) {
    if (!item.isDay) continue;
    dayRhMs += item.durationMs;
    if (item.value < 80.0) lt80Ms += item.durationMs;
    if (item.value < 70.0) lt70Ms += item.durationMs;
  }
  if (dayRhMs === 0) {
    return {
      available: false,
      reason: 'no_covered_duration',
      lt_80: { label: '<80%', duration_ms: 0, duration_hours: 0, pct: null },
      lt_70: { label: '<70%', duration_ms: 0, duration_hours: 0, pct: null },
      day_covered_hours: 0
    };
  }
  return {
    available: true,
    reason: null,
    lt_80: {
      label: '<80%',
      duration_ms: lt80Ms,
      duration_hours: round(lt80Ms / 3600000, 2),
      pct: round((lt80Ms / dayRhMs) * 100, 1)
    },
    lt_70: {
      label: '<70%',
      duration_ms: lt70Ms,
      duration_hours: round(lt70Ms / 3600000, 2),
      pct: round((lt70Ms / dayRhMs) * 100, 1)
    },
    day_covered_hours: round(dayRhMs / 3600000, 2)
  };
}

function computeHourlyProfile({ subIntervals, windowSamples, timezone, eligibleProfile, durationAvailable, durationReason }) {
  if (!eligibleProfile) {
    return { available: false, reason: 'window_under_7_days', bins: [] };
  }
  if (!durationAvailable) {
    return { available: false, reason: durationReason || 'duration_unavailable', bins: [] };
  }
  const bins = Array.from({ length: 24 }, (_, h) => ({
    hour: h,
    label: `${String(h).padStart(2, '0')}:00`,
    sample_count: 0,
    known_duration_ms: 0,
    known_duration_hours: 0,
    mean: null,
    median: null,
    min: null,
    max: null,
    iqr: null,
    _values: []
  }));
  for (const item of subIntervals) {
    bins[item.localHour].known_duration_ms += item.durationMs;
  }
  for (const sample of windowSamples) {
    const h = Number(partsAt(sample.tsMs, timezone).hour);
    bins[h]._values.push(sample.value);
  }
  for (const bin of bins) {
    const vals = bin._values;
    bin.sample_count = vals.length;
    bin.known_duration_hours = round(bin.known_duration_ms / 3600000, 2);
    const stats = computePointStats(vals);
    bin.mean = stats.mean;
    bin.median = stats.median;
    bin.min = stats.min;
    bin.max = stats.max;
    bin.iqr = stats.iqr;
    delete bin._values;
  }
  return { available: true, reason: null, bins };
}

module.exports = {
  computeDayNightEvidence,
  computeTemperatureBands,
  computeLightsOnRh,
  computeHourlyProfile
};
