'use strict';

const { createDiagnosticTelemetryReport } = require('../lib/diagnostic-telemetry');

describe('Diagnostic Telemetry Exclusion and Gap Provenance Markdown', () => {
  const AS_OF = '2026-08-24T18:00:00.000Z';

  function createHarness(historyEnvelope) {
    const sensorsService = {
      trendWindowResolver: { getTimezone: () => 'Etc/UTC' },
      fetchLatest: jest.fn(async () => ({
        contract_version: 'sensor-telemetry-v2',
        probe_series: [
          { series_id: 'probe_a', name: 'Canopy Temp', recorded_label: 'probe_a', metadata_status: 'resolved' }
        ],
        timestamp: AS_OF,
        heater_active: false,
        readings: { probe_a: { temp_c: 25.0, humidity_pct: 60.0 } }
      })),
      loadSensorHistoryWindow: jest.fn(async () => ({
        source: 'server_sensor_authority',
        diagnostics: [],
        terrariumHistory: historyEnvelope
      }))
    };
    const piClient = { getJson: jest.fn() };
    const report = createDiagnosticTelemetryReport({
      sensorsService,
      piClient,
      logicalSeriesResolver: { resolveDescriptor: ({ recordedLabel }) => ({ series_id: recordedLabel, name: recordedLabel }) },
      isReferenceZone: () => false,
      getRegistryTerrariums: () => [{ id: 't1', has_sensors: true }],
      referenceZoneId: 'ambient',
      getSensorTerrariumParam: (t) => t.id,
      dateFactory: () => new Date(AS_OF)
    });
    return { report, sensorsService };
  }

  test('explains every present exclusion category, pairing semantics, and calculation impact in Markdown', async () => {
    const base = Date.parse('2026-08-24T10:00:00.000Z');
    const rows = [
      { timestamp: new Date(base).toISOString(), readings: { probe_a: { temp_c: 24.0, humidity_pct: 60.0 } } },
      { timestamp: new Date(base + 900000).toISOString(), heater_active: true, readings: { probe_a: { temp_c: 24.0, humidity_pct: 60.0 } } },
      { timestamp: new Date(base + 1800000).toISOString(), readings: { probe_a: { temp_c: null, humidity_pct: 60.0 } } },
      { timestamp: new Date(base + 2700000).toISOString(), readings: { probe_a: { temp_c: 135.0, humidity_pct: 60.0 } } },
      { timestamp: new Date(base + 3600000).toISOString(), readings: { probe_a: { temp_c: 25.0, humidity_pct: 60.0 } } },
      { timestamp: new Date(base + 3600000).toISOString(), readings: { probe_a: { temp_c: 25.0, humidity_pct: 60.0 } } }, // duplicate
      { timestamp: new Date(base + 4500000).toISOString(), readings: { probe_a: { temp_c: 25.0, humidity_pct: 60.0 } } }
    ];

    const historyEnvelope = {
      contract_version: 'sensor-telemetry-v2',
      probe_series: [
        { series_id: 'probe_a', name: 'Canopy Temp', recorded_label: 'probe_a', metadata_status: 'resolved' }
      ],
      rows
    };

    const { report } = createHarness(historyEnvelope);
    const markdown = await report.buildSensorTelemetryMarkdown(
      { id: 't1', has_sensors: true },
      { timeframe: 7, asOf: AS_OF }
    );

    // Visible explanations for present categories
    expect(markdown).toContain('Reading exclusions and coverage gaps');
    expect(markdown).toContain('heater_active');
    expect(markdown).toContain('missing_reading');
    expect(markdown).toContain('out_of_range');
    expect(markdown).toContain('duplicate');

    // Rule explanations
    expect(markdown).toContain('Sensor heater active on row');
    expect(markdown).toContain('Target series reading object present on row, but metric field is absent');
    expect(markdown).toContain('Reading exceeded physical sensor bounds');
    expect(markdown).toContain('Redundant reading with identical timestamp and value');

    // Calculation impact, hold semantics, and pairing semantics
    expect(markdown).toContain('**Calculation impact:** Excluded values do not directly contribute to point statistics');
    expect(markdown).toContain('**Coverage hold semantics:** An isolated excluded timestamp can lie inside a supported neighboring hold');
    expect(markdown).toContain('**Pairing semantics:** Heater active is a shared row exclusion');

    // No safety or welfare claims
    expect(markdown).not.toMatch(/veterinary|welfare verdict|medical advice/i);
  });

  test('reports unparseable timestamps at the report/load level separately from per-window totals', async () => {
    const historyEnvelope = {
      contract_version: 'sensor-telemetry-v2',
      probe_series: [
        { series_id: 'probe_a', name: 'Canopy Temp', recorded_label: 'probe_a', metadata_status: 'resolved' }
      ],
      rows: [
        { timestamp: '2026-08-24T10:00:00.000Z', readings: { probe_a: { temp_c: 24.0, humidity_pct: 60.0 } } },
        { timestamp: '2026-08-24T11:00:00.000Z', readings: { probe_a: { temp_c: 25.0, humidity_pct: 60.0 } } },
        { timestamp: '2026-08-24T12:00:00.000Z', readings: { probe_a: { temp_c: 25.0, humidity_pct: 60.0 } } },
        { timestamp: '2026-08-24T13:00:00.000Z', readings: { probe_a: { temp_c: 25.0, humidity_pct: 60.0 } } }
      ],
      source_exclusion_provenance: [
        {
          reason: 'unparseable_time',
          scope: { type: 'report' },
          count: 5,
          source_stage: 'restored_sensor_cache'
        }
      ]
    };

    const { report } = createHarness(historyEnvelope);
    const markdown = await report.buildSensorTelemetryMarkdown(
      { id: 't1', has_sensors: true },
      { timeframe: 7, asOf: AS_OF }
    );

    // Displayed at load level
    expect(markdown).toContain('**Source exclusions (load level):** 5 row(s) with unparseable timestamps excluded before window analysis (restored\\_sensor\\_cache).');

    // But NOT counted inside the window coverage table Excl. column
    expect(markdown).toContain('| Canopy Temp | Temp °C | 4 |');
    expect(markdown).toContain('| 0 |'); // 0 excluded in window
  });

  test('explains gap reasons separately as unknown-duration barriers and preserves unknown categories', async () => {
    const base = Date.parse('2026-08-24T10:00:00.000Z');
    const historyEnvelope = {
      contract_version: 'sensor-telemetry-v2',
      probe_series: [
        { series_id: 'probe_a', name: 'Canopy Temp', recorded_label: 'probe_a', metadata_status: 'resolved' }
      ],
      rows: [
        { timestamp: new Date(base).toISOString(), readings: { probe_a: { temp_c: 24.0, humidity_pct: 60.0 } } },
        { timestamp: new Date(base + 900000).toISOString(), instrumentation_gap: { reason: 'network_partition' }, readings: {} },
        { timestamp: new Date(base + 1800000).toISOString(), readings: { probe_a: { temp_c: 25.0, humidity_pct: 60.0 } } },
        { timestamp: new Date(base + 2700000).toISOString(), readings: { probe_a: { temp_c: 25.0, humidity_pct: 60.0 } } },
        { timestamp: new Date(base + 3600000).toISOString(), readings: { probe_a: { temp_c: 25.0, humidity_pct: 60.0 } } }
      ],
      source_exclusion_provenance: [
        {
          reason: 'hardware_i2c_bus_hang',
          scope: { type: 'report' },
          count: 1,
          first_at: new Date(base + 450000).toISOString(),
          last_at: new Date(base + 450000).toISOString(),
          source_stage: 'pi_sensor_history'
        }
      ]
    };

    const { report } = createHarness(historyEnvelope);
    const markdown = await report.buildSensorTelemetryMarkdown(
      { id: 't1', has_sensors: true },
      { timeframe: 7, asOf: AS_OF }
    );

    // Gap barrier explained separately
    expect(markdown).toContain('Coverage gap provenance (instrumentation barriers):');
    expect(markdown).toContain('`network_partition`: 1 barrier(s)');
    expect(markdown).toContain('Instrumentation gaps represent unknown-duration source-declared barriers where historical readings are unavailable; intervals crossing them are not bridged.');

    // Unknown category preserved and rendered
    expect(markdown).toContain('hardware\\_i2c\\_bus\\_hang');

    // Explicit upstream collapse disclosure
    expect(markdown).toContain('Duplicate or non-finite readings collapsed upstream before ingestion cannot be quantified when source provenance does not supply them.');
  });

  test('groups unknown report-level reasons with neutral wording, drops malformed missing count, and sanitizes untrusted text', async () => {
    const historyEnvelope = {
      contract_version: 'sensor-telemetry-v2',
      probe_series: [
        { series_id: 'probe_x', name: '[Probe `Alpha` *Main* <tag>]', recorded_label: 'probe_x', metadata_status: 'resolved' }
      ],
      rows: [
        { timestamp: '2026-08-24T10:00:00.000Z', readings: { probe_x: { temp_c: null, humidity_pct: 60.0 } } },
        { timestamp: '2026-08-24T11:00:00.000Z', readings: { probe_x: { temp_c: 24.0, humidity_pct: 60.0 } } }
      ],
      source_exclusion_provenance: [
        {
          reason: 'custom_bus_reset',
          scope: { type: 'report' },
          count: 3,
          source_stage: 'gateway'
        },
        {
          reason: 'custom_bus_reset',
          scope: { type: 'report' },
          count: 2,
          source_stage: 'archive'
        },
        {
          reason: 'custom_bus_reset',
          scope: { type: 'report' },
          count: 1,
          source_stage: 'gateway'
        },
        {
          reason: 'another_reason',
          scope: { type: 'report' },
          count: 1,
          source_stage: 'source'
        },
        // Malformed entry with missing count: dropped deterministically, must NOT render invented 0
        {
          reason: 'malformed_reason',
          scope: { type: 'report' }
        }
      ]
    };
    const { report } = createHarness(historyEnvelope);
    const markdown = await report.buildSensorTelemetryMarkdown(
      { id: 't1', has_sensors: true },
      { timeframe: 7, asOf: AS_OF }
    );

    // Neutral reason-specific wording for unknown report-level reason
    expect(markdown).toContain('**Source exclusions (load level):** 2 reading(s) excluded at archive (reason: custom\\_bus\\_reset).');
    expect(markdown).toContain('**Source exclusions (load level):** 4 reading(s) excluded at gateway (reason: custom\\_bus\\_reset).');
    expect(markdown.indexOf('(reason: another\\_reason).')).toBeLessThan(markdown.indexOf('(reason: custom\\_bus\\_reset).'));
    expect(markdown.indexOf('excluded at archive (reason: custom\\_bus\\_reset).')).toBeLessThan(markdown.indexOf('excluded at gateway (reason: custom\\_bus\\_reset).'));

    // Missing count dropped (no invented 0)
    expect(markdown).not.toContain('malformed_reason');
    expect(markdown).not.toContain('0 row(s)');

    // Untrusted probe name sanitized without markdown injection
    expect(markdown).toContain('\\[Probe \'Alpha\' \\*Main\\* &lt;tag&gt;\\]');
  });
});
