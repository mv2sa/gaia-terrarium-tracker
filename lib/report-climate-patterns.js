'use strict';

const { civilDateStartInstant, civilDateEndInstant, listIntersectingCivilDates } = require('./trend-window');
const { buildEnvironmentAnalysisOccurrences, canonicalizeBaselineSchedules } = require('./environment-events');
const { expandMainLightsSchedule, median } = require('./sensor-report-daily-evidence');
const { evaluateLineageContinuity } = require('./report-changes-climate');
const { parseStrictIsoTimestamp } = require('./report-changes');
const { rapidChangeStatus } = require('./sensor-report-rapid-changes');
const { resolvePhotoperiodIntervals } = require('./hardware-cards');

const DAY = 86_400_000;
const MINUTE = 60_000;
const LOOKBACK = 28;
const MIN_COMPARISONS = 8;
const MIN_EXCESS = { temp_c: 1, humidity_pct: 5 };
const SCHEDULE_CONTEXT_MS = 40 * MINUTE;
const MATCH_TOLERANCE_MS = 5 * MINUTE;

function qualifiesAgainstBaseline(delta, usual, metric, days) {
  return Number.isSafeInteger(days) && days >= MIN_COMPARISONS && days <= LOOKBACK &&
    Number.isFinite(usual) && usual >= 0 && Math.abs(delta) + 1e-9 >= usual + MIN_EXCESS[metric];
}

function firstIndex(items, at, key) {
  let low = 0;
  let high = items.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (items[middle][key] < at) low = middle + 1;
    else high = middle;
  }
  return low;
}

function latestScheduleEdit(baseline, asOf) {
  const entries = baseline?.enclosure_change_log;
  let latest = -Infinity;
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (entry?.category !== 'schedule') continue;
    const time = parseStrictIsoTimestamp(entry.timestamp)?.ms;
    if (time <= asOf && time > latest) latest = time;
  }
  return latest;
}

function hasValidScheduleCollections(schedules) {
  const record = value => value != null && typeof value === 'object' && !Array.isArray(value);
  if (schedules == null) return true;
  if (!record(schedules)) return false;
  const { main_lights, mist_king, fogger, uvb_lights, ventilation } = schedules;
  if (![uvb_lights, ventilation].every(value => value == null || record(value))) return false;
  return [main_lights, mist_king, fogger, uvb_lights?.timer, ventilation?.timer]
    .every(value => value == null || (Array.isArray(value) && value.every(record)));
}

function climateSchedule(baseline, options, scheduleUnavailable) {
  if (scheduleUnavailable || !hasValidScheduleCollections(baseline?.schedules)) return null;
  try {
    return buildEnvironmentAnalysisOccurrences(baseline || {}, { ...options, strict_timing: true });
  } catch {
    // A retained malformed schedule must not invalidate the measured report.
    return null;
  }
}

function reportClimateDates(period, baseline, terrarium, scheduleUnavailable) {
  const { startMs, endMs, timezone } = period;
  if (endMs <= startMs) return [];
  const dates = listIntersectingCivilDates(startMs, endMs, timezone);
  const scheduleEdit = latestScheduleEdit(baseline, period.instantMs);
  const schedule = climateSchedule(baseline, {
    start_ms: startMs - SCHEDULE_CONTEXT_MS, end_ms: endMs, timezone, terrarium: terrarium.id
  }, scheduleUnavailable);
  return dates.map(date => {
    const start = civilDateStartInstant(date, timezone);
    const end = civilDateEndInstant(date, timezone);
    return { date, start, end, scheduleEdit, scheduleUncertain: !schedule || schedule.warnings.some(warning => !warning.date || warning.date === date),
      events: schedule?.occurrences.filter(event => event.start_ms < end && event.end_ms >= start - SCHEDULE_CONTEXT_MS) ?? [] };
  });
}

function scheduleContext(day, start, end) {
  return day.events.flatMap(event => {
    if (event.start_ms > end || event.end_ms < start - SCHEDULE_CONTEXT_MS) return [];
    const phase = event.end_ms < start ? 'after' : event.start_ms < start ? 'during' : 'starts';
    return [JSON.stringify([event.system, event.entry_id, event.action, phase])];
  }).sort().join('|');
}

function controlWindow(samples, runs, control, { start, end, elapsed, earliest, epoch, context }) {
  const first = firstIndex(samples, Math.max(control.start, earliest, start - MATCH_TOLERANCE_MS), 'tsMs');
  let best = null;
  let error = Infinity;
  for (let i = first; i < samples.length && samples[i].tsMs <= start + MATCH_TOLERANCE_MS; i++) {
    const run = runs[firstIndex(runs, i + 1, 'start') - 1];
    if (!run || run.epoch !== epoch) continue;
    const from = samples[i];
    const fromError = Math.abs(from.tsMs - start);
    if (fromError >= error) continue;
    const firstEnd = firstIndex(samples, Math.max(end, from.tsMs + elapsed) - MATCH_TOLERANCE_MS, 'tsMs');
    const lastEnd = Math.min(end, from.tsMs + elapsed) + MATCH_TOLERANCE_MS;
    for (let j = Math.max(firstEnd, i + 2); j < run.end && samples[j].tsMs <= lastEnd; j++) {
      const to = samples[j];
      if (to.tsMs >= control.end) break;
      const pairError = fromError + Math.abs(to.tsMs - end);
      if (pairError >= error || scheduleContext(control, from.tsMs, to.tsMs) !== context) continue;
      best = { from, to };
      error = pairError;
    }
  }
  return best;
}

function rapidBaseline(change, dates, samples, runs) {
  const dayIndex = firstIndex(dates, change.start_ms + 1, 'start') - 1;
  const day = dates[dayIndex];
  if (!day || day.scheduleUncertain || day.end - day.start !== DAY || change.end_ms >= day.end) return [];
  const earliest = day.scheduleEdit + SCHEDULE_CONTEXT_MS;
  if (change.start_ms < earliest) return [];
  const origin = firstIndex(samples, change.start_ms, 'tsMs');
  const runIndex = firstIndex(runs, origin + 1, 'start') - 1;
  const epoch = runs[runIndex]?.epoch;
  const context = scheduleContext(day, change.start_ms, change.end_ms);
  const values = [];
  for (let i = dayIndex - 1; i >= Math.max(0, dayIndex - LOOKBACK); i--) {
    const control = dates[i];
    if (control.scheduleUncertain || control.end - control.start !== DAY) continue;
    const shift = control.start - day.start;
    const pair = controlWindow(samples, runs, control, {
      start: change.start_ms + shift, end: change.end_ms + shift, elapsed: change.elapsed_ms, earliest, epoch, context
    });
    if (pair) values.push(Math.sign(change.delta) * (pair.to.value - pair.from.value));
  }
  return values;
}

async function classifyRapidChanges(result, series, runs, metric, dates, yieldEventLoop) {
  const changes = [];
  let comparable = 0;
  for (const [index, change] of result.changes.entries()) {
    if (index % 100 === 0) await yieldEventLoop?.();
    const baseline = rapidBaseline(change, dates, series.samples, runs);
    if (baseline.length < MIN_COMPARISONS) continue;
    comparable++;
    baseline.sort((a, b) => a - b);
    const usual = Math.max(0, baseline[Math.ceil(baseline.length * 0.9) - 1]);
    if (qualifiesAgainstBaseline(change.delta, usual, metric, baseline.length)) {
      changes.push({ ...change, baseline_days: baseline.length, baseline_upper: usual });
    }
  }
  const candidateCount = result.changes.length;
  return { ...result, status: rapidChangeStatus(result.evaluated_ms, changes.length, candidateCount > 0 && comparable === 0),
    changes, candidate_count: candidateCount, compared_count: comparable };
}

function targetFor(targets, phase, metric) {
  if (phase === 'all') return null;
  const temperature = metric === 'temp_c';
  const configured = targets?.[(temperature ? 'temperature_' : 'humidity_') + phase];
  const band = !temperature && (!configured || typeof configured !== 'object') ? targets?.humidity : configured;
  const minimum = temperature ? band?.min_c : band?.min_pct === undefined ? band?.min : band.min_pct;
  const maximum = temperature ? band?.max_c : band?.max_pct === undefined ? band?.max : band.max_pct;
  const min = Number.isFinite(minimum) ? minimum : null;
  const max = Number.isFinite(maximum) ? maximum : null;
  return min === null && max === null || min !== null && max !== null && min > max ? null : { min, max };
}

function reportDriftSchedule(schedule, baseline, period, { hardwareCardsEnabled = false } = {}) {
  if (hardwareCardsEnabled && Array.isArray(baseline?.hardware)) {
    const hwIntervals = resolvePhotoperiodIntervals(baseline);
    if (!hwIntervals || !hwIntervals.length) return { available: false, reason: 'missing_schedule', intervals: [] };
    try {
      const { startMs, endMs, timezone } = period;
      return expandMainLightsSchedule({ startMs, endMs, timezone, schedule: { hardware: baseline.hardware } });
    } catch {
      return schedule;
    }
  }
  if (schedule.available) return schedule;
  const main_lights = baseline?.schedules?.main_lights;
  if (!Array.isArray(main_lights) || !main_lights.length) return schedule;
  try {
    // An older timer can express both endpoints in a single time field.
    const normalized = canonicalizeBaselineSchedules({ schedules: { main_lights } }, { strictTiming: true });
    const { startMs, endMs, timezone } = period;
    return expandMainLightsSchedule({ startMs, endMs, timezone, schedule: normalized.schedules.main_lights });
  } catch {
    return schedule;
  }
}

function phaseDuration(start, end, phase, intervals) {
  if (phase === 'all') return end - start;
  let daylight = 0;
  for (let i = firstIndex(intervals, start, 'end_ms'); i < intervals.length && intervals[i].start_ms < end; i++) {
    const { start_ms, end_ms } = intervals[i];
    daylight += Math.max(0, Math.min(end_ms, end) - Math.max(start_ms, start));
  }
  return phase === 'day' ? daylight : end - start - daylight;
}

function dayValue(day, phase, series, intervals) {
  const span = phaseDuration(day.start, day.end, phase, intervals);
  const points = series.subIntervals;
  let duration = 0;
  let sum = 0;
  for (let i = firstIndex(points, day.start + 1, 'endMs'); i < points.length && points[i].startMs < day.end; i++) {
    const point = points[i];
    const start = Math.max(point.startMs, day.start, series.samples[0]?.tsMs ?? Infinity);
    const end = Math.min(point.endMs, day.end, series.samples.at(-1)?.tsMs ?? -Infinity);
    if (end <= start) continue;
    const supported = phaseDuration(start, end, phase, intervals);
    duration += supported;
    sum += supported * point.value;
  }
  return duration > 0 && duration >= span * 0.7 ? sum / duration : null;
}

function phaseDrift(series, phase, metric, dates, schedule, targets) {
  const n = Math.floor(dates.length / 3);
  const early = dates.slice(0, n);
  const late = dates.slice(-n);
  const row = { phase, target: targetFor(targets, phase, metric), expected_days: n,
    early_start: early[0].date, early_end: early.at(-1).date, late_start: late[0].date, late_end: late.at(-1).date };
  const means = days => days.map(day => dayValue(day, phase, series, schedule.intervals)).filter(Number.isFinite);
  const from = means(early);
  const to = means(late);
  const enough = Math.max(5, Math.ceil(n / 2));
  const covered = from.length >= enough && to.length >= enough;
  const continuity = covered && evaluateLineageContinuity(series._lineage,
    { startMs: early[0].start - (series.cadence.cadence_ms ?? 0) * 2 }, { endMs: late.at(-1).end });
  const available = continuity === 'continuous';
  return { ...row, early_days: from.length, late_days: to.length,
    status: available ? 'available' : covered ? 'continuity_unavailable' : 'insufficient_coverage',
    from: available ? median(from) : null, to: available ? median(to) : null };
}

function climateDrift(series, metric, dates, schedule, targets, { isBasking = false } = {}) {
  if (!series || dates.length < 29) return [];
  const effectiveTargets = isBasking || series.isBasking === true ? null : targets;
  return (schedule.available ? ['day', 'night'] : ['all']).map(phase => phaseDrift(series, phase, metric, dates, schedule, effectiveTargets));
}

module.exports = { reportClimateDates, classifyRapidChanges, qualifiesAgainstBaseline, climateDrift, reportDriftSchedule };
