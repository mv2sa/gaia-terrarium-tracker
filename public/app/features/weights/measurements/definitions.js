import { WEIGHT_UNITS, displayWeight, plotWeight, weightAxisLabel } from '../values.js';
import { createWeightTarget } from '../target.js';
import { validTarget } from '../target-values.js';
import { LENGTH_UNITS, displayLength, plotLength, lengthAxisLabel } from '../lengths/values.js';

export const weightDefinition = {
  id: 'weight', name: 'Weight', plural: 'weights', units: WEIGHT_UNITS, defaultUnit: 'g', canonical: 'grams',
  endpoint: '/api/resident-weights', code: 'WEIGHT', display: displayWeight, plot: plotWeight, axis: weightAxisLabel,
  target: createWeightTarget, validTarget
};
export const lengthDefinition = {
  id: 'length', name: 'Length', plural: 'lengths', units: LENGTH_UNITS, defaultUnit: 'mm', canonical: 'millimetres',
  endpoint: '/api/resident-lengths', code: 'LENGTH', display: displayLength, plot: plotLength, axis: lengthAxisLabel,
  initialSeriesKey: 'total'
};

// DOM reads stay bound to the mounted panel, including callbacks after a tab change.
export function panelDocument(doc, panel) {
  return {
    getElementById: id => panel.querySelector(`#${id}`),
    querySelector: selector => panel.querySelector(selector),
    createElement: tag => doc.createElement(tag),
    get activeElement() { return doc.activeElement; },
    get body() { return doc.body; }
  };
}
