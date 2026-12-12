'use strict';

const {
  BASKING_PROBES_MAX, BASKING_WARMUP_GRACE_MS, PROBE_SAFETY_DISCLOSURE,
  RETROSPECTIVE_SCHEDULE_DISCLOSURE, validateBaskingProbes, normalizeBaskingProbes,
  baskingLabelSet, resolveBaskingProbeMatches, resolveEffectivePhotoperiod,
  applyBaskingWarmupGrace, resolveAmbientCohort, renderMarkdownBaskingProbes
} = require('../lib/basking-probes');
const { createBaselineValidation } = require('../lib/baseline-validation');
const { publicChangeField } = require('../lib/report-change-fields');
const { ENCLOSURE_CHANGE_ROOTS } = require('../lib/report-changes');
const { buildOverviewSensorSummary, DAY_MS } = require('../lib/overview-sensor-summary');
const { climateDrift } = require('../lib/report-climate-patterns');
const { analyzeBundleForProbe } = require('../lib/sensor-report-event-metrics');
const { roomSnapshot } = require('../lib/report-room-snapshot');
const { overviewSensorSelection } = require('../lib/overview-sensor-selection');
const { evaluateEnclosureTriage } = require('../lib/fleet-review-rules');

const pair = label => ({ terrarium: 'a', label });
const descriptor = label => ({ recorded_label: label, series_id: label });

test('validates and normalizes only explicitly configured pairs', () => {
  expect(BASKING_PROBES_MAX).toBe(16);
  expect(validateBaskingProbes([], 'a')).toEqual([]);
  expect(validateBaskingProbes(Array.from({ length: 16 }, (_, i) => pair(` ${i} `)), 'a')[0]).toEqual(pair('0'));
  expect(normalizeBaskingProbes(undefined, 'a')).toBeUndefined();
  expect(normalizeBaskingProbes([pair(' x ')], 'a')).toEqual([pair('x')]);
  const invalid = [
    [null, 'a'], [Array(17).fill(pair('x')), 'a'], [[], ''], [[], null],
    [[null], 'a'], [[[]], 'a'], [[Object.create(null)], 'a'],
    [[{ terrarium: 'b', label: 'x' }], 'a'], [[{ terrarium: 1, label: 'x' }], 'a'],
    [[{ label: 'x' }], 'a'], [[{ ...pair('x'), extra: true }], 'a'],
    [[pair(1)], 'a'], [[pair(' ')], 'a'], [[pair('x'.repeat(201))], 'a'], [[pair(` ${'x'.repeat(200)}`)], 'a'],
    [[pair('x\n')], 'a'], [[pair('x'), pair(' x ')], 'a']
  ];
  for (const [raw, id] of invalid) {
    try { validateBaskingProbes(raw, id); throw new Error('accepted invalid payload'); }
    catch (error) { expect(error).toMatchObject({ status: 400, code: 'BASELINE_BASKING_PROBES_INVALID' }); }
  }
});

test('matches recorded labels and terrariums without inferring from metadata', () => {
  const probes = [pair('warm'), { terrarium: 'b', label: 'other' }];
  expect([...baskingLabelSet(probes, 'a')]).toEqual(['warm']);
  expect([...baskingLabelSet(probes)]).toEqual(['warm', 'other']);
  expect([...baskingLabelSet(null)]).toEqual([]);
  const resolve = descs => resolveBaskingProbeMatches(descs, probes, 'a')[0];
  expect(resolve([{ recorded_label: 'basking', mux: 'warm', purpose: 'warm', series_id: 'warm', bus: 'warm' }]).reason).toBe('basking_probe_unavailable');
  expect(resolve([{ ...descriptor('warm'), terrarium: 'b' }]).reason).toBe('basking_probe_unavailable');
  expect(resolve([descriptor('warm'), descriptor('warm')]).reason).toBe('ambiguous_probe');
  expect(resolve([{ ...descriptor('warm'), role: 'reference' }]).reason).toBe('reference');
  for (const metadata_status of ['unmapped', 'ambiguous', 'incompatible']) {
    expect(resolve([{ ...descriptor('warm'), metadata_status }]).reason).toBe('metadata_unavailable');
  }
  const match = { ...descriptor('warm'), terrarium: 'a' };
  expect(resolve([match])).toEqual({ ...pair('warm'), status: 'available', reason: null, descriptor: match });
  expect(resolveBaskingProbeMatches([], null)).toEqual([]);
});

test('selects valid primary hardware schedules or legacy, never fabricated defaults', () => {
  const card = (start, end, primary = false) => ({ type: 'light', photoperiod_primary: primary, timers: [{ start_time: start, end_time: end }] });
  const legacy = [{ start_time: '08:00', end_time: '20:00' }];
  const baseline = { schedules: { main_lights: legacy }, hardware: [card('bad', '10:00', true), card('06:00', '10:00'), card('22:00', '02:00', true), card('02:00', '03:00', true)] };
  const hardware = resolveEffectivePhotoperiod(baseline, { hardwareCardsEnabled: true });
  expect(hardware).toMatchObject({ available: true, source: 'hardware_cards', disclosure: RETROSPECTIVE_SCHEDULE_DISCLOSURE });
  expect(hardware.schedule.entries).toEqual([{ startMinutes: 0, endMinutes: 180, durationMinutes: null, timingMode: 'wall_clock_end' }, { startMinutes: 1320, endMinutes: 0, durationMinutes: null, timingMode: 'wall_clock_end' }]);
  expect(resolveEffectivePhotoperiod({ hardware: [card('bad', '10:00'), card('06:00', '10:00')] }, { hardwareCardsEnabled: true }).available).toBe(false);
  expect(resolveEffectivePhotoperiod({ hardware: [card('bad', '10:00', true), card('06:00', '10:00')] }, { hardwareCardsEnabled: true }).available).toBe(false);
  for (const hardware of [[], [{ type: 'fan' }]]) {
    expect(resolveEffectivePhotoperiod({ hardware, schedules: baseline.schedules }, { hardwareCardsEnabled: true }).source).toBe('legacy_main_lights');
    expect(resolveEffectivePhotoperiod({ hardware }, { hardwareCardsEnabled: true }))
      .toMatchObject({ available: false, reason: 'schedule_unavailable', source: null, schedule: null });
  }
  expect(resolveEffectivePhotoperiod({ hardware: [card('bad', '10:00', true), card('22:00', '02:00')], schedules: baseline.schedules }, { hardwareCardsEnabled: true }))
    .toMatchObject({ available: false, reason: 'schedule_unavailable', source: null, schedule: null });
  expect(resolveEffectivePhotoperiod(baseline).source).toBe('legacy_main_lights');
  expect(resolveEffectivePhotoperiod({ hardware: [card('09:00', '09:00')] }, { hardwareCardsEnabled: true })).toMatchObject({ available: false, reason: 'schedule_unavailable', schedule: null });
  expect(resolveEffectivePhotoperiod({ hardware: [card('bad', '09:00')], schedules: baseline.schedules }, { hardwareCardsEnabled: true }))
    .toMatchObject({ available: false, reason: 'schedule_unavailable', source: null, schedule: null });
  expect(resolveEffectivePhotoperiod(null)).toMatchObject({ available: false, schedule: null });
});

test('applies warmup before clipping and discards short intervals', () => {
  expect(BASKING_WARMUP_GRACE_MS).toBe(1800000);
  expect(applyBaskingWarmupGrace([{ start_ms: 0, end_ms: 1800000 }, { start_ms: 0, end_ms: 5000000 }], { windowStartMs: 2000000, windowEndMs: 3000000 })).toEqual([{ start_ms: 2000000, end_ms: 3000000 }]);
  expect(applyBaskingWarmupGrace([{ start_ms: 0, end_ms: 4 }], { graceMs: 1 })).toEqual([{ start_ms: 1, end_ms: 4 }]);
});

test('ambient cohorts exclude basking in named, mean and automatic modes', () => {
  const descriptors = [descriptor('warm'), descriptor('cool'), descriptor('other')];
  const baskingProbes = [pair('warm')];
  const get = overviewSensor => resolveAmbientCohort({ descriptors, baskingProbes, terrariumId: 'a', overviewSensor });
  expect(get({ mode: 'named', selectedProbe: pair('cool') }).probes).toEqual([descriptors[1]]);
  expect(get({ mode: 'named', selectedProbe: pair('warm') })).toMatchObject({ status: 'unavailable', reason: 'selected_probe_is_basking', probes: [] });
  expect(get(null).probes).toEqual([descriptors[1]]);
  expect(get({ mode: 'mean', selectedProbe: null, meanProbes: [pair('warm'), pair('cool')] })).toMatchObject({ status: 'available', probes: [descriptors[1]], excluded: [{ ...pair('warm'), reason: 'basking_probe_excluded' }] });
  expect(get({ mode: 'mean', selectedProbe: null, meanProbes: [pair('warm')] }).reason).toBe('selected_probe_is_basking');
  expect(get({ mode: 'mean', selectedProbe: null, meanProbes: [pair('missing')] }).reason).toBe('missing_probe');
  expect(resolveAmbientCohort({ descriptors: [descriptor('warm')], baskingProbes }).reason).toBe('no_ambient_probes');
  expect(resolveAmbientCohort().reason).toBe('missing_probe');
  expect(get({ mode: 'named', selectedProbe: { terrarium: 'b', label: 'cool' } }).reason).toBe('invalid_overview_sensor');
  expect(resolveAmbientCohort({ descriptors: [descriptor('cool'), descriptor('cool')] }))
    .toMatchObject({ status: 'unavailable', reason: 'ambiguous_probe', probes: [] });
  const duplicated = [{ ...descriptor('cool'), terrarium: 'a' }, { ...descriptor('cool'), terrarium: 'b' }, descriptor('other')];
  expect(resolveAmbientCohort({ descriptors: duplicated })).toMatchObject({
    status: 'unavailable', reason: 'ambiguous_probe', probes: [], excluded: [{ label: 'cool', reason: 'ambiguous_probe' }]
  });
  for (const [descs, reason] of [
    [[], 'missing_probe'], [[descriptor('cool'), descriptor('cool')], 'ambiguous_probe'],
    [[{ ...descriptor('cool'), role: 'reference' }], 'reference'],
    [[{ ...descriptor('cool'), metadata_status: 'unmapped' }], 'metadata_unavailable']
  ]) expect(resolveAmbientCohort({ descriptors: descs, terrariumId: 'a', overviewSensor: { mode: 'named', selectedProbe: pair('cool') } }).reason).toBe(reason);
});

test('preserves saved extensions and renders escaped disclosure', () => {
  const deps = { isPlainObject: v => !!v && typeof v === 'object' && !Array.isArray(v),
    mergeBaselineInventory: () => ({}), normalizeBaselineResidents: v => ({ ...v, residents: v.residents || [], care_profiles: v.care_profiles || [] }), stableValue: JSON.stringify };
  const validation = createBaselineValidation(deps);
  const saved = { baskingProbes: [pair(' warm ')], residents: [], care_profiles: [] };
  expect(validation.normalizeBaselineForWire(saved).baskingProbes).toEqual(saved.baskingProbes);
  expect(validation.prepareLegacyBaselineMutation(saved, {}, null).baskingProbes).toEqual(saved.baskingProbes);
  expect(validation.prepareLegacyBaselineMutation(saved, { baskingProbes: [pair(' cool ')] }, null, { terrariumId: 'a' }).baskingProbes).toEqual([pair('cool')]);
  expect(renderMarkdownBaskingProbes([])).toBe('');
  expect(renderMarkdownBaskingProbes(null)).toBe('');
  expect(renderMarkdownBaskingProbes([pair('*warm*')])).toContain('\\*warm\\*');
  expect(renderMarkdownBaskingProbes([pair('warm')])).toContain(PROBE_SAFETY_DISCLOSURE);
  expect(publicChangeField('baskingProbes[0].label')).toEqual({ kind: 'text' });
  expect(ENCLOSURE_CHANGE_ROOTS.baskingProbes).toBe('hardware');
});

test('overview excludes basking from temperature and humidity', async () => {
  const result = await buildOverviewSensorSummary({ terrariumId: 'a', selection: { meanProbes: [pair('warm')] },
    baskingProbes: [pair('warm')], window: { start_ms: 0, end_ms: DAY_MS },
    historyResult: { source: 'server_sensor_authority', terrariumHistory: { probe_series: [descriptor('warm')], rows: [] } } });
  for (const metric of [result.metrics.temperature, result.metrics.humidity]) {
    expect(metric.excluded).toEqual([{ ...pair('warm'), reason: 'basking_probe_excluded' }]);
    expect(metric.value).toBeNull();
  }
});

test('basking probes never receive ambient drift or lighting target comparisons', () => {
  const dates = Array.from({ length: 30 }, (_, i) => ({ date: String(i), start: i, end: i + 1 }));
  const series = { samples: [], subIntervals: [], cadence: {} };
  expect(climateDrift(series, 'temp_c', dates, { available: true, intervals: [] },
    { temperature_day: { min_c: 26 } }, { isBasking: true })).toMatchObject([{ target: null }, { target: null }]);
  const result = analyzeBundleForProbe({
    bundle: { signature: 'lights', primary_signature: 'lights', anchor_ms: 0, end_ms: 0,
      occurrences: [{ system: 'lights', action: 'ON', start_ms: 0, end_ms: 0 }] },
    probe: { series_id: 'hot', is_basking: true, metrics: {} }, evidenceEndMs: 10000000,
    environmentTargets: { temperature_day: { min_c: 26 } }
  });
  expect(result.metrics.temp_c.lighting.target).toMatchObject({ available: false, state: 'not_applicable',
    reason: 'basking_probe_excluded', target_c: null });
});

test('roomSnapshot excludes configured basking probes from enclosure ambient mean', () => {
  const ts = '2026-06-19T12:00:00.000Z', nowMs = Date.parse(ts);
  const enclosure = {
    contract_version: 'sensor-telemetry-v2', timestamp: ts,
    probe_series: [
      { series_id: 'cool', recorded_label: 'cool', metadata_status: 'resolved' },
      { series_id: 'bask', recorded_label: 'warm', metadata_status: 'resolved' }
    ],
    readings: { cool: { temp_c: 22, humidity_pct: 70 }, bask: { temp_c: 36, humidity_pct: 30 } }
  };
  const reference = {
    contract_version: 'sensor-telemetry-v2', timestamp: ts,
    probe_series: [{ series_id: 'room', recorded_label: 'room', role: 'reference', metadata_status: 'resolved' }],
    readings: { room: { temp_c: 21, humidity_pct: 55 } }
  };
  const snap = roomSnapshot(enclosure, reference, nowMs, { baskingProbes: [pair('warm')], terrariumId: 'a' });
  expect(snap).toMatchObject({ roomMean: 21, roomRhMean: 55, enclMean: 22, enclRhMean: 70 });
});

test('Overview and fleet triage both reject unnamed duplicate-label descriptors identically', async () => {
  const ts = '2026-06-19T12:00:00.000Z', nowMs = Date.parse(ts);
  const probes = [
    { series_id: 's1', recorded_label: 'cool', metadata_status: 'resolved', freshness: 'fresh', temperature_c: 22 },
    { series_id: 's2', recorded_label: 'cool', metadata_status: 'resolved', freshness: 'fresh', temperature_c: 23 },
    { series_id: 's3', recorded_label: 'other', metadata_status: 'resolved', freshness: 'fresh', temperature_c: 24 }
  ];
  const overview = overviewSensorSelection({}, { status: 'available', probes }, 'a', []);
  expect(overview).toMatchObject({ status: 'unavailable', probe: null, error: { code: 'OVERVIEW_PROBE_AMBIGUOUS' } });
  const triage = await evaluateEnclosureTriage({
    terrarium: { id: 'a', name: 'A', has_sensors: true }, nowMs,
    baseline: { environment_targets: { temperature_day: { max_c: 20 } }, schedules: { main_lights: [{ start_time: '07:00', end_time: '19:00' }] } },
    latestSensors: { timestamp: ts, probe_series: probes, readings: { s1: { temp_c: 22 }, s2: { temp_c: 23 }, s3: { temp_c: 24 } } },
    sensorHistory: { probe_series: probes, rows: [] }
  });
  expect(triage.checks.ambient_cohort).toMatchObject({ status: 'unavailable', reason: 'ambiguous_probe', probes: [] });
});
