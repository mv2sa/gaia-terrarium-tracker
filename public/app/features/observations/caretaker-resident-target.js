import { createNotesRequest, workspaceNoteWarning } from '../resident-notes/transport.js';
import { noteLimit, noteTextError, noteDateError, residentLabel, residentNoteName, validNoteHistory, validNoteItem } from '../resident-notes/values.js';
import { isValidCivilDate } from '../../domain/civil-date.js';
import { captureRecordActor, recordWriteReady } from '../evidence/record-actor.js';
import { generateLifecycleOperationId } from '../residents/model.js';
import { applyFieldValidity, clearFieldValidity } from '../../core/form-validation.js';

// The day log owns one textarea. Its resident target keeps append-only note writes separate
// from the unchanged general-note endpoint, including exact retry information per target.
export function createCaretakerResidentTarget(ctx, authorityLost) {
  const { state, deps } = ctx, doc = deps.document;
  const select = doc.getElementById('caretaker-note-target'), input = doc.getElementById('txt-caretaker-note');
  const save = doc.getElementById('btn-save-note'), status = doc.getElementById('caretaker-resident-status');
  const drafts = state.caretakerResidentDrafts ||= new Map();
  const view = { invalid: false, busy: false, confirming: false, loading: false, ready: false, generation: 0, saveToken: 0, activeSave: null, controllers: new Set(),
    items: [], residents: [], draft: null, contextEpoch: null, staleEpoch: null };
  let scope = null, displayedTarget = '', sameActor = captureRecordActor(ctx);
  const key = target => `${scope.terrarium}:${scope.date}:${target ? `resident:${target}` : 'enclosure'}`;
  const current = () => !view.invalid && sameActor() && scope?.terrarium === state.activeTerrarium && scope?.date === state.selectedDate && scope?.epoch === (state.evidenceEpoch || 0);
  const request = createNotesRequest(ctx, view, current, authorityLost);
  const residentById = id => view.residents.find(row => row.id === id);
  const resident = () => residentById(select.value);
  const validEpoch = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
  const latest = () => view.items.filter(item => item.resident_id === select.value).sort((a, b) => b.created_at.localeCompare(a.created_at))[0] || null;
  function timelineActive() {
    if (typeof deps.getActiveTabId === 'function') return deps.getActiveTabId() === 'tab-timeline';
    const pane = doc.getElementById('tab-timeline');
    return pane ? pane.classList.contains('active') : true;
  }
  function syncContext() {
    const contextEl = doc.getElementById('caretaker-modal-context');
    if (!contextEl) return;
    if (!scope || view.invalid) { contextEl.textContent = ''; contextEl.hidden = true; return; }
    const listed = state.terrariumsRegistry?.find?.(row => row?.id === scope.terrarium)?.name;
    const activeName = scope.terrarium === state.activeTerrarium && typeof deps.getTerrariumName === 'function' ? deps.getTerrariumName() : '';
    const enclosure = listed || activeName || scope.terrarium;
    contextEl.textContent = `${enclosure} · ${scope.date}`;
    contextEl.hidden = false;
  }
  function retainDialogFocus(node) {
    if (node?.contains(doc.activeElement)) doc.getElementById('caretaker-modal-title')?.focus();
  }
  const unavailableMessage = "This note's history can't be read right now, so it can't be updated. Your text is kept.";
  const pendingRetryMessage = 'Gaia didn’t confirm this save. Retry sends the same note.';
  const message = (text = '', failed = false, ...actions) => {
    retainDialogFocus(status);
    status.replaceChildren(); status.hidden = !text;
    const copy = doc.createElement('p'); copy.textContent = text; copy.setAttribute('role', failed ? 'alert' : 'status'); status.append(copy);
    for (const action of actions) {
      const button = doc.createElement('button'); button.type = 'button'; button.className = 'btn secondary small';
      button.textContent = action === 'discard' ? 'Discard draft' : 'Reload';
      button.dataset.caretakerResidentAction = action; status.append(button);
    }
  };
  function draftMatchesRoster(draft) {
    return Boolean(draft && !draft.removed && !draft.stale && residentById(draft.residentId) &&
      draft.contextEpoch === view.contextEpoch && draft.contextEpoch !== view.staleEpoch);
  }
  function keepStaleDraft(draft) {
    if (draft.workspaceWarning) return message(draft.workspaceWarning, true, 'discard');
    if (draft.operation) {
      if (!view.ready) {
        message(`${pendingRetryMessage} Reload the resident’s history before retrying.`, true, 'reload', 'discard');
        return;
      }
      message(draftMatchesRoster(draft)
        ? pendingRetryMessage
        : 'This note may already be saved. Retry sends only the original request. Check the resident before entering it again.', true, 'discard');
      return;
    }
    draft.stale = true;
    message('The residents or enclosure settings changed. Copy your text before discarding this draft. It won’t be saved to the new roster.', true, 'discard');
  }
  function renderTargets({ rejectedOnly = false } = {}) {
    const labels = new Map(view.residents.map(row => [row.id, residentNoteName(row, view.residents)]));
    for (const [draftKey, draft] of drafts) {
      if (draftKey !== key(draft.residentId)) continue;
      if (rejectedOnly && !draft.workspaceWarning) continue;
      draft.removed = !labels.has(draft.residentId);
      if (draft.removed || draft.stale || draft.contextEpoch !== view.contextEpoch) {
        if (!draft.operation) draft.stale = true;
        labels.set(draft.residentId, `${draft.residentName} · Kept draft`);
      }
    }
    select.replaceChildren(new Option('Enclosure', ''), ...Array.from(labels, ([id, name]) => new Option(name, id)));
    return labels.size;
  }
  async function confirmDraft(options) {
    const controller = new AbortController();
    view.controllers.add(controller);
    try { return await deps.showConfirmDialog({ ...options, signal: controller.signal }); }
    finally { view.controllers.delete(controller); }
  }
  async function discardStaleDraft() {
    const draft = view.draft, capturedScope = scope, generation = view.generation;
    if (!current() || !(draft?.stale || draft?.operation) || view.confirming || view.loading || view.busy) return;
    const keepTarget = draftMatchesRoster(draft);
    view.confirming = true; availability();
    try {
      const confirmed = await confirmDraft({ title: 'Discard this resident note draft?',
        message: draft.operation ? 'This note may already be saved. Discarding removes its exact retry information. Check the resident’s notes before entering it again.'
          : 'Only this draft will be removed. Saved notes and your other drafts stay unchanged.',
        confirmLabel: 'Discard draft', cancelLabel: 'Keep draft' });
      if (!confirmed || !current() || scope !== capturedScope || generation !== view.generation || view.draft !== draft) return;
      drafts.delete(key(draft.residentId));
      renderTargets();
      select.value = keepTarget ? draft.residentId : '';
      paint();
    } finally { view.confirming = false; availability(); }
    await load(keepTarget);
  }
  function availability() {
    if (view.invalid) return;
    const focused = doc.activeElement, draft = view.draft;
    select.disabled = view.loading || view.busy || view.confirming || state.caretakerNoteSaving;
    input.readOnly = !!draft?.operation || !!draft?.unavailable || !!draft?.stale || view.confirming;
    input.disabled = view.busy;
    save.disabled = view.busy || view.confirming || state.caretakerNoteSaving || (select.value ? !view.ready || view.loading || draft?.unavailable || draft?.stale : state.caretakerNoteReady === false);
    save.textContent = view.busy ? 'Saving…' : draft?.operation && !draft.stale ? 'Retry same note' : 'Save Note';
    if (focused && (focused.matches(':disabled') || focused.closest('[hidden]'))) doc.getElementById('btn-caretaker-cancel')?.focus({ preventScroll: true });
  }
  function stash() {
    if (!scope) return;
    if (view.draft) {
      if (!view.draft.operation) view.draft.note = input.value;
      input.dataset.noteDirty = String(view.draft.note !== view.draft.original || !!view.draft.operation);
      if (input.dataset.noteDirty === 'true') drafts.set(key(view.draft.residentId), view.draft);
      else drafts.delete(key(view.draft.residentId));
    } else if (input.dataset.noteDirty === 'true') (state.caretakerDrafts ||= new Map()).set(key(''), input.value);
  }
  function paint() {
    clearFieldValidity(input); clearFieldValidity(select); message();
    displayedTarget = select.value;
    if (select.value) input.dataset.preserveWhitespace = 'true'; else delete input.dataset.preserveWhitespace;
    if (select.value) {
      const item = latest(), baseline = doc.createElement('textarea'); baseline.value = item?.note || '';
      view.draft = drafts.get(key(select.value)) || { residentId: select.value, residentName: residentLabel(resident(), view.residents), contextEpoch: view.contextEpoch,
        note: baseline.value, original: baseline.value, item, operation: null, unavailable: false };
      input.value = view.draft.note;
      input.dataset.noteDirty = String(input.value !== view.draft.original || !!view.draft.operation);
      if (view.draft.stale || view.draft.operation || !resident() || view.draft.contextEpoch !== view.contextEpoch || view.draft.contextEpoch === view.staleEpoch) keepStaleDraft(view.draft);
      else if (view.draft.unavailable) message(unavailableMessage, true, 'reload');
    } else {
      view.draft = null;
      const draft = state.caretakerDrafts?.get(key(''));
      input.value = draft ?? state.currentCaretakerNote?.note ?? '';
      input.dataset.noteDirty = String(draft !== undefined);
    }
    input.dataset.noteScope = key(select.value); availability();
  }
  function setScope(next) {
    if (!sameActor()) { invalidate(); sameActor = captureRecordActor(ctx); }
    if (scope?.terrarium === next.terrarium && scope?.date === next.date && !view.invalid) { syncContext(); return; }
    const earlyDraft = !scope && input.dataset.noteDirty === 'true' ? input.value : null;
    stash(); view.generation++; view.activeSave = null; view.controllers.forEach(controller => controller.abort());
    scope = { ...next, epoch: state.evidenceEpoch || 0 };
    Object.assign(view, { invalid: false, ready: false, loading: false, busy: false, items: [], residents: [], draft: null, contextEpoch: null });
    select.replaceChildren(new Option('Enclosure', '')); select.value = ''; displayedTarget = '';
    delete input.dataset.preserveWhitespace;
    state.currentCaretakerNote = null; state.hasExistingNote = false;
    input.dataset.noteScope = key(''); input.value = state.caretakerDrafts?.get(key('')) ?? earlyDraft ?? '';
    input.dataset.noteDirty = String(state.caretakerDrafts?.has(key('')) || earlyDraft !== null);
    clearFieldValidity(input); clearFieldValidity(select); message(); input.readOnly = false; input.disabled = false; syncContext(); availability();
  }
  async function load(recoverFocus = false) {
    if (!current() || view.busy || view.loading || view.confirming) return;
    syncContext();
    if (!isValidCivilDate(scope?.date)) {
      view.ready = false; availability();
      message('Enter a valid note date.', true);
      return;
    }
    const recovering = !!view.draft?.unavailable || (recoverFocus && !!select.value);
    const generation = ++view.generation; view.loading = true; view.ready = false; availability();
    try {
      const cached = state.baselineFormTerrarium === scope.terrarium && validEpoch(state.currentBaseline?.context_epoch) &&
        state.currentBaseline.context_epoch !== view.staleEpoch;
      const baseline = cached ? state.currentBaseline : await request(`/api/baseline?terrarium=${encodeURIComponent(scope.terrarium)}`);
      if (!current() || generation !== view.generation) return;
      const roster = baseline?.data || baseline;
      const residents = roster?.residents;
      if (!validEpoch(roster?.context_epoch) || !Array.isArray(residents) || residents.some(r => !r || typeof r.id !== 'string' || !r.id) ||
          new Set(residents.map(r => r.id)).size !== residents.length) {
        const pendingTarget = (view.draft?.operation || view.draft?.workspaceWarning) && view.draft.residentId;
        stash(); view.residents = []; view.items = []; view.contextEpoch = null; renderTargets();
        if (pendingTarget) select.value = pendingTarget;
        paint();
        throw new Error('The resident roster could not be verified. Reload before choosing a resident.');
      }
      const data = await request(`/api/resident-notes?${new URLSearchParams({ terrarium: scope.terrarium, date: scope.date })}`);
      if (!current() || generation !== view.generation) return;
      if (!validNoteHistory(data, scope)) throw new Error('Notes could not be matched to this date. Retry loading.');
      if (roster.context_epoch !== data.context_epoch) {
        if (cached) view.staleEpoch = roster.context_epoch;
        throw new Error('The residents or enclosure settings changed. Reload before choosing a resident.');
      }
      if (cached) view.staleEpoch = null;
      view.residents = residents; view.items = data.items; view.timezone = data.installation_timezone; view.contextEpoch = data.context_epoch;
      const target = select.value; stash();
      const removed = target && !residents.some(row => row.id === target);
      const showingKept = view.draft?.removed || view.draft?.operation || view.draft?.workspaceWarning;
      renderTargets();
      select.value = removed && !showingKept ? '' : target;
      view.ready = true;
      if (select.value !== target) {
        paint();
        message(drafts.has(key(target)) ? 'The selected resident is no longer in the roster. Select the kept draft to copy or discard it.'
          : 'The selected resident is no longer in the roster.', true);
      }
      else if (view.draft && drafts.has(key(target)) && (view.draft.stale || view.draft.operation || view.draft.contextEpoch !== view.contextEpoch)) keepStaleDraft(view.draft);
      else if (view.draft?.unavailable) {
        const item = view.items.find(item => item.note_id === view.draft.item.note_id && item.resident_id === target);
        view.draft.unavailable = !item;
        if (view.draft.unavailable) message(unavailableMessage, true, 'reload');
        else {
          const baseline = doc.createElement('textarea'); baseline.value = item.note;
          view.draft.item = item; view.draft.original = baseline.value; stash();
          message('Notes reloaded. Your text is kept.');
        }
      }
      else if (select.value && !view.draft?.operation && input.dataset.noteDirty !== 'true') paint();
      else message();
    } catch (error) {
      if (current() && generation === view.generation) {
        // A date change clears the picker. A departed workspace has no roster
        // to repopulate it, but the original actor can still copy rejected text.
        if (view.draft?.operation || view.draft?.workspaceWarning) keepStaleDraft(view.draft);
        else if (!view.draft && !view.residents.length && select.options.length === 1 && renderTargets({ rejectedOnly: true })) {
          message('The workspace changed. Choose a kept draft to copy before reloading.', true);
        } else message(error.message, true, 'reload');
      }
    } finally {
      if (current() && generation === view.generation) {
        view.loading = false; availability();
        if (recoverFocus && recovering && doc.activeElement === doc.getElementById('caretaker-modal-title')) {
          (view.draft && !view.draft.unavailable && !view.draft.operation && !view.draft.stale ? input : status.querySelector('[data-caretaker-resident-action="reload"]') || doc.getElementById('caretaker-modal-title'))?.focus();
        }
      }
    }
  }
  async function buildOperation() {
    const draft = view.draft, item = draft.item, capturedScope = scope, generation = view.generation;
    if (input.value === draft.original) { message('No changes to save.'); return false; }
    const error = noteTextError(input.value, noteLimit(item)) || noteDateError(capturedScope.date, view.timezone);
    if (error) { applyFieldValidity(input, error); input.focus(); return false; }
    const label = residentLabel(residentById(draft.residentId), view.residents);
    if (item) {
      view.confirming = true; availability();
      let confirmed;
      try { confirmed = await confirmDraft({ title: 'Update resident note?', message: `Update ${label}'s note for this date? Earlier versions stay in that resident's Notes.`, icon: '📝', confirmLabel: 'Update note', cancelLabel: 'Keep existing note' }); }
      finally { view.confirming = false; availability(); }
      if (!confirmed) return false;
    }
    if (!current() || scope !== capturedScope || generation !== view.generation || view.draft !== draft || draft.residentId !== select.value || draft.contextEpoch !== view.contextEpoch || !recordWriteReady(ctx)) return false;
    draft.residentName = label;
    draft.note = input.value;
    draft.operation = { path: `/api/resident-notes${item ? `/${item.note_id}/revisions` : ''}?${new URLSearchParams({ terrarium: capturedScope.terrarium, resident_id: draft.residentId })}`,
      payload: { operation_id: generateLifecycleOperationId(), context_epoch: draft.contextEpoch, ...(!item ? { date: capturedScope.date } : {}), note: draft.note } };
    return true;
  }
  async function submit(close) {
    if (!select.value) return false;
    if (!current() || !view.ready || view.loading || view.busy || view.confirming || view.draft?.unavailable || state.caretakerNoteSaving || !recordWriteReady(ctx)) return true;
    const draft = view.draft, capturedScope = scope, generation = view.generation;
    if (!draft || draft.stale || draft.residentId !== select.value || (!draft.operation && (!residentById(draft.residentId) || draft.contextEpoch !== view.contextEpoch))) return true;
    const residentId = draft.residentId, draftKey = key(residentId);
    const sameContext = () => current() && scope === capturedScope && generation === view.generation;
    let saveToken = null;
    let shouldClose = false;
    let sameRoster = false;
    const sameOriginDay = () => current() && scope === capturedScope;
    const sameEditor = () => sameContext() && view.draft === draft && select.value === residentId && view.activeSave === saveToken;
    const retrying = Boolean(draft.operation);
    try {
      if (!retrying && !await buildOperation()) return true;
      if (!sameContext() || view.draft !== draft || draft.residentId !== select.value || view.busy) return true;
      if (!recordWriteReady(ctx)) {
        if (!retrying) draft.operation = null;
        return true;
      }
      saveToken = ++view.saveToken;
      view.activeSave = saveToken;
      view.busy = true; input.dataset.noteDirty = 'true'; stash(); availability(); message('Saving note…');
      const saved = await request(draft.operation.path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(draft.operation.payload) });
      if (!sameEditor()) return true;
      if (!validNoteItem(saved) || saved.note_id !== (draft.item?.note_id || draft.operation.payload.operation_id) || saved.date !== capturedScope.date) throw new Error('The save response could not be matched.');
      const name = draft.residentName;
      sameRoster = draft.contextEpoch === view.contextEpoch && !!residentById(residentId) && !saved.unavailable;
      if (sameRoster) view.items = view.items.filter(item => item.note_id !== saved.note_id).concat({ ...saved, resident_id: residentId });
      drafts.delete(draftKey); draft.operation = null; draft.item = saved; draft.original = draft.note;
      input.dataset.noteDirty = 'false'; view.activeSave = null; view.busy = false; availability(); message();
      if (!sameRoster) { renderTargets(); paint(); }
      (ctx.actions?.showToast || deps.showToast)(`Note saved for ${name}.`, 'success');
      shouldClose = true;
    } catch (error) {
      const preflight = saveToken === null && sameContext() && view.draft === draft && select.value === residentId && view.activeSave === null;
      if (!preflight && !sameEditor()) return true;
      if (draft.operation) handleError(error, draft, retrying); else message(error.message, true);
    } finally {
      if (saveToken !== null && view.activeSave === saveToken) {
        view.activeSave = null; view.busy = false;
        if (sameContext() && view.draft === draft && select.value === residentId) { stash(); availability(); }
      }
    }
    if (shouldClose) {
      if (sameContext() && !view.busy && !view.confirming && (!sameRoster || (view.draft === draft && select.value === residentId))) {
        await close();
      }
      if (sameOriginDay() && timelineActive()) {
        try { await ctx.actions?.refreshTimeline?.({ expectedScope: capturedScope, editor: false }); } catch (_) { /* Timeline reports refresh errors. */ }
      }
    }
    return true;
  }
  function handleError(error, draft, retrying) {
    draft.workspaceWarning = workspaceNoteWarning(error, retrying);
    if (draft.workspaceWarning) {
      if (!retrying) draft.operation = null;
      draft.stale = true;
      return keepStaleDraft(draft);
    }
    const messages = { NOTE_OUTSIDE_RESIDENCY: 'This date is outside this resident’s recorded occupancy. Choose another resident, or close the log to choose another date.', NOTE_FUTURE_DATE: 'Note date cannot be in the future.', NOTE_INVALID_DATE: 'Enter a valid note date.' };
    if (error.code === 'NOTE_EPOCH_CONFLICT' || error.code === 'NOTE_RESIDENT_NOT_FOUND') {
      draft.operation = null;
      view.staleEpoch = draft.contextEpoch;
      keepStaleDraft(draft);
    } else if (error.code === 'NOTE_UNCHANGED') {
      draft.operation = null; draft.original = draft.note;
      input.dataset.noteDirty = 'false'; clearFieldValidity(input); message('No changes to save.');
    } else if (error.code === 'NOTE_REVISION_CONFLICT') {
      draft.operation = null; draft.unavailable = true;
      message(unavailableMessage, true, 'reload');
    } else if ([400, 404, 422].includes(error.status) || messages[error.code] || error.code === 'NOTE_OPERATION_CONFLICT') {
      draft.operation = null;
      const text = messages[error.code] || error.message;
      if (error.code !== 'NOTE_OPERATION_CONFLICT') applyFieldValidity(input, text);
      message(`${text} Note not saved. Your draft is kept.`, true);
    } else message(`${error.message} Retry sends the exact same note, without duplicating it.`, true, 'discard');
  }
  function invalidate({ keepDrafts = false } = {}) {
    if (keepDrafts && sameActor()) stash();
    else drafts.clear();
    view.invalid = true; view.generation++; view.activeSave = null; view.controllers.forEach(controller => controller.abort());
    view.items = []; view.residents = []; view.draft = null; view.timezone = null; view.contextEpoch = null; view.staleEpoch = null;
    view.busy = false; view.confirming = false; view.ready = false; scope = null; displayedTarget = '';
    input.value = ''; input.defaultValue = ''; input.readOnly = false; input.disabled = false; clearFieldValidity(input); clearFieldValidity(select);
    delete input.dataset.preserveWhitespace;
    delete input.dataset.noteDirty; delete input.dataset.noteScope;
    select.replaceChildren(new Option('Enclosure', '')); select.disabled = true; syncContext(); message();
  }
  select.addEventListener('change', () => {
    // The browser has already changed the select; stash against the textarea's previous target.
    const target = select.value;
    select.value = displayedTarget; stash(); select.value = target; paint();
  });
  status.addEventListener('click', event => {
    const action = event.target.closest('[data-caretaker-resident-action]')?.dataset.caretakerResidentAction;
    if (action === 'reload') load(true);
    if (action === 'discard') discardStaleDraft();
  });
  input.addEventListener('input', () => { if (!view.draft?.operation && !view.draft?.unavailable && !view.draft?.stale) { clearFieldValidity(input); message(); } });
  return { view, setScope, load, stash, availability, submit, invalidate, get target() { return select.value; } };
}
