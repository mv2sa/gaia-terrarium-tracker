import { applyFieldValidity, clearFieldValidity, bindLiveValidityClearing, validateFieldGroup } from '../../core/form-validation.js';
import { targetErrors, validTarget } from './target-values.js';
import { WEIGHT_UNITS } from './values.js';

export function createWeightTarget({ doc, view, archived, current, request, url, status, availability, redraw, ownsFallback }) {
  const el = id => doc.getElementById(id);
  const form = el('weight-target-form');
  const fields = form ? [...form.querySelectorAll('input, select')] : [];
  const read = () => Object.fromEntries(fields.map(field => [field.dataset.targetBound, field.value]));
  const errors = field => targetErrors(read())[field.dataset.targetBound] || '';

  function reset() {
    view.targetDirty = false; view.targetDraft = null;
    for (const field of view.targetArchived ? [] : fields) {
      field.value = view.target ? view.target[field.dataset.targetBound] : field.dataset.targetBound === 'unit' ? view.unit : '';
      clearFieldValidity(field);
    }
    el('weight-target-archived-draft')?.remove();
    if (view.targetArchived) el('weight-target-group').hidden = !view.target;
    if (!view.targetConflict) status('weight-target-status', '');
  }
  function sync() {
    el('weight-target-group').hidden = (archived || view.targetArchived) && !view.target && !view.targetDraft;
    if (archived || view.targetArchived) el('weight-target-readonly').textContent = view.target ? `${view.target.lower}–${view.target.upper} ${view.target.unit}` : '';
    else if (!view.targetDirty) reset();
    if (view.targetConflict) {
      view.targetConflict = false;
      status('weight-target-status', view.targetArchived
        ? 'History reloaded. This resident is archived; the target and your unsaved draft are read-only. Nothing has been resubmitted.'
        : 'History reloaded. Your target draft is kept. Review the current target before saving or clearing; nothing has been resubmitted.', true);
    }
  }
  function available() {
    if (!form || view.targetArchived) return;
    const disabled = !view.ready || view.busy || view.dateBusy;
    const kept = view.scopeChanged && view.targetDirty;
    el('weight-target-fields').disabled = disabled && !kept;
    if (kept) fields.forEach(field => {
      if (field.tagName === 'SELECT') field.disabled = true;
      else field.readOnly = true;
    });
    el('weight-target-save').disabled = disabled || view.targetConflict || view.targetArchived;
    el('weight-target-clear').disabled = disabled || view.targetConflict || view.targetArchived;
    el('weight-target-clear').hidden = !view.target;
  }
  function archiveDraft() {
    view.targetDraft = read();
    const saved = doc.createElement('p'); saved.id = 'weight-target-readonly'; saved.className = 'weight-target-bounds';
    saved.textContent = view.target ? `${view.target.lower}–${view.target.upper} ${view.target.unit}` : '';
    const draft = doc.createElement('p'); draft.id = 'weight-target-archived-draft'; draft.className = 'weight-target-bounds';
    draft.textContent = `Unsaved target draft: lower ${view.targetDraft.lower || 'not entered'}; upper ${view.targetDraft.upper || 'not entered'}; unit ${view.targetDraft.unit}.`;
    form.replaceWith(saved, draft);
    fields.forEach(field => { field.value = ''; clearFieldValidity(field); });
    form.replaceChildren();
  }
  async function save(event, clear = false) {
    event.preventDefault();
    if (archived || !current() || !view.ready || view.busy || view.dateBusy || view.targetConflict || view.targetArchived) return;
    if (!clear && !validateFieldGroup(fields, errors, { normalize: false, focusField: field => field.focus() }).ok) return;
    const origin = doc.activeElement;
    view.busy = true; availability(); status('weight-target-status', clear ? 'Clearing target…' : 'Saving target…');
    try {
      const data = await request(url('/target'), { method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ target: clear ? null : read(), context_epoch: view.context }) });
      if (!current()) return;
      if (!validTarget(data.target) || !WEIGHT_UNITS.includes(data.preferred_unit) || data.context_epoch !== view.context) throw new Error('The target response could not be matched to this context. Reload history before trying again.');
      view.target = data.target; view.unit = data.preferred_unit;
      if (!view.preferenceDirty) el('weight-display-unit').value = view.unit;
      if (!view.dirty && !view.correction) el('weight-unit').value = view.unit;
      view.busy = false; reset(); redraw();
      status('weight-target-status', clear ? 'Target cleared.' : 'Target saved.');
    } catch (error) {
      if (!current()) return;
      view.targetDirty = true;
      if (view.scopeChanged) {
        view.targetConflict = true;
        status('weight-target-status', 'Copy your target values, then close, refresh Settings and reopen this resident’s history.', true);
        return;
      }
      if (error.status === 409) {
        view.targetConflict = true; view.targetArchived = error.code === 'WEIGHT_TARGET_ARCHIVED';
        if (view.targetArchived) archiveDraft();
        doc.querySelector('[data-weight-reload]').hidden = false;
      }
      status('weight-target-status', view.targetConflict
        ? `${view.targetArchived ? 'This resident is now archived; targets cannot be changed.' : 'The resident context changed.'} Reload history to review the current target. Your draft is kept; nothing has been resubmitted.`
        : `${error.message} Your target draft is kept.`, true);
    } finally {
      if (current()) {
        view.busy = false; availability();
        // Disabling the initiating control drops focus to <body>, outside the dialog's key handling.
        // Return it to a surviving target control only when nothing else took focus meanwhile.
        const active = doc.activeElement;
        if (!active || active === doc.body || !active.isConnected || ownsFallback() || (clear && active === origin && !view.target)) {
          const reload = doc.querySelector('[data-weight-reload]');
          const preferred = view.scopeChanged ? el('weight-target-lower') : view.targetConflict || view.targetArchived ? reload : el('weight-target-save');
          const next = preferred && !preferred.hidden && !preferred.disabled ? preferred : el('weight-title');
          next?.focus();
        }
      }
    }
  }
  if (form) {
    bindLiveValidityClearing(form, errors);
    const edit = () => {
      if (!current() || view.busy || view.dateBusy) return;
      const draft = read();
      view.targetDirty = fields.some(field => draft[field.dataset.targetBound] !== (view.target ? view.target[field.dataset.targetBound] : field.dataset.targetBound === 'unit' ? view.unit : ''));
      // Changing the lower bound can also resolve an already-shown upper-bound error.
      for (const field of fields) if (field.getAttribute('aria-invalid') === 'true') applyFieldValidity(field, errors(field));
      if (!view.targetConflict) status('weight-target-status', '');
      availability();
    };
    form.addEventListener('input', edit); form.addEventListener('change', edit);
    form.addEventListener('submit', save);
    el('weight-target-clear').addEventListener('click', event => save(event, true));
  }
  return { reset, sync, available, clear: () => { fields.forEach(field => { field.value = ''; field.defaultValue = ''; field.removeAttribute('value'); field.replaceChildren(); }); form?.replaceChildren(); } };
}
