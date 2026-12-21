import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderSensorTrendCharts } from '../../public/app/features/trends/sensor-charts.js';

const WINDOW = {
  mode: 'rolling_24h',
  range: '1d',
  start_at: '2026-06-19T00:00:00.000Z',
  end_at: '2026-06-20T00:00:00.000Z',
  start_ms: Date.parse('2026-06-19T00:00:00.000Z'),
  end_ms: Date.parse('2026-06-20T00:00:00.000Z'),
  timezone: 'Etc/UTC'
};

function setupDom() {
  document.body.innerHTML = `
    <input type="checkbox" id="trend-overlay-targets" checked>
    <input type="checkbox" id="trend-overlay-schedules" checked>
    <section id="sensor-trends-card">
      <span id="sensor-trends-meta"></span>
      <div id="sensor-trends-state"></div>
      <div id="sensor-trends-grid">
        <article class="trend-chart-card sensor-chart-card" data-chart-key="sensorTemp">
          <p class="chart-card-meta">Temperature probes.</p>
          <div class="chart-wrapper"><canvas id="chart-sensor-temp"></canvas></div>
        </article>
        <article class="trend-chart-card sensor-chart-card" data-chart-key="sensorHumidity">
          <p class="chart-card-meta">Humidity probes.</p>
          <div class="chart-wrapper"><canvas id="chart-sensor-humidity"></canvas></div>
        </article>
        <article class="trend-chart-card sensor-chart-card" data-chart-key="sensorGradient">
          <p class="chart-card-meta">Gradient and spread.</p>
          <div class="chart-wrapper"><canvas id="chart-sensor-gradient"></canvas></div>
        </article>
        <article class="trend-chart-card sensor-chart-card" id="sensor-delta-card" data-chart-key="sensorDelta">
          <p class="chart-card-meta">Room reference.</p>
          <div class="chart-wrapper"><canvas id="chart-sensor-delta"></canvas></div>
        </article>
        <div id="sensor-insights-grid"></div>
      </div>
    </section>
  `;
}

function sensorPayload() {
  return {
    contract_version: 'sensor-telemetry-v2',
    range: '1d',
    aggregation: 'hourly averages',
    window: WINDOW,
    probe_series: [{ series_id: 'warm', name: 'Warm Side' }],
    metadata: { ambient_available: true, usable_rows: 1 },
    buckets: [
      {
        key: '2026-06-19T00:00:00.000Z',
        local_date: '2026-06-19',
        local_time: '00:00',
        temp_c: 24,
        humidity_pct: 70,
        temp_gradient_c: 3,
        humidity_spread_pct: 8,
        ambient_temp_delta_c: 2,
        ambient_humidity_delta_pct: -4,
        probes: { warm: { temp_c: 25, humidity_pct: 67 } }
      },
      {
        key: '2026-06-19T01:00:00.000Z',
        local_date: '2026-06-19',
        local_time: '01:00',
        temp_c: null,
        humidity_pct: null,
        temp_gradient_c: null,
        humidity_spread_pct: null,
        ambient_temp_delta_c: null,
        ambient_humidity_delta_pct: null,
        probes: { warm: { temp_c: null, humidity_pct: null } }
      }
    ]
  };
}

function environmentEvents() {
  return {
    contract_version: 'trend-window-v1',
    window: WINDOW,
    events: [{
      id: 'lights-1',
      type: 'lights',
      color_role: 'lights',
      lane: 0,
      system_label: 'Lights',
      label: 'Daylight cycle',
      is_duration: true,
      starts_at: '2026-06-19T07:00:00.000Z',
      ends_at: '2026-06-19T19:00:00.000Z'
    }],
    warnings: []
  };
}

function createHarness() {
  const chartRecords = [];
  HTMLCanvasElement.prototype.getContext = function getContext() {
    return { canvas: this };
  };

  class MockChart {
    constructor(context, config) {
      this.canvas = context.canvas;
      this.config = config;
      this.data = config.data;
      this.options = config.options;
      this.chartArea = { left: 46, right: 306, top: 20, bottom: 240 };
      this.destroy = vi.fn();
      this.update = vi.fn();
      this.isDatasetVisible = vi.fn(() => true);
      this.setDatasetVisibility = vi.fn();
      chartRecords.push(this);
    }
  }

  const events = environmentEvents();
  const ctx = {
    state: {
      activeTerrarium: 'visual-contract',
      activeTrendRange: '1d',
      activeTrendComparison: 'none',
      currentTrendWindow: WINDOW,
      currentTrendBuckets: [],
      currentEnvironmentEvents: events,
      trendCharts: {}
    },
    deps: {
      Chart: MockChart,
      document,
      window,
      escapeHtml: value => String(value ?? ''),
      escapeAttr: value => String(value ?? ''),
      readThemeColor: (_name, fallback) => fallback,
      convertTempC: value => value,
      convertDeltaC: value => value,
      temperatureUnit: () => 'c',
      temperatureUnitLabel: () => '°C',
      formatTargetInputValue: value => String(value ?? '')
    },
    actions: {}
  };
  return { chartRecords, ctx };
}

afterEach(() => {
  document.body.innerHTML = '';
  window.localStorage.clear();
  vi.restoreAllMocks();
});

describe('sensor chart visual contract', () => {
  it.each(['c', 'f'])('does not let gaps widen any sensor axis in °%s', unit => {
    setupDom();
    const { ctx } = createHarness();
    ctx.deps.temperatureUnit = () => unit;
    ctx.deps.temperatureUnitLabel = () => unit === 'f' ? '°F' : '°C';
    ctx.deps.convertTempC = value => unit === 'f' ? value * 9 / 5 + 32 : value;
    ctx.deps.convertDeltaC = value => unit === 'f' ? value * 9 / 5 : value;
    const payload = sensorPayload();
    payload.buckets[0].temp_c = (70 - 32) * 5 / 9;
    payload.buckets[0].probes.warm.temp_c = (90 - 32) * 5 / 9;
    const axes = () => Object.fromEntries(Object.entries(ctx.state.trendCharts).map(([key, chart]) => [
      key, Object.fromEntries(['y', 'y1'].filter(axis => chart.options.scales[axis]).map(axis => [
        axis, { min: chart.options.scales[axis].min, max: chart.options.scales[axis].max }
      ]))
    ]));
    renderSensorTrendCharts(ctx, payload, {});
    const withGaps = axes();
    for (const chart of Object.values(ctx.state.trendCharts)) {
      for (const dataset of chart.data.datasets) {
        expect(dataset.data.at(-1)).toBeNull();
        expect(dataset.spanGaps).toBe(false);
      }
    }
    renderSensorTrendCharts(ctx, { ...payload, buckets: [payload.buckets[0]] }, {});
    expect(axes()).toEqual(withGaps);
    expect(withGaps.sensorTemp.y).toEqual(unit === 'f' ? { min: 63, max: 97 } : { min: 17, max: 37 });
    expect(withGaps.sensorHumidity.y).toEqual({ min: 47, max: 90 });
    expect(withGaps.sensorDelta.y1.min).toBeLessThan(-4);
    expect(withGaps.sensorDelta.y1.max).toBeGreaterThan(-4);
    ctx.state._trendLifecycleCleanup?.();
  });

  it('keeps target bands and missing gaps while schedule timing stays below the plots', () => {
    setupDom();
    const { chartRecords, ctx } = createHarness();

    renderSensorTrendCharts(ctx, sensorPayload(), {
      environment_targets: {
        temperature_day: { min_c: 22, max_c: 26 },
        humidity_day: { min_pct: 60, max_pct: 80 }
      }
    });

    expect(chartRecords).toHaveLength(4);
    for (const chart of chartRecords) {
      expect(chart.options.plugins.telemetryOverlays).not.toHaveProperty('scheduleEvents');
      expect(chart.options.layout.padding.bottom).toBe(0);
    }

    const tempChart = ctx.state.trendCharts.sensorTemp;
    const humidityChart = ctx.state.trendCharts.sensorHumidity;
    expect(tempChart.options.plugins.telemetryOverlays.targetBands).toEqual([
      expect.objectContaining({ axisId: 'y' })
    ]);
    expect(humidityChart.options.plugins.telemetryOverlays.targetBands).toEqual([
      expect.objectContaining({ axisId: 'y' })
    ]);
    expect(tempChart.data.datasets[0]).toMatchObject({ data: [24, null], spanGaps: false });
    expect(humidityChart.data.datasets[0]).toMatchObject({ data: [70, null], spanGaps: false });

    expect(document.querySelectorAll('.chart-event-timeline')).toHaveLength(2);
    expect(document.querySelector('[data-chart-key="sensorTemp"] .chart-event-timeline')).not.toBeNull();
    expect(document.querySelector('[data-chart-key="sensorHumidity"] .chart-event-timeline')).not.toBeNull();
    expect(document.querySelector('[data-chart-key="sensorGradient"] .chart-event-timeline')).toBeNull();
    expect(document.querySelector('[data-chart-key="sensorDelta"] .chart-event-timeline')).toBeNull();

    const insightText = document.getElementById('sensor-insights-grid').textContent;
    expect(insightText).toContain('Event tracks below Temperature and Humidity');
    expect(insightText).not.toContain('Event tracks off');
    expect(document.querySelectorAll('.sensor-timing-summary-list li')).toHaveLength(1);
    expect(document.querySelector('.sensor-timing-summary-list li').textContent).toContain('Daylight cycle');
    expect(insightText).not.toMatch(/vertical (reference )?lines/i);

    ctx.state._trendLifecycleCleanup?.();
  });
});
