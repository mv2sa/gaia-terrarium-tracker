'use strict';

function captureError(message, code = 'CAPTURE_FAILED', extra = {}) {
  const error = new Error(message);
  error.code = code;
  Object.assign(error, extra);
  return error;
}

function isUtcIsoInstant(value) {
  if (typeof value !== 'string') return false;
  const match = value.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{3}))?Z$/);
  if (!match) return false;
  const [, year, month, day, hour, minute, second] = match;
  const date = new Date(value);
  return date.getUTCFullYear() === Number(year) &&
    date.getUTCMonth() + 1 === Number(month) &&
    date.getUTCDate() === Number(day) &&
    date.getUTCHours() === Number(hour) &&
    date.getUTCMinutes() === Number(minute) &&
    date.getUTCSeconds() === Number(second);
}

function isReferenceZone(terrarium) {
  return Boolean(terrarium && (terrarium.id === 'ambient' || terrarium.role === 'reference'));
}

module.exports = { captureError, isUtcIsoInstant, isReferenceZone };
