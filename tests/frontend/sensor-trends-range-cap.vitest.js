// BW-07 PR4 frontend UX: sensor telemetry is server-canonical history capped at one year, but
// the shared trend range strip also drives observation trends (which still support 2y). A 2y
// selection must render a clear, sensor-specific "limited to 1 year" state and must never issue
// a /api/sensor-trends request — see docs/features/blue-whale-bw07-authority.md and
// DESIGN.md → "Mobile and date ranges".
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadTrends } from '../../public/app/features/trends/index.js';
import { SENSOR_TREND_MAX_RANGE_DAYS, sensorTrendRangeExceedsMax } from '../../public/app/features/trends/view-model.js';

function sensorTrendsDom() {
  document.body.innerHTML = `
    <div class="trends-grid">
      <div class="trend-chart-card"><canvas id="chart-plant-health"></canvas><span class="chart-card-meta"></span></div>
    </div>
    <div class="glass-card sensor-trends-card" id="sensor-trends-card" hidden>
      <span class="sensor-trends-meta" id="sensor-trends-meta"></span>
      <div id="sensor-trends-state" class="sensor-trends-state"></div>
      <div class="sensor-trends-grid" id="sensor-trends-grid"><article class="trend-chart-card" data-chart-key="sensorTemp"><div class="chart-wrapper"><canvas></canvas><div data-chart-state-layer></div></div></article></div>
    </div>
  `;
}

function makeCtx(overrides = {}) {
  return {
    state: {
      activeTrendRange: '2y',
      activeTrendComparison: 'none',
      selectedDate: '2026-07-05',
      activeTerrarium: 'primary',
      currentConfig: { temperatureUnit: 'c' },
      currentConfigTerrarium: 'primary',
      trendCharts: {},
      currentBaseline: {},
      currentTrendBuckets: [],
      currentEnvironmentEvents: null,
      ...overrides.state
    },
    deps: {
      document,
      captureRequestContext: () => ({ terrarium: 'primary', date: '2026-07-05' }),
      requestContextIsCurrent: () => true,
      renderEmptyState: vi.fn(({ icon, title, message }) => `<div class="empty-state"><span>${icon}</span><h3>${title}</h3><p>${message}</p></div>`),
      renderErrorState: vi.fn(() => '<div class="error-state">mock</div>'),
      ...overrides.deps
    },
    actions: { showToast: vi.fn(), ...overrides.actions }
  };
}

describe('trends 1y sensor cap on the shared 2y range control through canonical authority', () => {
  beforeEach(() => {
    sensorTrendsDom();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('exposes a 365-day sensor cap that treats 2y as exceeding it and 1y as within it', () => {
    expect(SENSOR_TREND_MAX_RANGE_DAYS).toBe(365);
    expect(sensorTrendRangeExceedsMax('2y')).toBe(true);
    expect(sensorTrendRangeExceedsMax('1y')).toBe(false);
    expect(sensorTrendRangeExceedsMax('90d')).toBe(false);
  });

  it('renders a sensor-specific max-range state and issues no sensor-trends request for 2y during loadTrends', async () => {
    const trendPayload = {
      contract_version: 'trend-window-v1',
      window: {
        id: 'trend:calendar_range:2y:2024-07-06T00:00:00.000Z:2026-07-06T00:00:00.000Z:Etc/UTC',
        mode: 'calendar_range',
        range: '2y',
        range_days: 730,
        is_rolling: false,
        start_at: '2024-07-06T00:00:00.000Z',
        end_at: '2026-07-06T00:00:00.000Z',
        anchor_at: '2026-07-05T00:00:00.000Z',
        timezone: 'Etc/UTC'
      },
      buckets: []
    };
    const fetchMock = vi.fn().mockImplementation((url) => {
      const urlStr = String(url);
      if (urlStr.includes('/api/trends?')) return Promise.resolve({ ok: true, json: () => Promise.resolve(trendPayload) });
      if (urlStr.includes('/api/environment-events?')) return Promise.resolve({ ok: true, json: () => Promise.resolve({ contract_version: 'trend-window-v1', window: trendPayload.window, events: [] }) });
      if (urlStr.includes('/api/baseline')) return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      return Promise.resolve({ ok: false });
    });
    vi.stubGlobal('fetch', fetchMock);
    const ctx = makeCtx({ state: { activeTrendRange: '2y' } });

    await loadTrends(ctx);

    const sensorTrendsCall = fetchMock.mock.calls.find(call => String(call[0]).includes('/api/sensor-trends'));
    expect(sensorTrendsCall).toBeUndefined();
    expect(document.getElementById('sensor-trends-grid').hidden).toBe(false);
    const state = document.getElementById('sensor-trends-state');
    expect(state.textContent).toContain('limited to 1 year');
    expect(state.textContent).toContain('Choose 1y or a shorter range');
    expect(document.querySelector('#sensor-trends-grid [data-chart-state-layer]').textContent).toBe('Temperature unavailable');
    expect(document.querySelector('#sensor-trends-grid canvas').getAttribute('aria-hidden')).toBe('true');
  });

  it('does not gate 1y and issues the sensor-trends request with as_of through authority sequencing', async () => {
    const trendPayload = {
      contract_version: 'trend-window-v1',
      window: {
        id: 'trend:calendar_range:1y:2025-07-06T00:00:00.000Z:2026-07-06T00:00:00.000Z:Etc/UTC',
        mode: 'calendar_range',
        range: '1y',
        range_days: 365,
        is_rolling: false,
        start_at: '2025-07-06T00:00:00.000Z',
        end_at: '2026-07-06T00:00:00.000Z',
        anchor_at: '2026-07-05T00:00:00.000Z',
        timezone: 'Etc/UTC'
      },
      buckets: []
    };
    const fetchMock = vi.fn().mockImplementation((url) => {
      const urlStr = String(url);
      if (urlStr.includes('/api/trends?')) return Promise.resolve({ ok: true, json: () => Promise.resolve(trendPayload) });
      if (urlStr.includes('/api/sensor-trends?')) return Promise.resolve({ ok: false, json: () => Promise.resolve({ error: 'Sensor offline' }) });
      if (urlStr.includes('/api/environment-events?')) return Promise.resolve({ ok: true, json: () => Promise.resolve({ contract_version: 'trend-window-v1', window: trendPayload.window, events: [] }) });
      if (urlStr.includes('/api/baseline')) return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      return Promise.resolve({ ok: false });
    });
    vi.stubGlobal('fetch', fetchMock);
    const ctx = makeCtx({ state: { activeTrendRange: '1y' } });

    await loadTrends(ctx);

    const sensorTrendsCall = fetchMock.mock.calls.find(call => String(call[0]).includes('/api/sensor-trends'));
    expect(sensorTrendsCall).toBeTruthy();
    expect(String(sensorTrendsCall[0])).toContain('range=1y');
    expect(String(sensorTrendsCall[0])).toContain('terrarium=primary');
  });
});
