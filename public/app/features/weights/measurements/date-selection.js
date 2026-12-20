import { validDate, formatWeightDate } from '../values.js';
import { renderMeasurementAmendments } from './view.js';

export function createMeasurementDateSelection({ doc, definition, view, current, request, url, status, availability, discard, resetForm, formatTime }) {
  const el = name => doc.getElementById(`${definition.id}-${name}`);
  const domAction = name => doc.querySelector(`[data-${definition.id}-${name}]`);
  const weight = definition.id === 'weight';
  let generation = 0;
  let selectedDate = '';
  let selectedSeries = null;
  let selectedRoot = null;
  let recordedDate = '';
  let failedLookup = null;
  function clearRetry() { failedLookup = null; }
  function retry() {
    if (!failedLookup || failedLookup.correction !== view.correction) return false;
    const { date, series, submission } = failedLookup;
    return choose(date, { series, submission });
  }
  function clear() {
    clearRetry();
    generation++; selectedDate = ''; recordedDate = ''; selectedSeries = null; selectedRoot = null;
    view.correctionChanged = false;
    view.dateBusy = false; view.dateFailed = false; view.dateMode = false;
    if (!el('date-picker')) return;
    el('date-picker').hidden = true;
    el('amendments').hidden = true;
    el('amendment-values').replaceChildren();
    el('recorded-date').value = '';
    domAction('date-retry').hidden = true;
    status('date-status', '');
  }
  async function lookup(date, series) {
    const query = new URLSearchParams({ measured_date: date, revision: view.revision });
    if (!weight) query.set('series', series || view.seriesKey);
    const data = await request(`${url()}&${query}`);
    if (data.terrarium_id !== view.scopeTerrarium || data.resident_id !== view.scopeResident || data.measured_date !== date || data.revision !== view.revision || data.context_epoch !== view.context || data.installation_timezone !== view.timezone || !Array.isArray(data.items) || data.items.length > 1 || !Array.isArray(data.records) || data.items.some(item => item.measured_date !== date) || data.next_offset !== null || (!weight && data.series_key !== (series || view.seriesKey))) throw new Error('This date could not be matched to current history. Retry loading history.');
    return data;
  }
  function syncRecorded() {
    const select = el('recorded-date');
    if (select.value) recordedDate = select.value;
    else if (view.dateMode && recordedDate && [...select.options].some(option => option.value === recordedDate)) select.value = recordedDate;
  }
  function hideAmendments() {
    el('amendments').hidden = true;
    el('amendment-values').replaceChildren();
    if (view.correction && !failedLookup) status('date-status', '');
  }
  function describeRecord(record) {
    status('date-status', `${formatWeightDate(selectedDate)} · ${record.source_value} ${record.source_unit}. Edit below to save a correction.`);
  }
  async function refreshCorrection(historyGeneration) {
    // The graph can be on another series or page. Re-read the actual selection
    // against the new revision without replacing the draft or its edit target.
    if (!view.correction || view.operation || view.dateFailed) return;
    const token = generation;
    const data = await lookup(selectedDate, selectedSeries);
    if (!current() || historyGeneration !== view.generation || token !== generation) return;
    const record = data.items[0];
    const sameChain = record && (record.root_record_id || record.record_id) === selectedRoot;
    view.correctionChanged = !sameChain || record.record_id !== view.correction;
    if (sameChain) renderMeasurementAmendments(doc, data.records, view.timezone, formatTime, definition);
    else recordedDate = '';
    if (view.correctionChanged) {
      status('date-status', 'This measurement changed. Your draft is kept. Choose the current record before saving a correction.', true);
    } else describeRecord(record);
  }
  function chooseRecorded(date) {
    if (!current()) return false;
    const previous = { measuredDate: el('measured').value, recordedDate };
    recordedDate = date;
    if (!date) return false;
    el('measured').value = date;
    return choose(date, { previous });
  }
  async function choose(date, { submission = false, series = null, previous = null } = {}) {
    if (!current() || view.busy || view.dateBusy || !view.ready) return false;
    if (!validDate(date)) {
      if (view.dateMode) { view.dateFailed = true; availability(); }
      return false;
    }
    if (view.dateMode && (view.dirty || view.preferenceDirty || view.targetDirty) && !await discard()) {
      if (current()) {
        el('measured').value = previous?.measuredDate ?? selectedDate;
        recordedDate = previous?.recordedDate ?? selectedDate;
        el('recorded-date').value = recordedDate;
      }
      return false;
    }
    if (!current()) return false;
    const token = ++generation;
    // A cancelled or invalid selection never started a request and cannot
    // replace the date, series or correction associated with the Retry button.
    const attempted = { date, series: weight ? null : series ?? view.seriesKey, submission, correction: view.correction };
    view.dateBusy = true; view.dateFailed = false;
    if (doc.activeElement === domAction('date-retry')) el('measured').focus({ preventScroll: true });
    availability();
    domAction('date-retry').hidden = true;
    status('date-status', 'Loading this date…');
    try {
      const data = await lookup(date, attempted.series);
      if (!current() || token !== generation) return false;
      clearRetry();
      const record = data.items[0];
      if (record && !view.dateMode) {
        // Never replace a keeper's new-entry draft without a deliberate decision.
        const confirmed = await discard();
        if (!current() || token !== generation) return false;
        if (!confirmed) { status('date-status', `A ${definition.id} is already recorded on this date. Choose another date or use Edit ${definition.id}.`); return false; }
      }
      if (record || view.dateMode) {
        resetForm(true); view.dateMode = true; selectedDate = date;
        selectedSeries = attempted.series;
        selectedRoot = record?.root_record_id || record?.record_id || null;
        el('date-picker').hidden = false;
        el('correction-copy').hidden = false;
        el('entry-title').textContent = `Correct a ${definition.id}`;
        el('measured').value = date;
        // The list describes the graph. A same-day Total and SVL are different records.
        el('recorded-date').value = weight || selectedSeries === view.seriesKey ? date : '';
        syncRecorded();
        view.correction = record?.record_id || null;
        el('value').value = record?.source_value || '';
        el('unit').value = record?.source_unit || view.unit;
        el('note').value = record?.note || '';
        if (!weight && record) { el('type').value = record.measurement_type; el('label').value = record.measurement_label || ''; el('label').required = record.measurement_type === 'other'; el('label-group').hidden = record.measurement_type !== 'other'; }
        renderMeasurementAmendments(doc, data.records, view.timezone, formatTime, definition);
        if (record) describeRecord(record);
        else status('date-status', `No ${definition.id} recorded on this date.`);
        if (submission && record) el('value').focus();
        return false;
      }
      status('date-status', '');
      return true;
    } catch (error) {
      if (current() && token === generation && !view.scopeChanged) {
        failedLookup = attempted;
        view.dateFailed = true;
        status('date-status', error.status === 409 ? 'History changed. Retry loading history before choosing this date again. Your entry is kept.' : error.message, true);
        domAction('date-retry').hidden = false;
        domAction('reload').hidden = false;
      }
      return false;
    } finally { if (current()) { view.dateBusy = false; availability(); } }
  }
  let opening = false;
  async function open() {
    if (!current() || !view.ready || view.busy || view.dateBusy || opening) return;
    opening = true;
    try {
    if (!await discard() || !current()) return;
    resetForm(true); view.dateMode = true;
    el('measured').value = '';
    el('entry-title').textContent = `Correct a ${definition.id}`;
    el('correction-copy').hidden = false;
    el('date-picker').hidden = false;
    availability(); el('recorded-date').focus();
    } finally { opening = false; }
  }
  return { clear, clearRetry, retry, choose, chooseRecorded, syncRecorded, hideAmendments, refreshCorrection, open, matches: date => date === selectedDate };
}
