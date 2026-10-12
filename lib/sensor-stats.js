'use strict';

// Pure (no I/O) aggregation of Raspberry Pi sensor history into a compact, prompt-ready summary.
// Input rows use the Pi /api/sensors/history shape:
//   { timestamp: ISO, heater_active: bool, probes: { <label>: { temp_c, humidity_pct } } }
//
// The goal is INPUT HYGIENE + DOWNSAMPLING so we never feed ~280k raw rows/yr to an LLM:
//  * drop heater-cycle rows and NULL / out-of-physical-range fault values,
//  * flag stuck probes (identical value for many consecutive cycles),
//  * treat probe dropouts/gaps as missing data (never read as a temp/humidity crash),
//  * use robust stats (median + IQR) alongside the mean so a single spike can't look like drift,
//  * bucket by month for seasonality and split day vs night.

// SHT31 physical operating range; readings outside are treated as sensor faults.
const TEMP_MIN_C = -40;
const TEMP_MAX_C = 85;
const HUM_MIN_PCT = 0;
const HUM_MAX_PCT = 100;

// Consecutive temperature readings whose step stays within this noise floor (°C) count toward a
// "stuck/suspect" run — this catches a physically frozen probe that still emits tiny jitter
// (e.g. 24.12 → 24.13 → 24.12), not just bit-identical digital freezes.
const STUCK_NOISE_FLOOR_C = 0.05;
// A run of this many near-flat readings (≈4 h at the 15-min cadence) flags the probe as suspect.
const STUCK_RUN_THRESHOLD = 16;
// Drift is only reported when each endpoint month has at least this many days of data.
const DRIFT_MIN_DAYS = 5;
// Default daytime window (local hours) for the day/night split when no lighting schedule is known.
const DAY_START_HOUR = 7;
const DAY_END_HOUR = 19;

function isFiniteNum(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function inRange(v, lo, hi) {
  return isFiniteNum(v) && v >= lo && v <= hi;
}

function mean(arr) {
  const v = arr.filter(isFiniteNum);
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
}

function quantile(arr, q) {
  const v = arr.filter(isFiniteNum).slice().sort((a, b) => a - b);
  if (!v.length) return null;
  const pos = (v.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  return v[base + 1] !== undefined ? v[base] + rest * (v[base + 1] - v[base]) : v[base];
}

function median(arr) {
  return quantile(arr, 0.5);
}

function minOf(arr) {
  const v = arr.filter(isFiniteNum);
  return v.length ? Math.min(...v) : null;
}

function maxOf(arr) {
  const v = arr.filter(isFiniteNum);
  return v.length ? Math.max(...v) : null;
}

function round(v, n = 2) {
  if (v === null || v === undefined || !Number.isFinite(v)) return null;
  const f = 10 ** n;
  return Math.round(v * f) / f;
}

function isDayHour(hour, dayStart = DAY_START_HOUR, dayEnd = DAY_END_HOUR) {
  return hour !== null && hour >= dayStart && hour < dayEnd;
}

// Longest run of near-flat consecutive finite values (used to flag a frozen/stuck probe). A step
// at or below the noise floor counts as "no real change", so analog jitter still trips it.
function longestStuckRun(values, eps = STUCK_NOISE_FLOOR_C) {
  let best = 0;
  let cur = 0;
  let prev;
  for (const v of values) {
    if (!isFiniteNum(v)) {
      cur = 0;
      prev = undefined;
      continue;
    }
    if (prev !== undefined && Math.abs(v - prev) <= eps) {
      cur += 1;
    } else {
      cur = 1;
    }
    prev = v;
    if (cur > best) best = cur;
  }
  return best;
}

// Near-flat telemetry is a diagnostic caution, not proof of a failed probe. A gap longer than two
// expected capture intervals breaks continuity so sparse matching readings are never described as
// one prolonged event.
function nearFlatTelemetry(samples, eps = STUCK_NOISE_FLOOR_C, maxGapMs = 30 * 60 * 1000) {
  let best = { samples: 0, elapsed_ms: 0 };
  let run = [];
  for (const sample of samples) {
    const timestamp = Date.parse(sample?.ts);
    const previous = run.at(-1);
    const previousTimestamp = previous ? Date.parse(previous.ts) : NaN;
    if (!isFiniteNum(sample?.temp_c) || Number.isNaN(timestamp) || (previous &&
      (Number.isNaN(previousTimestamp) || timestamp - previousTimestamp > maxGapMs || timestamp < previousTimestamp || Math.abs(sample.temp_c - previous.temp_c) > eps))) {
      run = isFiniteNum(sample?.temp_c) && !Number.isNaN(timestamp) ? [sample] : [];
    } else {
      run.push(sample);
    }
    if (run.length) {
      const elapsed = Math.max(0, timestamp - Date.parse(run[0].ts));
      if (run.length > best.samples || (run.length === best.samples && elapsed > best.elapsed_ms)) best = { samples: run.length, elapsed_ms: elapsed };
    }
  }
  return best;
}

// Flatten raw history into per-probe time series, applying hygiene. Returns { series, quality, descriptorMap }.
function toProbeSeries(history, options = {}) {
  const series = {}; // label/series_id -> [{ ts, date, hour, temp_c, humidity_pct, descriptor }]
  const quality = { totalRows: 0, heaterRows: 0, faultValues: 0, usableRows: 0 };
  const rawRows = Array.isArray(history) ? history : (history?.rows || []);
  const probeSeriesList = history?.probe_series || options?.probe_series;
  const descriptorMap = new Map();
  if (Array.isArray(probeSeriesList)) {
    for (const desc of probeSeriesList) {
      if (desc && desc.series_id) {
        descriptorMap.set(desc.series_id, desc);
        if (desc.recorded_label) descriptorMap.set(desc.recorded_label, desc);
        if (desc.name) descriptorMap.set(desc.name, desc);
      }
    }
  }

  for (const row of rawRows) {
    const timestamp = row?.timestamp || row?.ts || row?.observed_at_utc;
    if (!row || typeof timestamp !== 'string') continue;
    quality.totalRows += 1;
    if (row.heater_active) {
      quality.heaterRows += 1;
      continue; // exclude heater-cycle samples from all stats
    }
    const readings = row.readings && typeof row.readings === 'object'
      ? row.readings
      : (row.probes && typeof row.probes === 'object' ? row.probes : {});
    const d = new Date(timestamp);
    const hour = Number.isNaN(d.getTime()) ? null : d.getHours();
    const date = timestamp.slice(0, 10);
    let usedRow = false;

    for (const [key, reading] of Object.entries(readings)) {
      if (!key || !reading || typeof reading !== 'object') continue;
      const tempRaw = reading.temp_c;
      const humRaw = reading.humidity_pct;
      const temp = inRange(tempRaw, TEMP_MIN_C, TEMP_MAX_C) ? tempRaw : null;
      const hum = inRange(humRaw, HUM_MIN_PCT, HUM_MAX_PCT) ? humRaw : null;
      if (tempRaw !== null && tempRaw !== undefined && temp === null) quality.faultValues += 1;
      if (humRaw !== null && humRaw !== undefined && hum === null) quality.faultValues += 1;
      if (temp === null && hum === null) continue;
      if (!series[key]) series[key] = [];
      const descriptor = descriptorMap.get(key) || null;
      series[key].push({ ts: timestamp, date, hour, temp_c: temp, humidity_pct: hum, descriptor });
      usedRow = true;
    }
    if (usedRow) quality.usableRows += 1;
  }
  Object.values(series).forEach(samples => samples.sort((a, b) => String(a.ts).localeCompare(String(b.ts))));
  return { series, quality, descriptorMap };
}

function metricBlock(values) {
  const n = values.filter(isFiniteNum).length;
  return {
    mean: round(mean(values)),
    median: round(median(values)),
    min: round(minOf(values)),
    max: round(maxOf(values)),
    // IQR is undefined for n < 2 — return null so a consumer can tell "no spread" from "no data".
    iqr: n >= 2 ? round(quantile(values, 0.75) - quantile(values, 0.25)) : null,
    n
  };
}

// Per-day diurnal temperature delta (day-mean − night-mean computed WITHIN each day, then averaged)
// so seasonal/missing-data imbalance can't masquerade as a diurnal swing.
function dailyDiurnalDelta(samples, dayStart, dayEnd) {
  const byDate = {};
  for (const s of samples) {
    if (s.hour === null || !isFiniteNum(s.temp_c)) continue;
    if (!byDate[s.date]) byDate[s.date] = { day: [], night: [] };
    (isDayHour(s.hour, dayStart, dayEnd) ? byDate[s.date].day : byDate[s.date].night).push(s.temp_c);
  }
  const deltas = [];
  for (const d of Object.values(byDate)) {
    if (d.day.length && d.night.length) deltas.push(mean(d.day) - mean(d.night));
  }
  return deltas.length ? round(mean(deltas)) : null;
}

// Per-month bucket of a probe's samples (drives seasonality + drift).
function monthlyBuckets(samples) {
  const byMonth = {};
  for (const s of samples) {
    const key = s.date ? s.date.slice(0, 7) : 'unknown';
    if (!byMonth[key]) byMonth[key] = { temps: [], hums: [], days: new Set() };
    if (isFiniteNum(s.temp_c)) byMonth[key].temps.push(s.temp_c);
    if (isFiniteNum(s.humidity_pct)) byMonth[key].hums.push(s.humidity_pct);
    if (s.date) byMonth[key].days.add(s.date);
  }
  return Object.keys(byMonth).sort().map(month => ({
    month,
    days: byMonth[month].days.size,
    temp_c: metricBlock(byMonth[month].temps),
    humidity_pct: metricBlock(byMonth[month].hums)
  }));
}

// First-vs-last month drift + simple direction, on the robust (median) center. Endpoint months must
// each have at least DRIFT_MIN_DAYS of data so a sparsely-sampled boundary month can't fake a trend.
function driftFromMonthly(monthly, field) {
  const pts = monthly
    .filter(m => (m.days || 0) >= DRIFT_MIN_DAYS)
    .map(m => ({ month: m.month, v: m[field].median, days: m.days }))
    .filter(p => p.v !== null);
  if (pts.length < 2) return { available: false, reason: 'insufficient_covered_months' };
  const first = pts[0];
  const last = pts[pts.length - 1];
  const delta = round(last.v - first.v);
  return {
    available: true,
    first_month: first.month,
    last_month: last.month,
    first_median: first.v,
    last_median: last.v,
    min_endpoint_days: Math.min(first.days, last.days),
    delta,
    direction: delta > 0 ? 'rising' : (delta < 0 ? 'falling' : 'flat')
  };
}

function summarizeProbe(label, samples, dayWindow = {}) {
  const dayStart = Number.isFinite(dayWindow.start) ? dayWindow.start : DAY_START_HOUR;
  const dayEnd = Number.isFinite(dayWindow.end) ? dayWindow.end : DAY_END_HOUR;
  const temps = samples.map(s => s.temp_c);
  const hums = samples.map(s => s.humidity_pct);
  const dayTemps = samples.filter(s => isDayHour(s.hour, dayStart, dayEnd)).map(s => s.temp_c);
  const nightTemps = samples.filter(s => s.hour !== null && !isDayHour(s.hour, dayStart, dayEnd)).map(s => s.temp_c);
  const dayHums = samples.filter(s => isDayHour(s.hour, dayStart, dayEnd)).map(s => s.humidity_pct);
  const nightHums = samples.filter(s => s.hour !== null && !isDayHour(s.hour, dayStart, dayEnd)).map(s => s.humidity_pct);
  const days = new Set(samples.map(s => s.date).filter(Boolean));
  const nearFlat = nearFlatTelemetry(samples);
  const monthly = monthlyBuckets(samples);
  const descriptor = samples.find(s => s.descriptor)?.descriptor || null;

  const result = {
    label: descriptor?.name || descriptor?.recorded_label || label,
    samples: samples.length,
    days_covered: days.size,
    suspect_stuck: nearFlat.samples >= STUCK_RUN_THRESHOLD,
    longest_flat_run: nearFlat.samples,
    near_flat_samples: nearFlat.samples,
    near_flat_duration: {
      value: round(nearFlat.elapsed_ms / 3600000, 2),
      unit: 'hours'
    },
    temp_c: metricBlock(temps),
    humidity_pct: metricBlock(hums),
    day_night: {
      day_temp_mean: round(mean(dayTemps)),
      night_temp_mean: round(mean(nightTemps)),
      // Per-day-averaged delta (controls for seasonal/missing-data confounding).
      day_night_temp_delta: dailyDiurnalDelta(samples, dayStart, dayEnd),
      day_humidity_mean: round(mean(dayHums)),
      night_humidity_mean: round(mean(nightHums))
    },
    monthly,
    drift: {
      temp_c: driftFromMonthly(monthly, 'temp_c'),
      humidity_pct: driftFromMonthly(monthly, 'humidity_pct')
    }
  };
  if (descriptor) {
    result.series_id = descriptor.series_id;
    result.name = descriptor.name;
    result.purpose = descriptor.purpose;
    result.recorded_label = descriptor.recorded_label;
    result.metadata_status = descriptor.metadata_status;
  }
  return result;
}

// CO-TEMPORAL vertical gradient: at each timestamp where ≥2 probes report, take max−min across the
// probes present AT THAT INSTANT, then average per month. This compares probes measured at the same
// moment (not independent per-probe monthly means that may cover different times / coverage).
function gradientTrend(series) {
  const byTs = {}; // ts -> { date, temps:[], hums:[] }
  for (const samples of Object.values(series)) {
    for (const s of samples) {
      if (!byTs[s.ts]) byTs[s.ts] = { date: s.date, temps: [], hums: [] };
      if (isFiniteNum(s.temp_c)) byTs[s.ts].temps.push(s.temp_c);
      if (isFiniteNum(s.humidity_pct)) byTs[s.ts].hums.push(s.humidity_pct);
    }
  }
  const byMonth = {};
  for (const t of Object.values(byTs)) {
    const month = t.date ? t.date.slice(0, 7) : 'unknown';
    if (!byMonth[month]) byMonth[month] = { tg: [], hs: [] };
    if (t.temps.length >= 2) byMonth[month].tg.push(Math.max(...t.temps) - Math.min(...t.temps));
    if (t.hums.length >= 2) byMonth[month].hs.push(Math.max(...t.hums) - Math.min(...t.hums));
  }
  return Object.keys(byMonth).sort().map(month => ({
    month,
    temp_gradient_c: byMonth[month].tg.length ? round(mean(byMonth[month].tg)) : null,
    humidity_spread_pct: byMonth[month].hs.length ? round(mean(byMonth[month].hs)) : null,
    cotemporal_samples: Math.max(byMonth[month].tg.length, byMonth[month].hs.length)
  }));
}

// Day-level mean across a terrarium's probes: date -> { temp_mean, humidity_mean }.
function dailyMeansOfSeries(series) {
  const byDate = {};
  for (const samples of Object.values(series)) {
    for (const s of samples) {
      if (!byDate[s.date]) byDate[s.date] = { temps: [], hums: [] };
      if (isFiniteNum(s.temp_c)) byDate[s.date].temps.push(s.temp_c);
      if (isFiniteNum(s.humidity_pct)) byDate[s.date].hums.push(s.humidity_pct);
    }
  }
  const out = {};
  for (const [date, v] of Object.entries(byDate)) {
    out[date] = { temp_mean: mean(v.temps), humidity_mean: mean(v.hums) };
  }
  return out;
}

// TIME-PAIRED delta vs the room reference: pair the terrarium and ambient means on the SAME DAY,
// difference them, then average per month — so unequal within-month coverage can't bias the delta.
function deltaVsAmbient(terrariumSeries, ambientSeries) {
  const terrDay = dailyMeansOfSeries(terrariumSeries);
  const ambDay = dailyMeansOfSeries(ambientSeries);
  const byMonth = {};
  for (const date of Object.keys(terrDay)) {
    if (!ambDay[date]) continue; // only days present in BOTH
    const month = date.slice(0, 7);
    if (!byMonth[month]) byMonth[month] = { td: [], hd: [], days: 0 };
    if (terrDay[date].temp_mean !== null && ambDay[date].temp_mean !== null) {
      byMonth[month].td.push(terrDay[date].temp_mean - ambDay[date].temp_mean);
    }
    if (terrDay[date].humidity_mean !== null && ambDay[date].humidity_mean !== null) {
      byMonth[month].hd.push(terrDay[date].humidity_mean - ambDay[date].humidity_mean);
    }
    byMonth[month].days += 1;
  }
  return Object.keys(byMonth).sort().map(month => ({
    month,
    paired_days: byMonth[month].days,
    temp_delta_c: byMonth[month].td.length ? round(mean(byMonth[month].td)) : null,
    humidity_delta_pct: byMonth[month].hd.length ? round(mean(byMonth[month].hd)) : null
  }));
}

function distinctDays(history) {
  const days = new Set();
  const rawRows = Array.isArray(history) ? history : (history?.rows || []);
  for (const row of rawRows) {
    const timestamp = row?.timestamp || row?.ts || row?.observed_at_utc;
    if (row && typeof timestamp === 'string') days.add(timestamp.slice(0, 10));
  }
  return days.size;
}

/**
 * Aggregate one terrarium's sensor history (plus the ambient zone's) into a compact summary.
 * @param {Array|Object} terrariumHistory raw Pi history rows or V2 history object for the terrarium
 * @param {Array|Object} ambientHistory   raw Pi history rows or V2 history object for the room-reference zone (may be [])
 * @param {Object} opts { windowDays, dayWindow?: { start, end, basis }, format?: 'v2' }
 */
function aggregateSensorStats(terrariumHistory, ambientHistory = [], opts = {}) {
  const dayWindow = opts.dayWindow || {};
  const dayStart = Number.isFinite(dayWindow.start) ? dayWindow.start : DAY_START_HOUR;
  const dayEnd = Number.isFinite(dayWindow.end) ? dayWindow.end : DAY_END_HOUR;
  const dielBasis = dayWindow.basis === 'schedule' ? 'schedule' : 'clock';

  const { series, quality } = toProbeSeries(terrariumHistory);
  const probeSummaries = Object.keys(series).sort().map(label => summarizeProbe(label, series[label], { start: dayStart, end: dayEnd }));

  const ambient = toProbeSeries(ambientHistory);
  const ambientSummaries = Object.keys(ambient.series).sort()
    .map(label => summarizeProbe(label, ambient.series[label], { start: dayStart, end: dayEnd }));

  // Coverage is measured in POST-HYGIENE usable days (days with at least one valid probe reading),
  // not raw history days — so heater-only / fault-only / dropout days never make a window look
  // sufficiently covered. raw_days is kept for transparency.
  const usableDays = new Set();
  for (const samples of Object.values(series)) {
    for (const s of samples) usableDays.add(s.date); // series samples always carry a date string
  }
  const daysCovered = usableDays.size;
  const rawDays = distinctDays(terrariumHistory);
  const windowDays = opts.windowDays || null;

  // Compute temporal gaps
  const rawRows = Array.isArray(terrariumHistory) ? terrariumHistory : (terrariumHistory?.rows || []);
  const timestamps = rawRows
    .map(row => {
      const ts = row?.timestamp || row?.ts || row?.observed_at_utc;
      return ts ? new Date(ts).getTime() : null;
    })
    .filter(t => t !== null && !Number.isNaN(t))
    .sort((a, b) => a - b);
  let totalGapDurationMs = 0;
  let maxGapDurationMs = 0;
  let gapCount = 0;
  const GAP_THRESHOLD_MS = 60 * 60 * 1000; // 1 hour
  for (let i = 1; i < timestamps.length; i++) {
    const diff = timestamps[i] - timestamps[i - 1];
    if (diff > GAP_THRESHOLD_MS) {
      gapCount++;
      totalGapDurationMs += diff;
      if (diff > maxGapDurationMs) maxGapDurationMs = diff;
    }
  }

  return {
    coverage: {
      days_covered: daysCovered,
      raw_days: rawDays,
      window_days: windowDays,
      coverage_pct: windowDays ? round((daysCovered / windowDays) * 100, 1) : null,
      probes: probeSummaries.length,
      total_rows: quality.totalRows,
      usable_rows: quality.usableRows,
      heater_rows_excluded: quality.heaterRows,
      fault_values_dropped: quality.faultValues,
      diel_window: { start_hour: dayStart, end_hour: dayEnd, basis: dielBasis },
      temporal_gaps: {
        count: gapCount,
        max_gap_hours: round(maxGapDurationMs / (1000 * 60 * 60), 2),
        total_gap_hours: round(totalGapDurationMs / (1000 * 60 * 60), 2)
      }
    },
    probes: probeSummaries,
    gradient_trend: gradientTrend(series),
    ambient: {
      available: ambientSummaries.length > 0,
      probes: ambientSummaries.map(p => ({ label: p.label, temp_c: p.temp_c, humidity_pct: p.humidity_pct })),
      delta_vs_ambient: deltaVsAmbient(series, ambient.series)
    }
  };
}

module.exports = {
  aggregateSensorStats,
  // exported for unit tests:
  toProbeSeries,
  summarizeProbe,
  longestStuckRun,
  metricBlock,
  driftFromMonthly,
  monthlyBuckets,
  gradientTrend,
  deltaVsAmbient,
  dailyMeansOfSeries,
  distinctDays,
  dailyDiurnalDelta,
  quantile,
  mean,
  round,
  isDayHour,
  TEMP_MIN_C,
  TEMP_MAX_C,
  STUCK_RUN_THRESHOLD
};
