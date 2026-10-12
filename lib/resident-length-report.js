'use strict';

const path = require('path');
const { createResidentCareStorage } = require('./resident-care-storage');
const { readLengthEvents, projectResidentLengths } = require('./resident-length-ledger');
const { isDateInRange } = require('./data-report-period');

function escapeReportTableCell(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/\\/g, '\\\\')
    .replace(/\|/g, '\\|')
    .replace(/!/g, '\\!')
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)')
    .replace(/`/g, '\\`')
    .replace(/\*/g, '\\*')
    .replace(/_/g, '\\_')
    .replace(/~/g, '\\~')
    .replace(/</g, '\\<')
    .replace(/>/g, '\\>')
    .replace(/&/g, '\\&')
    .replace(/#/g, '\\#')
    .replace(/:(?=\/\/)/g, '\\:')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function formatMeasurement(row) {
  if (row.measurement_type === 'svl') return 'SVL';
  if (row.measurement_type === 'total') return 'Total length';
  if (row.measurement_type === 'other') return row.measurement_label || 'Other';
  return row.measurement_type || 'Unknown';
}

function residentLengthsReport(careDir, terrariumId, period, options = {}) {
  const heading = '## 📏 Resident Length History\n\n';
  const parentDir = path.dirname(careDir);
  const fsImpl = options.fs || require('fs');
  const logger = options.logger;
  const storage = createResidentCareStorage({
    fs: fsImpl,
    path,
    ledgerFilename: 'resident-lengths.jsonl',
    preferenceFilename: 'resident-length-preferences.json',
    prefix: 'LENGTH'
  });

  let bytes;
  try {
    bytes = storage.read({ notesDir: parentDir }, 'resident-lengths.jsonl');
  } catch (err) {
    if (typeof logger?.error === 'function') {
      logger.error('Error reading resident lengths for report:', err);
    }
    return {
      records: [], skipped_lines: 0, unavailable: true, reason: 'source_unavailable',
      markdown: `${heading}*Resident lengths could not be loaded.*\n\n`
    };
  }

  if (!bytes?.length) {
    return { records: [], skipped_lines: 0, unavailable: false, reason: null, markdown: `${heading}*No length measurements recorded within the selected local dates.*\n\n` };
  }

  let events, skippedLines;
  try {
    const parsed = readLengthEvents(bytes);
    events = parsed.events;
    skippedLines = parsed.skippedLines;
    projectResidentLengths(events, terrariumId, null);
  } catch (err) {
    if (typeof logger?.error === 'function') {
      logger.error('Error reading resident lengths for report:', err);
    }
    return {
      records: [], skipped_lines: 0, unavailable: true, reason: 'source_unavailable',
      markdown: `${heading}*Resident lengths could not be loaded.*\n\n`
    };
  }

  if (!events.length) {
    if (skippedLines > 0) {
      const linePhrase = skippedLines === 1 ? '1 unparseable line was' : `${skippedLines} unparseable lines were`;
      return { records: [], skipped_lines: skippedLines, unavailable: false, reason: null, markdown: `${heading}*${linePhrase} skipped in the length ledger, with no valid measurements recorded.*\n\n` };
    }
    return { records: [], skipped_lines: skippedLines, unavailable: false, reason: null, markdown: `${heading}*No length measurements recorded within the selected local dates.*\n\n` };
  }

  const inRangeEvents = events.filter(e => isDateInRange(e.measured_date, period.startDate, period.endDate));

  if (!inRangeEvents.length) {
    if (skippedLines > 0) {
      const linePhrase = skippedLines === 1 ? '1 unparseable line was' : `${skippedLines} unparseable lines were`;
      return { records: [], skipped_lines: skippedLines, unavailable: false, reason: null, markdown: `${heading}*No length measurements recorded within the selected local dates (${linePhrase} skipped).*\n\n` };
    }
    return { records: [], skipped_lines: skippedLines, unavailable: false, reason: null, markdown: `${heading}*No length measurements recorded within the selected local dates.*\n\n` };
  }

  inRangeEvents.sort((a, b) => `${b.measured_date}:${b.record_id}`.localeCompare(`${a.measured_date}:${a.record_id}`));

  const supersededIds = new Set(events.map(e => e.corrects).filter(Boolean));
  const records = inRangeEvents.map(row => ({
    measured_date: row.measured_date,
    resident_id: row.resident_id,
    record_id: row.record_id,
    measurement_type: row.measurement_type,
    measurement_label: row.measurement_label || null,
    source_value: row.source_value,
    source_unit: row.source_unit,
    millimetres: row.millimetres,
    entered_at: row.entered_at,
    note: row.note,
    corrects: row.corrects,
    status: supersededIds.has(row.record_id) ? 'superseded' : (row.corrects ? 'correction' : 'recorded')
  }));
  let md = heading;
  md += '| Date | Resident | Measurement | Entered | Millimetres | Note | Status |\n';
  md += '|---|---|---|---|---|---|---|\n';
  for (const row of records) {
    const date = escapeReportTableCell(row.measured_date);
    const resident = escapeReportTableCell(row.resident_id);
    const measurement = escapeReportTableCell(formatMeasurement(row));
    const entered = escapeReportTableCell(`${row.source_value} ${row.source_unit}`);
    const millimetres = escapeReportTableCell(`${row.millimetres} mm`);
    const note = escapeReportTableCell(row.note) || '—';
    const status = escapeReportTableCell(row.status === 'superseded' ? 'Superseded' : (row.status === 'correction' ? 'Correction' : 'Recorded'));
    md += `| ${date} | ${resident} | ${measurement} | ${entered} | ${millimetres} | ${note} | ${status} |\n`;
  }
  md += '\n';

  if (skippedLines > 0) {
    const linePhrase = skippedLines === 1 ? '1 unparseable line was' : `${skippedLines} unparseable lines were`;
    md += `*${linePhrase} skipped in the length ledger.*\n\n`;
  }

  return { records, skipped_lines: skippedLines, unavailable: false, reason: null, markdown: md };
}

function residentLengthsMarkdown(careDir, terrariumId, period, options = {}) {
  return residentLengthsReport(careDir, terrariumId, period, options).markdown;
}

module.exports = {
  formatMeasurement,
  residentLengthsReport,
  residentLengthsMarkdown,
  escapeReportTableCell
};
