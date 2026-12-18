'use strict';

const { readWeightEvents, projectResidentWeights } = require('./resident-weight-ledger');
const { readWeightFile } = require('./resident-weight-storage');
const { escapeTableCell, isDateInRange } = require('./data-report-period');

const heading = '## ⚖️ Resident Weight History\n\n';
const labels = { current: 'Current', correction: 'Correction', superseded: 'Superseded' };
const knownErrors = new Set(['WEIGHT_PATH_UNSAFE', 'WEIGHT_READ_LIMIT', 'WEIGHT_LINE_LIMIT',
  'WEIGHT_LEDGER_UNAVAILABLE', 'WEIGHT_LEDGER_CHANGED', 'EACCES', 'EIO']);

function weightRecords(bytes, terrariumId, period) {
  const { events, skippedLines } = readWeightEvents(bytes);
  // Validate all links before filtering. A null resident matches no valid row,
  // so the canonical projection need not copy or sort any resident's history.
  projectResidentWeights(events, terrariumId, null);
  const superseded = new Set();
  for (const row of events) if (row.corrects) superseded.add(row.corrects);
  const records = events.filter(row => isDateInRange(row.measured_date, period.startDate, period.endDate))
    .map(({ measured_date, resident_id, record_id, source_value, source_unit, grams, entered_at, note, corrects }) => ({
      measured_date, resident_id, record_id, source_value, source_unit, grams, entered_at, note, corrects,
      status: superseded.has(record_id) ? 'superseded' : corrects ? 'correction' : 'current'
    }));
  return { records, skippedLines };
}

function renderWeights(records, skippedLines) {
  let md = heading;
  if (skippedLines) {
    const count = skippedLines === 1 ? '1 line was' : `${skippedLines} lines were`;
    md += `*${count} skipped in the weight ledger. Status reflects readable records only.*\n\n`;
  }
  if (!records.length) return md + (skippedLines
    ? '*No readable weight measurements within the selected local dates.*\n\n'
    : '*No weight measurements recorded within the selected local dates.*\n\n');
  md += '| Date | Resident | Entered Weight | Grams | Note | Status |\n|---|---|---|---|---|---|\n';
  const sorted = [...records].sort((a, b) => `${b.measured_date}:${b.record_id}`.localeCompare(`${a.measured_date}:${a.record_id}`));
  for (const row of sorted) {
    const cells = [row.measured_date, row.resident_id, `${row.source_value} ${row.source_unit}`,
      `${row.grams} g`, row.note || '—', labels[row.status]];
    md += `| ${cells.map(cell => escapeTableCell(cell)).join(' | ')} |\n`;
  }
  return md + '\n';
}

function createResidentWeightsMarkdown({ fs, path, logger }) {
  return function residentWeightsMarkdown(careDir, terrariumId, period, section = null) {
    let records = [];
    let skippedLines = 0;
    let markdown;
    try {
      const bytes = readWeightFile(fs, path.join(careDir, 'resident-weights.jsonl'));
      ({ records, skippedLines } = weightRecords(bytes, terrariumId, period));
    } catch (error) {
      if (error.code !== 'ENOENT') {
        if (section) Object.assign(section, { unavailable: true, reason: 'source_unavailable' });
        logger.error('Error reading resident weights for report:', knownErrors.has(error.code) ? error.code : 'source_unavailable');
        markdown = heading + '*Resident weights could not be loaded.*\n\n';
      }
    }
    markdown ||= renderWeights(records, skippedLines);
    if (section) Object.assign(section, { records, markdown });
    return markdown;
  };
}

module.exports = { createResidentWeightsMarkdown };
