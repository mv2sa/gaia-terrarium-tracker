import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createInitialAppState } from '../../public/app/app-state.js';
import {
  init,
  captureRequestContext,
  requestContextIsCurrent
} from '../../public/app/features/core/request-context.js';

function setupContext() {
  const state = createInitialAppState({ now: () => new Date('2026-07-10T12:00:00Z') });
  state.activeTerrarium = 'gaia';
  state.selectedDate = '2026-07-10';
  const ctx = {
    state,
    deps: { getActiveTabId: vi.fn(() => 'tab-timeline') },
    actions: {}
  };
  init(ctx);
  return ctx;
}

describe('core/request-context', () => {
  beforeEach(() => {
    setupContext();
  });

  it('captures the requested request-scope fields from app state and URL state', () => {
    expect(captureRequestContext()).toEqual({ terrarium: 'gaia', evidenceEpoch: 0 });
    expect(captureRequestContext(['terrarium', 'date', 'tab'])).toEqual({
      terrarium: 'gaia',
      date: '2026-07-10',
      tab: 'tab-timeline',
      evidenceEpoch: 0
    });
  });

  it('treats missing or matching contexts as current', () => {
    expect(requestContextIsCurrent()).toBe(true);
    expect(requestContextIsCurrent({ terrarium: 'gaia', date: '2026-07-10', cadence: 'daily', tab: 'tab-timeline' })).toBe(true);
    expect(requestContextIsCurrent({ unrelated: 'ignored' })).toBe(true);
  });

  it('detects stale terrarium, date, cadence, and tab contexts', () => {
    const ctx = setupContext();
    expect(requestContextIsCurrent({ terrarium: 'selene' })).toBe(false);
    expect(requestContextIsCurrent({ date: '2026-07-09' })).toBe(false);
    ctx.deps.getActiveTabId.mockReturnValue('tab-report');
    expect(requestContextIsCurrent({ tab: 'tab-timeline' })).toBe(false);
  });
});
