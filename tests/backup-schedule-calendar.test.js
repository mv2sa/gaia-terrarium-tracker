'use strict';

const calendar = require('../lib/backup-schedule-calendar');

test('due days follow wall time, including DST transitions', () => {
  expect(calendar.latestDueScheduleDay(Date.parse('2024-03-10T07:00:00Z'), 'America/New_York', 2, 30)).toBe('2024-03-10');
  expect(calendar.latestDueScheduleDay(Date.parse('2024-03-10T06:00:00Z'), 'America/New_York', 2, 30)).toBe('2024-03-09');
  expect(calendar.latestDueScheduleDay(Date.parse('2024-03-10T07:35:00Z'), 'America/New_York', 3, 30)).toBe('2024-03-10');
  expect(calendar.latestDueScheduleDay(Date.parse('2024-03-10T07:15:00Z'), 'America/New_York', 3, 30)).toBe('2024-03-09');
  // DST fall-back repeated hour (2026-11-01 01:30 EDT = 05:30Z; second 01:15 EST = 06:15Z still stays 2026-11-01!)
  expect(calendar.latestDueScheduleDay(Date.parse('2026-11-01T05:15:00Z'), 'America/New_York', 1, 30)).toBe('2026-10-31');
  expect(calendar.latestDueScheduleDay(Date.parse('2026-11-01T05:35:00Z'), 'America/New_York', 1, 30)).toBe('2026-11-01');
  expect(calendar.latestDueScheduleDay(Date.parse('2026-11-01T06:15:00Z'), 'America/New_York', 1, 30)).toBe('2026-11-01');
  // 30-minute DST spring-forward (Australia/Lord_Howe 2026-10-04 02:00->02:30: 02:15 is skipped; 02:35 is same hour!)
  expect(calendar.latestDueScheduleDay(Date.parse('2026-10-03T15:35:00Z'), 'Australia/Lord_Howe', 2, 15)).toBe('2026-10-04');
  // 30-minute DST fall-back (Australia/Lord_Howe 2026-04-05 01:59+11 -> 01:30+10:30)
  expect(calendar.latestDueScheduleDay(Date.parse('2026-04-04T14:45:00Z'), 'Australia/Lord_Howe', 1, 50)).toBe('2026-04-04');
  expect(calendar.latestDueScheduleDay(Date.parse('2026-04-04T14:55:00Z'), 'Australia/Lord_Howe', 1, 50)).toBe('2026-04-05');
  expect(calendar.latestDueScheduleDay(Date.parse('2026-04-04T15:15:00Z'), 'Australia/Lord_Howe', 1, 50)).toBe('2026-04-05');
  expect(calendar.latestDueScheduleDay(0, 'UTC', 2, 0)).toBe('1969-12-31');
  expect(calendar.nextDueScheduleDay(Date.parse('2024-11-03T06:30:00Z'), 'America/New_York', 1, 30)).toBe('2024-11-04');
  for (const args of [[-1, 'UTC', 1, 1], [0, '', 1, 1], [0, 'UTC', 24, 1], [0, 'UTC', 1, 60]]) {
    expect(() => calendar.latestDueScheduleDay(...args)).toThrow(RangeError);
  }
});

test('extracts raw integer without rounding and rejects invalid values', () => {
  expect(calendar.extractRawJsonDecimalField('{"receipt":{"inventory_ns":1700000000000000123}}', 'inventory_ns'))
    .toBe('1700000000000000123');
  for (const value of ['{"x":1.5}', '{"x":-1}', '{"x":1,"x":2}', 'bad', '{"other":1}']) {
    expect(calendar.extractRawJsonDecimalField(value, 'x')).toBeNull();
  }
  expect(calendar.extractRawJsonDecimalField(null, 'x')).toBeNull();
});

test('nanoseconds and cutoffs are converted and validated', () => {
  expect(calendar.nsToIsoInstant('1000000')).toBe('1970-01-01T00:00:00.001Z');
  expect(calendar.nsToIsoInstant(1000000n)).toBe('1970-01-01T00:00:00.001Z');
  expect(calendar.nsToIsoInstant(1000000)).toBe('1970-01-01T00:00:00.001Z');
  for (const value of [-1, -1n, 'bad', Infinity, '99999999999999999999999999999999999']) {
    expect(calendar.nsToIsoInstant(value)).toBeNull();
  }
  const appGeneratedAt = '2024-01-01T00:00:10Z', cameraInventoryIso = '2024-01-01T00:00:05Z';
  expect(calendar.computeCycleCutoff({ appGeneratedAt, cameraInventoryIso }).trackSkewSeconds).toBe(5);
  expect(calendar.computeCycleCutoff({ appGeneratedAt, cameraInventoryIso, sensorSnapshotTime: '2024-01-01T00:00:01Z' }).cycleCutoff)
    .toBe('2024-01-01T00:00:01.000Z');
  expect(() => calendar.computeCycleCutoff({ appGeneratedAt: 'bad', cameraInventoryIso })).toThrow(RangeError);
  expect(calendar.computeRpoAgeSeconds(Date.parse(appGeneratedAt), cameraInventoryIso)).toBe(5);
  expect(calendar.computeRpoAgeSeconds(0, cameraInventoryIso)).toBe(0);
  expect(calendar.computeRpoAgeSeconds(NaN, cameraInventoryIso)).toBeNull();
  expect(calendar.computeRpoAgeSeconds(0, 'bad')).toBeNull();
});

test('failure classification and bounded retries', () => {
  expect(calendar.classifyFailure('INTEGRITY')).toEqual({ terminalForDay: true, requiresReconciliation: true, retryable: false });
  expect(calendar.classifyFailure(null).retryable).toBe(true);
  expect(calendar.computeNextRetryAt(100, 1, 'temporary')).toBe(300100);
  expect(calendar.computeNextRetryAt(100, 2, 'temporary')).toBe(900100);
  expect(calendar.computeNextRetryAt(100, 3, 'temporary')).toBeNull();
  expect(calendar.computeNextRetryAt(100, 1, 'INTEGRITY')).toBeNull();
  expect(calendar.computeNextRetryAt(100, 0, 'temporary')).toBeNull();
});

test('rejects non-object raw JSON and malformed civil date from the formatter', () => {
  expect(calendar.extractRawJsonDecimalField('[1]', 'x')).toBeNull();
  jest.isolateModules(() => {
    jest.doMock('../lib/trend-window', () => ({
      partsAt: () => ({ year: 'bad', month: '01', day: '01', hour: '00', minute: '00' }),
      parseDate: () => null, civilDateAdd: jest.fn()
    }));
    const isolated = require('../lib/backup-schedule-calendar');
    expect(() => isolated.latestDueScheduleDay(0, 'UTC', 0, 0)).toThrow(RangeError);
  });
  jest.dontMock('../lib/trend-window');
});
