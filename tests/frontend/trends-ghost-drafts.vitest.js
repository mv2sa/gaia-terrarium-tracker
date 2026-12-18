import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createInitialAppState } from '../../public/app/app-state.js';
import { attachSeriesControls, bind } from '../../public/app/features/trends/chart-controls.js';
import { TREND_OVERLAY_STORAGE_KEY } from '../../public/app/features/trends/view-model.js';
import { bindIdleReturn, hasUnsavedDrafts, reloadBlocked } from '../../public/app/core/idle-return.js';
import { blockingReasons, installUnloadGuard } from '../../public/app/core/unload-guard.js';
import trendsMarkup from '../../public/html/08-tab-trends.html?raw';

const DOCUMENT_RELOAD_IDLE_MS = 12 * 60 * 60 * 1000;

describe('Trends view controls ghost drafts regression (#969)', () => {
  let cleanupIdle;
  let uninstallGuard;
  let reloadSpy;
  let ctx;

  function createCtx(overrides = {}) {
    const state = {
      ...createInitialAppState({ now: () => new Date('2026-06-19T12:00:00.000Z') }),
      activeTerrarium: 'gaia',
      selectedDate: '2026-06-19',
      activeTrendRange: '1d',
      activeTrendComparison: 'none',
      trendCharts: {},
      ...overrides.state
    };
    return {
      state,
      deps: {
        document,
        window,
        getActiveTabId: () => 'tab-trends',
        escapeAttr: s => s,
        escapeHtml: s => s,
        ...overrides.deps
      },
      actions: {
        loadTrends: vi.fn(),
        ...overrides.actions
      }
    };
  }

  function setupDom() {
    document.body.innerHTML = `
      <div class="tab-pane" id="tab-trends">
        <div class="trends-container">
          <div class="chart-range-strip" role="group" aria-label="Trend date range">
            <button type="button" class="chart-range-chip active" data-trend-range="1d" aria-pressed="true">24h</button>
            <button type="button" class="chart-range-chip" data-trend-range="7d" aria-pressed="false">7d</button>
          </div>
          <div class="trends-toolbar" role="group" aria-label="Trend display controls">
            <label class="trend-overlay-toggle trend-comparison-control">
              <span>Compare</span>
              <select id="trend-comparison-select" class="custom-select compact-select" data-dirty-ignore="true" aria-label="Compare Trends with previous period">
                <option value="none" selected>None</option>
                <option value="previous_day">Previous day</option>
                <option value="previous_week">Previous week</option>
                <option value="previous_month">Previous month</option>
              </select>
            </label>
            <label class="trend-overlay-toggle"><input type="checkbox" id="trend-overlay-targets" class="switch-input" role="switch" checked data-dirty-ignore="true"><span>Target bands</span><span class="switch-state" aria-hidden="true"></span></label>
            <label class="trend-overlay-toggle"><input type="checkbox" id="trend-overlay-schedules" class="switch-input" role="switch" data-dirty-ignore="true"><span>24h environmental events</span><span class="switch-state" aria-hidden="true"></span></label>
          </div>
          <section class="glass-card sensor-trends-card" id="sensor-trends-card" data-domain="sensor">
            <div class="sensor-trends-grid" id="sensor-trends-grid">
              <article class="trend-chart-card sensor-chart-card" data-chart-key="sensorTemp">
                <div class="chart-series-slot" data-chart-slot="series-controls"></div>
                <div class="chart-wrapper">
                  <canvas id="chart-sensor-temp"></canvas>
                </div>
              </article>
            </div>
          </section>
        </div>
      </div>
      <form id="unrelated-form" data-draft-policy="fields">
        <label for="positive-control-note">Keeper note</label>
        <input id="positive-control-note" type="text" value="Original note text">
      </form>
    `;
  }

  function fireBeforeUnload() {
    const event = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  }

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    setupDom();
    ctx = createCtx();
    reloadSpy = vi.fn();
    uninstallGuard = installUnloadGuard(window);
    cleanupIdle = bindIdleReturn(ctx, { reload: reloadSpy, rendered: () => true });
    bind(ctx);
  });

  afterEach(() => {
    cleanupIdle?.();
    cleanupIdle = null;
    uninstallGuard?.();
    uninstallGuard = null;
    localStorage.clear();
    sessionStorage.clear();
    document.body.innerHTML = '';
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('the shipped format control is presentation-only and cannot block idle return or unload', () => {
    const template = document.createElement('template');
    template.innerHTML = trendsMarkup;
    const group = template.content.querySelector('.trend-export');
    document.querySelector('.trends-toolbar').append(group);
    const select = group.querySelector('select');
    expect(group.dataset.draftPolicy).toBe('ignore');
    expect(select.dataset.dirtyIgnore).toBe('true');
    select.disabled = false;
    select.focus();
    select.value = 'json';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    expect(hasUnsavedDrafts()).toBe(false);
    expect(fireBeforeUnload()).toBe(false);
    expect(reloadBlocked(ctx)).toBe(false);
  });

  it('comparison selection preference updates state without creating an unsaved draft or blocking beforeunload/idle reload', () => {
    const select = document.getElementById('trend-comparison-select');
    expect(select.dataset.dirtyIgnore).toBe('true');

    select.focus();
    select.dispatchEvent(new Event('focusin', { bubbles: true }));
    select.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));

    select.value = 'previous_week';
    select.dispatchEvent(new Event('change', { bubbles: true }));

    expect(ctx.state.activeTrendComparison).toBe('previous_week');
    expect(ctx.actions.loadTrends).toHaveBeenCalledTimes(1);

    expect(hasUnsavedDrafts()).toBe(false);
    expect(blockingReasons()).not.toContain('unsaved-field-draft');
    expect(fireBeforeUnload()).toBe(false);
    expect(reloadBlocked(ctx)).toBe(false);
  });

  it('target and schedule overlay toggles persist preferences immediately without creating unsaved drafts or blocking unload', () => {
    const targets = document.getElementById('trend-overlay-targets');
    const schedules = document.getElementById('trend-overlay-schedules');

    expect(targets.dataset.dirtyIgnore).toBe('true');
    expect(schedules.dataset.dirtyIgnore).toBe('true');

    // Toggle targets off
    targets.focus();
    targets.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    targets.checked = false;
    targets.dispatchEvent(new Event('change', { bubbles: true }));

    const storedPrefs1 = JSON.parse(localStorage.getItem(TREND_OVERLAY_STORAGE_KEY));
    expect(storedPrefs1.targets).toBe(false);
    expect(ctx.actions.loadTrends).toHaveBeenCalledTimes(1);

    expect(hasUnsavedDrafts()).toBe(false);
    expect(blockingReasons()).not.toContain('unsaved-field-draft');
    expect(fireBeforeUnload()).toBe(false);
    expect(reloadBlocked(ctx)).toBe(false);

    // Toggle schedules on
    schedules.focus();
    schedules.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    schedules.checked = true;
    schedules.dispatchEvent(new Event('change', { bubbles: true }));

    const storedPrefs2 = JSON.parse(localStorage.getItem(TREND_OVERLAY_STORAGE_KEY));
    expect(storedPrefs2.schedules).toBe(true);
    expect(ctx.actions.loadTrends).toHaveBeenCalledTimes(2);

    expect(hasUnsavedDrafts()).toBe(false);
    expect(blockingReasons()).not.toContain('unsaved-field-draft');
    expect(fireBeforeUnload()).toBe(false);
    expect(reloadBlocked(ctx)).toBe(false);
  });

  it('dynamically rendered chart-series visibility controls persist preferences and do not create unsaved drafts', () => {
    const mockChart = {
      canvas: document.getElementById('chart-sensor-temp'),
      data: {
        datasets: [
          { label: 'Warm probe', seriesKey: 'warm-probe', backgroundColor: '#f00', borderColor: '#f00' },
          { label: 'Cool probe', seriesKey: 'cool-probe', backgroundColor: '#00f', borderColor: '#00f' }
        ]
      },
      isDatasetVisible: vi.fn(() => true),
      setDatasetVisibility: vi.fn(),
      update: vi.fn()
    };

    attachSeriesControls(ctx, 'sensorTemp', mockChart);

    const seriesInput = document.querySelector('input[data-series-key="warm-probe"]');
    expect(seriesInput).toBeTruthy();
    expect(seriesInput.dataset.dirtyIgnore).toBe('true');

    // Simulate focus and toggle via label pointerdown + change
    const label = seriesInput.closest('label');
    label.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    seriesInput.focus();
    seriesInput.dispatchEvent(new Event('focusin', { bubbles: true }));
    seriesInput.checked = false;
    seriesInput.dispatchEvent(new Event('change', { bubbles: true }));

    expect(localStorage.getItem('terrarium:gaia:chart:sensorTemp:series:warm-probe')).toBe('hidden');
    expect(mockChart.setDatasetVisibility).toHaveBeenCalledWith(0, false);
    expect(mockChart.update).toHaveBeenCalled();

    expect(hasUnsavedDrafts()).toBe(false);
    expect(blockingReasons()).not.toContain('unsaved-field-draft');
    expect(fireBeforeUnload()).toBe(false);
    expect(reloadBlocked(ctx)).toBe(false);
  });

  it('allows clean idle reload when only viewing preferences were touched, while genuine form text edits block reload as a positive control', async () => {
    vi.useFakeTimers();

    // 1. Re-bind idle return under fake timers
    cleanupIdle?.();
    reloadSpy.mockClear();
    cleanupIdle = bindIdleReturn(ctx, { reload: reloadSpy, rendered: () => true });

    // 2. Interact with viewing preferences (comparison, overlay, dynamic series)
    const select = document.getElementById('trend-comparison-select');
    select.focus();
    select.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    select.value = 'previous_day';
    select.dispatchEvent(new Event('change', { bubbles: true }));

    const targets = document.getElementById('trend-overlay-targets');
    targets.focus();
    targets.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    targets.checked = false;
    targets.dispatchEvent(new Event('change', { bubbles: true }));

    const mockChart = {
      canvas: document.getElementById('chart-sensor-temp'),
      data: {
        datasets: [{ label: 'Warm probe', seriesKey: 'warm-probe' }]
      },
      isDatasetVisible: vi.fn(() => true),
      setDatasetVisibility: vi.fn(),
      update: vi.fn()
    };
    attachSeriesControls(ctx, 'sensorTemp', mockChart);
    const seriesInput = document.querySelector('input[data-series-key="warm-probe"]');
    seriesInput.focus();
    seriesInput.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    seriesInput.checked = false;
    seriesInput.dispatchEvent(new Event('change', { bubbles: true }));

    // Verify clean state
    expect(hasUnsavedDrafts()).toBe(false);
    expect(reloadBlocked(ctx)).toBe(false);
    expect(fireBeforeUnload()).toBe(false);

    // 3. Fast-forward past the document reload idle threshold
    await vi.advanceTimersByTimeAsync(DOCUMENT_RELOAD_IDLE_MS + 1);

    // Refocus triggers clean reload
    window.dispatchEvent(new Event('focus'));
    expect(reloadSpy).toHaveBeenCalledTimes(1);

    // 4. Positive control: genuine text edit in an unrelated field MUST trigger unsaved draft and block reload
    reloadSpy.mockClear();
    // Reset idle timer in bindIdleReturn by re-binding
    cleanupIdle();
    cleanupIdle = bindIdleReturn(ctx, { reload: reloadSpy, rendered: () => true });

    const noteInput = document.getElementById('positive-control-note');
    expect(noteInput.dataset.dirtyIgnore).toBeUndefined();

    noteInput.focus();
    noteInput.dispatchEvent(new Event('focusin', { bubbles: true }));
    noteInput.value = 'Edited unsubmitted note text';
    noteInput.dispatchEvent(new Event('input', { bubbles: true }));
    noteInput.dispatchEvent(new Event('change', { bubbles: true }));

    expect(hasUnsavedDrafts()).toBe(true);
    expect(blockingReasons()).toContain('unsaved-field-draft');
    expect(reloadBlocked(ctx)).toBe(true);
    expect(fireBeforeUnload()).toBe(true);

    // Fast-forward past the document reload idle threshold
    await vi.advanceTimersByTimeAsync(DOCUMENT_RELOAD_IDLE_MS + 1);

    // Refocus must NOT reload because of genuine unsaved field draft
    window.dispatchEvent(new Event('focus'));
    expect(reloadSpy).not.toHaveBeenCalled();
  });
});
