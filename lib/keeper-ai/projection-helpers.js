'use strict';

const { stripNoteFields } = require('./redaction');

const MAX_RECORDS_PER_SECTION = 50;

function deepFreeze(obj, seen = new WeakSet()) {
  if (obj === null || typeof obj !== 'object') return obj;
  if (seen.has(obj)) return obj;
  seen.add(obj);

  Object.freeze(obj);
  for (const val of Object.values(obj)) {
    if (val !== null && typeof val === 'object') {
      deepFreeze(val, seen);
    }
  }
  return obj;
}

function deepCloneJsonSafe(val, seen = new WeakSet()) {
  if (val === null || typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
    return val;
  }
  if (typeof val !== 'object') {
    return String(val);
  }
  if (seen.has(val)) {
    return undefined;
  }
  seen.add(val);

  if (Array.isArray(val)) {
    const arr = [];
    for (const item of val) {
      const cloned = deepCloneJsonSafe(item, seen);
      if (cloned !== undefined) arr.push(cloned);
    }
    seen.delete(val);
    return arr;
  }

  const out = {};
  for (const [k, v] of Object.entries(val)) {
    const cloned = deepCloneJsonSafe(v, seen);
    if (cloned !== undefined) {
      out[k] = cloned;
    }
  }
  seen.delete(val);
  return out;
}

function formatTargetRange(targetObj, defaultUnit = '') {
  if (!targetObj || typeof targetObj !== 'object') return String(targetObj);
  const min = targetObj.min_c ?? targetObj.min_pct ?? targetObj.min;
  const max = targetObj.max_c ?? targetObj.max_pct ?? targetObj.max;
  const unit = targetObj.min_c !== undefined || targetObj.max_c !== undefined ? '°C'
    : targetObj.min_pct !== undefined || targetObj.max_pct !== undefined ? '%'
    : defaultUnit;

  if (min !== undefined && max !== undefined) {
    return `${min}${unit} - ${max}${unit}`;
  }
  if (min !== undefined) {
    return `>= ${min}${unit}`;
  }
  if (max !== undefined) {
    return `<= ${max}${unit}`;
  }
  if (targetObj.target !== undefined) {
    return `${targetObj.target}${unit}`;
  }
  const parts = [];
  for (const [k, v] of Object.entries(targetObj)) {
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      parts.push(`${k}: ${v}`);
    }
  }
  return parts.join(', ');
}

function formatTargetRecord(record) {
  const parts = [];
  if (record.temperature_day) {
    parts.push(`Day temperature: ${formatTargetRange(record.temperature_day, '°C')}`);
  }
  if (record.temperature_night) {
    parts.push(`Night temperature: ${formatTargetRange(record.temperature_night, '°C')}`);
  }
  if (record.temperature_basking || record.basking) {
    parts.push(`Basking temperature: ${formatTargetRange(record.temperature_basking || record.basking, '°C')}`);
  }
  if (record.humidity_day) {
    parts.push(`Day humidity: ${formatTargetRange(record.humidity_day, '%')}`);
  }
  if (record.humidity_night) {
    parts.push(`Night humidity: ${formatTargetRange(record.humidity_night, '%')}`);
  }
  if (record.humidity) {
    parts.push(`Humidity: ${formatTargetRange(record.humidity, '%')}`);
  }
  if (record.min_pct !== undefined || record.max_pct !== undefined) {
    parts.push(`Humidity range: ${record.min_pct ?? 'N/A'}% - ${record.max_pct ?? 'N/A'}%`);
  }
  if (record.source) {
    parts.push(`Source: ${record.source}`);
  }

  // Preserve other nested target records without dropping
  for (const [k, v] of Object.entries(record)) {
    if (['temperature_day', 'temperature_night', 'temperature_basking', 'basking', 'humidity_day', 'humidity_night', 'humidity', 'source', 'min_pct', 'max_pct'].includes(k)) continue;
    if (typeof v === 'object' && v !== null) {
      parts.push(`${k}: ${formatTargetRange(v)}`);
    } else if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      parts.push(`${k}: ${v}`);
    }
  }

  return parts;
}

function formatRecordValue(rawRecord, { includeNotes = false } = {}) {
  if (rawRecord === null || rawRecord === undefined) return '';
  if (typeof rawRecord === 'string') return rawRecord;
  if (typeof rawRecord === 'number' || typeof rawRecord === 'boolean') return String(rawRecord);

  const record = includeNotes ? rawRecord : stripNoteFields(rawRecord);

  const parts = [];

  // Check for nested environment targets first
  if (
    record.temperature_day ||
    record.temperature_night ||
    record.temperature_basking ||
    record.basking ||
    record.humidity_day ||
    record.humidity_night ||
    record.humidity ||
    record.min_pct !== undefined ||
    record.max_pct !== undefined
  ) {
    parts.push(...formatTargetRecord(record));
  }

  if (record.date) parts.push(`Date: ${record.date}`);
  if (record.measured_date && !parts.some(p => p.startsWith('Date:'))) parts.push(`Date: ${record.measured_date}`);
  if (record.timestamp) parts.push(`Time: ${record.timestamp}`);
  if (record.name) parts.push(`Name: ${record.name}`);
  if (record.resident) parts.push(`Resident: ${record.resident}`);
  if (record.resident_id) parts.push(`Resident ID: ${record.resident_id}`);
  if (record.gender) parts.push(`Gender: ${record.gender}`);
  if (record.weight_g !== undefined) parts.push(`Weight: ${record.weight_g}g`);
  if (record.length_mm !== undefined) parts.push(`Length: ${record.length_mm}mm`);

  if (includeNotes && (record.note || record.notes)) {
    const noteText = record.note || record.notes;
    parts.push(`Note: [UNTRUSTED CARETAKER NOTE: ${noteText}]`);
  }

  if (record.target || record.ideal) parts.push(`Target: ${record.target || record.ideal}`);
  if (record.min !== undefined && record.max !== undefined && !parts.some(p => p.startsWith('Range:'))) {
    parts.push(`Range: ${record.min} - ${record.max}`);
  }
  if (record.species) parts.push(`Species: ${record.species}`);
  if (record.label && !parts.some(p => p.startsWith('Name:'))) parts.push(`Label: ${record.label}`);
  if (record.value !== undefined && !parts.some(p => p.startsWith('Weight:') || p.startsWith('Length:'))) {
    parts.push(`Value: ${record.value}`);
  }

  if (record.schedules && typeof record.schedules === 'object') {
    const schedEntries = Object.entries(record.schedules).map(([k, v]) => {
      if (Array.isArray(v)) {
        const slots = v.map(slot => `${slot.start_time || 'start'}-${slot.end_time || 'end'}`).join(', ');
        return `${k}: [${slots}]`;
      }
      return `${k}: ${JSON.stringify(v)}`;
    });
    if (schedEntries.length) parts.push(`Schedules: ${schedEntries.join('; ')}`);
  }

  if (Array.isArray(record.hardware) && record.hardware.length) {
    const hwEntries = record.hardware.filter(c => c && typeof c === 'object').map(card => {
      const cardParts = [`${card.name || card.type || 'Hardware'} (${card.type || 'custom'}, mode=${card.mode || 'timer'})`];
      if (card.uvb_last_changed_date) cardParts.push(`UVB changed=${card.uvb_last_changed_date}`);
      if (Array.isArray(card.timers) && card.timers.length) {
        const slots = card.timers.map(t => `${t.start_time || 'start'}-${t.end_time || 'end'}`).join(', ');
        cardParts.push(`timers=[${slots}]`);
      }
      if (card.description) {
        cardParts.push(`notes=[Untrusted keeper hardware notes: ${card.description}]`);
      }
      return cardParts.join(' ');
    });
    if (hwEntries.length) parts.push(`Hardware: ${hwEntries.join('; ')}`);
  }

  if (record.enclosure && typeof record.enclosure === 'object') {
    if (record.enclosure.dimensions) parts.push(`Enclosure: ${record.enclosure.dimensions}`);
  }

  if (record.general_instructions) {
    parts.push(`General instructions: [Untrusted keeper profile: ${record.general_instructions}]`);
  }
  if (record.care_sheet) {
    parts.push(`Care sheet: [Untrusted keeper sheet: ${record.care_sheet}]`);
  }

  // Fallback to remaining top-level keys if nothing matched
  if (parts.length === 0) {
    for (const [k, v] of Object.entries(record)) {
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
        parts.push(`${k}: ${v}`);
      }
    }
  }

  return parts.join('; ');
}

function formatRecordLabel(sectionLabel, record, index) {
  if (record && typeof record === 'object') {
    if (record.label) return String(record.label);
    if (record.name) return String(record.name);
    if (record.date) return `${sectionLabel} (${record.date})`;
    if (record.measured_date) return `${sectionLabel} (${record.measured_date})`;
    if (record.timestamp) return `${sectionLabel} (${record.timestamp})`;
  }
  return `${sectionLabel} #${index + 1}`;
}

function extractRecordDate(record) {
  if (!record || typeof record !== 'object') return null;
  return record.date || record.measured_date || record.timestamp || null;
}

function compactSectionRecords(records, maxCount = MAX_RECORDS_PER_SECTION) {
  if (!Array.isArray(records)) {
    return {
      boundedRecords: [],
      omittedCount: 0,
      retainedDateBounds: null,
      omittedDateBounds: null,
      compactionOccurred: false
    };
  }

  const total = records.length;
  if (total <= maxCount) {
    const dates = records.map(extractRecordDate).filter(Boolean);
    const retainedDateBounds = dates.length ? `${dates[0]} to ${dates[dates.length - 1]}` : null;
    return {
      boundedRecords: records,
      omittedCount: 0,
      retainedDateBounds,
      omittedDateBounds: null,
      compactionOccurred: false
    };
  }

  const boundedRecords = records.slice(0, maxCount);
  const omittedRecords = records.slice(maxCount);
  const omittedCount = total - maxCount;

  const keptDates = boundedRecords.map(extractRecordDate).filter(Boolean);
  const retainedDateBounds = keptDates.length ? `${keptDates[0]} to ${keptDates[keptDates.length - 1]}` : null;

  const omittedDates = omittedRecords.map(extractRecordDate).filter(Boolean);
  const omittedDateBounds = omittedDates.length ? `${omittedDates[0]} to ${omittedDates[omittedDates.length - 1]}` : null;

  return {
    boundedRecords,
    omittedCount,
    retainedDateBounds,
    omittedDateBounds,
    compactionOccurred: true
  };
}

function sanitizeRecordForFact(record, { includeNotes = false } = {}) {
  const { copyEvidenceValue } = require('./evidence-value');
  return copyEvidenceValue(record, { includeNotes });
}

module.exports = {
  MAX_RECORDS_PER_SECTION,
  deepFreeze,
  deepCloneJsonSafe,
  formatTargetRange,
  formatTargetRecord,
  formatRecordValue,
  formatRecordLabel,
  extractRecordDate,
  compactSectionRecords,
  sanitizeRecordForFact
};
