'use strict';

const { sensor, behavior, diag, trends, sensorTrends, envEvents } = require('./helpers');

describe('sensor-stats', () => {
  test('toProbeSeries: drops heater rows, NULL and out-of-range fault values, bad rows', () => {
    const hist = [
      null,
      { timestamp: 1234 }, // non-string timestamp
      { timestamp: '2026-01-01T08:00:00', heater_active: true, probes: { A: { temp_c: 5 } } },
      { timestamp: '2026-01-01T08:15:00', heater_active: false, probes: {
        A: { temp_c: 22, humidity_pct: 60 },
        B: { temp_c: 999, humidity_pct: 200 }, // both out of range -> skipped
        C: { temp_c: null, humidity_pct: null }, // both null -> skipped
        D: 'not-an-object',
        '': { temp_c: 10 } // empty label skipped
      } },
      { timestamp: '2026-01-01T09:00:00', heater_active: false } // no probes object
    ];
    const { series, quality } = sensor.toProbeSeries(hist);
    expect(Object.keys(series)).toEqual(['A']);
    expect(quality.heaterRows).toBe(1);
    expect(quality.faultValues).toBe(2); // B temp + B humidity
    expect(quality.usableRows).toBe(1);
    expect(quality.totalRows).toBe(3); // 3 string-timestamp rows (heater + valid + no-probes)
  });

  test('toProbeSeries: non-array input and invalid timestamp hour', () => {
    expect(sensor.toProbeSeries(null).series).toEqual({});
    const { series } = sensor.toProbeSeries([
      { timestamp: 'not-a-date', heater_active: false, probes: { A: { temp_c: 20 } } }
    ]);
    expect(series.A[0].hour).toBeNull();
  });

  test('metricBlock: empty -> nulls and null iqr; values -> stats', () => {
    const empty = sensor.metricBlock([]);
    expect(empty).toEqual({ mean: null, median: null, min: null, max: null, iqr: null, n: 0 });
    expect(sensor.metricBlock([5]).iqr).toBeNull(); // n<2 -> iqr null (not 0)
    const block = sensor.metricBlock([10, 20, 30, 40]);
    expect(block.mean).toBe(25);
    expect(block.median).toBe(25);
    expect(block.min).toBe(10);
    expect(block.max).toBe(40);
    expect(block.iqr).toBeGreaterThan(0);
    expect(block.n).toBe(4);
  });

  test('longestStuckRun: identical run, reset on change and on non-finite', () => {
    expect(sensor.longestStuckRun([])).toBe(0);
    expect(sensor.longestStuckRun([1, 1, 1, 2, 2])).toBe(3);
    expect(sensor.longestStuckRun([1, null, 1, 1])).toBe(2);
  });

  test('driftFromMonthly: coverage threshold + <2 points unavailable; directions', () => {
    expect(sensor.driftFromMonthly([], 'temp_c').available).toBe(false);
    const monthly = [
      { month: '2026-01', days: 10, temp_c: { median: 20 }, humidity_pct: { median: null } },
      { month: '2026-02', days: 10, temp_c: { median: null }, humidity_pct: { median: 50 } }, // null filtered
      { month: '2026-03', days: 10, temp_c: { median: 24 }, humidity_pct: { median: 55 } }
    ];
    const d = sensor.driftFromMonthly(monthly, 'temp_c');
    expect(d).toMatchObject({ available: true, direction: 'rising', delta: 4, first_month: '2026-01', last_month: '2026-03', min_endpoint_days: 10 });
    // Endpoint months below DRIFT_MIN_DAYS are excluded -> a sparse boundary can't fake a trend.
    const sparse = sensor.driftFromMonthly([
      { month: 'a', days: 2, temp_c: { median: 10 } }, { month: 'b', days: 10, temp_c: { median: 30 } }
    ], 'temp_c');
    expect(sparse.available).toBe(false);
    expect(sparse.reason).toBe('insufficient_covered_months');
    const flat = sensor.driftFromMonthly([
      { month: 'a', days: 9, temp_c: { median: 10 } }, { month: 'b', days: 9, temp_c: { median: 10 } }
    ], 'temp_c');
    expect(flat.direction).toBe('flat');
    const falling = sensor.driftFromMonthly([
      { month: 'a', days: 9, temp_c: { median: 10 } }, { month: 'b', days: 9, temp_c: { median: 5 } }
    ], 'temp_c');
    expect(falling.direction).toBe('falling');
  });

  test('summarizeProbe: day/night split, stuck flag, unknown-date bucket', () => {
    const samples = [];
    // night-only humidity-only samples to exercise the ?? NaN day branch
    for (let i = 0; i < 3; i++) samples.push({ ts: `2026-01-0${i + 1}T23:00:00`, date: `2026-01-0${i + 1}`, hour: 23, temp_c: 18, humidity_pct: 70 });
    samples.push({ ts: 'x', date: null, hour: null, temp_c: 18, humidity_pct: 70 }); // unknown date + null hour
    const out = sensor.summarizeProbe('A', samples);
    expect(out.day_night.day_temp_mean).toBeNull(); // no day samples
    expect(out.day_night.day_night_temp_delta).toBeNull();
    expect(out.suspect_stuck).toBe(false); // only 4 identical < threshold(16)
    expect(out.monthly.find(m => m.month === 'unknown')).toBeTruthy();
  });

  test('aggregateSensorStats: windowDays null -> coverage_pct null; ambient deltas + gradient', () => {
    const terr = [
      { timestamp: '2026-01-01T08:00:00', heater_active: false, probes: { Up: { temp_c: 24, humidity_pct: 60 }, Low: { temp_c: 20, humidity_pct: 80 } } },
      { timestamp: '2026-02-01T08:00:00', heater_active: false, probes: { Up: { temp_c: 27, humidity_pct: 55 }, Low: { temp_c: 22, humidity_pct: 78 } } }
    ];
    const amb = [
      { timestamp: '2026-01-01T08:00:00', heater_active: false, probes: { Room: { temp_c: 18, humidity_pct: 40 } } },
      { timestamp: '2026-02-01T08:00:00', heater_active: false, probes: { Room: { temp_c: 19, humidity_pct: 42 } } }
    ];
    const noWindow = sensor.aggregateSensorStats(terr, amb, {});
    expect(noWindow.coverage.coverage_pct).toBeNull();
    expect(noWindow.coverage.window_days).toBeNull();

    const out = sensor.aggregateSensorStats(terr, amb, { windowDays: 365 });
    expect(out.coverage.coverage_pct).not.toBeNull();
    expect(out.ambient.available).toBe(true);
    expect(out.ambient.delta_vs_ambient.length).toBeGreaterThan(0);
    expect(out.gradient_trend[0].temp_gradient_c).toBe(4); // 24-20
  });

  test('aggregateSensorStats: no ambient -> available false, gradient null with single probe', () => {
    const terr = [
      { timestamp: '2026-01-01T08:00:00', heater_active: false, probes: { Only: { temp_c: 24, humidity_pct: 60 } } }
    ];
    const out = sensor.aggregateSensorStats(terr, [], { windowDays: 30 });
    expect(out.ambient.available).toBe(false);
    expect(out.ambient.delta_vs_ambient).toEqual([]);
    expect(out.gradient_trend[0].temp_gradient_c).toBeNull(); // only one probe
    expect(out.gradient_trend[0].humidity_spread_pct).toBeNull();
  });

  test('stuck probe is flagged when a value repeats past threshold', () => {
    const samples = [];
    for (let i = 0; i < sensor.STUCK_RUN_THRESHOLD + 2; i++) {
      samples.push({ ts: new Date(Date.UTC(2026, 0, 1, 0, i * 15)).toISOString(), date: '2026-01-01', hour: 12, temp_c: 21, humidity_pct: 50 });
    }
    expect(sensor.summarizeProbe('S', samples).suspect_stuck).toBe(true);
  });

  test('aggregateSensorStats: null-mean months, month missing from ambient, bad row in history', () => {
    const terr = [
      null, // bad row -> distinctDays guard false branch
      { timestamp: '2026-01-01T08:00:00', heater_active: false, probes: { P: { temp_c: 24, humidity_pct: 60 } } },
      { timestamp: '2026-01-15T08:00:00', heater_active: false, probes: { P: { temp_c: 23, humidity_pct: 200 } } }, // humidity NULL -> 148 false
      { timestamp: '2026-02-01T08:00:00', heater_active: false, probes: { P: { temp_c: 999, humidity_pct: 55 } } }, // temp NULL -> 147 false; month temp mean null
      { timestamp: '2026-04-01T08:00:00', heater_active: false, probes: { P: { temp_c: 25, humidity_pct: 50 } } } // month not in ambient -> filter false
    ];
    const amb = [
      { timestamp: '2026-01-01T08:00:00', heater_active: false, probes: { R: { temp_c: 18, humidity_pct: 40 } } },
      { timestamp: '2026-02-01T08:00:00', heater_active: false, probes: { R: { temp_c: 888, humidity_pct: 42 } } } // ambient temp NULL -> delta null
    ];
    const out = sensor.aggregateSensorStats(terr, amb, { windowDays: 365 });
    expect(out.coverage.days_covered).toBe(4); // 4 valid string rows, null skipped
    const feb = out.ambient.delta_vs_ambient.find(d => d.month === '2026-02');
    expect(feb.temp_delta_c).toBeNull(); // both temp means null
    expect(out.ambient.delta_vs_ambient.find(d => d.month === '2026-04')).toBeUndefined(); // filtered
    const jan = out.ambient.delta_vs_ambient.find(d => d.month === '2026-01');
    expect(jan.temp_delta_c).not.toBeNull();
  });
});

// ─── lib/behavior-stats.js ────────────────────────────────────────────────────────────
describe('sensor-stats internals (edge branches)', () => {
  test('quantile / mean / round / isDayHour edge cases', () => {
    expect(sensor.quantile([], 0.5)).toBeNull();
    expect(sensor.quantile([5], 0)).toBe(5);
    expect(sensor.quantile([1, 2, 3, 4], 0.75)).toBeCloseTo(3.25, 2);
    expect(sensor.quantile([1, 2], 1)).toBe(2); // base+1 undefined -> else branch
    expect(sensor.mean([])).toBeNull();
    expect(sensor.mean([2, 4])).toBe(3);
    expect(sensor.round(null)).toBeNull();
    expect(sensor.round(NaN)).toBeNull();
    expect(sensor.round(1.236, 2)).toBe(1.24);
    expect(sensor.isDayHour(null)).toBe(false);
    expect(sensor.isDayHour(7)).toBe(true);
    expect(sensor.isDayHour(19)).toBe(false);
    expect(sensor.isDayHour(6)).toBe(false);
  });

  test('gradientTrend: co-temporal max-min per timestamp, averaged by month', () => {
    // Two probes at the same timestamps -> gradient is computed per-instant then averaged.
    const series = {
      Up: [
        { ts: '2026-01-01T08:00:00', date: '2026-01-01', temp_c: 26, humidity_pct: 55 },
        { ts: '2026-01-02T08:00:00', date: '2026-01-02', temp_c: 28, humidity_pct: 50 }
      ],
      Low: [
        { ts: '2026-01-01T08:00:00', date: '2026-01-01', temp_c: 20, humidity_pct: 80 },
        { ts: '2026-01-02T08:00:00', date: '2026-01-02', temp_c: 22, humidity_pct: 78 }
      ]
    };
    const g = sensor.gradientTrend(series);
    expect(g[0].temp_gradient_c).toBe(6); // mean of (26-20)=6 and (28-22)=6
    expect(g[0].humidity_spread_pct).toBe(26.5); // mean of 25 and 28
    expect(g[0].cotemporal_samples).toBe(2);
  });

  test('gradientTrend: lone-probe timestamp yields null gradient (needs >=2 co-temporal probes)', () => {
    const series = {
      Only: [{ ts: '2026-01-01T08:00:00', date: '2026-01-01', temp_c: 24, humidity_pct: 60 }]
    };
    const g = sensor.gradientTrend(series);
    expect(g[0].temp_gradient_c).toBeNull();
    expect(g[0].humidity_spread_pct).toBeNull();
  });

  test('gradientTrend: timestamp with missing date buckets under "unknown"', () => {
    const series = {
      A: [{ ts: 't', date: null, temp_c: 25, humidity_pct: 50 }],
      B: [{ ts: 't', date: null, temp_c: 21, humidity_pct: 60 }]
    };
    expect(sensor.gradientTrend(series).find(m => m.month === 'unknown').temp_gradient_c).toBe(4);
  });

  test('deltaVsAmbient: day-paired (only shared days), null means -> null deltas', () => {
    const terr = {
      P: [
        { ts: 't1', date: '2026-01-01', temp_c: 24, humidity_pct: 60 },
        { ts: 't2', date: '2026-01-02', temp_c: null, humidity_pct: null }, // day present but null
        { ts: 't3', date: '2026-04-01', temp_c: 25, humidity_pct: 50 } // no ambient that day
      ]
    };
    const amb = {
      R: [
        { ts: 't1', date: '2026-01-01', temp_c: 18, humidity_pct: 40 },
        { ts: 't2', date: '2026-01-02', temp_c: null, humidity_pct: null }
      ]
    };
    const d = sensor.deltaVsAmbient(terr, amb);
    expect(d.find(x => x.month === '2026-04')).toBeUndefined(); // unshared day excluded
    const jan = d.find(x => x.month === '2026-01');
    expect(jan.temp_delta_c).toBe(6); // 24-18 on the one shared day with values
    expect(jan.paired_days).toBe(2); // both Jan days shared (even though day 2 is null-valued)
  });

  test('deltaVsAmbient: shared day with temp but no humidity -> humidity delta null', () => {
    const terr = { P: [{ ts: 't', date: '2026-02-01', temp_c: 22, humidity_pct: null }] };
    const amb = { R: [{ ts: 't', date: '2026-02-01', temp_c: 17, humidity_pct: 45 }] };
    const d = sensor.deltaVsAmbient(terr, amb);
    expect(d[0].temp_delta_c).toBe(5);
    expect(d[0].humidity_delta_pct).toBeNull();
  });

  test('dailyMeansOfSeries: averages probes per day', () => {
    const m = sensor.dailyMeansOfSeries({
      A: [{ date: '2026-01-01', temp_c: 20, humidity_pct: 60 }],
      B: [{ date: '2026-01-01', temp_c: 30, humidity_pct: 80 }]
    });
    expect(m['2026-01-01'].temp_mean).toBe(25);
    expect(m['2026-01-01'].humidity_mean).toBe(70);
  });

  test('distinctDays: non-array and bad rows; monthlyBuckets unknown date', () => {
    expect(sensor.distinctDays(null)).toBe(0);
    expect(sensor.distinctDays([null, { timestamp: '2026-01-01T00:00' }, { foo: 1 }])).toBe(1);
    const mb = sensor.monthlyBuckets([{ date: null, temp_c: null, humidity_pct: null }]);
    expect(mb[0].month).toBe('unknown');
  });

  test('aggregateSensorStats: single-arg defaults', () => {
    const out = sensor.aggregateSensorStats([
      { timestamp: '2026-01-01T08:00:00', heater_active: false, probes: { P: { temp_c: 20, humidity_pct: 50 } } }
    ]);
    expect(out.ambient.available).toBe(false);
    expect(out.coverage.coverage_pct).toBeNull();
    expect(out.coverage.diel_window).toEqual({ start_hour: 7, end_hour: 19, basis: 'clock' });
  });

  test('aggregateSensorStats: records temporal gaps and accepts omitted history', () => {
    expect(sensor.aggregateSensorStats()).toMatchObject({ coverage: { temporal_gaps: { count: 0 } } });
    const out = sensor.aggregateSensorStats([
      { timestamp: '2026-01-01T00:00:00Z', heater_active: false, probes: { P: { temp_c: 20, humidity_pct: 50 } } },
      { timestamp: '2026-01-01T00:15:00Z', heater_active: false, probes: { P: { temp_c: 20, humidity_pct: 50 } } },
      { timestamp: '2026-01-01T02:00:00Z', heater_active: false, probes: { P: { temp_c: 20, humidity_pct: 50 } } }
    ]);
    expect(out.coverage.temporal_gaps).toMatchObject({ count: 1, max_gap_hours: 1.75 });
  });

  test('coverage uses POST-HYGIENE usable days, not raw history days', () => {
    const hist = [
      // a real day with a valid reading
      { timestamp: '2026-01-01T08:00:00', heater_active: false, probes: { P: { temp_c: 22, humidity_pct: 60 } } },
      // a heater-only day -> excluded from usable days
      { timestamp: '2026-01-02T12:30:00', heater_active: true, probes: {} },
      // a fault-only day (out of range) -> no usable reading
      { timestamp: '2026-01-03T08:00:00', heater_active: false, probes: { P: { temp_c: 999, humidity_pct: 300 } } }
    ];
    const out = sensor.aggregateSensorStats(hist, [], { windowDays: 365 });
    expect(out.coverage.days_covered).toBe(1); // only 2026-01-01 had a valid reading
    expect(out.coverage.raw_days).toBe(3); // 3 distinct timestamp-days (incl. heater + fault days)
    expect(out.coverage.usable_rows).toBe(1);
  });

  test('dailyDiurnalDelta: per-day averaging, skips null hours and single-phase days', () => {
    const s = [
      { date: '2026-01-01', hour: 9, temp_c: 26 }, { date: '2026-01-01', hour: 22, temp_c: 20 }, // delta +6
      { date: '2026-01-02', hour: 10, temp_c: 28 }, { date: '2026-01-02', hour: 23, temp_c: 24 }, // delta +4
      { date: '2026-01-03', hour: 9, temp_c: 25 }, // day only -> skipped
      { date: '2026-01-04', hour: null, temp_c: 30 }, // null hour -> skipped
      { date: '2026-01-05', hour: 9, temp_c: NaN } // non-finite -> skipped
    ];
    expect(sensor.dailyDiurnalDelta(s, 7, 19)).toBe(5); // mean(6,4)
    expect(sensor.dailyDiurnalDelta([{ date: 'd', hour: 22, temp_c: 18 }], 7, 19)).toBeNull(); // no day phase
  });

  test('longestStuckRun: noise-floor counts near-flat jitter as stuck', () => {
    expect(sensor.longestStuckRun([24.12, 24.13, 24.12, 24.14])).toBe(4); // all within 0.05
    expect(sensor.longestStuckRun([20, 25, 30])).toBe(1); // big steps reset
    expect(sensor.longestStuckRun([20, 20.01, 50, 50.02, 50.01])).toBe(3); // longest near-flat run
  });

  test('near-flat probe metadata resets across capture gaps', () => {
    const samples = Array.from({ length: 16 }, (_, i) => ({
      ts: new Date(Date.UTC(2026, 0, 1, 0, i * 15)).toISOString(), date: '2026-01-01', hour: 12, temp_c: 21, humidity_pct: 50
    }));
    samples.push({ ts: '2026-01-02T12:00:00.000Z', date: '2026-01-02', hour: 12, temp_c: 21, humidity_pct: 50 });
    const probe = sensor.summarizeProbe('S', samples);
    expect(probe.near_flat_samples).toBe(16);
    expect(probe.near_flat_duration).toEqual({ value: 3.75, unit: 'hours' });
  });

  test('aggregateSensorStats: custom day window from lighting schedule (basis=schedule)', () => {
    const terr = [
      { timestamp: '2026-01-01T21:00:00', heater_active: false, probes: { P: { temp_c: 27, humidity_pct: 55 } } }, // "day" under a 9-23 schedule
      { timestamp: '2026-01-01T03:00:00', heater_active: false, probes: { P: { temp_c: 22, humidity_pct: 60 } } }
    ];
    const out = sensor.aggregateSensorStats(terr, [], { windowDays: 30, dayWindow: { start: 9, end: 23, basis: 'schedule' } });
    expect(out.coverage.diel_window).toEqual({ start_hour: 9, end_hour: 23, basis: 'schedule' });
    expect(out.probes[0].day_night.day_temp_mean).toBe(27); // 21:00 counts as day under 9-23
  });
});
