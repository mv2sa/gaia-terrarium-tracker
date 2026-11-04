'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { adaptHistoryToV2, resolveDescriptor } = require('../lib/sensor-series-adapters');
const { createSensorsService } = require('../lib/services/sensors');

const timestamp = '2026-10-28T11:45:00.000Z';
const descriptor = { series_id: 'logical-probe', name: 'Display Name', recorded_label: 'Recorded Label', metadata_status: 'resolved',
  role: 'reference', units: { temp_c: 'C', humidity_pct: '%' } };

function makeLineage() {
  return {
    temp_c: { producer_id: 'node-a', calibration_revision_id: 'cal-a', available: true, conflict: false },
    humidity_pct: { producer_id: 'node-a', calibration_revision_id: 'cal-a', available: true, conflict: false }
  };
}

describe('overview summary historical evidence adapter', () => {
  test('retains optional role and unit metadata on an already resolved canonical descriptor', () => {
    expect(resolveDescriptor({ series_id: 'logical-probe', name: 'Display Name', recorded_label: 'Recorded Label',
      metadata_status: 'resolved' })).not.toHaveProperty('role');
    expect(resolveDescriptor({ series_id: 'logical-probe', name: 'Display Name', recorded_label: 'Recorded Label',
      metadata_status: 'resolved', role: 'reference', units: { temp_c: 'C' } })).toMatchObject({
      role: 'reference', units: { temp_c: 'C' }
    });
  });

  test('preserves canonical readings evidence only for explicit summary adaptation', () => {
    const reading = { temp_c: 24, humidity_pct: 58, fault: true, fault_code: 'probe-fault',
      units: { temp_c: 'C', humidity_pct: '%' }, role: 'reference', metadata_status: 'ambiguous',
      heater_active: true, calibration_available: false, calibration_revision_id: 'revision-a',
      calibration_conflict: true, producer_id: 'sensor-node-a', identity_ambiguous: true };
    Object.defineProperty(reading, '_lineage', { value: makeLineage(), enumerable: false });
    const raw = { probe_series: [descriptor], rows: [{ observed_at_utc: timestamp, heater_active: false,
      fault: true, fault_code: 'row-fault', units: { temp_c: 'C' }, role: 'reference', metadata_status: 'ambiguous',
      readings: { 'logical-probe': reading } }] };
    const ordinary = adaptHistoryToV2(raw, { terrariumId: 'arbitrary', allowLegacy: true });
    expect(ordinary.probe_series[0]).toMatchObject({ role: 'reference', units: { temp_c: 'C', humidity_pct: '%' } });
    const ordinaryRow = ordinary.rows[0];
    const ordinaryReading = ordinaryRow.readings['logical-probe'];
    expect(ordinaryRow).not.toHaveProperty('fault');
    expect(ordinaryRow).not.toHaveProperty('fault_code');
    expect(ordinaryRow).not.toHaveProperty('units');
    expect(ordinaryReading).toMatchObject({ temp_c: 24, humidity_pct: 58 });
    for (const key of ['fault', 'fault_code', 'units', 'role', 'metadata_status', 'heater_active',
      'calibration_available', 'calibration_revision_id', 'calibration_conflict', 'producer_id', 'identity_ambiguous']) {
      expect(ordinaryReading).not.toHaveProperty(key);
    }
    expect(ordinaryReading._lineage).toEqual(makeLineage()); // canonical lineage remains existing behavior

    const summary = adaptHistoryToV2(raw, { terrariumId: 'arbitrary', allowLegacy: true, preserveEvidence: true });
    const summaryRow = summary.rows[0], summaryReading = summaryRow.readings['logical-probe'];
    expect(summaryRow).toMatchObject({ fault: true, fault_code: 'row-fault', role: 'reference',
      metadata_status: 'ambiguous', units: { temp_c: 'C' } });
    expect(summaryReading).toMatchObject({ fault: true, fault_code: 'probe-fault',
      units: { temp_c: 'C', humidity_pct: '%' }, role: 'reference', metadata_status: 'ambiguous',
      heater_active: true, calibration_available: false, calibration_revision_id: 'revision-a',
      calibration_conflict: true, producer_id: 'sensor-node-a', identity_ambiguous: true });
    expect(summaryReading._lineage).toEqual(makeLineage());
    expect(Object.keys(summaryReading)).not.toContain('_lineage');
  });

  test('preserves legacy probe evidence by its recorded label without promoting display-name aliases', () => {
    const recorded = { temp_c: 0, humidity_pct: 0, fault_code: 'historic-fault',
      units: { temp_c: 'C', humidity_pct: '%' }, role: 'reference', metadata_status: 'unmapped',
      heater_active: true, calibration_available: false, calibration_revision_id: '',
      calibration_conflict: true, producer_id: 'legacy-node', identity_ambiguous: true };
    Object.defineProperty(recorded, '_lineage', { value: makeLineage(), enumerable: false });
    const raw = { probe_series: [descriptor], rows: [{ timestamp, probes: { 'Recorded Label': recorded } }] };
    const normal = adaptHistoryToV2(raw, { terrariumId: 'arbitrary', allowLegacy: true });
    const seriesId = normal.probe_series.find(item => item.recorded_label === 'Recorded Label').series_id;
    expect(normal.rows[0].readings[seriesId]).toEqual({ temp_c: 0, humidity_pct: 0 });
    const summary = adaptHistoryToV2(raw, { terrariumId: 'arbitrary', allowLegacy: true, preserveEvidence: true });
    const summaryDescriptor = summary.probe_series.find(item => item.recorded_label === 'Recorded Label');
    const reading = summary.rows[0].readings[summaryDescriptor.series_id];
    expect(reading).toMatchObject({ temp_c: 0, humidity_pct: 0, fault_code: 'historic-fault',
      units: { temp_c: 'C', humidity_pct: '%' }, role: 'reference', metadata_status: 'unmapped',
      heater_active: true, calibration_available: false, calibration_revision_id: '',
      calibration_conflict: true, producer_id: 'legacy-node', identity_ambiguous: true });
    expect(reading._lineage).toEqual(makeLineage());
    expect(summary.probe_series.some(item => item.recorded_label === 'Display Name')).toBe(false);

    const displayOnly = adaptHistoryToV2({ probe_series: [descriptor], rows: [{ timestamp,
      probes: { 'Display Name': { temp_c: 32, humidity_pct: 70 } } }] },
    { terrariumId: 'arbitrary', allowLegacy: true, preserveEvidence: true });
    expect(displayOnly.probe_series.find(item => item.recorded_label === 'Recorded Label')).toBeDefined();
    expect(displayOnly.rows[0].readings['logical-probe']).toBeUndefined();

    const resolved = adaptHistoryToV2([{ timestamp, probes: { 'Recorded Label': { temp_c: 23, humidity_pct: 53 } } }], {
      terrariumId: 'arbitrary', logicalSeriesResolver: { resolveDescriptor: ({ recordedLabel }) => ({
        series_id: 'resolved-series', name: 'Display Name', recorded_label: recordedLabel,
        metadata_status: 'resolved', role: 'reference', units: { temp_c: 'C', humidity_pct: '%' }
      }) }, preserveEvidence: true
    });
    expect(resolved.probe_series).toMatchObject([{ series_id: 'resolved-series', recorded_label: 'Recorded Label',
      role: 'reference', units: { temp_c: 'C', humidity_pct: '%' } }]);
  });

  test('uses only an explicitly registered reference and emits separate progress for both server reads', async () => {
    const reader = jest.fn(async () => ({ rows: [], nextCursor: null }));
    const service = createSensorsService({ fs: {}, path: require('path'), notesDir: '/notes',
      terrariumIdPattern: /^[A-Za-z0-9][A-Za-z0-9_-]*$/, selectedSource: 'server',
      canonicalPageReader: reader, piClient: { getJson: jest.fn(async () => []) },
      getLocalDateStr: date => new Date(date).toISOString().slice(0, 10),
      trendWindowResolver: { civilDate: ms => new Date(ms).toISOString().slice(0, 10) },
      historyResultLimits: { mode: 'bounded-report', maxProjectedBytes: 1024 * 1024 } });
    const window = { mode: 'rolling_24h', range: '1d', range_days: 1, is_rolling: false,
      start_at: '2026-10-27T12:00:00.000Z', end_at: '2026-10-28T12:00:00.000Z',
      start_ms: Date.parse('2026-10-27T12:00:00.000Z'), end_ms: Date.parse('2026-10-28T12:00:00.000Z'),
      duration_ms: 86400000, civil_start_date: '2026-10-27', civil_end_date: '2026-10-28',
      intersecting_dates: ['2026-10-27', '2026-10-28'] };
    const progress = jest.fn();
    const primary = { id: 'arbitrary', has_sensors: true };
    const both = await service.loadSensorHistoryWindow({ window, tPaths: { terrarium: primary },
      includeReference: true, referenceContext: { referenceZone: { id: 'registered-reference' }, registered: true },
      onProgress: progress, yieldEventLoop: async () => {} });
    expect(both.source).toBe('server_sensor_authority');
    expect(reader.mock.calls.map(([args]) => args.terrariumId)).toEqual(['arbitrary', 'registered-reference']);
    expect(progress.mock.calls.map(([payload]) => payload.target)).toEqual(['enclosure', 'reference']);
    reader.mockClear(); progress.mockClear();
    const optedOut = await service.loadSensorHistoryWindow({ window, tPaths: { terrarium: primary },
      includeReference: true, referenceContext: { referenceZone: null, registered: false },
      onProgress: progress, yieldEventLoop: async () => {} });
    expect(optedOut.source).toBe('server_sensor_authority');
    expect(reader.mock.calls.map(([args]) => args.terrariumId)).toEqual(['arbitrary']);
    expect(progress.mock.calls.map(([payload]) => payload.target)).toEqual(['enclosure']);
  });

  test('keeps reference context explicit when a sensor-disabled enclosure has no cache', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'overview-summary-no-sensors-'));
    try {
      const getJson = jest.fn(async () => []);
      const service = createSensorsService({ fs, path, notesDir: root,
        terrariumIdPattern: /^[A-Za-z0-9][A-Za-z0-9_-]*$/, selectedSource: 'pi',
        piClient: { getJson }, getLocalDateStr: date => new Date(date).toISOString().slice(0, 10),
        trendWindowResolver: { civilDate: ms => new Date(ms).toISOString().slice(0, 10) } });
      const window = { mode: 'rolling_24h', start_at: '2026-10-27T12:00:00.000Z', end_at: '2026-10-28T12:00:00.000Z',
        start_ms: Date.parse('2026-10-27T12:00:00.000Z'), end_ms: Date.parse('2026-10-28T12:00:00.000Z'),
        duration_ms: 86400000, is_rolling: false, civil_start_date: '2026-10-27', civil_end_date: '2026-10-28',
        intersecting_dates: ['2026-10-27', '2026-10-28'] };
      const tPaths = { terrarium: { id: 'sensor-disabled', has_sensors: false } };
      const registeredReference = await service.loadSensorHistoryWindow({ window, tPaths,
        includeReference: true, referenceZoneId: 'registered-reference' });
      expect(registeredReference.metadata.reason).toBe('no_sensors');
      expect(registeredReference.metadata.ambient_acquisition.source_id).toBe('registered-reference');
      const optedOut = await service.loadSensorHistoryWindow({ window, tPaths, includeReference: false });
      expect(optedOut.metadata.ambient_acquisition).toMatchObject({ source_id: null, status: 'not_acquired' });
      const emptyReference = await service.loadSensorHistoryWindow({ window, tPaths,
        includeReference: true, referenceZoneId: '' });
      expect(emptyReference.metadata.ambient_acquisition).toMatchObject({ source_id: null, status: 'not_acquired' });
      expect(getJson).not.toHaveBeenCalled();
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  test('forwards AbortSignal to canonical history pages and stops before a trailing-group continuation', async () => {
    const timestamp = '2026-10-28T10:00:00.000Z';
    const abortBeforeRead = new AbortController(); abortBeforeRead.abort();
    const notStarted = jest.fn(async () => ({ rows: [], nextCursor: null }));
    const rejected = createSensorsService({ selectedSource: 'server', canonicalPageReader: notStarted,
      piClient: { getJson: jest.fn(async () => []) } });
    await expect(rejected.fetchCanonicalHistory('arbitrary', timestamp, '2026-10-28T12:00:00.000Z',
      { signal: abortBeforeRead.signal })).rejects.toMatchObject({ code: 'SENSOR_HISTORY_CANCELLED' });
    expect(notStarted).not.toHaveBeenCalled();

    const controller = new AbortController();
    const pageReader = jest.fn(async options => {
      expect(options.signal).toBe(controller.signal);
      controller.abort();
      return { rows: [{ rowid: 1, event_type: 'reading', observed_at_utc: timestamp,
        label: 'recorded-probe', calibrated_value: 24, calibrated_unit: 'C' }],
      nextCursor: { observedAtUtc: timestamp, rowid: 1 } };
    });
    const paged = createSensorsService({ selectedSource: 'server', canonicalPageReader: pageReader,
      piClient: { getJson: jest.fn(async () => []) } });
    await expect(paged.fetchCanonicalHistory('arbitrary', timestamp, '2026-10-28T12:00:00.000Z',
      { signal: controller.signal })).rejects.toMatchObject({ code: 'SENSOR_HISTORY_CANCELLED' });
    expect(pageReader).toHaveBeenCalledTimes(1);
  });
});
