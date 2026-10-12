'use strict';

const { CONTRACT_VERSION_V2 } = require('../lib/sensor-series-adapters');
const { aggregateSensorStats } = require('../lib/sensor-stats');
const { createDiagnosticService } = require('../lib/services/diagnostic');

function history(v2) {
  const temperatures = [28, 29, 27, 28.5, 28, 27.5, 28.5, 29];
  const rows = temperatures.map((temp, index) => ({ timestamp: `2026-08-0${index + 1}T12:00:00.000Z`, heater_active: false,
    [v2 ? 'readings' : 'probes']: { [v2 ? 'series-upper-canopy' : 'Upper']: { temp_c: temp, humidity_pct: 50 },
      [v2 ? 'series-lower-floor' : 'Lower']: { temp_c: temp - 6, humidity_pct: 70 } } }));
  const ambientRows = [20, 20.5].map((temp, index) => ({ timestamp: `2026-08-0${index + 1}T12:00:00.000Z`, heater_active: false,
    [v2 ? 'readings' : 'probes']: { Ambient: { temp_c: temp, humidity_pct: 45 } } }));
  const probe_series = [{ series_id: 'series-upper-canopy', name: 'Upper Canopy', purpose: 'Basking telemetry', recorded_label: 'Upper', metadata_status: 'resolved' },
    { series_id: 'series-lower-floor', name: 'Lower Floor', purpose: 'Substrate telemetry', recorded_label: 'Lower', metadata_status: 'resolved' }];
  return { terrariumHistory: v2 ? { contract_version: CONTRACT_VERSION_V2, probe_series, rows } : rows,
    ambientHistory: v2 ? { contract_version: CONTRACT_VERSION_V2, probe_series: [{ series_id: 'Ambient', name: 'Ambient', recorded_label: 'Ambient', metadata_status: 'resolved' }], rows: ambientRows } : ambientRows };
}

test.each([true, false])('retained factual statistics consume %s V2/legacy sensor history without seasonal generation', v2 => {
  const data = history(v2); const before = JSON.stringify(data);
  const stats = aggregateSensorStats(data.terrariumHistory, data.ambientHistory, { windowDays: 8 });
  expect(stats.coverage).toMatchObject({ days_covered: 8, raw_days: 8, probes: 2 });
  expect(stats.probes).toHaveLength(2);
  const upper = stats.probes.find(probe => v2 ? probe.series_id === 'series-upper-canopy' : probe.label === 'Upper');
  const lower = stats.probes.find(probe => v2 ? probe.series_id === 'series-lower-floor' : probe.label === 'Lower');
  expect(upper.temp_c).toMatchObject({ mean: 28.19, min: 27, max: 29 });
  expect(lower.temp_c).toMatchObject({ mean: 22.19, min: 21, max: 23 });
  if (v2) {
    expect(upper).toMatchObject({ name: 'Upper Canopy', purpose: 'Basking telemetry', recorded_label: 'Upper', metadata_status: 'resolved' });
    expect(lower).toMatchObject({ name: 'Lower Floor', purpose: 'Substrate telemetry', recorded_label: 'Lower', metadata_status: 'resolved' });
  }
  expect(stats.ambient.available).toBe(true); expect(stats.ambient.delta_vs_ambient).toHaveLength(1);
  expect(stats.gradient_trend).toHaveLength(1); expect(stats.gradient_trend[0].temp_gradient_c).toBe(6);
  expect(JSON.stringify(data)).toBe(before);
});

test('Data Report consumes the canonical history loader and displays V2 descriptors without provider calls', async () => {
  const data = history(true);
  const loadSensorHistoryWindow = jest.fn(async () => ({ ...data, source: 'server_sensor_authority', metadata: {}, diagnostics: [] }));
  const service = createDiagnosticService({ sensorsService: { trendWindowResolver: { getTimezone: () => 'Etc/UTC' },
    fetchLatest: async () => null, loadSensorHistoryWindow }, dateFactory: () => new Date('2026-08-09T12:00:00Z'),
    isReferenceZone: () => false, getRegistryTerrariums: () => [], referenceZoneId: 'ambient', getSensorTerrariumParam: t => t.id });
  const md = await service.buildSensorTelemetryMarkdown({ id: 'arbitrary', has_sensors: true }, { timeframe: 14, tPaths: { terrariumId: 'arbitrary' }, asOf: '2026-08-09T12:00:00.000Z' });
  expect(loadSensorHistoryWindow).toHaveBeenCalledTimes(1);
  expect(loadSensorHistoryWindow).toHaveBeenCalledWith(expect.objectContaining({ query: { as_of: '2026-08-09T12:00:00.000Z' }, window: expect.objectContaining({ range_days: 14 }) }));
  for (const label of ['Upper Canopy', 'Basking telemetry', 'Lower Floor', 'Substrate telemetry']) expect(md).toContain(label);
  expect(service.generateDiagnostic).toBeUndefined();
});
