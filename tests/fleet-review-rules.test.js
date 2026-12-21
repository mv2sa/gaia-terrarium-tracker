'use strict';

const rules = require('../lib/fleet-review-rules');
const { THRESHOLDS, evaluateMetricExcursion } = require('../lib/fleet-review-rules');
const { buildDemoFleetReviewSnapshot } = require('../lib/fleet-review-demo');
const M = 60000;

test('fingerprints bucket shares and distinguish occurrences; long keys are bounded', () => {
  const item = { issue_key: 'x', out_share_pct: 21 };
  expect(rules.computeEvidenceFingerprint(item)).toBe(rules.computeEvidenceFingerprint({ ...item, out_share_pct: 22 }));
  expect(rules.computeEvidenceFingerprint(item)).not.toBe(rules.computeEvidenceFingerprint(item, { occurrenceGeneration: 2 }));
  expect(rules.stableIssueKey('ka04:t:', 'x'.repeat(200), ':above').length).toBeLessThanOrEqual(160);
});

test('Buzz requires recent complete coverage and counts muted active episodes', () => {
  const snapshot = { monitoring: true, coverage: 'available', checkedAt: 1000, mutes: [{ rule: 'x' }],
    episodes: [{ rule: 'x', recoveredAt: null, retiredAt: null }] };
  expect(rules.isBuzzFullyCovering(snapshot, 1000)).toBe(true);
  expect(rules.isBuzzFullyCovering(snapshot, 1000 + rules.BUZZ_STALE_MS + 1)).toBe(false);
  expect(rules.projectBuzzEpisodes(snapshot).mutedActiveCount).toBe(1);
});

test('muted and grouped partial Buzz episodes retain incident ownership', () => {
  const snapshot = { monitoring: true, coverage: 'partial', mutes: [{ rule: 'mute' }], episodes: [
    { kind: 'hub', rule: 'mute', recoveredAt: null, retiredAt: null },
    { kind: 'probe', grouped: true, affected: [{ terrarium: 't', label: 'p' }], recoveredAt: null, retiredAt: null }
  ] };
  expect(rules.projectBuzzEpisodes(snapshot)).toMatchObject({ coveredHub: true, mutedActiveCount: 1, items: [] });
  expect(rules.projectBuzzEpisodes(snapshot).coveredProbes.has('t\0p')).toBe(true);
});

test('compressed issue keys hash the entire canonical key', () => {
  const prefix = 'x'.repeat(200);
  expect(rules.stableIssueKey(prefix, 'a')).not.toBe(rules.stableIssueKey(prefix, 'b'));
  expect(rules.stableIssueKey(prefix, 'a').length).toBe(121);
});

test('invalid basking configuration fails climate closed', async () => {
  const result = await rules.evaluateEnclosureTriage({ terrarium: { id: 't' }, baseline: { baskingProbes: 'bad' }, nowMs: 0 });
  expect(result.checks.basking).toEqual({ status: 'unavailable', reason: 'basking_config_unavailable' });
  expect(result.checks.ambient_cohort.reason).toBe('basking_config_unavailable');
  expect(result.evaluatedDomains).not.toContain('climate');
});

function evaluate(overrides = {}) {
  return evaluateMetricExcursion({ segments: [{ start_ms: 0, end_ms: 120 * M, value: 29 }],
    phaseIntervals: [{ start_ms: 0, end_ms: 120 * M }], targetMin: 18, targetMax: 26,
    ...THRESHOLDS.ambient_temperature, expectedPhaseMs: 120 * M, validSamples: 8, ...overrides });
}
test('coverage, strict deadband and acute continuity', () => {
  expect(evaluate().above.severity).toBe('material_acute');
  expect(evaluate({ segments: [{ start_ms: 0, end_ms: 59 * M, value: 29 }] }).status).toBe('insufficient_coverage');
  expect(evaluate({ validSamples: 3 }).status).toBe('insufficient_coverage');
  expect(evaluate({ segments: [{ start_ms: 0, end_ms: 120 * M, value: 26.5 }] }).above.severity).toBeNull();
  const segments = [{ start_ms: 0, end_ms: 29 * M, value: 29 }, { start_ms: 30 * M, end_ms: 59 * M, value: 29 },
    { start_ms: 59 * M, end_ms: 120 * M, value: 26 }];
  expect(evaluate({ segments }).above.acute_continuous_max_ms).toBe(29 * M);
});
test('buzz projection and ranking', () => {
  const snapshot = { monitoring: true, coverage: 'full', mutes: [], episodes: [{ id: 'a', kind: 'probe',
    source: 't / p', affected: [{ terrarium: 't', label: 'p' }], recoveredAt: null, retiredAt: null, openedAt: 1,
    revision: 2, reviewedAt: null, reviewedBy: null }] };
  const projected = rules.projectBuzzEpisodes(snapshot);
  expect(projected.coveredProbes.has('t\0p')).toBe(true);
  expect(projected.items[0]).toMatchObject({ source: 'buzz', buzz_episode_id: 'a', buzz_revision: 2 });
  expect(rules.projectBuzzEpisodes({ ...snapshot, monitoring: false }).items).toEqual([]);
  expect(rules.rankFleetItems([{ tier: 2, rank_group: '2a' }, { tier: 1, rank_group: '1c' }])[0].tier).toBe(1);
});
test('resurface, fingerprint, and demo', () => {
  const item = { metric: 'temperature', severity: 'material_acute', evidence: { peak_exceedance: 2 } };
  expect(rules.reSurfaceDecision(item, null).reviewed).toBe(false);
  expect(rules.reSurfaceDecision(item, { cleared_at: 1 }).reason).toBe('recurrence');
  expect(rules.reSurfaceDecision(item, { cleared_at: null, snapshot: { severity: 'sustained' } }).reason).toBe('severity_escalated');
  expect(rules.computeEvidenceFingerprint(item)).toMatch(/^[a-f0-9]{64}$/);
  const demo = buildDemoFleetReviewSnapshot({ now: () => 0 });
  expect(demo).toMatchObject({ scope: 'demo', read_only: true, empty_label: rules.EMPTY_QUEUE_LABEL });
  expect(demo.items).toHaveLength(2);
  expect(JSON.stringify(demo)).not.toMatch(/—|no issue detected|safe range|normal range|healthy range|animal is fine|verified safe|certified|guaranteed|production-ready|unsafe range|confirmed absent|diagnosed/i);
});
test('unconfigured and historical capability checks', async () => {
  const result = await rules.evaluateEnclosureTriage({ terrarium: { id: 't', has_sensors: false, has_camera: false }, nowMs: 0 });
  expect(result.checks.sensor_source.status).toBe('not_measured');
  expect(result.checks.camera.status).toBe('not_measured');
  const historical = await rules.evaluateEnclosureTriage({ terrarium: { id: 't', has_camera: true }, restoredMode: true, nowMs: 0 });
  expect(historical.checks.camera.status).toBe('historical');
  expect(historical.items).toEqual([]);
});

describe('excursion thresholds', () => {
  const specs = [
    ['ambient_temperature', 90, 30, 3, 0.5],
    ['ambient_humidity', 120, 45, 15, 3],
    ['basking_temperature', 60, 30, 3, 1]
  ];
  test.each(specs)('%s sustained and acute boundaries in both directions', (kind, sustained, acute, delta, deadband) => {
    const threshold = rules.THRESHOLDS[kind];
    for (const direction of ['above', 'below']) {
      const sign = direction === 'above' ? 1 : -1;
      const run = (value, duration, overrides = {}) => rules.evaluateMetricExcursion({
        ...threshold, minSupportedMs: M, targetMin: 50, targetMax: 50,
        segments: [{ start_ms: 0, end_ms: duration * M, value }, { start_ms: duration * M, end_ms: 240 * M, value: 50 }],
        phaseIntervals: [{ start_ms: 0, end_ms: 240 * M }], expectedPhaseMs: 240 * M, validSamples: 10, ...overrides
      })[direction];
      expect(run(50 + sign * deadband, sustained).severity).toBeNull();
      expect(run(50 + sign * (deadband + 0.1), sustained).severity).toBe('sustained');
      expect(run(50 + sign * delta, acute).severity).toBe('material_acute');
      expect(run(50 + sign * delta, acute - 1).severity).not.toBe('material_acute');
    }
  });
  test('all coverage requirements apply at boundaries', () => {
    const short = [{ start_ms: 0, end_ms: 59 * M, value: 25 }];
    expect(evaluate({ segments: short, expectedPhaseMs: 100 * M }).status).toBe('insufficient_coverage');
    expect(evaluate({ expectedPhaseMs: 0 }).status).toBe('insufficient_coverage');
    expect(evaluate({ segments: [{ start_ms: 0, end_ms: 60 * M, value: 25 }], expectedPhaseMs: 120 * M }).status).toBe('available');
    expect(evaluate({ segments: [{ start_ms: 0, end_ms: 60 * M, value: 25 }], expectedPhaseMs: 121 * M }).status).toBe('insufficient_coverage');
  });
});

const NOW = Date.parse('2026-01-02T20:00:00Z');
const descriptor = label => ({ series_id: label, recorded_label: label });
function fixture({ labels = ['ambient'], values = {}, baseline = {}, config = {}, mutate } = {}) {
  const descriptors = labels.map(descriptor);
  const rows = [];
  for (let index = 0; index <= 96; index++) {
    const timestamp = new Date(NOW - (96 - index) * 15 * M).toISOString();
    const readings = Object.fromEntries(labels.map(label => [label, { temp_c: values[label]?.temp ?? 22, humidity_pct: values[label]?.humidity ?? 50 }]));
    const row = { timestamp, readings };
    if (mutate) mutate(row, index);
    rows.push(row);
  }
  return { terrarium: { id: 't', name: 'Terrarium', has_camera: false }, nowMs: NOW, timezone: 'Etc/UTC',
    latestSensors: { timestamp: new Date(NOW).toISOString(), probe_series: descriptors, readings: rows[rows.length - 1].readings },
    sensorHistory: { probe_series: descriptors, rows }, config, baseline: {
      schedules: { main_lights: [{ start_time: '08:00', end_time: '20:00' }] },
      ...baseline } };
}

test('live inventory is independent from retained history and unknown during a hub outage', async () => {
  const input = fixture({ labels: ['p'], baseline: { baskingProbes: [{ terrarium: 't', label: 'p' }] } });
  input.latestSensors.probe_series = [descriptor('renamed')];
  let result = await rules.evaluateEnclosureTriage(input);
  expect(result.items).toEqual(expect.arrayContaining([expect.objectContaining({
    issue_type: 'basking_probe_unavailable', evidence: { reason: 'basking_probe_unavailable' }
  })]));
  input.buzzActive = true;
  input.buzzCoveredHub = true;
  result = await rules.evaluateEnclosureTriage(input);
  expect(result.conditionStates['ka04:t:basking_probe_unavailable:p']).toBe('unknown');
  expect(result.items.some(item => item.issue_type === 'basking_probe_unavailable')).toBe(false);
});

test('basking above maximum is checked without schedule while below fails closed', async () => {
  const input = fixture({ labels: ['p'], values: { p: { temp: 32 } }, baseline: { schedules: {},
    baskingProbes: [{ terrarium: 't', label: 'p' }], environment_targets: { temperature_basking: { min_c: 24, max_c: 28 } } } });
  const result = await rules.evaluateEnclosureTriage(input);
  expect(result.items).toEqual(expect.arrayContaining([expect.objectContaining({ issue_type: 'basking_temperature', direction: 'above', phase: 'all',
    title: 'Basking temperature above target (24h)' })]));
  expect(result.conditionStates['ka04:t:basking_temp:p:all:above']).toBe('active');
  expect(result.conditionStates['ka04:t:basking_temp:p:below']).toBe('unknown');
});

test('basking probes are independent, split day/night above-max, and ranked by direction', async () => {
  const input = fixture({ labels: ['ambient', 'warm', 'cool'], values: { warm: { temp: 32 }, cool: { temp: 25 } },
    baseline: { baskingProbes: [{ terrarium: 't', label: 'warm' }, { terrarium: 't', label: 'cool' }],
      environment_targets: { temperature_basking: { min_c: 24, max_c: 28 } } } });
  const { items, checks } = await rules.evaluateEnclosureTriage(input);
  const alarms = items.filter(item => item.tier === 2);
  expect(alarms).toHaveLength(2);
  expect(alarms.map(a => a.issue_key)).toEqual(['ka04:t:basking_temp:warm:day:above', 'ka04:t:basking_temp:warm:night:above']);
  expect(alarms.map(a => a.title)).toEqual(['Basking temperature above target (lights on)', 'Basking temperature above target (lights off)']);
  expect(alarms[0]).toMatchObject({ issue_key: 'ka04:t:basking_temp:warm:day:above', source: 'ka04', rank_group: '2a', phase: 'day',
    evidence: { warmup_grace_applied: false, schedule_source: 'legacy_main_lights' } });
  expect(checks['basking_temp:warm:day:above']).toBeDefined();
  expect(checks['basking_temp:warm:night:above']).toBeDefined();
  expect(checks['basking_temp:warm:below']).toBeDefined();
  expect(checks.basking_probes).toHaveLength(2);
  expect(checks.schedule.status).toBe('available');
});

test('warm-up grace is applied only below the basking target', async () => {
  const baseline = { baskingProbes: [{ terrarium: 't', label: 'p' }],
    environment_targets: { temperature_basking: { min_c: 24, max_c: 28 } } };
  const input = fixture({ labels: ['p'], baseline, mutate(row) {
    const hour = new Date(row.timestamp).getUTCHours(), minute = new Date(row.timestamp).getUTCMinutes();
    row.readings.p.temp_c = hour === 8 && minute < 30 ? 20 : 26;
  } });
  let result = await rules.evaluateEnclosureTriage(input);
  expect(result.items.filter(item => item.tier === 2)).toHaveLength(0);
  for (const row of input.sensorHistory.rows) {
    const d = new Date(row.timestamp);
    row.readings.p.temp_c = d.getUTCHours() === 8 && d.getUTCMinutes() < 30 ? 32 : 26;
  }
  result = await rules.evaluateEnclosureTriage(input);
  expect(result.items.find(item => item.tier === 2)).toMatchObject({ direction: 'above', severity: 'material_acute' });
});
test('sustained low basking evidence carries warm-up details', async () => {
  const input = fixture({ labels: ['p'], values: { p: { temp: 20 } }, baseline: {
    baskingProbes: [{ terrarium: 't', label: 'p' }], environment_targets: { temperature_basking: { min_c: 24, max_c: 28 } } } });
  const result = await rules.evaluateEnclosureTriage(input);
  expect(result.items.find(item => item.tier === 2)).toMatchObject({ rank_group: '2b', direction: 'below',
    evidence: { warmup_grace_applied: true, schedule_source: 'legacy_main_lights' } });
});

test('a calibration lineage transition splits acute evidence', async () => {
  const input = fixture({ values: { ambient: { temp: 26 } },
    baseline: { schedules: {}, environment_targets: { humidity: { max_pct: 50 } } },
    mutate(row, index) {
      row.readings.ambient.humidity_pct = index >= 60 && index < 64 ? 70 : 50;
      row.readings.ambient.producer_id = index < 62 ? 'first' : 'second';
    } });
  const result = await rules.evaluateEnclosureTriage(input);
  expect(result.checks.humidity.above.acute_continuous_max_ms).toBeLessThan(45 * M);
});

test('schedule unavailable fails closed and evaluates unphased humidity', async () => {
  const input = fixture({ values: { ambient: { humidity: 90 } }, baseline: { schedules: {},
    baskingProbes: [{ terrarium: 't', label: 'missing' }], environment_targets: {
      temperature_day: { max_c: 20 }, humidity: { max_pct: 70 }, temperature_basking: { min_c: 25 } } } });
  const { items, checks } = await rules.evaluateEnclosureTriage(input);
  expect(checks.schedule).toMatchObject({ status: 'unavailable', reason: 'schedule_unavailable' });
  expect(checks.basking).toMatchObject({ status: 'unavailable', reason: 'schedule_unavailable' });
  expect(checks.temperature_day).toMatchObject({ status: 'unavailable', reason: 'schedule_unavailable' });
  expect(items.find(item => item.metric === 'humidity')).toMatchObject({ phase: 'all', rank_group: '2c' });
});
test('selected basking probe is not substituted as ambient', async () => {
  const input = fixture({ labels: ['ambient', 'bask'], config: { overviewSensor: { mode: 'named', selectedProbe: { terrarium: 't', label: 'bask' } } },
    baseline: { baskingProbes: [{ terrarium: 't', label: 'bask' }], environment_targets: { temperature_day: { max_c: 20 } } } });
  const { checks } = await rules.evaluateEnclosureTriage(input);
  expect(checks.temperature_day).toMatchObject({ status: 'unavailable', reason: 'selected_probe_is_basking' });
});

test('Buzz ownership suppresses telemetry fallback but not basking matching', async () => {
  const input = fixture({ baseline: { baskingProbes: [{ terrarium: 't', label: 'absent' }] } });
  input.latestSensors = null;
  input.buzzActive = true;
  input.buzzFullyCovering = true;
  const result = await rules.evaluateEnclosureTriage(input);
  expect(result.checks.sensor_source).toEqual({ status: 'available', basis: 'buzz' });
  expect(result.items).toHaveLength(0);
  expect(result.checks.basking_probes[0]).toMatchObject({ status: 'unknown', reason: 'live_inventory_unavailable' });
  input.buzzActive = false;
  input.buzzFullyCovering = false;
  expect((await rules.evaluateEnclosureTriage(input)).items.some(item => item.issue_type === 'sensor_source_unavailable')).toBe(true);
});
test.each(['live', 'cycling'].flatMap(mode => ['reading', 'timestamp', 'observed_at'].map(key => [mode, key])))('fleet review does not lend the %s clock (%s) to an undated sibling', async (mode, key) => {
  const input = fixture({ labels: ['canopy', 'floor'] });
  const latest = input.latestSensors;
  latest.mode = mode;
  const [first, second] = latest.probe_series;
  latest.readings = { [first.series_id]: { temp_c: 24 }, [second.series_id]: { humidity_pct: 43 } };
  if (key === 'reading') latest.readings[first.series_id].timestamp = latest.timestamp;
  else first[key] = latest.timestamp;
  expect(rules.evaluateLatestSensorFreshness(latest, { nowMs: NOW })).toMatchObject({ liveStatus: 'stale', staleProbeCount: 1 });
  const result = await rules.evaluateEnclosureTriage(input);
  expect(result.conditionStates[`ka04:t:sensor_stale:${second.recorded_label}`]).toBe('active');
  expect(result.conditionStates[`ka04:t:sensor_stale:${first.recorded_label}`]).toBe('resolved');
});
test('stale sensor, ambiguous probe and camera fault copy', async () => {
  const input = fixture({ labels: ['p', 'p'], baseline: { baskingProbes: [{ terrarium: 't', label: 'p' }] } });
  input.buzzActive = true;
  input.terrarium.has_camera = true;
  for (const [camera, type] of [[{ status: 'unavailable' }, 'camera_unavailable'], [{ status: 'missing' }, 'camera_missing'],
    [{ status: 'available', mtimeMs: NOW - 86400001 }, 'camera_stale']]) {
    input.camera = camera;
    const { items } = await rules.evaluateEnclosureTriage(input);
    expect(items).toEqual(expect.arrayContaining([expect.objectContaining({ issue_type: type, rank_group: '1c' }),
      expect.objectContaining({ issue_type: 'basking_probe_ambiguous', rank_group: '1b' })]));
  }
  input.buzzActive = false;
  input.latestSensors.timestamp = new Date(NOW - 1800001).toISOString();
  expect((await rules.evaluateEnclosureTriage(input)).items.some(item => item.issue_type === 'sensor_stale')).toBe(true);
});
test('Buzz filters muted and settled episodes', () => {
  const base = { monitoring: true, coverage: 'active', mutes: [{ rule: 'muted' }], episodes: [
    { id: 'hub', kind: 'hub', rule: 'hub', recoveredAt: null, retiredAt: null, reviewedAt: null },
    { id: 'mute', kind: 'probe', rule: 'muted', recoveredAt: null, retiredAt: null },
    { id: 'past', kind: 'probe', rule: 'past', recoveredAt: 1, retiredAt: null }
  ] };
  const result = rules.projectBuzzEpisodes(base);
  expect(result.coveredHub).toBe(true);
  expect(result.items.map(item => item.issue_key)).toEqual(['buzz:hub']);
});

test('resurface decisions preserve reviewed state and detect changes', () => {
  const item = { metric: 'temperature', severity: 'sustained', condition_key: 'c', target_key: 't', probe_set: ['p'],
    evidence: { peak_exceedance: 2, out_share_pct: 30 } };
  const snapshot = { severity: 'sustained', condition_key: 'c', target_key: 't', probe_set: ['p'], peak_exceedance: 2, out_share_pct: 30 };
  const decision = old => rules.reSurfaceDecision(item, { cleared_at: null, snapshot: { ...snapshot, ...old } });
  expect(decision({}).reviewed).toBe(true);
  for (const key of ['condition_key', 'target_key', 'probe_set']) expect(decision({ [key]: 'other' }).reason).toBe('condition_changed');
  expect(decision({ peak_exceedance: 1 }).reason).toBe('material_worsening');
  expect(decision({ out_share_pct: 10 }).reason).toBe('material_worsening');
  expect(rules.reSurfaceDecision({ ...item, metric: 'humidity', evidence: { peak_exceedance: 7 } },
    { cleared_at: null, snapshot }).reason).toBe('material_worsening');
});
test('full demo envelope has coherent counts and source', () => {
  const snapshot = buildDemoFleetReviewSnapshot({ now: () => NOW });
  expect(snapshot).toMatchObject({ contract_version: 'fleet-review-v1', calibration_version: rules.CALIBRATION_VERSION,
    window: { duration_ms: rules.EVALUATION_WINDOW_MS }, counts: { total_active: 2, tier1_active: 1, tier2_active: 1 },
    reviewed_items: [], restored_mode: false });
  expect(snapshot.items.every(item => item.source === 'ka04')).toBe(true);
  expect(snapshot.items[1].rank_group).toBe('2b');
});

test('ambient mean keeps a supported probe during another probe gap and excludes basking', async () => {
  const input = fixture({ labels: ['a', 'b', 'bask'], values: { a: { temp: 30 }, b: { temp: 30 }, bask: { temp: 10 } },
    config: { overviewSensor: { mode: 'mean', selectedProbe: null, meanProbes: ['a', 'b', 'bask'].map(label => ({ terrarium: 't', label })) } },
    baseline: { baskingProbes: [{ terrarium: 't', label: 'bask' }], environment_targets: { temperature_day: { max_c: 25 } } },
    mutate(row, index) { if (index > 55 && index < 65) row.readings.b.fault = true; } });
  const result = await rules.evaluateEnclosureTriage(input);
  expect(result.checks.ambient_cohort.probes.map(probe => probe.recorded_label)).toEqual(['a', 'b']);
  expect(result.items.find(item => item.issue_type === 'ambient_temperature')).toMatchObject({ rank_group: '2a', direction: 'above' });
  expect(result.checks.temperature_day.supported_ms).toBeGreaterThan(10 * 60 * M);
});

test.each([
  ['heater', row => { row.heater_active = true; }],
  ['fault', row => { row.readings.ambient.fault = true; }],
  ['unit', row => { row.readings.ambient.units = { temp_c: 'F' }; }],
  ['calibration', row => { row.readings.ambient.calibration_available = false; }],
  ['physical bound', row => { row.readings.ambient.temp_c = 100; }]
])('canonical %s exclusions block unsupported values', async (_name, exclude) => {
  const input = fixture({ baseline: { environment_targets: { temperature_day: { max_c: 20 } } },
    mutate(row) { exclude(row); } });
  const result = await rules.evaluateEnclosureTriage(input);
  expect(result.checks.temperature_day.status).toBe('insufficient_coverage');
  expect(result.items.filter(item => item.tier === 2)).toEqual([]);
});

test('ranking and utf8 tie breaks are deterministic', () => {
  const make = (group, severity, name = 'A', id = 't', key = 'k') => ({
    tier: Number(group[0]), rank_group: group, severity, enclosure_name: name, terrarium_id: id, issue_key: key
  });
  const values = ['2c', '2b', '1b', '2a', '1c', '1a'].map(group => make(group, 'source_fault'));
  expect(rules.rankFleetItems(values).map(item => item.rank_group)).toEqual(['1a', '1b', '1c', '2a', '2b', '2c']);
  const ranked = rules.rankFleetItems([make('2a', 'sustained', 'A', 't', 'z'), make('2a', 'material_acute', 'Z'),
    make('2a', 'sustained', 'A', 't', 'a'), make('2a', 'sustained', 'B')]);
  expect(ranked.map(item => item.issue_key)).toEqual(['k', 'a', 'z', 'k']);
});

test('demo snapshot supplies independent clock and timezone defaults', () => {
  const before = Date.now();
  const defaults = buildDemoFleetReviewSnapshot();
  expect(Date.parse(defaults.generated_at)).toBeGreaterThanOrEqual(before);
  expect(defaults.timezone).toBe('Etc/UTC');
  expect(buildDemoFleetReviewSnapshot({ timezone: 'America/Sao_Paulo' }).timezone).toBe('America/Sao_Paulo');
  expect(buildDemoFleetReviewSnapshot({ now: () => NOW }).generated_at).toBe(new Date(NOW).toISOString());
});

test.each([
  [{ humidity_day: { min_pct: 40 }, humidity_night: { min_pct: 40 } }, false, ['humidity']],
  [{ humidity_day: {}, humidity_night: {} }, true, []],
  [{ humidity_day: { min_pct: 40 }, humidity_night: { max_pct: 60 } }, true, ['humidity_day', 'humidity_night']],
  [{ humidity_day: { min_pct: 40 }, humidity_night: { max_pct: 60 }, humidity: { max_pct: 70 } }, false, ['humidity_day', 'humidity_night']],
  [{ humidity_day: { min_pct: 40 }, humidity: { max_pct: 70 } }, true, ['humidity_day', 'humidity_night']],
  [{ humidity_day: { min_pct: 40 }, humidity_night: { min_pct: null, max_pct: null }, humidity: { min_pct: 40 } }, true, ['humidity_day']]
])('humidity target selection %j schedule %s', async (targets, scheduled, expected) => {
  const input = fixture({ baseline: { environment_targets: targets, ...(scheduled ? {} : { schedules: {} }) } });
  const { checks } = await rules.evaluateEnclosureTriage(input);
  for (const key of ['humidity', 'humidity_day', 'humidity_night']) {
    if (expected.includes(key)) expect(checks[key]).toBeDefined();
    else expect(checks[key]).toBeUndefined();
  }
});

test.each([['day', 'night'], ['night', 'day']])('a cleared %s target cannot turn a %s band into all-day humidity', async (cleared, saved) => {
  const band = { min_pct: 0, max_pct: 75 };
  const environment_targets = { humidity: band, [`humidity_${cleared}`]: null, [`humidity_${saved}`]: band };
  const input = fixture({ values: { ambient: { humidity: 95 } }, baseline: { environment_targets } });
  const { checks, items } = await rules.evaluateEnclosureTriage(input);
  expect(checks.humidity).toBeUndefined();
  expect(checks[`humidity_${cleared}`]).toBeUndefined();
  expect(checks[`humidity_${saved}`].status).toBe('available');
  expect(items.filter(item => item.metric === 'humidity')).toEqual([expect.objectContaining({ phase: saved, target_band: band })]);
  const noSchedule = fixture({ values: { ambient: { humidity: 95 } }, baseline: { environment_targets, schedules: {} } });
  const result = await rules.evaluateEnclosureTriage(noSchedule);
  expect(result.checks[`humidity_${saved}`]).toMatchObject({ reason: 'schedule_unavailable' });
  expect(result.items.filter(item => item.metric === 'humidity')).toEqual([]);
});

test('fingerprints normalize optional and rounded evidence', () => {
  const payload = { calibration_version: 'other', issue_key: 'x', issue_type: 'test', severity: 'sustained',
    target_band: { max: 2, min: 1 }, probe_set: [{ label: 'p', terrarium: 't' }], peak_exceedance: 1.24, out_share_pct: 20.3 };
  expect(rules.computeEvidenceFingerprint(payload)).toBe(rules.computeEvidenceFingerprint({
    ...payload, peak_exceedance: 1.2, out_share_pct: 20, target_band: { min: 1, max: 2 }
  }));
  expect(rules.computeEvidenceFingerprint({ evidence: { peak_exceedance: NaN, out_share_pct: Infinity } }))
    .toMatch(/^[a-f0-9]{64}$/);
});

test('Buzz projection tolerates missing optional source information and names mapped enclosures', () => {
  expect(rules.isBuzzActive(null)).toBe(false);
  expect(rules.isBuzzActive({ monitoring: true, coverage: 'unknown' })).toBe(false);
  expect(rules.isBuzzActive({ monitoring: true, coverage: 'unconfigured' })).toBe(false);
  expect(rules.projectBuzzEpisodes({ monitoring: true, coverage: 'active' }).items).toEqual([]);
  const episode = { id: 'p', kind: 'probe', recoveredAt: null, retiredAt: null, reviewedAt: 1, reviewedBy: 'k' };
  const absent = rules.projectBuzzEpisodes({ monitoring: true, coverage: 'active', episodes: [episode] });
  expect(absent.items[0]).toMatchObject({ enclosure_name: 'Enclosure', terrarium_id: null, reviewed: true });
  const snapshot = { monitoring: true, coverage: 'active', episodes: [{ ...episode, source: { terrarium: 't', label: 'a' } },
    { ...episode, id: 'retired', retiredAt: 1 }] };
  expect(rules.projectBuzzEpisodes(snapshot, new Map([['t', { name: 'Named' }]])).items[0].enclosure_name).toBe('Named');
});

test('empty and malformed segments do not become supported evidence', () => {
  expect(evaluate({ segments: null }).status).toBe('insufficient_coverage');
  expect(evaluate({ phaseIntervals: null }).status).toBe('insufficient_coverage');
  expect(evaluate({ segments: [{ start_ms: 0, end_ms: 120 * M, value: NaN },
    { start_ms: 200 * M, end_ms: 201 * M, value: 30 }] }).supported_ms).toBe(0);
  expect(evaluate({ targetMin: null, directionFilter: 'below' }).below).toBeNull();
  expect(evaluate({ targetMax: null, directionFilter: 'above' }).above).toBeNull();
  const sorted = evaluate({ segments: [{ start_ms: 0, end_ms: 60 * M, value: 27 },
    { start_ms: 0, end_ms: 30 * M, value: 27 }], expectedPhaseMs: 60 * M });
  expect(sorted.status).toBe('available');
  const shortShare = evaluate({ segments: [{ start_ms: 0, end_ms: 90 * M, value: 27 },
    { start_ms: 90 * M, end_ms: 1000 * M, value: 26 }], phaseIntervals: [{ start_ms: 0, end_ms: 1000 * M }],
  expectedPhaseMs: 1000 * M });
  expect(shortShare.above.severity).toBeNull();
});

test('resurfacing handles missing evidence and snapshots', () => {
  expect(rules.reSurfaceDecision({ metric: 'temperature' }, { cleared_at: null })).toEqual({ resurface: false, reviewed: true, reason: null });
  expect(rules.reSurfaceDecision({ metric: 'temperature', evidence: { peak_exceedance: 1 } },
    { cleared_at: null, snapshot: {} }).reason).toBe('material_worsening');
  expect(rules.reSurfaceDecision({ metric: 'humidity', evidence: { out_share_pct: 20 } },
    { cleared_at: null, snapshot: {} }).reason).toBe('material_worsening');
  const missing = [{ tier: 1, rank_group: '1a', severity: 'unknown' }, { tier: 1, rank_group: '1a', severity: 'unknown' }];
  expect(rules.rankFleetItems(missing)).toHaveLength(2);
});

test('sensor freshness recomputes age from reading, descriptor, observation and source timestamps', async () => {
  const now = new Date(NOW).toISOString(), old = new Date(NOW - 31 * M).toISOString();
  const input = fixture();
  input.terrarium = { terrarium_id: 't', has_camera: true };
  input.latestSensors = { timestamp: old, probe_series: [
    { series_id: 'reading', name: 'Reading' },
    { series_id: 'timestamp', label: 'Timestamp', timestamp: now },
    { series_id: 'observed', label: 'Observed', observed_at: now },
    { series_id: 'source', label: 'Source' },
    { series_id: 'precomputed', label: 'Precomputed', freshness: 'fresh' },
    { series_id: 'reference', role: 'reference' }
  ], readings: {
    reading: { timestamp: now, temp_c: 22 },
    timestamp: { temp_c: 22 },
    observed: { temp_c: 22 },
    source: { temp_c: 22 },
    precomputed: { temp_c: 22 }
  } };
  input.camera = { status: 'available', mtimeMs: NOW - 86400000 };
  const result = await rules.evaluateEnclosureTriage(input);
  expect(result.checks.camera.status).toBe('available');
  expect(result.items.map(item => item.probe_label)).toEqual(['Source', 'Precomputed']);
  input.latestSensors = { status: 'unavailable' };
  input.camera = { status: 'stale' };
  const failed = await rules.evaluateEnclosureTriage(input);
  expect(failed.items.map(item => item.issue_type)).toEqual(['sensor_source_unavailable', 'camera_stale']);
});

test('history envelope accepts numeric and alternate timestamps, probes and lineage aliases', async () => {
  const input = fixture({ baseline: { environment_targets: { temperature_day: { min_c: 23, max_c: 24 } } } });
  input.terrarium = { terrarium_id: 't', has_camera: true };
  input.camera = { status: 'available' };
  const history = input.sensorHistory;
  history.rows = history.rows.map((row, i) => {
    const timestamp = Date.parse(row.timestamp);
    const reading = { ...row.readings.ambient, _lineage: { temperature: { producer_id: i < 60 ? 'a' : 'b',
      calibration_revision_id: 'rev' } } };
    return i % 2 ? { ts: timestamp, probes: { ambient: reading } } :
      { observed_at_utc: new Date(timestamp).toISOString(), probes: { ambient: reading } };
  });
  history.rows.unshift(null, 'bad', { timestamp: new Date(NOW).toISOString() });
  input.sensorHistory = { terrariumHistory: history };
  input.timezone = undefined;
  const result = await rules.evaluateEnclosureTriage(input);
  expect(result.checks.temperature_day.status).toBe('available');
  expect(result.items.find(item => item.metric === 'temperature')).toMatchObject({ terrarium_id: 't', direction: 'below' });
});

test.each([
  ['row reference', row => { row.role = 'reference'; }],
  ['reading reference', row => { row.readings.ambient.role = 'reference'; }],
  ['row metadata', row => { row.metadata_status = 'unmapped'; }],
  ['reading metadata', row => { row.readings.ambient.metadata_status = 'ambiguous'; }],
  ['reading heater', row => { row.readings.ambient.heater_active = true; }],
  ['row string fault', row => { row.fault = 'fault'; }],
  ['row numeric fault code', row => { row.fault_code = 7; }],
  ['reading string fault', row => { row.readings.ambient.fault = 'fault'; }],
  ['reading numeric fault code', row => { row.readings.ambient.fault_code = 3; }],
  ['reported fault', row => { row.readings.ambient.fault_reported = true; }],
  ['lineage conflict', row => { row.readings.ambient._lineage = { temperature: { conflict: true } }; }],
  ['lineage unavailable', row => { row.readings.ambient._lineage = { temp_c: { available: false } }; }],
  ['calibration conflict', row => { row.readings.ambient.calibration_conflict = true; }],
  ['identity ambiguous', row => { row.readings.ambient.identity_ambiguous = true; }],
  ['empty calibration revision', row => { row.readings.ambient.calibration_revision_id = ''; }],
  ['non-string calibration revision', row => { row.readings.ambient.calibration_revision_id = 1; }],
  ['row units', row => { row.units = { temp_c: 'F' }; }],
  ['non-numeric value', row => { row.readings.ambient.temp_c = 'hot'; }],
  ['non-finite value', row => { row.readings.ambient.temp_c = NaN; }],
  ['below physical bound', row => { row.readings.ambient.temp_c = -41; }]
])('excludes %s from ambient evidence', async (_name, change) => {
  const input = fixture({ baseline: { environment_targets: { temperature_day: { max_c: 20 } } }, mutate: change });
  const { checks, items } = await rules.evaluateEnclosureTriage(input);
  expect(checks.temperature_day.status).toBe('insufficient_coverage');
  expect(items.filter(item => item.tier === 2)).toEqual([]);
});

test('fallback descriptors and source states do not invent target alarms', async () => {
  const missing = await rules.evaluateEnclosureTriage({ terrarium: { terrarium_id: 't' }, nowMs: NOW });
  expect(missing.items).toEqual([expect.objectContaining({ issue_type: 'sensor_source_unavailable', enclosure_name: 't' })]);
  const input = fixture({ baseline: { targets: { humidity: { min_pct: 60 } }, schedules: {} } });
  input.sensorHistory = { rows: input.sensorHistory.rows };
  input.latestSensors = { timestamp: new Date(NOW).toISOString(), probe_series: [{ series_id: 'ambient', recorded_label: 'ambient' }], readings: { ambient: { temp_c: 22, humidity_pct: 50 } } };
  const result = await rules.evaluateEnclosureTriage(input);
  expect(result.items).toEqual(expect.arrayContaining([expect.objectContaining({ metric: 'humidity', direction: 'below' })]));
});

test('instrumentation gaps and missing readings do not bridge supported intervals', async () => {
  const input = fixture({ baseline: { environment_targets: { temperature_day: { max_c: 20 } } },
    mutate(row, index) {
      if (index === 60) row.instrumentation_gap = { reason: 'source_gap' };
      if (index === 62) delete row.readings.ambient;
      if (index === 64) row.readings.ambient.temp_c = null;
    } });
  const result = await rules.evaluateEnclosureTriage(input);
  expect(result.checks.temperature_day.status).toBe('available');
  expect(result.checks.temperature_day.supported_ms).toBeLessThan(12 * 60 * M);
});

test('Buzz uses affected probe pairs and suppresses grouped and history-only episodes', () => {
  const open = { recoveredAt: null, retiredAt: null, reviewedAt: null, reviewedBy: null, openedAt: 1, revision: 1 };
  const probe = { ...open, id: 'probe', kind: 'probe', rule: 'p', source: 'terra / Probe A',
    affected: [{ terrarium: 'terra', label: 'Probe A' }, { terrarium: 'other', label: 'Probe B' }] };
  const standalone = rules.projectBuzzEpisodes({ monitoring: true, coverage: 'full', episodes: [probe], mutes: [] },
    new Map([['terra', { name: 'Terrarium A' }]]));
  expect(standalone.items[0]).toMatchObject({ terrarium_id: 'terra', enclosure_name: 'Terrarium A', probe_label: 'Probe A' });
  expect(standalone.items[0].summary).toContain('Probe A');
  expect(standalone.coveredProbes).toEqual(new Set(['terra\0Probe A', 'other\0Probe B']));
  const hub = { ...open, id: 'hub', kind: 'hub', rule: 'h', source: 'Sensor hub', affected: probe.affected };
  const projected = rules.projectBuzzEpisodes({ monitoring: true, coverage: 'full', mutes: [], episodes: [
    hub, { ...probe, grouped: true }, { ...probe, id: 'historical', historyOnly: true }
  ] });
  expect(projected.items).toHaveLength(1);
  expect(projected.items[0]).toMatchObject({ issue_key: 'buzz:hub', terrarium_id: null, probe_label: null, enclosure_name: 'Sensor hub' });
  expect(projected.coveredHub).toBe(true);
  expect(projected.coveredProbes).toEqual(new Set(['terra\0Probe A', 'other\0Probe B']));
});

test('reference enclosures are excluded before all live and target checks', async () => {
  const result = await rules.evaluateEnclosureTriage({
    terrarium: { id: 'ref', role: 'reference', has_camera: true }, nowMs: NOW,
    latestSensors: null, camera: { status: 'missing' },
    baseline: { baskingProbes: [{ terrarium: 'ref', label: 'missing' }] }
  });
  expect(result).toEqual({ items: [], checks: { enclosure: { status: 'not_measured', reason: 'reference' } }, conditionStates: {}, evaluatedDomains: [], terrariumId: 'ref' });
});

test.each([
  { probe_series: [], timestamp: null },
  { probes: { invalid: true }, timestamp: null },
  { probe_series: [null, { role: 'reference' }], timestamp: null }
])('unusable live probe descriptors report an unavailable source', async latestSensors => {
  const input = fixture();
  input.latestSensors = latestSensors;
  const { items, checks } = await rules.evaluateEnclosureTriage(input);
  expect(checks.sensor_source).toEqual({ status: 'unavailable', basis: 'telemetry_freshness' });
  expect(items).toEqual([expect.objectContaining({ issue_type: 'sensor_source_unavailable', rank_group: '1a' })]);
});

test.each([
  ['temperature', 1.4, 0.4],
  ['humidity', 5.4, 0.4]
])('floating-point worsening boundary for %s', (metric, peak, prior) => {
  const result = rules.reSurfaceDecision({ metric, evidence: { peak_exceedance: peak } },
    { cleared_at: null, snapshot: { peak_exceedance: prior } });
  expect(result.reason).toBe('material_worsening');
});

test('floating-point out-share worsening boundary', () => {
  const result = rules.reSurfaceDecision({ metric: 'humidity', evidence: { out_share_pct: 20.1 } },
    { cleared_at: null, snapshot: { out_share_pct: 0.1 } });
  expect(result.reason).toBe('material_worsening');
});

test('stableIssueKey bounds very long prefixes, labels, and suffixes to 160 chars', () => {
  const key = rules.stableIssueKey('ka04:' + 'x'.repeat(120) + ':', 'L'.repeat(200), ':above');
  expect(key.length).toBeLessThanOrEqual(160);
  expect(rules.stableIssueKey('ka04:t:', 'short')).toBe('ka04:t:short');
});

test('Buzz partial/stale coverage dedupes covered hub and probes while checking uncovered probes', async () => {
  expect(rules.isBuzzFullyCovering({ monitoring: true, coverage: 'available', checkedAt: NOW - 5 * M }, NOW)).toBe(true);
  expect(rules.isBuzzFullyCovering({ monitoring: true, coverage: 'available', checkedAt: NOW - 11 * M }, NOW)).toBe(false);
  expect(rules.isBuzzFullyCovering({ monitoring: true, coverage: 'partial', checkedAt: NOW }, NOW)).toBe(false);
  const old = new Date(NOW - 31 * M).toISOString();
  const input = fixture({ labels: ['covered', 'uncovered'] });
  input.latestSensors.timestamp = old;
  input.latestSensors.readings.covered.timestamp = old;
  input.latestSensors.readings.uncovered.timestamp = null;
  input.buzzActive = true;
  input.buzzFullyCovering = false;
  input.buzzCoveredProbes = new Set(['t\0covered']);
  const partial = await rules.evaluateEnclosureTriage(input);
  expect(partial.items.map(i => i.probe_label)).toEqual(['uncovered']);
  input.latestSensors = null;
  input.buzzCoveredHub = true;
  const hubOut = await rules.evaluateEnclosureTriage(input);
  expect(hubOut.items.filter(i => i.issue_type === 'sensor_source_unavailable')).toHaveLength(0);
});

test('basking reference and metadata_unavailable emit tier-1 faults and restored mode uses history', async () => {
  const input = fixture({ labels: ['ambient', 'refp', 'badm'],
    baseline: { baskingProbes: [{ terrarium: 't', label: 'refp' }, { terrarium: 't', label: 'badm' }] } });
  input.latestSensors.probe_series[1].role = 'reference';
  input.latestSensors.probe_series[2].metadata_status = 'unmapped';
  const live = await rules.evaluateEnclosureTriage(input);
  expect(live.items.filter(i => i.issue_type === 'basking_probe_unavailable')).toHaveLength(2);
  input.restoredMode = true;
  input.latestSensors = null;
  input.sensorHistory.probe_series[1].role = 'reference';
  input.sensorHistory.probe_series[2].metadata_status = 'unmapped';
  const restored = await rules.evaluateEnclosureTriage(input);
  expect(restored.checks.sensor_source.status).toBe('historical');
  expect(restored.checks.basking_probes).toHaveLength(2);
});

test('Buzz Track 3 projects history_delivery and camera episodes cleanly and suppresses duplicate camera staleness', async () => {
  const open = { recoveredAt: null, retiredAt: null, reviewedAt: null, reviewedBy: null, openedAt: 100, revision: 1 };
  const deliveryEp = {
    ...open, id: 'deliv-1', kind: 'history_delivery', rule: 'r-deliv', source: 'Sensor hub',
    affected: [{ terrarium: 't', label: 'ambient' }]
  };
  const cameraEp = {
    ...open, id: 'cam-1', kind: 'camera', rule: 'r-cam', source: 't / Camera (t)',
    affected: [{ terrarium: 't', label: 'Camera (t)' }]
  };
  const mutedCamEp = {
    ...open, id: 'cam-muted', kind: 'camera', rule: 'r-muted', source: 'u / Camera (u)',
    affected: [{ terrarium: 'u', label: 'Camera (u)' }]
  };
  const projected = rules.projectBuzzEpisodes({
    monitoring: true, coverage: 'available', checkedAt: NOW,
    domains: { sensors: 'available', historyDelivery: 'available', cameras: 'partial' },
    episodes: [deliveryEp, cameraEp, mutedCamEp],
    mutes: [{ rule: 'r-muted' }]
  }, new Map([['t', { name: 'Fern House' }], ['u', { name: 'Cloud Room' }]]));

  expect(projected.coveredHub).toBe(false);
  expect(projected.coveredProbes.size).toBe(0);
  expect(projected.coveredCameras).toEqual(new Set(['t', 'u']));
  expect(projected.mutedActiveCount).toBe(1);
  expect(projected.items).toEqual([
    expect.objectContaining({
      issue_key: 'buzz:deliv-1', rank_group: '1a', issue_type: 'buzz_history_delivery_stalled',
      domain: 'sensor_source', terrarium_id: null, probe_label: null, enclosure_name: 'Sensor hub'
    }),
    expect.objectContaining({
      issue_key: 'buzz:cam-1', rank_group: '1c', issue_type: 'buzz_camera_frames_missing',
      domain: 'camera', terrarium_id: 't', probe_label: null, enclosure_name: 'Fern House'
    })
  ]);

  // Sensor coverage uses domains.sensors when present so a partial camera domain never degrades sensor coverage.
  expect(rules.isBuzzFullyCovering({
    monitoring: true, coverage: 'partial', checkedAt: NOW,
    domains: { sensors: 'available', historyDelivery: 'available', cameras: 'partial' }
  }, NOW)).toBe(true);
  expect(rules.isBuzzCameraCovered({
    monitoring: true, coverage: 'partial', checkedAt: NOW, assessedCameras: ['v']
  }, NOW, 'v', new Set())).toBe(true);
  expect(rules.isBuzzCameraCovered({ monitoring: false, checkedAt: NOW, assessedCameras: ['v'] }, NOW, 'v', new Set(['t']))).toBe(false);
  expect(rules.isBuzzCameraCovered({ monitoring: false, checkedAt: NOW, assessedCameras: ['v'] }, NOW, 't', new Set(['t']))).toBe(true);

  // When Buzz covers a camera, KA-04 suppresses camera_stale and camera_missing and excludes camera from evaluatedDomains.
  const input = fixture();
  input.terrarium = { id: 't', name: 'Fern House', has_camera: true };
  input.camera = { status: 'stale', mtimeMs: NOW - 2 * 86400000 };
  input.buzzCameraCovered = true;
  const suppressed = await rules.evaluateEnclosureTriage(input);
  expect(suppressed.checks.camera).toEqual({ status: 'available', basis: 'buzz' });
  expect(suppressed.conditionStates['ka04:t:camera_stale']).toBe('unknown');
  expect(suppressed.conditionStates['ka04:t:camera_missing']).toBe('unknown');
  expect(suppressed.items.some(item => item.issue_type.startsWith('camera_'))).toBe(false);
  expect(suppressed.evaluatedDomains).not.toContain('camera');

  // Archive infrastructure faults (camera_unavailable) still surface honestly.
  input.camera = { status: 'unavailable' };
  const brokenArchive = await rules.evaluateEnclosureTriage(input);
  expect(brokenArchive.checks.camera).toEqual({ status: 'camera_unavailable' });
  expect(brokenArchive.items.some(item => item.issue_type === 'camera_unavailable')).toBe(true);
});

test('dense history O(N) cohort sweep and AbortSignal cancellation', async () => {
  const controller = new AbortController();
  const input = fixture({ labels: ['a', 'b'], values: { a: { temp: 30 }, b: { temp: 30 } },
    config: { overviewSensor: { mode: 'mean', selectedProbe: null, meanProbes: ['a', 'b'].map(label => ({ terrarium: 't', label })) } },
    baseline: { environment_targets: { temperature_day: { max_c: 25 } } } });
  let yields = 0;
  input.yieldEventLoop = async () => { yields += 1; };
  input.signal = controller.signal;
  const ok = await rules.evaluateEnclosureTriage(input);
  expect(ok.items.some(i => i.issue_type === 'ambient_temperature')).toBe(true);
  expect(yields).toBeGreaterThan(0);
  controller.abort();
  await expect(rules.evaluateEnclosureTriage(input)).rejects.toThrow();
});

test('parent telemetry metadata and cycling pre-heater readings affect freshness', async () => {
  const input = fixture();
  const state = async () => (await rules.evaluateEnclosureTriage(input)).conditionStates['ka04:t:sensor_stale:ambient'];
  for (const metadata of [{ fault: true }, { fault_code: 1 }, { units: { temp_c: 'F', humidity_pct: 'F' } },
    { role: 'reference' }, { metadata_status: 'unmapped' }, { heater_active: true }]) {
    const original = input.latestSensors;
    input.latestSensors = { ...original, ...metadata };
    expect(await state()).toBe('active');
    input.latestSensors = original;
  }
  input.latestSensors.mode = 'cycling';
  input.latestSensors.heater_active = true;
  expect(await state()).toBe('resolved');
  input.latestSensors.readings.ambient.fault = true;
  expect(await state()).toBe('active');
});

test('automatic selection fails closed for duplicates and missing live inventory', async () => {
  const input = fixture({ labels: ['a', 'b'] });
  input.latestSensors.probe_series = [descriptor('a'), descriptor('a'), descriptor('b')];
  expect((await rules.evaluateEnclosureTriage(input)).checks.ambient_cohort).toMatchObject({
    status: 'unavailable', reason: 'ambiguous_probe', excluded: [{ terrarium: 't', label: 'a', reason: 'ambiguous_probe' }]
  });
  input.latestSensors = null;
  expect((await rules.evaluateEnclosureTriage(input)).checks.ambient_cohort.reason).toBe('live_inventory_unavailable');
  input.config.overviewSensor = { mode: 'named', selectedProbe: { terrarium: 't', label: 'a' } };
  expect((await rules.evaluateEnclosureTriage(input)).checks.ambient_cohort.probes).toEqual([descriptor('a')]);
  input.latestSensors = { probe_series: [descriptor('a'), descriptor('b')] };
  input.sensorHistory.probe_series = [descriptor('a'), descriptor('a'), descriptor('b')];
  expect((await rules.evaluateEnclosureTriage(input)).checks.ambient_cohort.reason).toBe('ambiguous_probe');
});

test('missing basking history marks all emitted keys unknown', async () => {
  const input = fixture({ labels: ['ambient'], baseline: { baskingProbes: [{ terrarium: 't', label: 'missing' }],
    environment_targets: { temperature_basking: { min_c: 20, max_c: 30 } } } });
  const { conditionStates } = await rules.evaluateEnclosureTriage(input);
  for (const suffix of ['day:above', 'night:above', 'all:above', 'below']) {
    expect(conditionStates[`ka04:t:basking_temp:missing:${suffix}`]).toBe('unknown');
  }
});

test('unphased humidity disappearance clears and recurs without a schedule', async () => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), crypto = require('node:crypto');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-domain-'));
  try {
    const store = require('../lib/fleet-review-store').createFleetReviewStore({ fs, path, crypto, notesDir: dir });
    const input = fixture({ values: { ambient: { humidity: 90 } }, baseline: { schedules: {},
      environment_targets: { humidity: { max_pct: 70 } } } });
    const first = await rules.evaluateEnclosureTriage(input), item = first.items.find(value => value.metric === 'humidity');
    expect(item.domain).toBe('climate_unphased');
    const metadata = { terrarium_id: 't', domain: item.domain };
    store.reconcileConditions(first.conditionStates, { metaByKey: { [item.issue_key]: metadata }, at: 1 });
    store.recordReview({ issueKey: item.issue_key, evidenceFingerprint: item.evidence_fingerprint, actor: 'k', snapshot: {}, ...metadata, at: 2 });
    delete input.baseline.environment_targets.humidity;
    const removed = await rules.evaluateEnclosureTriage(input);
    expect(removed.evaluatedDomains).toContain('climate_unphased');
    const cleared = store.reconcileConditions(removed.conditionStates, { evaluatedDomainsByTerrarium: { t: removed.evaluatedDomains }, at: 3 }).state;
    expect(cleared.entries[item.issue_key].cleared_at).toBe(3);
    input.baseline.environment_targets.humidity = { max_pct: 70 };
    const recurring = await rules.evaluateEnclosureTriage(input);
    store.reconcileConditions(recurring.conditionStates, { at: 4 });
    expect(store.readState().occurrences[item.issue_key].generation).toBe(2);
    expect(rules.reSurfaceDecision(item, store.readState().entries[item.issue_key]).reason).toBe('recurrence');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('dense 2500-row multi-probe evaluation aborts on its second yield', async () => {
  const controller = new AbortController();
  const input = fixture({ labels: ['a', 'b'], config: { overviewSensor: { mode: 'mean', selectedProbe: null,
    meanProbes: ['a', 'b'].map(label => ({ terrarium: 't', label })) } },
  baseline: { environment_targets: { temperature_day: { max_c: 20 } } } });
  input.sensorHistory.rows = Array.from({ length: 2500 }, (_, index) => ({
    timestamp: new Date(NOW - (2499 - index) * M).toISOString(),
    readings: { a: { temp_c: 22 }, b: { temp_c: 23 } }
  }));
  let yields = 0;
  input.signal = controller.signal;
  input.yieldEventLoop = async () => { if (++yields === 2) controller.abort(); };
  await expect(rules.evaluateEnclosureTriage(input)).rejects.toMatchObject({ code: 'FLEET_REVIEW_CANCELLED' });
  expect(yields).toBeGreaterThanOrEqual(2);
  expect(yields).toBeLessThan(10);
});

test('outer sensorHistory.metadata.available=false fails closed even when inner rows exist', async () => {
  const input = fixture({ labels: ['ambient', 'hot'], values: { ambient: { temp: 30 }, hot: { temp: 36 } },
    baseline: { baskingProbes: [{ terrarium: 't', label: 'hot' }],
      environment_targets: { temperature_day: { max_c: 25 }, temperature_basking: { min_c: 26, max_c: 30 } } } });
  input.sensorHistory = { metadata: { available: false }, terrariumHistory: input.sensorHistory };
  const result = await rules.evaluateEnclosureTriage(input);
  expect(result.items.filter(item => item.tier === 2)).toEqual([]);
  expect(result.checks.temperature_day).toMatchObject({ status: 'unavailable', reason: 'history_unavailable' });
  expect(result.checks['basking_temp:hot']).toMatchObject({ status: 'unavailable', reason: 'history_unavailable' });
  expect(result.evaluatedDomains).not.toContain('climate_phased');
  expect(result.evaluatedDomains).not.toContain('climate_basking_phased');
});

test('basking-only enclosure clears reviewed basking alarm on target removal and recurs on reinstatement', async () => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), crypto = require('node:crypto');
  const { createFleetReviewStore } = require('../lib/fleet-review-store');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-basking-only-'));
  try {
    fs.chmodSync(dir, 0o700);
    const store = createFleetReviewStore({ fs, path, crypto, notesDir: dir, now: () => 1 });
    const input = fixture({ labels: ['hot'], values: { hot: { temp: 35 } },
      baseline: { baskingProbes: [{ terrarium: 't', label: 'hot' }],
        environment_targets: { temperature_basking: { min_c: 26, max_c: 30 } } } });
    const active = await rules.evaluateEnclosureTriage(input);
    expect(active.checks.ambient_cohort).toMatchObject({ status: 'unavailable', reason: 'no_ambient_probes' });
    expect(active.evaluatedDomains).toContain('climate_basking_phased');
    const item = active.items.find(row => row.issue_type === 'basking_temperature' && row.phase === 'day');
    expect(item.domain).toBe('climate_basking_phased');
    store.reconcileConditions(active.conditionStates, { evaluatedDomainsByTerrarium: { t: active.evaluatedDomains },
      metaByKey: { [item.issue_key]: { terrarium_id: 't', domain: item.domain } }, at: 1 });
    store.recordReview({ issueKey: item.issue_key, evidenceFingerprint: item.evidence_fingerprint,
      actor: 'keeper', snapshot: { severity: item.severity, condition_key: item.condition_key, target_key: item.target_key,
        probe_set: item.probe_set, peak_exceedance: item.evidence.peak_exceedance, out_share_pct: item.evidence.out_share_pct },
      terrariumId: 't', domain: item.domain, at: 2 });
    delete input.baseline.environment_targets.temperature_basking;
    const removed = await rules.evaluateEnclosureTriage(input);
    expect(removed.evaluatedDomains).toContain('climate_basking_phased');
    store.reconcileConditions(removed.conditionStates, { evaluatedDomainsByTerrarium: { t: removed.evaluatedDomains }, at: 3 });
    expect(store.readState().entries[item.issue_key].cleared_at).toBe(3);
    input.baseline.environment_targets.temperature_basking = { min_c: 26, max_c: 30 };
    const recurring = await rules.evaluateEnclosureTriage(input);
    store.reconcileConditions(recurring.conditionStates, { evaluatedDomainsByTerrarium: { t: recurring.evaluatedDomains }, at: 4 });
    expect(store.readState().occurrences[item.issue_key].generation).toBe(2);
    expect(rules.reSurfaceDecision(item, store.readState().entries[item.issue_key]).reason).toBe('recurrence');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
