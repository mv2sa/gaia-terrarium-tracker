'use strict';

const {
  measurementError,
  canonicalMeasurementScaled,
  measuredCivilDate,
  measurementCivilClock,
  measurementDateOccupied,
  stableMeasurementPayload
} = require('../lib/resident-measurement-core');

describe('resident-measurement-core', () => {
  describe('measurementError', () => {
    test('resolves code with prefix already attached', () => {
      const err = measurementError('CORE', 'CORE_SAMPLE', 400);
      expect(err.code).toBe('CORE_SAMPLE');
      expect(err.message).toBe('CORE_SAMPLE');
      expect(err.status).toBe(400);
    });

    test('resolves code without prefix', () => {
      const err = measurementError('CORE', 'SAMPLE', 503);
      expect(err.code).toBe('CORE_SAMPLE');
      expect(err.status).toBe(503);
    });

    test('defaults status to 400', () => {
      const err = measurementError('CORE', 'DEFAULT');
      expect(err.status).toBe(400);
    });
  });

  describe('canonicalMeasurementScaled', () => {
    const factors = Object.freeze({
      unit_a: ['1', 0],
      unit_b: ['10', 0],
      unit_c: ['254', 1],
      unit_tiny: ['1', 5]
    });

    test('scales values across different factors and precisions', () => {
      expect(canonicalMeasurementScaled('10', 'unit_a', factors, 'TEST')).toBe('10');
      expect(canonicalMeasurementScaled('10', 'unit_b', factors, 'TEST')).toBe('100');
      expect(canonicalMeasurementScaled('1', 'unit_c', factors, 'TEST')).toBe('25.4');
      expect(canonicalMeasurementScaled('0.5', 'unit_c', factors, 'TEST')).toBe('12.7');
      expect(canonicalMeasurementScaled('0.00001', 'unit_tiny', factors, 'TEST')).toBe('0.0000000001');
      expect(canonicalMeasurementScaled('1', 'unit_a', factors)).toBe('1');
    });

    test('rejects invalid units', () => {
      expect(() => canonicalMeasurementScaled('1', 'unknown', factors, 'TEST')).toThrow('TEST_INVALID_VALUE');
      expect(() => canonicalMeasurementScaled('1', null, factors, 'TEST')).toThrow('TEST_INVALID_VALUE');
      expect(() => canonicalMeasurementScaled('1', 123, factors, 'TEST')).toThrow('TEST_INVALID_VALUE');
    });

    test('rejects invalid string values and non-strings', () => {
      for (const val of [null, undefined, 123, '', 'abc', '0', '0.00', '-5', '+5', '.5', '5.', '1e3', '1.0000001', '1000000000000']) {
        expect(() => canonicalMeasurementScaled(val, 'unit_a', factors, 'TEST')).toThrow('TEST_INVALID_VALUE');
      }
    });

    test('uses default prefix if omitted on error', () => {
      expect(() => canonicalMeasurementScaled('0', 'unit_a', factors)).toThrow('MEASUREMENT_INVALID_VALUE');
    });
  });

  describe('measuredCivilDate', () => {
    test('accepts valid Gregorian dates', () => {
      expect(measuredCivilDate('2026-10-02', 'TEST')).toBe('2026-10-02');
      expect(measuredCivilDate('2024-02-29', 'TEST')).toBe('2024-02-29');
      expect(measuredCivilDate('0001-01-01', 'TEST')).toBe('0001-01-01');
      expect(measuredCivilDate('2026-10-02')).toBe('2026-10-02');
    });

    test('rejects malformed or invalid calendar dates', () => {
      for (const val of [null, undefined, 20261002, '', '2026-13-01', '2026-02-30', '1900-02-29', '0000-01-01', '2026/10/02', '2026-1-01']) {
        expect(() => measuredCivilDate(val, 'TEST')).toThrow('TEST_INVALID_DATE');
      }
      expect(() => measuredCivilDate('bad')).toThrow('MEASUREMENT_INVALID_DATE');
    });
  });

  describe('measurementCivilClock', () => {
    test('formats dates in given valid timezone', () => {
      const clock = measurementCivilClock('UTC', 'TEST');
      expect(clock(Date.parse('2026-10-02T12:00:00Z'))).toBe('2026-10-02');
      const clockDef = measurementCivilClock('Europe/London');
      expect(clockDef(Date.parse('2026-10-02T12:00:00Z'))).toBe('2026-10-02');
    });

    test('rejects invalid or missing timezones', () => {
      expect(() => measurementCivilClock('', 'TEST')).toThrow('TEST_CLOCK_UNAVAILABLE');
      expect(() => measurementCivilClock('Invalid/Timezone', 'TEST')).toThrow('TEST_CLOCK_UNAVAILABLE');
      expect(() => measurementCivilClock(null, 'TEST')).toThrow('TEST_CLOCK_UNAVAILABLE');
      expect(() => measurementCivilClock('Invalid/Zone')).toThrow('MEASUREMENT_CLOCK_UNAVAILABLE');
    });

    test('rejects invalid timestamps during formatting', () => {
      const clock = measurementCivilClock('UTC', 'TEST');
      expect(() => clock(NaN)).toThrow('TEST_CLOCK_UNAVAILABLE');
      expect(() => clock('not-a-date')).toThrow('TEST_CLOCK_UNAVAILABLE');
    });
  });

  describe('measurementDateOccupied', () => {
    const authority = {
      installation_timezone: 'UTC',
      periods: [
        { resident_id: 'r1', start_at: '2026-01-01T00:00:00Z', end_at: '2026-12-31T23:59:59Z' },
        { resident_id: 'r2', start_at: null, end_at: null },
        { resident_id: 'r3', start_at: '2026-06-01T00:00:00Z', end_at: null },
        { resident_id: 'r4', start_at: null, end_at: '2026-06-01T00:00:00Z' }
      ]
    };

    test('verifies occupancy inside and outside periods', () => {
      expect(measurementDateOccupied('2026-06-15', authority, 'r1', 'UTC', 'TEST')).toBe(true);
      expect(measurementDateOccupied('2026-06-15', authority, 'r1', 'UTC')).toBe(true); // default prefix
      expect(measurementDateOccupied('2025-06-15', authority, 'r1', 'UTC', 'TEST')).toBe(false);
      expect(measurementDateOccupied('2027-06-15', authority, 'r1', 'UTC', 'TEST')).toBe(false);
      expect(measurementDateOccupied('2026-06-15', authority, 'r2', 'UTC', 'TEST')).toBe(true);
      expect(measurementDateOccupied('2026-07-01', authority, 'r3', 'UTC', 'TEST')).toBe(true);
      expect(measurementDateOccupied('2026-05-01', authority, 'r3', 'UTC', 'TEST')).toBe(false);
      expect(measurementDateOccupied('2026-05-01', authority, 'r4', 'UTC', 'TEST')).toBe(true);
      expect(measurementDateOccupied('2026-07-01', authority, 'r4', 'UTC', 'TEST')).toBe(false);
      expect(measurementDateOccupied('2026-06-15', authority, 'unknown', 'UTC', 'TEST')).toBe(false);
    });

    test('detects skipped civil dates', () => {
      const mockAuth = {
        installation_timezone: 'UTC',
        periods: [{ resident_id: 'r1', start_at: null, end_at: null }]
      };
      // Forcing invalid binary search boundary by passing a timezone that returns a fixed date
      jest.spyOn(Intl, 'DateTimeFormat').mockImplementation(() => ({
        formatToParts: () => [
          { type: 'year', value: '2099' },
          { type: 'month', value: '01' },
          { type: 'day', value: '01' }
        ]
      }));
      try {
        expect(() => measurementDateOccupied('2026-06-15', mockAuth, 'r1', 'UTC', 'TEST')).toThrow('TEST_INVALID_DATE');
      } finally {
        jest.restoreAllMocks();
      }
    });
  });

  describe('stableMeasurementPayload', () => {
    test('produces sorted deterministic JSON', () => {
      const obj1 = { b: 2, a: 1, c: [3, { z: 1, y: 2 }] };
      const obj2 = { c: [3, { y: 2, z: 1 }], a: 1, b: 2 };
      expect(stableMeasurementPayload(obj1)).toBe(stableMeasurementPayload(obj2));
      expect(stableMeasurementPayload(obj1)).toBe('{"a":1,"b":2,"c":[3,{"y":2,"z":1}]}');
      expect(stableMeasurementPayload('hello')).toBe('"hello"');
      expect(stableMeasurementPayload(123)).toBe('123');
      expect(stableMeasurementPayload(null)).toBe('null');
      expect(stableMeasurementPayload([1, 'a', null])).toBe('[1,"a",null]');
    });
  });
});
