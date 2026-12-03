'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createDiagnosticService } = require('../lib/services/diagnostic');
const {
  validateTelemetryTimeframe
} = require('../lib/diagnostic-telemetry');
const {
  PROBE_SAFETY_DISCLOSURE,
  RETROSPECTIVE_SCHEDULE_DISCLOSURE
} = require('../lib/sensor-report-telemetry');
const {
  AS_OF,
  descriptor,
  hourlyHistory,
  telemetryHarness
} = require('./helpers/diagnostic-telemetry-harness');
test('renders deterministic historical evidence when latest is unavailable', async () => {
  const { report, loadSensorHistoryWindow } = telemetryHarness();
  const options = {
    timeframe: 14,
    tPaths: { terrarium: { id: 'primary', has_sensors: true } },
    baseline: { schedules: { main_lights: [{ start_time: '08:00', end_time: '20:00' }] } },
    asOf: AS_OF
  };
  const first = await report.buildSensorTelemetryMarkdown(options.tPaths.terrarium, options);
  const second = await report.buildSensorTelemetryMarkdown(options.tPaths.terrarium, options);
  const fahrenheitMd = await report.buildSensorTelemetryMarkdown(options.tPaths.terrarium, { ...options, temperatureUnit: 'f' });

  expect(second).toBe(first);
  expect(fahrenheitMd).toContain('#### Local hourly profile — Temp °F');
  expect(fahrenheitMd).toContain('#### Warm opportunity (>=75°F lights-on)');
  expect(fahrenheitMd).toContain('<68°F');
  expect(first).toContain('**History source:** server_sensor_authority');
  expect(first).toContain('**Latest status:** unavailable');
  expect(first).toContain(PROBE_SAFETY_DISCLOSURE);
  expect(first).toContain(RETROSPECTIVE_SCHEDULE_DISCLOSURE);
  expect(first).toContain('| Name | Purpose / microclimate context |');
  expect(first).toContain('Upper \\| \\<script\\>alert\\</script\\>');
  expect(first).not.toContain('<script>');
  expect(first).toContain('### Rolling 24h');
  expect(first).toContain('- Window: 2026-08-23T17:00:00.000Z to 2026-08-24T17:00:00.000Z; anchor 2026-08-24T17:00:00.000Z; elapsed 24h');
  expect(first).toContain('Leading unknown');
  expect(first).toContain('Internal unknown');
  expect(first).toContain('Trailing unknown');
  expect(first).toContain('### 7-local-date window');
  expect(first).toContain('### 14-local-date window');
  expect(first).toContain('#### Lights-on / lights-off');
  expect(first).toContain('#### Air temperature bands');
  expect(first).toContain('#### Warm opportunity (>=24°C lights-on)');
  expect(first).toContain('#### Lights-on humidity');
  expect(first).toContain('| Probe | Lights-on covered | <80% | <70% |');
  expect(first).toContain('**Selected period:** 14 local dates through the report instant');
  expect(first).toContain('#### Local hourly profile — Temp °C');
  expect(first).toContain('| 23:00 |');
  expect(first).toContain('## ⏱️ Schedule-aligned environmental event evidence');
  expect(first).toContain('descriptive schedule-aligned association, not causation');
  expect(first).toContain('historical schedule revisions are unavailable');
  expect(first).toContain('not surface temperature');
  expect(first).toContain('co-temporal supported air temperature and relative humidity');
  expect(first).toContain('not safety thresholds');

  const request = loadSensorHistoryWindow.mock.calls[0][0];
  expect(request.query).toEqual({ as_of: AS_OF });
  expect(request.window).toMatchObject({
    start_at: '2026-08-10T00:00:00.000Z',
    end_at: AS_OF,
    range_days: 14,
    timezone: 'Etc/UTC'
  });
});

test('states schedule-derived evidence is unavailable when no usable schedule exists', async () => {
  const { report } = telemetryHarness();
  const markdown = await report.buildSensorTelemetryMarkdown(
    { id: 'primary', has_sensors: true },
    { timeframe: 7, tPaths: { terrarium: { id: 'primary', has_sensors: true } }, asOf: AS_OF }
  );
  expect(markdown).toContain('no usable current lighting schedule was found');
  expect(markdown).toContain('Event-response evidence unavailable (no\\_saved\\_schedules)');
  expect(markdown).not.toContain(RETROSPECTIVE_SCHEDULE_DISCLOSURE);
});

test('withholds heater-active latest values and discloses capture time', async () => {
  const { report } = telemetryHarness({
    sensorsService: {
      fetchLatest: jest.fn(async () => ({
        contract_version: 'sensor-telemetry-v2',
        timestamp: '2026-08-24T17:45:00.000Z',
        heater_active: true,
        probe_series: [descriptor],
        readings: { upper: { temp_c: 99, humidity_pct: 1 } }
      }))
    }
  });
  const markdown = await report.buildSensorTelemetryMarkdown(
    { id: 'primary', has_sensors: true },
    { timeframe: 7, tPaths: { terrarium: { id: 'primary', has_sensors: true } }, asOf: AS_OF }
  );
  expect(markdown).toContain('Captured: 2026-08-24T17:45:00.000Z (15m before report instant)');
  expect(markdown).toContain('withheld because the sensor heater was active');
  expect(markdown).not.toContain('99.0 °C');
});

test('does not invent an age for invalid or future latest timestamps', async () => {
  for (const timestamp of ['not-a-time', '2026-08-24T18:15:00.000Z']) {
    const { report } = telemetryHarness({
      sensorsService: {
        fetchLatest: jest.fn(async () => ({
          contract_version: 'sensor-telemetry-v2', timestamp, heater_active: false,
          probe_series: [descriptor], readings: { upper: { temp_c: 25, humidity_pct: 60 } }
        }))
      }
    });
    const markdown = await report.buildSensorTelemetryMarkdown(
      { id: 'primary', has_sensors: true },
      { timeframe: 7, tPaths: { terrarium: { id: 'primary', has_sensors: true } }, asOf: AS_OF }
    );
    expect(markdown).toContain(`Captured: ${timestamp}`);
    expect(markdown).not.toContain('before report instant');
  }
});

test('validates selected periods and never renders arbitrary source errors', async () => {
  expect([3, 7, 14, 30].map(v => validateTelemetryTimeframe(v))).toEqual([3, 7, 14, 30]);
  expect(validateTelemetryTimeframe(90)).toBe(90);
  expect(validateTelemetryTimeframe(365)).toBe(365);
  expect(validateTelemetryTimeframe(5)).toBe(30);
  expect(validateTelemetryTimeframe(45, true)).toBe(45);
  expect(validateTelemetryTimeframe(500, true)).toBe(30);
  const { report, sensorsService } = telemetryHarness({
    sensorsService: {
      fetchLatest: jest.fn(async () => null),
      loadSensorHistoryWindow: jest.fn(async () => {
        throw Object.assign(new Error('secret authority hostname and /private/path'), { code: 'SENSOR_HISTORY_SOURCE_FAILED' });
      })
    }
  });
  const markdown = await report.buildSensorTelemetryMarkdown(
    { id: 'primary', has_sensors: true },
    { timeframe: 5, tPaths: { terrarium: { id: 'primary', has_sensors: true } }, asOf: AS_OF }
  );
  expect(markdown).toContain('**Selected period:** 30 local dates through the report instant');
  expect(markdown).toContain('History unavailable — SENSOR_HISTORY_SOURCE_FAILED');
  expect(markdown).toContain('Event-response evidence unavailable (SENSOR\\_HISTORY\\_SOURCE\\_FAILED)');
  expect(markdown).not.toContain('secret authority hostname');
  expect(sensorsService.loadSensorHistoryWindow).toHaveBeenCalled();
});

test('context dump paths pass identical report inputs and telemetry=false fetches nothing', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'diag-telemetry-'));
  const observationsDir = path.join(root, 'observations');
  const baselineJsonFile = path.join(root, 'baseline.json');
  fs.writeFileSync(baselineJsonFile, JSON.stringify({ schedules: { main_lights: [{ start_time: '08:00', end_time: '20:00' }] } }));
  const telemetry = jest.fn(async () => 'TELEMETRY\n');
  const tPaths = { observationsDir, baselineJsonFile, terrarium: { id: 'primary', has_sensors: true } };
  const service = createDiagnosticService({
    fs, path, isReferenceZone: () => false, getRegistryTerrariums: () => [],
    getSensorTerrariumParam: terrarium => terrarium.id, referenceZoneId: 'ambient',
    buildContextBaselineMarkdown: () => '', buildSensorTelemetryMarkdown: telemetry,
    residentSighted: () => false, residentConfirmed: () => false, residentNotes: () => '',
    dateFactory: () => new Date(AS_OF), logger: { error: jest.fn() }
  });
  try {
    await service.contextDump(tPaths, { timeframe: '14', baseline: 'false', stats: 'false', logs: 'false', sightings: 'false', reports: 'false' });
    fs.mkdirSync(observationsDir);
    fs.writeFileSync(path.join(observationsDir, '2026-08-24-observations.jsonl'),
      JSON.stringify({ type: 'caretaker_note', timestamp: AS_OF, note: '' }) + '\n');
    await service.contextDump(tPaths, { timeframe: '14', baseline: 'false', stats: 'false', logs: 'false', sightings: 'false', reports: 'false' });
    expect(telemetry).toHaveBeenCalledTimes(2);
    expect(telemetry.mock.calls[0]).toEqual(telemetry.mock.calls[1]);
    expect(telemetry.mock.calls[0][1]).toEqual(expect.objectContaining({
      timeframe: 14, tPaths, asOf: AS_OF,
      baseline: expect.objectContaining({ schedules: expect.any(Object) })
    }));

    telemetry.mockClear();
    await service.contextDump(tPaths, { telemetry: 'false', baseline: 'false', stats: 'false', logs: 'false', sightings: 'false', reports: 'false' });
    expect(telemetry).not.toHaveBeenCalled();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('returns early for enclosures without sensors and for room-reference zones', async () => {
  const { report } = telemetryHarness();
  const disabled = await report.buildSensorTelemetryMarkdown({ id: 'x', has_sensors: false }, {});
  expect(disabled).toContain('Sensors are not enabled for this enclosure');
  expect(await report.buildSensorTelemetryReport({ id: 'x', has_sensors: false })).toMatchObject({
    summary: { history_status: 'not_applicable', latest_status: 'not_applicable' },
    details: { history: { status: 'not_applicable' }, latest: { status: 'not_applicable' } }
  });

  const reference = await report.buildSensorTelemetryMarkdown({ id: 'ambient', has_sensors: true, role: 'reference' }, {});
  expect(reference).toContain('room-reference zone (ambient only)');
});

test('catches timezone resolver failures, falls back to piClient, and reports unavailable history', async () => {
  const piGetJson = jest.fn(async () => ({
    contract_version: 'sensor-telemetry-v2',
    probe_series: [descriptor],
    readings: { upper: { temp_c: 24.5, humidity_pct: 60 } }
  }));
  const { report } = telemetryHarness({
    sensorsService: {
      trendWindowResolver: {
        getTimezone: () => { throw new Error('resolver down'); }
      }
    },
    piClient: { getJson: piGetJson }
  });
  const markdown = await report.buildSensorTelemetryMarkdown(
    { id: 'primary', has_sensors: true },
    { timeframe: 7, tPaths: { terrarium: { id: 'primary', has_sensors: true } }, asOf: AS_OF }
  );
  expect(markdown).toContain('**Timezone:** Etc/UTC');
  expect(markdown).toContain('History unavailable — SENSOR_HISTORY_UNAVAILABLE');
  expect(piGetJson).toHaveBeenCalled();
});

test('bounds every sensor-hub read with a deadline so a stalled hub cannot hang the report', async () => {
  // Regression: these were the only Pi reads in the app with no timeout. A stalled sensor hub
  // held /api/context-dump open forever, which pinned the browser's beforeunload guard and
  // progress poll for the life of the page.
  const piGetJson = jest.fn(async () => {
    throw Object.assign(new Error('Pi request timed out.'), { code: 'PI_TIMEOUT' });
  });
  const { report } = telemetryHarness({
    getRegistryTerrariums: () => [{ id: 'ambient', role: 'reference' }],
    piClient: { getJson: piGetJson }
  });
  const markdown = await report.buildSensorTelemetryMarkdown(
    { id: 'primary', has_sensors: true },
    { timeframe: 7, tPaths: { terrarium: { id: 'primary', has_sensors: true } }, asOf: AS_OF }
  );
  expect(piGetJson).toHaveBeenCalled();
  for (const call of piGetJson.mock.calls) {
    expect(call[1]).toEqual({ timeoutMs: 15000 });
  }
  expect(markdown).toContain('Sensor Data Evidence Report');
});

test('falls back to Date.now() when the date factory yields an unparseable instant', async () => {
  const { report } = telemetryHarness({
    dateFactory: () => 'not-a-date'
  });
  const markdown = await report.buildSensorTelemetryMarkdown(
    { id: 'primary', has_sensors: true },
    { timeframe: 7, tPaths: { terrarium: { id: 'primary', has_sensors: true } }, asOf: AS_OF }
  );
  expect(markdown).toContain('Sensor Data Evidence Report');
  expect(markdown).toContain('**Report instant:**');

  const { report: stringReport } = telemetryHarness({
    dateFactory: () => AS_OF
  });
  const stringMarkdown = await stringReport.buildSensorTelemetryMarkdown(
    { id: 'primary', has_sensors: true },
    { timeframe: 7, tPaths: { terrarium: { id: 'primary', has_sensors: true } }, asOf: AS_OF }
  );
  expect(stringMarkdown).toContain(`**Report instant:** ${AS_OF}`);
});

test('renders latest readings, computed gradient, and room-reference deltas', async () => {
  const piGetJson = jest.fn(async () => ({
    timestamp: AS_OF,
    probes: { ambient: { temp_c: 21.0, humidity_pct: 50 } }
  }));
  const { report } = telemetryHarness({
    sensorsService: {
      fetchLatest: jest.fn(async () => ({
        contract_version: 'sensor-telemetry-v2',
        timestamp: AS_OF,
        probe_series: [descriptor],
        readings: { upper: { temp_c: 26.5, humidity_pct: 70 } },
        computed: { vertical_temp_gradient_c: 5.5, humidity_spread_pct: 10 }
      }))
    },
    getRegistryTerrariums: () => [{ id: 'ambient', role: 'reference' }],
    piClient: { getJson: piGetJson }
  });
  const markdown = await report.buildSensorTelemetryMarkdown(
    { id: 'primary', has_sensors: true },
    { timeframe: 7, tPaths: { terrarium: { id: 'primary', has_sensors: true } }, asOf: AS_OF }
  );
  expect(markdown).toContain('**Latest status:** ok');
  expect(markdown).toContain('26.5 °C');
  expect(markdown).toContain('70.0% RH');
  expect(markdown).toContain('Cross-probe air-temperature spread: 5.5 °C');
  expect(markdown).toContain('humidity spread: 10.0%');
  expect(markdown).toContain('**Room reference (ambient):** 21.0 °C, 50.0% RH');
  expect(markdown).toContain('enclosure averages 5.5 °C vs room.');
  expect(markdown).toContain('RH delta 20.0%.');
  const fahrenheit = await report.buildSensorTelemetryMarkdown(
    { id: 'primary', has_sensors: true },
    { timeframe: 30, tPaths: { terrarium: { id: 'primary', has_sensors: true } }, asOf: AS_OF, temperatureUnit: 'f' }
  );
  expect(fahrenheit).toContain('Cross-probe air-temperature spread: 9.9 °F');
  expect(fahrenheit).toContain('enclosure averages 9.9 °F vs room.');
});

test('renders dash rows for series whose cadence is unavailable', async () => {
  const { report } = telemetryHarness({
    sensorsService: {
      fetchLatest: jest.fn(async () => ({ probe_series: [] })),
      loadSensorHistoryWindow: jest.fn(async () => ({
        source: 'server_sensor_authority',
        diagnostics: [],
        terrariumHistory: {
          contract_version: 'sensor-telemetry-v2',
          probe_series: [{ series_id: 'sparse', name: 'sparse', recorded_label: 'sparse', metadata_status: 'resolved' }],
          rows: [{ timestamp: '2026-08-24T10:00:00Z', readings: { sparse: { temp_c: 24, humidity_pct: 60 } } }]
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
  expect(markdown).toContain('n/a (insufficient_intervals)');
  expect(markdown).toContain('| sparse | Temp °C | — | — | — | — | — | — | — | — |');
});

test('partitions long telemetry windows using their measured coverage and recency', async () => {
  const startMs = Date.parse(AS_OF) - (30 * 86400000);
  const rows = [];
  for (let timestamp = startMs; timestamp <= Date.parse(AS_OF); timestamp += 6 * 3600000) {
    rows.push({
      timestamp: new Date(timestamp).toISOString(),
      readings: { upper: { temp_c: 23, humidity_pct: 60 } }
    });
  }
  const { report } = telemetryHarness({
    sensorsService: {
      fetchLatest: jest.fn(async () => ({ probe_series: [] })),
      loadSensorHistoryWindow: jest.fn(async () => ({
        source: 'server_sensor_authority', diagnostics: [],
        terrariumHistory: { contract_version: 'sensor-telemetry-v2', probe_series: [descriptor], rows }
      }))
    }
  });
  const markdown = await report.buildSensorTelemetryMarkdown(
    { id: 'primary', has_sensors: true },
    { timeframe: 30, tPaths: { terrarium: { id: 'primary', has_sensors: true } }, asOf: AS_OF }
  );
  expect(markdown).toContain('30-local-date window');
  expect(markdown).toContain('| \\#\\#\\# Upper \\| \\<script\\>alert\\</script\\> | Temp °C |');
});

test('falls back to latest descriptors when history evidence is unavailable', async () => {
  const { report } = telemetryHarness({
    sensorsService: {
      fetchLatest: jest.fn(async () => ({
        contract_version: 'sensor-telemetry-v2',
        probe_series: [descriptor],
        readings: { upper: { temp_c: 24.5, humidity_pct: 60 } }
      })),
      loadSensorHistoryWindow: jest.fn(async () => {
        throw Object.assign(new Error('boom'), { code: 'SENSOR_HISTORY_LEGACY_UNSUPPORTED' });
      })
    }
  });
  const markdown = await report.buildSensorTelemetryMarkdown(
    { id: 'primary', has_sensors: true },
    { timeframe: 7, tPaths: { terrarium: { id: 'primary', has_sensors: true } }, asOf: AS_OF }
  );
  expect(markdown).toContain('History unavailable — SENSOR_HISTORY_LEGACY_UNSUPPORTED');
  expect(markdown).toContain('Upper');
});

test('renders no-series inventory and no_rows status when history has an empty envelope', async () => {
  const { report } = telemetryHarness({
    sensorsService: {
      fetchLatest: jest.fn(async () => ({
        contract_version: 'sensor-telemetry-v2',
        probe_series: [descriptor],
        readings: { upper: { temp_c: 24.5, humidity_pct: 60 } }
      })),
      loadSensorHistoryWindow: jest.fn(async () => ({
        source: 'server_sensor_authority',
        diagnostics: [],
        terrariumHistory: null
      }))
    }
  });
  const markdown = await report.buildSensorTelemetryMarkdown(
    { id: 'primary', has_sensors: true },
    { timeframe: 7, tPaths: { terrarium: { id: 'primary', has_sensors: true } }, asOf: AS_OF }
  );
  expect(markdown).toContain('**History status:** no_rows');
  expect(markdown).toContain('No historical sensor series in the selected period.');
  expect(markdown).toContain('*No historical sensor series available.*');
});

test('resolves the report instant from numeric/string asOf and date factory fallbacks', async () => {
  const numericMs = Date.parse(AS_OF);
  const { report: numericReport } = telemetryHarness();
  const numeric = await numericReport.buildSensorTelemetryMarkdown(
    { id: 'primary', has_sensors: true },
    { timeframe: 7, tPaths: { terrarium: { id: 'primary', has_sensors: true } }, asOf: numericMs }
  );
  expect(numeric).toContain(`**Report instant:** ${AS_OF}`);

  // no asOf -> dateFactory returns a Date instance
  const { report: dateReport } = telemetryHarness({ dateFactory: () => new Date(AS_OF) });
  const dateMd = await dateReport.buildSensorTelemetryMarkdown(
    { id: 'primary', has_sensors: true },
    { timeframe: 7, tPaths: { terrarium: { id: 'primary', has_sensors: true } } }
  );
  expect(dateMd).toContain(`**Report instant:** ${AS_OF}`);

  // no asOf -> dateFactory returns a parseable string
  const { report: stringReport } = telemetryHarness({ dateFactory: () => AS_OF });
  const stringMd = await stringReport.buildSensorTelemetryMarkdown(
    { id: 'primary', has_sensors: true },
    { timeframe: 7, tPaths: { terrarium: { id: 'primary', has_sensors: true } } }
  );
  expect(stringMd).toContain(`**Report instant:** ${AS_OF}`);

  // no asOf -> dateFactory returns an unparseable value -> Date.now()
  const { report: nowReport } = telemetryHarness({ dateFactory: () => 'garbage' });
  const nowMd = await nowReport.buildSensorTelemetryMarkdown(
    { id: 'primary', has_sensors: true },
    { timeframe: 7, tPaths: { terrarium: { id: 'primary', has_sensors: true } } }
  );
  expect(nowMd).toContain('**Report instant:**');

  // unparseable asOf string -> falls back to date factory
  const { report: badAsOfReport } = telemetryHarness();
  const badAsOfMd = await badAsOfReport.buildSensorTelemetryMarkdown(
    { id: 'primary', has_sensors: true },
    { timeframe: 7, tPaths: { terrarium: { id: 'primary', has_sensors: true } }, asOf: 'not-a-date' }
  );
  expect(badAsOfMd).toContain(`**Report instant:** ${AS_OF}`);

  // options omitted entirely -> default {} options
  const defaultMd = await badAsOfReport.buildSensorTelemetryMarkdown({ id: 'primary', has_sensors: true });
  expect(defaultMd).toContain('**Selected period:** 30 local dates through the report instant');

  // temperature unit 'f' and allowReference with reference zone (lines 406, 728)
  const { report: refReport } = telemetryHarness({
    isReferenceZone: t => t?.id === 'ref-zone',
    getRegistryTerrariums: () => [{ id: 'ref-zone', role: 'reference' }]
  });
  const refTerrarium = { id: 'ref-zone', has_sensors: true };
  const repFahrenheit = await refReport.buildSensorTelemetryReport(refTerrarium, {
    timeframe: 7,
    asOf: AS_OF,
    allowReference: true,
    temperatureUnit: 'f',
    structured: true,
    onOperationComplete: () => {}
  });
  expect(repFahrenheit.summary.temperature_unit).toBe('f');
  const syncRefMd = await refReport.buildSensorTelemetryMarkdown(refTerrarium, {
    timeframe: 7,
    asOf: AS_OF,
    allowReference: true,
    temperatureUnit: 'f'
  });
  expect(syncRefMd).toBeDefined();
});

test('falls back to SENSOR_HISTORY_UNAVAILABLE for errors without a sensor code', async () => {
  const { report } = telemetryHarness({
    sensorsService: {
      fetchLatest: jest.fn(async () => ({ probe_series: [] })),
      loadSensorHistoryWindow: jest.fn(async () => {
        throw new Error('plain failure');
      })
    }
  });
  const markdown = await report.buildSensorTelemetryMarkdown(
    { id: 'primary', has_sensors: true },
    { timeframe: 7, tPaths: { terrarium: { id: 'primary', has_sensors: true } }, asOf: AS_OF }
  );
  expect(markdown).toContain('History unavailable — SENSOR_HISTORY_UNAVAILABLE');
});

test('falls back tPaths/source/diagnostics when load returns minimal payload', async () => {
  const { report } = telemetryHarness({
    sensorsService: {
      fetchLatest: jest.fn(async () => ({ probe_series: [] })),
      loadSensorHistoryWindow: jest.fn(async () => ({
        terrariumHistory: hourlyHistory()
      }))
    }
  });
  const markdown = await report.buildSensorTelemetryMarkdown(
    { id: 'primary', has_sensors: true },
    { timeframe: 7, tPaths: {}, asOf: AS_OF }
  );
  expect(markdown).toContain('**History source:** unavailable');
  expect(markdown).toContain('**History status:** ok');
});

test('renders latest readings n/a for missing fields, purpose, and computed values', async () => {
  const { report } = telemetryHarness({
    sensorsService: {
      fetchLatest: jest.fn(async () => ({
        contract_version: 'sensor-telemetry-v2',
        probe_series: [
          { series_id: 'bare', recorded_label: 'Bare' },
          { series_id: 'other' }
        ],
        readings: { bare: {} },
        computed: { vertical_temp_gradient_c: null, humidity_spread_pct: 12 }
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
  expect(markdown).toContain('n/a, n/a');
  expect(markdown).toContain('**Bare**');
  expect(markdown).toContain('Cross-probe air-temperature spread: n/a');
  expect(markdown).toContain('humidity spread: 12.0%');
  expect(markdown).toContain('| other |');
});

test('renders room-reference n/a values and skips missing enclosure deltas', async () => {
  const { report } = telemetryHarness({
    sensorsService: {
      fetchLatest: jest.fn(async () => ({
        contract_version: 'sensor-telemetry-v2',
        probe_series: []
      }))
    },
    getRegistryTerrariums: () => [{ id: 'ambient', role: 'reference' }],
    piClient: { getJson: jest.fn(async () => ({ timestamp: AS_OF, probes: { ambient: { humidity_pct: 54 } } })) }
  });
  const markdown = await report.buildSensorTelemetryMarkdown(
    { id: 'primary', has_sensors: true },
    { timeframe: 7, tPaths: { terrarium: { id: 'primary', has_sensors: true } }, asOf: AS_OF }
  );
  expect(markdown).toContain('**Room reference (ambient):** n/a, 54.0% RH');
  expect(markdown).not.toContain('enclosure averages');

  // empty ambient -> no room reference at all
  const { report: emptyReport } = telemetryHarness({
    getRegistryTerrariums: () => [{ id: 'ambient', role: 'reference' }],
    piClient: { getJson: jest.fn(async () => null) }
  });
  const emptyMd = await emptyReport.buildSensorTelemetryMarkdown(
    { id: 'primary', has_sensors: true },
    { timeframe: 7, tPaths: { terrarium: { id: 'primary', has_sensors: true } }, asOf: AS_OF }
  );
  expect(emptyMd).not.toContain('Room reference');

  // ambient fetch throws -> no room reference at all
  const { report: throwReport } = telemetryHarness({
    getRegistryTerrariums: () => [{ id: 'ambient', role: 'reference' }],
    piClient: { getJson: jest.fn(async () => { throw new Error('ambient down'); }) }
  });
  const throwMd = await throwReport.buildSensorTelemetryMarkdown(
    { id: 'primary', has_sensors: true },
    { timeframe: 7, tPaths: { terrarium: { id: 'primary', has_sensors: true } }, asOf: AS_OF }
  );
  expect(throwMd).not.toContain('Room reference');
});

test('handles structured and non-structured inventory/ambient error fallbacks cleanly', async () => {
  // 1. Structured report with throwing probe series triggering catch in resolveTelemetryInventoryAsync
  const malformedHistory = {
    contract_version: 'sensor-telemetry-v2',
    rows: [],
    get probe_series() { throw new Error('discovery failure'); }
  };
  const malformedAmbient = {
    contract_version: 'sensor-telemetry-v2',
    rows: [{ timestamp: '2026-08-24T10:00:00Z', readings: {} }],
    get probe_series() { throw new Error('ambient discovery failure'); }
  };
  const { report: malformedReport } = telemetryHarness({
    sensorsService: {
      loadSensorHistoryWindow: jest.fn(async () => ({
        source: 'server_sensor_authority',
        diagnostics: [],
        terrariumHistory: malformedHistory,
        ambientHistory: malformedAmbient
      }))
    }
  });

  const structuredMalformed = await malformedReport.buildSensorTelemetryReport(
    { id: 'primary', has_sensors: true },
    { asOf: AS_OF, structured: true }
  );
  expect(structuredMalformed.summary.history_status).toBe('unavailable');

  // 2. Non-structured report with valid ambientEnvelope exercising analyzeAmbientEvidence sync
  const validAmbientHistory = {
    contract_version: 'sensor-telemetry-v2',
    probe_series: [{ series_id: 'amb-1', name: 'Ambient', recorded_label: 'Ambient' }],
    rows: [{ timestamp: '2026-08-24T10:00:00Z', readings: { 'amb-1': { temp_c: 21, humidity_pct: 50 } } }]
  };
  const { report: ambientReport } = telemetryHarness({
    sensorsService: {
      loadSensorHistoryWindow: jest.fn(async () => ({
        source: 'server_sensor_authority',
        diagnostics: [],
        terrariumHistory: hourlyHistory(),
        ambientHistory: validAmbientHistory
      }))
    }
  });
  const syncAmbientResult = await ambientReport.buildSensorTelemetryReport(
    { id: 'primary', has_sensors: true },
    { asOf: AS_OF, structured: false }
  );
  expect(syncAmbientResult.ambientEvidence).toBeDefined();

  // 3. Non-structured report with malformed envelope exercising sync resolveTelemetryInventory catch
  const syncMalformed = await malformedReport.buildSensorTelemetryReport(
    { id: 'primary', has_sensors: true },
    { asOf: AS_OF, structured: false }
  );
  expect(syncMalformed.summary.history_status).toBe('unavailable');

  // 4. Structured report with ledger pruning when computeTelemetryEvidence fails
  const mockPrune = jest.fn();
  const failingEvidenceReport = telemetryHarness({
    sensorsService: {
      loadSensorHistoryWindow: jest.fn(async () => ({
        source: 'server_sensor_authority',
        diagnostics: [],
        terrariumHistory: hourlyHistory()
      }))
    }
  }).report;

  const ledgerObj = { prunePrimaryCalculationTasks: mockPrune, seal: jest.fn() };
  const throwingBaseline = {
    schedules: {
      get main_lights() { throw new Error('forced calculation failure'); }
    }
  };

  const failedCalcResult = await failingEvidenceReport.buildSensorTelemetryReport(
    { id: 'primary', has_sensors: true },
    { asOf: AS_OF, structured: true, ledger: ledgerObj, baseline: throwingBaseline, setProgress: jest.fn() }
  );
  expect(mockPrune).toHaveBeenCalled();
  expect(failedCalcResult.evidence).toBeNull();
  expect(mockPrune).toHaveBeenCalled();
  expect(failedCalcResult.evidence).toBeNull();
});
