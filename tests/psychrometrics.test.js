'use strict';

const {
  MAGNUS_B,
  MAGNUS_C_C,
  MIN_TEMPERATURE_C,
  MAX_TEMPERATURE_C,
  calculateDewPointC
} = require('../lib/psychrometrics');

describe('psychrometrics', () => {
  test('uses the frozen WMO/Sonntag Magnus constants and reference vectors', () => {
    expect(MAGNUS_B).toBe(17.62);
    expect(MAGNUS_C_C).toBe(243.12);
    expect(MIN_TEMPERATURE_C).toBe(-40);
    expect(MAX_TEMPERATURE_C).toBe(60);
    expect(calculateDewPointC(20, 50)).toBeCloseTo(9.26, 2);
    expect(calculateDewPointC(25, 70)).toBeCloseTo(19.15, 2);
    expect(calculateDewPointC(25, 85)).toBeCloseTo(22.30, 2);
    expect(calculateDewPointC(30, 50)).toBeCloseTo(18.44, 2);
  });

  test('preserves saturation exactly and rejects invalid or unpaired inputs', () => {
    expect(calculateDewPointC(25, 100)).toBe(25);
    expect(calculateDewPointC(-40, 100)).toBe(-40);
    expect(calculateDewPointC(60, 100)).toBe(60);
    for (const pair of [
      [null, 50], [20, null], [NaN, 50], [20, Infinity],
      [-40.01, 50], [60.01, 50], [20, 0], [20, -1], [20, 100.01]
    ]) {
      expect(calculateDewPointC(...pair)).toBeNull();
    }
  });
});
