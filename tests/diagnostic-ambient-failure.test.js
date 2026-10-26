'use strict';

test('an ambient calculation failure degrades that evidence without discarding the selected report', async () => {
  const selected = { contract_version: 'sensor-telemetry-v2', probe_series: [], rows: [] };
  const ambient = { ...selected, rows: [{ timestamp: '2026-10-02T12:00:00Z', readings: {} }] };
  const failure = new Error('synthetic ambient calculation failure');
  jest.resetModules();
  jest.doMock('../lib/sensor-report-telemetry', () => {
    const actual = jest.requireActual('../lib/sensor-report-telemetry');
    return {
      ...actual,
      analyzeSensorTelemetryEvidenceAsync: async options => {
        if (options.terrariumHistory === ambient || options.isAmbient) throw failure;
        return actual.analyzeSensorTelemetryEvidenceAsync(options);
      },
      analyzeSensorTelemetryEvidence: options => {
        if (options.terrariumHistory === ambient || options.isAmbient) throw failure;
        return actual.analyzeSensorTelemetryEvidence(options);
      }
    };
  });
  try {
    const { createDiagnosticTelemetryReport } = require('../lib/diagnostic-telemetry');
    const loadSensorHistoryWindow = jest.fn(async () => ({ terrariumHistory: selected, ambientHistory: ambient,
      source: 'synthetic', metadata: { ambient_acquisition: { source_id: 'example-room', status: 'available' } } }));
    const helper = createDiagnosticTelemetryReport({ sensorsService: { loadSensorHistoryWindow, fetchLatest: async () => null },
      piClient: { getJson: async () => ({ probes: {} }) }, isReferenceZone: value => value?.role === 'reference' });
    const result = await helper.buildSensorTelemetryReport({ id: 'example-enclosure', has_sensors: true }, {
      asOf: '2026-10-08T00:00:00Z', structured: true,
      referenceContext: { referenceZone: { id: 'example-room', role: 'reference' }, configurationError: null }
    });
    expect(loadSensorHistoryWindow).toHaveBeenCalledTimes(1);
    expect(result.details.history.status).not.toBe('unavailable');
    expect(result.ambientEvidence).toBeNull();
    expect(result.markdown).toContain('Sensor Data Evidence Report');

    const unstructResult = await helper.buildSensorTelemetryReport({ id: 'example-enclosure', has_sensors: true }, {
      asOf: '2026-10-08T00:00:00Z', structured: false,
      referenceContext: { referenceZone: { id: 'example-room', role: 'reference' }, configurationError: null }
    });
    expect(unstructResult.ambientEvidence).toBeNull();
  } finally {
    jest.dontMock('../lib/sensor-report-telemetry');
    jest.resetModules();
  }
});
