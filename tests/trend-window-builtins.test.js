'use strict';

const { parseDate, partsAt, zonedWallTimeToInstant, getUtcOffsetMinutes } = require('../lib/trend-window');

afterEach(() => { jest.useRealTimers(); });

test('pure built-in bindings preserve Date construction and fake-clock instances installed after import', () => {
  jest.useFakeTimers({ now: new Date('2026-11-01T09:30:00.000Z') });
  const date = new Date();
  expect(date.toISOString()).toBe('2026-11-01T09:30:00.000Z');
  expect(parseDate('2026-11-01')).toBe('2026-11-01');
  expect(parseDate('2026-02-30')).toBeUndefined();
  expect(partsAt(date, 'America/Los_Angeles')).toEqual(partsAt(date.getTime(), 'America/Los_Angeles'));
  expect(getUtcOffsetMinutes(date, 'America/Los_Angeles')).toBe(-480);
  expect(zonedWallTimeToInstant('2026-11-01', '01:30:00', 'America/Los_Angeles', { disambiguation: 'earlier' }))
    .toBe(Date.parse('2026-11-01T08:30:00.000Z'));
  expect(zonedWallTimeToInstant('2026-11-01', '01:30:00', 'America/Los_Angeles', { disambiguation: 'later' }))
    .toBe(date.getTime());
});
