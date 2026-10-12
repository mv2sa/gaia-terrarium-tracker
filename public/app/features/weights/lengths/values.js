import { axisLabel, displayMeasurement, plotMeasurement } from '../measurements/decimal.js';
import { validDate, validWeight } from '../values.js';

export const LENGTH_UNITS = ['mm', 'cm', 'in'];
const FACTORS = { mm: 10n, cm: 100n, in: 254n };
const PLACES = { mm: 1, cm: 2, in: 3 };
export const displayLength = (value, unit, sourceUnit = 'mm', entered = true) => displayMeasurement(value, unit, sourceUnit, entered, FACTORS, PLACES);
export const plotLength = (value, unit) => plotMeasurement(value, unit, 'mm', FACTORS);
export const lengthAxisLabel = (value, unit) => axisLabel(value, unit, displayLength);
export const normalizeLengthLabel = value => value.normalize('NFC').trim().replace(/\s+/gu, ' ');
export function labelError(value) {
  if (['svl', 'total', 'total length', 'snout-vent length'].includes(value.toLowerCase())) return 'Use the standard measurement type instead of this label.';
  if (!value || [...value].length > 40 || /[\p{Cc}\p{Cf}\p{Cn}]/u.test(value)) return 'Enter a label of 1–40 characters without control characters.';
  return '';
}
export function seriesName(series) {
  return series.measurement_type === 'svl' ? 'Snout-Vent Length' : series.measurement_type === 'total' ? 'Total Length' : series.measurement_label;
}
export function classification(panel) {
  const measurement_type = panel.querySelector('#length-type').value;
  const measurement_label = measurement_type === 'other' ? normalizeLengthLabel(panel.querySelector('#length-label').value) : null;
  return { measurement_type, measurement_label };
}
export const seriesKey = value => value.measurement_type === 'other' ? `other:${value.measurement_label}` : value.measurement_type;

function validIdentity(value) {
  if (!value || !['svl', 'total', 'other'].includes(value.measurement_type) || value.series_key !== seriesKey(value)) return false;
  if (value.measurement_type !== 'other') return value.measurement_label === null;
  const label = value.measurement_label;
  // Read historical labels structurally, not with version-dependent Unicode write rules.
  return typeof label === 'string' && [...label].length > 0 && [...label].length <= 40 && !/[\u0000-\u001f\u007f-\u009f]/u.test(label);
}
export function validLengthProjection(data, selected) {
  if (data.series_key !== selected || !Array.isArray(data.series) || !/^[a-f0-9]{64}$/.test(data.revision || '') || !Number.isSafeInteger(data.skipped_lines) || data.skipped_lines < 0) return false;
  if (!data.series.every(value => validIdentity(value) && Number.isSafeInteger(value.total) && value.total >= 0 && (value.total ? value.bounds && validDate(value.bounds.first) && validDate(value.bounds.last) && value.bounds.first <= value.bounds.last : value.bounds === null))) return false;
  const validRecord = value => validIdentity(value) && validDate(value.measured_date) && validWeight(value.source_value) && LENGTH_UNITS.includes(value.source_unit) && typeof value.millimetres === 'string' && /^\d+(?:\.\d+)?$/.test(value.millimetres);
  if (!data.items.every(value => value.series_key === selected && validRecord(value)) || !data.records.every(validRecord)) return false;
  return selected !== null || (!data.items.length && !data.records.length && data.total === 0 && data.bounds === null && data.next_offset === null);
}
