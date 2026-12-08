'use strict';

const { parseTree } = require('jsonc-parser');
const { civilDateAdd, partsAt, parseDate, zonedWallTimeToInstant } = require('./trend-window');

const MAX_DAILY_ATTEMPTS = 3;
const RETRY_BACKOFF_MS = Object.freeze([300000, 900000, 3600000]);
const NON_TRANSIENT_FAILURE_CODES = Object.freeze(new Set([
  'INCOMPLETE_PUBLICATION', 'INTEGRITY', 'SOURCE_FILES_REMOVED', 'DESTINATION_CHANGED',
  'SOURCE_DEST_OVERLAP', 'SOURCE_INVALID_FILE', 'SOURCE_INVALID_TYPE', 'SOURCE_NESTED_MOUNT',
  'SOURCE_EMPTY', 'INSUFFICIENT_SPACE', 'INSUFFICIENT_INODES',
  'BACKUP_DELIVERY_CAPACITY_INSUFFICIENT', 'BACKUP_DELIVERY_DISK_FULL',
  'BACKUP_DELIVERY_FILESYSTEM_UNSUPPORTED', 'BACKUP_DELIVERY_CONFIG_STALE',
  'BACKUP_DELIVERY_CONFIG_UNAVAILABLE', 'BACKUP_DELIVERY_OWNERSHIP_UNCERTAIN',
  'BACKUP_DELIVERY_COMPLETION_UNCERTAIN', 'BACKUP_DELIVERY_RECONCILIATION_REQUIRED',
  'BACKUP_DELIVERY_READBACK_UNCERTAIN', 'BACKUP_DELIVERY_CLOSE_UNCERTAIN',
  'BACKUP_EXPORT_DISK_FULL', 'BACKUP_V2_LIMIT_EXCEEDED', 'SENSOR_AUTHORITY_UNAVAILABLE',
  'BACKUP_SCHEDULE_RESTORE_FENCED', 'BACKUP_SCHEDULE_CONFIG_INVALID',
  'BACKUP_SCHEDULE_JOURNAL_UNAVAILABLE', 'BACKUP_SCHEDULE_CATEGORY_INCOMPLETE'
]));
const CROSS_DAY_RECONCILIATION_CODES = Object.freeze(new Set([
  'INCOMPLETE_PUBLICATION', 'INTEGRITY', 'BACKUP_DELIVERY_COMPLETION_UNCERTAIN',
  'BACKUP_DELIVERY_RECONCILIATION_REQUIRED', 'BACKUP_DELIVERY_OWNERSHIP_UNCERTAIN',
  'BACKUP_DELIVERY_READBACK_UNCERTAIN', 'BACKUP_DELIVERY_CLOSE_UNCERTAIN',
  'BACKUP_SCHEDULE_JOURNAL_UNAVAILABLE'
]));
const CAMERA_RECONCILIATION_CODES = Object.freeze(new Set([
  'INCOMPLETE_PUBLICATION', 'INTEGRITY'
]));

function latestDueScheduleDay(nowMs, timezone, hour, minute) {
  if (!Number.isSafeInteger(nowMs) || nowMs < 0 || typeof timezone !== 'string' || !timezone ||
      !Number.isInteger(hour) || hour < 0 || hour > 23 ||
      !Number.isInteger(minute) || minute < 0 || minute > 59) throw new RangeError('Invalid schedule.');
  const parts = partsAt(nowMs, timezone);
  const h = Number(parts.hour) % 24, m = Number(parts.minute);
  const today = `${parts.year}-${parts.month}-${parts.day}`;
  if (!parseDate(today)) throw new RangeError('Invalid schedule date.');
  const timeStr = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00`;
  const dueInstant = zonedWallTimeToInstant(today, timeStr, timezone, { disambiguation: 'earlier' });
  if (Number.isFinite(dueInstant)) return nowMs >= dueInstant ? today : civilDateAdd(today, -1);
  // Spring-forward nonexistent wall time: civil clock jumped strictly past the gap.
  return h > hour || (h === hour && m >= minute) ? today : civilDateAdd(today, -1);
}

function nextDueScheduleDay(nowMs, timezone, hour, minute) {
  return civilDateAdd(latestDueScheduleDay(nowMs, timezone, hour, minute), 1);
}

function extractRawJsonDecimalField(rawJsonText, fieldName) {
  if (typeof rawJsonText !== 'string' || typeof fieldName !== 'string') return null;
  const errors = [];
  const tree = parseTree(rawJsonText, errors, { disallowComments: true, allowTrailingComma: false });
  if (!tree || errors.length) return null;
  function find(node) {
    if (node.type !== 'object') return [];
    return node.children.flatMap(property => {
      const value = property.children[1];
      if (property.children[0].value === fieldName) return [value];
      return property.children[0].value === 'receipt' ? find(value) : [];
    });
  }
  const matches = find(tree);
  if (matches.length !== 1 || matches[0].type !== 'number') return null;
  const raw = rawJsonText.slice(matches[0].offset, matches[0].offset + matches[0].length);
  return /^\d+$/.test(raw) ? raw : null;
}

function nsToIsoInstant(nsValue) {
  try {
    let ms;
    if (typeof nsValue === 'bigint' || (typeof nsValue === 'string' && /^\d+$/.test(nsValue))) {
      const ns = BigInt(nsValue);
      if (ns < 0n) return null;
      ms = Number(ns / 1000000n);
    } else if (typeof nsValue === 'number' && Number.isFinite(nsValue) && nsValue >= 0) {
      ms = Math.floor(nsValue / 1e6);
    } else return null;
    return new Date(ms).toISOString();
  } catch (_) { return null; }
}

function computeCycleCutoff({ appGeneratedAt, sensorSnapshotTime = null, cameraInventoryIso }) {
  const appMs = Date.parse(appGeneratedAt), cameraMs = Date.parse(cameraInventoryIso);
  const sensorMs = sensorSnapshotTime === null ? appMs : Date.parse(sensorSnapshotTime);
  if (![appMs, cameraMs, sensorMs].every(Number.isFinite)) throw new RangeError('Invalid cutoff.');
  const track1Ms = Math.min(appMs, sensorMs);
  return Object.freeze({ track1Cutoff: new Date(track1Ms).toISOString(),
    track2Cutoff: new Date(cameraMs).toISOString(), cycleCutoff: new Date(Math.min(track1Ms, cameraMs)).toISOString(),
    trackSkewSeconds: Math.max(0, Math.round(Math.abs(track1Ms - cameraMs) / 1000)) });
}

function computeRpoAgeSeconds(nowMs, cutoffIso) {
  if (!Number.isSafeInteger(nowMs) || !cutoffIso || !Number.isFinite(Date.parse(cutoffIso))) return null;
  return Math.max(0, Math.floor((nowMs - Date.parse(cutoffIso)) / 1000));
}

function classifyFailure(errorCode) {
  const code = typeof errorCode === 'string' ? errorCode : '';
  const requiresReconciliation = CROSS_DAY_RECONCILIATION_CODES.has(code);
  const terminalForDay = NON_TRANSIENT_FAILURE_CODES.has(code);
  return Object.freeze({ terminalForDay, requiresReconciliation, retryable: !terminalForDay });
}

function computeNextRetryAt(nowMs, attemptsForDay, failureCode) {
  if (!Number.isSafeInteger(nowMs) || !Number.isInteger(attemptsForDay) || attemptsForDay < 1 ||
      classifyFailure(failureCode).terminalForDay || attemptsForDay >= MAX_DAILY_ATTEMPTS) return null;
  return nowMs + RETRY_BACKOFF_MS[Math.min(attemptsForDay - 1, RETRY_BACKOFF_MS.length - 1)];
}

module.exports = Object.freeze({ MAX_DAILY_ATTEMPTS, RETRY_BACKOFF_MS, NON_TRANSIENT_FAILURE_CODES,
  CROSS_DAY_RECONCILIATION_CODES, CAMERA_RECONCILIATION_CODES, latestDueScheduleDay, nextDueScheduleDay,
  extractRawJsonDecimalField, nsToIsoInstant, computeCycleCutoff, computeRpoAgeSeconds, classifyFailure,
  computeNextRetryAt });
