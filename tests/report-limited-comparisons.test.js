'use strict';

const { buildComparisonRow } = require('../lib/report-changes-climate');
const { formatComparisonsTable } = require('../lib/report-changes-markdown');

describe('Bounded Keeper AI Limited-Time Comparisons', () => {
  const descriptorTemp = { series_id: 'probe-canopy', name: 'Canopy Temp' };
  const descriptorHumidity = { series_id: 'probe-canopy', name: 'Canopy Humidity' };

  function makeLineage(entries, unlineagedCount = 0) {
    return {
      entries: entries.map(e => ({
        tsMs: e.tsMs,
        producer_id: e.producer_id || 'prod-A',
        calibration_revision_id: e.calibration_revision_id || 'cal-1',
        available: e.available !== false,
        conflict: Boolean(e.conflict)
      })),
      unlineagedCount
    };
  }

  describe('Period boundaries, invalid periods, and partial date windows', () => {
    test('handles invalid periods gracefully via public buildComparisonRow', () => {
      for (const p of [null, { startMs: NaN, endMs: 1000 }, { startMs: 2000, endMs: 1000 }]) {
        const row = buildComparisonRow({ descriptor: descriptorTemp, metric: 'temp_c', seriesData: null, period: p });
        expect(row.expected_complete_dates).toBe(0);
        expect(row.supported_window_count).toBe(0);
        expect(row.comparison_basis).toBe('limited_windows');
        expect(row.coverage_limited).toBe(true);
        expect(row.status).toBe('unavailable');
      }
    });

    test('clips dates to authoritative report period and detects partial dates', () => {
      const period = {
        startMs: Date.parse('2026-10-01T12:00:00.000Z'),
        endMs: Date.parse('2026-10-03T00:00:00.000Z'),
        timezone: 'Etc/UTC'
      };
      const t1 = Date.parse('2026-10-01T14:00:00.000Z');
      const t2 = Date.parse('2026-10-02T10:00:00.000Z');
      const seriesData = {
        cadence: { available: true, cadence_ms: 60000 },
        supportedIntervals: [
          { startMs: t1, endMs: t1 + 3600000, value: 22.0 },
          { startMs: t2, endMs: t2 + 3600000, value: 25.0 }
        ],
        samples: [{ tsMs: t1, value: 22.0 }, { tsMs: t2, value: 25.0 }],
        _lineage: makeLineage([{ tsMs: t1 }, { tsMs: t2 }])
      };

      const row = buildComparisonRow({ descriptor: descriptorTemp, metric: 'temp_c', seriesData, period });
      expect(row.status).toBe('available');
      expect(row.comparison_basis).toBe('limited_windows');
      expect(row.coverage_limited).toBe(true);
      expect(row.expected_complete_dates).toBe(1);
      expect(row.comparable_complete_dates).toBe(1);
      expect(row.supported_window_count).toBe(2);

      expect(row.from).toMatchObject({
        date: '2026-10-01',
        partial_date: true,
        start_ms: period.startMs,
        end_ms: Date.parse('2026-10-02T00:00:00.000Z'),
        duration_ms: 43200000
      });
      expect(row.to).toMatchObject({
        date: '2026-10-02',
        partial_date: false,
        start_ms: Date.parse('2026-10-02T00:00:00.000Z'),
        end_ms: Date.parse('2026-10-03T00:00:00.000Z'),
        duration_ms: 86400000
      });
    });

    test('window returns null endpoint when intervals do not overlap window or no samples', () => {
      const period = {
        startMs: Date.parse('2026-10-01T12:00:00.000Z'),
        endMs: Date.parse('2026-10-02T12:00:00.000Z'),
        timezone: 'Etc/UTC'
      };

      // Intervals end before report period
      const seriesDataPast = {
        cadence: { available: true, cadence_ms: 60000 },
        supportedIntervals: [{ startMs: Date.parse('2026-09-30T00:00:00.000Z'), endMs: Date.parse('2026-09-30T10:00:00.000Z'), value: 20 }],
        samples: [{ tsMs: Date.parse('2026-09-30T00:00:00.000Z'), value: 20 }]
      };
      const rowPast = buildComparisonRow({ descriptor: descriptorTemp, metric: 'temp_c', seriesData: seriesDataPast, period });
      expect(rowPast.status).toBe('unavailable');
      expect(rowPast.supported_window_count).toBe(0);

      // Intervals overlap window but samples array is empty (n === 0)
      const seriesDataNoSamples = {
        cadence: { available: true, cadence_ms: 60000 },
        supportedIntervals: [{ startMs: period.startMs, endMs: period.startMs + 3600000, value: 20 }],
        samples: []
      };
      const rowNoSamples = buildComparisonRow({ descriptor: descriptorTemp, metric: 'temp_c', seriesData: seriesDataNoSamples, period });
      expect(rowNoSamples.status).toBe('unavailable');
      expect(rowNoSamples.supported_window_count).toBe(0);
    });
  });

  describe('Limited-time comparisons (<2 complete dates)', () => {
    const partialPeriod = {
      startMs: Date.parse('2026-10-01T12:00:00.000Z'),
      endMs: Date.parse('2026-10-02T12:00:00.000Z'),
      timezone: 'Etc/UTC'
    };
    const t1 = Date.parse('2026-10-01T14:00:00.000Z');
    const t2 = Date.parse('2026-10-02T06:00:00.000Z');

    test('calculates actual supported-time mean delta when >=2 distinct windows and continuous lineage', () => {
      const seriesData = {
        cadence: { available: true, cadence_ms: 60000 },
        supportedIntervals: [
          { startMs: t1, endMs: t1 + 3600000, value: 22.0 },
          { startMs: t2, endMs: t2 + 3600000, value: 25.5 }
        ],
        samples: [{ tsMs: t1, value: 22.0 }, { tsMs: t2, value: 25.5 }],
        _lineage: makeLineage([{ tsMs: t1 }, { tsMs: t2 }])
      };

      const row = buildComparisonRow({ descriptor: descriptorTemp, metric: 'temp_c', seriesData, period: partialPeriod });
      expect(row.status).toBe('available');
      expect(row.reason).toBeNull();
      expect(row.continuity).toBe('continuous');
      expect(row.comparison_basis).toBe('limited_windows');
      expect(row.coverage_limited).toBe(true);
      expect(row.supported_window_count).toBe(2);
      expect(row.limitations).toEqual(['limited_temporal_coverage', 'partial_date_window']);

      expect(row.from).toMatchObject({
        date: '2026-10-01',
        value: 22.0,
        partial_date: true,
        start_ms: partialPeriod.startMs,
        end_ms: Date.parse('2026-10-02T00:00:00.000Z')
      });
      expect(row.to).toMatchObject({
        date: '2026-10-02',
        value: 25.5,
        partial_date: true,
        start_ms: Date.parse('2026-10-02T00:00:00.000Z'),
        end_ms: partialPeriod.endMs
      });
      expect(row.delta).toBeCloseTo(3.5, 5);
    });

    test('retains endpoints but sets delta null when >=2 windows have series_changed lineage', () => {
      const seriesData = {
        cadence: { available: true, cadence_ms: 60000 },
        supportedIntervals: [
          { startMs: t1, endMs: t1 + 3600000, value: 22.0 },
          { startMs: t2, endMs: t2 + 3600000, value: 25.5 }
        ],
        samples: [{ tsMs: t1, value: 22.0 }, { tsMs: t2, value: 25.5 }],
        _lineage: makeLineage([{ tsMs: t1, producer_id: 'prod-A' }, { tsMs: t2, producer_id: 'prod-B-changed' }])
      };

      const row = buildComparisonRow({ descriptor: descriptorTemp, metric: 'temp_c', seriesData, period: partialPeriod });
      expect(row.status).toBe('unavailable');
      expect(row.reason).toBe('series_changed');
      expect(row.continuity).toBe('series_changed');
      expect(row.comparison_basis).toBe('limited_windows');
      expect(row.coverage_limited).toBe(true);
      expect(row.delta).toBeNull();
      expect(row.from).not.toBeNull();
      expect(row.to).not.toBeNull();
      expect(row.limitations).toContain('series_changed');
    });

    test('retains endpoints but sets delta null when >=2 windows have unknown lineage', () => {
      const seriesData = {
        cadence: { available: true, cadence_ms: 60000 },
        supportedIntervals: [
          { startMs: t1, endMs: t1 + 3600000, value: 22.0 },
          { startMs: t2, endMs: t2 + 3600000, value: 25.5 }
        ],
        samples: [{ tsMs: t1, value: 22.0 }, { tsMs: t2, value: 25.5 }],
        _lineage: makeLineage([{ tsMs: t1, available: false, conflict: true }], 1)
      };

      const row = buildComparisonRow({ descriptor: descriptorTemp, metric: 'temp_c', seriesData, period: partialPeriod });
      expect(row.status).toBe('unavailable');
      expect(row.reason).toBe('series_continuity_unavailable');
      expect(row.continuity).toBe('series_continuity_unavailable');
      expect(row.comparison_basis).toBe('limited_windows');
      expect(row.coverage_limited).toBe(true);
      expect(row.delta).toBeNull();
      expect(row.from).not.toBeNull();
      expect(row.to).not.toBeNull();
      expect(row.limitations).toContain('series_continuity_unavailable');
    });

    test('shows real endpoint and no invented delta when only 1 distinct window exists', () => {
      const intraDayPeriod = {
        startMs: Date.parse('2026-10-01T08:00:00.000Z'),
        endMs: Date.parse('2026-10-01T18:00:00.000Z'),
        timezone: 'Etc/UTC'
      };
      const t = Date.parse('2026-10-01T10:00:00.000Z');
      const seriesData = {
        cadence: { available: true, cadence_ms: 60000 },
        supportedIntervals: [{ startMs: t, endMs: t + 7200000, value: 23.4 }],
        samples: [{ tsMs: t, value: 23.4 }],
        _lineage: makeLineage([{ tsMs: t }])
      };

      const row = buildComparisonRow({ descriptor: descriptorTemp, metric: 'temp_c', seriesData, period: intraDayPeriod });
      expect(row.status).toBe('unavailable');
      expect(row.reason).toBe('insufficient_qualifying_dates');
      expect(row.comparison_basis).toBe('limited_windows');
      expect(row.coverage_limited).toBe(true);
      expect(row.supported_window_count).toBe(1);
      expect(row.delta).toBeNull();
      expect(row.to).toBeNull();
      expect(row.from).toMatchObject({
        date: '2026-10-01',
        value: 23.4,
        partial_date: true,
        start_ms: intraDayPeriod.startMs,
        end_ms: intraDayPeriod.endMs
      });
      expect(row.limitations).toEqual(['limited_temporal_coverage', 'partial_date_window', 'insufficient_qualifying_dates']);
    });

    test('handles single qualifying window with series_changed or continuity_unavailable', () => {
      const intraDayPeriod = {
        startMs: Date.parse('2026-10-01T08:00:00.000Z'),
        endMs: Date.parse('2026-10-01T18:00:00.000Z'),
        timezone: 'Etc/UTC'
      };
      const tA = Date.parse('2026-10-01T10:00:00.000Z');
      const tB = Date.parse('2026-10-01T12:00:00.000Z');

      // Changed inside single window
      const seriesChanged = {
        cadence: { available: true, cadence_ms: 60000 },
        supportedIntervals: [
          { startMs: tA, endMs: tA + 3600000, value: 23.4 },
          { startMs: tB, endMs: tB + 3600000, value: 24.0 }
        ],
        samples: [{ tsMs: tA, value: 23.4 }, { tsMs: tB, value: 24.0 }],
        _lineage: makeLineage([{ tsMs: tA, producer_id: 'p1' }, { tsMs: tB, producer_id: 'p2' }])
      };
      const rowChanged = buildComparisonRow({ descriptor: descriptorTemp, metric: 'temp_c', seriesData: seriesChanged, period: intraDayPeriod });
      expect(rowChanged.status).toBe('unavailable');
      expect(rowChanged.reason).toBe('series_changed');
      expect(rowChanged.limitations).toContain('series_changed');

      // Unavailable inside single window
      const seriesUnavail = {
        cadence: { available: true, cadence_ms: 60000 },
        supportedIntervals: [{ startMs: tA, endMs: tA + 3600000, value: 23.4 }],
        samples: [{ tsMs: tA, value: 23.4 }],
        _lineage: makeLineage([{ tsMs: tA, calibration_revision_id: null, available: false }], 1)
      };
      const rowUnavail = buildComparisonRow({ descriptor: descriptorTemp, metric: 'temp_c', seriesData: seriesUnavail, period: intraDayPeriod });
      expect(rowUnavail.status).toBe('unavailable');
      expect(rowUnavail.reason).toBe('insufficient_qualifying_dates');
      expect(rowUnavail.limitations).toContain('series_continuity_unavailable');
    });

    test('missing seriesData or cadence unavailable with short period sets comparison_basis=limited_windows', () => {
      const shortPeriod = {
        startMs: Date.parse('2026-10-01T12:00:00.000Z'),
        endMs: Date.parse('2026-10-02T12:00:00.000Z'),
        timezone: 'Etc/UTC'
      };

      const rowNoSeries = buildComparisonRow({ descriptor: descriptorTemp, metric: 'temp_c', seriesData: null, period: shortPeriod });
      expect(rowNoSeries.comparison_basis).toBe('limited_windows');
      expect(rowNoSeries.coverage_limited).toBe(true);

      const rowNoCadence = buildComparisonRow({ descriptor: descriptorTemp, metric: 'temp_c', seriesData: { cadence: { available: false } }, period: shortPeriod });
      expect(rowNoCadence.comparison_basis).toBe('limited_windows');
      expect(rowNoCadence.coverage_limited).toBe(true);
    });

    test('covers from.partial_date false and to.partial_date true, and vice versa', () => {
      // Day 1 complete, Day 2 partial
      const periodDay1Complete = {
        startMs: Date.parse('2026-10-01T00:00:00.000Z'),
        endMs: Date.parse('2026-10-02T12:00:00.000Z'),
        timezone: 'Etc/UTC'
      };
      const s1 = {
        cadence: { available: true, cadence_ms: 60000 },
        supportedIntervals: [
          { startMs: Date.parse('2026-10-01T10:00:00.000Z'), endMs: Date.parse('2026-10-01T14:00:00.000Z'), value: 21 },
          { startMs: Date.parse('2026-10-02T06:00:00.000Z'), endMs: Date.parse('2026-10-02T10:00:00.000Z'), value: 24 }
        ],
        samples: [{ tsMs: Date.parse('2026-10-01T10:00:00.000Z'), value: 21 }, { tsMs: Date.parse('2026-10-02T06:00:00.000Z'), value: 24 }],
        _lineage: makeLineage([{ tsMs: Date.parse('2026-10-01T10:00:00.000Z') }, { tsMs: Date.parse('2026-10-02T06:00:00.000Z') }])
      };
      const row1 = buildComparisonRow({ descriptor: descriptorTemp, metric: 'temp_c', seriesData: s1, period: periodDay1Complete });
      expect(row1.from.partial_date).toBe(false);
      expect(row1.to.partial_date).toBe(true);

      // Day 1 partial, Day 2 complete
      const periodDay2Complete = {
        startMs: Date.parse('2026-10-01T12:00:00.000Z'),
        endMs: Date.parse('2026-10-03T00:00:00.000Z'),
        timezone: 'Etc/UTC'
      };
      const s2 = {
        cadence: { available: true, cadence_ms: 60000 },
        supportedIntervals: [
          { startMs: Date.parse('2026-10-01T14:00:00.000Z'), endMs: Date.parse('2026-10-01T18:00:00.000Z'), value: 21 },
          { startMs: Date.parse('2026-10-02T10:00:00.000Z'), endMs: Date.parse('2026-10-02T14:00:00.000Z'), value: 24 }
        ],
        samples: [{ tsMs: Date.parse('2026-10-01T14:00:00.000Z'), value: 21 }, { tsMs: Date.parse('2026-10-02T10:00:00.000Z'), value: 24 }],
        _lineage: makeLineage([{ tsMs: Date.parse('2026-10-01T14:00:00.000Z') }, { tsMs: Date.parse('2026-10-02T10:00:00.000Z') }])
      };
      const row2 = buildComparisonRow({ descriptor: descriptorTemp, metric: 'temp_c', seriesData: s2, period: periodDay2Complete });
      expect(row2.from.partial_date).toBe(true);
      expect(row2.to.partial_date).toBe(false);
    });
  });

  describe('Lower-covered complete-date regression & strengthened coverage_limited', () => {
    test('discloses limited coverage on complete dates when endpoint has sparse measurement', () => {
      const period = {
        startMs: Date.parse('2026-10-01T00:00:00.000Z'),
        endMs: Date.parse('2026-10-08T00:00:00.000Z'),
        timezone: 'Etc/UTC'
      };
      const day1Start = period.startMs;
      const day7Start = period.startMs + 6 * 86400000;

      // Day 1 has only 1 hour supported out of 24h (< 100% coverage)
      // Day 7 has 24 hours supported (100% coverage)
      const seriesData = {
        cadence: { available: true, cadence_ms: 60000 },
        supportedIntervals: [
          { startMs: day1Start, endMs: day1Start + 3600000, value: 21.0 },
          { startMs: day7Start, endMs: day7Start + 86400000, value: 25.0 }
        ],
        samples: [{ tsMs: day1Start, value: 21.0 }, { tsMs: day7Start, value: 25.0 }],
        _lineage: makeLineage([{ tsMs: day1Start }, { tsMs: day7Start }])
      };

      const row = buildComparisonRow({ descriptor: descriptorTemp, metric: 'temp_c', seriesData, period });
      expect(row.comparison_basis).toBe('complete_dates');
      expect(row.expected_complete_dates).toBe(7);
      expect(row.comparable_complete_dates).toBe(2);
      expect(row.from.partial_date).toBe(false);
      expect(row.to.partial_date).toBe(false);

      // coverage_limited is TRUE because Day 1 is sparse (<100% coverage)
      expect(row.from.coverage_pct).toBeCloseTo(4.166, 2);
      expect(row.coverage_limited).toBe(true);
      expect(row.limitations).toContain('limited_temporal_coverage');
      expect(row.status).toBe('available');
      expect(row.delta).toBe(4.0);

      const table = formatComparisonsTable([row], { temperatureUnit: 'c' });
      expect(table).toContain('Available (limited coverage)');
      expect(table).toContain('> Note: Limited temporal coverage means measurements cover only part');
    });

    test('retains coverage_limited=false when both complete dates have 100% temporal coverage', () => {
      const period = {
        startMs: Date.parse('2026-10-01T00:00:00.000Z'),
        endMs: Date.parse('2026-10-03T00:00:00.000Z'),
        timezone: 'Etc/UTC'
      };
      const day1Start = period.startMs;
      const day7Start = period.startMs + 86400000;

      const seriesDataFull = {
        cadence: { available: true, cadence_ms: 60000 },
        supportedIntervals: [
          { startMs: day1Start, endMs: day1Start + 86400000, value: 21.0 },
          { startMs: day7Start, endMs: day7Start + 86400000, value: 25.0 }
        ],
        samples: [{ tsMs: day1Start, value: 21.0 }, { tsMs: day7Start, value: 25.0 }],
        _lineage: makeLineage([{ tsMs: day1Start }, { tsMs: day7Start }])
      };

      const row = buildComparisonRow({ descriptor: descriptorTemp, metric: 'temp_c', seriesData: seriesDataFull, period });
      expect(row.comparison_basis).toBe('complete_dates');
      expect(row.coverage_limited).toBe(false);
      expect(row.limitations).toEqual([]);
      expect(row.status).toBe('available');

      const table = formatComparisonsTable([row], { temperatureUnit: 'c' });
      expect(table).toContain('Available');
      expect(table).not.toContain('Available (limited coverage)');
    });

    test('ignores an unused partially covered report-end date for complete-date comparisons', () => {
      const period = {
        startMs: Date.parse('2026-10-01T00:00:00.000Z'),
        endMs: Date.parse('2026-10-03T12:00:00.000Z'),
        timezone: 'Etc/UTC'
      };
      const day1 = period.startMs;
      const day2 = day1 + 86400000;
      const day3 = day2 + 86400000;
      const seriesData = {
        cadence: { available: true, cadence_ms: 60000 },
        supportedIntervals: [
          { startMs: day1, endMs: day2, value: 20 },
          { startMs: day2, endMs: day3, value: 21 },
          { startMs: day3, endMs: period.endMs, value: 22 }
        ],
        samples: [
          { tsMs: day1, value: 20 },
          { tsMs: day2, value: 21 },
          { tsMs: day3, value: 22 }
        ],
        _lineage: makeLineage([{ tsMs: day1 }, { tsMs: day2 }])
      };

      const row = buildComparisonRow({ descriptor: descriptorTemp, metric: 'temp_c', seriesData, period });

      expect(row.comparison_basis).toBe('complete_dates');
      expect(row.from.date).toBe('2026-10-01');
      expect(row.to.date).toBe('2026-10-02');
      expect(row.from.coverage_pct).toBe(100);
      expect(row.to.coverage_pct).toBe(100);
      expect(row.coverage_limited).toBe(false);
      expect(row.limitations).toEqual([]);
    });
  });

  describe('DST Transitions: Spring forward and Fall back', () => {
    test('DST Spring transition (23-hour day in America/New_York on 2026-03-08)', () => {
      // America/New_York Spring Forward 2026: Sunday, March 8 2026 has 23 hours (82,800,000 ms)
      const period = {
        startMs: Date.parse('2026-03-08T05:00:00.000Z'),
        endMs: Date.parse('2026-03-10T04:00:00.000Z'),
        timezone: 'America/New_York'
      };
      const t1 = Date.parse('2026-03-08T06:00:00.000Z');
      const t2 = Date.parse('2026-03-09T06:00:00.000Z');
      const seriesData = {
        cadence: { available: true, cadence_ms: 60000 },
        supportedIntervals: [
          { startMs: t1, endMs: t1 + 3600000, value: 20.0 },
          { startMs: t2, endMs: t2 + 3600000, value: 23.0 }
        ],
        samples: [{ tsMs: t1, value: 20.0 }, { tsMs: t2, value: 23.0 }],
        _lineage: makeLineage([{ tsMs: t1 }, { tsMs: t2 }])
      };

      const row = buildComparisonRow({ descriptor: descriptorTemp, metric: 'temp_c', seriesData, period, timezone: 'America/New_York' });
      expect(row.comparison_basis).toBe('complete_dates');
      expect(row.expected_complete_dates).toBe(2);
      expect(row.comparable_complete_dates).toBe(2);
      expect(row.from.duration_ms).toBe(82800000); // 23 hours, not 24!
      expect(row.from.partial_date).toBe(false);
      expect(row.to.duration_ms).toBe(86400000);
      expect(row.to.partial_date).toBe(false);
    });

    test('DST Fall back transition (25-hour day in America/New_York on 2026-11-01)', () => {
      const period = {
        startMs: Date.parse('2026-11-01T04:00:00.000Z'),
        endMs: Date.parse('2026-11-03T05:00:00.000Z'),
        timezone: 'America/New_York'
      };
      const t1 = Date.parse('2026-11-01T06:00:00.000Z');
      const t2 = Date.parse('2026-11-02T06:00:00.000Z');
      const seriesData = {
        cadence: { available: true, cadence_ms: 60000 },
        supportedIntervals: [
          { startMs: t1, endMs: t1 + 3600000, value: 20.0 },
          { startMs: t2, endMs: t2 + 3600000, value: 22.0 }
        ],
        samples: [{ tsMs: t1, value: 20.0 }, { tsMs: t2, value: 22.0 }],
        _lineage: makeLineage([{ tsMs: t1 }, { tsMs: t2 }])
      };

      const row = buildComparisonRow({ descriptor: descriptorTemp, metric: 'temp_c', seriesData, period, timezone: 'America/New_York' });
      expect(row.from.duration_ms).toBe(90000000); // 25 hours
      expect(row.from.partial_date).toBe(false);
      expect(row.to.duration_ms).toBe(86400000);
    });
  });

  describe('Predecessor carry & Lineage extraction via public buildComparisonRow', () => {
    test('carries predecessor matching first interval value', () => {
      const period = {
        startMs: Date.parse('2026-10-01T12:00:00.000Z'),
        endMs: Date.parse('2026-10-02T12:00:00.000Z'),
        timezone: 'Etc/UTC'
      };
      const predMs = Date.parse('2026-10-01T11:55:00.000Z');
      const t1 = Date.parse('2026-10-01T13:00:00.000Z');
      const t2 = Date.parse('2026-10-02T08:00:00.000Z');

      const seriesData = {
        cadence: { available: true, cadence_ms: 60000 },
        predecessor: { tsMs: predMs, value: 20.0, lineage: { producer_id: 'prod-A', calibration_revision_id: 'cal-1' } },
        supportedIntervals: [
          { startMs: period.startMs, endMs: t1, value: 20.0 },
          { startMs: t2, endMs: t2 + 3600000, value: 25.0 }
        ],
        samples: [
          { tsMs: t1, value: 20.0, lineage: { producer_id: 'prod-A', calibration_revision_id: 'cal-1' } },
          { tsMs: t2, value: 25.0, lineage: { producer_id: 'prod-A', calibration_revision_id: 'cal-1' } }
        ]
      };

      const row = buildComparisonRow({ descriptor: descriptorTemp, metric: 'temp_c', seriesData, period });
      expect(row.status).toBe('available');
      expect(row.continuity).toBe('continuous');
      expect(row.from.start_ms).toBe(period.startMs);
    });

    test('ignores predecessor when value does not match first interval or tsMs is late', () => {
      const period = {
        startMs: Date.parse('2026-10-01T12:00:00.000Z'),
        endMs: Date.parse('2026-10-02T12:00:00.000Z'),
        timezone: 'Etc/UTC'
      };

      // Predecessor value does not match
      const sDiff = {
        cadence: { available: true, cadence_ms: 60000 },
        predecessor: { tsMs: period.startMs - 5000, value: 99.0 },
        supportedIntervals: [{ startMs: period.startMs + 1000, endMs: period.startMs + 5000, value: 20.0 }],
        samples: [{ tsMs: period.startMs + 1000, value: 20.0 }]
      };
      expect(buildComparisonRow({ descriptor: descriptorTemp, metric: 'temp_c', seriesData: sDiff, period }).status).toBe('unavailable');

      // Predecessor tsMs >= first interval endMs
      const sLate = {
        cadence: { available: true, cadence_ms: 60000 },
        predecessor: { tsMs: period.startMs + 10000, value: 20.0 },
        supportedIntervals: [{ startMs: period.startMs + 1000, endMs: period.startMs + 5000, value: 20.0 }],
        samples: [{ tsMs: period.startMs + 1000, value: 20.0 }]
      };
      expect(buildComparisonRow({ descriptor: descriptorTemp, metric: 'temp_c', seriesData: sLate, period }).status).toBe('unavailable');

      // Predecessor present but supportedIntervals empty
      const sEmpty = {
        cadence: { available: true, cadence_ms: 60000 },
        predecessor: { tsMs: 1000, value: 20.0 },
        supportedIntervals: [],
        samples: []
      };
      expect(buildComparisonRow({ descriptor: descriptorTemp, metric: 'temp_c', seriesData: sEmpty, period }).supported_window_count).toBe(0);

      // Predecessor tsMs is NaN
      const sNaN = {
        cadence: { available: true, cadence_ms: 60000 },
        predecessor: { tsMs: NaN },
        supportedIntervals: [],
        samples: []
      };
      expect(buildComparisonRow({ descriptor: descriptorTemp, metric: 'temp_c', seriesData: sNaN, period }).supported_window_count).toBe(0);
    });

    test('extracts lineage from predecessor when samples have no lineage but predecessor does', () => {
      const period = {
        startMs: Date.parse('2026-10-01T08:00:00.000Z'),
        endMs: Date.parse('2026-10-01T18:00:00.000Z'),
        timezone: 'Etc/UTC'
      };
      const seriesData = {
        cadence: { available: true, cadence_ms: 60000 },
        predecessor: { tsMs: period.startMs, value: 20.0, lineage: { producer_id: 'prod-P', calibration_revision_id: 'cal-P' } },
        supportedIntervals: [{ startMs: period.startMs + 1000, endMs: period.startMs + 5000, value: 20.0 }],
        samples: [{ tsMs: period.startMs + 1000, value: 20.0 }]
      };
      expect(buildComparisonRow({ descriptor: descriptorTemp, metric: 'temp_c', seriesData, period }).continuity).toBe('series_continuity_unavailable');
    });

    test('handles seriesData without samples or with non-lineaged samples', () => {
      const period = {
        startMs: Date.parse('2026-10-01T08:00:00.000Z'),
        endMs: Date.parse('2026-10-01T18:00:00.000Z'),
        timezone: 'Etc/UTC'
      };
      const seriesData = {
        cadence: { available: true, cadence_ms: 60000 },
        supportedIntervals: [{ startMs: period.startMs + 1000, endMs: period.startMs + 5000, value: 20.0 }],
        samples: [{ tsMs: period.startMs + 1000, value: 20.0 }]
      };
      expect(buildComparisonRow({ descriptor: descriptorTemp, metric: 'temp_c', seriesData, period }).continuity).toBe('series_continuity_unavailable');
    });
  });

  describe('Markdown rendering of actual ISO window bounds for partial windows', () => {
    test('renders actual start/end ISO window bounds for partial windows', () => {
      const comparisons = [
        {
          series_id: 'probe-1',
          name: 'Basking Probe',
          metric: 'temp_c',
          continuity: 'continuous',
          expected_complete_dates: 0,
          comparable_complete_dates: 0,
          comparison_basis: 'limited_windows',
          coverage_limited: true,
          limitations: ['limited_temporal_coverage', 'partial_date_window'],
          from: {
            date: '2026-10-01',
            value: 24.0,
            n: 60,
            coverage_pct: 100,
            supported_ms: 36000000,
            duration_ms: 36000000,
            start_ms: Date.parse('2026-10-01T12:00:00.000Z'),
            end_ms: Date.parse('2026-10-02T00:00:00.000Z'),
            partial_date: true
          },
          to: {
            date: '2026-10-02',
            value: 26.0,
            n: 60,
            coverage_pct: 100,
            supported_ms: 36000000,
            duration_ms: 36000000,
            start_ms: Date.parse('2026-10-02T00:00:00.000Z'),
            end_ms: Date.parse('2026-10-02T12:00:00.000Z'),
            partial_date: true
          },
          delta: 2.0,
          status: 'available'
        }
      ];

      const md = formatComparisonsTable(comparisons, { temperatureUnit: 'c' });
      // Must show actual start/end window bounds in ISO format
      expect(md).toContain('2026-10-01 (2026-10-01T12:00:00.000Z to 2026-10-02T00:00:00.000Z)');
      expect(md).toContain('2026-10-02 (2026-10-02T00:00:00.000Z to 2026-10-02T12:00:00.000Z)');
      expect(md).toContain('24 °C (n=60, 100% cov, 10 h/10 h)');
      expect(md).toContain('26 °C (n=60, 100% cov, 10 h/10 h)');
      expect(md).toContain('+2 °C');
      expect(md).toContain('Available (limited coverage)');
      expect(md).toContain('> Note: Limited temporal coverage means measurements cover only part of the report period, or date windows are clipped or sparsely measured.');
    });

    test('renders limited endpoints and visible coverage limitation even when delta is unavailable', () => {
      const comparisons = [
        {
          series_id: 'probe-1',
          name: 'Basking Probe',
          metric: 'temp_c',
          continuity: 'series_changed',
          expected_complete_dates: 0,
          comparable_complete_dates: 0,
          comparison_basis: 'limited_windows',
          coverage_limited: true,
          limitations: ['limited_temporal_coverage', 'series_changed', 'partial_date_window'],
          from: {
            date: '2026-10-01',
            value: 24.0,
            n: 60,
            coverage_pct: 100,
            supported_ms: 36000000,
            duration_ms: 36000000,
            start_ms: Date.parse('2026-10-01T12:00:00.000Z'),
            end_ms: Date.parse('2026-10-02T00:00:00.000Z'),
            partial_date: true
          },
          to: {
            date: '2026-10-02',
            value: 26.0,
            n: 60,
            coverage_pct: 100,
            supported_ms: 36000000,
            duration_ms: 36000000,
            start_ms: Date.parse('2026-10-02T00:00:00.000Z'),
            end_ms: Date.parse('2026-10-02T12:00:00.000Z'),
            partial_date: true
          },
          delta: null,
          status: 'unavailable',
          reason: 'series_changed'
        }
      ];

      const md = formatComparisonsTable(comparisons, { temperatureUnit: 'c' });
      expect(md).toContain('2026-10-01 (2026-10-01T12:00:00.000Z to 2026-10-02T00:00:00.000Z)');
      expect(md).toContain('2026-10-02 (2026-10-02T00:00:00.000Z to 2026-10-02T12:00:00.000Z)');
      expect(md).toContain('—');
      expect(md).toContain('Unavailable (series_changed, limited coverage)');
      expect(md).toContain('> Note: Limited temporal coverage means measurements cover only part');
    });

    test('renders single qualifying window with partial date bounds and no invented delta', () => {
      const comparisons = [
        {
          series_id: 'probe-1',
          name: 'Basking Probe',
          metric: 'temp_c',
          continuity: 'continuous',
          expected_complete_dates: 0,
          comparable_complete_dates: 0,
          comparison_basis: 'limited_windows',
          coverage_limited: true,
          limitations: ['limited_temporal_coverage', 'insufficient_qualifying_dates', 'partial_date_window'],
          from: {
            date: '2026-10-01',
            value: 24.0,
            n: 60,
            coverage_pct: 100,
            supported_ms: 36000000,
            duration_ms: 36000000,
            start_ms: Date.parse('2026-10-01T10:00:00.000Z'),
            end_ms: Date.parse('2026-10-01T20:00:00.000Z'),
            partial_date: true
          },
          to: null,
          delta: null,
          status: 'unavailable',
          reason: 'insufficient_qualifying_dates'
        }
      ];

      const md = formatComparisonsTable(comparisons, { temperatureUnit: 'c' });
      expect(md).toContain('2026-10-01 (2026-10-01T10:00:00.000Z to 2026-10-01T20:00:00.000Z)');
      expect(md).toContain('24 °C (n=60, 100% cov, 10 h/10 h)');
      expect(md).toContain('| — | — | — | Unavailable (insufficient_qualifying_dates, limited coverage) |');
      expect(md).toContain('> Note: Limited temporal coverage means measurements cover only part');
    });

    test('falls back to (partial) when start_ms or end_ms are non-finite', () => {
      const comparisons = [
        {
          series_id: 'p1',
          metric: 'temp_c',
          from: { date: '2026-10-01', partial_date: true, start_ms: NaN, end_ms: NaN }
        }
      ];
      const md = formatComparisonsTable(comparisons);
      expect(md).toContain('2026-10-01 (partial)');
    });
  });
});
