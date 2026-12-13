'use strict';

const { buildOverviewSensorSummary, safeReason, safeSource, DAY_MS } = require('../lib/overview-sensor-summary');
const { overviewSensorSelection, overviewSensorSummaryKey } = require('../lib/overview-sensor-selection');
const { createOverviewService } = require('../lib/services/overview');

const start = Date.parse('2026-10-01T00:00:00.000Z');
const window = { start_ms: start, end_ms: start + DAY_MS, start_at: new Date(start).toISOString(),
  end_at: new Date(start + DAY_MS).toISOString() };

function makeHistory(probes, barriers = []) {
  const descriptors = probes.map((probe, index) => ({ series_id: `series-${index}`, recorded_label: probe.label,
    name: probe.label, metadata_status: 'resolved' }));
  const rows = new Map();
  probes.forEach((probe, index) => {
    for (let ms = start + probe.startHour * 3600000; ms <= start + (probe.startHour + probe.durationHours) * 3600000; ms += (probe.stepMinutes || 15) * 60000) {
      const timestamp = new Date(ms).toISOString();
      const row = rows.get(timestamp) || { timestamp, heater_active: false, readings: {} };
      row.readings[`series-${index}`] = { temp_c: probe.temperature,
        humidity_pct: ms <= start + (probe.startHour + (probe.humidityDurationHours ?? probe.durationHours)) * 3600000 ? probe.humidity : null,
        ...(probe.units ? { units: probe.units } : {}), ...(probe.fault ? { fault: true } : {}),
        ...(probe.lineage ? { _lineage: { temp_c: probe.lineage } } : {}) };
      rows.set(timestamp, row);
    }
  });
  for (const ms of barriers) {
    const timestamp = new Date(ms).toISOString();
    const row = rows.get(timestamp) || { timestamp, heater_active: false, readings: {} };
    row.instrumentation_gap = { reason: 'transport_gap' };
    rows.set(timestamp, row);
  }
  return { contract_version: 'sensor-telemetry-v2', probe_series: descriptors,
    rows: [...rows.values()].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp)) };
}

function selection(labels) { return { mode: 'mean', selectedProbe: null,
  meanProbes: labels.map(label => ({ terrarium: 'terrarium-a', label })) }; }

async function summarize(probes, labels = probes.map(probe => probe.label), historyOverrides = {}) {
  const history = makeHistory(probes, historyOverrides.barriers || []);
  return buildOverviewSensorSummary({ terrariumId: 'terrarium-a', selection: selection(labels), selectionKey: 'a'.repeat(64),
    window, historyResult: { source: 'server_sensor_authority', metadata: { source_policy: 'server_sensor_authority' },
      window: { start_at: window.start_at, end_at: window.end_at }, terrariumHistory: history },
    yieldEventLoop: async () => {}, batchSize: 64 });
}

function summarizeHistory(historyResult, labels = ['probe'], options = {}) {
  return buildOverviewSensorSummary({ terrariumId: 'terrarium-a', selection: selection(labels), selectionKey: 'c'.repeat(64),
    window, historyResult, ...options });
}

describe('overview 24-hour saved-cohort summary', () => {
  test('excludes basking labels from both metrics and exposes the all-basking reason', async () => {
    const history = makeHistory([{ label: 'probe', startHour: 0, durationHours: 2, temperature: 25, humidity: 60 }]);
    const result = await summarizeHistory({ source: 'server_sensor_authority', terrariumHistory: history }, ['probe'],
      { baskingProbes: [{ terrarium: 'terrarium-a', label: 'probe' }] });
    expect(result).toMatchObject({ status: 'unavailable', reason: 'selected_probe_is_basking' });
    for (const metric of [result.metrics.temperature, result.metrics.humidity]) {
      expect(metric.excluded[0].reason).toBe('basking_probe_excluded');
    }
    const unavailable = await summarizeHistory(null, ['probe'], { baskingProbes: [{ terrarium: 'terrarium-a', label: 'probe' }] });
    expect(unavailable.reason).toBe('source_unavailable');
  });

  test('latest overview excludes configured basking probes without substitution', () => {
    const pairs = selection(['hot', 'cool']).meanProbes;
    const probes = ['hot', 'cool'].map((label, index) => ({ recorded_label: label, freshness: 'fresh',
      temperature_c: 30 - index * 10, humidity_pct: 50 + index * 10 }));
    const sensors = { status: 'available', probes };
    const basking = [pairs[0]];
    const named = selectedProbe => ({ overviewSensor: { mode: 'named', selectedProbe } });
    expect(overviewSensorSelection(named(pairs[0]), sensors, 'terrarium-a', basking))
      .toMatchObject({ status: 'unavailable', probe: null, reason: 'selected_probe_is_basking', error: { code: 'OVERVIEW_PROBE_BASKING' } });
    expect(overviewSensorSelection(named(null), sensors, 'terrarium-a', basking).probe).toEqual(probes[1]);
    expect(overviewSensorSelection(named(null), { ...sensors, probes: [probes[0]] }, 'terrarium-a', basking))
      .toMatchObject({ status: 'unavailable', probe: null, reason: 'selected_probe_is_basking' });
    const mean = overviewSensorSelection({ overviewSensor: selection(['hot', 'cool']) }, sensors, 'terrarium-a', basking);
    expect(mean.mean).toMatchObject({ temperature_c: 20, humidity_pct: 60,
      excluded: [{ ...pairs[0], metric: 'temperature', reason: 'basking_probe_excluded' },
        { ...pairs[0], metric: 'humidity', reason: 'basking_probe_excluded' }] });
    expect(overviewSensorSelection({ overviewSensor: selection(['hot']) }, sensors, 'terrarium-a', basking).status).toBe('unavailable');
  });

  test('service reads fresh basking configuration for cards and cache identity', async () => {
    let basking = [];
    const selected = selection(['probe']);
    const history = makeHistory([{ label: 'probe', startHour: 0, durationHours: 2, temperature: 25, humidity: 60 }]);
    const readSensorHistory = jest.fn(async () => ({ source: 'server_sensor_authority', terrariumHistory: history }));
    const deps = { listTerrariums: () => [{ id: 'terrarium-a', name: 'A', has_sensors: true, has_camera: false, has_live_camera: false }],
      readSensors: () => ({ contract_version: 'sensor-telemetry-v2', timestamp: window.end_at,
        probe_series: [{ series_id: 'series-0', recorded_label: 'probe' }], readings: { 'series-0': { temp_c: 25, humidity_pct: 60 } } }),
      readTargets: () => null, readCameras: () => ({}), resolveMedia: () => ({}),
      readConfig: () => ({ overviewSensor: selected }), readBaskingProbes: () => basking, readSensorHistory,
      historySource: 'server_sensor_authority', now: () => window.end_ms, timezone: 'UTC' };
    expect(() => createOverviewService({ ...deps, readBaskingProbes: null })).toThrow(TypeError);
    const service = createOverviewService(deps), scope = { key: 'real', generation: 1, demo: false, id: 'terrarium-a' };
    const query = { terrarium: 'terrarium-a', selection: overviewSensorSummaryKey(selected) };
    expect((await service.sensorSummary(scope, query)).body.metrics.temperature.value).toBe(25);
    expect((await service.sensorSummary(scope, query)).status).toBe(200);
    expect(readSensorHistory).toHaveBeenCalledTimes(1);
    basking = [{ terrarium: 'terrarium-a', label: 'probe' }];
    const fleet = await service.list(scope);
    expect(fleet.body.items[0].sensors.overview).toMatchObject({ status: 'unavailable',
      mean: { excluded: [{ reason: 'basking_probe_excluded' }, { reason: 'basking_probe_excluded' }] } });
    expect((await service.sensorSummary(scope, query)).body.reason).toBe('selected_probe_is_basking');
    expect(readSensorHistory).toHaveBeenCalledTimes(2);
    const failed = createOverviewService({ ...deps, readBaskingProbes: () => { throw new Error('unavailable'); } });
    expect((await failed.list(scope)).status).toBe(200);
    expect((await failed.sensorSummary(scope, query)).status).toBe(503);
  });

  test('basking configuration errors fail closed for cards and summaries', async () => {
    const selected = selection(['probe']);
    let failure = true;
    const readSensorHistory = jest.fn(async () => ({ source: 'server_sensor_authority',
      terrariumHistory: makeHistory([{ label: 'probe', startHour: 0, durationHours: 2, temperature: 25, humidity: 60 }]) }));
    const service = createOverviewService({
      listTerrariums: () => [{ id: 'terrarium-a', name: 'A', has_sensors: true, has_camera: false, has_live_camera: false }],
      readSensors: () => ({ readings: {} }), readTargets: () => null, readCameras: () => ({}), resolveMedia: () => ({}),
      readConfig: () => ({ overviewSensor: selected }),
      readBaskingProbes: () => { if (failure) throw new SyntaxError('corrupt baseline'); return []; },
      readSensorHistory, historySource: 'server_sensor_authority', now: () => window.end_ms, timezone: 'UTC'
    });
    const scope = { key: 'real', generation: 1, demo: false, id: 'terrarium-a' };
    const query = { terrarium: 'terrarium-a', selection: overviewSensorSummaryKey(selected) };
    const card = await service.list(scope);
    expect(card.body.items[0].sensors.overview).toMatchObject({ status: 'unavailable', probe: null,
      reason: 'basking_config_unavailable', error: { code: 'OVERVIEW_CONFIG_UNAVAILABLE' } });
    expect(await service.sensorSummary(scope, query)).toMatchObject({ status: 503, body: { error: { code: 'OVERVIEW_CONFIG_UNAVAILABLE' } } });
    expect(readSensorHistory).not.toHaveBeenCalled();
    failure = false;
    expect((await service.sensorSummary(scope, query)).status).toBe(200);
    failure = true;
    expect((await service.sensorSummary(scope, query)).status).toBe(503);
  });
  test('equally averages probe time means, not samples or pooled supported time', async () => {
    const dto = await summarize([
      { label: 'long', startHour: 0, durationHours: 4, temperature: 20, humidity: 40 },
      { label: 'short', startHour: 12, durationHours: 1, temperature: 40, humidity: 60 }
    ]);
    expect(dto).toMatchObject({ contract_version: 'overview-sensor-summary-v1', terrarium_id: 'terrarium-a',
      selection_key: 'a'.repeat(64), method: 'equal_probe_supported_time_means', source: 'server_sensor_authority',
      window: { start_at: window.start_at, end_at: window.end_at, duration_ms: DAY_MS }, status: 'partial' });
    expect(dto.metrics.temperature).toMatchObject({ value: 30, unit: 'C', status: 'partial', count: 2, expected: 2,
      supported_ms: 5 * 3600000, expected_ms: 2 * DAY_MS });
    expect(dto.metrics.temperature.coverage_pct).toBeCloseTo(100 * 5 / 48, 12);
    expect(dto.metrics.temperature).toMatchObject({ min: 20, max: 40, min_probe: { label: 'long' }, max_probe: { label: 'short' } });
    expect(dto.metrics.temperature.contributors.map(item => item.value)).toEqual([20, 40]);
    expect(dto.metrics.temperature.contributors.map(item => item.supported_ms)).toEqual([4, 1].map(hours => hours * 3600000));
    expect(Object.keys(dto).sort()).toEqual(['contract_version', 'terrarium_id', 'selection_key', 'status', 'reason', 'method', 'source', 'window', 'metrics'].sort());
    expect(Object.keys(dto.metrics.temperature).sort()).toEqual(['value', 'unit', 'status', 'count', 'expected', 'coverage_pct',
      'supported_ms', 'expected_ms', 'min', 'max', 'min_probe', 'max_probe', 'contributors', 'excluded'].sort());
  });

  test('keeps humidity independent, reports gaps, and does not manufacture support at window edges', async () => {
    const dto = await summarize([
      { label: 'long', startHour: 0, durationHours: 4, humidityDurationHours: 2, temperature: 20, humidity: 40 },
      { label: 'short', startHour: 12, durationHours: 1, temperature: 40, humidity: 60 }
    ], undefined, { barriers: [start + 3600000] });
    expect(dto.metrics.temperature.value).toBe(30);
    expect(dto.metrics.humidity.value).toBe(50);
    expect(dto.metrics.humidity.supported_ms).toBe(2.75 * 3600000);
    expect(dto.metrics.temperature.supported_ms).toBeLessThan(5 * 3600000);
    const empty = await summarize([
      { label: 'only-two', startHour: 2, durationHours: 0.25, temperature: 22, humidity: 70 }
    ]);
    expect(empty.metrics.temperature).toMatchObject({ value: null, status: 'unavailable', supported_ms: 0, count: 0 });
    expect(empty.status).toBe('unavailable');
  });

  test('marks a fully supported nondegraded cohort available and retains zero readings', async () => {
    const dto = await summarize([
      { label: 'zero', startHour: 0, durationHours: 24, temperature: 0, humidity: 0 },
      { label: 'warm', startHour: 0, durationHours: 24, temperature: 30, humidity: 50 }
    ]);
    expect(dto.status).toBe('available');
    expect(dto.reason).toBeNull();
    expect(dto.metrics.temperature).toMatchObject({ value: 15, status: 'available', count: 2, expected: 2,
      supported_ms: 2 * DAY_MS, coverage_pct: 100, min: 0, max: 30 });
    expect(dto.metrics.humidity).toMatchObject({ value: 25, status: 'available', min: 0, max: 50 });
  });

  test('uses supported-mean extrema in saved order and applies physical, fault, unit, and calibration barriers', async () => {
    const dto = await summarize([
      { label: 'first', startHour: 0, durationHours: 2, temperature: 20, humidity: 50 },
      { label: 'same', startHour: 4, durationHours: 2, temperature: 20, humidity: 55 },
      { label: 'fault', startHour: 8, durationHours: 2, temperature: 22, humidity: 60, fault: true },
      { label: 'units', startHour: 12, durationHours: 2, temperature: 90, humidity: 70, units: { temp_c: 'F' } },
      { label: 'lineage', startHour: 16, durationHours: 2, temperature: 24, humidity: 75, lineage: { available: false } }
    ]);
    expect(dto.metrics.temperature.min_probe.label).toBe('first');
    expect(dto.metrics.temperature.max_probe.label).toBe('first');
    const contributors = dto.metrics.temperature.contributors;
    expect(contributors.map(item => item.reason)).toEqual(['partial_coverage', 'partial_coverage', 'reported_fault', 'incompatible_unit', 'calibration_unavailable']);
    expect(contributors[3].supported_ms).toBe(0); // 90 C is outside the Overview display bounds.
    expect(dto.metrics.temperature.excluded).toHaveLength(3);
  });

  test('returns an expected contributor for every one of 64 saved pairs', async () => {
    const probes = Array.from({ length: 64 }, (_, index) => ({ label: `probe-${index}`, startHour: index % 8,
      durationHours: 1, temperature: 20 + index / 10, humidity: 40 + index / 10 }));
    const dto = await summarize(probes);
    expect(dto.metrics.temperature.expected).toBe(64);
    expect(dto.metrics.temperature.contributors).toHaveLength(64);
    expect(dto.metrics.humidity.contributors.map(item => item.label)).toEqual(probes.map(item => item.label));
  });

  test('fails closed on ambiguous logical identity and never falls back from recorded label to display name', async () => {
    const history = makeHistory([
      { label: 'saved-a', startHour: 0, durationHours: 2, temperature: 20, humidity: 40 },
      { label: 'saved-b', startHour: 4, durationHours: 2, temperature: 30, humidity: 60 }
    ]);
    history.probe_series[1].series_id = history.probe_series[0].series_id;
    history.probe_series[1].name = 'display-only';
    const dto = await buildOverviewSensorSummary({ terrariumId: 'terrarium-a',
      selection: selection(['saved-a', 'saved-b', 'display-only']), selectionKey: 'b'.repeat(64), window,
      historyResult: { source: 'server_sensor_authority', metadata: { source_policy: 'server_sensor_authority' },
        terrariumHistory: history }, yieldEventLoop: async () => {} });
    expect(dto.metrics.temperature.contributors.map(item => item.reason)).toEqual(['ambiguous_probe', 'ambiguous_probe', 'missing_probe']);
    expect(dto.metrics.temperature.value).toBeNull();
  });

  test('bounds untrusted source and reason strings and reports missing history without leaking details', async () => {
    expect(safeSource('/private/history.json')).toBe('unavailable');
    expect(safeReason('credential=secret', 'source_unavailable')).toBe('source_unavailable');
    const dto = await summarizeHistory(null, ['secret-label']);
    expect(dto).toMatchObject({ status: 'unavailable', reason: 'source_unavailable', source: 'unavailable',
      window: { start_at: window.start_at, end_at: window.end_at } });
    expect(dto.metrics.temperature.contributors).toEqual([{ terrarium: 'terrarium-a', label: 'secret-label',
      value: null, supported_ms: 0, coverage_pct: 0, reason: 'source_unavailable' }]);
    expect(JSON.stringify(dto)).not.toContain('private');
  });

  test('uses the helper defaults, honors degraded cache metadata, and retains bounded window fallbacks', async () => {
    const history = makeHistory([{ label: 'probe', startHour: 0, durationHours: 24, stepMinutes: 5,
      temperature: 0, humidity: 50 }]);
    const yieldEventLoop = jest.fn(async () => {});
    const normal = await summarizeHistory({ source: 'server_sensor_authority', metadata: { source_policy: 'server_sensor_authority' },
      terrariumHistory: history }, ['probe'], { yieldEventLoop });
    expect(yieldEventLoop.mock.calls.length).toBeGreaterThan(2); // one cooperative yield per processing batch
    const fallbackYields = jest.fn(async () => {});
    await summarizeHistory({ source: 'server_sensor_authority', metadata: { source_policy: 'server_sensor_authority' },
      terrariumHistory: history }, ['probe'], { batchSize: 0, yieldEventLoop: fallbackYields });
    expect(fallbackYields).toHaveBeenCalled();
    const defaults = await summarizeHistory({ source: 'server_sensor_authority', metadata: { source_policy: 'server_sensor_authority' },
      terrariumHistory: history }, ['probe']);
    expect(defaults.metrics.temperature).toMatchObject({ status: 'available', value: 0, supported_ms: DAY_MS });
    const degraded = await summarizeHistory({ source: 'server_sensor_authority', metadata: {
      source_policy: 'server_sensor_authority', cache_partial: true }, terrariumHistory: history,
      window: { start_at: 'bad', end_at: 'bad' } }, ['probe']);
    expect(degraded).toMatchObject({ status: 'partial', reason: 'source_degraded',
      window: { start_at: window.start_at, end_at: window.end_at } });
    const unavailable = await summarizeHistory({ source: 'server_sensor_authority', metadata: {
      source_policy: 'server_sensor_authority', available: false }, terrariumHistory: history });
    expect(unavailable).toMatchObject({ status: 'unavailable', reason: 'source_unavailable' });
  });

  test('preserves mixed historical identities and excludes whole-row heater, metric faults, units, and calibration evidence', async () => {
    const make = () => makeHistory([{ label: 'probe', startHour: 0, durationHours: 4, temperature: 25, humidity: 60 }]);
    const cases = [
      ['whole-row heater', row => { row.heater_active = true; }, 'heater_active'],
      ['row fault string', row => { row.fault = 'reported'; }, 'reported_fault'],
      ['row fault code number', row => { row.fault_code = 7; }, 'reported_fault'],
      ['reading fault string', row => { row.readings['series-0'].fault = 'reported'; }, 'reported_fault'],
      ['reading fault code', row => { row.readings['series-0'].fault_code = 'fault'; }, 'reported_fault'],
      ['reading fault report', row => { row.readings['series-0'].fault_reported = true; }, 'reported_fault'],
      ['valid canonical unit', row => { row.readings['series-0'].units = { temp_c: 'C' }; }, 'partial_coverage'],
      ['row-level canonical unit', row => { row.units = { temp_c: 'C' }; row.readings['series-0'].units = undefined; }, 'partial_coverage'],
      ['existing gap barrier retained', row => { row.instrumentation_gap = { reason: 'provided' }; row.readings['series-0'].temp_c = NaN; }, 'missing_reading'],
      ['probe heater evidence', row => { row.readings['series-0'].heater_active = true; }, 'heater_active'],
      ['row reference identity', row => { row.role = 'reference'; }, 'reference'],
      ['row ambiguous metadata', row => { row.metadata_status = 'ambiguous'; }, 'metadata_unavailable'],
      ['reference identity', row => { row.readings['series-0'].role = 'reference'; }, 'reference'],
      ['ambiguous metadata', row => { row.readings['series-0'].metadata_status = 'ambiguous'; }, 'metadata_unavailable'],
      ['empty calibration revision', row => { row.readings['series-0'].calibration_revision_id = ''; }, 'calibration_unavailable'],
      ['valid calibration revision', row => { row.readings['series-0'].calibration_revision_id = 'revision-a'; }, 'partial_coverage'],
      ['calibration availability flag', row => { row.readings['series-0'].calibration_available = false; }, 'calibration_unavailable'],
      ['lineage conflict', row => { row.readings['series-0']._lineage = { temp_c: { conflict: true } }; }, 'calibration_unavailable'],
      ['temperature lineage alias', row => { row.readings['series-0']._lineage = { temperature: { available: false } }; }, 'calibration_unavailable'],
      ['calibration conflict', row => { row.readings['series-0'].calibration_conflict = true; }, 'calibration_unavailable'],
      ['ambiguous identity flag', row => { row.readings['series-0'].identity_ambiguous = true; }, 'calibration_unavailable'],
      ['non-finite sample', row => { row.readings['series-0'].temp_c = Infinity; }, 'missing_reading'],
      ['string sample', row => { row.readings['series-0'].temp_c = '25'; }, 'missing_reading'],
      ['out-of-range sample', row => { row.readings['series-0'].temp_c = -40.1; }, 'out_of_range']
    ];
    for (const [, mutate, reason] of cases) {
      const history = make();
      const row = history.rows.find(item => item.readings['series-0']);
      mutate(row);
      history.rows.unshift(null);
      row.timestamp = undefined; row.ts = undefined; row.observed_at_utc = new Date(start).toISOString();
      const dto = await summarizeHistory({ source: 'server_sensor_authority', metadata: { source_policy: 'server_sensor_authority' },
        terrariumHistory: history });
      expect(dto.metrics.temperature.contributors[0].reason).toBe(reason);
      expect(dto.metrics.temperature.contributors[0].terrarium).toBe('terrarium-a');
    }
    const legacy = make();
    legacy.probe_series[0].units = { temp_c: 'C', humidity_pct: '%' };
    const legacyRow = legacy.rows[0];
    legacyRow.probes = { probe: { temp_c: 25, humidity_pct: 60 } };
    delete legacyRow.readings;
    legacyRow.units = { temp_c: 'C', humidity_pct: '%' };
    legacyRow.instrumentation_gap = { reason: 'provided' };
    const legacyDto = await summarizeHistory({ source: 'server_sensor_authority', metadata: { source_policy: 'server_sensor_authority' },
      terrariumHistory: legacy });
    expect(legacyDto.metrics.temperature.contributors[0].terrarium).toBe('terrarium-a');
    const arrayHistory = legacy.rows;
    arrayHistory.probe_series = legacy.probe_series;
    const arrayDto = await summarizeHistory({ source: 'server_sensor_authority', metadata: { source_policy: 'server_sensor_authority' },
      terrariumHistory: arrayHistory });
    expect(arrayDto.metrics.temperature.expected).toBe(1);
    const rowless = await summarizeHistory({ source: 'server_sensor_authority', metadata: { source_policy: 'server_sensor_authority' },
      terrariumHistory: { probe_series: [], rows: null } });
    expect(rowless.metrics.temperature.contributors[0].reason).toBe('missing_probe');
  });

  test('rejects cancelled computation and duplicate recorded-label identity before selecting values', async () => {
    const history = makeHistory([{ label: 'probe', startHour: 0, durationHours: 4, temperature: 25, humidity: 60 }]);
    const controller = new AbortController(); controller.abort();
    await expect(summarizeHistory({ source: 'server_sensor_authority', metadata: { source_policy: 'server_sensor_authority' },
      terrariumHistory: history }, ['probe'], { signal: controller.signal })).rejects.toMatchObject({ code: 'OVERVIEW_CANCELLED' });
    history.probe_series.push({ ...history.probe_series[0], series_id: 'series-duplicate' });
    const dto = await summarizeHistory({ source: 'server_sensor_authority', metadata: { source_policy: 'server_sensor_authority' },
      terrariumHistory: history });
    expect(dto.metrics.temperature.contributors[0].reason).toBe('ambiguous_probe');
  });

  test('inserts a gap barrier when supplied producer identity changes, preserving ISO and numeric timestamps', async () => {
    async function run(numericTimestamp) {
      const history = makeHistory([{ label: 'probe', startHour: 0, durationHours: 2,
        temperature: 24, humidity: 60 }]);
      history.rows.forEach(row => {
        const at = Date.parse(row.timestamp);
        if (numericTimestamp) row.timestamp = at;
        row.readings['series-0'].producer_id = at < start + 3600000 ? 'sensor-a' : 'sensor-b';
      });
      return summarizeHistory({ source: 'server_sensor_authority', metadata: { source_policy: 'server_sensor_authority' },
        terrariumHistory: history });
    }
    const iso = await run(false);
    const numeric = await run(true);
    for (const dto of [iso, numeric]) {
      expect(dto.metrics.temperature.contributors[0]).toMatchObject({ supported_ms: 105 * 60000,
        reason: 'partial_coverage', coverage_pct: 100 * 105 / (24 * 60) });
      expect(dto.metrics.humidity.contributors[0].supported_ms).toBe(105 * 60000);
    }
  });

  test('uses supported temperature and RH lineage aliases when supplied by history adapters', async () => {
    const history = makeHistory([{ label: 'probe', startHour: 0, durationHours: 2,
      temperature: 24, humidity: 60 }]);
    history.rows.forEach(row => {
      const at = Date.parse(row.timestamp);
      row.readings['series-0']._lineage = {
        temperature: { producer_id: at < start + 3600000 ? 'temp-a' : 'temp-b', calibration_revision_id: 'temp-cal' },
        humidity_pct: { producer_id: 'rh-producer', calibration_revision_id: 'rh-cal' }
      };
    });
    const dto = await summarizeHistory({ source: 'server_sensor_authority', metadata: { source_policy: 'server_sensor_authority' },
      terrariumHistory: history });
    expect(dto.metrics.temperature.contributors[0].supported_ms).toBe(105 * 60000);
    expect(dto.metrics.humidity.contributors[0].supported_ms).toBe(2 * 3600000);
  });

  test('excludes reference and incompatible descriptor metadata and rejects duplicate recorded labels', async () => {
    const history = makeHistory([
      { label: 'reference', startHour: 0, durationHours: 2, temperature: 24, humidity: 50 },
      { label: 'unmapped', startHour: 4, durationHours: 2, temperature: 25, humidity: 55 }
    ]);
    history.probe_series[0].role = 'reference';
    history.probe_series[1].metadata_status = 'incompatible';
    const dto = await summarizeHistory({ source: 'server_sensor_authority', metadata: { source_policy: 'server_sensor_authority' },
      terrariumHistory: history }, ['reference', 'unmapped']);
    expect(dto.metrics.temperature.contributors.map(item => item.reason)).toEqual(['reference', 'metadata_unavailable']);
    history.probe_series.push({ ...history.probe_series[0], series_id: 'third' });
    const ambiguous = await summarizeHistory({ source: 'server_sensor_authority', metadata: { source_policy: 'server_sensor_authority' },
      terrariumHistory: history }, ['reference']);
    expect(ambiguous.metrics.temperature.contributors[0].reason).toBe('ambiguous_probe');
    history.probe_series.push(null, { recorded_label: 'unidentified' });
    const malformedDescriptor = await summarizeHistory({ source: 'server_sensor_authority', metadata: { source_policy: 'server_sensor_authority' },
      terrariumHistory: history }, ['missing']);
    expect(malformedDescriptor.metrics.temperature.contributors[0].reason).toBe('missing_probe');
  });

  test('handles row-envelope and descriptor fallback shapes without selecting a display-name identity', async () => {
    const descriptor = { series_id: 'series-a', recorded_label: 'probe', name: 'display' };
    const noRows = await summarizeHistory({ source: 'server_sensor_authority', metadata: { source_policy: 'server_sensor_authority' },
      terrariumHistory: { probe_series: [descriptor], rows: null } });
    expect(noRows.metrics.temperature.contributors[0].reason).toBe('no_supported_data');
    const noProbeMap = await summarizeHistory({ source: 'server_sensor_authority', metadata: { source_policy: 'server_sensor_authority' },
      terrariumHistory: { probe_series: [null, { recorded_label: 'noise' }, descriptor], rows: [
        { observed_at_utc: new Date(start).toISOString(), instrumentation_gap: { reason: 'marker' } }
      ] } });
    expect(noProbeMap.metrics.temperature.contributors[0].reason).toBe('no_supported_data');
    const noDescriptors = await summarizeHistory({ source: 'server_sensor_authority', metadata: { source_policy: 'server_sensor_authority' },
      terrariumHistory: { rows: [] } });
    expect(noDescriptors.metrics.temperature.contributors[0].reason).toBe('missing_probe');
  });

  test('fails closed on malformed internal calls instead of fabricating an empty cohort', async () => {
    await expect(buildOverviewSensorSummary()).rejects.toThrow();
    const empty = await buildOverviewSensorSummary({ terrariumId: 'terrarium-a', selection: { mode: 'mean', meanProbes: [] },
      selectionKey: 'd'.repeat(64), window, historyResult: { source: 'server_sensor_authority',
        metadata: { source_policy: 'server_sensor_authority' }, terrariumHistory: { probe_series: [], rows: [] } },
      yieldEventLoop: async () => {} });
    expect(empty).toMatchObject({ status: 'unavailable', reason: 'no_supported_data',
      metrics: { temperature: { expected: 0, expected_ms: 0, value: null, coverage_pct: null } } });
  });
});
