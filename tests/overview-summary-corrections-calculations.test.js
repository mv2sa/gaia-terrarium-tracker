'use strict';

const {
  fs, path, express, request, createOverviewService, createSensorsService, createOverviewRouter,
  createPiClient, buildOverviewSensorSummary, DAY_MS, createSummaryEnvelope, SummarySourceOverflowError,
  readSensorCacheForDates, readSensorCacheRange, createScope, createConfig
} = require('./helpers/overview-summary-corrections-fixture');

describe('Overview summary calculation corrections', () => {
  describe('Lineage identity change cuts only crossing interval', () => {
    test('changing calibration revision midway cuts only crossing hold interval without metric contamination', async () => {
      const window = { start_ms: 1_700_000_000_000, end_ms: 1_700_000_000_000 + DAY_MS };
      const descriptor = { series_id: 'probe_1', recorded_label: 'Canopy' };

      // 6 readings at t=0, 1h, 2h, 3h, 4h, 5h (cadence = 1h <= 2h hold; 5 intervals >= MIN_CADENCE_INTERVALS)
      // Readings 0, 1, 2 have calibration revision 'rev_alpha'
      // Readings 3, 4, 5 have calibration revision 'rev_beta'
      // Crossing interval is between t=2h and t=3h
      const t = Array.from({ length: 6 }, (_, i) => window.start_ms + i * 3600_000);

      const rows = [
        { timestamp: new Date(t[0]).toISOString(), readings: { probe_1: { temp_c: 20, humidity_pct: 50, calibration_revision_id: 'rev_alpha', producer_id: 'p1' } } },
        { timestamp: new Date(t[1]).toISOString(), readings: { probe_1: { temp_c: 20, humidity_pct: 50, calibration_revision_id: 'rev_alpha', producer_id: 'p1' } } },
        { timestamp: new Date(t[2]).toISOString(), readings: { probe_1: { temp_c: 20, humidity_pct: 50, calibration_revision_id: 'rev_alpha', producer_id: 'p1' } } },
        { timestamp: new Date(t[3]).toISOString(), readings: { probe_1: { temp_c: 30, humidity_pct: 60, calibration_revision_id: 'rev_beta', producer_id: 'p1' } } },
        { timestamp: new Date(t[4]).toISOString(), readings: { probe_1: { temp_c: 30, humidity_pct: 60, calibration_revision_id: 'rev_beta', producer_id: 'p1' } } },
        { timestamp: new Date(t[5]).toISOString(), readings: { probe_1: { temp_c: 30, humidity_pct: 60, calibration_revision_id: 'rev_beta', producer_id: 'p1' } } }
      ];

      const historyResult = {
        terrariumHistory: { contract_version: 2, probe_series: [descriptor], rows },
        metadata: { source_policy: 'pi_sensor_history', available: true }
      };

      const summary = await buildOverviewSensorSummary({
        terrariumId: 'terra-1',
        selection: { meanProbes: [{ terrarium: 'terra-1', label: 'Canopy' }] },
        selectionKey: 'key',
        window,
        historyResult
      });

      // The intervals [t0, t2] (duration 2h, value 20) are supported
      // The crossing interval [t2, t3] is CUT (not supported)
      // The intervals [t3, t5] (duration 2h, value 30) are supported
      // Supported duration is 4 hours (14400000ms), NOT 5 hours (18000000ms)
      const contrib = summary.metrics.temperature.contributors[0];
      expect(contrib.supported_ms).toBe(14400_000);
      expect(contrib.value).toBe(25); // (20 * 2h + 30 * 2h) / 4h = 25
      expect(summary.metrics.temperature.value).toBe(25);
    });

    test('legacy rows with absent lineage remain usable without barrier cuts', async () => {
      const window = { start_ms: 1_700_000_000_000, end_ms: 1_700_000_000_000 + DAY_MS };
      const descriptor = { series_id: 'probe_1', recorded_label: 'Canopy' };

      // 5 readings = 4 intervals >= MIN_CADENCE_INTERVALS
      const t = Array.from({ length: 5 }, (_, i) => window.start_ms + i * 3600_000);

      const rows = t.map(ts => ({
        timestamp: new Date(ts).toISOString(),
        readings: { probe_1: { temp_c: 20, humidity_pct: 50 } } // No calibration_revision_id or producer_id
      }));

      const historyResult = {
        terrariumHistory: { contract_version: 2, probe_series: [descriptor], rows },
        metadata: { source_policy: 'pi_sensor_history', available: true }
      };

      const summary = await buildOverviewSensorSummary({
        terrariumId: 'terra-1',
        selection: { meanProbes: [{ terrarium: 'terra-1', label: 'Canopy' }] },
        selectionKey: 'key',
        window,
        historyResult
      });

      const contrib = summary.metrics.temperature.contributors[0];
      // All 4 intervals supported (duration 4h = 14400000ms)
      expect(contrib.supported_ms).toBe(14400_000);
      expect(contrib.value).toBe(20);
    });

  });

  describe('Causal test gaps', () => {
    test('variable values within ONE probe + uneven valid intervals: time-mean != sample-mean', async () => {
      const window = { start_ms: 1_700_000_000_000, end_ms: 1_700_000_000_000 + DAY_MS };
      const descriptor = { series_id: 'probe_1', recorded_label: 'Canopy' };

      // Cadence is median of positive diffs.
      // 5 samples: t0=0h (v=10), t1=1h (v=10), t2=2h (v=30), t3=3h (v=30), t4=6h (v=30)
      // Diffs: 1h, 1h, 1h, 3h -> median cadence is 1h.
      // maxHold = 2 * 1h = 2h.
      // [t0, t1] (1h, v=10): supported
      // [t1, t2] (1h, v=10): supported
      // [t2, t3] (1h, v=30): supported
      // [t3, t4] (3h > 2h maxHold): internal gap!
      // Total supported intervals:
      // 2h with value 10, 1h with value 30.
      // Time-weighted mean: (10 * 2 + 30 * 1) / 3 = 50 / 3 = 16.6666...
      // Arithmetic sample mean across all 5 samples: (10 + 10 + 30 + 30 + 30) / 5 = 22.0
      // Arithmetic sample mean of contributing sample pairs (t0..t3): (10 + 10 + 30 + 30) / 4 = 20.0
      // Neither arithmetic mean equals the time-weighted mean (16.666)!
      const base = window.start_ms;
      const rows = [
        { timestamp: new Date(base).toISOString(), readings: { probe_1: { temp_c: 10, humidity_pct: 50 } } },
        { timestamp: new Date(base + 3600_000).toISOString(), readings: { probe_1: { temp_c: 10, humidity_pct: 50 } } },
        { timestamp: new Date(base + 7200_000).toISOString(), readings: { probe_1: { temp_c: 30, humidity_pct: 50 } } },
        { timestamp: new Date(base + 10800_000).toISOString(), readings: { probe_1: { temp_c: 30, humidity_pct: 50 } } },
        { timestamp: new Date(base + 21600_000).toISOString(), readings: { probe_1: { temp_c: 30, humidity_pct: 50 } } }
      ];

      const summary = await buildOverviewSensorSummary({
        terrariumId: 'terra-1',
        selection: { meanProbes: [{ terrarium: 'terra-1', label: 'Canopy' }] },
        selectionKey: 'key',
        window,
        historyResult: {
          terrariumHistory: { contract_version: 2, probe_series: [descriptor], rows },
          metadata: { source_policy: 'pi_sensor_history', available: true }
        }
      });

      const value = summary.metrics.temperature.value;
      expect(value).toBeCloseTo(16.67, 1);
      expect(value).not.toBe(22.0);
      expect(value).not.toBe(20.0);
    });

    test('temporal observation extrema != probe-mean range', async () => {
      const window = { start_ms: 1_700_000_000_000, end_ms: 1_700_000_000_000 + DAY_MS };
      const d1 = { series_id: 'p1', recorded_label: 'Probe 1' };
      const d2 = { series_id: 'p2', recorded_label: 'Probe 2' };

      // 5 samples = 4 intervals >= MIN_CADENCE_INTERVALS
      // Probe 1 fluctuates between 10 and 26 -> time mean = 18
      // Probe 2 fluctuates between 19 and 21 -> time mean = 20
      // Historical sample min = 10, sample max = 26
      // BUT selected probe-mean extrema: min = 18 (Probe 1), max = 20 (Probe 2)
      const base = window.start_ms;
      const rows = [
        { timestamp: new Date(base).toISOString(), readings: { p1: { temp_c: 10, humidity_pct: 50 }, p2: { temp_c: 19, humidity_pct: 50 } } },
        { timestamp: new Date(base + 3600_000).toISOString(), readings: { p1: { temp_c: 26, humidity_pct: 50 }, p2: { temp_c: 21, humidity_pct: 50 } } },
        { timestamp: new Date(base + 7200_000).toISOString(), readings: { p1: { temp_c: 10, humidity_pct: 50 }, p2: { temp_c: 19, humidity_pct: 50 } } },
        { timestamp: new Date(base + 10800_000).toISOString(), readings: { p1: { temp_c: 26, humidity_pct: 50 }, p2: { temp_c: 21, humidity_pct: 50 } } },
        { timestamp: new Date(base + 14400_000).toISOString(), readings: { p1: { temp_c: 26, humidity_pct: 50 }, p2: { temp_c: 21, humidity_pct: 50 } } }
      ];

      const summary = await buildOverviewSensorSummary({
        terrariumId: 'terra-1',
        selection: {
          meanProbes: [
            { terrarium: 'terra-1', label: 'Probe 1' },
            { terrarium: 'terra-1', label: 'Probe 2' }
          ]
        },
        selectionKey: 'key',
        window,
        historyResult: {
          terrariumHistory: { contract_version: 2, probe_series: [d1, d2], rows },
          metadata: { source_policy: 'pi_sensor_history', available: true }
        }
      });

      const temp = summary.metrics.temperature;
      expect(temp.min).toBeCloseTo(18, 1);
      expect(temp.max).toBeCloseTo(20, 1);
      expect(temp.min_probe).toEqual({ terrarium: 'terra-1', label: 'Probe 1' });
      expect(temp.max_probe).toEqual({ terrarium: 'terra-1', label: 'Probe 2' });
      // Verify they are NOT observation extrema (10 and 26)!
      expect(temp.min).not.toBe(10);
      expect(temp.max).not.toBe(26);
    });

    test('DST elapsed 24h: duration is strictly 86400000 regardless of transitions', async () => {
      // US Eastern Fall DST transition: Nov 1 2026, clocks fall back at 2am
      const anchor = Date.parse('2026-11-01T15:00:00Z');
      const startMs = anchor - DAY_MS;
      const window = {
        start_ms: startMs,
        end_ms: anchor,
        duration_ms: DAY_MS
      };

      const summary = await buildOverviewSensorSummary({
        terrariumId: 'terra-1',
        selection: { meanProbes: [] },
        selectionKey: 'key',
        window,
        historyResult: {
          terrariumHistory: { contract_version: 2, probe_series: [], rows: [] },
          metadata: { source_policy: 'pi_sensor_history', available: true }
        }
      });

      expect(Date.parse(summary.window.end_at) - Date.parse(summary.window.start_at)).toBe(86400000);
      expect(summary.window.duration_ms).toBe(86400000);
    });
  });
});
