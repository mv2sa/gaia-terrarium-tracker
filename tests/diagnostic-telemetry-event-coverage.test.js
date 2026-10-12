'use strict';

const { createDiagnosticTelemetryReport } = require('../lib/diagnostic-telemetry');
const {
  EVENT_RESPONSE_DISCLOSURE,
  EVENT_RESPONSE_SCHEDULE_DISCLOSURE,
  EVENT_RESPONSE_MEASUREMENT_DISCLOSURE,
  renderEventResponseMarkdown
} = require('../lib/sensor-report-event-markdown');
const { buildDiagnosticEventResponseContext } = require('../lib/diagnostic-telemetry-event-response');

const AS_OF = '2026-08-24T18:00:00.000Z';
const descriptor = {
  series_id: 'upper', name: 'Upper', purpose: 'Air monitoring',
  recorded_label: 'Upper', metadata_status: 'resolved'
};

function history() {
  const rows = [];
  for (let at = Date.parse('2026-08-23T00:00:00.000Z'); at <= Date.parse(AS_OF); at += 3600000) {
    rows.push({ timestamp: new Date(at).toISOString(), readings: {
      upper: { temp_c: 24, humidity_pct: 70 }
    } });
  }
  return { contract_version: 'sensor-telemetry-v2', probe_series: [descriptor], rows };
}

function telemetryHarness(overrides = {}) {
  const sensorsService = {
    trendWindowResolver: { getTimezone: () => 'Etc/UTC' },
    fetchLatest: jest.fn(async () => ({ probe_series: [] })),
    loadSensorHistoryWindow: jest.fn(async () => ({
      source: 'server_sensor_authority', diagnostics: [], terrariumHistory: history()
    })),
    ...overrides.sensorsService
  };
  return createDiagnosticTelemetryReport({
    sensorsService,
    piClient: { getJson: jest.fn(async () => null) },
    logicalSeriesResolver: null,
    isReferenceZone: () => false,
    getRegistryTerrariums: () => [],
    referenceZoneId: 'ambient',
    getSensorTerrariumParam: terrarium => terrarium.id,
    dateFactory: () => new Date(AS_OF)
  });
}

test('history diagnostics sanitize absent diagnostic entries', async () => {
  const report = telemetryHarness({ sensorsService: {
    loadSensorHistoryWindow: jest.fn(async () => ({
      source: 'server_sensor_authority', diagnostics: [null], terrariumHistory: history()
    }))
  } });
  const markdown = await report.buildSensorTelemetryMarkdown(
    { id: 'primary', has_sensors: true }, { timeframe: 3, asOf: AS_OF }
  );
  expect(markdown).toContain('**Diagnostics:** SENSOR_HISTORY_UNAVAILABLE');
});

test('renderer exposes fallback labels, finite bounds, and complete warning ordering', () => {
  const fallback = aggregate({
    signature: 'missing-bundle-label', probe_id: 'fallback-probe', probe_name: '', metric: 'keeper_metric',
    status_counts: { n: 1, keeper_state: 1 },
    statistics: { ...aggregate().statistics, offset_changes: {
      '15m': { n: 1, median: null, min: null, max: null },
      '30m': summary([]), '60m': summary([]), '120m': summary([])
    } }
  });
  const markdown = renderEventResponseMarkdown({
    scheduleStatus: 'partial_saved_schedules',
    warnings: [
      { path: 'same', system: 'z', date: '2026-01-01', reason: 'same' },
      { path: 'same', system: 'a', date: '2026-01-02', reason: 'same' },
      { path: 'same', system: 'a', date: '2026-01-01', reason: 'z' },
      { path: 'same', system: 'a', date: '2026-01-01', reason: 'a' }, {}
    ],
    windows: [{ id: 'bounded' }],
    evidence: { windows: [{
      window: { id: 'bounded', start_ms: 0, end_ms: 60000 }, scheduled_bundle_count: 1,
      bundles: [{ signature: 'other', occurrences: [{ type: 'custom', duration_minutes: 0 }] }],
      signatures: [fallback]
    }] }
  });
  expect(markdown).toContain('Window: 1970-01-01T00:00:00.000Z to 1970-01-01T00:01:00.000Z');
  expect(markdown).toContain('S1 · Scheduled event');
  expect(markdown).toContain('| fallback-probe | keeper\\_metric |');
  expect(markdown).toContain('keeper\\_state:1');
  expect(markdown).toContain('Δ15m — (min —, max —; n=1)');
  expect(markdown).toContain('schedule: invalid\\_schedule');
  expect(markdown.indexOf('same: a')).toBeLessThan(markdown.indexOf('same: z'));

  const defaultOccurrence = renderEventResponseMarkdown({
    windows: [{ id: 'default-label', label: '' }],
    evidence: { windows: [{
      window: { id: 'default-label' }, scheduled_bundle_count: 1,
      bundles: [{ signature: 'default', occurrences: [{ type: 'custom' }] }],
      signatures: [aggregate({ signature: 'default', probe_name: '', probe_id: 'probe' })]
    }] }
  });
  expect(defaultOccurrence).toContain('### default-label');
  expect(defaultOccurrence).toContain('S1 · custom scheduled');
  expect(renderEventResponseMarkdown({ scheduleStatus: 'invalid_saved_schedules', warnings: [] }))
    .not.toContain('Schedule warnings:');
});

test('renderer uses defensive formatting and comparator fallbacks', () => {
  const fallback = aggregate({
    signature: 'fallbacks', probe_id: undefined, probe_name: undefined,
    coverage: {
      baseline_pct: { n: 1, median: null, min: null, max: null },
      first60_pct: summary([]), full120_pct: summary([]),
      first60_states: { n: 0 }, full120_states: { n: 0 }
    },
    statistics: {
      ...aggregate().statistics,
      baseline_mean: { n: 1, median: null, min: null, max: null },
      recovery_elapsed_ms: { n: 1, median: null, min: null, max: null }
    }
  });
  const warnings = [
    { path: 'same', system: 'same', date: 'same', reason: undefined },
    { path: 'same', system: 'same', date: 'same', reason: 'z' },
    { path: 'same', system: 'same', date: undefined, reason: 'a' },
    { path: 'same', system: 'same', date: 'z', reason: 'a' },
    { path: 'same', system: undefined, date: 'a', reason: 'a' },
    { path: 'same', system: 'z', date: 'a', reason: 'a' },
    { path: undefined, system: 'a', date: 'a', reason: 'a' },
    { path: 'z', system: 'a', date: 'a', reason: 'a' },
    { path: 'same', system: 'same', date: 'same', reason: null },
    { path: 'same', system: 'same', date: null, reason: 'a' },
    { path: 'same', system: null, date: 'a', reason: 'a' },
    { path: null, system: 'a', date: 'a', reason: 'a' }
  ];
  const markdown = renderEventResponseMarkdown({
    warnings,
    windows: [{ id: undefined, label: undefined }],
    evidence: { windows: [{
      window: {}, scheduled_bundle_count: 1,
      bundles: [{ signature: 'fallbacks', occurrences: [{ type: 'custom' }] }],
      signatures: [fallback]
    }] }
  });
  expect(markdown).toContain('### \n');
  expect(markdown).toContain('baseline — (min —, max —; n=1)');
  expect(markdown).toContain('recovery — (min —, max —; n=1)');
  expect(markdown).toContain('same: invalid\\_schedule');
  expect(markdown).toContain('schedule: a');
});

test('event context covers empty inputs, descriptor fallbacks, and fail-soft orchestration', () => {
  const window = { id: 'w', start_ms: 0, end_ms: 3600000 };
  const base = {
    terrarium: { id: 'arbitrary' }, envelope: history(), asOfMs: 3600000,
    timezone: 'Etc/UTC', evidence: { windows: [{ window }], descriptors: [descriptor] }
  };
  expect(buildDiagnosticEventResponseContext({
    ...base, baseline: { schedules: { main_lights: [], uvb_lights: { timer: [] }, fogger: [],
      mist_king: [], ventilation: { timer: [] } } }
  })).toMatchObject({ evidence: null, scheduleStatus: 'no_saved_schedules', warnings: [] });
  expect(buildDiagnosticEventResponseContext({
    ...base, baseline: { schedules: { fogger: [{ start_time: '00:00', duration_minutes: 1 }] } },
    evidence: { windows: [{ window: { id: 'bad' } }], descriptors: [descriptor] }
  })).toMatchObject({ evidence: null, windows: [], scheduleStatus: 'no_series_or_windows' });
  expect(buildDiagnosticEventResponseContext({
    ...base, baseline: { schedules: { fogger: [{ start_time: '00:00', duration_minutes: 1 }] } },
    evidence: { windows: [{ window }], descriptors: [] }
  })).toMatchObject({ evidence: null, scheduleStatus: 'no_series_or_windows' });

  const fallbackEnvelope = history();
  fallbackEnvelope.probe_series = [
    { series_id: 'recorded', recorded_label: 'Recorded fallback' },
    { series_id: 'identity-only' }
  ];
  const built = buildDiagnosticEventResponseContext({
    ...base, envelope: fallbackEnvelope,
    evidence: { windows: [{ window }, { window: { id: 'ignored', available: false } }],
      descriptors: fallbackEnvelope.probe_series },
    baseline: { schedules: { fogger: [{ start_time: '00:00', duration_minutes: 1 }] } }
  });
  expect(built.scheduleStatus).toBe('ok');
  expect(built.evidence.windows).toHaveLength(1);
  expect(built.evidence.windows[0].observations.map(item => item.probe_name))
    .toEqual(['identity-only', 'Recorded fallback']);
  expect(built.cadences.get('identity-only')).toEqual({ temp_c: null, humidity_pct: null, dew_point_c: null });
  expect(buildDiagnosticEventResponseContext({
    ...base, evidence: null,
    baseline: { schedules: { fogger: [{ start_time: '00:00', duration_minutes: 1 }] } }
  })).toEqual({ evidence: null, windows: [], scheduleStatus: 'no_series_or_windows', warnings: [] });
});

test('event orchestration remains fail-soft with and without prior windows', () => {
  const window = { id: 'w', start_ms: 0, end_ms: 3600000 };
  expect(buildDiagnosticEventResponseContext({
    baseline: { schedules: { fogger: [{ start_time: '00:00', duration_minutes: 1 }] } },
    terrarium: { id: 'arbitrary' }, envelope: history(), asOfMs: 3600000, timezone: 'Etc/UTC',
    evidence: { windows: [{ window }] }
  })).toEqual({ evidence: null, windows: [window], scheduleStatus: 'event_response_unavailable', warnings: [] });
  let evidenceReads = 0;
  expect(buildDiagnosticEventResponseContext({
    baseline: { schedules: { fogger: [{ start_time: '00:00', duration_minutes: 1 }] } },
    terrarium: { id: 'arbitrary' }, envelope: history(), asOfMs: 3600000, timezone: 'Etc/UTC',
    get evidence() {
      evidenceReads += 1;
      if (evidenceReads === 1) throw new Error('event evidence unavailable');
      return undefined;
    }
  })).toEqual({ evidence: null, windows: [], scheduleStatus: 'event_response_unavailable', warnings: [] });
});

function summary(values) {
  if (!values.length) return { n: 0, median: null, min: null, max: null };
  if (values.length >= 10) return { n: values.length, median: 5.5, p10: 1.9, p90: 9.1 };
  return { n: values.length, median: values[0], min: values[0], max: values.at(-1) };
}

function aggregate(overrides = {}) {
  const one = summary([1]);
  const zero = summary([]);
  return {
    signature: 'signature', probe_id: 'probe-z', probe_name: '### Keeper | <b>probe</b>',
    metric: 'humidity_pct', confounded: false, qualifying_count: 1,
    status_counts: { n: 2, partial: 1, sparse_first60: 1 },
    qualification_counts: { n: 2, qualified: 1, report_truncated: 1 },
    coverage: {
      baseline_pct: one, first60_pct: one, full120_pct: one,
      first60_states: { n: 1, report_truncated: 1 }, full120_states: { n: 1, report_truncated: 1 }
    },
    statistics: {
      baseline_mean: summary(Array.from({ length: 10 }, (_, index) => index + 1)),
      offsets: { '15m': zero, '30m': one, '60m': one, '120m': one },
      offset_states: {
        '15m': { n: 1, report_truncated: 1 }, '30m': { n: 1, available: 1 },
        '60m': { n: 1, available: 1 }, '120m': { n: 1, available: 1 }
      },
      offset_changes: { '15m': zero, '30m': one, '60m': one, '120m': one },
      extrema: {
        states: { n: 1, report_truncated: 1 },
        minimum_value: one, minimum_elapsed_ms: one, minimum_change: one,
        maximum_value: one, maximum_elapsed_ms: one, maximum_change: one
      },
      recovery_elapsed_ms: zero,
      recovery_states: { n: 2, partial: 1, unknown_gap: 1 },
      wet_thresholds: {
        '80': { elapsed_ms: zero, states: { n: 2, already_below_at_end: 1, unknown_gap: 1 } },
        '70': { elapsed_ms: one, states: { n: 1, crossed_below: 1 } }
      },
      fan: { cycle_change: one, rebound: zero, states: { n: 1, sparse_cycle: 1 } },
      event_cycles: {
        fog: { cycle_change: one, states: { n: 1, available: 1 } },
        mist: { cycle_change: one, states: { n: 1, baseline_unavailable: 1 } }
      },
      lighting: {
        response_rate_per_hour: one, target_elapsed_ms: zero,
        states: { n: 2, ambiguous_transition_actions: 1, action_not_applicable: 1 },
        target_states: { n: 2, target_not_reached: 1, unavailable: 1 }
      }
    },
    ...overrides
  };
}

test('fails soft when historical evidence analysis throws after a successful load', async () => {
  const report = telemetryHarness({ sensorsService: {
    loadSensorHistoryWindow: jest.fn(async () => ({
      source: 'server_sensor_authority', diagnostics: [],
      terrariumHistory: {
        contract_version: 'sensor-telemetry-v2',
        probe_series: [{
          series_id: 'poisoned', recorded_label: 'Poisoned',
          get name() { throw Object.assign(new Error('private descriptor detail'), { code: 'SENSOR_ANALYSIS_FAILED' }); }
        }],
        rows: []
      }
    }))
  } });
  const markdown = await report.buildSensorTelemetryMarkdown(
    { id: 'primary', has_sensors: true }, { timeframe: 7, asOf: AS_OF }
  );
  expect(markdown).toContain('History unavailable — SENSOR_ANALYSIS_FAILED');
  expect(markdown).toContain('Event-response evidence unavailable (SENSOR\\_ANALYSIS\\_FAILED)');
  expect(markdown).not.toContain('private descriptor detail');
});

function coverageContext(report, dailyConsistency, provenance = []) {
  const metric = {
    hygiene: { excluded: { total_excluded: 0 } }, sample_stats: { count: 0 },
    cadence: { available: false }, duration: { available: false, reason: 'insufficient_intervals' },
    first_sample: null, last_sample: null, day_night: { available: false },
    local_hourly_profile: { available: false }
  };
  return report.renderTelemetryEvidenceMarkdown({
    asOfIso: AS_OF, timezone: 'Etc/UTC', timeframe: 3,
    history: { source: 'server_sensor_authority', envelope: { source_exclusion_provenance: provenance } },
    historyStatus: 'ok', latestStatus: 'no_probes', diagnostics: [], descriptors: [descriptor],
    latest: null, roomReference: null,
    evidence: { descriptors: [descriptor], source_exclusion_provenance: provenance, windows: [{
      window: { label: 'Selected', mode: 'selected_period', range_days: 1 },
      schedule: { available: true, photoperiod_hours: 12, night_hours: 12 },
      series: [{ series_id: 'upper', name: 'Upper', metrics: {
        temp_c: { ...metric, bands: { available: false }, warm_opportunity: { available: false } },
        humidity_pct: { ...metric, lights_on_rh: { available: false } }
      } }],
      daily_consistency: dailyConsistency
    }] },
    eventResponse: { scheduleStatus: 'no_saved_schedules' }
  });
}

test('renders report-level source exclusions with deterministic grouping and sanitization', () => {
  const report = telemetryHarness();
  const provenance = [
    { reason: 'unparseable_time', scope: { type: 'report' }, count: 2, source_stage: 'cache' },
    { reason: 'custom_reset', scope: { type: 'report' }, count: 1, source_stage: 'z_stage' },
    { reason: 'custom_reset', scope: { type: 'report' }, count: 3, source_stage: 'a_stage' },
    { reason: 'custom_reset', scope: { type: 'report' }, count: 4, source_stage: 'a_stage' }
  ];
  const markdown = coverageContext(report, { available: false }, provenance);
  expect(markdown).toContain('2 row(s) with unparseable timestamps excluded before window analysis (cache)');
  expect(markdown).toContain('7 reading(s) excluded at a\\_stage (reason: custom\\_reset)');
  expect(markdown).toContain('1 reading(s) excluded at z\\_stage (reason: custom\\_reset)');
  expect(markdown.indexOf('a\\_stage')).toBeLessThan(markdown.indexOf('z\\_stage'));
  expect(markdown).toContain('Daily lights-on humidity consistency unavailable (unavailable)');
  expect(markdown).toContain('Daily air-temperature consistency unavailable (unavailable)');
});

test('renders unavailable and partial daily consistency cells without inventing values', () => {
  const report = telemetryHarness();
  const unavailable = coverageContext(report, { available: true, probes: {
    upper: { humidity: { available: false }, temperature: { available: false } }
  }, cross_probe_spread: { available: false } });
  expect(unavailable).toContain('| Upper | — | — | — | — | n/a (unavailable) |');
  expect(unavailable).toContain('| Upper | — | — | — | n/a (unavailable) |');
  expect(unavailable).toContain('Cross-probe air-temperature spread unavailable (unavailable)');

  const sparse = coverageContext(report, { available: true, probes: { upper: {
    humidity: {
      available: true, expected_complete_dates: 1, covered_complete_dates: 0,
      dates_with_any_lt_80: 1, median_coverage_pct: null,
      median_min_rh: null, min_min_rh: null, max_min_rh: null,
      median_duration_lt_80_ms: null, min_duration_lt_80_ms: null, max_duration_lt_80_ms: null
    },
    temperature: {
      available: true, expected_complete_dates: 1,
      lights_on: { covered_complete_dates: null, median_coverage_pct: null,
        median_max_temp_c: null, min_max_temp_c: null, max_max_temp_c: null },
      lights_off: { available: false }
    }
  } }, cross_probe_spread: {
    available: true, covered_complete_dates: 0, expected_complete_dates: 1,
    median_overlap_coverage_pct: null, median_max_spread_c: null,
    min_max_spread_c: null, max_max_spread_c: null
  } });
  expect(sparse).toContain('| Upper | 0 / 1 | — | — | — | — |');
  expect(sparse).toContain('| Upper | — | — | n/a (unavailable) | n/a (unavailable) |');
  expect(sparse).toContain('| 0 / 1 | — | — |');

  const measured = coverageContext(report, { available: true, probes: { upper: {
    humidity: {
      available: true, expected_complete_dates: 1, covered_complete_dates: 1,
      dates_with_any_lt_80: 1, median_coverage_pct: 100,
      median_min_rh: 79.99, min_min_rh: 79.99, max_min_rh: 80.01,
      median_duration_lt_80_ms: 100, min_duration_lt_80_ms: 100, max_duration_lt_80_ms: 100
    },
    temperature: {
      available: true, expected_complete_dates: 1,
      lights_on: { covered_complete_dates: 1, median_coverage_pct: 100,
        median_max_temp_c: 25, min_max_temp_c: 24, max_max_temp_c: 26 },
      lights_off: { available: true, covered_complete_dates: 1, median_coverage_pct: 100,
        median_min_temp_c: 20, min_min_temp_c: 19, max_min_temp_c: 21 }
    }
  } }, cross_probe_spread: {
    available: true, covered_complete_dates: 1, expected_complete_dates: 1,
    median_overlap_coverage_pct: 100, median_max_spread_c: 4,
    min_max_spread_c: 3, max_max_spread_c: 5
  } });
  expect(measured).toContain('<80% RH (<80% RH - 80.0% RH)');
  expect(measured).toContain('<1m (<1m - <1m)');
  expect(measured).toContain('25.0 °C (24.0 - 26.0 °C)');
  expect(measured).toContain('20.0 °C (19.0 - 21.0 °C)');
  expect(measured).toContain('4.0 °C (3.0 - 5.0 °C)');
});
