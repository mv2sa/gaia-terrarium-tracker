'use strict';

const { adaptLatestToV2, legacySeriesId } = require('../lib/sensor-series-adapters');
const { sensorChannel } = require('../lib/overview-channels');
const { overviewSensorSelection } = require('../lib/overview-sensor-selection');

const terrariumId = 'arbitrary_Enclosure';
const label = ' Recorded probe ';
const timestamp = '2026-09-07T12:00:00Z';
const options = { terrariumId, allowLegacy: true };
const seriesId = legacySeriesId(terrariumId, label);
const metrics = { temp_c: 24, humidity_pct: 60 };
const descriptor = { series_id: seriesId, name: label, purpose: null, recorded_label: label, metadata_status: 'legacy_unresolved' };

test('latest adapter preserves exact envelope and probe metadata without changing recorded identity', () => {
  const envelope = { fault: false, fault_code: null, role: 'enclosure', units: { temp_c: 'C', humidity_pct: '%' } };
  const probe = { ...metrics, timestamp: '2026-09-07T11:59:00Z', heater_active: false,
    fault: true, fault_code: 'probe_fault', role: 'reference', units: { temp_c: 'F', humidity_pct: 'pct' } };
  const raw = { timestamp, heater_active: true, ...envelope, probes: { [label]: probe } };
  const before = JSON.stringify(raw);
  expect(adaptLatestToV2(raw, options)).toStrictEqual({
    contract_version: 'sensor-telemetry-v2', probe_series: [descriptor], timestamp, heater_active: true,
    ...envelope, readings: { [seriesId]: probe }, computed: {}
  });
  expect(JSON.stringify(raw)).toBe(before);
});

test('latest adapter does not invent absent envelope or probe metadata', () => {
  const result = adaptLatestToV2({ timestamp, probes: { [label]: metrics } }, options);
  expect(result).toStrictEqual({ contract_version: 'sensor-telemetry-v2', probe_series: [descriptor],
    timestamp, heater_active: false, readings: { [seriesId]: metrics }, computed: {} });
  for (const key of ['fault', 'fault_code', 'role', 'units']) {
    expect(result).not.toHaveProperty(key);
    expect(result.readings[seriesId]).not.toHaveProperty(key);
  }
  expect(result.readings[seriesId]).not.toHaveProperty('timestamp');
  expect(result.readings[seriesId]).not.toHaveProperty('heater_active');
});

describe.each(['envelope', 'probe'])('latest %s metadata reaches Overview exclusions', scope => {
  test.each([
    [{ role: 'reference' }, ['reference', 'reference']],
    [{ fault: true, fault_code: 'source_fault' }, ['reported_fault', 'reported_fault']],
    [{ units: { temp_c: 'F', humidity_pct: '%' } }, ['incompatible_unit']]
  ])('preserves exclusion evidence %j', (metadata, reasons) => {
    const raw = { timestamp, probes: { [label]: { ...metrics } } };
    Object.assign(scope === 'envelope' ? raw : raw.probes[label], metadata);
    const adapted = adaptLatestToV2(raw, options);
    const sensors = sensorChannel(adapted, Date.parse(timestamp));
    const pair = { terrarium: terrariumId, label };
    const result = overviewSensorSelection({ overviewSensor: { mode: 'mean', selectedProbe: null, meanProbes: [pair] } }, sensors, terrariumId);
    expect(adapted.probe_series).toStrictEqual([descriptor]);
    expect(sensors.probes[0].recorded_label).toBe(label);
    expect(result.mean.excluded).toStrictEqual(reasons.map((reason, index) => ({
      ...pair, metric: index === 0 ? 'temperature' : 'humidity', reason
    })));
    expect(result.mean.temperature_c).toBeNull();
    expect(result.mean.humidity_pct).toBe(reasons.length === 1 ? 60 : null);
  });
});
