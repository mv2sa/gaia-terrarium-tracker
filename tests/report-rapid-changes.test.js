'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createSensorsService } = require('../lib/services/sensors');
const { createReportLatestStore } = require('../lib/report-latest-store');
const { validateReport } = require('../lib/report-response-validation');
const { reportClimateDates, classifyRapidChanges } = require('../lib/report-climate-patterns');
const { createService, makePaths } = require('./helpers/report-service-fixture');
const { validReport } = require('./report-latest-fixture');

const START = Date.parse('2026-10-11T00:00:00Z');
const MINUTE = 60_000;
const SCOPE = { id: 'custom-enclosure', kind: 'enclosure' };
const RANGE = { startDate: '2026-10-11', endDate: '2026-10-11', temperatureUnit: 'f' };

function historyEnvelope() {
  const { projectCanonicalRows } = createSensorsService({ selectedSource: 'server', logicalSeriesResolver: {
    resolveDescriptor: ({ recordedLabel }) => ({
      series_id: recordedLabel,
      name: recordedLabel === 'u' ? 'Upper | [rack] <tag>' : 'Lower'
    })
  } });
  const raw = (minute, value, unit, label) => ({
    observed_at_utc: new Date(START + minute * MINUTE).toISOString(), event_type: 'reading', label,
    raw_unit: unit, raw_value: value, producer_id: `private-producer-${label}`, calibration_revision_id: 'private-calibration'
  });
  const events = [
    ...[20, 21, 24, 24, 24].map((value, index) => raw(index * 5, value, 'C', 'u')),
    ...[65, 58, 50, 50, 50].map((value, index) => raw(index * 5, value, '%', 'u')),
    ...[20, 20, 20, 20, 20].map((value, index) => raw(index * 5, value, 'C', 'Lower')),
    raw(-5, 12, 'C', 'u'), raw(1440, 30, 'C', 'u')
  ];
  return projectCanonicalRows(events, { terrariumId: SCOPE.id, format: 'v2' });
}

let root;
let paths;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'report-rapid-changes-'));
  paths = makePaths(root);
});

afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

test('negative saved durations do not create phase targets in saved drift', async () => {
  const { service, history } = createService(root, {
    reportLatestStore: createReportLatestStore({ fs, path, notesDir: root }), resolveRegisteredReportScope: () => SCOPE
  });
  const { projectCanonicalRows } = createSensorsService({ selectedSource: 'server', logicalSeriesResolver: {
    resolveDescriptor: () => ({ series_id: 'canopy', name: 'Canopy' })
  } });
  const first = Date.parse('2026-09-12T00:00:00Z');
  const rows = Array.from({ length: 30 * 96 }, (_, i) => ({
    observed_at_utc: new Date(first + i * 15 * MINUTE).toISOString(), event_type: 'reading',
    label: 'canopy', producer_id: 'probe', calibration_revision_id: 'revision', raw_unit: 'C',
    raw_value: (i % 96 >= 32 && i % 96 < 80 ? 25 : 20) + Math.floor(i / 96) / 30
  }));
  history.mockResolvedValue({ source: 'test-authority', terrariumHistory: projectCanonicalRows(rows, { terrariumId: SCOPE.id, format: 'v2' }) });
  for (const timer of [
    { start_time: '08:00', duration_minutes: -720, duration: '-12 hours' },
    { start_time: '08:00', duration_minutes: -720, duration: '12 hours' },
    { start_time: '08:00', duration: '-12 hours' },
    { start_time: '08:00', duration: '−12 hours' },
    { start_time: '08:00', duration: '−0,5 hours' },
    { start_time: '08:00', duration: '-1e1 hours' }
  ]) {
    fs.writeFileSync(paths.baselineJsonFile, JSON.stringify({ schedules: { main_lights: [timer] },
      environment_targets: { temperature_day: { min_c: 22, max_c: 27 } } }));
    const { body } = await service.generateLatestReport(paths, { startDate: '2026-09-12', endDate: '2026-10-11' }, SCOPE.id);
    expect(body.status).toBe('saved');
    expect(body.report.telemetry.details.rapid_changes.probes[0].metrics.temp_c.drift)
      .toMatchObject([{ phase: 'all', target: null }]);
    expect((await service.getLatestReport(paths, SCOPE.id)).report).toEqual(body.report);
  }
});

test('short saved reports distinguish measured rapid candidates from unexpected changes', async () => {
  fs.writeFileSync(paths.baselineJsonFile, JSON.stringify({ environment_targets: {
    temperature_day: { min_c: 18, max_c: 27 }, humidity_day: { min_pct: 45, max_pct: 70 }
  } }));
  const store = createReportLatestStore({ fs, path, notesDir: root });
  const { service, history, sensorsService } = createService(root, {
    reportLatestStore: store,
    resolveRegisteredReportScope: () => SCOPE,
    reportRestoreFence: { isBlocked: () => false, epoch: () => 1 }
  });
  sensorsService.fetchLatest.mockRejectedValue(new Error('Latest not available'));
  history.mockResolvedValue({ source: 'test-authority', terrariumHistory: historyEnvelope() });

  const { body } = await service.generateLatestReport(paths, RANGE, SCOPE.id);
  expect(body.status).toBe('saved');
  expect(body.report.period).toMatchObject({ startMs: START, endMs: START + 1440 * MINUTE, finalDatePartial: false });
  const rapid = body.report.telemetry.details.rapid_changes;
  expect(rapid.contract_version).toBe('report-rapid-changes-v2');
  const upper = rapid.probes.find(probe => probe.series_id === 'u');
  for (const metric of Object.values(upper.metrics)) {
    expect(metric).toEqual({
      status: 'insufficient_history', evaluated_ms: 20 * MINUTE, candidate_count: 1, compared_count: 0, changes: [], drift: []
    });
  }
  expect(rapid.probes.find(probe => probe.series_id === 'Lower').metrics).toMatchObject({
    temp_c: { status: 'no_qualifying_changes', candidate_count: 0, compared_count: 0, changes: [] },
    humidity_pct: { status: 'insufficient_evidence', evaluated_ms: 0, changes: [] }
  });
  const sensorMarkdown = body.report.sections.find(section => section.key === 'sensors').markdown;
  for (const fragment of [
    '### Unexpected rapid changes', 'Insufficient comparable history to judge 1 rapid change.',
    '1.4% of the selected period evaluated', 'No unexpected rapid changes identified', 'Insufficient comparable readings'
  ]) expect(sensorMarkdown).toContain(fragment);
  expect(body.report.markdown).toContain(sensorMarkdown);
  expect(JSON.stringify(body.report)).not.toMatch(/private-producer|private-calibration|_lineage|_seriesData/);
  const latest = await service.getLatestReport(paths, SCOPE.id);
  expect(latest.report).toEqual(body.report);
  expect(history).toHaveBeenCalledTimes(1);
});

test.each([['day', 'night'], ['night', 'day']])('saved drift keeps a cleared %s target separate from %s humidity', async (cleared, saved) => {
  const band = { min_pct: 0, max_pct: 75 };
  fs.writeFileSync(paths.baselineJsonFile, JSON.stringify({
    schedules: { main_lights: [{ start_time: '08:00', end_time: '20:00' }] },
    environment_targets: { humidity: band, [`humidity_${saved}`]: band, [`humidity_${cleared}`]: null }
  }));
  const { service, history } = createService(root, {
    reportLatestStore: createReportLatestStore({ fs, path, notesDir: root }), resolveRegisteredReportScope: () => SCOPE
  });
  history.mockResolvedValue({ source: 'test-authority', terrariumHistory: historyEnvelope() });
  const { body } = await service.generateLatestReport(paths, { startDate: '2026-09-12', endDate: '2026-10-11' }, SCOPE.id);
  expect(body.status).toBe('saved');
  const probes = body.report.telemetry.details.rapid_changes.probes;
  expect(probes).toHaveLength(2);
  for (const probe of probes) {
    const drift = probe.metrics.humidity_pct.drift;
    expect(drift.find(row => row.phase === cleared).target).toBeNull();
    expect(drift.find(row => row.phase === saved).target).toEqual({ min: 0, max: 75 });
  }
  expect((await service.getLatestReport(paths, SCOPE.id)).report).toEqual(body.report);
});

test('basking-only reports retain rapid changes and target-free drift', async () => {
  fs.writeFileSync(paths.baselineJsonFile, JSON.stringify({
    baskingProbes: [{ terrarium: SCOPE.id, label: 'warm' }],
    schedules: { main_lights: [{ start_time: '08:00', end_time: '20:00' }] },
    environment_targets: { humidity_day: { min_pct: 60, max_pct: 80 }, humidity_night: { min_pct: 65, max_pct: 85 } }
  }));
  const first = Date.parse('2026-09-12T00:00:00Z');
  const rows = Array.from({ length: 30 }, (_, day) => [585, 600, 615, 630].map(minute => ({
    observed_at_utc: new Date(first + (day * 1440 + minute) * MINUTE).toISOString(),
    event_type: 'reading', label: 'warm', producer_id: 'probe', calibration_revision_id: 'revision',
    raw_unit: '%', raw_value: minute >= 615 ? (day === 29 ? 75 : 62) : 50
  }))).flat();
  const { projectCanonicalRows } = createSensorsService({ selectedSource: 'server', logicalSeriesResolver: {
    resolveDescriptor: () => ({ series_id: 'warm', name: 'Warm' })
  } });
  const { service, history } = createService(root, {
    reportLatestStore: createReportLatestStore({ fs, path, notesDir: root }), resolveRegisteredReportScope: () => SCOPE
  });
  history.mockResolvedValue({ source: 'test-authority', terrariumHistory: projectCanonicalRows(rows, { terrariumId: SCOPE.id, format: 'v2' }) });
  const { body } = await service.generateLatestReport(paths, { startDate: '2026-09-12', endDate: '2026-10-11' }, SCOPE.id);
  expect(body.status).toBe('saved');
  const probes = body.report.telemetry.details.rapid_changes.probes;
  expect(probes).toHaveLength(1);
  expect(probes[0].metrics.humidity_pct).toMatchObject({
    status: 'detected', changes: [expect.objectContaining({ delta: 25 })],
    drift: [{ phase: 'day', target: null }, { phase: 'night', target: null }]
  });
  expect(probes[0].metrics.temp_c.drift).toMatchObject([{ target: null }, { target: null }]);
});

test.each(['empty', 'unavailable'])('shows insufficient history for a %s read even with a latest snapshot', async status => {
  const { service, history } = createService(root, {
    reportLatestStore: createReportLatestStore({ fs, path, notesDir: root }), resolveRegisteredReportScope: () => SCOPE
  });
  if (status === 'empty') history.mockResolvedValue({ terrariumHistory: null });
  else history.mockRejectedValue(new Error('History read failed'));
  const { body } = await service.buildReport(paths, RANGE);
  expect(body.telemetry.summary.latest_status).toBe('ok');
  expect(body.telemetry.details.rapid_changes.probes).toEqual([]);
  expect(body.markdown).toContain('Insufficient comparable readings in the selected period.');
  expect(validateReport(body, SCOPE)).toBe(body);
  const saved = await service.generateLatestReport(paths, RANGE, SCOPE.id);
  expect(saved.body.status).toBe('saved');
  expect(saved.body.report.telemetry.details.rapid_changes.probes).toEqual([]);
});

test('honors the Sensors selection and keeps the legacy Data Report contract', async () => {
  const { service, history } = createService(root);
  history.mockResolvedValue({ source: 'test-authority', terrariumHistory: historyEnvelope() });
  const omitted = await service.buildReport(paths, { ...RANGE, sensors: 'false' });
  expect(omitted.body.telemetry).toBeUndefined();
  expect(omitted.body.markdown).not.toContain('### Unexpected rapid changes');
  expect(history).not.toHaveBeenCalled();

  const legacy = await service.contextDump(paths, RANGE);
  expect(Object.keys(legacy.body)).toEqual(['markdown', 'period']);
  expect(legacy.body.markdown).not.toContain('### Unexpected rapid changes');
});

test('reads an older snapshot without manufacturing rapid-change data or changing its Markdown', async () => {
  const store = createReportLatestStore({ fs, path, notesDir: root });
  const report = validReport(SCOPE.id);
  await store.publish(SCOPE, report);
  const saved = await store.read(SCOPE);
  expect(saved.report.telemetry.details.rapid_changes).toBeUndefined();
  expect(saved.report.markdown).toBe(report.markdown);
});

test('rejects inconsistent rapid-change fields before saving', async () => {
  const { service, history } = createService(root);
  history.mockResolvedValue({ source: 'test-authority', terrariumHistory: historyEnvelope() });
  const { body } = await service.buildReport(paths, RANGE);
  expect(validateReport(body, SCOPE)).toBe(body);
  const metrics = body.telemetry.details.rapid_changes.probes.find(probe => probe.series_id === 'u').metrics.temp_c;
  Object.assign(metrics, {
    status: 'detected', candidate_count: 1, compared_count: 1,
    changes: [{ start_ms: START, end_ms: START + 10 * MINUTE, elapsed_ms: 10 * MINUTE,
      start_value: 20, end_value: 24, delta: 4, reading_count: 3, baseline_days: 8, baseline_upper: 1 }]
  });
  expect(validateReport(body, SCOPE)).toBe(body);
  const mutations = [
    r => { r.contract_version = 'unexpected'; },
    r => { r.criteria = null; },
    r => { r.criteria.max_window_ms = 100; },
    r => { r.criteria.max_gap_ms = 100; },
    r => { r.criteria.min_readings = 2; },
    r => { r.criteria.thresholds = []; },
    r => { r.criteria.thresholds.humidity_pct = 1; },
    r => { r.probes = null; },
    r => { r.probes.push(r.probes[0]); },
    r => { r.probes[0].series_id = ' '; },
    r => { r.probes[0].metrics.humidity_pct = null; },
    r => { r.probes[0].metrics.temp_c.evaluated_ms = -1; },
    r => { r.probes[0].metrics.temp_c.evaluated_ms = 1441 * MINUTE; },
    r => { r.probes[0].metrics.temp_c.status = 'detected'; },
    (_r, c) => { c.start_ms = START - 1; },
    (_r, c) => { c.end_ms = START + 1440 * MINUTE; },
    (_r, c) => { c.elapsed_ms += 1; },
    (_r, c) => { c.start_ms = c.end_ms; },
    (_r, c) => { c.end_value = 500; },
    (_r, c) => { c.delta *= -1; },
    (_r, c) => { c.end_value = c.start_value + 1; c.delta = 1; },
    (_r, c) => { c.reading_count = 2; },
    (_r, c) => { c.reading_count = c.elapsed_ms + 2; },
    (_r, c) => { c.baseline_days = 7; },
    (_r, c) => { c.baseline_upper = 4; },
    (_r, c) => { c.source_path = 'extra'; }
  ];
  for (const mutate of mutations) {
    const report = JSON.parse(JSON.stringify(body));
    const evidence = report.telemetry.details.rapid_changes;
    mutate(evidence, evidence.probes.find(probe => probe.series_id === 'u').metrics.temp_c.changes[0]);
    expect(() => validateReport(report, SCOPE)).toThrow(expect.objectContaining({ code: 'REPORT_RECORD_INVALID' }));
  }
});

test.each([
  { days: 30, change: 'none', status: 'detected' }, { days: 90, change: 'none', status: 'detected' },
  { days: 30, change: 'calibration', status: 'no_qualifying_changes' },
  { days: 30, change: 'schedule', status: 'insufficient_history' },
  { days: 30, change: 'none', status: 'detected', main_lights: [{ time: '8am-20:00' }] },
  { days: 30, change: 'none', status: 'detected', main_lights: [{ time: '23:00 to 1am' }] },
  { days: 30, change: 'none', status: 'detected', main_lights: [
    { start_time: '23:00', action: 'ON' }, { start_time: '01:00', action: 'OFF' }
  ] }
])('compares drift and outliers over $days days with a $change change ($#)', async ({
  days, change, status, main_lights = [{ start_time: '08:00', end_time: '20:00' }]
}) => {
  const recalibrated = change === 'calibration';
  fs.writeFileSync(paths.baselineJsonFile, JSON.stringify({
    schedules: { main_lights, mist_king: [{ start_time: '10:00', duration_minutes: 1 }] },
    environment_targets: {
      temperature_day: { min_c: 22, max_c: 27 }, humidity_day: { min_pct: 60, max_pct: 80 },
      temperature_night: { min_c: 18, max_c: 24 }, humidity_night: { min_pct: 65, max_pct: 85 }
    },
    enclosure_change_log: change === 'schedule' ? [
      { timestamp: '2026-10-10T19:00:00Z', category: 'schedule', field: 'schedules.mist_king[0].start_time', action: 'changed' }
    ] : []
  }));
  const first = Date.parse('2026-10-12T00:00:00Z') - days * 1440 * MINUTE;
  const startDate = new Date(first).toISOString().slice(0, 10);
  const rows = [];
  for (let day = 0; day < days; day++) {
    for (let minute = 0; minute < 1440; minute += 15) {
      const observed_at_utc = new Date(first + (day * 1440 + minute) * MINUTE).toISOString();
      const source = { observed_at_utc, event_type: 'reading', label: 'canopy',
        producer_id: 'synthetic-canopy', calibration_revision_id: recalibrated && day === days - 1 ? 'new-cal' : 'old-cal' };
      const humidityBoost = minute >= 615 && minute < 660 ? (day === days - 1 ? 23 : 12) : 0;
      rows.push({ ...source, raw_unit: 'C', raw_value: 22 + day * 3 / days }, { ...source, raw_unit: '%', raw_value: 74 - day * 15 / days + humidityBoost });
    }
  }
  const source = createSensorsService({ selectedSource: 'server', logicalSeriesResolver: {
    resolveDescriptor: () => ({ series_id: 'canopy', name: 'Canopy' })
  } });
  const { service, history } = createService(root, {
    reportLatestStore: createReportLatestStore({ fs, path, notesDir: root }), resolveRegisteredReportScope: () => SCOPE
  });
  history.mockResolvedValue({ source: 'test-authority', terrariumHistory: source.projectCanonicalRows(rows, { terrariumId: SCOPE.id, format: 'v2' }) });
  const { body } = await service.generateLatestReport(paths, { startDate, endDate: '2026-10-11' }, SCOPE.id);
  expect(body.status).toBe('saved');
  const { temp_c, humidity_pct } = body.report.telemetry.details.rapid_changes.probes[0].metrics;
  const temperature = temp_c.drift.find(row => row.phase === 'day');
  expect(temperature).toMatchObject({ status: recalibrated ? 'continuity_unavailable' : 'available',
    target: { min: 22, max: 27 }, early_days: days / 3, late_days: days / 3 });
  expect(temp_c.drift.find(row => row.phase === 'night')).toMatchObject({
    status: recalibrated ? 'continuity_unavailable' : 'available', target: { min: 18, max: 24 }
  });
  const humidity = humidity_pct.drift.find(row => row.phase === 'day');
  expect(humidity).toMatchObject({ target: { min: 60, max: 80 }, early_days: days / 3, late_days: days / 3 });
  expect(humidity_pct.drift.find(row => row.phase === 'night')).toMatchObject({ target: { min: 65, max: 85 } });
  const driftDeltas = [temperature, humidity].map(row => row.from === null ? null : row.to - row.from);
  expect(driftDeltas).toEqual(recalibrated ? [null, null] : [expect.closeTo(2), expect.closeTo(-10)]);
  expect(humidity_pct.status).toBe(status);
  const unusual = [23, -23].map(delta => expect.objectContaining({ delta: expect.closeTo(delta),
    baseline_upper: expect.closeTo(12), baseline_days: 28 }));
  expect(humidity_pct.changes).toEqual(change === 'none' ? unusual : []);
  expect(body.report.markdown.includes('12 percentage points across 28 comparable days')).toBe(change === 'none');
  expect(body.report.markdown).toContain('### Temperature and humidity drift');
  expect((await service.getLatestReport(paths, SCOPE.id)).report).toEqual(body.report);
});

test.each([
  { reason: 'absent', schedules: undefined },
  { reason: 'a wrapped lighting list', schedules: { main_lights: { main_lights: [{ start_time: '08:00', end_time: '20:00' }] } } }
])('uses full-day drift without phase targets when saved lighting has $reason', async ({ schedules }) => {
  fs.writeFileSync(paths.baselineJsonFile, JSON.stringify({ schedules, environment_targets: {
    temperature_day: { min_c: 18, max_c: 27 }, humidity_day: { min_pct: 45, max_pct: 70 }
  } }));
  const { service, history } = createService(root);
  history.mockResolvedValue({ source: 'test-authority', terrariumHistory: historyEnvelope() });
  const { body } = await service.buildReport(paths, { startDate: '2026-09-12', endDate: '2026-10-11' });
  const probe = body.telemetry.details.rapid_changes.probes.find(item => item.series_id === 'u');
  expect(probe.metrics.temp_c.drift).toMatchObject([
    { phase: 'all', target: null, status: 'insufficient_coverage', early_days: 0, late_days: 0, expected_days: 10 }
  ]);
  expect(body.markdown).toContain('Full day · Insufficient comparable days');
  expect(validateReport(body, SCOPE)).toBe(body);
});

test.each([
  ['40%', '9:00 am', '12:00 pm', '5:00 pm', [9, 17]],
  ['40.0%', '9:00 am', '12:00 pm', '5:00 pm', [9, 17]],
  ['40.0%', '23:00', '00:00', '01:00', [23, 1]]
])('retains legacy UVB comparison timing through a %s step for %s to %s to %s', (intensity, on, step, off, [start, end]) => {
  const dates = reportClimateDates({ startMs: START, endMs: START + 1440 * MINUTE, timezone: 'Etc/UTC' }, {
    schedules: { uvb_lights: { timer: [{ time: on, action: 'ON' }, { time: step, action: intensity }, { time: off, action: 'OFF' }] } }
  }, SCOPE);
  expect(dates).toHaveLength(1);
  expect(dates[0].scheduleUncertain).toBe(false);
  expect(dates[0].events).toHaveLength(2);
  expect(dates[0].events).toEqual(expect.arrayContaining([
    expect.objectContaining({ system: 'uvb', action: 'ON', start_ms: START + start * 60 * MINUTE }),
    expect.objectContaining({ system: 'uvb', action: 'OFF', start_ms: START + end * 60 * MINUTE })
  ]));
});

test('compares the closest valid pair when individually closest endpoints have an incompatible span', async () => {
  const startMs = START - 8 * 1440 * MINUTE;
  const endMs = START + 1440 * MINUTE;
  const dates = reportClimateDates({ startMs, endMs, timezone: 'Etc/UTC' }, {
    schedules: { mist_king: [{ start_time: '10:00', duration_minutes: 1 }] }
  }, SCOPE);
  const samples = [];
  const runs = [];
  for (let day = 0; day < 9; day++) {
    const start = samples.length;
    const offset = day === 8 ? 0 : -4;
    const rise = day < 3 ? 22 : day === 8 ? 23 : 12;
    for (const [minute, value] of [[585 + offset, 50], [600 + offset, 50], [615 + offset, 50 + rise], [618, 50 + rise]]) {
      samples.push({ tsMs: startMs + (day * 1440 + minute) * MINUTE, value });
    }
    runs.push({ start, end: samples.length, epoch: 0 });
  }
  const result = { evaluated_ms: 30 * MINUTE,
    changes: [{ start_ms: START + 585 * MINUTE, end_ms: START + 615 * MINUTE, elapsed_ms: 30 * MINUTE, delta: 23 }] };
  const classified = await classifyRapidChanges(result, { samples }, runs, 'humidity_pct', dates);
  expect(classified).toMatchObject({ status: 'no_qualifying_changes', candidate_count: 1, compared_count: 1, changes: [] });
});

test.each([
  { name: 'unreadable', schedules: { mist_king: [{ start_time: '10:00', duration_minutes: 1 }] }, unreadable: true },
  { name: 'a null misting entry', schedules: { mist_king: [null] } },
  { name: 'a null lighting entry', schedules: { main_lights: [null] } },
  { name: 'an untimed lights-off entry', schedules: { main_lights: [{ action: 'OFF' }] } },
  { name: 'an untimed UVB-off entry', schedules: { uvb_lights: { timer: [{ action: 'OFF' }] } } },
  { name: 'an extra lights-on entry without a matching lights-off entry', schedules: { main_lights: [
    { start_time: '08:00', action: 'ON' }, { start_time: '20:00', action: 'OFF' }, { start_time: '21:00', action: 'ON' }
  ] } },
  { name: 'a ranged UVB-off entry', schedules: { uvb_lights: { timer: [
    { start_time: '09:00', action: 'ON' },
    { start_time: '17:00', end_time: '17:30', action: 'OFF' },
    { start_time: '18:00', action: 'ON' },
    { start_time: '19:00', action: 'OFF' }
  ] } } },
  { name: 'an invalid main-light end time', schedules: { main_lights: [
    { start_time: '08:00', end_time: '25:00' }, { start_time: '20:00', action: 'OFF' }
  ] } },
  { name: 'an invalid main-light start alongside a legacy time', schedules: { main_lights: [
    { start_time: '08:99', time: '8:00am-8:00pm', action: 'ON' }
  ] } },
  { name: 'an invalid end in a legacy main-light range', schedules: { main_lights: [
    { time: '8:00am-25:00', action: 'ON' }, { start_time: '20:00', action: 'OFF' }
  ] } },
  { name: 'an unparseable end in a legacy main-light range', schedules: { main_lights: [
    { time: '8:00am-bad', action: 'ON' }, { start_time: '20:00', action: 'OFF' }
  ] } },
  { name: 'an invalid UVB-off end time', schedules: { uvb_lights: { timer: [
    { time: '9:00 am', action: 'ON' }, { time: '5:00 pm', action: 'OFF', end_time: '17:99' }
  ] } } },
  { name: 'an invalid misting end time with a fallback duration', schedules: { mist_king: [
    { start_time: '10:00', end_time: '10:99', duration_minutes: 1 }
  ] } },
  { name: 'a partial legacy misting clock', schedules: { mist_king: [
    { time: '10:0', duration_minutes: 1 }
  ] } },
  { name: 'an array baseline file', storedBaseline: [] },
  { name: 'a null baseline file', storedBaseline: null },
  { name: 'a timer object in place of the misting array', schedules: { mist_king: { start_time: '10:00', duration_minutes: 1 } } },
  { name: 'a malformed nested timer collection', schedules: { ventilation: { timer: '10:00' } } },
  ...['8:00am-8:00pm', '8am-20:00', '23:00 to 1am', '00:00 to 1pm'].map(time => ({
    name: `a valid legacy main-light range ${time}`,
    schedules: { main_lights: [{ time, action: 'ON' }] },
    expected: { status: 'detected', compared_count: 1, changes: [expect.objectContaining({ delta: 25, baseline_days: 8 })] },
    markdown: '12 percentage points across 8 comparable days'
  })),
  { name: 'a valid legacy UVB timer with a decimal intensity step', schedules: { uvb_lights: { timer: [
    { time: '9:00 am', action: 'ON' }, { time: '12:00 pm', action: '40.0%' }, { time: '5:00 pm', action: 'OFF' }
  ] } },
    expected: { status: 'detected', compared_count: 1, changes: [expect.objectContaining({ delta: 25, baseline_days: 8 })] },
    markdown: '12 percentage points across 8 comparable days' }
])('saves measured evidence when schedule context has $name', async ({
  schedules, unreadable, storedBaseline = { schedules },
  expected = { status: 'insufficient_history', compared_count: 0, changes: [] },
  markdown = 'Insufficient comparable history to judge 9 rapid changes.'
}) => {
  const baseline = storedBaseline;
  fs.writeFileSync(paths.baselineJsonFile, JSON.stringify(baseline));
  const readFileSync = (file, ...args) => {
    if (file === paths.baselineJsonFile && unreadable) {
      throw Object.assign(new Error('Schedule baseline unreadable'), { code: 'EACCES' });
    }
    return fs.readFileSync(file, ...args);
  };
  const { service, history } = createService(root, {
    fs: { ...fs, readFileSync }, formatChangeValue: String, reportLatestStore: createReportLatestStore({ fs, path, notesDir: root }),
    resolveRegisteredReportScope: () => SCOPE
  });
  const { projectCanonicalRows } = createSensorsService({ selectedSource: 'server', logicalSeriesResolver: {
    resolveDescriptor: () => ({ series_id: 'canopy', name: 'Canopy' })
  } });
  const rows = Array.from({ length: 9 }, (_, day) => [585, 600, 615, 630].map(minute => ({
    observed_at_utc: new Date(START + ((day - 8) * 1440 + minute) * MINUTE).toISOString(),
    event_type: 'reading', label: 'canopy', producer_id: 'probe', calibration_revision_id: 'revision',
    raw_unit: '%', raw_value: minute >= 615 ? (day === 8 ? 75 : 62) : 50
  }))).flat();
  history.mockResolvedValue({ source: 'test-authority', terrariumHistory: projectCanonicalRows(rows, { terrariumId: SCOPE.id, format: 'v2' }) });
  const { body } = await service.generateLatestReport(paths, {
    startDate: '2026-10-03', endDate: '2026-10-11', sensors: 'true', schedules: 'true'
  }, SCOPE.id);
  expect(body.status).toBe('saved');
  expect(body.report.telemetry.details.rapid_changes.probes[0].metrics.humidity_pct).toMatchObject({
    ...expected, candidate_count: 9, evaluated_ms: 405 * MINUTE
  });
  expect(body.report.markdown).toContain(markdown);
  expect((await service.getLatestReport(paths, SCOPE.id)).report).toEqual(body.report);
});

test('drift respects explicitly cleared target bounds on retained legacy bands', async () => {
  fs.writeFileSync(paths.baselineJsonFile, JSON.stringify({
    schedules: { main_lights: [{ start_time: '08:00', end_time: '20:00' }] },
    environment_targets: {
      humidity_day: { min_pct: null, max_pct: null, min: 60, max: 80 },
      humidity_night: { min_pct: null, min: 50, max: 70 }
    }
  }));
  const { service, history } = createService(root);
  history.mockResolvedValue({ source: 'test-authority', terrariumHistory: historyEnvelope() });
  const { body } = await service.buildReport(paths, { startDate: '2026-09-12', endDate: '2026-10-11' });
  const probe = body.telemetry.details.rapid_changes.probes.find(item => item.series_id === 'u');
  expect(probe.metrics.humidity_pct.drift).toMatchObject([
    { phase: 'day', target: null }, { phase: 'night', target: { min: null, max: 70 } }
  ]);
  expect(body.markdown).not.toContain('Currently saved target 60% RH to 80% RH');
});
