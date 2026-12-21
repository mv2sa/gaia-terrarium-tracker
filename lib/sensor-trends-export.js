'use strict';

const HEADER = [
  'terrarium_id', 'range', 'aggregation', 'display_temperature_unit',
  'window_id', 'window_mode', 'timezone', 'anchor_at', 'window_start_at', 'window_end_at',
  'bucket_label', 'bucket_start_at', 'bucket_end_at', 'local_date', 'local_time', 'utc_offset', 'repeated_hour',
  'row_type', 'series_id', 'recorded_label', 'series_name', 'purpose',
  'temp_c', 'humidity_pct', 'temp_gradient_c', 'humidity_spread_pct', 'ambient_temp_delta_c', 'ambient_humidity_delta_pct',
  'samples', 'is_gap', 'source_policy', 'ambient_available', 'cache_partial', 'cache_days', 'cache_expected_days',
  'total_rows', 'usable_rows', 'heater_rows_excluded', 'fault_values_dropped',
  'ambient_source', 'ambient_cache_partial', 'ambient_cache_days', 'ambient_cache_expected_days'
].join(',');

function text(value) {
  if (value == null) return '';
  const raw = String(value);
  const protect = /^[\s\u0000-\u001f]*[=+\-@]/.test(raw) || /^[\t\r\n]/.test(raw);
  return `"${protect ? "'" : ''}${raw.replace(/"/g, '""')}"`;
}

const number = value => Number.isFinite(value) ? value : '';
const flag = value => typeof value === 'boolean' ? value : '';

function measurementRow(values, probe) {
  return [text(probe ? 'probe' : 'enclosure'), text(probe?.series_id), text(probe?.recorded_label),
    text(probe?.name), text(probe?.purpose), number(values?.temp_c), number(values?.humidity_pct),
    ...(!probe ? [values.temp_gradient_c, values.humidity_spread_pct, values.ambient_temp_delta_c,
      values.ambient_humidity_delta_pct, values.samples].map(number) : ['', '', '', '', '']),
    !Number.isFinite(values?.temp_c) && !Number.isFinite(values?.humidity_pct)];
}

function csv(terrariumId, temperatureUnit, payload) {
  const { window, metadata: meta } = payload;
  const prefix = [terrariumId, payload.range, payload.aggregation, temperatureUnit, window.id, window.mode,
    window.timezone, window.anchor_at, window.start_at, window.end_at].map(text);
  const context = [text(meta.source_policy), flag(meta.ambient_available), flag(meta.cache_partial),
    number(meta.cache_days), number(meta.cache_expected_days), number(meta.total_rows), number(meta.usable_rows),
    number(meta.heater_rows_excluded), number(meta.fault_values_dropped), text(meta.ambient_source),
    flag(meta.ambient_cache_partial), number(meta.ambient_cache_days), number(meta.ambient_cache_expected_days)];
  const rows = [HEADER];
  for (const bucket of payload.buckets) {
    const slot = [text(bucket.label), text(bucket.starts_at), text(bucket.ends_at), text(bucket.local_date),
      text(bucket.local_time), text(bucket.utc_offset), flag(bucket.repeated_hour)];
    const append = cells => rows.push([...prefix, ...slot, ...cells, ...context].join(','));
    append(measurementRow(bucket));
    for (const probe of payload.probe_series) append(measurementRow(bucket.probes[probe.series_id], probe));
  }
  return rows.join('\r\n') + '\r\n';
}

function formatSensorTrendsExport({ format, terrariumId, temperatureUnit, payload }) {
  const slug = terrariumId.slice(0, 64).replace(/[^a-zA-Z0-9_-]/g, '_');
  const stem = `gaia-sensor-trends-${slug}-${payload.window.range}-${payload.window.selected_date}`;
  if (format === 'csv') {
    return { filename: `${stem}.csv`, contentType: 'text/csv; charset=utf-8', body: csv(terrariumId, temperatureUnit, payload) };
  }
  const body = JSON.stringify({ schema: 'gaia-sensor-trends', version: 1, terrarium_id: terrariumId,
    units: { temperature: 'c', display_temperature: temperatureUnit, humidity: 'percent' }, telemetry: payload });
  return { filename: `${stem}.json`, contentType: 'application/json; charset=utf-8', body };
}

module.exports = { formatSensorTrendsExport };
