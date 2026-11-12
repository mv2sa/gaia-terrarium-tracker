'use strict';

const {
  resolveTrendWindow,
  resolveComparisonTrendWindow,
  generateHourlyBucketSlots
} = require('../lib/trend-window.js');

describe('rolling 24-hour trend windows', () => {
  const NOW_ISO = '2026-06-19T15:30:00.000Z';

  test('explicit installation-local today and omitted date resolve the same exact rolling 24-hour window', () => {
    const expectedBounds = {
      start_at: '2026-06-18T15:30:00.000Z',
      end_at: '2026-06-19T15:30:00.000Z',
      duration_ms: 86400000
    };

    for (const date of [undefined, '2026-06-19']) {
      const window = resolveTrendWindow({
        range: '1d',
        ...(date === undefined ? {} : { date }),
        asOf: NOW_ISO,
        timezone: 'Etc/UTC'
      });

      expect(window).toMatchObject({
        mode: 'rolling_24h',
        is_rolling: true,
        selected_date: '2026-06-19',
        ...expectedBounds
      });
    }
  });

  test('rolling 24h preserves an exact midnight anchor and the installation-local date', () => {
    const midnight = resolveTrendWindow({
      range: '24h',
      date: '2026-06-19',
      asOf: '2026-06-19T00:00:00.000Z',
      timezone: 'Etc/UTC'
    });
    expect(midnight).toMatchObject({
      mode: 'rolling_24h',
      is_rolling: true,
      selected_date: '2026-06-19',
      start_at: '2026-06-18T00:00:00.000Z',
      end_at: '2026-06-19T00:00:00.000Z',
      duration_ms: 86400000
    });

    const justAfterUtcMidnight = resolveTrendWindow({
      range: '1d',
      date: '2026-06-18',
      asOf: '2026-06-19T01:00:00.000Z',
      timezone: 'America/New_York'
    });
    expect(justAfterUtcMidnight).toMatchObject({
      mode: 'rolling_24h',
      is_rolling: true,
      selected_date: '2026-06-18',
      start_at: '2026-06-18T01:00:00.000Z',
      end_at: '2026-06-19T01:00:00.000Z'
    });

    const utcDateButLocalFuture = resolveTrendWindow({
      range: '1d',
      date: '2026-06-19',
      asOf: '2026-06-19T01:00:00.000Z',
      timezone: 'America/New_York'
    });
    expect(utcDateButLocalFuture).toMatchObject({
      mode: 'calendar_day',
      is_rolling: false,
      selected_date: '2026-06-19',
      start_at: '2026-06-19T04:00:00.000Z',
      end_at: '2026-06-20T04:00:00.000Z'
    });
  });

  test.each([
    ['America/New_York', '2026-03-09T04:30:00.000Z', '2026-03-08T04:30:00.000Z', ['2026-03-07', '2026-03-08', '2026-03-09']],
    ['America/New_York', '2026-11-02T05:30:00.000Z', '2026-11-01T05:30:00.000Z', ['2026-11-01', '2026-11-02']],
    ['Australia/Lord_Howe', '2026-10-04T13:15:00.000Z', '2026-10-03T13:15:00.000Z', ['2026-10-03', '2026-10-04', '2026-10-05']],
    ['Australia/Lord_Howe', '2026-04-04T15:15:00.000Z', '2026-04-03T15:15:00.000Z', ['2026-04-04', '2026-04-05']]
  ])('rolling 24h remains elapsed-time exact across %s DST transition', (timezone, endAt, startAt, dates) => {
    const window = resolveTrendWindow({ range: '1d', asOf: endAt, timezone });
    expect(window).toMatchObject({
      mode: 'rolling_24h',
      is_rolling: true,
      start_at: startAt,
      end_at: endAt,
      duration_ms: 86400000,
      intersecting_dates: dates
    });
  });

  test('invalid explicit date stays invalid even when selecting the rolling range', () => {
    expect(() => resolveTrendWindow({
      range: '1d', date: '2026-02-30', asOf: '2026-06-19T12:00:00Z', timezone: 'Etc/UTC'
    })).toThrow('Trend date range is invalid.');
  });

  test('rolling current-window comparisons preserve configured day, week, month, and year offsets', () => {
    const current = resolveTrendWindow({
      range: '1d',
      date: '2026-06-19',
      asOf: NOW_ISO,
      timezone: 'Etc/UTC'
    });
    expect(current.comparison).toBeUndefined();

    expect(resolveComparisonTrendWindow(current, 'previous_day', 'Etc/UTC')).toMatchObject({
      offset: '-1d', start_at: '2026-06-17T15:30:00.000Z', end_at: '2026-06-18T15:30:00.000Z'
    });
    expect(resolveComparisonTrendWindow(current, 'previous_week', 'Etc/UTC')).toMatchObject({
      offset: '-1w', start_at: '2026-06-11T15:30:00.000Z', end_at: '2026-06-12T15:30:00.000Z'
    });
    expect(resolveComparisonTrendWindow(current, 'previous_month', 'Etc/UTC')).toMatchObject({
      offset: '-1mo', start_at: '2026-05-18T15:30:00.000Z', end_at: '2026-05-19T15:30:00.000Z'
    });
    expect(resolveComparisonTrendWindow(current, 'previous_year', 'Etc/UTC')).toMatchObject({
      offset: '-1y', start_at: '2025-06-18T15:30:00.000Z', end_at: '2025-06-19T15:30:00.000Z'
    });
  });

  test('minute and second anchors are retained through every 24-hour bucket slot', () => {
    const anchor = '2026-06-19T15:30:45.123Z';
    const window = resolveTrendWindow({ range: '1d', asOf: anchor, timezone: 'Etc/UTC' });
    const slots = generateHourlyBucketSlots(window);
    expect(window.start_at).toBe('2026-06-18T15:30:45.123Z');
    expect(window.end_at).toBe(anchor);
    expect(slots).toHaveLength(24);
    expect(slots[0].starts_at).toBe('2026-06-18T15:30:45.123Z');
    expect(slots[23].ends_at).toBe(anchor);
    expect(slots.every(slot => new Date(slot.starts_ms).getUTCMinutes() === 30 &&
      new Date(slot.starts_ms).getUTCSeconds() === 45 && new Date(slot.starts_ms).getUTCMilliseconds() === 123)).toBe(true);
    expect(slots.reduce((duration, slot) => duration + slot.ends_ms - slot.starts_ms, 0)).toBe(86400000);
  });
});
