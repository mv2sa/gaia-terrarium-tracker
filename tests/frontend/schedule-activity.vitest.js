import { describe, expect, it, vi } from 'vitest';
import { createInitialAppState } from '../../public/app/app-state.js';
import {
  init,
  buildScheduleOverlayEventsFromPayload,
  buildScheduleOverlayEvents
} from '../../public/app/features/trends/schedule-activity.js';

function setupContext(range = '1d') {
  const state = createInitialAppState({ now: () => new Date('2026-07-10T12:00:00Z') });
  state.activeTrendRange = range;
  state.currentEnvironmentEvents = {
    events: [{ type: 'mist', starts_at: '2026-07-10T08:15:00', label: 'Morning mist', color_role: 'mist' }]
  };
  const ctx = {
    state,
    deps: {
      cssChartColor: vi.fn((_token, fallback) => fallback || '#abcdef'),
      chartPalette: vi.fn(() => ({ activity: '#123456', probeColors: ['#123456'] }))
    },
    actions: {}
  };
  init(ctx);
  return ctx;
}

describe('trends/schedule-activity', () => {
  it('builds schedule overlay events from the current environment payload and trend range', () => {
    const ctx = setupContext('1d');
    const events = buildScheduleOverlayEventsFromPayload();

    expect(events).toMatchObject([{ type: 'mist', startMin: 495, shortLabel: 'Morning mist' }]);
    expect(ctx.deps.cssChartColor).toHaveBeenCalled();

    setupContext('30d');
    expect(buildScheduleOverlayEventsFromPayload()).toEqual([]);
  });

  it('builds baseline schedule overlays using context-backed colors', () => {
    setupContext('1d');
    const events = buildScheduleOverlayEvents({ schedules: { main_lights: [{ time: '8:00 AM', action: 'on' }] } }, []);
    expect(events).toMatchObject([{ type: 'Lights', startMin: 480, shortLabel: 'Light on' }]);
  });

});
