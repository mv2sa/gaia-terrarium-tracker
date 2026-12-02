'use strict';

const {
  isFiniteNum,
  mean,
  quantile,
  median,
  minOf,
  maxOf,
  round,
  computePointStats,
  parseTimeStringToMinutes,
  formatMinutesToHHMM,
  normalizeMainLightsSchedule,
  mergeIntervals,
  expandMainLightsSchedule,
  findHourBoundaries,
  splitIntervalsByBoundaries,
  TEMPERATURE_BAND_KEYS,
  TEMPERATURE_BAND_LABELS,
  getTemperatureBandKey,
  listWindowCivilDates,
  resolveLocalDateBounds,
  computePhaseTemperatureBands,
  computeWarmOpportunityEvidence
} = require('../lib/sensor-report-daily-evidence');

describe('Sensor Report Daily Evidence Helpers', () => {
  const DEFAULT_TZ = 'America/Los_Angeles';

  describe('Math, Array & Time Parsing Utilities', () => {
    test('math helpers guard against empty and non-finite inputs', () => {
      expect(isFiniteNum(5)).toBe(true);
      expect(isFiniteNum(NaN)).toBe(false);
      expect(isFiniteNum('5')).toBe(false);
      expect(mean([])).toBeNull();
      expect(mean([1, 2, 3])).toBe(2);
      expect(quantile([], 0.5)).toBeNull();
      expect(quantile([1, 2, 3, 4], 0.5)).toBe(2.5);
      expect(median([])).toBeNull();
      expect(median([1, 3, 2])).toBe(2);
      expect(minOf([])).toBeNull();
      expect(minOf([5, 2, 9])).toBe(2);
      expect(maxOf([])).toBeNull();
      expect(maxOf([5, 2, 9])).toBe(9);
      expect(round(null)).toBeNull();
      expect(round(NaN)).toBeNull();
      expect(round(12.3456, 2)).toBe(12.35);
    });

    test('computePointStats returns nulls on empty and valid stats on non-empty', () => {
      expect(computePointStats([])).toEqual({ count: 0, mean: null, median: null, min: null, max: null, iqr: null });
      expect(computePointStats([null, undefined])).toEqual({ count: 0, mean: null, median: null, min: null, max: null, iqr: null });
      expect(computePointStats([10, 20, 30])).toEqual({ count: 3, mean: 20, median: 20, min: 10, max: 30, iqr: 10 });
    });

    test('time string parsing and formatting', () => {
      expect(parseTimeStringToMinutes('08:00')).toBe(480);
      expect(parseTimeStringToMinutes('8:30 pm')).toBe(1230);
      expect(parseTimeStringToMinutes('invalid')).toBeNull();
      expect(parseTimeStringToMinutes('')).toBeNull();
      expect(parseTimeStringToMinutes(null)).toBeNull();
      expect(formatMinutesToHHMM(480)).toBe('08:00');
      expect(formatMinutesToHHMM(1230)).toBe('20:30');
    });
  });

  describe('Schedule Normalization & Expansion', () => {
    test('normalizes main lights schedules across array and object formats', () => {
      const arr = normalizeMainLightsSchedule([{ start_time: '08:00', end_time: '20:00' }]);
      expect(arr.available).toBe(true);
      expect(arr.entries[0].startMinutes).toBe(480);

      const obj = normalizeMainLightsSchedule({ main_lights: [{ start_time: '08:00', end_time: '20:00' }] });
      expect(obj.available).toBe(true);

      const invalid = normalizeMainLightsSchedule([{ start_time: 'bad' }]);
      expect(invalid.available).toBe(false);
      expect(invalid.reason).toBe('invalid_schedule');

      expect(normalizeMainLightsSchedule([]).available).toBe(false);
      expect(normalizeMainLightsSchedule(null).available).toBe(false);
    });

    test('mergeIntervals merges overlapping intervals and handles ties', () => {
      const merged = mergeIntervals([
        { startMs: 0, endMs: 1000 },
        { startMs: 500, endMs: 1500 },
        { startMs: 2000, endMs: 3000 }
      ]);
      expect(merged).toEqual([
        { startMs: 0, endMs: 1500 },
        { startMs: 2000, endMs: 3000 }
      ]);
    });

    test('expandMainLightsSchedule expands schedules and handles pre-expanded intervals', () => {
      const pre = expandMainLightsSchedule({
        schedule: [{ start_ms: 0, end_ms: 1000 }, { start_ms: 500, end_ms: 1500 }],
        timezone: 'UTC', startMs: 0, endMs: 2000
      });
      expect(pre.available).toBe(true);
      expect(pre.intervals).toEqual([expect.objectContaining({ start_ms: 0, end_ms: 1500 })]);
      expect(expandMainLightsSchedule({
        schedule: [{ start_ms: 0, end_ms: 1000 }, null], timezone: 'UTC', startMs: 0, endMs: 2000
      })).toEqual({ available: false, reason: 'invalid_schedule', intervals: [] });

      const invalidWin = expandMainLightsSchedule({ schedule: [], timezone: 'UTC', startMs: NaN, endMs: 1000 });
      expect(invalidWin.available).toBe(false);
    });
  });

  describe('Hour & Boundary Splitting', () => {
    test('findHourBoundaries returns intermediate hour marks', () => {
      const boundaries = findHourBoundaries(
        Date.parse('2026-08-24T10:30:00Z'),
        Date.parse('2026-08-24T12:30:00Z'),
        'UTC'
      );
      expect(boundaries).toEqual([Date.parse('2026-08-24T11:00:00Z'), Date.parse('2026-08-24T12:00:00Z')]);
    });

    test('splitIntervalsByBoundaries cuts intervals at day and hour boundaries', () => {
      const start = Date.parse('2026-08-24T10:30:00Z');
      const end = Date.parse('2026-08-24T12:30:00Z');
      const h11 = Date.parse('2026-08-24T11:00:00Z');
      const h12 = Date.parse('2026-08-24T12:00:00Z');
      const sub = splitIntervalsByBoundaries({
        supportedIntervals: [{ startMs: start, endMs: end, value: 24 }],
        dayIntervals: [{ start_ms: h11, end_ms: end }],
        timezone: 'UTC'
      });
      expect(sub).toEqual([
        expect.objectContaining({ startMs: start, endMs: h11, isDay: false, localHour: 10 }),
        expect.objectContaining({ startMs: h11, endMs: h12, isDay: true, localHour: 11 }),
        expect.objectContaining({ startMs: h12, endMs: end, isDay: true, localHour: 12 })
      ]);
    });
  });

  describe('Phase Temperature Bands & Warm Opportunity Evidence', () => {
    test('computes lights-on and lights-off distributions using each phase covered duration', () => {
      const subIntervals = [
        { durationMs: 100000, value: 21.0, isDay: true },
        { durationMs: 300000, value: 25.0, isDay: true },
        { durationMs: 200000, value: 19.0, isDay: false },
        { durationMs: 200000, value: 28.0, isDay: false }
      ];
      const res = computePhaseTemperatureBands({
        subIntervals,
        durationAvailable: true,
        scheduleAvailable: true,
        totalDayMs: 500000,
        totalNightMs: 500000
      });
      expect(res.lights_on.available).toBe(true);
      expect(res.lights_on.covered_duration_ms).toBe(400000);
      expect(res.lights_on.coverage_pct).toBe(80.0);
      expect(res.lights_on.bands.from_20_to_22.pct).toBe(25.0);
      expect(res.lights_on.bands.from_24_to_27.pct).toBe(75.0);
      expect(res.lights_off.available).toBe(true);
      expect(res.lights_off.covered_duration_ms).toBe(400000);
      expect(res.lights_off.coverage_pct).toBe(80.0);
      expect(res.lights_off.bands.lt_20.pct).toBe(50.0);
      expect(res.lights_off.bands.from_27_to_29.pct).toBe(50.0);
    });

    test('marks phase temperature bands unavailable when schedule or duration is unavailable or 0 samples', () => {
      const noSched = computePhaseTemperatureBands({
        subIntervals: [{ durationMs: 100000, value: 25.0, isDay: true }],
        durationAvailable: true,
        scheduleAvailable: false,
        scheduleReason: 'missing_schedule'
      });
      expect(noSched.lights_on.available).toBe(false);
      expect(noSched.lights_on.reason).toBe('missing_schedule');
      expect(noSched.lights_off.available).toBe(false);

      const noDur = computePhaseTemperatureBands({
        subIntervals: [], scheduleAvailable: true, durationAvailable: false, durationReason: 'insufficient_intervals'
      });
      expect(noDur.lights_on.available).toBe(false);

      const noSamples = computePhaseTemperatureBands({
        subIntervals: [{ durationMs: 100000, value: 25.0, isDay: true }],
        durationAvailable: true,
        scheduleAvailable: true,
        totalDayMs: 100000,
        totalNightMs: 100000
      });
      expect(noSamples.lights_on.available).toBe(true);
      expect(noSamples.lights_off.available).toBe(false);
      expect(noSamples.lights_off.reason).toBe('no_covered_duration');
    });

    test('warm opportunity handles non-selected windows, unavailable states, and no light periods', () => {
      expect(computeWarmOpportunityEvidence({ window: { mode: 'rolling_24h' } })).toBeUndefined();
      const win = { mode: 'selected_period', start_ms: 0, end_ms: 1000, timezone: 'UTC' };
      expect(computeWarmOpportunityEvidence({ window: win, scheduleAvailable: false, scheduleReason: 'invalid_schedule' }))
        .toEqual({ available: false, reason: 'invalid_schedule' });
      expect(computeWarmOpportunityEvidence({ window: win, scheduleAvailable: true, durationAvailable: false }))
        .toEqual({ available: false, reason: 'duration_unavailable' });
      expect(computeWarmOpportunityEvidence({ window: win, scheduleAvailable: true, durationAvailable: true, dayIntervals: [] }))
        .toEqual({ available: false, reason: 'no_light_dates' });
    });

    test('computes warm opportunity metrics, partial final date, and >29C occurrences', () => {
      const tz = 'UTC';
      const startMs = Date.parse('2026-08-18T00:00:00.000Z');
      const endMs = Date.parse('2026-08-24T18:00:00.000Z');
      const window = { mode: 'selected_period', start_ms: startMs, end_ms: endMs, timezone: tz };
      const dayIntervals = ['2026-08-18', '2026-08-19', '2026-08-20', '2026-08-21', '2026-08-22', '2026-08-23', '2026-08-24'].map(d => ({
        start_ms: Date.parse(`${d}T08:00:00.000Z`), end_ms: Date.parse(`${d}T20:00:00.000Z`)
      }));

      const subIntervals = [
        ...['2026-08-18', '2026-08-19', '2026-08-20'].map(d => ({
          startMs: Date.parse(`${d}T08:00:00.000Z`), endMs: Date.parse(`${d}T20:00:00.000Z`), durationMs: 12 * 3600000, value: 25.0, isDay: true
        })),
        { startMs: Date.parse('2026-08-21T08:00:00.000Z'), endMs: Date.parse('2026-08-21T20:00:00.000Z'), durationMs: 12 * 3600000, value: 22.0, isDay: true },
        { startMs: Date.parse('2026-08-22T08:00:00.000Z'), endMs: Date.parse('2026-08-22T20:00:00.000Z'), durationMs: 12 * 3600000, value: 30.0, isDay: true },
        { startMs: Date.parse('2026-08-24T08:00:00.000Z'), endMs: Date.parse('2026-08-24T18:00:00.000Z'), durationMs: 10 * 3600000, value: 26.0, isDay: true }
      ];

      const res = computeWarmOpportunityEvidence({
        subIntervals, window, dayIntervals, scheduleAvailable: true, durationAvailable: true, timezone: tz
      });

      expect(res.available).toBe(true);
      expect(res.expected_periods).toBe(7);
      expect(res.covered_periods).toBe(6);
      expect(res.periods_with_ge_24).toBe(5);
      expect(res.periods_with_gt_29).toBe(1);
      expect(res.min_hours_ge_24).toBe(0);
      expect(res.max_hours_ge_24).toBe(12);
      expect(res.median_hours_ge_24).toBe(12);
      expect(res.median_coverage_pct).toBe(100.0);

      const day24 = res.periods.find(p => p.date === '2026-08-24');
      expect(day24.scheduled_duration_hours).toBe(10);
      expect(day24.covered_duration_hours).toBe(10);
      expect(day24.hours_ge_24).toBe(10);
    });

    test('handles 23h and 25h DST dates honestly', () => {
      const tz = 'America/New_York';
      expect(resolveLocalDateBounds('2026-03-08', tz).durationMs).toBe(23 * 3600000);
      expect(resolveLocalDateBounds('2026-11-01', tz).durationMs).toBe(25 * 3600000);
      expect(listWindowCivilDates(1000, 500, tz)).toEqual([]);
      expect(listWindowCivilDates(NaN, 500, tz)).toEqual([]);
    });

    test('handles split and overlapping schedule intervals on a single date as one daily record', () => {
      const tz = 'UTC';
      const window = {
        mode: 'selected_period',
        start_ms: Date.parse('2026-08-18T00:00:00.000Z'),
        end_ms: Date.parse('2026-08-20T00:00:00.000Z'),
        timezone: tz
      };
      // Day 1 (Aug 18): split intervals 08:00-12:00 and 14:00-18:00 (4h + 4h = 8h expected)
      // Day 2 (Aug 19): overlapping intervals 08:00-14:00 and 12:00-18:00 (merged to 08:00-18:00 = 10h expected)
      const dayIntervals = [
        { start_ms: Date.parse('2026-08-18T08:00:00.000Z'), end_ms: Date.parse('2026-08-18T12:00:00.000Z') },
        { start_ms: Date.parse('2026-08-18T14:00:00.000Z'), end_ms: Date.parse('2026-08-18T18:00:00.000Z') },
        { start_ms: Date.parse('2026-08-19T08:00:00.000Z'), end_ms: Date.parse('2026-08-19T14:00:00.000Z') },
        { start_ms: Date.parse('2026-08-19T12:00:00.000Z'), end_ms: Date.parse('2026-08-19T18:00:00.000Z') }
      ];
      const subIntervals = [
        // Aug 18 split 1: 08:00-12:00 at 25C (4h >=24C)
        { startMs: Date.parse('2026-08-18T08:00:00.000Z'), endMs: Date.parse('2026-08-18T12:00:00.000Z'), durationMs: 4 * 3600000, value: 25.0, isDay: true },
        // Aug 18 split 2: 14:00-18:00 at 30C (4h >=24C, 4h >29C)
        { startMs: Date.parse('2026-08-18T14:00:00.000Z'), endMs: Date.parse('2026-08-18T18:00:00.000Z'), durationMs: 4 * 3600000, value: 30.0, isDay: true },
        // Aug 19 overlapping: 08:00-18:00 at 22C (0h >=24C)
        { startMs: Date.parse('2026-08-19T08:00:00.000Z'), endMs: Date.parse('2026-08-19T18:00:00.000Z'), durationMs: 10 * 3600000, value: 22.0, isDay: true }
      ];

      const res = computeWarmOpportunityEvidence({
        subIntervals, window, dayIntervals, scheduleAvailable: true, durationAvailable: true, timezone: tz
      });

      expect(res.available).toBe(true);
      expect(res.expected_dates).toBe(2);
      expect(res.covered_dates).toBe(2);
      expect(res.dates).toHaveLength(2); // Exactly 2 records (one per date!)

      const day18 = res.dates.find(d => d.date === '2026-08-18');
      expect(day18.scheduled_duration_hours).toBe(8); // 4 + 4
      expect(day18.covered_duration_hours).toBe(8);
      expect(day18.hours_ge_24).toBe(8); // 4 + 4
      expect(day18.hours_gt_29).toBe(4);
      expect(day18.has_gt_29).toBe(true);

      const day19 = res.dates.find(d => d.date === '2026-08-19');
      expect(day19.scheduled_duration_hours).toBe(10); // Merged 08:00-18:00
      expect(day19.covered_duration_hours).toBe(10);
      expect(day19.hours_ge_24).toBe(0);

      expect(res.dates_with_ge_24).toBe(1);
      expect(res.dates_with_gt_29).toBe(1);
    });

    test('computes median_coverage_pct strictly across covered dates, ignoring uncommissioned dates', () => {
      const tz = 'UTC';
      const window = {
        mode: 'selected_period',
        start_ms: Date.parse('2026-08-18T00:00:00.000Z'),
        end_ms: Date.parse('2026-08-20T00:00:00.000Z'),
        timezone: tz
      };
      const dayIntervals = [
        { start_ms: Date.parse('2026-08-18T08:00:00.000Z'), end_ms: Date.parse('2026-08-18T18:00:00.000Z') },
        { start_ms: Date.parse('2026-08-19T08:00:00.000Z'), end_ms: Date.parse('2026-08-19T18:00:00.000Z') }
      ];
      // Only Aug 18 has data (100% coverage); Aug 19 has 0 data (uncommissioned)
      const subIntervals = [
        { startMs: Date.parse('2026-08-18T08:00:00.000Z'), endMs: Date.parse('2026-08-18T18:00:00.000Z'), durationMs: 10 * 3600000, value: 25.0, isDay: true }
      ];

      const res = computeWarmOpportunityEvidence({
        subIntervals, window, dayIntervals, scheduleAvailable: true, durationAvailable: true, timezone: tz
      });

      expect(res.available).toBe(true);
      expect(res.expected_dates).toBe(2);
      expect(res.covered_dates).toBe(1);
      expect(res.median_coverage_pct).toBe(100.0); // 100%, not dragged to 50% by uncommissioned day
    });

    test('covers default parameters and fallback branches for phase bands and warm opportunity', () => {
      expect(computePhaseTemperatureBands()).toEqual(expect.objectContaining({
        lights_on: { available: false, reason: 'schedule_unavailable' }
      }));
      expect(computePhaseTemperatureBands({ scheduleAvailable: true, durationAvailable: false })).toEqual(expect.objectContaining({
        lights_on: { available: false, reason: 'duration_unavailable' }
      }));
      const zeroPhase = computePhaseTemperatureBands({
        subIntervals: [{ durationMs: 1000, value: 25, isDay: true }],
        scheduleAvailable: true, durationAvailable: true, totalDayMs: 0, totalNightMs: 0
      });
      expect(zeroPhase.lights_on.coverage_pct).toBeNull();
      expect(zeroPhase.lights_off.coverage_pct).toBeNull();

      expect(computeWarmOpportunityEvidence()).toBeUndefined();
      expect(computeWarmOpportunityEvidence({
        window: { mode: 'selected_period', start_ms: 0, end_ms: 1000, timezone: 'UTC' },
        scheduleAvailable: false
      })).toEqual({ available: false, reason: 'schedule_unavailable' });

      // subInterval outside period
      const win = { mode: 'selected_period', start_ms: 0, end_ms: 86400000, timezone: 'UTC' };
      const dayIntervals = [{ start_ms: 3600000, end_ms: 7200000 }];
      const subIntervals = [
        { startMs: 0, endMs: 1000, durationMs: 1000, value: 25.0, isDay: false },
        { startMs: 3600000, endMs: 5400000, durationMs: 1800000, value: 25.0, isDay: true }
      ];
      const res = computeWarmOpportunityEvidence({
        subIntervals, window: win, dayIntervals, scheduleAvailable: true, durationAvailable: true, timezone: 'UTC'
      });
      expect(res.available).toBe(true);
    });
  });
});
