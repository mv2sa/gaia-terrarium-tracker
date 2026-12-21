// Pure sensor-trend insight helpers extracted from public/app.js. These
// summarize sensor telemetry buckets against configured target ranges —
// no DOM or module-level state — so they can be required directly from
// changing runtime behavior in the browser.
//
// Welfare note: tempTargetSummary/pctInRange always compare against the
// keeper-configured *target* range (see domain/target-bands.js), and
// report "not configured"/"no comparable buckets" rather than silently
// hiding a metric or fabricating a comparison — missing data must stay
// visible to the keeper.
import { tempRangeForLabel, humidityRangeForLabel, rangesEqual } from '../domain/target-bands.js';
import { formatTrendBucketLabel } from './trends/view-model.js';

// Match the numeric tolerance used for sensor report differences. Decimal
// readings can leave a tiny residual after averaging or subtraction.
export const TREND_TOLERANCE = 1e-9;

function withinTarget(value, min, max) {
  return value >= min - TREND_TOLERANCE && value <= max + TREND_TOLERANCE;
}

function sensorTrendLabels(buckets) {
  return (Array.isArray(buckets) ? buckets : []).map((bucket, index, arr) => formatTrendBucketLabel(bucket, index, arr));
}

function pctInRange(values, range, converter = v => v) {
  if (!range) return null;
  const finite = values.map(converter).filter(v => Number.isFinite(v));
  if (!finite.length) return null;
  const ok = finite.filter(v => withinTarget(v, converter(range.min), converter(range.max))).length;
  return Math.round((ok / finite.length) * 100);
}

// Score the original measurements in Celsius. Changing display units must
// never change which side of the saved threshold a measurement falls on.
function tempTargetSummary(buckets, targets, baseline = {}, { activeTrendRange = '30d', hardwareCardsEnabled = false } = {}) {
  if (!targets.tempDay && !targets.tempNight) return { pct: null, note: 'Temp target not configured' };
  const splitTemp = targets.tempDay && targets.tempNight && !rangesEqual(targets.tempDay, targets.tempNight);
  if (splitTemp && activeTrendRange !== '1d') {
    return { pct: null, note: 'Use 24h view for day/night temp target split' };
  }
  const pairs = (Array.isArray(buckets) ? buckets : [])
    .map(bucket => ({ value: bucket.temp_c, range: tempRangeForLabel(bucket, targets, baseline, activeTrendRange, { hardwareCardsEnabled }) }))
    .filter(pair => Number.isFinite(pair.value) && pair.range);
  if (!pairs.length) return { pct: null, note: 'No comparable temp buckets' };
  const ok = pairs.filter(pair => withinTarget(pair.value, pair.range.min, pair.range.max)).length;
  return { pct: Math.round((ok / pairs.length) * 100), note: null };
}

function humidityTargetSummary(buckets, targets, baseline = {}, { activeTrendRange = '30d', hardwareCardsEnabled = false } = {}) {
  if (!targets.humidityDay && !targets.humidityNight) return { pct: null, note: 'Humidity target not configured' };
  const splitHumidity = targets.humidityDay && targets.humidityNight && !rangesEqual(targets.humidityDay, targets.humidityNight);
  if (splitHumidity && activeTrendRange !== '1d') {
    return { pct: null, note: 'Use 24h view for day/night humidity target split' };
  }
  const pairs = (Array.isArray(buckets) ? buckets : [])
    .map(bucket => ({ value: bucket.humidity_pct, range: humidityRangeForLabel(bucket, targets, baseline, activeTrendRange, { hardwareCardsEnabled }) }))
    .filter(pair => Number.isFinite(pair.value) && pair.range);
  if (!pairs.length) return { pct: null, note: 'No comparable humidity buckets' };
  const ok = pairs.filter(pair => withinTarget(pair.value, pair.range.min, pair.range.max)).length;
  return { pct: Math.round((ok / pairs.length) * 100), note: null };
}

export {
  sensorTrendLabels,
  pctInRange,
  tempTargetSummary,
  humidityTargetSummary
};
