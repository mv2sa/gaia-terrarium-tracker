// Pure environment-target normalization/range helpers extracted from
// public/app.js. These operate only on plain data (baseline objects,
// numbers) with no DOM or module-level state, so they can be required
// without changing runtime behavior in the browser.

function finiteOrNull(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function validRange(min, max) {
  return min !== null && max !== null && min <= max ? { min, max } : null;
}

function validPctRange(min, max) {
  return min !== null && max !== null && min >= 0 && max <= 100 && min <= max ? { min, max } : null;
}

function normalizeEnvironmentTargets(baseline = {}) {
  const raw = baseline.environment_targets || {};
  // Backward compatibility: older baselines only have a single `humidity` band. When
  // `humidity_day`/`humidity_night` are absent, fall back to that legacy band for both.
  const humidityDaySource = raw.humidity_day || raw.humidity || {};
  const humidityNightSource = raw.humidity_night || raw.humidity || {};
  const humidityDay = validPctRange(finiteOrNull(humidityDaySource.min_pct), finiteOrNull(humidityDaySource.max_pct));
  const humidityNight = validPctRange(finiteOrNull(humidityNightSource.min_pct), finiteOrNull(humidityNightSource.max_pct));
  // Legacy `humidity` field, kept for consumers that don't yet know about day/night bands.
  const legacyHumidity = validPctRange(finiteOrNull(raw.humidity?.min_pct), finiteOrNull(raw.humidity?.max_pct));
  const humidity = legacyHumidity || humidityDay || humidityNight;
  return {
    tempDay: validRange(finiteOrNull(raw.temperature_day?.min_c), finiteOrNull(raw.temperature_day?.max_c)),
    tempNight: validRange(finiteOrNull(raw.temperature_night?.min_c), finiteOrNull(raw.temperature_night?.max_c)),
    tempBasking: validRange(finiteOrNull(raw.temperature_basking?.min_c), finiteOrNull(raw.temperature_basking?.max_c)),
    humidityDay,
    humidityNight,
    humidity,
    source: raw.source || 'manual'
  };
}

function formatTargetInputValue(value) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '';
  const num = Number(value);
  const nearestInt = Math.round(num);
  if (Math.abs(num - nearestInt) < 0.09) {
    return String(nearestInt);
  }
  return String(Math.round(num * 10) / 10);
}

export {
  finiteOrNull,
  validRange,
  validPctRange,
  normalizeEnvironmentTargets,
  formatTargetInputValue
};
