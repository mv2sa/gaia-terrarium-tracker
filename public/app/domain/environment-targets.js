// Pure environment-target normalization/range helpers extracted from
// public/app.js. These operate only on plain data (baseline objects,
// numbers) with no DOM or module-level state, so they can be required
// without changing runtime behavior in the browser.

function finiteOrNull(value) {
  if (typeof value !== 'number' &&
      (typeof value !== 'string' || !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim()))) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function validRange(min, max) {
  return Number.isFinite(min) && Number.isFinite(max) && min <= max ? { min, max } : null;
}

function validPctRange(min, max) {
  return min >= 0 && max <= 100 ? validRange(min, max) : null;
}

// Missing periods on older records inherit the single humidity range. An
// explicitly cleared period must stay empty in both the editor and charts.
function humidityPeriod(raw, key) {
  return (Object.hasOwn(raw, key) ? raw[key] : raw.humidity) ?? {};
}

function normalizeEnvironmentTargets(baseline = {}) {
  const raw = baseline?.environment_targets || {};
  const humidityDaySource = humidityPeriod(raw, 'humidity_day');
  const humidityNightSource = humidityPeriod(raw, 'humidity_night');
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
  const num = finiteOrNull(value);
  if (num === null) return '';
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
  humidityPeriod,
  normalizeEnvironmentTargets,
  formatTargetInputValue
};
