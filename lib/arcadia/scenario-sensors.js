'use strict';

// Builds the Arcadia sensor-telemetry fixture section: one rolling year at
// `older_sensor_interval_minutes` resolution plus `high_resolution_days` at
// `high_resolution_sensor_interval_minutes` resolution (lib/arcadia-contract.json → history),
// across exactly two probes (contract minimum_sensor_probes) so `(terrarium, label)` identity
// (docs/backend-architecture.md sensor convention) has a real multi-probe series to exercise.
//
// Every real civil instant is generated even inside a labeled gap window, so a gap is always an
// explicit, documented data-quality event rather than indistinguishable accidental missing data.
// Nonexistent DST wall times cannot represent telemetry; they are omitted and recorded separately
// (docs/projects/project-arcadia.md → "Rolling data model": "intentional labeled gaps rather than
// accidental missing data").

const arcadiaContract = require('../arcadia-contract.json');
const { addDays } = require('./scenario-clock');
const { scopedRandom, randomFloat } = require('./scenario-random');
const { TERRARIUM_ID } = require('./scenario-ids');
const { ENVIRONMENT_TARGETS } = require('./content-baseline');
const { zonedWallTimeToInstant, getUtcOffsetMinutes, formatUtcOffset } = require('../trend-window');

const ARCADIA_TIMEZONE = 'America/Los_Angeles';

// Reuse a verified conversion only for its original row and civil timestamp.
// Cloned or edited scenarios retain the normal validation/conversion path.
const verifiedOffsetSuffixes = new WeakMap();
function verifiedSensorOffsetSuffix(row, timezone) {
  const entry = verifiedOffsetSuffixes.get(row);
  return entry && entry.timestamp === row.timestamp && entry.timezone === timezone ? entry.suffix : null;
}

const OLDER_INTERVAL_MINUTES = arcadiaContract.history.older_sensor_interval_minutes;
const RECENT_INTERVAL_MINUTES = arcadiaContract.history.high_resolution_sensor_interval_minutes;
const GAP_WINDOW_MINUTES = { startMinute: 2 * 60, endMinute: 4 * 60 };
const DEFAULT_GAP_OFFSET_DAYS = -20;
// Narrative-linked environmental events (matching content-narrative-beats.js canonical offsets):
// a brief, safe-range warm nudge on the "safe_environment_deviation" beat day, and a brief
// humidity dip on the "ventilation_response" beat day.
const THERMAL_NUDGE = { offsetDays: -6, startMinute: 15 * 60 + 40, endMinute: 16 * 60 + 40, tempDeltaC: 1.6 };
const VENTILATION_DIP = { offsetDays: -7, startMinute: 14 * 60, endMinute: 14 * 60 + 20, humidityDeltaPct: -6 };

function probeDefinitions() {
  const { temperature_day: tempDay, temperature_night: tempNight, humidity_day: humDay, humidity_night: humNight } = ENVIRONMENT_TARGETS;
  const midpoint = range => (range.min_c ?? range.min_pct) + ((range.max_c ?? range.max_pct) - (range.min_c ?? range.min_pct)) / 2;
  return [
    { label: 'Canopy Basking', dayTemp: midpoint(tempDay) + 0.8, nightTemp: midpoint(tempNight) + 0.4, dayHumidity: midpoint(humDay) - 3, nightHumidity: midpoint(humNight) - 2 },
    { label: 'Substrate Floor', dayTemp: midpoint(tempDay) - 0.6, nightTemp: midpoint(tempNight) - 0.3, dayHumidity: midpoint(humDay) + 3, nightHumidity: midpoint(humNight) + 2 }
  ];
}

// Smooth day/night interpolation peaking at `dayValue` around 14:00 and at `nightValue` around
// 02:00 (a plausible mid-afternoon warmth peak / small-hours trough for both temperature and,
// with day/night values swapped, humidity).
function diurnalValue(minuteOfDay, dayValue, nightValue) {
  const hour = minuteOfDay / 60;
  const phase = Math.cos(((hour - 14) / 24) * Math.PI * 2);
  const t = (phase + 1) / 2;
  return nightValue + (dayValue - nightValue) * t;
}

// A short, decaying humidity bump after each scheduled misting window (07:00 and 19:00), matching
// the `humidity-misting-cycle` species fact and the `misting_recovery` narrative beat.
function mistingBumpPct(minuteOfDay) {
  const mistMinutes = [7 * 60, 19 * 60];
  let bump = 0;
  for (const mistMinute of mistMinutes) {
    const delta = Math.abs(minuteOfDay - mistMinute);
    if (delta <= 90) bump = Math.max(bump, 8 * (1 - delta / 90));
  }
  return bump;
}

function eventDeltasFor(offsetDays, minuteOfDay) {
  let tempDeltaC = 0;
  let humidityDeltaPct = 0;
  if (offsetDays === THERMAL_NUDGE.offsetDays && minuteOfDay >= THERMAL_NUDGE.startMinute && minuteOfDay <= THERMAL_NUDGE.endMinute) {
    tempDeltaC += THERMAL_NUDGE.tempDeltaC;
  }
  if (offsetDays === VENTILATION_DIP.offsetDays && minuteOfDay >= VENTILATION_DIP.startMinute && minuteOfDay <= VENTILATION_DIP.endMinute) {
    humidityDeltaPct += VENTILATION_DIP.humidityDeltaPct;
  }
  return { tempDeltaC, humidityDeltaPct };
}

function isGapWindow(offsetDays, minuteOfDay, gapOffsetDays) {
  if (!gapOffsetDays.includes(offsetDays)) return false;
  return minuteOfDay >= GAP_WINDOW_MINUTES.startMinute && minuteOfDay < GAP_WINDOW_MINUTES.endMinute;
}

function buildProbeReading(random, probe, offsetDays, minuteOfDay) {
  const events = eventDeltasFor(offsetDays, minuteOfDay);
  const baseTemp = diurnalValue(minuteOfDay, probe.dayTemp, probe.nightTemp) + events.tempDeltaC;
  const baseHumidity = diurnalValue(minuteOfDay, probe.dayHumidity, probe.nightHumidity) + mistingBumpPct(minuteOfDay) + events.humidityDeltaPct;
  const tempNoise = randomFloat(random, -0.3, 0.3, 2);
  const humidityNoise = randomFloat(random, -1.5, 1.5, 1);
  return {
    temp_c: Math.round((baseTemp + tempNoise) * 10) / 10,
    humidity_pct: Math.max(0, Math.min(100, Math.round((baseHumidity + humidityNoise) * 10) / 10))
  };
}

function minutesForInterval(intervalMinutes) {
  const steps = [];
  for (let minute = 0; minute < 24 * 60; minute += intervalMinutes) steps.push(minute);
  return steps;
}

function formatLocalTimestamp(dateStr, minuteOfDay) {
  const hh = String(Math.floor(minuteOfDay / 60)).padStart(2, '0');
  const mm = String(minuteOfDay % 60).padStart(2, '0');
  return `${dateStr}T${hh}:${mm}:00`;
}

function buildDayRows(seed, anchorDate, offsetDays, intervalMinutes, gapOffsetDays) {
  const dateStr = addDays(anchorDate, offsetDays);
  const random = scopedRandom(seed, 'sensors', dateStr);
  const probes = probeDefinitions();
  const rows = [];
  const omissions = [];
  for (const minuteOfDay of minutesForInterval(intervalMinutes)) {
    const timestamp = formatLocalTimestamp(dateStr, minuteOfDay);
    const [date, time] = timestamp.split('T');
    const instant = zonedWallTimeToInstant(date, time, ARCADIA_TIMEZONE, { disambiguation: 'earlier' });
    if (!Number.isFinite(instant)) {
      omissions.push({ timestamp, reason: 'nonexistent_civil_time', timezone: ARCADIA_TIMEZONE });
      continue;
    }
    const gapped = isGapWindow(offsetDays, minuteOfDay, gapOffsetDays);
    const row = {
      timestamp,
      terrarium: TERRARIUM_ID,
      probes: {},
      demo: true
    };
    verifiedOffsetSuffixes.set(row, {
      timestamp, timezone: ARCADIA_TIMEZONE,
      suffix: formatUtcOffset(getUtcOffsetMinutes(instant, ARCADIA_TIMEZONE))
    });
    if (gapped) {
      row.gap = { reason: 'demo_labeled_gap', note: 'Intentional labeled telemetry gap for honest chart/data-quality treatment.' };
      rows.push(row);
      continue;
    }
    for (const probe of probes) row.probes[probe.label] = buildProbeReading(random, probe, offsetDays, minuteOfDay);
    rows.push(row);
  }
  return { rows, omissions };
}

function buildSensorHistory(anchorDate, seed, options) {
  const { rollingDays, highResolutionDays, extraSensorGapOffsetDays } = options;
  const gapOffsetDays = [DEFAULT_GAP_OFFSET_DAYS, ...extraSensorGapOffsetDays];
  const rows = [];
  const omissions = [];
  for (let offsetDays = -(rollingDays - 1); offsetDays <= 0; offsetDays++) {
    const isRecent = offsetDays >= -(highResolutionDays - 1);
    const intervalMinutes = isRecent ? RECENT_INTERVAL_MINUTES : OLDER_INTERVAL_MINUTES;
    const day = buildDayRows(seed, anchorDate, offsetDays, intervalMinutes, gapOffsetDays);
    rows.push(...day.rows);
    omissions.push(...day.omissions);
  }
  return {
    rows,
    omissions,
    probe_labels: probeDefinitions().map(probe => probe.label),
    gaps: gapOffsetDays.map(offsetDays => ({
      offset_days: offsetDays,
      date: addDays(anchorDate, offsetDays),
      reason: 'demo_labeled_gap'
    }))
  };
}

module.exports = { buildSensorHistory, verifiedSensorOffsetSuffix };
