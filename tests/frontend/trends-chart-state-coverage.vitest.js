import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createInitialAppState } from '../../public/app/app-state.js';
import {
  captureTrendRequestToken,
  clearChartSlots,
  enterTrendsLoading,
  getChartCard,
  isTokenCurrent,
  pendingTrendDraftCharts,
  registerTrendDraftBatch,
  releaseTrendDraftBatch,
  revealDomainPopulated,
  setCardStateLayer,
  setCardUnavailable,
  setDomainEmpty,
  setDomainError,
  setDomainUnavailable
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
    <div data-chart-slot="series-controls">
      <button type="button" class="btn-control">Toggle series</button>
    </div>
    <div class="chart-wrapper">
      <canvas id="${canvasId}" aria-hidden="true"></canvas>
      <div class="chart-plot-state" data-chart-state-layer data-chart-state="loading"></div>
    </div>
    <div data-chart-slot="timeline"></div>
    <div data-chart-slot="notes" data-chart-note="active">Note content</div>
    <p id="chart-summary-${key}" data-chart-slot="summary">Summary text</p>
  </article>`;
}

function setupDom() {
  HTMLCanvasElement.prototype.getContext = function getContext() {
    return {
      fillRect: vi.fn(),
      clearRect: vi.fn(),
      getImageData: vi.fn(() => ({ data: new Array(4) })),
      putImageData: vi.fn(),
      createImageData: vi.fn(() => []),
      setTransform: vi.fn(),
      drawImage: vi.fn(),
      save: vi.fn(),
      fillText: vi.fn(),
      restore: vi.fn(),
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      closePath: vi.fn(),
      stroke: vi.fn(),
      arc: vi.fn(),
      fill: vi.fn(),
      measureText: vi.fn(() => ({ width: 0 })),
      transform: vi.fn(),
      rect: vi.fn(),
      clip: vi.fn()
    };
  };

  document.body.innerHTML = `
    <button type="button" class="chart-range-chip active" aria-pressed="true">24h</button>
    <select id="trend-comparison-select"><option value="none">None</option></select>
    <input id="trend-overlay-targets" type="checkbox" checked>
    <input id="trend-overlay-schedules" type="checkbox">
    <input id="trend-overlay-events" type="checkbox" checked>
    <p id="trends-workspace-status" role="status" aria-live="polite"></p>
    <section id="sensor-trends-card" data-domain="sensor" aria-busy="true">
      <span id="sensor-trends-meta"></span>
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
    currentConfig: { temperatureUnit: 'c' },
    currentConfigTerrarium: 'gaia',
    ...overrides.state
  };
  return {
    state,
    deps: {
      document,
      window,
      requestContextIsCurrent: request => request.terrarium === state.activeTerrarium && request.date === state.selectedDate,
      renderEmptyState: ({ title, message }) => `<div class="empty">${title}: ${message}</div>`,
      renderErrorState: ({ title, message }) => `<div class="error">${title}: ${message}</div>`,
      ...overrides.deps
    },
    actions: {
      loadTrends: vi.fn(),
      showToast: vi.fn(),
      ...overrides.actions
    }
  };
}

describe('trends chart-state coverage', () => {
  beforeEach(setupDom);

  afterEach(() => {
    document.body.innerHTML = '';
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe('isTokenCurrent token mismatch axes', () => {
    it('rejects tokens across all mismatch axes', () => {
      const ctx = createCtx();
      const token = captureTrendRequestToken(ctx);

      expect(isTokenCurrent(ctx, token)).toBe(true);

      ctx.state.activeTrendRange = '7d';
      expect(isTokenCurrent(ctx, token)).toBe(false);
      ctx.state.activeTrendRange = token.range;

      ctx.state.activeTrendComparison = 'previous_week';
      expect(isTokenCurrent(ctx, token)).toBe(false);
      ctx.state.activeTrendComparison = token.comparison;

      ctx.state.selectedDate = '2026-06-20';
      expect(isTokenCurrent(ctx, token)).toBe(false);
      ctx.state.selectedDate = token.date;

      ctx.state.activeTerrarium = 'desert';
      expect(isTokenCurrent(ctx, token)).toBe(false);
      ctx.state.activeTerrarium = token.terrarium;

      expect(isTokenCurrent(ctx, null)).toBe(false);

      token.abortController.abort();
      expect(isTokenCurrent(ctx, token)).toBe(false);
    });

    it('respects requestContextIsCurrent dependency rejection and fallback', () => {
      const ctx = createCtx();
      const token = captureTrendRequestToken(ctx);

      ctx.deps.requestContextIsCurrent = vi.fn(() => false);
      expect(isTokenCurrent(ctx, token)).toBe(false);
      expect(ctx.deps.requestContextIsCurrent).toHaveBeenCalledWith(token);

      ctx.deps.requestContextIsCurrent = undefined;
      expect(isTokenCurrent(ctx, token)).toBe(true);
    });
  });

  describe('DOM lookups, fallbacks, and missing DOM resilience', () => {
    it('looks up chart card by canvas ID fallback and handles missing cards', () => {
      const card = getChartCard(document, 'sensorTemp');
      expect(card).toBeTruthy();

      card.removeAttribute('data-chart-key');
      const fallbackCard = getChartCard(document, 'sensorTemp');
      expect(fallbackCard).toBe(card);

      const unknownCard = getChartCard(document, 'nonexistent_key');
      expect(unknownCard).toBeNull();
    });

    it('handles missing or partial DOM gracefully in state layer and slot mutators', () => {
      expect(() => setCardStateLayer(null, 'loading', '')).not.toThrow();
      expect(() => clearChartSlots(null)).not.toThrow();
      expect(() => setCardUnavailable(null, 'sensorTemp')).not.toThrow();

      const bareCard = document.createElement('div');
      bareCard.className = 'trend-chart-card';
      setCardStateLayer(bareCard, 'loading', '<span>Loading...</span>');
      expect(bareCard.getAttribute('data-chart-outcome')).toBe('loading');
      expect(bareCard.querySelector('[data-chart-state-layer]').textContent).toBe('Loading...');

      const tempCard = getChartCard(document, 'sensorTemp');
      expect(tempCard.querySelector('[data-chart-slot="notes"]').getAttribute('data-chart-note')).toBe('active');
      clearChartSlots(tempCard);
      expect(tempCard.querySelector('[data-chart-slot="notes"]').hasAttribute('data-chart-note')).toBe(false);
      expect(tempCard.querySelector('[data-chart-slot="summary"]').textContent).toBe('');
    });

    it('cleans terminal chart slots and restores focus when focus was inside controls', () => {
      const card = getChartCard(document, 'sensorTemp');
      const controlBtn = card.querySelector('.btn-control');
      controlBtn.focus();
      expect(document.activeElement).toBe(controlBtn);

      setCardUnavailable(document, 'sensorTemp');
      expect(card.querySelector('[data-chart-slot="series-controls"]').children).toHaveLength(0);
      expect(document.activeElement).toBe(document.querySelector('.chart-range-chip[aria-pressed="true"]'));

      const card2 = getChartCard(document, 'sensorHumidity');
      const legacyControls = document.createElement('div');
      legacyControls.className = 'chart-series-controls';
      card2.querySelector('[data-chart-slot="series-controls"]').remove();
      card2.appendChild(legacyControls);

      setCardUnavailable(document, 'sensorHumidity');
      expect(card2.querySelector('.chart-series-controls')).toBeNull();
    });

    it('handles null document across state lifecycle functions without error', () => {
      const ctx = createCtx({ deps: { document: null } });
      const token = captureTrendRequestToken(ctx);

      expect(() => enterTrendsLoading(ctx, token)).not.toThrow();
      expect(() => setDomainError(ctx, token, 'sensor')).not.toThrow();
      expect(() => setDomainEmpty(ctx, token, 'sensor')).not.toThrow();
      expect(() => setDomainUnavailable(ctx, token, 'sensor')).not.toThrow();
      expect(() => revealDomainPopulated(ctx, token, 'sensor')).not.toThrow();
    });
  });

  describe('Action button wiring (Reload and Retry)', () => {
    it('executes window.location.reload when reload button is clicked', () => {
      const reloadMock = vi.fn();
      const mockWindow = { location: { reload: reloadMock } };
      const ctx = createCtx({ deps: { window: mockWindow } });
      const token = captureTrendRequestToken(ctx);

      setDomainError(ctx, token, 'sensor', { action: 'reload' });
      const reloadBtn = document.querySelector('#sensor-trends-state button[data-action="reload-app"]');
      expect(reloadBtn).toBeTruthy();

      reloadBtn.click();
      expect(reloadMock).toHaveBeenCalledTimes(1);
    });

    it('safely handles missing window or location on reload click', () => {
      const ctx = createCtx({ deps: { window: {} } });
      const token = captureTrendRequestToken(ctx);

      setDomainError(ctx, token, 'sensor', { action: 'reload' });
      const reloadBtn = document.querySelector('#sensor-trends-state button[data-action="reload-app"]');
      expect(() => reloadBtn.click()).not.toThrow();
    });

    it('executes ctx.actions.loadTrends or ctx.deps.loadTrends on retry click', () => {
      const actionsLoadTrends = vi.fn();
      const ctx1 = createCtx({ actions: { loadTrends: actionsLoadTrends } });
      const token1 = captureTrendRequestToken(ctx1);

      setDomainError(ctx1, token1, 'sensor', { action: 'retry' });
      const retryBtn1 = document.querySelector('#sensor-trends-state button[data-action="retry-trends"]');
      retryBtn1.click();
      expect(actionsLoadTrends).toHaveBeenCalledTimes(1);

      const depsLoadTrends = vi.fn();
      const ctx2 = createCtx({ actions: { loadTrends: null }, deps: { loadTrends: depsLoadTrends } });
      const token2 = captureTrendRequestToken(ctx2);

      setDomainError(ctx2, token2, 'sensor', { action: 'retry' });
      const retryBtn2 = document.querySelector('#sensor-trends-state button[data-action="retry-trends"]');
      retryBtn2.click();
      expect(depsLoadTrends).toHaveBeenCalledTimes(1);
    });
  });

  describe('setDomainUnavailable and setCardUnavailable', () => {
    it('marks domain unavailable, hides canvases, and announces status', () => {
      const ctx = createCtx();
      const token = captureTrendRequestToken(ctx);

      setDomainUnavailable(ctx, token, 'sensor', {
        title: 'Sensor telemetry unavailable',
        detail: 'Hardware disconnected'
      });

      expect(document.getElementById('sensor-trends-card').getAttribute('aria-busy')).toBe('false');
      for (const [key] of SENSOR_CARDS) {
        const card = getChartCard(document, key);
        expect(card.getAttribute('data-chart-outcome')).toBe('unavailable');
        expect(card.querySelector('[data-chart-state-layer]').dataset.chartState).toBe('unavailable');
        expect(card.querySelector('canvas').getAttribute('aria-hidden')).toBe('true');
      }
      expect(document.getElementById('trends-workspace-status').textContent).toBe('Sensor telemetry unavailable');
    });

    it('sets single card unavailable and restores focus if focus was in controls', () => {
      expect(() => setCardUnavailable(document, 'nonexistent_key')).not.toThrow();

      const card = getChartCard(document, 'sensorDelta');
      const btn = card.querySelector('.btn-control');
      btn.focus();

      setCardUnavailable(document, 'sensorDelta', { title: 'Delta not supported', detail: 'No reference' });
      expect(card.getAttribute('data-chart-outcome')).toBe('unavailable');
      expect(card.querySelector('canvas').getAttribute('aria-hidden')).toBe('true');
      expect(card.querySelector('[data-chart-state-layer]').textContent).toContain('Delta not supported');
      expect(document.activeElement).toBe(document.querySelector('.chart-range-chip[aria-pressed="true"]'));
    });
  });

  describe('Draft batch lifecycle and pendingTrendDraftCharts', () => {
    it('registers, queries, and releases draft batches', () => {
      const ctx = createCtx();
      const token = captureTrendRequestToken(ctx);

      expect(pendingTrendDraftCharts(ctx)).toEqual([]);
      expect(releaseTrendDraftBatch(ctx, 'invalid_key', {})).toBe(false);

      const chart1 = { canvas: {}, resize: vi.fn() };
      const chart2 = { canvas: {}, resize: vi.fn() };
      const batchMap = { sensorTemp: chart1, sensorHumidity: chart2 };

      const batchKey = registerTrendDraftBatch(ctx, token, 'sensor', batchMap);
      expect(batchKey).toBe(`${token.generation}:sensor`);
      expect(pendingTrendDraftCharts(ctx)).toEqual([chart1, chart2]);

      const singleChart = { canvas: {}, resize: vi.fn() };
      const singleKey = registerTrendDraftBatch(ctx, token, 'sensorExtra', singleChart);
      expect(pendingTrendDraftCharts(ctx)).toHaveLength(3);

      expect(releaseTrendDraftBatch(ctx, batchKey, {})).toBe(false);
      expect(releaseTrendDraftBatch(ctx, batchKey, batchMap)).toBe(true);
      expect(pendingTrendDraftCharts(ctx)).toEqual([singleChart]);

      expect(releaseTrendDraftBatch(ctx, singleKey, singleChart)).toBe(true);
      expect(ctx.state._pendingTrendDrafts).toBeNull();
      expect(pendingTrendDraftCharts(ctx)).toEqual([]);
    });

    it('handles malformed batch items in pendingTrendDraftCharts safely', () => {
      const ctx = createCtx({
        state: {
          _pendingTrendDrafts: {
            '1:invalid': null,
            '1:string': 'not a chart',
            '1:empty': {}
          }
        }
      });
      expect(pendingTrendDraftCharts(ctx)).toEqual([]);
    });
  });

  describe('revealDomainPopulated partial and announcement branches', () => {
    it('sets partial state and marks canvases visible or hidden based on key lists', () => {
      const ctx = createCtx();
      const token = captureTrendRequestToken(ctx);

      revealDomainPopulated(ctx, token, 'sensor', {
        populatedKeys: ['sensorTemp'],
        partialKeys: ['sensorHumidity'],
        unavailableKeys: ['sensorGradient'],
        announcement: 'Sensor trends partially loaded'
      });

      expect(document.getElementById('sensor-trends-card').getAttribute('aria-busy')).toBe('false');
      expect(getChartCard(document, 'sensorTemp').querySelector('[data-chart-state-layer]').dataset.chartState).toBe('populated');
      expect(getChartCard(document, 'sensorTemp').querySelector('canvas').getAttribute('aria-hidden')).toBe('false');

      expect(getChartCard(document, 'sensorHumidity').querySelector('[data-chart-state-layer]').dataset.chartState).toBe('partial');
      expect(getChartCard(document, 'sensorHumidity').querySelector('canvas').getAttribute('aria-hidden')).toBe('false');

      expect(getChartCard(document, 'sensorGradient').querySelector('canvas').getAttribute('aria-hidden')).toBe('true');
      expect(document.getElementById('trends-workspace-status').textContent).toBe('Sensor trends partially loaded');
    });
  });

  describe('Chart readiness plugin and geometry checks', () => {
    it('ignores charts with missing or incomplete geometry and accepts width/height computed from area bounds', () => {
      const readySpy = vi.fn();
      const plugin = createChartReadinessPlugin('sensorTemp', readySpy);

      plugin.afterRender(null);
      expect(readySpy).not.toHaveBeenCalled();

      plugin.afterRender({ width: -10, height: 100 });
      expect(readySpy).not.toHaveBeenCalled();

      plugin.afterRender({ width: 100, height: 100, chartArea: null });
      expect(readySpy).not.toHaveBeenCalled();

      const chartWithDerivedBounds = {
        width: 100,
        height: 100,
        chartArea: { left: 10, right: 90, top: 10, bottom: 90 }
      };
      plugin.afterRender(chartWithDerivedBounds);
      expect(readySpy).toHaveBeenCalledWith('sensorTemp', chartWithDerivedBounds);
    });
  });

  describe('Focus restoration edge cases', () => {
    it('falls back to comparison select when range chip is missing', () => {
      const chip = document.querySelector('.chart-range-chip');
      chip.remove();

      const card = getChartCard(document, 'sensorTemp');
      const btn = card.querySelector('.btn-control');
      btn.focus();

      setCardUnavailable(document, 'sensorTemp');
      expect(document.activeElement).toBe(document.getElementById('trend-comparison-select'));
    });

    it.each(['summary', 'button', 'input', 'missing'])('restores the %s Series control only after the latest refresh settles', kind => {
      const ctx = createCtx();
      const slot = getChartCard(document, 'sensorTemp').querySelector('[data-chart-slot="series-controls"]');
      const markup = '<details class="chart-series-controls" open><summary>Series</summary><input data-series-key="probe"><button>Hide all</button></details>';
      slot.innerHTML = markup;
      const previous = slot.querySelector(kind === 'missing' ? 'input' : kind);
      previous.focus();
      const first = captureTrendRequestToken(ctx);
      enterTrendsLoading(ctx, first);
      previous.blur();
      const latest = captureTrendRequestToken(ctx);
      enterTrendsLoading(ctx, latest);
      slot.innerHTML = kind === 'missing' ? markup.replace('probe', 'other') : markup;
      revealDomainPopulated(ctx, first, 'sensor', { populatedKeys: ['sensorTemp'] });
      expect(document.activeElement).toBe(document.body);
      revealDomainPopulated(ctx, latest, 'sensor', { populatedKeys: ['sensorTemp'] });
      expect(document.activeElement).toBe(slot.querySelector(kind === 'missing' ? 'summary' : kind));
      expect(ctx.state._trendFocusRestore).toBeNull();
    });

    it('clears pending focus restore if activeElement is already another valid element', () => {
      const ctx = createCtx();
      const token = captureTrendRequestToken(ctx);

      setDomainError(ctx, token, 'sensor', { action: 'retry' });
      const retryBtn = document.querySelector('#sensor-trends-state button[data-action="retry-trends"]');
      retryBtn.focus();

      const nextToken = captureTrendRequestToken(ctx);
      enterTrendsLoading(ctx, nextToken);
      expect(ctx.state._trendFocusRestore).toBeTruthy();

      document.getElementById('trend-comparison-select').focus();
      revealDomainPopulated(ctx, nextToken, 'sensor', { populatedKeys: ['sensorTemp'] });
      expect(ctx.state._trendFocusRestore).toBeNull();
    });
  });
});
