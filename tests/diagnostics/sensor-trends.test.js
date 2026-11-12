'use strict';

const { sensor, behavior, diag, trends, sensorTrends, envEvents } = require('./helpers');

describe('sensor-trends', () => {
  test('range and bucket helper branches', () => {
    expect(sensorTrends.normalizeRange()).toBe('30d');
    expect(sensorTrends.normalizeRange('24h')).toBe('1d');
    expect(sensorTrends.normalizeRange('bad')).toBe('30d');
    expect(sensorTrends.rangeDays('2y')).toBe(730);
    expect(sensorTrends.bucketModeForRange('1d')).toEqual({ mode: 'hour', label: 'hourly averages' });
    expect(sensorTrends.bucketModeForRange('7d')).toEqual({ mode: 'day', label: 'daily averages' });
    expect(sensorTrends.bucketModeForRange('30d')).toEqual({ mode: 'day', label: 'daily averages' });
    expect(sensorTrends.bucketModeForRange('90d')).toEqual({ mode: 'week', label: 'weekly averages' });
    expect(sensorTrends.bucketModeForRange('1y')).toEqual({ mode: 'month', label: 'monthly averages' });
    expect(sensorTrends.bucketKey(null, 'day')).toBeNull();
    expect(sensorTrends.bucketKey('bad', 'day')).toBeNull();
    expect(sensorTrends.bucketKey('2026-06-19T08:15:00Z', 'hour')).toBe(`${sensorTrends.dateLabel(new Date('2026-06-19T08:15:00Z'))} ${String(new Date('2026-06-19T08:15:00Z').getHours()).padStart(2, '0')}:00`);
    expect(sensorTrends.bucketKey('2026-06-19T08:15:00Z', 'week')).toMatch(/2026-06-/);
    expect(sensorTrends.bucketKey('2026-06-19T08:15:00Z', 'month')).toBe('2026-06');
    expect(sensorTrends.bucketKey('2026-06-19T08:15:00Z', 'day')).toBe(sensorTrends.dateLabel(new Date('2026-06-19T08:15:00Z')));
    expect(sensorTrends.dateLabel(new Date(2026, 5, 9))).toBe('2026-06-09');
    expect(sensorTrends.monthLabel(new Date(2026, 5, 9))).toBe('2026-06');
    expect(sensorTrends.mean([])).toBeNull();
    expect(sensorTrends.mean([1, null, 3])).toBe(2);
  });

  test('aggregateSensorTrends: downsampled probe means, gradients, ambient deltas, metadata hygiene', () => {
    const terr = [
      { timestamp: 'bad-date', heater_active: false, probes: { Top: { temp_c: 21, humidity_pct: 60 } } },
      { timestamp: '2026-06-19T08:00:00Z', heater_active: true, probes: { Top: { temp_c: 99, humidity_pct: 99 } } },
      { timestamp: '2026-06-19T08:15:00Z', heater_active: false, probes: { Top: { temp_c: 26, humidity_pct: 55 }, Floor: { temp_c: 22, humidity_pct: 80 } } },
      { timestamp: '2026-06-19T08:30:00Z', heater_active: false, probes: { Top: { temp_c: 28, humidity_pct: 50 }, Floor: { temp_c: 24, humidity_pct: 75 } } },
      { timestamp: '2026-06-19T09:00:00Z', heater_active: false, probes: { Top: { temp_c: 999, humidity_pct: 101 } } }
    ];
    const ambient = [
      { timestamp: '2026-06-19T08:15:00Z', heater_active: false, probes: { Room: { temp_c: 20, humidity_pct: 40 } } },
      { timestamp: '2026-06-19T10:00:00Z', heater_active: false, probes: { Room: { temp_c: 19, humidity_pct: 42 } } }
    ];
    const out = sensorTrends.aggregateSensorTrends(terr, ambient, { range: '1d' });
    expect(out.range).toBe('1d');
    expect(out.aggregation).toBe('hourly averages');
    expect(out.probe_labels).toEqual(['Floor', 'Top']);
    expect(out.buckets).toHaveLength(1);
    expect(out.buckets[0]).toMatchObject({
      temp_c: 25,
      humidity_pct: 65,
      temp_gradient_c: 4,
      humidity_spread_pct: 25,
      ambient_temp_delta_c: 4,
      ambient_humidity_delta_pct: 27.5
    });
    expect(out.buckets[0].probes.Top.temp_c).toBe(27);
    expect(out.metadata).toMatchObject({
      source_policy: 'pi_sensor_history',
      probes: 2,
      ambient_available: true,
      total_rows: 5,
      heater_rows_excluded: 1,
      fault_values_dropped: 2
    });
  });

  test('aggregateSensorTrends: no ambient and single-probe gradients stay nullable', () => {
    const out = sensorTrends.aggregateSensorTrends([
      { timestamp: '2026-07-01T12:00:00Z', heater_active: false, probes: { Only: { temp_c: 24, humidity_pct: 60 } } }
    ], [], { range: '90d' });
    expect(out.aggregation).toBe('weekly averages');
    expect(out.metadata.ambient_available).toBe(false);
    expect(out.buckets[0].temp_gradient_c).toBeNull();
    expect(out.buckets[0].ambient_temp_delta_c).toBeNull();
  });

  test('aggregateSensorTrends: metric-null and sparse-probe edge branches', () => {
    expect(sensorTrends.aggregateSensorTrends([]).buckets).toEqual([]);
    const humidityOnly = sensorTrends.aggregateSensorTrends([
      { timestamp: '2026-08-04T08:00:00Z', heater_active: false, probes: { A: { temp_c: null, humidity_pct: 60 } } }
    ]);
    expect(humidityOnly.buckets[0].samples).toBe(1);
    const out = sensorTrends.aggregateSensorTrends([
      { timestamp: '2026-08-01T08:00:00Z', heater_active: false, probes: {
        A: { temp_c: null, humidity_pct: 60 },
        B: { temp_c: 24, humidity_pct: null }
      } },
      { timestamp: '2026-08-02T08:00:00Z', heater_active: false, probes: {
        B: { temp_c: 25, humidity_pct: 50 }
      } }
    ], [
      { timestamp: 'bad-date', heater_active: false, probes: { Room: { temp_c: 18, humidity_pct: 40 } } },
      { timestamp: '2026-08-01T08:00:00Z', heater_active: false, probes: { Room: { temp_c: null, humidity_pct: 40 } } },
      { timestamp: '2026-08-02T08:00:00Z', heater_active: false, probes: { Room: { temp_c: 20, humidity_pct: null } } },
      { timestamp: '2026-08-03T08:00:00Z', heater_active: false, probes: { Room: { temp_c: 21, humidity_pct: 41 } } }
    ]);
    expect(out.range).toBe('30d');
    expect(out.buckets).toHaveLength(2);
    expect(out.buckets[0].samples).toBe(1); // humidity-only + temp-only still count through RHS
    expect(out.buckets[0].ambient_temp_delta_c).toBeNull();
    expect(out.buckets[1].ambient_humidity_delta_pct).toBeNull();
    expect(out.buckets[1].probes.A.temp_c).toBeNull(); // A missing in this bucket -> [] fallback
    expect(sensorTrends.seriesMeansByTimestamp(null)).toEqual({});
    expect(sensorTrends.seriesMeansByTimestamp({
      A: [{ ts: '2026-01-01T00:00:00Z', temp_c: 10, humidity_pct: null }],
      B: [{ ts: '2026-01-01T00:00:00Z', temp_c: 14, humidity_pct: 60 }, null]
    })['2026-01-01T00:00:00Z']).toEqual({ temp_mean: 12, humidity_mean: 60 });
  });

  describe('window-aware sensor trend aggregation', () => {
    const { resolveTrendWindow } = require('../../lib/trend-window');
    const sensorTrendsLib = require('../../lib/sensor-trends');

    test('filterSensorHistoryForWindow enforces half-open window bounds', () => {
      const window = resolveTrendWindow({
        range: '1d',
        asOf: '2026-06-19T12:00:00.000Z',
        timezone: 'Etc/UTC'
      });

      const history = [
        { timestamp: '2026-06-18T11:59:59.999Z', probes: { Top: { temp_c: 20 } } }, // before window
        { timestamp: '2026-06-18T12:00:00.000Z', probes: { Top: { temp_c: 21 } } }, // exact start (in)
        { timestamp: '2026-06-19T11:59:59.999Z', probes: { Top: { temp_c: 22 } } }, // in
        { timestamp: '2026-06-19T12:00:00.000Z', probes: { Top: { temp_c: 23 } } }  // exact end (out)
      ];

      const filtered = sensorTrendsLib.filterSensorHistoryForWindow(history, window);
      expect(filtered).toHaveLength(2);
      expect(filtered[0].timestamp).toBe('2026-06-18T12:00:00.000Z');
      expect(filtered[1].timestamp).toBe('2026-06-19T11:59:59.999Z');

    });

    test('aggregateSensorTrendsForWindow computes structured current rolling-window buckets', () => {
      const window = resolveTrendWindow({
        range: '1d',
        asOf: '2026-06-19T12:00:00.000Z',
        timezone: 'Etc/UTC'
      });

      const terr = [
        { timestamp: '2026-06-19T00:30:00.000Z', heater_active: false, probes: { Top: { temp_c: 24, humidity_pct: 60 } } },
        { timestamp: '2026-06-19T11:30:00.000Z', heater_active: false, probes: { Top: { temp_c: 26, humidity_pct: 55 } } }
      ];
      const ambient = [
        { timestamp: '2026-06-19T00:30:00.000Z', heater_active: false, probes: { Room: { temp_c: 20, humidity_pct: 40 } } },
        { timestamp: '2026-06-19T11:30:00.000Z', heater_active: false, probes: { Room: { temp_c: 21, humidity_pct: 41 } } }
      ];

      const res = sensorTrendsLib.aggregateSensorTrendsForWindow(terr, ambient, window);
      expect(res.window.is_rolling).toBe(true);
      expect(res.window.mode).toBe('rolling_24h');
      expect(res.buckets).toHaveLength(24);

      const firstBucket = res.buckets.find(b => b.starts_at === '2026-06-19T00:00:00.000Z');
      expect(firstBucket.probes.Top.temp_c).toBe(24);
      expect(firstBucket.ambient_temp_delta_c).toBe(4);

      const lastBucket = res.buckets.find(b => b.starts_at === '2026-06-19T11:00:00.000Z');
      expect(lastBucket.probes.Top.temp_c).toBe(26);
      expect(lastBucket.ambient_temp_delta_c).toBe(5);
    });

    test('filterSensorHistoryForWindow preserves server authority envelope shape and supports row aliases', () => {
      const window = resolveTrendWindow({
        range: '1d',
        asOf: '2026-06-19T12:00:00.000Z',
        timezone: 'Etc/UTC'
      });

      const envelope = {
        contract_version: 'sensor-history-v2',
        probe_series: [{ series_id: 'probe-top', recorded_label: 'Top', name: 'Top Basking' }],
        rows: [
          { observed_at_utc: '2026-06-18T12:00:00.000Z', readings: { 'probe-top': { temp_c: 24, humidity_pct: 50 } } }, // exact start (in)
          { observed_at_utc: '2026-06-19T00:30:00.000Z', readings: { 'probe-top': { temp_c: 25, humidity_pct: 50 } } },
          { ts: '2026-06-19T11:00:00.000Z', readings: { 'probe-top': { temp_c: 27, humidity_pct: 45 } } },
          { timestamp: '2026-06-19T12:00:00.000Z', readings: { 'probe-top': { temp_c: 28, humidity_pct: 40 } } } // exact end (out)
        ]
      };

      const filtered = sensorTrendsLib.filterSensorHistoryForWindow(envelope, window);
      expect(filtered.contract_version).toBe('sensor-history-v2');
      expect(filtered.probe_series).toEqual(envelope.probe_series);
      expect(filtered.rows).toHaveLength(3);

      // filterSensorHistoryForWindow edge branches
      expect(sensorTrendsLib.filterSensorHistoryForWindow(null, null)).toBeNull();
      expect(sensorTrendsLib.filterSensorHistoryForWindow(envelope, {})).toBe(envelope);
      expect(sensorTrendsLib.filterSensorHistoryForWindow(envelope, { start_ms: NaN, end_ms: 100 })).toBe(envelope);
      expect(sensorTrendsLib.filterSensorHistoryForWindow(envelope, { start_ms: 100, end_ms: NaN })).toBe(envelope);
      expect(sensorTrendsLib.filterSensorHistoryForWindow({}, window)).toEqual([]);
      expect(sensorTrendsLib.filterSensorHistoryForWindow([
        null,
        { timestamp: 1771331400000 },
        { observed_at_utc: '2026-06-19T00:30:00.000Z' },
        { timestamp: true },
        { timestamp: 'invalid-date' }
      ], window)).toHaveLength(1);

      const res = sensorTrendsLib.aggregateSensorTrendsForWindow(filtered, [], window, { format: 'v2' });
      expect(res.contract_version).toBe('sensor-telemetry-v2');
      expect(res.probe_series).toHaveLength(1);
      expect(res.probe_series[0].name).toBe('Top Basking');

      // format v2 with comparison window and sparse samples
      const windowWithComp = {
        ...window,
        comparison: { ...window, id: 'comp-window' }
      };
      const resWithComp = sensorTrendsLib.aggregateSensorTrendsForWindow(filtered, [], windowWithComp, { format: 'v2' });
      expect(resWithComp.window.comparison).toBeDefined();

      // Legacy window aggregation with comparison
      const resLegacyComp = sensorTrendsLib.aggregateSensorTrendsForWindow(filtered, [], windowWithComp);
      expect(resLegacyComp.window.comparison).toBeDefined();

      // Multi-day aggregateSensorTrendsForWindow with comparison and default args
      const multiDayRes = sensorTrendsLib.aggregateSensorTrendsForWindow([], [], {
        range: '7d',
        comparison: 'previous_week',
        asOf: '2026-06-19T12:00:00Z',
        timezone: 'Etc/UTC'
      });
      expect(multiDayRes.range).toBe('7d');
      expect(multiDayRes.window.comparison).toBeDefined();

      expect(sensorTrendsLib.aggregateSensorTrendsForWindow().range).toBe('30d');

      // Sparse samples with out of window and invalid timestamps
      const sparseRows = [
        { timestamp: '2026-06-18T12:30:00.000Z', heater_active: false, probes: { Top: { temp_c: 24, humidity_pct: 50 } } },
        { timestamp: '2026-06-18T13:30:00.000Z', heater_active: false, probes: { Top: { temp_c: null, humidity_pct: 55 } } },
        { timestamp: '2026-06-18T14:30:00.000Z', heater_active: false, probes: { Top: { temp_c: 26, humidity_pct: null } } },
        { timestamp: '2026-06-17T00:00:00.000Z', heater_active: false, probes: { Top: { temp_c: 22, humidity_pct: 40 } } },
        { timestamp: 'invalid-date', heater_active: false, probes: { Top: { temp_c: 22 } } }
      ];
      const resSparse = sensorTrendsLib.aggregateSensorTrendsForWindow(sparseRows, [], window);
      expect(resSparse.buckets).toHaveLength(24);

      // Legacy aggregateSensorTrends with format v2 and envelope probe_series
      const legacyEnvelope = {
        contract_version: 'sensor-history-v2',
        probe_series: [{ series_id: 'probe-top', recorded_label: 'Top', name: 'Top Basking' }],
        rows: [
          { timestamp: '2026-06-19T12:30:00.000Z', heater_active: false, readings: { 'probe-top': { temp_c: 24, humidity_pct: 50 } } }
        ]
      };
      const resLegacyV2 = sensorTrendsLib.aggregateSensorTrends(legacyEnvelope, [], { format: 'v2' });
      expect(resLegacyV2.contract_version).toBe('sensor-telemetry-v2');
      expect(resLegacyV2.probe_series).toHaveLength(1);

      // format v2 with minimal descriptor (no name, no recorded_label)
      const minimalEnvelope = {
        contract_version: 'sensor-history-v2',
        probe_series: [{ series_id: 's1' }],
        rows: [
          { timestamp: '2026-06-19T12:30:00.000Z', readings: { s1: { temp_c: 24 } } }
        ]
      };
      const resMinimal = sensorTrendsLib.aggregateSensorTrendsForWindow(minimalEnvelope, [], window, { format: 'v2' });
      expect(resMinimal.probe_series).toHaveLength(1);

      // format v2 without probe_series in terrarium payload
      const rawRows = [
        { timestamp: '2026-06-19T11:30:00.000Z', heater_active: false, probes: { Floor: { temp_c: 22 } } }
      ];
      const resDescMap = sensorTrendsLib.aggregateSensorTrendsForWindow(rawRows, [], window, {
        format: 'v2',
        allowLegacy: true,
        terrariumId: 'primary'
      });
      expect(resDescMap.probe_series).toHaveLength(1);
      expect(resDescMap.probe_series[0].name).toBe('Floor');
    });
  });
});

// ─── lib/diagnostic.js ────────────────────────────────────────────────────────────────
