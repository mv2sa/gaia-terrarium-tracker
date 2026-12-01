'use strict';

const { projectFanTiming } = require('../lib/smart-plug-sync/timing');
const now = Date.parse('2026-07-01T00:00:00Z');
const row = { id: 'fan-1', action: 'run', start_time: '22:00', end_time: '06:00', max_intensity_pct: 60 };
const baseline = rows => ({ schedules: { ventilation: { timer: rows } } });
const project = (rows, zone = 'UTC', id = 'fan-1') => projectFanTiming(baseline(rows), id, zone, now);

test('projects explicit and legacy daily wall clocks, including overnight', () => {
  expect(project([row])).toEqual({ start: '22:00', end: '06:00', timezone: 'UTC' });
  expect(project([{ id: 'fan-1', time: '9:00 AM - 10:30 AM', action: 'run' }]))
    .toEqual({ start: '09:00', end: '10:30', timezone: 'UTC' });
});
test.each([
  { ...row, action: 'stop' }, { ...row, max_intensity_pct: 0 },
  { ...row, end_time: '' }, { ...row, end_time: '22:00' },
  { ...row, end_time: '25:00' }, { ...row, timing_mode: 'duration', duration_minutes: 60 },
  { ...row, end_time: 'invalid', timing_mode: 'wall_clock_end', duration_minutes: 60 }
])('rejects unsupported row %#', value => expect(project([value])).toBeNull());
test('requires one persisted ID and an explicit valid zone', () => {
  expect(project([row, row])).toBeNull();
  expect(project([{ ...row, id: undefined }])).toBeNull();
  expect(project([row], '')).toBeNull();
  expect(project([row], 'not/a-zone')).toBeNull();
});
test('rejects missing and repeated civil minutes in DST zones, not UTC', () => {
  const dst = { ...row, start_time: '01:30', end_time: '02:30' };
  expect(project([dst], 'America/New_York')).toBeNull();
  expect(project([dst], 'UTC')).not.toBeNull();
  expect(project([{ ...row, start_time: '03:30', end_time: '04:30' }], 'America/New_York')).not.toBeNull();
});
