'use strict';

const { projectTargetSchedule, isValidTarget, validIntervals, legacyFanRowKey } = require('../lib/smart-plug-sync/timing');
const now = Date.parse('2026-07-01T00:00:00Z');
const row = { id: 'fan-1', action: 'run', start_time: '22:00', end_time: '06:00', max_intensity_pct: 60 };
const baseline = rows => ({ schedules: { ventilation: { timer: rows } } });
const project = (rows, zone = 'UTC') => projectTargetSchedule(baseline(rows), 'ventilation', zone, now);

test('projects explicit and legacy daily wall clocks, including overnight', () => {
  expect(project([row])).toEqual({ intervals: [{ start: '22:00', end: '06:00' }], timezone: 'UTC' });
  expect(project([{ id: 'fan-1', time: '9:00 AM - 10:30 AM', action: 'run' }]))
    .toEqual({ intervals: [{ start: '09:00', end: '10:30' }], timezone: 'UTC' });
});
test.each([
  { ...row, action: 'stop' }, { ...row, max_intensity_pct: 0 },
  { ...row, end_time: '' }, { ...row, end_time: '22:00' },
  { ...row, end_time: '25:00' }, { ...row, timing_mode: 'duration', duration_minutes: 60 },
  { ...row, end_time: 'invalid', timing_mode: 'wall_clock_end', duration_minutes: 60 }
])('rejects unsupported row %#', value => expect(project([value])).toBeNull());
test('requires one persisted ID and an explicit valid zone', () => {
  expect(project([row, row])).toBeNull();
  expect(project([row], '')).toBeNull();
  expect(project([row], 'not/a-zone')).toBeNull();
});
test('rejects missing and repeated civil minutes in DST zones, not UTC', () => {
  const dst = { ...row, start_time: '01:30', end_time: '02:30' };
  expect(project([dst], 'America/New_York')).toBeNull();
  expect(project([dst], 'UTC')).not.toBeNull();
  expect(project([{ ...row, start_time: '03:30', end_time: '04:30' }], 'America/New_York')).not.toBeNull();
});

test.each([
  ['main_lights', { main_lights: [{ ...row, action: 'ON' }] }],
  ['uvb_lights', { uvb_lights: { timer: [{ ...row, action: 'ON' }] } }],
  ['fogger', { fogger: [{ ...row, max_intensity_pct: null }] }],
  ['mist_king', { mist_king: [{ ...row, max_intensity_pct: null }] }],
  ['ventilation', { ventilation: { timer: [row] } }]
])('projects target %s', (target, schedules) => {
  expect(isValidTarget(target)).toBe(true);
  expect(projectTargetSchedule({ schedules }, target, 'UTC', now))
    .toEqual({ intervals: [{ start: '22:00', end: '06:00' }], timezone: 'UTC' });
});

test('rejects invalid and overlapping target schedules and sorts disjoint intervals', () => {
  const second = { ...row, start_time: '08:00', end_time: '10:00' };
  const schedule = rows => projectTargetSchedule(baseline(rows), 'ventilation', 'UTC', now);
  expect(schedule([row, second])).toEqual({ intervals: [
    { start: '08:00', end: '10:00' }, { start: '22:00', end: '06:00' }
  ], timezone: 'UTC' });
  expect(schedule([row, { ...second, start_time: '05:00' }])).toBeNull();
  expect(schedule([row, { ...second, start_time: '06:00' }])).toBeNull();
  expect(schedule([row, null])).toBeNull();
  expect(schedule([])).toBeNull();
  expect(schedule(Array(11).fill(row))).toBeNull();
  expect(projectTargetSchedule(baseline([row]), 'invalid', 'UTC', now)).toBeNull();
  expect(projectTargetSchedule(baseline([row]), 'ventilation', ' UTC', now)).toBeNull();
  expect(projectTargetSchedule(baseline([row]), 'ventilation', 'UTC', NaN)).toBeNull();
  expect(validIntervals([{ start: 'bad', end: '10:00' }])).toBe(false);
});

test('interval and projection boundary validation fails closed', () => {
  expect(validIntervals(null)).toBe(false);
  expect(validIntervals([null])).toBe(false);
  expect(validIntervals([{ start: '09:00' }])).toBe(false);
  expect(projectTargetSchedule(baseline([row]), 'ventilation', 'UTC', Date.UTC(1960, 0, 1))).toBeNull();
  const throwing = { get schedules() { throw Error('bad'); } };
  expect(() => projectTargetSchedule(throwing, 'ventilation', 'UTC', now)).toThrow();
  expect(project([{ get start_time() { throw Error('bad row'); } }])).toBeNull();
});

test('legacy key compares row semantics without requiring DST admission', () => {
  const dst = { ...row, start_time: '02:30', end_time: '03:30' };
  const key = legacyFanRowKey(baseline([dst]), 'fan-1');
  expect(key).toEqual(expect.any(String));
  expect(legacyFanRowKey(baseline([{ ...dst, id: 'sibling' }, dst]), 'fan-1')).toBe(key);
  expect(legacyFanRowKey(baseline([dst, dst]), 'fan-1')).toBeNull();
  expect(legacyFanRowKey(baseline([]), 'fan-1')).toBeNull();
  expect(legacyFanRowKey({}, 'fan-1')).toBeNull();
  expect(legacyFanRowKey(baseline([dst]), '')).toBeNull();
  expect(legacyFanRowKey(baseline([{ ...dst, start_time: '25:00' }]), 'fan-1')).toBeNull();
  expect(legacyFanRowKey(baseline([{ ...dst, end_time: 'bad' }]), 'fan-1')).toBeNull();
  expect(legacyFanRowKey(baseline([{ ...dst, end_time: '', timing_mode: 'wall_clock_end' }]), 'fan-1')).toBeNull();
  expect(legacyFanRowKey(baseline([{ ...dst, get start_time() { throw Error('bad'); } }]), 'fan-1')).toBeNull();
});

test('hardware card target projection handles valid timer/steady/trigger/hybrid and rejects malformed cards', () => {
  const { projectTargetDesired, validTriggers, sameDesiredProjection } = require('../lib/smart-plug-sync/timing');
  const hwId = 'hw_11111111-1111-4111-8111-111111111111';
  const target = `hardware:${hwId}`;
  const trig = {
    id: 'tr_11111111-1111-4111-8111-111111111111', sensor_label: 'Canopy', metric: 'temperature_c',
    direction: 'above', threshold: 28, release_deadband: 1.5, max_duration_sec: 120,
    cooldown_sec: 300, max_runs_per_24h: 10, max_stale_sec: 600
  };
  const timerCard = { id: hwId, type: 'light', mode: 'timer', timers: [{ start_time: '08:00', end_time: '20:00' }], triggers: [] };
  expect(projectTargetSchedule({ hardware: [timerCard] }, target, 'UTC', now)).toEqual({
    intervals: [{ start: '08:00', end: '20:00' }], timezone: 'UTC'
  });
  expect(projectTargetSchedule({ hardware: [{ ...timerCard, mode: 'always_on' }] }, target, 'UTC', now)).toBeNull();
  expect(projectTargetDesired({ hardware: [timerCard, timerCard] }, target, 'UTC', now)).toBeNull();
  expect(projectTargetDesired({ hardware: [{ id: hwId, type: 'unknown', mode: 'timer', timers: [{ start_time: '08:00', end_time: '20:00' }] }] }, target, 'UTC', now)).toBeNull();
  expect(projectTargetDesired({ hardware: [{ id: hwId, type: 'fan', mode: 'bad', timers: [], triggers: [] }] }, target, 'UTC', now)).toBeNull();
  expect(projectTargetDesired({ hardware: [{ id: hwId, type: 'fan', mode: 'trigger', timers: [], triggers: [trig] }] }, target, 'UTC', now)).toEqual({
    kind: 'trigger', triggers: [trig], timezone: 'UTC'
  });
  expect(projectTargetDesired({ hardware: [{ id: hwId, type: 'fan', mode: 'trigger', timers: [], triggers: [trig] }] }, target, 'bad-zone', now)).toBeNull();
  expect(projectTargetDesired({ hardware: [{ id: hwId, type: 'fan', mode: 'timer_and_trigger', timers: [], triggers: [trig] }] }, target, 'UTC', now)).toBeNull();
  expect(projectTargetDesired({ hardware: [{ id: hwId, type: 'fan', mode: 'timer_and_trigger', timers: [{ start_time: '08:00', end_time: '20:00' }], triggers: [trig], trigger_precedence: 'bad' }] }, target, 'UTC', now)).toBeNull();

  // Trigger rule edge rejections
  expect(validTriggers(null)).toBe(false);
  expect(validTriggers([])).toBe(false);
  expect(validTriggers([trig, trig])).toBe(false);
  for (const bad of [
    null, { ...trig, id: 'bad' }, { ...trig, sensor_label: '' }, { ...trig, metric: 'lux' },
    { ...trig, direction: 'eq' }, { ...trig, threshold: NaN }, { ...trig, threshold: 99 },
    { ...trig, metric: 'humidity_pct', threshold: 150, release_deadband: 5 },
    { ...trig, release_deadband: 0.1 }, { ...trig, metric: 'humidity_pct', threshold: 50, release_deadband: 0.5 },
    { ...trig, max_duration_sec: 0 }, { ...trig, cooldown_sec: 10 }, { ...trig, max_runs_per_24h: 0 },
    { ...trig, max_stale_sec: 10 }
  ]) {
    expect(validTriggers([bad])).toBe(false);
  }

  // sameDesiredProjection across all kinds
  expect(sameDesiredProjection(null, {})).toBe(false);
  expect(sameDesiredProjection({ kind: 'steady' }, { kind: 'schedule' })).toBe(false);
  expect(sameDesiredProjection({ kind: 'steady' }, { kind: 'steady', output: true })).toBe(true);
  expect(sameDesiredProjection({ kind: 'trigger', triggers: [trig], timezone: 'UTC' }, { kind: 'trigger', triggers: [trig], timezone: 'UTC' })).toBe(true);
  expect(sameDesiredProjection({ kind: 'timer_and_trigger', intervals: [{ start: '08:00', end: '20:00' }], triggers: [trig], precedence: 'window_gated', timezone: 'UTC' },
    { kind: 'timer_and_trigger', intervals: [{ start: '08:00', end: '20:00' }], triggers: [trig], precedence: 'window_gated', timezone: 'UTC' })).toBe(true);
  expect(sameDesiredProjection({ kind: 'other', timezone: 'UTC' }, { kind: 'other', timezone: 'UTC' })).toBe(false);
});
