'use strict';

const { TextDecoder } = require('util');
const { TERRARIUM_ID } = require('./resident-profile-schema');
const {
  canonicalLengthMillimetres,
  measuredLengthDate,
  validLengthUnit,
  validateLengthLabelStructure,
  lengthError
} = require('./resident-length-values');

const LENGTH_RECORD_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const LENGTH_SUBJECT_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;

function validateLengthEvent(row) {
  try {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return false;
    if (row.version !== 1 || row.type !== 'resident_length') return false;
    if (['measured_time', 'measured_at', 'timezone'].some(key => Object.hasOwn(row, key))) return false;
    const strKeys = [
      'record_id', 'resident_id', 'terrarium_id', 'context_epoch', 'request_hash',
      'entered_at', 'source_value', 'source_unit', 'millimetres', 'measured_date',
      'note', 'measurement_type', 'series_key'
    ];
    if (!strKeys.every(key => typeof row[key] === 'string')) return false;
    if (!LENGTH_RECORD_ID.test(row.record_id)) return false;
    if (!LENGTH_SUBJECT_ID.test(row.resident_id)) return false;
    if (!TERRARIUM_ID.test(row.terrarium_id)) return false;
    if (!/^[a-f0-9]{64}$/.test(row.context_epoch)) return false;
    if (!/^[a-f0-9]{64}$/.test(row.request_hash)) return false;
    if (row.corrects !== null && (typeof row.corrects !== 'string' || !LENGTH_RECORD_ID.test(row.corrects))) return false;

    if (row.measurement_type === 'svl' || row.measurement_type === 'total') {
      if (row.measurement_label !== null) return false;
      if (row.series_key !== row.measurement_type) return false;
    } else if (row.measurement_type === 'other') {
      if (typeof row.measurement_label !== 'string') return false;
      if (!validateLengthLabelStructure(row.measurement_label)) return false;
      if (row.series_key !== `other:${row.measurement_label}`) return false;
    } else {
      return false;
    }

    if (!validLengthUnit(row.source_unit)) return false;
    if (row.millimetres !== canonicalLengthMillimetres(row.source_value, row.source_unit)) return false;
    measuredLengthDate(row.measured_date);

    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(row.entered_at) ||
        new Date(row.entered_at).toISOString() !== row.entered_at) return false;

    if (Buffer.byteLength(row.note) > 4000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(row.note)) return false;

    if (!row.actor || typeof row.actor !== 'object' || Array.isArray(row.actor) ||
        typeof row.actor.label !== 'string' || !['keeper', 'demo', 'local'].includes(row.actor.kind)) return false;

    return true;
  } catch (_) {
    return false;
  }
}

function readLengthEvents(bytes) {
  if (bytes.length > 50 * 1024 * 1024) throw lengthError('LENGTH_READ_LIMIT', 503);
  const events = [];
  let skippedLines = 0;
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let start = 0;
  while (start < bytes.length) {
    const newline = bytes.indexOf(10, start);
    const end = newline === -1 ? bytes.length : newline;
    if (end - start > 64 * 1024) throw lengthError('LENGTH_LINE_LIMIT', 503);
    const raw = bytes.subarray(start, end);
    start = end + 1;
    let line;
    try { line = decoder.decode(raw); } catch (_) { skippedLines++; continue; }
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch (_) { skippedLines++; continue; }
    if (row?.type !== 'resident_length') { skippedLines++; continue; }
    if (typeof row.version === 'number' && row.version !== 1) {
      throw lengthError('LENGTH_LEDGER_VERSION_UNSUPPORTED', 503);
    }
    if (!validateLengthEvent(row)) throw lengthError('LENGTH_LEDGER_UNAVAILABLE', 503);
    events.push(row);
  }
  return { events, skippedLines };
}

function projectResidentLengths(events, terrariumId, residentId) {
  const byId = new Map();
  const superseded = new Set();
  const roots = new Map();
  const leaves = new Map();

  const leafKey = event => JSON.stringify([event.resident_id, event.measured_date, event.series_key]);

  for (const event of events) {
    if (event.terrarium_id !== terrariumId || byId.has(event.record_id)) {
      throw lengthError('LENGTH_LEDGER_UNAVAILABLE', 503);
    }
    let root = event.record_id;
    if (event.corrects !== null) {
      const prior = byId.get(event.corrects);
      if (!prior || prior.resident_id !== event.resident_id || superseded.has(event.corrects)) {
        throw lengthError('LENGTH_LEDGER_UNAVAILABLE', 503);
      }
      superseded.add(event.corrects);
      root = roots.get(event.corrects);
      leaves.delete(leafKey(prior));
    }

    if (leaves.has(leafKey(event))) {
      throw lengthError('LENGTH_LEDGER_UNAVAILABLE', 503);
    }

    leaves.set(leafKey(event), event.record_id);
    roots.set(event.record_id, root);
    byId.set(event.record_id, event);
  }

  if (residentId === null) {
    return { records: [], items: [] };
  }

  const records = events
    .filter(row => row.resident_id === residentId)
    .map(row => ({
      ...row,
      effective: !superseded.has(row.record_id),
      root_record_id: roots.get(row.record_id)
    }));

  const items = records
    .filter(row => row.effective)
    .sort((a, b) => `${a.measured_date}:${a.record_id}`.localeCompare(`${b.measured_date}:${b.record_id}`));

  return { records, items };
}

const CSV_FIELDS = [
  'record_id',
  'root_record_id',
  'corrects',
  'effective',
  'terrarium_id',
  'resident_id',
  'measurement_type',
  'measurement_label',
  'series_key',
  'source_value',
  'source_unit',
  'millimetres',
  'measured_date',
  'entered_at',
  'context_epoch',
  'note'
];

function lengthCsvCell(value) {
  const text = value == null ? '' : String(value);
  const safe = /^[\s\u0000-\u001f]*[=+\-@]/.test(text) || /^[\t\r\n]/.test(text) ? `'${text}` : text;
  return `"${safe.replace(/"/g, '""')}"`;
}

function residentLengthsCsv(records) {
  return [
    CSV_FIELDS.concat(['actor_kind', 'actor_label']).join(','),
    ...records.map(row =>
      [
        ...CSV_FIELDS.map(key => row[key]),
        row.actor.kind,
        row.actor.label
      ].map(lengthCsvCell).join(',')
    )
  ].join('\r\n') + '\r\n';
}

module.exports = {
  LENGTH_RECORD_ID,
  LENGTH_SUBJECT_ID,
  validateLengthEvent,
  readLengthEvents,
  projectResidentLengths,
  residentLengthsCsv
};
