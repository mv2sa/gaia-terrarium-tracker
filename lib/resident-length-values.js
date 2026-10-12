'use strict';

const {
  measurementError,
  canonicalMeasurementScaled,
  measuredCivilDate,
  measurementCivilClock,
  measurementDateOccupied,
  stableMeasurementPayload
} = require('./resident-measurement-core');

const LENGTH_FACTORS = Object.freeze({
  mm: ['1', 0],
  cm: ['10', 0],
  in: ['254', 1]
});

const VALID_MEASUREMENT_TYPES = Object.freeze(new Set(['svl', 'total', 'other']));
const RESERVED_LABELS = Object.freeze(new Set(['svl', 'total', 'total length', 'snout-vent length']));

const lengthError = (code, status = 400) => measurementError('LENGTH', code, status);
const validLengthUnit = unit => typeof unit === 'string' && Object.hasOwn(LENGTH_FACTORS, unit);

function canonicalLengthMillimetres(value, unit) {
  return canonicalMeasurementScaled(value, unit, LENGTH_FACTORS, 'LENGTH');
}

function measuredLengthDate(value) {
  return measuredCivilDate(value, 'LENGTH');
}

function lengthCivilClock(timezone) {
  return measurementCivilClock(timezone, 'LENGTH');
}

function lengthDateOccupied(date, authority, residentId, timezone) {
  return measurementDateOccupied(date, authority, residentId, timezone, 'LENGTH');
}

function stableLengthPayload(value) {
  return stableMeasurementPayload(value);
}

function validateLengthLabelStructure(label) {
  if (typeof label !== 'string') return false;
  const codepoints = [...label];
  if (codepoints.length < 1 || codepoints.length > 40) return false;
  if (/[\u0000-\u001f\u007f-\u009f]/.test(label)) return false;
  return true;
}

function isValidReadSeriesKey(key) {
  if (typeof key !== 'string') return false;
  if (key === 'svl' || key === 'total') return true;
  if (key.startsWith('other:')) {
    return validateLengthLabelStructure(key.slice(6));
  }
  return false;
}

function validateMeasurementClassification(type, label) {
  if (typeof type !== 'string' || !VALID_MEASUREMENT_TYPES.has(type)) {
    throw lengthError('LENGTH_INVALID_TYPE');
  }
  if (type === 'svl' || type === 'total') {
    if (label !== null) throw lengthError('LENGTH_INVALID_LABEL');
    return { measurement_type: type, measurement_label: null, series_key: type };
  }
  if (typeof label !== 'string' || !label) {
    throw lengthError('LENGTH_INVALID_LABEL');
  }
  if (label.normalize('NFC') !== label) {
    throw lengthError('LENGTH_INVALID_LABEL');
  }
  const codepoints = [...label];
  if (codepoints.length < 1 || codepoints.length > 40) {
    throw lengthError('LENGTH_INVALID_LABEL');
  }
  if (label.startsWith(' ') || label.endsWith(' ') || label.includes('  ')) {
    throw lengthError('LENGTH_INVALID_LABEL');
  }
  if (/\p{Cn}|\p{Cc}|\p{Cf}|\p{Cs}|[^\S ]/u.test(label)) {
    throw lengthError('LENGTH_INVALID_LABEL');
  }
  if (RESERVED_LABELS.has(label.toLowerCase())) {
    throw lengthError('LENGTH_LABEL_RESERVED');
  }
  return { measurement_type: 'other', measurement_label: label, series_key: `other:${label}` };
}

function validateResidentLengthPreferences(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.version !== 1 ||
      !value.residents || typeof value.residents !== 'object' || Array.isArray(value.residents)) {
    return false;
  }
  for (const row of Object.values(value.residents)) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return false;
    if (!validLengthUnit(row.unit)) return false;
  }
  return true;
}

module.exports = {
  LENGTH_FACTORS,
  VALID_MEASUREMENT_TYPES,
  RESERVED_LABELS,
  lengthError,
  validLengthUnit,
  canonicalLengthMillimetres,
  measuredLengthDate,
  lengthCivilClock,
  lengthDateOccupied,
  stableLengthPayload,
  validateLengthLabelStructure,
  isValidReadSeriesKey,
  validateMeasurementClassification,
  validateResidentLengthPreferences
};
