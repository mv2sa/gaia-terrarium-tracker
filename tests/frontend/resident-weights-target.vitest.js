import { afterEach, expect, it, vi } from 'vitest';
import { setup, row, history, response, epoch, el, edit, change, click, ready, correct, deferred } from './weight-fixture.js';
import { installUnloadGuard } from '../../public/app/core/unload-guard.js';
import { compareSourceWeights } from '../../public/app/features/weights/values.js';
import { targetErrors, validTarget } from '../../public/app/features/weights/target-values.js';

const target = { lower: '00040.00', upper: '48.500000', unit: 'g' };
let feature, uninstall;
function open(data = history(), scope) {
  const fixture = setup(data); feature = fixture.open(scope); return fixture;
}
function draft(lower = target.lower, upper = target.upper, unit = target.unit) {
  edit('weight-target-lower', lower); edit('weight-target-upper', upper); change('weight-target-unit', unit);
}
const save = () => el('weight-target-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
afterEach(() => { uninstall?.(); uninstall = null; feature?.dispose(); feature = null; vi.restoreAllMocks(); document.body.replaceChildren(); });

it('compares source decimals exactly in canonical grams across units and beyond Number precision', () => {
  expect(compareSourceWeights('16', 'oz', '1', 'lb')).toBe(0);
  expect(compareSourceWeights('0.001', 'kg', '1', 'g')).toBe(0);
  expect(compareSourceWeights('16.000001', 'oz', '1', 'lb')).toBe(1);
  expect(compareSourceWeights('999999999999.999998', 'g', '999999999999.999999')).toBe(-1);
  expect(compareSourceWeights('999999999999.999999', 'g', '999999999999.999998')).toBe(1);
  expect(targetErrors({ lower: '999999999999.999999', upper: '999999999999.999998', unit: 'kg' })).toEqual({ upper: 'Upper value must be at least the lower value.' });
  expect(validTarget(null)).toBe(true);
  expect(validTarget({ ...target, extra: true })).toBe(false);
  expect(validTarget({ ...target, unit: 'stone' })).toBe(false);
});

it('requires both bounds, marks all errors, focuses the first and preserves Redline helper descriptions', async () => {
  const { handlers } = open(); await ready(); save();
  for (const bound of ['lower', 'upper']) {
    expect(el(`weight-target-${bound}`).getAttribute('aria-invalid')).toBe('true');
    expect(el(`weight-target-${bound}`).classList.contains('field-invalid')).toBe(true);
    expect(el(`weight-target-${bound}`).getAttribute('aria-describedby')).toBe(`weight-target-help weight-target-${bound}-error`);
  }
  expect(document.activeElement).toBe(el('weight-target-lower'));
  edit('weight-target-lower', '1e2'); expect(el('weight-target-lower').getAttribute('aria-invalid')).toBe('true');
  edit('weight-target-lower', '40'); expect(el('weight-target-lower').hasAttribute('aria-invalid')).toBe(false);
  expect(el('weight-target-lower').getAttribute('aria-describedby')).toBe('weight-target-help');
  expect(handlers.target).not.toHaveBeenCalled();
});

it.each(['0', '0.000000', '.5', '1.', '-1', '+1', ' 1', '1 ', '1e2', '1.0000001', '1234567890123'])('rejects source-grammar value %s without a write', async value => {
  const { handlers } = open(); await ready(); draft(value, '99'); save();
  expect(el('weight-target-lower').getAttribute('aria-invalid')).toBe('true');
  expect(handlers.target).not.toHaveBeenCalled(); expect(el('weight-target-lower').value).toBe(value);
});

it('validates on blur and attaches ordering only to the upper bound, clearing live only when valid', async () => {
  open(); await ready(); draft('48.5', '40');
  el('weight-target-upper').dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
  expect(el('weight-target-upper-error').textContent).toBe('Upper value must be at least the lower value.');
  expect(el('weight-target-lower').hasAttribute('aria-invalid')).toBe(false);
  edit('weight-target-upper', '41'); expect(el('weight-target-upper').getAttribute('aria-invalid')).toBe('true');
  edit('weight-target-lower', '40'); expect(el('weight-target-upper').hasAttribute('aria-invalid')).toBe(false);
  draft('999999999999.999999', '999999999999.999998'); save();
  expect(document.activeElement).toBe(el('weight-target-upper'));
});

it.each(['g', 'oz', 'lb', 'kg'])('saves byte-exact %s bounds with explicit scope and epoch, without saving weights or baseline drafts', async unit => {
  const { handlers } = open(history([row()])); await ready(); draft('00040.00', '48.500000', unit); save();
  await vi.waitFor(() => expect(el('weight-target-status').textContent).toBe('Target saved.'));
  const [path, options] = handlers.target.mock.calls[0];
  expect(path).toBe('/api/resident-weights/target?terrarium=custom&resident_id=animal');
  expect(options.method).toBe('PUT'); expect(options.headers).toEqual({ 'Content-Type': 'application/json' });
  expect(JSON.parse(options.body)).toEqual({ target: { ...target, unit }, context_epoch: epoch });
  expect(feature.view.target).toEqual({ ...target, unit }); expect(feature.view.targetDirty).toBe(false);
  expect(el('weight-target-lower').value).toBe('00040.00'); expect(el('weight-target-unit').value).toBe(unit);
  expect(el('weight-target-clear').hidden).toBe(false); expect(el('weight-draft-status').hidden).toBe(true);
  expect(handlers.post).not.toHaveBeenCalled(); expect(handlers.preference).not.toHaveBeenCalled(); expect(handlers.history).toHaveBeenCalledOnce();
  expect(el('baseline-draft').value).toBe('unsaved');
});

it('clears with null and the current epoch even if the unsaved fields are invalid, removing all target output', async () => {
  const { handlers } = open(history([row()], { target })); await ready(); draft('1e2', '');
  el('weight-target-clear').click();
  await vi.waitFor(() => expect(el('weight-target-status').textContent).toBe('Target cleared.'));
  expect(JSON.parse(handlers.target.mock.calls[0][1].body)).toEqual({ target: null, context_epoch: epoch });
  expect(feature.view.target).toBeNull(); expect(feature.view.targetDirty).toBe(false);
  expect(el('weight-target-clear').hidden).toBe(true); expect(el('weight-target-summary').hidden).toBe(true);
  expect(el('weight-target-summary').textContent).toBe(''); expect(el('weight-accessible-values').textContent).not.toContain('target');
  expect(el('weight-target-lower').value).toBe(''); expect(document.activeElement).toBe(el('weight-target-save'));
});

it.each([400, 404, 503])('failed save %s keeps the exact editable draft and uses plain error text', async status => {
  const { handlers } = open(); await ready(); draft();
  handlers.target.mockResolvedValueOnce(response({ code: status === 400 ? 'WEIGHT_INVALID_TARGET' : 'UNAVAILABLE', error: '<b>Unavailable</b>', retryable: status === 503 }, status)); save();
  await vi.waitFor(() => expect(el('weight-target-status').getAttribute('role')).toBe('alert'));
  expect(el('weight-target-status').querySelector('b')).toBeNull(); expect(el('weight-target-status').textContent).toContain('<b>Unavailable</b>');
  expect(el('weight-target-lower').value).toBe(target.lower); expect(el('weight-target-upper').value).toBe(target.upper);
  expect(feature.view.targetDirty).toBe(true); expect(el('weight-target-save').disabled).toBe(false);
});

it('a failed clear preserves the edited fields and existing target', async () => {
  const { handlers } = open(history([row()], { target })); await ready(); draft('41.00', '49.00', 'oz');
  handlers.target.mockRejectedValueOnce(new Error('Network unavailable')); el('weight-target-clear').click();
  await vi.waitFor(() => expect(el('weight-target-status').textContent).toContain('Your target draft is kept.'));
  expect(el('weight-target-lower').value).toBe('41.00'); expect(el('weight-target-unit').value).toBe('oz');
  expect(feature.view.target).toEqual(target); expect(feature.view.targetDirty).toBe(true);
  expect(el('weight-target-summary').textContent).toBe('Current keeper-set target: 40–48.5 g');
});

it.each(['save', 'clear'])('409 %s on the same roster requires reload and a deliberate new action', async action => {
  const { handlers } = open(history([row()], { target })); await ready(); draft('41.00', '49.00', 'oz');
  handlers.target.mockResolvedValueOnce(response({ code: 'WEIGHT_LOCK_BUSY', error: 'Busy', retryable: true }, 409));
  if (action === 'save') save(); else el('weight-target-clear').click();
  await vi.waitFor(() => expect(feature.view.targetConflict).toBe(true));
  expect(el('weight-target-save').disabled).toBe(true); expect(el('weight-target-clear').disabled).toBe(true); save();
  handlers.history.mockResolvedValueOnce(response(history([row()], { target: { ...target, lower: '39' } })));
  click('[data-weight-reload]'); await ready();
  expect(el('weight-target-lower').value).toBe('41.00'); expect(el('weight-target-unit').value).toBe('oz');
  expect(el('weight-target-summary').textContent).toBe('Current keeper-set target: 39–48.5 g');
  expect(el('weight-target-status').textContent).toContain('nothing has been resubmitted'); expect(handlers.target).toHaveBeenCalledOnce();
  handlers.target.mockResolvedValueOnce(response({ target: { lower: '41.00', upper: '49.00', unit: 'oz' }, preferred_unit: 'g', context_epoch: epoch }));
  save(); await vi.waitFor(() => expect(el('weight-target-status').textContent).toBe('Target saved.'));
  expect(JSON.parse(handlers.target.mock.calls[1][1].body).context_epoch).toBe(epoch);
});

it('server-reported archival keeps a copyable draft but blocks writes even after reload', async () => {
  const { handlers } = open(history([], { target })); await ready(); draft();
  const form = el('weight-target-form');
  handlers.target.mockResolvedValueOnce(response({ code: 'WEIGHT_TARGET_ARCHIVED', error: 'Archived' }, 409)); save();
  await vi.waitFor(() => expect(feature.view.targetArchived).toBe(true)); click('[data-weight-reload]'); await ready();
  expect(el('weight-target-group').querySelectorAll('input, select, button')).toHaveLength(0);
  expect(el('weight-target-archived-draft').textContent).toContain('lower 00040.00; upper 48.500000; unit g.');
  expect(feature.view.targetDraft).toEqual(target); expect(feature.view.targetDirty).toBe(true);
  form.dispatchEvent(new Event('submit', { cancelable: true })); expect(handlers.target).toHaveBeenCalledOnce();
  feature.invalidate(); expect(feature.view.targetDraft).toBeNull();
});

it.each([target, null])('archived target %j is read-only, with no target controls and no section when absent', async savedTarget => {
  const { handlers } = open(history([row()], { target: savedTarget, preferred_unit: 'kg' }), { archived: true }); await ready();
  expect(el('weight-target-group').querySelectorAll('input, select, button, form')).toHaveLength(0);
  expect(el('weight-target-group').hidden).toBe(!savedTarget);
  expect(el('weight-target-readonly').textContent).toBe(savedTarget ? '00040.00–48.500000 g' : '');
  expect(el('weight-target-summary').textContent).toBe(savedTarget ? 'Current keeper-set target: 0.04–0.049 kg' : '');
  expect(handlers.target).not.toHaveBeenCalled();
});

it('target-only drafts guard close and beforeunload, and reverting exact fields becomes clean', async () => {
  const { ctx } = open(history([], { target })); await ready(); uninstall = installUnloadGuard(window);
  const clean = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(clean); expect(clean.defaultPrevented).toBe(false);
  edit('weight-target-lower', '41'); expect(feature.view.targetDirty).toBe(true);
  const dirty = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(dirty); expect(dirty.defaultPrevented).toBe(true);
  ctx.deps.showConfirmDialog.mockResolvedValueOnce(false); expect(await feature.close()).toBe(false);
  expect(el('weight-target-lower').value).toBe('41'); expect(ctx.deps.showConfirmDialog).toHaveBeenCalledOnce();
  edit('weight-target-lower', target.lower); expect(feature.view.targetDirty).toBe(false); expect(el('weight-draft-status').hidden).toBe(true);
  expect(await feature.close()).toBe(true); expect(document.activeElement).toBe(el('trigger'));
});

it('cancelled date replacement keeps the target draft; confirmed replacement restores the saved source strings and unit', async () => {
  const { ctx } = open(history([row(), row('two', '2026-01-02')], { target })); await ready(); await correct(); draft('41.00', '49.00', 'oz');
  ctx.deps.showConfirmDialog.mockResolvedValueOnce(false); change('weight-measured', '2026-01-02');
  await vi.waitFor(() => expect(el('weight-measured').value).toBe('2026-01-01'));
  expect(el('weight-target-lower').value).toBe('41.00'); expect(feature.view.targetDirty).toBe(true);
  change('weight-measured', '2026-01-02'); await vi.waitFor(() => expect(feature.view.correction).toBe('two'));
  expect(el('weight-target-lower').value).toBe(target.lower); expect(el('weight-target-unit').value).toBe('g'); expect(feature.view.targetDirty).toBe(false);
});

it('does not send duplicate pending writes or revive private targets after invalidation', async () => {
  const { ctx, handlers } = open(history([row()], { target })); await ready(); draft('41.00', '49.00', 'oz');
  const field = el('weight-target-lower'), form = el('weight-target-form'); const pending = deferred(); handlers.target.mockReturnValueOnce(pending.promise);
  save(); save(); expect(handlers.target).toHaveBeenCalledOnce(); expect(el('weight-target-fields').disabled).toBe(true);
  ctx.state.evidenceEpoch++; feature.invalidate();
  expect(field.value).toBe(''); expect(form.children).toHaveLength(0); expect(feature.view.target).toBeNull(); expect(feature.view.targetDirty).toBe(false);
  pending.resolve(response({ target, preferred_unit: 'g', context_epoch: epoch }));
  await vi.waitFor(() => expect(feature.view.controllers.size).toBe(0));
  expect(el('resident-weight-modal').outerHTML).not.toMatch(/00040|41\.00|48\.500000|Current keeper-set|resident_id=/);
});

it('403 clears target drafts before reading an unauthorized body, without a discard question', async () => {
  const { ctx, handlers } = open(history([], { target })); await ready(); draft();
  const body = vi.fn(); handlers.target.mockResolvedValueOnce({ ok: false, status: 403, json: body }); save();
  await vi.waitFor(() => expect(feature.view.invalid).toBe(true));
  expect(body).not.toHaveBeenCalled(); expect(ctx.deps.showConfirmDialog).not.toHaveBeenCalled(); expect(feature.view.target).toBeNull();
  expect(el('resident-weight-modal').querySelectorAll('input, select, canvas')).toHaveLength(0);
});

it('rejects malformed target reads and mismatched write responses without replacing the draft', async () => {
  open(history([], { target: { ...target, lower: '50' } }));
  await vi.waitFor(() => expect(el('weight-history-status').getAttribute('role')).toBe('alert'));
  expect(feature.view.target).toBeNull(); expect(el('weight-target-save').disabled).toBe(true); feature.dispose();
  const { handlers } = open(); await ready(); draft();
  handlers.target.mockResolvedValueOnce(response({ target, preferred_unit: 'g', context_epoch: 'other' })); save();
  await vi.waitFor(() => expect(el('weight-target-status').textContent).toContain('could not be matched'));
  expect(feature.view.target).toBeNull(); expect(el('weight-target-lower').value).toBe(target.lower); expect(feature.view.targetDirty).toBe(true);
});

// Disabling the submitting control drops browser focus to <body>, outside the dialog's key handling.
const dropFocus = () => { document.activeElement?.blur?.(); expect(document.activeElement).toBe(document.body); };
const inDialog = node => Boolean(node?.closest('[role="dialog"]'));

it('returns focus to Save target after a keyboard save that dropped focus', async () => {
  const { handlers } = open(history([row()])); await ready(); draft();
  const pending = deferred(); handlers.target.mockReturnValueOnce(pending.promise);
  save(); dropFocus();
  pending.resolve(response({ target, preferred_unit: 'g', context_epoch: epoch }));
  await vi.waitFor(() => expect(el('weight-target-status').textContent).toBe('Target saved.'));
  expect(document.activeElement).toBe(el('weight-target-save')); expect(inDialog(document.activeElement)).toBe(true);
});

it('returns focus to the target controls after a failed save that dropped focus', async () => {
  const { handlers } = open(history([row()])); await ready(); draft();
  const pending = deferred(); handlers.target.mockReturnValueOnce(pending.promise);
  save(); dropFocus(); pending.resolve(response({ code: 'UNAVAILABLE', error: 'Unavailable', retryable: true }, 503));
  await vi.waitFor(() => expect(el('weight-target-status').getAttribute('role')).toBe('alert'));
  expect(document.activeElement).toBe(el('weight-target-save'));
});

it('moves focus to Reload history after server-reported archival removes the form', async () => {
  const { handlers } = open(history([], { target })); await ready(); draft();
  const pending = deferred(); handlers.target.mockReturnValueOnce(pending.promise);
  save(); dropFocus(); pending.resolve(response({ code: 'WEIGHT_TARGET_ARCHIVED', error: 'Archived' }, 409));
  await vi.waitFor(() => expect(feature.view.targetArchived).toBe(true));
  expect(document.activeElement).toBe(document.querySelector('[data-weight-reload]')); expect(inDialog(document.activeElement)).toBe(true);
});

it('does not steal focus the keeper deliberately moved while a target save was pending', async () => {
  const { handlers } = open(history([row()])); await ready(); draft();
  const pending = deferred(); handlers.target.mockReturnValueOnce(pending.promise);
  const close = document.querySelector('[data-weight-close]'); save(); close.focus(); expect(document.activeElement).toBe(close);
  pending.resolve(response({ target, preferred_unit: 'g', context_epoch: epoch }));
  await vi.waitFor(() => expect(el('weight-target-status').textContent).toBe('Target saved.'));
  expect(document.activeElement).toBe(close);
});

it.each(['save', 'clear'])('keeps a target copyable and never adopts a replacement after an epoch conflict on %s', async action => {
  const { handlers } = open(history([row()], { target })); await ready(); draft('41.00', '49.00', 'oz');
  const pending = deferred(); handlers.target.mockReturnValueOnce(pending.promise);
  if (action === 'save') save(); else el('weight-target-clear').click();
  dropFocus(); pending.resolve(response({ code: 'WEIGHT_EPOCH_CONFLICT', error: 'Changed', retryable: false }, 409));
  await vi.waitFor(() => expect(feature.view.targetConflict).toBe(true));
  expect(el('weight-target-save').disabled).toBe(true);
  expect(document.activeElement).toBe(el('weight-target-lower')); expect(inDialog(document.activeElement)).toBe(true);
  expect(el('weight-target-lower').readOnly).toBe(true);
  expect(el('weight-target-upper').value).toBe('49.00'); expect(el('weight-target-unit').disabled).toBe(true);
  expect(el('weight-target-clear').disabled).toBe(true);
  expect(document.querySelector('[data-weight-reload]').hidden).toBe(true);
  expect(el('weight-target-status').textContent).toContain('refresh Settings');
  click('[data-weight-reload]'); save(); expect(handlers.target).toHaveBeenCalledOnce(); expect(handlers.history).toHaveBeenCalledOnce();
});
