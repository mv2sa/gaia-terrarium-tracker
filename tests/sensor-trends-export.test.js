'use strict';

const { formatSensorTrendsExport } = require('../lib/sensor-trends-export');

const window = { id: 'window-id', range: '1d', mode: 'calendar_day', timezone: 'America/New_York',
  anchor_at: '2026-11-10T00:00:00.000Z', selected_date: '2026-11-01',
  start_at: '2026-11-01T04:00:00.000Z', end_at: '2026-11-02T05:00:00.000Z' };
const slot = { label: '01:00', local_time: '01:00', local_date: window.selected_date, repeated_hour: true,
  starts_at: '2026-11-01T05:00:00.000Z', ends_at: '2026-11-01T06:00:00.000Z', utc_offset: '-04:00',
  temp_c: 0, humidity_pct: 57.6, samples: 3, ambient_temp_delta_c: -4.5,
  probes: { a: { temp_c: -1.5, humidity_pct: null }, b: { temp_c: null, humidity_pct: 0 } } };
const payload = { contract_version: 'sensor-telemetry-v2', window, range: '1d', aggregation: 'hourly averages',
  probe_series: [{ series_id: 'a', name: 'Upper', recorded_label: 'left' }, { series_id: 'b', name: 'Upper', recorded_label: 'right' }],
  buckets: [slot, { label: '01:00', repeated_hour: true, utc_offset: '-05:00', samples: 0, probes: {}, temp_c: null, humidity_pct: null }],
  metadata: { source_policy: 'restored_sensor_cache', ambient_available: true, cache_partial: true,
    cache_days: 1, cache_expected_days: 2, total_rows: 4, usable_rows: 3, heater_rows_excluded: 1, fault_values_dropped: 0 } };
const render = (format, data = payload) => formatSensorTrendsExport({ format, payload: data, terrariumId: 'tank-42', temperatureUnit: 'f' });

test('JSON v1 preserves the complete public envelope, including descriptors, nulls and partial coverage', () => {
  const before = structuredClone(payload);
  const result = render('json');
  expect(result.filename).toBe('gaia-sensor-trends-tank-42-1d-2026-11-01.json');
  expect(JSON.parse(result.body)).toEqual({ schema: 'gaia-sensor-trends', version: 1, terrarium_id: 'tank-42',
    units: { temperature: 'c', display_temperature: 'f', humidity: 'percent' }, telemetry: before });
  expect(render('json')).toEqual(result);
  expect(payload).toEqual(before);
});

// These simple fixtures contain no embedded commas or quotes. Escaping is checked byte-for-byte below.
function rows(body) {
  const [header, ...records] = body.trimEnd().split('\r\n');
  const fields = header.split(',');
  return records.map(record => {
    const values = record.split(',');
    expect(values).toHaveLength(fields.length);
    return Object.fromEntries(fields.map((field, i) => [field, values[i].replace(/^"|"$/g, '')]));
  });
}

test('CSV preserves probe identity, genuine zeroes, gaps and repeated hours in canonical order', () => {
  const before = structuredClone(payload);
  const { body } = render('csv');
  const columns = body.split('\r\n')[0].split(',');
  expect(columns).toHaveLength(43);
  expect(columns.slice(38)).toEqual(['fault_values_dropped', 'ambient_source', 'ambient_cache_partial',
    'ambient_cache_days', 'ambient_cache_expected_days']);
  expect(body.endsWith('\r\n')).toBe(true);
  expect(render('csv').body).toBe(body);
  expect(payload).toEqual(before);
  const records = rows(body);
  expect(records.map(r => r.series_id)).toEqual(['', 'a', 'b', '', 'a', 'b']);
  expect(records[0]).toMatchObject({ row_type: 'enclosure', display_temperature_unit: 'f', temp_c: '0',
    humidity_pct: '57.6', samples: '3', ambient_temp_delta_c: '-4.5', utc_offset: "'-04:00", is_gap: 'false' });
  expect(records[1]).toMatchObject({ row_type: 'probe', temp_c: '-1.5', humidity_pct: '', samples: '', ambient_temp_delta_c: '', is_gap: 'false' });
  expect(records[2]).toMatchObject({ temp_c: '', humidity_pct: '0', is_gap: 'false' });
  for (const r of records.slice(3)) expect(r).toMatchObject({ temp_c: '', humidity_pct: '', is_gap: 'true',
    utc_offset: "'-05:00", heater_rows_excluded: '1', fault_values_dropped: '0', cache_partial: 'true' });
});

test.each(['=', '+', '-', '@', '\t', '\r', '\n', '  =', '\u0001@'])('escapes every text field with unsafe prefix %j', prefix => {
  const text = `${prefix}Ω,"label"\r\nline`;
  const fields = { id: text, mode: text, timezone: text, anchor_at: text, start_at: text, end_at: text };
  const bucket = { label: text, starts_at: text, ends_at: text, local_date: text, local_time: text, utc_offset: text, probes: {} };
  const data = { ...payload, aggregation: text, range: text, window: { ...window, ...fields }, buckets: [bucket],
    probe_series: [{ series_id: text, name: text, purpose: text, recorded_label: text }], metadata: { source_policy: text, ambient_source: text } };
  const { body } = formatSensorTrendsExport({ format: 'csv', terrariumId: text, temperatureUnit: text, payload: data });
  expect(body.split(`"'${prefix}Ω,""label""\r\nline"`).length - 1).toBe(40);
  expect(JSON.parse(render('json', data).body).telemetry.probe_series[0].name).toBe(text);
});

test('sparse buckets have no synthesized boundaries, extra periods or nonfinite values', () => {
  const data = { ...payload, range: '90d', probe_series: [], buckets: [{ label: '2026-01-04', temp_c: Infinity },
    { label: '2026-01-25', humidity_pct: NaN }] };
  const { body } = render('csv', data);
  expect(rows(body).map(r => r.bucket_label)).toEqual(['2026-01-04', '2026-01-25']);
  expect(rows(body)[0]).toMatchObject({ bucket_start_at: '', temp_c: '', is_gap: 'true' });
  expect(body).not.toMatch(/NaN|Infinity|null|undefined/);
  expect(render('csv', { ...data, buckets: [] }).body).toBe(body.split('\r\n')[0] + '\r\n');
});
