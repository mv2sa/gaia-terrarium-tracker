'use strict';

const { validateReport, validateLatestRecord, assertJsonSafe } = require('../lib/report-response-validation');
const { validReport } = require('./report-latest-fixture');
const { buildDemoReport } = require('../lib/report-demo');

const scope = { id: 'fixture-enclosure', kind: 'enclosure' };
const errorCode = 'REPORT_RECORD_INVALID';

test('validates complete keeper report trees and preserves exact Markdown and hidden evidence', () => {
  const report = validReport();
  expect(validateReport(report, scope)).toBe(report);
  expect(report.markdown).toBe('# Report\r\n\nExact Markdown bytes 🐸\n');
  expect(report.telemetry.details.source_exclusion_provenance[0].hidden.count).toBe(2);
  expect(report.changes.configuration.events).toContainEqual(expect.objectContaining({ field: 'schedules.main_lights[0].start_time', action: 'added' }));
});

test.each([
  ['wrong report version', report => { report.contract_version = 'future-unknown'; }],
  ['wrong report scope', report => { report.scope.id = 'another-scope'; }],
  ['bad scope kind', report => { report.scope.kind = 'other'; }],
  ['empty Markdown', report => { report.markdown = ''; }],
  ['bad unit', report => { report.temperature_unit = 'kelvin'; }],
  ['bad period timeframe', report => { report.period.timeframe = 0; }],
  ['bad period timezone', report => { report.period.timezone = ''; }],
  ['unsupported period timezone', report => { report.period.timezone = 'Not/A_Zone'; }],
  ['bad period date', report => { report.period.startDate = '2026-02-30'; }],
  ['incoherent instant', report => { report.period.instantIso = '2026-10-15T12:00:00.001Z'; }],
  ['non-string civil date', report => { report.period.startDate = 42; }],
  ['reversed period', report => { report.period.startMs = report.period.endMs + 1; }],
  ['date span and timeframe disagreement', report => { report.period.timeframe = 1; }],
  ['period start does not match civil boundary', report => { report.period.startMs += 3600000; }],
  ['period end does not match saved instant', report => { report.period.endMs -= 1; }],
  ['partial final-date flag disagreement', report => { report.period.finalDatePartial = false; }],
  ['missing section', report => { report.sections.pop(); }],
  ['reordered section', report => { [report.sections[0], report.sections[1]] = [report.sections[1], report.sections[0]]; }],
  ['unknown section state', report => { report.sections[0].state = 'healthy'; }],
  ['missing section reason', report => { delete report.sections[0].reason; }],
  ['invalid section records', report => { report.sections[0].records = {}; }],
  ['malformed deselected section', report => { report.sections[4].markdown = 'unexpected'; }],
  ['missing telemetry summary', report => { report.telemetry.summary.windows = null; }],
  ['non-object telemetry', report => { report.telemetry = []; }],
  ['malformed summary window', report => { report.telemetry.summary.windows[0].probes = {}; }],
  ['malformed probe metrics', report => { report.telemetry.summary.windows[0].probes[0].metrics = null; }],
  ['malformed telemetry metric', report => { report.telemetry.summary.windows[0].probes[0].metrics.temp_c.duration = null; }],
  ['sample count disagreement', report => { report.telemetry.summary.windows[0].probes[0].metrics.temp_c.sample_stats.count = 2; }],
  ['negative sample count', report => { report.telemetry.summary.windows[0].probes[0].metrics.temp_c.sample_count = -1; }],
  ['invalid sample statistic ordering', report => { report.telemetry.summary.windows[0].probes[0].metrics.temp_c.sample_stats.min = 25; }],
  ['negative sample IQR', report => { report.telemetry.summary.windows[0].probes[0].metrics.temp_c.sample_stats.iqr = -1; }],
  ['invalid cadence availability', report => { report.telemetry.summary.windows[0].probes[0].metrics.temp_c.cadence.available = 'yes'; }],
  ['invalid cadence interval count', report => { report.telemetry.summary.windows[0].probes[0].metrics.temp_c.cadence.interval_count = -1; }],
  ['invalid cadence duration', report => { report.telemetry.summary.windows[0].probes[0].metrics.temp_c.cadence.cadence_ms = -1; }],
  ['invalid duration availability', report => { report.telemetry.summary.windows[0].probes[0].metrics.temp_c.duration.available = 1; }],
  ['invalid reading metric value', report => { report.telemetry.details.latest.readings = [{ series_id: 'probe', name: 'Probe', temp_c: 'warm' }]; }],
  ['empty sample count with a point', report => {
    const metric = report.telemetry.summary.windows[0].probes[0].metrics.temp_c;
    metric.sample_count = 0; metric.sample_stats = { count: 0, mean: null, median: null, min: null, max: null, iqr: null };
  }],
  ['positive sample count missing a point', report => { report.telemetry.summary.windows[0].probes[0].metrics.temp_c.latest = null; }],
  ['sample point timestamp disagreement', report => { report.telemetry.summary.windows[0].probes[0].metrics.temp_c.latest.ts_ms += 1; }],
  ['malformed hidden telemetry provenance', report => { report.telemetry.details.source_exclusion_provenance = {}; }],
  ['malformed history source', report => { report.telemetry.details.history.source = 42; }],
  ['malformed history error code', report => { report.telemetry.details.history.error_code = 42; }],
  ['malformed history diagnostics', report => { report.telemetry.details.history.diagnostics = {}; }],
  ['malformed latest capture time', report => { report.telemetry.details.latest.captured_at = 42; }],
  ['malformed latest heater state', report => { report.telemetry.details.latest.heater_active = 'false'; }],
  ['malformed latest reading', report => { report.telemetry.details.latest.readings = [null]; }],
  ['malformed telemetry descriptor', report => { report.telemetry.details.descriptors = [null]; }],
  ['malformed telemetry evidence', report => { report.telemetry.details.evidence = []; }],
  ['malformed event response', report => { report.telemetry.details.event_response = { status: 'ok', windows: {} }; }],
  ['malformed event response evidence', report => { report.telemetry.details.event_response = { status: 'ok', windows: [], evidence: [] }; }],
  ['malformed event response changes', report => { report.telemetry.details.event_response = { status: 'ok', windows: [], scheduleChanges: {} }; }],
  ['missing changes container', report => { delete report.changes.configuration; }],
  ['malformed climate comparison container', report => { report.changes.climate.comparisons = {}; }],
  ['unsupported changes container state', report => { report.changes.climate = { status: 'unsupported', reason: null, comparisons: [{}] }; }],
  ['empty malformed comparison row', report => { report.changes.climate.comparisons = [{}]; }],
  ['malformed reference comparison row', report => { report.changes.reference.comparisons = [null]; }],
  ['malformed hidden configuration event', report => { report.changes.configuration.events = [null]; }],
  ['configuration event outside the saved period', report => { report.changes.configuration.events[0].timestamp = '2026-10-13T12:00:00.000Z'; }],
  ['missing configuration provenance', report => { delete report.changes.configuration.provenance; }],
  ['invalid coverage limited value', report => { report.changes.climate.comparisons[0].coverage_limited = 'yes'; }],
  ['invalid reference source id', report => { report.changes.reference.source_id = []; }],
  ['comparison endpoints in reverse chronological order', report => { report.changes.climate.comparisons[0].to = { ...report.changes.climate.comparisons[0].from }; }],
  ['zero supported windows with an endpoint', report => { report.changes.climate.comparisons[0].supported_window_count = 0; }],
  ['one supported window with two endpoints', report => {
    const row = report.changes.climate.comparisons[0];
    row.to = { ...row.from, date: '2026-10-15', start_ms: Date.parse('2026-10-15T00:00:00.000Z'),
      end_ms: Date.parse('2026-10-15T12:00:00.000Z'), duration_ms: 43200000, supported_ms: 43200000 };
    row.supported_window_count = 1;
  }],
  ['two supported windows without a second endpoint', report => { report.changes.climate.comparisons[0].supported_window_count = 2; }],
  ['comparison endpoint without a start endpoint', report => {
    const row = report.changes.climate.comparisons[0];
    row.from = null;
    row.to = { date: '2026-10-15', value: 25, n: 1, supported_ms: 43200000, duration_ms: 43200000,
      coverage_pct: 100, start_ms: Date.parse('2026-10-15T00:00:00.000Z'),
    end_ms: Date.parse('2026-10-15T12:00:00.000Z'), partial_date: true };
  }],
  ['limited basis with two complete dates', report => {
    const row = report.changes.climate.comparisons[0];
    report.period.timeframe = 3; report.period.startDate = '2026-10-13'; report.period.startMs = Date.parse('2026-10-13T00:00:00.000Z');
    row.expected_complete_dates = 2; row.comparable_complete_dates = 2; row.supported_window_count = 2;
    row.from = { ...row.from, date: '2026-10-13', start_ms: Date.parse('2026-10-13T00:00:00.000Z'), end_ms: Date.parse('2026-10-14T00:00:00.000Z') };
    row.to = { ...row.from, date: '2026-10-14', start_ms: Date.parse('2026-10-14T00:00:00.000Z'), end_ms: Date.parse('2026-10-15T00:00:00.000Z') };
  }],
  ['not-measured container with comparisons', report => {
    report.changes.reference.comparisons = [report.changes.climate.comparisons[0]];
  }],
  ['duplicate comparison limitation', report => { report.changes.climate.comparisons[0].limitations = ['limited_temporal_coverage', 'limited_temporal_coverage']; }],
  ['available comparison row whose delta is unavailable', report => {
    const row = report.changes.climate.comparisons[0];
    row.status = 'available'; row.reason = null; row.delta = null;
  }],
  ['series continuity unavailable without limitation provenance', report => {
    const row = report.changes.climate.comparisons[0];
    row.continuity = 'series_continuity_unavailable'; row.reason = 'insufficient_qualifying_dates';
    row.limitations = ['limited_temporal_coverage', 'insufficient_qualifying_dates'];
  }],
  ['empty configuration with events', report => { report.changes.configuration.status = 'empty'; }],
  ['available configuration without events', report => { report.changes.configuration.events = []; }],
  ['unavailable comparison container without a reason', report => { report.changes.climate.reason = null; }],
  ['deselected configuration with events', report => { report.changes.configuration.status = 'not_included'; report.changes.configuration.reason = 'deselected'; }],
  ['unsupported comparison status', report => { report.changes.climate.status = 'unsupported'; }],
  ['unknown configuration reason', report => { report.changes.configuration.reason = 'future-status-explanation'; }],
  ['unavailable legacy value with non-null data', report => {
    const event = report.changes.configuration.events[0];
    delete event.old_value_state; delete event.old_value_available; event.old_value = 'secret-value';
  }],
  ['invalid nullable value projection state', report => {
    const event = report.changes.configuration.events[0];
    event.old_value_state = 'unavailable'; event.old_value_available = false; event.old_value = '08:00';
  }],
  ['invalid unset value projection', report => {
    const event = report.changes.configuration.events[0];
    event.old_value_state = 'unset'; event.old_value_available = true; event.old_value = '08:00';
  }],
  ['invalid value availability type', report => { report.changes.configuration.events[0].old_value_available = 'yes'; }],
  ['unknown value projection state', report => { report.changes.configuration.events[0].old_value_state = 'missing'; }],
  ['unavailable value flag with unprojected non-null data', report => {
    const event = report.changes.configuration.events[0];
    delete event.old_value_state; event.old_value_available = false; event.old_value = '08:00';
  }],
  ['invalid legacy action status container', report => { report.changes.reference = { status: 'not_included', reason: 'unsupported', comparisons: [] }; }],
  ['invalid configuration retention limit', report => { report.changes.configuration.provenance.retention_limit = 99; }],
  ['negative configuration provenance count', report => { report.changes.configuration.provenance.excluded_count = -1; }],
  ['non-integer configuration provenance count', report => { report.changes.configuration.provenance.retained_count = 'one'; }],
  ['configuration provenance counts inconsistent with retained source', report => { report.changes.configuration.provenance.invalid_timestamp_count = 1; }],
  ['unknown configuration provenance source', report => { report.changes.configuration.provenance.source = 'private-log'; }],
  ['invalid configuration history completeness', report => { report.changes.configuration.provenance.history_completeness = 'complete'; }],
  ['not-included climate with invalid reason', report => { report.changes.climate = { status: 'not_included', reason: 'source_unavailable', comparisons: [] }; }],
  ['not-measured reference with invalid reason', report => { report.changes.reference.reason = 'source_unavailable'; }],
  ['partial climate with no available rows', report => { report.changes.climate.status = 'partial'; report.changes.climate.reason = null; }],
  ['partial climate with every row available', report => {
    const row = report.changes.climate.comparisons[0];
    report.changes.climate.status = 'partial'; report.changes.climate.reason = null;
    row.status = 'available'; row.reason = null; row.continuity = 'continuous'; row.supported_window_count = 2; row.delta = 1;
    row.to = { date: '2026-10-15', value: 25, n: 1, supported_ms: 43200000, duration_ms: 43200000,
      coverage_pct: 100, start_ms: Date.parse('2026-10-15T00:00:00.000Z'),
      end_ms: Date.parse('2026-10-15T12:00:00.000Z'), partial_date: true };
    row.limitations = ['limited_temporal_coverage', 'partial_date_window'];
  }],
  ['available climate with unavailable rows', report => { report.changes.climate.status = 'available'; report.changes.climate.reason = null; }],
  ['available climate without comparisons', report => { report.changes.climate = { status: 'available', reason: null, comparisons: [] }; }]
])('rejects %s without rebuilding or pruning the report', (_name, mutate) => {
  const report = validReport();
  mutate(report);
  expect(() => validateReport(report, scope)).toThrow(expect.objectContaining({ code: errorCode }));
});

test('accepts reports with supported optional sections omitted and future JSON-safe fields retained', () => {
  const report = validReport();
  delete report.telemetry;
  delete report.changes;
  report.future_addition = { evidence: ['retained'] };
  expect(validateReport(report, scope).future_addition).toEqual({ evidence: ['retained'] });
});

test('validates completed historical periods using their stored instant rather than the current clock', () => {
  const report = validReport();
  report.period.timeframe = 3;
  report.period.startDate = '2026-10-12';
  report.period.endDate = '2026-10-14';
  report.period.startMs = Date.parse('2026-10-12T00:00:00.000Z');
  report.period.endMs = Date.parse('2026-10-15T00:00:00.000Z');
  report.period.finalDatePartial = false;
  report.changes.configuration.events[0].timestamp = '2026-10-13T12:00:00.000Z';
  report.changes.climate.status = 'available';
  report.changes.climate.reason = null;
  const row = report.changes.climate.comparisons[0];
  row.status = 'available';
  row.reason = null;
  row.expected_complete_dates = 3;
  row.comparable_complete_dates = 3;
  row.supported_window_count = 3;
  row.comparison_basis = 'complete_dates';
  row.coverage_limited = false;
  row.limitations = [];
  row.from = { ...row.from, date: '2026-10-12', start_ms: Date.parse('2026-10-12T00:00:00.000Z'), end_ms: Date.parse('2026-10-13T00:00:00.000Z') };
  row.to = { ...row.from, date: '2026-10-14', value: 25, start_ms: Date.parse('2026-10-14T00:00:00.000Z'), end_ms: Date.parse('2026-10-15T00:00:00.000Z') };
  row.delta = 1;
  expect(validateReport(report, scope)).toBe(report);
});

test('validates endpoint day bounds against the saved IANA timezone across daylight-saving time', () => {
  const report = validReport();
  const instantMs = Date.parse('2026-03-09T12:00:00.000Z');
  const start = Date.parse('2026-03-07T05:00:00.000Z');
  const springDayStart = Date.parse('2026-03-08T05:00:00.000Z');
  const end = Date.parse('2026-03-09T04:00:00.000Z');
  report.period = {
    timeframe: 2, timezone: 'America/New_York', instantMs, instantIso: new Date(instantMs).toISOString(),
    startMs: start, endMs: end, startDate: '2026-03-07', endDate: '2026-03-08', finalDatePartial: false,
    generatedOn: 'Fixture DST report date'
  };
  report.changes.climate = {
    status: 'available', reason: null, comparisons: [{
      series_id: 'probe-1', name: 'Probe 1', metric: 'temp_c', unit: 'C', delta_unit: 'C',
      continuity: 'continuous', status: 'available', reason: null,
      expected_complete_dates: 2, comparable_complete_dates: 2, supported_window_count: 2,
      comparison_basis: 'complete_dates', coverage_limited: false, limitations: [],
      from: { date: '2026-03-07', value: 24, n: 2, supported_ms: 86400000, duration_ms: 86400000,
        coverage_pct: 100, start_ms: start, end_ms: springDayStart, partial_date: false },
      to: { date: '2026-03-08', value: 25, n: 2, supported_ms: 82800000, duration_ms: 82800000,
        coverage_pct: 100, start_ms: springDayStart, end_ms: end, partial_date: false },
      delta: 1
    }]
  };
  report.changes.reference = { status: 'not_measured', reason: 'not_configured', comparisons: [] };
  report.changes.configuration.events[0].timestamp = '2026-03-08T12:00:00.000Z';
  expect(validateReport(report, scope)).toBe(report);
});

test('accepts partial comparison containers and trusted reference-source labels', () => {
  const report = validReport();
  const partial = { ...report.changes.climate.comparisons[0], series_id: 'probe-2', name: 'Probe 2',
    status: 'available', reason: null, continuity: 'continuous', supported_window_count: 2,
    to: { date: '2026-10-15', value: 25, n: 2, supported_ms: 43200000, duration_ms: 43200000,
      coverage_pct: 100, start_ms: Date.parse('2026-10-15T00:00:00.000Z'),
      end_ms: Date.parse('2026-10-15T12:00:00.000Z'), partial_date: true }, delta: 1,
    limitations: ['limited_temporal_coverage', 'partial_date_window'] };
  report.changes.climate = { status: 'partial', reason: null,
    comparisons: [report.changes.climate.comparisons[0], partial] };
  report.changes.reference = { status: 'unavailable', reason: 'source_unavailable', source_id: 'ambient',
    source_name: 'Room air', comparisons: [] };
  expect(validateReport(report, scope)).toBe(report);

  const deselected = validReport();
  deselected.changes.climate = { status: 'not_included', reason: 'deselected', comparisons: [] };
  expect(validateReport(deselected, scope)).toBe(deselected);
});

test('accepts the generator’s early unavailable-comparison projection when cadence is absent', () => {
  const report = validReport();
  report.period.timeframe = 3;
  report.period.startDate = '2026-10-13';
  report.period.startMs = Date.parse('2026-10-13T00:00:00.000Z');
  const row = report.changes.climate.comparisons[0];
  row.expected_complete_dates = 2;
  row.comparable_complete_dates = 0;
  row.supported_window_count = 0;
  row.comparison_basis = 'complete_dates';
  row.coverage_limited = true;
  row.limitations = ['cadence_unavailable'];
  row.reason = 'cadence_unavailable';
  row.continuity = 'series_continuity_unavailable';
  row.from = null;
  row.to = null;
  report.changes.climate.reason = 'cadence_unavailable';
  expect(validateReport(report, scope)).toBe(report);
});

test('validates the complete synthetic report shape for the explicit Demo envelope without storing it', () => {
  const result = buildDemoReport({ timeframe: '3' }, () => new Date('2026-10-15T12:00:00.000Z'));
  const demoScope = { id: 'demo-arcadia', kind: 'enclosure' };
  const envelope = {
    contract_version: 'keeper-report-latest-v1', scope: demoScope, status: 'synthetic', saved_at: null, report: result.body
  };
  expect(validateLatestRecord(envelope, demoScope)).toBe(envelope);
});

test('accepts the deterministic no-sensor unavailable telemetry shape without manufacturing omitted summaries', () => {
  const report = validReport();
  report.telemetry = {
    summary: { history_status: 'not_applicable', latest_status: 'not_applicable', probe_count: 0, windows: [] },
    details: { history: { status: 'not_applicable' }, latest: { status: 'not_applicable', readings: [] },
      descriptors: [], evidence: null, event_response: null }
  };
  expect(validateReport(report, scope)).toBe(report);
});

test('validates available telemetry evidence and event-response containers without pruning their nested data', () => {
  const report = validReport();
  report.telemetry.details.evidence = {
    contract_version: 'sensor-telemetry-evidence-v1', as_of: '2026-10-15T12:00:00.000Z', timezone: 'Etc/UTC',
    status: { history: 'available' }, source_exclusion_provenance: [], windows: [{
      window: { mode: 'selected_period' }, schedule: { available: true }, coverage_gap_provenance: [],
      series: [{ series_id: 'probe-1', metrics: { temp_c: {
        sample_stats: { count: 1, mean: 24, median: 24, min: 24, max: 24, iqr: null },
        cadence: { available: true }, duration: { coverage_ms: 1 },
        first_sample: { timestamp: '2026-10-15T12:00:00.000Z', ts_ms: Date.parse('2026-10-15T12:00:00.000Z'), value: 24 },
        last_sample: { timestamp: '2026-10-15T12:00:00.000Z', ts_ms: Date.parse('2026-10-15T12:00:00.000Z'), value: 24 }
      } } }], daily_consistency: { status: 'available', probes: [] }
    }]
  };
  report.telemetry.details.event_response = {
    scheduleStatus: 'ok', windows: [], warnings: [], evidence: { contract_version: 'event-response-v1' }, scheduleChanges: []
  };
  expect(validateReport(report, scope)).toBe(report);
  delete report.telemetry.details.evidence.windows[0].daily_consistency;
  expect(() => validateReport(report, scope)).toThrow(expect.objectContaining({ code: errorCode }));
  report.telemetry.details.evidence.windows[0].daily_consistency = { status: 'available', probes: [] };
  report.telemetry.details.evidence.windows[0].daily_consistency = null;
  expect(() => validateReport(report, scope)).toThrow(expect.objectContaining({ code: errorCode }));

  const evidence = validReport();
  evidence.telemetry.details.evidence = {
    contract_version: 'sensor-telemetry-evidence-v1', as_of: '2026-10-15T12:00:00.000Z', timezone: 'Etc/UTC',
    status: {}, source_exclusion_provenance: [], windows: [{
      window: { mode: 'other_window' }, schedule: {}, coverage_gap_provenance: [], series: [{
        series_id: 'probe-1', metrics: { temp_c: {
          sample_stats: { count: 1, mean: 24, median: 24, min: 24, max: 24, iqr: null }, cadence: {}, duration: {},
          first_sample: { timestamp: '2026-10-15T12:00:00.000Z', ts_ms: Date.parse('2026-10-15T12:00:00.000Z'), value: 24 },
          last_sample: { timestamp: '2026-10-15T12:00:00.000Z', ts_ms: Date.parse('2026-10-15T12:00:00.000Z'), value: 24 }
        } }
      }]
    }]
  };
  evidence.telemetry.details.descriptors = [{ series_id: 'probe-1', recorded_label: 'Probe 1' }];
  expect(validateReport(evidence, scope)).toBe(evidence);
  evidence.telemetry.details.evidence.source_exclusion_provenance = {};
  expect(() => validateReport(evidence, scope)).toThrow(expect.objectContaining({ code: errorCode }));
  evidence.telemetry.details.evidence.source_exclusion_provenance = [];
  evidence.telemetry.details.evidence.windows[0].series[0] = null;
  expect(() => validateReport(evidence, scope)).toThrow(expect.objectContaining({ code: errorCode }));
  evidence.telemetry.details.evidence.windows[0].series[0] = { series_id: 'probe-1', metrics: { temp_c: [] } };
  expect(() => validateReport(evidence, scope)).toThrow(expect.objectContaining({ code: errorCode }));
  evidence.telemetry.details.evidence.windows[0].series[0].metrics.temp_c = {
    sample_stats: {}, cadence: {}, duration: {}, first_sample: null, last_sample: []
  };
  expect(() => validateReport(evidence, scope)).toThrow(expect.objectContaining({ code: errorCode }));
  evidence.telemetry.details.evidence.contract_version = 'unsupported-evidence';
  expect(() => validateReport(evidence, scope)).toThrow(expect.objectContaining({ code: errorCode }));
});

test.each([
  ['unknown metric unit', report => { report.changes.climate.comparisons[0].unit = 'F'; }],
  ['unknown continuity state', report => { report.changes.climate.comparisons[0].continuity = 'maybe'; }],
  ['negative expected date count', report => { report.changes.climate.comparisons[0].expected_complete_dates = -1; }],
  ['comparable count exceeding expected', report => { report.changes.climate.comparisons[0].comparable_complete_dates = 2; }],
  ['supported count below comparable', report => { report.changes.climate.comparisons[0].supported_window_count = 0; }],
  ['unsupported comparison basis', report => { report.changes.climate.comparisons[0].comparison_basis = 'best_guess'; }],
  ['wrong delta arithmetic', report => { report.changes.climate.comparisons[0].delta = 12; }],
  ['non-null delta for unavailable comparison', report => { report.changes.climate.comparisons[0].delta = 0; }],
  ['available comparison without both endpoints', report => {
    const row = report.changes.climate.comparisons[0];
    row.status = 'available'; row.reason = null; row.to = null; row.delta = null;
  }],
  ['available comparison without continuous lineage', report => {
    const row = report.changes.climate.comparisons[0];
    report.changes.climate.status = 'available'; report.changes.climate.reason = null;
    row.status = 'available'; row.reason = null; row.continuity = 'series_changed'; row.supported_window_count = 2;
    row.to = { date: '2026-10-15', value: 25, n: 1, supported_ms: 43200000, duration_ms: 43200000,
      coverage_pct: 100, start_ms: Date.parse('2026-10-15T00:00:00.000Z'),
      end_ms: Date.parse('2026-10-15T12:00:00.000Z'), partial_date: true };
    row.limitations = ['limited_temporal_coverage', 'partial_date_window', 'series_changed'];
    row.delta = 1;
  }],
  ['malformed endpoint interval', report => { report.changes.climate.comparisons[0].from.start_ms += 3600000; }],
  ['endpoint date outside report period', report => { report.changes.climate.comparisons[0].from.date = '2026-10-13'; }],
  ['incoherent endpoint supported duration', report => { report.changes.climate.comparisons[0].from.supported_ms = 90000000; }],
  ['endpoint coverage arithmetic mismatch', report => { report.changes.climate.comparisons[0].from.coverage_pct = 50; }],
  ['unknown comparison property', report => { report.changes.climate.comparisons[0].private_metadata = 'not part of the report DTO'; }],
  ['missing limited-window endpoint', report => { report.changes.climate.comparisons[0].from = null; }]
])('rejects %s before the report can be saved', (_name, mutate) => {
  const report = validReport();
  mutate(report);
  expect(() => validateReport(report, scope)).toThrow(expect.objectContaining({ code: errorCode }));
});

test('accepts supported legacy comparison additions absent from a single-window partial DTO', () => {
  const report = validReport();
  const row = report.changes.climate.comparisons[0];
  delete row.supported_window_count;
  delete row.comparison_basis;
  delete row.coverage_limited;
  delete row.limitations;
  expect(validateReport(report, scope)).toBe(report);

  const endpoints = validReport();
  const pair = endpoints.changes.climate.comparisons[0];
  endpoints.changes.climate.reason = 'series_changed';
  pair.continuity = 'series_changed'; pair.reason = 'series_changed';
  delete pair.supported_window_count;
  delete pair.comparison_basis; delete pair.coverage_limited; delete pair.limitations;
  pair.to = { date: '2026-10-15', value: 25, n: 1, supported_ms: 43200000, duration_ms: 43200000,
    coverage_pct: 100, start_ms: Date.parse('2026-10-15T00:00:00.000Z'),
    end_ms: Date.parse('2026-10-15T12:00:00.000Z'), partial_date: true };
  expect(validateReport(endpoints, scope)).toBe(endpoints);

  const noEndpoints = validReport();
  const unavailable = noEndpoints.changes.climate.comparisons[0];
  noEndpoints.changes.climate.reason = 'cadence_unavailable';
  unavailable.reason = 'cadence_unavailable'; unavailable.continuity = 'series_continuity_unavailable';
  unavailable.from = null; unavailable.to = null; unavailable.delta = null;
  delete unavailable.supported_window_count; delete unavailable.comparison_basis;
  delete unavailable.coverage_limited; delete unavailable.limitations;
  expect(validateReport(noEndpoints, scope)).toBe(noEndpoints);

  const zeroWindows = validReport();
  const noEvidence = zeroWindows.changes.climate.comparisons[0];
  noEvidence.supported_window_count = 0; noEvidence.comparable_complete_dates = 0;
  noEvidence.from = null; noEvidence.to = null;
  expect(validateReport(zeroWindows, scope)).toBe(zeroWindows);
});

test('accepts sparse endpoints and series-changed partial windows with coherent limitations', () => {
  const sparse = validReport();
  const sparseRow = sparse.changes.climate.comparisons[0];
  sparseRow.from.supported_ms = 43200000;
  sparseRow.from.coverage_pct = 50;
  sparseRow.limitations = ['limited_temporal_coverage', 'insufficient_qualifying_dates'];
  expect(validateReport(sparse, scope)).toBe(sparse);

  const changed = validReport();
  const row = changed.changes.climate.comparisons[0];
  changed.changes.climate.reason = 'series_changed';
  row.continuity = 'series_changed';
  row.reason = 'series_changed';
  row.supported_window_count = 2;
  row.from = { ...row.from, date: '2026-10-14' };
  row.to = {
    date: '2026-10-15', value: 25, n: 1, supported_ms: 43200000, duration_ms: 43200000,
    coverage_pct: 100, start_ms: Date.parse('2026-10-15T00:00:00.000Z'),
    end_ms: Date.parse('2026-10-15T12:00:00.000Z'), partial_date: true
  };
  row.limitations = ['limited_temporal_coverage', 'partial_date_window', 'series_changed'];
  expect(validateReport(changed, scope)).toBe(changed);
});

test('rejects semantically malformed configuration projections and provenance', () => {
  const invalidChanges = [
    report => { report.changes.configuration.events = [{}]; },
    report => { report.changes.configuration.events[0].field = 'private.token'; },
    report => { report.changes.configuration.events[0].category = 'private'; },
    report => { report.changes.configuration.events[0].action = 'merge'; },
    report => { report.changes.configuration.events[0].timestamp = '2026-10-14T12:00:00Z'; },
    report => { report.changes.configuration.events[0].summary = 'token=private'; },
    report => { report.changes.configuration.events[0].new_value = 'api_key=secret'; },
    report => { report.changes.configuration.events[0].new_value_state = 'recorded'; report.changes.configuration.events[0].new_value_available = false; },
    report => { report.changes.configuration.events[0].private_text = 'uncontracted'; },
    report => { report.changes.configuration.provenance.retention_limit = 99; },
    report => { report.changes.configuration.provenance.retained_count = -1; },
    report => { report.changes.configuration.provenance.invalid_timestamp_count = 2; },
    report => { report.changes.configuration.provenance.history_completeness = 'complete'; }
  ];
  for (const mutate of invalidChanges) {
    const report = validReport();
    mutate(report);
    expect(() => validateReport(report, scope)).toThrow(expect.objectContaining({ code: errorCode }));
  }
});

test('accepts valid added/changed/removed public configuration event projections', () => {
  const report = validReport();
  const base = report.changes.configuration.events[0];
  const removed = { ...base, action: 'removed', summary: 'Removed schedules.main_lights[0].start_time: 08:00',
    old_value: '08:00', old_value_available: true, old_value_state: 'recorded',
    new_value: null, new_value_available: true, new_value_state: 'unset' };
  const changed = { ...base, action: 'changed', summary: 'Changed schedules.main_lights[0].start_time: 07:00 → 08:00',
    old_value: '07:00', old_value_available: true, old_value_state: 'recorded' };
  const withheld = { ...base, action: 'changed', summary: 'Changed schedules.main_lights[0].start_time: [withheld]',
    old_value: null, old_value_available: false, old_value_state: 'withheld',
    new_value: '08:00', new_value_available: true, new_value_state: 'recorded' };
  const unavailable = { ...base, action: 'changed', summary: 'Changed schedules.main_lights[0].start_time: [unavailable] → 08:00',
    old_value: null, old_value_available: false, old_value_state: 'unavailable',
    new_value: '08:00', new_value_available: true, new_value_state: 'recorded' };
  report.changes.configuration.events = [base, removed, changed, withheld, unavailable];
  report.changes.configuration.provenance.retained_count = 5;
  expect(validateReport(report, scope)).toBe(report);
});

test('accepts the supported empty, deselected, and unavailable configuration projections', () => {
  const cases = [
    { status: 'empty', reason: null, retained: 0 },
    { status: 'not_included', reason: 'deselected', retained: 1 },
    { status: 'unavailable', reason: 'baseline_unavailable', retained: 0 },
    { status: 'unavailable', reason: 'invalid_period', retained: 0 }
  ];
  for (const item of cases) {
    const report = validReport();
    report.changes.configuration = {
      status: item.status, reason: item.reason, events: [],
      provenance: { source: 'enclosure_change_log', retention_limit: 100, retained_count: item.retained,
        invalid_timestamp_count: 0, excluded_count: 0, history_completeness: 'unknown' }
    };
    expect(validateReport(report, scope)).toBe(report);
  }
});

test('accepts zero-sample telemetry statistics only with complete nullable endpoints', () => {
  const report = validReport();
  const metric = report.telemetry.summary.windows[0].probes[0].metrics.temp_c;
  metric.sample_count = 0;
  metric.sample_stats = { count: 0, mean: null, median: null, min: null, max: null, iqr: null };
  metric.first = null;
  metric.latest = null;
  expect(validateReport(report, scope)).toBe(report);
  metric.sample_stats.min = 0;
  expect(() => validateReport(report, scope)).toThrow(expect.objectContaining({ code: errorCode }));
});

test('retains valid humidity comparison metadata, optional cadence fields, and finite latest readings', () => {
  const report = validReport();
  const humidityRow = { ...report.changes.climate.comparisons[0],
    series_id: 'probe-rh', metric: 'humidity_pct', unit: '%RH', delta_unit: 'percentage_points' };
  report.changes.climate.comparisons.push(humidityRow);
  const metric = report.telemetry.summary.windows[0].probes[0].metrics.temp_c;
  metric.cadence = { interval_count: 0, cadence_ms: 0 };
  metric.duration = { available: false };
  report.telemetry.details.latest.readings = [{ series_id: 'probe-1', name: 'Probe 1', temp_c: 24, humidity_pct: null }];
  report.changes.reference.source_id = null;
  report.changes.reference.source_name = null;
  expect(validateReport(report, scope)).toBe(report);
});

test('accepts legacy public configuration events whose additive state/display fields are absent', () => {
  const report = validReport();
  const current = report.changes.configuration.events[0];
  report.changes.configuration.events = [{
    timestamp: current.timestamp, category: current.category, field: current.field,
    action: 'added', summary: 'Added schedules.main_lights[0].start_time: 08:00', new_value: '08:00'
  }];
  expect(validateReport(report, scope)).toBe(report);

  const olderChanged = validReport();
  const event = olderChanged.changes.configuration.events[0];
  olderChanged.changes.configuration.events = [{
    timestamp: event.timestamp, category: event.category, field: event.field, action: 'changed',
    summary: 'Changed schedules.main_lights[0].start_time: [unavailable] → 08:00',
    old_value: null, old_value_available: false, new_value: '08:00'
  }];
  expect(validateReport(olderChanged, scope)).toBe(olderChanged);

  const noValues = validReport();
  const sourceEvent = noValues.changes.configuration.events[0];
  noValues.changes.configuration.events = [{
    timestamp: sourceEvent.timestamp, category: sourceEvent.category, field: sourceEvent.field, action: 'changed',
    summary: 'Changed schedules.main_lights[0].start_time: [unavailable] → [unavailable]'
  }];
  expect(validateReport(noValues, scope)).toBe(noValues);
});

test.each([
  ['non-finite number', () => ({ value: Number.NaN })],
  ['cyclic object', () => { const value = {}; value.self = value; return value; }],
  ['function value', () => ({ value() {} })],
  ['symbol value', () => ({ value: Symbol('hidden') })],
  ['symbol key', () => ({ [Symbol('hidden')]: 'value' })],
  ['non-enumerable value', () => Object.defineProperty({}, 'hidden', { value: 'value' })],
  ['custom prototype', () => Object.create({ inherited: true })],
  ['custom array prototype', () => Object.setPrototypeOf([], {})],
  ['array accessor', () => Object.defineProperty(['value'], '0', { enumerable: true, get: () => 'unsafe' })],
  ['accessor', () => Object.defineProperty({}, 'value', { enumerable: true, get: () => 'unsafe' })],
  ['sparse array', () => { const value = []; value.length = 1; return value; }],
  ['array extra property', () => Object.assign([], { extra: true })],
  ['undefined value', () => ({ value: undefined })]
])('rejects JSON-unsafe %s values', (_name, makeValue) => {
  expect(() => assertJsonSafe(makeValue())).toThrow(expect.objectContaining({ code: errorCode }));
});

test('validates saved and absent latest envelopes and rejects unsupported or wrong-scope records', () => {
  const absent = { contract_version: 'keeper-report-latest-v1', scope, status: 'absent', saved_at: null, report: null };
  expect(validateLatestRecord(absent, scope)).toBe(absent);
  const saved = {
    contract_version: 'keeper-report-latest-v1', scope, status: 'saved', saved_at: '2026-10-15T12:00:00.000Z', report: validReport()
  };
  expect(validateLatestRecord(saved, scope)).toBe(saved);
  const synthetic = { ...saved, status: 'synthetic', saved_at: null };
  expect(validateLatestRecord(synthetic, scope)).toBe(synthetic);
  for (const bad of [
    { ...absent, contract_version: 'future' },
    { ...absent, scope: { id: 'other', kind: 'enclosure' } },
    { ...absent, status: 'synthetic' },
    { ...absent, report: {} },
    { ...saved, saved_at: 'not-a-date' },
    { ...saved, report: validReport('other') }
  ]) {
    expect(() => validateLatestRecord(bad, scope)).toThrow(expect.objectContaining({ code: errorCode }));
  }
  expect(() => validateLatestRecord(null, scope)).toThrow(expect.objectContaining({ code: errorCode }));
});

test('accepts null-prototype JSON-shaped objects without rewriting their tree', () => {
  const report = validReport();
  Object.setPrototypeOf(report, null);
  expect(validateReport(report, scope)).toBe(report);
});

test('rejects non-object report and changes containers before any persistence projection', () => {
  expect(() => validateReport(null, scope)).toThrow(expect.objectContaining({ code: errorCode }));
  const report = validReport();
  report.changes = [];
  expect(() => validateReport(report, scope)).toThrow(expect.objectContaining({ code: errorCode }));
});

test('accepts optional bounded report_id on report and latest envelope and rejects malformed values', () => {
  const report = validReport();
  report.report_id = 'bounded-report-id-123_abc';
  expect(validateReport(report, scope)).toBe(report);

  const envelope = {
    contract_version: 'keeper-report-latest-v1',
    scope,
    status: 'saved',
    saved_at: '2026-10-15T12:00:00.000Z',
    report,
    report_id: 'bounded-report-id-123_abc'
  };
  expect(validateLatestRecord(envelope, scope)).toBe(envelope);

  // Absent envelope without report_id is valid
  const absent = { contract_version: 'keeper-report-latest-v1', scope, status: 'absent', saved_at: null, report: null };
  expect(validateLatestRecord(absent, scope)).toBe(absent);

  // Invalid report_id on envelope
  for (const badId of ['', '   ', 'id with spaces', 'id/with/slashes', 'a'.repeat(129), 123, {}, []]) {
    expect(() => validateLatestRecord({ ...envelope, report_id: badId }, scope)).toThrow(expect.objectContaining({ code: errorCode }));
    expect(() => validateReport({ ...report, report_id: badId }, scope)).toThrow(expect.objectContaining({ code: errorCode }));
  }
});
