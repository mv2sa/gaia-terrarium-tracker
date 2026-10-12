import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createInitialAppState } from '../../public/app/app-state.js';
import {
  ensureTerrariumConfig,
  loadTrends
} from '../../public/app/features/trends/authority-transport.js';

const WINDOW = {
  id: 'trend:config-settlement',
  mode: 'rolling_24h',
  range: '1d',
  range_days: 1,
  is_rolling: true,
  start_at: '2026-06-18T12:00:00.000Z',
  end_at: '2026-06-19T12:00:00.000Z',
  anchor_at: '2026-06-19T12:00:00.000Z',
  timezone: 'Etc/UTC',
  selected_date: '2026-06-19'
};

function deferred() {
  let resolve;
  const promise = new Promise(res => { resolve = res; });
  return { promise, resolve };
}

function setupDom() {
  document.body.innerHTML = `
    <p id="trends-workspace-status"></p>
    <section id="observation-trends-group" data-domain="observation" aria-busy="true"></section>
    <section id="sensor-trends-card" data-domain="sensor" aria-busy="true">
      <span id="sensor-trends-meta"></span>
      <div id="sensor-trends-state"></div>
      <div id="sensor-trends-grid"></div>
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
      requestContextIsCurrent: request => request.terrarium === state.activeTerrarium && request.date === state.selectedDate,
      renderErrorState: ({ title, message }) => `${title}: ${message}`,
      renderEmptyState: ({ title, message }) => `${title}: ${message}`,
      ...overrides.deps
    },
    actions: { showToast: vi.fn(), ...overrides.actions }
  };
}

function payloads() {
  return {
    trends: {
      contract_version: 'trend-window-v1',
      window: WINDOW,
      buckets: [{ key: 'bucket-1', local_date: '2026-06-19', local_time: '11:00' }]
    },
    environment: { contract_version: 'trend-window-v1', window: WINDOW, events: [] },
    sensors: {
      contract_version: 'sensor-telemetry-v2',
      window: WINDOW,
      range: '1d',
      aggregation: 'hourly averages',
      metadata: { ambient_available: false },
      buckets: [{ key: 'bucket-1', temp_c: 24, humidity_pct: 70 }]
    }
  };
}

describe('Trends config and display-unit settlement', () => {
  beforeEach(setupDom);

  afterEach(() => {
    document.body.innerHTML = '';
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('waits for the matching active-terrarium config before requesting or rendering sensor trends', async () => {
    const configDeferred = deferred();
    const { trends, environment, sensors } = payloads();
    const sensorRender = vi.fn().mockResolvedValue(undefined);
    const fetchMock = vi.fn(url => {
      const value = String(url);
      if (value.includes('/api/trends?')) return Promise.resolve({ ok: true, json: () => Promise.resolve(trends) });
      if (value.includes('/api/environment-events?')) return Promise.resolve({ ok: true, json: () => Promise.resolve(environment) });
      if (value.includes('/api/baseline')) return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      if (value.includes('/api/sensor-trends?')) return Promise.resolve({ ok: true, json: () => Promise.resolve(sensors) });
      return Promise.resolve({ ok: false, json: () => Promise.resolve({}) });
    });
    vi.stubGlobal('fetch', fetchMock);

    const ctx = createCtx({
      state: {
        configSettledPromise: configDeferred.promise,
        configInFlightTerrarium: 'gaia'
      },
      deps: {
        importObservationCharts: async () => ({ renderTrendCharts: vi.fn().mockResolvedValue(undefined) }),
        importSensorCharts: async () => ({ renderSensorTrendCharts: sensorRender })
      }
    });

    const loading = loadTrends(ctx);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/api/sensor-trends?'))).toBe(false);
    expect(sensorRender).not.toHaveBeenCalled();

    const config = { temperatureUnit: 'f' };
    ctx.state.currentConfig = config;
    ctx.state.currentConfigTerrarium = 'gaia';
    configDeferred.resolve(config);
    await loading;

    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/api/sensor-trends?'))).toBe(true);
    expect(sensorRender).toHaveBeenCalledWith(
      ctx,
      sensors,
      {},
      null,
      {
        config,
        token: expect.objectContaining({
          terrarium: 'gaia',
          unitSettled: true,
          unit: 'f',
          configTerrarium: 'gaia'
        })
      }
    );
  });

  it('never accepts a config that belongs to another terrarium', async () => {
    const ctx = createCtx({
      state: {
        currentConfig: { temperatureUnit: 'f' },
        currentConfigTerrarium: 'terra',
        configSettledPromise: Promise.resolve({ temperatureUnit: 'f' }),
        configInFlightTerrarium: 'terra'
      }
    });
    const token = Object.freeze({ terrarium: 'gaia', signal: null });

    await expect(ensureTerrariumConfig(ctx, token)).rejects.toThrow('Terrarium configuration is unavailable');
  });
});
