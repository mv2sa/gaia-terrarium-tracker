import { clearFieldValidity, applyFieldValidity } from '../../../core/form-validation.js';
import { validWeight, validDate, installationDate } from '../values.js';
import { renderMeasurementChart, renderMeasurementValues } from './view.js';
import { createMeasurementDateSelection } from './date-selection.js';
import { recordWriteReady } from '../../evidence/record-actor.js';
import { formatDisplayDateTime } from '../../../core/clock-preference.js';
import { generateLifecycleOperationId } from '../../residents/model.js';
import { assertHistoryRoster } from '../../residents/roster-scope.js';
import { handOffResidentFocus, revealResidentFocus } from '../../residents/history-focus.js';
import { panelDocument } from './definitions.js';
import { classification, seriesKey, labelError } from '../lengths/values.js';
import { createLengthSelection } from '../lengths/selection.js';
import { createMeasurementHistory, measurementRequest } from './history.js';

export function createMeasurementEntry(ctx, panel, definition, scope, shell) {
  const doc = panelDocument(ctx.deps.document, panel);
  const el = name => doc.getElementById(`${definition.id}-${name}`);
  const domAction = name => panel.querySelector(`[data-${definition.id}-${name}]`);
  const weight = definition.id === 'weight';
  const view = { items: [], records: [], unit: definition.defaultUnit, timezone: null, context: null, revision: null, next: null, total: 0, skipped: 0,
    generation: 0, epoch: ctx.state.evidenceEpoch || 0, dirty: false, busy: false, ready: false, invalid: false, scopeChanged: false,
    operation: null, correction: null, conflict: false, capacity: false, chart: null, controllers: new Set(), preferenceDirty: false,
    scopeTerrarium: scope.terrarium, scopeResident: scope.resident, dateMode: false, dateBusy: false, dateFailed: false,
    target: null, targetDraft: null, targetDirty: false, targetConflict: false, targetArchived: false, seriesKey: definition.initialSeriesKey || null, series: [] };
  const current = () => !view.invalid && panel.isConnected && shell.current() && view.epoch === (ctx.state.evidenceEpoch || 0) && scope.terrarium === ctx.state.activeTerrarium;
  const url = suffix => `${definition.endpoint}${suffix || ''}?${new URLSearchParams({ terrarium: scope.terrarium, resident_id: scope.resident })}`;
  const formatTime = (at, zone, dateOnly = false) => (ctx.deps.formatWeightTime || formatDisplayDateTime)(at, zone, dateOnly);
  const status = (name, message, failed = false) => { const node = el(name); if (!node) return; node.textContent = message; node.hidden = !message; node.setAttribute('role', failed ? 'alert' : 'status'); };
  function clearStaleHistoryDisplay() {
    view.items = []; view.records = []; view.next = null; view.total = 0; view.skipped = 0;
    view.chart?.destroy(); view.chart = null;
    el('accessible-values')?.replaceChildren();
    dates.hideAmendments();
    const recorded = el('recorded-date');
    if (recorded) { recorded.replaceChildren(new Option('Choose a recorded date', '')); recorded.value = ''; }
    const summary = el('target-summary');
    if (summary) { summary.textContent = ''; summary.hidden = true; }
  }
  function showPreferenceRetry(messageText, failed = false) {
    const node = el('preference-status');
    if (!node) return;
    node.replaceChildren();
    node.hidden = false;
    node.setAttribute('role', failed ? 'alert' : 'status');
    node.append(`${messageText} `);
    const retry = doc.createElement('button');
    retry.type = 'button';
    retry.className = 'btn secondary';
    retry.textContent = 'Retry unit';
    retry.dataset[`${definition.id}PreferenceRetry`] = '';
    retry.disabled = !view.ready || view.busy || view.dateBusy;
    node.append(retry);
  }
  function syncPreferenceReload() {
    if (!view.preferenceDirty) return;
    if (el('display-unit').value === view.unit) {
      view.preferenceDirty = false;
      status('preference-status', 'History reloaded. Display unit already matches.');
    } else {
      showPreferenceRetry('History reloaded. Your unit choice is kept.');
    }
  }
  function hideReload() {
    const retry = domAction('reload');
    handOffResidentFocus(el('entry-title'), retry);
    retry.hidden = true;
  }
  function blockChangedScope(error) {
    if (!current() || !['RESIDENT_ROSTER_CHANGED', `${definition.code}_EPOCH_CONFLICT`, `${definition.code}_RESIDENT_NOT_FOUND`].includes(error.code)) return false;
    view.scopeChanged = true; view.ready = false; dates.clearRetry();
    clearStaleHistoryDisplay();
    hideReload(); domAction('date-retry').hidden = true;
    const overlay = el('chart-state'); overlay.hidden = false; overlay.dataset.chartState = 'error';
    overlay.textContent = `${definition.name} history unavailable.`;
    const subject = view.dirty || view.operation ? 'save-status' : 'history-status';
    status('history-status', ''); status('date-status', '');
    status(subject, view.operation?.uncertain
      ? `This ${definition.id} may already be saved. Copy your entry, then close, refresh Settings and check this resident’s history before entering it again.`
      : 'The residents or enclosure settings changed. Copy any edits, then close, refresh Settings and reopen this resident’s history.', true);
    availability();
    return true;
  }
  async function request(path, options) {
    if (options?.method === 'PUT' && !recordWriteReady(ctx)) throw new Error('Verify your account before saving.');
    const generation = view.generation;
    try { return await measurementRequest({ ctx, view, current, scope, invalidate: shell.invalidate, definition }, path, options); }
    catch (error) { if (generation === view.generation) blockChangedScope(error); throw error; }
  }
  const fieldset = el('entry-fields');
  const dates = createMeasurementDateSelection({ doc, definition, view, current, request, url, status, availability, discard, resetForm, formatTime });
  const target = definition.target?.({ doc, view, archived: scope.archived, current, request, url, ownsFallback: shell.ownsFallback,
    status: (id, ...args) => status(id.replace(/^weight-/, ''), ...args), availability, redraw }) || { available() {}, sync() {}, reset() {}, clear() {} };
  const lengths = weight ? null : createLengthSelection({ panel, view, current, load, discard, resetForm, availability });
  const history = createMeasurementHistory({ ctx, doc, panel, definition, scope, view, current, request, url, el, domAction, status, availability, redraw, resetForm, target, lengths, clearStaleHistoryDisplay, dates, syncPreferenceReload, hideReload });

  function availability() {
    if (view.invalid) return;
    const focused = doc.activeElement;
    const locked = !view.ready || view.busy || view.dateBusy;
    if (!view.ready) {
      const exports = [el('export-json'), el('export-csv')];
      handOffResidentFocus(el('entry-title'), ...exports);
      for (const link of exports) link.removeAttribute('href');
    }
    const uncertain = view.operation?.uncertain;
    const kept = (view.scopeChanged && (view.dirty || !!view.operation)) || (uncertain && view.conflict);
    fieldset.disabled = !kept && (locked || view.dateFailed || (view.dateMode && !view.correction) || (!!view.operation && !view.capacity));
    fieldset.querySelectorAll('input, textarea').forEach(input => { input.readOnly = view.capacity || kept; });
    fieldset.querySelectorAll('select').forEach(select => { select.disabled = view.capacity || kept; });
    el('save').disabled = locked || view.dateFailed || view.correctionChanged || (view.dateMode && !view.correction) || view.conflict || view.capacity;
    domAction('date-retry').disabled = locked;
    el('measured').disabled = !kept && (!view.ready || view.busy || !!view.operation);
    el('measured').readOnly = view.dateBusy || kept;
    el('recorded-date').disabled = locked || !!view.operation;
    el('save').textContent = kept && uncertain ? 'Save unconfirmed' : view.capacity || kept ? 'Not saved'
      : view.operation ? `Retry same ${definition.id}` : view.correction ? 'Save correction' : `Save ${definition.id}`;
    el('display-unit').disabled = locked;
    const prefRetry = domAction('preference-retry');
    if (prefRetry) prefRetry.disabled = locked;
    domAction('new').hidden = view.scopeChanged || (!view.dateMode && !view.operation);
    domAction('new').textContent = view.operation ? 'Discard submitted entry' : 'Cancel correction';
    domAction('new').disabled = view.busy || view.dateBusy;
    domAction('more').disabled = view.busy || !view.ready;
    domAction('correct').disabled = locked || (!weight && !view.seriesKey);
    if (!weight) el('series').disabled = locked || !!view.operation;
    target.available();
    shell.availability(view.busy || view.dateBusy);
    shell.status(view.busy ? 'Saving…' : uncertain ? 'Save unconfirmed'
      : view.dirty || view.preferenceDirty || view.targetDirty ? `Unsaved ${definition.id} changes` : '');
    shell.holdFocus(focused);
    // Reload and Retry unit hand off to the entry heading before the chart
    // and preference message above it have finished changing size.
    if (doc.activeElement === el('entry-title') && current()) revealResidentFocus(panel);
  }
  function redraw() {
    renderMeasurementValues(doc, view, definition);
    dates.syncRecorded();
    renderMeasurementChart({ ...ctx, deps: { ...ctx.deps, document: doc } }, view, definition);
    const skippedText = view.skipped ? `${view.skipped} history ${view.skipped === 1 ? 'line' : 'lines'} could not be read.` : '';
    if (!view.items.length && view.skipped) {
      const overlay = el('chart-state');
      if (!view.chart) {
        overlay.hidden = false;
        overlay.dataset.chartState = 'error';
        overlay.textContent = `${skippedText} No readable ${definition.plural} shown.`;
      }
      const accessible = el('accessible-values');
      const list = accessible?.querySelector('ul') || doc.createElement('ul');
      for (const node of [...list.querySelectorAll('li')]) {
        if (node.textContent === 'No weights recorded yet.') node.textContent = 'No readable weights shown.';
      }
      const notice = doc.createElement('li');
      notice.textContent = skippedText;
      list.append(notice);
      if (accessible && !accessible.contains(list)) accessible.replaceChildren(list);
    }
    const partial = view.next !== null;
    const shown = partial
      ? `${view.items.length} of ${view.total} dates shown · Partial history. Load more dates or use Edit ${definition.id} to look up any date.`
      : view.target && !view.items.length
        ? (view.skipped ? 'No readable weights shown.' : 'No weights recorded yet.')
        : '';
    status('history-status', `${shown}${skippedText ? `${shown ? ' ' : ''}${skippedText}` : ''}`, view.skipped > 0);
    const more = domAction('more'); more.hidden = !partial && doc.activeElement !== more;
    more.textContent = partial ? 'Load more dates' : 'All dates loaded';
    availability();
  }
  function load(append = false) { return history.load(append); }
  function resetForm(discardPreference = false) {
    dates.clear();
    if (discardPreference) {
      target.reset(); view.preferenceDirty = false;
      el('display-unit').value = view.unit; status('preference-status', '');
      if (!view.conflict && !view.targetConflict && !view.dateFailed && view.ready) hideReload();
    }
    view.operation = null; view.correction = null; view.conflict = false; view.capacity = false; view.dirty = false;
    el('entry-form').reset(); lengths?.resetEntry();
    el('unit').value = view.unit;
    el('measured').value = installationDate(new Date(), view.timezone);
    el('entry-title').textContent = `Record a ${definition.id}`;
    el('correction-copy').hidden = true;
    clearFieldValidity(el('measured'));
    fieldset.querySelectorAll('input, select, textarea').forEach(clearFieldValidity);
    status('save-status', ''); availability();
  }
  function validate() {
    const errors = [];
    const invalid = (id, message) => { applyFieldValidity(el(id), message); errors.push(el(id)); };
    fieldset.querySelectorAll('input, select, textarea').forEach(clearFieldValidity);
    if (!validWeight(el('value').value)) invalid('value', 'Enter a positive decimal: up to 12 digits and 6 decimal places, without spaces or an exponent.');
    clearFieldValidity(el('measured'));
    const date = el('measured').value;
    if (!validDate(date)) invalid('measured', 'Enter a valid measurement date.');
    else if (date > installationDate(new Date(), view.timezone)) invalid('measured', 'Measurement date cannot be in the future.');
    if (!weight) {
      const type = classification(panel);
      if (!['svl', 'total', 'other'].includes(type.measurement_type)) invalid('type', 'Choose a measurement type.');
      if (type.measurement_type === 'other') { el('label').value = type.measurement_label; const error = labelError(type.measurement_label); if (error) invalid('label', error); }
    }
    const note = el('note').value;
    if (new TextEncoder().encode(note).length > 4000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(note)) invalid('note', 'Use plain text up to 4000 UTF-8 bytes without control characters.');
    errors[0]?.focus();
    return errors.length ? null : date;
  }
  async function submit(event) {
    event.preventDefault();
    const fromEntry = panel.contains(doc.activeElement);
    if (!current() || !view.ready || view.busy || view.dateBusy || view.dateFailed || view.correctionChanged || view.conflict || view.capacity || (view.dateMode && !view.correction)) return;
    if (!recordWriteReady(ctx)) return;
    try {
      assertHistoryRoster(scope);
      if (!view.operation) {
        const date = validate(); if (!date) return;
        if (weight && view.correction && !dates.matches(date)) { await dates.choose(date); return; }
        const requestedSeries = weight ? null : seriesKey(classification(panel));
        if (!view.correction && !await dates.choose(date, { submission: true, series: requestedSeries })) return;
        if (!current() || !recordWriteReady(ctx)) return;
        assertHistoryRoster(scope);
        view.operation = { path: url(view.correction ? `/${encodeURIComponent(view.correction)}/corrections` : ''),
          payload: { operation_id: generateLifecycleOperationId(), context_epoch: view.context, source_value: el('value').value,
            source_unit: el('unit').value, measured_date: date, note: el('note').value, ...(!weight ? classification(panel) : {}) } };
      }
    } catch (error) { if (current() && !blockChangedScope(error)) status('save-status', error.message, true); return; }
    view.busy = true; view.dirty = true; availability(); status('save-status', `Saving ${definition.id}…`);
    try {
      const saved = await request(view.operation.path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(view.operation.payload) });
      if (!current()) return;
      view.savedRecord = saved.record?.record_id;
      if (!weight) view.seriesKey = saved.record?.series_key || seriesKey(view.operation.payload);
      view.busy = false; resetForm(); const refreshed = await load();
      if (current()) {
        const savedMessage = view.scopeChanged ? `${definition.name} saved. Do not enter it again.`
          : `${definition.name} saved, but history could not be loaded. Retry loading to see it; do not enter this ${definition.id} again.`;
        status('save-status', refreshed ? `${definition.name} saved.` : savedMessage, !refreshed);
        if (shell.ownsFallback() || doc.activeElement === doc.body) {
          el('entry-title').tabIndex = -1; el('entry-title').focus();
        }
      }
    } catch (error) { if (current() && !view.scopeChanged) submissionError(error); }
    finally {
      if (current()) {
        view.busy = false; availability();
        if (fromEntry && shell.ownsFallback() && !el('save').disabled) {
          el('save').focus({ preventScroll: true });
          el('save').scrollIntoView?.({ block: 'end' });
        }
      }
    }
  }
  function submissionError(error) {
    // A refusal on retry cannot settle the outcome of the earlier POST.
    // Keep that information on the operation, outside its replay payload.
    if (view.operation?.uncertain && error.status >= 400 && error.status < 500) {
      view.conflict = true;
      domAction('reload').hidden = false;
      status('save-status', `This ${definition.id} may already be saved. Reload and check history before entering it again.`, true);
      return;
    }
    const editable = error.status === 400 || error.status === 422 || error.code === `${definition.code}_OUTSIDE_RESIDENCY`;
    view.conflict = error.status === 409 && !editable;
    view.capacity = error.status === 413 && error.code === `${definition.code}_LEDGER_CAPACITY`;
    if (editable) {
      view.operation = null;
      const guidance = { [`${definition.code}_FUTURE_DATE`]: 'Measurement date cannot be in the future.', [`${definition.code}_INVALID_DATE`]: 'Enter a valid measurement date.', [`${definition.code}_OUTSIDE_RESIDENCY`]: 'Choose a measurement date within this resident’s recorded occupancy.', LENGTH_LABEL_RESERVED: 'Use the standard measurement type instead of this label.' };
      status('save-status', `${guidance[error.code] || error.message} ${definition.name} not saved. Edit your entry and save again.`, true);
      return;
    }
    if (view.conflict) domAction('reload').hidden = false;
    if (!view.conflict && !view.capacity) view.operation.uncertain = true;
    status('save-status', view.capacity ? `${definition.name} not saved: this history has reached its storage limit. Your entry is kept for copying. Existing history and exports remain available. Ask the installation owner to review capacity; do not delete evidence. Sending this same entry again will not resolve the limit.` : view.conflict ? 'This entry conflicts with current history or resident context. Reload history to review; your exact submitted entry is kept and will not be resubmitted automatically.' : `${error.message} Retry sends the exact same entry, without duplicating it.`, true);
  }
  async function discard({ closing = false } = {}) {
    return !(view.dirty || view.preferenceDirty || view.targetDirty || view.operation) || await shell.confirm({
      actionReview: true, scrollable: true, fitReview: true, reviewLabel: `${definition.name} draft discard warning`,
      title: view.operation?.uncertain ? `Discard submitted ${definition.id}?` : `Replace unsaved ${definition.id} changes?`,
      message: view.operation?.uncertain ? `This submitted ${definition.id} may already be saved. Discarding removes its exact retry information. Check history before entering it again. Saved measurements and baseline edits stay unchanged.` : `Only these ${definition.id}, unit${weight ? ' and target' : ''} changes will be discarded. Saved measurements and baseline edits stay unchanged.`,
      confirmLabel: 'Discard draft', cancelLabel: 'Keep editing' }, closing);
  }
  async function preference() {
    if (!current() || !view.ready || view.busy || view.dateBusy) return;
    const unit = el('display-unit').value;
    if (unit === view.unit && !view.preferenceDirty) return;
    const retry = domAction('preference-retry');
    if (retry) handOffResidentFocus(el('entry-title'), retry);
    if (!recordWriteReady(ctx)) {
      view.preferenceDirty = true;
      showPreferenceRetry('Unit choice kept. Retry after verifying your account.', true);
      availability();
      return;
    }
    view.busy = true; availability();
    try {
      const data = await request(url('/preference'), { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ unit, context_epoch: view.context }) });
      if (!current()) return;
      if (!definition.units.includes(data.preferred_unit) || data.context_epoch !== view.context) throw new Error('The unit response did not match this context. Reload history.');
      view.unit = data.preferred_unit; view.preferenceDirty = false;
      if (!view.conflict && !view.targetConflict && !view.dateFailed) hideReload();
      redraw();
      if (!view.dirty && !view.correction) el('unit').value = view.unit;
      status('preference-status', 'Saved.');
    } catch (error) {
      if (current()) {
        view.preferenceDirty = true;
        if (!view.scopeChanged) {
          domAction('reload').hidden = false;
          status('preference-status', `${error.message} Reload history if the resident context changed.`, true);
        }
      }
    } finally { if (current()) { view.busy = false; availability(); } }
  }
  function dispose() {
    if (view.invalid) return;
    view.invalid = true; view.disposed = true; view.generation++; view.controllers.forEach(controller => controller.abort());
    const descendants = [...panel.querySelectorAll('*')];
    dates.clear();
    if (view.chart?.data) view.chart.data.datasets = [];
    view.chart?.destroy(); target.clear();
    descendants.forEach(node => {
      if ('value' in node) node.value = '';
      if ('defaultValue' in node) node.defaultValue = '';
      node.removeAttribute('value'); node.removeAttribute('href'); node.textContent = '';
    });
    fieldset.replaceChildren(); panel.replaceChildren();
    Object.assign(view, { items: [], records: [], series: [], seriesKey: null, operation: null, correction: null, context: null, revision: null,
      timezone: null, unit: definition.defaultUnit, next: null, total: 0, skipped: 0, chart: null, dirty: false, savedRecord: null,
      preferenceDirty: false, target: null, targetDraft: null, targetDirty: false, targetConflict: false, targetArchived: false,
      ready: false, busy: false, conflict: false, capacity: false, scopeResident: null, scopeTerrarium: null });
    Object.keys(scope).forEach(key => { delete scope[key]; }); scope = {};
  }
  panel.addEventListener('input', event => {
    if (!current() || view.scopeChanged) return;
    if (!view.operation && el('entry-form').contains(event.target)) status('save-status', '');
    if (event.target === el('measured') && (!view.dateMode || !weight)) { view.dirty = true; clearFieldValidity(event.target); availability(); }
    if (!fieldset.contains(event.target) || view.capacity) return;
    view.dirty = true; clearFieldValidity(event.target); availability();
  });
  el('value').addEventListener('blur', () => { if (current() && el('value').value && !validWeight(el('value').value)) applyFieldValidity(el('value'), 'Enter a positive decimal with up to 6 decimal places.'); });
  el('measured').addEventListener('change', () => {
    if (!current()) return;
    clearFieldValidity(el('measured'));
    if (weight || (view.dateMode && !view.correction)) dates.choose(el('measured').value);
    else { view.dirty = true; availability(); }
  });
  el('recorded-date').addEventListener('change', () => {
    if (!current()) return;
    const date = el('recorded-date').value;
    dates.chooseRecorded(date);
  });
  el('display-unit').addEventListener('change', preference);
  el('entry-form').addEventListener('submit', submit);
  panel.addEventListener('click', async event => {
    if (!current() || view.scopeChanged) return;
    if (event.target.closest(`[data-${definition.id}-more]`)) load(true);
    if (event.target.closest(`[data-${definition.id}-reload]`)) load();
    if (event.target.closest(`[data-${definition.id}-correct]`)) dates.open();
    if (event.target.closest(`[data-${definition.id}-date-retry]`)) dates.retry();
    if (event.target.closest(`[data-${definition.id}-preference-retry]`)) preference();
    if (event.target.closest(`[data-${definition.id}-new]`) && !view.busy && !view.dateBusy && await discard() && current()) { resetForm(true); el('value').focus(); }
  });
  el('context').textContent = `${scope.archived ? 'Archived resident · ' : ''}Use dates when this resident lived here.`;
  load();
  return { view, dispose, discard, load };
}
