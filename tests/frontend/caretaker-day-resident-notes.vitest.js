import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setup, history, item, id, leaf, response, deferred } from './notes-fixture.js';
import { bindCaretakerNote, caretakerFocusTargets, loadCaretakerNote } from '../../public/app/features/observations/caretaker-note.js';
import { init, closeCaretakerModal } from '../../public/app/features/core/caretaker-modal.js';
import { installUnloadGuard } from '../../public/app/core/unload-guard.js';
import { bindShellListeners } from '../../public/app/features/core/event-listeners.js';

let feature, unload;
const windowListeners = [], addWindowListener = window.addEventListener.bind(window);
beforeEach(() => { window.scrollTo = vi.fn(); window.addEventListener = (...args) => { windowListeners.push(args); return addWindowListener(...args); }; });
afterEach(() => {
  windowListeners.splice(0).forEach(args => window.removeEventListener(...args)); window.addEventListener = addWindowListener;
  feature?.invalidate(); feature = null; unload?.(); unload = null; vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); document.body.replaceChildren();
});
const el = id => document.getElementById(id);
const select = value => { el('caretaker-note-target').value = value; el('caretaker-note-target').dispatchEvent(new Event('change')); };
const edit = value => { el('txt-caretaker-note').value = value; el('txt-caretaker-note').dispatchEvent(new Event('input')); };

async function day(items = [], extra = {}) {
  const data = history(items.map(row => ({ resident_id: 'animal', ...row })), { date: '2026-01-03', ...extra }); delete data.resident_id;
  const fixture = setup(data), { ctx } = fixture;
  document.body.insertAdjacentHTML('beforeend', '<div id="caretaker-modal" role="dialog"><div class="caretaker-modal-card"><h3 id="caretaker-modal-title" tabindex="-1">Daily Caretaker Log</h3><button id="btn-caretaker-toggle">Open</button><select id="caretaker-note-target"><option value="">Enclosure</option></select><textarea id="txt-caretaker-note"></textarea><div data-caretaker-note-status hidden></div><div id="caretaker-resident-status" hidden></div><button id="btn-save-note">Save Note</button><button id="btn-caretaker-cancel">Close</button></div></div>');
  Object.assign(ctx.state, { selectedDate: data.date, baselineFormTerrarium: 'custom', currentBaseline: { context_epoch: data.context_epoch, residents: [{ id: 'animal', name: 'Fern', active: true }, { id: 'archived', name: 'Moss', active: false }] } });
  Object.assign(ctx.deps, { showToast: vi.fn(), captureRequestContext: () => ({ terrarium: ctx.state.activeTerrarium, date: ctx.state.selectedDate }), requestContextIsCurrent: captured => captured.date === ctx.state.selectedDate && captured.terrarium === ctx.state.activeTerrarium, apiPathForTerrarium: path => path });
  ctx.actions = { refreshTimeline: vi.fn(async () => {}) };
  vi.stubGlobal('fetch', vi.fn(async () => response({ note: 'General saved text' })));
  bindCaretakerNote(ctx); init(ctx); feature = ctx.state.caretakerResidentEditor;
  await loadCaretakerNote(ctx); await feature.load();
  return { ...fixture, data };
}

it('defaults to the enclosure and lists every roster resident, including archived residents', async () => {
  const { handlers } = await day();
  expect(el('caretaker-note-target').value).toBe(''); expect(el('txt-caretaker-note').value).toBe('General saved text');
  expect([...el('caretaker-note-target').options].map(option => option.textContent)).toEqual(['Enclosure', 'Fern', 'Moss (archived)']);
  expect(handlers.history).toHaveBeenCalledWith('/api/resident-notes?terrarium=custom&date=2026-01-03', expect.anything());
  expect(document.querySelector('#day-resident-notes, [data-notes-link]')).toBeNull();
});
it('loads the latest root by created_at, ignoring unavailable entries and older roots even when more recently edited', async () => {
  await day([item({ note: 'Older root', updated_at: '2026-01-04T12:00:00Z' }), item({ note_id: leaf, revision_id: leaf, note: 'Latest root', created_at: '2026-01-03T14:00:00Z' })], { unavailable: [{ note_id: '33333333-3333-4333-8333-333333333333', resident_id: 'animal', date: '2026-01-03' }] });
  select('animal'); expect(el('txt-caretaker-note').value).toBe('Latest root');
  select('archived'); expect(el('txt-caretaker-note').value).toBe('');
});
it('creates exact text for the selected resident using the history epoch, date and secure operation UUID, then refreshes once', async () => {
  const { handlers, ctx } = await day(); select('animal'); edit('  Resident text\nSecond line  ');
  await feature.submit(() => closeCaretakerModal(true));
  expect(handlers.post.mock.calls[0][0]).toBe('/api/resident-notes?terrarium=custom&resident_id=animal');
  expect(JSON.parse(handlers.post.mock.calls[0][1].body)).toEqual({ context_epoch: history().context_epoch, date: '2026-01-03', note: '  Resident text\nSecond line  ', operation_id: expect.stringMatching(/^[\da-f-]{36}$/) });
  expect(ctx.deps.showToast).toHaveBeenCalledWith('Note saved for Fern.', 'success'); expect(ctx.actions.refreshTimeline).toHaveBeenCalledOnce();
  expect(el('caretaker-modal').hidden).toBe(true); expect(ctx.state.currentCaretakerNote.note).toBe('General saved text');
});
it('unchanged resident text makes no request, while changed text confirms before appending without a revision precondition', async () => {
  const { handlers, ctx } = await day([item({ revision_id: leaf })]); select('animal');
  await feature.submit(vi.fn()); expect(handlers.post).not.toHaveBeenCalled(); expect(el('caretaker-resident-status').textContent).toBe('No changes to save.');
  edit('Edited text'); ctx.deps.showConfirmDialog.mockResolvedValueOnce(false); await feature.submit(vi.fn()); expect(handlers.post).not.toHaveBeenCalled();
  await feature.submit(vi.fn()); expect(JSON.parse(handlers.post.mock.calls[0][1].body)).toEqual({ operation_id: expect.any(String), context_epoch: history().context_epoch, note: 'Edited text' });
  expect(ctx.deps.showConfirmDialog).toHaveBeenCalledWith(expect.objectContaining({ message: "Update Fern's note for this date? Earlier versions stay in that resident's Notes." }));
});
it('a native CR/LF presentation difference alone is not an edit', async () => {
  const { handlers } = await day([item({ note: 'One\r\nTwo\rThree' })]); select('animal');
  await feature.submit(vi.fn()); expect(handlers.post).not.toHaveBeenCalled(); expect(feature.view.items[0].note).toBe('One\r\nTwo\rThree');
});
it('keeps drafts per enclosure, date and target and switches without a confirmation', async () => {
  const { ctx, handlers } = await day(); edit('General draft'); select('animal'); edit('Fern draft'); select('archived'); edit('Moss draft');
  select(''); expect(el('txt-caretaker-note').value).toBe('General draft'); select('animal'); expect(el('txt-caretaker-note').value).toBe('Fern draft');
  expect(await closeCaretakerModal()).toBe(true); expect(ctx.deps.showConfirmDialog).not.toHaveBeenCalled();
  ctx.state.selectedDate = '2026-01-04'; handlers.history.mockResolvedValue(response(history([], { date: '2026-01-04' }))); await loadCaretakerNote(ctx); await feature.load();
  select('animal'); expect(el('txt-caretaker-note').value).toBe('');
  ctx.state.selectedDate = '2026-01-03'; handlers.history.mockResolvedValue(response(history([], { date: '2026-01-03' }))); await loadCaretakerNote(ctx); await feature.load();
  select('animal'); expect(el('txt-caretaker-note').value).toBe('Fern draft'); select('archived'); expect(el('txt-caretaker-note').value).toBe('Moss draft');
});
it('does not confuse a resident id named enclosure with the whole-enclosure draft', async () => {
  const { ctx } = await day(); ctx.state.currentBaseline.residents.push({ id: 'enclosure', name: 'Grove' }); await feature.load();
  edit('General draft'); select('enclosure'); edit('Grove draft'); select(''); expect(el('txt-caretaker-note').value).toBe('General draft');
  select('enclosure'); expect(el('txt-caretaker-note').value).toBe('Grove draft');
});
it.each(['create', 'revise'])('recovers a removed resident’s %s draft without reclassifying it as a general note', async mode => {
  const { ctx, handlers, data } = await day(mode === 'create' ? [] : [item()]);
  select('animal'); edit('Resident draft');
  ctx.state.currentBaseline.residents = [];
  ctx.state.currentBaseline.context_epoch = data.context_epoch = 'b'.repeat(64);
  await feature.load();
  expect(el('caretaker-note-target').value).toBe(''); expect(el('txt-caretaker-note').value).toBe('General saved text');
  expect(ctx.state.caretakerResidentDrafts.size).toBe(1); expect(el('caretaker-resident-status').textContent).toContain('no longer in the roster');
  ctx.state.selectedDate = '2026-01-04'; data.date = ctx.state.selectedDate; data.items = [];
  await loadCaretakerNote(ctx); await feature.load();
  expect(el('caretaker-note-target').options).toHaveLength(1);
  data.date = ctx.state.selectedDate = '2026-01-03'; await loadCaretakerNote(ctx); await feature.load();
  expect(el('caretaker-note-target').textContent).toContain('Fern');
  select('animal'); await feature.load();
  const text = el('txt-caretaker-note'); text.focus(); text.select();
  expect(document.activeElement).toBe(text); expect(text.readOnly).toBe(true);
  expect(text.value.slice(text.selectionStart, text.selectionEnd)).toBe('Resident draft');
  expect(el('btn-save-note').disabled).toBe(true); await feature.submit(vi.fn());
  expect(handlers.post).not.toHaveBeenCalled();
  document.querySelector('[data-caretaker-resident-action="discard"]').click();
  await vi.waitFor(() => expect(ctx.state.caretakerResidentDrafts.size).toBe(0));
  expect(el('caretaker-note-target').options).toHaveLength(1);
  expect(text.value).toBe('General saved text');
});

it('refetches an unversioned roster and never pairs its cached name with replacement history', async () => {
  const { ctx, handlers, data } = await day();
  delete ctx.state.currentBaseline.context_epoch;
  data.context_epoch = 'b'.repeat(64);
  handlers.history.mockResolvedValueOnce(response({ data: { context_epoch: data.context_epoch, residents: [{ id: 'animal', name: 'Oak' }] } }));
  await feature.load();
  expect(handlers.history.mock.calls.at(-2)[0]).toBe('/api/baseline?terrarium=custom');
  expect(el('caretaker-note-target').textContent).toContain('Oak');
  expect(el('caretaker-note-target').textContent).not.toContain('Fern');
  handlers.history.mockResolvedValueOnce(response(ctx.state.currentBaseline));
  await feature.load();
  expect(feature.view.ready).toBe(false); expect(el('caretaker-note-target').options).toHaveLength(1);
  expect(handlers.post).not.toHaveBeenCalled();
});

it('keeps an unconfirmed resident draft for copying when its workspace disappears before retry', async () => {
  const { handlers } = await day();
  select('animal'); edit('Pending resident note');
  handlers.post.mockRejectedValueOnce(new Error('Lost reply')).mockResolvedValueOnce(response({ code: 'DEMO_WORKSPACE_STALE' }, 409));
  await feature.submit(vi.fn());
  await feature.submit(vi.fn());
  select(''); select('animal'); await feature.load();
  expect(el('txt-caretaker-note').value).toBe('Pending resident note');
  expect(el('txt-caretaker-note').readOnly).toBe(true);
  expect(el('btn-save-note').disabled).toBe(true);
  expect(el('caretaker-resident-status').textContent).toMatch(/Copy your note before reloading.*may already be saved/);
  await feature.submit(vi.fn());
  expect(handlers.post).toHaveBeenCalledTimes(2);
});

it('reopening a departed workspace keeps copy guidance until access is lost', async () => {
  const { ctx, handlers } = await day();
  select('animal'); edit('Private text');
  handlers.post.mockResolvedValueOnce(response({ code: 'DEMO_WORKSPACE_STALE' }, 409));
  await feature.submit(vi.fn());
  handlers.history.mockResolvedValueOnce(response({ code: 'DEMO_WORKSPACE_NOT_PROVISIONED' }, 404));
  await feature.load();
  expect(el('caretaker-resident-status').textContent).toContain('Copy your note before reloading.');
  expect(el('txt-caretaker-note').value).toBe('Private text');
  handlers.history.mockResolvedValueOnce(response({}, 403));
  await feature.load();
  expect(el('txt-caretaker-note').value).toBe('');
  expect(ctx.state.caretakerResidentDrafts.size).toBe(0);
  expect(handlers.post).toHaveBeenCalledOnce();
});

it.each([true, false])('only retries the original uncertain payload after a roster change (removed: %s)', async removed => {
  const { ctx, handlers, data } = await day(); select('animal'); edit('Uncertain');
  handlers.post.mockRejectedValueOnce(new Error('Lost reply'));
  await feature.submit(vi.fn());
  const [url, original] = handlers.post.mock.calls[0];
  ctx.state.currentBaseline.context_epoch = data.context_epoch = 'c'.repeat(64);
  ctx.state.currentBaseline.residents = removed ? [] : [{ id: 'animal', name: 'Oak' }];
  await feature.load(); select('animal');
  expect(el('btn-save-note').textContent).toBe('Retry same note');
  expect(el('btn-save-note').disabled).toBe(false);
  expect(el('caretaker-note-target').selectedOptions[0].textContent).toContain('Fern');
  ctx.deps.showConfirmDialog.mockResolvedValueOnce(false);
  document.querySelector('[data-caretaker-resident-action="discard"]').click();
  await vi.waitFor(() => expect(feature.view.confirming).toBe(false));
  expect(ctx.deps.showConfirmDialog.mock.calls.at(-1)[0].message).toContain('already be saved');
  if (removed) handlers.post.mockResolvedValueOnce(response({ code: 'NOTE_RESIDENT_NOT_FOUND' }, 404));
  else handlers.post.mockResolvedValueOnce(response(item({ note_id: JSON.parse(original.body).operation_id, note: 'Uncertain' }), 200));
  await feature.submit(vi.fn());
  expect(handlers.post.mock.calls[1][0]).toBe(url); expect(handlers.post.mock.calls[1][1].body).toBe(original.body);
  if (removed) {
    expect(el('btn-save-note').disabled).toBe(true); expect(el('txt-caretaker-note').readOnly).toBe(true);
    expect(feature.view.draft.operation).toBeNull(); expect(el('txt-caretaker-note').value).toBe('Uncertain');
  } else {
    expect(ctx.state.caretakerResidentDrafts.size).toBe(0);
    expect(ctx.deps.showToast.mock.calls[0][0]).not.toContain('Oak');
  }
});
it.each([401, 403])('a date round trip recovers only this workspace’s rejected text until access fails (%i)', async status => {
  const { ctx, handlers } = await day();
  select('animal'); edit('Rejected resident draft');
  handlers.post.mockResolvedValueOnce(response({ code: 'DEMO_WORKSPACE_STALE' }, 409));
  await feature.submit(vi.fn());
  const target = el('caretaker-note-target');
  const input = el('txt-caretaker-note');
  handlers.history.mockResolvedValue(response({ code: 'DEMO_WORKSPACE_NOT_PROVISIONED' }, 404));
  async function revisit(terrarium, date) {
    ctx.state.selectedDate = date;
    ctx.state.activeTerrarium = terrarium;
    await loadCaretakerNote(ctx);
    await feature.load();
  }
  await revisit('custom', '2026-01-04');
  expect(target.options).toHaveLength(1);
  await revisit('other', '2026-01-03');
  expect(target.options).toHaveLength(1);
  await revisit('custom', '2026-01-03');
  expect(target.value).toBe('');
  expect(target.textContent).toContain('Fern · Kept draft');
  expect(input.value).not.toContain('Rejected resident draft');
  select('animal');
  expect(input.value).toBe('Rejected resident draft');
  expect(input.readOnly).toBe(true);
  expect(el('btn-save-note').disabled).toBe(true);
  expect(el('caretaker-resident-status').textContent).toContain('Copy your note before reloading.');
  await feature.submit(vi.fn());
  expect(handlers.post).toHaveBeenCalledOnce();
  handlers.history.mockResolvedValueOnce(response({}, status));
  await feature.load();
  expect(input.value).toBe('');
  expect(target.options).toHaveLength(1);
  expect(ctx.state.caretakerResidentDrafts.size).toBe(0);
});

it('reverting resident text to the loaded value clears its dirty draft and unload blocker', async () => {
  const { ctx } = await day([item()]); select('animal'); edit('Changed'); expect(ctx.state.caretakerResidentDrafts.size).toBe(1);
  edit('Synthetic note'); expect(el('txt-caretaker-note').dataset.noteDirty).toBe('false'); expect(ctx.state.caretakerResidentDrafts.size).toBe(0);
});
it('unload includes off-target drafts and pending writes; pending writes block closing and keep focus inside', async () => {
  const { handlers } = await day(); select('animal'); edit('Draft'); unload = installUnloadGuard(window);
  select(''); const event = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(event); expect(event.defaultPrevented).toBe(true);
  select('animal'); const pending = deferred(); handlers.post.mockReturnValueOnce(pending.promise); el('btn-save-note').focus(); const saving = feature.submit(vi.fn());
  await vi.waitFor(() => expect(feature.view.busy).toBe(true)); expect(await closeCaretakerModal()).toBe(false); expect(document.activeElement).toBe(el('btn-caretaker-cancel'));
  pending.resolve(response({ code: 'NOTE_UNCHANGED', error: 'Not changed' }, 400)); await saving;
});
it.each(['create', 'revise'])('locks an uncertain %s and retries the exact same payload even after closing and reopening', async mode => {
  const { handlers, ctx } = await day(mode === 'revise' ? [item()] : []); select('animal'); edit('Exact draft'); handlers.post.mockRejectedValueOnce(new Error('Offline'));
  await feature.submit(vi.fn()); const original = handlers.post.mock.calls[0][1].body, path = handlers.post.mock.calls[0][0];
  expect(el('txt-caretaker-note').readOnly).toBe(true); expect(el('caretaker-note-target').disabled).toBe(false); expect(el('btn-save-note').textContent).toBe('Retry same note');
  select(''); expect(el('txt-caretaker-note').readOnly).toBe(false); select('animal'); expect(el('txt-caretaker-note').value).toBe('Exact draft'); expect(el('txt-caretaker-note').readOnly).toBe(true);
  expect(await closeCaretakerModal()).toBe(true); el('caretaker-modal').hidden = false;
  await feature.submit(vi.fn()); expect(handlers.post.mock.calls[1][0]).toBe(path); expect(handlers.post.mock.calls[1][1].body).toBe(original);
  expect(ctx.deps.showConfirmDialog).toHaveBeenCalledTimes(mode === 'revise' ? 1 : 0);
});
it('keeps an uncertain payload per target while a different date remains editable', async () => {
  const { handlers, ctx } = await day(); select('animal'); edit('Exact draft'); handlers.post.mockRejectedValueOnce(new Error('Offline')); await feature.submit(vi.fn());
  const operation = feature.view.draft.operation;
  ctx.state.selectedDate = '2026-01-04'; handlers.history.mockResolvedValue(response(history([], { date: '2026-01-04' }))); await loadCaretakerNote(ctx); await feature.load();
  expect(el('txt-caretaker-note').readOnly).toBe(false); expect(el('btn-save-note').textContent).toBe('Save Note'); expect(el('caretaker-resident-status').hidden).toBe(true);
  ctx.state.selectedDate = '2026-01-03'; handlers.history.mockResolvedValue(response(history([], { date: '2026-01-03' }))); await loadCaretakerNote(ctx); await feature.load(); select('animal');
  expect(feature.view.draft.operation).toBe(operation); expect(el('txt-caretaker-note').value).toBe('Exact draft'); expect(el('txt-caretaker-note').readOnly).toBe(true);
});
it('an edit based on an older version saves with 201 and no conflict UI', async () => {
  const { handlers, data, ctx } = await day([item()]); select('animal'); edit('My later edit');
  data.items = [item({ resident_id: 'animal', revision_id: leaf, note: 'Another keeper’s edit', revisions: [...item().revisions, { revision_id: leaf, note: 'Another keeper’s edit', entered_at: '2026-01-03T13:00:00Z', actor: { label: 'Keeper' } }] })];
  await feature.submit(vi.fn());
  expect(handlers.post).toHaveBeenCalledOnce(); expect(data.items[0].revisions).toHaveLength(3);
  expect(data.items[0].note).toBe('My later edit'); expect(ctx.actions.refreshTimeline).toHaveBeenCalledOnce();
  expect(document.querySelector('#caretaker-current-note, [data-caretaker-resident-action="review"]')).toBeNull();
  expect(el('caretaker-resident-status').textContent).not.toMatch(/conflict|Compare|Review draft/);
});
it('NOTE_UNCHANGED says No changes to save without reloading or resubmitting', async () => {
  const { handlers, ctx } = await day([item()]); select('animal'); edit('Already saved by another keeper');
  const reads = handlers.history.mock.calls.length;
  handlers.post.mockResolvedValueOnce(response({ code: 'NOTE_UNCHANGED', error: 'Unchanged' }, 400));
  await feature.submit(vi.fn()); expect(el('caretaker-resident-status').textContent).toBe('No changes to save.');
  expect(el('txt-caretaker-note').readOnly).toBe(false); expect(el('txt-caretaker-note').hasAttribute('aria-invalid')).toBe(false);
  expect(ctx.state.caretakerResidentDrafts.size).toBe(0); expect(ctx.actions.refreshTimeline).not.toHaveBeenCalled();
  await feature.submit(vi.fn()); expect(handlers.post).toHaveBeenCalledOnce(); expect(handlers.history).toHaveBeenCalledTimes(reads);
});
it('unavailable-history 409 keeps a copyable draft and offers Reload, never an automatic request or review flow', async () => {
  const { handlers } = await day([item()]); select('animal'); edit('Kept draft');
  const reads = handlers.history.mock.calls.length;
  handlers.post.mockResolvedValueOnce(response({ code: 'NOTE_REVISION_CONFLICT', error: 'Unavailable history' }, 409));
  await feature.submit(vi.fn()); expect(handlers.history).toHaveBeenCalledTimes(reads);
  expect(el('caretaker-resident-status').querySelector('p').textContent).toBe("This note's history can't be read right now, so it can't be updated. Your text is kept.");
  expect(document.querySelector('[data-caretaker-resident-action="reload"]').textContent).toBe('Reload');
  expect(el('btn-save-note').disabled).toBe(true); expect(el('txt-caretaker-note').readOnly).toBe(true); expect(el('txt-caretaker-note').value).toBe('Kept draft');
  expect(feature.view.draft.operation).toBeNull(); await feature.submit(vi.fn()); expect(handlers.post).toHaveBeenCalledOnce();
  handlers.history.mockResolvedValueOnce(response(history([], { date: '2026-01-03', unavailable: [{ resident_id: 'animal', note_id: id, date: '2026-01-03' }] })));
  await feature.load(); expect(el('btn-save-note').disabled).toBe(true); expect(handlers.post).toHaveBeenCalledOnce();
  expect(document.querySelector('#caretaker-current-note, [data-caretaker-resident-action="review"]')).toBeNull();
  select(''); expect(el('txt-caretaker-note').readOnly).toBe(false); select('animal'); expect(el('txt-caretaker-note').value).toBe('Kept draft');
  feature.invalidate(); expect(el('txt-caretaker-note').value).toBe(''); expect(feature.view.draft).toBeNull();
});
it('explicit Reload restores the same chain target and draft, and only a later Save posts a fresh revision', async () => {
  const { handlers, data } = await day([item()]); select('animal'); edit('Kept draft');
  handlers.post.mockResolvedValueOnce(response({ code: 'NOTE_REVISION_CONFLICT', error: 'Unavailable history' }, 409));
  await feature.submit(vi.fn());
  const restored = item({ resident_id: 'animal', revision_id: leaf, note: 'Current saved text\r\nSecond line', source: { type: 'caretaker_note', date: data.date } });
  data.items = [item({ resident_id: 'animal', note_id: leaf, revision_id: leaf, note: 'Separate newer note', created_at: '2026-01-03T14:00:00Z' }), restored];
  const reload = document.querySelector('[data-caretaker-resident-action="reload"]'); reload.focus(); reload.click();
  await vi.waitFor(() => expect(feature.view.loading).toBe(false));
  expect(el('txt-caretaker-note').value).toBe('Kept draft'); expect(el('txt-caretaker-note').readOnly).toBe(false);
  expect(el('btn-save-note').disabled).toBe(false); expect(el('caretaker-resident-status').textContent).toBe('Notes reloaded. Your text is kept.');
  expect(feature.view.draft.item).toBe(restored); expect(feature.view.draft.original).toBe('Current saved text\nSecond line');
  expect(document.activeElement).toBe(el('txt-caretaker-note')); expect(handlers.post).toHaveBeenCalledOnce();
  await feature.submit(vi.fn()); expect(handlers.post).toHaveBeenCalledTimes(2);
  expect(handlers.post.mock.calls[1][0]).toBe(`/api/resident-notes/${id}/revisions?terrarium=custom&resident_id=animal`);
  expect(JSON.parse(handlers.post.mock.calls[1][1].body)).toEqual({ operation_id: expect.any(String), context_epoch: data.context_epoch, note: 'Kept draft' });
});

it.each(['create', 'revise'])('keeps a stale day %s copyable across matching IDs and never retries it against a replacement', async mode => {
  const { handlers, ctx, data } = await day(mode === 'create' ? [] : [item()]);
  edit('General draft'); select('animal'); edit('Private text');
  handlers.post.mockResolvedValueOnce(response({ code: 'NOTE_EPOCH_CONFLICT' }, 409));
  const close = vi.fn();
  await feature.submit(close);
  expect(close).not.toHaveBeenCalled();
  expect(el('caretaker-resident-status').textContent).toContain('Copy');
  expect(el('txt-caretaker-note').readOnly).toBe(true);
  expect(el('txt-caretaker-note').disabled).toBe(false);
  expect(el('btn-save-note').disabled).toBe(true);
  expect(feature.view.draft.operation).toBeNull();
  select(''); expect(el('txt-caretaker-note').value).toBe('General draft');
  ctx.state.currentBaseline.context_epoch = data.context_epoch = 'b'.repeat(64);
  await feature.load(); select('animal');
  expect(el('txt-caretaker-note').value).toBe('Private text');
  expect(el('btn-save-note').disabled).toBe(true);
  await feature.submit(close);
  expect(handlers.post).toHaveBeenCalledOnce();
  ctx.deps.showConfirmDialog.mockResolvedValueOnce(false);
  const discard = () => document.querySelector('[data-caretaker-resident-action="discard"]').click();
  discard(); await vi.waitFor(() => expect(feature.view.confirming).toBe(false));
  expect(el('txt-caretaker-note').value).toBe('Private text');
  discard(); await vi.waitFor(() => expect(el('btn-save-note').disabled).toBe(false));
  expect(ctx.state.caretakerResidentDrafts.size).toBe(0);
  expect(el('txt-caretaker-note').value).not.toBe('Private text');
  expect(handlers.post).toHaveBeenCalledOnce();
  select(''); expect(el('txt-caretaker-note').value).toBe('General draft');
});

it('cannot rebind a kept edit when date history reloads with the same resident and note IDs but a different epoch', async () => {
  const { handlers, ctx, data } = await day([item()]);
  select('animal'); edit('Original draft');
  handlers.post.mockResolvedValueOnce(response({ code: 'NOTE_REVISION_CONFLICT' }, 409));
  await feature.submit(vi.fn());
  ctx.state.currentBaseline.context_epoch = data.context_epoch = 'b'.repeat(64);
  await feature.load();
  expect(el('txt-caretaker-note').value).toBe('Original draft');
  expect(el('btn-save-note').disabled).toBe(true);
  await feature.submit(vi.fn());
  expect(handlers.post).toHaveBeenCalledOnce();
});

it('does not mix the name from a cached roster with a newer history response', async () => {
  const { handlers, data } = await day();
  data.context_epoch = 'b'.repeat(64);
  await feature.load();
  expect(feature.view.ready).toBe(false);
  expect(el('caretaker-resident-status').textContent).toMatch(/enclosure settings/i);
  handlers.history.mockResolvedValueOnce(response({ data: { context_epoch: data.context_epoch, residents: [{ id: 'animal', name: 'New name' }] } }));
  await feature.load(true);
  expect(feature.view.ready).toBe(true);
  expect(el('caretaker-note-target').textContent).toContain('New name');
  handlers.history.mockResolvedValueOnce(response({ data: { context_epoch: data.context_epoch, residents: [{ id: 'animal', name: 'New name' }] } }));
  await feature.load();
  expect(feature.view.ready).toBe(true);
  expect(handlers.history.mock.calls.at(-2)[0]).toBe('/api/baseline?terrarium=custom');
});
it.each(['missing', 'quarantined', 'different note'])('explicit log Reload keeps the draft blocked when its chain is %s', async outcome => {
  const { handlers } = await day([item()]); select('animal'); edit('Kept draft');
  handlers.post.mockResolvedValueOnce(response({ code: 'NOTE_REVISION_CONFLICT', error: 'History unavailable' }, 409)); await feature.submit(vi.fn());
  handlers.history.mockResolvedValueOnce(response(history(outcome === 'different note' ? [item({ resident_id: 'animal', note_id: leaf })] : [], { date: '2026-01-03', unavailable: outcome === 'quarantined' ? [{ resident_id: 'animal', note_id: id, date: '2026-01-03' }] : [] })));
  const reload = document.querySelector('[data-caretaker-resident-action="reload"]'); reload.focus(); reload.click();
  await vi.waitFor(() => expect(feature.view.loading).toBe(false));
  expect(el('txt-caretaker-note').value).toBe('Kept draft'); expect(el('txt-caretaker-note').readOnly).toBe(true); expect(el('btn-save-note').disabled).toBe(true);
  expect(el('caretaker-resident-status').querySelector('p').textContent).toBe("This note's history can't be read right now, so it can't be updated. Your text is kept.");
  expect(document.activeElement).toBe(document.querySelector('[data-caretaker-resident-action="reload"]'));
  await feature.submit(vi.fn()); expect(handlers.post).toHaveBeenCalledOnce();
});
it('an operation-id rejection is a definite failure, not a conflict review or exact retry', async () => {
  const { handlers } = await day(); select('animal'); edit('Kept text');
  handlers.post.mockResolvedValueOnce(response({ code: 'NOTE_OPERATION_CONFLICT', error: 'Request ID already used' }, 409));
  await feature.submit(vi.fn()); expect(feature.view.draft.operation).toBeNull(); expect(el('txt-caretaker-note').readOnly).toBe(false);
  expect(el('txt-caretaker-note').hasAttribute('aria-invalid')).toBe(false);
  expect(el('caretaker-resident-status').textContent).toContain('Note not saved. Your draft is kept.'); expect(el('btn-save-note').textContent).toBe('Save Note');
});
it.each(['success', 'failure'])('a keyboard reload keeps focus in the dialog when its %s replaces the focused recovery button', async outcome => {
  const { handlers, data } = await day(); handlers.history.mockRejectedValueOnce(new Error('Offline')); await feature.load();
  const retry = document.querySelector('[data-caretaker-resident-action="reload"]'); retry.focus(); const pending = deferred(); handlers.history.mockReturnValueOnce(pending.promise); retry.click();
  pending.resolve(outcome === 'success' ? response(data) : response({ error: 'Still offline' }, 503));
  await vi.waitFor(() => expect(feature.view.loading).toBe(false)); expect(document.activeElement).toBe(el('caretaker-modal-title')); expect(el('caretaker-modal').contains(document.activeElement)).toBe(true);
});
it('an unavailable-history Reload preserves focus and a deliberate move to Close is never overridden', async () => {
  const { handlers, data } = await day([item()]); select('animal'); edit('Kept draft'); handlers.post.mockResolvedValueOnce(response({ code: 'NOTE_REVISION_CONFLICT', error: 'Unavailable history' }, 409));
  await feature.submit(vi.fn());
  const retry = document.querySelector('[data-caretaker-resident-action="reload"]'); retry.focus(); const pending = deferred(); handlers.history.mockReturnValueOnce(pending.promise); retry.click();
  pending.resolve(response(data)); await vi.waitFor(() => expect(feature.view.loading).toBe(false)); expect(document.activeElement).toBe(el('txt-caretaker-note'));
  const again = deferred(); handlers.history.mockReturnValueOnce(again.promise); const loading = feature.load(); el('btn-caretaker-cancel').focus(); again.resolve(response(data)); await loading;
  expect(document.activeElement).toBe(el('btn-caretaker-cancel')); expect(el('caretaker-modal').contains(document.activeElement)).toBe(true);
});
it.each(['NOTE_OUTSIDE_RESIDENCY', 'NOTE_INVALID_DATE', 'NOTE_FUTURE_DATE'])('keeps %s inline and the draft editable', async code => {
  const { handlers } = await day(); select('archived'); edit('Historical draft'); handlers.post.mockResolvedValueOnce(response({ code, error: code }, code === 'NOTE_OUTSIDE_RESIDENCY' ? 409 : 400));
  await feature.submit(vi.fn()); expect(el('txt-caretaker-note').getAttribute('aria-invalid')).toBe('true'); expect(el('txt-caretaker-note').readOnly).toBe(false);
  expect(el('txt-caretaker-note').value).toBe('Historical draft'); expect(feature.view.draft.operation).toBeNull();
});
it('uses code point limits for ordinary and previously linked chains', async () => {
  const { handlers } = await day([item({ source: { type: 'caretaker_note', date: '2026-01-03' } })]); select('animal'); edit('📝'.repeat(16000)); await feature.submit(vi.fn()); expect(handlers.post).toHaveBeenCalledOnce();
  select('archived'); edit('📝'.repeat(4001)); await feature.submit(vi.fn()); expect(el('txt-caretaker-note-error').textContent).toBe('Use no more than 4000 characters.');
});
it('checks a future log date inline without sending or focusing a hidden date field', async () => {
  const { handlers } = await day([], { date: '2099-01-01' }); select('animal'); edit('Future draft'); await feature.submit(vi.fn());
  expect(handlers.post).not.toHaveBeenCalled(); expect(el('txt-caretaker-note-error').textContent).toBe('Note date cannot be in the future.'); expect(document.activeElement).toBe(el('txt-caretaker-note'));
});
it('serializes revision confirmations and locks the reviewed target and text', async () => {
  const { handlers, ctx } = await day([item()]); select('animal'); edit('Reviewed edit'); const confirmed = deferred(); ctx.deps.showConfirmDialog.mockReturnValueOnce(confirmed.promise);
  const saving = feature.submit(vi.fn()); await vi.waitFor(() => expect(feature.view.confirming).toBe(true));
  expect(el('caretaker-note-target').disabled).toBe(true); expect(el('txt-caretaker-note').readOnly).toBe(true); await feature.submit(vi.fn()); expect(ctx.deps.showConfirmDialog).toHaveBeenCalledOnce();
  expect(await closeCaretakerModal()).toBe(false); confirmed.resolve(true); await saving; expect(handlers.post).toHaveBeenCalledOnce();
});
it('fails visibly without secure randomness, without inventing an exact retry operation', async () => {
  const { handlers } = await day(); select('animal'); edit('Draft'); vi.stubGlobal('crypto', {}); await feature.submit(vi.fn());
  expect(handlers.post).not.toHaveBeenCalled(); expect(el('caretaker-resident-status').textContent).toContain('secure request id'); expect(el('txt-caretaker-note').readOnly).toBe(false);
});
it('a timed-out write remains locked for exact retry and ignores its late success', async () => {
  const { handlers } = await day(); select('animal'); edit('Pending draft'); vi.useFakeTimers(); const pending = deferred(); handlers.post.mockReturnValueOnce(pending.promise);
  const saving = feature.submit(vi.fn()); await vi.advanceTimersByTimeAsync(30000); await saving;
  expect(el('caretaker-resident-status').textContent).toContain('timed out'); expect(el('txt-caretaker-note').readOnly).toBe(true); const operation = feature.view.draft.operation;
  feature.invalidate(); pending.resolve(response(item({ note_id: operation.payload.operation_id, revision_id: operation.payload.operation_id }), 201)); await vi.advanceTimersByTimeAsync(0); expect(feature.view.draft).toBeNull();
});
it('loads the baseline roster when it is not already loaded and safely retries malformed data', async () => {
  const { handlers, ctx, data } = await day(); ctx.state.baselineFormTerrarium = 'other'; handlers.history.mockResolvedValueOnce(response({ data: { context_epoch: data.context_epoch, residents: [{ id: 'animal', name: 'Fern' }] } })).mockResolvedValueOnce(response(data));
  await feature.load(); expect(handlers.history.mock.calls.at(-2)[0]).toBe('/api/baseline?terrarium=custom');
  handlers.history.mockResolvedValueOnce(response({ data: {} })); await feature.load(); expect(el('caretaker-resident-status').textContent).toContain('roster could not be verified');
});
it.each([401, 403])('resident POST %s scrubs all drafts, names and exact retry data before reading a body', async status => {
  const { handlers, ctx } = await day(); edit('Private general draft'); select('animal'); edit('Private resident draft'); const json = vi.fn();
  handlers.post.mockResolvedValueOnce({ status, ok: false, json }); await feature.submit(vi.fn());
  expect(json).not.toHaveBeenCalled(); expect(ctx.state.caretakerDrafts.size).toBe(0); expect(ctx.state.caretakerResidentDrafts.size).toBe(0);
  expect(el('txt-caretaker-note').value).toBe(''); expect(el('caretaker-note-target').textContent).not.toMatch(/Fern|Moss/); expect(feature.view.draft).toBeNull();
});
it.each([401, 403])('general GET %s uses the same scrub path for all private targets', async status => {
  const { ctx } = await day(); edit('General draft'); select('animal'); edit('Private draft'); const json = vi.fn(); fetch.mockResolvedValueOnce({ status, ok: false, json });
  await loadCaretakerNote(ctx); expect(json).not.toHaveBeenCalled(); expect(el('txt-caretaker-note').value).toBe(''); expect(el('caretaker-note-target').options).toHaveLength(1);
  expect(ctx.state.caretakerResidentDrafts.size).toBe(0); expect(document.querySelector('[data-note-retry]')).toBeNull();
});
it('read failures retry and late responses never repaint a changed date', async () => {
  const { handlers, ctx } = await day(); handlers.history.mockRejectedValueOnce(new Error('Offline')); await feature.load();
  expect(el('caretaker-resident-status').textContent).toContain('Offline'); const pending = deferred(); handlers.history.mockReturnValueOnce(pending.promise);
  const loading = feature.load(); ctx.state.selectedDate = '2026-01-04'; feature.invalidate(); pending.resolve(response(history([item()], { date: '2026-01-03' }))); await loading;
  expect(feature.view.items).toEqual([]); expect(el('caretaker-note-target').options).toHaveLength(1);
});
it('the caretaker focus trap includes the select and excludes hidden or disabled fields', () => {
  document.body.innerHTML = '<div id="card"><button>Close</button><select></select><details><summary>Earlier versions</summary></details><fieldset disabled><textarea></textarea></fieldset><div hidden><button>Hidden</button></div><input disabled></div>';
  expect(caretakerFocusTargets(el('card')).map(node => node.tagName)).toEqual(['BUTTON', 'SELECT', 'SUMMARY']); expect(caretakerFocusTargets(null)).toEqual([]);
});

function wireEvents(ctx) {
  document.body.insertAdjacentHTML('beforeend', '<input id="date-select" value="2026-01-03"><div id="lightbox" hidden></div><button id="close-lightbox">Close image</button>');
  Object.assign(ctx.actions, { closeCaretakerModal, fetchData: vi.fn(), loadStateFromUrl: vi.fn(), fetchConfig: vi.fn(), syncStateToUrl: vi.fn() });
  Object.assign(ctx.deps, { getActiveTabId: () => 'tab-timeline' });
  const ports = {
    getActiveTabId: ctx.deps.getActiveTabId,
    switchTab: vi.fn(),
    syncStateToUrl: ctx.actions.syncStateToUrl,
    loadStateFromUrl: ctx.actions.loadStateFromUrl,
    fetchConfig: ctx.actions.fetchConfig,
    fetchData: ctx.actions.fetchData,
    loadTrends: vi.fn(),
    showConfirmDialog: vi.fn(),
    closeCaretakerModal: ctx.actions.closeCaretakerModal,
    confirmDiscardSettingsChanges: vi.fn(),
    activateSettingsSubPage: vi.fn(),
    isValidSettingsSectionId: vi.fn(),
    resolveSettingsSubPageId: vi.fn(),
    settingsSubPageById: vi.fn(),
    openModal: vi.fn(),
    closeModal: vi.fn(),
    isModalOpen: vi.fn(),
    lockBodyScroll: vi.fn(),
    unlockBodyScroll: vi.fn(),
    setLightboxMedia: vi.fn(),
    closeImageLightbox: vi.fn()
  };
  bindShellListeners(ctx, ports);
}
it.each(['date', 'popstate'])('pending resident writes block %s navigation', async action => {
  const { ctx, handlers } = await day(); wireEvents(ctx); select('animal'); edit('Pending draft'); const pending = deferred(); handlers.post.mockReturnValueOnce(pending.promise);
  const saving = feature.submit(vi.fn()); await vi.waitFor(() => expect(feature.view.busy).toBe(true));
  if (action === 'date') { el('date-select').value = '2026-01-04'; el('date-select').dispatchEvent(new Event('change')); await vi.waitFor(() => expect(el('date-select').value).toBe('2026-01-03')); }
  else { window.history.replaceState({}, '', '/?tab=tab-timeline&date=2026-01-04&terrarium=custom'); window.dispatchEvent(new PopStateEvent('popstate', { state: {} })); await vi.waitFor(() => expect(ctx.actions.syncStateToUrl).toHaveBeenCalledWith('2026-01-03', 'tab-timeline', 'custom')); }
  expect(ctx.state.selectedDate).toBe('2026-01-03'); expect(ctx.actions.loadStateFromUrl).not.toHaveBeenCalled(); pending.resolve(response({ error: 'Offline' }, 503)); await saving;
});
