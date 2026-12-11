'use strict';

const { redactText } = require('./redaction');

function dateBounds(items, start, dateOf) {
  let from = null, to = null;
  for (let index = start; index < items.length; index++) {
    const date = dateOf(items[index]);
    if (typeof date !== 'string') continue;
    if (from === null || date < from) from = date;
    if (to === null || date > to) to = date;
  }
  return { from, to };
}

function createOmissionLedger() {
  const groups = new Map();
  function add({ path, count, from = null, to = null, reason = 'bounded_projection' }) {
    let key = redactText(path);
    if (!groups.has(key) && groups.size >= 100) key = 'Additional bounded evidence';
    const group = groups.get(key) || { path: key, count: 0, from: null, to: null, reason };
    group.count += count;
    if (from && (group.from === null || from < group.from)) group.from = redactText(from);
    if (to && (group.to === null || to > group.to)) group.to = redactText(to);
    groups.set(key, group);
  }
  const details = () => Array.from(groups.values(), group => ({ ...group }));
  const descriptions = () => details().map(group => `${group.path}: ${group.count} whole items omitted${group.from ? ` (${group.from} to ${group.to})` : ''}`);
  return { add, details, descriptions };
}

function priority(id, value) {
  if (id.startsWith('ev_weekly_')) return 2;
  if (id === 'ev_report_period' || id.startsWith('ev_targets_') || /_(?:status|provenance|unavailable|not_measured|not_applicable|partial|empty)$/.test(id)) return 0;
  if (id.startsWith('ev_changes_') || id.startsWith('ev_schedules_')) return 1;
  if (value?.type === 'metric_summary') return value.window?.mode === 'selected_period' ||
    (!value.window?.mode && value.window?.id === 'selected_period') ? 2 : 3;
  if (value?.type === 'local_hourly_profile' || value?.type === 'daily_consistency') return 5;
  return 4;
}

module.exports = { dateBounds, createOmissionLedger, priority };
