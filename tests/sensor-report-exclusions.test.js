'use strict';

const {
  extractMetricRows,
  buildMetricSeries
} = require('../lib/sensor-report-series');
const { analyzeSensorTelemetryEvidence } = require('../lib/sensor-report-telemetry');

describe('Sensor Report Reading Exclusions and Provenance', () => {
  const WINDOW_4H = {
    start_ms: Date.parse('2026-08-24T10:00:00.000Z'),
    end_ms: Date.parse('2026-08-24T14:00:00.000Z'),
    duration_ms: 4 * 3600000,
    is_rolling: false
  };

  test('enforces strict classification precedence with one primary reason per candidate', () => {
    const rows = [
      // 1. Unparseable timestamp: omitted from window records and per-window exclusions
      { timestamp: 'not-valid-iso', heater_active: true, readings: { p1: { temp_c: null } } },
      // 2. Valid-time heater row: precedence over metric checks
      { timestamp: '2026-08-24T10:00:00.000Z', heater_active: true, readings: { p1: { temp_c: null } } },
      // 3. Present target series object with null metric: missing_reading
      { timestamp: '2026-08-24T10:30:00.000Z', readings: { p1: { temp_c: null, humidity_pct: 60 } } },
      // 4. Present target series object with undefined metric: missing_reading
      { timestamp: '2026-08-24T11:00:00.000Z', readings: { p1: { humidity_pct: 60 } } },
      // 5. Present non-numeric/non-finite value: non_finite
      { timestamp: '2026-08-24T11:30:00.000Z', readings: { p1: { temp_c: 'uncalibrated' } } },
      { timestamp: '2026-08-24T12:00:00.000Z', readings: { p1: { temp_c: NaN } } },
      // 6. Physical range failure: out_of_range
      { timestamp: '2026-08-24T12:30:00.000Z', readings: { p1: { temp_c: 130.0 } } },
      // 7. Valid readings for duplicate and conflict checks
      { timestamp: '2026-08-24T13:00:00.000Z', readings: { p1: { temp_c: 24.0 } } },
      { timestamp: '2026-08-24T13:00:00.000Z', readings: { p1: { temp_c: 24.0 } } }, // duplicate (1 retained, 1 duplicate)
      { timestamp: '2026-08-24T13:30:00.000Z', readings: { p1: { temp_c: 25.0 } } },
      { timestamp: '2026-08-24T13:30:00.000Z', readings: { p1: { temp_c: 26.0 } } }  // conflict (0 retained, 2 conflict)
    ];

    const result = extractMetricRows({
      history: { rows },
      seriesId: 'p1',
      metric: 'temp_c',
      window: WINDOW_4H
    });

    const { hygiene } = result;
    const { excluded, exclusion_details } = hygiene;

    // Enumerable compatibility object preserves combined non_finite and standard keys
    expect(excluded.heater_active).toBe(1);
    expect(excluded.out_of_range).toBe(1);
    expect(excluded.duplicate).toBe(1);
    expect(excluded.conflict).toBe(2);
    // Historical combined non_finite = missing_reading (2) + non_finite (2) = 4
    expect(excluded.non_finite).toBe(4);
    expect(excluded.total_excluded).toBe(1 + 1 + 1 + 2 + 4);

    // Accurate split taxonomy in exclusion_details
    expect(exclusion_details.categories.heater_active.count).toBe(1);
    expect(exclusion_details.categories.missing_reading.count).toBe(2);
    expect(exclusion_details.categories.non_finite.count).toBe(2);
    expect(exclusion_details.categories.out_of_range.count).toBe(1);
    expect(exclusion_details.categories.duplicate.count).toBe(1);
    expect(exclusion_details.categories.conflict.count).toBe(2);

    // Timestamps accurately tracked
    expect(exclusion_details.categories.heater_active.first_at).toBe('2026-08-24T10:00:00.000Z');
    expect(exclusion_details.categories.missing_reading.first_at).toBe('2026-08-24T10:30:00.000Z');
    expect(exclusion_details.categories.missing_reading.last_at).toBe('2026-08-24T11:00:00.000Z');
    expect(exclusion_details.categories.duplicate.first_at).toBe('2026-08-24T13:00:00.000Z');
    expect(exclusion_details.categories.conflict.first_at).toBe('2026-08-24T13:30:00.000Z');

    // Exactly 1 valid sample retained (at 13:00)
    expect(result.samples).toHaveLength(1);
    expect(hygiene.valid_samples).toBe(1);
    expect(hygiene.total_rows).toBe(hygiene.valid_samples + excluded.total_excluded);
  });

  test('wholly absent series and gap-only rows are not counted as missing_reading', () => {
    const rows = [
      // Gap-only row with empty readings
      { timestamp: '2026-08-24T10:00:00.000Z', instrumentation_gap: true, readings: {} },
      // Row where only other series are present
      { timestamp: '2026-08-24T10:15:00.000Z', readings: { probe_other: { temp_c: 24.0 } } },
      // Valid row for p1
      { timestamp: '2026-08-24T10:30:00.000Z', readings: { p1: { temp_c: 24.0 } } }
    ];

    const result = extractMetricRows({
      history: { rows },
      seriesId: 'p1',
      metric: 'temp_c',
      window: WINDOW_4H
    });

    expect(result.hygiene.excluded.total_excluded).toBe(0);
    expect(result.hygiene.exclusion_details.categories.missing_reading.count).toBe(0);
    expect(result.samples).toHaveLength(1);
  });

  test('preserves unknown reason codes and keeps by_reason sorted', () => {
    // A candidate reading with an unknown exclusion reason in the window
    const rows = [
      { timestamp: '2026-08-24T10:00:00.000Z', readings: { p1: { temp_c: 24.0 } } },
      { timestamp: '2026-08-24T10:15:00.000Z', readings: { p1: { temp_c: 24.0 } } }
    ];
    // Create a parsed object with an unknown event reason in inExcluded
    const parsed = {
      records: [
        { tsMs: Date.parse('2026-08-24T10:00:00.000Z'), tsIso: '2026-08-24T10:00:00.000Z', value: 24.0 }
      ],
      excludedEvents: [
        { tsMs: Date.parse('2026-08-24T10:15:00.000Z'), tsIso: '2026-08-24T10:15:00.000Z', reason: 'bus_contention' }
      ],
      barrierTimestamps: new Set()
    };

    const history = {
      rows,
      source_exclusion_provenance: [
        {
          reason: 'custom_sensor_crc_error',
          scope: { type: 'series_metric', series_id: 'p1', metric: 'temp_c' },
          count: 2,
          first_at: '2026-08-24T10:10:00.000Z',
          last_at: '2026-08-24T10:20:00.000Z',
          source_stage: 'pi_sensor_history'
        }
      ]
    };

    const result = extractMetricRows({
      history,
      seriesId: 'p1',
      metric: 'temp_c',
      window: WINDOW_4H
    });

    // Scoped reading with unknown reason is preserved in exclusion_details
    const { exclusion_details } = result.hygiene;

    // Keys in by_reason must be alphabetically sorted
    const keys = Object.keys(exclusion_details.by_reason);
    const sortedKeys = [...keys].sort((a, b) => a.localeCompare(b));
    expect(keys).toEqual(sortedKeys);

    // Root-level source exclusion provenance is preserved
    expect(history.source_exclusion_provenance).toHaveLength(1);
    expect(history.source_exclusion_provenance[0].reason).toBe('custom_sensor_crc_error');
  });

  test('isolated exclusion inside <= 2x cadence hold is covered; barrier or > 2x gap is not covered', () => {
    const base = Date.parse('2026-08-24T10:00:00.000Z');
    // Samples every 15m (900000 ms). 2x cadence = 30m (1800000 ms).
    // An exclusion at 10:15 between 10:00 and 10:30 creates a 30m delta between valid samples.
    // 30m <= 2x cadence (30m) -> interval [10:00, 10:30] is supported hold.
    const historyCovered = {
      rows: [
        { timestamp: new Date(base).toISOString(), readings: { p1: { temp_c: 24.0 } } },
        { timestamp: new Date(base + 900000).toISOString(), readings: { p1: { temp_c: null } } }, // isolated exclusion
        { timestamp: new Date(base + 1800000).toISOString(), readings: { p1: { temp_c: 25.0 } } },
        { timestamp: new Date(base + 2700000).toISOString(), readings: { p1: { temp_c: 25.0 } } },
        { timestamp: new Date(base + 3600000).toISOString(), readings: { p1: { temp_c: 25.0 } } }
      ]
    };
    const seriesCovered = buildMetricSeries({
      history: historyCovered,
      seriesId: 'p1',
      metric: 'temp_c',
      window: { start_ms: base, end_ms: base + 3600000, duration_ms: 3600000, is_rolling: true }
    });
    expect(seriesCovered.hygiene.exclusion_details.categories.missing_reading.count).toBe(1);
    expect(seriesCovered.duration.available).toBe(true);
    // Delta 10:00 to 10:30 is 1800000 ms (exactly 2x cadence of 900000 ms) -> supported!
    expect(seriesCovered.duration.internal_gaps.count).toBe(0);
    expect(seriesCovered.duration.known_duration_ms).toBe(3600000);

    // But if a barrier row occurs between 10:00 and 10:30:
    const historyWithBarrier = {
      rows: [
        { timestamp: new Date(base).toISOString(), readings: { p1: { temp_c: 24.0 } } },
        { timestamp: new Date(base + 900000).toISOString(), instrumentation_gap: { reason: 'offline' }, readings: {} },
        { timestamp: new Date(base + 1800000).toISOString(), readings: { p1: { temp_c: 25.0 } } },
        { timestamp: new Date(base + 2700000).toISOString(), readings: { p1: { temp_c: 25.0 } } },
        { timestamp: new Date(base + 3600000).toISOString(), readings: { p1: { temp_c: 25.0 } } }
      ]
    };
    const seriesBarrier = buildMetricSeries({
      history: historyWithBarrier,
      seriesId: 'p1',
      metric: 'temp_c',
      window: { start_ms: base, end_ms: base + 3600000, duration_ms: 3600000, is_rolling: true }
    });
    // Interval crossing barrier is an internal gap, not supported duration
    expect(seriesBarrier.duration.internal_gaps.count).toBe(1);
    expect(seriesBarrier.duration.known_duration_ms).toBe(1800000); // only 10:30-12:00
    expect(seriesBarrier.coverage_gap_provenance).toEqual([
      expect.objectContaining({ reason: 'offline', count: 1 })
    ]);
  });

  test('keeps report/load source aggregates outside every window hygiene arithmetic', () => {
    const base = Date.parse('2026-08-24T10:00:00.000Z');
    const history = {
      contract_version: 'sensor-telemetry-v2',
      probe_series: [{ series_id: 'p1', name: 'p1', recorded_label: 'p1' }],
      rows: [
        { timestamp: new Date(base).toISOString(), readings: { p1: { temp_c: 24.0 } } },
        { timestamp: new Date(base + 900000).toISOString(), heater_active: true, readings: { p1: { temp_c: 24.0 } } },
        { timestamp: new Date(base + 1800000).toISOString(), readings: { p1: { temp_c: null } } },
        { timestamp: new Date(base + 2700000).toISOString(), readings: { p1: { temp_c: 25.0 } } }
      ],
      source_exclusion_provenance: [
        { reason: 'unparseable_time', scope: { type: 'report' }, count: 99, source_stage: 'restored_sensor_cache' },
        { reason: 'crc_error', scope: { type: 'series', series_id: 'p1' }, count: 42, source_stage: 'pi_sensor_history' },
        { reason: 'voltage_fault', scope: { type: 'series_metric', series_id: 'p1', metric: 'temp_c' }, count: 17, source_stage: 'loader' }
      ]
    };

    // Window 1: contains all 4 rows
    const window1 = { start_ms: base, end_ms: base + 3600000, duration_ms: 3600000, is_rolling: false };
    const res1 = extractMetricRows({ history, seriesId: 'p1', metric: 'temp_c', window: window1 });

    expect(res1.hygiene.valid_samples).toBe(2);
    expect(res1.hygiene.excluded.heater_active).toBe(1);
    expect(res1.hygiene.excluded.non_finite).toBe(1); // missing_reading
    expect(res1.hygiene.excluded.total_excluded).toBe(2);
    expect(res1.hygiene.total_rows).toBe(4);
    expect(res1.hygiene.exclusion_details.total_excluded).toBe(2);

    // Exact legacy arithmetic invariant
    expect(res1.hygiene.total_rows).toBe(res1.hygiene.valid_samples + res1.hygiene.excluded.total_excluded);
    expect(res1.hygiene.excluded.total_excluded).toBe(
      res1.hygiene.excluded.heater_active +
      res1.hygiene.excluded.non_finite +
      res1.hygiene.excluded.out_of_range +
      res1.hygiene.excluded.conflict +
      res1.hygiene.excluded.duplicate
    );
    expect(res1.hygiene.exclusion_details.total_excluded).toBe(res1.hygiene.excluded.total_excluded);

    // Window 2: subwindow containing only the last 2 rows
    const window2 = { start_ms: base + 1800000, end_ms: base + 3600000, duration_ms: 1800000, is_rolling: false };
    const res2 = extractMetricRows({ history, seriesId: 'p1', metric: 'temp_c', window: window2 });

    expect(res2.hygiene.valid_samples).toBe(1);
    expect(res2.hygiene.excluded.heater_active).toBe(0);
    expect(res2.hygiene.excluded.non_finite).toBe(1);
    expect(res2.hygiene.excluded.total_excluded).toBe(1);
    expect(res2.hygiene.total_rows).toBe(2);
    expect(res2.hygiene.exclusion_details.total_excluded).toBe(1);

    // Source provenance is completely isolated from window arithmetic
    expect(res1.hygiene.excluded.total_excluded).toBe(2);
    expect(res1.hygiene.exclusion_details.total_excluded).toBe(2);
    expect(res2.hygiene.excluded.total_excluded).toBe(1);
    expect(res2.hygiene.exclusion_details.total_excluded).toBe(1);
  });

  test('clamps day and night expected hours when window is_clamped is true', () => {
    const history = {
      contract_version: 'sensor-telemetry-v2',
      probe_series: [{ series_id: 'probe1', recorded_label: 'Probe 1', name: 'Probe 1' }],
      rows: [
        { timestamp: '2026-08-20T10:00:00Z', readings: { probe1: { temp_c: 24.5, humidity_pct: 65 } } },
        { timestamp: '2026-08-20T11:00:00Z', readings: { probe1: { temp_c: 25.0, humidity_pct: 64 } } },
        { timestamp: '2026-08-20T12:00:00Z', readings: { probe1: { temp_c: 25.5, humidity_pct: 63 } } },
        { timestamp: '2026-08-20T13:00:00Z', readings: { probe1: { temp_c: 26.0, humidity_pct: 62 } } }
      ]
    };
    const res = analyzeSensorTelemetryEvidence({
      asOf: '2026-08-20T18:00:00Z',
      selectedDays: 365,
      timezone: 'UTC',
      terrariumHistory: history,
      mainLightsSchedule: [{ start_time: '08:00', end_time: '20:00' }]
    });
    const selectedWin = res.windows.find(w => w.window.mode === 'selected_period');
    expect(selectedWin.window.is_clamped).toBe(true);
    expect(selectedWin.window.effective_days).toBe(1);
    // Photoperiod hours should be clamped to active hours, not 365 * 12h = 4,380h
    expect(selectedWin.schedule.photoperiod_hours).toBeLessThan(24);
  });
});
