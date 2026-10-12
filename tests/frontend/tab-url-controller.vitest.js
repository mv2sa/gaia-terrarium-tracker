import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createInitialAppState } from '../../public/app/app-state.js';
import { init, switchTab, syncStateToUrl, loadStateFromUrl } from '../../public/app/features/core/tab-url-controller.js';

function setupTabs() {
  document.body.innerHTML = `
    <input id="date-select">
    <a id="gaia-overview-link" href="/?tab=tab-overview" aria-label="Gaia — Overview">Gaia</a>
    <button class="tab-btn active" data-tab="tab-overview" aria-current="page">Overview</button>
    <button class="tab-btn" data-tab="tab-timeline">Timeline</button>
    <button class="tab-btn" data-tab="tab-trends">Trends</button>
    <button class="tab-btn" data-tab="tab-settings">Settings</button>
    <section id="tab-overview" class="tab-pane active"></section>
    <section id="tab-timeline" class="tab-pane"></section>
    <section id="tab-trends" class="tab-pane"></section>
    <section id="tab-settings" class="tab-pane"></section>
  `;
  const state = createInitialAppState({ now: () => new Date('2026-07-10T12:00:00Z') });
  state.activeTerrarium = 'gaia';
  const ctx = {
    state,
    deps: { document },
    actions: {
      loadOverview: vi.fn(),
      fetchData: vi.fn(),
      loadArchivePage: vi.fn(),
      loadTrends: vi.fn(),
      loadDiagnostics: vi.fn(),
      fetchAvailableReports: vi.fn(),
      fetchUnconfirmedSightings: vi.fn(),
      fetchLastSighting: vi.fn(),
      loadOnboardingChecklist: vi.fn(),
      loadVisionReplayStatus: vi.fn()
    }
  };
  init(ctx);
  return ctx;
}

describe('features/core/tab-url-controller', () => {
  beforeEach(() => {
    setupTabs();
    window.history.pushState({}, '', '/?date=2026-07-09&tab=tab-report&terrarium=gaia');
  });

  it('switches active tab classes and lazy-loads the selected feature', () => {
    const ctx = setupTabs();

    switchTab('tab-uploads');

    expect(document.querySelector('.tab-btn.active')?.dataset.tab).toBe('tab-timeline');
    expect(document.querySelector('[data-tab="tab-overview"]')?.hasAttribute('aria-current')).toBe(false);
    expect(document.querySelector('[data-tab="tab-timeline"]')?.getAttribute('aria-current')).toBe('page');
    expect(document.getElementById('tab-overview').classList.contains('active')).toBe(false);
    expect(document.getElementById('tab-timeline').classList.contains('active')).toBe(true);
    expect(ctx.actions.fetchData).toHaveBeenCalledTimes(1);
    expect(ctx.state.timelineTypes).toEqual(['upload']);
  });

  it('routes Reports to the fleet overview without requesting retired data', () => {
    const ctx = setupTabs();

    switchTab('tab-uploads');
    expect(ctx.actions.fetchLastSighting).not.toHaveBeenCalled();

    switchTab('tab-report');
    expect(ctx.actions.fetchData).toHaveBeenCalledTimes(1);
    expect(ctx.actions.loadOverview).toHaveBeenCalledTimes(1);
    expect(document.getElementById('date-select').hidden).toBe(true);
    expect(ctx.actions.fetchLastSighting).not.toHaveBeenCalled();
    expect(ctx.actions.fetchAvailableReports).not.toHaveBeenCalled();
    expect(ctx.actions.fetchUnconfirmedSightings).not.toHaveBeenCalled();
  });

  it('never resumes retired vision polling on tab switches', () => {
    const ctx = setupTabs();

    switchTab('tab-settings');
    expect(ctx.actions.loadVisionReplayStatus).not.toHaveBeenCalled();

    switchTab('tab-report');
    // Its own eligibility check is what actually stops polling once the active tab is no longer
    // Settings; this proves the card is told about every tab change so it can react immediately
    // rather than waiting on the next scheduled poll tick to notice.
    expect(ctx.actions.loadVisionReplayStatus).not.toHaveBeenCalled();

    switchTab('tab-uploads');
    expect(ctx.actions.loadVisionReplayStatus).not.toHaveBeenCalled();
  });

  it('syncs selected tab state into the URL without duplicating identical state', () => {
    const ctx = setupTabs();

    syncStateToUrl('2026-07-10', 'tab-timeline', 'gaia');
    expect(window.location.search).toBe('?date=2026-07-10&tab=tab-timeline&terrarium=gaia&types=camera%2Cupload%2Cnote');
    expect(history.state).toEqual({ date: '2026-07-10', tab: 'tab-timeline', terrarium: 'gaia', settings: null, section: null });

    const pushSpy = vi.spyOn(history, 'pushState');
    syncStateToUrl('2026-07-10', 'tab-timeline', ctx.state.activeTerrarium);
    expect(pushSpy).not.toHaveBeenCalled();
  });

  it('canonicalizes legacy uploads deep links, preserving date and explicit unknown scope', () => {
    const ctx = setupTabs();
    window.history.replaceState({}, '', '/?tab=tab-uploads&terrarium=unknown&date=2026-07-09');
    loadStateFromUrl();
    expect(ctx.state.activeTerrarium).toBe('unknown');
    expect(ctx.state.selectedDate).toBe('2026-07-09');
    expect(ctx.state.timelineTypes).toEqual(['upload']);
    expect(new URLSearchParams(window.location.search).get('tab')).toBe('tab-timeline');
    expect(new URLSearchParams(window.location.search).get('types')).toBe('upload');
  });

  it('opens Overview at root even with one enclosure', () => {
    const ctx = setupTabs();
    ctx.state.defaultTerrarium = 'gaia';
    ctx.state.terrariumsRegistry = [{ id: 'gaia' }];
    window.history.replaceState({}, '', '/');
    loadStateFromUrl();
    expect(ctx.actions.loadOverview).toHaveBeenCalledOnce();
    expect(document.getElementById('date-select').hidden).toBe(true);
  });

  it('keeps the native Overview href current with dates, arbitrary scopes and history, without Settings or Timeline query state', () => {
    const ctx = setupTabs();
    window.history.replaceState({}, '', '/?tab=tab-settings&settings=environmental-setup&section=settings-fans-section&types=note&extra=retained');
    ctx.state.selectedDate = '2026-07-08';
    ctx.state.activeTerrarium = 'unknown-explicit';
    switchTab('tab-settings');
    const link = document.getElementById('gaia-overview-link');
    const params = new URL(link.href).searchParams;
    expect(Object.fromEntries(params)).toEqual({ tab: 'tab-overview', date: '2026-07-08', terrarium: 'unknown-explicit', extra: 'retained' });
    syncStateToUrl(ctx.state.selectedDate, 'tab-overview', ctx.state.activeTerrarium);
    expect(location.search).toBe(new URL(link.href).search);
    window.history.replaceState({}, '', '/?tab=tab-timeline&date=2026-07-06&terrarium=another-enclosure&types=camera');
    loadStateFromUrl();
    expect(new URL(link.href).searchParams.get('date')).toBe('2026-07-06');
    expect(new URL(link.href).searchParams.get('terrarium')).toBe('another-enclosure');
    expect(new URL(link.href).searchParams.has('types')).toBe(false);
  });
});
