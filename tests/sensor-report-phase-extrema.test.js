'use strict';

const {
  analyzeSensorTelemetryEvidence,
  expandMainLightsSchedule,
  isLightsOnAt,
  splitIntervalsByBoundaries
} = require('../lib/sensor-report-telemetry');

const HOUR_MS = 60 * 60 * 1000;
const MAIN_LIGHTS = [{ start_time: '08:00', end_time: '20:00' }];
const DESCRIPTOR = {
  series_id: 'sensor-alpha',
  name: 'North shelf',
  recorded_label: 'sensor-alpha',
  metadata_status: 'resolved'
};

function reportEndingAt(endAt, mode = 'rolling_24h') {
  const endMs = Date.parse(endAt);
  const startMs = endMs - 24 * HOUR_MS;
  const rows = [];
  for (let tsMs = startMs; tsMs <= endMs; tsMs += HOUR_MS) {
    const hour = new Date(tsMs).getUTCHours();
    const lightsOn = hour >= 8 && hour < 20;
    rows.push({
      timestamp: new Date(tsMs).toISOString(),
      readings: {
        [DESCRIPTOR.series_id]: {
          temp_c: tsMs === endMs ? 31 : (lightsOn ? 26 : 21),
          humidity_pct: 60
        }
      }
    });
  }
  const isRolling = mode === 'rolling_24h';
  const window = {
    id: isRolling ? 'rolling_24h' : 'selected_1d',
    label: isRolling ? 'Rolling 24h' : '1-local-date window',
    mode,
    is_rolling: isRolling,
    range_days: isRolling ? undefined : 1,
    start_ms: startMs,
    end_ms: endMs,
    start_at: new Date(startMs).toISOString(),
    end_at: new Date(endMs).toISOString(),
    duration_ms: 24 * HOUR_MS,
    duration_hours: 24,
    timezone: 'UTC',
    anchor_at: new Date(endMs).toISOString(),
    eligible_profile: false
  };
  return analyzeSensorTelemetryEvidence({
    terrariumHistory: {
      contract_version: 'sensor-telemetry-v2',
      probe_series: [DESCRIPTOR],
      rows
    },
    timezone: 'UTC',
    asOf: endAt,
    window,
    mainLightsSchedule: MAIN_LIGHTS
  }).windows[0];
}

describe('sensor report phase extrema', () => {
  test('keeps the September 2 rolling endpoint in lights-on point extrema', () => {
    const evidence = reportEndingAt('2026-09-02T17:00:00.000Z');
    const temperature = evidence.series[0].metrics.temp_c;

    expect(temperature.last_sample).toEqual(expect.objectContaining({
      timestamp: '2026-09-02T17:00:00.000Z',
      value: 31
    }));
    expect(temperature.sample_stats.max).toBe(31);
    expect(temperature.day_night.day.max).toBe(31);
    expect(temperature.day_night.night).toEqual(expect.objectContaining({ min: 21, max: 21 }));
    expect(temperature.bands.lights_off).toEqual(expect.objectContaining({
      available: true,
      covered_duration_ms: 12 * HOUR_MS
    }));
    expect(temperature.bands.lights_off.bands.from_20_to_22).toEqual(expect.objectContaining({
      duration_ms: 12 * HOUR_MS,
      pct: 100
    }));
    expect(evidence.schedule).toEqual(expect.objectContaining({
      photoperiod_hours: 12,
      night_hours: 12
    }));
  });

  test('uses one half-open rule at exact phase boundaries and retains the full endpoint interval', () => {
    const startMs = Date.parse('2026-09-02T08:00:00.000Z');
    const endMs = Date.parse('2026-09-02T20:00:00.000Z');
    const intervals = [{ start_ms: startMs, end_ms: endMs }];

    expect(isLightsOnAt(startMs - 1, intervals)).toBe(false);
    expect(isLightsOnAt(startMs, intervals)).toBe(true);
    expect(isLightsOnAt(endMs - 1, intervals)).toBe(true);
    expect(isLightsOnAt(endMs, intervals)).toBe(false);
    expect(isLightsOnAt(startMs)).toBe(false);

    const camelCaseIntervals = [{ startMs, endMs }];
    expect(isLightsOnAt(startMs - 1, camelCaseIntervals)).toBe(false);
    expect(isLightsOnAt(startMs, camelCaseIntervals)).toBe(true);
    expect(isLightsOnAt(endMs - 1, camelCaseIntervals)).toBe(true);
    expect(isLightsOnAt(endMs, camelCaseIntervals)).toBe(false);

    const atLightsOn = reportEndingAt('2026-09-02T08:00:00.000Z').series[0].metrics.temp_c.day_night;
    const atLightsOff = reportEndingAt('2026-09-02T20:00:00.000Z').series[0].metrics.temp_c.day_night;
    expect(atLightsOn.day.max).toBe(31);
    expect(atLightsOn.night.max).toBe(21);
    expect(atLightsOff.day.max).toBe(26);
    expect(atLightsOff.night.max).toBe(31);

    const subIntervals = splitIntervalsByBoundaries({
      supportedIntervals: [
        { startMs: startMs - 1000, endMs: startMs + 1000, value: 24 },
        { startMs: endMs - 1000, endMs: endMs + 1000, value: 24 }
      ],
      dayIntervals: intervals,
      timezone: 'UTC'
    });
    expect(subIntervals.map(item => item.isDay)).toEqual([false, true, true, false]);

    const rollingEndMs = Date.parse('2026-09-02T17:00:00.000Z');
    const expanded = expandMainLightsSchedule({
      schedule: MAIN_LIGHTS,
      timezone: 'UTC',
      startMs: rollingEndMs - 24 * HOUR_MS,
      endMs: rollingEndMs
    });
    expect(expanded.intervals.at(-1).end_ms).toBe(rollingEndMs);
    expect(expanded.fullIntervals).toContainEqual(expect.objectContaining({
      start_ms: startMs,
      end_ms: endMs
    }));
    expect(isLightsOnAt(rollingEndMs, expanded.fullIntervals)).toBe(true);
    expect(JSON.parse(JSON.stringify(expanded))).toEqual({
      available: true,
      reason: null,
      intervals: expanded.intervals
    });
  });

  test('ignores invalid entries when expanding precomputed phase intervals', () => {
    const expanded = expandMainLightsSchedule({
      schedule: [
        { start_ms: 1000, end_ms: 2000 },
        { start_ms: 3000, end_ms: 3000 }
      ],
      timezone: 'UTC',
      startMs: 0,
      endMs: 4000
    });

    expect(expanded.intervals).toEqual([
      expect.objectContaining({ start_ms: 1000, end_ms: 2000 })
    ]);
    expect(expanded.fullIntervals).toEqual(expanded.intervals);
  });

  test('classifies a rolling endpoint after lights-off as night', () => {
    const evidence = reportEndingAt('2026-09-02T21:00:00.000Z');
    const temperature = evidence.series[0].metrics.temp_c;

    expect(temperature.last_sample.value).toBe(31);
    expect(temperature.day_night.day.max).toBe(26);
    expect(temperature.day_night.night.max).toBe(31);
    expect(evidence.schedule.photoperiod_hours).toBe(12);
    expect(evidence.schedule.night_hours).toBe(12);
  });

  test('keeps overnight schedules half-open beyond a clipped rolling endpoint', () => {
    const windowEndMs = Date.parse('2026-09-02T02:00:00.000Z');
    const scheduledEndMs = Date.parse('2026-09-02T06:00:00.000Z');
    const expanded = expandMainLightsSchedule({
      schedule: [{ start_time: '20:00', end_time: '06:00' }],
      timezone: 'UTC',
      startMs: Date.parse('2026-09-01T21:00:00.000Z'),
      endMs: windowEndMs
    });

    expect(expanded.intervals).toEqual([expect.objectContaining({
      start_ms: Date.parse('2026-09-01T21:00:00.000Z'),
      end_ms: windowEndMs
    })]);
    expect(isLightsOnAt(windowEndMs, expanded.fullIntervals)).toBe(true);
    expect(isLightsOnAt(scheduledEndMs, expanded.fullIntervals)).toBe(false);
  });

  test('uses actual elapsed DST intervals while preserving half-open boundaries', () => {
    const schedule = [{ start_time: '01:00', end_time: '04:00' }];
    const spring = expandMainLightsSchedule({
      schedule,
      timezone: 'America/New_York',
      startMs: Date.parse('2026-03-08T05:00:00.000Z'),
      endMs: Date.parse('2026-03-09T04:00:00.000Z')
    });
    const fall = expandMainLightsSchedule({
      schedule,
      timezone: 'America/New_York',
      startMs: Date.parse('2026-11-01T04:00:00.000Z'),
      endMs: Date.parse('2026-11-02T05:00:00.000Z')
    });

    expect(spring.intervals[0].end_ms - spring.intervals[0].start_ms).toBe(2 * HOUR_MS);
    expect(fall.intervals[0].end_ms - fall.intervals[0].start_ms).toBe(4 * HOUR_MS);
    expect(isLightsOnAt(spring.intervals[0].start_ms, spring.fullIntervals)).toBe(true);
    expect(isLightsOnAt(spring.intervals[0].end_ms, spring.fullIntervals)).toBe(false);
    expect(isLightsOnAt(fall.intervals[0].start_ms, fall.fullIntervals)).toBe(true);
    expect(isLightsOnAt(fall.intervals[0].end_ms, fall.fullIntervals)).toBe(false);
  });

  test('keeps selected-period serialization and duration totals clipped to the window', () => {
    const rolling = reportEndingAt('2026-09-02T17:00:00.000Z');
    const selected = reportEndingAt('2026-09-02T17:00:00.000Z', 'selected_period');
    const selectedTemperature = selected.series[0].metrics.temp_c;

    expect(selected.schedule).toEqual(rolling.schedule);
    expect(Object.keys(selected.schedule)).toEqual([
      'available', 'reason', 'photoperiod_hours', 'night_hours', 'intervals'
    ]);
    expect(selectedTemperature.duration.known_duration_ms).toBe(24 * HOUR_MS);
    expect(selectedTemperature.day_night.day.known_duration_ms).toBe(12 * HOUR_MS);
    expect(selectedTemperature.day_night.night.known_duration_ms).toBe(12 * HOUR_MS);
    expect(selectedTemperature.last_sample.timestamp).toBe('2026-09-02T16:00:00.000Z');
  });
});
