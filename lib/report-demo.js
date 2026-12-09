'use strict';

const { resolveDataReportPeriod } = require('./data-report-period');

const SECTIONS = Object.freeze([
  ['targets', 'Environmental targets'], ['schedules', 'Schedules'], ['residents', 'Residents'],
  ['profiles', 'Care profiles'], ['notes', 'Caretaker notes'], ['weights', 'Weight measurements'],
  ['lengths', 'Length measurements'], ['sensors', 'Sensor telemetry'], ['plants', 'Plants'],
  ['cleanup_crew', 'Cleanup crew'], ['substrate', 'Substrate']
]);

function sectionSelection(query, key) {
  const granular = SECTIONS.some(([name]) => Object.prototype.hasOwnProperty.call(query, name));
  if (granular) return query[key] !== 'false';
  if (['targets', 'schedules', 'residents', 'profiles', 'plants', 'cleanup_crew', 'substrate'].includes(key)) return query.baseline !== 'false';
  if (key === 'notes') return query.logs !== 'false';
  if (key === 'sensors') return query.telemetry !== 'false';
  return true;
}

function buildDemoReport(query = {}, now = () => new Date(), trustedScope = null) {
  const dateKeys = ['startDate', 'start', 'from'];
  const endKeys = ['endDate', 'end', 'to'];
  const start = dateKeys.map(key => query[key]).find(value => value !== undefined);
  const end = endKeys.map(key => query[key]).find(value => value !== undefined);
  const validDate = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
  if ((start !== undefined || end !== undefined) && (!validDate(start) || !validDate(end))) {
    return { status: 400, body: { error: 'Both valid start and end dates must be provided for a custom date range.', code: 'DATA_REPORT_RANGE_INVALID' } };
  }
  let period;
  try {
    period = resolveDataReportPeriod({ timeframe: query.timeframe, startDate: start, endDate: end, timezone: 'Etc/UTC', dateFactory: now });
  } catch (_) {
    return { status: 400, body: { error: 'The requested report range is invalid.', code: 'DATA_REPORT_RANGE_INVALID' } };
  }
  const temperatureUnit = (query.temperatureUnit || query.tempUnit) === 'f' ? 'f' : 'c';
  const syntheticRecords = {
    targets: [{ temperature_day: { min_c: 22, max_c: 26 }, humidity_day: { min_pct: 50, max_pct: 75 }, source: 'synthetic_demo_fixture' }],
    schedules: [{ main_lights: [{ start_time: '08:00', end_time: '20:00' }], source: 'synthetic_demo_fixture' }],
    residents: [{ id: 'synthetic-resident', name: 'Demo resident', species: 'Synthetic Abronia graminea', source: 'synthetic_demo_fixture' }],
    profiles: [],
    notes: [{ date: period.endDate, timestamp: period.instantIso, note: 'Synthetic demonstration note.' }],
    weights: [], lengths: [],
    sensors: [{ series_id: 'synthetic-probe', name: 'Demo probe', recorded_label: 'Demo probe', purpose: 'Synthetic local-air evidence', metadata_status: 'synthetic', timestamp: period.instantIso, temp_c: 24, humidity_pct: 62 }],
    plants: [{ name: 'Synthetic foliage', source: 'synthetic_demo_fixture' }],
    cleanup_crew: [{ name: 'Synthetic cleanup crew', source: 'synthetic_demo_fixture' }],
    substrate: [{ type: 'Synthetic substrate', source: 'synthetic_demo_fixture' }]
  };
  const sensorRecord = syntheticRecords.sensors[0];
  const displayTemperature = c => temperatureUnit === 'f' ? `${Math.round((c * 9 / 5 + 32) * 10) / 10} °F` : `${c.toFixed(1)} °C`;
  const reportWindow = {
    id: 'synthetic-selected-period', label: `${period.timeframe}-local-date synthetic period`, mode: 'selected_period',
    start_at: new Date(period.startMs).toISOString(), end_at: new Date(period.endMs).toISOString(),
    start_ms: period.startMs, end_ms: period.endMs, duration_ms: period.endMs - period.startMs,
    timezone: period.timezone, final_date_partial: period.finalDatePartial
  };
  const syntheticMetric = (metric, value, unit) => ({
    metric, sample_stats: { count: 1, mean: value, median: value, min: value, max: value, iqr: null },
    cadence: { available: false, reason: 'synthetic_fixture' },
    duration: { available: false, reason: 'synthetic_fixture', known_duration_ms: 0, coverage_ms: 0, coverage_pct: 0, unknown_ms: reportWindow.duration_ms },
    first_sample: { timestamp: period.instantIso, ts_ms: period.endMs, value },
    last_sample: { timestamp: period.instantIso, ts_ms: period.endMs, value },
    unit
  });
  const sensorSeries = {
    series_id: 'synthetic-probe', name: 'Demo probe', purpose: 'Synthetic local-air evidence',
    recorded_label: 'Demo probe', metadata_status: 'synthetic',
    metrics: { temp_c: syntheticMetric('temp_c', sensorRecord.temp_c, 'c'), humidity_pct: syntheticMetric('humidity_pct', sensorRecord.humidity_pct, 'pct') }
  };
  const evidenceWindow = {
    window: reportWindow,
    schedule: { available: true, reason: null, photoperiod_hours: 12, night_hours: 12, intervals: [] },
    coverage_gap_provenance: [], series: [sensorSeries],
    daily_consistency: { status: 'synthetic_fixture', probes: [] }
  };
  const telemetryMarkdown = `### Sensor telemetry\n\n- ${sensorRecord.name} captured at ${sensorRecord.timestamp}: ${displayTemperature(sensorRecord.temp_c)}, ${sensorRecord.humidity_pct}% RH.\n- Synthetic ${period.timeframe}-local-date window: ${reportWindow.start_at} to ${reportWindow.end_at} (${Math.round(reportWindow.duration_ms / 3600000)} elapsed hours).\n- No live sensor connection or historical schedule claim was used.\n\n`;
  const sections = SECTIONS.map(([key, label]) => {
    const selected = sectionSelection(query, key);
    const records = selected ? syntheticRecords[key] : [];
    const unmeasured = ['weights', 'lengths'].includes(key);
    const state = !selected ? 'not_included' : unmeasured ? 'not_measured' : records.length ? 'included' : 'empty';
    const reason = !selected ? 'deselected' : unmeasured ? 'no_demo_measurement' : records.length ? null : 'no_records';
    const markdown = !selected ? '' : key === 'sensors'
      ? telemetryMarkdown
      : records.length
        ? `### ${label}\n\n${records.map(record => `- ${JSON.stringify(record)}\n`).join('')}\n`
        : `### ${label}\n\nNo synthetic ${label.toLowerCase()} records are available.\n\n`;
    return { key, label, state, reason, records, markdown };
  });
  const sensorsSelected = sectionSelection(query, 'sensors');
  const telemetry = sensorsSelected ? {
    summary: {
      source: 'arcadia_demo_simulator', synthetic: true, history_status: 'ok', latest_status: 'ok', probe_count: 1,
      temperature_unit: temperatureUnit,
      windows: [{ window: reportWindow, schedule: evidenceWindow.schedule, probes: [{
        series_id: sensorSeries.series_id, name: sensorSeries.name, purpose: sensorSeries.purpose,
        recorded_label: sensorSeries.recorded_label,
        metrics: Object.fromEntries(Object.entries(sensorSeries.metrics).map(([metric, evidence]) => [metric, {
          sample_count: evidence.sample_stats.count, sample_stats: evidence.sample_stats,
          cadence: evidence.cadence, duration: evidence.duration, first: evidence.first_sample, latest: evidence.last_sample
        }]))
      }] }]
    },
    details: {
      source: 'arcadia_demo_simulator', synthetic: true,
      history: { source: 'synthetic_fixture', status: 'ok', error_code: null, diagnostics: [] },
      latest: { status: 'ok', captured_at: sensorRecord.timestamp, heater_active: false, readings: [{ ...sensorRecord, purpose: 'Synthetic local-air evidence', metadata_status: 'synthetic' }] },
      descriptors: [sensorSeries],
      evidence: { contract_version: 'sensor-telemetry-evidence-v1', as_of: period.instantIso, timezone: period.timezone, status: { history: 'available', series: 'ok' }, source_exclusion_provenance: [], windows: [evidenceWindow] },
      event_response: { status: 'synthetic_fixture', windows: [{ status: 'synthetic_fixture', window: reportWindow }], scheduleChanges: [] }
    }
  } : undefined;
  const scopeId = (trustedScope && typeof trustedScope.id === 'string' && trustedScope.id.trim())
    ? trustedScope.id.trim()
    : 'demo-arcadia';
  const scopeName = 'Arcadia';
  const scopeKind = 'enclosure';
  const enclosureTitle = 'Arcadia (Demo)';

  const markdown = `# 📋 Data Report\n\nGenerated on: ${period.generatedOn}\nEnclosure: ${enclosureTitle}\nTimeframe: ${period.timeframe} local dates (${period.startDate} to ${period.endDate} [${period.timezone}]${period.finalDatePartial ? ', final date partial through report instant' : ''})\n\n> Synthetic Demo evidence only. No real enclosure, history, Pi, provider, or private root was accessed.\n\n${sections.map(section => section.markdown).join('')}`;
  return { body: {
    contract_version: 'keeper-report-v1',
    scope: { id: scopeId, name: scopeName, kind: scopeKind },
    period,
    temperature_unit: temperatureUnit,
    sections,
    ...(telemetry ? { telemetry } : {}),
    markdown
  } };
}

module.exports = { buildDemoReport };
