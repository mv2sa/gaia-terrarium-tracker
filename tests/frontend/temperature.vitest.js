import { describe, expect, it } from 'vitest';
import {
  unitFromConfig,
  unitLabel,
  convertTempC,
  convertDeltaC,
  formatConvertedTempF,
  formatConvertedDeltaF,
  looksLikeTemperatureDeltaContext,
  convertCelsiusTextToFahrenheit,
  displayTemperatureText
} from '../../public/app/domain/temperature.js';

describe('domain/temperature', () => {
  it('derives the active unit from config, defaulting to Celsius', () => {
    expect(unitFromConfig(null)).toBe('c');
    expect(unitFromConfig({})).toBe('c');
    expect(unitFromConfig({ temperatureUnit: 'f' })).toBe('f');
    expect(unitFromConfig({ temperatureUnit: 'c' })).toBe('c');
  });

  it('labels units', () => {
    expect(unitLabel('c')).toBe('°C');
    expect(unitLabel('f')).toBe('°F');
  });

  it('converts absolute temperatures based on unit', () => {
    expect(convertTempC(20, 'c')).toBe(20);
    expect(convertTempC(0, 'f')).toBe(32);
    expect(convertTempC(null, 'f')).toBeNull();
    expect(convertTempC(undefined, 'c')).toBeNull();
    expect(convertTempC('bad', 'c')).toBeNull();
  });

  it('converts deltas based on unit', () => {
    expect(convertDeltaC(5, 'c')).toBe(5);
    expect(convertDeltaC(5, 'f')).toBeCloseTo(9);
    expect(convertDeltaC(null, 'f')).toBeNull();
  });

  it('formats converted values, trimming trailing zeros', () => {
    expect(formatConvertedTempF(0)).toBe('32');
    expect(formatConvertedTempF(21.11)).toBe('70');
    expect(formatConvertedDeltaF('+5')).toBe('+9');
    expect(formatConvertedDeltaF(5)).toBe('9');
    expect(formatConvertedDeltaF(-5)).toBe('-9');
  });

  it('detects delta vs absolute temperature context', () => {
    expect(looksLikeTemperatureDeltaContext('gradient of 5', '5', 12, 13)).toBe(true);
    expect(looksLikeTemperatureDeltaContext('temp is 20', '20', 8, 10)).toBe(false);
    expect(looksLikeTemperatureDeltaContext('+5', '+5', 0, 2)).toBe(true);
  });

  it('rewrites Celsius text to Fahrenheit, respecting ranges and deltas', () => {
    expect(convertCelsiusTextToFahrenheit('20°C')).toBe('68 °F');
    expect(convertCelsiusTextToFahrenheit('20-25°C gradient')).toContain('°F');
    expect(convertCelsiusTextToFahrenheit('')).toBe('');
  });

  it('only converts display text when the unit is Fahrenheit and source is not already Fahrenheit', () => {
    expect(displayTemperatureText('20°C', 'c', 'f')).toBe('68 °F');
    expect(displayTemperatureText('20°C', 'c', 'c')).toBe('20°C');
    expect(displayTemperatureText('20°C', 'f', 'f')).toBe('20°C');
  });
});
