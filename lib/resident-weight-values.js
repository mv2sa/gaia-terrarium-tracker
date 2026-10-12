'use strict';

const {
  measurementError,
  canonicalMeasurementScaled,
  measuredCivilDate,
  measurementCivilClock,
  measurementDateOccupied,
  stableMeasurementPayload
} = require('./resident-measurement-core');

const FACTORS = Object.freeze({ g: ['1', 0], oz: ['28349523125', 9], lb: ['45359237', 5], kg: ['1000', 0] });
const weightError = (code, status = 400) => measurementError('WEIGHT', code, status);
const validWeightUnit = unit => typeof unit === 'string' && Object.hasOwn(FACTORS, unit);

function canonicalWeightGrams(value, unit) {
  return canonicalMeasurementScaled(value, unit, FACTORS, 'WEIGHT');
}

function measuredWeightDate(value) {
  return measuredCivilDate(value, 'WEIGHT');
}

function weightCivilClock(timezone) {
  return measurementCivilClock(timezone, 'WEIGHT');
}

function weightDateOccupied(date, authority, residentId, timezone) {
  return measurementDateOccupied(date, authority, residentId, timezone, 'WEIGHT');
}

function stableWeightPayload(value) {
  return stableMeasurementPayload(value);
}

function compareWeightGrams(valA, unitA, valB, unitB) {
  const gramsA = canonicalWeightGrams(valA, unitA);
  const gramsB = canonicalWeightGrams(valB, unitB);
  const [intA, fracA = ''] = gramsA.split('.');
  const [intB, fracB = ''] = gramsB.split('.');
  const scale = Math.max(fracA.length, fracB.length);
  const a = BigInt(intA) * (10n ** BigInt(scale)) + BigInt(fracA.padEnd(scale, '0') || '0');
  const b = BigInt(intB) * (10n ** BigInt(scale)) + BigInt(fracB.padEnd(scale, '0') || '0');
  return a < b ? -1 : (a > b ? 1 : 0);
}

function isValidWeightTarget(target) {
  if (!target || typeof target !== 'object' || Array.isArray(target)) return false;
  if (Object.keys(target).sort().join(',') !== 'lower,unit,upper') return false;
  if (!validWeightUnit(target.unit)) return false;
  try {
    return compareWeightGrams(target.lower, target.unit, target.upper, target.unit) <= 0;
  } catch (_) {
    return false;
  }
}

function validateResidentWeightPreferences(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.version !== 1 ||
      !value.residents || typeof value.residents !== 'object' || Array.isArray(value.residents)) {
    return false;
  }
  for (const row of Object.values(value.residents)) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return false;
    if (!validWeightUnit(row.unit)) return false;
    if (row.target !== undefined && !isValidWeightTarget(row.target)) return false;
  }
  return true;
}

module.exports = {
  canonicalWeightGrams,
  measuredWeightDate,
  weightCivilClock,
  weightDateOccupied,
  validWeightUnit,
  weightError,
  stableWeightPayload,
  compareWeightGrams,
  isValidWeightTarget,
  validateResidentWeightPreferences
};
