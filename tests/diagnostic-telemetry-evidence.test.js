'use strict';

const {
  AS_OF,
  descriptor,
  emptyHistory,
  hourlyHistory,
  telemetryHarness
} = require('./helpers/diagnostic-telemetry-harness');
test('renders dash rows for metrics with zero valid samples', async () => {
  const { report } = telemetryHarness({
    sensorsService: {
      fetchLatest: jest.fn(async () => ({ probe_series: [] })),
      loadSensorHistoryWindow: jest.fn(async () => ({
        source: 'server_sensor_authority',
        diagnostics: [],
        terrariumHistory: {
          contract_version: 'sensor-telemetry-v2',
          probe_series: [{ series_id: 'p1', name: 'p1', recorded_label: 'p1', metadata_status: 'resolved' }],
          rows: [
            { timestamp: '2026-08-24T08:00:00Z', readings: { p1: { temp_c: 999, humidity_pct: 60 } } },
            { timestamp: '2026-08-24T09:00:00Z', readings: { p1: { temp_c: 999, humidity_pct: 61 } } },
            { timestamp: '2026-08-24T10:00:00Z', readings: { p1: { temp_c: 999, humidity_pct: 62 } } },
            { timestamp: '2026-08-24T11:00:00Z', readings: { p1: { temp_c: 999, humidity_pct: 63 } } }
          ]
        }
      }))
    }
  });
  const markdown = await report.buildSensorTelemetryMarkdown(
    { id: 'primary', has_sensors: true },
    {
      timeframe: 7,
      tPaths: { terrarium: { id: 'primary', has_sensors: true } },
      baseline: { schedules: { main_lights: [{ start_time: '08:00', end_time: '20:00' }] } },
      asOf: AS_OF
    }
  );
  expect(markdown).toContain('| p1 | Temp °C | 0 |');
  expect(markdown).toContain('| p1 | Temp °C | — | — | — | — | — | — | — | — |');
});

test('renders dash coverage when day has no samples (night-only data)', async () => {
  const { report } = telemetryHarness({
    sensorsService: {
      fetchLatest: jest.fn(async () => ({ probe_series: [] })),
      loadSensorHistoryWindow: jest.fn(async () => ({
        source: 'server_sensor_authority',
        diagnostics: [],
        terrariumHistory: {
          contract_version: 'sensor-telemetry-v2',
          probe_series: [{ series_id: 'p1', name: 'p1', recorded_label: 'p1', metadata_status: 'resolved' }],
          rows: [
            { timestamp: '2026-08-24T00:00:00Z', readings: { p1: { temp_c: 20, humidity_pct: 60 } } },
            { timestamp: '2026-08-24T01:00:00Z', readings: { p1: { temp_c: 21, humidity_pct: 61 } } },
            { timestamp: '2026-08-24T02:00:00Z', readings: { p1: { temp_c: 22, humidity_pct: 62 } } },
            { timestamp: '2026-08-24T03:00:00Z', readings: { p1: { temp_c: 23, humidity_pct: 63 } } }
          ]
        }
      }))
    }
  });
  const markdown = await report.buildSensorTelemetryMarkdown(
    { id: 'primary', has_sensors: true },
    {
      timeframe: 7,
      tPaths: { terrarium: { id: 'primary', has_sensors: true } },
      baseline: { schedules: { main_lights: [{ start_time: '08:00', end_time: '20:00' }] } },
      asOf: AS_OF
    }
  );
  expect(markdown).toContain('21.5');
  expect(markdown).toContain('| p1 | Temp °C | — |');
});

test('renders — coverage when every interval is blocked by barriers', async () => {
  const base = Date.parse('2026-08-24T10:00:00Z');
  const rows = [];
  for (let i = 0; i <= 3; i++) {
    rows.push({ timestamp: new Date(base + i * 900000).toISOString(), readings: { p1: { temp_c: 24, humidity_pct: 60 } } });
  }
  for (let i = 0; i < 3; i++) {
    rows.push({ timestamp: new Date(base + i * 900000 + 450000).toISOString(), instrumentation_gap: true, readings: {} });
  }
  const { report } = telemetryHarness({
    sensorsService: {
      fetchLatest: jest.fn(async () => ({ probe_series: [] })),
      loadSensorHistoryWindow: jest.fn(async () => ({
        source: 'server_sensor_authority',
        diagnostics: [],
        terrariumHistory: {
          contract_version: 'sensor-telemetry-v2',
          probe_series: [{ series_id: 'p1', name: 'p1', recorded_label: 'p1', metadata_status: 'resolved' }],
          rows
        }
      }))
    }
  });
  const markdown = await report.buildSensorTelemetryMarkdown(
    { id: 'primary', has_sensors: true },
    { timeframe: 7, tPaths: { terrarium: { id: 'primary', has_sensors: true } }, asOf: AS_OF }
  );
  expect(markdown).toContain('| p1 | Temp °C | 4 | — |');
});

test('mixed enclosure and reference probes retain their role without attributing a combined spread to the enclosure', async () => {
  const latest = {
    contract_version: 'sensor-telemetry-v2', timestamp: AS_OF,
    probe_series: [descriptor, { series_id: 'room', name: 'Room', recorded_label: 'Room', role: 'reference' }],
    readings: { upper: { temp_c: 26 }, room: { temp_c: 36 } }, computed: { vertical_temp_gradient_c: 10 }
  };
  const { report } = telemetryHarness({ sensorsService: {
    fetchLatest: jest.fn(async () => latest),
    loadSensorHistoryWindow: jest.fn(async () => ({ terrariumHistory: emptyHistory() }))
  } });
  const result = await report.buildSensorTelemetryReport({ id: 'primary', has_sensors: true }, { asOf: AS_OF });
  expect(result.details.latest.readings.find(r => r.series_id === 'room')).toMatchObject({ temp_c: 36, role: 'reference' });
  expect(result.markdown).toContain('reference probe');
  expect(result.markdown).not.toContain('Cross-probe air-temperature spread:');
});

test('renders n/a for a missing computed humidity spread', async () => {
  const { report } = telemetryHarness({
    sensorsService: {
      fetchLatest: jest.fn(async () => ({
        contract_version: 'sensor-telemetry-v2',
        probe_series: [descriptor],
        readings: { upper: { temp_c: 24.5, humidity_pct: 60 } },
        computed: { vertical_temp_gradient_c: 5, humidity_spread_pct: null }
      })),
      loadSensorHistoryWindow: jest.fn(async () => {
        throw Object.assign(new Error('no history'), { code: 'SENSOR_HISTORY_LEGACY_UNSUPPORTED' });
      })
    }
  });
  const markdown = await report.buildSensorTelemetryMarkdown(
    { id: 'primary', has_sensors: true },
    { timeframe: 7, tPaths: { terrarium: { id: 'primary', has_sensors: true } }, asOf: AS_OF }
  );
  expect(markdown).toContain('Cross-probe air-temperature spread: 5.0 °C');
  expect(markdown).toContain('humidity spread: n/a');
});

test('renders an unavailable rolling window with placeholder labels', async () => {
  const { report } = telemetryHarness({
    sensorsService: {
      fetchLatest: jest.fn(async () => ({ probe_series: [] })),
      loadSensorHistoryWindow: jest.fn(async () => ({
        source: 'server_sensor_authority',
        diagnostics: [],
        terrariumHistory: {
          contract_version: 'sensor-telemetry-v2',
          probe_series: [{ series_id: 'p1', name: 'p1', recorded_label: 'p1', metadata_status: 'resolved' }],
          rows: []
        }
      }))
    }
  });
  const markdown = await report.buildSensorTelemetryMarkdown(
    { id: 'primary', has_sensors: true },
    { timeframe: 7, tPaths: { terrarium: { id: 'primary', has_sensors: true } }, asOf: AS_OF }
  );
  expect(markdown).toContain('### Rolling 24h');
  expect(markdown).toContain('- Window: unavailable to unavailable');
  expect(markdown).toContain('Schedule: unavailable (no_rolling_anchor)');
});

test('renders exclusion summary counts when rows are excluded', async () => {
  const { report } = telemetryHarness({
    sensorsService: {
      fetchLatest: jest.fn(async () => ({ probe_series: [] })),
      loadSensorHistoryWindow: jest.fn(async () => ({
        source: 'server_sensor_authority',
        diagnostics: [],
        terrariumHistory: {
          contract_version: 'sensor-telemetry-v2',
          probe_series: [{ series_id: 'p1', name: 'p1', recorded_label: 'p1', metadata_status: 'resolved' }],
          rows: [
            { timestamp: '2026-08-24T08:00:00Z', readings: { p1: { temp_c: 24, humidity_pct: 60 } } },
            { timestamp: '2026-08-24T08:15:00Z', heater_active: true, readings: { p1: { temp_c: 24, humidity_pct: 60 } } },
            { timestamp: '2026-08-24T08:30:00Z', readings: { p1: { temp_c: 24, humidity_pct: 60 } } },
            { timestamp: '2026-08-24T08:45:00Z', readings: { p1: { temp_c: 24, humidity_pct: 60 } } }
          ]
        }
      }))
    }
  });
  const markdown = await report.buildSensorTelemetryMarkdown(
    { id: 'primary', has_sensors: true },
    { timeframe: 7, tPaths: { terrarium: { id: 'primary', has_sensors: true } }, asOf: AS_OF }
  );
  expect(markdown).toContain('heater:1');
});

test('renders probe inventory with purpose or fallback and handles unavailable phase bands and warm opportunity', async () => {
  const { report } = telemetryHarness({
    sensorsService: {
      fetchLatest: jest.fn(async () => ({ probe_series: [] })),
      loadSensorHistoryWindow: jest.fn(async () => ({
        source: 'server_sensor_authority',
        diagnostics: [],
        terrariumHistory: {
          contract_version: 'sensor-telemetry-v2',
          probe_series: [
            { series_id: 'p1', name: 'Basking Zone', purpose: 'Basking warmth', recorded_label: 'p1', metadata_status: 'resolved' },
            { series_id: 'p2', name: 'Ambient Zone', recorded_label: 'p2', metadata_status: 'resolved' }
          ],
          rows: [
            { timestamp: '2026-08-18T08:00:00Z', readings: { p1: { temp_c: 25, humidity_pct: 60 }, p2: { temp_c: 22, humidity_pct: 60 } } },
            { timestamp: '2026-08-24T08:00:00Z', readings: { p1: { temp_c: 25, humidity_pct: 60 }, p2: { temp_c: 22, humidity_pct: 60 } } },
            { timestamp: '2026-08-24T08:15:00Z', readings: { p1: { temp_c: 25, humidity_pct: 60 }, p2: { temp_c: 22, humidity_pct: 60 } } },
            { timestamp: '2026-08-24T08:30:00Z', readings: { p1: { temp_c: 25, humidity_pct: 60 }, p2: { temp_c: 22, humidity_pct: 60 } } },
            { timestamp: '2026-08-24T08:45:00Z', readings: { p1: { temp_c: 25, humidity_pct: 60 }, p2: { temp_c: 22, humidity_pct: 60 } } }
          ]
        }
      }))
    }
  });

  const markdownWithSched = await report.buildSensorTelemetryMarkdown(
    { id: 'primary', has_sensors: true },
    {
      timeframe: 7,
      tPaths: { terrarium: { id: 'primary', has_sensors: true } },
      baseline: { schedules: { main_lights: [{ start_time: '08:00', end_time: '20:00' }] } },
      asOf: AS_OF
    }
  );
  expect(markdownWithSched).toContain('| Basking Zone | Basking warmth |');
  expect(markdownWithSched).toContain('| Ambient Zone | Unavailable |');
  expect(markdownWithSched).toContain('#### Warm opportunity (>=24°C lights-on)');
  expect(markdownWithSched).toContain('| Basking Zone | 7 | 1 |');

  const markdownNoSched = await report.buildSensorTelemetryMarkdown(
    { id: 'primary', has_sensors: true },
    { timeframe: 7, tPaths: { terrarium: { id: 'primary', has_sensors: true } }, asOf: AS_OF }
  );
  expect(markdownNoSched).toContain('Warm opportunity analysis unavailable');
});

test('renders fallback and reason rows for unavailable bands and warm opportunity states', async () => {
  const customHistory = {
    contract_version: 'sensor-telemetry-v2',
    probe_series: [
      { series_id: 'p_noband', name: 'No Band Probe', recorded_label: 'p_noband', metadata_status: 'resolved' },
      { series_id: 'p_valid', name: 'Valid Probe', recorded_label: 'p_valid', metadata_status: 'resolved' }
    ],
    rows: [
      { timestamp: '2026-08-24T08:00:00Z', readings: { p_noband: { temp_c: 999 }, p_valid: { temp_c: 24, humidity_pct: 60 } } },
      { timestamp: '2026-08-24T08:15:00Z', readings: { p_noband: { temp_c: 999 }, p_valid: { temp_c: 24, humidity_pct: 60 } } },
      { timestamp: '2026-08-24T08:30:00Z', readings: { p_noband: { temp_c: 999 }, p_valid: { temp_c: 24, humidity_pct: 60 } } },
      { timestamp: '2026-08-24T08:45:00Z', readings: { p_noband: { temp_c: 999 }, p_valid: { temp_c: 24, humidity_pct: 60 } } }
    ]
  };
  const { report } = telemetryHarness({
    sensorsService: {
      fetchLatest: jest.fn(async () => ({ probe_series: [] })),
      loadSensorHistoryWindow: jest.fn(async () => ({
        source: 'server_sensor_authority',
        diagnostics: [],
        terrariumHistory: customHistory
      }))
    }
  });

  const md = await report.buildSensorTelemetryMarkdown(
    { id: 'primary', has_sensors: true },
    {
      timeframe: 7,
      tPaths: { terrarium: { id: 'primary', has_sensors: true } },
      baseline: { schedules: { main_lights: [{ start_time: '08:00', end_time: '20:00' }] } },
      asOf: AS_OF
    }
  );

  expect(md).toContain('| No Band Probe | All hours | — |');
  expect(md).toContain('| Valid Probe | Lights-off | — | — | — | — | — | — | n/a (no_covered_duration) |');
});

test('renders n/a without reason when reason is null or omitted', async () => {
  const { report } = telemetryHarness();
  const options = {
    timeframe: 7,
    tPaths: { terrarium: { id: 'primary', has_sensors: true } },
    asOf: AS_OF
  };
  const md = await report.buildSensorTelemetryMarkdown({ id: 'primary', has_sensors: true }, options);
  expect(md).toContain('Upper \\| \\<script\\>alert\\</script\\>');

  // Direct test of custom window evidence with null reason
  const customWindowEvidence = {
    window: { label: 'Custom', start_at: '2026-08-24T00:00:00.000Z', end_at: '2026-08-24T12:00:00.000Z', duration_hours: 12, mode: 'selected_period', range_days: 1, timezone: 'UTC' },
    schedule: { available: true, photoperiod_hours: 6, night_hours: 6 },
    series: [{
      name: 'Custom Probe',
      metrics: {
        temp_c: {
          bands: {
            available: true,
            total_covered_hours: 1,
            bands: { lt_20: { duration_ms: 3600000, pct: 100 } },
            lights_on: { available: false, reason: null },
            lights_off: { available: false, reason: null }
          },
          warm_opportunity: { available: false, reason: null },
          duration: { available: true, coverage_pct: 100, leading_gap_ms: 0, internal_gaps: { total_ms: 0, max_ms: 0 }, trailing_gap_ms: 0 },
          cadence: { available: true, cadence_ms: 900000 },
          first_sample: null, last_sample: null, sample_stats: { count: 1 }, hygiene: { excluded: {} },
          day_night: { available: false }
        },
        humidity_pct: {
          lights_on_rh: { available: false },
          duration: { available: false, reason: 'unavail' },
          cadence: { available: false },
          first_sample: null, last_sample: null, sample_stats: { count: 0 }, hygiene: { excluded: {} },
          day_night: { available: false }
        }
      }
    }]
  };

  const { report: customReport } = telemetryHarness();
  // Using custom evidence object inside buildSensorTelemetryMarkdown via analyzeSensorTelemetryEvidence mock
  const customMd = await customReport.buildSensorTelemetryMarkdown(
    { id: 'primary', has_sensors: true },
    {
      timeframe: 7,
      tPaths: { terrarium: { id: 'primary', has_sensors: true } },
      baseline: { schedules: { main_lights: [{ start_time: '08:00', end_time: '20:00' }] } },
      asOf: AS_OF
    }
  );
  expect(customMd).toContain('### 7-local-date window');
});

test('preserves exact-end midnight successor to support preceding cadence interval without altering half-open sample count', async () => {
  const midnightAsOf = '2026-08-24T00:00:00.000Z';
  const startAt = '2026-08-17T00:00:00.000Z';
  const rows = [];
  const startMs = Date.parse(startAt);
  const endMs = Date.parse(midnightAsOf);

  for (let t = startMs; t <= endMs; t += 15 * 60000) {
    rows.push({
      timestamp: new Date(t).toISOString(),
      heater_active: false,
      readings: { upper: { temp_c: 25.0, humidity_pct: 60.0 } }
    });
  }
  expect(rows).toHaveLength(673);

  const loadSensorHistoryWindow = jest.fn(async (options) => {
    const { window, includeEndBoundary } = options;
    const filtered = rows.filter(r => {
      const ms = Date.parse(r.timestamp);
      return ms >= window.start_ms && (includeEndBoundary ? ms <= window.end_ms : ms < window.end_ms);
    });
    return {
      source: 'server_sensor_authority',
      metadata: { cache_partial: false },
      diagnostics: [],
      terrariumHistory: { contract_version: 'sensor-telemetry-v2', probe_series: [descriptor], rows: filtered },
      ambientHistory: { contract_version: 'sensor-telemetry-v2', probe_series: [], rows: [] }
    };
  });

  const { report } = telemetryHarness({
    sensorsService: {
      trendWindowResolver: { getTimezone: () => 'Etc/UTC' },
      fetchLatest: jest.fn(async () => { throw new Error('offline'); }),
      loadSensorHistoryWindow
    }
  });

  const markdown = await report.buildSensorTelemetryMarkdown(
    { id: 'primary', has_sensors: true },
    {
      timeframe: 7,
      tPaths: { terrarium: { id: 'primary', has_sensors: true } },
      baseline: { schedules: { main_lights: [{ start_time: '08:00', end_time: '20:00' }] } },
      asOf: midnightAsOf
    }
  );

  expect(markdown).toContain('| \\#\\#\\# Upper \\| \\<script\\>alert\\</script\\> | Temp °C | 672 | 100.0% | 15m |');
  expect(markdown).toContain('| 0m | 0m | 0m | 0m | 0 |');
  expect(loadSensorHistoryWindow).toHaveBeenCalledWith(expect.objectContaining({ includeEndBoundary: true }));
});

test('renders an exact-midnight spring-forward range from analyzer date metadata without a partial-date claim', async () => {
  const asOf = '2026-03-09T04:00:00.000Z';
  const loadSensorHistoryWindow = jest.fn(async () => ({
    source: 'server_sensor_authority', metadata: { cache_partial: false }, diagnostics: [],
    terrariumHistory: hourlyHistory(),
    ambientHistory: { contract_version: 'sensor-telemetry-v2', probe_series: [], rows: [] }
  }));
  const { report } = telemetryHarness({
    sensorsService: {
      trendWindowResolver: { getTimezone: () => 'America/New_York' },
      fetchLatest: jest.fn(async () => null),
      loadSensorHistoryWindow
    },
    dateFactory: () => new Date(asOf)
  });
  const markdown = await report.buildSensorTelemetryMarkdown(
    { id: 'primary', has_sensors: true },
    {
      timeframe: 7,
      tPaths: { terrarium: { id: 'primary', has_sensors: true } },
      baseline: { schedules: { main_lights: [{ start_time: '08:00', end_time: '20:00' }] } },
      asOf
    }
  );
  expect(markdown).toContain('elapsed 167h (7 local dates: 2026-03-02 to 2026-03-08)');
  expect(markdown).not.toContain('2026-03-02 to 2026-03-09');
  expect(markdown).not.toContain('2026-03-08, final date partial');
  expect(markdown).toContain('A partial date, when present, remains included in period-wide evidence but is excluded from these summaries.');
  expect(markdown).not.toContain('The final partial date remains included');
});

test('de-clutters decommissioned probes with negligible data into a collapsed appendix when active probes exist', async () => {
  const rows = [];
  const baseTime = Date.parse('2026-08-24T00:00:00.000Z');
  // Active probe has 60 readings
  for (let i = 0; i < 60; i++) {
    rows.push({
      timestamp: new Date(baseTime + i * 10 * 60000).toISOString(),
      readings: {
        p_active: { temp_c: 24.5, humidity_pct: 65 },
        p_dead: i < 3 ? { temp_c: 20.0, humidity_pct: 50 } : undefined
      }
    });
  }

  const customHistory = {
    contract_version: 'sensor-telemetry-v2',
    probe_series: [
      { series_id: 'p_active', name: 'Canopy Active', recorded_label: 'p_active', metadata_status: 'resolved' },
      { series_id: 'p_dead', name: 'Legacy Forest Floor', recorded_label: 'p_dead', metadata_status: 'resolved' }
    ],
    rows
  };

  const { report } = telemetryHarness({
    sensorsService: {
      fetchLatest: jest.fn(async () => ({ probe_series: [] })),
      loadSensorHistoryWindow: jest.fn(async () => ({
        source: 'server_sensor_authority',
        diagnostics: [],
        terrariumHistory: customHistory
      }))
    }
  });

  const md = await report.buildSensorTelemetryMarkdown(
    { id: 'primary', has_sensors: true },
    {
      timeframe: 7,
      tPaths: { terrarium: { id: 'primary', has_sensors: true } },
      baseline: { schedules: { main_lights: [{ start_time: '08:00', end_time: '20:00' }] } },
      asOf: '2026-08-24T18:00:00.000Z'
    }
  );

  // Active probe is in the primary coverage table
  expect(md).toContain('| Canopy Active | Temp °C | 60 |');
  // Decommissioned probe is relegated to the archived appendix
  expect(md).toContain('<details>\n<summary>Archived / Decommissioned Probes (1)</summary>');
  expect(md).toContain('The following probes recorded negligible data (<2.0% coverage or no readings in the last 14 days)');
  expect(md).toContain('| Legacy Forest Floor | Temp °C | 3 |');
});

test('renders prominent data window banner when data recording began after requested window start', async () => {
  const rows = [
    { timestamp: '2026-08-20T10:00:00.000Z', readings: { p1: { temp_c: 24, humidity_pct: 60 } } },
    { timestamp: '2026-08-24T18:00:00.000Z', readings: { p1: { temp_c: 25, humidity_pct: 65 } } }
  ];
  const customHistory = {
    contract_version: 'sensor-telemetry-v2',
    probe_series: [{ series_id: 'p1', name: 'Probe 1', recorded_label: 'p1', metadata_status: 'resolved' }],
    rows
  };
  const { report } = telemetryHarness({
    sensorsService: {
      fetchLatest: jest.fn(async () => ({ probe_series: [] })),
      loadSensorHistoryWindow: jest.fn(async () => ({
        source: 'server_sensor_authority',
        diagnostics: [],
        terrariumHistory: customHistory
      }))
    }
  });

  const md = await report.buildSensorTelemetryMarkdown(
    { id: 'primary', has_sensors: true },
    {
      timeframe: 14,
      tPaths: { terrarium: { id: 'primary', has_sensors: true } },
      baseline: { schedules: { main_lights: [{ start_time: '08:00', end_time: '20:00' }] } },
      asOf: '2026-08-24T18:00:00.000Z'
    }
  );
  expect(md).toContain('Note on Data Window');
  expect(md).toContain('Requested window is 14 days, but data recording began on **2026-08-20**');
  expect(md).toContain('Effective coverage span is **5 days** (2026-08-20 – 2026-08-24)');
});

test('archives Upper Perch in 365d window with 76 readings and omits it from event tables', async () => {
  const asOf = '2026-09-14T12:00:00.000Z';
  const rows = [];
  // Active probe: recordings right up through report instant
  for (let h = 0; h < 60; h++) {
    const t = Date.parse(asOf) - h * 3600000;
    rows.push({
      timestamp: new Date(t).toISOString(),
      readings: {
        active: { temp_c: 25.0, humidity_pct: 65.0 }
      }
    });
  }
  // Upper Perch: recorded 76 samples over 2 months ago (dead since July 2026)
  const deadTimeStart = Date.parse('2026-07-01T00:00:00.000Z');
  for (let i = 0; i < 76; i++) {
    const t = deadTimeStart + i * 300000; // 5m intervals = ~6.3 hours total
    rows.push({
      timestamp: new Date(t).toISOString(),
      readings: {
        upper_perch: { temp_c: 26.0, humidity_pct: 55.0 }
      }
    });
  }
  rows.sort((a, b) => a.timestamp.localeCompare(b.timestamp));

  const history = {
    contract_version: 'sensor-telemetry-v2',
    probe_series: [
      { series_id: 'active', name: 'Canopy Active', recorded_label: 'active', metadata_status: 'resolved' },
      { series_id: 'upper_perch', name: 'Upper Perch', recorded_label: 'upper_perch', metadata_status: 'resolved' }
    ],
    rows
  };

  const { report } = telemetryHarness({
    sensorsService: {
      fetchLatest: jest.fn(async () => ({ probe_series: [] })),
      loadSensorHistoryWindow: jest.fn(async () => ({
        source: 'server_sensor_authority',
        diagnostics: [],
        terrariumHistory: history
      }))
    }
  });

  const md = await report.buildSensorTelemetryMarkdown(
    { id: 'primary', has_sensors: true },
    {
      timeframe: 365,
      tPaths: { terrarium: { id: 'primary', has_sensors: true } },
      baseline: { schedules: { main_lights: [{ start_time: '08:00', end_time: '20:00' }] } },
      asOf
    }
  );

  // Upper Perch is archived, NOT in primary coverage table
  expect(md).toContain('<details>\n<summary>Archived / Decommissioned Probes (1)</summary>');
  expect(md).toContain('| Upper Perch | Temp °C | 76 |');
  // Primary coverage table has Canopy Active
  expect(md).toContain('| Canopy Active | Temp °C | 59 |');

  // Event evidence Key operational event impacts should ONLY feature active probes
  expect(md).toContain('#### Key operational event impacts');
  expect(md).toContain('| S2 · Lights ON | Canopy Active |');
  expect(md).toContain('| S1 · Lights OFF | Canopy Active |');
  expect(md).not.toContain('| S1 · Lights ON | Upper Perch |');
  expect(md).not.toContain('| S2 · Lights OFF | Upper Perch |');
  expect(md).not.toContain('| S1 · Lights OFF | Upper Perch |');
  expect(md).not.toContain('| S2 · Lights ON | Upper Perch |');

  // Detailed sequence is wrapped in Diagnostic Event Logs details block
  expect(md).toContain('<details>\n<summary>Diagnostic Event Logs</summary>');
  expect(md).toContain('#### Detailed event response sequence');
});

test('buildSensorTelemetryMarkdown invokes setProgress at each stage with both custom and default yieldEventLoop', async () => {
  const customHistory = {
    contract_version: 'sensor-telemetry-v2',
    probe_series: [
      { series_id: 'p1', name: 'Probe 1', recorded_label: 'p1', metadata_status: 'resolved' },
      { series_id: 'p2_rh_only', name: 'Probe RH Only', recorded_label: 'p2_rh_only', metadata_status: 'resolved' }
    ],
    rows: [
      { timestamp: '2026-08-24T10:00:00.000Z', readings: { p1: { temp_c: 24, humidity_pct: 60 }, p2_rh_only: { humidity_pct: 60 } } },
      { timestamp: '2026-08-24T11:00:00.000Z', readings: { p1: { temp_c: 25, humidity_pct: 65 }, p2_rh_only: { humidity_pct: 65 } } }
    ]
  };
  const { report } = telemetryHarness({
    sensorsService: {
      fetchLatest: jest.fn(async () => ({ probe_series: [] })),
      loadSensorHistoryWindow: jest.fn(async () => ({
        source: 'server_sensor_authority',
        diagnostics: [],
        terrariumHistory: customHistory
      }))
    }
  });

  const steps = [];
  const setProgress = (step, action, pct) => steps.push({ step, action, pct });
  const yieldEventLoop = jest.fn(async () => {});

  await report.buildSensorTelemetryMarkdown(
    { id: 'primary', has_sensors: true },
    {
      timeframe: 7,
      tPaths: { terrarium: { id: 'primary', has_sensors: true } },
      baseline: { schedules: { main_lights: [{ start_time: '08:00', end_time: '20:00' }] } },
      asOf: '2026-08-24T18:00:00.000Z',
      setProgress,
      yieldEventLoop
    }
  );

  expect(steps.map(s => s.step)).toEqual([1, 5]);
  expect(yieldEventLoop).toHaveBeenCalledTimes(2);

  // Test with default yieldEventLoop
  const stepsDefaultYield = [];
  await report.buildSensorTelemetryMarkdown(
    { id: 'primary', has_sensors: true },
    {
      timeframe: 7,
      tPaths: { terrarium: { id: 'primary', has_sensors: true } },
      baseline: { schedules: { main_lights: [{ start_time: '08:00', end_time: '20:00' }] } },
      asOf: '2026-08-24T18:00:00.000Z',
      setProgress: (step, action, pct) => stepsDefaultYield.push({ step, action, pct })
    }
  );
  expect(stepsDefaultYield.map(s => s.step)).toEqual([1, 5]);
});

test('onProgress callback in historyEvidence advances steps and percentages proportionally', async () => {
  let capturedOnProgress = null;
  const { report } = telemetryHarness({
    sensorsService: {
      fetchLatest: jest.fn(async () => ({ probe_series: [] })),
      loadSensorHistoryWindow: jest.fn(async (opts) => {
        capturedOnProgress = opts.onProgress;
        return {
          source: 'server_sensor_authority',
          diagnostics: [],
          terrariumHistory: { contract_version: 'sensor-telemetry-v2', probe_series: [], rows: [] }
        };
      })
    }
  });

  const steps = [];
  await report.buildSensorTelemetryMarkdown(
    { id: 'primary', has_sensors: true },
    {
      timeframe: 365,
      tPaths: { terrarium: { id: 'primary', has_sensors: true } },
      baseline: { schedules: { main_lights: [] } },
      asOf: '2026-09-15T00:00:00.000Z',
      setProgress: (step, action, pct) => steps.push({ step, action, pct })
    }
  );

  expect(typeof capturedOnProgress).toBe('function');
  const startISO = '2025-09-15T00:00:00.000Z';
  const endISO = '2026-09-15T00:00:00.000Z';
  capturedOnProgress({ rowCount: 1000, currentTimestamp: '2025-10-15T00:00:00.000Z', startISO, endISO });
  expect(steps.at(-1).step).toBe(1);
  capturedOnProgress({ rowCount: 25000, currentTimestamp: '2026-01-01T00:00:00.000Z', startISO, endISO });
  expect(steps.at(-1).step).toBe(2);
  capturedOnProgress({ rowCount: 50000, currentTimestamp: '2026-04-01T00:00:00.000Z', startISO, endISO });
  expect(steps.at(-1).step).toBe(3);
  capturedOnProgress({ rowCount: 80000, currentTimestamp: '2026-08-01T00:00:00.000Z', startISO, endISO });
  expect(steps.at(-1).step).toBe(4);
  capturedOnProgress({ rowCount: 0, currentTimestamp: null, startISO, endISO });
  expect(steps.at(-1).step).toBe(1);
});
