import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createInitialAppState } from '../../public/app/app-state.js';
import { loadTrends } from '../../public/app/features/trends/index.js';
import {
  captureTrendRequestToken,
  enterTrendsLoading,
  isTokenCurrent,
  revealDomainPopulated,
  setDomainEmpty,
  setDomainError,
  showModuleLoadError
} from '../../public/app/features/trends/chart-state.js';
import { createChartReadinessPlugin } from '../../public/app/features/trends/chart-construction.js';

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
    <input id="trend-overlay-targets" type="checkbox" checked>
    <input id="trend-overlay-schedules" type="checkbox">
    <input id="trend-overlay-events" type="checkbox" checked>
    <p id="trends-workspace-status" role="status" aria-live="polite"></p>
    <section id="sensor-trends-card" data-domain="sensor" aria-busy="true">
      <div id="sensor-trends-state"></div>
      <div id="sensor-insights-grid"></div>
      ${SENSOR_CARDS.map(cardMarkup).join('')}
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

describe('Trends chart state controller', () => {
  beforeEach(setupDom);

  afterEach(() => {
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('captures and freezes the complete request identity before asynchronous work', () => {
    const ctx = createCtx({
      state: {
        currentConfig: { temperatureUnit: 'f' },
        currentConfigTerrarium: 'gaia'
      }
    });

    const first = captureTrendRequestToken(ctx);
    ctx.state.selectedDate = '2026-06-20';
    document.getElementById('trend-overlay-targets').checked = false;

    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first.overlayPrefs)).toBe(true);
    expect(first).toMatchObject({
      generation: 1,
      terrarium: 'gaia',
      date: '2026-06-19',
      range: '1d',
      comparison: 'none',
      unitSettled: true,
      unit: 'f',
      overlayPrefs: { targets: true, schedules: false, events: false }
    });
    expect(isTokenCurrent(ctx, first)).toBe(false);

    ctx.state.selectedDate = '2026-06-19';
    const second = captureTrendRequestToken(ctx);
    expect(first.signal.aborted).toBe(true);
    expect(second.generation).toBe(2);
  });

  it('enters loading synchronously before the authority module import settles', async () => {
    const authorityImport = deferred();
    const transportLoad = vi.fn().mockResolvedValue(undefined);
    const ctx = createCtx({ deps: { importAuthorityTransport: () => authorityImport.promise } });

    const result = loadTrends(ctx);

    expect(ctx.state.trendsFetchGeneration).toBe(1);
    expect(document.getElementById('sensor-trends-card').getAttribute('aria-busy')).toBe('true');
    expect(document.querySelectorAll('[data-chart-state-layer][data-chart-state="loading"]')).toHaveLength(4);
    expect([...document.querySelectorAll('canvas')].every(canvas => canvas.getAttribute('aria-hidden') === 'true')).toBe(true);
    expect(document.getElementById('trends-workspace-status').textContent).toContain('Loading sensor trends');

    authorityImport.resolve({ loadTrends: transportLoad });
    await result;
    expect(transportLoad).toHaveBeenCalledWith(ctx, {
      token: expect.objectContaining({ generation: 1, date: '2026-06-19' })
    });
  });

  it('uses refreshing covers when a domain already has committed charts', () => {
    const ctx = createCtx({ state: { trendCharts: { sensorTemp: {} } } });
    const token = captureTrendRequestToken(ctx);

    enterTrendsLoading(ctx, token);

    expect(document.querySelector('[data-chart-key="sensorTemp"] [data-chart-state-layer]').dataset.chartState).toBe('refreshing');
    expect(document.querySelector('[data-chart-key="sensorHumidity"] [data-chart-state-layer]').textContent).toContain('Refreshing Humidity');
  });

  it('ignores all terminal mutations from a stale generation', () => {
    const ctx = createCtx();
    const stale = captureTrendRequestToken(ctx);
    enterTrendsLoading(ctx, stale);
    ctx.state.trendsFetchGeneration = 2;

    setDomainError(ctx, stale, 'sensor', { detail: 'stale failure' });
    setDomainEmpty(ctx, stale, 'sensor');
    revealDomainPopulated(ctx, stale, 'sensor', { populatedKeys: ['sensorTemp'] });

    expect(document.querySelector('[data-chart-key="sensorTemp"] [data-chart-state-layer]').dataset.chartState).toBe('loading');
    expect(document.getElementById('sensor-trends-card').getAttribute('aria-busy')).toBe('true');
    expect(document.body.textContent).not.toContain('stale failure');
  });

  it('reports readiness only from afterRender with valid non-zero chart geometry', () => {
    const ready = vi.fn();
    const plugin = createChartReadinessPlugin('plant', ready);
    const chart = { width: 0, height: 100, chartArea: { left: 10, right: 90, top: 10, bottom: 90 } };

    plugin.afterRender(chart);
    chart.width = 100;
    chart.chartArea = { left: 10, right: 10, top: 10, bottom: 90 };
    plugin.afterRender(chart);
    expect(ready).not.toHaveBeenCalled();

    chart.chartArea = { left: 10, right: 90, top: 10, bottom: 90 };
    plugin.afterRender(chart);
    plugin.afterRender(chart);
    expect(ready).toHaveBeenCalledTimes(1);
    expect(ready).toHaveBeenCalledWith('plant', chart);
    expect(plugin).not.toHaveProperty('afterDraw');
  });

  it('settles empty and populated domains with truthful busy/canvas state', () => {
    const ctx = createCtx();
    const token = captureTrendRequestToken(ctx);
    enterTrendsLoading(ctx, token);

    setDomainEmpty(ctx, token, 'sensor', {
      title: 'No readings in this range',
      detail: 'Choose another date.'
    });
    expect(document.querySelector('[data-chart-key="sensorTemp"] [data-chart-state-layer]').dataset.chartState).toBe('empty');
    revealDomainPopulated(ctx, token, 'sensor', {
      populatedKeys: ['sensorTemp', 'sensorHumidity', 'sensorGradient'],
      unavailableKeys: ['sensorDelta']
    });

    expect(document.getElementById('sensor-trends-card').getAttribute('aria-busy')).toBe('false');
    expect(document.querySelector('[data-chart-key="sensorTemp"] [data-chart-state-layer]').dataset.chartState).toBe('populated');
    expect(document.getElementById('chart-sensor-temp').getAttribute('aria-hidden')).toBe('false');
    expect(document.getElementById('chart-sensor-delta').getAttribute('aria-hidden')).toBe('true');
  });

  it('restores retry focus to the equivalent action or a stable range control', () => {
    const ctx = createCtx();
    const first = captureTrendRequestToken(ctx);
    setDomainError(ctx, first, 'sensor', { detail: 'temporary failure' });
    const retry = document.querySelector('#sensor-trends-state button[data-action="retry-trends"]');
    retry.focus();

    const second = captureTrendRequestToken(ctx);
    enterTrendsLoading(ctx, second);
    setDomainError(ctx, second, 'sensor', { detail: 'still failing' });
    expect(document.activeElement).toBe(document.querySelector('#sensor-trends-state button[data-action="retry-trends"]'));

    const third = captureTrendRequestToken(ctx);
    enterTrendsLoading(ctx, third);
    revealDomainPopulated(ctx, third, 'sensor', { populatedKeys: SENSOR_CARDS.map(([key]) => key) });
    expect(document.activeElement).toBe(document.querySelector('.chart-range-chip[aria-pressed="true"]'));
  });

  it('activates actual sensor recovery control and restores focus after repeated failure and after success', () => {
    const ctx = createCtx();
    const first = captureTrendRequestToken(ctx);
    enterTrendsLoading(ctx, first);
    setDomainError(ctx, first, 'sensor', { detail: 'sensor hub offline' });

    const sensorRetry = document.querySelector('#sensor-trends-state button[data-action="retry-trends"]');
    expect(sensorRetry).not.toBeNull();
    sensorRetry.focus();
    expect(document.activeElement).toBe(sensorRetry);

    // Activate actual sensor recovery control by clicking it
    sensorRetry.click();
    expect(ctx.actions.loadTrends).toHaveBeenCalledTimes(1);

    // Generation 2 starts and enters loading
    const second = captureTrendRequestToken(ctx);
    enterTrendsLoading(ctx, second);

    // Repeated failure
    setDomainError(ctx, second, 'sensor', { detail: 'still failing' });
    const newSensorRetry = document.querySelector('#sensor-trends-state button[data-action="retry-trends"]');
    expect(document.activeElement).toBe(newSensorRetry);

    // Activate recovery control again
    newSensorRetry.click();
    expect(ctx.actions.loadTrends).toHaveBeenCalledTimes(2);

    // Generation 3 succeeds
    const third = captureTrendRequestToken(ctx);
    enterTrendsLoading(ctx, third);
    revealDomainPopulated(ctx, third, 'sensor', { populatedKeys: SENSOR_CARDS.map(([key]) => key) });

    // Focus restored to stable range chip without scrolling
    expect(document.activeElement).toBe(document.querySelector('.chart-range-chip[aria-pressed="true"]'));
  });

  it('shows reload actions for lazy-module failures rather than a retry import', () => {
    const ctx = createCtx();
    const token = captureTrendRequestToken(ctx);
    enterTrendsLoading(ctx, token);

    showModuleLoadError(ctx, token, new Error('chunk unavailable'));

    expect(document.getElementById('sensor-trends-card').getAttribute('aria-busy')).toBe('false');
    expect(document.querySelectorAll('button[data-action="reload-app"]')).toHaveLength(1);
    expect(document.querySelectorAll('[data-chart-state="error"]')).toHaveLength(4);
    expect(document.getElementById('sensor-trends-state').textContent).toContain('Reload app');
    expect(document.body.textContent).not.toContain('chunk unavailable');
    expect(document.querySelector('button[data-action="retry-trends"]')).toBeNull();
    expect(document.getElementById('trends-workspace-status').textContent).toContain('reload the app');
  });

  it('renders hostile state detail as text instead of executable markup', () => {
    const ctx = createCtx();
    const token = captureTrendRequestToken(ctx);
    const detail = '<img src=x onerror=alert(1)>';

    setDomainError(ctx, token, 'sensor', { detail });

    const state = document.getElementById('sensor-trends-state');
    expect(document.querySelector('img')).toBeNull();
    expect(state.textContent).toContain(detail);
    for (const layer of document.querySelectorAll('[data-chart-state-layer]')) expect(layer.textContent).not.toContain(detail);
  });
});
