'use strict';

const {
  reportNumber,
  reportDuration,
  convertTempC,
  convertDeltaC,
  formatTemperature,
  formatHumidity,
  formatValueDisplay,
  resolveEventValue,
  attachDisplayMetadata
} = require('../lib/report-presentation');

describe('report-presentation', () => {
  describe('reportNumber', () => {
    test('returns "Not recorded" for non-finite values', () => {
      expect(reportNumber(null)).toBe('Not recorded');
      expect(reportNumber(undefined)).toBe('Not recorded');
      expect(reportNumber(NaN)).toBe('Not recorded');
      expect(reportNumber(Infinity)).toBe('Not recorded');
      expect(reportNumber(-Infinity)).toBe('Not recorded');
    });

    test('formats zero without signs', () => {
      expect(reportNumber(0)).toBe('0');
      expect(reportNumber(0, { signed: true })).toBe('0');
    });

    test('formats tiny positive and negative values near zero', () => {
      expect(reportNumber(0.04)).toBe('<0.1');
      expect(reportNumber(0.04, { signed: true })).toBe('+<0.1');
      expect(reportNumber(-0.04)).toBe('-<0.1');
      expect(reportNumber(-0.04, { signed: true })).toBe('-<0.1');
    });

    test('rounds to 1 decimal place by default and preserves signedness', () => {
      expect(reportNumber(24.04)).toBe('24');
      expect(reportNumber(24.06)).toBe('24.1');
      expect(reportNumber(24.06, { signed: true })).toBe('+24.1');
      expect(reportNumber(-2.45)).toBe('-2.5');
    });

    test('supports custom digits option', () => {
      expect(reportNumber(24.046, { digits: 2 })).toBe('24.05');
      expect(reportNumber(24.044, { digits: 2 })).toBe('24.04');
    });

    test('applies inequality prefixes ONLY when rounded matches threshold and value differs', () => {
      expect(reportNumber(79.96, { thresholds: [80] })).toBe('<80');
      expect(reportNumber(80.04, { thresholds: [80] })).toBe('>80');
      expect(reportNumber(80.0, { thresholds: [80] })).toBe('80');
      expect(reportNumber(99.98, { thresholds: [0, 100] })).toBe('<100');
      expect(reportNumber(100.02, { thresholds: [0, 100] })).toBe('>100');
      expect(reportNumber(0.04, { thresholds: [0, 100] })).toBe('<0.1');
      // No inequality when thresholds do not include the rounded value
      expect(reportNumber(24.04, { thresholds: [] })).toBe('24');
      expect(reportNumber(71.996, { thresholds: [] })).toBe('72');
    });
  });

  describe('reportDuration', () => {
    test('returns "Not recorded" for invalid or negative durations', () => {
      expect(reportDuration(null)).toBe('Not recorded');
      expect(reportDuration(undefined)).toBe('Not recorded');
      expect(reportDuration(NaN)).toBe('Not recorded');
      expect(reportDuration(-500)).toBe('Not recorded');
    });

    test('formats zero ms', () => {
      expect(reportDuration(0)).toBe('0 min');
    });

    test('formats less than 1 minute', () => {
      expect(reportDuration(1)).toBe('<1 min');
      expect(reportDuration(30000)).toBe('<1 min');
    });

    test('formats minutes only', () => {
      expect(reportDuration(60000)).toBe('1 min');
      expect(reportDuration(120000)).toBe('2 min');
    });

    test('formats exact hours and hours with minutes', () => {
      expect(reportDuration(3600000)).toBe('1 h');
      expect(reportDuration(3660000)).toBe('1 h 1 min');
      expect(reportDuration(7200000)).toBe('2 h');
      expect(reportDuration(7500000)).toBe('2 h 5 min');
    });
  });

  describe('convertTempC', () => {
    test('returns null for non-numeric or non-finite inputs', () => {
      expect(convertTempC(null, 'c')).toBeNull();
      expect(convertTempC(undefined, 'f')).toBeNull();
      expect(convertTempC('not-number', 'c')).toBeNull();
    });

    test('returns Celsius unchanged when unit is c', () => {
      expect(convertTempC(25, 'c')).toBe(25);
      expect(convertTempC('25', 'c')).toBe(25);
    });

    test('converts Celsius to Fahrenheit when unit is f', () => {
      expect(convertTempC(0, 'f')).toBe(32);
      expect(convertTempC(100, 'f')).toBe(212);
      expect(convertTempC(22.22, 'f')).toBeCloseTo(71.996, 3);
    });
  });

  describe('convertDeltaC', () => {
    test('returns null for invalid inputs', () => {
      expect(convertDeltaC(null, 'c')).toBeNull();
      expect(convertDeltaC(undefined, 'f')).toBeNull();
      expect(convertDeltaC('invalid', 'f')).toBeNull();
    });

    test('returns Celsius delta unchanged when unit is c', () => {
      expect(convertDeltaC(5, 'c')).toBe(5);
    });

    test('converts Celsius delta to Fahrenheit delta WITHOUT 32 offset', () => {
      expect(convertDeltaC(5, 'f')).toBe(9);
      expect(convertDeltaC(-5, 'f')).toBe(-9);
      expect(convertDeltaC(0, 'f')).toBe(0);
    });
  });

  describe('formatTemperature', () => {
    test('returns "Not recorded" for invalid values', () => {
      expect(formatTemperature(null, 'c')).toBe('Not recorded');
      expect(formatTemperature(undefined, 'f')).toBe('Not recorded');
    });

    test('formats absolute Celsius and Fahrenheit temperatures', () => {
      expect(formatTemperature(24.04)).toBe('24 °C');
      expect(formatTemperature(24.04, 'c')).toBe('24 °C');
      expect(formatTemperature(22.22, 'f')).toBe('72 °F');
      expect(formatTemperature(24.04, 'c', { thresholds: [24] })).toBe('>24 °C');
    });

    test('formats delta temperatures with sign', () => {
      expect(formatTemperature(2.5, 'c', { delta: true, signed: true })).toBe('+2.5 °C');
      expect(formatTemperature(-1.5, 'c', { delta: true, signed: true })).toBe('-1.5 °C');
      expect(formatTemperature(5, 'f', { delta: true, signed: true })).toBe('+9 °F');
    });

    test('formats rate temperatures with /h suffix', () => {
      expect(formatTemperature(0.5, 'c', { delta: true, signed: true, rate: true })).toBe('+0.5 °C/h');
    });
  });

  describe('formatHumidity', () => {
    test('returns "Not recorded" for invalid values', () => {
      expect(formatHumidity(null)).toBe('Not recorded');
      expect(formatHumidity(undefined)).toBe('Not recorded');
    });

    test('formats relative humidity with % RH suffix', () => {
      expect(formatHumidity(65)).toBe('65% RH');
      expect(formatHumidity(79.96)).toBe('<80% RH');
    });

    test('formats humidity delta as percentage points', () => {
      expect(formatHumidity(3.5, { delta: true, signed: true })).toBe('+3.5 percentage points');
      expect(formatHumidity(-2.1, { delta: true, signed: true })).toBe('-2.1 percentage points');
      expect(formatHumidity(1.2, { delta: true, signed: true, rate: true })).toBe('+1.2 percentage points/h');
    });
  });

  describe('formatValueDisplay', () => {
    test('handles unset, unavailable, and withheld states', () => {
      expect(formatValueDisplay({ state: 'unset' })).toBe('(unset)');
      expect(formatValueDisplay(null, { state: 'unset' })).toBe('(unset)');
      expect(formatValueDisplay({ state: 'unavailable' })).toBe('[unavailable]');
      expect(formatValueDisplay({ state: 'withheld' })).toBe('[withheld]');
    });

    test('handles null and undefined recorded values', () => {
      expect(formatValueDisplay(null)).toBe('None');
      expect(formatValueDisplay(undefined)).toBe('None');
      expect(formatValueDisplay({ value: null, state: 'recorded' })).toBe('None');
    });

    test('handles boolean values', () => {
      expect(formatValueDisplay(true)).toBe('Yes');
      expect(formatValueDisplay(false)).toBe('No');
    });

    test('formats count fields first by validated schema and ignores temperature substrings', () => {
      expect(formatValueDisplay({ value: 2, field: 'enclosure.temperature_sensor_count', temperatureUnit: 'f' })).toBe('2');
      expect(formatValueDisplay({ value: 4.8, field: 'sample_count' })).toBe('5');
      expect(formatValueDisplay({ value: 10, field: 'expected_complete_dates' })).toBe('10');
      expect(formatValueDisplay({ value: 3, field: 'qualifying_units' })).toBe('3');
      expect(formatValueDisplay({ value: 12, field: 'samples' })).toBe('12');
      expect(formatValueDisplay({ value: 5, field: 'n' })).toBe('5');
    });

    test('formats duration fields by validated unit suffix (minutes, seconds, ms)', () => {
      expect(formatValueDisplay({ value: 60, field: 'schedules.fogger[0].duration_minutes' })).toBe('1 h');
      expect(formatValueDisplay({ value: 120, field: 'schedules.fogger[0].duration_minutes' })).toBe('2 h');
      expect(formatValueDisplay({ value: 45, field: 'duration_minutes' })).toBe('45 min');
      expect(formatValueDisplay({ value: 120, field: 'duration_seconds' })).toBe('2 min');
      expect(formatValueDisplay({ value: 15, field: 'duration_seconds' })).toBe('<1 min');
      expect(formatValueDisplay({ value: 120000, field: 'cadence_ms' })).toBe('2 min');
      expect(formatValueDisplay({ value: 5000, field: 'duration_ms' })).toBe('<1 min');
    });

    test('formats physical temperatures ONLY for fields with explicit _c suffix', () => {
      expect(formatValueDisplay({ value: 24, field: 'temperature_c' })).toBe('24 °C');
      expect(formatValueDisplay({ value: 22.22, field: 'min_c', temperatureUnit: 'f' })).toBe('72 °F');
      expect(formatValueDisplay({ value: 22.22, field: 'min_c', temperatureUnit: 'c' })).toBe('22.2 °C');
      expect(formatValueDisplay({ value: 2.5, field: 'temp_offset_c', temperatureUnit: 'c' })).toBe('+2.5 °C');
      expect(formatValueDisplay({ value: 5, field: 'temp_delta_c', temperatureUnit: 'f' })).toBe('+9 °F');
      // Names or labels without typed unit are NOT physical temperatures
      expect(formatValueDisplay({ value: 'Hot Spot', field: 'enclosure.temp_name' })).toBe('Hot Spot');
      expect(formatValueDisplay({ value: 42, field: 'temperature_sensor_id' })).toBe('42');
    });

    test('formats humidity and target bounds correctly without measurement inequalities', () => {
      expect(formatValueDisplay({ value: 70, field: 'humidity_pct' })).toBe('70% RH');
      expect(formatValueDisplay({ value: 4.5, field: 'humidity_delta_pct' })).toBe('+4.5 percentage points');
      expect(formatValueDisplay({ value: 80, field: 'environment_targets.humidity_day.max_pct' })).toBe('80% RH');
      expect(formatValueDisplay({ value: 85, field: 'coverage_pct' })).toBe('85%');
      expect(formatValueDisplay({ value: 50, field: 'pct' })).toBe('50%');
    });

    test('formats bare unknowns as neutral numbers without invented units', () => {
      expect(formatValueDisplay({ value: 42, field: 'general_number' })).toBe('42');
      expect(formatValueDisplay({ value: NaN, field: 'general_number' })).toBe('Not recorded');
    });

    test('formats strings, arrays, and structured objects recursively with full path context', () => {
      expect(formatValueDisplay('test string')).toBe('test string');
      expect(formatValueDisplay([])).toBe('[]');
      expect(formatValueDisplay([1, 2])).toBe('[1, 2]');
      expect(formatValueDisplay({})).toBe('{}');
      expect(formatValueDisplay({ min_c: 20, max_c: 25 }, { temperatureUnit: 'c' }))
        .toBe('min_c: 20 °C, max_c: 25 °C');
      expect(formatValueDisplay({ min_c: 20, max_c: 25 }, { temperatureUnit: 'f' }))
        .toBe('min_c: 68 °F, max_c: 77 °F');
      expect(formatValueDisplay({ duration_minutes: 60 }, { field: 'schedules.fogger' }))
        .toBe('duration_minutes: 1 h');
      expect(formatValueDisplay(12345n)).toBe('12345');
    });
  });

  describe('resolveEventValue', () => {
    test('handles missing or invalid event objects', () => {
      expect(resolveEventValue(null, 'old')).toEqual({ value: null, available: false, state: 'unavailable', display: '[unavailable]' });
      expect(resolveEventValue({}, 'old')).toEqual({ value: null, available: false, state: 'unavailable', display: '[unavailable]' });
    });

    test('suppresses raw secrets and contradictory hints for withheld and unavailable states', () => {
      const withheldEvent = {
        field: 'environment_targets.temperature_day.min_c',
        old_value: 'SYNTHETIC_SECRET',
        old_value_state: 'withheld',
        old_value_available: false,
        old_display: 'DO_NOT_DISPLAY'
      };
      expect(resolveEventValue(withheldEvent, 'old')).toEqual({
        value: null,
        available: false,
        state: 'withheld',
        display: '[withheld]'
      });

      const unavailableEvent = {
        field: 'notes',
        old_value: 'DO_NOT_DISPLAY',
        old_value_state: 'unavailable',
        old_value_available: false,
        old_display: 'DO_NOT_DISPLAY'
      };
      expect(resolveEventValue(unavailableEvent, 'old')).toEqual({
        value: null,
        available: false,
        state: 'unavailable',
        display: '[unavailable]'
      });
    });

    test('suppresses raw secrets when available is false even if state claims recorded', () => {
      const contradictoryEvent = {
        field: 'notes',
        old_value: 'SECRET',
        old_value_state: 'recorded',
        old_value_available: false,
        old_display: 'DO_NOT_DISPLAY'
      };
      expect(resolveEventValue(contradictoryEvent, 'old')).toEqual({
        value: null,
        available: false,
        state: 'unavailable',
        display: '[unavailable]'
      });
    });

    test('handles canonical unset state with nullable true', () => {
      const unsetEvent = {
        field: 'schedules.fogger',
        old_value: null,
        old_value_state: 'unset',
        old_value_available: true,
        old_display: 'DO_NOT_DISPLAY'
      };
      expect(resolveEventValue(unsetEvent, 'old')).toEqual({
        value: null,
        available: true,
        state: 'unset',
        display: '(unset)'
      });
    });

    test('display hints never establish recorded evidence or change an authoritative recorded string', () => {
      for (const old_display of ['[withheld]', '[unavailable]', '(unset)', 'custom display']) {
        expect(resolveEventValue({ old_display, old_value_state: 'recorded', old_value_available: true }, 'old')).toEqual({
          value: null, available: false, state: 'unavailable', display: '[unavailable]'
        });
      }
      for (const text of ['(unset)', '[withheld]', 'DO_NOT_DISPLAY']) {
        expect(resolveEventValue({ old_value: text, old_value_state: 'recorded', old_value_available: true, old_display: text }, 'old'))
          .toEqual({ value: text, available: true, state: 'recorded', display: text });
      }

      expect(resolveEventValue({ old_display: 'custom display', old_value_state: 'recorded', old_value: 'override-val' }, 'old')).toEqual({
        value: 'override-val',
        available: true,
        state: 'recorded',
        display: 'override-val'
      });
    });

    test('formats valid recorded values and handles recorded null', () => {
      const recordedNull = {
        field: 'schedules.fogger',
        old_value: null,
        old_value_state: 'recorded',
        old_value_available: true
      };
      expect(resolveEventValue(recordedNull, 'old')).toEqual({
        value: null,
        available: true,
        state: 'recorded',
        display: 'None'
      });

      const recordedTemp = {
        field: 'environment_targets.temperature_day.min_c',
        new_value: 22.22,
        new_value_state: 'recorded',
        new_value_available: true
      };
      expect(resolveEventValue(recordedTemp, 'new', { temperatureUnit: 'f' })).toEqual({
        value: 22.22,
        available: true,
        state: 'recorded',
        display: '72 °F'
      });

      const recordedWithoutField = {
        new_value: 123,
        new_value_state: 'recorded',
        new_value_available: true
      };
      expect(resolveEventValue(recordedWithoutField, 'new')).toEqual({
        value: 123,
        available: true,
        state: 'recorded',
        display: '123'
      });
    });
  });

  describe('attachDisplayMetadata', () => {
    test('returns non-array input unchanged', () => {
      expect(attachDisplayMetadata(null)).toBeNull();
      expect(attachDisplayMetadata(undefined)).toBeUndefined();
    });

    test('authoritatively resolves and attaches sanitized displays to event objects', () => {
      const events = [
        {
          timestamp: '2026-10-05T10:00:00Z',
          category: 'hardware',
          field: 'enclosure.environment_targets.temperature_day.min_c',
          action: 'changed',
          old_value: 20,
          old_value_state: 'recorded',
          old_value_available: true,
          new_value: 22.22,
          new_value_state: 'recorded',
          new_value_available: true
        },
        {
          timestamp: '2026-10-06T10:00:00Z',
          category: 'schedule',
          field: 'schedules.fogger[0].duration_minutes',
          action: 'added',
          old_value: null,
          old_value_state: 'unset',
          old_value_available: true,
          new_value: 60,
          new_value_state: 'recorded',
          new_value_available: true
        },
        null
      ];

      attachDisplayMetadata(events, { temperatureUnit: 'f' });

      expect(events[0].old_display).toBe('68 °F');
      expect(events[0].new_display).toBe('72 °F');
      expect(events[1].old_display).toBe('(unset)');
      expect(events[1].new_display).toBe('1 h');
    });
  });
});
