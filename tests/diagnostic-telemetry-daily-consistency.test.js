'use strict';

const {
  createDiagnosticTelemetryReport
} = require('../lib/diagnostic-telemetry');

const AS_OF = '2026-08-24T18:00:00.000Z';
const descriptor = {
  series_id: 'upper',
  name: '### Upper | <script>alert</script>',
  purpose: 'Air | monitoring\nonly',
  recorded_label: 'Upper',
  metadata_status: 'resolved'
};

function telemetryHarness(overrides = {}) {
  const loadSensorHistoryWindow = jest.fn(async () => ({
    source: 'server_sensor_authority',
    metadata: { cache_partial: false },
    diagnostics: [],
    terrariumHistory: { contract_version: 'sensor-telemetry-v2', probe_series: [descriptor], rows: [] },
    ambientHistory: { contract_version: 'sensor-telemetry-v2', probe_series: [], rows: [] }
  }));
  const sensorsService = {
    trendWindowResolver: { getTimezone: () => 'Etc/UTC' },
    fetchLatest: jest.fn(async () => { throw new Error('latest private failure'); }),
    loadSensorHistoryWindow,
    ...overrides.sensorsService
  };
  const report = createDiagnosticTelemetryReport({
    sensorsService,
    piClient: { getJson: jest.fn(async () => null) },
    logicalSeriesResolver: null,
    isReferenceZone: terrarium => terrarium?.role === 'reference',
    getRegistryTerrariums: () => [],
    referenceZoneId: 'ambient',
    getSensorTerrariumParam: terrarium => terrarium.id,
    dateFactory: () => new Date(AS_OF),
    ...overrides
  });
  return { report, sensorsService, loadSensorHistoryWindow };
}

test('renders daily consistency tables and cross-probe air-temperature spread', async () => {
  const multiProbeDescriptor2 = {
    series_id: 'lower',
    name: 'Lower Floor',
    purpose: 'Floor microclimate',
    recorded_label: 'Lower',
    metadata_status: 'resolved'
  };
  function multiProbeHistory() {
    const start = Date.parse('2026-08-10T00:00:00.000Z');
    const end = Date.parse('2026-08-24T18:00:00.000Z');
    const rows = [];
    for (let at = start; at < end; at += 3600000) {
      const hour = new Date(at).getUTCHours();
      rows.push({
        timestamp: new Date(at).toISOString(),
        heater_active: false,
        readings: {
          upper: { temp_c: 24 + (hour / 12), humidity_pct: 65 + (hour % 4) },
          lower: { temp_c: 20 + (hour / 12), humidity_pct: 75 + (hour % 3) }
        }
      });
    }
    return { contract_version: 'sensor-telemetry-v2', probe_series: [descriptor, multiProbeDescriptor2], rows };
  }
  const { report } = telemetryHarness({
    sensorsService: {
      trendWindowResolver: { getTimezone: () => 'Etc/UTC' },
      fetchLatest: jest.fn(async () => null),
      loadSensorHistoryWindow: jest.fn(async () => ({
        source: 'server_sensor_authority', metadata: { cache_partial: false }, diagnostics: [],
        terrariumHistory: multiProbeHistory(),
        ambientHistory: { contract_version: 'sensor-telemetry-v2', probe_series: [], rows: [] }
      }))
    }
  });

  const markdown = await report.buildSensorTelemetryMarkdown(
    { id: 'primary', has_sensors: true },
    {
      timeframe: 14,
      tPaths: { terrarium: { id: 'primary', has_sensors: true } },
      baseline: { schedules: { main_lights: [{ start_time: '08:00', end_time: '20:00' }] } },
      asOf: AS_OF
    }
  );

  expect(markdown).toContain('#### Daily lights-on humidity consistency');
  expect(markdown).toContain('| Probe | Dates | Median coverage | Daily min RH median (range) | Daily hours <80% median (range) | Dates with any <80% |');
  expect(markdown).toContain('#### Daily air-temperature consistency');
  expect(markdown).toContain('| Probe | Lights-on dates / coverage | Daily max air temp median (range) | Lights-off dates / coverage | Daily min air temp median (range) |');
  expect(markdown).toContain('#### Cross-probe air-temperature spread');
  expect(markdown).toContain('| Dates with overlap / expected | Median overlap coverage | Daily max spread median (range) |');
  expect(markdown).toContain('> Consistency medians and ranges use complete local dates. A partial date, when present, remains included in period-wide evidence but is excluded from these summaries.');

  const fahrenheitMarkdown = await report.buildSensorTelemetryMarkdown(
    { id: 'primary', has_sensors: true },
    {
      timeframe: 14,
      tPaths: { terrarium: { id: 'primary', has_sensors: true } },
      baseline: { schedules: { main_lights: [{ start_time: '08:00', end_time: '20:00' }] } },
      asOf: AS_OF,
      temperatureUnit: 'f'
    }
  );
  expect(fahrenheitMarkdown).toContain('#### Cross-probe air-temperature spread');
  expect(fahrenheitMarkdown).toContain('°F');
});

test('renders daily consistency fallback notes when schedule is missing or unavailable', async () => {
  const { report } = telemetryHarness();
  const markdown = await report.buildSensorTelemetryMarkdown(
    { id: 'primary', has_sensors: true },
    {
      timeframe: 7,
      tPaths: { terrarium: { id: 'primary', has_sensors: true } },
      baseline: null,
      asOf: AS_OF
    }
  );
  expect(markdown).toContain('> Daily lights-on humidity consistency unavailable (missing_schedule).');
  expect(markdown).toContain('> Daily air-temperature consistency unavailable (missing_schedule).');
  expect(markdown).toContain('> Cross-probe air-temperature spread unavailable (missing_schedule).');
});

test('renders strict sub-80 RH minima and brief positive durations without rounding them away', () => {
  const { report } = telemetryHarness();
  const metricMock = {
    hygiene: { excluded: { total_excluded: 0 } }, sample_stats: { count: 0 },
    cadence: { available: false }, duration: { available: false, reason: 'insufficient_intervals' },
    day_night: { available: false }, local_hourly_profile: { available: false }
  };
  const series = {
    series_id: 'upper', name: 'Upper',
    metrics: {
      temp_c: { ...metricMock, bands: { available: false }, warm_opportunity: { available: false, reason: 'unsupported' } },
      humidity_pct: { ...metricMock, lights_on_rh: { available: false } }
    }
  };
  const windowEvidence = {
    window: { label: '3-local-date window', mode: 'selected_period', range_days: 3, start_date: '2026-08-22', end_date: '2026-08-24' },
    schedule: { available: true, photoperiod_hours: 24, night_hours: 48 },
    series: [series],
    daily_consistency: {
      available: true,
      probes: {
        upper: {
          humidity: {
            available: true, expected_complete_dates: 2, covered_complete_dates: 2,
            dates_with_any_lt_80: 1, median_coverage_pct: 100,
            median_min_rh: 79.99, min_min_rh: 79.99, max_min_rh: 80.01,
            median_duration_lt_80_ms: 100, min_duration_lt_80_ms: 100, max_duration_lt_80_ms: 100
          },
          temperature: { available: false, reason: 'unsupported' }
        }
      },
      cross_probe_spread: { available: false, reason: 'insufficient_probes' }
    }
  };
  const markdown = report.renderTelemetryEvidenceMarkdown({
    asOfIso: AS_OF, timezone: 'Etc/UTC', timeframe: 3,
    history: { source: 'server_sensor_authority' }, historyStatus: 'ok', latestStatus: 'no_probes',
    diagnostics: [], descriptors: [descriptor], latest: null, roomReference: null,
    evidence: { descriptors: [descriptor], windows: [windowEvidence] }
  });
  expect(markdown).toContain('<80% RH (<80% RH - 80.0% RH)');
  expect(markdown).toContain('<1m (<1m - <1m)');
  expect(markdown).not.toContain('0.0h');
});

test('renders daily consistency fallback cells for 24h lights-on and single-probe setup', async () => {
  // Single probe with 24h lights on (0h lights-off):
  const singleProbeHistory = {
    contract_version: 'sensor-telemetry-v2',
    probe_series: [descriptor],
    rows: [
      {
        timestamp: '2026-08-23T10:00:00.000Z',
        heater_active: false,
        readings: { upper: { temp_c: 24.5, humidity_pct: 65 } }
      },
      {
        timestamp: '2026-08-23T11:00:00.000Z',
        heater_active: false,
        readings: { upper: { temp_c: 25.0, humidity_pct: 64 } }
      },
      {
        timestamp: '2026-08-23T12:00:00.000Z',
        heater_active: false,
        readings: { upper: { temp_c: 25.5, humidity_pct: 63 } }
      },
      {
        timestamp: '2026-08-23T13:00:00.000Z',
        heater_active: false,
        readings: { upper: { temp_c: 26.0, humidity_pct: 62 } }
      }
    ]
  };
  const { report } = telemetryHarness({
    sensorsService: {
      trendWindowResolver: { getTimezone: () => 'Etc/UTC' },
      fetchLatest: jest.fn(async () => null),
      loadSensorHistoryWindow: jest.fn(async () => ({
        source: 'server_sensor_authority', metadata: { cache_partial: false }, diagnostics: [],
        terrariumHistory: singleProbeHistory,
        ambientHistory: { contract_version: 'sensor-telemetry-v2', probe_series: [], rows: [] }
      }))
    }
  });

  const markdown = await report.buildSensorTelemetryMarkdown(
    { id: 'primary', has_sensors: true },
    {
      timeframe: 7,
      tPaths: { terrarium: { id: 'primary', has_sensors: true } },
      baseline: { schedules: { main_lights: [{ start_time: '00:00', duration_minutes: 1440, timing_mode: 'duration' }] } },
      asOf: '2026-08-24T00:00:00.000Z'
    }
  );

  expect(markdown).toContain('n/a (no_lights_off_scheduled)');
  expect(markdown).toContain('> Cross-probe air-temperature spread unavailable (insufficient_probes).');
});

test('renders daily consistency fallback states when consistency or probe metrics are unavailable', async () => {
  const { report } = telemetryHarness({
    sensorsService: {
      trendWindowResolver: { getTimezone: () => 'Etc/UTC' },
      fetchLatest: jest.fn(async () => null),
      loadSensorHistoryWindow: jest.fn(async () => ({
        source: 'server_sensor_authority', metadata: { cache_partial: false }, diagnostics: [],
        terrariumHistory: {
          contract_version: 'sensor-telemetry-v2',
          probe_series: [descriptor],
          // insufficient rows -> cadence unavailable -> metrics unavailable
          rows: [
            {
              timestamp: '2026-08-23T10:00:00.000Z',
              heater_active: false,
              readings: { upper: { temp_c: 24.5, humidity_pct: 65 } }
            }
          ]
        },
        ambientHistory: { contract_version: 'sensor-telemetry-v2', probe_series: [], rows: [] }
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

  expect(markdown).toContain('n/a (insufficient_intervals)');
});

test('renders window evidence with custom daily consistency unavailable reasons', () => {
  const { report } = telemetryHarness();
  const metricMock = {
    hygiene: { excluded: { total_excluded: 0 } },
    sample_stats: { count: 0 },
    cadence: { available: false },
    duration: { available: false, reason: 'insufficient_intervals' },
    day_night: { available: false },
    local_hourly_profile: { available: false }
  };
  const windowEvidence = {
    window: { label: '7-local-date window', mode: 'selected_period', range_days: 7, start_date: '2026-08-18', end_date: '2026-08-24' },
    schedule: { available: true, photoperiod_hours: 12, night_hours: 12 },
    series: [
      {
        series_id: 'upper',
        name: 'Upper',
        metrics: {
          temp_c: { ...metricMock, bands: { available: false }, warm_opportunity: { available: false, reason: 'unsupported' } },
          humidity_pct: { ...metricMock, lights_on_rh: { available: false } }
        }
      }
    ],
    daily_consistency: {
      available: false,
      reason: 'custom_failure',
      cross_probe_spread: { available: false, reason: 'custom_failure' }
    }
  };
  const context = {
    asOfIso: AS_OF,
    timezone: 'Etc/UTC',
    timeframe: 7,
    history: { source: 'server_sensor_authority' },
    historyStatus: 'ok',
    latestStatus: 'ok',
    diagnostics: [],
    descriptors: [descriptor],
    latest: null,
    roomReference: null,
    evidence: { descriptors: [descriptor], windows: [windowEvidence] }
  };
  const md = report.renderTelemetryEvidenceMarkdown(context);
  expect(md).toContain('> Daily lights-on humidity consistency unavailable (custom_failure).');
  expect(md).toContain('> Daily air-temperature consistency unavailable (custom_failure).');
  expect(md).toContain('> Cross-probe air-temperature spread unavailable (custom_failure).');

  // Also test with empty reason (fallback to 'unavailable'):
  const windowEvidenceNoReason = {
    ...windowEvidence,
    daily_consistency: { available: false }
  };
  const mdNoReason = report.renderTelemetryEvidenceMarkdown({
    ...context,
    evidence: { descriptors: [descriptor], windows: [windowEvidenceNoReason] }
  });
  expect(mdNoReason).toContain('> Daily lights-on humidity consistency unavailable (unavailable).');
  expect(mdNoReason).toContain('> Daily air-temperature consistency unavailable (unavailable).');
  expect(mdNoReason).toContain('> Cross-probe air-temperature spread unavailable (unavailable).');

  // Test probe rows with unavailable metrics without explicit reasons:
  const windowEvidenceProbeNoReason = {
    ...windowEvidence,
    series: [
      ...windowEvidence.series,
      {
        series_id: 'lower',
        name: 'Lower',
        metrics: {
          temp_c: { ...metricMock, bands: { available: false }, warm_opportunity: { available: false, reason: 'unsupported' } },
          humidity_pct: { ...metricMock, lights_on_rh: { available: false } }
        }
      }
    ],
    daily_consistency: {
      available: true,
      probes: {
        upper: {
          humidity: { available: false },
          temperature: {
            available: true,
            expected_complete_dates: 1,
            covered_complete_dates: 0,
            lights_on: { available: true, median_coverage_pct: 0, median_max_temp_c: null, min_max_temp_c: null, max_max_temp_c: null },
            lights_off: { available: false }
          }
        },
        lower: {
          humidity: { available: false, reason: 'failed' },
          temperature: { available: false }
        }
      },
      cross_probe_spread: { available: false }
    }
  };
  const mdProbeNoReason = report.renderTelemetryEvidenceMarkdown({
    ...context,
    evidence: { descriptors: [descriptor], windows: [windowEvidenceProbeNoReason] }
  });
  expect(mdProbeNoReason).toContain('n/a (unavailable)');
});
