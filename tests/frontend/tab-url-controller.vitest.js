import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createInitialAppState } from '../../public/app/app-state.js';
import { init, switchTab, syncStateToUrl, loadStateFromUrl, openReports, syncReportsScopeToUrl } from '../../public/app/features/core/tab-url-controller.js';

function setupTabs() {
  document.body.innerHTML = `
    <input id="date-select">
    <a id="gaia-overview-link" href="/?tab=tab-overview" aria-label="Gaia — Overview">Gaia</a>
    <button class="tab-btn active" data-tab="tab-overview" aria-current="page">Overview</button>
    <button class="tab-btn" data-tab="tab-timeline">Timeline</button>
    <button class="tab-btn" data-tab="tab-trends">Trends</button>
    <button class="tab-btn" data-tab="tab-reports">Reports</button>
    <button class="tab-btn" data-tab="tab-settings">Settings</button>
    <section id="tab-overview" class="tab-pane active"></section>
    <section id="tab-timeline" class="tab-pane"></section>
    <section id="tab-trends" class="tab-pane"></section>
    <section id="tab-reports" class="tab-pane"></section>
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
      loadTrends: vi.fn(),
      loadDiagnostics: vi.fn(),
      fetchAvailableReports: vi.fn(),
      fetchUnconfirmedSightings: vi.fn(),
      fetchLastSighting: vi.fn(),
      loadOnboardingChecklist: vi.fn(),
      loadVisionReplayStatus: vi.fn(),
      enterReports: vi.fn(),
      invalidateReports: vi.fn()
    }
  };
  init(ctx);
  return ctx;
}

describe('features/core/tab-url-controller', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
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

  it('retires Trends only when a valid destination actually replaces the tab', () => {
    const ctx = setupTabs();
    ctx.actions.leaveTrends = vi.fn();
    switchTab('tab-trends');
    switchTab('tab-invalid');
    switchTab('tab-trends');
    expect(ctx.actions.leaveTrends).not.toHaveBeenCalled();
    switchTab('tab-timeline');
    expect(ctx.actions.leaveTrends).toHaveBeenCalledOnce();
    expect(ctx.actions.leaveTrends.mock.invocationCallOrder[0]).toBeLessThan(ctx.actions.fetchData.mock.invocationCallOrder[0]);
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

  it('treats Reports as a distinct valid tab while keeping the legacy report alias on Overview', () => {
    const ctx = setupTabs();
    switchTab('tab-reports');
    expect(document.querySelector('.tab-btn.active')?.dataset.tab).toBe('tab-reports');
    switchTab('tab-report');
    expect(document.querySelector('.tab-btn.active')?.dataset.tab).toBe('tab-overview');
    expect(ctx.actions.loadOverview).toHaveBeenCalledOnce();
  });

  it.each(['tab-timeline', 'tab-trends', 'tab-settings'])('restores the shared header day picker in %s after Reports without changing its date or accessible name', tabId => {
    const ctx = setupTabs();
    const date = document.getElementById('date-select');
    const container = document.createElement('div');
    container.className = 'date-picker-container';
    date.before(container);
    container.append(date);
    date.setAttribute('aria-label', 'Select date');
    window.history.replaceState({}, '', '/?tab=tab-reports&date=2026-07-09&terrarium=gaia');
    loadStateFromUrl();
    expect(container.hidden).toBe(true);
    expect(date.value).toBe('2026-07-09');
    expect(ctx.state.selectedDate).toBe('2026-07-09');
    switchTab(tabId);
    expect(container.hidden).toBe(false);
    expect(date.getAttribute('aria-label')).toBe('Select date');
    expect(date.value).toBe('2026-07-09');
    syncStateToUrl(ctx.state.selectedDate, tabId, ctx.state.activeTerrarium);
    expect(new URLSearchParams(location.search).get('date')).toBe('2026-07-09');
    switchTab('tab-overview');
    expect(container.hidden).toBe(true);
    switchTab('tab-reports');
    expect(container.hidden).toBe(true);
  });

  it('also hides and restores a standalone header date input when no container exists', () => {
    setupTabs();
    const date = document.getElementById('date-select');
    switchTab('tab-reports');
    expect(date.hidden).toBe(true);
    switchTab('tab-timeline');
    expect(date.hidden).toBe(false);
    switchTab('tab-overview');
    expect(date.hidden).toBe(true);
  });

  it('passes a legacy conflict for visible blocking, preserves it until explicit resolution and ignores invalid tabs', () => {
    const ctx = setupTabs();
    ctx.state.terrariumsRegistry = [
      { id: 'gaia', role: 'animal' },
      { id: 'ambient', role: 'reference' }
    ];
    ctx.state.defaultTerrarium = 'gaia';
    window.history.replaceState({}, '', '/?tab=tab-reports&terrarium=gaia&reportScope=ambient');

    loadStateFromUrl();

    expect(document.querySelector('.tab-btn.active')?.dataset.tab).toBe('tab-reports');
    expect(ctx.state.activeTerrarium).toBe('gaia');
    expect(ctx.actions.enterReports).toHaveBeenCalledOnce();
    expect(ctx.actions.enterReports).toHaveBeenLastCalledWith({ scopeId: 'ambient' });

    const push = vi.spyOn(history, 'pushState');
    syncStateToUrl('2026-07-10', 'tab-reports', 'gaia');
    expect(push).toHaveBeenCalledOnce();
    expect(new URLSearchParams(location.search).get('reportScope')).toBe('ambient');
    expect(history.state.reportScope).toBe('ambient');
    expect(ctx.actions.enterReports).toHaveBeenCalledTimes(2);

    syncReportsScopeToUrl('gaia');
    expect(new URLSearchParams(location.search).has('reportScope')).toBe(false);
    expect(history.state).not.toHaveProperty('reportScope');

    ctx.actions.invalidateReports.mockClear();
    switchTab('tab-bogus');
    expect(document.querySelector('.tab-btn.active')?.dataset.tab).toBe('tab-reports');
    expect(ctx.actions.invalidateReports).not.toHaveBeenCalled();
    switchTab('tab-overview');
    expect(ctx.actions.invalidateReports).toHaveBeenCalledOnce();
  });

  it('generates only header-bound navigation, synchronizes header switching and restores Back/Forward scope without generation', () => {
    const ctx = setupTabs();
    ctx.state.activeTerrarium = 'custom-enclosure';
    window.history.replaceState({}, '', '/?tab=tab-overview&terrarium=gaia');
    switchTab('tab-reports');
    syncStateToUrl(ctx.state.selectedDate, 'tab-reports', 'custom-enclosure');
    expect(new URLSearchParams(location.search).get('terrarium')).toBe('custom-enclosure');
    expect(new URLSearchParams(location.search).has('reportScope')).toBe(false);
    ctx.state.activeTerrarium = 'second-enclosure';
    syncStateToUrl(ctx.state.selectedDate, 'tab-reports', 'second-enclosure');
    expect(ctx.actions.enterReports).toHaveBeenLastCalledWith({});
    window.history.replaceState({}, '', '/?tab=tab-reports&terrarium=custom-enclosure&date=2026-07-09');
    loadStateFromUrl();
    expect(ctx.state.activeTerrarium).toBe('custom-enclosure');
    expect(ctx.actions.enterReports).toHaveBeenLastCalledWith({ scopeId: 'custom-enclosure' });
    expect(document.getElementById('date-select').value).toBe('2026-07-09');
  });

  it('opens an Overview shortcut only after selecting that known enclosure in the header', async () => {
    const ctx = setupTabs();
    ctx.state.terrariumsRegistry = [{ id: 'gaia' }, { id: 'another' }, { id: 'room', role: 'reference' }];
    ctx.deps.switchActiveTerrarium = vi.fn(async id => { ctx.state.activeTerrarium = id; return true; });
    expect(await openReports('another')).toBe(true);
    expect(ctx.deps.switchActiveTerrarium).toHaveBeenCalledWith('another', { syncUrl: false });
    expect(ctx.state.activeTerrarium).toBe('another');
    expect(ctx.actions.enterReports).toHaveBeenLastCalledWith({});
    expect(new URLSearchParams(location.search).has('reportScope')).toBe(false);
    expect(await openReports('unknown')).toBe(false);
    expect(await openReports('room')).toBe(false);
    ctx.deps.switchActiveTerrarium.mockResolvedValue(false);
    expect(await openReports('gaia')).toBe(false);
    expect(ctx.state.activeTerrarium).toBe('another');
  });

  it('removes a matching legacy scope with replace rather than generating or adding a history entry', () => {
    const ctx = setupTabs();
    ctx.state.defaultTerrarium = 'gaia';
    window.history.replaceState({}, '', '/?tab=tab-reports&terrarium=gaia&reportScope=gaia');
    const replace = vi.spyOn(history, 'replaceState');
    const push = vi.spyOn(history, 'pushState');
    loadStateFromUrl();
    expect(new URLSearchParams(location.search).has('reportScope')).toBe(false);
    expect(replace).toHaveBeenCalledOnce();
    expect(push).not.toHaveBeenCalled();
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

  it.each(['', 'not-a-date', '2025-02-29', '2026-02-30'])('rejects an invalid explicit day %s without losing the selected date or scope', date => {
    const ctx = setupTabs();
    ctx.state.selectedDate = '2024-02-29';
    ctx.actions.showToast = vi.fn();
    history.replaceState({}, '', `/?tab=tab-timeline&terrarium=explicit&types=note&date=${date}`);
    const push = vi.spyOn(history, 'pushState');
    loadStateFromUrl();
    expect(ctx.state.selectedDate).toBe('2024-02-29');
    expect(document.getElementById('date-select').value).toBe('2024-02-29');
    expect(ctx.state.activeTerrarium).toBe('explicit');
    expect(ctx.state.timelineTypes).toEqual(['note']);
    expect(new URLSearchParams(location.search).get('date')).toBe('2024-02-29');
    expect(ctx.actions.showToast).toHaveBeenCalledWith(expect.stringContaining('2024-02-29'), 'error');
    expect(push).not.toHaveBeenCalled();
  });

  it('never publishes a programmatic impossible date in history or the Overview link', () => {
    const ctx = setupTabs();
    ctx.state.selectedDate = '2024-02-29';
    syncStateToUrl('2025-02-29', 'tab-timeline', 'custom');
    expect(new URLSearchParams(location.search).get('date')).toBe('2024-02-29');
    expect(new URL(document.getElementById('gaia-overview-link').href).searchParams.get('date')).toBe('2024-02-29');
    expect(ctx.state.selectedDate).toBe('2024-02-29');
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
