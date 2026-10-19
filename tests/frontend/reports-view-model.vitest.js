import { describe, expect, it } from 'vitest';
import { civilDateNumber, rangeErrors, validateReport, validateSnapshot, validateProgress, loadSectionPreferences, saveSectionPreferences,
  formatEvidenceValue, REPORT_SECTIONS, reportFilename, summaryWindows } from '../../public/app/features/reports/view-model.js';
import { reportNumber, reportDuration } from '../../public/app/features/reports/format.js';

const valid = () => ({ contract_version: 'keeper-report-v1', scope: { id: 'custom', name: 'Example custom', kind: 'enclosure' },
  period: { startDate: '2026-03-01', endDate: '2026-03-10', timezone: 'America/New_York', instantIso: '2026-03-10T12:00:00Z', finalDatePartial: true }, temperature_unit: 'c', markdown: '# Evidence',
  sections: REPORT_SECTIONS.map(([key, label]) => ({ key, label, state: 'included', reason: null, records: [], markdown: '' })) });

describe('Reports presentation model', () => {
  it('validates server receipt identities without upgrading legacy hydration into a matching receipt', () => {
    const saved = { contract_version: 'keeper-report-latest-v1', scope: { id: 'custom', kind: 'enclosure' },
      status: 'saved', saved_at: '2026-03-10T12:00:01Z', report: valid() };
    expect(validateSnapshot(saved, 'custom', { latest: true }).report_id).toBeUndefined();
    expect(validateSnapshot({ ...saved, report_id: 'request-1' }, 'custom').report_id).toBe('request-1');
    for (const report_id of [null, '', 12, 'bad\nidentity', 'x'.repeat(129)]) {
      expect(() => validateSnapshot({ ...saved, report_id }, 'custom')).toThrow('REPORT_RESPONSE_INVALID');
    }
  });

  it('requires exact v2 progress identity and an allowlisted definite failure code', () => {
    const progress = { contract_version: 'keeper-report-progress-v2', scope: { id: 'custom', kind: 'enclosure' },
      report_id: 'request-1', status: 'unknown' };
    for (const status of ['unknown', 'uncertain', 'generating', 'saved']) expect(validateProgress({ ...progress, status }, 'custom', 'request-1').status).toBe(status);
    expect(validateProgress({ ...progress, status: 'failed', code: 'REPORT_SAVE_FAILED' }, 'custom', 'request-1').code).toBe('REPORT_SAVE_FAILED');
    for (const patch of [{ report_id: 'old' }, { report_id: undefined }, { scope: { id: 'other', kind: 'enclosure' } },
      { contract_version: 'v1' }, { status: 'failed', code: 'private-error' }, { status: 'failed', code: 'REPORT_SAVE_UNCERTAIN' }]) {
      expect(() => validateProgress({ ...progress, ...patch }, 'custom', 'request-1')).toThrow('REPORT_RESPONSE_INVALID');
    }
  });
  it('rounds ordinary temperatures and saved target bounds without inventing integer thresholds', () => {
    expect(formatEvidenceValue(22.22, 'min_c', 'targets.temperature_day', 'f')).toBe('72 °F');
    expect(formatEvidenceValue(24.04, 'mean', 'temp_c')).toBe('24 °C');
    expect(formatEvidenceValue(24.04, 'value', 'temp_c')).toBe('24 °C');
    expect(formatEvidenceValue(79.96, 'min_pct', 'targets.humidity_day')).toBe('80%');
    expect(formatEvidenceValue(79.96, 'value', 'targets.humidity_pct')).toBe('80% RH');
    expect(formatEvidenceValue(99.96, 'max_pct', 'environment_targets.humidity_night')).toBe('100%');
    expect(formatEvidenceValue(79.96, 'max', 'humidity_pct')).toBe('<80% RH');
    expect(formatEvidenceValue(50.04, 'coverage_pct')).toBe('50%');
    expect(formatEvidenceValue(79.96, 'coverage_pct')).toBe('80%');
    expect(formatEvidenceValue(99.96, 'coverage_pct')).toBe('<100%');
    expect(reportNumber(9.96)).toBe('10');
    expect(reportNumber(9.96, { thresholds: [80] })).toBe('10');
  });

  it('preserves tiny signed differences, positive durations and true zero after ordinary rounding', () => {
    expect(formatEvidenceValue(0.00001, 'delta', 'temp_c')).toBe('+<0.1 °C');
    expect(formatEvidenceValue(-0.00001, 'delta', 'temp_c')).toBe('-<0.1 °C');
    expect(formatEvidenceValue(0.00001, 'delta', 'temp_c', 'f')).toBe('+<0.1 °F');
    expect(formatEvidenceValue(-0.00001, 'delta', 'humidity_pct')).toBe('-<0.1 percentage points');
    expect(formatEvidenceValue(0.00001, 'coverage_pct')).toBe('<0.1%');
    expect(formatEvidenceValue(-0, 'mean', 'temp_c')).toBe('0 °C');
    expect(reportNumber(-0, { signed: true })).toBe('0');
    expect(reportDuration(1)).toBe('<1 min');
    expect(reportDuration(0)).toBe('0 min');
  });

  it('limits numeric precision without losing tiny quantities, signs, threshold direction or authored text', () => {
    expect(formatEvidenceValue(24.123456, 'mean', 'temp_c')).toBe('24.1 °C');
    expect(formatEvidenceValue(0.00001, 'delta', 'temp_c')).toBe('+<0.1 °C');
    expect(formatEvidenceValue(-0.00001, 'delta', 'temp_c')).toBe('-<0.1 °C');
    expect(formatEvidenceValue(0.00001, 'coverage_pct')).toBe('<0.1%');
    expect(formatEvidenceValue(79.99999, 'max', 'humidity_pct')).toBe('<80% RH');
    expect(formatEvidenceValue(80.00001, 'min', 'humidity_pct')).toBe('>80% RH');
    expect(formatEvidenceValue(0.05, 'delta', 'temp_c', 'f')).toBe('+<0.1 °F');
    expect(formatEvidenceValue(0.06, 'delta', 'temp_c', 'f')).toBe('+0.1 °F');
    expect(formatEvidenceValue(3661000, 'duration_ms')).toBe('1 h 1 min');
    expect(formatEvidenceValue('Keeper authored 24.123456', 'note')).toBe('Keeper authored 24.123456');
    expect(formatEvidenceValue(0.00001, 'value')).toBe('<0.1');
  });
  it.each(['2026-02-30', '2025-02-29', '2026-13-01', 'bad', null])('rejects impossible civil date %s', value => {
    expect(civilDateNumber(value)).toBeNull();
  });
  it('validates inclusive civil counts across leap years and DST, not elapsed local hours', () => {
    expect(civilDateNumber('2024-02-29')).not.toBeNull();
    expect(rangeErrors({ timeframe: 'custom', startDate: '2024-01-01', endDate: '2024-12-31' })).toEqual({});
    expect(rangeErrors({ timeframe: 'custom', startDate: '2024-01-01', endDate: '2025-01-01' })).toHaveProperty('endDate');
    expect(rangeErrors({ timeframe: 'custom', startDate: '2026-03-08', endDate: '2026-03-09' }, '2026-03-10')).toEqual({});
    expect(rangeErrors({ timeframe: 'custom', startDate: '2026-03-10', endDate: '2026-03-11' }, '2026-03-10')).toHaveProperty('endDate', 'End date cannot be in the future.');
    expect(rangeErrors({ timeframe: 'custom', startDate: '2026-03-11', endDate: '2026-03-10' })).toHaveProperty('endDate', 'End date must be on or after start date.');
    expect(rangeErrors({ timeframe: '30' })).toEqual({});
  });

  it('accepts authoritative periods/sections but rejects unknown version, mismatched scope and incomplete shape', () => {
    expect(validateReport(valid(), 'custom').period.timezone).toBe('America/New_York');
    const mutations = [
      data => { data.contract_version = 'keeper-report-v2'; },
      data => { data.scope.id = 'another'; },
      data => { data.period.timezone = 'Not/AZone'; },
      data => { data.period.instantIso = 'bad'; },
      data => { data.sections.pop(); },
      data => { data.sections[1].key = 'targets'; },
      data => { data.sections[0].state = 'healthy'; },
      data => { data.sections[0].records = {}; },
      data => { data.markdown = ''; },
      data => { data.telemetry = { summary: {}, details: null }; },
      data => { data.telemetry = { summary: { probes: [{ metrics: { temperature: { min: 75.2 } } }] }, details: {} }; }
    ];
    for (const mutate of mutations) { const data = valid(); mutate(data); expect(() => validateReport(data, 'custom')).toThrow('REPORT_RESPONSE_INVALID'); }
  });

  it('accepts legacy absence of changes but rejects the whole report when a present enhancement is malformed', () => {
    const legacy = valid();
    expect(validateReport(legacy, 'custom')).toBe(legacy);
    expect(() => validateReport({ ...legacy, changes: {} }, 'custom')).toThrow('REPORT_RESPONSE_INVALID');
  });

  it('validates saved, absent and synthetic envelopes separately while retaining legacy report DTOs', () => {
    const data = valid();
    const saved = { contract_version: 'keeper-report-latest-v1', scope: { id: 'custom', kind: 'enclosure' }, status: 'saved', saved_at: '2026-03-10T12:00:01.000Z', report: data };
    expect(validateSnapshot(saved, 'custom')).toBe(saved);
    expect(validateSnapshot(saved, 'custom', { latest: true })).toBe(saved);
    expect(validateSnapshot({ ...saved, status: 'absent', saved_at: null, report: null }, 'custom', { latest: true }).report).toBeNull();
    expect(validateSnapshot({ ...saved, status: 'synthetic', saved_at: null }, 'custom').report).toBe(data);
    for (const overrides of [
      { status: 'absent', report: null, saved_at: null }, { status: 'saved', saved_at: null },
      { saved_at: '2026-02-30T12:00:00Z' }, { contract_version: 'future' },
      { scope: { id: 'other', kind: 'enclosure' } }, { scope: { id: 'custom', kind: 'reference' } },
      { report: null }, { status: 'synthetic', saved_at: saved.saved_at }
    ]) expect(() => validateSnapshot({ ...saved, ...overrides }, 'custom')).toThrow('REPORT_RESPONSE_INVALID');
    expect(() => validateSnapshot({ ...saved, status: 'synthetic', saved_at: null }, 'custom', { latest: true })).toThrow('REPORT_RESPONSE_INVALID');
    expect(() => validateSnapshot({ ...saved, status: 'absent', saved_at: null }, 'custom', { latest: true })).toThrow('REPORT_RESPONSE_INVALID');
  });

  it('uses only boolean preferences, defaults new sections on, and tolerates unavailable storage', () => {
    const storage = { getItem: () => JSON.stringify({ notes: false, targets: 'false' }), setItem: () => { throw new Error('Unavailable'); } };
    expect(loadSectionPreferences(storage, 'custom')).toMatchObject({ notes: false, targets: true, lengths: true });
    expect(loadSectionPreferences({ getItem: () => '{invalid' }, 'custom').sensors).toBe(true);
    expect(loadSectionPreferences(null, 'custom').sensors).toBe(true);
    expect(() => saveSectionPreferences(storage, 'custom', {})).not.toThrow();
    expect(() => saveSectionPreferences(null, 'custom', {})).not.toThrow();
  });

  it('formats source temperatures and temperature differences without recalculating evidence', () => {
    expect(formatEvidenceValue(20, 'temp_c', '', 'f')).toBe('68 °F');
    expect(formatEvidenceValue(20, 'min_c', 'targets.temperature_day', 'f')).toBe('68 °F');
    expect(formatEvidenceValue(2, 'spread_temp_c', 'cross_probe_spread', 'f')).toBe('3.6 °F');
    expect(formatEvidenceValue(2, 'iqr', 'temp_c.sample_stats', 'f')).toBe('3.6 °F');
    expect(formatEvidenceValue(2, 'iqr', 'humidity_pct.sample_stats')).toBe('2 percentage points');
    expect(formatEvidenceValue(25, 'median', 'events.temp_c', 'f')).toBe('77 °F');
    expect(formatEvidenceValue(25, 'median', 'events.temp_c.statistics.offsets.5m', 'f')).toBe('77 °F');
    expect(formatEvidenceValue(2, 'median', 'events.temp_c.statistics.offset_changes.5m', 'f')).toBe('+3.6 °F');
    expect(formatEvidenceValue(85, 'median', 'events.temp_c.coverage.baseline_pct', 'f')).toBe('85%');
    expect(formatEvidenceValue(60000, 'median', 'events.temp_c.statistics.minimum_elapsed_ms', 'f')).toBe('1 min');
    expect(formatEvidenceValue(2, 'median', 'events.temp_c.statistics.response_rate_per_hour', 'f')).toBe('+3.6 °F/h');
    expect(formatEvidenceValue(4, 'baseline', 'events.temp_c.contributing_samples', 'f')).toBe('4');
    expect(formatEvidenceValue(2, 'minimum', 'events.temp_c.status_counts', 'f')).toBe('2');
    expect(formatEvidenceValue(3, 'max', 'temp_c.hygiene.excluded', 'f')).toBe('3');
    expect(formatEvidenceValue(300000, 'temp_c', 'event_response.cadences.probe')).toBe('5 min');
    expect(formatEvidenceValue(79.999, 'min', 'humidity_pct')).toBe('<80% RH');
    expect(formatEvidenceValue(1, 'median_duration_lt_80_ms')).toBe('<1 min');
    expect(formatEvidenceValue(null, 'temp_c')).toBe('Not recorded');
    expect(formatEvidenceValue(NaN)).toBe('Not recorded');
    expect(formatEvidenceValue(0, 'coverage_pct')).toBe('0%');
    expect(formatEvidenceValue(false)).toBe('No');
  });

  it('formats canonical temperatures, changes, rates and gradients by metric semantics', () => {
    const cases = [
      [24, 'mean', 'telemetry.event_response.observations.metrics.temp_c.baseline', 'f', '75.2 °F'],
      [0.5, 'median', 'telemetry.event_response.evidence.signatures.temp_c.statistics.fan.rebound', 'f', '+0.9 °F'],
      [-1.2, 'cycle_change', 'observations.metrics.temp_c.fan', 'f', '-2.2 °F'],
      [2, 'response_rate_per_hour', 'observations.metrics.temp_c.lighting', 'f', '+3.6 °F/h'],
      [2.4, 'vertical_temp_gradient_c', 'observations', 'f', '4.3 °F'],
      [18, 'median', 'telemetry.dew_point_c.statistics.sample_stats', 'f', '64.4 °F'],
      [-1.2, 'change_from_baseline', 'observations.metrics.dew_point_c', 'f', '-2.2 °F'],
      [24, 'mean', 'telemetry.event_response.observations.metrics.temp_c.baseline', 'c', '24 °C'],
      [0.5, 'median', 'telemetry.event_response.evidence.signatures.temp_c.statistics.fan.rebound', 'c', '+0.5 °C'],
      [-1.2, 'cycle_change', 'observations.metrics.temp_c.fan', 'c', '-1.2 °C'],
      [2, 'response_rate_per_hour', 'observations.metrics.temp_c.lighting', 'c', '+2 °C/h'],
      [2.4, 'vertical_temp_gradient_c', 'observations', 'c', '2.4 °C'],
      [0, 'cycle_change', 'observations.metrics.temp_c.fan', 'f', '0 °F'],
      [0, 'mean', 'telemetry.temp_c', 'f', '32 °F']
    ];
    for (const [value, key, path, unit, expected] of cases) {
      expect(formatEvidenceValue(value, key, path, unit), `${key} at ${path} (${unit})`).toBe(expected);
    }
    expect(formatEvidenceValue(null, 'cycle_change', 'observations.metrics.temp_c.fan', 'f')).toBe('Not recorded');
  });

  it.each(['min', 'median', 'max'])('classifies aggregate %s as absolute or delta from its path context', statistic => {
    expect(formatEvidenceValue(24, statistic, 'telemetry.event_response.evidence.signatures.temp_c.statistics.baseline_mean', 'f'))
      .toBe('75.2 °F');
    expect(formatEvidenceValue(0.5, statistic, 'telemetry.event_response.evidence.signatures.temp_c.statistics.fan.rebound', 'f'))
      .toBe('+0.9 °F');
    expect(formatEvidenceValue(-5, statistic, 'telemetry.event_response.evidence.signatures.humidity_pct.statistics.offset_changes.60m', 'f'))
      .toBe('-5 percentage points');
  });

  it.each([
    ['rebound', 'temp_c', 'fan.rebound', 0.5, '+0.5 °C', '+0.9 °F'],
    ['cycle_change', 'temp_c', 'fan.cycle_change', -1.2, '-1.2 °C', '-2.2 °F'],
    ['change_from_baseline', 'dew_point_c', 'extrema.minimum_change', -1.2, '-1.2 °C', '-2.2 °F'],
    ['response_rate_per_hour', 'temp_c', 'lighting.response_rate_per_hour', 2, '+2 °C/h', '+3.6 °F/h'],
    ['temp_gradient_c', 'temp_c', 'temp_gradient_c', 2.4, '2.4 °C', '4.3 °F'],
    ['spread_temp_c', 'temp_c', 'spread_temp_c', 2.4, '2.4 °C', '4.3 °F'],
    ['iqr', 'temp_c', 'sample_stats.iqr', 0.5, '0.5 °C', '0.9 °F'],
    ['stddev', 'temp_c', 'sample_stats.stddev', 0.5, '0.5 °C', '0.9 °F'],
    ['offset_change', 'temp_c', 'offset_change', -1.2, '-1.2 °C', '-2.2 °F'],
    ['offset_changes', 'temp_c', 'offset_changes.60m', -1.2, '-1.2 °C', '-2.2 °F'],
    ['offset_c', 'temp_c', 'calibration.offset_c', -1.2, '-1.2 °C', '-2.2 °F'],
    ['temp_offset_c', 'temp_c', 'calibration.temp_offset_c', -1.2, '-1.2 °C', '-2.2 °F'],
    ['delta_c', 'temp_c', 'statistics.delta_c', -1.2, '-1.2 °C', '-2.2 °F']
  ])('formats direct %s fields and aggregate statistic paths as deltas', (key, metric, aggregatePath, value, celsius, fahrenheit) => {
    const directPath = `telemetry.event_response.observations.metrics.${metric}`;
    const aggregateBase = `telemetry.event_response.evidence.signatures.${metric}`;
    expect(formatEvidenceValue(value, key, directPath, 'c')).toBe(celsius);
    expect(formatEvidenceValue(value, key, directPath, 'f')).toBe(fahrenheit);
    expect(formatEvidenceValue(value, 'median', `${aggregateBase}.statistics.${aggregatePath}`, 'c')).toBe(celsius);
    expect(formatEvidenceValue(value, 'median', `${aggregateBase}.statistics.${aggregatePath}`, 'f')).toBe(fahrenheit);
  });

  it('keeps humidity changes in percentage points and preserves counts, time and share percentages', () => {
    const cases = [
      [-5, 'median', 'telemetry.event_response.evidence.signatures.humidity_pct.statistics.offset_changes.60m', 'f', '-5 percentage points'],
      [-5, 'offset_changes', 'observations.metrics.humidity_pct', 'f', '-5 percentage points'],
      [-5, 'cycle_change', 'observations.metrics.humidity_pct.fan', 'f', '-5 percentage points'],
      [2, 'response_rate_per_hour', 'observations.metrics.humidity_pct.lighting', 'f', '+2 percentage points/h'],
      [75, 'median', 'telemetry.event_response.evidence.signatures.humidity_pct.statistics.offsets.60m', 'f', '75% RH'],
      [12, 'sample_count', 'telemetry.event_response.observations.metrics.temp_c', 'f', '12'],
      [7, 'n', 'telemetry.event_response.evidence.signatures.temp_c.statistics.fan', 'f', '7'],
      [300000, 'duration_ms', 'telemetry.event_response.observations.metrics.temp_c', 'f', '5 min'],
      [60000, 'cadence_ms', 'telemetry.event_response.observations.metrics.temp_c', 'f', '1 min'],
      [1783684800000, 'timestamp_ms', 'telemetry.event_response.observations.metrics.temp_c', 'f', '1783684800000'],
      [85, 'coverage_pct', 'telemetry.event_response.observations.metrics.temp_c', 'f', '85%'],
      [75, 'target_share_pct', 'telemetry.event_response.observations.metrics.temp_c', 'f', '75%']
    ];
    for (const [value, key, path, unit, expected] of cases) {
      expect(formatEvidenceValue(value, key, path, unit), `${key} at ${path}`).toBe(expected);
    }
  });

  it.each([
    ['offset_change', 'statistics.offset_change', -5, '-5 percentage points'],
    ['offset_changes', 'statistics.offset_changes.60m', -5, '-5 percentage points'],
    ['cycle_change', 'statistics.fan.cycle_change', -5, '-5 percentage points'],
    ['rebound', 'statistics.fan.rebound', 0, '0 percentage points'],
    ['change_from_baseline', 'statistics.extrema.minimum_change', -5, '-5 percentage points'],
    ['response_rate_per_hour', 'statistics.lighting.response_rate_per_hour', 2, '+2 percentage points/h']
  ])('keeps direct and summarized humidity %s changes in percentage points', (key, aggregatePath, value, expected) => {
    const directPath = 'telemetry.event_response.observations.metrics.humidity_pct';
    const aggregateBase = 'telemetry.event_response.evidence.signatures.humidity_pct';
    for (const unit of ['c', 'f']) {
      expect(formatEvidenceValue(value, key, directPath, unit)).toBe(expected);
      expect(formatEvidenceValue(value, 'median', `${aggregateBase}.${aggregatePath}`, unit)).toBe(expected);
    }
    expect(formatEvidenceValue(null, key, directPath, 'f')).toBe('Not recorded');
  });

  it('uses completed scope/date metadata for portable filenames and supports summary projections', () => {
    expect(reportFilename(valid())).toBe('example-custom-data-report-2026-03-01-to-2026-03-10.md');
    const data = valid(); data.scope.name = '🌿';
    expect(reportFilename(data)).toBe('report-data-report-2026-03-01-to-2026-03-10.md');
    expect(summaryWindows({ windows: [{ window: { id: 'selected_30d' }, probes: [{ name: 'P' }] }] })[0].probes).toHaveLength(1);
    expect(summaryWindows({ probes: [{ name: 'P' }] })).toEqual([]);
    expect(summaryWindows({})).toEqual([]);
  });
});
