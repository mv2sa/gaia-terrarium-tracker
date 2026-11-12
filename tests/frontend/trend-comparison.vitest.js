import { describe, expect, it } from 'vitest';
import {
  addLocalDays,
  comparisonEndDate,
  comparisonBucketForCurrentBucket,
  comparisonLookupKeyForCurrentBucket,
  comparisonSeriesForBuckets,
  comparisonWindow,
  formatLocalDateValue,
  localDayDiff,
  localMonthDiff,
  parseLocalDate,
  startOfLocalWeek,
  subtractCalendarMonths,
  trendComparisonCompactLabel,
  trendComparisonOffset,
  trendWindowStartDate
} from '../../public/app/features/trend-comparison.js';

describe('features/trend-comparison', () => {
  it('builds current and comparison request URLs for observation and sensor trends', () => {
    expect(formatLocalDateValue(parseLocalDate('2026-07-05'))).toBe('2026-07-05');
    expect(parseLocalDate('bad')).toBeNull();
    expect(formatLocalDateValue(null)).toBe('');
    expect(formatLocalDateValue(new Date('bad'))).toBe('');
    expect(formatLocalDateValue(addLocalDays(parseLocalDate('2026-07-05'), -1))).toBe('2026-07-04');
    expect(formatLocalDateValue(subtractCalendarMonths(parseLocalDate('2026-03-31'), 1))).toBe('2026-02-28');
    expect(formatLocalDateValue(startOfLocalWeek(parseLocalDate('2026-07-08')))).toBe('2026-07-05');
    expect(startOfLocalWeek(null)).toBeNull();
    expect(localDayDiff(parseLocalDate('2026-07-01'), parseLocalDate('2026-07-05'))).toBe(4);
    expect(localDayDiff(null, parseLocalDate('2026-07-05'))).toBeNull();
    expect(localMonthDiff(parseLocalDate('2025-12-01'), parseLocalDate('2026-03-01'))).toBe(3);
    expect(localMonthDiff(null, parseLocalDate('2026-03-01'))).toBeNull();
    expect(trendWindowStartDate('2026-07-05', '30d')).toBe('2026-06-06');
    expect(comparisonEndDate('2026-03-31', 'previous_month')).toBe('2026-02-28');
    expect(comparisonWindow('2026-03-31', '7d', 'previous_month')).toEqual({ startDate: '2026-02-25', endDate: '2026-03-03' });
    expect(comparisonWindow('bad', '7d', 'previous_month')).toBeNull();
    expect(comparisonWindow('2026-07-05', '7d', 'none')).toBeNull();
    expect(comparisonEndDate('bad', 'previous_day')).toBe('');
    expect(comparisonEndDate('2026-07-05', 'unknown')).toBe('');

  });

  it('aligns sparse comparison buckets by shifted keys without sliding values', () => {
    expect(comparisonLookupKeyForCurrentBucket({ date: '08:00' }, 'previous_day')).toBe('08:00');
    expect(comparisonLookupKeyForCurrentBucket({ label: '2026-07-05 08:00' }, 'previous_day')).toBe('2026-07-04 08:00');
    expect(comparisonLookupKeyForCurrentBucket({ date: '2026-07-05' }, 'previous_week')).toBe('2026-06-28');
    expect(comparisonLookupKeyForCurrentBucket({ label: '2026-03' }, { key: 'previous_year', aggregation: 'monthly averages', currentStartDate: '2026-01-15', startDate: '2025-01-15' })).toBe('2025-03');
    expect(comparisonLookupKeyForCurrentBucket({ label: 'custom' }, 'previous_day')).toBe('custom');
    expect(comparisonLookupKeyForCurrentBucket(
      { label: '2026-01-11' },
      { key: 'previous_month', aggregation: 'weekly averages', currentStartDate: '2026-01-01', startDate: '2025-12-01' }
    )).toBe('2025-12-14');

    expect(trendComparisonOffset('previous_day')).toBe('-1d');
    expect(trendComparisonOffset('previous_week')).toBe('-1w');
    expect(trendComparisonOffset('previous_month')).toBe('-1mo');
    expect(trendComparisonOffset('previous_3_months')).toBe('-3mo');
    expect(trendComparisonOffset('previous_6_months')).toBe('-6mo');
    expect(trendComparisonOffset('previous_year')).toBe('-1y');
    expect(trendComparisonOffset('previous_2_years')).toBe('-2y');
    expect(trendComparisonOffset('none')).toBe('');
    expect(trendComparisonOffset('unknown')).toBe('');
    expect(trendComparisonCompactLabel('previous_month', 'Green %')).toBe('-1mo Green %');
    expect(trendComparisonCompactLabel('none', 'Green %')).toBe('Green %');

    const series = comparisonSeriesForBuckets(
      [{ date: '2026-03-28' }, { date: '2026-03-29' }],
      { label: 'Previous month', key: 'previous_month', currentStartDate: '2026-03-25', startDate: '2026-02-25', buckets: [{ date: '2026-02-28', value: 2 }] },
      'Green %',
      bucket => bucket.value,
      '#a3b8a3',
      { parentSeriesKey: 'green' }
    );

    expect(series[0]).toMatchObject({
      label: 'Previous month: Green %',
      compactLabel: '-1mo Green %',
      data: [2, null],
      borderColor: '#a3b8a3',
      backgroundColor: 'transparent',
      pointBackgroundColor: 'transparent',
      pointBorderColor: '#a3b8a3',
      borderWidth: 2,
      borderDash: [6, 4],
      comparison: true,
      stack: 'compare:green',
      seriesKey: 'compare:green',
      comparisonParentSeriesKey: 'green'
    });
    expect(comparisonBucketForCurrentBucket({ label: 'Previous week', key: 'previous_week', buckets: [{ date: '2026-06-28', value: 2 }] }, { date: '2026-07-05' }))
      .toMatchObject({ date: '2026-06-28', value: 2 });
    expect(comparisonBucketForCurrentBucket(null, { date: '2026-07-05' })).toBeNull();
    expect(comparisonSeriesForBuckets([{ date: 'x' }], null, 'x', () => 1, '#fff')).toEqual([]);
    expect(comparisonSeriesForBuckets([{ date: 'x' }], { label: 'Empty', buckets: [] }, 'x', () => 1, '#fff')).toEqual([]);
    expect(comparisonSeriesForBuckets([{ date: 'x' }], { label: 'Missing', buckets: [{}] }, 'x', () => null, '#fff')).toEqual([]);
  });

  it('aligns nested comparison buckets by window_offset_ms across rolling 24h windows', () => {
    const currentBuckets = [
      { window_offset_ms: 0, local_date: '2026-06-18', local_time: '14:30', avg_green: 80 },
      { window_offset_ms: 3600000, local_date: '2026-06-18', local_time: '15:30', avg_green: 82 }
    ];
    const comparison = {
      label: 'Previous day',
      key: 'previous_day',
      buckets: [
        { window_offset_ms: 0, local_date: '2026-06-17', local_time: '14:30', avg_green: 70 },
        { window_offset_ms: 3600000, local_date: '2026-06-17', local_time: '15:30', avg_green: 72 }
      ]
    };

    const series = comparisonSeriesForBuckets(currentBuckets, comparison, 'Green %', b => b.avg_green, '#a3b8a3');
    expect(series).toHaveLength(1);
    expect(series[0].data).toEqual([70, 72]);
    expect(series[0].compactLabel).toBe('-1d Green %');
  });

  it('keeps independent rolling gaps at their offsets rather than matching clock labels or array positions', () => {
    const currentBuckets = [0, 1, 2, 3].map(index => ({
      label: `2026-11-01 ${['00', '01', '01', '02'][index]}:37`,
      window_offset_ms: index * 3600000,
      value: index === 1 ? null : 80 + index
    }));
    const comparison = {
      key: 'previous_day', label: 'Previous day',
      buckets: [
        { label: '2026-10-31 03:37', window_offset_ms: 3 * 3600000, value: null },
        { label: '2026-10-31 02:37', window_offset_ms: 2 * 3600000, value: 72 },
        { label: '2026-10-31 00:37', window_offset_ms: 0, value: 70 },
        { label: '2026-10-31 01:37', window_offset_ms: 3600000, value: 71 }
      ]
    };

    const [series] = comparisonSeriesForBuckets(currentBuckets, comparison, 'Temperature', bucket => bucket.value, '#a3b8a3');
    expect(series.data).toEqual([70, 71, 72, null]);
    expect(currentBuckets.map(bucket => bucket.value)).toEqual([80, null, 82, 83]);
    expect(comparisonBucketForCurrentBucket(comparison, currentBuckets[1])).toBe(comparison.buckets[3]);
    expect(comparisonBucketForCurrentBucket(comparison, currentBuckets[2])).toBe(comparison.buckets[1]);
    expect(series).toMatchObject({ comparison: true, fill: false, borderDash: [6, 4], compactLabel: '-1d Temperature' });
  });
});
