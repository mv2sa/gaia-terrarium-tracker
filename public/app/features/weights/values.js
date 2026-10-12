import { decimal, plain, validMeasurement, displayMeasurement, plotMeasurement, axisLabel } from './measurements/decimal.js';
export const WEIGHT_UNITS = ['g', 'oz', 'lb', 'kg'];
const FACTORS = { g: 1000000000n, oz: 28349523125n, lb: 453592370000n, kg: 1000000000000n };
const DISPLAY_PLACES = { g: 1, oz: 2, lb: 3, kg: 3 };
export const validWeight = validMeasurement;
export const displayWeight = (value, unit, sourceUnit = 'g', entered = true) => displayMeasurement(value, unit, sourceUnit, entered, FACTORS, DISPLAY_PLACES);
export const plotWeight = (grams, unit) => plotMeasurement(grams, unit, 'g', FACTORS);
export const weightAxisLabel = (value, unit) => axisLabel(value, unit, displayWeight);

export function sourceGrams(value, unit) {
  if (!validWeight(value) || !FACTORS[unit]) throw new Error('Invalid weight');
  const { integer } = decimal(value);
  const places = (value.split('.')[1] || '').length + 9;
  return plain(integer * FACTORS[unit], places);
}

// Compare in canonical grams without display rounding or Number coercion.
export function compareSourceWeights(left, leftUnit, right, rightUnit = leftUnit) {
  const a = decimal(sourceGrams(left, leftUnit));
  const b = decimal(sourceGrams(right, rightUnit));
  const difference = a.integer * b.scale - b.integer * a.scale;
  return difference < 0n ? -1 : difference > 0n ? 1 : 0;
}

export function installationDate(instant, timezone) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(instant));
  const fields = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return `${fields.year.padStart(4, '0')}-${fields.month}-${fields.day}`;
}

export function validDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000')) return false;
  const at = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(at) && new Date(at).toISOString().slice(0, 10) === value;
}

// UTC is only a plotting/formatting coordinate for a calendar day, never a
// measurement instant or a value sent to the API.
export function formatWeightDate(value) {
  return new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', year: 'numeric', month: 'short', day: 'numeric' }).format(new Date(`${value}T00:00:00Z`));
}
