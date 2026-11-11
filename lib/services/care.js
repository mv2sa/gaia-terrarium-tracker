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

  function sanitizeRange(raw = {}, { minAllowed = -Infinity, maxAllowed = Infinity } = {}) {
    const min = finiteOrNull(raw.min_c ?? raw.min_pct);
    const max = finiteOrNull(raw.max_c ?? raw.max_pct);
    const keyMin = Object.prototype.hasOwnProperty.call(raw, 'min_pct') ? 'min_pct' : 'min_c';
    const keyMax = Object.prototype.hasOwnProperty.call(raw, 'max_pct') ? 'max_pct' : 'max_c';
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

  function sanitizeEnvironmentTargets(targets = {}) {
    const temperatureBounds = { minAllowed: -20, maxAllowed: 60 };
    const humidityBounds = { minAllowed: 0, maxAllowed: 100 };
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
