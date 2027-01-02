import { bindLiveValidityClearing, clearFieldValidity, applyFieldValidity, validateFieldGroup } from '../../core/form-validation.js';
import { formatDisplayDateTime } from '../../core/clock-preference.js';
import { registerUnloadGuard } from '../../core/unload-guard.js';
import { revokePhotoAccess } from '../../core/lightbox-recovery.js';
import { deferPhotoReturn } from '../../core/ui-primitives.js';
import { generateLifecycleOperationId } from '../residents/model.js';
import { assertHistoryRoster } from '../residents/roster-scope.js';
import { handOffResidentFocus, recoverResidentFocus, revealResidentFocus, syncResidentScrollStop } from '../residents/history-focus.js';
import { formatWeightDate } from '../weights/values.js';
import { installationDate, noteCharacters, noteLimit, noteTextError, noteDateError, validNoteHistory, validNoteItem } from './values.js';
import { notesDialogMarkup, renderNotesList, renderNotesError, renderNotesFilterResults } from './view.js';
import { createNotesRequest, workspaceNoteWarning } from './transport.js';
import { captureRecordActor, recordWriteReady } from '../evidence/record-actor.js';

export function openResidentNotes(ctx, scope) {
  scope = { ...scope };
  const doc = ctx.deps.document;
  const modal = doc.createElement('div'), listeners = new AbortController();
  modal.id = 'resident-notes-modal'; modal.className = 'weight-modal'; modal.hidden = true;
  modal.dataset.draftPolicy = 'semantic'; modal.dataset.draftOwner = 'residents'; modal.dataset.draftSurface = 'residents';
  doc.body.append(modal);
  modal.innerHTML = notesDialogMarkup();
  const el = id => doc.getElementById(id);
  const form = el('notes-editor'), date = el('notes-date'), input = el('notes-text');
  const filters = el('notes-filters'), search = el('notes-search'), filterDate = el('notes-filter-date');
  const focusAnchor = () => modal.querySelector('[data-notes-close]');
  const view = { epoch: ctx.state.evidenceEpoch || 0, generation: 0, saveToken: 0, activeSave: null, invalid: false, disposed: false, ready: false, loading: false,
    busy: false, dirty: false, items: [], unavailable: [], skipped: false, timezone: null, contextEpoch: null,
    draft: null, operation: null, uncertainBlocked: false, controllers: new Set(), choosing: false, closing: false, confirming: false, scopeChanged: false };
  let renderedList = null;
  const sameActor = captureRecordActor(ctx);
  const current = () => !view.invalid && sameActor() && modal.isConnected && view.epoch === (ctx.state.evidenceEpoch || 0) && scope.terrarium === ctx.state.activeTerrarium;
  const originTimeline = scope.timelineRevision ? {
    terrarium: scope.terrarium,
    date: ctx.state.selectedDate || null,
    epoch: ctx.state.evidenceEpoch || 0
  } : null;
  const originalRosterCurrent = scope.rosterCurrent;
  let timelineSelfRefreshed = false;
  let reboundTrigger = null;
  if (originTimeline && typeof originalRosterCurrent === 'function') {
    scope.rosterCurrent = () => {
      if (!timelineSelfRefreshed) return originalRosterCurrent();
      if (!current() || !canRefreshOriginTimeline()) return false;
      if (!reboundTrigger) bindRefreshedTrigger();
      if (reboundTrigger) return reboundTrigger.isConnected && matchesTrigger(reboundTrigger);
      // The first page may omit this resident, or a refresh may fail. Keep the
      // independently verified history unless Timeline shows contrary evidence.
      return view.contextEpoch === scope.timelineRevision &&
        [...doc.querySelectorAll('#timeline-list [data-resident-notes]')].every(button =>
          button.dataset.rosterRevision === scope.timelineRevision && button.dataset.residentNotes !== scope.resident);
    };
  }
  function timelineVisible() {
    if (typeof ctx.deps.getActiveTabId === 'function') return ctx.deps.getActiveTabId() === 'tab-timeline';
    const pane = doc.getElementById('tab-timeline');
    return pane ? pane.classList.contains('active') : true;
  }
  function canRefreshOriginTimeline(savedDate) {
    return Boolean(
      originTimeline &&
      !view.invalid &&
      !view.scopeChanged &&
      ctx.state.activeTerrarium === originTimeline.terrarium &&
      (ctx.state.evidenceEpoch || 0) === originTimeline.epoch &&
      (!originTimeline.date || ctx.state.selectedDate === originTimeline.date) &&
      (!originTimeline.date || !savedDate || savedDate === originTimeline.date) &&
      timelineVisible() &&
      typeof ctx.actions?.refreshTimeline === 'function'
    );
  }
  function matchesTrigger(button) {
    return button.dataset.residentNotes === scope.resident &&
      (button.dataset.archived === 'true') === !!scope.archived &&
      button.dataset.rosterRevision === scope.timelineRevision;
  }
  function bindRefreshedTrigger() {
    reboundTrigger = [...doc.querySelectorAll('#timeline-list [data-resident-notes]')].find(matchesTrigger);
    if (reboundTrigger) scope.trigger = reboundTrigger;
  }
  async function refreshOriginatingTimeline(savedDate) {
    if (!canRefreshOriginTimeline(savedDate)) return;
    timelineSelfRefreshed = true;
    reboundTrigger = null;
    try { await ctx.actions.refreshTimeline({ expectedScope: originTimeline, editor: false }); }
    catch (_) { return; } // Timeline owns its load failure; the note has already been saved.
    if (view.disposed || view.invalid || !canRefreshOriginTimeline(savedDate)) return;
    bindRefreshedTrigger();
  }
  const url = suffix => `/api/resident-notes${suffix || ''}?${new URLSearchParams({ terrarium: scope.terrarium, resident_id: scope.resident })}`;
  const formatTime = ctx.deps.formatWeightTime || formatDisplayDateTime;
  const request = createNotesRequest(ctx, view, current, () => {
    revokePhotoAccess(ctx);
    invalidate();
  });
  const status = (id, message, failed = false) => { el(id).textContent = message; el(id).hidden = !message; el(id).setAttribute('role', failed ? 'alert' : 'status'); };
  function unavailableDraft() {
    status('notes-save-status', "This note's history can't be read right now, so it can't be updated. Your text is kept.", true);
    const reload = doc.createElement('button'); reload.type = 'button'; reload.className = 'btn secondary';
    reload.textContent = 'Reload'; reload.dataset.notesReloadDraft = '';
    el('notes-save-status').append(doc.createElement('br'), reload);
  }
  const blocker = () => !modal.hidden || view.dirty || view.busy || !!view.operation;
  (ctx.state.reloadBlockers ||= new Set()).add(blocker);
  registerUnloadGuard('resident-notes', () => !view.disposed && (view.dirty || view.busy || !!view.operation));

  function availability() {
    if (view.invalid) return;
    const focused = doc.activeElement;
    const disabled = !view.ready || view.loading || view.busy;
    form.hidden = !view.draft; el('notes-add').hidden = !!view.draft; el('notes-add').disabled = disabled;
    el('notes-fields').disabled = view.loading || view.busy || (!view.ready && !view.draft?.unavailable);
    date.readOnly = input.readOnly = !!view.operation || !!view.draft?.unavailable;
    el('notes-save').disabled = disabled || !view.draft || !!view.draft.unavailable;
    el('notes-save').textContent = view.operation ? 'Retry same note' : view.draft?.mode === 'edit' ? 'Save changes' : 'Save note';
    modal.querySelector('[data-notes-cancel]').textContent = view.operation ? 'Discard submitted note' : 'Cancel';
    modal.querySelector('[data-notes-cancel]').disabled = view.busy || view.loading;
    modal.querySelectorAll('[data-notes-reload], [data-notes-reload-draft]').forEach(button => { button.disabled = view.busy || view.loading; });
    modal.querySelectorAll('[data-notes-edit]').forEach(button => { button.disabled = disabled || !!view.operation; });
    status('notes-draft-status', view.busy ? 'Saving…' : view.dirty || view.operation ? 'Unsaved note changes' : '');
    const remaining = (view.draft?.limit || 4000) - noteCharacters(input.value);
    el('notes-characters').textContent = remaining >= 0 ? `${remaining} characters remaining` : `${-remaining} characters over the limit`;
    // Disabling a focused submit/field can send focus to body in real browsers.
    // Close stays outside the scrollable history. Keep the editor in place.
    if (modal.contains(focused) && (focused.matches(':disabled') || focused.closest('[hidden]'))) {
      focusAnchor().focus({ preventScroll: true });
    }
  }
  function captureListState() {
    const root = el('notes-list'), focused = doc.activeElement;
    const expanded = [...root.querySelectorAll('.notes-versions[open]')].map(details => details.closest('[data-notes-id]').dataset.notesId);
    let focus = null;
    if (root.contains(focused)) {
      focus = { noteId: focused.closest('[data-notes-id]')?.dataset.notesId,
        role: focused.matches('summary') ? 'summary' : focused.matches('[data-notes-edit]') ? '[data-notes-edit]' : null };
      // Keep focus inside the dialog throughout the request, not just at completion.
      el('notes-title').focus({ preventScroll: true });
    }
    return { expanded, focus };
  }
  function restoreListState({ expanded, focus }) {
    const record = noteId => el('notes-list').querySelector(`[data-notes-id="${noteId}"]`);
    for (const noteId of expanded) {
      const details = record(noteId)?.querySelector('.notes-versions');
      if (details) details.open = true;
    }
    // Close and other surviving controls belong to the keeper's newer focus choice.
    // A removed/unavailable target leaves focus on the stable dialog heading.
    if (!focus?.role || doc.activeElement !== el('notes-title')) return;
    const target = record(focus.noteId)?.querySelector(focus.role);
    if (target?.closest('.notes-record[hidden]')) search.focus();
    else if (target && !target.matches(':disabled')) target.focus({ preventScroll: true });
  }
  function applyFilters() {
    if (!current() || !view.ready || !renderedList) return;
    const focused = doc.activeElement;
    const result = renderNotesFilterResults(renderedList, {
      text: search.value, date: filterDate.value, incomplete: view.skipped || view.unavailable.length > 0
    });
    const output = el('notes-filter-status');
    if (output.textContent !== result) output.textContent = result;
    if (el('notes-list').contains(focused) && focused.closest('.notes-record[hidden]')) search.focus();
  }
  function render(listState = captureListState()) {
    renderedList = renderNotesList(doc, view, formatTime);
    filters.hidden = false;
    applyFilters(); availability(); restoreListState(listState);
  }
  function start(item = null) {
    view.operation = null; view.dirty = false;
    view.draft = { mode: item ? 'edit' : 'create', noteId: item?.note_id || null, contextEpoch: view.contextEpoch, unavailable: false,
      original: item?.note || '', date: item?.date || installationDate(new Date(), view.timezone), note: item?.note || '', limit: noteLimit(item) };
    date.value = view.draft.date; input.value = view.draft.note;
    // Compare the textarea's native presentation, not stored CR/LF bytes, so
    // opening an editor alone cannot manufacture a new revision.
    view.draft.original = input.value; view.draft.note = input.value;
    el('notes-date-group').hidden = !!item;
    el('notes-editor-title').textContent = item ? 'Edit note' : 'Add note';
    el('notes-editor-context').hidden = !item;
    el('notes-editor-context').textContent = item ? `Note for ${formatWeightDate(item.date)}. Saving changes keeps earlier versions.` : '';
    form.querySelector('.notes-editor-actions').before(el('notes-save-status'));
    [date, input].forEach(clearFieldValidity); status('notes-save-status', ''); availability();
  }
  function finish() {
    view.draft = null; view.operation = null; view.uncertainBlocked = false; view.dirty = false;
    date.value = ''; input.value = ''; [date, input].forEach(clearFieldValidity);
    el('notes-editor-title').textContent = 'Add note';
    el('notes-compose-slot').append(el('notes-save-status')); status('notes-save-status', ''); availability();
    if (view.scopeChanged) changedHistoryStatus();
  }
  function focusEditorTrigger(noteId) {
    const target = (noteId ? modal.querySelector(`[data-notes-edit="${noteId}"]`) : null) || el('notes-add');
    if (view.scopeChanged) focusAnchor().focus();
    else if (target.closest('.notes-record[hidden]')) search.focus();
    else if (!target.disabled) target.focus();
    else modal.querySelector('[data-notes-reload]')?.focus();
  }
  function restoreUnavailableDraft() {
    const item = view.items.find(item => item.note_id === view.draft.noteId);
    if (!item) { unavailableDraft(); return; }
    const kept = input.value;
    start(item); input.value = kept; view.draft.note = kept;
    view.dirty = kept !== view.draft.original;
    status('notes-save-status', 'Notes reloaded. Your text is kept.');
  }
  function clearListForLoad() {
    renderedList = null;
    const records = el('notes-records');
    handOffResidentFocus(el('notes-title'), records);
    records.replaceChildren();
    el('notes-filter-status').textContent = '';
    el('notes-skipped').hidden = true;
  }
  function changedHistoryStatus() {
    if (view.workspaceWarning) return status('notes-load-status', 'The workspace changed. Reload before opening notes again.', true);
    status('notes-load-status', scope.timelineRevision
      ? 'The residents or enclosure settings changed. Refresh Timeline before opening these notes.'
      : 'The residents or enclosure settings changed. Close, refresh Settings and reopen this resident’s notes.', true);
  }
  function blockChangedResident(keepUncertain = false) {
    const hadUncertain = keepUncertain && !!view.operation;
    view.ready = false;
    view.scopeChanged = true;
    view.uncertainBlocked = hadUncertain;
    if (!view.workspaceWarning && scope.timelineRevision && scope.trigger?.isConnected) {
      const refresh = doc.querySelector('[data-timeline-refresh]');
      if (refresh) { refresh.hidden = false; refresh.textContent = 'Refresh Timeline'; }
    }
    view.operation = null;
    view.items = [];
    clearListForLoad();
    filters.hidden = true;
    modal.querySelector('[data-notes-reload]').hidden = true;
    if (view.draft) {
      view.draft.unavailable = true;
      status('notes-load-status', '');
      el('notes-editor-title').textContent = 'Kept draft';
      if (view.workspaceWarning) status('notes-save-status', view.workspaceWarning, true);
      else status('notes-save-status', hadUncertain
        ? (scope.timelineRevision
          ? 'This note may already be saved. Copy your text, then close, refresh Timeline and check this resident’s notes before entering it again.'
          : 'This note may already be saved. Copy your text, then close, refresh Settings and check this resident’s notes before entering it again.')
        : (scope.timelineRevision
          ? 'The residents or enclosure settings changed. Copy your text, then close and refresh Timeline before reopening these notes.'
          : 'The residents or enclosure settings changed. Copy your text, then close, refresh Settings and reopen this resident’s notes.'), true);
    } else changedHistoryStatus();
    availability();
  }
  function showLoadFailure(error, listState) {
    // Keep criteria for Retry without leaving failed results or hidden controls focused.
    if (filters.contains(doc.activeElement)) el('notes-history-title').focus();
    filters.hidden = true;
    renderNotesError(doc); restoreListState(listState); status('notes-load-status', error.message, true);
    modal.querySelector('[data-notes-reload]').hidden = false;
  }
  async function load(recoverFocus = false) {
    if (!current() || view.busy || view.loading || view.confirming || view.scopeChanged) return false;
    const recovering = !!view.draft?.unavailable;
    const generation = ++view.generation;
    view.loading = true; view.ready = false; availability();
    // availability() may have moved focus to Close as an automatic fallback. Only Tab
    // presses or pointer use after that count as the keeper deliberately choosing a control.
    let deliberate = false;
    const markDeliberate = event => { if (event.type === 'pointerdown' || event.key === 'Tab') deliberate = true; };
    if (recoverFocus && recovering) { modal.addEventListener('keydown', markDeliberate); modal.addEventListener('pointerdown', markDeliberate); }
    const listState = captureListState();
    clearListForLoad();
    status('notes-load-status', 'Loading notes…');
    if (listState.focus) revealResidentFocus(modal);
    try {
      assertHistoryRoster(scope);
      const data = await request(url());
      if (!current() || generation !== view.generation) return false;
      if (!validNoteHistory(data, scope)) throw new Error('The response did not match this resident. Retry loading.');
      const expectedEpoch = view.contextEpoch || scope.timelineRevision;
      if (expectedEpoch && expectedEpoch !== data.context_epoch) { blockChangedResident(true); return false; }
      assertHistoryRoster(scope, data);
      installationDate(new Date(), data.installation_timezone);
      view.contextEpoch = data.context_epoch;
      Object.assign(view, { items: data.items, unavailable: data.unavailable, skipped: data.skipped_lines > 0, timezone: data.installation_timezone, ready: true });
      date.max = installationDate(new Date(), view.timezone);
      el('notes-timezone').textContent = `Calendar dates · ${view.timezone}`;
      el('notes-skipped').hidden = !view.skipped;
      if (recovering) restoreUnavailableDraft();
      status('notes-load-status', '');
      const retry = modal.querySelector('[data-notes-reload]');
      if (doc.activeElement === retry) el('notes-history-title').focus({ preventScroll: true });
      retry.hidden = true; render(listState);
      return true;
    } catch (error) {
      if (!current() || generation !== view.generation) return false;
      if (['NOTE_EPOCH_CONFLICT', 'NOTE_RESIDENT_NOT_FOUND', 'RESIDENT_ROSTER_CHANGED'].includes(error.code)) blockChangedResident(error.code === 'RESIDENT_ROSTER_CHANGED');
      else showLoadFailure(error, listState);
      return false;
    } finally {
      if (current() && generation === view.generation) {
        view.loading = false; availability();
        if (recoverFocus && recovering && !deliberate && [focusAnchor(), el('notes-title')].includes(doc.activeElement)) {
          (view.draft.unavailable ? modal.querySelector('[data-notes-reload-draft]') || el('notes-title') : input).focus();
        }
        revealResidentFocus(modal);
      }
      modal.removeEventListener('keydown', markDeliberate); modal.removeEventListener('pointerdown', markDeliberate);
    }
  }
  function fieldError(field) {
    if (!view.draft || ![date, input].includes(field)) return null;
    if (field === date) return view.draft.mode === 'edit' ? '' : noteDateError(date.value, view.timezone);
    return noteTextError(input.value, view.draft.limit);
  }
  async function submit(event) {
    event.preventDefault();
    if (!current() || !view.ready || view.loading || view.busy || view.confirming || view.closing || view.draft?.unavailable || !recordWriteReady(ctx)) return;
    const retrying = Boolean(view.operation);
    try {
      if (!view.operation) {
        assertHistoryRoster(scope);
        if (view.draft?.mode === 'edit' && input.value === view.draft.original) { status('notes-save-status', 'No changes to save.'); return; }
        if (!view.draft || !validateFieldGroup([date, input], fieldError, { normalize: false, focusField: field => {
          field.focus({ preventScroll: true });
          field.scrollIntoView?.({ block: 'center' });
        } }).ok) return;
        view.draft.date = date.value; view.draft.note = input.value;
        const suffix = view.draft.mode === 'edit' ? `/${view.draft.noteId}/revisions` : '';
        view.operation = { path: url(suffix), payload: {
          operation_id: generateLifecycleOperationId(), context_epoch: view.draft.contextEpoch,
          ...(view.draft.mode === 'create' ? { date: date.value } : {}), note: input.value } };
      }
    } catch (error) {
      if (error.code === 'RESIDENT_ROSTER_CHANGED') blockChangedResident();
      else status('notes-save-status', error.message, true);
      return;
    }
    const returnTo = form.contains(doc.activeElement) ? view.draft.noteId : undefined;
    const saveToken = ++view.saveToken;
    view.activeSave = saveToken;
    view.busy = true; view.dirty = true; availability(); status('notes-save-status', 'Saving note…');
    let focusMoved = false;
    const trackFocus = () => { focusMoved = true; };
    modal.addEventListener('focusin', trackFocus); modal.addEventListener('pointerdown', trackFocus);
    try {
      const saved = await request(view.operation.path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(view.operation.payload) });
      if (!current() || view.activeSave !== saveToken) return;
      if (!validNoteItem(saved) || saved.note_id !== (view.draft.noteId || view.operation.payload.operation_id) || saved.date !== view.draft.date) throw new Error('The save response could not be matched.');
      view.activeSave = null; view.busy = false; finish();
      // Start the history check against the original button. Closing this dialog
      // can abort its history request, but must not cancel the Timeline update.
      const history = load();
      void refreshOriginatingTimeline(saved.date);
      const refreshed = await history;
      if (current()) {
        status('notes-save-status', refreshed ? 'Note saved.' : view.scopeChanged ? 'Note saved. Do not enter it again.'
          : 'Note saved, but notes could not be loaded. Retry loading to see it; do not enter it again.', !refreshed);
        if (returnTo !== undefined && !focusMoved) focusEditorTrigger(returnTo);
      }
    } catch (error) {
      if (!current() || view.activeSave !== saveToken) return;
      const editable = [400, 404, 422].includes(error.status) || ['NOTE_OUTSIDE_RESIDENCY', 'NOTE_OPERATION_CONFLICT'].includes(error.code);
      view.workspaceWarning = workspaceNoteWarning(error, retrying);
      if (view.workspaceWarning) {
        blockChangedResident(retrying);
      } else if (error.code === 'NOTE_EPOCH_CONFLICT' || error.code === 'NOTE_RESIDENT_NOT_FOUND') {
        blockChangedResident();
      } else if (error.code === 'NOTE_UNCHANGED') {
        view.operation = null; view.draft.original = input.value; view.dirty = false;
        clearFieldValidity(input); status('notes-save-status', 'No changes to save.');
      } else if (error.code === 'NOTE_REVISION_CONFLICT') {
        view.operation = null; view.draft.unavailable = true;
        view.items = view.items.filter(item => item.note_id !== view.draft.noteId);
        if (!view.unavailable.some(item => item.note_id === view.draft.noteId)) view.unavailable.push({ note_id: view.draft.noteId, date: view.draft.date });
        el('notes-editor-title').textContent = 'Kept draft';
        el('notes-editor-context').textContent = `Note for ${formatWeightDate(view.draft.date)}.`;
        unavailableDraft();
        render();
      } else if (editable) {
        view.operation = null;
        const messages = { NOTE_FUTURE_DATE: 'Note date cannot be in the future.', NOTE_INVALID_DATE: 'Enter a valid note date.', NOTE_OUTSIDE_RESIDENCY: 'Choose a date within this resident’s recorded occupancy.' };
        const message = messages[error.code] || error.message;
        if (messages[error.code]) applyFieldValidity(date, message);
        status('notes-save-status', `${message} Note not saved. Your draft is kept.`, true);
      } else {
        status('notes-save-status', `${error.message} Retry sends the exact same note, without duplicating it.`, true);
      }
    } finally {
      modal.removeEventListener('focusin', trackFocus); modal.removeEventListener('pointerdown', trackFocus);
      if (view.activeSave === saveToken) {
        view.activeSave = null;
        if (current()) { view.busy = false; availability(); }
      }
      // Restore an actionable draft only after an automatic handoff.
      if (current() && view.saveToken === saveToken && !focusMoved && returnTo !== undefined &&
          doc.activeElement === focusAnchor() && view.draft && !el('notes-save').disabled) {
        // Leave room above Retry for the failure message in short landscapes.
        el('notes-save').focus({ preventScroll: true });
        el('notes-save').scrollIntoView?.({ block: 'end' });
      }
      // The save message is inserted above history after the read settles.
      if (current() && view.saveToken === saveToken) revealResidentFocus(modal);
    }
  }
  async function discard() {
    if (!(view.dirty || view.operation || view.uncertainBlocked)) return true;
    if (view.confirming) return false;
    view.confirming = true;
    try {
      const confirmed = await ctx.deps.showConfirmDialog({ title: 'Discard unsaved note changes?', actionReview: true,
        scrollable: true, fitReview: true, reviewLabel: 'Note draft discard warning',
        message: view.operation || view.uncertainBlocked ? 'This submitted note may already be saved. Discarding removes its exact retry information. Check notes before entering it again. Saved notes and baseline edits stay unchanged.' : 'Only this note draft will be discarded. Saved notes and baseline edits stay unchanged.',
        confirmLabel: 'Discard draft', cancelLabel: 'Keep editing' });
      // Invalidation cancels an editor action even when discard was accepted.
      if (view.invalid ? !confirmed || !view.closing : !confirmed && current()) recoverResidentFocus(modal);
      return confirmed;
    } finally { view.confirming = false; }
  }
  async function choose(noteId) {
    if (!current() || !view.ready || view.busy || view.loading || view.operation || view.choosing) return;
    view.choosing = true;
    try {
      if ((view.dirty && !await discard()) || !current()) return;
      const item = noteId ? view.items.find(item => item.note_id === noteId) : null;
      if (noteId && !item) return;
      start(item); input.focus(); form.scrollIntoView?.({ block: 'nearest' });
      revealResidentFocus(modal);
    } finally { view.choosing = false; }
  }
  async function close() {
    if (view.disposed) return true;
    if (view.invalid) { dispose(); return true; }
    if (view.busy || view.closing) return false;
    view.closing = true;
    try { if (!await discard() || view.busy) return false; dispose(); return true; }
    finally { view.closing = false; }
  }
  function scrub() {
    modal.querySelectorAll('input, textarea').forEach(field => { field.value = ''; field.defaultValue = ''; field.removeAttribute('value'); });
    form.replaceChildren(); modal.replaceChildren();
    renderedList = null;
    Object.assign(view, { items: [], unavailable: [], skipped: false, draft: null, operation: null, timezone: null, contextEpoch: null, dirty: false, busy: false, loading: false, ready: false });
    scope = {};
  }
  function dispose() {
    if (view.disposed) return;
    const refresh = view.scopeChanged && scope.timelineRevision && doc.querySelector('[data-timeline-refresh]:not([hidden])');
    // A deferred Timeline preparation can replace the button after the initial refresh returns.
    if (timelineSelfRefreshed && !scope.trigger?.isConnected && canRefreshOriginTimeline()) bindRefreshedTrigger();
    const trigger = scope.trigger;
    view.disposed = true; view.invalid = true; view.generation++; view.controllers.forEach(controller => controller.abort());
    scrub(); listeners.abort(); ctx.state.reloadBlockers.delete(blocker);
    ctx.deps.closeModal(modal); ctx.deps.unlockBodyScroll('resident-notes'); modal.remove();
    if (deferPhotoReturn(modal, refresh || trigger, ctx) || modal.inert) return;
    if (refresh) refresh.focus();
    else if (trigger?.isConnected) trigger.focus({ preventScroll: true });
    else doc.querySelector('.tab-btn.active')?.focus({ preventScroll: true });
  }
  function invalidate() {
    if (view.disposed || view.invalid) return;
    view.invalid = true; view.generation++; view.controllers.forEach(controller => controller.abort()); scrub();
    modal.innerHTML = notesDialogMarkup(true);
    if (!view.confirming) el('notes-title').focus({ preventScroll: true });
  }
  bindLiveValidityClearing(form, fieldError);
  // Native Tab scrolling can leave the bottom of the copyable draft clipped.
  input.addEventListener('focus', () => { if (current() && view.draft?.unavailable) revealResidentFocus(modal); });
  const edit = () => {
    if (!current() || !view.draft || view.draft.unavailable || view.operation || view.loading || view.busy) return;
    view.draft.note = input.value; view.draft.date = date.value;
    view.dirty = input.value !== view.draft.original || (view.draft.mode === 'create' && date.value !== installationDate(new Date(), view.timezone));
    status('notes-save-status', ''); availability();
  };
  form.addEventListener('input', edit); form.addEventListener('change', edit); form.addEventListener('submit', submit);
  filters.addEventListener('input', applyFilters, { signal: listeners.signal });
  filters.addEventListener('change', applyFilters, { signal: listeners.signal });
  modal.addEventListener('click', async event => {
    if (event.target === modal || event.target.closest('[data-notes-close]')) close();
    if (event.target.closest('[data-notes-reload], [data-notes-reload-draft]')) load(true);
    const button = event.target.closest('[data-notes-edit]'); if (button && !button.closest('[hidden]')) choose(button.dataset.notesEdit);
    if (event.target.closest('[data-notes-add]')) choose();
    if (event.target.closest('[data-notes-clear-filters]')) { search.value = ''; filterDate.value = ''; applyFilters(); }
    const focused = doc.activeElement;
    if (event.target.closest('[data-notes-cancel]') && !view.busy && !view.loading && await discard() && current()) {
      const noteId = view.draft?.noteId;
      const restore = focused === doc.activeElement || form.contains(doc.activeElement);
      finish(); if (restore) focusEditorTrigger(noteId);
    }
  }, { signal: listeners.signal });
  modal.addEventListener('keydown', event => {
    const system = doc.getElementById('system-dialog-modal'); if (system && !system.hidden) return;
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); }
    if (event.key === 'Tab') {
      if (view.invalid) syncResidentScrollStop(modal.querySelector('.notes-dialog-body'), 'Notes unavailable');
      const targets = [...modal.querySelectorAll('button:not(:disabled), input:not(:disabled), textarea:not(:disabled), summary, [tabindex="0"]')].filter(node => !node.closest('[hidden]') && !node.matches(':disabled') && node.getClientRects().length);
      const first = targets[0], last = targets.at(-1);
      if (event.shiftKey && (doc.activeElement === first || !targets.includes(doc.activeElement))) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && (doc.activeElement === last || !targets.includes(doc.activeElement))) { event.preventDefault(); first?.focus(); }
    }
  }, { signal: listeners.signal });
  el('notes-title').textContent = `Notes: ${scope.name}`;
  ctx.deps.openModal(modal); ctx.deps.lockBodyScroll('resident-notes'); el('notes-title').focus();
  availability(); load();
  return { view, close, dispose, invalidate };
}
