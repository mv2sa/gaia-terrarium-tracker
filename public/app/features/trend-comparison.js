// `offset` is the compact form shown in chart legends and series controls (for example "-1mo
// Green %"); `label` is the full period name kept in the comparison selector, chart tooltips,
// and the dataset's underlying (non-visual) label so keepers always know the exact window.
const TREND_COMPARISON_OPTIONS = {
  none: { label: 'None', offset: '', amount: 0, unit: 'day' },
  previous_day: { label: 'Previous day', offset: '-1d', amount: 1, unit: 'day' },
  previous_week: { label: 'Previous week', offset: '-1w', amount: 7, unit: 'day' },
  previous_month: { label: 'Previous month', offset: '-1mo', amount: 1, unit: 'month' },
  previous_3_months: { label: '3 months ago', offset: '-3mo', amount: 3, unit: 'month' },
  previous_6_months: { label: '6 months ago', offset: '-6mo', amount: 6, unit: 'month' },
  previous_year: { label: '1 year ago', offset: '-1y', amount: 1, unit: 'year' },
  previous_2_years: { label: '2 years ago', offset: '-2y', amount: 2, unit: 'year' }
};

const TREND_RANGE_DAYS = {
  '1d': 1,
  '7d': 7,
  '30d': 30,
  '90d': 90,
  '1y': 365,
  '2y': 730
};

function parseLocalDate(dateStr) {
  const match = String(dateStr || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return Number.isNaN(date.getTime()) ? null : date;
}

function formatLocalDateValue(date) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return '';
  const pad = n => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function subtractCalendarMonths(date, months) {
  const next = new Date(date);
  const targetDay = next.getDate();
  next.setDate(1);
  next.setMonth(next.getMonth() - months);
  const lastDay = new Date(next.getFullYear(), next.getMonth() + 1, 0).getDate();
  next.setDate(Math.min(targetDay, lastDay));
  return next;
}

function addLocalDays(date, days) {
  const next = new Date(date);
  next.setDate(next.getDate() + days);
  return next;
}

function startOfLocalWeek(date) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return null;
  const start = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  start.setDate(start.getDate() - start.getDay());
  return start;
}

function localMonthDiff(start, end) {
  if (!(start instanceof Date) || !(end instanceof Date) || Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return null;
  return ((end.getFullYear() - start.getFullYear()) * 12) + (end.getMonth() - start.getMonth());
}

function localDayDiff(start, end) {
  if (!(start instanceof Date) || !(end instanceof Date) || Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return null;
  const a = new Date(start.getFullYear(), start.getMonth(), start.getDate());
  const b = new Date(end.getFullYear(), end.getMonth(), end.getDate());
  return Math.round((b - a) / 86400000);
}

function comparisonEndDate(dateStr, comparison) {
  if (!Object.prototype.hasOwnProperty.call(TREND_COMPARISON_OPTIONS, comparison)) return '';
  const option = TREND_COMPARISON_OPTIONS[comparison] || TREND_COMPARISON_OPTIONS.none;
  if (!option || comparison === 'none') return '';
  const base = parseLocalDate(dateStr);
  if (!base) return '';
  if (option.unit === 'day') {
    const next = new Date(base);
    next.setDate(next.getDate() - option.amount);
    return formatLocalDateValue(next);
  }
  if (option.unit === 'month') return formatLocalDateValue(subtractCalendarMonths(base, option.amount));
  if (option.unit === 'year') return formatLocalDateValue(subtractCalendarMonths(base, option.amount * 12));
  return '';
}

function trendWindowStartDate(endDate, range) {
  const base = parseLocalDate(endDate);
  if (!base) return '';
  const days = TREND_RANGE_DAYS[range] || TREND_RANGE_DAYS['30d'];
  const start = new Date(base);
  start.setDate(start.getDate() - days + 1);
  return formatLocalDateValue(start);
}

function comparisonWindow(dateStr, range, comparison) {
  const currentStart = trendWindowStartDate(dateStr, range);
  const startDate = comparisonEndDate(currentStart, comparison);
  const calendarEndDate = comparisonEndDate(dateStr, comparison);
  if (!currentStart || !startDate || !calendarEndDate) return null;
  const start = parseLocalDate(startDate);
  const currentStartDate = parseLocalDate(currentStart);
  const currentEndDate = parseLocalDate(dateStr);
  const offsetDays = localDayDiff(currentStartDate, currentEndDate);
  const fixedEnd = start && offsetDays !== null ? addLocalDays(start, offsetDays) : parseLocalDate(calendarEndDate);
  const endDate = formatLocalDateValue(fixedEnd);
  return { startDate, endDate };
}

function trendComparisonLabel(comparison) {
  return (TREND_COMPARISON_OPTIONS[comparison] || TREND_COMPARISON_OPTIONS.none).label;
}

function trendComparisonOffset(comparison) {
  return (TREND_COMPARISON_OPTIONS[comparison] || TREND_COMPARISON_OPTIONS.none).offset;
}

function normalizeComparisonEnvelope(comparisonPayload, primaryWindow = null) {
  if (!comparisonPayload || typeof comparisonPayload !== 'object') return null;
  const compWindow = comparisonPayload.window || primaryWindow?.comparison;
  if (!compWindow) return null;
  const key = compWindow.key || primaryWindow?.comparison?.key;
  if (!key || key === 'none' || !Object.prototype.hasOwnProperty.call(TREND_COMPARISON_OPTIONS, key)) {
    return null;
  }
  const option = TREND_COMPARISON_OPTIONS[key];
  return {
    key,
    label: compWindow.label || primaryWindow?.comparison?.label || option?.label || key,
    offset: compWindow.offset || primaryWindow?.comparison?.offset || option?.offset || '',
    startDate: compWindow.civil_start_date,
    endDate: compWindow.civil_end_date || compWindow.selected_date,
    currentStartDate: primaryWindow?.civil_start_date,
    aggregation: comparisonPayload.aggregation,
    buckets: Array.isArray(comparisonPayload.buckets) ? comparisonPayload.buckets : [],
    window: compWindow,
    metadata: comparisonPayload.metadata
  };
}

// Compact legend/series-control text: offset prefix (e.g. "-1mo") plus the series name. Falls
// back to the plain series name when the comparison key has no known offset.
function trendComparisonCompactLabel(comparisonKey, seriesLabel) {
  const offset = trendComparisonOffset(comparisonKey);
  return offset ? `${offset} ${seriesLabel}` : seriesLabel;
}

function trendBucketKey(bucket = {}) {
  return String(bucket.date || bucket.label || '');
}

function comparisonLookupKeyForCurrentBucket(bucket = {}, comparisonKey = 'none') {
  const comparison = typeof comparisonKey === 'object' && comparisonKey ? comparisonKey : { key: comparisonKey };
  const keyName = comparison.key || 'none';
  const aggregation = String(comparison.aggregation || '').toLowerCase();
  const currentStart = parseLocalDate(comparison.currentStartDate);
  const comparisonStart = parseLocalDate(comparison.startDate);
  const shiftedByWindowOffset = (dateStr) => {
    const currentDate = parseLocalDate(dateStr);
    const offset = currentStart && comparisonStart && currentDate ? localDayDiff(currentStart, currentDate) : null;
    return offset === null ? (comparisonEndDate(dateStr, keyName) || '') : formatLocalDateValue(addLocalDays(comparisonStart, offset));
  };
  const key = trendBucketKey(bucket);
  if (/^\d{1,2}:00$/.test(key)) return key.padStart(5, '0');
  const dateTimeMatch = key.match(/^(\d{4}-\d{2}-\d{2}) (\d{2}:00)$/);
  if (dateTimeMatch) {
    const shifted = shiftedByWindowOffset(dateTimeMatch[1]);
    return shifted ? `${shifted} ${dateTimeMatch[2]}` : key;
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(key)) {
    const shifted = shiftedByWindowOffset(key);
    if (!shifted) return key;
    if (aggregation.includes('weekly')) {
      const keyWeekStart = startOfLocalWeek(parseLocalDate(key));
      const currentWeekStart = startOfLocalWeek(currentStart);
      const comparisonWeekStart = startOfLocalWeek(comparisonStart);
      const weekOffset = keyWeekStart && currentWeekStart ? localDayDiff(currentWeekStart, keyWeekStart) / 7 : null;
      return comparisonWeekStart && Number.isFinite(weekOffset)
        ? formatLocalDateValue(addLocalDays(comparisonWeekStart, weekOffset * 7))
        : shifted;
    }
    if (aggregation.includes('monthly')) return shifted.slice(0, 7);
    return shifted;
  }
  if (/^\d{4}-\d{2}$/.test(key)) {
    if (aggregation.includes('monthly')) {
      const keyMonth = parseLocalDate(`${key}-01`);
      const currentMonth = currentStart ? new Date(currentStart.getFullYear(), currentStart.getMonth(), 1) : null;
      const comparisonMonth = comparisonStart ? new Date(comparisonStart.getFullYear(), comparisonStart.getMonth(), 1) : null;
      const monthOffset = currentMonth && keyMonth ? localMonthDiff(currentMonth, keyMonth) : null;
      return comparisonMonth && monthOffset !== null
        ? formatLocalDateValue(subtractCalendarMonths(comparisonMonth, -monthOffset)).slice(0, 7)
        : key;
    }
    const shifted = comparisonEndDate(`${key}-01`, keyName);
    return shifted ? shifted.slice(0, 7) : key;
  }
  return key;
}

function comparisonBucketForCurrentBucket(comparison, currentBucket, currentIndex = undefined) {
  const buckets = Array.isArray(comparison?.buckets) ? comparison.buckets : [];
  if (!buckets.length || !currentBucket) return null;

  if (currentBucket.window_offset_ms !== undefined && currentBucket.window_offset_ms !== null) {
    const matchingOffset = buckets.find(b => b.window_offset_ms === currentBucket.window_offset_ms);
    if (matchingOffset) return matchingOffset;
  }

  if (currentBucket.starts_at && currentBucket.window_offset_index !== undefined) {
    const matchingIndex = buckets.find(b => b.window_offset_index === currentBucket.window_offset_index);
    if (matchingIndex) return matchingIndex;
  }

  const byKey = new Map(buckets.map(bucket => [trendBucketKey(bucket), bucket]));
  return byKey.get(comparisonLookupKeyForCurrentBucket(currentBucket, comparison)) || null;
}

// Comparison datasets always use the shared `--chart-comparison` token color (resolved by the
// caller and passed in as `color`) rather than matching their parent series' hue, so a
// comparison line is never mistaken for current-period data by color alone. Dashed, unfilled,
// small hollow points reinforce the same "historical context" read at a glance.
function comparisonDataset({ label, compactLabel, data, color, yAxisID = 'y', seriesKey = '', parentSeriesKey = '', pointStyle = 'circle', pointRadius = 2, pointHoverRadius } = {}) {
  const parentKey = parentSeriesKey || seriesKey || label;
  const key = seriesKey || `compare:${parentKey}`;
  return {
    label,
    compactLabel: compactLabel || label,
    data,
    borderColor: color,
    backgroundColor: 'transparent',
    pointBackgroundColor: 'transparent',
    pointBorderColor: color,
    pointBorderWidth: 1.5,
    borderWidth: 2,
    borderDash: [6, 4],
    pointRadius,
    ...(pointHoverRadius === undefined ? {} : { pointHoverRadius }),
    pointStyle,
    tension: 0.2,
    fill: false,
    type: 'line',
    yAxisID,
    stack: key,
    comparison: true,
    comparisonParentSeriesKey: parentKey,
    seriesKey: key
  };
}

function comparisonSeriesForBuckets(currentBuckets = [], comparison, label, getter, color, options = {}) {
  if (!comparison || !Array.isArray(comparison.buckets) || !comparison.buckets.length) return [];
  const data = (Array.isArray(currentBuckets) ? currentBuckets : []).map((_, index) => {
    const bucket = comparisonBucketForCurrentBucket(comparison, currentBuckets[index], index);
    return bucket ? getter(bucket) : null;
  });
  if (!data.some(value => value !== null && value !== undefined && Number.isFinite(Number(value)))) return [];
  const parentSeriesKey = options.parentSeriesKey || options.seriesKey || label;
  return [comparisonDataset({
    label: `${comparison.label}: ${label}`,
    compactLabel: trendComparisonCompactLabel(comparison.key, label),
    data,
    color,
    ...options,
    parentSeriesKey,
    seriesKey: `compare:${parentSeriesKey}`
  })];
}

export {
  TREND_COMPARISON_OPTIONS,
  TREND_RANGE_DAYS,
  parseLocalDate,
  formatLocalDateValue,
  subtractCalendarMonths,
  addLocalDays,
  startOfLocalWeek,
  localMonthDiff,
  localDayDiff,
  comparisonEndDate,
  trendWindowStartDate,
  comparisonWindow,
  trendComparisonLabel,
  trendComparisonOffset,
  normalizeComparisonEnvelope,
  trendComparisonCompactLabel,
  trendBucketKey,
  comparisonLookupKeyForCurrentBucket,
  comparisonBucketForCurrentBucket,
  comparisonDataset,
  comparisonSeriesForBuckets
};
