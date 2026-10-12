'use strict';

const { createDiagnosticTelemetryReport } = require('../../lib/diagnostic-telemetry');

const AS_OF = '2026-08-24T18:00:00.000Z';
const descriptor = {
  series_id: 'upper',
  name: '### Upper | <script>alert</script>',
  purpose: 'Air | monitoring\nonly',
  recorded_label: 'Upper',
  metadata_status: 'resolved'
};

function hourlyHistory() {
  const start = Date.parse('2026-08-10T00:00:00.000Z');
  const end = Date.parse('2026-08-24T18:00:00.000Z');
  const rows = [];
  for (let at = start; at < end; at += 3600000) {
    const hour = new Date(at).getUTCHours();
    rows.push({
      timestamp: new Date(at).toISOString(),
      heater_active: false,
      readings: { upper: { temp_c: 22 + (hour / 12), humidity_pct: 65 + (hour % 4) } }
    });
  }
  return { contract_version: 'sensor-telemetry-v2', probe_series: [descriptor], rows };
}

function telemetryHarness(overrides = {}) {
  const loadSensorHistoryWindow = jest.fn(async () => ({
    source: 'server_sensor_authority',
    metadata: { cache_partial: false },
    diagnostics: [],
    terrariumHistory: hourlyHistory(),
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

module.exports = {
  AS_OF,
  descriptor,
  hourlyHistory,
  telemetryHarness
};
