import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openWeightHistory } from '../../public/app/features/weights/controller.js';
import { createInitialAppState } from '../../public/app/app-state.js';
import { setup as setupFixture, correct } from './weight-fixture.js';
import { installUnloadGuard } from '../../public/app/core/unload-guard.js';

const epoch = 'a'.repeat(64);
const row = (id = 'one') => ({ record_id: id, root_record_id: id, effective: true, source_value: '42.50', source_unit: 'g', grams: '42.5', measured_date: '2025-01-01', entered_at: '2025-01-02T12:00:00Z', note: 'Original note', actor: { label: 'Keeper' } });
const history = (items = [], extra = {}) => ({ terrarium_id: 'custom', resident_id: 'animal', context_epoch: epoch, installation_timezone: 'UTC', preferred_unit: 'g', target: null, items, records: items, total: items.length, revision: 'b'.repeat(64), next_offset: null, skipped_lines: 0, ...extra });
const response = (data, status = 200) => ({ ok: status < 400, status, json: async () => data });
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
let feature, ctx, entry, entryListener, uninstallGuard;
const el = id => document.getElementById(id);
const ready = () => vi.waitFor(() => expect(el('weight-save')?.disabled).toBe(false));
const click = selector => document.querySelector(selector).click();
const edit = (id, value) => { el(id).value = value; el(id).dispatchEvent(new Event('input', { bubbles: true })); };
const submit = () => el('weight-entry-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
const key = (target, name, shiftKey = false) => { const event = new KeyboardEvent('keydown', { key: name, shiftKey, bubbles: true, cancelable: true }); target.dispatchEvent(event); return event; };

beforeEach(() => {
  uninstallGuard = installUnloadGuard(window);
  document.body.innerHTML = '<button class="tab-btn active">Settings</button><button id="trigger" data-resident-weights="animal" data-resident-name="Fern">Weight history</button><button id="other" data-resident-weights="other" data-archived="true">Other history</button>';
  ctx = { state: { ...createInitialAppState(), activeTerrarium: 'custom' }, deps: {
    document, window, fetch: vi.fn(async url => response(history([], { resident_id: new URL(url, 'http://localhost').searchParams.get('resident_id') }))),
    openModal: modal => { modal.hidden = false; }, closeModal: modal => { modal.hidden = true; },
    lockBodyScroll: vi.fn(), unlockBodyScroll: vi.fn(), showConfirmDialog: vi.fn(async () => true)
  }, actions: {} };
});
afterEach(async () => {
  uninstallGuard?.(); uninstallGuard = null;
  feature?.dispose(); feature = null;
  if (entry) {
    entry.invalidateResidentWeights();
    document.querySelector('#resident-weight-modal [data-weight-close]')?.click();
    await Promise.resolve(); await Promise.resolve();
  }
  if (entryListener) document.removeEventListener('click', entryListener);
  entry = null; entryListener = null;
  vi.restoreAllMocks(); vi.useRealTimers(); document.body.replaceChildren();
});
function open(data = history()) {
  ctx.deps.fetch.mockResolvedValue(response(data));
  feature = openWeightHistory(ctx, { terrarium: 'custom', resident: 'animal', name: 'Fern', trigger: el('trigger') });
}
async function bindEntry() {
  vi.resetModules(); entry = await import('../../public/app/features/weights/index.js');
  const spy = vi.spyOn(document, 'addEventListener'); entry.bindResidentWeights(ctx);
  entryListener = spy.mock.calls.find(([type]) => type === 'click')[1]; spy.mockRestore();
}

it('lazy entry ignores unrelated clicks, coalesces rapid triggers, and refuses dirty replacement until consent', async () => {
  await bindEntry(); document.querySelector('.tab-btn').click(); expect(ctx.deps.fetch).not.toHaveBeenCalled();
  el('trigger').click(); el('other').click(); await ready();
  expect(el('weight-title').textContent).toBe('Measurements: Fern'); expect(ctx.deps.fetch).toHaveBeenCalledOnce();
  edit('weight-value', '0012.500');
  const confirmation = deferred(); ctx.deps.showConfirmDialog.mockReturnValueOnce(confirmation.promise);
  el('other').click(); await vi.waitFor(() => expect(ctx.deps.showConfirmDialog).toHaveBeenCalledOnce());
  el('trigger').click(); el('other').click(); confirmation.resolve(false);
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(el('weight-value').value).toBe('0012.500'); expect(ctx.deps.fetch).toHaveBeenCalledOnce();
  el('other').click(); await vi.waitFor(() => expect(el('weight-title').textContent).toBe('Measurements: Resident')); await ready();
  expect(el('weight-context').textContent).toContain('Archived resident'); expect(el('weight-value').value).toBe('');
  expect(ctx.state.reloadBlockers.size).toBe(1); expect(ctx.deps.fetch.mock.calls[1][0]).toContain('resident_id=other');
});

it('invalidating lazy entry before import completes makes no history request', async () => {
  await bindEntry(); el('trigger').click(); ctx.state.evidenceEpoch++; entry.invalidateResidentWeights();
  await import('../../public/app/features/weights/controller.js'); await new Promise(resolve => setTimeout(resolve, 0));
  expect(el('resident-weight-modal')).toBeNull(); expect(ctx.deps.fetch).not.toHaveBeenCalled();
  el('other').click(); await ready(); expect(ctx.deps.fetch).toHaveBeenCalledOnce();
  expect(el('weight-context').textContent).toContain('Archived resident');
});

it('scope invalidation during discard consent cannot open the requested old-scope resident', async () => {
  await bindEntry(); el('trigger').click(); await ready(); edit('weight-note', 'Private draft');
  const confirmation = deferred(); ctx.deps.showConfirmDialog.mockReturnValueOnce(confirmation.promise);
  el('other').click(); await vi.waitFor(() => expect(ctx.deps.showConfirmDialog).toHaveBeenCalledOnce());
  ctx.state.evidenceEpoch++; entry.invalidateResidentWeights(); expect(el('resident-weight-modal').textContent).not.toContain('Private draft');
  confirmation.resolve(true); await Promise.resolve(); await Promise.resolve(); await new Promise(resolve => setTimeout(resolve, 0));
  expect(el('resident-weight-modal')).toBeNull(); expect(ctx.deps.fetch).toHaveBeenCalledOnce(); expect(ctx.state.reloadBlockers.size).toBe(0);
});

it('Tab wraps visible enabled controls, Escape yields to a system dialog, and cancellation preserves the draft', async () => {
  open(); await ready();
  // jsdom has no layout: supply visibility geometry only, not focus behavior.
  vi.spyOn(HTMLElement.prototype, 'getClientRects').mockImplementation(() => [{ width: 100, height: 44 }]);
  const first = document.querySelector('.weight-dialog-header button'), last = el('weight-save');
  expect(document.querySelectorAll('[data-weight-close]')).toHaveLength(1);
  el('weight-title').focus(); expect(key(el('weight-title'), 'Tab').defaultPrevented).toBe(true); expect(document.activeElement).toBe(first);
  expect(key(first, 'Tab', true).defaultPrevented).toBe(true); expect(document.activeElement).toBe(last);
  key(last, 'Tab'); expect(document.activeElement).toBe(first);
  el('weight-value').focus(); expect(key(el('weight-value'), 'Tab').defaultPrevented).toBe(false);
  edit('weight-note', 'Keep my draft'); document.body.insertAdjacentHTML('beforeend', '<div id="system-dialog-modal"></div>');
  key(el('weight-note'), 'Escape'); expect(ctx.deps.showConfirmDialog).not.toHaveBeenCalled();
  el('system-dialog-modal').hidden = true; ctx.deps.showConfirmDialog.mockResolvedValueOnce(false);
  expect(key(el('weight-note'), 'Escape').defaultPrevented).toBe(true);
  await vi.waitFor(() => expect(ctx.deps.showConfirmDialog).toHaveBeenCalledOnce()); expect(el('weight-note').value).toBe('Keep my draft');
  await vi.waitFor(() => expect(el('weight-tab').getAttribute('aria-disabled')).toBe('false'));
  key(el('weight-note'), 'Escape'); await vi.waitFor(() => expect(el('resident-weight-modal')).toBeNull()); expect(document.activeElement).toBe(el('trigger'));
});

it('preference failure keeps its unsaved choice and existing records; successful retry defaults only a clean entry', async () => {
  open(history([row()])); await ready();
  ctx.deps.fetch.mockResolvedValueOnce(response({ error: 'Preference unavailable' }, 503));
  el('weight-display-unit').value = 'oz'; el('weight-display-unit').dispatchEvent(new Event('change'));
  await vi.waitFor(() => expect(el('weight-preference-status').getAttribute('role')).toBe('alert'));
  expect(el('weight-display-unit').value).toBe('oz'); expect(feature.view.preferenceDirty).toBe(true);
  expect(el('weight-accessible-values').textContent).toContain('42.5'); expect(el('weight-export-json').hasAttribute('href')).toBe(true);
  ctx.deps.fetch.mockResolvedValueOnce(response({ preferred_unit: 'oz', context_epoch: epoch }));
  el('weight-display-unit').dispatchEvent(new Event('change'));
  await vi.waitFor(() => expect(el('weight-preference-status').textContent).toContain('Saved.'));
  expect(el('weight-unit').value).toBe('oz'); expect(feature.view.preferenceDirty).toBe(false); expect(feature.view.items[0].source_value).toBe('42.50');
  expect(ctx.deps.fetch.mock.calls.slice(1).every(([url, options]) => url.includes('/preference?') && options.method === 'PUT')).toBe(true);
});

it('a pending preference cannot be submitted twice or resurrect values after privacy invalidation', async () => {
  open(history([row()])); await ready(); const pending = deferred(); ctx.deps.fetch.mockReturnValueOnce(pending.promise);
  el('weight-display-unit').value = 'kg'; el('weight-display-unit').dispatchEvent(new Event('change'));
  el('weight-display-unit').dispatchEvent(new Event('change')); expect(ctx.deps.fetch).toHaveBeenCalledTimes(2);
  feature.invalidate(); pending.resolve(response({ preferred_unit: 'kg', context_epoch: epoch }));
  await vi.waitFor(() => expect(feature.view.controllers.size).toBe(0));
  expect(feature.view.unit).toBe('g'); expect(feature.view.items).toEqual([]); expect(el('resident-weight-modal').textContent).not.toContain('Saved.');
});

it('blur and submit expose decimal, invalid-date, future-date and note-byte errors without posting', async () => {
  open(history([], { installation_timezone: 'America/New_York' })); await ready();
  edit('weight-value', '1e2'); el('weight-value').dispatchEvent(new FocusEvent('blur')); expect(el('weight-value').getAttribute('aria-invalid')).toBe('true');
  edit('weight-value', '12.340000'); expect(el('weight-value').hasAttribute('aria-invalid')).toBe(false);
  el('weight-measured').value = '2025-02-30'; submit(); expect(el('weight-measured').getAttribute('aria-invalid')).toBe('true');
  el('weight-measured').value = '2099-01-01'; submit(); expect(el('weight-measured-error').textContent).toContain('future');
  el('weight-measured').value = '2025-01-01'; edit('weight-note', '🦎'.repeat(1001)); submit();
  expect(el('weight-note').getAttribute('aria-invalid')).toBe('true'); expect(el('weight-note-error').textContent).toContain('4000 UTF-8 bytes');
  expect(document.activeElement).toBe(el('weight-note')); expect(ctx.deps.fetch).toHaveBeenCalledOnce();
});

it.each(['fetch', 'body'])('stalled %s times out with draft retained; disposed late responses do not revive the form', async phase => {
  const fixture = setupFixture(history([row()])); ctx = fixture.ctx; feature = fixture.open(); await ready(); await correct('2025-01-01'); edit('weight-value', '0007.500');
  vi.useFakeTimers(); const pending = deferred();
  fixture.handlers.post.mockReturnValueOnce(phase === 'fetch' ? pending.promise : Promise.resolve({ ok: true, status: 201, json: () => pending.promise }));
  submit(); const body = fixture.handlers.post.mock.calls[0][1].body;
  const unload = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(unload); expect(unload.defaultPrevented).toBe(true);
  await vi.advanceTimersByTimeAsync(30000);
  expect(el('weight-save-status').textContent).toContain('timed out'); expect(el('weight-value').value).toBe('0007.500');
  expect(JSON.stringify(feature.view.operation.payload)).toBe(body); expect(fixture.handlers.post.mock.calls[0][1].signal.aborted).toBe(true); expect(vi.getTimerCount()).toBe(0);
  feature.dispose(); pending.resolve(phase === 'fetch' ? response({ record: row() }, 201) : { record: row() });
  await vi.advanceTimersByTimeAsync(0); expect(el('resident-weight-modal')).toBeNull(); expect(feature.view.operation).toBeNull();
});

it('409 page failure retains existing rows and draft; reload starts offset zero and reports skipped lines', async () => {
  open(history([row()], { total: 2, next_offset: 1 })); await ready(); edit('weight-note', 'Unfinished');
  ctx.deps.fetch.mockResolvedValueOnce(response({ error: 'Changed' }, 409)); click('[data-weight-more]');
  await vi.waitFor(() => expect(el('weight-history-status').textContent).toContain('History changed while loading'));
  expect(feature.view.items).toHaveLength(1); expect(el('weight-note').value).toBe('Unfinished'); expect(el('weight-save').disabled).toBe(true);
  ctx.deps.fetch.mockResolvedValueOnce(response(history([row(), row('two')], { skipped_lines: 2 }))); click('[data-weight-reload]'); await ready();
  expect(ctx.deps.fetch.mock.calls[2][0]).toContain('offset=0'); expect(ctx.deps.fetch.mock.calls[2][0]).not.toContain('revision=');
  expect(feature.view.skipped).toBe(2); expect(el('weight-accessible-values').querySelectorAll('li')).toHaveLength(2); expect(el('weight-note').value).toBe('Unfinished');
});

it.each([{ resident_id: 'foreign' }, { total: -1 }, { next_offset: 0 }])('invalid history metadata fails closed and never replaces resident records: %j', async invalid => {
  open(history([row()], invalid)); await vi.waitFor(() => expect(el('weight-history-status').getAttribute('role')).toBe('alert'));
  expect(el('weight-save').disabled).toBe(true); expect(feature.view.items).toEqual([]); expect(el('weight-accessible-values').querySelector('li')).toBeNull(); expect(el('weight-export-json').hasAttribute('href')).toBe(false);
});

it('403 scrubs private correction DOM and DTOs before reading the response body, without discard consent', async () => {
  const fixture = setupFixture(history([row()])); ctx = fixture.ctx; feature = fixture.open(); await ready(); await correct('2025-01-01');
  const input = el('weight-note'); edit('weight-note', 'Private correction');
  const body = vi.fn(() => new Promise(() => {})); fixture.handlers.post.mockResolvedValueOnce({ ok: false, status: 403, json: body }); submit();
  await vi.waitFor(() => expect(el('resident-weight-modal').textContent).toContain('Previous resident details have been cleared'));
  expect(body).not.toHaveBeenCalled(); expect(input.value).toBe('');
  expect(el('resident-weight-modal').outerHTML).not.toMatch(/Fern|42\.50|Private correction|2025-01-01|resident_id=/);
  expect(el('resident-weight-modal').querySelectorAll('input,textarea,select,canvas,a')).toHaveLength(0);
  expect(feature.view.items).toEqual([]); expect(feature.view.records).toEqual([]); expect(feature.view.operation).toBeNull();
  expect(ctx.deps.showConfirmDialog).not.toHaveBeenCalled(); expect(document.activeElement).toBe(el('weight-title'));
});

it.each(['ABA', 'demo reset'])('%s scrubs pending payloads immediately and ignores late success', async transition => {
  const fixture = setupFixture(history([row()])); ctx = fixture.ctx; feature = fixture.open(); await ready(); await correct('2025-01-01'); edit('weight-note', 'Private correction');
  const pending = deferred(); fixture.handlers.post.mockReturnValueOnce(pending.promise); submit();
  expect(feature.view.operation.payload.note).toBe('Private correction');
  if (transition === 'ABA') ctx.state.activeTerrarium = 'other'; else ctx.state.demoModeActive = true;
  ctx.state.evidenceEpoch++; feature.invalidate(); ctx.state.activeTerrarium = 'custom'; ctx.state.evidenceEpoch++;
  pending.resolve(response({ record: row('late') }, 201));
  await vi.waitFor(() => expect(feature.view.controllers.size).toBe(0));
  expect(feature.view.operation).toBeNull(); expect(feature.view.items).toEqual([]);
  expect(el('resident-weight-modal').outerHTML).not.toMatch(/Private correction|42\.50|resident_id=/);
});
