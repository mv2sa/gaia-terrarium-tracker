import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  syncTimelineGeometry,
  timelineLayoutPlugin,
  isTrendsVisible,
  syncTrendChartsLayout,
  scheduleTrendChartsLayoutSync,
  setupTrendLifecycle,
  teardownTrendLifecycle
} from '../../public/app/features/trends/chart-lifecycle.js';

function makeRafQueue() {
  let callbacks = new Map();
  let nextId = 1;
  return {
    request: cb => { const id = nextId += 1; callbacks.set(id, cb); return id; },
    cancel: id => { callbacks.delete(id); },
    flush: () => {
      const pending = [...callbacks.values()];
      callbacks = new Map();
      pending.forEach(cb => cb());
    },
    get size() { return callbacks.size; }
  };
}

function makeFakeWindow(raf) {
  const listeners = {};
  const fake = {
    requestAnimationFrame: raf.request,
    cancelAnimationFrame: raf.cancel,
    addEventListener: vi.fn((type, fn) => { (listeners[type] ||= []).push(fn); }),
    removeEventListener: vi.fn(),
    visualViewport: { addEventListener: vi.fn(), removeEventListener: vi.fn() },
    screen: { orientation: { addEventListener: vi.fn(), removeEventListener: vi.fn() } },
    dispatch: type => (listeners[type] || []).forEach(fn => fn())
  };
  return fake;
}

function setupDom({ active = true } = {}) {
  document.body.innerHTML = `
    <div id="tab-trends" class="tab-pane ${active ? 'active' : ''}" ${active ? '' : 'hidden'}></div>
    <div class="trend-chart-card" data-chart-key="moisture">
      <canvas id="chart-moisture"></canvas>
      <div class="chart-event-timeline" style="--plot-left: 0px; --plot-width: 0px;"></div>
    </div>
  `;
  return {
    canvas: document.getElementById('chart-moisture'),
    timeline: document.querySelector('.chart-event-timeline')
  };
}

function makeChart({ chartArea = { left: 40.6, right: 300.4 }, destroyed = false } = {}) {
  const { canvas } = setupDom();
  return {
    canvas,
    chartArea: destroyed ? undefined : chartArea,
    destroyed,
    resize: vi.fn()
  };
}

describe('trends chart lifecycle synchronizer', () => {
  beforeEach(() => {
    setupDom();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  it('syncTimelineGeometry writes rounded --plot-left/--plot-width from the live chartArea', () => {
    const { canvas, timeline } = setupDom();
    const chart = { canvas, chartArea: { left: 40.6, right: 300.4 } };
    syncTimelineGeometry(chart);
    expect(timeline.style.getPropertyValue('--plot-left').trim()).toBe('41px');
    expect(timeline.style.getPropertyValue('--plot-width').trim()).toBe('260px');
  });

  it('syncTimelineGeometry is safe for null, destroyed, and zero-width charts', () => {
    expect(() => syncTimelineGeometry(null)).not.toThrow();
    expect(() => syncTimelineGeometry(undefined)).not.toThrow();
    const { canvas } = setupDom();
    // no chartArea
    expect(() => syncTimelineGeometry({ canvas, chartArea: null })).not.toThrow();
    // chartArea with right <= left never updates geometry
    const { timeline } = setupDom();
    const noWidth = { canvas, chartArea: { left: 50, right: 50 } };
    syncTimelineGeometry(noWidth);
    expect(timeline.style.getPropertyValue('--plot-left').trim()).toBe('0px');
  });

  it('timelineLayoutPlugin exposes afterLayout and resize hooks that sync geometry', () => {
    const { canvas, timeline } = setupDom();
    const chart = { canvas, chartArea: { left: 10, right: 210 } };
    timelineLayoutPlugin.afterLayout(chart);
    expect(timeline.style.getPropertyValue('--plot-left').trim()).toBe('10px');
    chart.chartArea = { left: 20, right: 320 };
    timelineLayoutPlugin.resize(chart);
    expect(timeline.style.getPropertyValue('--plot-width').trim()).toBe('300px');
  });

  it('syncTrendChartsLayout resizes live charts, skips null/destroyed charts, and syncs geometry', () => {
    const { canvas, timeline } = setupDom();
    const live = { canvas, chartArea: { left: 40.6, right: 300.4 }, destroyed: false, resize: vi.fn() };
    const dead = { canvas, destroyed: true, resize: vi.fn() };
    const ctx = {
      state: { trendCharts: { live, missing: null, dead } },
      deps: {},
      actions: {}
    };
    syncTrendChartsLayout(ctx);
    expect(live.resize).toHaveBeenCalledTimes(1);
    expect(dead.resize).not.toHaveBeenCalled();
    expect(timeline.style.getPropertyValue('--plot-left').trim()).toBe('41px');
    expect(timeline.style.getPropertyValue('--plot-width').trim()).toBe('260px');
  });

  it('resizes generation-owned unpublished draft batches after hidden-tab activation', () => {
    const { canvas } = setupDom();
    const committed = { canvas, chartArea: { left: 20, right: 220 }, resize: vi.fn() };
    const observationDraft = { canvas, chartArea: { left: 30, right: 230 }, resize: vi.fn() };
    const sensorDraft = { canvas, chartArea: { left: 40, right: 240 }, resize: vi.fn() };
    const ctx = {
      state: {
        trendCharts: { committed },
        _pendingTrendDrafts: {
          '2:observation': { plant: observationDraft },
          '2:sensor': { sensorTemp: sensorDraft }
        }
      },
      deps: {},
      actions: {}
    };

    syncTrendChartsLayout(ctx);

    expect(committed.resize).toHaveBeenCalledTimes(1);
    expect(observationDraft.resize).toHaveBeenCalledTimes(1);
    expect(sensorDraft.resize).toHaveBeenCalledTimes(1);
  });

  it('syncTrendChartsLayout no-ops while the Trends pane is hidden', () => {
    const hidden = makeChart();
    const ctx = { state: { trendCharts: { a: hidden } }, deps: {}, actions: {} };
    // replace the pane so it is not active
    document.getElementById('tab-trends').classList.remove('active');
    document.getElementById('tab-trends').hidden = true;
    syncTrendChartsLayout(ctx);
    expect(hidden.resize).not.toHaveBeenCalled();
  });

  it('isTrendsVisible reports visibility from the pane state', () => {
    expect(isTrendsVisible({ deps: {}, actions: {} })).toBe(true);
    document.getElementById('tab-trends').classList.remove('active');
    expect(isTrendsVisible({ deps: {}, actions: {} })).toBe(false);
  });

  it('scheduleTrendChartsLayoutSync coalesces bursts into one sync per frame', () => {
    const raf = makeRafQueue();
    const chart = makeChart();
    const ctx = {
      state: { trendCharts: { a: chart } },
      deps: { window: { requestAnimationFrame: raf.request, cancelAnimationFrame: raf.cancel } },
      actions: {}
    };
    scheduleTrendChartsLayoutSync(ctx);
    scheduleTrendChartsLayoutSync(ctx);
    scheduleTrendChartsLayoutSync(ctx);
    expect(raf.size).toBe(1);
    raf.flush();
    expect(chart.resize).toHaveBeenCalledTimes(1);
    // nothing left pending
    raf.flush();
    expect(chart.resize).toHaveBeenCalledTimes(1);
  });

  it('setupTrendLifecycle binds each resize source exactly once and is idempotent', () => {
    const raf = makeRafQueue();
    const fakeWin = makeFakeWindow(raf);
    const ctx = { state: {}, deps: { window: fakeWin }, actions: {} };
    setupTrendLifecycle(ctx);
    setupTrendLifecycle(ctx);
    expect(fakeWin.addEventListener).toHaveBeenCalledTimes(2); // resize + orientationchange
    expect(fakeWin.visualViewport.addEventListener).toHaveBeenCalledTimes(1);
    expect(fakeWin.screen.orientation.addEventListener).toHaveBeenCalledTimes(1);
  });

  it('a bound resize listener triggers a coalesced chart resize on viewport change', () => {
    const raf = makeRafQueue();
    const fakeWin = makeFakeWindow(raf);
    const chart = makeChart();
    const ctx = { state: { trendCharts: { a: chart } }, deps: { window: fakeWin }, actions: {} };
    setupTrendLifecycle(ctx);
    fakeWin.dispatch('resize');
    fakeWin.dispatch('resize');
    raf.flush();
    expect(chart.resize).toHaveBeenCalledTimes(1);
  });

  it('teardownTrendLifecycle removes listeners and allows clean rebinding', () => {
    const raf = makeRafQueue();
    const fakeWin = makeFakeWindow(raf);
    const ctx = { state: {}, deps: { window: fakeWin }, actions: {} };
    setupTrendLifecycle(ctx);
    teardownTrendLifecycle(ctx);
    expect(fakeWin.removeEventListener).toHaveBeenCalledTimes(2);
    expect(ctx.state._trendLifecycleBound).toBe(false);
    setupTrendLifecycle(ctx);
    expect(fakeWin.addEventListener).toHaveBeenCalledTimes(4);
  });
});
