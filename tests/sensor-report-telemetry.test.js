'use strict';
const {
  TEMP_PHYSICAL_MIN_C,
  TEMP_PHYSICAL_MAX_C,
  HUMIDITY_PHYSICAL_MIN_PCT,
  HUMIDITY_PHYSICAL_MAX_PCT,
  CADENCE_MIN_MS,
  CADENCE_MAX_MS,
  RETROSPECTIVE_SCHEDULE_DISCLOSURE,
  PROBE_SAFETY_DISCLOSURE,
  TEMPERATURE_BAND_KEYS,
  TEMPERATURE_BAND_LABELS,
  isFiniteNum,
  mean,
  quantile,
  median,
  minOf,
  maxOf,
  round,
  parseTimeStringToMinutes,
  formatMinutesToHHMM,
  normalizeMainLightsSchedule,
  mergeIntervals,
  expandMainLightsSchedule,
  findMaxValidTimestamp,
  findMinValidTimestamp,
  resolveReportWindows,
  parseMetricRows,
  extractMetricRows,
  estimateMetricCadence,
  buildMetricIntervals,
  findHourBoundaries,
  splitIntervalsByBoundaries,
  computePointStats,
  getTemperatureBandKey,
  computeTemperatureBands,
  computePhaseTemperatureBands,
  computeLightsOnRh,
  computeHourlyProfile,
  computeDayNightEvidence,
  computeWarmOpportunityEvidence,
  listWindowCivilDates,
  resolveLocalDateBounds,
  evaluateSeriesMetricEvidence,
  evaluateLogicalSeries,
  evaluateWindowEvidence,
  analyzeSensorTelemetryEvidence
} = require('../lib/sensor-report-telemetry');

describe('Sensor Report Telemetry Analyzer (Lane A)', () => {
  const DEFAULT_TZ = 'America/Los_Angeles';
  const EMPTY_WINDOW = { start_ms: 0, end_ms: 1000, duration_ms: 1000, duration_hours: 0, is_rolling: false, eligible_profile: false };
  function logicalArgs(descriptor, extra = {}) {
    return {
      history: { rows: [] },
      descriptor,
      window: EMPTY_WINDOW,
      timezone: 'UTC',
      dayIntervals: [],
      totalDayMs: 0,
      totalNightMs: 1000,
      scheduleAvailable: false,
      ...extra
    };
  }

  describe('Contract Constants & Disclosures', () => {
    test('exposes standard hardware limits, cadence bounds, and disclosures', () => {
      expect([TEMP_PHYSICAL_MIN_C, TEMP_PHYSICAL_MAX_C]).toEqual([-40, 125]);
      expect([HUMIDITY_PHYSICAL_MIN_PCT, HUMIDITY_PHYSICAL_MAX_PCT]).toEqual([0, 100]);
      expect([CADENCE_MIN_MS, CADENCE_MAX_MS]).toEqual([60000, 7200000]);
      expect(RETROSPECTIVE_SCHEDULE_DISCLOSURE).toMatch(/retrospectively/);
      expect(PROBE_SAFETY_DISCLOSURE).toMatch(/do not measure surface/i);
    });
  });

  describe('Schedule Parsing & Expansion', () => {
    test('parses minute-precision and am/pm time strings', () => {
      expect(parseTimeStringToMinutes('08:00')).toBe(480);
      expect(parseTimeStringToMinutes('8:15')).toBe(495);
      expect(parseTimeStringToMinutes('8:30 am')).toBe(510);
      expect(parseTimeStringToMinutes('12:00 am')).toBe(0);
      expect(parseTimeStringToMinutes('12:00 pm')).toBe(720);
      expect(parseTimeStringToMinutes('8:45 pm')).toBe(1245);
      expect(parseTimeStringToMinutes('20:45')).toBe(1245);
      expect(parseTimeStringToMinutes('23:59')).toBe(1439);
      expect(parseTimeStringToMinutes('24:00')).toBeNull();
      expect(parseTimeStringToMinutes('invalid')).toBeNull();
      expect(parseTimeStringToMinutes('')).toBeNull();
      expect(parseTimeStringToMinutes(null)).toBeNull();
    });

    test('formats minutes back to HH:MM', () => {
      expect(formatMinutesToHHMM(480)).toBe('08:00');
      expect(formatMinutesToHHMM(1245)).toBe('20:45');
      expect(formatMinutesToHHMM(0)).toBe('00:00');
    });

    test('normalizes various main-light schedule inputs', () => {
      const s1 = normalizeMainLightsSchedule([{ start_time: '08:00', end_time: '20:00' }]);
      expect(s1.available).toBe(true);
      expect(s1.entries).toEqual([expect.objectContaining({ startMinutes: 480, endMinutes: 1200, timingMode: 'wall_clock_end' })]);

      const s2 = normalizeMainLightsSchedule([{ time: '08:00', action: 'ON' }, { time: '20:00', action: 'OFF' }]);
      expect(s2.available).toBe(true);
      expect(s2.entries).toEqual([expect.objectContaining({ startMinutes: 480, endMinutes: 1200, timingMode: 'wall_clock_end' })]);

      const s3 = normalizeMainLightsSchedule({ schedules: { main_lights: [{ start: '07:30', end: '19:30' }] } });
      expect(s3.available).toBe(true);
      expect(s3.entries).toEqual([expect.objectContaining({ startMinutes: 450, endMinutes: 1170, timingMode: 'wall_clock_end' })]);

      expect(normalizeMainLightsSchedule([]).available).toBe(false);
      expect(normalizeMainLightsSchedule(null).available).toBe(false);
      expect(normalizeMainLightsSchedule([{ start_time: 'invalid' }]).available).toBe(false);
    });

    test('expands minute-precision, multiple, and overlapping intervals in timezone', () => {
      const schedule = [{ start_time: '08:00', end_time: '14:00' }, { start_time: '12:00', end_time: '18:00' }];
      const expanded = expandMainLightsSchedule({
        schedule, timezone: 'UTC', startMs: Date.parse('2026-08-24T00:00:00Z'), endMs: Date.parse('2026-08-25T00:00:00Z')
      });
      expect(expanded.available).toBe(true);
      expect(expanded.intervals).toHaveLength(1);
      expect(expanded.intervals[0]).toEqual({
        start_ms: Date.parse('2026-08-24T08:00:00Z'), end_ms: Date.parse('2026-08-24T18:00:00Z'),
        start_at: '2026-08-24T08:00:00.000Z', end_at: '2026-08-24T18:00:00.000Z'
      });
    });

    test('expands overnight schedules across midnight and clips at window boundaries', () => {
      const expanded = expandMainLightsSchedule({
        schedule: [{ start_time: '20:00', end_time: '06:00' }],
        timezone: 'UTC', startMs: Date.parse('2026-08-24T00:00:00Z'), endMs: Date.parse('2026-08-26T00:00:00Z')
      });
      expect(expanded.available).toBe(true);
      // Day 1 overnight wrap from previous day: 00:00 to 06:00
      // Day 1 night run: 20:00 to Day 2 06:00
      // Day 2 evening run: 20:00 to Day 3 00:00 (clipped at endMs)
      expect(expanded.intervals).toEqual([
        { start_ms: Date.parse('2026-08-24T00:00:00Z'), end_ms: Date.parse('2026-08-24T06:00:00Z'), start_at: '2026-08-24T00:00:00.000Z', end_at: '2026-08-24T06:00:00.000Z' },
        { start_ms: Date.parse('2026-08-24T20:00:00Z'), end_ms: Date.parse('2026-08-25T06:00:00Z'), start_at: '2026-08-24T20:00:00.000Z', end_at: '2026-08-25T06:00:00.000Z' },
        { start_ms: Date.parse('2026-08-25T20:00:00Z'), end_ms: Date.parse('2026-08-26T00:00:00Z'), start_at: '2026-08-25T20:00:00.000Z', end_at: '2026-08-26T00:00:00.000Z' }
      ]);
    });

    test('unions pre-expanded intervals and preserves duration timing across fall-back', () => {
      const unioned = expandMainLightsSchedule({
        schedule: [{ start_ms: 1000, end_ms: 4000 }, { start_ms: 0, end_ms: 2000 }, { start_ms: 4000, end_ms: 5000 }],
        timezone: 'UTC', startMs: 0, endMs: 6000
      });
      expect(unioned.intervals).toHaveLength(1);
      expect(unioned.intervals[0]).toEqual(expect.objectContaining({ start_ms: 0, end_ms: 5000 }));

      const duration = expandMainLightsSchedule({
        schedule: [{ start_time: '01:30', end_time: '03:30', duration_minutes: 120, timing_mode: 'duration' }],
        timezone: DEFAULT_TZ, startMs: Date.parse('2026-11-01T07:00:00Z'), endMs: Date.parse('2026-11-01T13:00:00Z')
      });
      const wall = expandMainLightsSchedule({
        schedule: [{ start_time: '01:30', end_time: '03:30', timing_mode: 'wall_clock_end' }],
        timezone: DEFAULT_TZ, startMs: Date.parse('2026-11-01T07:00:00Z'), endMs: Date.parse('2026-11-01T13:00:00Z')
      });
      expect(duration.intervals[0].end_ms - duration.intervals[0].start_ms).toBe(2 * 3600000);
      expect(wall.intervals[0].end_ms - wall.intervals[0].start_ms).toBe(3 * 3600000);
    });

    test('marks an in-window spring-forward wall time unavailable', () => {
      const expanded = expandMainLightsSchedule({
        schedule: [{ start_time: '02:30', end_time: '04:00', timing_mode: 'wall_clock_end' }],
        timezone: DEFAULT_TZ, startMs: Date.parse('2026-03-08T08:00:00Z'), endMs: Date.parse('2026-03-09T07:00:00Z')
      });
      expect(expanded).toEqual(expect.objectContaining({ available: false, reason: 'wall_time_unresolvable' }));
    });
  });

  describe('Report Window Resolution', () => {
    test('resolves rolling 24h anchored to max valid historical sample, 7-date, and selected period', () => {
      const history = {
        rows: [
          { timestamp: '2026-08-24T10:00:00Z', readings: { probe1: { temp_c: 24.5, humidity_pct: 60 } } },
          { timestamp: '2026-08-24T15:30:00Z', readings: { probe1: { temp_c: 25.0, humidity_pct: 62 } } }
        ]
      };
      const windows = resolveReportWindows({ asOf: '2026-08-24T18:00:00Z', selectedDays: 14, timezone: 'UTC', terrariumHistory: history });
      expect(windows).toHaveLength(3);

      const rolling = windows.find(w => w.id === 'rolling_24h');
      expect(rolling.end_at).toBe('2026-08-24T15:30:00.000Z');
      expect(rolling.start_at).toBe('2026-08-23T15:30:00.000Z');
      expect(rolling.duration_hours).toBe(24);
      expect(rolling.eligible_profile).toBe(false);

      const sevenDate = windows.find(w => w.id === 'recent_7d');
      expect(sevenDate.end_at).toBe('2026-08-24T18:00:00.000Z');
      expect(sevenDate.start_at).toBe('2026-08-18T00:00:00.000Z');
      expect(sevenDate.eligible_profile).toBe(true);

      const selected = windows.find(w => w.id === 'selected_14d');
      expect(selected.start_at).toBe('2026-08-11T00:00:00.000Z');
      expect(selected.end_at).toBe('2026-08-24T18:00:00.000Z');
      expect(selected.eligible_profile).toBe(true);
    });

    test('does not duplicate 7-date window when selectedDays is 7', () => {
      const windows = resolveReportWindows({ asOf: '2026-08-24T18:00:00Z', selectedDays: 7, timezone: 'UTC' });
      expect(windows).toHaveLength(2);
      expect(windows.map(w => w.id)).toEqual(['rolling_24h', 'selected_7d']);
    });

    test('does not fabricate a rolling anchor and uses actual DST elapsed duration', () => {
      const noAnchor = resolveReportWindows({ asOf: '2026-08-24T18:00:00Z', selectedDays: 7, timezone: 'UTC', terrariumHistory: { rows: [] } });
      expect(noAnchor[0]).toEqual(expect.objectContaining({ available: false, reason: 'no_rolling_anchor' }));

      const spring = resolveReportWindows({ asOf: '2026-03-11T07:00:00Z', selectedDays: 7, timezone: DEFAULT_TZ, rollingAnchorMs: 1 });
      expect(spring.find(w => w.id === 'selected_7d').duration_hours).toBe(167);
      const fall = resolveReportWindows({ asOf: '2026-11-02T08:00:00Z', selectedDays: 7, timezone: DEFAULT_TZ, rollingAnchorMs: 1 });
      expect(fall.find(w => w.id === 'selected_7d').duration_hours).toBe(169);
    });

    test('an exact local-midnight selection includes seven dates with elapsed time', () => {
      const selected = resolveReportWindows({
        asOf: '2026-08-25T00:00:00Z', selectedDays: 7, timezone: 'UTC', rollingAnchorMs: 1
      }).find(w => w.id === 'selected_7d');
      expect(selected.start_date).toBe('2026-08-18');
      expect(selected.end_date).toBe('2026-08-24');
      expect(selected.final_date_partial).toBe(false);
      expect(selected.start_at).toBe('2026-08-18T00:00:00.000Z');
      expect(selected.duration_hours).toBe(168);
    });
  });

  describe('Row Hygiene, Deduplication & Independent Metric Filtering', () => {
    test('correctly tallies excluded reasons and preserves independent metric validity', () => {
      const history = {
        rows: [
          { timestamp: '2026-08-24T10:00:00Z', readings: { probe1: { temp_c: 24.0, humidity_pct: 60.0 } } },
          { timestamp: '2026-08-24T10:15:00Z', heater_active: true, readings: { probe1: { temp_c: 24.0, humidity_pct: 60.0 } } },
          { timestamp: 'not-a-date', readings: { probe1: { temp_c: 24.0, humidity_pct: 60.0 } } },
          { timestamp: '2026-08-24T10:30:00Z', readings: { probe1: { temp_c: null, humidity_pct: 65.0 } } },
          { timestamp: '2026-08-24T10:45:00Z', readings: { probe1: { temp_c: 130.0, humidity_pct: 66.0 } } },
          { timestamp: '2026-08-24T11:00:00Z', readings: { probe1: { temp_c: 25.0, humidity_pct: -5.0 } } },
          { timestamp: '2026-08-24T11:15:00Z', readings: { probe1: { temp_c: 25.0, humidity_pct: 70.0 } } },
          { timestamp: '2026-08-24T11:15:00Z', readings: { probe1: { temp_c: 25.0, humidity_pct: 70.0 } } },
          { timestamp: '2026-08-24T11:30:00Z', readings: { probe1: { temp_c: 26.0, humidity_pct: 75.0 } } },
          { timestamp: '2026-08-24T11:30:00Z', readings: { probe1: { temp_c: 27.0, humidity_pct: 75.0 } } }
        ]
      };

      const tempRes = extractMetricRows({
        history,
        seriesId: 'probe1',
        metric: 'temp_c'
      });

      expect(tempRes.hygiene.total_rows).toBe(9);
      expect(tempRes.hygiene.excluded.heater_active).toBe(1);
      expect(tempRes.hygiene.excluded.non_finite).toBe(1);
      expect(tempRes.hygiene.excluded.out_of_range).toBe(1);
      expect(tempRes.hygiene.excluded.duplicate).toBe(1);
      expect(tempRes.hygiene.excluded.conflict).toBe(2);
      expect(tempRes.hygiene.valid_samples).toBe(3); // 10:00 (24), 11:00 (25), 11:15 (25)

      const rhRes = extractMetricRows({
        history,
        seriesId: 'probe1',
        metric: 'humidity_pct'
      });

      expect(rhRes.hygiene.total_rows).toBe(9);
      expect(rhRes.hygiene.excluded.heater_active).toBe(1);
      expect(rhRes.hygiene.excluded.non_finite).toBe(0);
      expect(rhRes.hygiene.excluded.out_of_range).toBe(1); // the -5.0%
      expect(rhRes.hygiene.excluded.duplicate).toBe(2); // 11:15 duplicate + 11:30 duplicate
      expect(rhRes.hygiene.excluded.conflict).toBe(0); // RH was identical at 11:30
      expect(rhRes.hygiene.valid_samples).toBe(5); // 10:00, 10:30, 10:45, 11:15, 11:30
    });

    test('preserves exact physical boundary values (-40, 125 C and 0, 100% RH)', () => {
      const history = {
        rows: [
          { timestamp: '2026-08-24T10:00:00Z', readings: { probe1: { temp_c: -40.0, humidity_pct: 0.0 } } },
          { timestamp: '2026-08-24T10:15:00Z', readings: { probe1: { temp_c: 125.0, humidity_pct: 100.0 } } }
        ]
      };
      expect(extractMetricRows({ history, seriesId: 'probe1', metric: 'temp_c' }).samples).toHaveLength(2);
      expect(extractMetricRows({ history, seriesId: 'probe1', metric: 'humidity_pct' }).samples).toHaveLength(2);
    });
  });

  describe('Cadence Estimation', () => {
    test('requires at least 3 intervals to estimate cadence', () => {
      const samples2 = [0, 900000].map((dt, i) => ({ tsMs: 1000000 + dt, value: 20 + i }));
      const res2 = estimateMetricCadence(samples2);
      expect(res2.available).toBe(false);
      expect(res2.reason).toBe('insufficient_intervals');

      const samples4 = [0, 900000, 1800000, 2700000].map((dt, i) => ({ tsMs: 1000000 + dt, value: 20 + i }));
      const res4 = estimateMetricCadence(samples4);
      expect(res4.available).toBe(true);
      expect(res4.cadence_ms).toBe(900000);
      expect(res4.cadence_minutes).toBe(15);
      expect(res4.cadence_status).toBe('ok');
    });

    test('ignores non-positive intervals (duplicate timestamps) during cadence estimation', () => {
      const samples = [1000000, 1000000, 1900000, 2800000, 3700000].map((tsMs, i) => ({ tsMs, value: 20 + i }));
      const res = estimateMetricCadence(samples);
      expect(res.available).toBe(true);
      expect(res.cadence_ms).toBe(900000);
    });

    test('rejects cadence outside 1 min to 2 hours', () => {
      const samplesFast = [0, 30000, 60000, 900000].map((dt, i) => ({ tsMs: 1000000 + dt, value: 20 + i }));
      const resFast = estimateMetricCadence(samplesFast);
      expect(resFast.available).toBe(false);
      expect(resFast.cadence_status).toBe('out_of_range');

      const samplesSlow = [0, 10800000, 21600000, 32400000].map((dt, i) => ({ tsMs: 1000000 + dt, value: 20 + i }));
      const resSlow = estimateMetricCadence(samplesSlow);
      expect(resSlow.available).toBe(false);
      expect(resSlow.cadence_status).toBe('out_of_range');
    });
  });

  describe('Step-Holding, Duration Algebra & Invariants', () => {
    test('does not bridge intervals > 2x cadence and respects canonical gap barriers', () => {
      const base = Date.parse('2026-08-24T10:00:00Z');
      const cadenceMs = 15 * 60 * 1000; // 15m -> 2x = 30m
      const samples = [
        { tsMs: base, value: 24.0 },
        { tsMs: base + 15 * 60000, value: 24.2 },
        { tsMs: base + 30 * 60000, value: 24.5 },
        { tsMs: base + 45 * 60000, value: 24.8 },
        { tsMs: base + 120 * 60000, value: 25.0 }
      ];

      const barrierTimestamps = new Set([base + 20 * 60000]); // barrier at 10:20 in [10:15, 10:30)

      const windowStartMs = base - 30 * 60000; // 09:30
      const windowEndMs = base + 180 * 60000; // 13:00
      const windowDurationMs = windowEndMs - windowStartMs; // 3.5h = 12600000 ms

      const intervals = buildMetricIntervals({
        samples,
        cadenceMs,
        barrierTimestamps,
        windowStartMs,
        windowEndMs
      });

      // Supported: [10:00, 10:15) = 15m, [10:45, 12:00 is >2x cadence -> unsupported]
      // Wait: [10:30, 10:45) is 15m <= 30m and no barrier -> supported!
      expect(intervals.supportedIntervals).toHaveLength(2);
      expect(intervals.knownDurationMs).toBe(30 * 60 * 1000); // 30 minutes

      // Internal gaps: [10:15, 10:30) (due to barrier) + [10:45, 12:00) (due to >2x cadence)
      expect(intervals.internalGaps).toHaveLength(2);
      expect(intervals.internalGapsTotalMs).toBe((15 + 75) * 60 * 1000); // 90 minutes

      // Leading gap: from 09:30 to first sample at 10:00 = 30m
      expect(intervals.leadingGapMs).toBe(30 * 60 * 1000);

      // Trailing gap: from last sample at 12:00 to 13:00 = 60m
      expect(intervals.trailingGapMs).toBe(60 * 60 * 1000);

      // Verify EXACT ALGEBRAIC INVARIANT:
      // leading + known + internal_gaps + trailing === window_duration
      const sum = intervals.leadingGapMs +
        intervals.knownDurationMs +
        intervals.internalGapsTotalMs +
        intervals.trailingGapMs;

      expect(sum).toBe(windowDurationMs);
    });

    test('gap marker at a sample boundary blocks only the interval starting there', () => {
      const base = Date.parse('2026-08-24T10:00:00Z');
      const samples = [0, 1, 2, 3].map(i => ({ tsMs: base + i * 15 * 60000, value: 24 + i }));
      const intervals = buildMetricIntervals({
        samples,
        cadenceMs: 15 * 60000,
        barrierTimestamps: new Set([samples[1].tsMs]),
        windowStartMs: base,
        windowEndMs: samples[3].tsMs
      });
      expect(intervals.supportedIntervals.map(i => i.startMs)).toEqual([samples[0].tsMs, samples[2].tsMs]);
      expect(intervals.internalGaps[0].startMs).toBe(samples[1].tsMs);
    });
  });

  describe('Temperature Bands Exact Boundaries', () => {
    test('classifies exact boundary temperatures according to frozen contract', () => {
      expect(getTemperatureBandKey(19.99)).toBe('lt_20');
      expect(getTemperatureBandKey(20.0)).toBe('from_20_to_22');
      expect(getTemperatureBandKey(21.99)).toBe('from_20_to_22');
      expect(getTemperatureBandKey(22.0)).toBe('from_22_to_24');
      expect(getTemperatureBandKey(23.99)).toBe('from_22_to_24');
      expect(getTemperatureBandKey(24.0)).toBe('from_24_to_27');
      expect(getTemperatureBandKey(26.99)).toBe('from_24_to_27');
      expect(getTemperatureBandKey(27.0)).toBe('from_27_to_29');
      expect(getTemperatureBandKey(28.5)).toBe('from_27_to_29');
      expect(getTemperatureBandKey(29.0)).toBe('from_27_to_29'); // INCLUSIVE of 29.0!
      expect(getTemperatureBandKey(29.01)).toBe('gt_29');
      expect(getTemperatureBandKey(32.0)).toBe('gt_29');
    });

    test('temperature band durations sum exactly to known covered duration', () => {
      const subIntervals = [
        { durationMs: 100000, value: 19.5 }, { durationMs: 200000, value: 20.5 },
        { durationMs: 300000, value: 23.0 }, { durationMs: 400000, value: 25.0 },
        { durationMs: 500000, value: 29.0 }, { durationMs: 600000, value: 31.0 }
      ];
      const totalMs = 2100000;
      const bandsRes = computeTemperatureBands({ subIntervals, knownDurationMs: totalMs, durationAvailable: true });

      expect(bandsRes.available).toBe(true);
      const bandSumMs = Object.values(bandsRes.bands).reduce((sum, b) => sum + b.duration_ms, 0);
      expect(bandSumMs).toBe(totalMs);

      expect(bandsRes.bands.lt_20.duration_ms).toBe(100000);
      expect(bandsRes.bands.from_27_to_29.duration_ms).toBe(500000);
      expect(bandsRes.bands.gt_29.duration_ms).toBe(600000);
    });
  });

  describe('Lights-On RH Thresholds', () => {
    test('strict <80% and <70% during Day only, with <70% contributing to <80%', () => {
      const subIntervals = [
        { durationMs: 100000, value: 65.0, isDay: true },
        { durationMs: 200000, value: 75.0, isDay: true },
        { durationMs: 300000, value: 85.0, isDay: true },
        { durationMs: 400000, value: 50.0, isDay: false }
      ];
      const rhRes = computeLightsOnRh({ subIntervals, scheduleAvailable: true, durationAvailable: true });

      expect(rhRes.available).toBe(true);
      expect(rhRes.day_covered_hours).toBe(0.17); // 600000 ms / 3600000 ≈ 0.17h
      expect(rhRes.lt_80.duration_ms).toBe(300000); // 100k + 200k
      expect(rhRes.lt_70.duration_ms).toBe(100000); // 100k
      expect(rhRes.lt_80.pct).toBe(50.0); // 300k / 600k = 50%
      expect(rhRes.lt_70.pct).toBe(16.7); // 100k / 600k ≈ 16.7%

      // Invariant: lt_70 duration <= lt_80 duration <= day covered duration
      expect(rhRes.lt_70.duration_ms).toBeLessThanOrEqual(rhRes.lt_80.duration_ms);
      expect(rhRes.lt_80.duration_ms).toBeLessThanOrEqual(600000);
    });

    test('marks lights-on RH unavailable when schedule is unavailable', () => {
      const rhRes = computeLightsOnRh({
        subIntervals: [],
        scheduleAvailable: false,
        scheduleReason: 'missing_schedule',
        durationAvailable: true
      });
      expect(rhRes.available).toBe(false);
      expect(rhRes.reason).toBe('missing_schedule');
    });

    test('uses strict RH boundaries and null percentages with no covered duration', () => {
      const exact = computeLightsOnRh({
        subIntervals: [
          { durationMs: 1000, value: 70, isDay: true },
          { durationMs: 1000, value: 80, isDay: true }
        ],
        scheduleAvailable: true,
        durationAvailable: true
      });
      expect(exact.lt_70.duration_ms).toBe(0);
      expect(exact.lt_80.duration_ms).toBe(1000);

      const empty = computeLightsOnRh({ subIntervals: [], scheduleAvailable: true, durationAvailable: true });
      expect(empty).toEqual(expect.objectContaining({ available: false, reason: 'no_covered_duration' }));
      expect(empty.lt_70.pct).toBeNull();
      const bands = computeTemperatureBands({ subIntervals: [], knownDurationMs: 0, durationAvailable: true });
      expect(bands).toEqual(expect.objectContaining({ available: false, reason: 'no_covered_duration' }));
    });
  });

  describe('Day / Night Photoperiod & Diurnal Delta', () => {
    test('computes day and night coverage and diurnal delta', () => {
      const subIntervals = [
        { durationMs: 3600000, value: 28.0, isDay: true },
        { durationMs: 3600000, value: 20.0, isDay: false }
      ];
      const windowSamples = [
        { tsMs: 1000, value: 28.0 },
        { tsMs: 5000000, value: 20.0 }
      ];
      const dayIntervals = [{ start_ms: 0, end_ms: 3600000 }];

      const dn = computeDayNightEvidence({
        subIntervals,
        windowSamples,
        dayIntervals,
        totalDayMs: 3600000,
        totalNightMs: 3600000,
        scheduleAvailable: true,
        durationAvailable: true
      });

      expect(dn.available).toBe(true);
      expect(dn.day.mean).toBe(28.0);
      expect(dn.night.mean).toBe(20.0);
      expect(dn.diurnal_delta.day_mean_minus_night_mean).toBe(8.0);
      expect(dn.day.coverage_pct).toBe(100.0);
      expect(dn.night.coverage_pct).toBe(100.0);
    });
  });

  describe('24-Bin Local Profile & DST Handling', () => {
    test('merges repeated fall-back hours and does not synthesize spring-forward hours', () => {
      // In America/Los_Angeles:
      // Fall Back 2026: Nov 1, 2026 (1:00 AM repeats)
      // We simulate sub-intervals in hour 1
      const subIntervals = [
        { durationMs: 1800000, value: 22.0, localHour: 1, isDay: false },
        { durationMs: 1800000, value: 22.5, localHour: 1, isDay: false },
        { durationMs: 3600000, value: 25.0, localHour: 12, isDay: true }
      ];
      const windowSamples = [
        { tsMs: Date.parse('2026-11-01T08:30:00Z'), value: 22.0 },
        { tsMs: Date.parse('2026-11-01T09:30:00Z'), value: 22.5 },
        { tsMs: Date.parse('2026-11-01T20:00:00Z'), value: 25.0 }
      ];

      const profile = computeHourlyProfile({
        subIntervals,
        windowSamples,
        timezone: DEFAULT_TZ,
        eligibleProfile: true,
        durationAvailable: true
      });

      expect(profile.available).toBe(true);
      expect(profile.bins).toHaveLength(24);

      // Bin 1 should have merged duration = 1800000 + 1800000 = 3600000 ms (1.0h)
      const bin1 = profile.bins[1];
      expect(bin1.hour).toBe(1);
      expect(bin1.known_duration_ms).toBe(3600000);
      expect(bin1.sample_count).toBe(2);
      expect(bin1.mean).toBe(22.25);

      // Bin 2 (which would have 0 duration if no samples/intervals occurred)
      const bin2 = profile.bins[2];
      expect(bin2.known_duration_ms).toBe(0);
      expect(bin2.sample_count).toBe(0);
      expect(bin2.mean).toBeNull();
    });

    test('profile is marked unavailable for windows under 7 days', () => {
      const profile = computeHourlyProfile({
        subIntervals: [],
        windowSamples: [],
        timezone: 'UTC',
        eligibleProfile: false,
        durationAvailable: true
      });
      expect(profile.available).toBe(false);
      expect(profile.reason).toBe('window_under_7_days');
    });
  });

  describe('Full End-to-End Evidence Analyzer', () => {
    test('analyzes arbitrary probe labels with deterministic ordering and structured output', () => {
      const base = Date.parse('2026-08-24T00:00:00Z');
      const rows = [];

      // 48 samples every 30 minutes for 24h
      for (let i = 0; i < 48; i++) {
        const ts = new Date(base + i * 30 * 60000).toISOString();
        rows.push({
          timestamp: ts,
          readings: {
            'probe-z-ambient': { temp_c: 21.0, humidity_pct: 55.0 },
            'probe-a-basking': { temp_c: 28.5, humidity_pct: 68.0 }
          }
        });
      }

      const report = analyzeSensorTelemetryEvidence({
        terrariumHistory: {
          contract_version: 'sensor-telemetry-v2',
          probe_series: [
            { series_id: 'probe-z-ambient', name: 'probe-z-ambient', recorded_label: 'probe-z-ambient', metadata_status: 'resolved' },
            { series_id: 'probe-a-basking', name: 'probe-a-basking', recorded_label: 'probe-a-basking', metadata_status: 'resolved' }
          ],
          rows
        },
        timezone: 'UTC',
        asOf: '2026-08-24T23:30:00Z',
        selectedDays: 7,
        mainLightsSchedule: [{ start_time: '08:00', end_time: '20:00' }]
      });

      expect(report.contract_version).toBe('sensor-telemetry-evidence-v1');
      expect(report.timezone).toBe('UTC');
      expect(report.safety_disclosure).toMatch(/SHT31 probes measure local air temperature/);
      expect(report.retrospective_disclosure).toMatch(/applied retrospectively/);

      // Probe descriptors must be sorted by name/recorded_label deterministically
      expect(report.descriptors.map(d => d.recorded_label)).toEqual([
        'probe-a-basking',
        'probe-z-ambient'
      ]);

      expect(report.windows).toHaveLength(2); // rolling 24h & selected_7d

      const rollingWin = report.windows[0];
      expect(rollingWin.window.id).toBe('rolling_24h');
      expect(rollingWin.schedule.available).toBe(true);
      expect(rollingWin.series).toHaveLength(2);

      const baskingSeries = rollingWin.series[0];
      expect(baskingSeries.recorded_label).toBe('probe-a-basking');

      const tempEvidence = baskingSeries.metrics.temp_c;
      expect(tempEvidence.cadence.available).toBe(true);
      expect(tempEvidence.cadence.cadence_minutes).toBe(30);
      expect(tempEvidence.duration.available).toBe(true);
      expect(tempEvidence.bands.available).toBe(true);
      expect(tempEvidence.bands.bands.from_27_to_29.pct).toBe(100.0);

      const rhEvidence = baskingSeries.metrics.humidity_pct;
      expect(rhEvidence.lights_on_rh.available).toBe(true);
      expect(rhEvidence.lights_on_rh.lt_80.pct).toBe(100.0);
      expect(rhEvidence.lights_on_rh.lt_70.pct).toBe(100.0);
    });

    test('is pure CommonJS with zero ambient clock / timezone dependency', () => {
      const fixedAsOf = '2026-08-24T12:00:00.000Z';
      const history = {
        contract_version: 'sensor-telemetry-v2',
        probe_series: [{ series_id: 'p1', name: 'p1', recorded_label: 'p1', metadata_status: 'resolved' }],
        rows: [
          { timestamp: '2026-08-24T06:00:00Z', readings: { p1: { temp_c: 24, humidity_pct: 60 } } },
          { timestamp: '2026-08-24T06:15:00Z', readings: { p1: { temp_c: 24, humidity_pct: 60 } } },
          { timestamp: '2026-08-24T06:30:00Z', readings: { p1: { temp_c: 24, humidity_pct: 60 } } },
          { timestamp: '2026-08-24T06:45:00Z', readings: { p1: { temp_c: 24, humidity_pct: 60 } } }
        ]
      };

      const res1 = analyzeSensorTelemetryEvidence({
        terrariumHistory: history,
        timezone: 'UTC',
        asOf: fixedAsOf,
        selectedDays: 7
      });

      const res2 = analyzeSensorTelemetryEvidence({
        terrariumHistory: history,
        timezone: 'UTC',
        asOf: fixedAsOf,
        selectedDays: 7
      });

      expect(JSON.stringify(res1)).toBe(JSON.stringify(res2));
    });

    test('requires explicit asOf and normalized V2 descriptors', () => {
      expect(() => analyzeSensorTelemetryEvidence({ timezone: 'UTC' })).toThrow(expect.objectContaining({ code: 'INVALID_AS_OF' }));
      const missing = analyzeSensorTelemetryEvidence({
        terrariumHistory: { rows: [] }, timezone: 'UTC', asOf: '2026-08-24T12:00:00Z'
      });
      expect(missing.status.series).toBe('missing_probe_series');
      expect(missing.descriptors).toEqual([]);
      const malformed = analyzeSensorTelemetryEvidence({
        terrariumHistory: { contract_version: 'sensor-telemetry-v2', probe_series: [{}], rows: [] },
        timezone: 'UTC', asOf: '2026-08-24T12:00:00Z'
      });
      expect(malformed.status.series).toBe('malformed_probe_series');
    });

    test('scopes cadence, hygiene, and point statistics to each window', () => {
      const rows = [
        { ts: '08:00', val: 99 }, { ts: '10:00', val: 20 }, { ts: '10:15', val: 21 },
        { ts: '10:30', val: 22 }, { ts: '10:45', val: 23 }, { ts: '12:00', val: 88 }
      ].map(r => ({ timestamp: `2026-08-24T${r.ts}:00Z`, readings: { p1: { temp_c: r.val } } }));
      const report = analyzeSensorTelemetryEvidence({
        terrariumHistory: {
          contract_version: 'sensor-telemetry-v2',
          probe_series: [{ series_id: 'p1', name: 'p1', recorded_label: 'p1' }],
          rows
        },
        timezone: 'UTC',
        asOf: '2026-08-24T13:00:00Z',
        window: {
          id: 'bounded', mode: 'selected_period', is_rolling: false,
          start_ms: Date.parse('2026-08-24T10:00:00Z'), end_ms: Date.parse('2026-08-24T11:00:00Z'),
          start_at: '2026-08-24T10:00:00.000Z', end_at: '2026-08-24T11:00:00.000Z',
          duration_ms: 3600000, duration_hours: 1, eligible_profile: false
        }
      });
      const metric = report.windows[0].series[0].metrics.temp_c;
      expect(metric.sample_stats).toEqual(expect.objectContaining({ count: 4, min: 20, max: 23 }));
      expect(metric.cadence).toEqual(expect.objectContaining({ available: true, cadence_minutes: 15 }));
      expect(metric.hygiene.total_rows).toBe(4);
    });
  });
});
