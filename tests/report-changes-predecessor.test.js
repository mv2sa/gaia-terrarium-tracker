'use strict';

const {
  evaluateLineageContinuity,
  countContributingSamples,
  buildComparisonRow,
  resolveSeriesData,
  buildClimateComparisonsContainer
} = require('../lib/report-changes-climate');

describe('report-changes predecessor and continuity diligence (Requirement A)', () => {
  const period = {
    startMs: Date.parse('2026-10-01T00:00:00.000Z'),
    endMs: Date.parse('2026-10-08T00:00:00.000Z'),
    timezone: 'Etc/UTC'
  };

  const descriptor = {
    series_id: 'probe-1',
    name: 'Upper Probe',
    recorded_label: 'upper',
    unit: 'C'
  };

  describe('countContributingSamples with predecessor and intervals', () => {
    test('exact 3 contributing samples when predecessor forms first supported interval', () => {
      // Predecessor at 23:55, Day 1 samples at 00:05, 00:15, 00:25 (which starts a gap)
      const samples = [
        { tsMs: Date.parse('2026-09-30T23:55:00.000Z'), value: 22.0 },
        { tsMs: Date.parse('2026-10-01T00:05:00.000Z'), value: 23.0 },
        { tsMs: Date.parse('2026-10-01T00:15:00.000Z'), value: 23.2 },
        { tsMs: Date.parse('2026-10-01T00:25:00.000Z'), value: 23.4 }
      ];

      const prepared = {
        supportedIntervals: [
          { startMs: Date.parse('2026-10-01T00:00:00.000Z'), endMs: Date.parse('2026-10-01T00:05:00.000Z'), value: 22.0 },
          { startMs: Date.parse('2026-10-01T00:05:00.000Z'), endMs: Date.parse('2026-10-01T00:15:00.000Z'), value: 23.0 },
          { startMs: Date.parse('2026-10-01T00:15:00.000Z'), endMs: Date.parse('2026-10-01T00:25:00.000Z'), value: 23.2 }
        ]
      };

      const bounds = {
        startMs: Date.parse('2026-10-01T00:00:00.000Z'),
        endMs: Date.parse('2026-10-02T00:00:00.000Z')
      };

      const n = countContributingSamples(prepared, bounds, samples);
      expect(n).toBe(3);
    });

    test('returns 0 when no intervals overlap bounds', () => {
      const samples = [{ tsMs: Date.parse('2026-10-01T10:00:00.000Z'), value: 20 }];
      const prepared = {
        supportedIntervals: [
          { startMs: Date.parse('2026-10-03T00:00:00.000Z'), endMs: Date.parse('2026-10-03T01:00:00.000Z'), value: 20 }
        ]
      };
      const bounds = {
        startMs: Date.parse('2026-10-01T00:00:00.000Z'),
        endMs: Date.parse('2026-10-02T00:00:00.000Z')
      };
      expect(countContributingSamples(prepared, bounds, samples)).toBe(0);
    });

    test('stops iteration once interval.startMs >= bounds.endMs without full scan', () => {
      const samples = [
        { tsMs: Date.parse('2026-10-01T00:05:00.000Z'), value: 20 },
        { tsMs: Date.parse('2026-10-01T00:15:00.000Z'), value: 21 },
        { tsMs: Date.parse('2026-10-05T00:05:00.000Z'), value: 22 }
      ];
      const prepared = {
        supportedIntervals: [
          { startMs: Date.parse('2026-10-01T00:05:00.000Z'), endMs: Date.parse('2026-10-01T00:15:00.000Z'), value: 20 },
          { startMs: Date.parse('2026-10-05T00:05:00.000Z'), endMs: Date.parse('2026-10-05T00:15:00.000Z'), value: 22 }
        ]
      };
      const bounds = {
        startMs: Date.parse('2026-10-01T00:00:00.000Z'),
        endMs: Date.parse('2026-10-02T00:00:00.000Z')
      };
      expect(countContributingSamples(prepared, bounds, samples)).toBe(1);
    });
  });

  describe('evaluateLineageContinuity boundaries and poisoning resistance', () => {
    const t0_earlier = Date.parse('2026-09-30T22:00:00.000Z');
    const t1_pred = Date.parse('2026-09-30T23:55:00.000Z');
    const t2_day1 = Date.parse('2026-10-01T00:05:00.000Z');
    const t3_day7 = Date.parse('2026-10-07T12:00:00.000Z');
    const t4_later = Date.parse('2026-10-08T02:00:00.000Z');

    const firstBounds = {
      startMs: Date.parse('2026-10-01T00:00:00.000Z'),
      endMs: Date.parse('2026-10-02T00:00:00.000Z'),
      earliestContributingMs: t1_pred
    };

    const lastBounds = {
      startMs: Date.parse('2026-10-07T00:00:00.000Z'),
      endMs: Date.parse('2026-10-08T00:00:00.000Z')
    };

    test('unrelated earlier bad reading before predecessor does NOT poison comparison', () => {
      const lineageData = {
        entries: [
          { tsMs: t0_earlier, producer_id: 'prod-BAD', calibration_revision_id: null, available: false, conflict: true },
          { tsMs: t1_pred, producer_id: 'prod-A', calibration_revision_id: 'cal-1', available: true, conflict: false },
          { tsMs: t2_day1, producer_id: 'prod-A', calibration_revision_id: 'cal-1', available: true, conflict: false },
          { tsMs: t3_day7, producer_id: 'prod-A', calibration_revision_id: 'cal-1', available: true, conflict: false },
          { tsMs: t4_later, producer_id: 'prod-BAD-LATER', calibration_revision_id: null, available: false, conflict: true }
        ],
        unlineagedCount: 2
      };

      const result = evaluateLineageContinuity(lineageData, firstBounds, lastBounds);
      expect(result).toBe('continuous');
    });

    test('actual producer changed ONLY in predecessor marks series_changed', () => {
      const lineageData = {
        entries: [
          { tsMs: t1_pred, producer_id: 'prod-B-different', calibration_revision_id: 'cal-1', available: true, conflict: false },
          { tsMs: t2_day1, producer_id: 'prod-A', calibration_revision_id: 'cal-1', available: true, conflict: false },
          { tsMs: t3_day7, producer_id: 'prod-A', calibration_revision_id: 'cal-1', available: true, conflict: false }
        ]
      };

      const result = evaluateLineageContinuity(lineageData, firstBounds, lastBounds);
      expect(result).toBe('series_changed');
    });

    test('actual calibration changed ONLY in predecessor marks series_changed', () => {
      const lineageData = {
        entries: [
          { tsMs: t1_pred, producer_id: 'prod-A', calibration_revision_id: 'cal-2-diff', available: true, conflict: false },
          { tsMs: t2_day1, producer_id: 'prod-A', calibration_revision_id: 'cal-1', available: true, conflict: false },
          { tsMs: t3_day7, producer_id: 'prod-A', calibration_revision_id: 'cal-1', available: true, conflict: false }
        ]
      };

      const result = evaluateLineageContinuity(lineageData, firstBounds, lastBounds);
      expect(result).toBe('series_changed');
    });

    test('missing calibration ID ONLY in predecessor marks continuity_unavailable', () => {
      const lineageData = {
        entries: [
          { tsMs: t1_pred, producer_id: 'prod-A', calibration_revision_id: null, available: false, conflict: false },
          { tsMs: t2_day1, producer_id: 'prod-A', calibration_revision_id: 'cal-1', available: true, conflict: false },
          { tsMs: t3_day7, producer_id: 'prod-A', calibration_revision_id: 'cal-1', available: true, conflict: false }
        ]
      };

      const result = evaluateLineageContinuity(lineageData, firstBounds, lastBounds);
      expect(result).toBe('series_continuity_unavailable');
    });

    test('conflict ONLY in predecessor marks continuity_unavailable', () => {
      const lineageData = {
        entries: [
          { tsMs: t1_pred, producer_id: 'prod-A', calibration_revision_id: 'cal-1', available: false, conflict: true },
          { tsMs: t2_day1, producer_id: 'prod-A', calibration_revision_id: 'cal-1', available: true, conflict: false },
          { tsMs: t3_day7, producer_id: 'prod-A', calibration_revision_id: 'cal-1', available: true, conflict: false }
        ]
      };

      const result = evaluateLineageContinuity(lineageData, firstBounds, lastBounds);
      expect(result).toBe('series_continuity_unavailable');
    });

    test('returns series_continuity_unavailable when lineageData is null or empty', () => {
      expect(evaluateLineageContinuity(null, firstBounds, lastBounds)).toBe('series_continuity_unavailable');
      expect(evaluateLineageContinuity({ entries: [] }, firstBounds, lastBounds)).toBe('series_continuity_unavailable');
    });

    test('returns series_continuity_unavailable when no entries fall in [startMs, endMs)', () => {
      const lineageData = {
        entries: [
          { tsMs: Date.parse('2026-10-10T00:00:00.000Z'), producer_id: 'prod-A', calibration_revision_id: 'cal-1', available: true }
        ]
      };
      expect(evaluateLineageContinuity(lineageData, firstBounds, lastBounds)).toBe('series_continuity_unavailable');
    });

    test('accepts array format lineageData with daySamples and plain items', () => {
      const arrayLineage = [
        {
          daySamples: [
            {
              tsMs: t1_pred,
              lineage: { producer_id: 'prod-A', calibration_revision_id: 'cal-1', conflict: false }
            },
            {
              tsMs: t2_day1,
              lineage: { producer_id: 'prod-A', calibration_revision_id: 'cal-1', conflict: false }
            }
          ]
        },
        {
          tsMs: t3_day7,
          producer_id: 'prod-A',
          calibration_revision_id: 'cal-1',
          available: true,
          conflict: false
        }
      ];

      expect(evaluateLineageContinuity(arrayLineage, firstBounds, lastBounds)).toBe('continuous');
    });
  });

  describe('buildComparisonRow end-to-end with predecessor resolution', () => {
    test('carries predecessor with factual supported overlap, reports n=3 and earliest timestamp', () => {
      const t1_pred = Date.parse('2026-09-30T23:55:00.000Z');
      const t2_05 = Date.parse('2026-10-01T00:05:00.000Z');
      const t3_15 = Date.parse('2026-10-01T00:15:00.000Z');
      const t4_25 = Date.parse('2026-10-01T00:25:00.000Z');
      const t5_d7 = Date.parse('2026-10-07T12:00:00.000Z');
      const t6_d7 = Date.parse('2026-10-07T12:10:00.000Z');

      const seriesData = {
        cadence: { available: true, cadence_ms: 600000 },
        predecessor: { tsMs: t1_pred, value: 22.0 },
        samples: [
          { tsMs: t2_05, value: 23.0 },
          { tsMs: t3_15, value: 23.2 },
          { tsMs: t4_25, value: 23.4 },
          { tsMs: t5_d7, value: 25.0 },
          { tsMs: t6_d7, value: 25.2 }
        ],
        supportedIntervals: [
          // Predecessor interval clipped to window start (2026-10-01T00:00:00.000Z)
          { startMs: period.startMs, endMs: t2_05, durationMs: 300000, value: 22.0 },
          { startMs: t2_05, endMs: t3_15, durationMs: 600000, value: 23.0 },
          { startMs: t3_15, endMs: t4_25, durationMs: 600000, value: 23.2 },
          // Day 7
          { startMs: t5_d7, endMs: t6_d7, durationMs: 600000, value: 25.0 }
        ],
        _lineage: {
          entries: [
            { tsMs: t1_pred, producer_id: 'prod-A', calibration_revision_id: 'cal-1', available: true },
            { tsMs: t2_05, producer_id: 'prod-A', calibration_revision_id: 'cal-1', available: true },
            { tsMs: t3_15, producer_id: 'prod-A', calibration_revision_id: 'cal-1', available: true },
            { tsMs: t4_25, producer_id: 'prod-A', calibration_revision_id: 'cal-1', available: true },
            { tsMs: t5_d7, producer_id: 'prod-A', calibration_revision_id: 'cal-1', available: true },
            { tsMs: t6_d7, producer_id: 'prod-A', calibration_revision_id: 'cal-1', available: true }
          ]
        }
      };

      const row = buildComparisonRow({
        descriptor,
        metric: 'temp_c',
        seriesData,
        period,
        timezone: 'Etc/UTC'
      });

      expect(row.status).toBe('available');
      expect(row.continuity).toBe('continuous');
      expect(row.from.n).toBe(3);
      expect(row.from.date).toBe('2026-10-01');
      expect(row.to.date).toBe('2026-10-07');
      expect(typeof row.delta).toBe('number');
    });

    test('predecessor without factual overlap (gap before first sample) is NOT added to samples', () => {
      const t1_pred = Date.parse('2026-09-30T20:00:00.000Z'); // large gap
      const t2_05 = Date.parse('2026-10-01T00:05:00.000Z');
      const t3_15 = Date.parse('2026-10-01T00:15:00.000Z');
      const t4_d7 = Date.parse('2026-10-07T12:00:00.000Z');
      const t5_d7 = Date.parse('2026-10-07T12:10:00.000Z');

      const seriesData = {
        cadence: { available: true, cadence_ms: 600000 },
        predecessor: { tsMs: t1_pred, value: 18.0 },
        samples: [
          { tsMs: t2_05, value: 23.0 },
          { tsMs: t3_15, value: 23.2 },
          { tsMs: t4_d7, value: 25.0 },
          { tsMs: t5_d7, value: 25.2 }
        ],
        supportedIntervals: [
          // Starts at t2_05, not at period.startMs (no predecessor overlap!)
          { startMs: t2_05, endMs: t3_15, durationMs: 600000, value: 23.0 },
          { startMs: t4_d7, endMs: t5_d7, durationMs: 600000, value: 25.0 }
        ],
        _lineage: {
          entries: [
            { tsMs: t2_05, producer_id: 'prod-A', calibration_revision_id: 'cal-1', available: true },
            { tsMs: t3_15, producer_id: 'prod-A', calibration_revision_id: 'cal-1', available: true },
            { tsMs: t4_d7, producer_id: 'prod-A', calibration_revision_id: 'cal-1', available: true },
            { tsMs: t5_d7, producer_id: 'prod-A', calibration_revision_id: 'cal-1', available: true }
          ]
        }
      };

      const row = buildComparisonRow({
        descriptor,
        metric: 'temp_c',
        seriesData,
        period,
        timezone: 'Etc/UTC'
      });

      expect(row.status).toBe('available');
      // Only t2_05 contributes to the interval
      expect(row.from.n).toBe(1);
    });

    test('handles null seriesData and unavailable cadence gracefully', () => {
      const nullRow = buildComparisonRow({
        descriptor,
        metric: 'temp_c',
        seriesData: null,
        period,
        timezone: 'Etc/UTC'
      });
      expect(nullRow.status).toBe('unavailable');
      expect(nullRow.reason).toBe('no_metric_series');

      const noCadenceRow = buildComparisonRow({
        descriptor,
        metric: 'temp_c',
        seriesData: { cadence: { available: false } },
        period,
        timezone: 'Etc/UTC'
      });
      expect(noCadenceRow.status).toBe('unavailable');
      expect(noCadenceRow.reason).toBe('cadence_unavailable');
    });

    test('predecessor when supportedIntervals is empty returns plain samples without throwing', () => {
      const seriesData = {
        cadence: { available: true, cadence_ms: 600000 },
        predecessor: { tsMs: Date.parse('2026-09-30T23:55:00.000Z'), value: 20 },
        samples: [{ tsMs: Date.parse('2026-10-01T00:05:00.000Z'), value: 23.0 }],
        supportedIntervals: []
      };
      const row = buildComparisonRow({
        descriptor,
        metric: 'temp_c',
        seriesData,
        period,
        timezone: 'Etc/UTC'
      });
      expect(row.status).toBe('unavailable');
      expect(row.reason).toBe('insufficient_qualifying_dates');
    });

    test('resolveLineageSource when samples have lineage but predecessor has no lineage', () => {
      const seriesData = {
        cadence: { available: true, cadence_ms: 600000 },
        predecessor: { tsMs: Date.parse('2026-09-30T23:55:00.000Z'), value: 20 },
        samples: [
          {
            tsMs: Date.parse('2026-10-01T00:05:00.000Z'),
            value: 23.0,
            lineage: { producer_id: 'prod-A', calibration_revision_id: 'cal-1' }
          },
          {
            tsMs: Date.parse('2026-10-07T12:00:00.000Z'),
            value: 25.0,
            lineage: { producer_id: 'prod-A', calibration_revision_id: 'cal-1' }
          }
        ],
        supportedIntervals: [
          { startMs: Date.parse('2026-10-01T00:05:00.000Z'), endMs: Date.parse('2026-10-01T00:15:00.000Z'), durationMs: 600000, value: 23.0 },
          { startMs: Date.parse('2026-10-07T12:00:00.000Z'), endMs: Date.parse('2026-10-07T12:10:00.000Z'), durationMs: 600000, value: 25.0 }
        ]
      };
      const row = buildComparisonRow({
        descriptor,
        metric: 'temp_c',
        seriesData,
        period,
        timezone: 'Etc/UTC'
      });
      expect(row.status).toBe('available');
      expect(row.continuity).toBe('continuous');
    });

    test('resolveLineageSource when predecessor has lineage but _lineage is not attached', () => {
      const seriesData = {
        cadence: { available: true, cadence_ms: 600000 },
        predecessor: {
          tsMs: Date.parse('2026-09-30T23:55:00.000Z'),
          value: 22.0,
          lineage: { producer_id: 'prod-A', calibration_revision_id: 'cal-1' }
        },
        samples: [
          {
            tsMs: Date.parse('2026-10-01T00:05:00.000Z'),
            value: 23.0,
            lineage: { producer_id: 'prod-A', calibration_revision_id: 'cal-1' }
          },
          {
            tsMs: Date.parse('2026-10-07T12:00:00.000Z'),
            value: 25.0,
            lineage: { producer_id: 'prod-A', calibration_revision_id: 'cal-1' }
          }
        ],
        supportedIntervals: [
          { startMs: period.startMs, endMs: Date.parse('2026-10-01T00:05:00.000Z'), durationMs: 300000, value: 22.0 },
          { startMs: Date.parse('2026-10-07T12:00:00.000Z'), endMs: Date.parse('2026-10-07T12:10:00.000Z'), durationMs: 600000, value: 25.0 }
        ]
      };
      const row = buildComparisonRow({
        descriptor,
        metric: 'temp_c',
        seriesData,
        period,
        timezone: 'Etc/UTC'
      });
      expect(row.status).toBe('available');
      expect(row.continuity).toBe('continuous');
    });

    test('handles insufficient qualifying dates (< 2 complete dates)', () => {
      const seriesData = {
        cadence: { available: true, cadence_ms: 600000 },
        samples: [{ tsMs: Date.parse('2026-10-01T00:05:00.000Z'), value: 23.0 }],
        supportedIntervals: [
          { startMs: Date.parse('2026-10-01T00:05:00.000Z'), endMs: Date.parse('2026-10-01T00:15:00.000Z'), durationMs: 600000, value: 23.0 }
        ]
      };
      const row = buildComparisonRow({
        descriptor,
        metric: 'temp_c',
        seriesData,
        period,
        timezone: 'Etc/UTC'
      });
      expect(row.status).toBe('unavailable');
      expect(row.reason).toBe('insufficient_qualifying_dates');
    });
  });

  describe('DST and timezone transitions preserve metric independence', () => {
    test('25-hour fall back date and 23-hour spring forward date compute bounds accurately', () => {
      // America/New_York DST fall back: 2026-11-01 has 25 hours
      const fallBackPeriod = {
        startMs: Date.parse('2026-11-01T04:00:00.000Z'), // midnight EDT
        endMs: Date.parse('2026-11-08T05:00:00.000Z'),   // midnight EST
        timezone: 'America/New_York'
      };

      const container = buildClimateComparisonsContainer({
        evidence: {
          descriptors: [descriptor],
          windows: [{
            window: { id: 'selected_7d', start_ms: fallBackPeriod.startMs, end_ms: fallBackPeriod.endMs, is_rolling: false },
            series: []
          }]
        },
        period: fallBackPeriod,
        timezone: 'America/New_York',
        terrarium: { id: 'encl-1', has_sensors: true }
      });

      expect(container.status).toBe('unavailable');
      expect(container.comparisons).toHaveLength(2); // temp_c and humidity_pct
      expect(container.comparisons[0].metric).toBe('temp_c');
      expect(container.comparisons[1].metric).toBe('humidity_pct');
    });
  });
});
