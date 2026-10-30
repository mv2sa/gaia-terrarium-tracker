/* v8 ignore start -- Chart.js DOM controls extracted from public/app.js; covered by smoke/visual and app integration tests. */
import {
  TREND_COMPARISON_OPTIONS,
  TREND_OVERLAY_STORAGE_KEY,
  TREND_RANGE_DAYS
} from './view-model.js';

function dep(ctx, name, fallback = undefined) {
  return ctx?.deps?.[name] ?? fallback;
}

function doc(ctx) {
  return dep(ctx, 'document', typeof document !== 'undefined' ? document : null);
}

function win(ctx) {
  return dep(ctx, 'window', typeof window !== 'undefined' ? window : null);
}

function getStorage(ctx) {
  return win(ctx)?.localStorage || globalThis.localStorage;
}

function hideActiveChartTooltips(ctx) {
  Object.values(ctx.state.trendCharts).forEach(chart => {
    if (!chart || !chart.tooltip) return;
    chart.tooltip.setActiveElements([], { x: 0, y: 0 });
    chart.setActiveElements([]);
    chart.update('none');
  });
}

function setupChartTooltipDismissal(ctx) {
  doc(ctx)?.addEventListener('pointerdown', event => {
    const chartCanvas = event.target.closest?.('canvas');
    if (!chartCanvas || !chartCanvas.closest('.trend-chart-card')) {
      hideActiveChartTooltips(ctx);
    }
  });
  doc(ctx)?.addEventListener('keydown', event => {
    if (event.key === 'Escape') hideActiveChartTooltips(ctx);
  });
}

function destroyTrendCharts(ctx, keys) {
  keys.forEach(key => {
    if (ctx.state.trendCharts[key]) {
      ctx.state.trendCharts[key].destroy();
      ctx.state.trendCharts[key] = null;
    }
  });
}

function seriesVisibilityKey(ctx, chartKey, label) {
  return `terrarium:${ctx.state.activeTerrarium || 'default'}:chart:${chartKey}:series:${label}`;
}

// The stable storage/DOM id for a dataset. Comparison datasets already carry a unique
// `compare:<parent>` seriesKey, so every dataset (current or comparison) persists and toggles
// independently of every other dataset.
function seriesStorageLabel(dataset, index) {
  return dataset.seriesKey || dataset.label || index;
}

// Comparison datasets display a compact offset + series name (e.g. "-1mo Green %") in the
// legend and series-control checklist; the full period label ("Previous month: Green %") stays
// on `dataset.label` for tooltips.
function seriesDisplayLabel(dataset, index) {
  const fallback = dataset.label || `Series ${index + 1}`;
  return dataset.comparison ? (dataset.compactLabel || fallback) : fallback;
}

// Chart.js legend swatches for every dataset (current and comparison), so comparison series get
// their own legend entry instead of being filtered out. `usePointStyle` styling from the base
// chart options is preserved manually since we own generateLabels here. Chart.js v4 reads each
// item's own `fontColor` when drawing legend text (it does not fall back to
// `options.plugins.legend.labels.color` per item), so we must forward the already-configured
// label color here or every legend label renders in the canvas default (black).
function legendItemsForChart(chart) {
  const fontColor = chart.options?.plugins?.legend?.labels?.color;
  return (chart.data.datasets || []).map((dataset, index) => ({
    text: seriesDisplayLabel(dataset, index),
    fillStyle: dataset.backgroundColor,
    strokeStyle: dataset.borderColor,
    lineWidth: dataset.borderWidth ?? 2,
    hidden: !chart.isDatasetVisible(index),
    datasetIndex: index,
    pointStyle: dataset.pointStyle || (dataset.barThickness ? 'rect' : 'circle'),
    fontColor
  }));
}

function attachSeriesControls(ctx, chartKey, chart) {
  if (!chart || !chart.canvas) return;
  const card = chart.canvas.closest('.trend-chart-card');
  if (!card) return;

  const existingControls = card.querySelector('.chart-series-controls');
  const wasOpen = existingControls ? existingControls.open : false;
  const activeEl = doc(ctx).activeElement;
  let focusedSeriesKey = null;
  let wasSummaryFocused = false;
  let wasToggleAllFocused = false;
  if (existingControls && existingControls.contains(activeEl)) {
    if (activeEl.tagName === 'SUMMARY') {
      wasSummaryFocused = true;
    } else if (activeEl.dataset?.seriesKey) {
      focusedSeriesKey = activeEl.dataset.seriesKey;
    } else if (activeEl.matches?.('button')) {
      wasToggleAllFocused = true;
    }
  }

  const controls = doc(ctx).createElement('details');
  controls.className = 'chart-series-controls';
  if (wasOpen) controls.open = true;
  controls.innerHTML = '<summary>Series</summary><div class="chart-series-options"></div>';
  const options = controls.querySelector('.chart-series-options');

  const toggleAll = doc(ctx).createElement('button');
  toggleAll.type = 'button';
  toggleAll.className = 'btn secondary small';
  const updateToggleAllLabel = () => {
    const allVisible = chart.data.datasets.every((_, index) => chart.isDatasetVisible(index));
    toggleAll.textContent = allVisible ? 'Hide all' : 'Show all';
  };

  // Shared by checkbox changes, legend clicks, and Hide/Show all so every path persists and
  // reflects visibility identically: each dataset's visibility is independent and stored under
  // its own key.
  const applyVisibility = (index, visible) => {
    chart.setDatasetVisibility(index, visible);
    const dataset = chart.data.datasets[index];
    const key = seriesVisibilityKey(ctx, chartKey, seriesStorageLabel(dataset, index));
    if (visible) getStorage(ctx)?.removeItem(key);
    else getStorage(ctx)?.setItem(key, 'hidden');
    const input = options.querySelector(`#${chartKey}-series-${index}`);
    if (input) input.checked = visible;
    updateToggleAllLabel();
  };

  chart.data.datasets.forEach((dataset, index) => {
    const key = seriesVisibilityKey(ctx, chartKey, seriesStorageLabel(dataset, index));
    const visible = getStorage(ctx)?.getItem(key) !== 'hidden';
    chart.setDatasetVisibility(index, visible);
    const id = `${chartKey}-series-${index}`;
    const storageLabel = String(seriesStorageLabel(dataset, index));
    const label = doc(ctx).createElement('label');
    label.className = dataset.comparison ? 'chart-series-option is-comparison' : 'chart-series-option';
    label.setAttribute('for', id);
    label.innerHTML = `<input type="checkbox" id="${id}" data-series-key="${dep(ctx, 'escapeAttr', String)(storageLabel)}" data-dirty-ignore="true" class="switch-input" role="switch" ${visible ? 'checked' : ''}> <span>${dep(ctx, 'escapeHtml', String)(seriesDisplayLabel(dataset, index))}</span>`;
    const input = label.querySelector('input');
    input.addEventListener('change', () => {
      applyVisibility(index, input.checked);
      chart.update();
    });
    options.appendChild(label);
  });

  toggleAll.addEventListener('click', () => {
    const allVisible = chart.data.datasets.every((_, index) => chart.isDatasetVisible(index));
    const nextVisible = !allVisible;
    chart.data.datasets.forEach((_, index) => applyVisibility(index, nextVisible));
    chart.update();
  });
  updateToggleAllLabel();
  options.appendChild(toggleAll);

  if (chart.options?.plugins?.legend) {
    const legend = chart.options.plugins.legend;
    legend.labels = { ...(legend.labels || {}), generateLabels: legendItemsForChart };
    legend.onClick = (event, item, legendInstance) => {
      const targetChart = legendInstance?.chart || chart;
      const index = item.datasetIndex;
      applyVisibility(index, !targetChart.isDatasetVisible(index));
      targetChart.update();
    };
  }

  const slot = card.querySelector('[data-chart-slot="series-controls"]') || card.querySelector('.chart-series-slot');
  if (slot) {
    slot.innerHTML = '';
    slot.appendChild(controls);
  } else {
    existingControls?.remove();
    const meta = card.querySelector('.chart-card-meta');
    if (meta) meta.insertAdjacentElement('afterend', controls);
    else card.insertBefore(controls, card.firstChild);
  }

  if (focusedSeriesKey) {
    const inputToFocus = [...controls.querySelectorAll('input[data-series-key]')]
      .find(input => input.dataset.seriesKey === focusedSeriesKey);
    if (inputToFocus) {
      inputToFocus.focus({ preventScroll: true });
    } else {
      controls.querySelector('summary')?.focus({ preventScroll: true });
    }
  } else if (wasSummaryFocused) {
    controls.querySelector('summary')?.focus({ preventScroll: true });
  } else if (wasToggleAllFocused) {
    toggleAll.focus({ preventScroll: true });
  }

  chart.update();
}

function readTrendOverlayPrefs(ctx) {
  try {
    return { targets: true, schedules: false, ...JSON.parse(getStorage(ctx)?.getItem(TREND_OVERLAY_STORAGE_KEY) || '{}'), events: false };
  } catch (_) {
    return { targets: true, schedules: false, events: false };
  }
}

function writeTrendOverlayPrefs(ctx, prefs) {
  getStorage(ctx)?.setItem(TREND_OVERLAY_STORAGE_KEY, JSON.stringify(prefs));
}

function trendOverlayPrefs(ctx) {
  const targets = doc(ctx)?.getElementById('trend-overlay-targets');
  const schedules = doc(ctx)?.getElementById('trend-overlay-schedules');
  return {
    targets: targets ? targets.checked : true,
    schedules: schedules ? schedules.checked : false,
    events: false
  };
}

function setupTrendComparisonControl(ctx) {
  const select = doc(ctx)?.getElementById('trend-comparison-select');
  if (!select) return;
  select.dataset.dirtyIgnore = 'true';
  select.value = ctx.state.activeTrendComparison;
  select.addEventListener('change', () => {
    const next = TREND_COMPARISON_OPTIONS[select.value] ? select.value : 'none';
    if (next === ctx.state.activeTrendComparison) return;
    ctx.state.activeTrendComparison = next;
    if (dep(ctx, 'getActiveTabId')() === 'tab-trends') ctx.actions.loadTrends();
  });
}

function setupTrendRangeControls(ctx) {
  const chips = doc(ctx)?.querySelectorAll('.chart-range-chip[data-trend-range]') || [];
  chips.forEach(chip => {
    chip.addEventListener('click', () => {
      const range = chip.dataset.trendRange;
      if (!TREND_RANGE_DAYS[range] || range === ctx.state.activeTrendRange) return;
      ctx.state.activeTrendRange = range;
      chips.forEach(item => {
        const isActive = item.dataset.trendRange === range;
        item.classList.toggle('active', isActive);
        item.setAttribute('aria-pressed', isActive ? 'true' : 'false');
      });
      if (dep(ctx, 'getActiveTabId')() === 'tab-trends') ctx.actions.loadTrends();
    });
  });
}

function setupTrendOverlayControls(ctx) {
  const prefs = readTrendOverlayPrefs(ctx);
  const targets = doc(ctx)?.getElementById('trend-overlay-targets');
  const schedules = doc(ctx)?.getElementById('trend-overlay-schedules');
  if (targets) {
    targets.dataset.dirtyIgnore = 'true';
    targets.checked = prefs.targets !== false;
  }
  if (schedules) {
    schedules.dataset.dirtyIgnore = 'true';
    schedules.checked = prefs.schedules === true;
  }
  [targets, schedules].filter(Boolean).forEach(input => {
    input.addEventListener('change', () => {
      writeTrendOverlayPrefs(ctx, trendOverlayPrefs(ctx));
      if (dep(ctx, 'getActiveTabId')() === 'tab-trends') ctx.actions.loadTrends();
    });
  });
}

function bind(ctx) {
  setupTrendRangeControls(ctx);
  setupTrendComparisonControl(ctx);
  setupTrendOverlayControls(ctx);
  setupChartTooltipDismissal(ctx);
}

export {
  bind,
  hideActiveChartTooltips,
  destroyTrendCharts,
  attachSeriesControls,
  trendOverlayPrefs
};
