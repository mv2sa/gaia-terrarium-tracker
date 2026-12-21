'use strict';

const { toProbeSeries, round, TEMP_MIN_C, TEMP_MAX_C } = require('./sensor-stats');
const {
  CONTRACT_VERSION_V2,
  resolveDescriptor,
  sortDescriptors
} = require('./sensor-series-adapters');
const {
  civilDateAdd,
  civilDateStartInstant,
  resolveTrendWindow,
  generateHourlyBucketSlots
} = require('./trend-window');

const RANGE_DAYS = Object.freeze({
  '1d': 1,
  '24h': 1,
  '7d': 7,
  '30d': 30,
  '90d': 90,
  '1y': 365,
  '2y': 730
});

function normalizeRange(range) {
  const value = String(range || '30d').toLowerCase();
  return Object.prototype.hasOwnProperty.call(RANGE_DAYS, value) ? (value === '24h' ? '1d' : value) : '30d';
}

function rangeDays(range) {
  return RANGE_DAYS[normalizeRange(range)];
}

function bucketModeForRange(range) {
  const normalized = normalizeRange(range);
  if (normalized === '1d') return { mode: 'hour', label: 'hourly averages' };
  if (normalized === '7d') return { mode: 'day', label: 'daily averages' };
  if (normalized === '30d') return { mode: 'day', label: 'daily averages' };
  if (normalized === '90d') return { mode: 'week', label: 'weekly averages' };
  return { mode: 'month', label: 'monthly averages' };
}

function parseTimestamp(ts) {
  const date = typeof ts === 'string' ? new Date(ts) : null;
  return date && !Number.isNaN(date.getTime()) ? date : null;
}

function pad(n) {
  return String(n).padStart(2, '0');
}

function dateLabel(date) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function weekLabel(date) {
  const start = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  start.setDate(start.getDate() - start.getDay());
  return dateLabel(start);
}

function monthLabel(date) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}`;
}

function bucketKey(ts, mode) {
  const date = parseTimestamp(ts);
  if (!date) return null;
  if (mode === 'hour') return `${dateLabel(date)} ${pad(date.getHours())}:00`;
  if (mode === 'week') return weekLabel(date);
  if (mode === 'month') return monthLabel(date);
  return dateLabel(date);
}

function mean(values) {
  const finite = (values || []).filter(v => Number.isFinite(v));
  return finite.length ? finite.reduce((sum, value) => sum + value, 0) / finite.length : null;
}

function addValue(map, key, value) {
  if (!Number.isFinite(value)) return;
  if (!map[key]) map[key] = [];
  map[key].push(value);
}

function seriesMeansByTimestamp(series) {
  const byTs = {};
  for (const samples of Object.values(series || {})) {
    for (const sample of samples) {
      if (!sample || !sample.ts) continue;
      if (!byTs[sample.ts]) byTs[sample.ts] = { temps: [], hums: [] };
      if (Number.isFinite(sample.temp_c)) byTs[sample.ts].temps.push(sample.temp_c);
      if (Number.isFinite(sample.humidity_pct)) byTs[sample.ts].hums.push(sample.humidity_pct);
    }
  }
  const out = {};
  for (const [ts, values] of Object.entries(byTs)) {
    out[ts] = {
      temp_mean: mean(values.temps),
      humidity_mean: mean(values.hums)
    };
  }
  return out;
}

function aggregateSensorTrends(terrariumHistory, ambientHistory = [], opts = {}) {
  const range = normalizeRange(opts.range);
  const isV2 = opts.format === 'v2' || terrariumHistory?.contract_version === CONTRACT_VERSION_V2;
  const bucketInfo = bucketModeForRange(range);
  const { series, quality, descriptorMap } = toProbeSeries(terrariumHistory, opts);
  const ambient = toProbeSeries(ambientHistory, opts);
  const ambientByTs = seriesMeansByTimestamp(ambient.series);
  const buckets = {};

  for (const [label, samples] of Object.entries(series)) {
    for (const sample of samples) {
      const key = bucketKey(sample.ts, bucketInfo.mode);
      if (!key) continue;
      if (!buckets[key]) {
        buckets[key] = {
          label: key,
          probeTemps: {},
          probeHums: {},
          temps: [],
          hums: [],
          tempsByTs: {},
          humsByTs: {},
          gradientTemps: {},
          gradientHums: {}
        };
      }
      const bucket = buckets[key];
      addValue(bucket.probeTemps, label, sample.temp_c);
      addValue(bucket.probeHums, label, sample.humidity_pct);
      if (Number.isFinite(sample.temp_c)) {
        bucket.temps.push(sample.temp_c);
        addValue(bucket.tempsByTs, sample.ts, sample.temp_c);
        if (!bucket.gradientTemps[sample.ts]) bucket.gradientTemps[sample.ts] = [];
        bucket.gradientTemps[sample.ts].push(sample.temp_c);
      }
      if (Number.isFinite(sample.humidity_pct)) {
        bucket.hums.push(sample.humidity_pct);
        addValue(bucket.humsByTs, sample.ts, sample.humidity_pct);
        if (!bucket.gradientHums[sample.ts]) bucket.gradientHums[sample.ts] = [];
        bucket.gradientHums[sample.ts].push(sample.humidity_pct);
      }
    }
  }

  const rawKeys = Object.keys(series).sort();
  let probeSeries = null;
  const keyToSeriesId = new Map();
  if (isV2) {
    const envelopeDescriptors = Array.isArray(terrariumHistory?.probe_series)
      ? terrariumHistory.probe_series
      : [];
    const descriptorKeys = [...new Set([
      ...rawKeys,
      ...envelopeDescriptors.map(desc => desc.series_id)
    ])];
    const descriptors = descriptorKeys.map(key => {
      let desc = descriptorMap?.get(key);
      if (!desc) {
        desc = resolveDescriptor(key, {
          terrariumId: opts.terrariumId,
          logicalSeriesResolver: opts.logicalSeriesResolver,
          allowLegacy: opts.allowLegacy === true
        });
      }
      return desc;
    });
    probeSeries = sortDescriptors(descriptors);
    for (const desc of probeSeries) {
      keyToSeriesId.set(desc.series_id, desc.series_id);
      if (desc.recorded_label) keyToSeriesId.set(desc.recorded_label, desc.series_id);
      if (desc.name) keyToSeriesId.set(desc.name, desc.series_id);
    }
  }

  const bucketRows = Object.keys(buckets).sort().map(label => {
    const bucket = buckets[label];
    const tempMean = mean(bucket.temps);
    const humidityMean = mean(bucket.hums);
    const tempDeltas = [];
    const humidityDeltas = [];
    for (const [ts, values] of Object.entries(bucket.tempsByTs)) {
      const terrMean = mean(values);
      const ambientMean = ambientByTs[ts] && ambientByTs[ts].temp_mean;
      if (terrMean !== null && ambientMean !== null && ambientMean !== undefined) {
        tempDeltas.push(terrMean - ambientMean);
      }
    }
    for (const [ts, values] of Object.entries(bucket.humsByTs)) {
      const terrMean = mean(values);
      const ambientMean = ambientByTs[ts] && ambientByTs[ts].humidity_mean;
      if (terrMean !== null && ambientMean !== null && ambientMean !== undefined) {
        humidityDeltas.push(terrMean - ambientMean);
      }
    }
    const gradients = Object.values(bucket.gradientTemps)
      .filter(values => values.length >= 2)
      .map(values => Math.max(...values) - Math.min(...values));
    const humSpreads = Object.values(bucket.gradientHums)
      .filter(values => values.length >= 2)
      .map(values => Math.max(...values) - Math.min(...values));
    const probes = {};
    if (isV2 && probeSeries) {
      for (const desc of probeSeries) {
        const rawKey = rawKeys.find(k => keyToSeriesId.get(k) === desc.series_id);
        probes[desc.series_id] = {
          temp_c: round(mean(bucket.probeTemps[rawKey])),
          humidity_pct: round(mean(bucket.probeHums[rawKey]))
        };
      }
    } else {
      for (const probe of rawKeys) {
        probes[probe] = {
          temp_c: round(mean(bucket.probeTemps[probe] || [])),
          humidity_pct: round(mean(bucket.probeHums[probe] || []))
        };
      }
    }
    return {
      label,
      probes,
      temp_c: round(tempMean),
      humidity_pct: round(humidityMean),
      temp_gradient_c: round(mean(gradients)),
      humidity_spread_pct: round(mean(humSpreads)),
      ambient_temp_delta_c: round(mean(tempDeltas)),
      ambient_humidity_delta_pct: round(mean(humidityDeltas)),
      samples: Math.max(bucket.temps.length, bucket.hums.length)
    };
  });

  const baseResult = {
    range,
    aggregation: bucketInfo.label,
    source: 'sensor_telemetry',
    bucket_count: bucketRows.length,
    buckets: bucketRows,
    metadata: {
      range_days: rangeDays(range),
      aggregation: bucketInfo.label,
      source_policy: (opts && (opts.source_policy || opts.sourcePolicy)) || 'pi_sensor_history',
      probes: isV2 && probeSeries ? probeSeries.length : rawKeys.length,
      ambient_available: Object.keys(ambient.series).length > 0,
      total_rows: quality.totalRows,
      usable_rows: quality.usableRows,
      heater_rows_excluded: quality.heaterRows,
      fault_values_dropped: quality.faultValues,
      physical_range: {
        temp_c: [TEMP_MIN_C, TEMP_MAX_C],
        humidity_pct: [0, 100]
      }
    }
  };

  if (isV2 && probeSeries) {
    return {
      contract_version: CONTRACT_VERSION_V2,
      ...baseResult,
      probe_series: probeSeries
    };
  }

  return {
    ...baseResult,
    probe_labels: rawKeys
  };
}

function getSensorRowTimestampMs(row) {
  if (!row || typeof row !== 'object') return NaN;
  const raw = row.timestamp || row.ts || row.observed_at_utc;
  if (typeof raw !== 'string' && typeof raw !== 'number') return NaN;
  const ms = typeof raw === 'number' ? raw : Date.parse(raw);
  return Number.isFinite(ms) ? ms : NaN;
}

function* filterSensorHistoryForWindowSteps(history, window, options, batchSize = 1000) {
  if (!history || !window || !Number.isFinite(window.start_ms) || !Number.isFinite(window.end_ms)) {
    return history;
  }
  const isEnvelope = typeof history === 'object' && !Array.isArray(history) && Array.isArray(history.rows);
  const rows = isEnvelope ? history.rows : (Array.isArray(history) ? history : []);
  const includeEnd = Boolean(options.includeEndBoundary || window.include_end_boundary);
  const filteredRows = [];

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const ms = getSensorRowTimestampMs(row);
    if (Number.isFinite(ms) && ms >= window.start_ms && (includeEnd ? ms <= window.end_ms : ms < window.end_ms)) {
      filteredRows.push(row);
    }
    if ((i + 1) % batchSize === 0) yield;
  }
  yield;

  if (isEnvelope) {
    return {
      ...history,
      rows: filteredRows
    };
  }
  return filteredRows;
}

function filterSensorHistoryForWindow(history, window, options = {}) {
  const gen = filterSensorHistoryForWindowSteps(history, window, options);
  let res = gen.next();
  while (!res.done) res = gen.next();
  return res.value;
}

async function filterSensorHistoryForWindowAsync(history, window, options = {}) {
  const yieldFn = options?.yieldEventLoop;
  const batchSize = options?.batchSize || 1000;
  const gen = filterSensorHistoryForWindowSteps(history, window, options, batchSize);
  let res = gen.next();
  while (!res.done) {
    if (typeof yieldFn === 'function') await yieldFn();
    res = gen.next();
  }
  return res.value;
}

function buildSensorWindowEnvelope(window, result, isV2, probeSeries, rawKeys) {
  const base = {
    window: {
      id: window.id,
      mode: window.mode,
      range: window.range,
      range_days: window.range_days,
      is_rolling: window.is_rolling,
      start_at: window.start_at,
      end_at: window.end_at,
      anchor_at: window.anchor_at,
      timezone: window.timezone,
      duration_ms: window.duration_ms,
      selected_date: window.selected_date,
      civil_start_date: window.civil_start_date,
      civil_end_date: window.civil_end_date,
      intersecting_dates: window.intersecting_dates,
      ...(window.comparison ? { comparison: window.comparison } : {})
    },
    ...result
  };
  if (isV2 && probeSeries) {
    return { contract_version: CONTRACT_VERSION_V2, ...base, probe_series: probeSeries };
  }
  return { ...base, probe_labels: rawKeys };
}

function computeSensorSlotRows(slotBuckets, ambientByTs, isV2, probeSeries, rawKeys, keyToSeriesId) {
  return slotBuckets.map(({ slot, ...bucket }) => {
    const tempMean = mean(bucket.temps);
    const humidityMean = mean(bucket.hums);
    const tempDeltas = [];
    const humidityDeltas = [];
    for (const [ts, values] of Object.entries(bucket.tempsByTs)) {
      const terrMean = mean(values);
      const ambientMean = ambientByTs[ts] && ambientByTs[ts].temp_mean;
      if (terrMean !== null && ambientMean !== null && ambientMean !== undefined) {
        tempDeltas.push(terrMean - ambientMean);
      }
    }
    for (const [ts, values] of Object.entries(bucket.humsByTs)) {
      const terrMean = mean(values);
      const ambientMean = ambientByTs[ts] && ambientByTs[ts].humidity_mean;
      if (terrMean !== null && ambientMean !== null && ambientMean !== undefined) {
        humidityDeltas.push(terrMean - ambientMean);
      }
    }
    const gradients = Object.values(bucket.gradientTemps)
      .filter(values => values.length >= 2)
      .map(values => Math.max(...values) - Math.min(...values));
    const humSpreads = Object.values(bucket.gradientHums)
      .filter(values => values.length >= 2)
      .map(values => Math.max(...values) - Math.min(...values));
    const probes = {};
    if (isV2 && probeSeries) {
      for (const desc of probeSeries) {
        const rawKey = rawKeys.find(k => keyToSeriesId.get(k) === desc.series_id);
        probes[desc.series_id] = {
          temp_c: mean(bucket.probeTemps[rawKey]),
          humidity_pct: mean(bucket.probeHums[rawKey])
        };
      }
    } else {
      for (const probe of rawKeys) {
        probes[probe] = {
          temp_c: round(mean(bucket.probeTemps[probe] || [])),
          humidity_pct: round(mean(bucket.probeHums[probe] || []))
        };
      }
    }
    return {
      key: slot.key,
      starts_at: slot.starts_at,
      ends_at: slot.ends_at,
      label: slot.label,
      local_date: slot.local_date,
      local_time: slot.local_time,
      local_hour: slot.local_hour,
      local_minute: slot.local_minute,
      utc_offset: slot.utc_offset,
      window_offset_index: slot.window_offset_index,
      window_offset_ms: slot.window_offset_ms,
      repeated_hour: slot.repeated_hour,
      probes,
      // The browser scores these means against the saved range before formatting.
      temp_c: tempMean,
      humidity_pct: humidityMean,
      temp_gradient_c: mean(gradients),
      humidity_spread_pct: mean(humSpreads),
      ambient_temp_delta_c: mean(tempDeltas),
      ambient_humidity_delta_pct: mean(humidityDeltas),
      samples: Math.max(bucket.temps.length, bucket.hums.length)
    };
  });
}

function calendarSlots(window, mode, primaryDates = window.intersecting_dates) {
  // Date-only ISO strings give civil offsets independent of local day length.
  // The two calendars can omit the same skipped date at different positions.
  const dates = window.intersecting_dates;
  if (mode === 'day' && primaryDates.length !== dates.length) throw new Error('Incompatible Trends calendar lengths.');
  const shiftDays = (Date.parse(dates[0]) - Date.parse(primaryDates[0])) / 86400000;
  const available = new Set(dates);
  const slots = [];
  let previousGroup;
  for (const primary of primaryDates) {
    let group = primary;
    if (mode === 'week') group = civilDateAdd(primary, -new Date(`${primary}T00:00:00Z`).getUTCDay());
    if (mode === 'month') group = primary.slice(0, 7);
    if (previousGroup === group) continue;
    previousGroup = group;
    const date = civilDateAdd(primary, shiftDays);
    if (!available.has(date)) throw new Error('Missing Trends calendar boundary.');
    const previous = slots.at(-1);
    const start = previous ? civilDateStartInstant(date, window.timezone) : window.start_ms;
    const startsAt = new Date(start).toISOString();
    if (previous) {
      previous.ends_ms = start;
      previous.ends_at = startsAt;
    }
    slots.push({
      key: startsAt, label: window.key ? date : group, local_date: date, window_offset_index: slots.length,
      starts_ms: start, starts_at: startsAt, ends_ms: window.end_ms, ends_at: window.end_at
    });
  }
  return slots;
}

function aggregateSensorWindow(filteredTerrarium, filteredAmbient, window, combinedOpts, isV2) {
  const { series, quality, descriptorMap } = toProbeSeries(filteredTerrarium, combinedOpts);
  const ambient = toProbeSeries(filteredAmbient, combinedOpts);
  const ambientByTs = seriesMeansByTimestamp(ambient.series);

  const { mode, label: aggregation } = bucketModeForRange(window.range);
  const slots = mode === 'hour' ? generateHourlyBucketSlots(window, window.timezone) : calendarSlots(window, mode, combinedOpts.primaryDates);
  const slotBuckets = slots.map(slot => ({
    slot,
    probeTemps: {},
    probeHums: {},
    temps: [],
    hums: [],
    tempsByTs: {},
    humsByTs: {},
    gradientTemps: {},
    gradientHums: {}
  }));

  for (const [label, samples] of Object.entries(series)) {
    for (const sample of samples) {
      const tsMs = Date.parse(sample.ts);
      const targetBucket = slotBuckets.find(sb => tsMs >= sb.slot.starts_ms && tsMs < sb.slot.ends_ms);

      addValue(targetBucket.probeTemps, label, sample.temp_c);
      addValue(targetBucket.probeHums, label, sample.humidity_pct);
      if (Number.isFinite(sample.temp_c)) {
        targetBucket.temps.push(sample.temp_c);
        addValue(targetBucket.tempsByTs, sample.ts, sample.temp_c);
        if (!targetBucket.gradientTemps[sample.ts]) targetBucket.gradientTemps[sample.ts] = [];
        targetBucket.gradientTemps[sample.ts].push(sample.temp_c);
      }
      if (Number.isFinite(sample.humidity_pct)) {
        targetBucket.hums.push(sample.humidity_pct);
        addValue(targetBucket.humsByTs, sample.ts, sample.humidity_pct);
        if (!targetBucket.gradientHums[sample.ts]) targetBucket.gradientHums[sample.ts] = [];
        targetBucket.gradientHums[sample.ts].push(sample.humidity_pct);
      }
    }
  }

  const rawKeys = Object.keys(series).sort();
  let probeSeries = null;
  const keyToSeriesId = new Map();
  if (isV2) {
    const envelopeDescriptors = Array.isArray(filteredTerrarium?.probe_series)
      ? filteredTerrarium.probe_series
      : [];
    const descriptorKeys = [...new Set([
      ...rawKeys,
      ...envelopeDescriptors.map(desc => desc.series_id)
    ])];
    const descriptors = descriptorKeys.map(key => {
      let desc = descriptorMap?.get(key);
      if (!desc) {
        desc = resolveDescriptor(key, {
          terrariumId: combinedOpts.terrariumId,
          logicalSeriesResolver: combinedOpts.logicalSeriesResolver,
          allowLegacy: combinedOpts.allowLegacy === true
        });
      }
      return desc;
    });
    probeSeries = sortDescriptors(descriptors);
    for (const desc of probeSeries) {
      keyToSeriesId.set(desc.series_id, desc.series_id);
      if (desc.recorded_label) keyToSeriesId.set(desc.recorded_label, desc.series_id);
      if (desc.name) keyToSeriesId.set(desc.name, desc.series_id);
    }
  }

  const bucketRows = computeSensorSlotRows(slotBuckets, ambientByTs, isV2, probeSeries, rawKeys, keyToSeriesId);

  const result = {
    range: window.range,
    aggregation,
    source: 'sensor_telemetry',
    bucket_count: bucketRows.length,
    buckets: bucketRows,
    metadata: {
      range_days: window.range_days,
      aggregation,
      source_policy: (combinedOpts && (combinedOpts.source_policy || combinedOpts.sourcePolicy)) || 'pi_sensor_history',
      probes: isV2 && probeSeries ? probeSeries.length : rawKeys.length,
      ambient_available: Object.keys(ambient.series).length > 0,
      total_rows: quality.totalRows,
      usable_rows: quality.usableRows,
      heater_rows_excluded: quality.heaterRows,
      fault_values_dropped: quality.faultValues,
      physical_range: {
        temp_c: [TEMP_MIN_C, TEMP_MAX_C],
        humidity_pct: [0, 100]
      }
    }
  };

  return buildSensorWindowEnvelope(window, result, isV2, probeSeries, rawKeys);
}

function aggregateSensorTrendsForWindow(terrariumHistory, ambientHistory = [], windowOrOpts = {}, opts = {}) {
  const window = windowOrOpts && windowOrOpts.id && windowOrOpts.start_ms !== undefined
    ? windowOrOpts
    : resolveTrendWindow(windowOrOpts);
  const isV2 = opts.format === 'v2' || terrariumHistory?.contract_version === CONTRACT_VERSION_V2;
  const combinedOpts = { ...opts, range: window.range, format: opts.format };
  const filteredTerrarium = filterSensorHistoryForWindow(terrariumHistory, window);
  const filteredAmbient = filterSensorHistoryForWindow(ambientHistory, window);

  return aggregateSensorWindow(filteredTerrarium, filteredAmbient, window, combinedOpts, isV2);
}

module.exports = {
  aggregateSensorTrends,
  aggregateSensorTrendsForWindow,
  getSensorRowTimestampMs,
  filterSensorHistoryForWindow,
  filterSensorHistoryForWindowAsync,
  normalizeRange,
  rangeDays,
  bucketModeForRange,
  bucketKey,
  dateLabel,
  monthLabel,
  mean,
  seriesMeansByTimestamp
};
