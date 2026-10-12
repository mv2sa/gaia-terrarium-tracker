// Pure Chart.js option/model helpers extracted from public/app.js. These
// build plain option/config objects (fonts, tooltips, axes, axis bounds)
// from already-resolved color/theme values and numeric data — no DOM,
// Chart.js instances, or module-level state — so they can be required
// without changing runtime behavior in the browser.
//
// Welfare note: axis bounds here always pad around the *data* (see
// paddedAxisBounds/applyAxisBounds) rather than clamping/cropping it, so a
// reading outside the expected range stays visible on the chart instead of
// being silently cut off the scale.

function trendFontOptions() {
  return { family: 'Outfit, Inter, sans-serif', size: 12 };
}

function trendTooltipOptions(colors, fontOptions, { buckets = [], timezone = '', titleCallback = null } = {}) {
  const options = {
    backgroundColor: colors.tooltipBg,
    borderColor: colors.tooltipBorder,
    borderWidth: 1,
    titleFont: { ...fontOptions, weight: 'bold' },
    bodyFont: fontOptions,
    displayColors: true
  };
  if (typeof titleCallback === 'function') {
    options.callbacks = { title: titleCallback };
  } else if (Array.isArray(buckets) && buckets.length > 0) {
    options.callbacks = {
      title(items) {
        if (!items || !items.length) return '';
        const idx = items[0].dataIndex;
        const bucket = buckets[idx];
        if (!bucket) return items[0].label || '';
        if (bucket.local_date && (bucket.local_time || bucket.local_hour !== undefined)) {
          const time = bucket.local_time || `${String(bucket.local_hour).padStart(2, '0')}:00`;
          const offset = bucket.utc_offset ? ` (${bucket.utc_offset})` : '';
          const tz = timezone ? ` · ${timezone}` : '';
          return `${bucket.local_date} ${time}${offset}${tz}`;
        }
        if (bucket.local_date) {
          const tz = timezone ? ` · ${timezone}` : '';
          return `${bucket.local_date}${tz}`;
        }
        return bucket.full_label || bucket.label || bucket.date || items[0].label || '';
      }
    };
  }
  return options;
}

function trendAxisOptions(colors, fontOptions, title, maxVal = null) {
  return {
    title: {
      display: !!title,
      text: title,
      color: colors.text,
      font: fontOptions
    },
    grid: { color: colors.grid },
    ticks: { color: colors.text, font: fontOptions },
    min: 0,
    max: maxVal
  };
}

function preserveBoundaryTicks(scale) {
  const ticks = scale.ticks;
  if (!Array.isArray(ticks) || !ticks.length) return;
  // Chart.js keeps major ticks during auto-skip, so preserve the time-window edges
  // without crowding narrow charts with every intermediate label.
  ticks[0].major = true;
  ticks[ticks.length - 1].major = true;
}

function sensorXAxisOptions(colors, fontOptions) {
  return {
    afterBuildTicks: preserveBoundaryTicks,
    grid: { color: colors.grid },
    ticks: {
      autoSkip: true,
      color: colors.text,
      font: fontOptions,
      major: { enabled: true }
    }
  };
}

// Preserve numeric strings, but never interpret missing/placeholder values as readings.
function finiteAxisValues(values) {
  return values
    .filter(value => typeof value === 'number' || (typeof value === 'string' && value.trim() !== ''))
    .map(Number)
    .filter(Number.isFinite);
}

function visibleDatasetValues(datasets, axisId = 'y') {
  return finiteAxisValues((datasets || [])
    .filter(dataset => (dataset.yAxisID || 'y') === axisId)
    .flatMap(dataset => Array.isArray(dataset.data) ? dataset.data : []));
}

// Values contributed by target bands (see domain/target-bands.js) so an
// axis is padded to include the full target range even when live readings
// don't reach it — a target band must never get clipped off the chart.
function targetBandValues(targetBands, axisId = 'y') {
  return finiteAxisValues((targetBands || [])
    .filter(band => (band.axisId || 'y') === axisId)
    .filter(band => band.excludeFromAxis !== true)
    .flatMap(band => Array.isArray(band.segments)
      ? band.segments.flatMap(segment => [segment.min, segment.max])
      : [band.min, band.max]));
}

function paddedAxisBounds(values, { minLimit = null, maxLimit = null, minPad = 2, padRatio = 0.25, allowNegative = false } = {}) {
  const finite = finiteAxisValues(values);
  if (!finite.length) return allowNegative ? {} : { min: minLimit ?? 0 };
  let min = Math.min(...finite);
  let max = Math.max(...finite);
  const spread = Math.max(max - min, minPad);
  const pad = Math.max(minPad, spread * padRatio);
  min -= pad;
  max += pad;
  if (!allowNegative && minLimit === null) min = Math.max(0, min);
  if (minLimit !== null) min = Math.max(minLimit, min);
  if (maxLimit !== null) max = Math.min(maxLimit, max);
  if (min >= max) {
    min = minLimit !== null ? minLimit : Math.max(allowNegative ? min - minPad : 0, min - minPad);
    max = maxLimit !== null ? maxLimit : max + minPad;
  }
  return { min: Math.floor(min), max: Math.ceil(max) };
}

function applyAxisBounds(options, datasets, axisId, boundsOptions, extraValues = []) {
  const axis = options?.scales?.[axisId];
  if (!axis) return options;
  const values = [...visibleDatasetValues(datasets, axisId), ...extraValues];
  const bounds = paddedAxisBounds(values, boundsOptions);
  if (bounds.min !== undefined) axis.min = bounds.min;
  else delete axis.min;
  if (bounds.max !== undefined) axis.max = bounds.max;
  else delete axis.max;
  return options;
}

function baseTrendChartOptions(colors, yTitle, maxVal = null, { onClick } = {}) {
  const fontOptions = trendFontOptions();
  return {
    responsive: true,
    maintainAspectRatio: false,
    interaction: { mode: 'nearest', intersect: false },
    onClick: onClick || (() => {}),
    plugins: {
      legend: {
        labels: { color: colors.text, font: fontOptions, usePointStyle: true }
      },
      tooltip: trendTooltipOptions(colors, fontOptions)
    },
    scales: {
      x: {
        grid: { color: colors.grid },
        ticks: { color: colors.text, font: fontOptions }
      },
      y: trendAxisOptions(colors, fontOptions, yTitle, maxVal)
    }
  };
}

function sensorChartOptions(colors, yTitle, allowNegative = false, overlayOptions = {}, { onClick } = {}) {
  const fontOptions = trendFontOptions();
  const yAxis = trendAxisOptions(colors, fontOptions, yTitle);
  if (allowNegative) delete yAxis.min;
  const laneCount = new Set((overlayOptions.scheduleEvents || []).map(event => event.lane ?? 0)).size;
  return {
    responsive: true,
    maintainAspectRatio: false,
    interaction: { mode: 'nearest', intersect: false },
    onClick: onClick || (() => {}),
    layout: { padding: { bottom: laneCount ? 8 + laneCount * 7 : 0 } },
    plugins: {
      legend: { labels: { color: colors.text, font: fontOptions, usePointStyle: true } },
      tooltip: trendTooltipOptions(colors, fontOptions),
      telemetryOverlays: overlayOptions
    },
    scales: {
      x: sensorXAxisOptions(colors, fontOptions),
      y: yAxis
    }
  };
}

function dualAxisSensorChartOptions(colors, leftTitle, rightTitle, allowNegative = false, overlayOptions = {}, { onClick } = {}) {
  const fontOptions = trendFontOptions();
  const rightAxis = trendAxisOptions(colors, fontOptions, rightTitle);
  if (allowNegative) delete rightAxis.min;
  rightAxis.position = 'right';
  rightAxis.grid = { drawOnChartArea: false };
  const options = sensorChartOptions(colors, leftTitle, allowNegative, overlayOptions, { onClick });
  options.scales.y1 = rightAxis;
  return options;
}

function probeLineStyle(index) {
  const dashPatterns = [[], [6, 4], [2, 4], [10, 4], [6, 2, 2, 2], [12, 3], [3, 3], [8, 2, 2, 2]];
  const pointStyles = ['circle', 'triangle', 'rectRot', 'rect', 'crossRot', 'star', 'cross', 'dash'];
  return {
    borderDash: dashPatterns[index % dashPatterns.length],
    pointStyle: pointStyles[index % pointStyles.length]
  };
}

export {
  trendFontOptions,
  trendTooltipOptions,
  trendAxisOptions,
  visibleDatasetValues,
  targetBandValues,
  paddedAxisBounds,
  applyAxisBounds,
  baseTrendChartOptions,
  sensorChartOptions,
  dualAxisSensorChartOptions,
  probeLineStyle
};
