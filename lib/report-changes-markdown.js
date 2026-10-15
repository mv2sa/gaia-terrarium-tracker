'use strict';

const { escapeMarkdownLine, escapeTableCell } = require('./data-report-period');
const {
  reportNumber,
  reportDuration,
  formatTemperature,
  formatHumidity,
  resolveEventValue
} = require('./report-presentation');

function safeTableCell(str) {
  if (str === null || str === undefined) return '';
  // Protect literal inequalities (<, >) from escapeTableCell's HTML tag stripping
  const protectedStr = String(str).replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return escapeTableCell(protectedStr);
}

function formatEndpointSummary(endpoint, metric, temperatureUnit) {
  if (!endpoint || !Number.isFinite(endpoint.value)) return '—';
  const isTemp = metric === 'temp_c';
  const val = isTemp ? formatTemperature(endpoint.value, temperatureUnit) : formatHumidity(endpoint.value);
  const n = endpoint.n ?? 0;
  const cov = Number.isFinite(endpoint.coverage_pct)
    ? `${reportNumber(endpoint.coverage_pct, { thresholds: [0, 100] })}% cov`
    : '— cov';
  const supp = Number.isFinite(endpoint.supported_ms) ? reportDuration(endpoint.supported_ms) : '—';
  const dur = Number.isFinite(endpoint.duration_ms) ? reportDuration(endpoint.duration_ms) : '—';
  return `${val} (n=${n}, ${cov}, ${supp}/${dur})`;
}

function formatEndpointDate(endpoint) {
  if (!endpoint || !endpoint.date) return '—';
  if (!endpoint.partial_date) return endpoint.date;
  if (Number.isFinite(endpoint.start_ms) && Number.isFinite(endpoint.end_ms)) {
    const startIso = new Date(endpoint.start_ms).toISOString();
    const endIso = new Date(endpoint.end_ms).toISOString();
    return `${endpoint.date} (${startIso} to ${endIso})`;
  }
  return `${endpoint.date} (partial)`;
}

function formatComparisonsTable(comparisons, options = {}) {
  const temperatureUnit = options.temperatureUnit || 'c';
  let md = '| Series | Metric | Continuity | Expected Dates | Complete Dates | From Date | From Mean | To Date | To Mean | Change | Status |\n';
  md += '|---|---|---|---|---|---|---|---|---|---|---|\n';

  const rows = Array.isArray(comparisons) ? comparisons : [];
  for (const row of rows) {
    const series = safeTableCell(row.name || row.series_id || 'unknown');
    const isTemp = row.metric === 'temp_c';
    const metric = isTemp ? (temperatureUnit === 'f' ? 'Air temp (°F)' : 'Air temp (°C)') : 'Relative humidity';
    const continuity = safeTableCell(row.continuity || 'unknown');
    const expected = safeTableCell(String(row.expected_complete_dates ?? '—'));
    const complete = safeTableCell(String(row.comparable_complete_dates ?? '—'));

    const fromDate = safeTableCell(formatEndpointDate(row.from));
    const fromMean = safeTableCell(formatEndpointSummary(row.from, row.metric, temperatureUnit));

    const toDate = safeTableCell(formatEndpointDate(row.to));
    const toMean = safeTableCell(formatEndpointSummary(row.to, row.metric, temperatureUnit));

    let change = '—';
    let status = 'Available';
    if (row.status === 'available' && Number.isFinite(row.delta)) {
      change = isTemp
        ? formatTemperature(row.delta, temperatureUnit, { delta: true, signed: true })
        : formatHumidity(row.delta, { delta: true, signed: true });
      if (row.coverage_limited) {
        status = 'Available (limited coverage)';
      }
    } else {
      const reason = row.reason || row.continuity || 'unavailable';
      if (row.coverage_limited && row.status === 'unavailable') {
        status = `Unavailable (${safeTableCell(reason)}, limited coverage)`;
      } else {
        status = `Unavailable (${safeTableCell(reason)})`;
      }
    }

    md += `| ${series} | ${metric} | ${continuity} | ${expected} | ${complete} | ${fromDate} | ${fromMean} | ${toDate} | ${toMean} | ${safeTableCell(change)} | ${status} |\n`;
  }

  const hasLimitedCoverage = rows.some(r => r.coverage_limited);
  let note = '';
  if (hasLimitedCoverage) {
    note = '> Note: Limited temporal coverage means measurements cover only part of the report period, or date windows are clipped or sparsely measured.\n\n';
  }

  return md + '\n' + note;
}

function formatClimateComparisonsMarkdown(climate, options = {}) {
  if (!climate || climate.status === 'not_included') {
    const reason = climate?.reason ? ` (${escapeMarkdownLine(climate.reason)})` : '';
    return `- *Climate comparisons not included${reason}.*\n\n`;
  }
  if (climate.status === 'not_measured') {
    const reason = climate.reason ? ` (${escapeMarkdownLine(climate.reason)})` : '';
    return `- *Climate comparisons not measured${reason}.*\n\n`;
  }
  if (climate.status === 'empty') {
    return '- *No sensor readings in this range to compare.*\n\n';
  }

  const comparisons = Array.isArray(climate.comparisons) ? climate.comparisons : [];
  if (climate.status === 'unavailable' && comparisons.length === 0) {
    const reason = climate.reason ? ` (${escapeMarkdownLine(climate.reason)})` : '';
    return `- *Climate comparisons unavailable${reason}.*\n\n`;
  }

  return '### Sensor Climate Comparisons\n\n' + formatComparisonsTable(comparisons, options);
}

function formatReferenceComparisonsMarkdown(reference, options = {}) {
  if (!reference || reference.status === 'not_included') {
    const reason = reference?.reason ? ` (${escapeMarkdownLine(reference.reason)})` : '';
    return `- *Room reference comparisons not included${reason}.*\n\n`;
  }
  if (reference.status === 'not_measured') {
    const reason = reference.reason ? ` (${escapeMarkdownLine(reference.reason)})` : '';
    return `- *Room reference comparisons not measured${reason}.*\n\n`;
  }

  let md = '### Room Reference (Ambient) Comparisons\n\n';
  if (reference.source_name || reference.source_id) {
    md += `**Source:** ${escapeMarkdownLine(reference.source_name || reference.source_id)}\n\n`;
  }

  const comparisons = Array.isArray(reference.comparisons) ? reference.comparisons : [];
  if (reference.status === 'unavailable' && comparisons.length === 0) {
    const reason = reference.reason ? ` (${escapeMarkdownLine(reference.reason)})` : '';
    return md + `- *Room reference comparisons unavailable${reason}.*\n\n`;
  }
  if (reference.status === 'empty') {
    return md + '- *No room reference readings in this range to compare.*\n\n';
  }

  return md + formatComparisonsTable(comparisons, options);
}

function formatProvenanceBlock(provenance) {
  if (!provenance || typeof provenance !== 'object') return '';
  const source = escapeMarkdownLine(provenance.source || 'enclosure_change_log');
  const limit = provenance.retention_limit ?? 100;
  const retained = provenance.retained_count ?? 0;
  const excluded = provenance.excluded_count ?? 0;
  const invalid = provenance.invalid_timestamp_count ?? 0;
  const completeness = escapeMarkdownLine(provenance.history_completeness || 'unknown');
  return `> Provenance: source ${source}, limit ${limit}, retained ${retained}, excluded ${excluded}, invalid timestamps ${invalid}, completeness ${completeness}.\n\n`;
}

function formatConfigurationChangesMarkdown(configuration, options = {}) {
  if (!configuration || configuration.status === 'not_included') {
    const reason = configuration?.reason ? ` (${escapeMarkdownLine(configuration.reason)})` : '';
    return `- *Configuration change events not included${reason}.*\n\n`;
  }
  if (configuration.status === 'unavailable') {
    const reason = configuration.reason ? ` (${escapeMarkdownLine(configuration.reason)})` : '';
    return `- *Configuration change events unavailable${reason}.*\n\n` + formatProvenanceBlock(configuration.provenance);
  }
  if (configuration.status === 'empty') {
    return '- *No retained configuration changes recorded in this range.*\n\n' + formatProvenanceBlock(configuration.provenance);
  }

  let md = '### Configuration & Baseline Changes\n\n';
  md += '| Timestamp | Category | Field | Action | Change | Summary |\n';
  md += '|---|---|---|---|---|---|\n';

  const events = Array.isArray(configuration.events) ? configuration.events : [];
  for (const event of events) {
    const ts = safeTableCell(event.timestamp || 'unknown');
    const category = safeTableCell(event.category || 'general');
    const field = safeTableCell(event.field || 'unknown');
    const action = safeTableCell(event.action || 'changed');

    // Authoritative event value resolution: state/availability first, suppressing contradictory hints
    const oldResolved = resolveEventValue(event, 'old', options);
    const newResolved = resolveEventValue(event, 'new', options);

    const changeCell = safeTableCell(`${oldResolved.display} → ${newResolved.display}`);
    const summary = safeTableCell(event.summary || '');

    md += `| ${ts} | ${category} | ${field} | ${action} | ${changeCell} | ${summary} |\n`;
  }
  md += '\n';

  md += formatProvenanceBlock(configuration.provenance);

  return md;
}

function renderReportChangesMarkdown(changes, options = {}) {
  if (!changes || typeof changes !== 'object') return '';
  let md = '## 🔄 Environmental & Configuration Changes\n\n';
  md += formatClimateComparisonsMarkdown(changes.climate, options);
  md += formatReferenceComparisonsMarkdown(changes.reference, options);
  md += formatConfigurationChangesMarkdown(changes.configuration, options);
  return md;
}

module.exports = {
  safeTableCell,
  formatEndpointSummary,
  formatComparisonsTable,
  formatClimateComparisonsMarkdown,
  formatReferenceComparisonsMarkdown,
  formatConfigurationChangesMarkdown,
  renderReportChangesMarkdown
};
