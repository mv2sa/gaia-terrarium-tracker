'use strict';

// Injected clock/local-date helpers for the Arcadia scenario generator. All rebasing (timestamps,
// report dates, filenames, chart buckets, caretaker notes) flows through these pure functions so
// the whole scenario shifts consistently when re-anchored to a new date, per the "rolling data
// model" in docs/projects/project-arcadia.md. Every function here is pure and UTC-based to avoid
// host-timezone drift between test runs and CI. The runtime anchor is the one exception: it uses
// formatLocalDateStr() so "today" matches the app's local calendar date.

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isValidDateStr(value) {
  if (typeof value !== 'string' || !DATE_RE.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const asDate = new Date(Date.UTC(y, m - 1, d));
  return asDate.getUTCFullYear() === y && asDate.getUTCMonth() === m - 1 && asDate.getUTCDate() === d;
}

function toUtcDate(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

function formatDateStr(date) {
  return date.toISOString().slice(0, 10);
}

function formatLocalDateStr(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

// Shift `dateStr` by `days` (may be negative). Used to rebase every scenario offset from the
// anchor date at generation time.
function addDays(dateStr, days) {
  const date = toUtcDate(dateStr);
  date.setUTCDate(date.getUTCDate() + days);
  return formatDateStr(date);
}

function isoTimestamp(dateStr, timeOfDay = '00:00:00') {
  return `${dateStr}T${timeOfDay}`;
}

module.exports = {
  isValidDateStr,
  formatLocalDateStr,
  addDays,
  isoTimestamp
};
