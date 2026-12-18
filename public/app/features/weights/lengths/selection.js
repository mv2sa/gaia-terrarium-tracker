import { seriesName, labelError, normalizeLengthLabel } from './values.js';
import { clearFieldValidity, applyFieldValidity } from '../../../core/form-validation.js';

export function createLengthSelection({ panel, view, current, load, discard, resetForm, availability }) {
  const el = name => panel.querySelector(`#length-${name}`);
  let selecting = false;
  function sync() {
    const selected = view.seriesKey || '';
    el('series').replaceChildren(new Option('Snout-Vent Length', 'svl'), new Option('Total Length', 'total'));
    const labels = view.series.filter(series => series.measurement_type === 'other');
    for (const series of labels) el('series').add(new Option(seriesName(series), series.series_key));
    // Another tab can move the last measurement while this history is being retried.
    if (selected.startsWith('other:') && selected.length > 'other:'.length &&
        !labels.some(series => series.series_key === selected)) {
      el('series').add(new Option(selected.slice('other:'.length), selected));
    }
    el('series').value = selected;
    el('labels').replaceChildren();
    for (const series of labels) el('labels').append(new Option(series.measurement_label, series.measurement_label));
  }
  function resetEntry() { el('type').value = ''; el('label').value = ''; el('label').required = false; el('label-group').hidden = true; }
  el('series').addEventListener('change', async () => {
    if (!current() || selecting || view.busy || view.dateBusy || !view.ready) return;
    const previous = view.seriesKey, next = el('series').value;
    if (!next) { el('series').value = previous || ''; return; }
    selecting = true;
    try {
      if (!await discard()) { if (current()) el('series').value = previous || ''; return; }
      if (!current()) return;
      view.seriesKey = next; resetForm(true); await load();
    } finally { selecting = false; if (current()) availability(); }
  });
  el('type').addEventListener('change', () => {
    if (!current() || view.operation) return;
    el('label-group').hidden = el('type').value !== 'other';
    el('label').required = el('type').value === 'other';
    view.dirty = true; clearFieldValidity(el('type')); availability();
  });
  el('label').addEventListener('change', () => { if (current() && !view.operation) { view.dirty = true; availability(); } });
  el('label').addEventListener('blur', () => { if (current() && el('type').value === 'other' && !view.operation) applyFieldValidity(el('label'), labelError(normalizeLengthLabel(el('label').value))); });
  sync();
  return { sync, resetEntry };
}
