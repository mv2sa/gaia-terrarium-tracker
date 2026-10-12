import { describe, expect, it } from 'vitest';
import { appState, createAppContext, createInitialAppState } from '../../public/app/app-state.js';

describe('shared app state foundation', () => {
  it('creates the mutable state owned by the app shell', () => {
    const state = createInitialAppState({ now: () => new Date('2026-07-10T12:00:00Z') });

    expect(state.selectedDate).toBe('2026-07-10');
    expect(state.currentConfig).toBeNull();
    expect(state.currentObservations).toEqual([]);
    expect(state.trendCharts).toEqual({});
    expect(state.pendingSettingsWrites).toBeInstanceOf(Map);
    expect(state.modalLocks).toBeInstanceOf(Set);
    expect(state).not.toHaveProperty('lightboxRegionByUrl');
    expect(state.activeSettingsSubPage).toBe('setup-hardware');
  });

  it('passes shared state, dependencies, and actions through feature contexts', () => {
    const deps = { apiPathForTerrarium: () => '/api/config?terrarium=gaia' };
    const actions = { fetchData: () => {} };
    const ctx = createAppContext({ state: appState, deps, actions });

    expect(ctx).toEqual({ state: appState, deps, actions });
  });
});
