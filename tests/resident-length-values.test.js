'use strict';

const {
  LENGTH_FACTORS,
  VALID_MEASUREMENT_TYPES,
  RESERVED_LABELS,
  lengthError,
  validLengthUnit,
  canonicalLengthMillimetres,
  measuredLengthDate,
  lengthCivilClock,
  lengthDateOccupied,
  stableLengthPayload,
  validateLengthLabelStructure,
  validateMeasurementClassification,
  validateResidentLengthPreferences
} = require('../lib/resident-length-values');

describe('resident-length-values', () => {
  describe('canonicalLengthMillimetres', () => {
    test.each([
      ['120.50', 'mm', '120.5'],
      ['1', 'mm', '1'],
      ['10', 'mm', '10'],
      ['12.05', 'cm', '120.5'],
      ['1', 'cm', '10'],
      ['1', 'in', '25.4'],
      ['0.5', 'in', '12.7'],
      ['10', 'in', '254'],
      ['0.000001', 'in', '0.0000254'],
      ['0001.00', 'in', '25.4'],
      ['999999999999.999999', 'mm', '999999999999.999999'],
      ['999999999999.999999', 'in', '25399999999999.9999746']
    ])('converts %s %s to exact millimetres %s', (value, unit, mm) => {
      expect(canonicalLengthMillimetres(value, unit)).toBe(mm);
    });

    test.each([
      '0', '0.000000', '-1', '+1', '.1', '1.', '1e2', 'NaN', 'Infinity',
      '1.0000001', '1000000000000', ' 1', 1, null, undefined, {}
    ])('rejects technical invalid input %s', value => {
      expect(() => canonicalLengthMillimetres(value, 'mm')).toThrow('LENGTH_INVALID_VALUE');
    });

    test.each(['g', 'oz', 'm', 'MM', 'cm ', null, undefined])('rejects invalid unit %s', unit => {
      expect(() => canonicalLengthMillimetres('1', unit)).toThrow('LENGTH_INVALID_VALUE');
    });
  });

  describe('measuredLengthDate', () => {
    test.each(['2026-10-02', '2024-02-29', '2000-02-29', '0001-01-01', '9999-12-31'])(
      'accepts real Gregorian date %s',
      date => {
        expect(measuredLengthDate(date)).toBe(date);
      }
    );

    test.each([
      null, [], '2026-01-01T00:00:00', '2026-02-30', '1900-02-29', '0000-01-01',
      '2026-1-01', '2026-00-01', '2026-13-01', '2026-01-00'
    ])('rejects invalid date %s', value => {
      expect(() => measuredLengthDate(value)).toThrow('LENGTH_INVALID_DATE');
    });
  });

  describe('lengthCivilClock and lengthDateOccupied', () => {
    test('formats today in installation timezone and handles clock errors', () => {
      const clock = lengthCivilClock('UTC');
      expect(clock(Date.parse('2026-10-02T12:00:00Z'))).toBe('2026-10-02');
      expect(() => lengthCivilClock('Invalid/Zone')).toThrow('LENGTH_CLOCK_UNAVAILABLE');
    });

    test('checks resident occupancy interval', () => {
      const authority = {
        installation_timezone: 'UTC',
        periods: [
          { resident_id: 'res', start_at: '2026-01-01T00:00:00Z', end_at: '2026-12-31T23:59:59Z' }
        ]
      };
      expect(lengthDateOccupied('2026-06-01', authority, 'res', 'UTC')).toBe(true);
      expect(lengthDateOccupied('2025-06-01', authority, 'res', 'UTC')).toBe(false);
    });
  });

  describe('stableLengthPayload', () => {
    test('serializes objects stably without numerical coercion', () => {
      expect(stableLengthPayload({ b: ['120.50', null], a: 'mm' })).toBe('{"a":"mm","b":["120.50",null]}');
    });
  });

  describe('validateLengthLabelStructure', () => {
    test('accepts valid 1-40 codepoint strings without C0/C1 controls', () => {
      expect(validateLengthLabelStructure('Tail')).toBe(true);
      expect(validateLengthLabelStructure('Snout-vent')).toBe(true);
      expect(validateLengthLabelStructure('🦎'.repeat(40))).toBe(true);
    });

    test('rejects non-strings, empty, >40 codepoints, or C0/C1 controls', () => {
      expect(validateLengthLabelStructure(null)).toBe(false);
      expect(validateLengthLabelStructure('')).toBe(false);
      expect(validateLengthLabelStructure('a'.repeat(41))).toBe(false);
      expect(validateLengthLabelStructure('🦎'.repeat(41))).toBe(false);
      expect(validateLengthLabelStructure('Tail\u0000')).toBe(false);
      expect(validateLengthLabelStructure('Tail\u001f')).toBe(false);
      expect(validateLengthLabelStructure('Tail\u007f')).toBe(false);
      expect(validateLengthLabelStructure('Tail\u0085')).toBe(false);
    });
  });

  describe('validateMeasurementClassification', () => {
    test('validates standard svl and total types with null label', () => {
      expect(validateMeasurementClassification('svl', null)).toEqual({
        measurement_type: 'svl',
        measurement_label: null,
        series_key: 'svl'
      });
      expect(validateMeasurementClassification('total', null)).toEqual({
        measurement_type: 'total',
        measurement_label: null,
        series_key: 'total'
      });
      expect(() => validateMeasurementClassification('svl', 'label')).toThrow('LENGTH_INVALID_LABEL');
      expect(() => validateMeasurementClassification('total', '')).toThrow('LENGTH_INVALID_LABEL');
    });

    test('validates custom other type with strict NFC, spacing, codepoint and control rules', () => {
      expect(validateMeasurementClassification('other', 'Tail Length')).toEqual({
        measurement_type: 'other',
        measurement_label: 'Tail Length',
        series_key: 'other:Tail Length'
      });
      expect(validateMeasurementClassification('other', 'Carapace Width 🦎')).toEqual({
        measurement_type: 'other',
        measurement_label: 'Carapace Width 🦎',
        series_key: 'other:Carapace Width 🦎'
      });

      // non-string or empty/null
      expect(() => validateMeasurementClassification('other', null)).toThrow('LENGTH_INVALID_LABEL');
      expect(() => validateMeasurementClassification('other', '')).toThrow('LENGTH_INVALID_LABEL');
      expect(() => validateMeasurementClassification('other', 123)).toThrow('LENGTH_INVALID_LABEL');

      // non-NFC normalized (e.g. NFD combining character)
      const nfd = 'e\u0301'; // é decomposed
      expect(() => validateMeasurementClassification('other', nfd)).toThrow('LENGTH_INVALID_LABEL');

      // whitespace rules
      expect(() => validateMeasurementClassification('other', ' Tail')).toThrow('LENGTH_INVALID_LABEL');
      expect(() => validateMeasurementClassification('other', 'Tail ')).toThrow('LENGTH_INVALID_LABEL');
      expect(() => validateMeasurementClassification('other', 'Tail  Length')).toThrow('LENGTH_INVALID_LABEL');
      expect(() => validateMeasurementClassification('other', 'Tail\tLength')).toThrow('LENGTH_INVALID_LABEL');
      expect(() => validateMeasurementClassification('other', 'Tail\u00a0Length')).toThrow('LENGTH_INVALID_LABEL');

      // BiDi and control characters
      expect(() => validateMeasurementClassification('other', 'Tail\u200eLength')).toThrow('LENGTH_INVALID_LABEL');
      expect(() => validateMeasurementClassification('other', 'Tail\u0000Length')).toThrow('LENGTH_INVALID_LABEL');
      expect(() => validateMeasurementClassification('other', 'Tail\u0378Length')).toThrow('LENGTH_INVALID_LABEL'); // unassigned

      // codepoints limit > 40
      expect(() => validateMeasurementClassification('other', 'a'.repeat(41))).toThrow('LENGTH_INVALID_LABEL');

      // reserved labels
      expect(() => validateMeasurementClassification('other', 'svl')).toThrow('LENGTH_LABEL_RESERVED');
      expect(() => validateMeasurementClassification('other', 'SVL')).toThrow('LENGTH_LABEL_RESERVED');
      expect(() => validateMeasurementClassification('other', 'total')).toThrow('LENGTH_LABEL_RESERVED');
      expect(() => validateMeasurementClassification('other', 'Total Length')).toThrow('LENGTH_LABEL_RESERVED');
      expect(() => validateMeasurementClassification('other', 'snout-vent length')).toThrow('LENGTH_LABEL_RESERVED');
    });

    test('rejects unrecognized measurement type with LENGTH_INVALID_TYPE', () => {
      expect(() => validateMeasurementClassification('custom', 'Tail')).toThrow('LENGTH_INVALID_TYPE');
      expect(() => validateMeasurementClassification(null, null)).toThrow('LENGTH_INVALID_TYPE');
    });

    test('isValidReadSeriesKey accepts svl, total and structurally valid other labels', () => {
      const { isValidReadSeriesKey } = require('../lib/resident-length-values');
      expect(isValidReadSeriesKey('svl')).toBe(true);
      expect(isValidReadSeriesKey('total')).toBe(true);
      expect(isValidReadSeriesKey('other:Tail')).toBe(true);
      expect(isValidReadSeriesKey('other:Snout 🦎')).toBe(true);
      expect(isValidReadSeriesKey('other:e\u0301')).toBe(true); // non-NFC structural is valid on read
      expect(isValidReadSeriesKey('other:')).toBe(false);
      expect(isValidReadSeriesKey('other:Tail\tBad')).toBe(false);
      expect(isValidReadSeriesKey('banana')).toBe(false);
      expect(isValidReadSeriesKey(null)).toBe(false);
      expect(isValidReadSeriesKey(123)).toBe(false);
    });
  });

  describe('validateResidentLengthPreferences', () => {
    test('accepts valid preference documents with mm, cm, in and additive fields', () => {
      expect(validateResidentLengthPreferences({ version: 1, residents: {} })).toBe(true);
      expect(validateResidentLengthPreferences({ version: 1, residents: { r1: { unit: 'mm' } } })).toBe(true);
      expect(validateResidentLengthPreferences({ version: 1, residents: { r1: { unit: 'cm' }, r2: { unit: 'in', extra: 123 } } })).toBe(true);
      expect(validateResidentLengthPreferences({ version: 1, future_prop: 'ok', residents: { r1: { unit: 'mm' } } })).toBe(true);
    });

    test('rejects invalid preference documents or rows', () => {
      expect(validateResidentLengthPreferences(null)).toBe(false);
      expect(validateResidentLengthPreferences(undefined)).toBe(false);
      expect(validateResidentLengthPreferences([])).toBe(false);
      expect(validateResidentLengthPreferences({ version: 2, residents: {} })).toBe(false);
      expect(validateResidentLengthPreferences({ version: 1 })).toBe(false);
      expect(validateResidentLengthPreferences({ version: 1, residents: null })).toBe(false);
      expect(validateResidentLengthPreferences({ version: 1, residents: [] })).toBe(false);
      expect(validateResidentLengthPreferences({ version: 1, residents: { r1: null } })).toBe(false);
      expect(validateResidentLengthPreferences({ version: 1, residents: { r1: { unit: 'g' } } })).toBe(false);
      expect(validateResidentLengthPreferences({ version: 1, residents: { r1: {} } })).toBe(false);
    });
  });
});
