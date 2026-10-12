'use strict';

const { canonicalWeightGrams, measuredWeightDate, weightError } = require('./resident-weight-values');
const { TERRARIUM_ID } = require('./resident-profile-schema');
const { TextDecoder } = require('util');

const WEIGHT_RECORD_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const WEIGHT_SUBJECT_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;

function validateWeightEvent(row) {
  try {
    return row.version === 2 && row.type === 'resident_weight' &&
      !['measured_time', 'measured_at', 'timezone'].some(key => Object.hasOwn(row, key)) &&
      ['record_id', 'resident_id', 'terrarium_id', 'context_epoch', 'request_hash', 'entered_at'].every(key => typeof row[key] === 'string') &&
      WEIGHT_RECORD_ID.test(row.record_id) &&
      WEIGHT_SUBJECT_ID.test(row.resident_id) && TERRARIUM_ID.test(row.terrarium_id) &&
      /^[a-f0-9]{64}$/.test(row.context_epoch) && /^[a-f0-9]{64}$/.test(row.request_hash) &&
      row.grams === canonicalWeightGrams(row.source_value, row.source_unit) &&
      row.measured_date === measuredWeightDate(row.measured_date) &&
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(row.entered_at) && new Date(row.entered_at).toISOString() === row.entered_at &&
      typeof row.note === 'string' && typeof row.actor?.label === 'string' && ['keeper', 'demo', 'local'].includes(row.actor.kind) &&
      (row.corrects === null || typeof row.corrects === 'string' && WEIGHT_RECORD_ID.test(row.corrects));
  } catch (_) { return false; }
}

function readWeightEvents(bytes, { rejectLegacy = false } = {}) {
  if (bytes.length > 50 * 1024 * 1024) throw weightError('WEIGHT_READ_LIMIT', 503);
  const events = [];
  let skippedLines = 0;
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let start = 0;
  while (start < bytes.length) {
    const newline = bytes.indexOf(10, start);
    const end = newline === -1 ? bytes.length : newline;
    if (end - start > 64 * 1024) throw weightError('WEIGHT_LINE_LIMIT', 503);
    const raw = bytes.subarray(start, end);
    start = end + 1;
    let line;
    // Invalid UTF-8 is malformed evidence, never replacement-character text.
    // Decode each byte-delimited line independently so later valid rows survive.
    try { line = decoder.decode(raw); } catch (_) { skippedLines++; continue; }
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch (_) { skippedLines++; continue; }
    if (row?.type !== 'resident_weight') { skippedLines++; continue; }
    if (row.version === 1) {
      if (rejectLegacy) throw weightError('WEIGHT_LEDGER_VERSION_UNSUPPORTED', 503);
      skippedLines++;
      continue;
    }
    if (!validateWeightEvent(row)) throw weightError('WEIGHT_LEDGER_UNAVAILABLE', 503);
    events.push(row);
  }
  return { events, skippedLines };
}

// Single projection shared by the history/table, graph consumers and portable export.
// Validate the whole terrarium chain before selecting a resident; never accept a fork
// or a reference across residents as a second effective measurement.
function projectResidentWeights(events, terrariumId, residentId) {
  const byId = new Map(), superseded = new Set(), roots = new Map(), days = new Map();
  const dayKey = event => JSON.stringify([event.resident_id, event.measured_date]);
  for (const event of events) {
    if (event.terrarium_id !== terrariumId || byId.has(event.record_id)) throw weightError('WEIGHT_LEDGER_UNAVAILABLE', 503);
    let root = event.record_id;
    if (event.corrects !== null) {
      const prior = byId.get(event.corrects);
      if (!prior || prior.resident_id !== event.resident_id || superseded.has(event.corrects)) throw weightError('WEIGHT_LEDGER_UNAVAILABLE', 503);
      superseded.add(event.corrects); root = roots.get(event.corrects);
      days.delete(dayKey(prior));
    }
    if (days.has(dayKey(event))) throw weightError('WEIGHT_LEDGER_UNAVAILABLE', 503);
    days.set(dayKey(event), event.record_id);
    roots.set(event.record_id, root); byId.set(event.record_id, event);
  }
  const records = events.filter(row => row.resident_id === residentId).map(row => ({ ...row,
    effective: !superseded.has(row.record_id), root_record_id: roots.get(row.record_id) }));
  const items = records.filter(row => row.effective).sort((a, b) =>
    `${a.measured_date}:${a.record_id}`.localeCompare(`${b.measured_date}:${b.record_id}`));
  return { records, items };
}

const CSV_FIELDS = ['record_id', 'root_record_id', 'corrects', 'effective', 'terrarium_id', 'resident_id',
  'source_value', 'source_unit', 'grams', 'measured_date', 'entered_at', 'context_epoch', 'note'];
function weightCsvCell(value) {
  const text = value == null ? '' : String(value);
  const safe = /^[\s\u0000-\u001f]*[=+\-@]/.test(text) || /^[\t\r\n]/.test(text) ? `'${text}` : text;
  return `"${safe.replace(/"/g, '""')}"`;
}
function residentWeightsCsv(records) {
  return [CSV_FIELDS.concat(['actor_kind', 'actor_label']).join(','), ...records.map(row =>
    [...CSV_FIELDS.map(key => row[key]), row.actor.kind, row.actor.label].map(weightCsvCell).join(','))].join('\r\n') + '\r\n';
}

module.exports = { WEIGHT_RECORD_ID, WEIGHT_SUBJECT_ID, readWeightEvents, projectResidentWeights, residentWeightsCsv };
