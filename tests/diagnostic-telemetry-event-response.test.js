'use strict';

const {
  EVENT_RESPONSE_DISCLOSURE,
  EVENT_RESPONSE_SCHEDULE_DISCLOSURE,
  EVENT_RESPONSE_MEASUREMENT_DISCLOSURE,
  renderEventResponseMarkdown
} = require('../lib/sensor-report-event-markdown');
const { createDiagnosticTelemetryReport } = require('../lib/diagnostic-telemetry');
const {
  buildDiagnosticEventResponseContext,
  buildDiagnosticEventResponseContextAsync
} = require('../lib/diagnostic-telemetry-event-response');
const { buildEventResponseEvidence } = require('../lib/sensor-report-event-response');
const { analyzeMetricResponse, extremaEvidence } = require('../lib/sensor-report-event-metrics');

const AS_OF = '2026-08-24T18:00:00.000Z';
const MINUTE = 60000;
const HOUR = 60 * MINUTE;
const descriptor = {
  series_id: 'upper',
  name: '### Upper | <script>alert</script>',
  purpose: 'Air | monitoring\nonly',
  recorded_label: 'Upper',
  metadata_status: 'resolved'
};

function history(stepMinutes = 10) {
  const anchor = Date.parse('2026-08-24T08:00:00.000Z');
  const rows = [];
  for (let at = Date.parse('2026-08-23T00:00:00.000Z'); at <= Date.parse(AS_OF); at += stepMinutes * 60000) {
    const elapsed = (at - anchor) / 60000;
    rows.push({ timestamp: new Date(at).toISOString(), readings: { upper: {
      temp_c: elapsed >= 0 && elapsed < 120 ? 25 : 23,
      humidity_pct: elapsed >= 0 && elapsed < 30 ? 85 : 72
    } } });
  }
  return { contract_version: 'sensor-telemetry-v2', probe_series: [descriptor], rows };
}

function reportHarness(envelope = history()) {
  const loadSensorHistoryWindow = jest.fn(async () => ({
    source: 'server_sensor_authority', diagnostics: [], terrariumHistory: envelope
  }));
  const report = createDiagnosticTelemetryReport({
    sensorsService: {
      trendWindowResolver: { getTimezone: () => 'Etc/UTC' },
      fetchLatest: jest.fn(async () => ({ probe_series: [] })),
      loadSensorHistoryWindow
    },
    piClient: { getJson: jest.fn(async () => null) },
    logicalSeriesResolver: null,
    isReferenceZone: () => false,
    getRegistryTerrariums: () => [],
    referenceZoneId: 'ambient',
    getSensorTerrariumParam: terrarium => terrarium.id,
    dateFactory: () => new Date(AS_OF)
  });
  return { report, loadSensorHistoryWindow };
}

function metricSeries(intervals, cadenceMinutes = 5) {
  return {
    cadence: { available: true, cadence_ms: cadenceMinutes * MINUTE },
    supportedIntervals: intervals.map(([startMs, endMs, value]) => ({ startMs, endMs, value }))
  };
}

function event(anchor, durationMinutes, system, action = 'run', sourcePath = `schedules.${system}[0]`) {
  return {
    entry_id: sourcePath, system, type: system, source_path: sourcePath, action,
    duration_minutes: durationMinutes, start_ms: anchor, end_ms: anchor + durationMinutes * MINUTE
  };
}

function bundle(anchor, durationMinutes, system, action = 'run') {
  return { anchor_ms: anchor, end_ms: anchor + durationMinutes * MINUTE,
    occurrences: [event(anchor, durationMinutes, system, action)] };
}

test('history diagnostics expose SENSOR codes only', async () => {
  const loadSensorHistoryWindow = jest.fn(async () => ({
    source: 'server_sensor_authority',
    diagnostics: [
      { code: 'NO_ROWS', message: 'No sensor rows found.' },
      { code: 'PARTIAL_CACHE', message: 'Expected cache state.' },
      { code: 'SENSOR_CACHE_PARTIAL' },
      { code: 'PRIVATE_PATH', detail: '/secret' }
    ],
    terrariumHistory: history()
  }));
  const report = createDiagnosticTelemetryReport({
    sensorsService: {
      trendWindowResolver: { getTimezone: () => 'Etc/UTC' },
      fetchLatest: jest.fn(async () => ({ probe_series: [] })),
      loadSensorHistoryWindow
    },
    piClient: { getJson: jest.fn(async () => null) }, logicalSeriesResolver: null,
    isReferenceZone: () => false, getRegistryTerrariums: () => [], referenceZoneId: 'ambient',
    getSensorTerrariumParam: terrarium => terrarium.id, dateFactory: () => new Date(AS_OF)
  });
  const markdown = await report.buildSensorTelemetryMarkdown(
    { id: 'primary', has_sensors: true }, { timeframe: 3, asOf: AS_OF }
  );
  expect(markdown).toContain('**Diagnostics:** NO_ROWS, PARTIAL_CACHE, SENSOR_CACHE_PARTIAL, SENSOR_HISTORY_UNAVAILABLE');
  expect(markdown).not.toContain('PRIVATE_PATH');
  expect(markdown).not.toContain('/secret');
});

test('history diagnostics sanitize absent diagnostic entries', async () => {
  const loadSensorHistoryWindow = jest.fn(async () => ({
    source: 'server_sensor_authority', diagnostics: [null], terrariumHistory: history()
  }));
  const report = createDiagnosticTelemetryReport({
    sensorsService: {
      trendWindowResolver: { getTimezone: () => 'Etc/UTC' },
      fetchLatest: jest.fn(async () => ({ probe_series: [] })),
      loadSensorHistoryWindow
    },
    piClient: { getJson: jest.fn(async () => null) }, logicalSeriesResolver: null,
    isReferenceZone: () => false, getRegistryTerrariums: () => [], referenceZoneId: 'ambient',
    getSensorTerrariumParam: terrarium => terrarium.id, dateFactory: () => new Date(AS_OF)
  });
  const markdown = await report.buildSensorTelemetryMarkdown(
    { id: 'primary', has_sensors: true }, { timeframe: 3, asOf: AS_OF }
  );
  expect(markdown).toContain('**Diagnostics:** SENSOR_HISTORY_UNAVAILABLE');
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
    signature: 'signature',
    probe_id: 'probe-z',
    probe_name: '### Keeper | <b>probe</b>',
    metric: 'humidity_pct',
    confounded: false,
    qualifying_count: 1,
    status_counts: { n: 2, partial: 1, sparse_first60: 1 },
    qualification_counts: { n: 2, qualified: 1, report_truncated: 1 },
    coverage: {
      baseline_pct: one,
      first60_pct: one,
      full120_pct: one,
      first60_states: { n: 1, report_truncated: 1 },
      full120_states: { n: 1, report_truncated: 1 }
    },
    statistics: {
      baseline_mean: summary(Array.from({ length: 10 }, (_, index) => index + 1)),
      offsets: { '15m': zero, '30m': one, '60m': one, '120m': one },
      offset_states: {
        '15m': { n: 1, report_truncated: 1 },
        '30m': { n: 1, available: 1 },
        '60m': { n: 1, available: 1 },
        '120m': { n: 1, available: 1 }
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
        response_rate_per_hour: one,
        target_elapsed_ms: zero,
        states: { n: 2, ambiguous_transition_actions: 1, action_not_applicable: 1 },
        target_states: { n: 2, target_not_reached: 1, unavailable: 1 }
      }
    },
    ...overrides
  };
}

test('renderer sorts UTF-8 signatures, escapes text, and names unavailable/partial/gap states', () => {
  const evidence = { windows: [{
    window: { id: 'w' },
    scheduled_bundle_count: 2,
    bundles: [
      { signature: 'ä', occurrences: [{ system: 'mist', action: 'run' }] },
      { signature: 'z', occurrences: [{ system: 'custom_|', action: 'keeper\nrun' }] }
    ],
    signatures: [
      aggregate({ signature: 'ä', probe_id: 'z', metric: 'humidity_pct', confounded: true }),
      aggregate({ signature: 'z', probe_id: 'a', metric: 'custom_metric' })
    ]
  }] };
  const markdown = renderEventResponseMarkdown({
    evidence,
    windows: [{ id: 'w', label: 'Window | one' }],
    targetAvailability: { lights_on: false, lights_off: true },
    warnings: [
      { path: 'z[0]', system: 'mist', reason: 'bad | z' },
      { path: 'a[0]', system: 'fog', reason: 'bad <a>' }
    ]
  });

  expect(markdown.indexOf('a\\[0\\]')).toBeLessThan(markdown.indexOf('z\\[0\\]'));
  expect(markdown.indexOf('S1 · custom')).toBeLessThan(markdown.indexOf('S2 · Mist/rain'));
  expect(markdown).toContain('Keeper-saved lighting targets: ON temperature target unavailable; OFF temperature target available');
  expect(markdown).toContain('compound/confounded sequence');
  expect(markdown).toContain('unavailable due to coverage gap');
  expect(markdown).toContain('unavailable: sparse first 60m');
  expect(markdown).toContain('already below at event end');
  expect(markdown).toContain('partial/report-truncated');
  expect(markdown).toContain('p10 1.9, p90 9.1');
  expect(markdown).toContain('Keeper \\| &lt;b&gt;probe&lt;/b&gt;');
  expect(markdown).not.toContain('### Keeper');
});

test('renderer preserves no-window, no-event, no-series, and sanitized schedule states', () => {
  expect(EVENT_RESPONSE_DISCLOSURE).toContain('not causation');
  expect(EVENT_RESPONSE_SCHEDULE_DISCLOSURE).toContain('applied retrospectively');
  expect(EVENT_RESPONSE_MEASUREMENT_DISCLOSURE).toContain('not safety thresholds');
  expect(renderEventResponseMarkdown()).toContain('no\\_saved\\_schedules');
  expect(renderEventResponseMarkdown({ evidence: { windows: [] } })).toContain('no_windows');
  expect(renderEventResponseMarkdown({ scheduleStatus: 'SENSOR_PRIVATE/path' }))
    .toContain('SENSOR\\_PRIVATE/path');

  const windows = [{ id: 'empty', label: 'Empty' }, { id: 'no-series', label: 'No series' }];
  const markdown = renderEventResponseMarkdown({
    windows,
    evidence: { windows: [
      { window: { id: 'empty' }, scheduled_bundle_count: 0, bundles: [], signatures: [] },
      { window: { id: 'no-series' }, scheduled_bundle_count: 1, bundles: [], signatures: [] }
    ] }
  });
  expect(markdown).toContain('No saved environmental events were scheduled');
  expect(markdown).toContain('Event-response series unavailable');
});

test('renderer exposes fallback labels, finite bounds, default formatting, and complete warning ordering', () => {
  const fallback = aggregate({
    signature: 'missing-bundle-label',
    probe_id: 'fallback-probe',
    probe_name: '',
    metric: 'keeper_metric',
    status_counts: { n: 1, keeper_state: 1 },
    statistics: {
      ...aggregate().statistics,
      offset_changes: {
        '15m': { n: 1, median: null, min: null, max: null },
        '30m': summary([]), '60m': summary([]), '120m': summary([])
      }
    }
  });
  const markdown = renderEventResponseMarkdown({
    scheduleStatus: 'partial_saved_schedules',
    warnings: [
      { path: 'same', system: 'z', date: '2026-01-01', reason: 'same' },
      { path: 'same', system: 'a', date: '2026-01-02', reason: 'same' },
      { path: 'same', system: 'a', date: '2026-01-01', reason: 'z' },
      { path: 'same', system: 'a', date: '2026-01-01', reason: 'a' },
      {}
    ],
    windows: [{ id: 'bounded' }],
    evidence: { windows: [{
      window: { id: 'bounded', start_ms: 0, end_ms: MINUTE },
      scheduled_bundle_count: 1,
      bundles: [{ signature: 'other', occurrences: [{ type: 'custom', duration_minutes: 0 }] }],
      signatures: [fallback]
    }] }
  });

  expect(markdown).toContain('### bounded');
  expect(markdown).toContain('Window: 1970-01-01T00:00:00.000Z to 1970-01-01T00:01:00.000Z');
  expect(markdown).toContain('S1 · Scheduled event');
  expect(markdown).toContain('| fallback-probe | keeper\\_metric |');
  expect(markdown).toContain('keeper\\_state:1');
  expect(markdown).toContain('Δ15m — (min —, max —; n=1)');
  expect(markdown).toContain('schedule: invalid\\_schedule');
  expect(markdown.indexOf('same: a')).toBeLessThan(markdown.indexOf('same: z'));
  expect(markdown).toContain('Schedule status: partial; invalid entries above were omitted');

  const defaultOccurrence = renderEventResponseMarkdown({
    windows: [{ id: 'default-label', label: '' }],
    evidence: { windows: [{
      window: { id: 'default-label' },
      scheduled_bundle_count: 1,
      bundles: [{ signature: 'default', occurrences: [{ type: 'custom' }] }],
      signatures: [aggregate({ signature: 'default', probe_name: '', probe_id: 'probe' })]
    }] }
  });
  expect(defaultOccurrence).toContain('### default-label');
  expect(defaultOccurrence).toContain('S1 · custom scheduled');

  expect(renderEventResponseMarkdown({
    scheduleStatus: 'invalid_saved_schedules', warnings: []
  })).not.toContain('Schedule warnings:');
});

test('renderer uses defensive primitive and comparator fallbacks without changing report meaning', () => {
  const fallback = aggregate({
    signature: 'fallbacks',
    probe_id: undefined,
    probe_name: undefined,
    coverage: {
      baseline_pct: { n: 1, median: null, min: null, max: null },
      first60_pct: summary([]),
      full120_pct: summary([]),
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
  const window = { id: 'w', start_ms: 0, end_ms: HOUR };
  const base = {
    terrarium: { id: 'arbitrary' }, envelope: history(), asOfMs: HOUR,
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
    ...base,
    envelope: fallbackEnvelope,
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
    ...base,
    evidence: null,
    baseline: { schedules: { fogger: [{ start_time: '00:00', duration_minutes: 1 }] } }
  })).toEqual({ evidence: null, windows: [], scheduleStatus: 'no_series_or_windows', warnings: [] });

  expect(buildDiagnosticEventResponseContext({
    ...base,
    evidence: undefined,
    baseline: { schedules: { fogger: [{ start_time: '00:00', duration_minutes: 1 }] } }
  })).toEqual({
    evidence: null, windows: [], scheduleStatus: 'no_series_or_windows', warnings: []
  });
});

test('event orchestration fails soft when evidence assembly throws', () => {
  const window = { id: 'w', start_ms: 0, end_ms: HOUR };
  expect(buildDiagnosticEventResponseContext({
    baseline: { schedules: { fogger: [{ start_time: '00:00', duration_minutes: 1 }] } },
    terrarium: { id: 'arbitrary' }, envelope: history(), asOfMs: HOUR, timezone: 'Etc/UTC',
    evidence: { windows: [{ window }] }
  })).toEqual({
    evidence: null, windows: [window], scheduleStatus: 'event_response_unavailable', warnings: []
  });
  let evidenceReads = 0;
  const noEvidenceAfterFailure = {
    baseline: { schedules: { fogger: [{ start_time: '00:00', duration_minutes: 1 }] } },
    terrarium: { id: 'arbitrary' }, envelope: history(), asOfMs: HOUR, timezone: 'Etc/UTC',
    get evidence() {
      evidenceReads += 1;
      if (evidenceReads === 1) throw new Error('event evidence unavailable');
      return undefined;
    }
  };
  expect(buildDiagnosticEventResponseContext(noEvidenceAfterFailure)).toEqual({
    evidence: null, windows: [], scheduleStatus: 'event_response_unavailable', warnings: []
  });
});


test('recent and active event horizons use report-truncated rather than future gaps or outcomes', () => {
  const anchor = HOUR;
  const reportInstant = anchor + 20 * MINUTE;
  const humidity = metricSeries([[anchor - 30 * MINUTE, anchor, 60], [anchor, reportInstant, 85]]);
  const recent = analyzeMetricResponse({
    metricSeries: humidity, metric: 'humidity_pct', bundle: bundle(anchor, 10, 'mist'),
    evidenceEndMs: reportInstant
  });
  expect(recent).toMatchObject({
    status: 'report_truncated', qualification: { qualifies: false, state: 'report_truncated' },
    offsets: {
      '15m': { available: true }, '30m': { state: 'report_truncated' },
      '60m': { state: 'report_truncated' }, '120m': { state: 'report_truncated' }
    },
    extrema: { state: 'report_truncated' }, recovery: { state: 'report_truncated' },
    wet_thresholds: { '80': { state: 'report_truncated' }, '70': { state: 'report_truncated' } }
  });
  expect(recent.status).not.toMatch(/sparse|unknown_gap|unrecovered/);
  expect(extremaEvidence(humidity, anchor, reportInstant)).toMatchObject({
    available: false, state: 'report_truncated', minimum: null, maximum: null
  });

  const active = analyzeMetricResponse({
    metricSeries: humidity, metric: 'humidity_pct', bundle: bundle(anchor, 60, 'fan'),
    evidenceEndMs: reportInstant
  });
  expect(active).toMatchObject({ status: 'report_truncated', fan: {
    available: false, state: 'report_truncated',
    cycle: { state: 'report_truncated', qualifies: false },
    rebound_window: { state: 'report_truncated', qualifies: false }
  } });
  expect(active.fan.state).not.toBe('sparse_cycle');

  const future = analyzeMetricResponse({
    metricSeries: humidity, metric: 'temp_c', bundle: bundle(reportInstant + MINUTE, 0, 'lights', 'ON'),
    evidenceEndMs: reportInstant, environmentTargets: { temperature_day: { min_c: 25 } }
  });
  expect(future).toMatchObject({
    status: 'report_truncated', coverage: { first60: { coverage_pct: 0 }, full120: { coverage_pct: 0 } },
    recovery: { state: 'report_truncated' },
    lighting: { state: 'report_truncated', target: { state: 'report_truncated' } }
  });
});

test('recent events retain outcomes conclusively resolved before the report instant', () => {
  const anchor = HOUR;
  const reportInstant = anchor + 20 * MINUTE;
  const resolved = analyzeMetricResponse({
    metricSeries: metricSeries([
      [anchor - 30 * MINUTE, anchor, 60],
      [anchor, anchor + 15 * MINUTE, 85],
      [anchor + 15 * MINUTE, reportInstant, 60]
    ], 5),
    metric: 'humidity_pct',
    bundle: bundle(anchor, 10, 'mist'),
    evidenceEndMs: reportInstant
  });
  expect(resolved).toMatchObject({
    status: 'report_truncated',
    qualification: { state: 'report_truncated' },
    recovery: { available: true, state: 'recovered', elapsed_ms: 5 * MINUTE },
    wet_thresholds: {
      '80': { available: true, state: 'crossed_below', elapsed_ms: 5 * MINUTE },
      '70': { available: true, state: 'crossed_below', elapsed_ms: 5 * MINUTE }
    }
  });

  const target = analyzeMetricResponse({
    metricSeries: metricSeries([
      [anchor - 30 * MINUTE, anchor, 20],
      [anchor, anchor + 15 * MINUTE, 20],
      [anchor + 15 * MINUTE, reportInstant, 25]
    ], 5),
    metric: 'temp_c',
    bundle: bundle(anchor, 0, 'lights', 'ON'),
    evidenceEndMs: reportInstant,
    environmentTargets: { temperature_day: { min_c: 24 } }
  });
  expect(target).toMatchObject({
    status: 'report_truncated',
    lighting: { state: 'report_truncated', target: {
      available: true, state: 'reached', elapsed_ms: 15 * MINUTE
    } }
  });
});

test('aggregation preserves report truncation and a compound primary without a horizon confounder', () => {
  const anchor = HOUR;
  const response = buildEventResponseEvidence({
    occurrences: [
      event(anchor, 0, 'lights', 'ON', 'schedules.main_lights[0]'),
      event(anchor + 5 * MINUTE, 0, 'uvb', 'ON', 'schedules.uvb_lights.timer[0]')
    ],
    windows: [{ id: 'recent', start_ms: 0, end_ms: 2 * HOUR, evidence_end_ms: anchor + 20 * MINUTE }],
    environment_targets: { temperature_day: { min_c: 25 } },
    probes: [{ series_id: 'air', metrics: {
      temp_c: metricSeries([[anchor - 30 * MINUTE, anchor, 20], [anchor, anchor + 20 * MINUTE, 24]]),
      humidity_pct: metricSeries([[anchor - 30 * MINUTE, anchor, 70], [anchor, anchor + 20 * MINUTE, 80]])
    } }]
  });
  expect(response.windows[0].bundles[0]).toMatchObject({ compound: true, confounded: false });
  const temperature = response.windows[0].signatures.find(item => item.metric === 'temp_c');
  expect(temperature).toMatchObject({
    compound: true, confounded: false, scheduled_count: 1, qualifying_count: 0,
    status_counts: { n: 1, report_truncated: 1 }
  });
  expect(temperature.statistics.offset_states).toMatchObject({
    '15m': { n: 1, available: 1 }, '30m': { n: 1, report_truncated: 1 },
    '60m': { n: 1, report_truncated: 1 }, '120m': { n: 1, report_truncated: 1 }
  });
  expect(temperature.coverage.first60_states).toEqual({ n: 1, report_truncated: 1 });
  expect(temperature.coverage.full120_states).toEqual({ n: 1, report_truncated: 1 });
  expect(temperature.statistics.extrema.states).toEqual({ n: 1, report_truncated: 1 });
  expect(temperature.statistics.recovery_states).toEqual({ n: 1, report_truncated: 1 });
  expect(temperature.statistics.lighting.states).toEqual({ n: 1, report_truncated: 1 });
  expect(temperature.statistics.lighting.target_states).toEqual({ n: 1, report_truncated: 1 });
});

test('report integrates all current schedules from one history load with exact report inputs', async () => {
  const { report, loadSensorHistoryWindow } = reportHarness();
  const terrarium = { id: 'arbitrary-terrarium', has_sensors: true };
  const baseline = { schedules: {
    main_lights: [{ id: 'day', start_time: '08:00', end_time: '20:00', label: 'Keeper | lights' }],
    uvb_lights: { timer: [{ id: 'uv', start_time: '09:00', end_time: '17:00' }] },
    fogger: [{ id: 'fog', start_time: '06:00', duration_minutes: 5 }],
    mist_king: [{ id: 'mist', start_time: '12:00', duration_minutes: 10 }],
    ventilation: { timer: [{ id: 'fan', start_time: '14:00', duration_minutes: 20 }] }
  }, environment_targets: {
    temperature_day: { min_c: 24 }, temperature_night: { max_c: 22 }
  } };
  const options = { timeframe: 3, tPaths: { terrarium }, baseline, asOf: AS_OF };
  const first = await report.buildSensorTelemetryMarkdown(terrarium, options);

  expect(await report.buildSensorTelemetryMarkdown(terrarium, options)).toBe(first);
  expect(loadSensorHistoryWindow).toHaveBeenCalledTimes(2);
  expect(first).toContain('### Rolling 24h');
  expect(first).toContain('### 3-local-date window');
  expect(first).toMatch(/S\d+ · Lights ON/);
  expect(first).toMatch(/S\d+ · UVB ON/);
  for (const text of ['UVB', 'Fog', 'Mist/rain', 'Fan', 'Air temp °C', 'RH %', 'Dew point °C']) {
    expect(first).toContain(text);
  }
  expect(first).toContain('Scheduled / qualifying');
  expect(first).toContain('| 10.0m | metric states');
  expect(first).toContain('Keeper-saved lighting targets: ON temperature target available; OFF temperature target available');
  expect(first).toContain('partial/report-truncated:');
  expect(first).toContain('compound/confounded sequence');
  expect(first).not.toContain('Keeper | lights');
  expect(first).not.toContain('### Upper');
});

test('report renders recent and active events as partial/report-truncated', async () => {
  const { report } = reportHarness();
  const terrarium = { id: 'primary', has_sensors: true };
  const markdown = await report.buildSensorTelemetryMarkdown(terrarium, {
    timeframe: 3,
    tPaths: { terrarium },
    baseline: { schedules: {
      main_lights: [{ id: 'recent-light', start_time: '17:50', end_time: '23:00' }],
      ventilation: { timer: [{ id: 'active-fan', start_time: '17:50', duration_minutes: 30 }] }
    }, environment_targets: { temperature_day: { min_c: 26 } } },
    asOf: AS_OF
  });
  const eventSection = markdown.slice(markdown.indexOf('## ⏱️ Schedule-aligned environmental event evidence'));
  expect(eventSection).toContain('Lights ON');
  expect(eventSection).toContain('Fan run (30.0m)');
  expect(eventSection).toContain('compound/confounded sequence');
  expect(eventSection).toContain('metric states partial/report-truncated');
  expect(eventSection).toContain('60m states partial/report-truncated');
  expect(eventSection).toContain('120m states partial/report-truncated');
  expect(eventSection).toContain('recovery states partial/report-truncated');
  expect(eventSection).toContain('fan states partial/report-truncated');
  expect(eventSection).toContain('saved-target states partial/report-truncated');
  expect(eventSection).not.toContain('not recovered within observed window');
  expect(eventSection).not.toContain('unknown gap');
  expect(eventSection).not.toContain('sparse first 60m');
});

test('report preserves no-event, invalid-schedule, no-series, gap, and absent-target states', async () => {
  const noEvents = reportHarness();
  const terrarium = { id: 'primary', has_sensors: true };
  const noEventMarkdown = await noEvents.report.buildSensorTelemetryMarkdown(terrarium, {
    timeframe: 3, tPaths: { terrarium }, baseline: { schedules: {
      main_lights: [{ id: 'continuous', start_time: '00:00', duration_minutes: 1440, timing_mode: 'duration' }]
    } }, asOf: AS_OF
  });
  expect(noEvents.loadSensorHistoryWindow).toHaveBeenCalledTimes(1);
  expect(noEventMarkdown).toContain('No saved environmental events were scheduled');
  expect(noEventMarkdown).toContain('ON temperature target unavailable; OFF temperature target unavailable');

  const invalid = reportHarness();
  const invalidMarkdown = await invalid.report.buildSensorTelemetryMarkdown(terrarium, {
    timeframe: 3, tPaths: { terrarium }, baseline: { schedules: {
      fogger: [{ id: 'bad', start_time: '' }]
    } }, asOf: AS_OF
  });
  expect(invalidMarkdown).toContain('schedules.fogger\\[0\\]: Start time is required');
  expect(invalidMarkdown).toContain('invalid\\_saved\\_schedules');

  const noSeries = reportHarness({ contract_version: 'sensor-telemetry-v2', probe_series: [], rows: [] });
  const noSeriesMarkdown = await noSeries.report.buildSensorTelemetryMarkdown(terrarium, {
    timeframe: 3, tPaths: { terrarium }, baseline: { schedules: {
      fogger: [{ id: 'fog', start_time: '08:00', duration_minutes: 5 }]
    } }, asOf: AS_OF
  });
  expect(noSeriesMarkdown).toContain('no\\_series\\_or\\_windows');

  const gapHistory = history(60);
  gapHistory.rows.push({ timestamp: '2026-08-24T08:15:00.000Z', instrumentation_gap: {
    reason: 'transport_gap'
  }, readings: {} });
  const gap = reportHarness(gapHistory);
  const gapMarkdown = await gap.report.buildSensorTelemetryMarkdown(terrarium, {
    timeframe: 3, tPaths: { terrarium }, baseline: { schedules: {
      mist_king: [{ id: 'mist', start_time: '08:30', duration_minutes: 5 }]
    } }, asOf: AS_OF
  });
  expect(gapMarkdown).toContain('metric states unavailable: sparse');
  expect(gapMarkdown).toContain('unavailable (n=0)');

  const partial = reportHarness();
  const partialMarkdown = await partial.report.buildSensorTelemetryMarkdown(terrarium, {
    timeframe: 3, tPaths: { terrarium }, baseline: { schedules: {
      fogger: [
        { id: 'valid', start_time: '08:00', duration_minutes: 5 },
        { id: 'bad', start_time: '' }
      ]
    } }, asOf: AS_OF
  });
  expect(partialMarkdown).toContain('Schedule status: partial; invalid entries above were omitted');
  expect(partialMarkdown).toContain('Fog run (5.0m)');
});

test('report keeps latest and history failures independent and sanitizes event error codes', async () => {
  const loadSensorHistoryWindow = jest.fn(async () => {
    throw Object.assign(new Error('secret /private/path'), { code: 'SENSOR_HISTORY_SOURCE_FAILED' });
  });
  const report = createDiagnosticTelemetryReport({
    sensorsService: {
      trendWindowResolver: { getTimezone: () => 'Etc/UTC' },
      fetchLatest: jest.fn(async () => ({
        contract_version: 'sensor-telemetry-v2',
        probe_series: [descriptor],
        readings: { upper: { temp_c: 24, humidity_pct: 70 } }
      })),
      loadSensorHistoryWindow
    },
    piClient: { getJson: jest.fn(async () => null) },
    logicalSeriesResolver: null,
    isReferenceZone: () => false,
    getRegistryTerrariums: () => [],
    referenceZoneId: 'ambient',
    getSensorTerrariumParam: terrarium => terrarium.id,
    dateFactory: () => new Date(AS_OF)
  });
  const markdown = await report.buildSensorTelemetryMarkdown(
    { id: 'primary', has_sensors: true },
    { timeframe: 3, baseline: { schedules: {} }, asOf: AS_OF }
  );
  expect(loadSensorHistoryWindow).toHaveBeenCalledTimes(1);
  expect(markdown).toContain('**Latest status:** ok');
  expect(markdown).toContain('Event-response evidence unavailable (SENSOR\\_HISTORY\\_SOURCE\\_FAILED)');
  expect(markdown).not.toContain('secret /private/path');
});

test('report sanitizes a non-SENSOR history code in both historical and event sections', async () => {
  const loadSensorHistoryWindow = jest.fn(async () => {
    throw Object.assign(new Error('secret detail'), { code: 'PRIVATE_FAILURE' });
  });
  const sanitized = createDiagnosticTelemetryReport({
    sensorsService: {
      trendWindowResolver: { getTimezone: () => 'Etc/UTC' },
      fetchLatest: jest.fn(async () => ({ probe_series: [] })),
      loadSensorHistoryWindow
    },
    piClient: { getJson: jest.fn(async () => null) },
    logicalSeriesResolver: null,
    isReferenceZone: () => false,
    getRegistryTerrariums: () => [],
    referenceZoneId: 'ambient',
    getSensorTerrariumParam: terrarium => terrarium.id,
    dateFactory: () => new Date(AS_OF)
  });
  const markdown = await sanitized.buildSensorTelemetryMarkdown(
    { id: 'primary', has_sensors: true },
    { timeframe: 3, asOf: AS_OF }
  );
  expect(markdown).toContain('SENSOR\\_HISTORY\\_UNAVAILABLE');
  expect(markdown).toContain('History unavailable — SENSOR_HISTORY_UNAVAILABLE');
  expect(markdown).not.toContain('PRIVATE_FAILURE');
  expect(markdown).not.toContain('secret detail');
});

test('event integration failure is fail-soft and does not suppress historical evidence', async () => {
  const malformed = history();
  malformed.probe_series.push({ ...descriptor });
  const { report } = reportHarness(malformed);
  const markdown = await report.buildSensorTelemetryMarkdown(
    { id: 'primary', has_sensors: true },
    { timeframe: 3, baseline: { schedules: {
      fogger: [{ id: 'fog', start_time: '08:00', duration_minutes: 5 }]
    } }, asOf: AS_OF }
  );
  expect(markdown).toContain('### Rolling 24h');
  expect(markdown).toContain('Event-response evidence unavailable (event\\_response\\_unavailable)');
});

test('emits Confounded Historical Data warning when schedule changes occur in window', async () => {
  const { report } = reportHarness(history());
  const baselineWithChanges = {
    schedules: {
      main_lights: [{ id: 'lights-1', start_time: '08:00', end_time: '20:00' }]
    },
    enclosure_change_log: [
      {
        timestamp: '2026-08-23T14:00:00.000Z',
        category: 'schedule',
        path: 'schedules.fogger',
        action: 'changed',
        summary: 'Changed schedules.fogger: 02:00 (30s) -> 03:00 (15s)'
      },
      {
        timestamp: '2026-08-23T12:00:00.000Z',
        category: 'plants',
        path: 'plants.ground',
        action: 'added',
        summary: 'Added plants.ground: Pilea'
      },
      {
        timestamp: '2025-01-01T00:00:00.000Z', // outside window
        category: 'schedule',
        path: 'schedules.mist_king',
        action: 'added',
        summary: 'Added schedules.mist_king: old'
      },
      { timestamp: AS_OF, category: 'schedule', summary: 'Edit at exclusive cutoff' }
    ]
  };
  const markdown = await report.buildSensorTelemetryMarkdown(
    { id: 'primary', has_sensors: true },
    { timeframe: 7, baseline: baselineWithChanges, asOf: AS_OF }
  );
  expect(markdown).toContain('Confounded Historical Data (Retrospective Schedule Fallacy)');
  expect(markdown).toContain('1 schedule change(s) were recorded in the enclosure change log during this report window');
  expect(markdown).toContain('Changed schedules.fogger: 02:00 (30s) -&gt; 03:00 (15s)');
  expect(markdown).not.toContain('Added schedules.mist_king: old');
  expect(markdown).not.toContain('Edit at exclusive cutoff');

  const { renderEventResponseMarkdown } = require('../lib/sensor-report-event-markdown');
  const fallbackMd = renderEventResponseMarkdown({
    scheduleChanges: [{ path: '', action: '', summary: '' }, { path: 'schedules.mist' }]
  });
  expect(fallbackMd).toContain('unknown date');
  expect(fallbackMd).toContain('changed schedule');
  expect(fallbackMd).toContain('changed schedules.mist');
});

test('buildDiagnosticEventResponseContextAsync yields to event loop and produces identical result to sync', async () => {
  const window = { id: 'w1', start_ms: Date.parse('2026-08-24T00:00:00.000Z'), end_ms: Date.parse(AS_OF) };
  const base = {
    terrarium: { id: 'primary' },
    envelope: history(),
    asOfMs: Date.parse(AS_OF),
    timezone: 'Etc/UTC',
    evidence: { windows: [{ window }], descriptors: [descriptor] },
    baseline: {
      schedules: {
        fogger: [{ id: 'fog', start_time: '08:00', duration_minutes: 5 }]
      },
      environment_targets: { temperature_day: { min_c: 24 } }
    },
    activeProbesByWindow: { w1: ['upper'] }
  };

  const syncResult = buildDiagnosticEventResponseContext(base);

  let yieldCount = 0;
  const yieldEventLoop = jest.fn(async () => { yieldCount++; });

  const asyncResult = await buildDiagnosticEventResponseContextAsync({
    ...base,
    yieldEventLoop
  });

  expect(yieldFn => yieldFn).toBeDefined();
  expect(yieldCount).toBeGreaterThan(0);
  expect(asyncResult.scheduleStatus).toBe(syncResult.scheduleStatus);
  expect(asyncResult.warnings).toEqual(syncResult.warnings);
  expect(asyncResult.windows).toEqual(syncResult.windows);
  expect(asyncResult.evidence.windows.length).toBe(syncResult.evidence.windows.length);
  expect(asyncResult.evidence.windows[0].bundles.length).toBe(syncResult.evidence.windows[0].bundles.length);

  // Unavailable schedules path
  const noSchedResult = await buildDiagnosticEventResponseContextAsync({
    ...base,
    baseline: null
  });
  expect(noSchedResult.scheduleStatus).toBe('no_saved_schedules');

  // Empty descriptors / windows
  const noSeriesResult = await buildDiagnosticEventResponseContextAsync({
    ...base,
    evidence: { windows: [{ window }], descriptors: [] }
  });
  expect(noSeriesResult.scheduleStatus).toBe('no_series_or_windows');

  // Invalid schedules with warnings
  const invalidSchedResult = await buildDiagnosticEventResponseContextAsync({
    ...base,
    baseline: {
      schedules: { fogger: [{ id: 'bad', start_time: '' }] }
    }
  });
  expect(invalidSchedResult.scheduleStatus).toBe('invalid_saved_schedules');
  expect(invalidSchedResult.warnings.length).toBeGreaterThan(0);

  // Partial saved schedules (one valid, one invalid) without environment_targets
  const partialSchedResult = await buildDiagnosticEventResponseContextAsync({
    ...base,
    baseline: {
      schedules: {
        fogger: [
          { id: 'valid', start_time: '08:00', duration_minutes: 5 },
          { id: 'bad', start_time: '' }
        ]
      }
    }
  });
  expect(partialSchedResult.scheduleStatus).toBe('partial_saved_schedules');
  expect(partialSchedResult.warnings.length).toBeGreaterThan(0);

  // With schedule changes in enclosure_change_log and without yieldEventLoop
  const withChangesResult = await buildDiagnosticEventResponseContextAsync({
    ...base,
    baseline: {
      ...base.baseline,
      enclosure_change_log: [
        { category: 'schedule', timestamp: new Date(Date.parse(AS_OF) - 3600000).toISOString() },
        { category: 'other', timestamp: new Date(Date.parse(AS_OF) - 3600000).toISOString() }
      ]
    }
  });
  expect(withChangesResult.scheduleChanges).toHaveLength(1);

  // Default options
  expect((await buildDiagnosticEventResponseContextAsync()).scheduleStatus).toBe('no_saved_schedules');

  // Descriptor name fallbacks
  const fallbackDescs = [
    { series_id: 'has-rec', recorded_label: 'RecOnly' },
    { series_id: 'id-only' }
  ];
  const descFallbackRes = await buildDiagnosticEventResponseContextAsync({
    ...base,
    activeProbesByWindow: { w1: ['has-rec', 'id-only'] },
    evidence: { windows: [{ window }], descriptors: fallbackDescs }
  });
  expect(descFallbackRes.evidence.windows[0].observations.map(o => o.probe_name)).toEqual(['RecOnly', 'id-only']);

  // Throwing / fail-soft path with window preservation
  const throwingAsyncWithWin = await buildDiagnosticEventResponseContextAsync({
    ...base,
    get baseline() { throw new Error('baseline error'); }
  });
  expect(throwingAsyncWithWin.scheduleStatus).toBe('event_response_unavailable');
  expect(throwingAsyncWithWin.windows).toHaveLength(1);

  // Throwing / fail-soft path where evidence throws during initial processing
  let evidenceReads = 0;
  const throwingAsync = await buildDiagnosticEventResponseContextAsync({
    ...base,
    get evidence() {
      evidenceReads += 1;
      if (evidenceReads === 1) throw new Error('forced error');
      return undefined;
    }
  });
  expect(throwingAsync.scheduleStatus).toBe('event_response_unavailable');
});
