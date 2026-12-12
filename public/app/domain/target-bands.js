// Pure "target band" selection helpers extracted from public/app.js.
// These decide which configured target range (day vs. night, or a single
// range) applies to a given chart label/bucket, based only on plain
// baseline/target data — no DOM or module-level state.
//
// Welfare note: these ranges are always *target* ranges configured by the
// keeper (e.g. "day basking target"), never a statistically-derived
// "normal" range computed from past readings — so a chart never implies
// "typical == healthy".
//
// Reuses domain/schedule-time.js's clock parsing (single source of truth
// for "HH:MM am/pm" parsing) instead of re-implementing it here.
import { parseClockMinutes } from './schedule-time.js';
import { resolvePhotoperiodIntervals } from './hardware-cards.js';

function lightingWindowMinutes(baseline = {}, { hardwareCardsEnabled = false } = {}) {
  if (hardwareCardsEnabled === true) {
    const hwIntervals = resolvePhotoperiodIntervals(baseline);
    if (hwIntervals && hwIntervals.length) {
      return { start: hwIntervals[0].start_min, end: hwIntervals[hwIntervals.length - 1].end_min };
    }
  }
  const rows = baseline.schedules?.main_lights || [];
  let on = null;
  let off = null;
  for (const row of Array.isArray(rows) ? rows : []) {
    const minutes = parseClockMinutes(row.start_time || row.time);
    if (minutes === null) continue;
    const action = String(row.action || '').toLowerCase();
    const endMinutes = parseClockMinutes(row.end_time);
    if (!/\boff\b|\bstop\b|sunset|night|\b0\s*%?\b/.test(action) && endMinutes !== null) {
      on = on === null ? minutes : Math.min(on, minutes);
      off = off === null ? endMinutes : Math.max(off, endMinutes);
      continue;
    }
    if (on === null && /\bon\b|\bstart\b|sunrise|day|\b100\s*%?\b|full/.test(action)) on = minutes;
    if (off === null && /\boff\b|\bstop\b|sunset|night|\b0\s*%?\b/.test(action)) off = minutes;
  }
  return { start: on ?? 7 * 60, end: off ?? 19 * 60 };
}

function minuteFromBucketOrLabel(bucketOrMinuteOrLabel) {
  if (bucketOrMinuteOrLabel === null || bucketOrMinuteOrLabel === undefined) return null;
  if (typeof bucketOrMinuteOrLabel === 'number' && Number.isFinite(bucketOrMinuteOrLabel)) {
    return bucketOrMinuteOrLabel;
  }
  if (typeof bucketOrMinuteOrLabel === 'object') {
    if (bucketOrMinuteOrLabel.local_hour !== undefined && bucketOrMinuteOrLabel.local_hour !== null) {
      return Number(bucketOrMinuteOrLabel.local_hour) * 60 + Number(bucketOrMinuteOrLabel.local_minute || 0);
    }
    if (bucketOrMinuteOrLabel.local_time) {
      const match = String(bucketOrMinuteOrLabel.local_time).match(/(?:^|\s)(\d{1,2}):(\d{2})$/);
      if (match) return Number(match[1]) * 60 + Number(match[2]);
    }
    const raw = String(bucketOrMinuteOrLabel.label || bucketOrMinuteOrLabel.date || '').trim();
    if (!raw || /^\d{4}-\d{2}(-\d{2})?$/.test(raw)) return null;
    const match = raw.match(/(?:^|\s)(\d{1,2}):(\d{2})$/);
    if (match) return Number(match[1]) * 60 + Number(match[2]);
    return null;
  }
  const text = String(bucketOrMinuteOrLabel).trim();
  if (!text || /^\d{4}-\d{2}(-\d{2})?$/.test(text)) return null;
  const match = text.match(/(?:^|\s)(\d{1,2}):(\d{2})$/);
  if (match) return Number(match[1]) * 60 + Number(match[2]);
  if (/am|pm/i.test(text)) return parseClockMinutes(text);
  return null;
}

function isDayBucket(bucketOrMinuteOrLabel, baseline = {}, { hardwareCardsEnabled = false } = {}) {
  const minute = minuteFromBucketOrLabel(bucketOrMinuteOrLabel);
  if (minute === null) return true;
  if (hardwareCardsEnabled === true) {
    const hwIntervals = resolvePhotoperiodIntervals(baseline);
    if (hwIntervals && hwIntervals.length) {
      return hwIntervals.some(iv => minute >= iv.start_min && minute < iv.end_min);
    }
  }
  const win = lightingWindowMinutes(baseline, { hardwareCardsEnabled });
  return win.start <= win.end
    ? minute >= win.start && minute < win.end
    : minute >= win.start || minute < win.end;
}

function isDayLabel(label, baseline = {}, opts = {}) {
  return isDayBucket(label, baseline, opts);
}

// activeTrendRange is passed in explicitly (module-level state in
// public/app.js) rather than read from a shared global, so this stays pure.
function tempRangeForBucket(bucketOrLabel, targets, baseline = {}, activeTrendRange = '30d', opts = {}) {
  if (targets.tempDay && targets.tempNight && activeTrendRange === '1d') {
    return isDayBucket(bucketOrLabel, baseline, opts) ? targets.tempDay : targets.tempNight;
  }
  if (targets.tempDay && !targets.tempNight) return targets.tempDay;
  if (!targets.tempDay && targets.tempNight) return targets.tempNight;
  if (targets.tempDay && targets.tempNight && rangesEqual(targets.tempDay, targets.tempNight)) return targets.tempDay;
  return null;
}

function tempRangeForLabel(label, targets, baseline = {}, activeTrendRange = '30d', opts = {}) {
  return tempRangeForBucket(label, targets, baseline, activeTrendRange, opts);
}

function rangesEqual(a, b) {
  return !!a && !!b && a.min === b.min && a.max === b.max;
}

function humidityRangeForBucket(bucketOrLabel, targets, baseline = {}, activeTrendRange = '30d', opts = {}) {
  const splitHumidity = targets.humidityDay && targets.humidityNight && !rangesEqual(targets.humidityDay, targets.humidityNight);
  if (splitHumidity && activeTrendRange === '1d') {
    return isDayBucket(bucketOrLabel, baseline, opts) ? targets.humidityDay : targets.humidityNight;
  }
  if (targets.humidityDay && !targets.humidityNight) return targets.humidityDay;
  if (!targets.humidityDay && targets.humidityNight) return targets.humidityNight;
  if (targets.humidityDay && targets.humidityNight && rangesEqual(targets.humidityDay, targets.humidityNight)) return targets.humidityDay;
  return null;
}

function humidityRangeForLabel(label, targets, baseline = {}, activeTrendRange = '30d', opts = {}) {
  return humidityRangeForBucket(label, targets, baseline, activeTrendRange, opts);
}

export {
  lightingWindowMinutes,
  minuteFromBucketOrLabel,
  isDayBucket,
  isDayLabel,
  tempRangeForBucket,
  tempRangeForLabel,
  humidityRangeForBucket,
  humidityRangeForLabel,
  rangesEqual
};
