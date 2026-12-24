import { afterEach, expect, it, vi } from 'vitest';
import { setupLengths, lengthReady, el, edit, change, deferred, response, lengthHistory } from './length-fixture.js';
import { ready } from './weight-fixture.js';
import { blockingReasons } from '../../public/app/core/unload-guard.js';

let feature;
afterEach(() => { feature?.dispose(); feature = null; vi.restoreAllMocks(); });
function key(target, name) { const event = new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }); target.dispatchEvent(event); return event; }

it('opens Weight every time and mounts only one named panel/chart', async () => {
  const fixture = setupLengths(); feature = await fixture.open();
  expect(el('weight-panel').hidden).toBe(true); expect(el('weight-panel').children).toHaveLength(0);
  expect(document.querySelectorAll('canvas')).toHaveLength(1);
  feature.dispose(); feature = (await import('../../public/app/features/weights/controller.js')).openWeightHistory(fixture.ctx, { terrarium: 'custom', resident: 'animal', name: 'Fern' });
  await ready(); expect(el('weight-title').textContent).toBe('Measurements: Fern');
  expect(el('weight-tab').getAttribute('aria-selected')).toBe('true'); expect(el('length-panel').children).toHaveLength(0);
  el('length-tab').click(); await lengthReady();
  expect(el('length-series').value).toBe('total'); expect(el('length-type').value).toBe('');
});
it('arrows and Home/End focus only, Enter/Space manually activate without extra requests', async () => {
  const fixture = setupLengths(); feature = await fixture.open();
  const count = fixture.ctx.deps.fetch.mock.calls.length;
  el('length-tab').focus(); key(el('length-tab'), 'ArrowLeft');
  expect(document.activeElement).toBe(el('weight-tab')); expect(el('length-tab').getAttribute('aria-selected')).toBe('true');
  key(el('weight-tab'), 'End'); expect(document.activeElement).toBe(el('length-tab'));
  key(el('length-tab'), 'Home'); expect(document.activeElement).toBe(el('weight-tab'));
  expect(fixture.ctx.deps.fetch).toHaveBeenCalledTimes(count);
  key(el('weight-tab'), ' '); await ready(); expect(el('length-panel').children).toHaveLength(0);
  key(el('weight-tab'), 'ArrowRight'); key(el('length-tab'), 'Enter'); await lengthReady();
  expect(el('weight-panel').children).toHaveLength(0);
  expect(el('length-series').value).toBe('total'); expect(el('length-type').value).toBe('');
  expect(new URL(fixture.handlers.history.mock.calls.at(-1)[0], 'http://localhost').searchParams.get('series')).toBe('total');
});
it('cancelled tab discard preserves complete draft and failed preference, confirmation scrubs old fields', async () => {
  const fixture = setupLengths(); feature = await fixture.open(); edit('length-value', '00012.340000'); change('length-type', 'other'); edit('length-label', 'Shell width'); edit('length-note', 'Private');
  fixture.handlers.preference.mockRejectedValueOnce(new Error('Offline')); change('length-display-unit', 'in');
  await vi.waitFor(() => expect(feature.view.preferenceDirty).toBe(true));
  fixture.ctx.deps.showConfirmDialog.mockResolvedValueOnce(false); el('weight-tab').click();
  await vi.waitFor(() => expect(el('weight-tab').getAttribute('aria-disabled')).toBe('false'));
  expect(el('weight-tab').tabIndex).toBe(0); expect(el('length-tab').tabIndex).toBe(-1);
  expect(el('length-value').value).toBe('00012.340000'); expect(el('length-label').value).toBe('Shell width'); expect(el('length-note').value).toBe('Private'); expect(el('length-display-unit').value).toBe('in');
  const detached = el('length-note'), oldView = feature.view; el('weight-tab').click(); await ready();
  expect(detached.value).toBe(''); expect(oldView.records).toEqual([]); expect(el('length-panel').children).toHaveLength(0);
  expect(fixture.ctx.state.reloadBlockers.size).toBe(1); expect([...fixture.ctx.state.reloadBlockers][0]()).toBe(true);
});
it('busy tabs stay focusable and reject activation during a pending preference', async () => {
  const fixture = setupLengths(); feature = await fixture.open(); const pending = deferred(); fixture.handlers.preference.mockReturnValueOnce(pending.promise);
  change('length-display-unit', 'cm'); expect(el('weight-tab').getAttribute('aria-disabled')).toBe('true'); expect(el('weight-tab').disabled).toBe(false);
  vi.spyOn(HTMLElement.prototype, 'getClientRects').mockImplementation(() => [{ width: 100, height: 44 }]);
  document.body.tabIndex = -1; document.body.focus(); key(document.body, 'Tab'); expect(document.activeElement).toBe(document.querySelector('.weight-dialog-header button'));
  el('length-tab').focus();
  key(el('length-tab'), 'ArrowLeft'); expect(document.activeElement).toBe(el('weight-tab')); el('weight-tab').click(); expect(el('length-panel').hidden).toBe(false);
  expect(blockingReasons()).toContain('resident-weights'); pending.resolve(response({ preferred_unit: 'cm', context_epoch: feature.view.context }));
  await vi.waitFor(() => expect(feature.view.busy).toBe(false)); el('weight-tab').click(); await ready();
});
it('serialized tab consent cannot be bypassed and evidence epoch loss immediately scrubs both tabs', async () => {
  const fixture = setupLengths(); feature = await fixture.open(); edit('length-note', 'Private'); const old = feature.view, field = el('length-note'), title = el('weight-title'), tab = el('length-tab');
  const confirm = deferred(); fixture.ctx.deps.showConfirmDialog.mockReturnValueOnce(confirm.promise);
  el('weight-tab').click(); el('weight-tab').click(); expect(fixture.ctx.deps.showConfirmDialog).toHaveBeenCalledOnce();
  fixture.ctx.state.evidenceEpoch++; feature.invalidate();
  expect(field.value).toBe(''); expect(old.items).toEqual([]); expect(old.series).toEqual([]); expect(document.querySelector('[role="tab"]')).toBeNull();
  expect(title.textContent).toBe(''); expect(tab.textContent).toBe('');
  expect(el('weight-title').textContent).toBe('Measurements unavailable'); expect(el('resident-weight-modal').outerHTML).not.toMatch(/Fern|Private|resident_id=/);
  confirm.resolve(true); await Promise.resolve(); await Promise.resolve(); expect(el('length-panel')).toBeNull();
});
it.each([true, false])('a deliberate move to redacted Close survives either Length discard answer: %s', async answer => {
  const fixture = setupLengths(); feature = await fixture.open();
  edit('length-note', 'Synthetic draft');
  const prompt = deferred(); fixture.ctx.deps.showConfirmDialog.mockReturnValueOnce(prompt.promise);
  el('length-series').focus(); change('length-series', 'svl');
  expect(fixture.ctx.deps.showConfirmDialog).toHaveBeenCalledOnce();
  fixture.ctx.state.evidenceEpoch++; feature.invalidate();
  const close = document.querySelector('[data-weight-close]'); close.focus();
  prompt.resolve(answer); await prompt.promise; await Promise.resolve();
  expect(document.activeElement).toBe(close); expect(el('length-series')).toBeNull();
  expect(fixture.handlers.history).toHaveBeenCalledOnce(); expect(fixture.handlers.post).not.toHaveBeenCalled();
});

it('late Weight to Length to Weight results never paint newly mounted fields', async () => {
  const fixture = setupLengths(); const pending = deferred(); fixture.weightHandlers.history.mockReturnValueOnce(pending.promise);
  const { openWeightHistory } = await import('../../public/app/features/weights/controller.js');
  feature = openWeightHistory(fixture.ctx, { terrarium: 'custom', resident: 'animal', name: 'Fern' });
  const stale = feature.view; el('length-tab').click(); await lengthReady(); el('weight-tab').click(); await ready();
  edit('weight-value', '99'); pending.resolve(response(lengthHistory())); await vi.waitFor(() => expect(stale.controllers.size).toBe(0));
  expect(el('weight-value').value).toBe('99'); expect(feature.view).not.toBe(stale); expect(stale.invalid).toBe(true);
});
