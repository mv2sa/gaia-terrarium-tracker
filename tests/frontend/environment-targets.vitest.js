import { describe, expect, it } from 'vitest';
import {
  finiteOrNull,
  validRange,
  validPctRange,
  normalizeEnvironmentTargets,
  formatTargetInputValue
} from '../../public/app/domain/environment-targets.js';

describe('domain/environment-targets', () => {
  it('coerces values to a finite number or null', () => {
    expect(finiteOrNull('3.5')).toBe(3.5);
    expect(finiteOrNull('bad')).toBeNull();
    expect(finiteOrNull(undefined)).toBeNull();
  });

  it('validates min/max ranges', () => {
    expect(validRange(1, 2)).toEqual({ min: 1, max: 2 });
    expect(validRange(3, 2)).toBeNull();
    expect(validRange(null, 2)).toBeNull();
  });

  it('validates percent ranges within 0-100', () => {
    expect(validPctRange(0, 100)).toEqual({ min: 0, max: 100 });
    expect(validPctRange(-1, 50)).toBeNull();
    expect(validPctRange(50, 101)).toBeNull();
    expect(validPctRange(60, 50)).toBeNull();
  });

  it('normalizes a baseline environment_targets block', () => {
    const targets = normalizeEnvironmentTargets({
      environment_targets: {
        temperature_day: { min_c: 22, max_c: 28 },
        temperature_night: { min_c: 18, max_c: 22 },
        temperature_basking: { min_c: 30, max_c: 34 },
        humidity_day: { min_pct: 65, max_pct: 85 },
        humidity_night: { min_pct: 70, max_pct: 90 },
        humidity: { min_pct: 60, max_pct: 80 },
        source: 'generated'
      }
    });
    expect(targets).toEqual({
      tempDay: { min: 22, max: 28 },
      tempNight: { min: 18, max: 22 },
      tempBasking: { min: 30, max: 34 },
      humidityDay: { min: 65, max: 85 },
      humidityNight: { min: 70, max: 90 },
      humidity: { min: 60, max: 80 },
      source: 'generated'
    });
  });

  it('falls back humidity_day/humidity_night to the legacy humidity band when absent', () => {
    const targets = normalizeEnvironmentTargets({
      environment_targets: {
        humidity: { min_pct: 55, max_pct: 75 }
      }
    });
    expect(targets.humidityDay).toEqual({ min: 55, max: 75 });
    expect(targets.humidityNight).toEqual({ min: 55, max: 75 });
    expect(targets.humidity).toEqual({ min: 55, max: 75 });
  });

  it('derives the legacy humidity field from humidity_day when only day/night bands are present', () => {
    const targets = normalizeEnvironmentTargets({
      environment_targets: {
        humidity_day: { min_pct: 65, max_pct: 85 },
        humidity_night: { min_pct: 70, max_pct: 90 }
      }
    });
    expect(targets.humidity).toEqual({ min: 65, max: 85 });
  });

  it.each(['day', 'night'])('uses inherited humidity for an absent %s period but respects explicit clearing', period => {
    const other = period === 'day' ? 'night' : 'day';
    const raw = { humidity: { min_pct: 0, max_pct: 75 }, [`humidity_${other}`]: { min_pct: 60, max_pct: 80 } };
    const key = period === 'day' ? 'humidityDay' : 'humidityNight';
    expect(normalizeEnvironmentTargets({ environment_targets: raw })[key]).toEqual({ min: 0, max: 75 });
    raw[`humidity_${period}`] = null;
    expect(normalizeEnvironmentTargets({ environment_targets: raw })[key]).toBeNull();
  });

  it('defaults to manual source and nulls out invalid ranges when baseline is empty', () => {
    expect(normalizeEnvironmentTargets()).toEqual({
      tempDay: null,
      tempNight: null,
      tempBasking: null,
      humidityDay: null,
      humidityNight: null,
      humidity: null,
      source: 'manual'
    });
    expect(normalizeEnvironmentTargets({ environment_targets: { humidity: { min_pct: -5, max_pct: 200 } } }).humidity).toBeNull();
  });

  it('formats target input values, rounding to one decimal', () => {
    expect(formatTargetInputValue(22.24)).toBe('22.2');
    expect(formatTargetInputValue(null)).toBe('');
    expect(formatTargetInputValue('bad')).toBe('');
    expect(formatTargetInputValue(30)).toBe('30');
  });
});
