import { describe, expect, it, vi } from 'vitest';
import {
  eventColorForRole,
  eventLocalParts,
  eventMinuteOfDay,
  eventRangeMinutes,
  buildScheduleOverlayEventsFromPayload,
  environmentEventSummaryRows,
  buildScheduleOverlayEvents,
  scheduleSummaryRows,
  scheduleVisibleMinuteDomain,
  scheduleXForMinute,
  scheduleXForInstant
} from '../../public/app/features/environmental-event-overlays.js';

const resolveColor = (token) => `resolved(${token})`;

describe('features/environmental-event-overlays', () => {
  describe('eventColorForRole', () => {
    it('resolves a known role token through the provided color resolver', () => {
      expect(eventColorForRole('lights', 'fallback', resolveColor)).toBe('resolved(--chart-event-lights)');
    });

    it('falls back to the fallback color for an unknown role or missing resolver', () => {
      expect(eventColorForRole('unknown', 'fallback', resolveColor)).toBe('fallback');
      expect(eventColorForRole('lights')).toBe('rgba(255,255,255,0.34)');
    });
  });

  describe('eventMinuteOfDay / eventRangeMinutes', () => {
    it('returns null for missing/invalid dates', () => {
      expect(eventMinuteOfDay(null)).toBeNull();
      expect(eventMinuteOfDay('not-a-date')).toBeNull();
    });

    it('computes minute-of-day from an ISO timestamp', () => {
      expect(eventMinuteOfDay('2024-01-01T08:30:00')).toBe(8 * 60 + 30);
    });

    it('returns null when the event has no valid start time', () => {
      expect(eventRangeMinutes({})).toBeNull();
    });

    it('computes a same-day start/end range', () => {
      expect(eventRangeMinutes({ starts_at: '2024-01-01T08:00:00', ends_at: '2024-01-01T09:30:00' }))
        .toEqual({ startMin: 8 * 60, endMin: 9 * 60 + 30 });
    });

    it('rolls the end minute past midnight when the event spans into the next day', () => {
      expect(eventRangeMinutes({ starts_at: '2024-01-01T23:00:00', ends_at: '2024-01-02T01:00:00' }))
        .toEqual({ startMin: 23 * 60, endMin: 24 * 60 + 60 });
    });

    it('uses the installation timezone across standard and daylight-saving offsets', () => {
      expect(eventLocalParts('2024-01-01T15:30:00Z', 'America/Los_Angeles'))
        .toEqual({ date: '2024-01-01', minute: 7 * 60 + 30 });
      expect(eventLocalParts('2024-07-01T15:30:00Z', 'America/Los_Angeles'))
        .toEqual({ date: '2024-07-01', minute: 8 * 60 + 30 });
      expect(eventRangeMinutes({
        starts_at: '2024-07-02T06:30:00Z',
        ends_at: '2024-07-02T08:00:00Z'
      }, 'America/Los_Angeles')).toEqual({ startMin: 23 * 60 + 30, endMin: 25 * 60 });
    });
  });

  describe('buildScheduleOverlayEventsFromPayload', () => {
    const payload = {
      events: [
        { type: 'lights', color_role: 'lights', starts_at: '2024-01-01T07:00:00', ends_at: '2024-01-01T19:00:00', is_duration: true, lane: 0, system_label: 'Lights', label: 'Lights on' },
        { starts_at: null } // dropped: no valid range
      ]
    };

    it('returns an empty array outside the 1d (24h) view — overlays only apply to the 24h chart', () => {
      expect(buildScheduleOverlayEventsFromPayload(payload, { activeTrendRange: '30d', resolveColor })).toEqual([]);
    });

    it('maps events to the chart overlay shape for the 1d view, resolving colors and dropping invalid entries', () => {
      const events = buildScheduleOverlayEventsFromPayload(payload, { activeTrendRange: '1d', resolveColor });
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        type: 'lights',
        kind: 'span',
        startMin: 7 * 60,
        endMin: 19 * 60,
        color: 'resolved(--chart-event-lights)',
        lane: 0,
        systemLabel: 'Lights',
        shortLabel: 'Lights on'
      });
    });

    it('derives overlay minutes in the trend window timezone', () => {
      const zoned = buildScheduleOverlayEventsFromPayload({
        window: { timezone: 'America/Los_Angeles' },
        events: [{ type: 'fog', starts_at: '2024-07-01T15:30:00Z', label: 'Morning fog' }]
      }, { activeTrendRange: '1d', resolveColor });
      expect(zoned[0].startMin).toBe(8 * 60 + 30);
    });

    it('defaults to an empty payload/events array gracefully', () => {
      expect(buildScheduleOverlayEventsFromPayload(undefined, { activeTrendRange: '1d' })).toEqual([]);
    });
  });

  describe('environmentEventSummaryRows', () => {
    it('de-duplicates identical events and sorts by time then type', () => {
      const payload = {
        events: [
          { type: 'fog', label: 'Fog', starts_at: '2024-01-01T14:00:00', color_role: 'fog' },
          { type: 'fog', label: 'Fog', starts_at: '2024-01-01T14:00:00', color_role: 'fog' },
          { type: 'lights', label: 'Lights on', starts_at: '2024-01-01T07:00:00', color_role: 'lights' }
        ]
      };
      const rows = environmentEventSummaryRows(payload, { resolveColor });
      expect(rows).toHaveLength(2);
      expect(rows[0].time).toBe('07:00');
      expect(rows[1].time).toBe('14:00');
    });

    it('returns an empty array for a payload with no events', () => {
      expect(environmentEventSummaryRows({}, { resolveColor })).toEqual([]);
    });
  });

  describe('buildScheduleOverlayEvents / scheduleSummaryRows', () => {
    const baseline = {
      schedules: {
        main_lights: [{ time: '7am', action: 'on' }, { time: '7pm', action: 'off' }],
        fogger: [{ time: '8:00am', duration: '5 minutes' }]
      }
    };

    it('builds overlay events only for the 1d view', () => {
      expect(buildScheduleOverlayEvents(baseline, [], { activeTrendRange: '30d', resolveColor })).toEqual([]);
      const events = buildScheduleOverlayEvents(baseline, [], { activeTrendRange: '1d', resolveColor });
      expect(events.length).toBeGreaterThan(0);
      expect(events.every(event => event.color === 'resolved(--chart-event-lights)' || event.color === 'resolved(--chart-event-fog)')).toBe(true);
    });

    it('builds human-readable schedule summary rows regardless of the active trend range', () => {
      const rows = scheduleSummaryRows(baseline, { resolveColor });
      expect(rows.length).toBeGreaterThan(0);
      expect(rows[0].minutes).toBeLessThanOrEqual(rows[rows.length - 1].minutes);
    });
  });

  describe('scheduleVisibleMinuteDomain / scheduleXForMinute', () => {
    it('derives the visible hour domain from HH:00 labels, ignoring non-matching labels', () => {
      expect(scheduleVisibleMinuteDomain(['08:00', '09:00', 'not-a-time', '10:00']))
        .toEqual({ start: 8 * 60, end: 11 * 60 });
    });

    it('returns null when no labels match the HH:00 shape', () => {
      expect(scheduleVisibleMinuteDomain(['foo', 'bar'])).toBeNull();
    });

    it('maps a minute value to a pixel position using a mock Chart.js x-scale (no canvas needed)', () => {
      const labels = ['08:00', '09:00', '10:00'];
      const xScale = { getPixelForValue: vi.fn(index => index * 100) };
      const chartArea = { left: 0, right: 300 };
      // Halfway between 08:00 and 09:00 -> halfway between pixel 0 and 100.
      expect(scheduleXForMinute(xScale, chartArea, labels, 8 * 60 + 30)).toBe(50);
    });

    it('clamps out-of-domain minute values to the chart edges', () => {
      const labels = ['08:00', '09:00'];
      const xScale = { getPixelForValue: vi.fn(index => index * 100) };
      const chartArea = { left: 0, right: 100 };
      expect(scheduleXForMinute(xScale, chartArea, labels, 6 * 60)).toBe(chartArea.left);
      expect(scheduleXForMinute(xScale, chartArea, labels, 20 * 60)).toBe(chartArea.right);
    });

    it('returns null when there is no visible domain or the minute value is not finite', () => {
      expect(scheduleXForMinute({}, {}, ['foo'], 100)).toBeNull();
      expect(scheduleXForMinute({}, {}, ['08:00'], 'nan')).toBeNull();
    });
  });

  describe('scheduleXForInstant', () => {
    it('projects an instant relative to common window bounds across midnight without wrapping', () => {
      const window = {
        start_ms: Date.parse('2026-06-18T14:30:00.000Z'),
        end_ms: Date.parse('2026-06-19T14:30:00.000Z')
      };
      const chartArea = { left: 0, right: 240 };

      // Halfway through the 24h window (02:30 on Jun 19) -> pixel 120
      const midInstant = Date.parse('2026-06-19T02:30:00.000Z');
      expect(scheduleXForInstant(null, chartArea, window, midInstant)).toBe(120);

      // Start of window -> pixel 0
      expect(scheduleXForInstant(null, chartArea, window, window.start_ms)).toBe(0);

      // End of window -> pixel 240
      expect(scheduleXForInstant(null, chartArea, window, window.end_ms)).toBe(240);
    });

    it('returns null for invalid window bounds or invalid instant', () => {
      expect(scheduleXForInstant(null, { left: 0, right: 100 }, null, 123)).toBeNull();
      expect(scheduleXForInstant(null, null, { start_ms: 0, end_ms: 100 }, 50)).toBeNull();
      expect(scheduleXForInstant(null, { left: 0, right: 100 }, { start_ms: 100, end_ms: 100 }, 50)).toBeNull();
    });
  });
});
