'use strict';
const {
  TEMPERATURE_BAND_KEYS,
  TEMPERATURE_BAND_LABELS,
  isFiniteNum,
  mean,
  quantile,
  median,
  minOf,
  maxOf,
  round,
  computePointStats,
  parseTimeStringToMinutes,
  normalizeMainLightsSchedule,
  mergeIntervals,
  expandMainLightsSchedule,
  findMaxValidTimestamp,
  findMinValidTimestamp,
  resolveReportWindows,
  parseMetricRows,
  extractMetricRows,
  buildMetricIntervals,
  findHourBoundaries,
  splitIntervalsByBoundaries,
  computeTemperatureBands,
  computePhaseTemperatureBands,
  computeLightsOnRh,
  computeHourlyProfile,
  computeDayNightEvidence,
  evaluateSeriesMetricEvidence,
  evaluateLogicalSeries,
  evaluateWindowEvidence,
  analyzeSensorTelemetryEvidence
} = require('../lib/sensor-report-telemetry');

describe('Sensor Report Telemetry Analyzer Edge Cases (Lane A)', () => {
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
  describe('Utility & Time Parsing Edge Cases', () => {
    test('mean/quantile/median/min/max return null on empty or non-finite inputs; round guards non-finite', () => {
      expect(mean([])).toBeNull();
      expect(mean([null, undefined, NaN, 'x'])).toBeNull();
      expect(quantile([], 0.5)).toBeNull();
      expect(quantile([null, NaN], 0.5)).toBeNull();
      expect(median([])).toBeNull();
      expect(minOf([])).toBeNull();
      expect(maxOf([])).toBeNull();
      expect(minOf([NaN])).toBeNull();
      expect(maxOf([undefined])).toBeNull();
      expect(isFiniteNum(NaN)).toBe(false);
      expect(isFiniteNum(5)).toBe(true);
      expect(round(null)).toBeNull();
      expect(round(undefined)).toBeNull();
      expect(round(NaN)).toBeNull();
      expect(round(Infinity)).toBeNull();
      expect(round(2.345)).toBe(2.35);
      expect(round(2.345, 3)).toBe(2.345);
    });

    test('handles missing minutes, out-of-range minutes, and invalid am/pm hours', () => {
      expect(parseTimeStringToMinutes('8')).toBe(480); // no minutes -> 0
      expect(parseTimeStringToMinutes('8 am')).toBe(480);
      expect(parseTimeStringToMinutes('8:60')).toBeNull();
      expect(parseTimeStringToMinutes('8:-1')).toBeNull();
      expect(parseTimeStringToMinutes('0:00 am')).toBeNull();
      expect(parseTimeStringToMinutes('13:00 pm')).toBeNull();
      expect(parseTimeStringToMinutes('25:00')).toBeNull();
      expect(parseTimeStringToMinutes('  ')).toBeNull();
      expect(parseTimeStringToMinutes(123)).toBeNull();
    });
  });

  describe('Main Lights Schedule Normalization Edge Cases', () => {
    test('accepts a { main_lights } object, rejects non-object entries, and honors duration-only entries', () => {
      const viaMainLights = normalizeMainLightsSchedule({ main_lights: [{ start: '07:30', end: '19:30' }] });
      expect(viaMainLights.available).toBe(true);
      expect(viaMainLights.entries[0].startMinutes).toBe(450);

      const withJunk = normalizeMainLightsSchedule([null, 42, { start_time: '08:00', end_time: '20:00' }]);
      expect(withJunk).toEqual({ available: false, reason: 'invalid_schedule', entries: [] });

      const durationOnly = normalizeMainLightsSchedule([{ start_time: '09:00', duration_minutes: 90 }]);
      expect(durationOnly.entries[0]).toEqual(expect.objectContaining({ startMinutes: 540, endMinutes: 630, durationMinutes: 90, timingMode: 'duration' }));

      expect(normalizeMainLightsSchedule({ unrelated: true }).available).toBe(false);
    });

    test('unpaired ON is discarded and OFF with unparseable time is ignored', () => {
      expect(normalizeMainLightsSchedule([{ time: '08:00', action: 'ON' }]).available).toBe(false);
      expect(normalizeMainLightsSchedule([{ time: 'invalid', action: 'ON' }]).available).toBe(false);
      expect(normalizeMainLightsSchedule([{ time: 'invalid', action: 'OFF' }, { time: '08:00', action: 'ON' }]).available).toBe(false);
      expect(normalizeMainLightsSchedule([
        { time: '08:00', action: 'ON' },
        { time: '09:00', action: 'ON' },
        { time: '20:00', action: 'OFF' }
      ])).toEqual({ available: false, reason: 'invalid_schedule', entries: [] });
    });

    test('mergeIntervals orders ties by endMs when startMs are equal', () => {
      const merged = mergeIntervals([
        { startMs: 1000, endMs: 3000 },
        { startMs: 1000, endMs: 2000 }
      ]);
      expect(merged).toEqual([{ startMs: 1000, endMs: 3000 }]);
    });
  });

  describe('Schedule Expansion Edge Cases', () => {
    test('rejects non-finite or inverted windows', () => {
      const res = expandMainLightsSchedule({
        schedule: [{ start_time: '08:00', end_time: '20:00' }],
        timezone: 'UTC',
        startMs: NaN,
        endMs: Date.parse('2026-08-25T00:00:00Z')
      });
      expect(res).toEqual(expect.objectContaining({ available: false, reason: 'invalid_window' }));
    });

    test('unions pre-expanded intervals using camelCase startMs/endMs and clips out-of-window intervals', () => {
      const res = expandMainLightsSchedule({
        schedule: [
          { startMs: 0, endMs: 1000 },
          { startMs: 500, endMs: 1500 },
          { startMs: 9000, endMs: 9500 } // fully out of window
        ],
        timezone: 'UTC',
        startMs: 0,
        endMs: 2000
      });
      expect(res.available).toBe(true);
      expect(res.intervals).toEqual([expect.objectContaining({ start_ms: 0, end_ms: 1500 })]);
    });

    test('marks spring-forward wall times unavailable (duration and wall-clock-end modes)', () => {
      const w = { timezone: DEFAULT_TZ, startMs: Date.parse('2026-03-08T08:00:00Z'), endMs: Date.parse('2026-03-09T07:00:00Z') };
      const duration = expandMainLightsSchedule({
        schedule: [{ start_time: '02:30', end_time: '04:00', duration_minutes: 90, timing_mode: 'duration' }], ...w
      });
      expect(duration).toEqual(expect.objectContaining({ available: false, reason: 'wall_time_unresolvable' }));
      const overnight = expandMainLightsSchedule({
        schedule: [{ start_time: '01:00', end_time: '02:30', timing_mode: 'wall_clock_end' }], ...w
      });
      expect(overnight).toEqual(expect.objectContaining({ available: false, reason: 'wall_time_unresolvable' }));
    });
  });

  describe('Maximum Timestamp & Window Resolution Edge Cases', () => {
    test('tolerates array input, fallback timestamp/probe fields, and invalid humidity', () => {
      const max = findMaxValidTimestamp([
        { timestamp: 'bad-date', probes: { p1: { temp_c: 24 } } },
        { ts: '2026-08-24T10:00:00Z', probes: { p1: { temp_c: NaN, humidity_pct: -1 } } },
        { ts: '2026-08-24T11:00:00Z', probes: { p1: { humidity_pct: 60 } } },
        { observed_at_utc: 1754496000000, readings: { p1: { temp_c: 24 } } },
        { observed_at_utc: 1754499000000, probes: { p1: null } },
        { observed_at_utc: 1754502000000, probes: { not_object: 1 } },
        { observed_at_utc: 1754498000000 }, null
      ]);
      expect(max).toBe(Date.parse('2026-08-24T11:00:00Z'));
    });

    test('findMinValidTimestamp tolerates array input, fallback fields, and valid humidity only', () => {
      const min = findMinValidTimestamp([
        { timestamp: 'bad-date', probes: { p1: { temp_c: 24 } } },
        { ts: '2026-08-24T10:00:00Z', probes: { p1: { temp_c: NaN, humidity_pct: -1 } } },
        { ts: '2026-08-24T09:00:00Z', probes: { p1: { humidity_pct: 60 } } },
        { ts: '2026-08-24T11:00:00Z', probes: { p1: { temp_c: 24 } } },
        { heater_active: true, ts: '2026-08-24T08:00:00Z', probes: { p1: { temp_c: 24 } } },
        { observed_at_utc: 1754498000000, readings: { p1: { temp_c: 24 } } },
        { ts: 1754497000000, probes: { p1: null, p2: 'bad', p3: { temp_c: 24 } } },
        { observed_at_utc: 1754496000000 },
        null
      ]);
      expect(min).toBe(1754497000000);
      expect(findMinValidTimestamp([])).toBeNull();
    });

    test('throws on invalid asOf and defaults selectedDays when falsy', () => {
      expect(() => resolveReportWindows({ asOf: 'not-a-date' })).toThrow(expect.objectContaining({ code: 'INVALID_AS_OF' }));
      const windows = resolveReportWindows({ asOf: '2026-08-24T18:00:00Z', selectedDays: 0, timezone: 'UTC' });
      expect(windows.some(w => w.id === 'selected_7d')).toBe(true);
    });
  });

  describe('Metric Row Parsing Edge Cases', () => {
    test('skips non-object and bad-timestamp rows and honors instrumentation gaps', () => {
      const parsed = parseMetricRows({
        history: {
          rows: [
            null, 42,
            { timestamp: 'bad-date', readings: { p1: { temp_c: 22 } } },
            { timestamp: 'bad-date', readings: { p1: { humidity_pct: 55 } } },
            { timestamp: 'bad-date', readings: { p1: {} } },
            { timestamp: '2026-08-24T10:00:00Z', instrumentation_gap: true, readings: { p1: { temp_c: 22 } } },
            { timestamp: '2026-08-24T10:15:00Z', instrumentation_gap: true, readings: {} },
            { ts: Date.parse('2026-08-24T10:45:00Z'), readings: { p1: { temp_c: 23 } } },
            { observed_at_utc: '2026-08-24T11:00:00Z', probes: { p1: { temp_c: 24 } } },
            { timestamp: '2026-08-24T12:00:00Z' }
          ]
        },
        seriesId: 'p1', metric: 'temp_c'
      });
      expect(parsed.barrierTimestamps.size).toBe(2);
      expect(parsed.records.map(r => r.value)).toEqual([22, 23, 24]);

      expect(parseMetricRows({
        history: [{ timestamp: '2026-08-24T10:00:00Z', readings: { p1: { temp_c: 22 } } }],
        seriesId: 'p1', metric: 'temp_c'
      }).records).toHaveLength(1);

      const noRows = parseMetricRows({ history: {}, seriesId: 'p1', metric: 'temp_c' });
      expect(noRows.records).toHaveLength(0);
      expect(noRows.excludedEvents).toEqual([]);
    });

    test('falls back to the recorded_label when the series_id is absent', () => {
      const parsed = parseMetricRows({
        history: { rows: [{ timestamp: '2026-08-24T10:00:00Z', readings: { alias: { temp_c: 21 } } }] },
        seriesId: 'missing', recordedLabel: 'alias', metric: 'temp_c'
      });
      expect(parsed.records).toHaveLength(1);
      expect(parsed.records[0].value).toBe(21);
    });

    test('predecessor and successor resolve to null when every same-ts reading conflicts', () => {
      const base = Date.parse('2026-08-24T10:00:00Z');
      const row = (offset, value) => ({ timestamp: new Date(base + offset).toISOString(), readings: { p1: { temp_c: value } } });
      const history = { rows: [row(-900000, 20), row(-900000, 21), row(0, 22), row(900000, 23), row(900000, 24)] };
      const res = extractMetricRows({
        history, seriesId: 'p1', metric: 'temp_c',
        window: { start_ms: base, end_ms: base + 900000, is_rolling: false, duration_ms: 900000, duration_hours: 0.25, eligible_profile: false }
      });
      expect(res.predecessor).toBeNull();
      expect(res.successor).toBeNull();
    });
  });

  describe('Interval Building & Hour Boundary Splitting Edge Cases', () => {
    test('buildMetricIntervals returns zero known duration when every pair hits a barrier', () => {
      const base = Date.parse('2026-08-24T10:00:00Z');
      const samples = [0, 1, 2, 3].map(i => ({ tsMs: base + i * 900000, value: 24 }));
      const barrierTimestamps = new Set([base + 450000, base + 1350000, base + 2250000]);
      const intervals = buildMetricIntervals({
        samples, cadenceMs: 900000, barrierTimestamps,
        windowStartMs: base, windowEndMs: base + 3600000
      });
      expect(intervals.supportedIntervals).toHaveLength(0);
      expect(intervals.knownDurationMs).toBe(0);
      expect(intervals.internalGaps).toHaveLength(3);
    });

    test('buildMetricIntervals handles no in-window pairs and missing samples', () => {
      const empty = buildMetricIntervals({ samples: [], cadenceMs: 900000, windowStartMs: 0, windowEndMs: 3600000 });
      expect(empty.leadingGapMs).toBe(3600000);
      expect(empty.trailingGapMs).toBe(0);
      expect(empty.knownDurationMs).toBe(0);

      const noSamples = buildMetricIntervals({ cadenceMs: 900000, windowStartMs: 0, windowEndMs: 3600000 });
      expect(noSamples.knownDurationMs).toBe(0);
    });

    test('buildMetricIntervals clips intervals that overlap window boundaries and handles clipStart >= clipEnd', () => {
      const base = Date.parse('2026-08-24T10:00:00Z');
      const res = buildMetricIntervals({
        samples: [{ tsMs: base - 1000, value: 24 }, { tsMs: base + 1000, value: 25 }, { tsMs: base + 1000, value: 25 }],
        cadenceMs: 900000, windowStartMs: base, windowEndMs: base + 2000
      });
      expect(res.supportedIntervals.length).toBeGreaterThanOrEqual(1);
    });

    test('findHourBoundaries returns intermediate hour marks and stops at the window end', () => {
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
        dayIntervals: [{ start_ms: h11, end_ms: end }], timezone: 'UTC'
      });
      expect(sub).toEqual([
        expect.objectContaining({ startMs: start, endMs: h11, isDay: false, localHour: 10 }),
        expect.objectContaining({ startMs: h11, endMs: h12, isDay: true, localHour: 11 }),
        expect.objectContaining({ startMs: h12, endMs: end, isDay: true, localHour: 12 })
      ]);
    });

    test('splitIntervalsByBoundaries cuts at a day END boundary and defaults dayIntervals', () => {
      const start = Date.parse('2026-08-24T10:30:00Z');
      const end = Date.parse('2026-08-24T12:30:00Z');
      const h11 = Date.parse('2026-08-24T11:00:00Z');
      const h1130 = Date.parse('2026-08-24T11:30:00Z');
      const h12 = Date.parse('2026-08-24T12:00:00Z');
      const sub = splitIntervalsByBoundaries({
        supportedIntervals: [{ startMs: start, endMs: end, value: 24 }],
        dayIntervals: [{ start_ms: start - 3600000, end_ms: h1130 }], timezone: 'UTC'
      });
      expect(sub).toEqual([
        expect.objectContaining({ startMs: start, endMs: h11, isDay: true, localHour: 10 }),
        expect.objectContaining({ startMs: h11, endMs: h1130, isDay: true, localHour: 11 }),
        expect.objectContaining({ startMs: h1130, endMs: h12, isDay: false, localHour: 11 }),
        expect.objectContaining({ startMs: h12, endMs: end, isDay: false, localHour: 12 })
      ]);

      const noDay = splitIntervalsByBoundaries({
        supportedIntervals: [{ startMs: start, endMs: Date.parse('2026-08-24T10:45:00Z'), value: 24 }], timezone: 'UTC'
      });
      expect(noDay).toHaveLength(1);
      expect(noDay[0].isDay).toBe(false);
    });
  });

  describe('Point Statistics & Unavailable-Duration Guards', () => {
    test('computePointStats returns nulls for an empty series and iqr for a single sample', () => {
      expect(computePointStats([])).toEqual({ count: 0, mean: null, median: null, min: null, max: null, iqr: null });
      expect(computePointStats([5]).iqr).toBeNull();
      expect(computePointStats([5]).mean).toBe(5);
    });

    test('day/night, bands, lights-on RH, and hourly profile all honor unavailable durations', () => {
      expect(computeDayNightEvidence({
        subIntervals: [], windowSamples: [], dayIntervals: [], totalDayMs: 0, totalNightMs: 0,
        scheduleAvailable: true, durationAvailable: false
      })).toEqual(expect.objectContaining({ available: false, reason: 'duration_unavailable' }));

      expect(computeTemperatureBands({
        subIntervals: [], knownDurationMs: 0, durationAvailable: false, durationReason: 'insufficient_intervals'
      })).toEqual(expect.objectContaining({ available: false, reason: 'insufficient_intervals' }));
      expect(computeTemperatureBands({ subIntervals: [], knownDurationMs: 0, durationAvailable: false }))
        .toEqual(expect.objectContaining({ available: false, reason: 'duration_unavailable' }));

      expect(computeLightsOnRh({ subIntervals: [], scheduleAvailable: true, durationAvailable: false }))
        .toEqual(expect.objectContaining({ available: false, reason: 'duration_unavailable' }));

      expect(computeHourlyProfile({
        subIntervals: [], windowSamples: [], timezone: 'UTC', eligibleProfile: true, durationAvailable: false, durationReason: 'cadence_out_of_range'
      })).toEqual(expect.objectContaining({ available: false, reason: 'cadence_out_of_range', bins: [] }));
      expect(computeHourlyProfile({
        subIntervals: [], windowSamples: [], timezone: 'UTC', eligibleProfile: true, durationAvailable: false
      })).toEqual(expect.objectContaining({ available: false, reason: 'duration_unavailable', bins: [] }));
    });

    test('day/night returns null coverage and deltas when one side has no samples', () => {
      const dn = computeDayNightEvidence({
        subIntervals: [{ durationMs: 3600000, value: 28.0, isDay: true }],
        windowSamples: [{ tsMs: 1000, value: 28.0 }],
        dayIntervals: [{ start_ms: 0, end_ms: 3600000 }],
        totalDayMs: 3600000, totalNightMs: 3600000, scheduleAvailable: true, durationAvailable: true
      });
      expect(dn.available).toBe(true);
      expect(dn.night.coverage_pct).toBeNull();
      expect(dn.diurnal_delta.day_mean_minus_night_mean).toBeNull();
      expect(dn.diurnal_delta.day_median_minus_night_median).toBeNull();
    });
  });

  describe('Temperature Band Constants & Zero-Coverage Bands', () => {
    test('exposes frozen contracts and reports null coverage when a window has no covered duration', () => {
      expect(TEMPERATURE_BAND_KEYS).toHaveLength(6);
      expect(TEMPERATURE_BAND_LABELS.lt_20).toBe('<20°C');

      const res = evaluateSeriesMetricEvidence(logicalArgs({ series_id: 'p1', recorded_label: 'p1' }, { metric: 'temp_c', scheduleReason: 'missing_schedule' }));
      expect(res.duration.available).toBe(false);
      expect(res.duration.coverage_pct).toBeNull();
    });

    test('evaluateSeriesMetricEvidence coverage_pct is null when every interval is gapped by barriers', () => {
      const base = Date.parse('2026-08-24T10:00:00Z');
      const rows = [];
      for (let i = 0; i <= 3; i++) rows.push({ timestamp: new Date(base + i * 900000).toISOString(), readings: { p1: { temp_c: 24 } } });
      for (let i = 0; i < 3; i++) rows.push({ timestamp: new Date(base + i * 900000 + 450000).toISOString(), instrumentation_gap: true, readings: {} });
      const res = evaluateSeriesMetricEvidence({
        history: { contract_version: 'sensor-telemetry-v2', probe_series: [{ series_id: 'p1', name: 'p1', recorded_label: 'p1' }], rows },
        descriptor: { series_id: 'p1', recorded_label: 'p1' },
        metric: 'temp_c',
        window: { start_ms: base, end_ms: base + 3600000, duration_ms: 3600000, duration_hours: 1, is_rolling: false, eligible_profile: false },
        timezone: 'UTC', dayIntervals: [], totalDayMs: 0, totalNightMs: 3600000, scheduleAvailable: true
      });
      expect(res.cadence.available).toBe(true);
      expect(res.duration.available).toBe(true);
      expect(res.duration.coverage_pct).toBeNull();
    });
  });

  describe('Descriptor & Window Fallbacks', () => {
    test('evaluateLogicalSeries falls back through name/recorded_label/series_id', () => {
      const a = evaluateLogicalSeries(logicalArgs({ series_id: 'p1', recorded_label: 'P1 Label' }));
      expect([a.name, a.recorded_label]).toEqual(['P1 Label', 'P1 Label']);
      const b = evaluateLogicalSeries(logicalArgs({ series_id: 'p1' }));
      expect([b.name, b.recorded_label]).toEqual(['p1', 'p1']);
      const c = evaluateLogicalSeries(logicalArgs({ series_id: 'p1', name: 'Probe One' }));
      expect([c.name, c.recorded_label]).toEqual(['Probe One', 'Probe One']);
    });

    test('evaluateSeriesMetricEvidence returns no bands or lights-on RH for an unknown metric', () => {
      const res = evaluateSeriesMetricEvidence(logicalArgs({ series_id: 'p1', recorded_label: 'p1' }, { metric: 'pressure_kpa', scheduleAvailable: true }));
      expect(res.metric).toBe('pressure_kpa');
      expect(res.bands).toBeUndefined();
      expect(res.lights_on_rh).toBeUndefined();
    });

    test('evaluateWindowEvidence falls back to the window timezone when none is supplied', () => {
      const res = evaluateWindowEvidence({
        window: {
          id: 'w1', label: 'W1', mode: 'selected_period', is_rolling: false,
          start_ms: 0, end_ms: 1000, start_at: '1970-01-01T00:00:00.000Z', end_at: '1970-01-01T00:00:01.000Z',
          duration_ms: 1000, duration_hours: 0, eligible_profile: false, timezone: 'America/Los_Angeles'
        },
        history: { rows: [] }, descriptors: [], timezone: undefined, scheduleInput: null
      });
      expect(res.window.timezone).toBe('America/Los_Angeles');
    });

    test('analyzeSensorTelemetryEvidence defaults options, accepts window or windows array', () => {
      expect(() => analyzeSensorTelemetryEvidence()).toThrow(expect.objectContaining({ code: 'INVALID_AS_OF' }));
      const singleWin = {
        id: 'w1', mode: 'selected_period', is_rolling: false,
        start_ms: Date.parse('2026-08-24T00:00:00Z'), end_ms: Date.parse('2026-08-24T12:00:00Z'),
        start_at: '2026-08-24T00:00:00.000Z', end_at: '2026-08-24T12:00:00.000Z',
        duration_ms: 43200000, duration_hours: 12, eligible_profile: false
      };
      const rep1 = analyzeSensorTelemetryEvidence({ timezone: 'UTC', asOf: '2026-08-24T12:00:00Z', window: singleWin });
      expect(rep1.windows).toHaveLength(1);
      const rep2 = analyzeSensorTelemetryEvidence({ timezone: 'UTC', asOf: '2026-08-24T12:00:00Z', windows: [singleWin] });
      expect(rep2.windows).toHaveLength(1);
      const rep3 = analyzeSensorTelemetryEvidence({ timezone: 'UTC', asOf: Date.parse('2026-08-24T12:00:00Z'), windows: [singleWin] });
      expect(rep3.windows).toHaveLength(1);
      const repNullHistory = evaluateSeriesMetricEvidence(logicalArgs({ series_id: 'p1', recorded_label: 'p1' }, { history: null, metric: 'temp_c' }));
      expect(repNullHistory._lineage.entries).toEqual([]);
      const repNullRow = evaluateSeriesMetricEvidence(logicalArgs({ series_id: 'p1', recorded_label: 'p1' }, { history: { rows: [null] }, metric: 'temp_c' }));
      expect(repNullRow._lineage.entries).toEqual([]);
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
      const res = computeTemperatureBands({
        subIntervals,
        knownDurationMs: 800000,
        durationAvailable: true,
        scheduleAvailable: true,
        totalDayMs: 500000,
        totalNightMs: 500000
      });
      expect(res.available).toBe(true);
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
      const noSched = computeTemperatureBands({
        subIntervals: [{ durationMs: 100000, value: 25.0, isDay: true }],
        knownDurationMs: 100000,
        durationAvailable: true,
        scheduleAvailable: false,
        scheduleReason: 'missing_schedule'
      });
      expect(noSched.available).toBe(true);
      expect(noSched.lights_on.available).toBe(false);
      expect(noSched.lights_on.reason).toBe('missing_schedule');
      expect(noSched.lights_off.available).toBe(false);

      const noDur = computePhaseTemperatureBands({
        subIntervals: [], scheduleAvailable: true, durationAvailable: false, durationReason: 'insufficient_intervals'
      });
      expect(noDur.lights_on.available).toBe(false);

      const noSamples = computeTemperatureBands({
        subIntervals: [{ durationMs: 100000, value: 25.0, isDay: true }],
        knownDurationMs: 100000,
        durationAvailable: true,
        scheduleAvailable: true,
        totalDayMs: 100000,
        totalNightMs: 100000
      });
      expect(noSamples.lights_on.available).toBe(true);
      expect(noSamples.lights_off.available).toBe(false);
      expect(noSamples.lights_off.reason).toBe('no_covered_duration');
    });

    test('computeTemperatureBands defaults arguments and handles empty intervals', () => {
      expect(computeTemperatureBands()).toEqual(expect.objectContaining({ available: false }));
      const avail = computeTemperatureBands({
        subIntervals: undefined, knownDurationMs: 1000, durationAvailable: true, scheduleAvailable: true, totalDayMs: 1000, totalNightMs: 1000
      });
      expect(avail.available).toBe(true);
    });

    test('analyzeSensorTelemetryEvidence attaches daily consistency evidence on selected period', () => {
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
        selectedDays: 7,
        timezone: 'UTC',
        terrariumHistory: history,
        mainLightsSchedule: [{ start_time: '08:00', end_time: '20:00' }]
      });
      const selectedWin = res.windows.find(w => w.window.mode === 'selected_period');
      expect(selectedWin.daily_consistency).toBeDefined();
      expect(selectedWin.daily_consistency.available).toBe(true);
      expect(selectedWin.series[0].metrics.temp_c.daily_consistency).toBeUndefined();
      expect(selectedWin.series[0].metrics.humidity_pct.daily_consistency).toBeUndefined();
      expect(Object.keys(selectedWin.series[0].metrics.temp_c)).not.toContain('_subIntervals');
      expect(JSON.stringify(res)).not.toContain('_subIntervals');
    });
  });
});
