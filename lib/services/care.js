'use strict';

function createCareService() {
  function withConfigDefaults(config = {}) {
    const rest = { ...config };
    for (const key of ['analysisMode', 'llmMode', 'llmTaskRouting', 'processingMode', 'batchHour', 'dailyReportHour', 'uploadInstructions']) delete rest[key];
    return { ...rest, temperatureUnit: rest.temperatureUnit === 'f' ? 'f' : 'c',
      overviewSensor: rest.overviewSensor === undefined ? { mode: 'named', selectedProbe: null, meanProbes: [] } :
        { meanProbes: [], ...rest.overviewSensor } };
  }

  function finiteOrNull(value) {
    if (value === null || value === undefined || value === '') return null;
    if (typeof value !== 'number' && typeof value !== 'string') return null;
    if (typeof value === 'string' && value.trim() === '') return null;
    const n = typeof value === 'number' ? value : Number(value);
    return Number.isFinite(n) ? n : null;
  }

  function roundTemperatureTarget(value) {
    return Math.round(Number(value) * 100) / 100;
  }

  function sanitizeRange(raw = {}, { minAllowed = -Infinity, maxAllowed = Infinity, unit } = {}) {
    // A missing endpoint must use the same unit as its sibling. Never project
    // an incomplete humidity pair as one Celsius and one percentage field.
    const suffix = unit || (Object.hasOwn(raw, 'min_pct') || Object.hasOwn(raw, 'max_pct') ? 'pct' : 'c');
    const keyMin = `min_${suffix}`;
    const keyMax = `max_${suffix}`;
    const min = finiteOrNull(raw[keyMin]);
    const max = finiteOrNull(raw[keyMax]);
    if (min === null || max === null || min < minAllowed || max > maxAllowed || min > max) {
      return { [keyMin]: null, [keyMax]: null };
    }
    return keyMin === 'min_c'
      ? { [keyMin]: roundTemperatureTarget(min), [keyMax]: roundTemperatureTarget(max) }
      : { [keyMin]: min, [keyMax]: max };
  }

  function hasCompleteRange(range = {}, minKey, maxKey) {
    return range[minKey] !== null && range[minKey] !== undefined && range[maxKey] !== null && range[maxKey] !== undefined;
  }

  function invalidTarget(group, key, message) {
    throw Object.assign(new Error(message), { status: 400, code: 'BASELINE_TARGET_INVALID',
      field: ['environment_targets', group, key].filter(Boolean).join('.') });
  }

  // Reads tolerate incomplete historical evidence. Writes must never turn rejected input into
  // an intentional deletion. A submitted range is a pair, even for a sparse baseline patch.
  function validateRange(group, range, unit, bounds) {
    if (range === undefined || range === null) return;
    const min = `min_${unit}`;
    const max = `max_${unit}`;
    const incomplete = 'Enter both ends of the range or clear both fields.';
    if (typeof range !== 'object' || Array.isArray(range) || !Object.hasOwn(range, min)) invalidTarget(group, min, incomplete);
    if (!Object.hasOwn(range, max)) invalidTarget(group, max, incomplete);
    const empty = value => value === null || (typeof value === 'string' && !value.trim());
    const otherUnit = unit === 'c' ? 'pct' : 'c';
    if (Object.hasOwn(range, `min_${otherUnit}`) || Object.hasOwn(range, `max_${otherUnit}`)) {
      invalidTarget(group, min, 'Use the displayed unit for both ends of the range.');
    }
    if (empty(range[min]) && empty(range[max])) return;
    for (const key of [min, max]) {
      const value = finiteOrNull(range[key]);
      if (value === null) invalidTarget(group, key, incomplete);
      if (value < bounds.minAllowed || value > bounds.maxAllowed) invalidTarget(group, key, 'Enter a value within the allowed range.');
    }
    if (Number(range[min]) > Number(range[max])) invalidTarget(group, min, 'The minimum must not exceed the maximum.');
  }

  function sanitizeEnvironmentTargets(targets = {}, { strict = false } = {}) {
    const temperatureBounds = { minAllowed: -20, maxAllowed: 60, unit: 'c' };
    const humidityBounds = { minAllowed: 0, maxAllowed: 100, unit: 'pct' };
    if (strict) {
      if (typeof targets !== 'object' || Array.isArray(targets)) invalidTarget(null, null, 'Enter target ranges or clear them.');
      for (const group of ['temperature_day', 'temperature_night', 'temperature_basking']) validateRange(group, targets[group], 'c', temperatureBounds);
      for (const group of ['humidity_day', 'humidity_night', 'humidity']) validateRange(group, targets[group], 'pct', humidityBounds);
    }
    const emptyHumidityRange = { min_pct: null, max_pct: null };
    const legacyHumidity = sanitizeRange(targets.humidity || emptyHumidityRange, humidityBounds);
    const humidityDay = sanitizeRange(targets.humidity_day || targets.humidity || emptyHumidityRange, humidityBounds);
    const humidityNight = sanitizeRange(targets.humidity_night || targets.humidity || emptyHumidityRange, humidityBounds);
    const humidity = hasCompleteRange(legacyHumidity, 'min_pct', 'max_pct')
      ? legacyHumidity
      : (hasCompleteRange(humidityDay, 'min_pct', 'max_pct') ? humidityDay : humidityNight);
    return {
      temperature_day: sanitizeRange(targets.temperature_day || {}, temperatureBounds),
      temperature_night: sanitizeRange(targets.temperature_night || {}, temperatureBounds),
      temperature_basking: sanitizeRange(targets.temperature_basking || {}, temperatureBounds),
      humidity_day: humidityDay,
      humidity_night: humidityNight,
      humidity,
      source: targets.source || 'manual'
    };
  }

  function hasAnyEnvironmentTarget(targets = {}) {
    return hasCompleteRange(targets.temperature_day, 'min_c', 'max_c') ||
      hasCompleteRange(targets.temperature_night, 'min_c', 'max_c') ||
      hasCompleteRange(targets.temperature_basking, 'min_c', 'max_c') ||
      hasCompleteRange(targets.humidity_day, 'min_pct', 'max_pct') ||
      hasCompleteRange(targets.humidity_night, 'min_pct', 'max_pct') ||
      hasCompleteRange(targets.humidity, 'min_pct', 'max_pct');
  }

  return { withConfigDefaults, finiteOrNull, roundTemperatureTarget, sanitizeRange, sanitizeEnvironmentTargets, hasCompleteRange, hasAnyEnvironmentTarget };
}

module.exports = { createCareService };
