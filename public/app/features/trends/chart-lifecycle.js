/* v8 ignore start -- Chart.js lifecycle synchronizer extracted from public/app.js; covered by smoke/visual and app integration tests. */
import { pendingTrendDraftCharts } from './chart-state.js';
function dep(ctx, name, fallback = undefined) {
  return ctx?.deps?.[name] ?? fallback;
}

function doc(ctx) {
  return dep(ctx, 'document', typeof document !== 'undefined' ? document : null);
}

function win(ctx) {
  return dep(ctx, 'window', typeof window !== 'undefined' ? window : null);
}

// Keeps the below-chart event timeline's `--plot-left` / `--plot-width` CSS variables aligned to
// the live chart's post-layout chartArea. Only touches the timeline element's inline geometry; it
// never re-renders event instant/timezone content and never mutates chart state.
function syncTimelineGeometry(chart) {
  if (!chart?.canvas || !chart?.chartArea) return;
  const card = chart.canvas.closest?.('.trend-chart-card');
  const timeline = card?.querySelector?.('.chart-event-timeline');
  if (!timeline) return;
  const { left, right } = chart.chartArea;
  if (Number.isFinite(left) && Number.isFinite(right) && right > left) {
    timeline.style.setProperty('--plot-left', `${Math.round(left)}px`);
    timeline.style.setProperty('--plot-width', `${Math.round(right - left)}px`);
  }
}

// Chart.js instance plugin. Recomputes the timeline geometry after every layout/resize pass, but
// never calls chart.update()/render(), so it cannot trigger recursive or unbounded chart updates.
const timelineLayoutPlugin = {
  id: 'timelineLayout',
  afterLayout: syncTimelineGeometry,
  resize: syncTimelineGeometry
};

function isTrendsVisible(ctx) {
  const pane = doc(ctx)?.getElementById('tab-trends');
  return !pane || (pane.classList.contains('active') && !pane.hidden);
}

// Bounded lifecycle synchronizer for every live chart in ctx.state.trendCharts. When Trends is
// visible it asks Chart.js to re-measure visible containers and then resynchronizes timeline
// geometry. Tolerates null, destroyed, and hidden charts without error.
function syncTrendChartsLayout(ctx) {
  if (!isTrendsVisible(ctx)) return;
  if (ctx?.state?.trendCharts) {
    for (const chart of Object.values(ctx.state.trendCharts)) {
      if (!chart || chart.destroyed) continue;
      try {
        if (typeof chart.resize === 'function') chart.resize();
        syncTimelineGeometry(chart);
      } catch (_) {}
    }
  }
  for (const chart of pendingTrendDraftCharts(ctx)) {
    if (!chart || chart.destroyed) continue;
    try {
      if (typeof chart.resize === 'function') chart.resize();
      syncTimelineGeometry(chart);
    } catch (_) {}
  }
}

let trendResizeRafId = null;

function rafPair(ctx) {
  const w = win(ctx);
  return {
    request: w?.requestAnimationFrame || (typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (cb => setTimeout(cb, 16))),
    cancel: w?.cancelAnimationFrame || (typeof cancelAnimationFrame === 'function' ? cancelAnimationFrame : clearTimeout)
  };
}

// Coalesces resize bursts into a single rAF frame so rapid viewport/orientation/visualViewport
// events collapse into one Chart.js measure + geometry pass.
function scheduleTrendChartsLayoutSync(ctx) {
  const { request, cancel } = rafPair(ctx);
  if (trendResizeRafId !== null) cancel(trendResizeRafId);
  trendResizeRafId = request(() => {
    trendResizeRafId = null;
    syncTrendChartsLayout(ctx);
  });
}

// Idempotent: repeated calls (bind + init + re-render) attach at most one set of listeners.
function setupTrendLifecycle(ctx) {
  if (ctx?.state?._trendLifecycleBound) return;
  if (ctx?.state) ctx.state._trendLifecycleBound = true;
  const winObj = win(ctx);
  if (!winObj) return;

  const onResize = () => scheduleTrendChartsLayoutSync(ctx);
  winObj.addEventListener('resize', onResize, { passive: true });
  winObj.addEventListener('orientationchange', onResize, { passive: true });
  winObj.visualViewport?.addEventListener('resize', onResize, { passive: true });
  winObj.screen?.orientation?.addEventListener('change', onResize, { passive: true });

  if (ctx?.state) {
    ctx.state._trendLifecycleCleanup = () => {
      winObj.removeEventListener('resize', onResize);
      winObj.removeEventListener('orientationchange', onResize);
      winObj.visualViewport?.removeEventListener('resize', onResize);
      winObj.screen?.orientation?.removeEventListener('change', onResize);
    };
  }
}

function teardownTrendLifecycle(ctx) {
  const { cancel } = rafPair(ctx);
  if (trendResizeRafId !== null) {
    cancel(trendResizeRafId);
    trendResizeRafId = null;
  }
  ctx?.state?._trendLifecycleCleanup?.();
  if (ctx?.state) {
    ctx.state._trendLifecycleCleanup = null;
    ctx.state._trendLifecycleBound = false;
  }
}

export {
  syncTimelineGeometry,
  timelineLayoutPlugin,
  isTrendsVisible,
  syncTrendChartsLayout,
  scheduleTrendChartsLayoutSync,
  setupTrendLifecycle,
  teardownTrendLifecycle
};
