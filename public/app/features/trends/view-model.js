import { TREND_COMPARISON_OPTIONS, TREND_RANGE_DAYS } from '../trend-comparison.js';
import { localClock } from '../../domain/display-clock.js';
import { clockFormat } from '../../core/clock-preference.js';

const TREND_RANGE_LABELS = {
  '1d': '24h',
  '7d': '7d',
  '30d': '30d',
  '90d': '90d',
  '1y': '1y',
  '2y': '2y'
};
const OBSERVATION_TREND_CHART_KEYS = [];
const SENSOR_TREND_CHART_KEYS = ['sensorTemp', 'sensorHumidity', 'sensorGradient', 'sensorDelta'];
const TREND_OVERLAY_STORAGE_KEY = 'terrarium_trend_overlays_v1';

// Sensor telemetry trends are server-canonical history, not fixed-camera-derived observation
// averages. That history is only guaranteed complete up to one year back; observation trends have
// no such limit and may still show the full 2y range (DESIGN.md → "Mobile and date ranges").
const SENSOR_TREND_MAX_RANGE_DAYS = 365;

function trendRangeLabel(range = '30d') {
  return TREND_RANGE_LABELS[range] || '30d';
}

function sensorTrendRangeExceedsMax(range) {
  return (TREND_RANGE_DAYS[range] || 0) > SENSOR_TREND_MAX_RANGE_DAYS;
}

function formatTrendBucketLabel(bucket, index = 0, buckets = []) {
  if (!bucket || typeof bucket !== 'object') return String(bucket || '');
  const prevBucket = index > 0 ? buckets[index - 1] : null;
  const rawLabel = String(bucket.local_time || bucket.label || bucket.date || '').trim();

  if (bucket.local_date && (bucket.local_time || bucket.local_hour !== undefined)) {
    const time = bucket.local_time || rawLabel || `${String(bucket.local_hour).padStart(2, '0')}:00`;
    const offsetPart = bucket.repeated_hour && bucket.utc_offset ? ` (${bucket.utc_offset})` : '';
    const dateChanged = prevBucket && prevBucket.local_date && prevBucket.local_date !== bucket.local_date;
    const isMidnight = (bucket.local_hour === 0 && (bucket.local_minute === 0 || bucket.local_minute === undefined)) || time === '00:00';
    if (dateChanged || (isMidnight && index > 0)) {
      const parts = bucket.local_date.split('-').map(Number);
      if (parts.length === 3) {
        const dateObj = new Date(parts[0], parts[1] - 1, parts[2]);
        const dateStr = dateObj.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
        return `${dateStr} ${localClock(time, clockFormat())}${offsetPart}`;
      }
    }
    return `${localClock(time, clockFormat())}${offsetPart}`;
  }

  const dtMatch = rawLabel.match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}:\d{2})$/);
  if (dtMatch) {
    const [_, y, m, d, time] = dtMatch;
    const prevMatch = prevBucket ? String(prevBucket.label || prevBucket.date || '').match(/^(\d{4})-(\d{2})-(\d{2})/) : null;
    const dateStr = `${y}-${m}-${d}`;
    if (prevMatch && prevMatch[0] !== dateStr) {
      const dateObj = new Date(Number(y), Number(m) - 1, Number(d));
      const shortDate = dateObj.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
      return `${shortDate} ${localClock(time, clockFormat())}`;
    }
    return localClock(time, clockFormat());
  }

  if (bucket.label && /^\d{4}-\d{2}$/.test(bucket.label)) {
    const [y, m] = bucket.label.split('-').map(Number);
    return new Date(y, m - 1, 1).toLocaleDateString(undefined, { month: 'short', year: '2-digit' });
  }

  const parts = String(bucket.date || bucket.label || '').split('-');
  if (parts.length === 3) {
    const date = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
    return Number.isNaN(date.getTime()) ? rawLabel : date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  }

  return rawLabel;
}

function trendLabels(trends = []) {
  return (Array.isArray(trends) ? trends : []).map((t, index, arr) => formatTrendBucketLabel(t, index, arr));
}

function trendTooltipTitle(bucket, timezone = '') {
  if (!bucket || typeof bucket !== 'object') return String(bucket || '');
  if (bucket.local_date && (bucket.local_time || bucket.local_hour !== undefined)) {
    const time = bucket.local_time || `${String(bucket.local_hour).padStart(2, '0')}:00`;
    const offset = bucket.utc_offset ? ` (${bucket.utc_offset})` : '';
    const tz = timezone ? ` · ${timezone}` : '';
    return `${bucket.local_date} ${localClock(time, clockFormat())}${offset}${tz}`;
  }
  if (bucket.local_date) {
    const tz = timezone ? ` · ${timezone}` : '';
    return `${bucket.local_date}${tz}`;
  }
  return bucket.full_label || bucket.label || bucket.date || '';
}

function sensorMetaText(data = {}, metadata = {}, activeTrendRange = '30d') {
  const window = data?.window;
  let rangeLabel;
  if (window?.mode === 'rolling_24h' || (window?.range === '1d' && window?.is_rolling)) {
    rangeLabel = 'Trailing 24 hours';
  } else if (window?.mode === 'calendar_day' || (window?.range === '1d' && !window?.is_rolling)) {
    rangeLabel = 'Calendar day';
  } else {
    rangeLabel = TREND_RANGE_LABELS[data?.range] || TREND_RANGE_LABELS[activeTrendRange] || '30d';
  }
  const coverage = metadata.usable_rows != null ? `${metadata.usable_rows} usable rows` : '';
  const source = metadata.source_policy === 'restored_sensor_cache' || metadata.source_policy === 'local_sensor_cache'
    ? 'restored local cache'
    : (metadata.source_policy === 'server_sensor_authority' ? 'server authority' : (metadata.source_policy === 'demo_session_cache' ? 'demo workspace' : ''));
  return [rangeLabel, data?.aggregation || (activeTrendRange === '1d' ? 'hourly averages' : 'daily averages'), coverage, source].filter(Boolean).join(' · ');
}

function sensorEventTotals(trendBuckets = []) {
  return (Array.isArray(trendBuckets) ? trendBuckets : []).reduce((sum, bucket) => sum +
    (Number(bucket.caretaker_actions) || 0) +
    (Number(bucket.confirmed_sightings) || 0) +
    (Number(bucket.false_positive_sightings) || 0) +
    (Number(bucket.manual_upload_sightings) || 0) +
    (Number(bucket.manual_upload_concerns) || 0), 0);
}

export {
  TREND_COMPARISON_OPTIONS,
  TREND_RANGE_DAYS,
  TREND_RANGE_LABELS,
  OBSERVATION_TREND_CHART_KEYS,
  SENSOR_TREND_CHART_KEYS,
  SENSOR_TREND_MAX_RANGE_DAYS,
  TREND_OVERLAY_STORAGE_KEY,
  trendRangeLabel,
  formatTrendBucketLabel,
  trendLabels,
  trendTooltipTitle,
  sensorMetaText,
  sensorEventTotals,
  sensorTrendRangeExceedsMax
};
