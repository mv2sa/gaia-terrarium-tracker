import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setup as setupNotes, history as noteHistory, item as noteItem, id as noteId, leaf as noteLeaf, response, el, edit, click, submit, ready as notesReady, deferred } from './notes-fixture.js';
import { setup as setupWeights, row as weightRow, history as weightHistory, change, fill as fillWeight, submit as submitWeight, ready as weightReady } from './weight-fixture.js';
import { setupLengths, lengthRow, lengthHistory, lengthReady, selectSeries, fillLength, submitLength } from './length-fixture.js';
import { evidenceFixture, timelinePage } from './evidence-fixture.js';
import { bindCaretakerNote, loadCaretakerNote } from '../../public/app/features/observations/caretaker-note.js';
import { init as initCaretakerModal, closeCaretakerModal } from '../../public/app/features/core/caretaker-modal.js';
import { resolveSelectedDate } from '../../public/app/features/core/tab-url-state.js';
import { loadTimeline, setTimelineTypes, timelineItem } from '../../public/app/features/timeline/index.js';
import { validNoteHistory, residentNoteName } from '../../public/app/features/resident-notes/values.js';
import { TARGET_HELP } from '../../public/app/features/weights/target-values.js';

let activeFeature, caretakerFeature;
beforeEach(() => { window.scrollTo = vi.fn(); });
afterEach(() => {
  activeFeature?.dispose?.(); activeFeature = null;
  caretakerFeature?.invalidate?.(); caretakerFeature = null;
  vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers();
  document.body.replaceChildren();
});

const selectTarget = value => {
  const node = el('caretaker-note-target');
  node.value = value;
  node.dispatchEvent(new Event('change'));
};
const editDayNote = value => {
  const node = el('txt-caretaker-note');
  node.value = value;
  node.dispatchEvent(new Event('input'));
};

async function mountDayLog({
  items = [],
  residents = [{ id: 'animal', name: 'Fern', species: 'Gecko', active: true }, { id: 'second', name: 'Moss', species: 'Frog', active: true }],
  extra = {},
  activeTab = 'tab-timeline',
  terrariumName = 'Cloud Forest'
} = {}) {
  const data = noteHistory(items.map(row => ({ resident_id: 'animal', ...row })), { date: '2026-01-03', ...extra });
  delete data.resident_id;
  const fixture = setupNotes(data);
  const { ctx } = fixture;
  document.body.insertAdjacentHTML(
    'beforeend',
    `<div id="tab-timeline" class="tab-pane${activeTab === 'tab-timeline' ? ' active' : ''}"></div>` +
    '<div id="caretaker-modal" role="dialog"><div class="caretaker-modal-card">' +
    '<h3 id="caretaker-modal-title" tabindex="-1">Daily Caretaker Log</h3>' +
    '<p id="caretaker-modal-context" class="evidence-meta" hidden></p>' +
    '<button id="btn-caretaker-toggle">Open</button>' +
    '<select id="caretaker-note-target"><option value="">Enclosure</option></select>' +
    '<textarea id="txt-caretaker-note"></textarea>' +
    '<div data-caretaker-note-status hidden></div>' +
    '<div id="caretaker-resident-status" hidden></div>' +
    '<button id="btn-save-note">Save Note</button>' +
    '<button id="btn-caretaker-cancel">Close</button>' +
    '</div></div>'
  );
  Object.assign(ctx.state, {
    selectedDate: data.date,
    baselineFormTerrarium: 'custom',
    terrariumsRegistry: [{ id: 'custom', name: terrariumName }],
    currentBaseline: { context_epoch: data.context_epoch, residents }
  });
  Object.assign(ctx.deps, {
    showToast: vi.fn(),
    getTerrariumName: () => terrariumName,
    getActiveTabId: () => activeTab,
    captureRequestContext: () => ({ terrarium: ctx.state.activeTerrarium, date: ctx.state.selectedDate }),
    requestContextIsCurrent: captured => captured.date === ctx.state.selectedDate && captured.terrarium === ctx.state.activeTerrarium,
    apiPathForTerrarium: path => path
  });
  ctx.actions = { refreshTimeline: vi.fn(async () => {}) };
  vi.stubGlobal('fetch', vi.fn(async () => response({ note: 'General saved text' })));
  bindCaretakerNote(ctx);
  initCaretakerModal(ctx);
  caretakerFeature = ctx.state.caretakerResidentEditor;
  await loadCaretakerNote(ctx);
  await caretakerFeature.load();
  return { ...fixture, data };
}

describe('MS-63 day editor save completion, originating Timeline refresh, quarantine and unnamed resident labels', () => {
  it('reopening the day editor for a second resident while Save 1 refreshes Timeline cannot unlock or clobber Save 2', async () => {
    const { ctx, handlers } = await mountDayLog();
    const slowRefresh = deferred();
    ctx.actions.refreshTimeline.mockReturnValueOnce(slowRefresh.promise);

    // Save 1 for Fern succeeds, closes modal, then awaits slow refreshTimeline().
    selectTarget('animal');
    editDayNote('First resident note');
    const save1 = caretakerFeature.submit(() => closeCaretakerModal(true, ctx));
    await vi.waitFor(() => expect(ctx.actions.refreshTimeline).toHaveBeenCalledOnce());
    expect(el('caretaker-modal').hidden).toBe(true);
    expect(ctx.deps.showToast).toHaveBeenCalledWith('Note saved for Fern.', 'success');

    // Reopen log for Moss while Save 1 is still awaiting refreshTimeline(), and start Save 2.
    el('caretaker-modal').hidden = false;
    selectTarget('second');
    editDayNote('Second resident note');
    const pendingPost2 = deferred();
    handlers.post.mockReturnValueOnce(pendingPost2.promise);
    const save2 = caretakerFeature.submit(() => closeCaretakerModal(true, ctx));
    await vi.waitFor(() => expect(caretakerFeature.view.busy).toBe(true));

    // Save 1's refreshTimeline completes now (while Save 2's POST is still in flight!).
    slowRefresh.resolve();
    await save1;

    // Save 1's completion/finally MUST NOT unlock Save 2, close Moss's modal, or clobber Moss's UI.
    expect(caretakerFeature.view.busy).toBe(true);
    expect(el('btn-save-note').disabled).toBe(true);
    expect(el('btn-save-note').textContent).toBe('Saving…');
    expect(el('caretaker-modal').hidden).toBe(false);
    expect(el('caretaker-note-target').value).toBe('second');
    expect(el('txt-caretaker-note').value).toBe('Second resident note');

    // Now finish Save 2 cleanly.
    const op2 = caretakerFeature.view.draft.operation.payload;
    pendingPost2.resolve(response(noteItem({ note_id: op2.operation_id, revision_id: op2.operation_id, resident_id: 'second', note: 'Second resident note' }), 201));
    await save2;
    expect(ctx.deps.showToast).toHaveBeenLastCalledWith('Note saved for Moss.', 'success');
    expect(el('caretaker-modal').hidden).toBe(true);
  });

  it('a rejected Timeline refresh from Save 1 cannot overwrite Save 2’s active editor status', async () => {
    const { ctx, handlers } = await mountDayLog();
    let rejectRefresh;
    ctx.actions.refreshTimeline.mockReturnValueOnce(new Promise((_, reject) => { rejectRefresh = reject; }));

    selectTarget('animal');
    editDayNote('Note A');
    const save1 = caretakerFeature.submit(() => closeCaretakerModal(true, ctx));
    await vi.waitFor(() => expect(ctx.actions.refreshTimeline).toHaveBeenCalledOnce());

    el('caretaker-modal').hidden = false;
    selectTarget('second');
    editDayNote('Note B');
    const pendingPost2 = deferred();
    handlers.post.mockReturnValueOnce(pendingPost2.promise);
    const save2 = caretakerFeature.submit(() => closeCaretakerModal(true, ctx));
    await vi.waitFor(() => expect(caretakerFeature.view.busy).toBe(true));

    rejectRefresh(new Error('Timeline refresh failed'));
    await save1;

    expect(caretakerFeature.view.busy).toBe(true);
    expect(el('caretaker-resident-status').textContent).toBe('Saving note…');
    expect(el('caretaker-resident-status').querySelector('p').getAttribute('role')).toBe('status');

    const op2 = caretakerFeature.view.draft.operation.payload;
    pendingPost2.resolve(response(noteItem({ note_id: op2.operation_id, revision_id: op2.operation_id, resident_id: 'second', note: 'Note B' }), 201));
    await save2;
  });

  it('does not refresh Timeline if the keeper navigated away from the originating Timeline before save completed', async () => {
    let activeTab = 'tab-timeline';
    const { ctx, handlers } = await mountDayLog({ activeTab });
    ctx.deps.getActiveTabId = () => activeTab;
    const pending = deferred();
    handlers.post.mockReturnValueOnce(pending.promise);

    selectTarget('animal');
    editDayNote('Note before tab switch');
    const saving = caretakerFeature.submit(() => closeCaretakerModal(true, ctx));
    await vi.waitFor(() => expect(caretakerFeature.view.busy).toBe(true));

    activeTab = 'tab-settings';
    el('tab-timeline').classList.remove('active');
    const op = caretakerFeature.view.draft.operation.payload;
    pending.resolve(response(noteItem({ note_id: op.operation_id, revision_id: op.operation_id, resident_id: 'animal', note: 'Note before tab switch' }), 201));
    await saving;

    expect(ctx.actions.refreshTimeline).not.toHaveBeenCalled();
  });

  it('editing via View all notes opened from Timeline refreshes the originating Timeline preserving filters and allows follow-up edits', async () => {
    const data = noteHistory([noteItem()]);
    const fixture = setupNotes(data);
    const { ctx } = fixture;
    document.body.insertAdjacentHTML(
      'beforeend',
      '<div id="tab-timeline" class="tab-pane active"><div id="timeline-list">' +
      `<button id="tl-trigger" data-resident-notes="animal" data-roster-revision="${data.context_epoch}" data-resident-name="Fern" data-archived="false">View all notes for Fern</button>` +
      '</div></div>'
    );
    ctx.state.selectedDate = '2026-01-03';
    ctx.state.timelineTypes = ['note'];
    ctx.deps.getActiveTabId = () => 'tab-timeline';
    ctx.actions = {
      refreshTimeline: vi.fn(async () => {
        // Simulate real loadTimeline replacing #timeline-list children with a fresh button.
        const list = el('timeline-list');
        list.innerHTML = `<button id="tl-trigger-refreshed" data-resident-notes="animal" data-roster-revision="${data.context_epoch}" data-resident-name="Fern" data-archived="false">View all notes for Fern</button>`;
      })
    };

    const trigger = el('tl-trigger');
    activeFeature = fixture.open({
      trigger,
      rosterRevision: data.context_epoch,
      timelineRevision: data.context_epoch,
      rosterCurrent: () => trigger.isConnected && ctx.state.activeTerrarium === 'custom'
    });
    await notesReady();

    click('[data-notes-edit]');
    edit('notes-text', 'Updated from dialog');
    submit();
    await vi.waitFor(() => expect(el('notes-save-status').textContent).toBe('Note saved.'));
    await vi.waitFor(() => expect(ctx.actions.refreshTimeline).toHaveBeenCalledOnce());
    expect(ctx.state.timelineTypes).toEqual(['note']);

    // Dialog must remain usable for a second edit even though the original Timeline card button was replaced!
    click('[data-notes-edit]');
    await vi.waitFor(() => expect(el('notes-editor').hidden).toBe(false));
    edit('notes-text', 'Second edit from same dialog');
    submit();
    await vi.waitFor(() => expect(el('notes-save-status').textContent).toBe('Note saved.'));
    await vi.waitFor(() => expect(ctx.actions.refreshTimeline).toHaveBeenCalledTimes(2));

    // Closing restores focus to the refreshed Timeline trigger button.
    await activeFeature.close();
    expect(document.activeElement).toBe(el('tl-trigger-refreshed'));
  });

  it('closing Notes during a slow history reload cannot strand a saved revision on the old Timeline card', async () => {
    const data = noteHistory([noteItem()]);
    const { ctx, handlers, open } = setupNotes(data);
    ctx.state.selectedDate = data.items[0].date;
    ctx.deps.getActiveTabId = () => 'tab-timeline';
    ctx.actions = { refreshTimeline: vi.fn(async () => {}) };
    activeFeature = open({ rosterRevision: data.context_epoch, timelineRevision: data.context_epoch });
    await notesReady();
    const history = deferred();
    handlers.history.mockReturnValueOnce(history.promise);
    click('[data-notes-edit]');
    edit('notes-text', 'Updated before closing');
    submit();
    await vi.waitFor(() => expect(handlers.history).toHaveBeenCalledTimes(2));
    expect(activeFeature.view.loading).toBe(true);
    expect(await activeFeature.close()).toBe(true);
    history.resolve(response(data));
    expect(ctx.actions.refreshTimeline).toHaveBeenCalledExactlyOnceWith({
      expectedScope: { terrarium: 'custom', date: '2026-01-03', epoch: 0 }, editor: false
    });
    expect(handlers.post).toHaveBeenCalledOnce();
  });

  it('keeps the verified dialog usable during Timeline preparation and restores focus when the replacement button arrives later', async () => {
    const data = noteHistory([noteItem()]);
    const { ctx, handlers, open } = setupNotes(data);
    const trigger = el('trigger');
    const list = document.createElement('div');
    list.id = 'timeline-list';
    document.body.append(list);
    list.append(trigger);
    ctx.state.selectedDate = data.items[0].date;
    ctx.state.timelineView = { cancelRequest: null };
    ctx.deps.getActiveTabId = () => 'tab-timeline';
    ctx.actions = { refreshTimeline: vi.fn(async () => {
      list.replaceChildren();
      ctx.state.timelineView.cancelRequest = vi.fn();
    }) };
    activeFeature = open({ trigger, rosterRevision: data.context_epoch, timelineRevision: data.context_epoch,
      rosterCurrent: () => trigger.isConnected });
    await notesReady();
    for (const text of ['Revised', 'Second edit while preparing']) {
      click('[data-notes-edit]');
      edit('notes-text', text);
      submit();
      await vi.waitFor(() => expect(el('notes-save-status').textContent).toBe('Note saved.'));
    }
    expect(handlers.post).toHaveBeenCalledTimes(2);
    ctx.state.timelineView.cancelRequest = null;
    list.innerHTML = `<button data-resident-notes="animal" data-roster-revision="${data.context_epoch}">View all notes</button>`;
    await activeFeature.close();
    expect(document.activeElement).toBe(list.firstElementChild);
  });

  it('editing via Resident Notes opened from Settings does not refresh Timeline', async () => {
    const data = noteHistory([noteItem()]);
    const fixture = setupNotes(data);
    fixture.ctx.state.selectedDate = '2026-01-03';
    fixture.ctx.actions = { refreshTimeline: vi.fn(async () => {}) };
    activeFeature = fixture.open({ rosterRevision: data.context_epoch });
    await notesReady();

    click('[data-notes-edit]');
    edit('notes-text', 'Settings edit');
    submit();
    await vi.waitFor(() => expect(el('notes-save-status').textContent).toBe('Note saved.'));
    expect(fixture.ctx.actions.refreshTimeline).not.toHaveBeenCalled();
  });

  it('does not send another revision from a Timeline dialog when its own refresh shows a replacement recipient', async () => {
    const data = noteHistory([noteItem()]);
    const { ctx, handlers, open } = setupNotes(data);
    const trigger = el('trigger');
    ctx.state.selectedDate = data.items[0].date;
    ctx.deps.getActiveTabId = () => 'tab-timeline';
    ctx.actions = { refreshTimeline: vi.fn(async () => {
      const list = document.createElement('div');
      list.id = 'timeline-list';
      list.innerHTML = `<button data-resident-notes="animal" data-roster-revision="${'b'.repeat(64)}">Replacement</button>`;
      trigger.replaceWith(list);
    }) };
    activeFeature = open({ trigger, rosterRevision: data.context_epoch, timelineRevision: data.context_epoch,
      rosterCurrent: () => trigger.isConnected });
    await notesReady();
    click('[data-notes-edit]');
    edit('notes-text', 'Saved for the original resident');
    submit();
    await vi.waitFor(() => expect(ctx.actions.refreshTimeline).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(activeFeature.view.loading).toBe(false));
    document.querySelector('[data-notes-edit]')?.click();
    edit('notes-text', 'Never send to a replacement');
    submit();
    expect(handlers.post).toHaveBeenCalledOnce();
    expect(activeFeature.view.scopeChanged).toBe(true);
  });

  it('accepts a quarantined date-view row with resident_id: null and general_note with timestamp: null without blocking unaffected residents', async () => {
    const quarantined = { note_id: '44444444-4444-4444-8444-444444444444', date: '2026-01-03', resident_id: null };
    const payload = noteHistory([noteItem({ resident_id: 'animal' })], {
      date: '2026-01-03',
      unavailable: [quarantined],
      general_note: { timestamp: null, note: 'General note without timestamp', line_sha256: 'c'.repeat(64), linked_resident_ids: [] }
    });
    delete payload.resident_id;
    expect(validNoteHistory(payload, { terrarium: 'custom', date: '2026-01-03' })).toBe(true);

    const { handlers } = await mountDayLog({
      items: [noteItem()],
      extra: { unavailable: [quarantined], general_note: payload.general_note }
    });
    expect(caretakerFeature.view.ready).toBe(true);
    expect(el('caretaker-resident-status').hidden).toBe(true);
    selectTarget('second');
    editDayNote('Unaffected resident note');
    await caretakerFeature.submit(vi.fn());
    expect(handlers.post).toHaveBeenCalledOnce();
  });

  it('displays actual enclosure and date inside the day log and uses species or unambiguous labels for unnamed residents', async () => {
    const { ctx, handlers } = await mountDayLog({
      terrariumName: 'Highland Cloud Forest',
      residents: [
        { id: 'abronia-1', name: '', species: 'Abronia graminea', active: true },
        { id: 'abronia-2', name: '   ', species: 'Abronia graminea', active: true },
        { id: 'mystery-1', name: '', species: '', active: false },
        { id: 'solo-unnamed', name: '', species: 'Phelsuma grandis', active: true }
      ]
    });

    expect(el('caretaker-modal-context').hidden).toBe(false);
    expect(el('caretaker-modal-context').textContent).toBe('Highland Cloud Forest · 2026-01-03');

    const optionLabels = [...el('caretaker-note-target').options].map(o => o.textContent);
    expect(optionLabels).toEqual([
      'Enclosure',
      'Abronia graminea (abronia-1)',
      'Abronia graminea (abronia-2)',
      'Unnamed resident (mystery-1) (archived)',
      'Phelsuma grandis'
    ]);

    selectTarget('solo-unnamed');
    editDayNote('Fed two crickets');
    await caretakerFeature.submit(() => closeCaretakerModal(true, ctx));
    expect(handlers.post.mock.calls[0][0]).toBe('/api/resident-notes?terrarium=custom&resident_id=solo-unnamed');
    expect(ctx.deps.showToast).toHaveBeenCalledWith('Note saved for Phelsuma grandis.', 'success');

    // Timeline unknown resident (absent from authority: name: null) still displays Unknown resident.
    expect(residentNoteName({ id: 'missing', name: null, archived: false })).toBe('Unknown resident');

    // Authority loss scrubs enclosure/date context from inside the log.
    caretakerFeature.invalidate();
    expect(el('caretaker-modal-context').textContent).toBe('');
    expect(el('caretaker-modal-context').hidden).toBe(true);
  });

  it('a stale Resident Notes load() settling in finally cannot prematurely unlock a newer load()', async () => {
    const data = noteHistory([noteItem()]);
    const fixture = setupNotes(data);
    const firstLoad = deferred();
    const secondLoad = deferred();
    fixture.handlers.history.mockReturnValueOnce(firstLoad.promise).mockReturnValueOnce(secondLoad.promise);
    activeFeature = fixture.open();
    expect(activeFeature.view.loading).toBe(true);

    // Force a second load while the first request is still pending (e.g. re-entered load after generation bump).
    activeFeature.view.loading = false;
    const reloadBtn = document.querySelector('[data-notes-reload]');
    reloadBtn.hidden = false;
    reloadBtn.disabled = false;
    reloadBtn.click();
    await vi.waitFor(() => expect(fixture.handlers.history).toHaveBeenCalledTimes(2));
    expect(activeFeature.view.loading).toBe(true);

    // Resolving the stale first load MUST NOT flip view.loading to false while load #2 is in flight!
    firstLoad.resolve(response(data));
    await Promise.resolve();
    await Promise.resolve();
    expect(activeFeature.view.loading).toBe(true);

    secondLoad.resolve(response(data));
    await notesReady();
    expect(activeFeature.view.loading).toBe(false);
  });
});

describe('MS-88 pending resident day note retains recovery instructions and confirmed discard across reopen', () => {
  it('reopening the log after a lost reply keeps exact operation ID, retry instructions and confirmed discard', async () => {
    const { ctx, handlers } = await mountDayLog();
    selectTarget('animal');
    editDayNote('Uncertain day note');
    handlers.post.mockRejectedValueOnce(new Error('Connection dropped'));
    await caretakerFeature.submit(vi.fn());

    const originalBody = handlers.post.mock.calls[0][1].body;
    const originalOpId = JSON.parse(originalBody).operation_id;
    expect(el('btn-save-note').textContent).toBe('Retry same note');
    expect(el('txt-caretaker-note').readOnly).toBe(true);
    expect(document.querySelector('[data-caretaker-resident-action="discard"]')).not.toBeNull();

    // Close and reopen the log (which triggers caretakerResidentEditor.load()).
    expect(await closeCaretakerModal(false, ctx)).toBe(true);
    el('caretaker-modal').hidden = false;
    await caretakerFeature.load();

    // Recovery instructions and Discard draft must stay visible; operation_id must stay pinned!
    expect(el('caretaker-resident-status').hidden).toBe(false);
    expect(el('caretaker-resident-status').textContent).toContain('Gaia didn’t confirm this save. Retry sends the same note.');
    expect(document.querySelector('[data-caretaker-resident-action="discard"]')).not.toBeNull();
    expect(el('btn-save-note').textContent).toBe('Retry same note');
    expect(el('btn-save-note').disabled).toBe(false);
    expect(el('txt-caretaker-note').readOnly).toBe(true);
    expect(caretakerFeature.view.draft.operation.payload.operation_id).toBe(originalOpId);

    // Cancelling discard keeps the draft, instructions, and exact operation_id.
    ctx.deps.showConfirmDialog.mockResolvedValueOnce(false);
    document.querySelector('[data-caretaker-resident-action="discard"]').click();
    await vi.waitFor(() => expect(ctx.deps.showConfirmDialog).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(caretakerFeature.view.confirming).toBe(false));
    expect(ctx.deps.showConfirmDialog.mock.calls[0][0].message).toContain('may already be saved');
    expect(caretakerFeature.view.draft.operation.payload.operation_id).toBe(originalOpId);
    expect(el('caretaker-resident-status').textContent).toContain('Gaia didn’t confirm this save. Retry sends the same note.');

    // Retrying sends the exact same operation_id and accepts 200 exact replay.
    handlers.post.mockResolvedValueOnce(response(noteItem({ note_id: originalOpId, revision_id: originalOpId, note: 'Uncertain day note' }), 200));
    await caretakerFeature.submit(() => closeCaretakerModal(true, ctx));
    expect(handlers.post.mock.calls[1][1].body).toBe(originalBody);
  });

  it.each(['offline', 'roster unavailable'])('retains the pending day note, explanation and recovery actions when reopening fails: %s', async failure => {
    const { ctx, handlers } = await mountDayLog();
    selectTarget('animal');
    editDayNote('Pending across two failed requests');
    handlers.post.mockRejectedValueOnce(new Error('Lost receipt'));
    await caretakerFeature.submit(vi.fn());
    const body = handlers.post.mock.calls[0][1].body;
    await closeCaretakerModal(false, ctx);
    el('caretaker-modal').hidden = false;
    if (failure === 'offline') handlers.history.mockRejectedValueOnce(new Error('Network unavailable'));
    else {
      delete ctx.state.currentBaseline.context_epoch;
      handlers.history.mockResolvedValueOnce(response({ residents: [] }));
    }
    await caretakerFeature.load();
    expect(el('caretaker-note-target').value).toBe('animal');
    expect(el('txt-caretaker-note').value).toBe('Pending across two failed requests');
    expect(el('txt-caretaker-note').readOnly).toBe(true);
    expect(el('caretaker-resident-status').textContent).toContain('Gaia didn’t confirm this save.');
    expect(el('btn-save-note').disabled).toBe(true);
    expect(document.querySelector('[data-caretaker-resident-action="discard"]')).not.toBeNull();
    expect(handlers.post).toHaveBeenCalledOnce();
    ctx.state.currentBaseline.context_epoch = noteHistory().context_epoch;
    click('[data-caretaker-resident-action="reload"]');
    await vi.waitFor(() => expect(el('btn-save-note').disabled).toBe(false));
    expect(handlers.post).toHaveBeenCalledOnce();
    await caretakerFeature.submit(vi.fn());
    expect(handlers.post.mock.calls[1][1].body).toBe(body);
  });

  it('confirmed discard of a pending day retry releases the lock and returns the resident to an editable state', async () => {
    const { ctx, handlers } = await mountDayLog();
    selectTarget('animal');
    editDayNote('Pending note to abandon');
    handlers.post.mockRejectedValueOnce(new Error('Timed out'));
    await caretakerFeature.submit(vi.fn());

    // Reopen and confirm discard.
    await caretakerFeature.load();
    ctx.deps.showConfirmDialog.mockResolvedValueOnce(true);
    document.querySelector('[data-caretaker-resident-action="discard"]').click();
    await vi.waitFor(() => expect(caretakerFeature.view.draft?.operation).toBeNull());
    await vi.waitFor(() => expect(caretakerFeature.view.loading).toBe(false));

    expect(ctx.state.caretakerResidentDrafts.size).toBe(0);
    expect(el('caretaker-note-target').value).toBe('animal');
    expect(el('txt-caretaker-note').readOnly).toBe(false);
    expect(el('btn-save-note').textContent).toBe('Save Note');
    expect(el('btn-save-note').disabled).toBe(false);
  });

  it('Resident Notes dialog serializes Discard submitted note confirmation and preserves uncertain warning on roster change during reload', async () => {
    const data = noteHistory([noteItem()]);
    const fixture = setupNotes(data);
    activeFeature = fixture.open({ rosterRevision: data.context_epoch });
    await notesReady();

    click('[data-notes-add]');
    edit('notes-date', '2026-01-03');
    edit('notes-text', 'Uncertain dialog note');
    fixture.handlers.post.mockRejectedValueOnce(new Error('Lost reply'));
    submit();
    await vi.waitFor(() => expect(activeFeature.view.busy).toBe(false));
    expect(el('notes-save').textContent).toBe('Retry same note');

    // Double-clicking Discard submitted note opens only one confirmation dialog.
    const pendingConfirm = deferred();
    fixture.ctx.deps.showConfirmDialog.mockReturnValueOnce(pendingConfirm.promise);
    const cancel = document.querySelector('[data-notes-cancel]');
    cancel.click();
    cancel.click();
    await vi.waitFor(() => expect(fixture.ctx.deps.showConfirmDialog).toHaveBeenCalledOnce());
    submit();
    expect(fixture.handlers.post).toHaveBeenCalledOnce();
    pendingConfirm.resolve(false);
    await vi.waitFor(() => expect(activeFeature.view.confirming).toBe(false));
    expect(activeFeature.view.operation).not.toBeNull();

    // If a reload detects a roster change while an uncertain operation is pending, keep the uncertain warning!
    data.context_epoch = 'd'.repeat(64);
    const reload = document.querySelector('[data-notes-reload]');
    reload.hidden = false;
    reload.click();
    await vi.waitFor(() => expect(activeFeature.view.scopeChanged).toBe(true));
    expect(el('notes-save-status').textContent).toContain('may already be saved');
    fixture.ctx.deps.showConfirmDialog.mockResolvedValueOnce(false);
    await activeFeature.close();
    expect(fixture.ctx.deps.showConfirmDialog.mock.calls.at(-1)[0].message).toContain('may already be saved');
  });
});

describe('MS-64 frontend civil-date rejection in tab-url-state, Timeline and day editor', () => {
  it('resolveSelectedDate rejects impossible dates and returns the supplied fallback including null', () => {
    for (const bad of ['2026-02-30', '2025-02-29', '2100-02-29', '2026-04-31', '0000-01-01', '', null, undefined]) {
      expect(resolveSelectedDate(bad, '2026-07-10')).toBe('2026-07-10');
      expect(resolveSelectedDate(bad, null)).toBeNull();
    }
    for (const good of ['2024-02-29', '2000-02-29', '2026-07-10']) {
      expect(resolveSelectedDate(good, null)).toBe(good);
      expect(resolveSelectedDate(good, '2026-01-01')).toBe(good);
    }
  });

  it('loadTimeline rejects an impossible selectedDate without issuing /api/timeline or /api/caretaker-note requests', async () => {
    const ctx = evidenceFixture();
    ctx.state.selectedDate = '2026-02-30';
    await loadTimeline(ctx);
    expect(ctx.deps.fetch).not.toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(el('timeline-status').textContent).toMatch(/valid date/i);
  });

  it('caretakerResidentEditor.load() rejects an impossible civil date without calling /api/resident-notes', async () => {
    const { ctx, handlers } = await mountDayLog();
    handlers.history.mockClear();
    ctx.state.selectedDate = '2026-02-30';
    caretakerFeature.setScope({ terrarium: 'custom', date: '2026-02-30' });
    await caretakerFeature.load();
    expect(handlers.history).not.toHaveBeenCalled();
    expect(caretakerFeature.view.ready).toBe(false);
    expect(el('caretaker-resident-status').textContent).toContain('valid note date');
  });
});

describe('MS-65 measurement retry pinning, accessible cleanup, skipped rows and preference reload', () => {
  it('pins date, requested series and correction record across failed Length lookup retries (even with both series on same day)', async () => {
    const svlSameDay = lengthRow('svl-day', 'svl', null, '2026-01-03');
    const totalSameDay = { ...lengthRow('total-day', 'total', null, '2026-01-03'), source_value: '240.00', millimetres: '240' };
    const fixture = setupLengths([svlSameDay, totalSameDay]);
    activeFeature = await fixture.open();

    // History dropdown is on Total Length, while keeper enters a new SVL on 2026-01-03.
    expect(el('length-series').value).toBe('total');
    fillLength('svl', '125.00', '2026-01-03');
    fixture.handlers.date.mockRejectedValueOnce(new Error('Lookup offline'));
    submitLength();
    await vi.waitFor(() => expect(el('length-date-status').getAttribute('role')).toBe('alert'));
    expect(new URL(fixture.handlers.date.mock.calls[0][1], 'http://localhost').searchParams.get('series')).toBe('svl');

    // Retry date MUST re-query series=svl for 2026-01-03, NEVER falling back to series=total!
    el('length-measured').value = '2026-01-04'; // even if the input was bumped, Retry pins the failed lookup
    click('[data-length-date-retry]');
    await vi.waitFor(() => expect(fixture.handlers.date).toHaveBeenCalledTimes(2));
    const retryQuery = new URL(fixture.handlers.date.mock.calls[1][1], 'http://localhost').searchParams;
    expect(retryQuery.get('series')).toBe('svl');
    expect(retryQuery.get('measured_date')).toBe('2026-01-03');
    await vi.waitFor(() => expect(activeFeature.view.correction).toBe('svl-day'));
    expect(el('length-type').value).toBe('svl');
    expect(el('length-value').value).toBe('000120.50');
    expect(fixture.handlers.post).not.toHaveBeenCalled();
  });

  it('clears obsolete accessible values, recorded dates and chart when switching series fails to load', async () => {
    const svlRow = lengthRow('svl-1', 'svl', null, '2026-01-03');
    const fixture = setupLengths([svlRow]);
    activeFeature = await fixture.open();
    await selectSeries('svl');
    expect(el('length-accessible-values').querySelectorAll('li')).toHaveLength(1);
    expect(el('length-accessible-values').textContent).toContain('120.5 mm');
    expect(el('length-recorded-date').options).toHaveLength(2);

    // Switch to Total Length and fail the load.
    fixture.handlers.history.mockRejectedValueOnce(new Error('Series unavailable'));
    change('length-series', 'total');
    await vi.waitFor(() => expect(el('length-history-status').getAttribute('role')).toBe('alert'));

    // Obsolete SVL values MUST be cleared from assistive technology and recorded-date dropdown!
    expect(el('length-accessible-values').querySelectorAll('li')).toHaveLength(0);
    expect(el('length-accessible-values').textContent).toBe('');
    expect(el('length-recorded-date').options).toHaveLength(1);
    expect(activeFeature.view.items).toEqual([]);
  });

  it('distinguishes unreadable skipped-only history from empty history for both Weight and Length', async () => {
    // Weight skipped-only history
    const wFixture = setupWeights(weightHistory([], { skipped_lines: 3 }));
    activeFeature = wFixture.open();
    await weightReady();
    expect(el('weight-history-status').hidden).toBe(false);
    expect(el('weight-history-status').getAttribute('role')).toBe('alert');
    expect(el('weight-history-status').textContent).toContain('3 history lines could not be read.');
    expect(el('weight-chart-state').dataset.chartState).toBe('error');
    expect(el('weight-chart-state').textContent).not.toContain('No weights recorded yet.');
    expect(el('weight-accessible-values').textContent).toContain('3 history lines could not be read.');
    activeFeature.dispose(); activeFeature = null;

    // Length skipped-only history
    const lFixture = setupLengths([]);
    lFixture.handlers.history.mockResolvedValue(response(lengthHistory([], 'total', { skipped_lines: 1 })));
    activeFeature = await lFixture.open();
    expect(el('length-history-status').hidden).toBe(false);
    expect(el('length-history-status').getAttribute('role')).toBe('alert');
    expect(el('length-history-status').textContent).toContain('1 history line could not be read.');
    expect(el('length-chart-state').dataset.chartState).toBe('error');
    expect(el('length-chart-state').textContent).not.toContain('No Total Length measurements recorded yet.');
    expect(el('length-accessible-values').textContent).toContain('1 history line could not be read.');
  });

  it('a preference 409 exposes Reload, preserves measurement and unit drafts through reload, and lets the keeper retry unit cleanly', async () => {
    const fixture = setupWeights(weightHistory([weightRow()]));
    activeFeature = fixture.open();
    await weightReady();

    fillWeight('00047.25', '2026-01-03');
    edit('weight-note', 'Preserve this draft');
    fixture.handlers.preference.mockResolvedValueOnce(response({ code: 'WEIGHT_LOCK_BUSY', error: 'History lock is busy.' }, 409));
    change('weight-display-unit', 'oz');
    await vi.waitFor(() => expect(el('weight-preference-status').getAttribute('role')).toBe('alert'));

    // Reload action MUST be visible when preference recommends reloading!
    const reload = document.querySelector('[data-weight-reload]');
    expect(reload.hidden).toBe(false);
    expect(reload.disabled).toBe(false);

    // Reload succeeds while preserving the measurement draft AND chosen unit without auto-resubmitting.
    reload.click();
    await weightReady();
    expect(el('weight-value').value).toBe('00047.25');
    expect(el('weight-note').value).toBe('Preserve this draft');
    expect(el('weight-display-unit').value).toBe('oz');
    expect(activeFeature.view.preferenceDirty).toBe(true);
    expect(fixture.handlers.preference).toHaveBeenCalledOnce();
    expect(fixture.handlers.post).not.toHaveBeenCalled();

    // Direct Retry unit button saves the preserved unit choice.
    const retryUnit = document.querySelector('[data-weight-preference-retry]');
    expect(retryUnit).not.toBeNull();
    retryUnit.click();
    await vi.waitFor(() => expect(el('weight-preference-status').textContent).toBe('Saved.'));
    expect(fixture.handlers.preference).toHaveBeenCalledTimes(2);
    expect(activeFeature.view.unit).toBe('oz');
    expect(activeFeature.view.preferenceDirty).toBe(false);
    expect(el('weight-value').value).toBe('00047.25');
    expect(el('weight-note').value).toBe('Preserve this draft');
  });

  it('preserves recorded-date selection and length correction draft across a preference 409 reload', async () => {
    const svlRow = lengthRow('svl-1', 'svl', null, '2026-01-01');
    const fixture = setupLengths([svlRow]);
    activeFeature = await fixture.open();
    await selectSeries('svl');

    click('[data-length-correct]');
    await vi.waitFor(() => expect(el('length-date-picker').hidden).toBe(false));
    change('length-recorded-date', '2026-01-01');
    await lengthReady();
    edit('length-value', '00133.25');

    fixture.handlers.preference.mockResolvedValueOnce(response({ code: 'LENGTH_LOCK_BUSY', error: 'Busy' }, 409));
    change('length-display-unit', 'in');
    await vi.waitFor(() => expect(el('length-preference-status').getAttribute('role')).toBe('alert'));

    const reload = document.querySelector('[data-length-reload]');
    expect(reload.hidden).toBe(false);
    reload.click();
    await lengthReady();

    expect(el('length-recorded-date').value).toBe('2026-01-01');
    expect(el('length-value').value).toBe('00133.25');
    expect(el('length-display-unit').value).toBe('in');
    expect(activeFeature.view.correction).toBe('svl-1');
    const retryUnit = document.querySelector('[data-length-preference-retry]');
    expect(retryUnit).not.toBeNull();
    retryUnit.click();
    await vi.waitFor(() => expect(el('length-preference-status').textContent).toBe('Saved.'));
    expect(el('length-value').value).toBe('00133.25');
  });

  it('keeps target-only skipped weight history distinct from empty history', async () => {
    const target = { lower: '40', upper: '50', unit: 'g' };
    const wFixture = setupWeights(weightHistory([], { target, skipped_lines: 2 }));
    activeFeature = wFixture.open();
    await weightReady();
    expect(el('weight-history-status').getAttribute('role')).toBe('alert');
    expect(el('weight-history-status').textContent).toContain('No readable weights shown.');
    expect(el('weight-history-status').textContent).toContain('2 history lines could not be read.');
    expect(el('weight-accessible-values').textContent).toContain('2 history lines could not be read.');
    expect(el('weight-accessible-values').textContent).not.toContain('No weights recorded yet.');
  });
});

describe('TB-08, TB-09, TB-51, TB-52 wording decisions', () => {
  it('TB-08 omits repeated Timeline source-list narration while retaining heading, filters and entry time provenance', () => {
    const html = readFileSync('public/html/07-tab-observations-uploads.html', 'utf8');
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const headingBlock = doc.querySelector('#tab-timeline .evidence-view-heading');
    expect(headingBlock.textContent).not.toContain('Camera frames, keeper photos and caretaker notes.');
    expect(doc.querySelectorAll('[data-timeline-type]')).toHaveLength(3);
    expect(doc.getElementById('caretaker-modal-context')).not.toBeNull();

    // Entry missing-time warning remains intact.
    const undated = timelineItem({ id: 'u1', type: 'upload', date: null, time: { at: null }, storage_time: { at: '2026-07-10T12:00:00Z', basis: 'filesystem_mtime' }, media: null }, 'UTC');
    expect(undated).toContain('Capture time unavailable');
  });

  it('TB-09 uses terse actionable copy for an empty filtered Timeline', async () => {
    const ctx = evidenceFixture();
    ctx.deps.fetch.mockResolvedValueOnce(response(timelinePage([], { sources: { note: { status: 'empty' } } })));
    setTimelineTypes(ctx, ['note']);
    await loadTimeline(ctx);
    const empty = document.querySelector('#timeline-list .empty-state');
    expect(empty.textContent).toContain('Try another date or source.');
    expect(empty.textContent).not.toContain('upload a photo, or write a caretaker note');
  });

  it('TB-51 and TB-52 apply concise historical-date and weight-target reference copy', async () => {
    expect(TARGET_HELP).toBe('Reference only. Recorded weights stay unchanged.');

    const wFixture = setupWeights(weightHistory());
    activeFeature = wFixture.open();
    await weightReady();
    expect(el('weight-context').textContent).toBe('Use dates when this resident lived here.');
    expect(el('weight-target-help').textContent).toBe('Reference only. Recorded weights stay unchanged.');
    activeFeature.dispose(); activeFeature = null;

    const archivedFixture = setupWeights(weightHistory());
    activeFeature = archivedFixture.open({ archived: true });
    await weightReady();
    expect(el('weight-context').textContent).toBe('Archived resident · Use dates when this resident lived here.');
    activeFeature.dispose(); activeFeature = null;

    const lFixture = setupLengths([]);
    activeFeature = await lFixture.open();
    expect(el('length-context').textContent).toBe('Use dates when this resident lived here.');
  });
});
