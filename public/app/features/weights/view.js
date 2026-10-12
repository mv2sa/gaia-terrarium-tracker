import { measurementDialogMarkup, measurementPanelMarkup, renderMeasurementValues, renderMeasurementAmendments, renderMeasurementChart } from './measurements/view.js';
import { weightDefinition } from './measurements/definitions.js';

export function weightDialogMarkup(archived = false) {
  const template = document.createElement('div'); template.innerHTML = measurementDialogMarkup();
  template.querySelector('#weight-panel').innerHTML = measurementPanelMarkup(weightDefinition, archived);
  return template.innerHTML;
}
export const renderWeightValues = (doc, view) => renderMeasurementValues(doc, view, weightDefinition);
export const renderWeightAmendments = (doc, records, zone, format) => renderMeasurementAmendments(doc, records, zone, format, weightDefinition);
export const renderWeightChart = (ctx, view) => renderMeasurementChart(ctx, view, weightDefinition);
