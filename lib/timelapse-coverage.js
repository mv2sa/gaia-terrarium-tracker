'use strict';

// Pure timelapse selection accounting (#917). No filesystem, no paths exposed: callers pass
// frame timestamps parsed from camera filenames and receive only counts and wall-clock strings.
const { parseCameraFrameFilename } = require('./camera-filename');

const CAMERA_CLOCK = 'camera_filename_wall_time';
const TIMELAPSE_RANGE_INVALID = 'TIMELAPSE_RANGE_INVALID';
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const FILENAME_TIMESTAMP = /(?:^|[-_])(\d{4})[-_]?(\d{2})[-_]?(\d{2})[-_]?(\d{2})[-_]?(\d{2})[-_]?(\d{2})?(?:\.[^.]+)?$/;
const PATH_DATE = /(\d{4})[/\\](\d{2})[/\\](\d{2})[/\\]/;

const pad = value => String(value).padStart(2, '0');

// The shared camera filename parser owns calendar and clock validity; reuse it instead of
// maintaining a second leap-year/month-length implementation.
function validParts(year, month, day, hour = '00', minute = '00', second = '00') {
  return parseCameraFrameFilename(`x${year}${month}${day}${hour}${minute}${second}.jpg`).validTimestamp;
}

function rangeError(field) {
  const error = new Error(`Invalid timelapse range: ${field}.`);
  error.code = TIMELAPSE_RANGE_INVALID;
  error.field = field;
  return error;
}

const isBlank = value => value == null || (typeof value === 'string' && value.trim() === '');

function normalizeDate(value, field) {
  if (isBlank(value)) return null;
  if (typeof value !== 'string' || !DATE_PATTERN.test(value)) throw rangeError(field);
  const [year, month, day] = value.split('-');
  if (!validParts(year, month, day)) throw rangeError(field);
  return value;
}

function normalizeMinute(value, field) {
  if (isBlank(value)) return null;
  if (!Number.isInteger(value) || value < 0 || value > 1439) throw rangeError(field);
  return value;
}

// Absent, null and blank limits are unrestricted; anything else must be a real value. An invalid
// range is rejected, never widened. Overnight windows (start after end) are unsupported.
function normalizeRange(range) {
  if (range != null && (typeof range !== 'object' || Array.isArray(range))) throw rangeError('range');
  const input = range || {};
  const normalized = {
    startDate: normalizeDate(input.startDate, 'startDate'),
    endDate: normalizeDate(input.endDate, 'endDate'),
    startMinute: normalizeMinute(input.startMinute, 'startMinute'),
    endMinute: normalizeMinute(input.endMinute, 'endMinute')
  };
  if (normalized.startDate && normalized.endDate && normalized.startDate > normalized.endDate) throw rangeError('dateOrder');
  if (normalized.startMinute !== null && normalized.endMinute !== null && normalized.startMinute > normalized.endMinute) {
    throw rangeError('minuteOrder');
  }
  return normalized;
}

function fromParts(year, month, day, hour, minute, second) {
  if (!validParts(year, month, day, hour, minute, second)) return null;
  return {
    dateStr: `${year}-${month}-${day}`,
    minutes: (parseInt(hour, 10) * 60) + parseInt(minute, 10),
    seconds: second === undefined ? null : parseInt(second, 10)
  };
}

// `{ dateStr, minutes }` is the established public shape; `seconds` is added only when the
// filename carries a clock. Invalid calendar or clock values are unknown, never rolled over.
// Camera-shaped filenames use the shared camera parser so selection and ownership agree.
function parseFrameDateTime(photoPath, basename) {
  const camera = parseCameraFrameFilename(basename);
  if (camera) {
    const t = camera.timestamp;
    return camera.validTimestamp
      ? fromParts(t.slice(0, 4), t.slice(4, 6), t.slice(6, 8), t.slice(8, 10), t.slice(10, 12), t.slice(12, 14))
      : null;
  }
  const stamp = basename.match(FILENAME_TIMESTAMP);
  if (stamp) {
    const [, year, month, day, hour, minute, second] = stamp;
    return fromParts(year, month, day, hour, minute, second);
  }
  const dated = photoPath.match(PATH_DATE);
  if (dated && validParts(dated[1], dated[2], dated[3])) {
    return { dateStr: `${dated[1]}-${dated[2]}-${dated[3]}`, minutes: null };
  }
  return null;
}

// Precision follows the source: seconds only when the filename carried them.
function formatTimestamp(info) {
  if (!info) return null;
  if (info.minutes == null) return info.dateStr;
  const minute = `${info.dateStr}T${pad(Math.floor(info.minutes / 60))}:${pad(info.minutes % 60)}`;
  return info.seconds == null ? minute : `${minute}:${pad(info.seconds)}`;
}

function createTimestampSummary() {
  let count = 0;
  let firstTimestamp = null;
  let lastTimestamp = null;
  let unknownTimestampCount = 0;
  return {
    add(info) {
      count++;
      const stamp = formatTimestamp(info);
      if (stamp === null) { unknownTimestampCount++; return; }
      if (firstTimestamp === null || stamp < firstTimestamp) firstTimestamp = stamp;
      if (lastTimestamp === null || stamp > lastTimestamp) lastTimestamp = stamp;
    },
    result: () => ({ count, firstTimestamp, lastTimestamp, unknownTimestampCount })
  };
}

function summarizeTimestamps(infos) {
  const summary = createTimestampSummary();
  for (const info of infos) summary.add(info);
  return summary.result();
}

// `available`, `excludedRange` and `availabilityReason` come from the availability inventory and
// are null together with a bounded reason when no complete inventory exists.
function buildCoverage({ requested, inventory, selected }) {
  return {
    clock: CAMERA_CLOCK,
    requested,
    available: inventory.available,
    selected: summarizeTimestamps(selected),
    excludedRange: inventory.excludedRange,
    availabilityReason: inventory.availabilityReason,
    encodedFrameCount: null
  };
}

// Chronological by camera wall time; unknown times follow, ordered lexically. Ties and the
// unknown group fall back to the path so the roster is deterministic.
function sortFramePaths(paths, infoFor) {
  return paths
    .map(framePath => ({ framePath, stamp: formatTimestamp(infoFor(framePath)) }))
    .sort((a, b) => {
      if (a.stamp !== b.stamp) {
        if (a.stamp === null) return 1;
        if (b.stamp === null) return -1;
        return a.stamp < b.stamp ? -1 : 1;
      }
      return (a.framePath > b.framePath) - (a.framePath < b.framePath);
    })
    .map(item => item.framePath);
}

module.exports = {
  TIMELAPSE_RANGE_INVALID,
  normalizeRange,
  parseFrameDateTime,
  formatTimestamp,
  createTimestampSummary,
  summarizeTimestamps,
  buildCoverage,
  sortFramePaths
};
