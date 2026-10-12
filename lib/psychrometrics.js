'use strict';

const MAGNUS_B = 17.62;
const MAGNUS_C_C = 243.12;
const MIN_TEMPERATURE_C = -40;
const MAX_TEMPERATURE_C = 60;

/**
 * Return the WMO/Sonntag Magnus dew point over liquid water, or null when
 * temperature and relative humidity are not a valid co-temporal pair.
 */
function calculateDewPointC(temperatureC, relativeHumidityPct) {
  if (!Number.isFinite(temperatureC) ||
      temperatureC < MIN_TEMPERATURE_C ||
      temperatureC > MAX_TEMPERATURE_C ||
      !Number.isFinite(relativeHumidityPct) ||
      relativeHumidityPct <= 0 ||
      relativeHumidityPct > 100) {
    return null;
  }
  if (relativeHumidityPct === 100) return temperatureC;
  const alpha = (MAGNUS_B * temperatureC) / (MAGNUS_C_C + temperatureC) +
    Math.log(relativeHumidityPct / 100);
  return (MAGNUS_C_C * alpha) / (MAGNUS_B - alpha);
}

module.exports = {
  MAGNUS_B,
  MAGNUS_C_C,
  MIN_TEMPERATURE_C,
  MAX_TEMPERATURE_C,
  calculateDewPointC
};
