import { afterEach, expect, it, vi } from 'vitest';
import { setup, history, item, response, el, edit, click, ready, deferred } from './notes-fixture.js';
import { renderResidentRoster, init as initRoster } from '../../public/app/features/residents/roster.js';
import { appState } from '../../public/app/app-state.js';
import { escapeHtml } from '../../public/app/domain/html-escape.js';
import { invalidateEvidenceViews } from '../../public/app/features/evidence/paging.js';
import { loadApp } from './helpers/load-app.js';

let feature, entry, listener;
afterEach(async () => {
  feature?.dispose(); feature = null;
  if (entry) { entry.invalidateResidentNotes(); document.querySelector('[data-notes-close]')?.click(); await Promise.resolve(); }
  if (listener) document.removeEventListener('click', listener);
  entry = listener = null; vi.restoreAllMocks(); document.body.replaceChildren();
});
async function bind(ctx) {
  vi.resetModules(); entry = await import('../../public/app/features/resident-notes/index.js');
  const spy = vi.spyOn(document, 'addEventListener'); entry.bindResidentNotes(ctx);
  listener = spy.mock.calls.find(([type]) => type === 'click')[1]; spy.mockRestore();
}

it.each([false, true])('keeps active actions in order and archived actions after the reason (Demo: %s)', demoMode => {
  document.body.innerHTML = '<div id="resident-roster"></div><section id="resident-roster-archived-section"><div id="resident-roster-archived"></div></section>';
  initRoster({ deps: { escapeHtml, escapeAttr: escapeHtml }, actions: {} });
  const previousDemoMode = appState.demoModeActive;
  try {
    appState.demoModeActive = demoMode;
    renderResidentRoster({ context_epoch: 'a'.repeat(64), primary_resident_id: 'fern', care_profiles: [], residents: [
      { id: 'fern', name: 'Fern <img>', species: 'Synthetic', active: true },
      { id: 'moss', name: 'Moss', species: 'Synthetic', active: false, archive_reason: 'rehomed', departure_date: '2026-01-04' }
    ] });
  } finally { appState.demoModeActive = previousDemoMode; }
  const active = document.querySelector('#resident-roster .resident-card'), archived = document.querySelector('#resident-roster-archived .resident-card');
  for (const card of [active, archived]) {
    const weight = card.querySelector('[data-resident-weights]'), notes = card.querySelector('[data-resident-notes]');
    expect(weight.nextElementSibling).toBe(notes); expect(card.querySelectorAll('[data-resident-notes]')).toHaveLength(1);
    expect(notes.getAttribute('aria-label')).toBe(`Notes for ${notes.dataset.residentName}`); expect(notes.className).toContain('btn secondary');
  }
  expect(active.querySelector('.resident-card-actions').lastElementChild.matches('.resident-archive')).toBe(true);
  expect(active.querySelector('[data-resident-notes]').dataset.residentNotes).toBe('fern'); expect(active.querySelector('img')).toBeNull();
  const reason = archived.querySelector('.resident-card-header + .section-desc');
  expect(reason.textContent).toBe('Reason: Rehomed · 2026-01-04');
  expect(reason.nextElementSibling.matches('.resident-archived-actions')).toBe(true);
  expect(Array.from(reason.nextElementSibling.children, button => button.getAttribute('aria-label'))).toEqual([
    ...(demoMode ? [] : ['Legacy profile for Moss']), 'Reactivate Moss', 'Measurements for archived resident Moss', 'Notes for Moss'
  ]);
  expect(archived.querySelector('[data-resident-notes]').dataset.archived).toBe('true');
});

it('lazy binder coalesces rapid triggers and protects dirty replacement until consent', async () => {
  const { ctx, handlers } = setup(); handlers.history.mockImplementation(path => response(history([], { resident_id: new URL(path, 'http://localhost').searchParams.get('resident_id') })));
  await bind(ctx); document.querySelector('.tab-btn').click(); expect(ctx.deps.fetch).not.toHaveBeenCalled();
  el('trigger').click(); el('other').click(); await ready(); expect(el('notes-title').textContent).toBe('Notes: Fern'); expect(handlers.history).toHaveBeenCalledOnce();
  click('[data-notes-add]'); edit('notes-text', 'Private draft'); const confirmation = deferred(); ctx.deps.showConfirmDialog.mockReturnValueOnce(confirmation.promise);
  el('other').click(); await vi.waitFor(() => expect(ctx.deps.showConfirmDialog).toHaveBeenCalledOnce()); el('trigger').click(); confirmation.resolve(false);
  await new Promise(resolve => setTimeout(resolve, 0)); expect(el('notes-text').value).toBe('Private draft'); expect(handlers.history).toHaveBeenCalledOnce();
  el('other').click(); await vi.waitFor(() => expect(el('notes-title').textContent).toBe('Notes: Moss')); await ready(); expect(ctx.state.reloadBlockers.size).toBe(1);
});

it('lazy invalidation and ABA transitions cannot open or paint an obsolete scope', async () => {
  const { ctx, handlers } = setup(); await bind(ctx); el('trigger').click(); ctx.state.evidenceEpoch++; entry.invalidateResidentNotes();
  await import('../../public/app/features/resident-notes/controller.js'); await new Promise(resolve => setTimeout(resolve, 0)); expect(handlers.history).not.toHaveBeenCalled();
  const pending = deferred(); handlers.history.mockReturnValueOnce(pending.promise); el('trigger').click();
  await vi.waitFor(() => expect(handlers.history).toHaveBeenCalledOnce()); ctx.state.activeTerrarium = 'other'; ctx.state.evidenceEpoch++; entry.invalidateResidentNotes();
  ctx.state.activeTerrarium = 'custom'; ctx.state.evidenceEpoch++; pending.resolve(response(history([item({ note: 'Old private text' })])));
  await new Promise(resolve => setTimeout(resolve, 0)); expect(el('resident-notes-modal').textContent).not.toMatch(/Fern|Old private text/);
});

it('focus traps Tab, Escape yields to system dialogs, and canceled Escape keeps its draft', async () => {
  const { ctx, open } = setup(); feature = open(); await ready();
  vi.spyOn(HTMLElement.prototype, 'getClientRects').mockImplementation(() => [{ width: 100, height: 44 }]);
  const key = (node, key, shiftKey = false) => { const event = new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true }); node.dispatchEvent(event); return event; };
  const first = document.querySelector('.weight-dialog-header button'), last = document.querySelector('[data-notes-clear-filters]');
  expect(document.querySelectorAll('[data-notes-close]')).toHaveLength(1);
  expect(key(el('notes-title'), 'Tab').defaultPrevented).toBe(true); expect(document.activeElement).toBe(first);
  key(first, 'Tab', true); expect(document.activeElement).toBe(last); key(last, 'Tab'); expect(document.activeElement).toBe(first);
  click('[data-notes-add]'); el('notes-text').focus(); expect(key(el('notes-text'), 'Tab').defaultPrevented).toBe(false); edit('notes-text', 'Keep');
  document.body.insertAdjacentHTML('beforeend', '<div id="system-dialog-modal"></div>'); key(el('notes-text'), 'Escape'); expect(ctx.deps.showConfirmDialog).not.toHaveBeenCalled();
  el('system-dialog-modal').hidden = true; ctx.deps.showConfirmDialog.mockResolvedValueOnce(false); expect(key(el('notes-text'), 'Escape').defaultPrevented).toBe(true);
  await vi.waitFor(() => expect(ctx.deps.showConfirmDialog).toHaveBeenCalledOnce()); expect(el('notes-text').value).toBe('Keep');
  await vi.waitFor(() => expect(feature.view.closing).toBe(false));
  key(el('notes-text'), 'Escape'); await vi.waitFor(() => expect(el('resident-notes-modal')).toBeNull()); expect(document.activeElement).toBe(el('trigger'));
});

it('timestamps use the injected shared clock hook; only note calendar dates label the cards', async () => {
  const { ctx, open } = setup(history([item()])); ctx.deps.formatWeightTime = vi.fn(() => '12:00 PM UTC'); feature = open(); await ready();
  expect(ctx.deps.formatWeightTime).toHaveBeenCalledWith('2026-01-03T12:00:00Z', 'UTC');
  expect(el('notes-list').textContent).toContain('12:00 PM UTC · Keeper'); expect(el('notes-list').querySelector('h4').textContent).not.toContain('PM');
  el('trigger').remove(); await feature.close(); expect(document.activeElement).toBe(document.querySelector('.tab-btn'));
});

it('the composition root registers notes invalidation at the same evidence epoch boundary as weights', async () => {
  await loadApp('?terrarium=custom'); const { appContext } = await import('../../public/app/runtime-context.js');
  expect(appContext.actions.invalidateResidentNotes).toBeTypeOf('function'); expect(appContext.deps.formatWeightTime).toBeTypeOf('function');
  const notes = vi.fn(), weights = vi.fn(); const ctx = { state: { evidenceEpoch: 0 }, deps: { document }, actions: { invalidateResidentNotes: notes, invalidateResidentWeights: weights } };
  invalidateEvidenceViews(ctx); expect(ctx.state.evidenceEpoch).toBe(1); expect(notes).toHaveBeenCalledOnce(); expect(weights).toHaveBeenCalledOnce();
  invalidateEvidenceViews(ctx, { scopeChanged: false }); expect(notes).toHaveBeenCalledOnce();
});
