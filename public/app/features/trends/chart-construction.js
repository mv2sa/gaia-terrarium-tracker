// Loaded with the sensor renderer. The application shell only needs chart state and cancellation.
function createSafeChartRunner(Chart) {
  const attemptedCanvases = new Set();
  const createdCharts = [];

  function destroyRegisteredInstance(canvas) {
    if (!canvas) return;
    try {
      if (typeof Chart?.getChart === 'function') {
        const instance = Chart.getChart(canvas) || (canvas.id ? Chart.getChart(canvas.id) : null);
        instance?.destroy?.();
      }
    } catch (_) {}
  }

  function cleanup() {
    for (const chart of createdCharts) {
      try { chart?.destroy?.(); } catch (_) {}
    }
    createdCharts.length = 0;
    for (const canvas of attemptedCanvases) {
      destroyRegisteredInstance(canvas);
    }
    attemptedCanvases.clear();
  }

  function construct(canvas, config) {
    if (!canvas) {
      cleanup();
      throw new Error('Canvas element is unavailable.');
    }
    let renderCtx = null;
    try {
      renderCtx = typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null;
    } catch (err) {
      cleanup();
      throw new Error(`Failed to acquire 2D rendering context: ${err.message}`);
    }
    if (!renderCtx) {
      cleanup();
      throw new Error('Failed to acquire 2D rendering context.');
    }

    attemptedCanvases.add(canvas);

    let chart = null;
    try {
      chart = new Chart(renderCtx, config);
    } catch (err) {
      cleanup();
      throw err;
    }

    const hasCanvas = chart && (chart.canvas === canvas || chart.canvas != null);
    const hasCtx = chart && (chart.ctx != null || (chart.canvas?.getContext?.('2d') != null));
    const hasDestroy = chart && typeof chart.destroy === 'function';

    if (!chart || !hasCanvas || !hasCtx || !hasDestroy) {
      cleanup();
      throw new Error('Constructed chart did not return a usable canvas and rendering context.');
    }

    createdCharts.push(chart);
    return chart;
  }

  return {
    construct,
    cleanup,
    get charts() {
      return createdCharts;
    }
  };
}

function isChartGeometryReady(chart) {
  if (!chart) return false;
  const w = chart.width;
  const h = chart.height;
  if (!(typeof w === 'number' && w > 0 && typeof h === 'number' && h > 0)) return false;
  const area = chart.chartArea;
  if (!area) return false;
  const areaW = typeof area.width === 'number' ? area.width : (area.right - area.left);
  const areaH = typeof area.height === 'number' ? area.height : (area.bottom - area.top);
  return typeof areaW === 'number' && areaW > 0 && typeof areaH === 'number' && areaH > 0;
}

function createChartReadinessPlugin(chartKey, onChartReady) {
  let reported = false;
  return {
    id: `trendReadiness_${chartKey}`,
    afterRender(chart) {
      if (reported) return;
      if (!isChartGeometryReady(chart)) return;
      reported = true;
      onChartReady(chartKey, chart);
    }
  };
}

export { createSafeChartRunner, createChartReadinessPlugin };
