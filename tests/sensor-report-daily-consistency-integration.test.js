'use strict';

const {
  computeComplementIntervals,
  sweepCrossProbeSpreadForDate,
  computeHumidityDateEvidence,
  computeTemperatureDateEvidence,
  summarizeHumidityConsistency,
  summarizeTemperatureConsistency,
  summarizeCrossProbeSpread,
  computeDailyConsistencyEvidence
} = require('../lib/sensor-report-daily-consistency');

describe('Sensor Report Daily Consistency Evidence', () => {
  const UTC = 'UTC';
  const LA_TZ = 'America/Los_Angeles';

  describe('computeDailyConsistencyEvidence integration', () => {
    test('returns undefined when window mode is not selected_period', () => {
      expect(computeDailyConsistencyEvidence({ window: { mode: 'rolling_24h' } })).toBeUndefined();
    });

    test('returns schedule_unavailable when schedule is not available', () => {
      const res = computeDailyConsistencyEvidence({
        window: { mode: 'selected_period', start_ms: 0, end_ms: 1000, timezone: UTC },
        scheduleAvailable: false,
        scheduleReason: 'missing_schedule',
        seriesEvidenceList: [{ series_id: 'p1' }]
      });
      expect(res).toEqual({ available: false, reason: 'missing_schedule' });
    });

    test('returns no_probes when seriesEvidenceList is empty', () => {
      const res = computeDailyConsistencyEvidence({
        window: { mode: 'selected_period', start_ms: 0, end_ms: 1000, timezone: UTC },
        scheduleAvailable: true,
        seriesEvidenceList: []
      });
      expect(res).toEqual({ available: false, reason: 'no_probes' });
    });

    test('handles 23h DST spring-forward and 25h fall-back durations correctly', () => {
      // America/Los_Angeles DST spring forward: 2026-03-08 is 23h (82800000 ms)
      const startMs = Date.parse('2026-03-07T08:00:00Z'); // 2026-03-07 00:00 PST
      const endMs = Date.parse('2026-03-09T07:00:00Z');   // 2026-03-09 00:00 PDT
      const window = {
        mode: 'selected_period',
        start_ms: startMs,
        end_ms: endMs,
        timezone: LA_TZ
      };
      const series = {
        series_id: 'probe1',
        name: 'Probe 1',
        metrics: {
          temp_c: { duration: { available: true }, _subIntervals: [] },
          humidity_pct: { duration: { available: true }, _subIntervals: [] }
        }
      };
      const res = computeDailyConsistencyEvidence({
        window,
        timezone: LA_TZ,
        dayIntervals: [{ start_ms: Date.parse('2026-03-08T16:00:00Z'), end_ms: Date.parse('2026-03-09T02:00:00Z') }], // 08:00 - 18:00 PDT (10h)
        scheduleAvailable: true,
        seriesEvidenceList: [series]
      });

      expect(res.available).toBe(true);
      expect(res.expected_dates).toBe(2);
      expect(res.expected_complete_dates).toBe(2);
      expect(res.has_partial_final_date).toBe(false);

      const dstDate = res.dates.find(d => d.date === '2026-03-08');
      expect(dstDate.scheduled_day_duration_ms + dstDate.scheduled_night_duration_ms).toBe(23 * 3600000);
    });

    test('correctly flags partial final date when asOf is not exact midnight', () => {
      const startMs = Date.parse('2026-08-20T00:00:00Z');
      const endMs = Date.parse('2026-08-22T14:30:00Z'); // partial date on 2026-08-22
      const window = {
        mode: 'selected_period',
        start_ms: startMs,
        end_ms: endMs,
        timezone: UTC
      };
      const series = {
        series_id: 'probe1',
        name: 'Probe 1',
        metrics: {
          temp_c: { duration: { available: true }, _subIntervals: [] },
          humidity_pct: { duration: { available: true }, _subIntervals: [] }
        }
      };
      const res = computeDailyConsistencyEvidence({
        window,
        timezone: UTC,
        dayIntervals: [],
        scheduleAvailable: true,
        seriesEvidenceList: [series]
      });

      expect(res.expected_dates).toBe(3);
      expect(res.expected_complete_dates).toBe(2);
      expect(res.has_partial_final_date).toBe(true);
      expect(res.dates[0].is_partial).toBe(false);
      expect(res.dates[1].is_partial).toBe(false);
      expect(res.dates[2].is_partial).toBe(true);
    });

    test('handles 25h DST fall-back and invalid window dates', () => {
      // America/Los_Angeles DST fall-back: 2026-11-01 is 25h
      const startMs = Date.parse('2026-10-31T07:00:00Z');
      const endMs = Date.parse('2026-11-02T08:00:00Z');
      const window = { mode: 'selected_period', start_ms: startMs, end_ms: endMs, timezone: LA_TZ };
      const series = {
        series_id: 'probe1',
        metrics: {
          temp_c: { duration: { available: true }, _subIntervals: [] },
          humidity_pct: { duration: { available: true }, _subIntervals: [] }
        }
      };
      const res = computeDailyConsistencyEvidence({
        window,
        timezone: LA_TZ,
        dayIntervals: [],
        scheduleAvailable: true,
        seriesEvidenceList: [series]
      });
      const dstDate = res.dates.find(d => d.date === '2026-11-01');
      expect(dstDate.scheduled_day_duration_ms + dstDate.scheduled_night_duration_ms).toBe(25 * 3600000);

      // Invalid window with start >= end:
      const invalid = computeDailyConsistencyEvidence({
        window: { mode: 'selected_period', start_ms: 1000, end_ms: 1000, timezone: UTC },
        scheduleAvailable: true,
        seriesEvidenceList: [series]
      });
      expect(invalid).toEqual({ available: false, reason: 'no_dates' });
    });

    test('computes complete multi-probe daily consistency with full extrema and cross-probe spread', () => {
      const startMs = Date.parse('2026-08-20T00:00:00Z');
      const endMs = Date.parse('2026-08-22T00:00:00Z'); // 2 complete dates: 2026-08-20 and 2026-08-21
      const window = { mode: 'selected_period', start_ms: startMs, end_ms: endMs, timezone: UTC };

      // Day interval for 2026-08-20: 08:00 to 20:00 UTC
      // Day interval for 2026-08-21: 08:00 to 20:00 UTC
      const dayIntervals = [
        { start_ms: Date.parse('2026-08-20T08:00:00Z'), end_ms: Date.parse('2026-08-20T20:00:00Z') },
        { start_ms: Date.parse('2026-08-21T08:00:00Z'), end_ms: Date.parse('2026-08-21T20:00:00Z') }
      ];

      const p1SubsTemp = [
        { startMs: Date.parse('2026-08-20T10:00:00Z'), endMs: Date.parse('2026-08-20T16:00:00Z'), durationMs: 6 * 3600000, value: 26.0, isDay: true },
        { startMs: Date.parse('2026-08-20T21:00:00Z'), endMs: Date.parse('2026-08-20T23:00:00Z'), durationMs: 2 * 3600000, value: 19.5, isDay: false },
        { startMs: Date.parse('2026-08-21T10:00:00Z'), endMs: Date.parse('2026-08-21T16:00:00Z'), durationMs: 6 * 3600000, value: 27.0, isDay: true },
        { startMs: Date.parse('2026-08-21T21:00:00Z'), endMs: Date.parse('2026-08-21T23:00:00Z'), durationMs: 2 * 3600000, value: 18.5, isDay: false }
      ];
      const p1SubsRh = [
        { startMs: Date.parse('2026-08-20T10:00:00Z'), endMs: Date.parse('2026-08-20T16:00:00Z'), durationMs: 6 * 3600000, value: 72.0, isDay: true },
        { startMs: Date.parse('2026-08-21T10:00:00Z'), endMs: Date.parse('2026-08-21T16:00:00Z'), durationMs: 6 * 3600000, value: 78.0, isDay: true }
      ];

      const p2SubsTemp = [
        { startMs: Date.parse('2026-08-20T11:00:00Z'), endMs: Date.parse('2026-08-20T17:00:00Z'), durationMs: 6 * 3600000, value: 21.0, isDay: true },
        { startMs: Date.parse('2026-08-20T21:00:00Z'), endMs: Date.parse('2026-08-20T23:00:00Z'), durationMs: 2 * 3600000, value: 20.0, isDay: false },
        { startMs: Date.parse('2026-08-21T11:00:00Z'), endMs: Date.parse('2026-08-21T17:00:00Z'), durationMs: 6 * 3600000, value: 22.0, isDay: true },
        { startMs: Date.parse('2026-08-21T21:00:00Z'), endMs: Date.parse('2026-08-21T23:00:00Z'), durationMs: 2 * 3600000, value: 19.0, isDay: false }
      ];
      const p2SubsRh = [
        { startMs: Date.parse('2026-08-20T11:00:00Z'), endMs: Date.parse('2026-08-20T17:00:00Z'), durationMs: 6 * 3600000, value: 85.0, isDay: true },
        { startMs: Date.parse('2026-08-21T11:00:00Z'), endMs: Date.parse('2026-08-21T17:00:00Z'), durationMs: 6 * 3600000, value: 82.0, isDay: true }
      ];

      const temp1Metric = { duration: { available: true } };
      Object.defineProperty(temp1Metric, '_subIntervals', { value: p1SubsTemp, enumerable: false });
      const rh1Metric = { duration: { available: true } };
      Object.defineProperty(rh1Metric, '_subIntervals', { value: p1SubsRh, enumerable: false });

      const temp2Metric = { duration: { available: true } };
      Object.defineProperty(temp2Metric, '_subIntervals', { value: p2SubsTemp, enumerable: false });
      const rh2Metric = { duration: { available: true } };
      Object.defineProperty(rh2Metric, '_subIntervals', { value: p2SubsRh, enumerable: false });

      const series1 = {
        series_id: 'p1',
        name: 'Probe 1',
        metrics: {
          temp_c: temp1Metric,
          humidity_pct: rh1Metric
        }
      };
      const series2 = {
        series_id: 'p2',
        name: 'Probe 2',
        metrics: {
          temp_c: temp2Metric,
          humidity_pct: rh2Metric
        }
      };

      const res = computeDailyConsistencyEvidence({
        window,
        timezone: UTC,
        dayIntervals,
        scheduleAvailable: true,
        seriesEvidenceList: [series1, series2]
      });

      expect(res.available).toBe(true);
      expect(res.expected_complete_dates).toBe(2);
      expect(res.cross_probe_spread.available).toBe(true);
      expect(res.cross_probe_spread.covered_complete_dates).toBe(2);
      expect(res.cross_probe_spread.median_max_spread_c).toBe(5.0);

      // Probe 1 checks:
      const p1Hum = res.probes.p1.humidity;
      expect(p1Hum.median_min_rh).toBe(75.0); // median of [72, 78]
      expect(p1Hum.median_duration_lt_80_ms).toBe(6 * 3600000);
      expect(p1Hum.dates_with_any_lt_80).toBe(2);

      const p1Temp = res.probes.p1.temperature;
      expect(p1Temp.lights_on.covered_complete_dates).toBe(2);
      expect(p1Temp.lights_on.median_max_temp_c).toBe(26.5); // median of [26, 27]
      expect(p1Temp.lights_off.covered_complete_dates).toBe(2);
      expect(p1Temp.lights_off.median_min_temp_c).toBe(19.0); // median of [19.5, 18.5]

      // Probe 2 humidity has no <80% RH duration:
      expect(res.probes.p2.humidity.dates_with_any_lt_80).toBe(0);

      // Verify raw support intervals remain non-enumerable and absent from JSON serialization:
      expect(Object.keys(series1.metrics.temp_c)).not.toContain('_subIntervals');
      expect(JSON.stringify(series1.metrics.temp_c)).not.toContain('_subIntervals');
      expect(JSON.stringify(res)).not.toContain('_subIntervals');
    });

    test('covers edge cases in defaults, descriptor names, and scheduledDayMs === 0', () => {
      // Default arguments for computeDailyConsistencyEvidence:
      expect(computeDailyConsistencyEvidence()).toBeUndefined();
      expect(computeDailyConsistencyEvidence({ window: { mode: 'selected_period' }, scheduleAvailable: false })).toEqual({
        available: false,
        reason: 'schedule_unavailable'
      });

      // sweepCrossProbeSpreadForDate with interval cuts outside scheduled day and descriptors without names:
      const pA = { seriesId: 'probeA', descriptor: null, startMs: 100, endMs: 500, temp: 21.0 };
      const pB = { seriesId: 'probeB', descriptor: {}, startMs: 100, endMs: 500, temp: 27.0 };
      const sweepWithNightCuts = sweepCrossProbeSpreadForDate({
        dayIntervalsForDate: [{ startMs: 200, endMs: 400 }], // only 200-400 is day, 0-200 and 400-600 are night
        probeIntervals: [pA, pB],
        dateWindowStartMs: 0,
        dateWindowEndMs: 600,
        scheduledDayMs: 200,
        validTempProbesCount: 2
      });
      expect(sweepWithNightCuts.has_covered_data).toBe(true);
      expect(sweepWithNightCuts.max_spread_c).toBe(6.0);
      expect(sweepWithNightCuts.overlap_duration_ms).toBe(200);

      // computeHumidityDateEvidence and computeTemperatureDateEvidence with scheduledDayMs === 0:
      const hum0 = computeHumidityDateEvidence({
        rhMetric: { duration: { available: true }, _subIntervals: [] },
        dateWindowStartMs: 0,
        dateWindowEndMs: 1000,
        scheduledDayMs: 0
      });
      expect(hum0.coverage_pct).toBeNull();

      const temp0 = computeTemperatureDateEvidence({
        tempMetric: { duration: { available: true }, _subIntervals: [] },
        dateWindowStartMs: 0,
        dateWindowEndMs: 1000,
        scheduledDayMs: 0,
        scheduledNightMs: 1000
      });
      expect(temp0.lights_on.coverage_pct).toBeNull();

      // Summarizers with expectedCompleteDates === 0:
      const humSum0 = summarizeHumidityConsistency({ completeDates: [], expectedCompleteDates: 0, seriesId: 'p1' });
      expect(humSum0.median_coverage_pct).toBeNull();

      const tempSum0 = summarizeTemperatureConsistency({ completeDates: [], expectedCompleteDates: 0, seriesId: 'p1' });
      expect(tempSum0.lights_on.median_coverage_pct).toBeNull();

      const spreadSum0 = summarizeCrossProbeSpread({ completeDates: [], expectedCompleteDates: 0, totalProbesCount: 2, validTempProbesCount: 2 });
      expect(spreadSum0.median_overlap_coverage_pct).toBeNull();

      // Series with missing recorded_label or name in computeDailyConsistencyEvidence:
      const anonymousSeries = {
        series_id: 'probeAnon',
        metrics: {
          temp_c: { duration: { available: true }, _subIntervals: [] },
          humidity_pct: { duration: { available: true }, _subIntervals: [] }
        }
      };
      const recordedLabelOnlySeries = {
        series_id: 'probeRecorded',
        recorded_label: 'Recorded Label',
        metrics: {
          temp_c: { duration: { available: true }, _subIntervals: [] },
          humidity_pct: { duration: { available: true }, _subIntervals: [] }
        }
      };
      const anonRes = computeDailyConsistencyEvidence({
        window: { mode: 'selected_period', start_ms: 0, end_ms: 86400000, timezone: UTC },
        scheduleAvailable: true,
        seriesEvidenceList: [anonymousSeries, recordedLabelOnlySeries]
      });
      expect(anonRes.probes.probeAnon.name).toBe('probeAnon');
      expect(anonRes.probes.probeRecorded.name).toBe('Recorded Label');

      // Metric duration unavailable without explicit reason:
      const humNoReason = computeHumidityDateEvidence({
        rhMetric: { duration: { available: false } },
        dateWindowStartMs: 0,
        dateWindowEndMs: 1000,
        scheduledDayMs: 1000
      });
      expect(humNoReason.reason).toBe('duration_unavailable');

      const tempNoReason = computeTemperatureDateEvidence({
        tempMetric: { duration: { available: false } },
        dateWindowStartMs: 0,
        dateWindowEndMs: 1000,
        scheduledDayMs: 1000,
        scheduledNightMs: 1000
      });
      expect(tempNoReason.reason).toBe('duration_unavailable');

      // Summarizers unavail without explicit reason:
      const humSumNoReason = summarizeHumidityConsistency({
        completeDates: [{ date: '2026-08-20', is_partial: false, probes: { p1: { humidity: { available: false } } } }],
        expectedCompleteDates: 1,
        seriesId: 'p1'
      });
      expect(humSumNoReason.reason).toBe('unavailable');

      const tempSumNoReason = summarizeTemperatureConsistency({
        completeDates: [{ date: '2026-08-20', is_partial: false, probes: { p1: { temperature: { available: false } } } }],
        expectedCompleteDates: 1,
        seriesId: 'p1'
      });
      expect(tempSumNoReason.reason).toBe('unavailable');

      // Metric duration available but _subIntervals undefined:
      const humNoSubs = computeHumidityDateEvidence({
        rhMetric: { duration: { available: true } },
        dateWindowStartMs: 0,
        dateWindowEndMs: 1000,
        scheduledDayMs: 1000
      });
      expect(humNoSubs.has_covered_data).toBe(false);

      const tempNoSubs = computeTemperatureDateEvidence({
        tempMetric: { duration: { available: true } },
        dateWindowStartMs: 0,
        dateWindowEndMs: 1000,
        scheduledDayMs: 1000,
        scheduledNightMs: 1000
      });
      expect(tempNoSubs.lights_on.has_covered_data).toBe(false);

      // Temperature consistency with mixed night scheduled and no night scheduled across dates:
      const mixedNightDates = [
        {
          date: '2026-08-20',
          is_partial: false,
          probes: {
            p1: {
              temperature: {
                available: true,
                lights_on: { available: true, has_covered_data: true, coverage_pct: 100, max_temp_c: 25 },
                lights_off: { available: true, has_covered_data: true, coverage_pct: 100, min_temp_c: 20 }
              }
            }
          }
        },
        {
          date: '2026-08-21',
          is_partial: false,
          probes: {
            p1: {
              temperature: {
                available: true,
                lights_on: { available: true, has_covered_data: true, coverage_pct: 100, max_temp_c: 25 },
                lights_off: { available: false, reason: 'no_lights_off_scheduled', coverage_pct: null, min_temp_c: null }
              }
            }
          }
        }
      ];
      const mixedNightSummary = summarizeTemperatureConsistency({
        completeDates: mixedNightDates,
        expectedCompleteDates: 2,
        seriesId: 'p1'
      });
      expect(mixedNightSummary.lights_off.available).toBe(true);
      expect(mixedNightSummary.lights_off.median_coverage_pct).toBe(100.0);
    });

    test('30-date by 8-probe size regression bounds serialization well below 150KB', () => {
      const { analyzeSensorTelemetryEvidence } = require('../lib/sensor-report-telemetry');
      const start = Date.parse('2026-07-25T00:00:00.000Z');
      const end = Date.parse('2026-08-24T18:00:00.000Z');
      const probeSeries = Array.from({ length: 8 }, (_, i) => ({
        series_id: `probe_${i + 1}`,
        recorded_label: `Probe ${i + 1}`,
        name: `Sensor Probe ${i + 1}`,
        purpose: `Zone ${i + 1} monitoring`
      }));

      const rows = [];
      for (let at = start; at < end; at += 3600000) {
        const hour = new Date(at).getUTCHours();
        const readings = {};
        for (let i = 0; i < 8; i++) {
          readings[`probe_${i + 1}`] = {
            temp_c: 22 + i + (hour / 12),
            humidity_pct: 60 + (i * 2) + (hour % 5)
          };
        }
        rows.push({
          timestamp: new Date(at).toISOString(),
          heater_active: false,
          readings
        });
      }

      const history = {
        contract_version: 'sensor-telemetry-v2',
        probe_series: probeSeries,
        rows
      };

      const evidence = analyzeSensorTelemetryEvidence({
        asOf: '2026-08-24T18:00:00.000Z',
        selectedDays: 30,
        timezone: 'Etc/UTC',
        terrariumHistory: history,
        mainLightsSchedule: [{ start_time: '08:00', end_time: '20:00' }]
      });

      const selectedWin = evidence.windows.find(w => w.window.mode === 'selected_period');
      expect(selectedWin.daily_consistency).toBeDefined();
      expect(selectedWin.daily_consistency.expected_dates).toBe(30);
      expect(selectedWin.daily_consistency.expected_complete_dates).toBe(29);

      // Verify compact summaries do not duplicate dates array:
      for (const p of Object.values(selectedWin.daily_consistency.probes)) {
        expect(p.humidity.dates).toBeUndefined();
        expect(p.temperature.dates).toBeUndefined();
      }
      expect(selectedWin.daily_consistency.cross_probe_spread.dates).toBeUndefined();

      // Top-level dates array exists once:
      expect(selectedWin.daily_consistency.dates).toHaveLength(30);

      // Size bound check:
      const serialized = JSON.stringify(selectedWin.daily_consistency);
      const byteSize = Buffer.byteLength(serialized, 'utf8');
      expect(byteSize).toBeLessThan(150 * 1024);
      // Verify raw support intervals remain absent:
      expect(serialized).not.toContain('_subIntervals');
      expect(JSON.stringify(evidence)).not.toContain('_subIntervals');
    });

    test('composition: split/overlapping and overnight lighting schedules feed daily consistency accurately', () => {
      const { analyzeSensorTelemetryEvidence } = require('../lib/sensor-report-telemetry');
      const start = Date.parse('2026-08-10T00:00:00.000Z');
      const end = Date.parse('2026-08-17T00:00:00.000Z');
      const probeSeries = [
        { series_id: 'p1', recorded_label: 'P1', name: 'Probe 1' },
        { series_id: 'p2', recorded_label: 'P2', name: 'Probe 2' }
      ];
      const rows = [];
      for (let at = start; at < end; at += 3600000) {
        const hour = new Date(at).getUTCHours();
        rows.push({
          timestamp: new Date(at).toISOString(),
          heater_active: false,
          readings: {
            p1: { temp_c: 24 + (hour % 3), humidity_pct: 70 + (hour % 4) },
            p2: { temp_c: 20 + (hour % 3), humidity_pct: 75 + (hour % 4) }
          }
        });
      }
      const history = {
        contract_version: 'sensor-telemetry-v2',
        probe_series: probeSeries,
        rows
      };

      // 1. Split / overlapping schedule: 07:00-13:00 and 11:00-19:00 (merged 07:00-19:00 = 12h)
      const splitRes = analyzeSensorTelemetryEvidence({
        asOf: '2026-08-17T00:00:00.000Z',
        selectedDays: 7,
        timezone: 'Etc/UTC',
        terrariumHistory: history,
        mainLightsSchedule: [
          { start_time: '07:00', end_time: '13:00' },
          { start_time: '11:00', end_time: '19:00' }
        ]
      });
      const splitWin = splitRes.windows.find(w => w.window.mode === 'selected_period');
      expect(splitWin.daily_consistency.available).toBe(true);
      expect(splitWin.daily_consistency.dates[0].scheduled_day_duration_hours).toBe(12);
      expect(splitWin.daily_consistency.dates[0].scheduled_night_duration_hours).toBe(12);
      expect(splitWin.daily_consistency.cross_probe_spread.available).toBe(true);

      // 2. Overnight schedule: 20:00 to 06:00 (10h photoperiod spanning midnight)
      const overnightRes = analyzeSensorTelemetryEvidence({
        asOf: '2026-08-17T00:00:00.000Z',
        selectedDays: 7,
        timezone: 'Etc/UTC',
        terrariumHistory: history,
        mainLightsSchedule: [{ start_time: '20:00', end_time: '06:00' }]
      });
      const overnightWin = overnightRes.windows.find(w => w.window.mode === 'selected_period');
      expect(overnightWin.daily_consistency.available).toBe(true);
      expect(overnightWin.daily_consistency.dates[1].scheduled_day_duration_hours).toBe(10);
      expect(overnightWin.daily_consistency.dates[1].scheduled_night_duration_hours).toBe(14);
    });

    test('preserves raw unrounded values across daily aggregation and medians', () => {
      const window = {
        mode: 'selected_period',
        start_ms: Date.parse('2026-08-20T00:00:00Z'),
        end_ms: Date.parse('2026-08-22T00:00:00Z'),
        timezone: UTC
      };
      const dayIntervals = [
        { start_ms: Date.parse('2026-08-20T08:00:00Z'), end_ms: Date.parse('2026-08-20T20:00:00Z') },
        { start_ms: Date.parse('2026-08-21T08:00:00Z'), end_ms: Date.parse('2026-08-21T20:00:00Z') }
      ];

      // Day 1: Max lights-on temp = 20.00, Min lights-off temp = 18.00
      // Day 2: Max lights-on temp = 20.05, Min lights-off temp = 18.05
      const p1SubsTemp = [
        { startMs: Date.parse('2026-08-20T10:00:00Z'), endMs: Date.parse('2026-08-20T16:00:00Z'), durationMs: 6 * 3600000, value: 20.00, isDay: true },
        { startMs: Date.parse('2026-08-20T21:00:00Z'), endMs: Date.parse('2026-08-20T23:00:00Z'), durationMs: 2 * 3600000, value: 18.00, isDay: false },
        { startMs: Date.parse('2026-08-21T10:00:00Z'), endMs: Date.parse('2026-08-21T16:00:00Z'), durationMs: 6 * 3600000, value: 20.05, isDay: true },
        { startMs: Date.parse('2026-08-21T21:00:00Z'), endMs: Date.parse('2026-08-21T23:00:00Z'), durationMs: 2 * 3600000, value: 18.05, isDay: false }
      ];
      // Cross-probe second probe with temp 25.025 -> spread on day 1 = 5.025, day 2 = 4.975 -> median spread = 5.0
      const p2SubsTemp = [
        { startMs: Date.parse('2026-08-20T10:00:00Z'), endMs: Date.parse('2026-08-20T16:00:00Z'), durationMs: 6 * 3600000, value: 25.025, isDay: true },
        { startMs: Date.parse('2026-08-20T21:00:00Z'), endMs: Date.parse('2026-08-20T23:00:00Z'), durationMs: 2 * 3600000, value: 19.00, isDay: false },
        { startMs: Date.parse('2026-08-21T10:00:00Z'), endMs: Date.parse('2026-08-21T16:00:00Z'), durationMs: 6 * 3600000, value: 25.025, isDay: true },
        { startMs: Date.parse('2026-08-21T21:00:00Z'), endMs: Date.parse('2026-08-21T23:00:00Z'), durationMs: 2 * 3600000, value: 19.00, isDay: false }
      ];

      const p1Metric = { duration: { available: true } };
      Object.defineProperty(p1Metric, '_subIntervals', { value: p1SubsTemp, enumerable: false });
      const p2Metric = { duration: { available: true } };
      Object.defineProperty(p2Metric, '_subIntervals', { value: p2SubsTemp, enumerable: false });

      const res = computeDailyConsistencyEvidence({
        window,
        timezone: UTC,
        dayIntervals,
        scheduleAvailable: true,
        seriesEvidenceList: [
          { series_id: 'p1', metrics: { temp_c: p1Metric } },
          { series_id: 'p2', metrics: { temp_c: p2Metric } }
        ]
      });

      const p1Temp = res.probes.p1.temperature;
      // Raw median of 20.00 and 20.05 is 20.025 (not rounded to 20.0):
      expect(p1Temp.lights_on.median_max_temp_c).toBe(20.025);
      expect(p1Temp.lights_on.min_max_temp_c).toBe(20.00);
      expect(p1Temp.lights_on.max_max_temp_c).toBe(20.05);

      // Raw median of 18.00 and 18.05 is 18.025 (not rounded to 18.0):
      expect(p1Temp.lights_off.median_min_temp_c).toBe(18.025);
      expect(p1Temp.lights_off.min_min_temp_c).toBe(18.00);
      expect(p1Temp.lights_off.max_min_temp_c).toBe(18.05);

      // Raw cross-probe spread on Day 1: 25.025 - 20.00 = 5.025 (unrounded)
      expect(res.dates[0].cross_probe_spread.max_spread_c).toBeCloseTo(5.025, 5);
    });

    test('high-resolution performance regression: 30 dates of 8 probes at 1-minute staggered cadence executes within generous wall-clock bound', () => {
      const scheduledDayMs = 12 * 3600000;
      const startTime = Date.now();
      let lastRes = null;

      for (let dayIndex = 0; dayIndex < 30; dayIndex++) {
        const dayStart = Date.parse('2026-08-01T00:00:00.000Z') + dayIndex * 86400000;
        const dayEnd = dayStart + 86400000;
        const dayIntervals = [
          { startMs: dayStart + 8 * 3600000, endMs: dayStart + 20 * 3600000 }
        ];

        // 8 probes with staggered boundary offsets (0s, 5s, 10s, ..., 35s) at 1-minute cadence
        const probeIntervals = [];
        for (let i = 0; i < 8; i++) {
          const seriesId = `probe_${i + 1}`;
          const offsetMs = i * 5000;
          for (let t = dayStart + offsetMs; t + 60000 <= dayEnd; t += 60000) {
            probeIntervals.push({
              seriesId,
              startMs: t,
              endMs: t + 60000,
              temp: 20 + i
            });
          }
        }

        lastRes = sweepCrossProbeSpreadForDate({
          dayIntervalsForDate: dayIntervals,
          probeIntervals,
          dateWindowStartMs: dayStart,
          dateWindowEndMs: dayEnd,
          scheduledDayMs,
          validTempProbesCount: 8
        });

        expect(lastRes.available).toBe(true);
        expect(lastRes.has_covered_data).toBe(true);
        expect(lastRes.overlap_duration_ms).toBe(scheduledDayMs);
        expect(lastRes.overlap_coverage_pct).toBe(100);
        expect(lastRes.max_spread_c).toBe(7);
      }

      const elapsedMs = Date.now() - startTime;
      // Event-based boundary sweep normally completes much faster, while hosted full-coverage
      // instrumentation can exceed 2s. Keep a 4s ceiling below the old >5s implementation.
      expect(elapsedMs).toBeLessThan(4000);
    });
  });
});
