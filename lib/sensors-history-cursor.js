'use strict';

const MAX_HISTORY_MS = 366 * 86400000;
const PAGE_SIZE = 1000;
const MAX_TIMESTAMP_GROUP_EVENTS = 1000;
const MAX_HISTORY_RESULT_EVENTS = 400000;

function historyError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function rangeForHistory(startISO, endISO) {
  const start = new Date(startISO);
  const end = new Date(endISO);
  if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || end < start || end - start > MAX_HISTORY_MS) {
    throw historyError('SENSOR_QUERY_RANGE_INVALID', 'Query range is invalid.');
  }
  return { start, end };
}

function encodeHistoryCursor(cursor) {
  if (!cursor || typeof cursor !== 'object' || Object.keys(cursor).join() !== 'observedAtUtc,rowid' || typeof cursor.observedAtUtc !== 'string' || !Number.isFinite(Date.parse(cursor.observedAtUtc)) || !Number.isSafeInteger(cursor.rowid) || cursor.rowid < 0) {
    throw historyError('SENSOR_QUERY_PAGE_INVALID', 'Cursor is invalid.');
  }
  return Buffer.from(JSON.stringify({ v: 1, observedAtUtc: cursor.observedAtUtc, rowid: cursor.rowid })).toString('base64url');
}

function decodeHistoryCursor(token) {
  if (token === undefined || token === null || token === '') return null;
  if (typeof token !== 'string') throw historyError('SENSOR_QUERY_PAGE_INVALID', 'Cursor is invalid.');
  try {
    const value = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
    if (!value || Object.keys(value).join() !== 'v,observedAtUtc,rowid' || value.v !== 1 || typeof value.observedAtUtc !== 'string' || !Number.isFinite(Date.parse(value.observedAtUtc)) || !Number.isSafeInteger(value.rowid) || value.rowid < 0) {
      throw new Error('shape');
    }
    return { observedAtUtc: value.observedAtUtc, rowid: value.rowid };
  } catch (_) {
    throw historyError('SENSOR_QUERY_PAGE_INVALID', 'Cursor is invalid.');
  }
}

function canonicalMetric(row) {
  const unit = row.calibrated_unit || row.raw_unit;
  const value = row.calibrated_value ?? row.raw_value;
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  if (unit === 'C' || unit === '°C') return ['temp', value];
  if (unit === '%') return ['humidity', value];
  throw historyError('SENSOR_HISTORY_UNSUPPORTED_UNIT', 'Canonical sensor unit is unsupported.');
}

module.exports = {
  PAGE_SIZE,
  MAX_TIMESTAMP_GROUP_EVENTS,
  MAX_HISTORY_RESULT_EVENTS,
  historyError,
  rangeForHistory,
  encodeHistoryCursor,
  decodeHistoryCursor,
  canonicalMetric
};
