import { describe, expect, it } from 'vitest';
import {
  formatTrendBucketLabel,
  sensorEventTotals,
  sensorMetaText,
  trendLabels,
  trendTooltipTitle
} from '../../public/app/features/trends/view-model.js';

describe('trends view model', () => {
  it('formats sensor chart metadata with Trailing 24 hours for rolling and Calendar day for history', () => {
    const rollingSensorMeta = sensorMetaText(
      { window: { mode: 'rolling_24h', is_rolling: true } },
      { usable_rows: 24, source_policy: 'server_sensor_authority' },
      '1d'
    );
    expect(rollingSensorMeta).toBe('Trailing 24 hours · hourly averages · 24 usable rows · server authority');

    const historySensorMeta = sensorMetaText(
      { window: { mode: 'calendar_day', is_rolling: false } },
      { usable_rows: 24, source_policy: 'restored_sensor_cache' },
      '1d'
    );
    expect(historySensorMeta).toBe('Calendar day · hourly averages · 24 usable rows · restored local cache');
  });

  it('formats compact axis labels with date transition at midnight and offset for repeated hours', () => {
    const buckets = [
      { local_date: '2026-06-18', local_time: '23:00', local_hour: 23, repeated_hour: false },
      { local_date: '2026-06-19', local_time: '00:00', local_hour: 0, local_minute: 0, repeated_hour: false },
      { local_date: '2026-06-19', local_time: '01:00', local_hour: 1, repeated_hour: true, utc_offset: '-04:00' },
      { local_date: '2026-06-19', local_time: '01:00', local_hour: 1, repeated_hour: true, utc_offset: '-05:00' }
    ];

    const labels = trendLabels(buckets);
    expect(labels[0]).toBe('11:00 PM');
    expect(labels[1]).toContain('Jun 19 12:00 AM');
    expect(labels[2]).toBe('1:00 AM (-04:00)');
    expect(labels[3]).toBe('1:00 AM (-05:00)');
  });

  it('formats tooltips with full local date/time/UTC offset/timezone', () => {
    const structuredBucket = {
      local_date: '2026-06-19',
      local_time: '14:30',
      local_hour: 14,
      local_minute: 30,
      utc_offset: '-07:00'
    };
    expect(trendTooltipTitle(structuredBucket, 'America/Los_Angeles')).toBe('2026-06-19 2:30 PM (-07:00) · America/Los_Angeles');

    const dailyBucket = {
      local_date: '2026-06-19'
    };
    expect(trendTooltipTitle(dailyBucket, 'America/Los_Angeles')).toBe('2026-06-19 · America/Los_Angeles');

    const legacyBucket = { label: '08:00' };
    expect(trendTooltipTitle(legacyBucket)).toBe('08:00');
  });

  it('formats labels and sensor meta without touching DOM or Chart instances', () => {
    expect(trendLabels([{ date: '2026-07-10' }, { date: '2026-07' }])[1]).toBe('2026-07');
    expect(sensorMetaText({ range: '30d', aggregation: 'daily' }, { usable_rows: 42, source_policy: 'local_sensor_cache' }, '7d')).toBe('30d · daily · 42 usable rows · restored local cache');
  });

  it('totals caretaker, upload, and feedback events for sensor context cards', () => {
    expect(sensorEventTotals([
      { caretaker_actions: 1, confirmed_sightings: 2, false_positive_sightings: 3, manual_upload_sightings: 4, manual_upload_concerns: 5 },
      { caretaker_actions: '2' }
    ])).toBe(17);
  });
});
