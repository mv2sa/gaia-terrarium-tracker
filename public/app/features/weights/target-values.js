import { compareSourceWeights, displayWeight, plotWeight, sourceGrams, validWeight, WEIGHT_UNITS } from './values.js';

const TARGET_LABEL = 'Current keeper-set target';
export const TARGET_HELP = 'A reference range you set. It does not change recorded weights.';

export function targetErrors(target) {
  const errors = {};
  for (const bound of ['lower', 'upper']) {
    if (!target[bound]) errors[bound] = `Enter the ${bound} value.`;
    else if (!validWeight(target[bound])) errors[bound] = 'Enter a positive decimal: up to 12 digits and 6 decimal places, without spaces or an exponent.';
  }
  if (!WEIGHT_UNITS.includes(target.unit)) errors.unit = 'Choose g, oz, lb or kg.';
  if (!Object.keys(errors).length && compareSourceWeights(target.lower, target.unit, target.upper) > 0) errors.upper = 'Upper value must be at least the lower value.';
  return errors;
}

export function validTarget(target) {
  return target === null || (target && typeof target === 'object' &&
    Object.keys(target).sort().join(',') === 'lower,unit,upper' && !Object.keys(targetErrors(target)).length);
}

export function targetDisplay(target, unit) {
  const lower = displayWeight(target.lower, unit, target.unit);
  const upper = displayWeight(target.upper, unit, target.unit);
  return { lower, upper, text: `${TARGET_LABEL}: ${lower}–${upper} ${unit}` };
}

export function weightTargetBands(target, unit, color) {
  if (!target) return [];
  return [{ axisId: 'y', min: plotWeight(sourceGrams(target.lower, target.unit), unit), max: plotWeight(sourceGrams(target.upper, target.unit), unit),
    fill: color('--chart-target-safe'), borderColor: color('--chart-target-basking-line'),
    borderDash: [5, 3], labelColor: color('--chart-target-basking-line'), label: TARGET_LABEL,
    referenceLine: compareSourceWeights(target.lower, target.unit, target.upper) === 0 }];
}
