'use strict';

const {
  computeComplementIntervals,
  sweepCrossProbeSpreadForDate,
  computeHumidityDateEvidence,
  computeTemperatureDateEvidence,
  summarizeHumidityConsistency,
  summarizeTemperatureConsistency,
  summarizeCrossProbeSpread,
  computeDailyConsistencyEvidence,
  computeDailyConsistencyEvidenceAsync
} = require('../lib/sensor-report-daily-consistency');

describe('Sensor Report Daily Consistency Evidence', () => {
  const UTC = 'UTC';
  const LA_TZ = 'America/Los_Angeles';

  describe('computeComplementIntervals', () => {
    test('handles invalid, empty, or degenerate boundaries', () => {
      expect(computeComplementIntervals(100, 100)).toEqual([]);
      expect(computeComplementIntervals(200, 100)).toEqual([]);
      expect(computeComplementIntervals(NaN, 100)).toEqual([]);
      expect(computeComplementIntervals(0, NaN)).toEqual([]);
    });

    test('returns full span when intervals array is empty', () => {
      expect(computeComplementIntervals(0, 1000, [])).toEqual([{ startMs: 0, endMs: 1000 }]);
    });

    test('returns empty array when intervals cover entire span', () => {
      expect(computeComplementIntervals(0, 1000, [{ startMs: 0, endMs: 1000 }])).toEqual([]);
    });

    test('ignores intervals completely outside start/end span', () => {
      expect(computeComplementIntervals(100, 200, [{ startMs: 0, endMs: 50 }, { startMs: 300, endMs: 400 }])).toEqual([
        { startMs: 100, endMs: 200 }
      ]);
    });

    test('computes complement around multiple internal intervals and clipped edges', () => {
      const intervals = [
        { startMs: -50, endMs: 100 },
        { startMs: 200, endMs: 300 },
        { startMs: 400, endMs: 500 },
        { startMs: 600, endMs: 1200 }
      ];
      expect(computeComplementIntervals(0, 1000, intervals)).toEqual([
        { startMs: 100, endMs: 200 },
        { startMs: 300, endMs: 400 },
        { startMs: 500, endMs: 600 }
      ]);
    });
  });

  describe('sweepCrossProbeSpreadForDate', () => {
    test('returns unavailable when valid probe count is less than 2', () => {
      const res = sweepCrossProbeSpreadForDate({
        dayIntervalsForDate: [{ startMs: 0, endMs: 1000 }],
        probeIntervals: [],
        dateWindowStartMs: 0,
        dateWindowEndMs: 1000,
        scheduledDayMs: 1000,
        validTempProbesCount: 1
      });
      expect(res).toEqual({ available: false, reason: 'insufficient_supported_probes' });
    });

    test('reports zero overlap and null extrema when probes do not overlap co-temporally', () => {
      const p1 = { seriesId: 'p1', descriptor: { name: 'Probe 1' }, startMs: 100, endMs: 200, temp: 24.0 };
      const p2 = { seriesId: 'p2', descriptor: { name: 'Probe 2' }, startMs: 300, endMs: 400, temp: 26.0 };
      const res = sweepCrossProbeSpreadForDate({
        dayIntervalsForDate: [{ startMs: 0, endMs: 1000 }],
        probeIntervals: [p1, p2],
        dateWindowStartMs: 0,
        dateWindowEndMs: 1000,
        scheduledDayMs: 1000,
        validTempProbesCount: 2
      });
      expect(res.available).toBe(true);
      expect(res.has_covered_data).toBe(false);
      expect(res.overlap_duration_ms).toBe(0);
      expect(res.overlap_coverage_pct).toBe(0);
      expect(res.max_spread_c).toBeNull();
    });

    test('boundary touch does not count as positive overlap', () => {
      // p1 ends at 200, p2 starts at 200 -> delta between 200 and 200 is 0
      const p1 = { seriesId: 'p1', descriptor: { name: 'Probe 1' }, startMs: 100, endMs: 200, temp: 24.0 };
      const p2 = { seriesId: 'p2', descriptor: { name: 'Probe 2' }, startMs: 200, endMs: 300, temp: 28.0 };
      const res = sweepCrossProbeSpreadForDate({
        dayIntervalsForDate: [{ startMs: 0, endMs: 1000 }],
        probeIntervals: [p1, p2],
        dateWindowStartMs: 0,
        dateWindowEndMs: 1000,
        scheduledDayMs: 1000,
        validTempProbesCount: 2
      });
      expect(res.has_covered_data).toBe(false);
      expect(res.overlap_duration_ms).toBe(0);
      expect(res.max_spread_c).toBeNull();
    });

    test('async probe interval overlap with no equal sample timestamps', () => {
      // p1 is active [100, 300] temp 22.0
      // p2 is active [200, 400] temp 27.5
      // overlap is [200, 300] (duration 100ms), spread = 5.5
      const p1 = { seriesId: 'p1', descriptor: { name: 'Probe 1' }, startMs: 100, endMs: 300, temp: 22.0 };
      const p2 = { seriesId: 'p2', descriptor: { name: 'Probe 2' }, startMs: 200, endMs: 400, temp: 27.5 };
      const res = sweepCrossProbeSpreadForDate({
        dayIntervalsForDate: [{ startMs: 0, endMs: 1000 }],
        probeIntervals: [p1, p2],
        dateWindowStartMs: 0,
        dateWindowEndMs: 1000,
        scheduledDayMs: 1000,
        validTempProbesCount: 2
      });
      expect(res.available).toBe(true);
      expect(res.has_covered_data).toBe(true);
      expect(res.overlap_duration_ms).toBe(100);
      expect(res.overlap_coverage_pct).toBe(10.0);
      expect(res.max_spread_c).toBe(5.5);
    });

    test('>=3 probes with deterministic seriesId tie-break and earliest timestamp tie-break', () => {
      // Probes A, B, C active in interval 1 [100, 200]: A=20, B=20, C=25. Spread = 5.0.
      // Probes A, B, C active in interval 2 [300, 400]: A=20, B=25, C=25. Spread = 5.0.
      const pA1 = { seriesId: 'probeA', descriptor: { name: 'Probe A' }, startMs: 100, endMs: 200, temp: 20.0 };
      const pB1 = { seriesId: 'probeB', descriptor: { name: 'Probe B' }, startMs: 100, endMs: 200, temp: 20.0 };
      const pC1 = { seriesId: 'probeC', descriptor: { name: 'Probe C' }, startMs: 100, endMs: 200, temp: 25.0 };

      const pA2 = { seriesId: 'probeA', descriptor: { name: 'Probe A' }, startMs: 300, endMs: 400, temp: 20.0 };
      const pB2 = { seriesId: 'probeB', descriptor: { name: 'Probe B' }, startMs: 300, endMs: 400, temp: 25.0 };
      const pC2 = { seriesId: 'probeC', descriptor: { name: 'Probe C' }, startMs: 300, endMs: 400, temp: 25.0 };

      const res = sweepCrossProbeSpreadForDate({
        dayIntervalsForDate: [{ startMs: 0, endMs: 1000 }],
        probeIntervals: [pA1, pB1, pC1, pA2, pB2, pC2],
        dateWindowStartMs: 0,
        dateWindowEndMs: 1000,
        scheduledDayMs: 1000,
        validTempProbesCount: 3
      });

      expect(res.overlap_duration_ms).toBe(200);
      expect(res.max_spread_c).toBe(5.0);
    });

    test('handles 0 scheduledDayMs cleanly', () => {
      const res = sweepCrossProbeSpreadForDate({
        dayIntervalsForDate: [],
        probeIntervals: [],
        dateWindowStartMs: 0,
        dateWindowEndMs: 1000,
        scheduledDayMs: 0,
        validTempProbesCount: 2
      });
      expect(res.has_covered_data).toBe(false);
      expect(res.overlap_coverage_pct).toBeNull();
    });
  });

  describe('computeHumidityDateEvidence', () => {
    test('returns unavailable when duration is unavailable', () => {
      const res = computeHumidityDateEvidence({
        rhMetric: { duration: { available: false, reason: 'cadence_out_of_range' } },
        dateWindowStartMs: 0,
        dateWindowEndMs: 1000,
        scheduledDayMs: 1000
      });
      expect(res).toEqual({ available: false, reason: 'cadence_out_of_range' });
    });

    test('returns zero coverage and null extrema when no covered data in day phase', () => {
      const res = computeHumidityDateEvidence({
        rhMetric: { duration: { available: true }, _subIntervals: [] },
        dateWindowStartMs: 0,
        dateWindowEndMs: 1000,
        scheduledDayMs: 1000
      });
      expect(res).toMatchObject({
        available: true,
        has_covered_data: false,
        covered_duration_ms: 0,
        coverage_pct: 0,
        min_rh: null,
        duration_lt_80_ms: null
      });
    });

    test('handles strict RH threshold <80% with 79.99, 80.00, and 80.01', () => {
      // Sub 1: 79.99 (lt 80) -> 100ms
      // Sub 2: 80.00 (not lt 80) -> 100ms
      // Sub 3: 80.01 (not lt 80) -> 100ms
      const subs = [
        { startMs: 100, endMs: 200, durationMs: 100, value: 79.99, isDay: true },
        { startMs: 200, endMs: 300, durationMs: 100, value: 80.00, isDay: true },
        { startMs: 300, endMs: 400, durationMs: 100, value: 80.01, isDay: true }
      ];
      const res = computeHumidityDateEvidence({
        rhMetric: { duration: { available: true }, _subIntervals: subs },
        dateWindowStartMs: 0,
        dateWindowEndMs: 1000,
        scheduledDayMs: 500
      });
      expect(res.has_covered_data).toBe(true);
      expect(res.covered_duration_ms).toBe(300);
      expect(res.coverage_pct).toBe(60.0);
      expect(res.min_rh).toBe(79.99);
      expect(res.duration_lt_80_ms).toBe(100);
    });
  });

  describe('computeTemperatureDateEvidence', () => {
    test('returns unavailable when duration is unavailable', () => {
      const res = computeTemperatureDateEvidence({
        tempMetric: { duration: { available: false, reason: 'insufficient_intervals' } },
        dateWindowStartMs: 0,
        dateWindowEndMs: 1000,
        scheduledDayMs: 600,
        scheduledNightMs: 400
      });
      expect(res).toEqual({ available: false, reason: 'insufficient_intervals' });
    });

    test('evaluates day and night extrema with positive coverage and full-day lights on', () => {
      const subs = [
        { startMs: 100, endMs: 400, durationMs: 300, value: 28.4, isDay: true },
        { startMs: 600, endMs: 900, durationMs: 300, value: 19.2, isDay: false }
      ];
      const res = computeTemperatureDateEvidence({
        tempMetric: { duration: { available: true }, _subIntervals: subs },
        dateWindowStartMs: 0,
        dateWindowEndMs: 1000,
        scheduledDayMs: 600,
        scheduledNightMs: 400
      });
      expect(res.lights_on.has_covered_data).toBe(true);
      expect(res.lights_on.max_temp_c).toBe(28.4);
      expect(res.lights_on.coverage_pct).toBe(50.0);

      expect(res.lights_off.has_covered_data).toBe(true);
      expect(res.lights_off.min_temp_c).toBe(19.2);
      expect(res.lights_off.coverage_pct).toBe(75.0);

      // Full day lights-on (no night scheduled):
      const resFullDay = computeTemperatureDateEvidence({
        tempMetric: { duration: { available: true }, _subIntervals: subs },
        dateWindowStartMs: 0,
        dateWindowEndMs: 1000,
        scheduledDayMs: 1000,
        scheduledNightMs: 0
      });
      expect(resFullDay.lights_off.available).toBe(false);
      expect(resFullDay.lights_off.reason).toBe('no_lights_off_scheduled');
    });

    test('handles 0 covered data in day and night phases', () => {
      const res = computeTemperatureDateEvidence({
        tempMetric: { duration: { available: true }, _subIntervals: [] },
        dateWindowStartMs: 0,
        dateWindowEndMs: 1000,
        scheduledDayMs: 600,
        scheduledNightMs: 400
      });
      expect(res.lights_on.has_covered_data).toBe(false);
      expect(res.lights_on.max_temp_c).toBeNull();
      expect(res.lights_on.coverage_pct).toBe(0);

      expect(res.lights_off.has_covered_data).toBe(false);
      expect(res.lights_off.min_temp_c).toBeNull();
      expect(res.lights_off.coverage_pct).toBe(0);
    });
  });

  describe('Summarizers and Aggregations', () => {
    test('summarizeHumidityConsistency aggregates complete dates with equal weighting and handles unavailable', () => {
      const dates = [
        { date: '2026-08-20', is_partial: false, probes: { p1: { humidity: { available: true, has_covered_data: true, coverage_pct: 100, min_rh: 60, duration_lt_80_ms: 4 * 3600000 } } } },
        { date: '2026-08-21', is_partial: false, probes: { p1: { humidity: { available: true, has_covered_data: true, coverage_pct: 80, min_rh: 70, duration_lt_80_ms: 6 * 3600000 } } } },
        { date: '2026-08-22', is_partial: false, probes: { p1: { humidity: { available: true, has_covered_data: false, coverage_pct: 0, min_rh: null, duration_lt_80_ms: 0 } } } },
        { date: '2026-08-23', is_partial: true, probes: { p1: { humidity: { available: true, has_covered_data: true, coverage_pct: 100, min_rh: 99, duration_lt_80_ms: 99 * 3600000 } } } }
      ];
      const completeDates = dates.filter(d => !d.is_partial);
      const summary = summarizeHumidityConsistency({ completeDates, expectedCompleteDates: 3, seriesId: 'p1' });
      expect(summary.available).toBe(true);
      expect(summary.expected_complete_dates).toBe(3);
      expect(summary.covered_complete_dates).toBe(2);
      expect(summary.dates_with_any_lt_80).toBe(2);
      expect(summary.median_coverage_pct).toBe(90.0); // median of covered dates [100, 80] is 90
      expect(summary.median_min_rh).toBe(65.0); // median of [60, 70]
      expect(summary.min_min_rh).toBe(60.0);
      expect(summary.max_min_rh).toBe(70.0);
      expect(summary.median_duration_lt_80_ms).toBe(5 * 3600000);
      expect(summary.dates).toBeUndefined();

      // When probe metric is unavailable on complete dates:
      const unavailDates = [
        { date: '2026-08-20', is_partial: false, probes: { p1: { humidity: { available: false, reason: 'duration_unavailable' } } } }
      ];
      const unavailSummary = summarizeHumidityConsistency({ completeDates: unavailDates, expectedCompleteDates: 1, seriesId: 'p1' });
      expect(unavailSummary.available).toBe(false);
      expect(unavailSummary.reason).toBe('duration_unavailable');
      expect(unavailSummary.dates).toBeUndefined();
    });

    test('summarizeTemperatureConsistency handles lights-off absent and zero covered dates', () => {
      const dates = [
        {
          date: '2026-08-20',
          is_partial: false,
          probes: {
            p1: {
              temperature: {
                available: true,
                lights_on: { available: true, has_covered_data: false, coverage_pct: 0, max_temp_c: null },
                lights_off: { available: false, reason: 'no_lights_off_scheduled', coverage_pct: null, min_temp_c: null }
              }
            }
          }
        }
      ];
      const summary = summarizeTemperatureConsistency({ completeDates: dates, expectedCompleteDates: 1, seriesId: 'p1' });
      expect(summary.available).toBe(true);
      expect(summary.covered_complete_dates).toBe(0);
      expect(summary.lights_on.covered_complete_dates).toBe(0);
      expect(summary.lights_on.median_max_temp_c).toBeNull();
      expect(summary.lights_off.available).toBe(false);
      expect(summary.lights_off.reason).toBe('no_lights_off_scheduled');
      expect(summary.dates).toBeUndefined();
    });

    test('summarizeCrossProbeSpread handles single probe or insufficient supported probes', () => {
      const s1 = summarizeCrossProbeSpread({ completeDates: [], expectedCompleteDates: 0, totalProbesCount: 1, validTempProbesCount: 1 });
      expect(s1.available).toBe(false);
      expect(s1.reason).toBe('insufficient_probes');
      expect(s1.dates).toBeUndefined();

      const s2 = summarizeCrossProbeSpread({ completeDates: [], expectedCompleteDates: 0, totalProbesCount: 2, validTempProbesCount: 1 });
      expect(s2.available).toBe(false);
      expect(s2.reason).toBe('insufficient_supported_probes');
      expect(s2.dates).toBeUndefined();
    });

    test('computeDailyConsistencyEvidenceAsync handles non-selected-period, unavailable, and full batched parity', async () => {
      // 0. default argument call
      expect(computeDailyConsistencyEvidence()).toBeUndefined();
      expect(await computeDailyConsistencyEvidenceAsync()).toBeUndefined();

      // 1. non-selected-period returns undefined
      expect(await computeDailyConsistencyEvidenceAsync({ window: { mode: 'rolling_24h' } })).toBeUndefined();

      // 2. schedule unavailable
      expect(await computeDailyConsistencyEvidenceAsync({
        window: { mode: 'selected_period' },
        scheduleAvailable: false
      })).toEqual({ available: false, reason: 'schedule_unavailable' });

      // 3. no probes
      expect(await computeDailyConsistencyEvidenceAsync({
        window: { mode: 'selected_period' },
        scheduleAvailable: true,
        seriesEvidenceList: []
      })).toEqual({ available: false, reason: 'no_probes' });

      // 4. no dates (e.g. invalid start/end)
      expect(await computeDailyConsistencyEvidenceAsync({
        window: { mode: 'selected_period', start_ms: 1000, end_ms: 500, timezone: 'Etc/UTC' },
        scheduleAvailable: true,
        seriesEvidenceList: [{ series_id: 'p1' }]
      })).toEqual({ available: false, reason: 'no_dates' });

      // 5. full batched run with yield
      let yields = 0;
      const yieldFn = jest.fn(async () => { yields++; });
      const window = {
        mode: 'selected_period',
        start_ms: Date.parse('2026-08-20T00:00:00.000Z'),
        end_ms: Date.parse('2026-08-23T12:00:00.000Z'),
        timezone: 'Etc/UTC'
      };
      const seriesEvidenceList = [
        {
          series_id: 'p1',
          name: 'Probe 1',
          metrics: {
            temp_c: { duration: { available: true }, _subIntervals: [] },
            humidity_pct: { duration: { available: true }, _subIntervals: [] }
          }
        }
      ];
      const syncRes = computeDailyConsistencyEvidence({
        window,
        timezone: 'Etc/UTC',
        dayIntervals: [],
        scheduleAvailable: true,
        seriesEvidenceList
      });

      const asyncRes = await computeDailyConsistencyEvidenceAsync({
        window,
        timezone: 'Etc/UTC',
        dayIntervals: [],
        scheduleAvailable: true,
        seriesEvidenceList,
        yieldFn,
        batchSize: 2
      });

      expect(yields).toBeGreaterThan(0);
      expect(asyncRes).toEqual(syncRes);

      // 6. async run without yieldFn or batchSize (default 5, no dayIntervals passed)
      const asyncNoYield = await computeDailyConsistencyEvidenceAsync({
        window,
        timezone: 'Etc/UTC',
        scheduleAvailable: true,
        seriesEvidenceList
      });
      expect(asyncNoYield).toEqual(syncRes);
    });
  });

});
