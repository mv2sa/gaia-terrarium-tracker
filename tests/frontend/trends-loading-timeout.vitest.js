import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createInitialAppState } from '../../public/app/app-state.js';
import { loadTrends, TRENDS_LOAD_TIMEOUT_MS } from '../../public/app/features/trends/index.js';

const SENSOR_CARDS = [
  ['sensorTemp', 'chart-sensor-temp'],
  ['sensorHumidity', 'chart-sensor-humidity'],
  ['sensorGradient', 'chart-sensor-gradient'],
  ['sensorDelta', 'chart-sensor-delta']
];

function cardMarkup([key, canvasId]) {
  return `<article class="trend-chart-card" data-chart-key="${key}" data-chart-outcome="loading">
    <div data-chart-slot="series-controls"></div>
    <div class="chart-wrapper">
      <canvas id="${canvasId}" aria-hidden="true"></canvas>
      <div class="chart-plot-state" data-chart-state-layer data-chart-state="loading"></div>
    </div>
    <div data-chart-slot="timeline"></div>
    <div data-chart-slot="notes"></div>
    <p id="chart-summary-${key}" data-chart-slot="summary"></p>
  </article>`;
}

function setupDom() {
  document.body.innerHTML = `
    <button type="button" class="chart-range-chip active" aria-pressed="true">24h</button>
    <select id="trend-comparison-select"><option value="none">None</option></select>
    <p id="trends-workspace-status" role="status" aria-live="polite"></p>
    <section id="sensor-trends-card" data-domain="sensor" aria-busy="true">
      <span id="sensor-trends-meta"></span>
      <div id="sensor-trends-state"></div>
      <div id="sensor-trends-grid">
        ${SENSOR_CARDS.map(cardMarkup).join('')}
      </div>
    </section>`;
}

function createCtx(overrides = {}) {
  const state = {
    ...createInitialAppState({ now: () => new Date('2026-06-19T12:00:00.000Z') }),
    activeTerrarium: 'gaia',
    selectedDate: '2026-06-19',
    activeTrendRange: '1d',
    activeTrendComparison: 'none',
    ...overrides.state
  };
  return {
    state,
    deps: {
      document,
      window,
      requestContextIsCurrent: request => request.terrarium === state.activeTerrarium && request.date === state.selectedDate,
      ...overrides.deps
    },
    actions: { loadTrends: vi.fn(), ...overrides.actions }
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('Trends bounded loading recovery', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    setupDom();
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('exports the standard 30-second timeout constant', () => {
    expect(TRENDS_LOAD_TIMEOUT_MS).toBe(30000);
  });

  it('settles to retryable error state when authority-transport import never settles', async () => {
    const neverSettlingImport = new Promise(() => {});
    const ctx = createCtx({
      deps: { importAuthorityTransport: () => neverSettlingImport }
    });

    const pending = loadTrends(ctx);

    const card = document.getElementById('sensor-trends-card');
    expect(card.getAttribute('aria-busy')).toBe('true');
    expect(document.querySelectorAll('[data-chart-state-layer][data-chart-state="loading"]')).toHaveLength(4);

    // Advancing just before 30 seconds should still be loading
    vi.advanceTimersByTime(29999);
    expect(card.getAttribute('aria-busy')).toBe('true');
    expect(document.querySelectorAll('[data-chart-state-layer][data-chart-state="loading"]')).toHaveLength(4);

    // At 30 seconds, deadline triggers bounded recovery
    vi.advanceTimersByTime(1);

    expect(card.getAttribute('aria-busy')).toBe('false');
    const layers = document.querySelectorAll('[data-chart-state-layer]');
    expect(layers).toHaveLength(4);
    for (const layer of layers) {
      expect(layer.getAttribute('data-chart-state')).toBe('error');
      expect(layer.textContent).toContain('unavailable');
      expect(layer.textContent).not.toContain('timed out');
      expect(layer.querySelector('button')).toBeNull();
    }

    const recovery = document.getElementById('sensor-trends-state');
    expect(recovery.textContent).toContain('Sensor telemetry unavailable');
    expect(recovery.textContent).toContain('timed out');
    expect(document.querySelectorAll('button[data-action="retry-trends"]')).toHaveLength(1);
    const retryBtn = recovery.querySelector('button[data-action="retry-trends"]');
    expect(retryBtn).not.toBeNull();
    retryBtn.click();
    expect(ctx.actions.loadTrends).toHaveBeenCalledTimes(1);

    // Avoid dangling unhandled promise in test environment
    void pending;
  });

  it('settles to retryable error state when transport loadTrends hangs', async () => {
    const transportHangs = deferred();
    let capturedToken;
    const mockTransport = {
      loadTrends: vi.fn((_ctx, options) => {
        capturedToken = options.token;
        return transportHangs.promise;
      })
    };
    const ctx = createCtx({
      deps: { importAuthorityTransport: async () => mockTransport }
    });

    const pending = loadTrends(ctx);
    await vi.advanceTimersByTimeAsync(0);

    expect(mockTransport.loadTrends).toHaveBeenCalledTimes(1);
    expect(capturedToken).toBeDefined();
    expect(capturedToken.signal.aborted).toBe(false);

    const card = document.getElementById('sensor-trends-card');
    expect(card.getAttribute('aria-busy')).toBe('true');

    // Reach 30-second timeout
    vi.advanceTimersByTime(30000);

    expect(card.getAttribute('aria-busy')).toBe('false');
    expect(capturedToken.signal.aborted).toBe(true);
    expect(document.querySelector('[data-chart-key="sensorTemp"] [data-chart-state-layer]').dataset.chartState).toBe('error');
    expect(document.getElementById('trends-workspace-status').textContent).toContain('timed out');

    // Avoid unhandled rejection
    transportHangs.resolve();
    await pending;
  });

  it('fences late work so late transport resolution cannot overwrite error state or publish charts', async () => {
    const transportDeferred = deferred();
    const mockTransport = {
      loadTrends: vi.fn(() => transportDeferred.promise)
    };
    const ctx = createCtx({
      deps: { importAuthorityTransport: async () => mockTransport }
    });

    const pending = loadTrends(ctx);
    await vi.advanceTimersByTimeAsync(0);

    // Timeout triggers
    vi.advanceTimersByTime(30000);

    const card = document.getElementById('sensor-trends-card');
    expect(card.getAttribute('aria-busy')).toBe('false');
    const stateLayer = document.querySelector('[data-chart-key="sensorTemp"] [data-chart-state-layer]');
    expect(stateLayer.dataset.chartState).toBe('error');

    // Late resolution after timeout
    transportDeferred.resolve();
    await pending;

    // Must remain in error state; late resolution does not overwrite
    expect(card.getAttribute('aria-busy')).toBe('false');
    expect(stateLayer.dataset.chartState).toBe('error');
    expect(document.querySelector('[data-chart-key="sensorTemp"] canvas').getAttribute('aria-hidden')).toBe('true');
  });

  it('fences late module import rejection so it does not overwrite timeout error with reload prompt', async () => {
    const importDeferred = deferred();
    const ctx = createCtx({
      deps: { importAuthorityTransport: () => importDeferred.promise }
    });

    const pending = loadTrends(ctx);

    // Timeout fires at 30 seconds
    vi.advanceTimersByTime(30000);

    const stateLayer = document.querySelector('[data-chart-key="sensorTemp"] [data-chart-state-layer]');
    expect(stateLayer.dataset.chartState).toBe('error');
    expect(document.querySelector('button[data-action="retry-trends"]')).not.toBeNull();
    expect(document.querySelector('button[data-action="reload-app"]')).toBeNull();

    // Late import failure at 35 seconds
    importDeferred.reject(new Error('Late network chunk failure'));
    await pending;

    // Should remain retryable timeout error, NOT overwritten by reload-app module error
    expect(stateLayer.dataset.chartState).toBe('error');
    expect(document.querySelector('button[data-action="retry-trends"]')).not.toBeNull();
    expect(document.querySelector('button[data-action="reload-app"]')).toBeNull();
    expect(document.getElementById('trends-workspace-status').textContent).not.toContain('Application error');
  });

  it('clears the deadline when loadTrends succeeds normally before 30 seconds', async () => {
    const mockTransport = {
      loadTrends: vi.fn().mockImplementation(async ctx => {
        // Normal settlement marks sensor domain not busy
        document.getElementById('sensor-trends-card').setAttribute('aria-busy', 'false');
        for (const [key] of SENSOR_CARDS) {
          const c = document.querySelector(`[data-chart-key="${key}"]`);
          c.querySelector('[data-chart-state-layer]').setAttribute('data-chart-state', 'populated');
        }
      })
    };
    const ctx = createCtx({
      deps: { importAuthorityTransport: async () => mockTransport }
    });

    const pending = loadTrends(ctx);
    await vi.advanceTimersByTimeAsync(100);
    await pending;

    expect(mockTransport.loadTrends).toHaveBeenCalledTimes(1);
    expect(document.getElementById('sensor-trends-card').getAttribute('aria-busy')).toBe('false');
    expect(document.querySelector('[data-chart-key="sensorTemp"] [data-chart-state-layer]').dataset.chartState).toBe('populated');

    // Advance far past the 30-second deadline
    vi.advanceTimersByTime(35000);

    // Error state must NOT appear because timer was cleared upon normal settlement
    expect(document.querySelector('[data-chart-key="sensorTemp"] [data-chart-state-layer]').dataset.chartState).toBe('populated');
    expect(document.querySelector('button[data-action="retry-trends"]')).toBeNull();
    expect(ctx.state._trendsLoadTimer).toBeNull();
  });

  it('does not allow an older deadline to mark a superseding newer request as errored', async () => {
    const firstDeferred = deferred();
    const secondDeferred = deferred();

    let callCount = 0;
    const mockTransport = {
      loadTrends: vi.fn().mockImplementation(() => {
        callCount++;
        return callCount === 1 ? firstDeferred.promise : secondDeferred.promise;
      })
    };
    const ctx = createCtx({
      deps: { importAuthorityTransport: async () => mockTransport }
    });

    // Request 1 starts at t = 0
    const pending1 = loadTrends(ctx);
    await vi.advanceTimersByTimeAsync(0);
    expect(ctx.state.trendsFetchGeneration).toBe(1);

    // At t = 10s, user changes range or retries (Request 2 starts)
    vi.advanceTimersByTime(10000);
    ctx.state.activeTrendRange = '7d';
    const pending2 = loadTrends(ctx);
    await vi.advanceTimersByTimeAsync(0);
    expect(ctx.state.trendsFetchGeneration).toBe(2);

    // Advance to t = 30s (when Request 1's timer would have fired if not cancelled)
    vi.advanceTimersByTime(20000);

    // Request 2 is still current and has only been in flight for 20s; it must NOT be errored by Request 1
    const card = document.getElementById('sensor-trends-card');
    expect(card.getAttribute('aria-busy')).toBe('true');
    expect(document.querySelectorAll('[data-chart-state-layer][data-chart-state="loading"]')).toHaveLength(4);
    expect(document.querySelector('button[data-action="retry-trends"]')).toBeNull();

    // Advance another 10s (reaching 30s for Request 2)
    vi.advanceTimersByTime(10000);

    // Now Request 2's own deadline elapses and marks error
    expect(card.getAttribute('aria-busy')).toBe('false');
    expect(document.querySelector('[data-chart-key="sensorTemp"] [data-chart-state-layer]').dataset.chartState).toBe('error');

    firstDeferred.resolve();
    secondDeferred.resolve();
    await Promise.all([pending1, pending2]);
  });

  it('cancels deadline when request signal is aborted externally', async () => {
    const neverSettling = new Promise(() => {});
    const ctx = createCtx({
      deps: { importAuthorityTransport: () => neverSettling }
    });

    const pending = loadTrends(ctx);

    // Abort controller at t = 5s
    vi.advanceTimersByTime(5000);
    ctx.state.trendsAbortController.abort();

    // Advance past 30s
    vi.advanceTimersByTime(30000);

    // Timer was cancelled and does not run settleTrendsTimeout
    expect(document.querySelector('button[data-action="retry-trends"]')).toBeNull();

    void pending;
  });

  it('exercises real authority-transport and sensor-charts publication rejection after 30s deadline', async () => {
    HTMLCanvasElement.prototype.getContext = function () { return { canvas: this }; };

    const charts = [];
    class Chart {
      constructor(context, config) {
        this.ctx = context;
        this.canvas = context.canvas;
        this.config = config;
        this.data = config.data;
        this.options = config.options;
        this.width = 300;
        this.height = 150;
        this.chartArea = { left: 10, top: 10, right: 290, bottom: 140 };
        this.destroy = vi.fn(() => { this.destroyed = true; });
        this.update = vi.fn();
        this.isDatasetVisible = () => true;
        this.setDatasetVisibility = vi.fn();
        charts.push(this);
      }
      static getChart(canvas) {
        return charts.find(chart => chart.canvas === canvas && !chart.destroyed);
      }
    }
    const paint = chart => chart.config?.plugins?.forEach(plugin => plugin.afterRender?.(chart));

    const windowData = {
      id: 'real-publication-window',
      mode: 'rolling_24h',
      range: '1d',
      timezone: 'UTC',
      start_at: '2026-06-18T12:00:00Z',
      end_at: '2026-06-19T12:00:00Z',
      anchor_at: '2026-06-19T12:00:00Z'
    };
    const sensorPayload = {
      contract_version: 'sensor-telemetry-v2',
      window: windowData,
      range: '1d',
      aggregation: 'hourly averages',
      probe_series: [{ series_id: 'p1', name: 'Warm side' }, { series_id: 'p2', name: 'Cool side' }],
      buckets: [{
        key: '2026-06-18T12:00:00Z',
        local_date: '2026-06-18',
        local_time: '12:00',
        temp_c: 24,
        humidity_pct: 60,
        temp_gradient_c: 4,
        humidity_spread_pct: 10,
        ambient_temp_delta_c: 2,
        ambient_humidity_delta_pct: 5,
        probes: { p1: { temp_c: 26, humidity_pct: 55 }, p2: { temp_c: 22, humidity_pct: 65 } }
      }],
      metadata: { usable_rows: 24, source_policy: 'server_sensor_authority', ambient_available: true }
    };

    vi.stubGlobal('fetch', vi.fn(async (url, opts) => {
      if (opts?.signal?.aborted) {
        throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
      }
      if (url.includes('/api/sensor-trends')) {
        return { ok: true, json: async () => sensorPayload };
      }
      if (url.includes('/api/environment-events')) {
        return { ok: true, json: async () => ({ contract_version: 'trend-window-v1', window: windowData, events: [] }) };
      }
      if (url.includes('/api/baseline')) {
        return { ok: true, json: async () => ({ data: {} }) };
      }
      return { ok: true, json: async () => ({}) };
    }));

    const realTransport = await import('../../public/app/features/trends/authority-transport.js');
    const realSensorCharts = await import('../../public/app/features/trends/sensor-charts.js');

    const ctx = createCtx({
      state: {
        currentConfig: { temperatureUnit: 'c' },
        currentConfigTerrarium: 'gaia'
      },
      deps: {
        importAuthorityTransport: async () => realTransport,
        importSensorCharts: async () => realSensorCharts,
        Chart,
        cssChartColor: (_, fallback) => fallback,
        readThemeColor: (_, fallback) => fallback
      }
    });

    const pending = loadTrends(ctx);

    // Allow actual authority-transport and real sensor-charts renderer to create pending draft charts
    for (let i = 0; i < 20 && charts.length < 4; i++) {
      await vi.advanceTimersByTimeAsync(0);
    }

    expect(charts).toHaveLength(4);
    expect(ctx.state._pendingTrendDrafts).not.toBeNull();
    expect(charts.every(c => !c.destroyed)).toBe(true);

    // Reach 30-second deadline before paint callbacks run
    vi.advanceTimersByTime(30000);

    const card = document.getElementById('sensor-trends-card');
    expect(card.getAttribute('aria-busy')).toBe('false');
    const stateLayer = document.querySelector('[data-chart-key="sensorTemp"] [data-chart-state-layer]');
    expect(stateLayer.dataset.chartState).toBe('error');
    expect(document.querySelectorAll('#sensor-trends-state button[data-action="retry-trends"]')).toHaveLength(1);

    // Now invoke late paint callbacks from the real Chart.js lifecycle
    charts.forEach(paint);
    await pending;

    // Assert sensor stays in retryable error and aria-busy remains false
    expect(card.getAttribute('aria-busy')).toBe('false');
    expect(stateLayer.dataset.chartState).toBe('error');
    expect(document.querySelectorAll('#sensor-trends-state button[data-action="retry-trends"]')).toHaveLength(1);

    // Assert no stale chart was published
    expect(document.querySelectorAll('[data-chart-state="populated"]')).toHaveLength(0);
    expect(Object.values(ctx.state.trendCharts || {}).filter(Boolean)).toHaveLength(0);

    // Assert rendered chart drafts were destroyed and released
    expect(ctx.state._pendingTrendDrafts).toBeNull();
    expect(charts.every(c => c.destroyed)).toBe(true);
  });
});
