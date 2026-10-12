import { describe, expect, it } from 'vitest';
import { displayWeight, sourceGrams, validWeight, validDate, installationDate, formatWeightDate, weightAxisLabel } from '../../public/app/features/weights/values.js';

describe('resident weight decimal presentation', () => {
  it('uses exact source factors without display rounding', () => {
    expect(sourceGrams('0.000001', 'oz')).toBe('0.000028349523125');
    expect(sourceGrams('1', 'lb')).toBe('453.59237');
    expect(sourceGrams('1.200000', 'kg')).toBe('1200');
    expect(sourceGrams('00042.50', 'g')).toBe('42.5');
  });
  it.each([
    ['g', 'kg', '0.001249999', '0.00125', '0.001250001', '1.2', '1.3'],
    ['oz', 'g', '28.491270740624', '28.491270740625', '28.491270740626', '1', '1.01'],
    ['lb', 'g', '559.959780764999', '559.959780765', '559.959780765001', '1.234', '1.235'],
    ['kg', 'g', '1234.499999', '1234.5', '1234.500001', '1.234', '1.235']
  ])('rounds converted %s exactly half up below, at and above a tie', (unit, sourceUnit, below, tie, above, down, up) => {
    expect(displayWeight(below, unit, sourceUnit)).toBe(down);
    expect(displayWeight(tie, unit, sourceUnit)).toBe(up);
    expect(displayWeight(above, unit, sourceUnit)).toBe(up);
  });
  it.each([
    ['g', 'kg', '0.880000', '880'], ['oz', 'lb', '2.15625', '34.5'],
    ['lb', 'oz', '16.000000', '1'], ['kg', 'g', '1200', '1.2']
  ])('trims only converted fractional trailing zeros for %s', (unit, sourceUnit, value, expected) => {
    expect(displayWeight(value, unit, sourceUnit)).toBe(expected);
  });
  it.each(['g', 'oz', 'lb', 'kg'])('keeps the full entered decimal in its own unit %s', unit => {
    expect(displayWeight('00040.00', unit, unit)).toBe('40');
    expect(displayWeight('0001.234567', unit, unit)).toBe('1.234567');
    expect(displayWeight('0.000001', unit, unit)).toBe('0.000001');
    expect(displayWeight('999999999999.999999', unit, unit)).toBe('999999999999.999999');
  });
  it.each([
    ['g', 'kg', '0.000001', '<0.1'], ['oz', 'g', '0.000001', '<0.01'],
    ['lb', 'g', '0.000001', '<0.001'], ['kg', 'g', '0.000001', '<0.001']
  ])('never labels a tiny positive conversion to %s as zero', (unit, sourceUnit, value, expected) => {
    expect(displayWeight(value, unit, sourceUnit)).toBe(expected);
    expect(displayWeight('0.000000000000001', unit, sourceUnit)).toBe(expected);
    expect(displayWeight('0', unit)).toBe('0');
  });
  it.each([
    ['g', 'kg', '1000000000000000'], ['oz', 'kg', '35273961949580.41'],
    ['lb', 'kg', '2204622621848.776'], ['kg', 'g', '1000000000']
  ])('keeps large converted %s values precise', (unit, sourceUnit, expected) => {
    expect(displayWeight('999999999999.999999', unit, sourceUnit)).toBe(expected);
  });
  it('defaults existing two-argument calls to a source value in grams', () => {
    expect(displayWeight('880', 'oz')).toBe('31.04');
    expect(displayWeight('980', 'lb')).toBe('2.161');
    expect(displayWeight('00040.123456', 'g')).toBe('40.123456');
  });
  it('rounds generated axis labels with the same precision, including scientific notation', () => {
    expect(weightAxisLabel(34.505, 'oz')).toBe('34.51');
    expect(weightAxisLabel(34.5, 'oz')).toBe('34.5');
    expect(weightAxisLabel(1e-7, 'g')).toBe('<0.1');
    expect(weightAxisLabel(-1e-7, 'g')).toBe('>-0.1');
    expect(weightAxisLabel(1e21, 'kg')).toBe('1000000000000000000000');
    expect(weightAxisLabel(1.2345e-3, 'kg')).toBe('0.001');
  });
  it('never admits exponent, floating point coercion, spaces, zero or extra precision into source input', () => {
    for (const invalid of ['0', '0.000000', '.5', '1.', ' 1', '1 ', '1e2', '-1', '+1', '1.0000001', '1234567890123', 'Infinity', 'NaN', 42]) expect(validWeight(invalid)).toBe(false);
    for (const valid of ['42.50', '00001.0', '0.000001', '999999999999.999999']) expect(validWeight(valid)).toBe(true);
    expect(() => sourceGrams('1', 'stone')).toThrow();
    expect(() => displayWeight('1e2', 'g')).toThrow();
    expect(() => displayWeight('1', 'stone', 'g')).toThrow();
    expect(() => displayWeight('1', 'g', 'stone')).toThrow();
  });
});

describe('installation calendar dates', () => {
  it('accepts real leap and clock-change dates without inventing a measurement instant', () => {
    for (const value of ['2024-02-29', '2026-03-08', '2026-11-01', '0001-01-01']) expect(validDate(value)).toBe(true);
    for (const value of ['2026-02-29', '2026-02-30', '0000-01-01', '2026-01-01T12:00', '2026-1-1', '', null]) expect(validDate(value)).toBe(false);
  });
  it('uses installation today and formats calendar labels without browser-zone shifts or clocks', () => {
    expect(installationDate('2026-08-01T00:00:00Z', 'America/Los_Angeles')).toBe('2026-07-31');
    expect(installationDate('2026-08-01T20:00:00Z', 'Asia/Kathmandu')).toBe('2026-08-02');
    expect(formatWeightDate('2026-01-01')).toContain('2026');
    expect(formatWeightDate('2026-01-01')).not.toMatch(/AM|PM|00:00/);
  });
});
