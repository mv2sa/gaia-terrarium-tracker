'use strict';

const { weeklyPeriods } = require('./weekly-report-periods');
const { escapeReportTableCell } = require('./data-report-period');
const { reportNumber, formatTemperature, formatHumidity } = require('./report-presentation');
const { validateReport } = require('./report-response-validation');
const { SECTION_META } = require('./report-model');
const { sanitizeMarkdownInline } = require('./sensor-report-series');

const labels = { current: 'Report week', previous_week: 'Previous week', previous_month: 'One month ago', previous_3_months: 'Three months ago' };
const sensorSections = Object.fromEntries(SECTION_META.map(([key]) => [key, String(key === 'sensors')]));

function summarizeMetric(metric, durationMs) {
  if (!metric) return { mean: null, samples: 0, coverage_pct: null };
  const stats = metric.sample_stats;
  const covered = metric.duration.known_duration_ms;
  return {
    mean: stats.mean,
    samples: stats.count,
    coverage_pct: metric.duration.available && Number.isFinite(covered) ? 100 * covered / durationMs : null
  };
}

function summarizePeriod(range, report) {
  const { period, telemetry } = report;
  const selected = telemetry?.summary.windows.find(item => item.window.mode === 'selected_period');
  const evidence = telemetry?.details?.evidence?.windows?.find(item => item.window.mode === 'selected_period');
  if (period.startDate !== range.startDate || period.endDate !== range.endDate || period.finalDatePartial ||
      (selected && (selected.window.start_ms !== period.startMs || selected.window.end_ms !== period.endMs))) {
    throw new Error('Weekly evidence covers a different period.');
  }
  const status = telemetry?.summary.history_status || 'unavailable';
  const recorded = status === 'ok' || status === 'partial' ? selected?.probes || [] : [];
  const probes = recorded.map(probe => ({
    label: probe.recorded_label || probe.name,
    series_id: probe.series_id,
    temp_c: summarizeMetric(probe.metrics.temp_c, period.endMs - period.startMs),
    humidity_pct: summarizeMetric(probe.metrics.humidity_pct, period.endMs - period.startMs)
  }));
  return { ...range, status, probes, coverage_gap_provenance: evidence?.coverage_gap_provenance || [] };
}

function formatMetric(metric, formattedMean) {
  if (!metric.samples) return 'No readings';
  const coverage = metric.coverage_pct === null ? 'coverage unknown' : `${reportNumber(metric.coverage_pct, { thresholds: [0, 100] })}% coverage`;
  return `${formattedMean} (${metric.samples} ${metric.samples === 1 ? 'sample' : 'samples'}, ${coverage})`;
}

function comparisonMarkdown(periods, unit) {
  const lines = ['## Weekly climate comparisons', '', 'Sample means by recorded probe label. Coverage is measured against each full seven-day period.', ''];
  for (const period of periods) {
    lines.push(`### ${labels[period.key]} · ${period.startDate} to ${period.endDate}`, '');
    if (period.status === 'partial') lines.push('Some retained sensor history could not be read.', '');
    if (period.probes.length) {
      lines.push('| Probe | Temperature | Humidity |', '| --- | --- | --- |');
      for (const probe of period.probes) {
        lines.push(`| ${escapeReportTableCell(probe.label)} | ${formatMetric(probe.temp_c, formatTemperature(probe.temp_c.mean, unit))} | ${formatMetric(probe.humidity_pct, formatHumidity(probe.humidity_pct.mean))} |`);
      }
    } else {
      lines.push(period.status === 'unavailable' ? 'Sensor history unavailable.' : period.status === 'not_applicable' ? 'Sensor monitoring is not configured.' : 'No recorded probe readings.');
    }
    if (period.coverage_gap_provenance.length) lines.push('');
    for (const gap of period.coverage_gap_provenance) {
      const when = gap.first_at === gap.last_at ? gap.first_at : `${gap.first_at} to ${gap.last_at}`;
      lines.push(`- Instrumentation gap · ${sanitizeMarkdownInline(gap.reason)} · ${gap.count} ${gap.count === 1 ? 'marker' : 'markers'} · ${when}`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

async function compileWeeklyReport({ saturday, scope, timezone, compile }) {
  const periods = [];
  let current;
  for (const range of weeklyPeriods(saturday)) {
    const sections = range.key === 'current' ? { notes: 'false' } : sensorSections;
    const result = await compile({ ...sections, startDate: range.startDate, endDate: range.endDate });
    if (result.status >= 400) throw Object.assign(new Error('Weekly report calculation failed.'), { code: result.body?.code });
    const report = validateReport(result.body, scope);
    if (report.period.timezone !== timezone) throw new Error('Weekly report timezone changed.');
    periods.push(summarizePeriod(range, report));
    if (range.key === 'current') current = result.body;
  }
  current.weekly = { saturday, periods };
  current.markdown += '\n\n' + comparisonMarkdown(periods, current.temperature_unit);
  return { body: current };
}

function validMetric(metric) {
  return metric && Number.isSafeInteger(metric.samples) && metric.samples >= 0 &&
    (metric.samples ? Number.isFinite(metric.mean) : metric.mean === null) &&
    (metric.coverage_pct === null || (Number.isFinite(metric.coverage_pct) && metric.coverage_pct >= 0 && metric.coverage_pct <= 100));
}

function validGaps(gaps) {
  return gaps === undefined || (Array.isArray(gaps) && gaps.every(gap => typeof gap?.reason === 'string' && gap.reason.trim() &&
    Number.isSafeInteger(gap.count) && gap.count > 0 && typeof gap.first_at === 'string' && typeof gap.last_at === 'string' &&
    Date.parse(gap.first_at) <= Date.parse(gap.last_at)));
}

function validateWeeklyEvidence(report, saturday) {
  const weekly = report.weekly;
  const expected = weeklyPeriods(saturday);
  const matches = (item, range) => item?.key === range.key && item.startDate === range.startDate && item.endDate === range.endDate &&
    ['ok', 'partial', 'unavailable', 'not_applicable', 'no_rows'].includes(item.status) && validGaps(item.coverage_gap_provenance) && Array.isArray(item.probes) &&
    item.probes.every(probe => typeof probe?.label === 'string' && probe.label.length && typeof probe.series_id === 'string' &&
      probe.series_id.length && validMetric(probe.temp_c) && validMetric(probe.humidity_pct));
  if (weekly?.saturday !== saturday || report.period.startDate !== expected[0].startDate || report.period.endDate !== expected[0].endDate ||
      report.period.finalDatePartial || !Array.isArray(weekly.periods) || weekly.periods.length !== expected.length ||
      !expected.every((range, index) => matches(weekly.periods[index], range))) {
    throw Object.assign(new Error('Invalid weekly evidence.'), { code: 'REPORT_VALIDATION_FAILED' });
  }
}

module.exports = { compileWeeklyReport, validateWeeklyEvidence };
